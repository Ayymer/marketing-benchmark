import { and, eq, sql } from "drizzle-orm";
import type { AppDbOrTx } from "../db/client.js";
import { readJsonb } from "../db/jsonb.js";
import { observations, runs } from "../db/schema/projects.js";
import { paidOperationAttempts } from "../db/schema/vault-paid.js";
import { notifyRunEvent } from "../services/projects-service.js";
import { microToUsd, type RunCostStatus } from "./types.js";

export interface RunAccountingSummary {
  finalized: boolean;
  status: "queued" | "running" | "completed" | "failed";
  costStatus: RunCostStatus;
  actualCostUsd: number | null;
}

/**
 * Atomically recomputes run accounting and finalizes `runs` strictly from
 * durable DB rows (`paid_operation_attempts` + `observations`), while the
 * caller ALREADY holds `runs FOR UPDATE` inside its single-op transaction
 * (P0.2 + P1.1).
 *
 * - Never relies on in-memory accumulators across targets.
 * - Never locks any other `paid_operations` row (zero multi-op deadlock risk).
 * - Finalizes `runs` ONLY when zero `reserved` or `dispatching` attempts remain.
 */
export async function recomputeAndFinalizeRunIfTerminal(
  txDb: AppDbOrTx,
  params: {
    workspaceId: string;
    lockedRun: typeof runs.$inferSelect;
    now: Date;
    /** When true (stale reconciler / crash recovery), marks finalized run `failed`. */
    fromReconciler?: boolean;
    stepNote?: string;
    extraProgressFields?: Record<string, unknown>;
    notifyChannel?: string;
  },
): Promise<RunAccountingSummary> {
  const { workspaceId, lockedRun, now } = params;

  const attemptRows = await txDb
    .select()
    .from(paidOperationAttempts)
    .where(
      and(
        eq(paidOperationAttempts.workspaceId, workspaceId),
        eq(paidOperationAttempts.runId, lockedRun.id),
      ),
    );

  const obsRows = await txDb
    .select({
      status: observations.status,
      cached: observations.cached,
      costUsd: observations.costUsd,
    })
    .from(observations)
    .where(
      and(
        eq(observations.projectId, lockedRun.projectId),
        eq(observations.runId, lockedRun.id),
      ),
    );

  const existingProgress = readJsonb<Record<string, unknown>>(
    lockedRun.progressJson,
    {},
  );

  const activeAttempts = attemptRows.filter(
    (a) => a.status === "reserved" || a.status === "dispatching",
  );
  const anyUncertain = attemptRows.some((a) => a.status === "uncertain");
  const anyDispatched =
    lockedRun.dispatchedAt !== null ||
    attemptRows.some((a) => a.dispatchedAt !== null);

  if (activeAttempts.length > 0) {
    // Run still has in-flight/queued attempts: update progress + partial cost status, do NOT finalize!
    const inFlightCostStatus: RunCostStatus =
      anyUncertain || anyDispatched
        ? "uncertain"
        : lockedRun.quotedCostUsd === 0
          ? "free"
          : "not_charged";
    const nextRunStatus =
      lockedRun.status === "queued" && anyDispatched
        ? "running"
        : (lockedRun.status as "queued" | "running" | "completed" | "failed");

    const [updatedRun] = await txDb
      .update(runs)
      .set({
        status: nextRunStatus,
        costStatus: inFlightCostStatus,
        actualCostUsd:
          anyUncertain || anyDispatched ? null : lockedRun.actualCostUsd,
        updatedAt: now,
        revision: sql`${runs.revision} + 1`,
        progressJson: {
          ...existingProgress,
          ...(params.extraProgressFields ?? {}),
          completedTasks: obsRows.length,
          ...(params.stepNote ? { currentStep: params.stepNote } : {}),
        },
      })
      .where(eq(runs.id, lockedRun.id))
      .returning({ id: runs.id, revision: runs.revision, status: runs.status });

    if (updatedRun) {
      await notifyRunEvent(
        txDb,
        {
          runId: updatedRun.id,
          revision: updatedRun.revision,
          status: updatedRun.status,
        },
        params.notifyChannel,
      );
    }

    return {
      finalized: false,
      status: nextRunStatus,
      costStatus: inFlightCostStatus,
      actualCostUsd:
        anyUncertain || anyDispatched ? null : lockedRun.actualCostUsd,
    };
  }

  // Zero active (`reserved`/`dispatching`) attempts remain -> finalize atomically!
  const anyUnknownMigratedBilling = attemptRows.some((a) => {
    if (a.status !== "completed") return false;
    const audit = readJsonb<Record<string, unknown> | null>(
      a.resolutionAuditJson,
      null,
    );
    return (
      audit?.migratedFromSqlite === true && audit?.actualCostMicro === null
    );
  });
  const confirmedMicro = attemptRows.reduce(
    (acc, a) => acc + (a.status === "completed" ? a.unitPriceMicro : 0),
    0,
  );
  const anyCharged = attemptRows.some(
    (a) => a.status === "completed" && a.unitPriceMicro > 0,
  );
  const anyCompletedAttempt = attemptRows.some((a) => a.status === "completed");
  const anyOkObservation = obsRows.some((o) => o.status === "ok");
  const anyCachedObservation = obsRows.some(
    (o) => o.status === "ok" && o.cached,
  );

  const finalCostStatus: RunCostStatus =
    anyUncertain || anyUnknownMigratedBilling
      ? "uncertain"
      : anyCharged
        ? "confirmed"
        : lockedRun.quotedCostUsd === 0 ||
            (anyCachedObservation && !anyDispatched)
          ? "free"
          : "not_charged";

  const finalActualCostUsd: number | null =
    anyUncertain || anyUnknownMigratedBilling
      ? null
      : microToUsd(confirmedMicro);

  const allFailedNotCharged =
    attemptRows.length > 0 &&
    attemptRows.every((a) => a.status === "failed_not_charged") &&
    !anyOkObservation;

  let finalRunStatus: "completed" | "failed";
  if (params.fromReconciler) {
    finalRunStatus = "failed";
  } else if (allFailedNotCharged) {
    finalRunStatus = "failed";
  } else if (anyCompletedAttempt || anyOkObservation) {
    finalRunStatus = "completed";
  } else if (attemptRows.length === 0 && obsRows.length > 0) {
    finalRunStatus = "completed";
  } else if (anyUncertain) {
    finalRunStatus = "failed";
  } else {
    finalRunStatus = "failed";
  }

  const defaultStep =
    finalRunStatus === "failed"
      ? finalCostStatus === "uncertain"
        ? "Failed with uncertain billing status (owner reconciliation required)"
        : "Failed before paid dispatch ($0.00 charged)"
      : finalCostStatus === "uncertain"
        ? "Completed with uncertain billing status (owner reconciliation required)"
        : "Completed";

  const [updatedRun] = await txDb
    .update(runs)
    .set({
      status: finalRunStatus,
      costStatus: finalCostStatus,
      actualCostUsd: finalActualCostUsd,
      completedAt: lockedRun.completedAt ?? now,
      updatedAt: now,
      revision: sql`${runs.revision} + 1`,
      progressJson: {
        ...existingProgress,
        ...(params.extraProgressFields ?? {}),
        completedTasks: obsRows.length,
        currentStep: params.stepNote ?? defaultStep,
      },
    })
    .where(eq(runs.id, lockedRun.id))
    .returning({ id: runs.id, revision: runs.revision, status: runs.status });

  if (updatedRun) {
    await notifyRunEvent(
      txDb,
      {
        runId: updatedRun.id,
        revision: updatedRun.revision,
        status: updatedRun.status,
      },
      params.notifyChannel,
    );
  }

  return {
    finalized: true,
    status: finalRunStatus,
    costStatus: finalCostStatus,
    actualCostUsd: finalActualCostUsd,
  };
}
