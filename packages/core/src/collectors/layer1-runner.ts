import { and, asc, eq, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { getPgErrorCode } from "../db/errors.js";
import { readJsonb } from "../db/jsonb.js";
import { observations, projectBrands, runs } from "../db/schema/projects.js";
import { AsyncSemaphore } from "../media/ffmpeg-runner.js";
import type { SafeFetchOptions } from "../net/safe-fetch.js";
import { sanitizeAgentOutput } from "../services/agent-sanitizer.js";
import {
  hydrateRunRow,
  notifyRunEvent,
  upsertObservation,
} from "../services/projects-service.js";
import {
  assertWorkspaceId,
  getScopedProject,
} from "../services/workspace-scope.js";
import type { BrandInput, BrandOverrides } from "../shared/types.js";
import { commsMarTechAdapter, type DnsResolverDeps } from "./comms-martech.js";
import { companyIdentityAdapter } from "./company-identity.js";
import {
  CollectorAbortError,
  type CollectorOutput,
  type CollectorSafeFetchFn,
  type ConnectorAdapter,
  type ConnectorContext,
  collectorSafeFetch,
  homepageMessagingAdapter,
  isAbortError,
  resolveBrandEntryUrl,
  sanitizeCollectorText,
  throwIfAborted,
} from "./homepage-messaging.js";
import { mobileAppAdapter } from "./mobile-app.js";
import { offersPricingAdapter } from "./offers-pricing.js";
import { paidAdsDsaAdapter } from "./paid-ads-dsa.js";

export const DEFAULT_LAYER1_INNER_CONCURRENCY = 3 as const;

export const LAYER1_ADAPTERS: readonly ConnectorAdapter<unknown>[] = [
  homepageMessagingAdapter as ConnectorAdapter<unknown>,
  companyIdentityAdapter as ConnectorAdapter<unknown>,
  commsMarTechAdapter as ConnectorAdapter<unknown>,
  mobileAppAdapter as ConnectorAdapter<unknown>,
  offersPricingAdapter as ConnectorAdapter<unknown>,
  paidAdsDsaAdapter as ConnectorAdapter<unknown>,
];

const RETRYABLE_NODE_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

export class Layer1RunError extends Error {
  public readonly code: string;
  public readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(sanitizeCollectorText(message));
    this.name = "Layer1RunError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function isRetryableCollectorError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as {
    retryable?: boolean;
    code?: string;
    name?: string;
    cause?: unknown;
  };

  if (candidate.retryable === true) return true;
  if (candidate.name === "TimeoutError") return true;
  if (
    typeof candidate.code === "string" &&
    RETRYABLE_NODE_ERROR_CODES.has(candidate.code)
  ) {
    return true;
  }

  const pgCode = getPgErrorCode(err);
  if (pgCode) {
    if (
      pgCode.startsWith("08") ||
      pgCode === "40001" ||
      pgCode === "40P01" ||
      pgCode.startsWith("53") ||
      pgCode.startsWith("57")
    ) {
      return true;
    }
  }

  if (candidate.cause && candidate.cause !== err) {
    return isRetryableCollectorError(candidate.cause);
  }
  return false;
}

function createSanitizedRethrowError(err: unknown): Error {
  const safeMessage = sanitizeCollectorText(err);
  if (isAbortError(err)) {
    return new CollectorAbortError(safeMessage);
  }
  const code =
    err &&
    typeof err === "object" &&
    typeof (err as { code?: unknown }).code === "string"
      ? (err as { code: string }).code
      : "LAYER1_RUN_ERROR";
  const retryable = isRetryableCollectorError(err);
  return new Layer1RunError(code, safeMessage, retryable);
}

/**
 * Counts distinct completed observation keys `(brand_id, capability, provider, endpoint)`
 * for a given `(project_id, run_id)` so retry progress never resets backwards.
 */
