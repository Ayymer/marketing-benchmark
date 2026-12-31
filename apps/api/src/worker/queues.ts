import { redactSecretValue, sanitizeAgentOutput } from "@perca/core";
import { assertPgIdentifier } from "@perca/core/db";
import {
  type CacheRemoteMediaResult,
  MediaCacheError,
  type MediaCacheErrorCode,
  type MediaKind,
  type VideoMediaWorkerDelegate,
} from "@perca/core/media";
import {
  DEFAULT_PAID_JOB_EXPIRE_SECONDS,
  type PaidBossProducer,
  TREG_PAID_QUEUE_NAME,
  type TregPaidJobPayload,
} from "@perca/core/paid";
import PgBoss from "pg-boss";

export const QUEUE_LAYER1_RUN = "layer1.run" as const;
export const QUEUE_TREG_EXECUTE_PAID = TREG_PAID_QUEUE_NAME;
export const QUEUE_MEDIA_CACHE = "media.cache" as const;
export const QUEUE_TARIFS_WATCH_PDF = "tarifs.watch-pdf" as const;
export const QUEUE_TARIFS_SYNC_DATAGOUV = "tarifs.sync-datagouv" as const;
export const QUEUE_RUNS_RECONCILE_STALE = "runs.reconcile-stale" as const;

export const RECONCILE_STALE_CRON = "*/5 * * * *" as const;

/** Rev 2.1 §1.2 Postgres connection pool budget constants. */
export const DEFAULT_WORKER_DB_POOL_MAX = 8 as const;
export const DEFAULT_WORKER_BOSS_POOL_MAX = 6 as const;
export const DEFAULT_API_PRODUCER_BOSS_POOL_MAX = 2 as const;

export type WorkerQueueName =
  | typeof QUEUE_LAYER1_RUN
  | typeof QUEUE_TREG_EXECUTE_PAID
  | typeof QUEUE_MEDIA_CACHE
  | typeof QUEUE_TARIFS_WATCH_PDF
  | typeof QUEUE_TARIFS_SYNC_DATAGOUV
  | typeof QUEUE_RUNS_RECONCILE_STALE;

export interface WorkerQueueSpec {
  readonly name: WorkerQueueName;
  readonly workers: number;
  readonly retryLimit: number;
  readonly retryBackoff: boolean;
  readonly expireInSeconds: number;
}

export const WORKER_QUEUE_SPECS: Readonly<
  Record<WorkerQueueName, WorkerQueueSpec>
> = {
  [QUEUE_LAYER1_RUN]: {
    name: QUEUE_LAYER1_RUN,
    workers: 2,
    retryLimit: 2,
    retryBackoff: true,
    expireInSeconds: 600,
  },
  [QUEUE_TREG_EXECUTE_PAID]: {
    name: QUEUE_TREG_EXECUTE_PAID,
    workers: 1,
    /** HARD ZERO: paid Treg operations must NEVER auto-retry. */
    retryLimit: 0,
    retryBackoff: false,
    expireInSeconds: DEFAULT_PAID_JOB_EXPIRE_SECONDS,
  },
  [QUEUE_MEDIA_CACHE]: {
    name: QUEUE_MEDIA_CACHE,
    /** Strictly 1 worker-wide to cap concurrent `ffmpeg` transcodes at 1. */
    workers: 1,
    retryLimit: 3,
    retryBackoff: true,
    expireInSeconds: 300,
  },
  [QUEUE_TARIFS_WATCH_PDF]: {
    name: QUEUE_TARIFS_WATCH_PDF,
    workers: 2,
    retryLimit: 2,
    retryBackoff: true,
    expireInSeconds: 120,
  },
  [QUEUE_TARIFS_SYNC_DATAGOUV]: {
    name: QUEUE_TARIFS_SYNC_DATAGOUV,
    workers: 1,
    retryLimit: 2,
    retryBackoff: true,
    expireInSeconds: 180,
  },
  [QUEUE_RUNS_RECONCILE_STALE]: {
    name: QUEUE_RUNS_RECONCILE_STALE,
    workers: 1,
    retryLimit: 0,
    retryBackoff: false,
    expireInSeconds: 60,
  },
} as const;

export const ALL_WORKER_QUEUE_SPECS: readonly WorkerQueueSpec[] = [
  WORKER_QUEUE_SPECS[QUEUE_LAYER1_RUN],
  WORKER_QUEUE_SPECS[QUEUE_TREG_EXECUTE_PAID],
  WORKER_QUEUE_SPECS[QUEUE_MEDIA_CACHE],
  WORKER_QUEUE_SPECS[QUEUE_TARIFS_WATCH_PDF],
  WORKER_QUEUE_SPECS[QUEUE_TARIFS_SYNC_DATAGOUV],
  WORKER_QUEUE_SPECS[QUEUE_RUNS_RECONCILE_STALE],
];

