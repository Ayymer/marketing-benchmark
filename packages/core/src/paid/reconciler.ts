import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import type pg from "pg";
import { createAppDb } from "../db/client.js";
import { readJsonb, toCanonicalUtcMsIso } from "../db/jsonb.js";
import { createPgBossTxAdapter } from "../db/pool.js";
import { projects, runs } from "../db/schema/projects.js";
import {
  paidOperationAttempts,
  paidOperations,
} from "../db/schema/vault-paid.js";
import { notifyRunEvent } from "../services/projects-service.js";
import { assertWorkspaceId } from "../services/workspace-scope.js";
import { queryDbNow } from "./canonical.js";
import { recomputeAndFinalizeRunIfTerminal } from "./run-accounting.js";
import {
  DEFAULT_PAID_ATTEMPT_LEASE_MS,
  microToUsd,
  type PaidAttemptStatus,
  type PaidBossProducer,
  type PaidExecutionHooks,
  type PaidResolutionAuditRecord,
  type ReconcilePaidAttemptResult,
  type ReconcileStalePaidAttemptsResult,
  type ResolveUncertainPaidAttemptInput,
  type ResolveUncertainPaidAttemptResult,
  type RunCostStatus,
  TREG_PAID_QUEUE_NAME,
  TregPolicyError,
} from "./types.js";

export interface ReconcilePaidOptions {
  /** Override current time for deterministic lease expiry testing. */
  now?: () => Date;
  /** When true, reconciles the attempt even if `lease_expires_at > now`. */
  force?: boolean;
  /** Optional Postgres `NOTIFY` channel for compact run-revision events. */
  notifyChannel?: string;
  /** Optional deterministic crash/lock-wait hooks for concurrency tests. */
  hooks?: PaidExecutionHooks;
}

export interface ReconcileStalePaidOptions extends ReconcilePaidOptions {
  workspaceId?: string;
  limit?: number;
  /** Grace window before a 0-attempt active `layer2_treg` run is treated as orphaned. Defaults to `DEFAULT_PAID_ATTEMPT_LEASE_MS`. */
  orphanRunGraceMs?: number;
}

/**
 * Cancels a single reserved (`dispatched_at IS NULL`) sibling attempt belonging
 * to a run whose shared `pg-boss` job was already cancelled (P0.4), using the
 * exact single-op lock order `paid_operations -> paid_operation_attempts -> runs`
 * (P1.1) and atomically finalizing `runs` once no active sibling remains (P0.2).
 */