export async function countDistinctRunObservations(
  db: AppDbOrTx,
  projectId: string,
  runId: string,
): Promise<number> {
  const result = await db.execute<{ cnt: number }>(
    sql`SELECT COUNT(DISTINCT (${observations.brandId}, ${observations.capability}, ${observations.provider}, ${observations.endpoint}))::int AS cnt
        FROM ${observations}
        WHERE ${observations.projectId} = ${projectId}
          AND ${observations.runId} = ${runId}`,
  );
  const raw = result.rows[0]?.cnt;
  return typeof raw === "number" && Number.isFinite(raw)
    ? raw
    : Number(raw || 0);
}

export interface MonotonicProgressUpdateResult {
  transitioned: boolean;
  status: string;
  completedTasks: number;
  revision: number;
}

/**
 * Atomically locks `runs FOR UPDATE`, computes `completedTasks = MAX(existing, COUNT(DISTINCT ...))`,
 * writes sanitized `progress_json`, increments `runs.revision`, and emits a compact `<8 KB`
 * `pg_notify` event inside the exact same transaction.
 */
export async function updateLayer1RunProgressMonotonic(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  runId: string,
  params: {
    status?: "running" | "completed" | "failed";
    totalTasks: number;
    currentBrand?: string;
    currentStep?: string;
    notifyChannel?: string;
  },
): Promise<MonotonicProgressUpdateResult | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    const project = await getScopedProject(tx, wsId, projectId);
    if (!project) return null;

    const [lockedRun] = await tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)))
      .for("update")
      .limit(1);

    if (!lockedRun) return null;

    if (lockedRun.layerScope !== "layer1") {
      throw new Layer1RunError(
        "RUN_LAYER_MISMATCH",
        `Refusing Layer 1 progress update on non-layer1 run "${runId}" (layer_scope="${lockedRun.layerScope}").`,
        false,
      );
    }

    const existingProgress = readJsonb<Record<string, unknown>>(
      lockedRun.progressJson,
      {},
    );
    const prevCompleted =
      typeof existingProgress.completedTasks === "number" &&
      Number.isFinite(existingProgress.completedTasks)
        ? existingProgress.completedTasks
        : 0;

    if (lockedRun.status === "completed" || lockedRun.status === "failed") {
      return {
        transitioned: false,
        status: lockedRun.status,
        completedTasks: prevCompleted,
        revision: lockedRun.revision,
      };
    }

    const distinctDbCount = await countDistinctRunObservations(
      tx,
      projectId,
      runId,
    );
    const monotonicCompleted = Math.max(prevCompleted, distinctDbCount);
    const nextStatus =
      params.status ??
      (lockedRun.status === "queued" ? "running" : lockedRun.status);
    const now = new Date();
    const safeStep =
      params.currentStep !== undefined
        ? sanitizeCollectorText(params.currentStep)
        : typeof existingProgress.currentStep === "string"
          ? sanitizeCollectorText(existingProgress.currentStep)
          : undefined;
    const nextBrand =
      params.currentBrand ??
      (typeof existingProgress.currentBrand === "string"
        ? existingProgress.currentBrand
        : undefined);

    const nextProgress = {
      totalTasks: params.totalTasks,
      completedTasks: monotonicCompleted,
      ...(nextBrand ? { currentBrand: nextBrand } : {}),
      ...(safeStep ? { currentStep: safeStep } : {}),
    };

    const [updated] = await tx
      .update(runs)
      .set({
        status: nextStatus,
        progressJson: nextProgress,
        updatedAt: now,
        ...(nextStatus === "completed" || nextStatus === "failed"
          ? { completedAt: lockedRun.completedAt ?? now }
          : {}),
        revision: sql`${runs.revision} + 1`,
      })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.projectId, projectId),
          eq(runs.layerScope, "layer1"),
        ),
      )
      .returning({
        id: runs.id,
        revision: runs.revision,
        status: runs.status,
      });

    if (!updated) return null;

    await notifyRunEvent(
      tx,
      {
        runId: updated.id,
        revision: updated.revision,
        status: updated.status,
      },
      params.notifyChannel,
    );

    return {
      transitioned: true,
      status: updated.status,
      completedTasks: monotonicCompleted,
      revision: updated.revision,
    };
  });
}