export interface Layer1RunJobPayload {
  workspaceId: string;
  projectId: string;
  runId: string;
}

export interface MediaCacheJobPayload {
  workspaceId: string;
  sourceUrl: string;
  mediaKind: MediaKind;
  declaredWidth?: number | null;
  declaredHeight?: number | null;
  declaredDurationSec?: number | null;
}

export interface TarifWatchPdfJobPayload {
  workspaceId: string;
  projectId: string;
  brandId: string;
  watchId?: string;
  pdfUrl?: string;
  label?: string;
  force?: boolean;
}

export interface TarifSyncDatagouvJobPayload {
  workspaceId: string;
  projectId: string;
  force?: boolean;
  sourceUrl?: string;
}

export interface ReconcileStaleJobPayload {
  workspaceId?: string;
  staleLayer1ThresholdMs?: number;
  orphanPaidRunGraceMs?: number;
  limit?: number;
  force?: boolean;
}

export type WorkerJobPayloadMap = {
  [QUEUE_LAYER1_RUN]: Layer1RunJobPayload;
  [QUEUE_TREG_EXECUTE_PAID]: TregPaidJobPayload;
  [QUEUE_MEDIA_CACHE]: MediaCacheJobPayload;
  [QUEUE_TARIFS_WATCH_PDF]: TarifWatchPdfJobPayload;
  [QUEUE_TARIFS_SYNC_DATAGOUV]: TarifSyncDatagouvJobPayload;
  [QUEUE_RUNS_RECONCILE_STALE]: ReconcileStaleJobPayload;
};

export interface ApiProducerBossOptions {
  connectionString?: string;
  schema?: string;
  /** Pool max connections for API producer-only boss. Defaults to `2` (§1.2). */
  max?: number;
  applicationName?: string;
  db?: PgBoss.Db;
  migrate?: boolean;
}

/**
 * Creates a producer-only `pg-boss@10.4.2` instance sized to the Rev 2.1 §1.2
 * API pool budget (`max: 2, supervise: false, schedule: false`).
 * Ready for Wave 2 `app.ts`/`index.ts` wiring.
 */
export function createApiProducerBoss(options: ApiProducerBossOptions): PgBoss {
  const schema = options.schema
    ? assertPgIdentifier(options.schema, "pg-boss schema")
    : undefined;

  return new PgBoss({
    ...(options.connectionString
      ? { connectionString: options.connectionString }
      : {}),
    ...(options.db ? { db: options.db } : {}),
    ...(schema ? { schema } : {}),
    max: options.max ?? DEFAULT_API_PRODUCER_BOSS_POOL_MAX,
    supervise: false,
    schedule: false,
    ...(options.migrate !== undefined ? { migrate: options.migrate } : {}),
    application_name: options.applicationName ?? "perca_api_boss_producer",
  });
}

export interface EnsureWorkerQueuesOptions {
  /** Optional per-queue retry delay (seconds) for faster deterministic tests. */
  retryDelaySeconds?: number;
  /** Optional queue-specific expireInSeconds overrides (primarily for tests). */
  expireInSecondsOverrides?: Partial<Record<WorkerQueueName, number>>;
}

/**
 * Idempotently creates all 6 `pg-boss@10.4.2` queues with exact retry and
 * expiration policies (`treg.execute-paid` is strictly locked to `retryLimit: 0`).
 */
export async function ensureWorkerQueues(
  boss: Pick<PgBoss, "createQueue">,
  options: EnsureWorkerQueuesOptions = {},
): Promise<void> {
  for (const spec of ALL_WORKER_QUEUE_SPECS) {
    const isPaidQueue = spec.name === QUEUE_TREG_EXECUTE_PAID;
    const expireInSeconds =
      options.expireInSecondsOverrides?.[spec.name] ?? spec.expireInSeconds;

    const queueDef: PgBoss.Queue = {
      name: spec.name,
      retryLimit: isPaidQueue ? 0 : spec.retryLimit,
      retryBackoff: isPaidQueue ? false : spec.retryBackoff,
      expireInSeconds,
      ...(!isPaidQueue &&
      options.retryDelaySeconds !== undefined &&
      spec.retryLimit > 0
        ? { retryDelay: options.retryDelaySeconds }
        : {}),
    };

    await boss.createQueue(spec.name, queueDef);
  }
}

export type BossSender = Pick<PaidBossProducer, "send">;

function buildDefaultSendOptions(
  spec: WorkerQueueSpec,
  overrides?: PgBoss.SendOptions,
): PgBoss.SendOptions {
  const isPaidQueue = spec.name === QUEUE_TREG_EXECUTE_PAID;
  return {
    retryLimit: isPaidQueue ? 0 : spec.retryLimit,
    retryBackoff: isPaidQueue ? false : spec.retryBackoff,
    expireInSeconds: spec.expireInSeconds,
    ...overrides,
    ...(isPaidQueue ? { retryLimit: 0, retryBackoff: false } : {}),
  };
}