async function cancelReservedSiblingAttempt(
  pool: pg.Pool,
  wsId: string,
  siblingId: string,
  siblingOpKey: string,
  options: ReconcilePaidOptions,
): Promise<boolean> {
  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const txDb = createAppDb(client);

    const [lockedPaidOp] = await txDb
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, siblingOpKey),
        ),
      )
      .for("update")
      .limit(1);

    const [lockedAttempt] = await txDb
      .select()
      .from(paidOperationAttempts)
      .where(
        and(
          eq(paidOperationAttempts.id, siblingId),
          eq(paidOperationAttempts.workspaceId, wsId),
        ),
      )
      .for("update")
      .limit(1);

    if (
      lockedAttempt?.status !== "reserved" ||
      lockedAttempt.dispatchedAt !== null
    ) {
      await client.query("COMMIT");
      inTx = false;
      return false;
    }

    const now = await queryDbNow(client, options.now);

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

    if (lockedPaidOp && lockedPaidOp.lastAttemptId === lockedAttempt.id) {
      await txDb
        .update(paidOperations)
        .set({
          status: "failed_not_charged",
          updatedAt: now,
        })
        .where(
          and(
            eq(paidOperations.workspaceId, wsId),
            eq(paidOperations.operationKey, siblingOpKey),
            eq(paidOperations.lastAttemptId, lockedAttempt.id),
          ),
        );
    }

    if (
      lockedRun &&
      (lockedRun.status === "queued" || lockedRun.status === "running")
    ) {
      await recomputeAndFinalizeRunIfTerminal(txDb, {
        workspaceId: wsId,
        lockedRun,
        now,
        fromReconciler: true,
        stepNote:
          "Reconciled sibling reserved attempt after shared pg-boss job cancellation ($0.00 charged)",
        notifyChannel: options.notifyChannel,
      });
    }

    await client.query("COMMIT");
    inTx = false;
    return true;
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
 * Serialized Stale-Attempt Reconciler for a single `paid_operation_attempts` row.
 *
 * Acquires `FOR UPDATE` locks in the EXACT single-op deterministic lock order
 * matching `trg_projects_clear_paid_refs_before_delete` (`0000_v2_baseline.sql:708`)
 * and worker dispatch:
 *   `paid_operations` -> `paid_operation_attempts` -> `runs` (if `run_id IS NOT NULL`)
 *
 * State transition guarantees:
 * - Evaluates staleness using fresh Postgres DB time AFTER acquiring locks (P0.1).
 * - `status = 'reserved'` AND `dispatched_at IS NULL`:
 *   Atomically cancels the queued `pg-boss` job inside THIS SAME transaction
 *   (`boss.cancel("treg.execute-paid", jobId, { db: txAdapter })`), marks the
 *   attempt & paid_operation `failed_not_charged`, invalidates any remaining
 *   `reserved` (`dispatched_at IS NULL`) sibling attempts sharing that cancelled
 *   job/run (P0.4), and atomically finalizes `runs` from durable DB rows (P0.2).
 * - `status = 'dispatching'` OR `dispatched_at IS NOT NULL`:
 *   Conservatively transitions attempt & paid_operation to `uncertain` and
 *   atomically updates/finalizes `runs` as `uncertain` (`actual_cost_usd = NULL`,
 *   NEVER `failed_not_charged`, NEVER auto-reclaimed!).
 */
