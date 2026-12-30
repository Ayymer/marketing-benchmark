import {
  type CollectorSafeFetchFn,
  type ConnectorAdapter,
  createInMemoryStorageProvider,
  createProject,
  createRun,
  getRunDetail,
  LAYER1_ADAPTERS,
  listProjectFeeSchedules,
  listTarifPdfWatches,
  observations,
  type SafeFetchPort,
  type SafeFetchResult,
} from "@perca/core";
import {
  type AppDb,
  approvalTokens,
  cachedMediaAssets,
  createAppDb,
  PERCA_MIGRATIONS_DIR,
  paidOperationAttempts,
  paidOperations,
  runs,
  workspaces,
} from "@perca/core/db";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  consumeApprovalAndEnqueuePaidRun,
  quotePaidTregEnrichment,
  type TregPaidTransport,
  type TregPriceFetcher,
} from "@perca/core/paid";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import {
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@perca/core/vault";
import { and, eq } from "drizzle-orm";
import type PgBoss from "pg-boss";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  createApiProducerBoss,
  createWorkerRuntime,
  DEFAULT_WORKER_BOSS_POOL_MAX,
  DEFAULT_WORKER_DB_POOL_MAX,
  enqueueLayer1RunJob,
  enqueueMediaCacheJob,
  enqueueReconcileStaleJob,
  enqueueTarifSyncDatagouvJob,
  enqueueTarifWatchPdfJob,
  QUEUE_LAYER1_RUN,
  QUEUE_MEDIA_CACHE,
  QUEUE_RUNS_RECONCILE_STALE,
  QUEUE_TARIFS_SYNC_DATAGOUV,
  QUEUE_TARIFS_WATCH_PDF,
  QUEUE_TREG_EXECUTE_PAID,
  RECONCILE_STALE_CRON,
  type WorkerRuntime,
} from "../src/worker/index.js";

const WS_ALPHA = "ws-m4a-alpha";
const WS_BETA = "ws-m4a-beta";
const TEST_KEK_HEX = "cc".repeat(32);
const VAULT_OPTS = { env: { PERCA_VAULT_KEY: TEST_KEK_HEX } };
const TREG_TOKEN = "treg_live_m4a_worker_test_secret_98765";

const FIXED_PRICE_001: TregPriceFetcher = async (endpoint) => ({
  endpoint,
  unitPriceUsd: 0.01,
  unitPriceMicro: 10_000,
  pricingModel: "fixed_per_call",
  sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
  verifiedAt: "2026-12-30T12:00:00.000Z",
});

// Minimal valid 1x1 PNG bytes for offline media.cache tests
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

const SAMPLE_HTML = `<!doctype html>
<html>
<head><title>WorkerBank — Banque 0 €</title></head>
<body>
  <h1>Votre banque en ligne gratuite</h1>
  <a class="btn" href="/tarifs">Voir les tarifs</a>
</body>
</html>`;