export async function enqueueLayer1RunJob(
  boss: BossSender,
  payload: Layer1RunJobPayload,
  options?: PgBoss.SendOptions,
): Promise<string> {
  const spec = WORKER_QUEUE_SPECS[QUEUE_LAYER1_RUN];
  const jobId = await boss.send(
    spec.name,
    payload,
    buildDefaultSendOptions(spec, options),
  );
  if (!jobId) {
    throw new Error(
      `Failed to enqueue ${spec.name} job (pg-boss returned null).`,
    );
  }
  return jobId;
}

export async function enqueueMediaCacheJob(
  boss: BossSender,
  payload: MediaCacheJobPayload,
  options?: PgBoss.SendOptions,
): Promise<string> {
  const spec = WORKER_QUEUE_SPECS[QUEUE_MEDIA_CACHE];
  const jobId = await boss.send(
    spec.name,
    payload,
    buildDefaultSendOptions(spec, options),
  );
  if (!jobId) {
    throw new Error(
      `Failed to enqueue ${spec.name} job (pg-boss returned null).`,
    );
  }
  return jobId;
}

export async function enqueueTarifWatchPdfJob(
  boss: BossSender,
  payload: TarifWatchPdfJobPayload,
  options?: PgBoss.SendOptions,
): Promise<string> {
  const spec = WORKER_QUEUE_SPECS[QUEUE_TARIFS_WATCH_PDF];
  const jobId = await boss.send(
    spec.name,
    payload,
    buildDefaultSendOptions(spec, options),
  );
  if (!jobId) {
    throw new Error(
      `Failed to enqueue ${spec.name} job (pg-boss returned null).`,
    );
  }
  return jobId;
}

export async function enqueueTarifSyncDatagouvJob(
  boss: BossSender,
  payload: TarifSyncDatagouvJobPayload,
  options?: PgBoss.SendOptions,
): Promise<string> {
  const spec = WORKER_QUEUE_SPECS[QUEUE_TARIFS_SYNC_DATAGOUV];
  const jobId = await boss.send(
    spec.name,
    payload,
    buildDefaultSendOptions(spec, options),
  );
  if (!jobId) {
    throw new Error(
      `Failed to enqueue ${spec.name} job (pg-boss returned null).`,
    );
  }
  return jobId;
}

export async function enqueueReconcileStaleJob(
  boss: BossSender,
  payload: ReconcileStaleJobPayload = {},
  options?: PgBoss.SendOptions,
): Promise<string> {
  const spec = WORKER_QUEUE_SPECS[QUEUE_RUNS_RECONCILE_STALE];
  const jobId = await boss.send(
    spec.name,
    payload,
    buildDefaultSendOptions(spec, options),
  );
  if (!jobId) {
    throw new Error(
      `Failed to enqueue ${spec.name} job (pg-boss returned null).`,
    );
  }
  return jobId;
}

/**
 * Sanitizes any caught worker error message and stack via `sanitizeAgentOutput`
 * and `redactSecretValue` before persisting to DB or failing a `pg-boss` job
 * (Rev 2.1 §5.3.5).
 */
export function sanitizeWorkerErrorMessage(err: unknown, maxLen = 600): string {
  const raw =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : String(err ?? "Unknown worker error");
  const redacted = sanitizeAgentOutput(redactSecretValue(raw));
  if (redacted.length <= maxLen) return redacted;
  return redacted.slice(0, maxLen);
}

export function sanitizeWorkerError(err: unknown): Error {
  const message = sanitizeWorkerErrorMessage(err);
  const sanitized = new Error(message);
  if (err instanceof Error && err.name) {
    sanitized.name = err.name;
  }
  if (
    err &&
    typeof err === "object" &&
    typeof (err as { code?: unknown }).code === "string"
  ) {
    (sanitized as Error & { code?: string }).code = (
      err as { code: string }
    ).code;
  }
  if (
    err &&
    typeof err === "object" &&
    typeof (err as { httpStatus?: unknown }).httpStatus === "number" &&
    Number.isInteger((err as { httpStatus: number }).httpStatus) &&
    (err as { httpStatus: number }).httpStatus >= 400 &&
    (err as { httpStatus: number }).httpStatus <= 599
  ) {
    (sanitized as Error & { httpStatus?: number }).httpStatus = (
      err as { httpStatus: number }
    ).httpStatus;
  }
  // Scrub stack trace too so pg-boss error serialization never leaks raw secrets
  if (sanitized.stack) {
    sanitized.stack = sanitizeAgentOutput(redactSecretValue(sanitized.stack));
  }
  return sanitized;
}

export type MediaCacheBossClient = BossSender & Pick<PgBoss, "getJobById">;

