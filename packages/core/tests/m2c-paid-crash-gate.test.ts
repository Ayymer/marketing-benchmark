import { and, eq } from "drizzle-orm";
import type PgBoss from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  type AppDb,
  approvalTokens,
  collectorCache,
  consumeApprovalAndEnqueuePaidRun,
  createAppDb,
  createProject,
  createSafeFetchTregTransport,
  ensurePaidExecutionQueue,
  evictWorkspacePaidCacheKey,
  executePaidOperationAttempt,
  executePaidRunJob,
  getPaidRunDetail,
  makeOperationIdempotencyKey,
  makeTregCacheKey,
  observations,
  type PaidBossProducer,
  PERCA_MIGRATIONS_DIR,
  paidOperationAttempts,
  paidOperations,
  projects,
  purgeExpiredPaidCacheEntries,
  quotePaidTregEnrichment,
  reconcilePaidAttempt,
  reconcileStalePaidAttempts,
  resolveUncertainPaidAttempt,
  runs,
  saveConnectorSecret,
  TREG_PAID_QUEUE_NAME,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
  type TregPaidJobPayload,
  type TregPaidTransport,
  type TregPaidTransportRequest,
  type TregPaidTransportResponse,
  type TregPriceFetcher,
} from "../src/index.js";
import {
  createPgTestHarness,
  type PgTestHarness,
} from "../src/testing/pg-harness.js";
import {
  must,
  seedBenchmarkProject,
  seedWorkspaces,
  WS_ALPHA,
  WS_BETA,
  waitForPgLockWait,
} from "./helpers/m2a-fixtures.js";

const TEST_KEK_HEX = "aa".repeat(32);
const VAULT_OPTS = { env: { PERCA_VAULT_KEY: TEST_KEK_HEX } };
const TREG_TOKEN_V1 = "treg_live_m2c_alpha_secret_token_1111";
const TREG_TOKEN_V2 = "treg_live_m2c_alpha_secret_token_2222";

const FIXED_PRICE_001: TregPriceFetcher = async (endpoint) => ({
  endpoint,
  unitPriceUsd: 0.01,
  unitPriceMicro: 10_000,
  pricingModel: "fixed_per_call",
  sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
  verifiedAt: "2026-12-30T12:00:00.000Z",
});

function makeDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMockTransport(
  impl: (
    request: TregPaidTransportRequest,
    callIndex: number,
  ) => Promise<TregPaidTransportResponse> | TregPaidTransportResponse,
): TregPaidTransport & { requests: TregPaidTransportRequest[] } {
  const requests: TregPaidTransportRequest[] = [];
  return {
    requests,
    async callTreg(request) {
      const idx = requests.length;
      requests.push(request);
      return impl(request, idx);
    },
  };
}

function makeOkTregResponse(
  options: {
    costMicroHeader?: string | null;
    adsCount?: number;
    callId?: string;
  } = {},
): TregPaidTransportResponse {
  const adsCount = options.adsCount ?? 2;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-treg-call-id": options.callId ?? "call_m2c_test_001",
  };
  if (options.costMicroHeader !== null) {
    headers["x-treg-cost-micro"] = options.costMicroHeader ?? "10000";
  }
  const ads = Array.from({ length: adsCount }, (_, i) => ({
    ad_archive_id: `ad_${i + 1}`,
    headline: `Offer Headline ${i + 1}`,
    body: `Promo copy ${i + 1}`,
    cta_text: "Open Account",
    publisher_platforms: ["facebook", "instagram"],
    started_at: "2026-12-01T00:00:00Z",
  }));
  return {
    ok: true,
    status: 200,
    headers,
    text: JSON.stringify({ data: ads, total_count: adsCount }),
    latencyMs: 12,
    truncated: false,
    isBinary: false,
  };
}

async function fetchSingleActiveJob(
  boss: PgBoss,
): Promise<PgBoss.Job<TregPaidJobPayload>> {
  const jobs = await boss.fetch<TregPaidJobPayload>(TREG_PAID_QUEUE_NAME);
  expect(jobs).toHaveLength(1);
  return must(jobs[0], "active pg-boss job");
}