export async function reconcilePaidAttempt(
  pool: pg.Pool,
  boss: PaidBossProducer | null,
  workspaceId: string,
  attemptId: string,
  options: ReconcilePaidOptions = {},
): Promise<ReconcilePaidAttemptResult> {
  const wsId = assertWorkspaceId(workspaceId);

  // Lightweight read-only lookup to learn `(workspace_id, operation_key)` so we
  // lock `paid_operations` FIRST before locking `paid_operation_attempts`!
  const preDb = createAppDb(pool);
  const [seedRow] = await preDb
    .select({
      id: paidOperationAttempts.id,
      workspaceId: paidOperationAttempts.workspaceId,
      operationKey: paidOperationAttempts.operationKey,
    })
    .from(paidOperationAttempts)
    .where(
      and(
        eq(paidOperationAttempts.id, attemptId),
        eq(paidOperationAttempts.workspaceId, wsId),
      ),
    )
    .limit(1);

  if (!seedRow) {
    throw new TregPolicyError(
      "ATTEMPT_NOT_FOUND",
      `Paid operation attempt "${attemptId}" was not found in workspace.`,
      404,
    );
  }

  let primaryResult: ReconcilePaidAttemptResult;
  let cancelledSharedJobId: string | null = null;
  let cancelledRunId: string | null = null;

  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const txDb = createAppDb(client);
    const txAdapter = createPgBossTxAdapter(client);

    // 1. Lock single `paid_operations` row FIRST (matches trigger step 1, P1.1)
    const [lockedPaidOp] = await txDb
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, seedRow.operationKey),
        ),
      )
      .for("update")
      .limit(1);

    // 2. Lock `paid_operation_attempts` SECOND (matches trigger step 2)
    const [lockedAttempt] = await txDb
      .select()
      .from(paidOperationAttempts)
      .where(
        and(
          eq(paidOperationAttempts.id, attemptId),
          eq(paidOperationAttempts.workspaceId, wsId),
        ),
      )
      .for("update")
      .limit(1);

    if (!lockedAttempt) {
      throw new TregPolicyError(
        "ATTEMPT_NOT_FOUND",
        `Paid operation attempt "${attemptId}" disappeared before lock.`,
        404,
      );
    }

    await options.hooks?.afterLockInReconcile?.({
      attemptId: lockedAttempt.id,
      operationKey: lockedAttempt.operationKey,
      runId: lockedAttempt.runId,
    });

    // Fresh DB time AFTER acquiring row locks & hooks (P0.1!)
    const now = await queryDbNow(client, options.now);
    const previousStatus = lockedAttempt.status as PaidAttemptStatus;

    // Already terminal -> idempotent no-op
    if (
      previousStatus === "completed" ||
      previousStatus === "uncertain" ||
      previousStatus === "failed_not_charged"
    ) {
      await client.query("COMMIT");
      inTx = false;
      return {
        attemptId: lockedAttempt.id,
        workspaceId: wsId,
        operationKey: lockedAttempt.operationKey,
        runId: lockedAttempt.runId,
        previousStatus,
        newStatus: previousStatus,
        action: "noop_already_terminal",
        pgBossJobCancelled: false,
        cancelledSiblingAttemptIds: [],
        runUpdated: false,
      };
    }

    // Check staleness against fresh DB time unless `force: true`
    if (
      !options.force &&
      lockedAttempt.leaseExpiresAt.getTime() > now.getTime()
    ) {
      await client.query("COMMIT");
      inTx = false;
      return {
        attemptId: lockedAttempt.id,
        workspaceId: wsId,
        operationKey: lockedAttempt.operationKey,
        runId: lockedAttempt.runId,
        previousStatus,
        newStatus: previousStatus,
        action: "noop_not_stale",
        pgBossJobCancelled: false,
        cancelledSiblingAttemptIds: [],
        runUpdated: false,
      };
    }

    // 3. Lock `runs` THIRD (ONLY if `run_id IS NOT NULL`; if concurrent project
    //    deletion ran `trg_projects_clear_paid_refs_before_delete`, EvalPlanQual
    //    already gave us `runId = null` so we skip `runs` with ZERO deadlocks!)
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

    // Branch A: Strictly pre-dispatch (`status = 'reserved'` AND `dispatched_at IS NULL`)
    if (previousStatus === "reserved" && lockedAttempt.dispatchedAt === null) {
      let pgBossJobCancelled = false;
      if (boss && lockedAttempt.pgBossJobId) {
        await boss.cancel(TREG_PAID_QUEUE_NAME, lockedAttempt.pgBossJobId, {
          db: txAdapter,
        });
        pgBossJobCancelled = true;
        cancelledSharedJobId = lockedAttempt.pgBossJobId;
        cancelledRunId = lockedAttempt.runId;
      }

      await txDb
        .update(paidOperationAttempts)
        .set({
          status: "failed_not_charged",
          completedAt: now,
          unitPriceMicro: 0,
        })
        .where(eq(paidOperationAttempts.id, lockedAttempt.id));

      if (lockedPaidOp && lockedPaidOp.lastAttemptId === lockedAttempt.id) {
        await txDb
          .update(paidOperations)
          .set({
            status: "failed_not_charged",
            updatedAt: now,
          })
          .where(
            and(
              eq(paidOperations.workspaceId, wsId),
              eq(paidOperations.operationKey, lockedAttempt.operationKey),
              eq(paidOperations.lastAttemptId, lockedAttempt.id),
            ),
          );
      }

      let runUpdated = false;
      if (
        lockedRun &&
        (lockedRun.status === "queued" || lockedRun.status === "running")
      ) {
        await recomputeAndFinalizeRunIfTerminal(txDb, {
          workspaceId: wsId,
          lockedRun,
          now,
          fromReconciler: true,
          stepNote:
            "Reconciled stale queued paid attempt before dispatch ($0.00 charged)",
          notifyChannel: options.notifyChannel,
        });
        runUpdated = true;
      }

      await client.query("COMMIT");
      inTx = false;
      primaryResult = {
        attemptId: lockedAttempt.id,
        workspaceId: wsId,
        operationKey: lockedAttempt.operationKey,
        runId: lockedAttempt.runId,
        previousStatus,
        newStatus: "failed_not_charged",
        action: "cancelled_pre_dispatch",
        pgBossJobCancelled,
        cancelledSiblingAttemptIds: [],
        runUpdated,
      };
    } else {
      // Branch B: `status = 'dispatching'` OR `dispatched_at IS NOT NULL`
      // MUST conservatively transition to `uncertain` (NEVER `failed_not_charged`,
      // NEVER auto-reclaimed!).
      await txDb
        .update(paidOperationAttempts)
        .set({
          status: "uncertain",
          completedAt: now,
        })
        .where(eq(paidOperationAttempts.id, lockedAttempt.id));

      if (lockedPaidOp && lockedPaidOp.lastAttemptId === lockedAttempt.id) {
        await txDb
          .update(paidOperations)
          .set({
            status: "uncertain",
            updatedAt: now,
          })
          .where(
            and(
              eq(paidOperations.workspaceId, wsId),
              eq(paidOperations.operationKey, lockedAttempt.operationKey),
              eq(paidOperations.lastAttemptId, lockedAttempt.id),
            ),
          );
      }

      let runUpdated = false;
      if (lockedRun) {
        await recomputeAndFinalizeRunIfTerminal(txDb, {
          workspaceId: wsId,
          lockedRun,
          now,
          fromReconciler: true,
          stepNote:
            "Reconciled interrupted dispatched paid attempt as uncertain (owner reconciliation required)",
          notifyChannel: options.notifyChannel,
        });
        runUpdated = true;
      }

      await client.query("COMMIT");
      inTx = false;
      return {
        attemptId: lockedAttempt.id,
        workspaceId: wsId,
        operationKey: lockedAttempt.operationKey,
        runId: lockedAttempt.runId,
        previousStatus,
        newStatus: "uncertain",
        action: "marked_uncertain",
        pgBossJobCancelled: false,
        cancelledSiblingAttemptIds: [],
        runUpdated,
      };
    }
  } catch (err) {
    if (inTx) {
      await client.query("ROLLBACK").catch(() => undefined);
    }
    throw err;
  } finally {
    client.release();
  }

  // P0.4: After cancelling a shared `pg-boss` job, invalidate all remaining
  // `reserved` (`dispatched_at IS NULL`) sibling attempts belonging to that job/run
  // in deterministic single-op transactions (preserving P1.1 lock safety!).
  if (cancelledSharedJobId) {
    const siblingConditions = [
      eq(paidOperationAttempts.workspaceId, wsId),
      eq(paidOperationAttempts.pgBossJobId, cancelledSharedJobId),
      eq(paidOperationAttempts.status, "reserved"),
      isNull(paidOperationAttempts.dispatchedAt),
    ];
    if (cancelledRunId) {
      siblingConditions.push(eq(paidOperationAttempts.runId, cancelledRunId));
    }

    const siblings = await preDb
      .select({
        id: paidOperationAttempts.id,
        operationKey: paidOperationAttempts.operationKey,
      })
      .from(paidOperationAttempts)
      .where(and(...siblingConditions))
      .orderBy(
        asc(paidOperationAttempts.operationKey),
        asc(paidOperationAttempts.id),
      );

    for (const sib of siblings) {
      if (sib.id === primaryResult.attemptId) continue;
      const cancelled = await cancelReservedSiblingAttempt(
        pool,
        wsId,
        sib.id,
        sib.operationKey,
        options,
      );
      if (cancelled) {
        primaryResult.cancelledSiblingAttemptIds.push(sib.id);
        primaryResult.runUpdated = true;
      }
    }
  }

  return primaryResult;
}

