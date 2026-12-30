import crypto from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type pg from "pg";
import { type AppDbOrTx, createAppDb } from "../db/client.js";
import { parseJsonText, readJsonb, toCanonicalUtcMsIso } from "../db/jsonb.js";
import { createPgBossTxAdapter } from "../db/pool.js";
import {
  collectorCache,
  observations,
  projectBrands,
  projects,
  runs,
} from "../db/schema/projects.js";
import {
  approvalTokens,
  connectorSecrets,
  paidOperationAttempts,
  paidOperations,
} from "../db/schema/vault-paid.js";
import {
  redactDeep,
  redactSecretValue,
  sanitizeOutboundString,
} from "../services/agent-sanitizer.js";
import { notifyRunEvent } from "../services/projects-service.js";
import { assertWorkspaceId } from "../services/workspace-scope.js";
import type {
  BrandOverrides,
  ObservationLink,
  PaidAdsValue,
} from "../shared/types.js";
import {
  readDecryptedConnectorSecret,
  TREG_SECRET_KEY,
} from "../vault/store.js";
import {
  assertNotMediaReservationCacheKey,
  evictWorkspacePaidCacheKey,
  getValidWorkspacePaidCacheRow,
  makeOperationIdempotencyKey,
  makeTregCacheKey,
  queryDbNow,
} from "./canonical.js";
import {
  type AllowlistedTregEndpoint,
  getTregEndpointMeta,
  isAllowlistedTregEndpoint,
  SCRAPECREATORS_TREG_ENDPOINT,
  TREG_ALLOWED_ORIGIN,
} from "./endpoints.js";
import {
  buildChannelDeepLink,
  buildTregCallUrl,
  extractTregCallIdHeader,
  parseCachedPaidAdsPayload,
  parseTregAdvertiserPayload,
  parseTregCostMicroHeader,
} from "./payload-parser.js";
import {
  createSafeFetchTregTransport,
  verifyFreshTregPrice,
} from "./pricing.js";
import { recomputeAndFinalizeRunIfTerminal } from "./run-accounting.js";
import {
  assertAllowlistedTregEndpoint,
  assertTregOriginUrl,
  DEFAULT_PAID_ATTEMPT_LEASE_MS,
  DEFAULT_TREG_CACHE_TTL_MS,
  microToUsd,
  type PaidAttemptExecutionOutcome,
  type PaidBossProducer,
  type PaidBrandExecutionResult,
  type PaidExecutionHooks,
  type PaidRunExecutionResult,
  type PaidServiceBaseDeps,
  type ReservedAttemptSummary,
  type RunCostStatus,
  TREG_CALL_MAX_BYTES,
  TREG_INPUTS_HASH_VERSION_V2,
  TREG_PAID_QUEUE_NAME,
  type TregPaidJobPayload,
  type TregPaidTransport,
  type TregPaidTransportResponse,
} from "./types.js";

export interface ExecutePaidAttemptParams {
  workspaceId: string;
  projectId: string;
  runId: string;
  endpoint: AllowlistedTregEndpoint;
  attempt: ReservedAttemptSummary;
  /** Optional active pg-boss job ID received by the worker; verified against persisted `pg_boss_job_id`. */
  expectedJobId?: string;
}

export interface ExecutePaidDeps extends PaidServiceBaseDeps {
  /** Authoritative `pg-boss` instance required to verify active job state (`state === 'active'`) before dispatch (P0.4). */
  boss: PaidBossProducer;
  transport?: TregPaidTransport;
  leaseMs?: number;
  cacheTtlMs?: number;
  httpTimeoutMs?: number;
  /** Re-verify runtime price against persisted approved cap before dispatch. Defaults to `true` (P0.3). */
  verifyRuntimePrice?: boolean;
  signal?: AbortSignal;
  /** Optional Postgres `NOTIFY` channel for compact run-revision events. */
  notifyChannel?: string;
  hooks?: PaidExecutionHooks;
}

interface ValidatedDurableContract {
  endpoint: AllowlistedTregEndpoint;
  operationKey: string;
  metaPageId: string;
  country: string;
  idempotencyKey: string;
  approvedUnitPriceMicro: number;
  approvedTotalUsd: number;
  credentialFingerprint: string;
  approvalTokenId: string;
  pgBossJobId: string;
}

const EXPLICIT_NON_BILLING_HTTP_STATUSES = new Set([400, 401, 403, 404, 422]);

async function upsertPaidObservation(
  txDb: AppDbOrTx,
  row: {
    projectId: string;
    runId: string;
    brandId: string;
    provider: string;
    endpoint: string;
    status: string;
    latencyMs: number;
    cached: boolean;
    costUsd: number;
    evidenceJson: Record<string, unknown>;
    typedValueJson: Record<string, unknown>;
    warningsJson: string[];
    linksJson: ObservationLink[];
    errorJson: Record<string, unknown> | null;
    fetchedAt: Date;
  },
): Promise<void> {
  await txDb
    .insert(observations)
    .values({
      id: crypto.randomUUID(),
      projectId: row.projectId,
      runId: row.runId,
      brandId: row.brandId,
      capability: "paid_ads",
      provider: row.provider,
      endpoint: row.endpoint,
      schemaVersion: "1.0.0",
      status: row.status,
      latencyMs: row.latencyMs,
      cached: row.cached,
      costUsd: row.costUsd,
      evidenceJson: row.evidenceJson,
      typedValueJson: row.typedValueJson,
      warningsJson: row.warningsJson,
      linksJson: row.linksJson,
      errorJson: row.errorJson,
      fetchedAt: row.fetchedAt,
    })
    .onConflictDoUpdate({
      target: [
        observations.runId,
        observations.brandId,
        observations.capability,
        observations.provider,
        observations.endpoint,
      ],
      set: {
        status: row.status,
        latencyMs: row.latencyMs,
        cached: row.cached,
        costUsd: row.costUsd,
        evidenceJson: row.evidenceJson,
        typedValueJson: row.typedValueJson,
        warningsJson: row.warningsJson,
        linksJson: row.linksJson,
        errorJson: row.errorJson,
        fetchedAt: row.fetchedAt,
      },
    });
}

function buildCombinedAbortSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new Error("Aborted by caller"));
  };

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason ?? new Error("Aborted by caller"));
      return { signal: controller.signal, cleanup: () => undefined };
    }
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }

  timer = setTimeout(() => {
    controller.abort(
      new Error(`Treg HTTP request timed out after ${timeoutMs}ms`),
    );
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

/**
 * Validates the persisted `paid_operation_attempts` + `paid_operations` +
 * `approval_tokens` contract against the incoming job payload (P0.3).
 * Returns either a durable contract derived strictly from persisted DB rows
 * or an error reason if tampered / mismatched / invalid.
 */
function validatePersistedApprovalContract(params: {
  wsId: string;
  projectId: string;
  runId: string;
  expectedJobId?: string;
  payloadEndpoint: string;
  payloadAttempt: ReservedAttemptSummary;
  paidOp: typeof paidOperations.$inferSelect | undefined;
  attemptRow: typeof paidOperationAttempts.$inferSelect | undefined;
  tokenRow: typeof approvalTokens.$inferSelect | undefined;
}):
  | { ok: true; contract: ValidatedDurableContract }
  | { ok: false; code: string; reason: string; tampered: boolean } {
  const {
    wsId,
    projectId,
    runId,
    expectedJobId,
    payloadEndpoint,
    payloadAttempt,
    paidOp,
    attemptRow,
    tokenRow,
  } = params;

  if (!attemptRow || !paidOp) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason: "Persisted paid attempt or operation row not found.",
      tampered: false,
    };
  }

  if (
    attemptRow.workspaceId !== wsId ||
    paidOp.workspaceId !== wsId ||
    attemptRow.projectId !== projectId ||
    attemptRow.runId !== runId
  ) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason: "Persisted attempt workspace/project/run ownership mismatch.",
      tampered: true,
    };
  }

  if (!tokenRow) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason: "Persisted approval token row not found.",
      tampered: false,
    };
  }

  if (
    tokenRow.workspaceId !== wsId ||
    tokenRow.projectId !== projectId ||
    tokenRow.inputsHashVersion !== TREG_INPUTS_HASH_VERSION_V2 ||
    tokenRow.consumedAt === null
  ) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason:
        "Persisted approval token ownership, version, or consumption contract failed.",
      tampered: true,
    };
  }

  if (!isAllowlistedTregEndpoint(tokenRow.endpoint)) {
    return {
      ok: false,
      code: "ENDPOINT_NOT_ALLOWLISTED",
      reason: `Persisted approval endpoint "${tokenRow.endpoint}" is not allowlisted.`,
      tampered: true,
    };
  }

  if (
    paidOp.endpoint !== tokenRow.endpoint ||
    paidOp.approvalTokenId !== tokenRow.tokenId
  ) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason: "Persisted paid_operations row does not match approval token.",
      tampered: true,
    };
  }

  const recomputedOpKey = makeTregCacheKey(
    paidOp.endpoint,
    paidOp.metaPageId,
    paidOp.country,
  );
  if (
    recomputedOpKey !== attemptRow.operationKey ||
    recomputedOpKey !== paidOp.operationKey
  ) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason: "Recomputed operation_key does not match persisted attempt.",
      tampered: true,
    };
  }

  const approvedKeys = parseJsonText<string[]>(
    tokenRow.uncachedTargetsJson,
    [],
    (val): val is string[] =>
      Array.isArray(val) && val.every((item) => typeof item === "string"),
  );
  if (!approvedKeys.includes(attemptRow.operationKey)) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason:
        "Attempt operation_key is not a member of persisted approval_tokens.uncached_targets_json.",
      tampered: true,
    };
  }

  if (
    attemptRow.unitPriceMicro <= 0 ||
    attemptRow.unitPriceMicro > tokenRow.unitPriceMicro ||
    microToUsd(approvedKeys.length * tokenRow.unitPriceMicro) >
      tokenRow.quotedTotalUsd + 1e-9
  ) {
    return {
      ok: false,
      code: "PRICE_CHANGED",
      reason:
        "Persisted attempt price exceeds approved token unit or total USD cap.",
      tampered: true,
    };
  }

  const expectedIdempotencyKey = makeOperationIdempotencyKey(
    wsId,
    attemptRow.operationKey,
  );
  if (
    attemptRow.idempotencyKey !== expectedIdempotencyKey ||
    paidOp.idempotencyKey !== expectedIdempotencyKey
  ) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason:
        "Persisted idempotency_key does not match canonical workspace operation key.",
      tampered: true,
    };
  }

  if (attemptRow.credentialFingerprint !== tokenRow.credentialFingerprint) {
    return {
      ok: false,
      code: "CREDENTIAL_CHANGED",
      reason:
        "Persisted attempt credential fingerprint does not match approval token.",
      tampered: true,
    };
  }

  if (!attemptRow.pgBossJobId) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason: "Persisted attempt is missing authoritative pg_boss_job_id.",
      tampered: false,
    };
  }

  if (expectedJobId !== undefined && attemptRow.pgBossJobId !== expectedJobId) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason: "Worker job ID does not match persisted attempt pg_boss_job_id.",
      tampered: true,
    };
  }

  // Reject mutable job payload tampering against persisted DB truth (P0.3)
  if (
    payloadEndpoint !== tokenRow.endpoint ||
    payloadAttempt.operationKey !== attemptRow.operationKey ||
    payloadAttempt.metaPageId.trim() !== paidOp.metaPageId.trim() ||
    payloadAttempt.country.toUpperCase() !== paidOp.country.toUpperCase() ||
    payloadAttempt.unitPriceMicro !== attemptRow.unitPriceMicro ||
    payloadAttempt.idempotencyKey !== expectedIdempotencyKey ||
    payloadAttempt.credentialFingerprint !== tokenRow.credentialFingerprint
  ) {
    return {
      ok: false,
      code: "APPROVAL_INVALID",
      reason:
        "Job payload fields do not match persisted approval contract (payload tampering rejected).",
      tampered: true,
    };
  }

  return {
    ok: true,
    contract: {
      endpoint: tokenRow.endpoint,
      operationKey: attemptRow.operationKey,
      metaPageId: paidOp.metaPageId,
      country: paidOp.country,
      idempotencyKey: expectedIdempotencyKey,
      approvedUnitPriceMicro: tokenRow.unitPriceMicro,
      approvedTotalUsd: tokenRow.quotedTotalUsd,
      credentialFingerprint: tokenRow.credentialFingerprint,
      approvalTokenId: tokenRow.tokenId,
      pgBossJobId: attemptRow.pgBossJobId,
    },
  };
}

