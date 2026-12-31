import crypto from "node:crypto";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type pg from "pg";
import { type AppDbOrTx, createAppDb } from "../db/client.js";
import { isPgUniqueViolation } from "../db/errors.js";
import { readJsonb, toCanonicalUtcMsIso } from "../db/jsonb.js";
import { createPgBossTxAdapter } from "../db/pool.js";
import { projectBrands, projects, runs } from "../db/schema/projects.js";
import {
  approvalTokens,
  paidOperationAttempts,
  paidOperations,
} from "../db/schema/vault-paid.js";
import { assertWorkspaceId } from "../services/workspace-scope.js";
import type { BrandOverrides, RunInputsSnapshot } from "../shared/types.js";
import {
  readDecryptedConnectorSecret,
  TREG_SECRET_KEY,
} from "../vault/store.js";
import {
  getValidWorkspacePaidCacheRow,
  groupDeduplicatedOperations,
  makeOperationIdempotencyKey,
  makeTregCacheKey,
  makeV2InputsHash,
  queryDbNow,
  serializeUncachedTargetsCanonical,
} from "./canonical.js";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  type AllowlistedTregEndpoint,
  getTregEndpointMeta,
} from "./endpoints.js";
import { verifyFreshTregPrice } from "./pricing.js";
import {
  assertAllowlistedTregEndpoint,
  DEFAULT_APPROVAL_TTL_MS,
  DEFAULT_PAID_ATTEMPT_LEASE_MS,
  DEFAULT_PAID_JOB_EXPIRE_SECONDS,
  type DeduplicatedTregOperation,
  type EnqueuedPaidRunResult,
  microToUsd,
  type NormalizedTregTarget,
  type PaidBossProducer,
  type PaidExecutionHooks,
  type PaidServiceBaseDeps,
  type ReservedAttemptSummary,
  TREG_INPUTS_HASH_VERSION_V2,
  TREG_PAID_QUEUE_NAME,
  type TregPaidJobPayload,
  TregPolicyError,
  type TregQuoteResult,
} from "./types.js";

export interface QuotePaidTregParams {
  projectId: string;
  brandIds?: string[];
  endpoint?: string;
  approvalTtlMs?: number;
}

export interface EnqueuePaidRunParams {
  projectId: string;
  approvalTokenId: string;
  brandIds?: string[];
  endpoint?: string;
  leaseMs?: number;
  expireInSeconds?: number;
}

export interface EnqueuePaidRunDeps extends PaidServiceBaseDeps {
  hooks?: PaidExecutionHooks;
}

