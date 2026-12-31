import {
  reconcileAllStaleRuns,
  reconcileStaleRuns,
  throwIfAborted,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import {
  type PaidBossProducer,
  type ReconcileStalePaidAttemptsResult,
  reconcileStalePaidAttempts,
} from "@perca/core/paid";
import type pg from "pg";
import type PgBoss from "pg-boss";
import {
  type ReconcileStaleJobPayload,
  sanitizeWorkerError,
} from "../queues.js";

export const MIN_STALE_LAYER1_THRESHOLD_MS = 60_000 as const;
export const MIN_ORPHAN_PAID_RUN_GRACE_MS = 60_000 as const;
export const MAX_RECONCILE_LIMIT = 500 as const;

export interface ReconcileStaleHandlerDeps {
  db: AppDb;
  pool: pg.Pool;
  boss: PaidBossProducer;
  notifyChannel?: string;
  staleLayer1ThresholdMs?: number;
  orphanPaidRunGraceMs?: number;
  /** Programmatic-only force override (queue payload `force` is always ignored). */
  force?: boolean;
  now?: () => Date;
}

function clampMinThresholdMs(
  candidate: unknown,
  fallback: number | undefined,
  minMs: number,
): number | undefined {
  const raw =
    typeof candidate === "number" && Number.isFinite(candidate)
      ? candidate
      : fallback;
  if (raw === undefined || !Number.isFinite(raw)) {
    return undefined;
  }
  return Math.max(minMs, Math.trunc(raw));
}

export interface ReconcileStaleHandlerContext {
  job: PgBoss.JobWithMetadata<ReconcileStaleJobPayload>;
  signal: AbortSignal;
}

export interface ReconcileStaleJobResult {
  layer1ReconciledCount: number;
  layer1ReconciledRunIds: string[];
  layer2: ReconcileStalePaidAttemptsResult;
}

export function createReconcileStaleHandler(deps: ReconcileStaleHandlerDeps) {
  return async function handleReconcileStaleJob({
    job,
    signal,
  }: ReconcileStaleHandlerContext): Promise<ReconcileStaleJobResult> {
    try {
      throwIfAborted(signal);
      const data =
        job.data && typeof job.data === "object" && !Array.isArray(job.data)
          ? job.data
          : {};
      const now = deps.now ? deps.now() : new Date();
      const workspaceId =
        typeof data.workspaceId === "string" && data.workspaceId.trim()
          ? data.workspaceId.trim()
          : undefined;
      const staleThresholdMs = clampMinThresholdMs(
        data.staleLayer1ThresholdMs,
        deps.staleLayer1ThresholdMs,
        MIN_STALE_LAYER1_THRESHOLD_MS,
      );
      const orphanRunGraceMs = clampMinThresholdMs(
        data.orphanPaidRunGraceMs,
        deps.orphanPaidRunGraceMs,
        MIN_ORPHAN_PAID_RUN_GRACE_MS,
      );
      const limit =
        typeof data.limit === "number" &&
        Number.isInteger(data.limit) &&
        data.limit > 0
          ? Math.min(data.limit, MAX_RECONCILE_LIMIT)
          : undefined;
      // Ignore `force` from untrusted queue payloads; only honor programmatic `deps.force`.
      const force = deps.force === true ? true : undefined;

      // 1. Reconcile orphaned Layer 1 runs
      let layer1ReconciledCount = 0;
      let layer1ReconciledRunIds: string[] = [];

      if (workspaceId) {
        layer1ReconciledCount = await reconcileStaleRuns(deps.db, workspaceId, {
          staleThresholdMs,
          now,
          notifyChannel: deps.notifyChannel,
        });
      } else {
        const res = await reconcileAllStaleRuns(deps.db, {
          staleThresholdMs,
          now,
          notifyChannel: deps.notifyChannel,
          limit,
        });
        layer1ReconciledCount = res.reconciledCount;
        layer1ReconciledRunIds = res.reconciledRunIds;
      }

      throwIfAborted(signal);

      // 2. Reconcile orphaned Layer 2 paid attempts & runs
      const layer2 = await reconcileStalePaidAttempts(deps.pool, deps.boss, {
        workspaceId,
        orphanRunGraceMs,
        limit,
        force,
        now: deps.now,
        notifyChannel: deps.notifyChannel,
      });

      return {
        layer1ReconciledCount,
        layer1ReconciledRunIds,
        layer2,
      };
    } catch (err) {
      throw sanitizeWorkerError(err);
    }
  };
}