/**
 * Verifies authoritative `pg-boss` job state === `'active'` inside the active
 * DB transaction (P0.4). Rejects missing, `created`, `retry`, `cancelled`,
 * `failed`, or `completed` jobs.
 */
async function isPgBossJobAuthoritativelyActive(
  boss: PaidBossProducer,
  jobId: string | null,
  txAdapter: ReturnType<typeof createPgBossTxAdapter>,
): Promise<boolean> {
  if (!jobId || typeof boss.getJobById !== "function") {
    return false;
  }
  const job = await boss.getJobById(TREG_PAID_QUEUE_NAME, jobId, {
    db: txAdapter,
    includeArchive: false,
  });
  return job !== null && job.state === "active";
}

/**
 * Cleanly aborts a reserved (`dispatched_at IS NULL`) attempt BEFORE entering
 * `dispatching` / HTTP, using exact single-op deterministic lock order
 * `paid_operations -> paid_operation_attempts -> runs` and atomically
 * recomputing/finalizing `runs` from durable DB rows (P0.2 + P1.1).
 */
async function abortReservedAttemptPreDispatch(
  pool: pg.Pool,
  params: ExecutePaidAttemptParams,
  deps: ExecutePaidDeps,
  reasonCode: string,
  reasonMessage: string,
): Promise<PaidAttemptExecutionOutcome> {
  const wsId = assertWorkspaceId(params.workspaceId);
  const { attempt, endpoint } = params;
  const endpointMeta = getTregEndpointMeta(endpoint);
  const deepLink = buildChannelDeepLink(attempt);

  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const txDb = createAppDb(client);
    const txAdapter = createPgBossTxAdapter(client);

    // Look up persisted operation_key first if payload operationKey might be tampered
    const [attemptSeed] = await txDb
      .select({ operationKey: paidOperationAttempts.operationKey })
      .from(paidOperationAttempts)
      .where(
        and(
          eq(paidOperationAttempts.id, attempt.attemptId),
          eq(paidOperationAttempts.workspaceId, wsId),
        ),
      )
      .limit(1);

    const lockedOpKey = attemptSeed?.operationKey ?? attempt.operationKey;

    // Exact single-op lock order: paid_operations -> paid_operation_attempts -> runs
    const [paidOp] = await txDb
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, lockedOpKey),
        ),
      )
      .for("update")
      .limit(1);

    const [lockedAttempt] = await txDb
      .select()
      .from(paidOperationAttempts)
      .where(
        and(
          eq(paidOperationAttempts.id, attempt.attemptId),
          eq(paidOperationAttempts.workspaceId, wsId),
        ),
      )
      .for("update")
      .limit(1);

    const now = await queryDbNow(client, deps.now);

    if (
      !paidOp ||
      !lockedAttempt ||
      paidOp.lastAttemptId !== attempt.attemptId ||
      lockedAttempt.ownerGenerationToken !== attempt.ownerGenerationToken ||
      lockedAttempt.status !== "reserved" ||
      lockedAttempt.dispatchedAt !== null ||
      lockedAttempt.leaseExpiresAt.getTime() <= now.getTime()
    ) {
      await client.query("ROLLBACK");
      inTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: lockedOpKey,
        outcome: "skipped_guard_failed",
        stopExecution: true,
        httpDispatched: false,
        costStatus: "not_charged",
        costUsd: 0,
        costSource: "none",
        reason:
          "Attempt was no longer reserved/owned/active-lease before pre-dispatch abort.",
        brandResults: [],
      };
    }

    const jobActive = await isPgBossJobAuthoritativelyActive(
      deps.boss,
      lockedAttempt.pgBossJobId,
      txAdapter,
    );
    if (!jobActive) {
      await client.query("ROLLBACK");
      inTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: lockedOpKey,
        outcome: "skipped_guard_failed",
        stopExecution: true,
        httpDispatched: false,
        costStatus: "not_charged",
        costUsd: 0,
        costSource: "none",
        reason:
          "Authoritative pg-boss job is not active during pre-dispatch abort.",
        brandResults: [],
      };
    }

    let lockedRun: typeof runs.$inferSelect | null = null;
    if (lockedAttempt.runId !== null) {
      const [runRow] = await txDb
        .select()
        .from(runs)
        .where(eq(runs.id, lockedAttempt.runId))
        .for("update")
        .limit(1);
      lockedRun = runRow ?? null;
    }

    await txDb
      .update(paidOperationAttempts)
      .set({
        status: "failed_not_charged",
        completedAt: now,
        unitPriceMicro: 0,
      })
      .where(eq(paidOperationAttempts.id, lockedAttempt.id));

    await txDb
      .update(paidOperations)
      .set({
        status: "failed_not_charged",
        updatedAt: now,
      })
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, lockedOpKey),
          eq(paidOperations.lastAttemptId, attempt.attemptId),
        ),
      );

    const brandResults: PaidBrandExecutionResult[] = [];
    for (const target of attempt.brands) {
      if (lockedAttempt.projectId && lockedAttempt.runId && lockedRun) {
        await upsertPaidObservation(txDb, {
          projectId: lockedAttempt.projectId,
          runId: lockedAttempt.runId,
          brandId: target.brandId,
          provider: endpointMeta.provider,
          endpoint: paidOp.endpoint,
          status: "error",
          latencyMs: 0,
          cached: false,
          costUsd: 0,
          evidenceJson: {
            sourceUrl: `${TREG_ALLOWED_ORIGIN}/call/${paidOp.endpoint}`,
            capturedAt: toCanonicalUtcMsIso(now),
            costStatus: "not_charged",
            costSource: "none",
            preDispatchAbortCode: reasonCode,
          },
          typedValueJson: {
            mode: "advertiser_snapshot",
            channel: endpointMeta.channel,
            country: paidOp.country,
            metaPageId: paidOp.metaPageId,
            targetIdentifier: paidOp.metaPageId,
            activeAdCount: null,
            adsReturned: 0,
            truncated: false,
            costStatus: "not_charged",
            costSource: "none",
          } satisfies PaidAdsValue,
          warningsJson: [reasonMessage],
          linksJson: [deepLink],
          errorJson: {
            code: reasonCode,
            message: reasonMessage,
            retryable: false,
          },
          fetchedAt: now,
        });
      }

      brandResults.push({
        brandId: target.brandId,
        brandName: target.brandName,
        status: "error",
        cached: false,
        costUsd: 0,
        costStatus: "not_charged",
        costSource: "none",
        activeAdCount: null,
        adsReturned: 0,
        truncated: false,
        error: reasonMessage,
        operationKey: lockedOpKey,
        attemptId: lockedAttempt.id,
        attemptStatus: "failed_not_charged",
      });
    }

    if (lockedRun) {
      await recomputeAndFinalizeRunIfTerminal(txDb, {
        workspaceId: wsId,
        lockedRun,
        now,
        stepNote: `Aborted before paid dispatch (${reasonCode}; $0.00 charged)`,
        notifyChannel: deps.notifyChannel,
      });
    }

    await client.query("COMMIT");
    inTx = false;

    return {
      attemptId: attempt.attemptId,
      operationKey: lockedOpKey,
      outcome: "aborted_pre_dispatch",
      stopExecution: false,
      httpDispatched: false,
      costStatus: "not_charged",
      costUsd: 0,
      costSource: "none",
      reason: reasonMessage,
      brandResults,
    };
  } catch (err) {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Worker Execution State Machine for a single reserved `paid_operation_attempts` row:
 *
 * - P0.1: Evaluates lease validity using fresh Postgres DB time (`clock_timestamp()`)
 *   AFTER acquiring locks; binds lease-deadline `AbortSignal` into HTTP; fences
 *   post-HTTP persistence on generation token + `last_attempt_id` + `dispatching`
 *   + unexpired lease.
 * - P0.2: Recomputes/finalizes `runs` atomically inside every attempt tx from
 *   durable `paid_operation_attempts` rows (zero in-memory accumulator drift).
 * - P0.3: Revalidates complete persisted `approval_tokens` + `paid_operations` +
 *   `paid_operation_attempts` contract and constructs outbound requests strictly
 *   from validated durable DB columns; enforces runtime price verification by default.
 * - P0.4: Mandates authoritative `pg-boss` `state === 'active'` check inside tx.
 * - P0.5: Preserves positive billing headers on non-OK statuses as `uncertain`;
 *   restricts `failed_not_charged` to explicit non-billing outcomes (`400`/`401`/
 *   `403`/`404`/`422` without positive cost, or explicit `X-Treg-Cost-Micro: 0`);
 *   marks `408`/`429`/`5xx`/ambiguous/missing-billing-header-200 as `uncertain`.
 * - P1.1: Single-op `paid_operations -> paid_operation_attempts -> runs` lock order.
 */
export async function executePaidOperationAttempt(
  pool: pg.Pool,
  params: ExecutePaidAttemptParams,
  deps: ExecutePaidDeps,
): Promise<PaidAttemptExecutionOutcome> {
  const wsId = assertWorkspaceId(params.workspaceId);
  const { attempt } = params;
  const leaseMs = deps.leaseMs ?? DEFAULT_PAID_ATTEMPT_LEASE_MS;
  const cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_TREG_CACHE_TTL_MS;
  const httpTimeoutMs = deps.httpTimeoutMs ?? 20_000;

  if (!deps.boss || typeof deps.boss.getJobById !== "function") {
    return {
      attemptId: attempt.attemptId,
      operationKey: attempt.operationKey,
      outcome: "skipped_guard_failed",
      stopExecution: true,
      httpDispatched: false,
      costStatus: "not_charged",
      costUsd: 0,
      costSource: "none",
      reason:
        "Authoritative pg-boss instance with getJobById is required for worker dispatch.",
      brandResults: [],
    };
  }

  const preDb = createAppDb(pool);

  // -------------------------------------------------------------------------
  // Phase 1: Load & Revalidate Complete Persisted Approval Contract (P0.3)
  // -------------------------------------------------------------------------
  const [preAttemptRow] = await preDb
    .select()
    .from(paidOperationAttempts)
    .where(
      and(
        eq(paidOperationAttempts.id, attempt.attemptId),
        eq(paidOperationAttempts.workspaceId, wsId),
      ),
    )
    .limit(1);

  if (!preAttemptRow) {
    return {
      attemptId: attempt.attemptId,
      operationKey: attempt.operationKey,
      outcome: "skipped_guard_failed",
      stopExecution: true,
      httpDispatched: false,
      costStatus: "not_charged",
      costUsd: 0,
      costSource: "none",
      reason: "Persisted paid_operation_attempts row not found.",
      brandResults: [],
    };
  }

  const [prePaidOp] = await preDb
    .select()
    .from(paidOperations)
    .where(
      and(
        eq(paidOperations.workspaceId, wsId),
        eq(paidOperations.operationKey, preAttemptRow.operationKey),
      ),
    )
    .limit(1);

  const [preTokenRow] = await preDb
    .select()
    .from(approvalTokens)
    .where(eq(approvalTokens.tokenId, preAttemptRow.approvalTokenId))
    .limit(1);

  const preValidation = validatePersistedApprovalContract({
    wsId,
    projectId: params.projectId,
    runId: params.runId,
    expectedJobId: params.expectedJobId,
    payloadEndpoint: params.endpoint,
    payloadAttempt: attempt,
    paidOp: prePaidOp,
    attemptRow: preAttemptRow,
    tokenRow: preTokenRow,
  });

  if (!preValidation.ok) {
    if (preValidation.tampered) {
      return abortReservedAttemptPreDispatch(
        pool,
        params,
        deps,
        preValidation.code,
        preValidation.reason,
      );
    }
    return {
      attemptId: attempt.attemptId,
      operationKey: preAttemptRow.operationKey,
      outcome: "skipped_guard_failed",
      stopExecution: true,
      httpDispatched: false,
      costStatus: "not_charged",
      costUsd: 0,
      costSource: "none",
      reason: preValidation.reason,
      brandResults: [],
    };
  }

  const contract = preValidation.contract;
  assertAllowlistedTregEndpoint(contract.endpoint);
  const endpointMeta = getTregEndpointMeta(contract.endpoint);
  const deepLink = buildChannelDeepLink({
    metaPageId: contract.metaPageId,
    targetIdentifier: contract.metaPageId,
    country: contract.country,
    channel: endpointMeta.channel,
  });

  if (deps.signal?.aborted) {
    return abortReservedAttemptPreDispatch(
      pool,
      params,
      deps,
      "ABORTED_PRE_DISPATCH",
      "Paid execution aborted via AbortSignal before dispatch.",
    );
  }

  // 1a. Live workspace-scoped `collector_cache` recheck (NEVER touches `media_res:*`)
  const preNow = await queryDbNow(pool, deps.now);
  const freshCacheRow = await getValidWorkspacePaidCacheRow(
    preDb,
    wsId,
    contract.operationKey,
    preNow,
  );
  if (freshCacheRow) {
    let cachedValue: PaidAdsValue | null = null;
    try {
      cachedValue = parseCachedPaidAdsPayload(freshCacheRow.payloadJson);
    } catch {
      await evictWorkspacePaidCacheKey(preDb, wsId, contract.operationKey);
      cachedValue = null;
    }

    if (cachedValue) {
      const client = await pool.connect();
      let inTx = false;
      try {
        await client.query("BEGIN");
        inTx = true;
        const txDb = createAppDb(client);
        const txAdapter = createPgBossTxAdapter(client);

        const [paidOp] = await txDb
          .select()
          .from(paidOperations)
          .where(
            and(
              eq(paidOperations.workspaceId, wsId),
              eq(paidOperations.operationKey, contract.operationKey),
            ),
          )
          .for("update")
          .limit(1);

        const [lockedAttempt] = await txDb
          .select()
          .from(paidOperationAttempts)
          .where(
            and(
              eq(paidOperationAttempts.id, attempt.attemptId),
              eq(paidOperationAttempts.workspaceId, wsId),
            ),
          )
          .for("update")
          .limit(1);

        const now = await queryDbNow(client, deps.now);

        if (
          !paidOp ||
          !lockedAttempt ||
          paidOp.lastAttemptId !== attempt.attemptId ||
          lockedAttempt.ownerGenerationToken !== attempt.ownerGenerationToken ||
          lockedAttempt.status !== "reserved" ||
          lockedAttempt.dispatchedAt !== null ||
          lockedAttempt.leaseExpiresAt.getTime() <= now.getTime()
        ) {
          await client.query("ROLLBACK");
          inTx = false;
          return {
            attemptId: attempt.attemptId,
            operationKey: contract.operationKey,
            outcome: "skipped_guard_failed",
            stopExecution: true,
            httpDispatched: false,
            costStatus: "not_charged",
            costUsd: 0,
            costSource: "none",
            reason:
              "Attempt guard failed while resolving pre-dispatch cache hit.",
            brandResults: [],
          };
        }

        const jobActive = await isPgBossJobAuthoritativelyActive(
          deps.boss,
          lockedAttempt.pgBossJobId,
          txAdapter,
        );
        if (!jobActive) {
          await client.query("ROLLBACK");
          inTx = false;
          return {
            attemptId: attempt.attemptId,
            operationKey: contract.operationKey,
            outcome: "skipped_guard_failed",
            stopExecution: true,
            httpDispatched: false,
            costStatus: "not_charged",
            costUsd: 0,
            costSource: "none",
            reason:
              "Authoritative pg-boss job is not active during pre-dispatch cache hit.",
            brandResults: [],
          };
        }

        let lockedRun: typeof runs.$inferSelect | null = null;
        if (lockedAttempt.runId !== null) {
          const [runRow] = await txDb
            .select()
            .from(runs)
            .where(eq(runs.id, lockedAttempt.runId))
            .for("update")
            .limit(1);
          lockedRun = runRow ?? null;
        }

        if (
          !lockedRun ||
          (lockedRun.status !== "queued" && lockedRun.status !== "running")
        ) {
          await client.query("ROLLBACK");
          inTx = false;
          return {
            attemptId: attempt.attemptId,
            operationKey: contract.operationKey,
            outcome: "skipped_guard_failed",
            stopExecution: true,
            httpDispatched: false,
            costStatus: "not_charged",
            costUsd: 0,
            costSource: "none",
            reason: "Run is no longer active during pre-dispatch cache hit.",
            brandResults: [],
          };
        }

        await txDb
          .update(paidOperationAttempts)
          .set({
            status: "failed_not_charged",
            completedAt: now,
            unitPriceMicro: 0,
          })
          .where(eq(paidOperationAttempts.id, lockedAttempt.id));

        await txDb
          .update(paidOperations)
          .set({
            status: "failed_not_charged",
            updatedAt: now,
          })
          .where(
            and(
              eq(paidOperations.workspaceId, wsId),
              eq(paidOperations.operationKey, contract.operationKey),
              eq(paidOperations.lastAttemptId, attempt.attemptId),
            ),
          );

        const brandResults: PaidBrandExecutionResult[] = [];
        for (const target of attempt.brands) {
          if (lockedAttempt.projectId && lockedAttempt.runId) {
            await upsertPaidObservation(txDb, {
              projectId: lockedAttempt.projectId,
              runId: lockedAttempt.runId,
              brandId: target.brandId,
              provider: endpointMeta.provider,
              endpoint: contract.endpoint,
              status: "ok",
              latencyMs: 0,
              cached: true,
              costUsd: 0,
              evidenceJson: {
                sourceUrl: `${TREG_ALLOWED_ORIGIN}/call/${contract.endpoint}`,
                capturedAt: toCanonicalUtcMsIso(freshCacheRow.fetchedAt),
                cacheKey: contract.operationKey,
                cacheExpiresAt: toCanonicalUtcMsIso(freshCacheRow.expiresAt),
                costSource: "cache",
                notes: [
                  "Served from workspace-scoped collector_cache before dispatch ($0.00 spend; 0 HTTP calls).",
                ],
              },
              typedValueJson: {
                ...cachedValue,
                costStatus: "free",
                costSource: "cache",
              },
              warningsJson: cachedValue.truncated
                ? [
                    "Single-page Ad Library snapshot is truncated; removals cannot be inferred.",
                  ]
                : [],
              linksJson: [deepLink],
              errorJson: null,
              fetchedAt: now,
            });
          }

          brandResults.push({
            brandId: target.brandId,
            brandName: target.brandName,
            status: "ok",
            cached: true,
            costUsd: 0,
            costStatus: "free",
            costSource: "cache",
            activeAdCount: cachedValue.activeAdCount ?? null,
            adsReturned: cachedValue.adsReturned ?? 0,
            truncated: Boolean(cachedValue.truncated),
            error: null,
            operationKey: contract.operationKey,
            attemptId: lockedAttempt.id,
            attemptStatus: "failed_not_charged",
          });
        }

        await recomputeAndFinalizeRunIfTerminal(txDb, {
          workspaceId: wsId,
          lockedRun,
          now,
          notifyChannel: deps.notifyChannel,
        });

        await client.query("COMMIT");
        inTx = false;

        return {
          attemptId: attempt.attemptId,
          operationKey: contract.operationKey,
          outcome: "cached_pre_dispatch",
          stopExecution: false,
          httpDispatched: false,
          costStatus: "free",
          costUsd: 0,
          costSource: "cache",
          brandResults,
        };
      } catch (err) {
        if (inTx) {
          await client.query("ROLLBACK").catch(() => undefined);
        }
        throw err;
      } finally {
        client.release();
      }
    }
  }

  // 1b. Re-verify workspace vault credential fingerprint BEFORE dispatch
  const secret = await readDecryptedConnectorSecret(
    preDb,
    wsId,
    TREG_SECRET_KEY,
    deps.vaultOptions,
  );
  if (!secret || secret.fingerprintSha256 !== contract.credentialFingerprint) {
    return abortReservedAttemptPreDispatch(
      pool,
      params,
      deps,
      "CREDENTIAL_CHANGED",
      secret
        ? "Saved Treg credential fingerprint changed between approval and worker dispatch. Aborted pre-dispatch with $0.00 spend."
        : "Treg credential is no longer configured in workspace vault. Aborted pre-dispatch with $0.00 spend.",
    );
  }

  // 1c. Re-verify runtime price quote <= persisted approved cap BEFORE dispatch (default ON per P0.3)
  const shouldVerifyPrice = deps.verifyRuntimePrice !== false;
  if (shouldVerifyPrice) {
    try {
      const freshPrice = await verifyFreshTregPrice(contract.endpoint, {
        safeFetch: deps.safeFetch,
        fetchOptions: deps.fetchOptions,
        priceFetcher: deps.priceFetcher,
        now: deps.now,
      });
      if (freshPrice.unitPriceMicro > contract.approvedUnitPriceMicro) {
        return abortReservedAttemptPreDispatch(
          pool,
          params,
          deps,
          "PRICE_CHANGED",
          `Runtime unit price (${freshPrice.unitPriceMicro} µUSD) exceeds approved cap (${contract.approvedUnitPriceMicro} µUSD). Aborted pre-dispatch with $0.00 spend.`,
        );
      }
    } catch (err) {
      const safeErr = sanitizeOutboundString(
        redactSecretValue(
          err instanceof Error ? err.message : String(err),
          secret.plaintext,
        ),
      );
      return abortReservedAttemptPreDispatch(
        pool,
        params,
        deps,
        "PRICE_UNKNOWN",
        `Runtime price verification failed before dispatch (${safeErr}). Aborted pre-dispatch with $0.00 spend.`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Phase 2: Guarded `dispatching` Commit BEFORE External HTTP I/O
  // Exact single-op lock order: paid_operations -> paid_operation_attempts -> runs
  // Fresh Postgres DB time evaluated AFTER acquiring locks (P0.1)!
  // -------------------------------------------------------------------------
  const dispatchClient = await pool.connect();
  let dispatchInTx = false;
  let committedLeaseExpiresAt: Date | null = null;
  let verifiedContract: ValidatedDurableContract = contract;
  let dispatchSecretPlaintext = secret.plaintext;

  try {
    await dispatchClient.query("BEGIN");
    dispatchInTx = true;
    const txDb = createAppDb(dispatchClient);
    const txAdapter = createPgBossTxAdapter(dispatchClient);

    const [paidOp] = await txDb
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, contract.operationKey),
        ),
      )
      .for("update")
      .limit(1);

    const [lockedAttempt] = await txDb
      .select()
      .from(paidOperationAttempts)
      .where(
        and(
          eq(paidOperationAttempts.id, attempt.attemptId),
          eq(paidOperationAttempts.workspaceId, wsId),
        ),
      )
      .for("update")
      .limit(1);

    let lockedRun: typeof runs.$inferSelect | null = null;
    if (lockedAttempt?.runId) {
      const [runRow] = await txDb
        .select()
        .from(runs)
        .where(eq(runs.id, lockedAttempt.runId))
        .for("update")
        .limit(1);
      lockedRun = runRow ?? null;
    }

    await deps.hooks?.afterLockInDispatch?.({
      attemptId: attempt.attemptId,
      operationKey: contract.operationKey,
      runId: params.runId,
    });

    // Fresh DB time AFTER acquiring row locks & hooks (P0.1!)
    const dispatchNow = await queryDbNow(dispatchClient, deps.now);

    // Re-load persisted approval token and current vault credential INSIDE lock tx (P0.3)
    const [lockedToken] = lockedAttempt
      ? await txDb
          .select()
          .from(approvalTokens)
          .where(eq(approvalTokens.tokenId, lockedAttempt.approvalTokenId))
          .limit(1)
      : [undefined];

    const lockedSecret = await readDecryptedConnectorSecret(
      txDb,
      wsId,
      TREG_SECRET_KEY,
      deps.vaultOptions,
    );

    const lockedValidation = validatePersistedApprovalContract({
      wsId,
      projectId: params.projectId,
      runId: params.runId,
      expectedJobId: params.expectedJobId,
      payloadEndpoint: params.endpoint,
      payloadAttempt: attempt,
      paidOp,
      attemptRow: lockedAttempt,
      tokenRow: lockedToken,
    });

    // Authoritative `pg-boss` job state === `'active'` check (P0.4!)
    const jobActive =
      lockedAttempt !== undefined &&
      (await isPgBossJobAuthoritativelyActive(
        deps.boss,
        lockedAttempt.pgBossJobId,
        txAdapter,
      ));

    const credentialStillMatches =
      lockedSecret !== null &&
      lockedValidation.ok &&
      lockedSecret.fingerprintSha256 ===
        lockedValidation.contract.credentialFingerprint;

    const guardsPass =
      lockedValidation.ok &&
      credentialStillMatches &&
      jobActive &&
      Boolean(paidOp) &&
      Boolean(lockedAttempt) &&
      paidOp?.lastAttemptId === attempt.attemptId &&
      lockedAttempt?.ownerGenerationToken === attempt.ownerGenerationToken &&
      lockedAttempt?.status === "reserved" &&
      lockedAttempt?.dispatchedAt === null &&
      lockedAttempt.leaseExpiresAt.getTime() > dispatchNow.getTime() &&
      lockedAttempt.projectId !== null &&
      lockedAttempt.runId !== null &&
      Boolean(lockedRun) &&
      (lockedRun?.status === "queued" || lockedRun?.status === "running");

    if (!guardsPass || !lockedAttempt || !lockedRun || !lockedValidation.ok) {
      await dispatchClient.query("ROLLBACK");
      dispatchInTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: contract.operationKey,
        outcome: "skipped_guard_failed",
        stopExecution: true,
        httpDispatched: false,
        costStatus: "not_charged",
        costUsd: 0,
        costSource: "none",
        reason: !jobActive
          ? "Authoritative pg-boss job is not in active state prior to dispatch."
          : !lockedValidation.ok
            ? lockedValidation.reason
            : !credentialStillMatches
              ? "Vault credential changed prior to dispatching lock commit."
              : "Guarded dispatching precondition failed (expired lease, generation mismatch, reconciled, or deleted project/run).",
        brandResults: [],
      };
    }

    verifiedContract = lockedValidation.contract;
    dispatchSecretPlaintext = lockedSecret.plaintext;
    const extendedLease = new Date(dispatchNow.getTime() + leaseMs);

    await txDb
      .update(paidOperations)
      .set({
        status: "in_flight",
        updatedAt: dispatchNow,
        expiresAt: extendedLease,
      })
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, verifiedContract.operationKey),
          eq(paidOperations.lastAttemptId, attempt.attemptId),
        ),
      );

    const updatedAttempt = await txDb
      .update(paidOperationAttempts)
      .set({
        status: "dispatching",
        dispatchedAt: dispatchNow,
        leaseExpiresAt: extendedLease,
      })
      .where(
        and(
          eq(paidOperationAttempts.id, attempt.attemptId),
          eq(paidOperationAttempts.workspaceId, wsId),
          eq(
            paidOperationAttempts.ownerGenerationToken,
            attempt.ownerGenerationToken,
          ),
          eq(paidOperationAttempts.status, "reserved"),
          sql`${paidOperationAttempts.dispatchedAt} IS NULL`,
        ),
      )
      .returning({ id: paidOperationAttempts.id });

    if (updatedAttempt.length === 0) {
      await dispatchClient.query("ROLLBACK");
      dispatchInTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: verifiedContract.operationKey,
        outcome: "skipped_guard_failed",
        stopExecution: true,
        httpDispatched: false,
        costStatus: "not_charged",
        costUsd: 0,
        costSource: "none",
        reason: "Guarded dispatching UPDATE matched 0 rows.",
        brandResults: [],
      };
    }

    const existingProgress = readJsonb<Record<string, unknown>>(
      lockedRun.progressJson,
      {},
    );
    const [dispatchedRun] = await txDb
      .update(runs)
      .set({
        status: "running",
        dispatchedAt: lockedRun.dispatchedAt ?? dispatchNow,
        costStatus: "uncertain",
        updatedAt: dispatchNow,
        revision: sql`${runs.revision} + 1`,
        progressJson: {
          ...existingProgress,
          currentStep: `Dispatching paid Treg request for ${verifiedContract.metaPageId}`,
        },
      })
      .where(eq(runs.id, lockedRun.id))
      .returning({ id: runs.id, revision: runs.revision, status: runs.status });

    if (dispatchedRun) {
      await notifyRunEvent(
        txDb,
        {
          runId: dispatchedRun.id,
          revision: dispatchedRun.revision,
          status: dispatchedRun.status,
        },
        deps.notifyChannel,
      );
    }

    await dispatchClient.query("COMMIT");
    dispatchInTx = false;
    committedLeaseExpiresAt = extendedLease;
  } catch (err) {
    if (dispatchInTx) {
      await dispatchClient.query("ROLLBACK").catch(() => undefined);
    }
    throw err;
  } finally {
    dispatchClient.release();
  }

  if (!committedLeaseExpiresAt) {
    return {
      attemptId: attempt.attemptId,
      operationKey: verifiedContract.operationKey,
      outcome: "skipped_guard_failed",
      stopExecution: true,
      httpDispatched: false,
      costStatus: "not_charged",
      costUsd: 0,
      costSource: "none",
      reason: "Dispatch transition did not commit.",
      brandResults: [],
    };
  }

  // Crash-injection seam AFTER committing `dispatching` (`dispatched_at IS NOT NULL`)
  // and strictly BEFORE issuing external HTTP!
  await deps.hooks?.afterDispatchCommitBeforeHttp?.({
    attemptId: attempt.attemptId,
    operationKey: verifiedContract.operationKey,
    runId: params.runId,
    leaseExpiresAt: committedLeaseExpiresAt,
  });

  // -------------------------------------------------------------------------
  // Phase 3: Pre-HTTP Lease-Deadline Fence + External HTTP I/O OUTSIDE DB Tx
  // Construct request strictly from validated durable DB fields (P0.1 + P0.3)!
  // -------------------------------------------------------------------------
  const preHttpNow = await queryDbNow(pool, deps.now);
  const remainingLeaseMs =
    committedLeaseExpiresAt.getTime() - preHttpNow.getTime();
  if (remainingLeaseMs <= 0) {
    // Lease already expired before HTTP could start: refuse to dispatch HTTP;
    // attempt remains `dispatching` (`dispatched_at IS NOT NULL`) so reconciler
    // conservatively marks it `uncertain` (0 HTTP calls, never `not_charged`).
    // Sets `stopExecution: true` so outer multi-target loop stops immediately (P0.2).
    return {
      attemptId: attempt.attemptId,
      operationKey: verifiedContract.operationKey,
      outcome: "uncertain",
      stopExecution: true,
      httpDispatched: false,
      costStatus: "uncertain",
      costUsd: 0,
      costSource: "none",
      reason:
        "Worker lease expired immediately before outbound HTTP dispatch; fenced with 0 HTTP calls.",
      brandResults: [],
    };
  }

  const callUrl = buildTregCallUrl(verifiedContract.endpoint, {
    metaPageId: verifiedContract.metaPageId,
    targetIdentifier: verifiedContract.metaPageId,
    country: verifiedContract.country,
  });
  assertTregOriginUrl(callUrl);
  const transport =
    deps.transport ??
    createSafeFetchTregTransport({
      safeFetchPort: deps.safeFetch,
      fetchOptions: deps.fetchOptions,
    });

  // Bind lease-deadline into AbortSignal so hung HTTP aborts at lease expiry (P0.1)
  const effectiveHttpTimeoutMs = Math.max(
    1,
    Math.min(httpTimeoutMs, remainingLeaseMs),
  );
  const { signal: httpSignal, cleanup: cleanupSignal } =
    buildCombinedAbortSignal(deps.signal, effectiveHttpTimeoutMs);
  const httpStartedMs = Date.now();
  let res: TregPaidTransportResponse;
  try {
    res = await transport.callTreg({
      url: callUrl,
      method: "GET",
      headers: {
        accept: "application/json",
        "X-Treg-Token": dispatchSecretPlaintext,
        "Idempotency-Key": verifiedContract.idempotencyKey,
        "X-Treg-Route-Max-Cost": String(
          microToUsd(verifiedContract.approvedUnitPriceMicro),
        ),
      },
      timeoutMs: effectiveHttpTimeoutMs,
      maxBytes: TREG_CALL_MAX_BYTES,
      signal: httpSignal,
    });
  } catch (err) {
    const safeMsg = sanitizeOutboundString(
      redactSecretValue(
        err instanceof Error ? err.message : String(err),
        dispatchSecretPlaintext,
      ),
    );
    res = {
      ok: false,
      status: 0,
      headers: {},
      text: "",
      latencyMs: Math.max(0, Date.now() - httpStartedMs),
      truncated: false,
      isBinary: false,
      error: safeMsg,
    };
  } finally {
    cleanupSignal();
  }

  // Crash-injection seam AFTER external HTTP returns, BEFORE post-success DB commit!
  await deps.hooks?.afterHttpBeforePostCommit?.({
    attemptId: attempt.attemptId,
    operationKey: verifiedContract.operationKey,
    runId: params.runId,
    response: res,
  });

  // -------------------------------------------------------------------------
  // Phase 4: Atomic Post-Dispatch Persistence Transaction
  // Exact single-op lock order: paid_operations -> paid_operation_attempts -> runs
  // Fresh DB-time lease & ownership fencing (P0.1) + atomic run accounting (P0.2)
  // -------------------------------------------------------------------------
  const tregCallId = extractTregCallIdHeader(
    res.headers,
    dispatchSecretPlaintext,
  );
  const billingHeader = parseTregCostMicroHeader(res.headers);
  const approvedUnitPriceUsd = microToUsd(
    verifiedContract.approvedUnitPriceMicro,
  );

  const commitClient = await pool.connect();
  let commitInTx = false;
  try {
    await commitClient.query("BEGIN");
    commitInTx = true;
    const txDb = createAppDb(commitClient);

    const [paidOp] = await txDb
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, verifiedContract.operationKey),
        ),
      )
      .for("update")
      .limit(1);

    const [lockedAttempt] = await txDb
      .select()
      .from(paidOperationAttempts)
      .where(
        and(
          eq(paidOperationAttempts.id, attempt.attemptId),
          eq(paidOperationAttempts.workspaceId, wsId),
        ),
      )
      .for("update")
      .limit(1);

    let lockedRun: typeof runs.$inferSelect | null = null;
    if (lockedAttempt?.runId) {
      const [runRow] = await txDb
        .select()
        .from(runs)
        .where(eq(runs.id, lockedAttempt.runId))
        .for("update")
        .limit(1);
      lockedRun = runRow ?? null;
    }

    // Fresh DB time AFTER acquiring row locks (P0.1!)
    const commitNow = await queryDbNow(commitClient, deps.now);

    // Strict 4-part stale-worker fencing check (P0.1):
    // 1. paidOp.lastAttemptId === attemptId
    // 2. ownerGenerationToken matches
    // 3. status === 'dispatching' (not already reconciled)
    // 4. leaseExpiresAt > fresh DB NOW()
    if (
      !paidOp ||
      !lockedAttempt ||
      paidOp.lastAttemptId !== attempt.attemptId ||
      lockedAttempt.ownerGenerationToken !== attempt.ownerGenerationToken ||
      lockedAttempt.status !== "dispatching" ||
      lockedAttempt.leaseExpiresAt.getTime() <= commitNow.getTime()
    ) {
      await commitClient.query("ROLLBACK");
      commitInTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: verifiedContract.operationKey,
        outcome: "uncertain",
        stopExecution: true,
        httpDispatched: true,
        costStatus: "uncertain",
        costUsd: 0,
        costSource: "none",
        reason:
          "Stale or lease-expired worker fenced out during post-dispatch commit; refusing to overwrite state.",
        brandResults: [],
      };
    }

    const canWriteObservations = Boolean(
      lockedAttempt.projectId && lockedAttempt.runId && lockedRun,
    );

    // Case A: Network error / timeout / abort -> UNCERTAIN (anti-reclaim lock active, ZERO retry)
    if (res.error) {
      const safeErr = sanitizeOutboundString(
        redactSecretValue(res.error, dispatchSecretPlaintext),
      );
      await txDb
        .update(paidOperationAttempts)
        .set({ status: "uncertain", completedAt: commitNow })
        .where(eq(paidOperationAttempts.id, lockedAttempt.id));

      await txDb
        .update(paidOperations)
        .set({ status: "uncertain", updatedAt: commitNow })
        .where(
          and(
            eq(paidOperations.workspaceId, wsId),
            eq(paidOperations.operationKey, verifiedContract.operationKey),
            eq(paidOperations.lastAttemptId, attempt.attemptId),
          ),
        );

      const brandResults: PaidBrandExecutionResult[] = [];
      for (const target of attempt.brands) {
        if (
          canWriteObservations &&
          lockedAttempt.projectId &&
          lockedAttempt.runId
        ) {
          await upsertPaidObservation(txDb, {
            projectId: lockedAttempt.projectId,
            runId: lockedAttempt.runId,
            brandId: target.brandId,
            provider: endpointMeta.provider,
            endpoint: verifiedContract.endpoint,
            status: "error",
            latencyMs: Math.round(res.latencyMs),
            cached: false,
            costUsd: 0,
            evidenceJson: {
              sourceUrl: callUrl,
              httpStatus: res.status,
              capturedAt: toCanonicalUtcMsIso(commitNow),
              idempotencyKey: verifiedContract.idempotencyKey,
              tregCallId,
              costStatus: "uncertain",
              notes: [
                "Ambiguous timeout/network/abort error after paid dispatch. Marked uncertain with anti-reclaim lock and ZERO automatic retry.",
              ],
            },
            typedValueJson: {
              mode: "advertiser_snapshot",
              channel: endpointMeta.channel,
              country: verifiedContract.country,
              metaPageId: verifiedContract.metaPageId,
              targetIdentifier: verifiedContract.metaPageId,
              activeAdCount: null,
              adsReturned: 0,
              truncated: false,
              tregCallId,
              costStatus: "uncertain",
              costSource: "none",
            } satisfies PaidAdsValue,
            warningsJson: [
              `Ambiguous network/timeout error (${safeErr}). Marked uncertain with ZERO automatic retry.`,
            ],
            linksJson: [deepLink],
            errorJson: {
              code: "AMBIGUOUS_TIMEOUT",
              message: safeErr,
              retryable: false,
            },
            fetchedAt: commitNow,
          });
        }
        brandResults.push({
          brandId: target.brandId,
          brandName: target.brandName,
          status: "error",
          cached: false,
          costUsd: 0,
          costStatus: "uncertain",
          costSource: "none",
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: safeErr,
          operationKey: verifiedContract.operationKey,
          attemptId: lockedAttempt.id,
          attemptStatus: "uncertain",
        });
      }

      if (lockedRun) {
        await recomputeAndFinalizeRunIfTerminal(txDb, {
          workspaceId: wsId,
          lockedRun,
          now: commitNow,
          notifyChannel: deps.notifyChannel,
        });
      }

      await commitClient.query("COMMIT");
      commitInTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: verifiedContract.operationKey,
        outcome: "uncertain",
        stopExecution: false,
        httpDispatched: true,
        costStatus: "uncertain",
        costUsd: 0,
        costSource: "none",
        reason: safeErr,
        brandResults,
      };
    }

    // Case B: Non-OK HTTP status — Strict Non-OK Billing Classifier (P0.5)!
    if (!res.ok) {
      const hasMalformedBillingHeader =
        billingHeader.raw !== null && !billingHeader.valid;
      const hasPositiveBillingHeader =
        billingHeader.valid &&
        billingHeader.micro !== null &&
        billingHeader.micro > 0;
      const hasExplicitZeroBillingHeader =
        billingHeader.valid && billingHeader.micro === 0;

      const isExplicitNonBilling =
        !hasMalformedBillingHeader &&
        !hasPositiveBillingHeader &&
        res.status !== 408 &&
        res.status !== 429 &&
        res.status < 500 &&
        (EXPLICIT_NON_BILLING_HTTP_STATUSES.has(res.status) ||
          hasExplicitZeroBillingHeader);

      const nextStatus = isExplicitNonBilling
        ? ("failed_not_charged" as const)
        : ("uncertain" as const);
      const callCostStatus: RunCostStatus = isExplicitNonBilling
        ? "not_charged"
        : "uncertain";
      const billedUsd = hasPositiveBillingHeader
        ? microToUsd(billingHeader.micro as number)
        : 0;
      const costSource =
        hasPositiveBillingHeader || hasExplicitZeroBillingHeader
          ? ("provider_header" as const)
          : ("none" as const);

      const isAuthRejection = res.status === 401 || res.status === 403;
      const errMsg = hasPositiveBillingHeader
        ? `Treg returned HTTP ${res.status} with positive billing header (${billingHeader.raw} µUSD). Marked uncertain to prevent silent cost loss or double charge.`
        : isAuthRejection && isExplicitNonBilling
          ? `Treg rejected credentials (HTTP ${res.status}). Check your Treg token in Settings Vault.`
          : `Treg call failed with HTTP ${res.status} (provider error body withheld for security).`;

      await txDb
        .update(paidOperationAttempts)
        .set({
          status: nextStatus,
          completedAt: commitNow,
          ...(hasPositiveBillingHeader && billingHeader.micro !== null
            ? { unitPriceMicro: billingHeader.micro }
            : isExplicitNonBilling
              ? { unitPriceMicro: 0 }
              : {}),
        })
        .where(eq(paidOperationAttempts.id, lockedAttempt.id));

      await txDb
        .update(paidOperations)
        .set({ status: nextStatus, updatedAt: commitNow })
        .where(
          and(
            eq(paidOperations.workspaceId, wsId),
            eq(paidOperations.operationKey, verifiedContract.operationKey),
            eq(paidOperations.lastAttemptId, attempt.attemptId),
          ),
        );

      const brandResults: PaidBrandExecutionResult[] = [];
      for (let idx = 0; idx < attempt.brands.length; idx += 1) {
        const target = attempt.brands[idx];
        if (!target) continue;
        const brandCost = idx === 0 ? billedUsd : 0;

        if (
          canWriteObservations &&
          lockedAttempt.projectId &&
          lockedAttempt.runId
        ) {
          await upsertPaidObservation(txDb, {
            projectId: lockedAttempt.projectId,
            runId: lockedAttempt.runId,
            brandId: target.brandId,
            provider: endpointMeta.provider,
            endpoint: verifiedContract.endpoint,
            status: res.status === 429 ? "blocked" : "error",
            latencyMs: Math.round(res.latencyMs),
            cached: false,
            costUsd: brandCost,
            evidenceJson: {
              sourceUrl: callUrl,
              httpStatus: res.status,
              capturedAt: toCanonicalUtcMsIso(commitNow),
              idempotencyKey: verifiedContract.idempotencyKey,
              tregCallId,
              costMicroHeader: billingHeader.raw,
              costStatus: callCostStatus,
              costSource,
            },
            typedValueJson: {
              mode: "advertiser_snapshot",
              channel: endpointMeta.channel,
              country: verifiedContract.country,
              metaPageId: verifiedContract.metaPageId,
              targetIdentifier: verifiedContract.metaPageId,
              activeAdCount: null,
              adsReturned: 0,
              truncated: false,
              tregCallId,
              costStatus: callCostStatus,
              costSource,
            } satisfies PaidAdsValue,
            warningsJson: [errMsg],
            linksJson: [deepLink],
            errorJson: {
              code:
                isAuthRejection && isExplicitNonBilling
                  ? "INVALID_TREG_TOKEN"
                  : `TREG_HTTP_${res.status}`,
              message: errMsg,
              retryable: false,
            },
            fetchedAt: commitNow,
          });
        }

        brandResults.push({
          brandId: target.brandId,
          brandName: target.brandName,
          status: res.status === 429 ? "blocked" : "error",
          cached: false,
          costUsd: brandCost,
          costStatus: callCostStatus,
          costSource,
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: errMsg,
          operationKey: verifiedContract.operationKey,
          attemptId: lockedAttempt.id,
          attemptStatus: nextStatus,
        });
      }

      if (lockedRun) {
        await recomputeAndFinalizeRunIfTerminal(txDb, {
          workspaceId: wsId,
          lockedRun,
          now: commitNow,
          notifyChannel: deps.notifyChannel,
        });
      }

      await commitClient.query("COMMIT");
      commitInTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: verifiedContract.operationKey,
        outcome:
          nextStatus === "failed_not_charged"
            ? "failed_not_charged"
            : "uncertain",
        stopExecution: false,
        httpDispatched: true,
        costStatus: callCostStatus,
        costUsd: billedUsd,
        costSource,
        reason: errMsg,
        brandResults,
      };
    }

    // Case C: HTTP 200 OK — Strict billing header & JSON payload validation!
    const hasConfirmedCostHeader =
      billingHeader.valid && billingHeader.micro !== null;
    const callCostUsd = hasConfirmedCostHeader
      ? microToUsd(billingHeader.micro as number)
      : approvedUnitPriceUsd;
    const callCostStatus: "confirmed" | "uncertain" = hasConfirmedCostHeader
      ? "confirmed"
      : "uncertain";
    const callCostSource: "provider_header" | "estimated_from_quote" =
      hasConfirmedCostHeader ? "provider_header" : "estimated_from_quote";

    // Strict Billing-Header Preservation (`v041-hardening.test.ts:989`):
    // HTTP 200 WITHOUT a valid `X-Treg-Cost-Micro` header MUST transition
    // `paid_operation_attempts` AND `paid_operations` to `uncertain` (NEVER
    // `completed`, NEVER `failed_not_charged`, anti-reclaim lock active!).
    const targetPaidStatus = hasConfirmedCostHeader
      ? ("completed" as const)
      : ("uncertain" as const);

    if (res.truncated || res.isBinary) {
      const payloadErr = res.truncated
        ? "Treg response exceeded max byte limit and was truncated; refusing to cache incomplete ad payload."
        : "Treg returned unexpected binary response instead of JSON.";

      await txDb
        .update(paidOperationAttempts)
        .set({
          status: targetPaidStatus,
          completedAt: commitNow,
          ...(hasConfirmedCostHeader && billingHeader.micro !== null
            ? { unitPriceMicro: billingHeader.micro }
            : {}),
        })
        .where(eq(paidOperationAttempts.id, lockedAttempt.id));

      await txDb
        .update(paidOperations)
        .set({ status: targetPaidStatus, updatedAt: commitNow })
        .where(
          and(
            eq(paidOperations.workspaceId, wsId),
            eq(paidOperations.operationKey, verifiedContract.operationKey),
            eq(paidOperations.lastAttemptId, attempt.attemptId),
          ),
        );

      const brandResults: PaidBrandExecutionResult[] = [];
      for (let idx = 0; idx < attempt.brands.length; idx += 1) {
        const target = attempt.brands[idx];
        if (!target) continue;
        const brandCost = idx === 0 ? callCostUsd : 0;
        if (
          canWriteObservations &&
          lockedAttempt.projectId &&
          lockedAttempt.runId
        ) {
          await upsertPaidObservation(txDb, {
            projectId: lockedAttempt.projectId,
            runId: lockedAttempt.runId,
            brandId: target.brandId,
            provider: endpointMeta.provider,
            endpoint: verifiedContract.endpoint,
            status: "error",
            latencyMs: Math.round(res.latencyMs),
            cached: false,
            costUsd: brandCost,
            evidenceJson: {
              sourceUrl: callUrl,
              httpStatus: res.status,
              capturedAt: toCanonicalUtcMsIso(commitNow),
              idempotencyKey: verifiedContract.idempotencyKey,
              tregCallId,
              costStatus: callCostStatus,
              costSource: callCostSource,
              truncatedResponse: res.truncated,
            },
            typedValueJson: {
              mode: "advertiser_snapshot",
              channel: endpointMeta.channel,
              country: verifiedContract.country,
              metaPageId: verifiedContract.metaPageId,
              targetIdentifier: verifiedContract.metaPageId,
              activeAdCount: null,
              adsReturned: 0,
              truncated: true,
              tregCallId,
              costStatus: callCostStatus,
              costSource: callCostSource,
            } satisfies PaidAdsValue,
            warningsJson: [payloadErr],
            linksJson: [deepLink],
            errorJson: {
              code: "INVALID_TREG_PAYLOAD",
              message: payloadErr,
              retryable: false,
            },
            fetchedAt: commitNow,
          });
        }
        brandResults.push({
          brandId: target.brandId,
          brandName: target.brandName,
          status: "error",
          cached: false,
          costUsd: brandCost,
          costStatus: callCostStatus,
          costSource: callCostSource,
          activeAdCount: null,
          adsReturned: 0,
          truncated: true,
          error: payloadErr,
          operationKey: verifiedContract.operationKey,
          attemptId: lockedAttempt.id,
          attemptStatus: targetPaidStatus,
        });
      }

      if (lockedRun) {
        await recomputeAndFinalizeRunIfTerminal(txDb, {
          workspaceId: wsId,
          lockedRun,
          now: commitNow,
          notifyChannel: deps.notifyChannel,
        });
      }

      await commitClient.query("COMMIT");
      commitInTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: verifiedContract.operationKey,
        outcome: hasConfirmedCostHeader ? "completed" : "uncertain",
        stopExecution: false,
        httpDispatched: true,
        costStatus: callCostStatus,
        costUsd: hasConfirmedCostHeader ? callCostUsd : 0,
        costSource: callCostSource,
        reason: payloadErr,
        brandResults,
      };
    }

    let paidValue: PaidAdsValue;
    try {
      paidValue = parseTregAdvertiserPayload(
        res.text,
        {
          country: verifiedContract.country,
          metaPageId: verifiedContract.metaPageId,
        },
        tregCallId,
        callCostStatus,
        {
          secretToRedact: dispatchSecretPlaintext,
          costSource: callCostSource,
          endpoint: verifiedContract.endpoint,
          sortedByImpressions:
            verifiedContract.endpoint === SCRAPECREATORS_TREG_ENDPOINT,
        },
      );
    } catch (parseErr) {
      const payloadErr = sanitizeOutboundString(
        redactSecretValue(
          parseErr instanceof Error
            ? parseErr.message
            : "Malformed Treg JSON payload",
          dispatchSecretPlaintext,
        ),
      );

      await txDb
        .update(paidOperationAttempts)
        .set({
          status: targetPaidStatus,
          completedAt: commitNow,
          ...(hasConfirmedCostHeader && billingHeader.micro !== null
            ? { unitPriceMicro: billingHeader.micro }
            : {}),
        })
        .where(eq(paidOperationAttempts.id, lockedAttempt.id));

      await txDb
        .update(paidOperations)
        .set({ status: targetPaidStatus, updatedAt: commitNow })
        .where(
          and(
            eq(paidOperations.workspaceId, wsId),
            eq(paidOperations.operationKey, verifiedContract.operationKey),
            eq(paidOperations.lastAttemptId, attempt.attemptId),
          ),
        );

      const brandResults: PaidBrandExecutionResult[] = [];
      for (let idx = 0; idx < attempt.brands.length; idx += 1) {
        const target = attempt.brands[idx];
        if (!target) continue;
        const brandCost = idx === 0 ? callCostUsd : 0;
        if (
          canWriteObservations &&
          lockedAttempt.projectId &&
          lockedAttempt.runId
        ) {
          await upsertPaidObservation(txDb, {
            projectId: lockedAttempt.projectId,
            runId: lockedAttempt.runId,
            brandId: target.brandId,
            provider: endpointMeta.provider,
            endpoint: verifiedContract.endpoint,
            status: "error",
            latencyMs: Math.round(res.latencyMs),
            cached: false,
            costUsd: brandCost,
            evidenceJson: {
              sourceUrl: callUrl,
              httpStatus: res.status,
              capturedAt: toCanonicalUtcMsIso(commitNow),
              idempotencyKey: verifiedContract.idempotencyKey,
              tregCallId,
              costStatus: callCostStatus,
              costSource: callCostSource,
            },
            typedValueJson: {
              mode: "advertiser_snapshot",
              channel: endpointMeta.channel,
              country: verifiedContract.country,
              metaPageId: verifiedContract.metaPageId,
              targetIdentifier: verifiedContract.metaPageId,
              activeAdCount: null,
              adsReturned: 0,
              truncated: false,
              tregCallId,
              costStatus: callCostStatus,
              costSource: callCostSource,
            } satisfies PaidAdsValue,
            warningsJson: [payloadErr],
            linksJson: [deepLink],
            errorJson: {
              code: "INVALID_TREG_PAYLOAD",
              message: payloadErr,
              retryable: false,
            },
            fetchedAt: commitNow,
          });
        }
        brandResults.push({
          brandId: target.brandId,
          brandName: target.brandName,
          status: "error",
          cached: false,
          costUsd: brandCost,
          costStatus: callCostStatus,
          costSource: callCostSource,
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: payloadErr,
          operationKey: verifiedContract.operationKey,
          attemptId: lockedAttempt.id,
          attemptStatus: targetPaidStatus,
        });
      }

      if (lockedRun) {
        await recomputeAndFinalizeRunIfTerminal(txDb, {
          workspaceId: wsId,
          lockedRun,
          now: commitNow,
          notifyChannel: deps.notifyChannel,
        });
      }

      await commitClient.query("COMMIT");
      commitInTx = false;
      return {
        attemptId: attempt.attemptId,
        operationKey: verifiedContract.operationKey,
        outcome: hasConfirmedCostHeader ? "completed" : "uncertain",
        stopExecution: false,
        httpDispatched: true,
        costStatus: callCostStatus,
        costUsd: hasConfirmedCostHeader ? callCostUsd : 0,
        costSource: callCostSource,
        reason: payloadErr,
        brandResults,
      };
    }

    // Verified HTTP 200 WITH valid billing header -> atomically upsert workspace-scoped
    // `collector_cache` (never touching `media_res:*`)!
    const cacheExpiresAt = new Date(commitNow.getTime() + cacheTtlMs);
    if (hasConfirmedCostHeader) {
      assertNotMediaReservationCacheKey(verifiedContract.operationKey);
      const firstBrandDomain = attempt.brands[0]?.domain ?? "unknown";
      await txDb
        .insert(collectorCache)
        .values({
          workspaceId: wsId,
          cacheKey: verifiedContract.operationKey,
          capability: "paid_ads",
          provider: endpointMeta.provider,
          domain: firstBrandDomain,
          payloadJson: paidValue as unknown as Record<string, unknown>,
          fetchedAt: commitNow,
          expiresAt: cacheExpiresAt,
        })
        .onConflictDoUpdate({
          target: [collectorCache.workspaceId, collectorCache.cacheKey],
          set: {
            capability: "paid_ads",
            provider: endpointMeta.provider,
            domain: firstBrandDomain,
            payloadJson: paidValue as unknown as Record<string, unknown>,
            fetchedAt: commitNow,
            expiresAt: cacheExpiresAt,
          },
        });
    }

    await txDb
      .update(paidOperationAttempts)
      .set({
        status: targetPaidStatus,
        completedAt: commitNow,
        ...(hasConfirmedCostHeader && billingHeader.micro !== null
          ? { unitPriceMicro: billingHeader.micro }
          : {}),
      })
      .where(eq(paidOperationAttempts.id, lockedAttempt.id));

    await txDb
      .update(paidOperations)
      .set({ status: targetPaidStatus, updatedAt: commitNow })
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, verifiedContract.operationKey),
          eq(paidOperations.lastAttemptId, attempt.attemptId),
        ),
      );

    await txDb
      .update(connectorSecrets)
      .set({ lastVerifiedAt: commitNow })
      .where(
        and(
          eq(connectorSecrets.workspaceId, wsId),
          eq(connectorSecrets.secretKey, TREG_SECRET_KEY),
        ),
      );

    const warnings: string[] = [];
    if (paidValue.truncated) {
      warnings.push(
        "Single-page Ad Library response is truncated (next page cursor present); diff engine will not infer removed ads.",
      );
    }
    if (!hasConfirmedCostHeader) {
      warnings.push(
        `Provider did not return a valid X-Treg-Cost-Micro billing header; cost ($${callCostUsd}) is estimated from quote and marked uncertain with anti-reclaim lock active.`,
      );
    }

    const brandResults: PaidBrandExecutionResult[] = [];
    for (let idx = 0; idx < attempt.brands.length; idx += 1) {
      const target = attempt.brands[idx];
      if (!target) continue;
      const brandCost = idx === 0 ? callCostUsd : 0;

      if (
        canWriteObservations &&
        lockedAttempt.projectId &&
        lockedAttempt.runId
      ) {
        await upsertPaidObservation(txDb, {
          projectId: lockedAttempt.projectId,
          runId: lockedAttempt.runId,
          brandId: target.brandId,
          provider: endpointMeta.provider,
          endpoint: verifiedContract.endpoint,
          status: "ok",
          latencyMs: Math.round(res.latencyMs),
          cached: false,
          costUsd: brandCost,
          evidenceJson: {
            sourceUrl: callUrl,
            httpStatus: res.status,
            capturedAt: toCanonicalUtcMsIso(commitNow),
            idempotencyKey: verifiedContract.idempotencyKey,
            tregCallId,
            costMicroHeader: hasConfirmedCostHeader ? billingHeader.raw : null,
            costStatus: callCostStatus,
            costSource: callCostSource,
            estimatedCostUsd: !hasConfirmedCostHeader ? callCostUsd : undefined,
            cacheExpiresAt: hasConfirmedCostHeader
              ? toCanonicalUtcMsIso(cacheExpiresAt)
              : undefined,
            deduplicatedAcrossBrands: attempt.brands.length > 1,
          },
          typedValueJson: paidValue as unknown as Record<string, unknown>,
          warningsJson: warnings,
          linksJson: [deepLink],
          errorJson: null,
          fetchedAt: commitNow,
        });
      }

      brandResults.push({
        brandId: target.brandId,
        brandName: target.brandName,
        status: "ok",
        cached: false,
        costUsd: brandCost,
        costStatus: callCostStatus,
        costSource: callCostSource,
        activeAdCount: paidValue.activeAdCount ?? null,
        adsReturned: paidValue.adsReturned ?? 0,
        truncated: Boolean(paidValue.truncated),
        error: null,
        operationKey: verifiedContract.operationKey,
        attemptId: lockedAttempt.id,
        attemptStatus: targetPaidStatus,
      });
    }

    // Atomically recompute/finalize `runs` inside this exact post-dispatch tx (P0.2)!
    if (lockedRun) {
      await recomputeAndFinalizeRunIfTerminal(txDb, {
        workspaceId: wsId,
        lockedRun,
        now: commitNow,
        notifyChannel: deps.notifyChannel,
      });
    }

    await commitClient.query("COMMIT");
    commitInTx = false;

    return redactDeep(
      {
        attemptId: attempt.attemptId,
        operationKey: verifiedContract.operationKey,
        outcome: hasConfirmedCostHeader ? "completed" : "uncertain",
        stopExecution: false,
        httpDispatched: true,
        costStatus: callCostStatus,
        costUsd: hasConfirmedCostHeader ? callCostUsd : 0,
        costSource: callCostSource,
        brandResults,
      },
      dispatchSecretPlaintext,
    );
  } catch (err) {
    if (commitInTx) {
      await commitClient.query("ROLLBACK").catch(() => undefined);
    }
    throw err;
  } finally {
    commitClient.release();
  }
}