export async function resolveWorkspaceTregTargets(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandIds: readonly string[] | undefined,
  endpoint: AllowlistedTregEndpoint,
): Promise<{
  project: typeof projects.$inferSelect;
  targets: NormalizedTregTarget[];
  operations: DeduplicatedTregOperation[];
  allBrands: Array<typeof projectBrands.$inferSelect>;
}> {
  const wsId = assertWorkspaceId(workspaceId);
  const endpointMeta = getTregEndpointMeta(endpoint);

  const [project] = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, wsId)))
    .limit(1);

  if (!project) {
    throw new TregPolicyError(
      "PROJECT_NOT_FOUND",
      `Project "${projectId}" not found in workspace.`,
      404,
    );
  }

  const allBrands = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.projectId, projectId))
    .orderBy(asc(projectBrands.position), asc(projectBrands.id));

  const selected =
    brandIds && brandIds.length > 0
      ? allBrands.filter((b) => brandIds.includes(b.id))
      : endpointMeta.targetKind === "meta_page_id"
        ? allBrands.filter((b) => {
            const ov = readJsonb<BrandOverrides>(b.overridesJson, {});
            return Boolean(ov.metaPageId?.trim());
          })
        : allBrands;

  if (selected.length === 0) {
    throw new TregPolicyError(
      "MISSING_META_PAGE_ID",
      endpointMeta.targetKind === "meta_page_id"
        ? "No brand selected with a pinned Meta Page ID. Open Brand Settings and pin its Meta Page ID first."
        : "No brands selected for Treg multi-channel enrichment.",
      400,
    );
  }

  const country = project.country.toUpperCase();
  const targets: NormalizedTregTarget[] = [];

  for (const b of selected) {
    const ov = readJsonb<BrandOverrides>(b.overridesJson, {});
    let targetIdentifier = "";

    if (endpointMeta.targetKind === "meta_page_id") {
      const metaPageId = ov.metaPageId?.trim() ?? "";
      if (!metaPageId) {
        throw new TregPolicyError(
          "MISSING_META_PAGE_ID",
          `Brand "${b.name}" (${b.domain}) does not have a pinned Meta Page ID. Pin it in Brand Settings before requesting Treg Meta Ads enrichment.`,
          400,
        );
      }
      targetIdentifier = metaPageId;
    } else if (endpointMeta.targetKind === "domain") {
      targetIdentifier = (ov.googleAdvertiserDomain?.trim() || b.domain || "")
        .toLowerCase()
        .replace(/^www\./, "");
    } else if (endpointMeta.channel === "tiktok") {
      targetIdentifier =
        ov.tiktokAdvertiserQuery?.trim() || b.name.trim() || b.domain.trim();
    } else {
      targetIdentifier =
        ov.linkedinAdvertiserName?.trim() || b.name.trim() || b.domain.trim();
    }

    if (!targetIdentifier) {
      throw new TregPolicyError(
        "MISSING_META_PAGE_ID",
        `Brand "${b.name}" (${b.domain}) is missing a target identifier for ${endpoint}.`,
        400,
      );
    }

    targets.push({
      brandId: b.id,
      brandName: b.name,
      domain: b.domain,
      metaPageId: targetIdentifier,
      targetIdentifier,
      channel: endpointMeta.channel,
      country,
      cacheKey: makeTregCacheKey(endpoint, targetIdentifier, country),
    });
  }

  const operations = groupDeduplicatedOperations(targets);
  return { project, targets, operations, allBrands };
}

/**
 * Ensures the `pg-boss@10.4.2` partitioned queue `"treg.execute-paid"` exists
 * with hard `retryLimit: 0` before any transactional `boss.send()` executes.
 */
export async function ensurePaidExecutionQueue(
  boss: PaidBossProducer,
  expireInSeconds = DEFAULT_PAID_JOB_EXPIRE_SECONDS,
): Promise<void> {
  if (typeof boss.createQueue === "function") {
    await boss.createQueue(TREG_PAID_QUEUE_NAME, {
      name: TREG_PAID_QUEUE_NAME,
      retryLimit: 0,
      expireInSeconds,
    });
  }
}

/**
 * Step 1 of durable paid execution:
 * Verifies workspace Treg vault secret, fresh fixed catalog pricing, and
 * workspace-scoped `collector_cache`, then mints a single-use short-TTL
 * `approval_tokens` row (`inputs_hash_version = 2`, canonical `text`
 * `uncached_targets_json` via `canonicalJsonStringify`).
 */