/**
 * Recovers orphaned active `layer2_treg` runs (`status IN ('queued', 'running')`)
 * whose attempts are all already terminal (e.g. crash right after last attempt
 * committed) OR 0-attempt cached runs past the orphan grace window (P0.2).
 */
async function recoverOrphanedActivePaidRuns(
  pool: pg.Pool,
  options: ReconcileStalePaidOptions,
): Promise<string[]> {
  const db = createAppDb(pool);
  const limit = options.limit ?? 100;
  const orphanGraceMs =
    options.orphanRunGraceMs ?? DEFAULT_PAID_ATTEMPT_LEASE_MS;

  const baseConditions = [
    eq(runs.layerScope, "layer2_treg"),
    inArray(runs.status, ["queued", "running"]),
  ];
  if (options.workspaceId !== undefined) {
    baseConditions.push(
      eq(projects.workspaceId, assertWorkspaceId(options.workspaceId)),
    );
  }

  const activeRuns = await db
    .select({
      runId: runs.id,
      workspaceId: projects.workspaceId,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .where(and(...baseConditions))
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .limit(limit);

  const recoveredIds: string[] = [];

  for (const candidate of activeRuns) {
    const client = await pool.connect();
    let inTx = false;
    try {
      await client.query("BEGIN");
      inTx = true;
      const txDb = createAppDb(client);

      const [lockedRun] = await txDb
        .select()
        .from(runs)
        .where(eq(runs.id, candidate.runId))
        .for("update")
        .limit(1);

      if (
        !lockedRun ||
        (lockedRun.status !== "queued" && lockedRun.status !== "running")
      ) {
        await client.query("COMMIT");
        inTx = false;
        continue;
      }

      const now = await queryDbNow(client, options.now);
      const runAttempts = await txDb
        .select({
          id: paidOperationAttempts.id,
          status: paidOperationAttempts.status,
        })
        .from(paidOperationAttempts)
        .where(
          and(
            eq(paidOperationAttempts.workspaceId, candidate.workspaceId),
            eq(paidOperationAttempts.runId, lockedRun.id),
          ),
        );

      const hasActiveAttempt = runAttempts.some(
        (a) => a.status === "reserved" || a.status === "dispatching",
      );
      if (hasActiveAttempt) {
        await client.query("COMMIT");
        inTx = false;
        continue;
      }

      if (runAttempts.length === 0) {
        const refTime = (lockedRun.updatedAt ?? lockedRun.startedAt).getTime();
        if (!options.force && now.getTime() - refTime < orphanGraceMs) {
          await client.query("COMMIT");
          inTx = false;
          continue;
        }
        const summary = await recomputeAndFinalizeRunIfTerminal(txDb, {
          workspaceId: candidate.workspaceId,
          lockedRun,
          now,
          fromReconciler: true,
          stepNote:
            "Recovered orphaned 0-attempt cached paid run past grace window",
          notifyChannel: options.notifyChannel,
        });
        await client.query("COMMIT");
        inTx = false;
        if (summary.finalized) {
          recoveredIds.push(lockedRun.id);
        }
        continue;
      }

      // All attempts are already terminal, yet run remained active -> finalize cleanly!
      const summary = await recomputeAndFinalizeRunIfTerminal(txDb, {
        workspaceId: candidate.workspaceId,
        lockedRun,
        now,
        fromReconciler: false,
        stepNote:
          "Recovered orphaned active paid run whose attempts were already terminal",
        notifyChannel: options.notifyChannel,
      });
      await client.query("COMMIT");
      inTx = false;
      if (summary.finalized) {
        recoveredIds.push(lockedRun.id);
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

  return recoveredIds;
}

/**
 * Discovers and reconciles all stale `paid_operation_attempts` (`reserved` or
 * `dispatching` with `lease_expires_at <= DB NOW()`, or all active when
 * `force: true`), AND recovers any orphaned active `layer2_treg` runs whose
 * attempts are already terminal or 0-attempt cached runs past grace (P0.2).
 */
export async function reconcileStalePaidAttempts(
  pool: pg.Pool,
  boss: PaidBossProducer | null,
  options: ReconcileStalePaidOptions = {},
): Promise<ReconcileStalePaidAttemptsResult> {
  const now = await queryDbNow(pool, options.now);
  const limit = options.limit ?? 100;
  const db = createAppDb(pool);

  const conditions = [
    inArray(paidOperationAttempts.status, ["reserved", "dispatching"]),
  ];
  if (options.workspaceId !== undefined) {
    conditions.push(
      eq(
        paidOperationAttempts.workspaceId,
        assertWorkspaceId(options.workspaceId),
      ),
    );
  }
  if (!options.force) {
    conditions.push(lte(paidOperationAttempts.leaseExpiresAt, now));
  }

  const candidates = await db
    .select({
      id: paidOperationAttempts.id,
      workspaceId: paidOperationAttempts.workspaceId,
      operationKey: paidOperationAttempts.operationKey,
    })
    .from(paidOperationAttempts)
    .where(and(...conditions))
    .orderBy(
      asc(paidOperationAttempts.workspaceId),
      asc(paidOperationAttempts.operationKey),
      asc(paidOperationAttempts.id),
    )
    .limit(limit);

  const results: ReconcilePaidAttemptResult[] = [];
  let cancelledPreDispatchCount = 0;
  let markedUncertainCount = 0;
  let noopCount = 0;

  for (const candidate of candidates) {
    const res = await reconcilePaidAttempt(
      pool,
      boss,
      candidate.workspaceId,
      candidate.id,
      options,
    );
    results.push(res);
    if (res.action === "cancelled_pre_dispatch") {
      cancelledPreDispatchCount += 1;
    } else if (res.action === "marked_uncertain") {
      markedUncertainCount += 1;
    } else {
      noopCount += 1;
    }
  }

  const recoveredOrphanRunIds = await recoverOrphanedActivePaidRuns(
    pool,
    options,
  );

  return {
    inspectedCount: candidates.length,
    cancelledPreDispatchCount,
    markedUncertainCount,
    noopCount,
    recoveredOrphanRunsCount: recoveredOrphanRunIds.length,
    recoveredOrphanRunIds,
    results,
  };
}

/**
 * Explicit Owner Reconciliation for an `uncertain` paid operation attempt.
 *
 * - Strictly enforces verified `actorRole === "owner"`, non-empty
 *   `resolvedByUserId`, and non-empty `auditNote` (P1.3).
 * - Requires explicit validated non-negative safe integer `confirmedCostMicro`
 *   when `resolution === "confirmed_charged"` (never silently defaults or clamps
 *   negative amounts) (P1.3).
 * - Requires `attempt.lease_expires_at <= DB NOW()` before allowing
 *   `confirmed_not_charged` to unlock the operation for a new approval (P0.1).
 * - Persists `PaidResolutionAuditRecord` durably on BOTH `paid_operation_attempts`
 *   and `paid_operations` (`resolution_audit_json`), surviving project deletion
 *   when `run_id` becomes `NULL` (P1.3).
 * - Acquires locks in exact single-op order `paid_operations ->
 *   paid_operation_attempts -> runs`.
 */
export async function resolveUncertainPaidAttempt(
  pool: pg.Pool,
  workspaceId: string,
  input: ResolveUncertainPaidAttemptInput,
  options: { now?: () => Date; notifyChannel?: string } = {},
): Promise<ResolveUncertainPaidAttemptResult> {
  const wsId = assertWorkspaceId(workspaceId);

  if (input.actorRole !== "owner") {
    throw new TregPolicyError(
      "FORBIDDEN",
      "Only a workspace owner may resolve an uncertain paid operation attempt.",
      403,
    );
  }
  const actorId = String(input.resolvedByUserId ?? "").trim();
  if (!actorId) {
    throw new TregPolicyError(
      "FORBIDDEN",
      "Verified resolvedByUserId is required for owner reconciliation.",
      400,
    );
  }
  const auditNote = String(input.auditNote ?? "").trim();
  if (!auditNote) {
    throw new TregPolicyError(
      "INVALID_RESOLUTION_STATE",
      "Non-empty auditNote is required when resolving an uncertain paid attempt.",
      400,
    );
  }
  if (
    input.resolution !== "confirmed_charged" &&
    input.resolution !== "confirmed_not_charged"
  ) {
    throw new TregPolicyError(
      "INVALID_RESOLUTION_STATE",
      `Unsupported resolution "${String(input.resolution)}". Expected "confirmed_charged" or "confirmed_not_charged".`,
      400,
    );
  }

  let validatedCostMicro: number;
  if (input.resolution === "confirmed_charged") {
    if (
      typeof input.confirmedCostMicro !== "number" ||
      !Number.isSafeInteger(input.confirmedCostMicro) ||
      input.confirmedCostMicro < 0
    ) {
      throw new TregPolicyError(
        "INVALID_RESOLUTION_STATE",
        "confirmed_charged resolution requires an explicit non-negative safe integer confirmedCostMicro.",
        400,
      );
    }
    validatedCostMicro = input.confirmedCostMicro;
  } else {
    if (
      input.confirmedCostMicro !== undefined &&
      input.confirmedCostMicro !== 0
    ) {
      throw new TregPolicyError(
        "INVALID_RESOLUTION_STATE",
        "confirmed_not_charged resolution must not specify a non-zero confirmedCostMicro.",
        400,
      );
    }
    validatedCostMicro = 0;
  }

  const preDb = createAppDb(pool);
  const [seed] = await preDb
    .select({
      id: paidOperationAttempts.id,
      operationKey: paidOperationAttempts.operationKey,
    })
    .from(paidOperationAttempts)
    .where(
      and(
        eq(paidOperationAttempts.id, input.attemptId),
        eq(paidOperationAttempts.workspaceId, wsId),
      ),
    )
    .limit(1);

  if (!seed) {
    throw new TregPolicyError(
      "ATTEMPT_NOT_FOUND",
      `Paid operation attempt "${input.attemptId}" was not found in workspace.`,
      404,
    );
  }

  const client = await pool.connect();
  let inTx = false;
  try {
    await client.query("BEGIN");
    inTx = true;
    const txDb = createAppDb(client);

    // Exact single-op lock order: paid_operations -> paid_operation_attempts -> runs
    const [lockedPaidOp] = await txDb
      .select()
      .from(paidOperations)
      .where(
        and(
          eq(paidOperations.workspaceId, wsId),
          eq(paidOperations.operationKey, seed.operationKey),
        ),
      )
      .for("update")
      .limit(1);

    const [lockedAttempt] = await txDb
      .select()
      .from(paidOperationAttempts)
      .where(
        and(
          eq(paidOperationAttempts.id, input.attemptId),
          eq(paidOperationAttempts.workspaceId, wsId),
        ),
      )
      .for("update")
      .limit(1);

    if (!lockedAttempt) {
      throw new TregPolicyError(
        "ATTEMPT_NOT_FOUND",
        `Paid operation attempt "${input.attemptId}" was not found in workspace.`,
        404,
      );
    }

    if (lockedAttempt.status !== "uncertain") {
      throw new TregPolicyError(
        "INVALID_RESOLUTION_STATE",
        `Cannot resolve attempt "${lockedAttempt.id}" in status "${lockedAttempt.status}". Only "uncertain" attempts may be explicitly resolved.`,
        409,
      );
    }

    // Fresh Postgres DB time AFTER acquiring row locks (P0.1!)
    const now = await queryDbNow(client, options.now);

    // P0.1: Prevent post-resolution stale-worker redispatch by requiring the
    // original attempt's lease to have expired before `confirmed_not_charged`
    // unlocks the operation for a new approval!
    if (
      input.resolution === "confirmed_not_charged" &&
      lockedAttempt.leaseExpiresAt.getTime() > now.getTime()
    ) {
      throw new TregPolicyError(
        "INVALID_RESOLUTION_STATE",
        `Cannot unlock uncertain attempt "${lockedAttempt.id}" as confirmed_not_charged while its worker lease is still active (lease_expires_at=${toCanonicalUtcMsIso(lockedAttempt.leaseExpiresAt)}). Wait until lease expiry first.`,
        409,
      );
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

    const nextStatus =
      input.resolution === "confirmed_charged"
        ? ("completed" as const)
        : ("failed_not_charged" as const);

    const resolvedCostUsd = microToUsd(validatedCostMicro);
    const resolvedAtIso = toCanonicalUtcMsIso(now);

    const auditRecord: PaidResolutionAuditRecord = {
      resolution: input.resolution,
      confirmedCostMicro: validatedCostMicro,
      resolvedCostUsd,
      resolvedByUserId: actorId,
      actorRole: "owner",
      auditNote,
      resolvedAt: resolvedAtIso,
    };

    // Persist audit record durably on `paid_operation_attempts` (survives project delete!)
    await txDb
      .update(paidOperationAttempts)
      .set({
        status: nextStatus,
        unitPriceMicro: validatedCostMicro,
        completedAt: now,
        resolutionAuditJson: auditRecord as unknown as Record<string, unknown>,
      })
      .where(eq(paidOperationAttempts.id, lockedAttempt.id));

    let antiReclaimCleared = false;
    if (
      lockedPaidOp &&
      lockedPaidOp.lastAttemptId === lockedAttempt.id &&
      lockedPaidOp.status === "uncertain"
    ) {
      // Persist audit record durably on `paid_operations` as well (survives project delete!)
      await txDb
        .update(paidOperations)
        .set({
          status: nextStatus,
          updatedAt: now,
          resolutionAuditJson: auditRecord as unknown as Record<
            string,
            unknown
          >,
        })
        .where(
          and(
            eq(paidOperations.workspaceId, wsId),
            eq(paidOperations.operationKey, lockedAttempt.operationKey),
            eq(paidOperations.lastAttemptId, lockedAttempt.id),
          ),
        );
      antiReclaimCleared = true;
    }

    let runUpdated = false;
    if (lockedRun) {
      const allRunAttempts = await txDb
        .select()
        .from(paidOperationAttempts)
        .where(
          and(
            eq(paidOperationAttempts.workspaceId, wsId),
            eq(paidOperationAttempts.runId, lockedRun.id),
          ),
        );

      const remainingUncertain = allRunAttempts.some(
        (a) => a.status === "uncertain" || a.status === "dispatching",
      );
      const anyUnknownMigratedBilling = allRunAttempts.some((a) => {
        if (a.status !== "completed") return false;
        const audit = readJsonb<Record<string, unknown> | null>(
          a.resolutionAuditJson,
          null,
        );
        return (
          audit?.migratedFromSqlite === true && audit?.actualCostMicro === null
        );
      });
      const totalMicro = allRunAttempts.reduce(
        (acc, a) => acc + (a.status === "completed" ? a.unitPriceMicro : 0),
        0,
      );
      const anyCharged = allRunAttempts.some(
        (a) => a.status === "completed" && a.unitPriceMicro > 0,
      );

      const nextRunCostStatus: RunCostStatus =
        remainingUncertain || anyUnknownMigratedBilling
          ? "uncertain"
          : anyCharged
            ? "confirmed"
            : lockedRun.quotedCostUsd === 0
              ? "free"
              : "not_charged";

      const existingProgress = readJsonb<Record<string, unknown>>(
        lockedRun.progressJson,
        {},
      );
      const prevAudit = Array.isArray(existingProgress.reconciliationAudit)
        ? existingProgress.reconciliationAudit
        : [];

      const [updatedRun] = await txDb
        .update(runs)
        .set({
          costStatus: nextRunCostStatus,
          actualCostUsd:
            remainingUncertain || anyUnknownMigratedBilling
              ? null
              : microToUsd(totalMicro),
          updatedAt: now,
          revision: sql`${runs.revision} + 1`,
          progressJson: {
            ...existingProgress,
            reconciliationAudit: [
              ...prevAudit,
              {
                attemptId: lockedAttempt.id,
                operationKey: lockedAttempt.operationKey,
                ...auditRecord,
              },
            ],
          },
        })
        .where(eq(runs.id, lockedRun.id))
        .returning({
          id: runs.id,
          revision: runs.revision,
          status: runs.status,
        });

      if (updatedRun) {
        await notifyRunEvent(
          txDb,
          {
            runId: updatedRun.id,
            revision: updatedRun.revision,
            status: updatedRun.status,
          },
          options.notifyChannel,
        );
      }
      runUpdated = true;
    }

    await client.query("COMMIT");
    inTx = false;

    return {
      attemptId: lockedAttempt.id,
      workspaceId: wsId,
      operationKey: lockedAttempt.operationKey,
      previousStatus: "uncertain",
      newStatus: nextStatus,
      resolution: input.resolution,
      confirmedCostMicro: validatedCostMicro,
      resolvedCostUsd,
      resolvedByUserId: actorId,
      auditNote,
      resolvedAt: resolvedAtIso,
      auditRecord,
      antiReclaimCleared,
      runUpdated,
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