function resolveBrandTargetIdentifier(
  brand: typeof projectBrands.$inferSelect,
  endpoint: AllowlistedTregEndpoint,
): string {
  const endpointMeta = getTregEndpointMeta(endpoint);
  const ov = readJsonb<BrandOverrides>(brand.overridesJson, {});
  if (endpointMeta.targetKind === "meta_page_id") {
    return ov.metaPageId?.trim() ?? "";
  }
  if (endpointMeta.targetKind === "domain") {
    return (ov.googleAdvertiserDomain?.trim() || brand.domain || "")
      .toLowerCase()
      .replace(/^www\./, "");
  }
  if (endpointMeta.channel === "tiktok") {
    return (
      ov.tiktokAdvertiserQuery?.trim() ||
      brand.name.trim() ||
      brand.domain.trim()
    );
  }
  return (
    ov.linkedinAdvertiserName?.trim() ||
    brand.name.trim() ||
    brand.domain.trim()
  );
}

/**
 * Executes a full `treg.execute-paid` `pg-boss` job payload (handling both
 * cached targets and all reserved attempts):
 * - P0.2: Immediately stops (`break`) on ANY `outcome.stopExecution === true`
 *   (guard failure, cancelled job, pre-HTTP lease expiry, or post-HTTP
 *   ownership/lease loss) so subsequent targets execute `0` HTTP calls.
 * - P0.3: Before writing ANY cached observations or finalizing a fully-cached
 *   run, strictly requires an authoritative active `pg-boss` job (`expectedJobId`
 *   mandatory, `job.state === 'active'`, job payload binding) AND persisted DB
 *   ownership (`projects.workspace_id`, `runs.project_id`, `project_brands`, and
 *   `approval_tokens`) inside a locked `runs FOR UPDATE` transaction.
 * - Never relies on a multi-op finalizer or in-memory accumulators (P0.2 + P1.1).
 */