export async function quotePaidTregEnrichment(
  db: AppDbOrTx,
  workspaceId: string,
  params: QuotePaidTregParams,
  deps: PaidServiceBaseDeps = {},
): Promise<TregQuoteResult> {
  const wsId = assertWorkspaceId(workspaceId);
  const endpoint = params.endpoint ?? ALLOWLISTED_TREG_ENDPOINT;
  assertAllowlistedTregEndpoint(endpoint);
  const endpointMeta = getTregEndpointMeta(endpoint);
  const nowFn = deps.now ?? (() => new Date());

  const secret = await readDecryptedConnectorSecret(
    db,
    wsId,
    TREG_SECRET_KEY,
    deps.vaultOptions,
  );
  if (!secret) {
    throw new TregPolicyError(
      "TOKEN_NOT_CONFIGURED",
      "No Treg API token is saved in Settings Vault. Add your Treg token before quoting paid enrichment.",
      400,
    );
  }

  const { targets, operations } = await resolveWorkspaceTregTargets(
    db,
    wsId,
    params.projectId,
    params.brandIds,
    endpoint,
  );

  const priceQuote = await verifyFreshTregPrice(endpoint, {
    safeFetch: deps.safeFetch,
    fetchOptions: deps.fetchOptions,
    priceFetcher: deps.priceFetcher,
    now: nowFn,
  });

  const now = nowFn();
  const opCacheStatus = new Map<string, boolean>();
  let cachedCalls = 0;
  let uncachedCalls = 0;
  const uncachedOperationKeys: string[] = [];

  for (const op of operations) {
    const cached = Boolean(
      await getValidWorkspacePaidCacheRow(db, wsId, op.operationKey, now),
    );
    opCacheStatus.set(op.operationKey, cached);
    if (cached) {
      cachedCalls += 1;
    } else {
      uncachedCalls += 1;
      uncachedOperationKeys.push(op.operationKey);
    }
  }

  const uncachedTargetsJson = serializeUncachedTargetsCanonical(
    uncachedOperationKeys,
  );
  const inputsHash = makeV2InputsHash(endpoint, targets);
  const quotedTotalUsd = microToUsd(uncachedCalls * priceQuote.unitPriceMicro);
  const approvalTokenId = crypto.randomUUID();
  const ttlMs = params.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
  const expiresAt = new Date(now.getTime() + ttlMs);

  const billedOperationsSeen = new Set<string>();
  const targetBreakdown = targets.map((target) => {
    const isCached = Boolean(opCacheStatus.get(target.cacheKey));
    const isDuplicateOfSameTarget = billedOperationsSeen.has(target.cacheKey);
    billedOperationsSeen.add(target.cacheKey);

    return {
      brandId: target.brandId,
      brandName: target.brandName,
      domain: target.domain,
      metaPageId: target.metaPageId,
      targetIdentifier: target.targetIdentifier,
      cached: isCached,
      deduplicatedTarget: isDuplicateOfSameTarget || undefined,
      estimatedCostUsd:
        isCached || isDuplicateOfSameTarget ? 0 : priceQuote.unitPriceUsd,
    };
  });

  await db.insert(approvalTokens).values({
    tokenId: approvalTokenId,
    workspaceId: wsId,
    projectId: params.projectId,
    endpoint,
    inputsHash,
    inputsHashVersion: TREG_INPUTS_HASH_VERSION_V2,
    credentialFingerprint: secret.fingerprintSha256,
    quotedTotalUsd,
    unitPriceMicro: priceQuote.unitPriceMicro,
    uncachedTargetsJson,
    expiresAt,
    consumedAt: null,
    createdAt: now,
  });

  return {
    approvalTokenId,
    workspaceId: wsId,
    projectId: params.projectId,
    endpoint,
    channel: endpointMeta.channel,
    inputsHash,
    inputsHashVersion: TREG_INPUTS_HASH_VERSION_V2,
    credentialFingerprint: secret.fingerprintSha256,
    uncachedTargetsJson,
    unitPriceUsd: priceQuote.unitPriceUsd,
    unitPriceMicro: priceQuote.unitPriceMicro,
    cachedCalls,
    uncachedCalls,
    quotedTotalUsd,
    expiresAt: toCanonicalUtcMsIso(expiresAt),
    priceSourceUrl: priceQuote.sourceUrl,
    targets: targetBreakdown,
  };
}