export interface WorkerVideoMediaCacheDelegateOptions {
  /** Maximum time to wait for the worker to complete a video job. Defaults to 120_000 ms. */
  timeoutMs?: number;
  /** Polling interval for `boss.getJobById`. Defaults to 150 ms. */
  pollIntervalMs?: number;
}

const VALID_MEDIA_CACHE_ERROR_CODES = new Set<string>([
  "SSRF_BLOCKED",
  "INVALID_URL",
  "UNSUPPORTED_MIME",
  "MEDIA_TOO_LARGE",
  "CACHE_CAP_EXCEEDED",
  "PATH_TRAVERSAL",
  "FETCH_FAILED",
  "INVALID_RANGE",
  "INVALID_SETTINGS",
  "NOT_FOUND",
  "ABORTED",
  "VIDEO_WORKER_REQUIRED",
  "MEDIA_CACHE_TIMEOUT",
]);

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        new MediaCacheError("ABORTED", "Media caching aborted by caller.", 499),
      );
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new MediaCacheError("ABORTED", "Media caching aborted by caller.", 499),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isCacheRemoteMediaResult(
  value: unknown,
): value is CacheRemoteMediaResult {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return Boolean(
    obj.asset &&
      typeof obj.asset === "object" &&
      typeof (obj.asset as Record<string, unknown>).id === "string" &&
      typeof obj.deduplicated === "boolean" &&
      typeof obj.reusedByUrl === "boolean",
  );
}

function extractWorkerFailureError(output: unknown): MediaCacheError {
  const rec =
    output && typeof output === "object"
      ? (output as Record<string, unknown>)
      : {};
  const rawCode = typeof rec.code === "string" ? rec.code : "FETCH_FAILED";
  const code: MediaCacheErrorCode = VALID_MEDIA_CACHE_ERROR_CODES.has(rawCode)
    ? (rawCode as MediaCacheErrorCode)
    : "FETCH_FAILED";
  const message =
    typeof rec.message === "string" && rec.message.trim().length > 0
      ? sanitizeWorkerErrorMessage(rec.message)
      : "Worker failed to cache remote video media.";
  const httpStatus =
    typeof rec.httpStatus === "number" &&
    Number.isInteger(rec.httpStatus) &&
    rec.httpStatus >= 400 &&
    rec.httpStatus <= 599
      ? rec.httpStatus
      : 502;
  return new MediaCacheError(code, message, httpStatus);
}

/**
 * Builds a `VideoMediaWorkerDelegate` that offloads `mediaKind === "video"`
 * caching & `ffprobe`/`ffmpeg` transcoding to the dedicated worker via
 * `pg-boss` (`QUEUE_MEDIA_CACHE`) and awaits the completed job output so the
 * default synchronous HTTP API contract is preserved without ever spawning
 * `ffmpeg`/`ffprobe` inside the 512 MiB HTTP API container (P0.4).
 */
export function createWorkerVideoMediaCacheDelegate(
  boss: MediaCacheBossClient,
  options: WorkerVideoMediaCacheDelegateOptions = {},
): VideoMediaWorkerDelegate {
  const timeoutMs = Math.max(100, options.timeoutMs ?? 120_000);
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 150);

  return async (input): Promise<CacheRemoteMediaResult> => {
    if (input.signal?.aborted) {
      throw new MediaCacheError(
        "ABORTED",
        "Media caching aborted by caller.",
        499,
      );
    }

    const jobId = await enqueueMediaCacheJob(boss, {
      workspaceId: input.workspaceId,
      sourceUrl: input.sourceUrl,
      mediaKind: "video",
      declaredWidth: input.declaredWidth,
      declaredHeight: input.declaredHeight,
      declaredDurationSec: input.declaredDurationSec,
    });

    const deadline = Date.now() + timeoutMs;

    while (true) {
      if (input.signal?.aborted) {
        throw new MediaCacheError(
          "ABORTED",
          "Media caching aborted by caller.",
          499,
        );
      }

      const job = await boss.getJobById<MediaCacheJobPayload>(
        QUEUE_MEDIA_CACHE,
        jobId,
        { includeArchive: true },
      );

      if (job) {
        if (job.state === "completed") {
          if (isCacheRemoteMediaResult(job.output)) {
            return job.output;
          }
          throw new MediaCacheError(
            "FETCH_FAILED",
            "Worker completed media.cache job with an unexpected output payload.",
            502,
          );
        }
        if (job.state === "failed" || job.state === "cancelled") {
          throw extractWorkerFailureError(job.output);
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new MediaCacheError(
          "MEDIA_CACHE_TIMEOUT",
          "Timed out waiting for worker to process video media.",
          504,
        );
      }

      await sleepAbortable(Math.min(pollIntervalMs, remaining), input.signal);
    }
  };
}