export async function executePaidRunJob(
  pool: pg.Pool,
  payload: TregPaidJobPayload,
  deps: ExecutePaidDeps & { expectedJobId?: string },
): Promise<PaidRunExecutionResult> {
  const wsId = assertWorkspaceId(payload.workspaceId);
  assertAllowlistedTregEndpoint(payload.endpoint);
  const endpointMeta = getTregEndpointMeta(payload.endpoint);

  const allBrandResults: PaidBrandExecutionResult[] = [];
  let cachedPhaseUnauthorized = false;

  // 1. Authorized cached-operation writes & fully-cached (0-attempt) finalization (P0.3)
  if (payload.cachedOperations.length > 0 || payload.attempts.length === 0) {
    const jobId = deps.expectedJobId?.trim() ?? "";
    if (!jobId || !deps.boss || typeof deps.boss.getJobById !== "function") {
      cachedPhaseUnauthorized = true;
    } else {
      const client = await pool.connect();
      let inTx = false;
      try {
        await client.query("BEGIN");
        inTx = true;
        const txDb = createAppDb(client);
        const txAdapter = createPgBossTxAdapter(client);
        const now = await queryDbNow(client, deps.now);

        // 1a. Authoritative `pg-boss` job check (`state === 'active'` + job payload binding)
        const activeJob = await deps.boss.getJobById<TregPaidJobPayload>(
          TREG_PAID_QUEUE_NAME,
          jobId,
          { db: txAdapter, includeArchive: false },
        );
        const jobData = activeJob?.data;
        const jobBindingValid =
          activeJob !== null &&
          activeJob.state === "active" &&
          jobData !== undefined &&
          jobData.workspaceId === wsId &&
          jobData.projectId === payload.projectId &&
          jobData.runId === payload.runId &&
          jobData.approvalTokenId === payload.approvalTokenId &&
          jobData.endpoint === payload.endpoint;

        // 1b. Persisted workspace -> project -> run ownership check
        const [ownedProject] = await txDb
          .select()
          .from(projects)
          .where(
            and(
              eq(projects.id, payload.projectId),
              eq(projects.workspaceId, wsId),
            ),
          )
          .limit(1);

        const [lockedRun] = ownedProject
          ? await txDb
              .select()
              .from(runs)
              .where(
                and(
                  eq(runs.id, payload.runId),
                  eq(runs.projectId, ownedProject.id),
                ),
              )
              .for("update")
              .limit(1)
          : [undefined];

        const runValid =
          lockedRun !== undefined &&
          lockedRun.layerScope === "layer2_treg" &&
          (lockedRun.status === "queued" || lockedRun.status === "running");

        // 1c. Persisted `approval_tokens` ownership & v2 consumption contract
        const [tokenRow] = await txDb
          .select()
          .from(approvalTokens)
          .where(eq(approvalTokens.tokenId, payload.approvalTokenId))
          .limit(1);

        const tokenValid =
          tokenRow !== undefined &&
          tokenRow.workspaceId === wsId &&
          tokenRow.projectId === payload.projectId &&
          tokenRow.endpoint === payload.endpoint &&
          tokenRow.inputsHashVersion === TREG_INPUTS_HASH_VERSION_V2 &&
          tokenRow.consumedAt !== null;

        // 1d. Persisted `project_brands` membership & canonical cacheKey verification
        let brandsValid = false;
        if (jobBindingValid && ownedProject && runValid && tokenValid) {
          const projectBrandRows = await txDb
            .select()
            .from(projectBrands)
            .where(eq(projectBrands.projectId, ownedProject.id));
          const brandById = new Map(projectBrandRows.map((b) => [b.id, b]));
          const country = ownedProject.country.toUpperCase();

          brandsValid = true;
          for (const op of payload.cachedOperations) {
            if (op.brands.length === 0) {
              brandsValid = false;
              break;
            }
            for (const target of op.brands) {
              const dbBrand = brandById.get(target.brandId);
              if (!dbBrand) {
                brandsValid = false;
                break;
              }
              const targetId = resolveBrandTargetIdentifier(
                dbBrand,
                tokenRow.endpoint as AllowlistedTregEndpoint,
              );
              const expectedKey = makeTregCacheKey(
                tokenRow.endpoint,
                targetId,
                country,
              );
              if (!targetId || expectedKey !== op.operationKey) {
                brandsValid = false;
                break;
              }
            }
            if (!brandsValid) break;
          }
        }

        if (
          !jobBindingValid ||
          !ownedProject ||
          !lockedRun ||
          !runValid ||
          !tokenValid ||
          !brandsValid
        ) {
          await client.query("ROLLBACK");
          inTx = false;
          cachedPhaseUnauthorized = true;
        } else {
          for (const op of payload.cachedOperations) {
            const cachedRow = await getValidWorkspacePaidCacheRow(
              txDb,
              wsId,
              op.operationKey,
              now,
            );
            const deepLink = buildChannelDeepLink(op);

            if (!cachedRow) {
              for (const target of op.brands) {
                allBrandResults.push({
                  brandId: target.brandId,
                  brandName: target.brandName,
                  status: "error",
                  cached: true,
                  costUsd: 0,
                  costStatus: "free",
                  costSource: "cache",
                  activeAdCount: null,
                  adsReturned: 0,
                  truncated: false,
                  error: "Cached entry expired before worker execution.",
                  operationKey: op.operationKey,
                });
              }
              continue;
            }

            let cachedValue: PaidAdsValue;
            try {
              cachedValue = parseCachedPaidAdsPayload(cachedRow.payloadJson);
            } catch (err) {
              await evictWorkspacePaidCacheKey(txDb, wsId, op.operationKey);
              const msg =
                err instanceof Error
                  ? err.message
                  : "Malformed cached Treg snapshot.";
              for (const target of op.brands) {
                allBrandResults.push({
                  brandId: target.brandId,
                  brandName: target.brandName,
                  status: "error",
                  cached: true,
                  costUsd: 0,
                  costStatus: "free",
                  costSource: "cache",
                  activeAdCount: null,
                  adsReturned: 0,
                  truncated: false,
                  error: msg,
                  operationKey: op.operationKey,
                });
              }
              continue;
            }

            for (const target of op.brands) {
              await upsertPaidObservation(txDb, {
                projectId: ownedProject.id,
                runId: lockedRun.id,
                brandId: target.brandId,
                provider: endpointMeta.provider,
                endpoint: tokenRow.endpoint,
                status: "ok",
                latencyMs: 0,
                cached: true,
                costUsd: 0,
                evidenceJson: {
                  sourceUrl: `${TREG_ALLOWED_ORIGIN}/call/${tokenRow.endpoint}`,
                  capturedAt: toCanonicalUtcMsIso(cachedRow.fetchedAt),
                  cacheKey: op.operationKey,
                  cacheExpiresAt: toCanonicalUtcMsIso(cachedRow.expiresAt),
                  costSource: "cache",
                  notes: [
                    "Served from workspace-scoped 24h collector_cache ($0.00).",
                  ],
                },
                typedValueJson: {
                  ...cachedValue,
                  costStatus: "free",
                  costSource: "cache",
                },
                warningsJson: cachedValue.truncated
                  ? [
                      "Single-page Ad Library snapshot is truncated; removals cannot be inferred.",
                    ]
                  : [],
                linksJson: [deepLink],
                errorJson: null,
                fetchedAt: now,
              });

              allBrandResults.push({
                brandId: target.brandId,
                brandName: target.brandName,
                status: "ok",
                cached: true,
                costUsd: 0,
                costStatus: "free",
                costSource: "cache",
                activeAdCount: cachedValue.activeAdCount ?? null,
                adsReturned: cachedValue.adsReturned ?? 0,
                truncated: Boolean(cachedValue.truncated),
                error: null,
                operationKey: op.operationKey,
              });
            }
          }

          if (payload.attempts.length === 0) {
            await recomputeAndFinalizeRunIfTerminal(txDb, {
              workspaceId: wsId,
              lockedRun,
              now,
              notifyChannel: deps.notifyChannel,
            });
          }

          await client.query("COMMIT");
          inTx = false;
        }
      } catch (err) {
        if (inTx) {
          await client.query("ROLLBACK").catch(() => undefined);
        }
        throw err;
      } finally {
        client.release();
      }
    }
  }

  // 2. Execute each reserved paid operation attempt; break immediately on ANY
  //    authority/lease/job-state loss (`outcome.stopExecution === true`) (P0.2)!
  if (!cachedPhaseUnauthorized) {
    for (const attempt of payload.attempts) {
      const outcome = await executePaidOperationAttempt(
        pool,
        {
          workspaceId: wsId,
          projectId: payload.projectId,
          runId: payload.runId,
          endpoint: payload.endpoint,
          attempt,
          expectedJobId: deps.expectedJobId,
        },
        deps,
      );

      allBrandResults.push(...outcome.brandResults);

      if (outcome.stopExecution) {
        break;
      }
    }
  }

  // 3. Read durable workspace-scoped run state from DB (zero in-memory accumulator drift!)
  const postDb = createAppDb(pool);
  const [finalRow] = await postDb
    .select({ run: runs })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .where(
      and(
        eq(runs.id, payload.runId),
        eq(runs.projectId, payload.projectId),
        eq(projects.workspaceId, wsId),
      ),
    )
    .limit(1);
  const finalRun = finalRow?.run;

  return {
    runId: payload.runId,
    workspaceId: wsId,
    projectId: payload.projectId,
    endpoint: payload.endpoint,
    channel: payload.channel,
    status: (finalRun?.status ?? "failed") as
      | "queued"
      | "running"
      | "completed"
      | "failed",
    quotedCostUsd: finalRun?.quotedCostUsd ?? payload.quotedTotalUsd,
    actualCostUsd: finalRun?.actualCostUsd ?? null,
    costStatus: (finalRun?.costStatus ?? "uncertain") as RunCostStatus,
    results: allBrandResults,
  };
}