/**
 * Step 2 of durable paid execution — Single-Transaction Atomic Enqueue:
 *
 * Inside ONE Postgres transaction using the exact transaction-bound `pg.PoolClient`
 * (`db: txAdapter` passed in the 3rd arg of `boss.send`):
 * 1. Locks `projects` (`FOR KEY SHARE` — matches `DELETE FROM projects` lock 1).
 * 2. Locks & verifies `approval_tokens` ownership (`workspace_id`, `project_id`,
 *    `inputs_hash_version === 2`, `inputs_hash`, `credential_fingerprint`,
 *    `unit_price_micro`, canonical `uncached_targets_json`, expiry, single-use)
 *    and atomically consumes it.
 * 3. Locks `paid_operations` (ascending `(workspace_id, operation_key)`) and
 *    `paid_operation_attempts` (ascending `id`), enforcing anti-reclaim locks
 *    (rejects any `in_flight`/`reserved`/`dispatching` or unresolved `uncertain`).
 * 4. Inserts the queued `runs` row, reserved `paid_operation_attempts` rows, and
 *    conditionally upserts `paid_operations` (`last_attempt_id = attempt.id`).
 * 5. Calls `boss.send("treg.execute-paid", payload, { retryLimit: 0, expireInSeconds: 300, db: txAdapter })`.
 *    If `jobId === null` or throws, rolls back the ENTIRE transaction so the
 *    approval token remains unconsumed and 0 runs/attempts/jobs are committed.
 */