const SAMPLE_DATAGOUV_CSV = [
  "nom_etablissement;type_etablissement;frais_tenue_compte;cotisation_carte_debit_immediat;cotisation_carte_debit_differe;abonnement_internet;retrait_dab_deplace;commission_intervention;virement_sepa_en_ligne",
  "WorkerBank;Banque en ligne;0,00;0,00;0,00;0,00;0,00;0,00;0,00",
].join("\n");

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 12_000,
  pollMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Condition was not satisfied within ${timeoutMs}ms.`);
}

async function waitForBossJobState(
  boss: PgBoss,
  queueName: string,
  jobId: string,
  states: ReadonlyArray<PgBoss.JobWithMetadata["state"]>,
  timeoutMs = 12_000,
): Promise<PgBoss.JobWithMetadata<unknown>> {
  let lastJob: PgBoss.JobWithMetadata<unknown> | null = null;
  await waitForCondition(async () => {
    lastJob = await boss.getJobById(queueName, jobId, { includeArchive: true });
    return lastJob !== null && states.includes(lastJob.state);
  }, timeoutMs);
  if (!lastJob) {
    throw new Error(`Job ${queueName}/${jobId} not found.`);
  }
  return lastJob;
}

function createOfflineWorkerSafeFetch(
  customHandler?: (
    url: string,
    options?: Parameters<SafeFetchPort>[1],
  ) => Promise<SafeFetchResult | null> | null,
): SafeFetchPort & CollectorSafeFetchFn {
  return async (url, options): Promise<SafeFetchResult> => {
    if (customHandler) {
      const handled = await customHandler(url, options);
      if (handled) return handled;
    }

    if (options?.signal?.aborted) {
      return {
        ok: false,
        status: 0,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: null,
        headers: {},
        byteLength: 0,
        truncated: false,
        text: "",
        isBinary: false,
        wafSignals: [],
        latencyMs: 1,
        ssrfBlocked: false,
        errorCode: "ABORTED" as const,
        error: "Request aborted",
      };
    }

    if (url.endsWith(".png")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "image/png",
        headers: { "content-type": "image/png" },
        byteLength: TINY_PNG.byteLength,
        truncated: false,
        text: "",
        buffer: TINY_PNG,
        isBinary: true,
        wafSignals: [],
        latencyMs: 2,
        ssrfBlocked: false,
      };
    }

    if (url.endsWith(".pdf")) {
      const pdfBytes = Buffer.from("%PDF-1.4\nWorkerBank Tarifs 2026\n%%EOF");
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/pdf",
        headers: {
          "content-type": "application/pdf",
          etag: '"tarif-v1"',
        },
        byteLength: pdfBytes.byteLength,
        truncated: false,
        text: "",
        buffer: pdfBytes,
        isBinary: true,
        wafSignals: [],
        latencyMs: 3,
        ssrfBlocked: false,
      };
    }

    if (url.includes("data.gouv.fr") || url.endsWith(".csv")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "text/csv; charset=utf-8",
        headers: { "content-type": "text/csv; charset=utf-8" },
        byteLength: Buffer.byteLength(SAMPLE_DATAGOUV_CSV, "utf8"),
        truncated: false,
        text: SAMPLE_DATAGOUV_CSV,
        isBinary: false,
        wafSignals: [],
        latencyMs: 3,
        ssrfBlocked: false,
      };
    }

    if (url.includes("recherche-entreprises.api.gouv.fr")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/json",
        headers: { "content-type": "application/json" },
        byteLength: 100,
        truncated: false,
        text: JSON.stringify({
          total_results: 1,
          results: [
            {
              siren: "512345678",
              nom_complet: "WORKERBANK SA",
              nom_raison_sociale: "WORKERBANK SA",
              etat_administratif: "A",
              nature_juridique: "5599",
              categorie_entreprise: "GE",
            },
          ],
        }),
        isBinary: false,
        wafSignals: [],
        latencyMs: 2,
        ssrfBlocked: false,
      };
    }

    if (url.includes("itunes.apple.com")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/json",
        headers: { "content-type": "application/json" },
        byteLength: 100,
        truncated: false,
        text: JSON.stringify({ resultCount: 0, results: [] }),
        isBinary: false,
        wafSignals: [],
        latencyMs: 2,
        ssrfBlocked: false,
      };
    }

    return {
      ok: true,
      status: 200,
      finalUrl: url,
      redirected: false,
      redirectChain: [],
      contentType: "text/html; charset=utf-8",
      headers: { "content-type": "text/html; charset=utf-8" },
      byteLength: SAMPLE_HTML.length,
      truncated: false,
      text: SAMPLE_HTML,
      isBinary: false,
      wafSignals: [],
      latencyMs: 2,
      ssrfBlocked: false,
    };
  };
}

const OFFLINE_DNS = {
  async resolveTxt() {
    return [["v=spf1 include:_spf.google.com -all"]];
  },
  async resolveMx() {
    return [{ exchange: "mx.workerbank.fr", priority: 10 }];
  },
  async resolveNs() {
    return ["ns1.cloudflare.com"];
  },
  async resolveCname() {
    throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
  },
};

async function seedWorkspaces(db: AppDb): Promise<void> {
  const now = new Date();
  await db
    .insert(workspaces)
    .values([
      {
        id: WS_ALPHA,
        name: "Alpha Workspace",
        slug: WS_ALPHA,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: WS_BETA,
        name: "Beta Workspace",
        slug: WS_BETA,
        createdAt: now,
        updatedAt: now,
      },
    ])
    .onConflictDoNothing();
}

describe("M4a-1 pg-boss@10.4.2 Worker Runtime E2E (Postgres 16)", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  const activeRuntimes: WorkerRuntime[] = [];

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
  });

  beforeEach(async () => {
    await harness.resetTables({ clearPgBoss: true });
    await seedWorkspaces(db);
  });

  afterEach(async () => {
    while (activeRuntimes.length > 0) {
      const rt = activeRuntimes.pop();
      if (rt) {
        await rt
          .stop({ graceful: true, timeoutMs: 2_000 })
          .catch(() => undefined);
      }
    }
  });

  afterAll(async () => {
    await harness.teardown();
  });

  it("registers all 6 queues with exact worker counts, pool budgets, hard-zero treg retryLimit, cron schedule, and producer helper", async () => {
    const storage = createInMemoryStorageProvider();
    const runtime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      storage,
      safeFetch: createOfflineWorkerSafeFetch(),
      dnsResolver: OFFLINE_DNS,
    });
    activeRuntimes.push(runtime);
    await runtime.start();

    expect(runtime.dbPoolMax).toBe(DEFAULT_WORKER_DB_POOL_MAX);
    expect(runtime.bossPoolMax).toBe(DEFAULT_WORKER_BOSS_POOL_MAX);

    expect(runtime.registeredWorkerIds[QUEUE_LAYER1_RUN]).toHaveLength(2);
    expect(runtime.registeredWorkerIds[QUEUE_TREG_EXECUTE_PAID]).toHaveLength(
      1,
    );
    expect(runtime.registeredWorkerIds[QUEUE_MEDIA_CACHE]).toHaveLength(1);
    expect(runtime.registeredWorkerIds[QUEUE_TARIFS_WATCH_PDF]).toHaveLength(2);
    expect(
      runtime.registeredWorkerIds[QUEUE_TARIFS_SYNC_DATAGOUV],
    ).toHaveLength(1);
    expect(
      runtime.registeredWorkerIds[QUEUE_RUNS_RECONCILE_STALE],
    ).toHaveLength(1);

    // Verify queue definitions persisted in pg-boss Postgres schema
    const paidQueue = await runtime.boss.getQueue(QUEUE_TREG_EXECUTE_PAID);
    expect(paidQueue?.retryLimit).toBe(0);
    expect(paidQueue?.retryBackoff).toBe(false);
    expect(paidQueue?.expireInSeconds).toBe(300);

    const layer1Queue = await runtime.boss.getQueue(QUEUE_LAYER1_RUN);
    expect(layer1Queue?.retryLimit).toBe(2);
    expect(layer1Queue?.retryBackoff).toBe(true);
    expect(layer1Queue?.expireInSeconds).toBe(600);

    const schedules = await runtime.boss.getSchedules();
    const reconcileSchedule = schedules.find(
      (s) => s.name === QUEUE_RUNS_RECONCILE_STALE,
    );
    expect(reconcileSchedule?.cron).toBe(RECONCILE_STALE_CRON);

    // Verify producer-only API boss can enqueue cleanly with max:2 budget
    const producerBoss = createApiProducerBoss({
      connectionString: harness.connectionString,
      schema: harness.pgBossSchema,
      migrate: false,
    });
    await producerBoss.start();
    try {
      const jobId = await enqueueReconcileStaleJob(producerBoss, {
        workspaceId: WS_ALPHA,
      });
      const completed = await waitForBossJobState(
        runtime.boss,
        QUEUE_RUNS_RECONCILE_STALE,
        jobId,
        ["completed"],
      );
      expect(completed.state).toBe("completed");
    } finally {
      await producerBoss.stop({ graceful: true, close: true });
    }
  });

  it("retries transient layer1.run mid-run failure with zero duplicate observations, monotonic progress, and compact pg_notify", async () => {
    const project = await createProject(db, WS_ALPHA, {
      name: "Retry Test",
      country: "FR",
      brands: [{ domain: "workerbank.fr", name: "WorkerBank" }],
    });
    const run = await createRun(db, WS_ALPHA, project.id, {
      layerScope: "layer1",
      status: "queued",
    });
    expect(run).toBeTruthy();
    const runId = run?.id ?? "";

    const channel = harness.channel("worker_layer1");
    const listenClient = await harness.createListenClient();
    const notifyEvents: Array<{
      runId: string;
      revision: number;
      status: string;
      bytes: number;
    }> = [];
    listenClient.on("notification", (msg) => {
      if (msg.channel === channel && msg.payload) {
        notifyEvents.push({
          ...(JSON.parse(msg.payload) as {
            runId: string;
            revision: number;
            status: string;
          }),
          bytes: Buffer.byteLength(msg.payload, "utf8"),
        });
      }
    });
    await listenClient.query(`LISTEN "${channel}"`);

    let adapter4Calls = 0;
    const progressTrace: number[] = [];
    const adaptersWithMidFailure: ConnectorAdapter<unknown>[] =
      LAYER1_ADAPTERS.map((adapter, idx) => ({
        ...adapter,
        async collect(brand, ctx) {
          if (idx === 3) {
            adapter4Calls += 1;
            if (adapter4Calls === 1) {
              throw Object.assign(
                new Error(
                  "ECONNRESET while talking to upstream with prc_pat_SecretToken9876543210",
                ),
                { code: "ECONNRESET", retryable: true },
              );
            }
          }
          return adapter.collect(brand, ctx);
        },
      }));

    const runtime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      queueOverrides: { retryDelaySeconds: 0 },
      notifyChannel: channel,
      safeFetch: createOfflineWorkerSafeFetch(),
      dnsResolver: OFFLINE_DNS,
      layer1Adapters: adaptersWithMidFailure,
      layer1Concurrency: 1, // deterministic ordering so adapters 0..2 finish before 3 fails
      onLayer1TaskComplete({ completedTasks }) {
        progressTrace.push(completedTasks);
      },
    });
    activeRuntimes.push(runtime);
    await runtime.start();

    const jobId = await enqueueLayer1RunJob(
      runtime.boss,
      { workspaceId: WS_ALPHA, projectId: project.id, runId },
      { retryDelay: 0, retryBackoff: false },
    );

    const job = await waitForBossJobState(
      runtime.boss,
      QUEUE_LAYER1_RUN,
      jobId,
      ["completed"],
    );
    expect(job.state).toBe("completed");
    expect(adapter4Calls).toBe(2);

    // Monotonic progress never reset backwards across the pg-boss retry!
    expect(progressTrace.length).toBeGreaterThanOrEqual(6);
    for (let i = 1; i < progressTrace.length; i += 1) {
      expect(progressTrace[i]).toBeGreaterThanOrEqual(
        progressTrace[i - 1] ?? 0,
      );
    }

    // Zero duplicate observations in DB
    const obsRows = await db
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.projectId, project.id),
          eq(observations.runId, runId),
        ),
      );
    expect(obsRows).toHaveLength(6);

    const detail = await getRunDetail(db, WS_ALPHA, runId);
    expect(detail?.run.status).toBe("completed");
    expect(detail?.run.progress.completedTasks).toBe(6);

    // Compact <8 KB pg_notify emitted with strictly increasing revisions
    await new Promise((r) => setTimeout(r, 50));
    expect(notifyEvents.length).toBeGreaterThan(0);
    for (const ev of notifyEvents) {
      expect(ev.runId).toBe(runId);
      expect(ev.bytes).toBeLessThan(8192);
    }
    expect(notifyEvents.at(-1)?.status).toBe("completed");
  });

  it("enforces treg.execute-paid HARD ZERO retryLimit: 0 on post-dispatch crash -> uncertain + zero auto-retry", async () => {
    await saveConnectorSecret(
      db,
      WS_ALPHA,
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: TREG_TOKEN,
      },
      VAULT_OPTS,
    );
    const project = await createProject(db, WS_ALPHA, {
      name: "Paid Crash Test",
      country: "FR",
      brands: [
        {
          domain: "paidbank.fr",
          name: "PaidBank",
          overrides: { metaPageId: "1234567890" },
        },
      ],
    });

    let httpCalls = 0;
    const crashingTransport: TregPaidTransport = {
      async callTreg() {
        httpCalls += 1;
        throw new Error(
          `Simulated post-dispatch crash carrying ${TREG_TOKEN} and postgres://u:pass@host/db`,
        );
      },
    };

    const channel = harness.channel("paid_crash");
    let clockOffsetMs = 0;
    const runtime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      notifyChannel: channel,
      tregTransport: crashingTransport,
      priceFetcher: FIXED_PRICE_001,
      vaultOptions: VAULT_OPTS,
      now: () => new Date(Date.now() + clockOffsetMs),
      paidHooks: {
        async afterDispatchCommitBeforeHttp() {
          // Simulate abrupt worker crash right after committing `dispatching` (`dispatched_at IS NOT NULL`)
          throw new Error(
            `Worker process crash after dispatch commit with ${TREG_TOKEN}`,
          );
        },
      },
    });
    activeRuntimes.push(runtime);
    await runtime.start();

    const quote = await quotePaidTregEnrichment(
      db,
      WS_ALPHA,
      {
        projectId: project.id,
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
      },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
      },
    );

    const enqueued = await consumeApprovalAndEnqueuePaidRun(
      harness.pool,
      runtime.boss,
      WS_ALPHA,
      {
        projectId: project.id,
        approvalTokenId: quote.approvalTokenId,
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        leaseMs: 10_000,
      },
      {
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_001,
      },
    );

    const failedJob = await waitForBossJobState(
      runtime.boss,
      QUEUE_TREG_EXECUTE_PAID,
      enqueued.jobId,
      ["failed"],
    );

    // HARD ZERO retry verification in pg-boss!
    expect(failedJob.state).toBe("failed");
    expect(failedJob.retryLimit).toBe(0);
    expect(failedJob.retryCount).toBe(0);
    expect(httpCalls).toBe(0);
    expect(JSON.stringify(failedJob.output)).not.toContain(TREG_TOKEN);
    expect(JSON.stringify(failedJob.output)).toContain("[REDACTED]");

    // Advance clock past the dispatching lease (5m default) and run runs.reconcile-stale ->
    // conservatively transitions post-dispatch crash to uncertain (queue payload `force` is ignored).
    clockOffsetMs = 10 * 60 * 1_000;
    const reconcileJobId = await enqueueReconcileStaleJob(runtime.boss, {
      workspaceId: WS_ALPHA,
    });
    await waitForBossJobState(
      runtime.boss,
      QUEUE_RUNS_RECONCILE_STALE,
      reconcileJobId,
      ["completed"],
    );

    const [attemptRow] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.runId, enqueued.runId));
    expect(attemptRow?.status).toBe("uncertain");

    const [paidOpRow] = await db
      .select()
      .from(paidOperations)
      .where(eq(paidOperations.workspaceId, WS_ALPHA));
    expect(paidOpRow?.status).toBe("uncertain");

    const [runRow] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, enqueued.runId));
    expect(runRow?.status).toBe("failed");
    expect(runRow?.costStatus).toBe("uncertain");
    expect(runRow?.actualCostUsd).toBeNull();
  });

  it("aborts slow handlers cleanly via timeout AbortSignal without hanging", async () => {
    const project = await createProject(db, WS_ALPHA, {
      name: "Abort Test",
      country: "FR",
      brands: [{ domain: "hangbank.fr", name: "HangBank" }],
    });
    const brandId = project.brands[0]?.id ?? "";

    let abortSignalFired = false;
    const hangingFetch = createOfflineWorkerSafeFetch((url, options) => {
      if (!url.endsWith("hang.pdf")) return null;
      return new Promise((_resolve, reject) => {
        const onAbort = () => {
          abortSignalFired = true;
          reject(
            Object.assign(new Error("Fetch cancelled by AbortSignal"), {
              name: "AbortError",
            }),
          );
        };
        if (options?.signal?.aborted) {
          onAbort();
          return;
        }
        options?.signal?.addEventListener("abort", onAbort, { once: true });
      });
    });

    const runtime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      handlerTimeoutMs: { [QUEUE_TARIFS_WATCH_PDF]: 120 },
      safeFetch: hangingFetch,
    });
    activeRuntimes.push(runtime);
    await runtime.start();

    const jobId = await enqueueTarifWatchPdfJob(
      runtime.boss,
      {
        workspaceId: WS_ALPHA,
        projectId: project.id,
        brandId,
        pdfUrl: "https://hangbank.fr/hang.pdf",
      },
      { retryLimit: 0 },
    );

    const job = await waitForBossJobState(
      runtime.boss,
      QUEUE_TARIFS_WATCH_PDF,
      jobId,
      ["failed"],
      5_000,
    );

    expect(abortSignalFired).toBe(true);
    expect(job.state).toBe("failed");
  });

  it("executes media.cache with strict concurrency-1, tarifs.watch-pdf, tarifs.sync-datagouv, and runs.reconcile-stale (L1 + L2)", async () => {
    const storage = createInMemoryStorageProvider();
    let mediaActive = 0;
    let mediaMaxActive = 0;

    const trackedFetch = createOfflineWorkerSafeFetch(async (url) => {
      if (url.endsWith(".png")) {
        mediaActive += 1;
        mediaMaxActive = Math.max(mediaMaxActive, mediaActive);
        await new Promise((r) => setTimeout(r, 60));
        mediaActive -= 1;
        return {
          ok: true,
          status: 200,
          finalUrl: url,
          redirected: false,
          redirectChain: [],
          contentType: "image/png",
          headers: { "content-type": "image/png" },
          byteLength: TINY_PNG.byteLength,
          truncated: false,
          text: "",
          buffer: TINY_PNG,
          isBinary: true,
          wafSignals: [],
          latencyMs: 5,
          ssrfBlocked: false,
        };
      }
      return null;
    });

    const channel = harness.channel("all_queues");
    const listenClient = await harness.createListenClient();
    const notifiedRunIds: string[] = [];
    listenClient.on("notification", (msg) => {
      if (msg.channel === channel && msg.payload) {
        const parsed = JSON.parse(msg.payload) as { runId: string };
        notifiedRunIds.push(parsed.runId);
      }
    });
    await listenClient.query(`LISTEN "${channel}"`);

    const runtime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      notifyChannel: channel,
      storage,
      safeFetch: trackedFetch,
      dnsResolver: OFFLINE_DNS,
      staleLayer1ThresholdMs: 60_000,
    });
    activeRuntimes.push(runtime);
    await runtime.start();

    const project = await createProject(db, WS_ALPHA, {
      name: "Queue Matrix Test",
      country: "FR",
      brands: [{ domain: "workerbank.fr", name: "WorkerBank" }],
    });
    const brandId = project.brands[0]?.id ?? "";

    // 1. media.cache concurrency-1 test (3 concurrent enqueues)
    const mediaJobIds = await Promise.all([
      enqueueMediaCacheJob(runtime.boss, {
        workspaceId: WS_ALPHA,
        sourceUrl: "https://cdn.workerbank.fr/ad1.png",
        mediaKind: "image",
      }),
      enqueueMediaCacheJob(runtime.boss, {
        workspaceId: WS_ALPHA,
        sourceUrl: "https://cdn.workerbank.fr/ad2.png",
        mediaKind: "image",
      }),
      enqueueMediaCacheJob(runtime.boss, {
        workspaceId: WS_ALPHA,
        sourceUrl: "https://cdn.workerbank.fr/ad3.png",
        mediaKind: "image",
      }),
    ]);

    for (const id of mediaJobIds) {
      await waitForBossJobState(runtime.boss, QUEUE_MEDIA_CACHE, id, [
        "completed",
      ]);
    }
    expect(mediaMaxActive).toBe(1);
    const cachedAssets = await db
      .select()
      .from(cachedMediaAssets)
      .where(eq(cachedMediaAssets.workspaceId, WS_ALPHA));
    expect(cachedAssets.length).toBeGreaterThanOrEqual(1);
    expect(storage.objects.size).toBeGreaterThanOrEqual(1);

    // 2. tarifs.watch-pdf test
    const watchJobId = await enqueueTarifWatchPdfJob(runtime.boss, {
      workspaceId: WS_ALPHA,
      projectId: project.id,
      brandId,
      pdfUrl: "https://workerbank.fr/tarifs-2026.pdf",
      label: "Tarifs 2026",
    });
    await waitForBossJobState(
      runtime.boss,
      QUEUE_TARIFS_WATCH_PDF,
      watchJobId,
      ["completed"],
    );
    const watches = await listTarifPdfWatches(
      db,
      WS_ALPHA,
      project.id,
      brandId,
    );
    expect(watches).toHaveLength(1);
    expect(watches?.[0]?.lastSha256).toBeTruthy();

    // 3. tarifs.sync-datagouv test
    const syncJobId = await enqueueTarifSyncDatagouvJob(runtime.boss, {
      workspaceId: WS_ALPHA,
      projectId: project.id,
      force: true,
      sourceUrl: "https://data.gouv.fr/tarifs.csv",
    });
    await waitForBossJobState(
      runtime.boss,
      QUEUE_TARIFS_SYNC_DATAGOUV,
      syncJobId,
      ["completed"],
    );
    const schedules = await listProjectFeeSchedules(db, WS_ALPHA, project.id);
    expect(schedules?.length ?? 0).toBeGreaterThanOrEqual(1);

    // 4. runs.reconcile-stale test (reconciles BOTH stale Layer 1 run AND stale Layer 2 dispatching attempt/run)
    const oldTime = new Date(Date.now() - 30 * 60 * 1000);
    const staleL1 = await createRun(db, WS_ALPHA, project.id, {
      layerScope: "layer1",
      status: "running",
      startedAt: oldTime,
    });
    const staleL2 = await createRun(db, WS_ALPHA, project.id, {
      layerScope: "layer2_treg",
      status: "running",
      quotedCostUsd: 0.01,
      costStatus: "uncertain",
      startedAt: oldTime,
    });
    await db
      .update(runs)
      .set({ updatedAt: oldTime })
      .where(eq(runs.id, staleL1?.id ?? ""));
    await db
      .update(runs)
      .set({ updatedAt: oldTime, dispatchedAt: oldTime })
      .where(eq(runs.id, staleL2?.id ?? ""));

    // Seed a stale `dispatching` Layer 2 paid attempt + paid_operations row
    const orphanTokenId = "tok-m4a-orphan-reconcile";
    const orphanAttemptId = "att-m4a-orphan-reconcile";
    const orphanOpKey = "treg:meta-ads/library.advertiser:FR:1234567890";
    await db.insert(approvalTokens).values({
      tokenId: orphanTokenId,
      workspaceId: WS_ALPHA,
      projectId: project.id,
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      inputsHash: "a".repeat(64),
      inputsHashVersion: 2,
      credentialFingerprint: "b".repeat(64),
      uncachedTargetsJson: JSON.stringify([orphanOpKey]),
      unitPriceMicro: 10_000,
      quotedTotalUsd: 0.01,
      createdAt: oldTime,
      expiresAt: oldTime,
      consumedAt: oldTime,
    });
    await db.insert(paidOperationAttempts).values({
      id: orphanAttemptId,
      workspaceId: WS_ALPHA,
      operationKey: orphanOpKey,
      approvalTokenId: orphanTokenId,
      projectId: project.id,
      runId: staleL2?.id ?? null,
      ownerGenerationToken: "00000000-0000-4000-8000-000000000001",
      status: "dispatching",
      reservedAt: oldTime,
      dispatchedAt: oldTime,
      leaseExpiresAt: oldTime,
      idempotencyKey: "idem-m4a-orphan",
      unitPriceMicro: 10_000,
      credentialFingerprint: "b".repeat(64),
    });
    await db.insert(paidOperations).values({
      workspaceId: WS_ALPHA,
      operationKey: orphanOpKey,
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      metaPageId: "1234567890",
      country: "FR",
      status: "in_flight",
      projectId: project.id,
      runId: staleL2?.id ?? null,
      approvalTokenId: orphanTokenId,
      idempotencyKey: "idem-m4a-orphan",
      lastAttemptId: orphanAttemptId,
      startedAt: oldTime,
      updatedAt: oldTime,
      expiresAt: oldTime,
    });

    const reconcileId = await enqueueReconcileStaleJob(runtime.boss, {
      orphanPaidRunGraceMs: 60_000,
    });
    await waitForBossJobState(
      runtime.boss,
      QUEUE_RUNS_RECONCILE_STALE,
      reconcileId,
      ["completed"],
    );

    const [l1After] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, staleL1?.id ?? ""));
    const [l2After] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, staleL2?.id ?? ""));
    const [attemptAfter] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.id, orphanAttemptId));

    expect(l1After?.status).toBe("failed");
    expect(l1After?.costStatus).toBe("free");
    expect(l2After?.status).toBe("failed");
    expect(l2After?.costStatus).toBe("uncertain");
    expect(l2After?.actualCostUsd).toBeNull();
    expect(attemptAfter?.status).toBe("uncertain");

    await new Promise((r) => setTimeout(r, 50));
    expect(notifiedRunIds).toContain(staleL1?.id);
    expect(notifiedRunIds).toContain(staleL2?.id);
  });

  it("sanitizes PATs, DATABASE_URL, and Treg secrets from failed pg-boss job output", async () => {
    const leakyFetch = createOfflineWorkerSafeFetch(async () => {
      throw new Error(
        "Upstream failed: Authorization: Bearer prc_pat_SuperSecretPat1234567890 DATABASE_URL=postgres://perca:UltraSecretPwd@10.0.0.9:5432/prod x-treg-token: treg_live_SecretKey9999999",
      );
    });

    const runtime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      safeFetch: leakyFetch,
    });
    activeRuntimes.push(runtime);
    await runtime.start();

    const project = await createProject(db, WS_ALPHA, {
      name: "Sanitize Test",
      country: "FR",
      brands: [{ domain: "workerbank.fr", name: "WorkerBank" }],
    });

    const jobId = await enqueueTarifSyncDatagouvJob(
      runtime.boss,
      {
        workspaceId: WS_ALPHA,
        projectId: project.id,
        force: true,
        sourceUrl: "https://data.gouv.fr/leaky.csv",
      },
      { retryLimit: 0 },
    );

    const failedJob = await waitForBossJobState(
      runtime.boss,
      QUEUE_TARIFS_SYNC_DATAGOUV,
      jobId,
      ["failed"],
    );

    const serialized = JSON.stringify(failedJob.output ?? {});
    expect(serialized).not.toContain("prc_pat_SuperSecretPat1234567890");
    expect(serialized).not.toContain("UltraSecretPwd");
    expect(serialized).not.toContain("treg_live_SecretKey9999999");
    expect(serialized).toContain("[REDACTED]");
  });

  it("drains active job cleanly on idempotent stop() and closes pg-boss and worker pg.Pool", async () => {
    let jobStartedResolve!: () => void;
    const jobStarted = new Promise<void>((r) => {
      jobStartedResolve = r;
    });
    let jobFinished = false;

    const slowAdapter: ConnectorAdapter<unknown> = {
      id: "drain_test",
      capability: "paid_ads",
      provider: "test_drain",
      endpoint: "test://drain",
      schemaVersion: "1.0.0",
      layer: 1,
      async collect() {
        jobStartedResolve();
        await new Promise((r) => setTimeout(r, 150));
        jobFinished = true;
        return {
          capability: "paid_ads",
          provider: "test_drain",
          endpoint: "test://drain",
          schemaVersion: "1.0.0",
          status: "link_only",
          latencyMs: 150,
          evidence: { capturedAt: new Date().toISOString() },
          typedValue: { mode: "link_only" },
          warnings: [],
          links: [],
          error: null,
          fetchedAt: new Date().toISOString(),
        };
      },
    };

    const runtime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      safeFetch: createOfflineWorkerSafeFetch(),
      layer1Adapters: [slowAdapter],
    });
    await runtime.start();

    const project = await createProject(db, WS_ALPHA, {
      name: "Graceful Shutdown Test",
      country: "FR",
      brands: [{ domain: "workerbank.fr", name: "WorkerBank" }],
    });
    const run = await createRun(db, WS_ALPHA, project.id, {
      layerScope: "layer1",
      status: "queued",
    });

    await enqueueLayer1RunJob(runtime.boss, {
      workspaceId: WS_ALPHA,
      projectId: project.id,
      runId: run?.id ?? "",
    });

    await jobStarted;

    // Call stop() twice concurrently to prove idempotency while draining active job
    await Promise.all([
      runtime.stop({ graceful: true, timeoutMs: 5_000 }),
      runtime.stop({ graceful: true, timeoutMs: 5_000 }),
    ]);

    expect(jobFinished).toBe(true);
    expect(runtime.isRunning).toBe(false);
    expect(runtime.activeJobCount).toBe(0);
    expect(runtime.pool.ended).toBe(true);

    const detail = await getRunDetail(db, WS_ALPHA, run?.id ?? "");
    expect(detail?.run.status).toBe("completed");
  });

  it("P1-Sec.2 E2E: layer1.run worker rejects layer2_treg runId with RUN_LAYER_MISMATCH and preserves paid audit progress_json", async () => {
    const project = await createProject(db, WS_ALPHA, {
      name: "Worker Layer Guard Test",
      country: "FR",
      brands: [{ domain: "paidguard.fr", name: "PaidGuard" }],
    });
    const paidRun = await createRun(db, WS_ALPHA, project.id, {
      layerScope: "layer2_treg",
      status: "running",
      quotedCostUsd: 0.02,
      actualCostUsd: null,
      costStatus: "uncertain",
    });
    expect(paidRun).toBeTruthy();
    const paidRunId = paidRun?.id ?? "";

    const paidProgress = {
      totalTasks: 1,
      completedTasks: 0,
      currentStep: "Paid dispatch in progress",
      reconciliationAudit: [
        { attemptId: "att-e2e-audit", resolution: "pending" },
      ],
    };
    await db
      .update(runs)
      .set({ progressJson: paidProgress })
      .where(eq(runs.id, paidRunId));

    const runtime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      safeFetch: createOfflineWorkerSafeFetch(),
      dnsResolver: OFFLINE_DNS,
    });
    activeRuntimes.push(runtime);
    await runtime.start();

    const jobId = await enqueueLayer1RunJob(
      runtime.boss,
      { workspaceId: WS_ALPHA, projectId: project.id, runId: paidRunId },
      { retryLimit: 0 },
    );

    const failedJob = await waitForBossJobState(
      runtime.boss,
      QUEUE_LAYER1_RUN,
      jobId,
      ["failed"],
    );
    expect(failedJob.state).toBe("failed");
    expect(JSON.stringify(failedJob.output ?? {})).toContain(
      "Refusing Layer 1 execution on non-layer1 run",
    );

    const [paidAfter] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, paidRunId));
    expect(paidAfter?.layerScope).toBe("layer2_treg");
    expect(paidAfter?.status).toBe("running");
    expect(paidAfter?.costStatus).toBe("uncertain");
    expect(paidAfter?.actualCostUsd).toBeNull();
    expect(paidAfter?.revision).toBe(0);
    expect(paidAfter?.progressJson).toEqual(paidProgress);

    const obsRows = await db
      .select()
      .from(observations)
      .where(eq(observations.runId, paidRunId));
    expect(obsRows).toHaveLength(0);
  });
});