export interface ExecuteLayer1RunInput {
  workspaceId: string;
  projectId: string;
  runId: string;
}

export interface ExecuteLayer1RunOptions {
  signal?: AbortSignal;
  safeFetch?: CollectorSafeFetchFn;
  fetchOptions?: SafeFetchOptions;
  dnsResolver?: DnsResolverDeps;
  adapters?: readonly ConnectorAdapter<unknown>[];
  /** Bounded inner concurrency per run. Defaults to `3`. */
  concurrency?: number;
  /** Optional Postgres `NOTIFY` channel override. */
  notifyChannel?: string;
  /**
   * When true, marks `runs.status = 'failed'` before rethrowing a fatal/retryable
   * error (use on final `pg-boss` attempt or sync calls). Defaults to `false` so
   * `pg-boss` retries can resume cleanly while `runs.status = 'running'`.
   */
  markFailedOnError?: boolean;
  /** Optional deterministic hook invoked after each task finishes persisting. */
  onTaskComplete?: (info: {
    brandId: string;
    capability: string;
    completedTasks: number;
    totalTasks: number;
  }) => void | Promise<void>;
}

export interface ExecuteLayer1RunResult {
  runId: string;
  status: "completed" | "failed";
  totalTasks: number;
  completedTasks: number;
  revision: number;
}

function sanitizeOutputForPersistence(
  output: CollectorOutput<unknown>,
): CollectorOutput<unknown> {
  return {
    ...output,
    warnings: output.warnings.map((w) => sanitizeCollectorText(w)),
    error: output.error
      ? {
          code: sanitizeCollectorText(output.error.code, 100),
          message: sanitizeCollectorText(output.error.message),
          ...(output.error.retryable !== undefined
            ? { retryable: output.error.retryable }
            : {}),
        }
      : null,
    evidence: sanitizeAgentOutput(output.evidence),
  };
}

/**
 * Retry-safe Layer 1 collector runner:
 * - Bounded inner concurrency of `3` tasks per run via `AsyncSemaphore`.
 * - Deterministic `upsertObservation` on `(run_id, brand_id, capability, provider, endpoint)`
 *   so `pg-boss` retries produce zero duplicate observations.
 * - Monotonic progress counter derived from `COUNT(DISTINCT (brand_id, capability, provider, endpoint))`
 *   so progress never resets backwards across retries or concurrent tasks.
 * - Propagates `AbortSignal` into every adapter, `safeFetch`, and DNS call.
 * - Propagates retryable DB/network/abort errors so `pg-boss` retries cleanly,
 *   sanitizing all persisted error strings via `sanitizeAgentOutput` / `redactSecretValue`.
 */
