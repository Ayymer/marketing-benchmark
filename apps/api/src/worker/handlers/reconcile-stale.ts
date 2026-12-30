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

export interface ReconcileStaleHandlerDeps {
  db: AppDb;
  pool: pg.Pool;
  boss: PaidBossProducer;
  notifyChannel?: string;
  staleLayer1ThresholdMs?: number;
  orphanPaidRunGraceMs?: number;
  now?: () => Date;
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
      const staleThresholdMs =
        typeof data.staleLayer1ThresholdMs === "number"
          ? data.staleLayer1ThresholdMs
          : deps.staleLayer1ThresholdMs;
      const orphanRunGraceMs =
        typeof data.orphanPaidRunGraceMs === "number"
          ? data.orphanPaidRunGraceMs
          : deps.orphanPaidRunGraceMs;
      const limit =
        typeof data.limit === "number" && Number.isInteger(data.limit)
          ? data.limit
          : undefined;
      const force = typeof data.force === "boolean" ? data.force : undefined;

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