describe("M2c — Durable Paid Execution State Machine & 10-Case Crash-Injection Gate (Postgres 16 + pg-boss@10.4.2)", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let boss: PgBoss;

  beforeAll(async () => {
    harness = await createPgTestHarness({ poolMax: 10 });
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    boss = await harness.startPgBoss();
    await ensurePaidExecutionQueue(boss);
    db = createAppDb(harness.pool);
  });

  beforeEach(async () => {
    await harness.resetTables({ clearPgBoss: true });
    await seedWorkspaces(db);
    await saveConnectorSecret(
      db,
      WS_ALPHA,
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: TREG_TOKEN_V1,
      },
      VAULT_OPTS,
    );
  });

  afterAll(async () => {
    await harness.teardown();
  });

  // =========================================================================
  // CASE 1: Real boss.send(..., { db: txAdapter }) + post-send tx abort + null/throw
  // =========================================================================
  it("Case 1: real boss.send inside tx followed by post-send exception (or null/throw) rolls back pgboss_*.job, runs, attempts & keeps approval unconsumed", async () => {
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);
    const quote = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );

    expect(quote.inputsHashVersion).toBe(2);
    expect(quote.uncachedCalls).toBe(1);
    expect(quote.quotedTotalUsd).toBe(0.01);

    // 1a. REAL boss.send(..., { db: txAdapter }) inserts a real job row inside the tx,
    //     then an injected post-boss.send exception forces ROLLBACK!
    let insertedJobIdDuringTx: string | null = null;
    await expect(
      consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        boss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: quote.approvalTokenId,
          brandIds: [brandA.id],
        },
        {
          vaultOptions: VAULT_OPTS,
          priceFetcher: FIXED_PRICE_001,
          hooks: {
            afterBossSendBeforeCommit: async ({ jobId }) => {
              insertedJobIdDuringTx = jobId;
              throw new Error("SIMULATED_TX_ABORT_AFTER_REAL_BOSS_SEND");
            },
          },
        },
      ),
    ).rejects.toThrow("SIMULATED_TX_ABORT_AFTER_REAL_BOSS_SEND");

    expect(insertedJobIdDuringTx).toBeTruthy();

    // Verify 0 rows exist in real pgboss_<hex>.job table!
    const pgBossRows = await harness.pool.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM "${harness.pgBossSchema}"."job"`,
    );
    expect(pgBossRows.rows[0]?.cnt).toBe(0);

    // 1b. Simulated boss.send returning null
    const nullBoss: PaidBossProducer = {
      send: async () => null,
      cancel: async () => undefined,
    };
    await expect(
      consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        nullBoss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: quote.approvalTokenId,
          brandIds: [brandA.id],
        },
        { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
      ),
    ).rejects.toMatchObject({ code: "ENQUEUE_FAILED" });

    // Assert zero side-effects committed across all tables
    const [tokenAfter] = await db
      .select()
      .from(approvalTokens)
      .where(eq(approvalTokens.tokenId, quote.approvalTokenId));
    expect(tokenAfter?.consumedAt).toBeNull();
    expect(await db.select().from(runs)).toHaveLength(0);
    expect(await db.select().from(paidOperationAttempts)).toHaveLength(0);
    expect(await db.select().from(paidOperations)).toHaveLength(0);
    expect(await boss.getQueueSize(TREG_PAID_QUEUE_NAME)).toBe(0);

    // Because rollback kept the token unconsumed, real pg-boss enqueue still succeeds!
    const enqueued = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: quote.approvalTokenId,
        brandIds: [brandA.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    expect(enqueued.jobId).toBeTruthy();
    expect(enqueued.status).toBe("queued");
    expect(await boss.getQueueSize(TREG_PAID_QUEUE_NAME)).toBe(1);
  });

  // =========================================================================
  // CASE 2: Crash after enqueue before pickup + double-click + ownership/v1 guards
  // =========================================================================
  it("Case 2: crash after enqueue before worker pickup cancels real pg-boss job atomically (0 HTTP calls) + blocks double-click, v1 tokens & cross-workspace theft", async () => {
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);
    const baseNow = new Date("2026-12-30T12:00:00.000Z");

    const quote = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
      },
    );

    // Cross-workspace token theft rejected
    await saveConnectorSecret(
      db,
      WS_BETA,
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: TREG_TOKEN_V1,
      },
      VAULT_OPTS,
    );
    const betaProj = await seedBenchmarkProject(db, WS_BETA);
    await expect(
      consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        boss,
        WS_BETA,
        {
          projectId: betaProj.project.id,
          approvalTokenId: quote.approvalTokenId,
          brandIds: [betaProj.brandA.id],
        },
        {
          vaultOptions: VAULT_OPTS,
          priceFetcher: FIXED_PRICE_001,
          now: () => baseNow,
        },
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });

    // Legacy v1 approval token rejected
    const v1Quote = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
      },
    );
    await db
      .update(approvalTokens)
      .set({ inputsHashVersion: 1 })
      .where(eq(approvalTokens.tokenId, v1Quote.approvalTokenId));
    await expect(
      consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        boss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: v1Quote.approvalTokenId,
          brandIds: [brandA.id],
        },
        {
          vaultOptions: VAULT_OPTS,
          priceFetcher: FIXED_PRICE_001,
          now: () => baseNow,
        },
      ),
    ).rejects.toMatchObject({ code: "APPROVAL_VERSION_UNSUPPORTED" });

    // Concurrent double-click with SAME approval_token_id -> exactly 1 succeeds
    const settled = await Promise.allSettled([
      consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        boss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: quote.approvalTokenId,
          brandIds: [brandA.id],
          leaseMs: 60_000,
        },
        {
          vaultOptions: VAULT_OPTS,
          priceFetcher: FIXED_PRICE_001,
          now: () => baseNow,
        },
      ),
      consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        boss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: quote.approvalTokenId,
          brandIds: [brandA.id],
          leaseMs: 60_000,
        },
        {
          vaultOptions: VAULT_OPTS,
          priceFetcher: FIXED_PRICE_001,
          now: () => baseNow,
        },
      ),
    ]);
    const winner = settled.find((r) => r.status === "fulfilled");
    const loser = settled.find((r) => r.status === "rejected");
    expect(winner).toBeDefined();
    expect(loser).toBeDefined();
    expect((loser as PromiseRejectedResult).reason).toMatchObject({
      code: "APPROVAL_CONSUMED",
    });

    const enqueued = (
      winner as PromiseFulfilledResult<
        Awaited<ReturnType<typeof consumeApprovalAndEnqueuePaidRun>>
      >
    ).value;
    const afterExpiry = new Date(baseNow.getTime() + 120_000);

    // Crash after enqueue before pickup -> reconciler cancels queued pg-boss job atomically
    const reconciled = await reconcileStalePaidAttempts(harness.pool, boss, {
      workspaceId: WS_ALPHA,
      now: () => afterExpiry,
    });
    expect(reconciled.cancelledPreDispatchCount).toBe(1);
    expect(reconciled.results[0]).toMatchObject({
      previousStatus: "reserved",
      newStatus: "failed_not_charged",
      action: "cancelled_pre_dispatch",
      pgBossJobCancelled: true,
      runUpdated: true,
    });

    const bossJob = await boss.getJobById<TregPaidJobPayload>(
      TREG_PAID_QUEUE_NAME,
      enqueued.jobId,
      { includeArchive: false },
    );
    expect(bossJob?.state).toBe("cancelled");
    expect(await boss.fetch(TREG_PAID_QUEUE_NAME)).toHaveLength(0);

    const [runRow] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, enqueued.runId));
    expect(runRow?.status).toBe("failed");
    expect(runRow?.costStatus).toBe("not_charged");
    expect(runRow?.actualCostUsd).toBe(0);
    expect(runRow?.dispatchedAt).toBeNull();

    // Even if a late worker calls executePaidRunJob directly -> 0 HTTP calls!
    const transport = makeMockTransport(() => makeOkTregResponse());
    await executePaidRunJob(harness.pool, enqueued.jobPayload, {
      boss,
      transport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
      now: () => afterExpiry,
    });
    expect(transport.requests).toHaveLength(0);
  });

  // =========================================================================
  // CASE 3: Injected transaction failure after worker lock acquisition BEFORE dispatching commit
  // =========================================================================
  it("Case 3: injected tx failure after worker lock acquisition before dispatching commit leaves dispatched_at NULL (0 HTTP calls) and safely reconciles to not_charged", async () => {
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);
    const baseNow = new Date("2026-12-30T12:00:00.000Z");

    const quote = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
      },
    );
    const enqueued = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: quote.approvalTokenId,
        brandIds: [brandA.id],
        leaseMs: 60_000,
      },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
      },
    );

    const job = await fetchSingleActiveJob(boss);
    const transport = makeMockTransport(() => makeOkTregResponse());

    await expect(
      executePaidRunJob(harness.pool, job.data, {
        boss,
        expectedJobId: job.id,
        transport,
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
        hooks: {
          afterLockInDispatch: async () => {
            throw new Error("SIMULATED_DB_FAILURE_BEFORE_DISPATCH_COMMIT");
          },
        },
      }),
    ).rejects.toThrow("SIMULATED_DB_FAILURE_BEFORE_DISPATCH_COMMIT");

    expect(transport.requests).toHaveLength(0);
    const attemptId = must(enqueued.attempts[0]).attemptId;
    const [attemptAfterFail] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.id, attemptId));
    expect(attemptAfterFail?.status).toBe("reserved");
    expect(attemptAfterFail?.dispatchedAt).toBeNull();

    // Safe pre-dispatch reconciliation marks failed_not_charged ($0.00)
    const rec = await reconcileStalePaidAttempts(harness.pool, boss, {
      workspaceId: WS_ALPHA,
      now: () => new Date(baseNow.getTime() + 120_000),
    });
    expect(rec.cancelledPreDispatchCount).toBe(1);
    const [runRow] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, enqueued.runId));
    expect(runRow?.status).toBe("failed");
    expect(runRow?.costStatus).toBe("not_charged");
    expect(runRow?.actualCostUsd).toBe(0);
  });

  // =========================================================================
  // CASE 4: Pre-dispatch cache hit, credential drift, price-cap drift, expired-lease
  //         rejection, mutated-payload tampering (P0.3), non-active job (P0.4) & media_res:*
  // =========================================================================
  it("Case 4: pre-dispatch cache hit, credential/price drift, expired lease, mutated payload tampering, and non-active job state all prevent HTTP (0 calls) + protect media_res:*", async () => {
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );

    const mediaResKey = "media_res:ws-alpha:gen-test-001";
    await db.insert(collectorCache).values({
      workspaceId: WS_ALPHA,
      cacheKey: mediaResKey,
      capability: "media_reservation",
      provider: "media_cache",
      domain: "internal",
      payloadJson: { bytes: 1024 },
      fetchedAt: new Date("2026-01-01T00:00:00.000Z"),
      expiresAt: new Date("2026-01-01T01:00:00.000Z"),
    });

    // 4a. Non-active pg-boss job (state === 'created', NOT fetched) MUST be refused (P0.4)!
    const qNotActive = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enqNotActive = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qNotActive.approvalTokenId,
        brandIds: [brandA.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const transportNotActive = makeMockTransport(() => makeOkTregResponse());
    const notActiveOutcome = await executePaidOperationAttempt(
      harness.pool,
      {
        workspaceId: WS_ALPHA,
        projectId: project.id,
        runId: enqNotActive.runId,
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        attempt: must(enqNotActive.attempts[0]),
        expectedJobId: enqNotActive.jobId,
      },
      {
        boss,
        transport: transportNotActive,
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
      },
    );
    expect(notActiveOutcome.outcome).toBe("skipped_guard_failed");
    expect(transportNotActive.requests).toHaveLength(0);

    // 4b. Pre-dispatch cache hit on the now-fetched active job -> $0.00, 0 HTTP calls
    const activeJob4b = await fetchSingleActiveJob(boss);
    const opKeyA = makeTregCacheKey(
      ALLOWLISTED_TREG_ENDPOINT,
      "123456789012345",
      "FR",
    );
    await db.insert(collectorCache).values({
      workspaceId: WS_ALPHA,
      cacheKey: opKeyA,
      capability: "paid_ads",
      provider: "treg_meta_ads",
      domain: brandA.domain,
      payloadJson: {
        mode: "advertiser_snapshot",
        channel: "meta",
        country: "FR",
        metaPageId: "123456789012345",
        activeAdCount: 5,
        adsReturned: 5,
        truncated: false,
      },
      fetchedAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
    });

    const transport4b = makeMockTransport(() => makeOkTregResponse());
    const res4b = await executePaidRunJob(harness.pool, activeJob4b.data, {
      boss,
      expectedJobId: activeJob4b.id,
      transport: transport4b,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(transport4b.requests).toHaveLength(0);
    expect(res4b.costStatus).toBe("free");
    expect(res4b.actualCostUsd).toBe(0);
    expect(res4b.results[0]?.cached).toBe(true);

    // 4c. Mutated job payload target/price tampering MUST be rejected with 0 HTTP calls (P0.3)!
    const qTamper = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qTamper.approvalTokenId,
        brandIds: [brandB.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const tamperJob = await fetchSingleActiveJob(boss);
    const tamperedPayload: TregPaidJobPayload = {
      ...tamperJob.data,
      attempts: tamperJob.data.attempts.map((a) => ({
        ...a,
        metaPageId: "999999999999999", // Tampered target!
        unitPriceMicro: 500_000, // Tampered price cap!
      })),
    };
    const transportTamper = makeMockTransport(() => makeOkTregResponse());
    const tamperRes = await executePaidRunJob(harness.pool, tamperedPayload, {
      boss,
      expectedJobId: tamperJob.id,
      transport: transportTamper,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(transportTamper.requests).toHaveLength(0);
    expect(tamperRes.status).toBe("failed");
    expect(tamperRes.costStatus).toBe("not_charged");

    // 4d. Price-cap drift -> 0 HTTP calls
    const qPrice = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qPrice.approvalTokenId,
        brandIds: [brandB.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const priceJob = await fetchSingleActiveJob(boss);
    const transportPrice = makeMockTransport(() => makeOkTregResponse());
    const resPrice = await executePaidRunJob(harness.pool, priceJob.data, {
      boss,
      expectedJobId: priceJob.id,
      transport: transportPrice,
      vaultOptions: VAULT_OPTS,
      priceFetcher: async (ep) => ({
        endpoint: ep,
        unitPriceUsd: 0.05,
        unitPriceMicro: 50_000,
        pricingModel: "fixed_per_call",
        sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
        verifiedAt: new Date().toISOString(),
      }),
    });
    expect(transportPrice.requests).toHaveLength(0);
    expect(resPrice.status).toBe("failed");
    expect(resPrice.costStatus).toBe("not_charged");

    // 4e. Expired-lease dispatch rejection (P0.1) -> 0 HTTP calls
    const qExpiredLease = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enqExpiredLease = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qExpiredLease.approvalTokenId,
        brandIds: [brandB.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const expJob = await fetchSingleActiveJob(boss);
    // Expire attempt lease in Postgres before dispatch
    await db
      .update(paidOperationAttempts)
      .set({ leaseExpiresAt: new Date(Date.now() - 10_000) })
      .where(
        eq(
          paidOperationAttempts.id,
          must(enqExpiredLease.attempts[0]).attemptId,
        ),
      );
    const transportExp = makeMockTransport(() => makeOkTregResponse());
    const expOutcome = await executePaidOperationAttempt(
      harness.pool,
      {
        workspaceId: WS_ALPHA,
        projectId: project.id,
        runId: enqExpiredLease.runId,
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        attempt: must(enqExpiredLease.attempts[0]),
        expectedJobId: expJob.id,
      },
      {
        boss,
        transport: transportExp,
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
      },
    );
    expect(expOutcome.outcome).toBe("skipped_guard_failed");
    expect(transportExp.requests).toHaveLength(0);
    await reconcileStalePaidAttempts(harness.pool, boss, {
      workspaceId: WS_ALPHA,
    });

    // 4f. Credential-fingerprint drift -> 0 HTTP calls
    const qCred = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qCred.approvalTokenId,
        brandIds: [brandB.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const credJob = await fetchSingleActiveJob(boss);
    await saveConnectorSecret(
      db,
      WS_ALPHA,
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: TREG_TOKEN_V2,
      },
      VAULT_OPTS,
    );
    const transportCred = makeMockTransport(() => makeOkTregResponse());
    const resCred = await executePaidRunJob(harness.pool, credJob.data, {
      boss,
      expectedJobId: credJob.id,
      transport: transportCred,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(transportCred.requests).toHaveLength(0);
    expect(resCred.status).toBe("failed");
    expect(resCred.costStatus).toBe("not_charged");

    // 4g. Protected `media_res:*` cache key is NEVER evicted!
    await expect(
      evictWorkspacePaidCacheKey(db, WS_ALPHA, mediaResKey),
    ).rejects.toThrow(/protected media reservation key/i);
    await purgeExpiredPaidCacheEntries(db, WS_ALPHA, new Date());
    const [stillThere] = await db
      .select()
      .from(collectorCache)
      .where(
        and(
          eq(collectorCache.workspaceId, WS_ALPHA),
          eq(collectorCache.cacheKey, mediaResKey),
        ),
      );
    expect(stillThere).toBeDefined();
  });

  // =========================================================================
  // CASE 5: Crash between committing `dispatching` and issuing HTTP + pre-HTTP lease fence
  // =========================================================================
  it("Case 5: crash between committing dispatching and issuing HTTP (plus pre-HTTP lease expiry fence) -> 0 HTTP calls, conservatively uncertain (0 auto-retry)", async () => {
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );
    const baseNow = new Date("2026-12-30T12:00:00.000Z");

    const quote = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
      },
    );
    const enqueued = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: quote.approvalTokenId,
        brandIds: [brandA.id],
        leaseMs: 60_000,
      },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
      },
    );

    const job = await fetchSingleActiveJob(boss);
    const transport = makeMockTransport(() => makeOkTregResponse());

    await expect(
      executePaidRunJob(harness.pool, job.data, {
        boss,
        expectedJobId: job.id,
        transport,
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
        hooks: {
          afterDispatchCommitBeforeHttp: async () => {
            throw new Error("SIMULATED_PROCESS_CRASH_AFTER_DISPATCH_COMMIT");
          },
        },
      }),
    ).rejects.toThrow("SIMULATED_PROCESS_CRASH_AFTER_DISPATCH_COMMIT");

    await boss.fail(TREG_PAID_QUEUE_NAME, job.id, {
      message: "SIMULATED_PROCESS_CRASH_AFTER_DISPATCH_COMMIT",
    });
    const failedJob = await boss.getJobById(TREG_PAID_QUEUE_NAME, job.id, {
      includeArchive: false,
    });
    expect(failedJob?.state).toBe("failed");
    expect(failedJob?.retryLimit).toBe(0);
    expect(await boss.fetch(TREG_PAID_QUEUE_NAME)).toHaveLength(0);
    expect(transport.requests).toHaveLength(0);

    const attemptId = must(enqueued.attempts[0]).attemptId;
    const [attemptMid] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.id, attemptId));
    expect(attemptMid?.status).toBe("dispatching");
    expect(attemptMid?.dispatchedAt).not.toBeNull();

    const reconciled = await reconcileStalePaidAttempts(harness.pool, boss, {
      workspaceId: WS_ALPHA,
      now: () => new Date(baseNow.getTime() + 360_000),
    });
    expect(reconciled.markedUncertainCount).toBe(1);
    expect(reconciled.results[0]?.newStatus).toBe("uncertain");

    const [runAfter] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, enqueued.runId));
    expect(runAfter?.status).toBe("failed");
    expect(runAfter?.costStatus).toBe("uncertain");
    expect(runAfter?.actualCostUsd).toBeNull();

    // 5b. Pre-HTTP lease-deadline fence (P0.1): worker pauses past committed lease before HTTP -> 0 HTTP calls!
    const qPause = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qPause.approvalTokenId,
        brandIds: [brandB.id],
        leaseMs: 120,
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const pauseJob = await fetchSingleActiveJob(boss);
    const pauseTransport = makeMockTransport(() => makeOkTregResponse());
    const pauseOutcome = await executePaidOperationAttempt(
      harness.pool,
      {
        workspaceId: WS_ALPHA,
        projectId: project.id,
        runId: pauseJob.data.runId,
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        attempt: must(pauseJob.data.attempts[0]),
        expectedJobId: pauseJob.id,
      },
      {
        boss,
        transport: pauseTransport,
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        leaseMs: 120,
        hooks: {
          afterDispatchCommitBeforeHttp: async () => {
            await new Promise((r) => setTimeout(r, 180));
          },
        },
      },
    );
    expect(pauseTransport.requests).toHaveLength(0);
    expect(pauseOutcome.httpDispatched).toBe(false);
    expect(pauseOutcome.outcome).toBe("uncertain");
  });

  // =========================================================================
  // CASE 6: True worker death mid-HTTP + genuine lease expiry + P0.5 non-OK billing
  //         classifier + P1.5 transport error sanitization
  // =========================================================================
  it("Case 6: true worker death mid-HTTP (genuine lease expiry -> uncertain), strict non-OK billing classifier (408/429/positive-cost 403 -> uncertain; 401 -> not_charged), and transport error sanitization", async () => {
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );

    // 6a. True worker death mid-HTTP (attempt never reaches Phase 4 post-commit)
    //     + genuine Postgres lease expiry + reconciler -> uncertain + anti-reclaim!
    const qDeath = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qDeath.approvalTokenId,
        brandIds: [brandA.id],
        leaseMs: 180,
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const deathJob = await fetchSingleActiveJob(boss);
    const httpStarted = makeDeferred<void>();
    const neverFinishingTransport = makeMockTransport((req) => {
      httpStarted.resolve();
      return new Promise<TregPaidTransportResponse>((_resolve, reject) => {
        req.signal?.addEventListener(
          "abort",
          () => reject(new Error("LEASE_DEADLINE_ABORTED")),
          { once: true },
        );
      });
    });

    // Launch worker and simulate hard crash by throwing in afterHttpBeforePostCommit
    const deadWorkerPromise = executePaidRunJob(harness.pool, deathJob.data, {
      boss,
      expectedJobId: deathJob.id,
      transport: neverFinishingTransport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
      leaseMs: 180,
      httpTimeoutMs: 5_000, // Lease-deadline AbortSignal (180ms) MUST abort before 5000ms!
      hooks: {
        afterHttpBeforePostCommit: async () => {
          throw new Error("WORKER_DIED_MID_HTTP");
        },
      },
    }).catch((err: unknown) => err);

    await httpStarted.promise;
    const workerErr = await deadWorkerPromise;
    expect(workerErr).toBeInstanceOf(Error);
    expect(neverFinishingTransport.requests).toHaveLength(1);

    // P1.3: Explicitly fail the pg-boss job and assert zero retries (`retryCount === 0`, empty fetch)
    await boss.fail(TREG_PAID_QUEUE_NAME, deathJob.id, {
      message: "WORKER_DIED_MID_HTTP",
    });
    const failedDeathJob = await boss.getJobById(
      TREG_PAID_QUEUE_NAME,
      deathJob.id,
      { includeArchive: false },
    );
    expect(failedDeathJob?.state).toBe("failed");
    expect(failedDeathJob?.retryLimit).toBe(0);
    expect(failedDeathJob?.retryCount).toBe(0);
    expect(await boss.fetch(TREG_PAID_QUEUE_NAME)).toHaveLength(0);

    // Wait for genuine Postgres lease expiry (NO force: true!)
    await new Promise((r) => setTimeout(r, 80));
    const rec = await reconcileStalePaidAttempts(harness.pool, boss, {
      workspaceId: WS_ALPHA,
    });
    expect(rec.markedUncertainCount).toBe(1);

    // Anti-reclaim blocks next approval on brandA
    const qBlocked = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    await expect(
      consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        boss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: qBlocked.approvalTokenId,
          brandIds: [brandA.id],
        },
        { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
      ),
    ).rejects.toMatchObject({
      code: "UNCERTAIN_PENDING_RECONCILIATION",
      httpStatus: 409,
    });

    // 6b. P0.5: HTTP 401 WITHOUT billing header -> explicitly `failed_not_charged` (unlocks brandB)
    const q401 = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: q401.approvalTokenId,
        brandIds: [brandB.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const job401 = await fetchSingleActiveJob(boss);
    const res401 = await executePaidRunJob(harness.pool, job401.data, {
      boss,
      expectedJobId: job401.id,
      transport: makeMockTransport(() => ({
        ok: false,
        status: 401,
        headers: {},
        text: "Unauthorized",
        latencyMs: 5,
        truncated: false,
        isBinary: false,
      })),
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(res401.costStatus).toBe("not_charged");
    expect(res401.actualCostUsd).toBe(0);

    // 6c. P0.5: HTTP 408 Request Timeout -> MUST be `uncertain` (anti-reclaim active!)
    const q408 = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enq408 = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: q408.approvalTokenId,
        brandIds: [brandB.id],
        leaseMs: 100,
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const job408 = await fetchSingleActiveJob(boss);
    const res408 = await executePaidRunJob(harness.pool, job408.data, {
      boss,
      expectedJobId: job408.id,
      transport: makeMockTransport(() => ({
        ok: false,
        status: 408,
        headers: {},
        text: "Request Timeout",
        latencyMs: 5,
        truncated: false,
        isBinary: false,
      })),
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
      leaseMs: 100,
    });
    expect(res408.costStatus).toBe("uncertain");
    expect(res408.actualCostUsd).toBeNull();
    // Wait for short lease expiry & resolve so we can test 6d on brandB
    await new Promise((r) => setTimeout(r, 150));
    await resolveUncertainPaidAttempt(harness.pool, WS_ALPHA, {
      attemptId: must(enq408.attempts[0]).attemptId,
      resolution: "confirmed_not_charged",
      resolvedByUserId: "owner-1",
      actorRole: "owner",
      auditNote: "408 confirmed not billed",
    });

    // 6d. P0.5: HTTP 403 WITH positive X-Treg-Cost-Micro: 10000 MUST NOT discard cost -> `uncertain`!
    const q403Cost = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enq403Cost = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: q403Cost.approvalTokenId,
        brandIds: [brandB.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const job403Cost = await fetchSingleActiveJob(boss);
    const res403Cost = await executePaidRunJob(harness.pool, job403Cost.data, {
      boss,
      expectedJobId: job403Cost.id,
      transport: makeMockTransport(() => ({
        ok: false,
        status: 403,
        headers: { "x-treg-cost-micro": "10000" },
        text: "Forbidden after upstream charge",
        latencyMs: 8,
        truncated: false,
        isBinary: false,
      })),
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(res403Cost.costStatus).toBe("uncertain");
    expect(res403Cost.actualCostUsd).toBeNull();
    const [attempt403] = await db
      .select()
      .from(paidOperationAttempts)
      .where(
        eq(paidOperationAttempts.id, must(enq403Cost.attempts[0]).attemptId),
      );
    expect(attempt403?.status).toBe("uncertain");
    expect(attempt403?.unitPriceMicro).toBe(10_000);

    // 6e. P1.5: Transport error sanitization scrubs X-Treg-Token, PATs, and URL secrets!
    const leakedSecret = "treg_live_supersecret_9988776655";
    const leakedPat = "prc_pat_AbCdEfGhIjKlMnOpQrStUvWx";
    const sanitizedTransport = createSafeFetchTregTransport({
      safeFetchPort: async () => {
        throw new Error(
          `Socket reset for https://treg.to/call/test?api_key=secret123 with X-Treg-Token=${leakedSecret} and ${leakedPat}`,
        );
      },
    });
    const sanitizedRes = await sanitizedTransport.callTreg({
      url: "https://treg.to/call/virloai.meta-ads.library.advertiser?page_id=123&country=FR",
      method: "GET",
      headers: { "X-Treg-Token": leakedSecret },
      timeoutMs: 1_000,
      maxBytes: 100_000,
    });
    expect(sanitizedRes.ok).toBe(false);
    expect(sanitizedRes.error).toBeTruthy();
    expect(sanitizedRes.error).not.toContain(leakedSecret);
    expect(sanitizedRes.error).not.toContain(leakedPat);
    expect(sanitizedRes.error).not.toContain("secret123");
  });

  // =========================================================================
  // CASE 7: HTTP 200 without billing header + crash after HTTP 200 before DB commit
  //         + P0.2 orphaned active run recovery + P1.4 getPaidRunDetail
  // =========================================================================
  it("Case 7: HTTP 200 without billing header stays uncertain, crash after billed HTTP 200 prevents double-charge & renders in getPaidRunDetail, and orphaned active runs recover cleanly", async () => {
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );
    const baseNow = new Date("2026-12-30T12:00:00.000Z");

    // 7a. HTTP 200 WITHOUT X-Treg-Cost-Micro (`v041-hardening.test.ts:989`)
    const qNoHeader = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enqNoHeader = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qNoHeader.approvalTokenId,
        brandIds: [brandA.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const jobNoHeader = await fetchSingleActiveJob(boss);
    const noHeaderExec = await executePaidRunJob(
      harness.pool,
      jobNoHeader.data,
      {
        boss,
        expectedJobId: jobNoHeader.id,
        transport: makeMockTransport(() =>
          makeOkTregResponse({ costMicroHeader: null, adsCount: 1 }),
        ),
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
      },
    );
    expect(noHeaderExec.costStatus).toBe("uncertain");
    expect(noHeaderExec.actualCostUsd).toBeNull();
    expect(noHeaderExec.results[0]?.costSource).toBe("estimated_from_quote");

    const attemptNoHeaderId = must(enqNoHeader.attempts[0]).attemptId;
    const [attemptNoHeader] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.id, attemptNoHeaderId));
    expect(attemptNoHeader?.status).toBe("uncertain");

    // 7b. Crash after billed HTTP 200 BEFORE post-success DB commit -> 1 HTTP call, 0 retries, uncertain!
    const qCrash = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
      },
    );
    const enqCrash = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qCrash.approvalTokenId,
        brandIds: [brandB.id],
        leaseMs: 60_000,
      },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
      },
    );
    const crashJob = await fetchSingleActiveJob(boss);
    const crashTransport = makeMockTransport(() =>
      makeOkTregResponse({ costMicroHeader: "10000" }),
    );
    await expect(
      executePaidRunJob(harness.pool, crashJob.data, {
        boss,
        expectedJobId: crashJob.id,
        transport: crashTransport,
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        now: () => baseNow,
        hooks: {
          afterHttpBeforePostCommit: async () => {
            throw new Error("CRASH_AFTER_BILLED_200_BEFORE_COMMIT");
          },
        },
      }),
    ).rejects.toThrow("CRASH_AFTER_BILLED_200_BEFORE_COMMIT");

    await boss.fail(TREG_PAID_QUEUE_NAME, crashJob.id, {
      message: "CRASH_AFTER_BILLED_200_BEFORE_COMMIT",
    });
    expect(crashTransport.requests).toHaveLength(1);
    expect(await boss.fetch(TREG_PAID_QUEUE_NAME)).toHaveLength(0);

    const recCrash = await reconcileStalePaidAttempts(harness.pool, boss, {
      workspaceId: WS_ALPHA,
      now: () => new Date(baseNow.getTime() + 360_000),
    });
    expect(recCrash.markedUncertainCount).toBe(1);

    // P1.4: Even with 0 observations written for the crashed target, `getPaidRunDetail`
    // reconstructs the crashed target accurately from durable `paid_operation_attempts`!
    const crashedDetail = await getPaidRunDetail(db, WS_ALPHA, enqCrash.runId);
    expect(crashedDetail?.observations).toHaveLength(0);
    expect(crashedDetail?.result.results).toHaveLength(1);
    expect(crashedDetail?.result.results[0]).toMatchObject({
      brandId: brandB.id,
      attemptStatus: "uncertain",
      costStatus: "uncertain",
    });

    // 7c. P0.2: Orphaned active run recovery (both terminal-attempts orphan AND 0-attempt cached orphan)
    // Simulate a run whose attempts are all already `completed` while `runs.status` is stuck in `running`:
    await resolveUncertainPaidAttempt(
      harness.pool,
      WS_ALPHA,
      {
        attemptId: must(enqCrash.attempts[0]).attemptId,
        resolution: "confirmed_charged",
        confirmedCostMicro: 10_000,
        resolvedByUserId: "owner-1",
        actorRole: "owner",
        auditNote: "Confirmed charge on Treg invoice #101",
      },
      { now: () => new Date(baseNow.getTime() + 400_000) },
    );
    await db
      .update(runs)
      .set({ status: "running", completedAt: null })
      .where(eq(runs.id, enqCrash.runId));

    // Also seed an orphaned 0-attempt cached `layer2_treg` run stuck in `queued` past grace window:
    const orphanCachedRunId = "00000000-0000-4000-8000-000000000777";
    await db.insert(runs).values({
      id: orphanCachedRunId,
      projectId: project.id,
      status: "queued",
      layerScope: "layer2_treg",
      inputsSnapshotJson: { projectId: project.id, country: "FR", brands: [] },
      quotedCostUsd: 0,
      actualCostUsd: null,
      costStatus: "free",
      progressJson: {},
      revision: 0,
      startedAt: baseNow,
      updatedAt: baseNow,
      dispatchedAt: null,
      completedAt: null,
    });

    const orphanRec = await reconcileStalePaidAttempts(harness.pool, boss, {
      workspaceId: WS_ALPHA,
      now: () => new Date(baseNow.getTime() + 500_000),
    });
    expect(orphanRec.recoveredOrphanRunsCount).toBe(2);
    expect(orphanRec.recoveredOrphanRunIds).toEqual(
      expect.arrayContaining([enqCrash.runId, orphanCachedRunId]),
    );

    const [recoveredCompletedRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, enqCrash.runId));
    expect(recoveredCompletedRun?.status).toBe("completed");
    expect(recoveredCompletedRun?.costStatus).toBe("confirmed");
    expect(recoveredCompletedRun?.actualCostUsd).toBe(0.01);

    const [recoveredCachedRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, orphanCachedRunId));
    expect(recoveredCachedRun?.status).toBe("failed");
    expect(recoveredCachedRun?.costStatus).toBe("free");
    expect(recoveredCachedRun?.actualCostUsd).toBe(0);
  });

  // =========================================================================
  // CASE 8: True two-connection concurrent race of TWO DISTINCT valid approval tokens
  //         + P1.2 in-tx credential rotation freshness check
  // =========================================================================
  it("Case 8: true two-connection concurrent race of two distinct valid approval tokens for same operation_key -> exact 1 succeeds, 1 rejected 409 DUPLICATE_IN_FLIGHT, exact 1 HTTP call", async () => {
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);

    const pool1 = harness.createPool({ max: 2, application_name: "m2c_race1" });
    const pool2 = harness.createPool({ max: 2, application_name: "m2c_race2" });

    // Mint TWO distinct valid approval tokens for the exact same brand/operation_key
    const q1 = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const q2 = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    expect(q1.approvalTokenId).not.toBe(q2.approvalTokenId);

    const settled = await Promise.allSettled([
      consumeApprovalAndEnqueuePaidRun(
        pool1,
        boss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: q1.approvalTokenId,
          brandIds: [brandA.id],
        },
        { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
      ),
      consumeApprovalAndEnqueuePaidRun(
        pool2,
        boss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: q2.approvalTokenId,
          brandIds: [brandA.id],
        },
        { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
      ),
    ]);

    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "DUPLICATE_IN_FLIGHT",
      httpStatus: 409,
    });

    // Winner executes exact 1 HTTP call with canonical workspace-scoped Idempotency-Key (P0.1)
    const job = await fetchSingleActiveJob(boss);
    const transport = makeMockTransport(() => makeOkTregResponse());
    const execRes = await executePaidRunJob(harness.pool, job.data, {
      boss,
      expectedJobId: job.id,
      transport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(transport.requests).toHaveLength(1);
    expect(transport.requests[0]?.headers["Idempotency-Key"]).toBe(
      makeOperationIdempotencyKey(
        WS_ALPHA,
        must(job.data.attempts[0]).operationKey,
      ),
    );
    expect(execRes.status).toBe("completed");
    expect(execRes.costStatus).toBe("confirmed");
    expect(execRes.actualCostUsd).toBe(0.01);

    // P1.2: Rotating vault secret before consumption rejects stale approval inside tx
    const qRotate = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    await saveConnectorSecret(
      db,
      WS_ALPHA,
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: TREG_TOKEN_V2,
      },
      VAULT_OPTS,
    );
    await expect(
      consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        boss,
        WS_ALPHA,
        {
          projectId: project.id,
          approvalTokenId: qRotate.approvalTokenId,
          brandIds: [brandA.id],
        },
        { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
      ),
    ).rejects.toMatchObject({ code: "CREDENTIAL_CHANGED", httpStatus: 409 });
  });

  // =========================================================================
  // CASE 9: Hung worker with GENUINE lease expiry (NO force: true!) + pg_blocking_pids()
  //         verification in BOTH directions + post-HTTP stale-worker fencing
  // =========================================================================
  it("Case 9: hung worker with genuine DB lease expiry (no force: true) and pg_blocking_pids() verification serializes cleanly & fences stale post-HTTP writes", async () => {
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );
    const workerAppName = `m2c_worker_${harness.suiteHex.slice(0, 8)}`;
    const reconcilerAppName = `m2c_reconcile_${harness.suiteHex.slice(0, 8)}`;
    const workerPool = harness.createPool({
      max: 2,
      application_name: workerAppName,
    });
    const reconcilerPool = harness.createPool({
      max: 2,
      application_name: reconcilerAppName,
    });

    // ---- Direction A: Reconciler wins lock on genuinely expired attempt (NO force: true!) -> worker blocks (pg_blocking_pids verified) -> 0 HTTP calls ----
    const qA = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enqA = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qA.approvalTokenId,
        brandIds: [brandA.id],
        leaseMs: 120,
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const jobA = await fetchSingleActiveJob(boss);
    // Wait for genuine Postgres DB clock to pass lease_expires_at!
    await new Promise((r) => setTimeout(r, 170));

    const recLocked = makeDeferred<void>();
    const releaseRec = makeDeferred<void>();
    const transportA = makeMockTransport(() => makeOkTregResponse());

    const reconcilePromiseA = reconcileStalePaidAttempts(reconcilerPool, boss, {
      workspaceId: WS_ALPHA,
      hooks: {
        afterLockInReconcile: async () => {
          recLocked.resolve();
          await releaseRec.promise;
        },
      },
    });

    await recLocked.promise;
    const recPidRes = await harness.pool.query<{ pid: number }>(
      `SELECT pid::int AS pid FROM pg_stat_activity
       WHERE datname = current_database()
         AND application_name = $1
         AND state = 'idle in transaction'
       LIMIT 1`,
      [reconcilerAppName],
    );
    const reconcilerPid = must(recPidRes.rows[0]?.pid, "reconcilerPid");

    const workerPromiseA = executePaidOperationAttempt(
      workerPool,
      {
        workspaceId: WS_ALPHA,
        projectId: project.id,
        runId: enqA.runId,
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        attempt: must(enqA.attempts[0]),
        expectedJobId: jobA.id,
      },
      {
        boss,
        transport: transportA,
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
      },
    );

    try {
      await waitForPgLockWait(harness.pool, workerAppName, {
        expectedBlockerPid: reconcilerPid,
      });
    } finally {
      releaseRec.resolve();
    }
    const [recResA, workerResA] = await Promise.all([
      reconcilePromiseA,
      workerPromiseA,
    ]);

    expect(recResA.cancelledPreDispatchCount).toBe(1);
    expect(workerResA.outcome).toBe("skipped_guard_failed");
    expect(workerResA.httpDispatched).toBe(false);
    expect(transportA.requests).toHaveLength(0);

    // ---- Direction B: Worker commits dispatching (short real leaseMs=220ms) while hung in HTTP ->
    //      genuine DB lease expires (NO force: true!) -> reconciler marks uncertain ->
    //      late HTTP 200 response from hung worker is FENCED OUT in Phase 4! ----
    const qB = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enqB = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qB.approvalTokenId,
        brandIds: [brandB.id],
        leaseMs: 5_000,
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const jobB = await fetchSingleActiveJob(boss);

    const workerLocked = makeDeferred<void>();
    const releaseWorkerLock = makeDeferred<void>();
    const httpGate = makeDeferred<void>();
    // Transport deliberately ignores AbortSignal to simulate a hung/zombie worker returning late after lease expiry!
    const transportB = makeMockTransport(async () => {
      await httpGate.promise;
      return makeOkTregResponse({ costMicroHeader: "10000" });
    });

    const workerPromiseB = executePaidOperationAttempt(
      workerPool,
      {
        workspaceId: WS_ALPHA,
        projectId: project.id,
        runId: enqB.runId,
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        attempt: must(enqB.attempts[0]),
        expectedJobId: jobB.id,
      },
      {
        boss,
        transport: transportB,
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
        leaseMs: 220, // Short genuine Postgres lease!
        hooks: {
          afterLockInDispatch: async () => {
            workerLocked.resolve();
            await releaseWorkerLock.promise;
          },
        },
      },
    );

    await workerLocked.promise;
    const workerPidRes = await harness.pool.query<{ pid: number }>(
      `SELECT pid::int AS pid FROM pg_stat_activity
       WHERE datname = current_database()
         AND application_name = $1
         AND state = 'idle in transaction'
       LIMIT 1`,
      [workerAppName],
    );
    const workerPid = must(workerPidRes.rows[0]?.pid, "workerPid");

    // Start reconciler while worker holds dispatch lock -> verify `pg_blocking_pids()` lock serialization
    const reconcileProbe = reconcilePaidAttempt(
      reconcilerPool,
      boss,
      WS_ALPHA,
      must(enqB.attempts[0]).attemptId,
      { force: false }, // Genuine non-forced check!
    );
    try {
      await waitForPgLockWait(harness.pool, reconcilerAppName, {
        expectedBlockerPid: workerPid,
      });
    } finally {
      releaseWorkerLock.resolve();
    }
    // Right after dispatch commit, lease is still fresh -> non-forced reconciler sees `noop_not_stale`!
    const probeRes = await reconcileProbe;
    expect(probeRes.action).toBe("noop_not_stale");

    // Wait for genuine Postgres DB lease expiry (>220ms) while worker is hung in HTTP!
    await new Promise((r) => setTimeout(r, 270));

    // Genuine non-forced reconciler now sees expired `dispatching` lease -> transitions to `uncertain`!
    const recResB = await reconcileStalePaidAttempts(reconcilerPool, boss, {
      workspaceId: WS_ALPHA,
    });
    expect(recResB.markedUncertainCount).toBe(1);
    expect(recResB.results[0]?.newStatus).toBe("uncertain");

    // Now zombie worker finishes HTTP late -> Phase 4 MUST fence it out (0 observations written, status stays `uncertain`)!
    httpGate.resolve();
    const workerResB = await workerPromiseB;
    expect(transportB.requests).toHaveLength(1);
    expect(workerResB.outcome).toBe("uncertain");

    const obsB = await db
      .select()
      .from(observations)
      .where(eq(observations.runId, enqB.runId));
    expect(obsB).toHaveLength(0);

    const [opB] = await db
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, WS_ALPHA),
          eq(paidOperations.operationKey, must(enqB.attempts[0]).operationKey),
        ),
      );
    expect(opB?.status).toBe("uncertain");
  });

  // =========================================================================
  // CASE 10: Multi-target run (partial failure + partial cache + shared-job sibling
  //          cancellation) + multi-operation concurrent project deletion (2+ ops) +
  //          P0.1/P1.3 owner resolution audit persistence & strict validation
  // =========================================================================
  it("Case 10: multi-target partial failure, partial-cache run, shared-job sibling cancel, multi-op project delete (0 deadlocks), and strict owner resolution with durable audit", async () => {
    const deleteAppName = `m2c_delete_${harness.suiteHex.slice(0, 8)}`;
    const reconcileAppName = `m2c_rec10_${harness.suiteHex.slice(0, 8)}`;
    const deletePool = harness.createPool({
      max: 2,
      application_name: deleteAppName,
    });
    const reconcilePool = harness.createPool({
      max: 2,
      application_name: reconcileAppName,
    });

    // ---- 10a: Multi-target single paid run (Target 1 succeeds, Target 2 times out) ----
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );
    const qMulti = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id, brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    expect(qMulti.uncachedCalls).toBe(2);
    expect(qMulti.quotedTotalUsd).toBe(0.02);

    const enqMulti = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: qMulti.approvalTokenId,
        brandIds: [brandA.id, brandB.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const multiJob = await fetchSingleActiveJob(boss);
    const multiTransport = makeMockTransport((_req, idx) => {
      if (idx === 0) {
        return makeOkTregResponse({ costMicroHeader: "10000", adsCount: 3 });
      }
      return {
        ok: false,
        status: 0,
        headers: {},
        text: "",
        latencyMs: 50,
        truncated: false,
        isBinary: false,
        error: "ECONNRESET mid-response",
      };
    });

    const multiExec = await executePaidRunJob(harness.pool, multiJob.data, {
      boss,
      expectedJobId: multiJob.id,
      transport: multiTransport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(multiTransport.requests).toHaveLength(2);
    expect(multiExec.costStatus).toBe("uncertain");
    expect(multiExec.actualCostUsd).toBeNull();

    // Target 1 is cached & completed; Target 2 is `uncertain` with anti-reclaim lock
    const attempt1 = must(enqMulti.attempts[0]);
    const attempt2 = must(enqMulti.attempts[1]);
    const [cache1] = await db
      .select()
      .from(collectorCache)
      .where(
        and(
          eq(collectorCache.workspaceId, WS_ALPHA),
          eq(collectorCache.cacheKey, attempt1.operationKey),
        ),
      );
    expect(cache1).toBeDefined();

    const [op1] = await db
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, WS_ALPHA),
          eq(paidOperations.operationKey, attempt1.operationKey),
        ),
      );
    const [op2] = await db
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, WS_ALPHA),
          eq(paidOperations.operationKey, attempt2.operationKey),
        ),
      );
    expect(op1?.status).toBe("completed");
    expect(op2?.status).toBe("uncertain");

    // ---- 10b: Partial-cache run (Brand 1 cached + Brand 3 uncached -> 1 HTTP call, confirmed $0.01) ----
    const partialProj = await createProject(db, WS_ALPHA, {
      name: "Partial Cache Project",
      country: "FR",
      brands: [
        {
          name: "CachedBank",
          domain: "cached.fr",
          overrides: { metaPageId: attempt1.metaPageId }, // Same cached page!
        },
        {
          name: "FreshBank",
          domain: "fresh.fr",
          overrides: { metaPageId: "777777777777777" },
        },
      ],
    });
    const qPartial = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: partialProj.id },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    expect(qPartial.cachedCalls).toBe(1);
    expect(qPartial.uncachedCalls).toBe(1);
    expect(qPartial.quotedTotalUsd).toBe(0.01);

    await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: partialProj.id,
        approvalTokenId: qPartial.approvalTokenId,
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const partialJob = await fetchSingleActiveJob(boss);
    const partialTransport = makeMockTransport(() =>
      makeOkTregResponse({ costMicroHeader: "10000", adsCount: 4 }),
    );
    const partialExec = await executePaidRunJob(harness.pool, partialJob.data, {
      boss,
      expectedJobId: partialJob.id,
      transport: partialTransport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(partialTransport.requests).toHaveLength(1);
    expect(partialExec.status).toBe("completed");
    expect(partialExec.costStatus).toBe("confirmed");
    expect(partialExec.actualCostUsd).toBe(0.01);
    expect(partialExec.results).toHaveLength(2);

    // ---- 10c: Multi-target shared-job cancellation (P0.4) ----
    const cancelProj = await createProject(db, WS_ALPHA, {
      name: "Shared Job Cancel Project",
      country: "FR",
      brands: [
        {
          name: "Sib1",
          domain: "sib1.fr",
          overrides: { metaPageId: "111000111000" },
        },
        {
          name: "Sib2",
          domain: "sib2.fr",
          overrides: { metaPageId: "222000222000" },
        },
      ],
    });
    const qSib = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: cancelProj.id },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enqSib = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: cancelProj.id,
        approvalTokenId: qSib.approvalTokenId,
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    expect(enqSib.attempts).toHaveLength(2);

    const sibRec = await reconcilePaidAttempt(
      harness.pool,
      boss,
      WS_ALPHA,
      must(enqSib.attempts[0]).attemptId,
      { force: true },
    );
    expect(sibRec.pgBossJobCancelled).toBe(true);
    expect(sibRec.cancelledSiblingAttemptIds).toEqual([
      must(enqSib.attempts[1]).attemptId,
    ]);

    const [sib2After] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.id, must(enqSib.attempts[1]).attemptId));
    expect(sib2After?.status).toBe("failed_not_charged");
    const [sibRunAfter] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, enqSib.runId));
    expect(sibRunAfter?.status).toBe("failed");
    expect(sibRunAfter?.costStatus).toBe("not_charged");
    expect(sibRunAfter?.actualCostUsd).toBe(0);

    // Late worker executing the cancelled multi-target payload breaks immediately with 0 HTTP calls!
    const lateSibTransport = makeMockTransport(() => makeOkTregResponse());
    await executePaidRunJob(harness.pool, enqSib.jobPayload, {
      boss,
      expectedJobId: enqSib.jobId,
      transport: lateSibTransport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(lateSibTransport.requests).toHaveLength(0);

    // ---- 10d: Multi-operation concurrent project deletion (2+ ops in same project, P1.1)
    //           vs paid reconciliation + durable P1.3 audit retention + P0.1 lease check ----
    const delProj = await createProject(db, WS_ALPHA, {
      name: "Multi-Op Delete Project",
      country: "FR",
      brands: [
        {
          name: "DelBank1",
          domain: "del1.fr",
          overrides: { metaPageId: "333000333001" },
        },
        {
          name: "DelBank2",
          domain: "del2.fr",
          overrides: { metaPageId: "333000333002" },
        },
      ],
    });
    const qDel = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: delProj.id },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enqDel = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: delProj.id,
        approvalTokenId: qDel.approvalTokenId,
        leaseMs: 120,
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const delJob = await fetchSingleActiveJob(boss);
    const delAttempt1 = must(enqDel.attempts[0]);
    const delAttempt2 = must(enqDel.attempts[1]);

    // Move Attempt 1 into `dispatching` (`dispatched_at IS NOT NULL`, short lease 120ms)
    await expect(
      executePaidOperationAttempt(
        harness.pool,
        {
          workspaceId: WS_ALPHA,
          projectId: delProj.id,
          runId: enqDel.runId,
          endpoint: ALLOWLISTED_TREG_ENDPOINT,
          attempt: delAttempt1,
          expectedJobId: delJob.id,
        },
        {
          boss,
          transport: makeMockTransport(() => makeOkTregResponse()),
          vaultOptions: VAULT_OPTS,
          priceFetcher: FIXED_PRICE_001,
          leaseMs: 120,
          hooks: {
            afterDispatchCommitBeforeHttp: async () => {
              throw new Error("CRASH_FOR_CASE_10D");
            },
          },
        },
      ),
    ).rejects.toThrow("CRASH_FOR_CASE_10D");

    const recLocked = makeDeferred<void>();
    const releaseRec = makeDeferred<void>();

    const reconcilePromise = reconcilePaidAttempt(
      reconcilePool,
      boss,
      WS_ALPHA,
      delAttempt1.attemptId,
      {
        force: true,
        hooks: {
          afterLockInReconcile: async () => {
            recLocked.resolve();
            await releaseRec.promise;
          },
        },
      },
    );

    await recLocked.promise;
    const recPidRes = await harness.pool.query<{ pid: number }>(
      `SELECT pid::int AS pid FROM pg_stat_activity
       WHERE datname = current_database()
         AND application_name = $1
         AND state = 'idle in transaction'
       LIMIT 1`,
      [reconcileAppName],
    );
    const recPid = must(recPidRes.rows[0]?.pid, "recPid");

    const deleteDb = createAppDb(deletePool);
    const deletePromise = deleteDb
      .delete(projects)
      .where(
        and(eq(projects.id, delProj.id), eq(projects.workspaceId, WS_ALPHA)),
      )
      .execute();

    try {
      await waitForPgLockWait(harness.pool, deleteAppName, {
        expectedBlockerPid: recPid,
      });
    } finally {
      releaseRec.resolve();
    }
    const [recResult] = await Promise.all([reconcilePromise, deletePromise]);
    expect(recResult.newStatus).toBe("uncertain");

    // Audit rows for BOTH operations survived project deletion with `project_id = NULL, run_id = NULL`!
    const [auditAttempt1] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.id, delAttempt1.attemptId));
    const [auditAttempt2] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.id, delAttempt2.attemptId));
    expect(auditAttempt1?.projectId).toBeNull();
    expect(auditAttempt1?.runId).toBeNull();
    expect(auditAttempt1?.status).toBe("uncertain");
    expect(auditAttempt2?.projectId).toBeNull();
    expect(auditAttempt2?.runId).toBeNull();

    // P1.3 strict validation: non-owner rejected 403, missing/negative confirmedCostMicro rejected 400
    await expect(
      resolveUncertainPaidAttempt(harness.pool, WS_ALPHA, {
        attemptId: delAttempt1.attemptId,
        resolution: "confirmed_not_charged",
        resolvedByUserId: "user-editor-1",
        actorRole: "editor",
        auditNote: "Editor forbidden",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", httpStatus: 403 });

    await expect(
      resolveUncertainPaidAttempt(harness.pool, WS_ALPHA, {
        attemptId: delAttempt1.attemptId,
        resolution: "confirmed_charged",
        resolvedByUserId: "user-owner-1",
        actorRole: "owner",
        auditNote: "Missing explicit amount must fail",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_RESOLUTION_STATE",
      httpStatus: 400,
    });

    await expect(
      resolveUncertainPaidAttempt(harness.pool, WS_ALPHA, {
        attemptId: delAttempt1.attemptId,
        resolution: "confirmed_charged",
        confirmedCostMicro: -500,
        resolvedByUserId: "user-owner-1",
        actorRole: "owner",
        auditNote: "Negative amount must fail",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_RESOLUTION_STATE",
      httpStatus: 400,
    });

    // P0.1: `confirmed_not_charged` MUST reject while attempt lease is still active!
    await db
      .update(paidOperationAttempts)
      .set({ leaseExpiresAt: new Date(Date.now() + 60_000) })
      .where(eq(paidOperationAttempts.id, delAttempt1.attemptId));
    await expect(
      resolveUncertainPaidAttempt(harness.pool, WS_ALPHA, {
        attemptId: delAttempt1.attemptId,
        resolution: "confirmed_not_charged",
        resolvedByUserId: "user-owner-1",
        actorRole: "owner",
        auditNote: "Too early while lease active",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_RESOLUTION_STATE",
      httpStatus: 409,
    });

    // Once lease has expired, owner resolution succeeds and persists `resolution_audit_json` durably on BOTH tables!
    await db
      .update(paidOperationAttempts)
      .set({ leaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(paidOperationAttempts.id, delAttempt1.attemptId));

    const resolved = await resolveUncertainPaidAttempt(harness.pool, WS_ALPHA, {
      attemptId: delAttempt1.attemptId,
      resolution: "confirmed_not_charged",
      resolvedByUserId: "user-owner-1",
      actorRole: "owner",
      auditNote: "Verified zero charge in Treg billing console.",
    });
    expect(resolved.newStatus).toBe("failed_not_charged");
    expect(resolved.antiReclaimCleared).toBe(true);
    expect(resolved.runUpdated).toBe(false);

    const [persistedAttemptAudit] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.id, delAttempt1.attemptId));
    const [persistedOpAudit] = await db
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, WS_ALPHA),
          eq(paidOperations.operationKey, delAttempt1.operationKey),
        ),
      );
    expect(persistedAttemptAudit?.resolutionAuditJson).toMatchObject({
      resolution: "confirmed_not_charged",
      confirmedCostMicro: 0,
      resolvedByUserId: "user-owner-1",
      actorRole: "owner",
      auditNote: "Verified zero charge in Treg billing console.",
    });
    expect(persistedOpAudit?.resolutionAuditJson).toMatchObject({
      resolution: "confirmed_not_charged",
      resolvedByUserId: "user-owner-1",
    });

    // Multi-op stress test: 5 concurrent cycles of 2-op project delete vs parallel reconciles -> 0 deadlocks!
    for (let i = 0; i < 5; i += 1) {
      const stressProj = await createProject(db, WS_ALPHA, {
        name: `Multi-Op Stress ${i}`,
        country: "FR",
        brands: [
          {
            name: `StressA ${i}`,
            domain: `stress-a-${i}.fr`,
            overrides: { metaPageId: `55500000100${i}` },
          },
          {
            name: `StressB ${i}`,
            domain: `stress-b-${i}.fr`,
            overrides: { metaPageId: `55500000200${i}` },
          },
        ],
      });
      const sq = await quotePaidTregEnrichment(
        db,
        WS_ALPHA,
        { projectId: stressProj.id },
        { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
      );
      const se = await consumeApprovalAndEnqueuePaidRun(
        harness.pool,
        boss,
        WS_ALPHA,
        {
          projectId: stressProj.id,
          approvalTokenId: sq.approvalTokenId,
        },
        { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
      );
      await Promise.all([
        deleteDb
          .delete(projects)
          .where(
            and(
              eq(projects.id, stressProj.id),
              eq(projects.workspaceId, WS_ALPHA),
            ),
          )
          .execute(),
        reconcilePaidAttempt(
          reconcilePool,
          boss,
          WS_ALPHA,
          must(se.attempts[0]).attemptId,
          { force: true },
        ),
        reconcilePaidAttempt(
          reconcilePool,
          boss,
          WS_ALPHA,
          must(se.attempts[1]).attemptId,
          { force: true },
        ),
      ]);
    }
  });

  // =========================================================================
  // Carry-Over M1b + P1.6: pg-harness.ts teardown awaits in-flight migrations & pg-boss
  // =========================================================================
  it("Carry-Over M1b + P1.6: pg-harness.ts teardown awaits in-flight runMigrations() and startPgBoss() cleanly without swallowing genuine errors or leaking schemas", async () => {
    const tempHarness = await createPgTestHarness();
    const migPromise = tempHarness
      .runMigrations(PERCA_MIGRATIONS_DIR)
      .catch(() => undefined);
    const bossPromise = tempHarness.startPgBoss().catch(() => undefined);

    await tempHarness.teardown();
    await Promise.allSettled([migPromise, bossPromise]);

    const schemaCheck = await harness.pool.query<{ schema_name: string }>(
      `SELECT schema_name
       FROM information_schema.schemata
       WHERE schema_name = ANY($1::text[])`,
      [[tempHarness.suiteSchema, tempHarness.pgBossSchema]],
    );
    expect(schemaCheck.rows).toEqual([]);
  });

  // =========================================================================
  // P0.2 Regression: Outer target loop stops immediately on Target A lease loss
  // =========================================================================
  it("P0.2 Regression: losing lease on Target A stops outer loop immediately so Target B executes 0 HTTP calls even while its reservation & job stay active", async () => {
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );
    const quote = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: project.id, brandIds: [brandA.id, brandB.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const enqueued = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: quote.approvalTokenId,
        brandIds: [brandA.id, brandB.id],
        leaseMs: 60_000, // Target B stays valid for 60s
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    expect(enqueued.attempts).toHaveLength(2);
    const job = await fetchSingleActiveJob(boss);

    const transport = makeMockTransport(() => makeOkTregResponse());
    let targetAPaused = false;
    await executePaidRunJob(harness.pool, job.data, {
      boss,
      expectedJobId: job.id,
      transport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
      leaseMs: 120, // Short dispatch lease for Target A
      hooks: {
        afterDispatchCommitBeforeHttp: async ({ attemptId }) => {
          if (attemptId === must(enqueued.attempts[0]).attemptId) {
            targetAPaused = true;
            // Pause past Target A's 120ms lease so Target A triggers pre-HTTP lease loss (`stopExecution: true`)!
            await new Promise((r) => setTimeout(r, 180));
          }
        },
      },
    });

    expect(targetAPaused).toBe(true);
    // Neither Target A (lease-fenced pre-HTTP) nor Target B (stopped immediately on `stopExecution`) ran HTTP!
    expect(transport.requests).toHaveLength(0);

    const [attemptB] = await db
      .select()
      .from(paidOperationAttempts)
      .where(
        eq(paidOperationAttempts.id, must(enqueued.attempts[1]).attemptId),
      );
    expect(attemptB?.status).toBe("reserved");
    expect(attemptB?.dispatchedAt).toBeNull();
  });

  // =========================================================================
  // P0.3 Regression: Unauthorized cached-operation & fully-cached finalization guards
  // =========================================================================
  it("P0.3 Regression: omitted expectedJobId, cancelled pg-boss job, and cross-workspace cached payloads write 0 observations and leave run untouched", async () => {
    const { project: alphaProj, brandA: alphaBrand } =
      await seedBenchmarkProject(db, WS_ALPHA);
    await saveConnectorSecret(
      db,
      WS_BETA,
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: TREG_TOKEN_V1,
      },
      VAULT_OPTS,
    );
    const { project: betaProj, brandA: betaBrand } = await seedBenchmarkProject(
      db,
      WS_BETA,
    );

    // Seed workspace-scoped paid cache ONLY in WS_ALPHA
    const sharedOpKey = makeTregCacheKey(
      ALLOWLISTED_TREG_ENDPOINT,
      "123456789012345",
      "FR",
    );
    await db.insert(collectorCache).values({
      workspaceId: WS_ALPHA,
      cacheKey: sharedOpKey,
      capability: "paid_ads",
      provider: "treg_meta_ads",
      domain: alphaBrand.domain,
      payloadJson: {
        mode: "advertiser_snapshot",
        channel: "meta",
        country: "FR",
        metaPageId: "123456789012345",
        activeAdCount: 4,
        adsReturned: 4,
        truncated: false,
      },
      fetchedAt: new Date(),
      expiresAt: new Date(Date.now() + 600_000),
    });

    // Quote + enqueue a fully-cached run in WS_ALPHA (0 paid attempts, 1 cached op)
    const qAlpha = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: alphaProj.id, brandIds: [alphaBrand.id] },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    expect(qAlpha.cachedCalls).toBe(1);
    expect(qAlpha.uncachedCalls).toBe(0);
    const enqAlpha = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      {
        projectId: alphaProj.id,
        approvalTokenId: qAlpha.approvalTokenId,
        brandIds: [alphaBrand.id],
      },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );

    const transport = makeMockTransport(() => makeOkTregResponse());

    // 1. Omitted `expectedJobId` MUST be rejected -> 0 observations written, run stays `queued`
    await executePaidRunJob(harness.pool, enqAlpha.jobPayload, {
      boss,
      transport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(
      await db
        .select()
        .from(observations)
        .where(eq(observations.runId, enqAlpha.runId)),
    ).toHaveLength(0);
    const [runAfterOmitted] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, enqAlpha.runId));
    expect(runAfterOmitted?.status).toBe("queued");

    // 2. Cross-workspace forged payload trying to copy WS_ALPHA's cache into WS_BETA -> 0 observations written
    const activeAlphaJob = await fetchSingleActiveJob(boss);
    const forgedCrossWsPayload: TregPaidJobPayload = {
      ...activeAlphaJob.data,
      workspaceId: WS_ALPHA,
      projectId: betaProj.id,
      cachedOperations: activeAlphaJob.data.cachedOperations.map((op) => ({
        ...op,
        brands: op.brands.map((b) => ({ ...b, brandId: betaBrand.id })),
      })),
    };
    await executePaidRunJob(harness.pool, forgedCrossWsPayload, {
      boss,
      expectedJobId: activeAlphaJob.id,
      transport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(await db.select().from(observations)).toHaveLength(0);

    // 3. Cancelled pg-boss job MUST be rejected -> 0 observations written, run stays `queued`
    await boss.cancel(TREG_PAID_QUEUE_NAME, activeAlphaJob.id);
    await executePaidRunJob(harness.pool, activeAlphaJob.data, {
      boss,
      expectedJobId: activeAlphaJob.id,
      transport,
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });
    expect(await db.select().from(observations)).toHaveLength(0);
    const [runAfterCancelled] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, enqAlpha.runId));
    expect(runAfterCancelled?.status).toBe("queued");
    expect(transport.requests).toHaveLength(0);
  });

  // =========================================================================
  // P1.1 & P1.2 Regression: Deduplicated charge attribution & scoped audit fallback in getPaidRunDetail
  // =========================================================================
  it("P1.1 & P1.2 Regression: getPaidRunDetail attributes owner-confirmed charge once per deduplicated operation and never leaks newer paidOp audit onto older attempts", async () => {
    // Project with TWO brands sharing the exact same Meta Page ID (1 deduplicated operation)
    const dedupeProj = await createProject(db, WS_ALPHA, {
      name: "Shared Page Dedupe Project",
      country: "FR",
      brands: [
        {
          name: "Brand One",
          domain: "brand-one.fr",
          overrides: { metaPageId: "444555666777" },
        },
        {
          name: "Brand Two",
          domain: "brand-two.fr",
          overrides: { metaPageId: "444555666777" },
        },
      ],
    });
    const q = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      { projectId: dedupeProj.id },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    expect(q.uncachedCalls).toBe(1);
    expect(q.quotedTotalUsd).toBe(0.01);

    const enq = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      boss,
      WS_ALPHA,
      { projectId: dedupeProj.id, approvalTokenId: q.approvalTokenId },
      { vaultOptions: VAULT_OPTS, priceFetcher: FIXED_PRICE_001 },
    );
    const job = await fetchSingleActiveJob(boss);
    // HTTP 200 without billing header -> writes 2 observations (1 per brand) for 1 uncertain attempt
    await executePaidRunJob(harness.pool, job.data, {
      boss,
      expectedJobId: job.id,
      transport: makeMockTransport(() =>
        makeOkTregResponse({ costMicroHeader: null, adsCount: 2 }),
      ),
      vaultOptions: VAULT_OPTS,
      priceFetcher: FIXED_PRICE_001,
    });

    const attemptId = must(enq.attempts[0]).attemptId;
    await resolveUncertainPaidAttempt(harness.pool, WS_ALPHA, {
      attemptId,
      resolution: "confirmed_charged",
      confirmedCostMicro: 10_000,
      resolvedByUserId: "owner-1",
      actorRole: "owner",
      auditNote: "Single billed call confirmed on invoice",
    });

    // P1.1: Charge ($0.01) attributed ONCE across the two deduplicated brand rows!
    const detail = await getPaidRunDetail(db, WS_ALPHA, enq.runId);
    expect(detail?.result.results).toHaveLength(2);
    const sumCostUsd = (detail?.result.results ?? []).reduce(
      (acc, r) => acc + r.costUsd,
      0,
    );
    expect(sumCostUsd).toBe(0.01);
    expect(detail?.result.results[0]?.costUsd).toBe(0.01);
    expect(detail?.result.results[1]?.costUsd).toBe(0);

    // P1.2: If `paid_operations.last_attempt_id` points to a NEWER attempt, an older attempt
    // without its own `resolutionAuditJson` MUST NOT inherit `paid_operations.resolutionAuditJson`!
    const opKey = must(enq.attempts[0]).operationKey;
    const newerAttemptId = "00000000-0000-4000-8000-000000000999";
    await db.insert(paidOperationAttempts).values({
      id: newerAttemptId,
      workspaceId: WS_ALPHA,
      operationKey: opKey,
      approvalTokenId: "newer-approval-token",
      projectId: dedupeProj.id,
      runId: null,
      pgBossJobId: null,
      ownerGenerationToken: "11111111-1111-4111-8111-111111111111",
      status: "completed",
      idempotencyKey: makeOperationIdempotencyKey(WS_ALPHA, opKey),
      unitPriceMicro: 10_000,
      credentialFingerprint: "fp",
      reservedAt: new Date(),
      dispatchedAt: new Date(),
      completedAt: new Date(),
      leaseExpiresAt: new Date(),
      resolutionAuditJson: null,
    });
    await db
      .update(paidOperationAttempts)
      .set({ resolutionAuditJson: null, status: "uncertain" })
      .where(eq(paidOperationAttempts.id, attemptId));
    await db
      .update(paidOperations)
      .set({
        lastAttemptId: newerAttemptId,
        resolutionAuditJson: {
          resolution: "confirmed_not_charged",
          confirmedCostMicro: 0,
          resolvedCostUsd: 0,
          resolvedByUserId: "owner-newer",
          actorRole: "owner",
          auditNote: "Newer attempt audit — must NOT bleed onto older attempt!",
          resolvedAt: new Date().toISOString(),
        },
      })
      .where(
        and(
          eq(paidOperations.workspaceId, WS_ALPHA),
          eq(paidOperations.operationKey, opKey),
        ),
      );

    const oldRunDetail = await getPaidRunDetail(db, WS_ALPHA, enq.runId);
    expect(oldRunDetail?.result.results[0]?.resolutionAudit).toBeNull();
  });
});