export async function executeLayer1Run(
  db: AppDb,
  input: ExecuteLayer1RunInput,
  options: ExecuteLayer1RunOptions = {},
): Promise<ExecuteLayer1RunResult> {
  const wsId = assertWorkspaceId(input.workspaceId);
  const { projectId, runId } = input;
  const adapters = options.adapters ?? LAYER1_ADAPTERS;
  const concurrency = Math.max(
    1,
    Math.trunc(options.concurrency ?? DEFAULT_LAYER1_INNER_CONCURRENCY),
  );

  throwIfAborted(options.signal);

  const project = await getScopedProject(db, wsId, projectId);
  if (!project) {
    throw new Layer1RunError(
      "PROJECT_NOT_FOUND",
      `Project "${projectId}" not found in workspace.`,
      false,
    );
  }

  const [runRow] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)))
    .limit(1);

  if (!runRow) {
    throw new Layer1RunError(
      "RUN_NOT_FOUND",
      `Run "${runId}" not found in project "${projectId}".`,
      false,
    );
  }

  if (runRow.layerScope !== "layer1") {
    throw new Layer1RunError(
      "RUN_LAYER_MISMATCH",
      `Refusing Layer 1 execution on non-layer1 run "${runId}" (layer_scope="${runRow.layerScope}").`,
      false,
    );
  }

  const hydratedRun = hydrateRunRow(runRow);
  if (hydratedRun.status === "completed" || hydratedRun.status === "failed") {
    return {
      runId,
      status: hydratedRun.status,
      totalTasks: hydratedRun.progress.totalTasks,
      completedTasks: hydratedRun.progress.completedTasks,
      revision: hydratedRun.revision,
    };
  }

  let brands: BrandInput[] = hydratedRun.inputsSnapshot.brands.map(
    (b, idx) => ({
      id: b.id,
      domain: b.domain,
      name: b.name,
      position: idx,
      aliases: Array.isArray(b.aliases) ? b.aliases : [],
      overrides: b.overrides ?? {},
    }),
  );

  if (brands.length === 0) {
    const dbBrands = await db
      .select()
      .from(projectBrands)
      .where(eq(projectBrands.projectId, projectId))
      .orderBy(asc(projectBrands.position));
    brands = dbBrands.map((b) => ({
      id: b.id,
      domain: b.domain,
      name: b.name,
      position: b.position,
      aliases: readJsonb<string[]>(b.aliasesJson, []),
      overrides: readJsonb<BrandOverrides>(b.overridesJson, {}),
    }));
  }

  const totalTasks = brands.length * adapters.length;
  const country = hydratedRun.inputsSnapshot.country || project.country || "FR";

  const runAbort = new AbortController();
  const onOuterAbort = () => {
    runAbort.abort(options.signal?.reason ?? new CollectorAbortError());
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onOuterAbort();
    } else {
      options.signal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }

  const semaphore = new AsyncSemaphore(concurrency);

  try {
    throwIfAborted(runAbort.signal);

    const existingDistinct = await countDistinctRunObservations(
      db,
      projectId,
      runId,
    );
    const startTransition = await updateLayer1RunProgressMonotonic(
      db,
      wsId,
      projectId,
      runId,
      {
        status: "running",
        totalTasks,
        currentStep:
          existingDistinct > 0
            ? "Resuming Layer 1 collectors"
            : "Starting Layer 1 collectors",
        notifyChannel: options.notifyChannel,
      },
    );

    if (!startTransition?.transitioned) {
      return {
        runId,
        status:
          startTransition?.status === "completed" ? "completed" : "failed",
        totalTasks,
        completedTasks: startTransition?.completedTasks ?? existingDistinct,
        revision: startTransition?.revision ?? hydratedRun.revision,
      };
    }

    for (const brand of brands) {
      throwIfAborted(runAbort.signal);

      const entryUrl = resolveBrandEntryUrl(brand);
      await updateLayer1RunProgressMonotonic(db, wsId, projectId, runId, {
        status: "running",
        totalTasks,
        currentBrand: brand.name,
        currentStep: `Fetching website for ${brand.name}`,
        notifyChannel: options.notifyChannel,
      });

      const homepageContext: ConnectorContext = {
        country,
        signal: runAbort.signal,
        safeFetch: options.safeFetch,
        shared: {
          fetchOptions: options.fetchOptions,
          safeFetch: options.safeFetch,
          signal: runAbort.signal,
        },
      };

      const homepageRes = await collectorSafeFetch(entryUrl, homepageContext, {
        timeoutMs: 10_000,
        maxBytes: 400_000,
      });

      const sharedContext: ConnectorContext = {
        country,
        signal: runAbort.signal,
        safeFetch: options.safeFetch,
        shared: {
          homepageRes,
          homepageSourceUrl: entryUrl,
          fetchOptions: options.fetchOptions,
          safeFetch: options.safeFetch,
          dnsResolver: options.dnsResolver,
          signal: runAbort.signal,
        },
      };

      let firstFatalError: unknown = null;

      await Promise.all(
        adapters.map(async (adapter) => {
          let release: (() => void) | null = null;
          try {
            release = await semaphore.acquire(runAbort.signal);
            throwIfAborted(runAbort.signal);

            let output: CollectorOutput<unknown>;
            try {
              output = await adapter.collect(brand, sharedContext);
            } catch (adapterErr) {
              if (
                isAbortError(adapterErr) ||
                runAbort.signal.aborted ||
                isRetryableCollectorError(adapterErr)
              ) {
                if (firstFatalError === null) {
                  firstFatalError = adapterErr;
                }
                if (!runAbort.signal.aborted) {
                  runAbort.abort(adapterErr);
                }
                return;
              }

              const safeMsg = sanitizeCollectorText(adapterErr);
              output = {
                capability: adapter.capability,
                provider: adapter.provider,
                endpoint: adapter.endpoint,
                schemaVersion: adapter.schemaVersion,
                status: "error",
                latencyMs: 0,
                evidence: { capturedAt: new Date().toISOString() },
                typedValue: {},
                warnings: [`Collector crashed safely: ${safeMsg}`],
                links: [],
                error: {
                  code: "ADAPTER_EXCEPTION",
                  message: safeMsg,
                  retryable: false,
                },
                fetchedAt: new Date().toISOString(),
              };
            }

            throwIfAborted(runAbort.signal);

            const sanitized = sanitizeOutputForPersistence(output);
            await upsertObservation(
              db,
              wsId,
              projectId,
              {
                runId,
                brandId: brand.id,
                capability: sanitized.capability,
                provider: sanitized.provider,
                endpoint: sanitized.endpoint,
                schemaVersion: sanitized.schemaVersion,
                status: sanitized.status,
                latencyMs: Math.round(sanitized.latencyMs),
                cached: Boolean(sanitized.cached),
                costUsd: sanitized.costUsd ?? 0,
                evidence: sanitized.evidence,
                typedValue: (sanitized.typedValue ?? {}) as Record<
                  string,
                  unknown
                >,
                warnings: sanitized.warnings,
                links: sanitized.links,
                error: sanitized.error,
                fetchedAt: sanitized.fetchedAt,
              },
              { notifyChannel: options.notifyChannel },
            );

            const progressRes = await updateLayer1RunProgressMonotonic(
              db,
              wsId,
              projectId,
              runId,
              {
                status: "running",
                totalTasks,
                currentBrand: brand.name,
                currentStep: `${adapter.capability} complete`,
                notifyChannel: options.notifyChannel,
              },
            );

            if (options.onTaskComplete && progressRes) {
              await options.onTaskComplete({
                brandId: brand.id,
                capability: adapter.capability,
                completedTasks: progressRes.completedTasks,
                totalTasks,
              });
            }
          } catch (taskErr) {
            if (firstFatalError === null) {
              firstFatalError = taskErr;
            }
            if (!runAbort.signal.aborted) {
              runAbort.abort(taskErr);
            }
          } finally {
            release?.();
          }
        }),
      );

      if (firstFatalError !== null) {
        throw firstFatalError;
      }
      throwIfAborted(runAbort.signal);
    }

    const finalTransition = await updateLayer1RunProgressMonotonic(
      db,
      wsId,
      projectId,
      runId,
      {
        status: "completed",
        totalTasks,
        currentStep: "Completed",
        notifyChannel: options.notifyChannel,
      },
    );

    return {
      runId,
      status: finalTransition?.status === "completed" ? "completed" : "failed",
      totalTasks,
      completedTasks: finalTransition?.completedTasks ?? totalTasks,
      revision: finalTransition?.revision ?? hydratedRun.revision,
    };
  } catch (err) {
    const safeError = createSanitizedRethrowError(err);
    const nextStatus = options.markFailedOnError ? "failed" : "running";
    const stepPrefix = options.markFailedOnError
      ? "Failed"
      : "Transient error (retrying)";

    await updateLayer1RunProgressMonotonic(db, wsId, projectId, runId, {
      status: nextStatus,
      totalTasks,
      currentStep: `${stepPrefix}: ${safeError.message}`,
      notifyChannel: options.notifyChannel,
    }).catch(() => undefined);

    throw safeError;
  } finally {
    if (options.signal) {
      options.signal.removeEventListener("abort", onOuterAbort);
    }
  }
}