export async function consumeApprovalAndEnqueuePaidRun(
  pool: pg.Pool,
  boss: PaidBossProducer,
  workspaceId: string,
  params: EnqueuePaidRunParams,
  deps: EnqueuePaidRunDeps = {},
): Promise<EnqueuedPaidRunResult> {
  const wsId = assertWorkspaceId(workspaceId);
  const endpoint = params.endpoint ?? ALLOWLISTED_TREG_ENDPOINT;
  assertAllowlistedTregEndpoint(endpoint);
  const endpointMeta = getTregEndpointMeta(endpoint);
  const nowFn = deps.now ?? (() => new Date());
  const leaseMs = params.leaseMs ?? DEFAULT_PAID_ATTEMPT_LEASE_MS;
  const expireInSeconds =
    params.expireInSeconds ?? DEFAULT_PAID_JOB_EXPIRE_SECONDS;

  // Verify fresh fixed price BEFORE opening DB tx so no DB locks are held
  // across external catalog HTTP calls. Vault credential is re-read strictly
  // INSIDE the transaction after locking approval_tokens (P1.2).
  const freshPrice = await verifyFreshTregPrice(endpoint, {
    safeFetch: deps.safeFetch,
    fetchOptions: deps.fetchOptions,
    priceFetcher: deps.priceFetcher,
    now: nowFn,
  });

  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const txDb = createAppDb(client);
    const txAdapter = createPgBossTxAdapter(client);

    // 1. Lock parent project row `FOR KEY SHARE` FIRST to align with
    //    `DELETE FROM projects` (`projects -> paid_operations -> paid_operation_attempts -> runs`).
    const [lockedProject] = await txDb
      .select()
      .from(projects)
      .where(
        and(eq(projects.id, params.projectId), eq(projects.workspaceId, wsId)),
      )
      .for("key share")
      .limit(1);

    if (!lockedProject) {
      throw new TregPolicyError(
        "PROJECT_NOT_FOUND",
        `Project "${params.projectId}" not found in workspace.`,
        404,
      );
    }

    // 2. Lock and verify `approval_tokens` row ownership and contract strictly inside tx.
    const [token] = await txDb
      .select()
      .from(approvalTokens)
      .where(eq(approvalTokens.tokenId, params.approvalTokenId))
      .for("update")
      .limit(1);

    // Fresh Postgres DB time evaluated AFTER acquiring row locks (P1.2)
    const now = await queryDbNow(client, deps.now);

    // Re-read current workspace vault credential INSIDE the transaction (P1.2)
    // so a concurrent secret rotation cannot race past approval verification.
    const secret = await readDecryptedConnectorSecret(
      txDb,
      wsId,
      TREG_SECRET_KEY,
      deps.vaultOptions,
    );
    if (!secret) {
      throw new TregPolicyError(
        "TOKEN_NOT_CONFIGURED",
        "No Treg API token is saved in Settings Vault.",
        400,
      );
    }

    if (!token) {
      throw new TregPolicyError(
        "APPROVAL_INVALID",
        "Approval token not found. Request a fresh cost quote first.",
        400,
      );
    }

    // Explicit ownership verification (M1b carry-over note #2)
    if (token.workspaceId !== wsId || token.projectId !== params.projectId) {
      throw new TregPolicyError(
        "APPROVAL_INVALID",
        "Approval token does not belong to the requested workspace or project.",
        400,
      );
    }

    // Explicitly reject unmigrated legacy v1 approval tokens
    if (token.inputsHashVersion !== TREG_INPUTS_HASH_VERSION_V2) {
      throw new TregPolicyError(
        "APPROVAL_VERSION_UNSUPPORTED",
        `Approval token uses unsupported inputs_hash_version=${token.inputsHashVersion}; re-quote to mint a v2 approval token.`,
        409,
      );
    }

    if (token.consumedAt !== null) {
      throw new TregPolicyError(
        "APPROVAL_CONSUMED",
        "Approval token has already been consumed (duplicate / double-click prevented).",
        409,
      );
    }

    if (token.expiresAt.getTime() <= now.getTime()) {
      throw new TregPolicyError(
        "APPROVAL_EXPIRED",
        "Approval token has expired. Request a fresh cost quote.",
        409,
      );
    }

    if (token.endpoint !== endpoint) {
      throw new TregPolicyError(
        "APPROVAL_INVALID",
        "Approval token endpoint does not match the requested endpoint.",
        400,
      );
    }

    const { project, targets, operations, allBrands } =
      await resolveWorkspaceTregTargets(
        txDb,
        wsId,
        params.projectId,
        params.brandIds,
        endpoint,
      );

    const inputsHash = makeV2InputsHash(endpoint, targets);
    if (token.inputsHash !== inputsHash) {
      throw new TregPolicyError(
        "APPROVAL_INVALID",
        "Approval token inputs hash does not match the current normalized targets.",
        400,
      );
    }

    if (token.credentialFingerprint !== secret.fingerprintSha256) {
      throw new TregPolicyError(
        "CREDENTIAL_CHANGED",
        "Saved Treg credential changed since this quote was approved. Please request a fresh quote.",
        409,
      );
    }

    // Re-check workspace-scoped `collector_cache` inside the tx
    const cachedOperations: DeduplicatedTregOperation[] = [];
    const uncachedOperations: DeduplicatedTregOperation[] = [];
    for (const op of operations) {
      const cachedRow = await getValidWorkspacePaidCacheRow(
        txDb,
        wsId,
        op.operationKey,
        now,
      );
      if (cachedRow) {
        cachedOperations.push(op);
      } else {
        uncachedOperations.push(op);
      }
    }

    const uncachedOperationKeys = uncachedOperations
      .map((op) => op.operationKey)
      .sort((a, b) => a.localeCompare(b));
    const currentUncachedJson = serializeUncachedTargetsCanonical(
      uncachedOperationKeys,
    );

    if (currentUncachedJson !== token.uncachedTargetsJson) {
      throw new TregPolicyError(
        "PRICE_CHANGED",
        "Uncached target set changed since approval (cache state changed). Refusing to enqueue; please re-quote.",
        409,
      );
    }

    if (uncachedOperationKeys.length > 0 || token.quotedTotalUsd > 0) {
      if (freshPrice.unitPriceMicro !== token.unitPriceMicro) {
        throw new TregPolicyError(
          "PRICE_CHANGED",
          `Quoted unit price changed since approval (approved ${token.unitPriceMicro} µUSD/call, current ${freshPrice.unitPriceMicro} µUSD/call). Please re-quote.`,
          409,
        );
      }
      const freshTotal = microToUsd(
        uncachedOperationKeys.length * freshPrice.unitPriceMicro,
      );
      if (Math.abs(freshTotal - token.quotedTotalUsd) > 1e-9) {
        throw new TregPolicyError(
          "PRICE_CHANGED",
          `Quoted total changed since approval (quoted $${token.quotedTotalUsd}, current $${freshTotal}). Please re-quote.`,
          409,
        );
      }
    }

    // Atomically consume the single-use approval token using fresh DB time
    const consumed = await txDb
      .update(approvalTokens)
      .set({ consumedAt: now })
      .where(
        and(
          eq(approvalTokens.tokenId, token.tokenId),
          eq(approvalTokens.workspaceId, wsId),
          eq(approvalTokens.projectId, params.projectId),
          isNull(approvalTokens.consumedAt),
          deps.now
            ? gt(approvalTokens.expiresAt, now)
            : sql`${approvalTokens.expiresAt} > NOW()`,
        ),
      )
      .returning({ tokenId: approvalTokens.tokenId });

    if (consumed.length === 0) {
      throw new TregPolicyError(
        "APPROVAL_CONSUMED",
        "Approval token could not be consumed atomically (already used or expired).",
        409,
      );
    }

    // 3. Enforce anti-reclaim lock in exact deterministic lock order:
    //    `paid_operations` (ORDER BY workspace_id, operation_key) ->
    //    `paid_operation_attempts` (ORDER BY id)
    if (uncachedOperationKeys.length > 0) {
      const existingPaidOps = await txDb
        .select()
        .from(paidOperations)
        .where(
          and(
            eq(paidOperations.workspaceId, wsId),
            inArray(paidOperations.operationKey, uncachedOperationKeys),
          ),
        )
        .orderBy(
          asc(paidOperations.workspaceId),
          asc(paidOperations.operationKey),
        )
        .for("update");

      for (const existing of existingPaidOps) {
        if (existing.status === "uncertain") {
          throw new TregPolicyError(
            "UNCERTAIN_PENDING_RECONCILIATION",
            `Paid operation "${existing.operationKey}" is in unresolved uncertain state. Owner reconciliation is required before re-running.`,
            409,
            { operationKey: existing.operationKey },
          );
        }
        if (existing.status === "in_flight") {
          throw new TregPolicyError(
            "DUPLICATE_IN_FLIGHT",
            `Paid operation "${existing.operationKey}" already has an active in-flight reservation/dispatch. Refusing duplicate charge.`,
            409,
            { operationKey: existing.operationKey },
          );
        }
      }

      const blockingAttempts = await txDb
        .select({
          id: paidOperationAttempts.id,
          operationKey: paidOperationAttempts.operationKey,
          status: paidOperationAttempts.status,
        })
        .from(paidOperationAttempts)
        .where(
          and(
            eq(paidOperationAttempts.workspaceId, wsId),
            inArray(paidOperationAttempts.operationKey, uncachedOperationKeys),
            inArray(paidOperationAttempts.status, [
              "reserved",
              "dispatching",
              "uncertain",
            ]),
          ),
        )
        .orderBy(asc(paidOperationAttempts.id))
        .for("update");

      for (const attempt of blockingAttempts) {
        if (attempt.status === "uncertain") {
          throw new TregPolicyError(
            "UNCERTAIN_PENDING_RECONCILIATION",
            `Paid attempt "${attempt.id}" for operation "${attempt.operationKey}" is unresolved uncertain. Owner reconciliation is required.`,
            409,
            { attemptId: attempt.id, operationKey: attempt.operationKey },
          );
        }
        throw new TregPolicyError(
          "DUPLICATE_IN_FLIGHT",
          `Paid attempt "${attempt.id}" for operation "${attempt.operationKey}" is already ${attempt.status}. Refusing duplicate charge.`,
          409,
          { attemptId: attempt.id, operationKey: attempt.operationKey },
        );
      }
    }

    // 4. Create the queued Layer 2 `runs` row
    const runId = crypto.randomUUID();
    const initialCostStatus =
      token.quotedTotalUsd === 0 ? ("free" as const) : ("not_charged" as const);
    const snapshot: RunInputsSnapshot = {
      projectId: project.id,
      projectName: project.name,
      country: project.country,
      capturedAt: toCanonicalUtcMsIso(now),
      brands: allBrands.map((b) => ({
        id: b.id,
        domain: b.domain,
        name: b.name,
        aliases: readJsonb<string[]>(b.aliasesJson, []),
        overrides: readJsonb<BrandOverrides>(b.overridesJson, {}),
      })),
    };

    await txDb.insert(runs).values({
      id: runId,
      projectId: project.id,
      status: "queued",
      layerScope: "layer2_treg",
      inputsSnapshotJson: snapshot as unknown as Record<string, unknown>,
      quotedCostUsd: token.quotedTotalUsd,
      actualCostUsd: null,
      costStatus: initialCostStatus,
      progressJson: {
        totalTasks: targets.length,
        completedTasks: 0,
        currentStep: "Queued for durable paid Treg execution",
        endpoint,
        channel: endpointMeta.channel,
      },
      revision: 0,
      startedAt: now,
      updatedAt: now,
      dispatchedAt: null,
      completedAt: null,
    });

    // 5. Insert reserved `paid_operation_attempts` + atomically upsert `paid_operations`
    //    in ascending `operationKey` order (prevents brand-new key races!).
    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    const reservedAttempts: ReservedAttemptSummary[] = [];

    for (const op of uncachedOperations) {
      const attemptId = crypto.randomUUID();
      const ownerGenerationToken = crypto.randomUUID();
      const idempotencyKey = makeOperationIdempotencyKey(wsId, op.operationKey);

      try {
        await txDb.insert(paidOperationAttempts).values({
          id: attemptId,
          workspaceId: wsId,
          operationKey: op.operationKey,
          approvalTokenId: token.tokenId,
          projectId: project.id,
          runId,
          pgBossJobId: null,
          ownerGenerationToken,
          status: "reserved",
          idempotencyKey,
          unitPriceMicro: token.unitPriceMicro,
          credentialFingerprint: secret.fingerprintSha256,
          reservedAt: now,
          dispatchedAt: null,
          completedAt: null,
          leaseExpiresAt,
          resolutionAuditJson: null,
        });
      } catch (err) {
        if (isPgUniqueViolation(err, "uq_paid_op_attempts_token_key")) {
          throw new TregPolicyError(
            "APPROVAL_CONSUMED",
            "Approval token already reserved an attempt for this operation.",
            409,
          );
        }
        throw err;
      }

      // Atomic conditional upsert prevents two concurrent transactions with
      // distinct valid approval tokens from overwriting an uncommitted
      // brand-new `paid_operations` row.
      const upserted = await txDb
        .insert(paidOperations)
        .values({
          workspaceId: wsId,
          operationKey: op.operationKey,
          endpoint,
          metaPageId: op.metaPageId,
          country: op.country,
          projectId: project.id,
          runId,
          approvalTokenId: token.tokenId,
          lastAttemptId: attemptId,
          idempotencyKey,
          status: "in_flight",
          startedAt: now,
          updatedAt: now,
          expiresAt: leaseExpiresAt,
          resolutionAuditJson: null,
        })
        .onConflictDoUpdate({
          target: [paidOperations.workspaceId, paidOperations.operationKey],
          set: {
            endpoint,
            metaPageId: op.metaPageId,
            country: op.country,
            projectId: project.id,
            runId,
            approvalTokenId: token.tokenId,
            lastAttemptId: attemptId,
            idempotencyKey,
            status: "in_flight",
            startedAt: now,
            updatedAt: now,
            expiresAt: leaseExpiresAt,
            resolutionAuditJson: null,
          },
          setWhere: sql`${paidOperations.status} NOT IN ('in_flight', 'uncertain')`,
        })
        .returning({ operationKey: paidOperations.operationKey });

      if (upserted.length === 0) {
        const [live] = await txDb
          .select({ status: paidOperations.status })
          .from(paidOperations)
          .where(
            and(
              eq(paidOperations.workspaceId, wsId),
              eq(paidOperations.operationKey, op.operationKey),
            ),
          )
          .limit(1);

        if (live?.status === "uncertain") {
          throw new TregPolicyError(
            "UNCERTAIN_PENDING_RECONCILIATION",
            `Paid operation "${op.operationKey}" is in unresolved uncertain state.`,
            409,
            { operationKey: op.operationKey },
          );
        }
        throw new TregPolicyError(
          "DUPLICATE_IN_FLIGHT",
          `Paid operation "${op.operationKey}" is already in flight.`,
          409,
          { operationKey: op.operationKey },
        );
      }

      reservedAttempts.push({
        attemptId,
        operationKey: op.operationKey,
        metaPageId: op.metaPageId,
        targetIdentifier: op.targetIdentifier,
        country: op.country,
        channel: op.channel,
        ownerGenerationToken,
        idempotencyKey,
        unitPriceMicro: token.unitPriceMicro,
        credentialFingerprint: secret.fingerprintSha256,
        leaseExpiresAt: toCanonicalUtcMsIso(leaseExpiresAt),
        brands: op.brands,
      });
    }

    const jobPayload: TregPaidJobPayload = {
      workspaceId: wsId,
      projectId: project.id,
      runId,
      approvalTokenId: token.tokenId,
      endpoint,
      channel: endpointMeta.channel,
      quotedTotalUsd: token.quotedTotalUsd,
      unitPriceMicro: token.unitPriceMicro,
      credentialFingerprint: secret.fingerprintSha256,
      cachedOperations,
      attempts: reservedAttempts,
    };

    await deps.hooks?.beforeBossSend?.({
      runId,
      approvalTokenId: token.tokenId,
      operationKeys: uncachedOperationKeys,
    });

    // 6. Enqueue into `pg-boss@10.4.2` inside THIS SAME Postgres transaction
    //    using the exact 3rd argument `{ retryLimit: 0, expireInSeconds, db: txAdapter }`!
    let jobId: string | null;
    try {
      jobId = await boss.send(TREG_PAID_QUEUE_NAME, jobPayload, {
        retryLimit: 0,
        expireInSeconds,
        db: txAdapter,
      });
    } catch (err) {
      throw new TregPolicyError(
        "ENQUEUE_FAILED",
        `Failed to enqueue paid execution job in pg-boss: ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }

    if (!jobId) {
      throw new TregPolicyError(
        "ENQUEUE_FAILED",
        "pg-boss returned null jobId while enqueuing treg.execute-paid; rolling back entire transaction.",
        500,
      );
    }

    // Persist `pg_boss_job_id` on reserved attempts inside the same tx
    if (reservedAttempts.length > 0) {
      await txDb
        .update(paidOperationAttempts)
        .set({ pgBossJobId: jobId })
        .where(
          and(
            eq(paidOperationAttempts.workspaceId, wsId),
            eq(paidOperationAttempts.runId, runId),
          ),
        );
    }

    // Optional post-boss.send crash hook to verify real pg-boss job rollback (Case 1)
    await deps.hooks?.afterBossSendBeforeCommit?.({
      runId,
      jobId,
      approvalTokenId: token.tokenId,
      operationKeys: uncachedOperationKeys,
    });

    await client.query("COMMIT");
    inTx = false;

    return {
      runId,
      jobId,
      status: "queued",
      workspaceId: wsId,
      projectId: project.id,
      approvalTokenId: token.tokenId,
      endpoint,
      channel: endpointMeta.channel,
      quotedCostUsd: token.quotedTotalUsd,
      costStatus: initialCostStatus,
      attempts: reservedAttempts,
      jobPayload,
    };
  } catch (err) {
    if (inTx) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve original error
      }
    }
    throw err;
  } finally {
    client.release();
  }
}
