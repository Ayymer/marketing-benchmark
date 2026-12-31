import {
  type CollectorSafeFetchFn,
  type ConnectorAdapter,
  type DnsResolverDeps,
  executeLayer1Run,
  isAbortError,
  isRetryableCollectorError,
  updateLayer1RunProgressMonotonic,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import type { SafeFetchOptions } from "@perca/core/net";
import type PgBoss from "pg-boss";
import {
  type Layer1RunJobPayload,
  sanitizeWorkerError,
  sanitizeWorkerErrorMessage,
} from "../queues.js";

export interface Layer1RunHandlerDeps {
  db: AppDb;
  notifyChannel?: string;
  safeFetch?: CollectorSafeFetchFn;
  fetchOptions?: SafeFetchOptions;
  dnsResolver?: DnsResolverDeps;
  adapters?: readonly ConnectorAdapter<unknown>[];
  concurrency?: number;
  onTaskComplete?: (info: {
    brandId: string;
    capability: string;
    completedTasks: number;
    totalTasks: number;
  }) => void | Promise<void>;
}

export interface Layer1RunHandlerContext {
  job: PgBoss.JobWithMetadata<Layer1RunJobPayload>;
  signal: AbortSignal;
}

function validateLayer1Payload(raw: unknown): Layer1RunJobPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid layer1.run job payload: expected object.");
  }
  const obj = raw as Record<string, unknown>;
  const workspaceId =
    typeof obj.workspaceId === "string" ? obj.workspaceId.trim() : "";
  const projectId =
    typeof obj.projectId === "string" ? obj.projectId.trim() : "";
  const runId = typeof obj.runId === "string" ? obj.runId.trim() : "";
  if (!workspaceId || !projectId || !runId) {
    throw new Error(
      "Invalid layer1.run job payload: workspaceId, projectId, and runId are required.",
    );
  }
  return { workspaceId, projectId, runId };
}

export function createLayer1RunHandler(deps: Layer1RunHandlerDeps) {
  return async function handleLayer1Run({
    job,
    signal,
  }: Layer1RunHandlerContext) {
    const payload = validateLayer1Payload(job.data);
    const retryCount = typeof job.retryCount === "number" ? job.retryCount : 0;
    const retryLimit = typeof job.retryLimit === "number" ? job.retryLimit : 0;
    const isFinalAttempt = retryCount >= retryLimit;

    try {
      return await executeLayer1Run(deps.db, payload, {
        signal,
        notifyChannel: deps.notifyChannel,
        safeFetch: deps.safeFetch,
        fetchOptions: deps.fetchOptions,
        dnsResolver: deps.dnsResolver,
        adapters: deps.adapters,
        concurrency: deps.concurrency,
        markFailedOnError: isFinalAttempt,
        onTaskComplete: deps.onTaskComplete,
      });
    } catch (err) {
      const sanitizedErr = sanitizeWorkerError(err);
      const errCode =
        err && typeof err === "object"
          ? (err as { code?: unknown }).code
          : undefined;
      const shouldFailRun =
        errCode !== "RUN_LAYER_MISMATCH" &&
        (isFinalAttempt ||
          (!isRetryableCollectorError(err) && !isAbortError(err)));

      if (shouldFailRun && !isFinalAttempt) {
        // Non-retryable error on non-final attempt: mark run failed with sanitized message
        const safeMsg = sanitizeWorkerErrorMessage(sanitizedErr);
        await updateLayer1RunProgressMonotonic(
          deps.db,
          payload.workspaceId,
          payload.projectId,
          payload.runId,
          {
            status: "failed",
            totalTasks: 0,
            currentStep: `Failed: ${safeMsg}`,
            notifyChannel: deps.notifyChannel,
          },
        ).catch(() => undefined);
      }

      throw sanitizedErr;
    }
  };
}
