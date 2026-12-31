import {
  type CollectorSafeFetchFn,
  type ConnectorAdapter,
  type DnsResolverDeps,
  resolveRunEventsChannel,
  type SafeFetchPort,
} from "@perca/core";
import {
  type AppDb,
  assertPgIdentifier,
  createAppDb,
  createPgPool,
} from "@perca/core/db";
import { AsyncSemaphore, type MediaCacheRuntimeDeps } from "@perca/core/media";
import type { SafeFetchOptions } from "@perca/core/net";
import type {
  PaidExecutionHooks,
  TregPaidJobPayload,
  TregPaidTransport,
  TregPriceFetcher,
} from "@perca/core/paid";
import type { StorageProvider } from "@perca/core/storage";
import type { VaultKeyProviderOptions } from "@perca/core/vault";
import type pg from "pg";
import PgBoss from "pg-boss";
import { createLayer1RunHandler } from "./handlers/layer1-run.js";
import { createMediaCacheHandler } from "./handlers/media-cache.js";
import { createReconcileStaleHandler } from "./handlers/reconcile-stale.js";
import { createTarifsSyncDatagouvHandler } from "./handlers/tarifs-sync-datagouv.js";
import { createTarifsWatchPdfHandler } from "./handlers/tarifs-watch-pdf.js";
import { createTregPaidHandler } from "./handlers/treg-paid.js";
import {
  ALL_WORKER_QUEUE_SPECS,
  DEFAULT_WORKER_BOSS_POOL_MAX,
  DEFAULT_WORKER_DB_POOL_MAX,
  type EnsureWorkerQueuesOptions,
  ensureWorkerQueues,
  type Layer1RunJobPayload,
  type MediaCacheJobPayload,
  QUEUE_LAYER1_RUN,
  QUEUE_MEDIA_CACHE,
  QUEUE_RUNS_RECONCILE_STALE,
  QUEUE_TARIFS_SYNC_DATAGOUV,
  QUEUE_TARIFS_WATCH_PDF,
  QUEUE_TREG_EXECUTE_PAID,
  RECONCILE_STALE_CRON,
  type ReconcileStaleJobPayload,
  sanitizeWorkerError,
  sanitizeWorkerErrorMessage,
  type TarifSyncDatagouvJobPayload,
  type TarifWatchPdfJobPayload,
  WORKER_QUEUE_SPECS,
  type WorkerQueueName,
} from "./queues.js";

export class WorkerJobTimeoutError extends Error {
  public readonly code = "JOB_TIMEOUT" as const;
  public readonly queueName: WorkerQueueName;
  public readonly jobId: string;
  public readonly timeoutMs: number;

  constructor(queueName: WorkerQueueName, jobId: string, timeoutMs: number) {
    super(
      `Worker job ${queueName} (${jobId}) timed out after ${timeoutMs}ms (AbortSignal triggered).`,
    );
    this.name = "AbortError";
    this.queueName = queueName;
    this.jobId = jobId;
    this.timeoutMs = timeoutMs;
  }
}

export class WorkerShutdownAbortError extends Error {
  public readonly code = "WORKER_SHUTDOWN_ABORT" as const;

  constructor(
    message = "Worker shutdown drain timeout exceeded; job aborted.",
  ) {
    super(message);
    this.name = "AbortError";
  }
}

export interface WorkerRuntimeLogger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, meta?: Record<string, unknown>) => void;
}

const defaultLogger: WorkerRuntimeLogger = {
  info(msg, meta) {
    if (meta) {
      console.log(`[perca-worker] ${msg}`, meta);
    } else {
      console.log(`[perca-worker] ${msg}`);
    }
  },
  warn(msg, meta) {
    if (meta) {
      console.warn(`[perca-worker] ${msg}`, meta);
    } else {
      console.warn(`[perca-worker] ${msg}`);
    }
  },
  error(msg, meta) {
    if (meta) {
      console.error(`[perca-worker] ${msg}`, meta);
    } else {
      console.error(`[perca-worker] ${msg}`);
    }
  },
};

export interface WorkerRuntimeOptions {
  connectionString?: string;
  /** Optional Postgres `search_path` for isolated test schemas. */
  searchPath?: readonly string[];
  /** Optional `pg-boss` schema (validated via `assertPgIdentifier`). */
  pgBossSchema?: string;
  /** Worker Drizzle `pg.Pool` max connections. Defaults to `8` (Rev 2.1 §1.2). */
  dbPoolMax?: number;
  /** Worker `PgBoss` internal pool max connections. Defaults to `6` (Rev 2.1 §1.2). */
  bossPoolMax?: number;
  /** Optional externally managed `pg.Pool` (will NOT be ended on `stop()`). */
  pool?: pg.Pool;
  /** Optional externally managed `PgBoss` instance (will NOT be closed on `stop()`). */
  boss?: PgBoss;
  /** Set true when an externally managed `boss` is already started. */
  bossAlreadyStarted?: boolean;
  /** Extra `PgBoss` constructor options (e.g. `pollingIntervalSeconds`, `monitorStateIntervalSeconds`). */
  bossOptions?: Omit<
    PgBoss.ConstructorOptions,
    "connectionString" | "schema" | "max"
  >;
  /** Explicit `WorkOptions.pollingIntervalSeconds` override (useful for fast tests). */
  pollingIntervalSeconds?: number;
  /** Optional Postgres `NOTIFY` channel for compact run events. */
  notifyChannel?: string;
  /** Optional queue creation overrides (e.g. `retryDelaySeconds` for fast tests). */
  queueOverrides?: EnsureWorkerQueuesOptions;
  /**
   * Optional per-job `AbortSignal` timeout override in milliseconds for fast
   * deterministic timeout tests. Defaults to `(expireInSeconds - 10) * 1000`.
   */
  handlerTimeoutMs?: number | Partial<Record<WorkerQueueName, number>>;
  /** Graceful shutdown drain timeout in milliseconds. Defaults to `30_000`. */
  shutdownTimeoutMs?: number;
  /** Register the every-5-minutes cron schedule for `runs.reconcile-stale`. Defaults to `true`. */
  enableSchedule?: boolean;
  /** Storage provider used for `media.cache` when `mediaCache` is not supplied directly. */
  storage?: StorageProvider;
  /** Explicit `MediaCacheRuntimeDeps` for `media.cache`. */
  mediaCache?: MediaCacheRuntimeDeps;
  /** Injectable `safeFetch` for Layer 1 collectors and tarifs handlers. */
  safeFetch?: SafeFetchPort & CollectorSafeFetchFn;
  /** Extra `SafeFetchOptions` forwarded to Layer 1 collectors and Treg executor. */
  fetchOptions?: SafeFetchOptions;
  /** Injectable DNS resolver for offline Layer 1 `comms_martech` tests. */
  dnsResolver?: DnsResolverDeps;
  /** Optional custom Layer 1 adapter list (for deterministic tests). */
  layer1Adapters?: readonly ConnectorAdapter<unknown>[];
  /** Bounded inner concurrency per Layer 1 run. Defaults to `3`. */
  layer1Concurrency?: number;
  /** Optional task-completion hook for Layer 1 tests. */
  onLayer1TaskComplete?: (info: {
    brandId: string;
    capability: string;
    completedTasks: number;
    totalTasks: number;
  }) => void | Promise<void>;
  /** Injectable Treg paid transport, pricing, vault, hooks, and clock overrides. */
  tregTransport?: TregPaidTransport;
  priceFetcher?: TregPriceFetcher;
  vaultOptions?: VaultKeyProviderOptions;
  verifyRuntimePrice?: boolean;
  paidLeaseMs?: number;
  paidCacheTtlMs?: number;
  paidHttpTimeoutMs?: number;
  paidHooks?: PaidExecutionHooks;
  staleLayer1ThresholdMs?: number;
  orphanPaidRunGraceMs?: number;
  now?: () => Date;
  logger?: WorkerRuntimeLogger;
}

export interface WorkerStopOptions {
  graceful?: boolean;
  timeoutMs?: number;
}

export interface WorkerRuntime {
  readonly pool: pg.Pool;
  readonly db: AppDb;
  readonly boss: PgBoss;
  readonly dbPoolMax: number;
  readonly bossPoolMax: number;
  readonly registeredWorkerIds: Readonly<Record<WorkerQueueName, string[]>>;
  readonly isRunning: boolean;
  readonly isStopping: boolean;
  readonly activeJobCount: number;
  start(): Promise<void>;
  stop(options?: WorkerStopOptions): Promise<void>;
}

export function resolveJobTimeoutMs(
  queueName: WorkerQueueName,
  jobExpireInSeconds: number | string | null | undefined,
  override: WorkerRuntimeOptions["handlerTimeoutMs"],
): number {
  if (
    typeof override === "number" &&
    Number.isFinite(override) &&
    override > 0
  ) {
    return Math.max(10, Math.trunc(override));
  }
  if (override && typeof override === "object") {
    const queueOverride = override[queueName];
    if (
      typeof queueOverride === "number" &&
      Number.isFinite(queueOverride) &&
      queueOverride > 0
    ) {
      return Math.max(10, Math.trunc(queueOverride));
    }
  }
  const specExpire = WORKER_QUEUE_SPECS[queueName].expireInSeconds;
  const parsedJobExpire = Number(jobExpireInSeconds);
  const effectiveExpire =
    jobExpireInSeconds !== undefined &&
    jobExpireInSeconds !== null &&
    Number.isFinite(parsedJobExpire) &&
    parsedJobExpire > 0
      ? Math.min(parsedJobExpire, specExpire)
      : specExpire;
  return Math.max(1_000, Math.trunc((effectiveExpire - 10) * 1_000));
}

/**
 * Creates a self-contained `pg-boss@10.4.2` worker runtime implementing:
 * - Rev 2.1 §1.2 pool budget (`dbPoolMax: 8`, `bossPoolMax: 6`)
 * - Exact `pg-boss@10.4.2` explicit worker registration (`batchSize: 1`, zero `teamSize`/`localConcurrency`)
 * - Per-job `AbortController` timeout wrapper firing at `(expireInSeconds - 10) * 1000`
 * - Sanitized error reporting via `sanitizeAgentOutput` / `redactSecretValue`
 * - Idempotent graceful shutdown draining/aborting active handlers and closing pools
 */
export function createWorkerRuntime(
  options: WorkerRuntimeOptions,
): WorkerRuntime {
  const logger = options.logger ?? defaultLogger;
  const dbPoolMax = options.dbPoolMax ?? DEFAULT_WORKER_DB_POOL_MAX;
  const bossPoolMax = options.bossPoolMax ?? DEFAULT_WORKER_BOSS_POOL_MAX;
  const defaultShutdownTimeoutMs = options.shutdownTimeoutMs ?? 30_000;

  const pgBossSchema = options.pgBossSchema
    ? assertPgIdentifier(options.pgBossSchema, "pg-boss schema")
    : undefined;

  // Validate Postgres NOTIFY channel up front so invalid config fails fast
  // before opening pools or writing any DB rows.
  const notifyChannel = resolveRunEventsChannel(options.notifyChannel);

  const ownsPool = !options.pool;
  const pool =
    options.pool ??
    (() => {
      if (!options.connectionString) {
        throw new Error(
          "createWorkerRuntime requires either `pool` or `connectionString`.",
        );
      }
      return createPgPool({
        connectionString: options.connectionString,
        searchPath: options.searchPath,
        max: dbPoolMax,
        application_name: "perca_worker_db",
      });
    })();

  const db = createAppDb(pool);

  const ownsBoss = !options.boss;
  const boss =
    options.boss ??
    (() => {
      if (!options.connectionString) {
        throw new Error(
          "createWorkerRuntime requires either `boss` or `connectionString`.",
        );
      }
      return new PgBoss({
        connectionString: options.connectionString,
        ...(pgBossSchema ? { schema: pgBossSchema } : {}),
        max: bossPoolMax,
        application_name: "perca_worker_boss",
        ...(options.bossOptions ?? {}),
      });
    })();

  const onBossError = (err: Error) => {
    logger.error("pg-boss error", {
      message: sanitizeWorkerErrorMessage(err),
    });
  };
  boss.on("error", onBossError);

  const mediaSemaphore = new AsyncSemaphore(1);
  const resolvedMediaCache: MediaCacheRuntimeDeps | undefined =
    options.mediaCache ??
    (options.storage
      ? {
          storage: options.storage,
          safeFetch: options.safeFetch,
        }
      : undefined);

  const layer1Handler = createLayer1RunHandler({
    db,
    notifyChannel,
    safeFetch: options.safeFetch,
    fetchOptions: options.fetchOptions,
    dnsResolver: options.dnsResolver,
    adapters: options.layer1Adapters,
    concurrency: options.layer1Concurrency,
    onTaskComplete: options.onLayer1TaskComplete,
  });

  const tregPaidHandler = createTregPaidHandler({
    pool,
    boss,
    notifyChannel,
    transport: options.tregTransport,
    safeFetch: options.safeFetch,
    fetchOptions: options.fetchOptions,
    priceFetcher: options.priceFetcher,
    vaultOptions: options.vaultOptions,
    verifyRuntimePrice: options.verifyRuntimePrice,
    leaseMs: options.paidLeaseMs,
    cacheTtlMs: options.paidCacheTtlMs,
    httpTimeoutMs: options.paidHttpTimeoutMs,
    now: options.now,
    hooks: options.paidHooks,
  });

  const mediaCacheHandler = createMediaCacheHandler({
    db,
    mediaCache: resolvedMediaCache,
    semaphore: mediaSemaphore,
  });

  const tarifsWatchPdfHandler = createTarifsWatchPdfHandler({
    db,
    safeFetch: options.safeFetch,
  });

  const tarifsSyncDatagouvHandler = createTarifsSyncDatagouvHandler({
    db,
    safeFetch: options.safeFetch,
  });

  const reconcileStaleHandler = createReconcileStaleHandler({
    db,
    pool,
    boss,
    notifyChannel,
    staleLayer1ThresholdMs: options.staleLayer1ThresholdMs,
    orphanPaidRunGraceMs: options.orphanPaidRunGraceMs,
    now: options.now,
  });

  const registeredWorkerIds: Record<WorkerQueueName, string[]> = {
    [QUEUE_LAYER1_RUN]: [],
    [QUEUE_TREG_EXECUTE_PAID]: [],
    [QUEUE_MEDIA_CACHE]: [],
    [QUEUE_TARIFS_WATCH_PDF]: [],
    [QUEUE_TARIFS_SYNC_DATAGOUV]: [],
    [QUEUE_RUNS_RECONCILE_STALE]: [],
  };

  let running = false;
  let stopping = false;
  let startPromise: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;

  const shutdownAbortController = new AbortController();
  const activeJobPromises = new Set<Promise<unknown>>();

  /**
   * Wraps a single-job handler for `pg-boss@10.4.2` (`jobs: JobWithMetadata<T>[]`)
   * with:
   * - Per-job `AbortController` timeout firing at `(expireInSeconds - 10) * 1000`
   * - Shutdown drain-expiry abort propagation
   * - Strict error sanitization via `sanitizeAgentOutput` / `redactSecretValue`
   */
  function wrapBatchHandler<T>(
    queueName: WorkerQueueName,
    handler: (ctx: {
      job: PgBoss.JobWithMetadata<T>;
      signal: AbortSignal;
    }) => Promise<unknown>,
  ): PgBoss.WorkWithMetadataHandler<T> {
    return async (jobs: PgBoss.JobWithMetadata<T>[]) => {
      let lastResult: unknown;

      for (const job of jobs) {
        const timeoutMs = resolveJobTimeoutMs(
          queueName,
          job.expireInSeconds,
          options.handlerTimeoutMs,
        );
        const jobAbort = new AbortController();

        const onShutdownAbort = () => {
          jobAbort.abort(
            shutdownAbortController.signal.reason ??
              new WorkerShutdownAbortError(),
          );
        };
        if (shutdownAbortController.signal.aborted) {
          onShutdownAbort();
        } else {
          shutdownAbortController.signal.addEventListener(
            "abort",
            onShutdownAbort,
            { once: true },
          );
        }

        const timeoutTimer = setTimeout(() => {
          jobAbort.abort(
            new WorkerJobTimeoutError(queueName, job.id, timeoutMs),
          );
        }, timeoutMs);
        timeoutTimer.unref();

        const execution = (async () => {
          try {
            return await handler({ job, signal: jobAbort.signal });
          } catch (err) {
            const sanitized = sanitizeWorkerError(err);
            logger.warn(`Job failed on queue ${queueName}`, {
              jobId: job.id,
              message: sanitized.message,
              aborted: jobAbort.signal.aborted,
            });
            throw sanitized;
          } finally {
            clearTimeout(timeoutTimer);
            shutdownAbortController.signal.removeEventListener(
              "abort",
              onShutdownAbort,
            );
          }
        })();

        activeJobPromises.add(execution);
        try {
          lastResult = await execution;
        } finally {
          activeJobPromises.delete(execution);
        }
      }

      return lastResult;
    };
  }

  async function registerWorkersForQueue<T>(
    queueName: WorkerQueueName,
    workerCount: number,
    handler: (ctx: {
      job: PgBoss.JobWithMetadata<T>;
      signal: AbortSignal;
    }) => Promise<unknown>,
  ): Promise<void> {
    const workOptions: PgBoss.WorkOptions & { includeMetadata: true } = {
      batchSize: 1,
      includeMetadata: true,
      ...(options.pollingIntervalSeconds !== undefined
        ? { pollingIntervalSeconds: options.pollingIntervalSeconds }
        : {}),
    };

    for (let i = 0; i < workerCount; i += 1) {
      const workerId = await boss.work<T>(
        queueName,
        workOptions,
        wrapBatchHandler(queueName, handler),
      );
      registeredWorkerIds[queueName].push(workerId);
    }
  }

  async function start(): Promise<void> {
    if (running) return;
    if (startPromise) return startPromise;

    startPromise = (async () => {
      if (!options.bossAlreadyStarted) {
        await boss.start();
      }

      await ensureWorkerQueues(boss, options.queueOverrides);

      await registerWorkersForQueue<Layer1RunJobPayload>(
        QUEUE_LAYER1_RUN,
        WORKER_QUEUE_SPECS[QUEUE_LAYER1_RUN].workers,
        layer1Handler,
      );
      await registerWorkersForQueue<TregPaidJobPayload>(
        QUEUE_TREG_EXECUTE_PAID,
        WORKER_QUEUE_SPECS[QUEUE_TREG_EXECUTE_PAID].workers,
        tregPaidHandler,
      );
      await registerWorkersForQueue<MediaCacheJobPayload>(
        QUEUE_MEDIA_CACHE,
        WORKER_QUEUE_SPECS[QUEUE_MEDIA_CACHE].workers,
        mediaCacheHandler,
      );
      await registerWorkersForQueue<TarifWatchPdfJobPayload>(
        QUEUE_TARIFS_WATCH_PDF,
        WORKER_QUEUE_SPECS[QUEUE_TARIFS_WATCH_PDF].workers,
        tarifsWatchPdfHandler,
      );
      await registerWorkersForQueue<TarifSyncDatagouvJobPayload>(
        QUEUE_TARIFS_SYNC_DATAGOUV,
        WORKER_QUEUE_SPECS[QUEUE_TARIFS_SYNC_DATAGOUV].workers,
        tarifsSyncDatagouvHandler,
      );
      await registerWorkersForQueue<ReconcileStaleJobPayload>(
        QUEUE_RUNS_RECONCILE_STALE,
        WORKER_QUEUE_SPECS[QUEUE_RUNS_RECONCILE_STALE].workers,
        reconcileStaleHandler,
      );

      if (options.enableSchedule !== false) {
        await boss.schedule(
          QUEUE_RUNS_RECONCILE_STALE,
          RECONCILE_STALE_CRON,
          {},
          {
            retryLimit: 0,
            expireInSeconds:
              WORKER_QUEUE_SPECS[QUEUE_RUNS_RECONCILE_STALE].expireInSeconds,
          },
        );
      }

      running = true;
      logger.info("Worker runtime started", {
        queues: ALL_WORKER_QUEUE_SPECS.map((s) => `${s.name}x${s.workers}`),
        dbPoolMax,
        bossPoolMax,
      });
    })();

    try {
      await startPromise;
    } catch (err) {
      startPromise = null;
      throw sanitizeWorkerError(err);
    }
  }

  async function stop(stopOptions: WorkerStopOptions = {}): Promise<void> {
    if (stopPromise) return stopPromise;

    stopping = true;
    const graceful = stopOptions.graceful ?? true;
    const drainTimeoutMs = Math.max(
      50,
      Math.trunc(stopOptions.timeoutMs ?? defaultShutdownTimeoutMs),
    );

    stopPromise = (async () => {
      // Wait for an in-flight start if needed before tearing down
      if (startPromise && !running) {
        await startPromise.catch(() => undefined);
      }

      let drainTimer: ReturnType<typeof setTimeout> | undefined;

      if (!graceful) {
        shutdownAbortController.abort(
          new WorkerShutdownAbortError("Immediate worker shutdown requested."),
        );
      } else {
        drainTimer = setTimeout(() => {
          shutdownAbortController.abort(
            new WorkerShutdownAbortError(
              `Worker shutdown drain timeout exceeded (${drainTimeoutMs}ms); aborting active jobs.`,
            ),
          );
        }, drainTimeoutMs);
        drainTimer.unref();
      }

      try {
        if (ownsBoss) {
          await boss
            .stop({
              graceful,
              timeout: drainTimeoutMs,
              wait: true,
              close: true,
            })
            .catch((err) => {
              logger.warn("pg-boss stop reported error", {
                message: sanitizeWorkerErrorMessage(err),
              });
            });
        } else {
          // Stop only the workers we registered when boss lifecycle is externally owned
          const allIds = Object.values(registeredWorkerIds).flat();
          await Promise.allSettled(allIds.map((id) => boss.offWork({ id })));
        }

        // Wait for all tracked active jobs to finish or exit cleanly after abort
        if (activeJobPromises.size > 0) {
          await Promise.allSettled([...activeJobPromises]);
        }
      } finally {
        if (drainTimer !== undefined) {
          clearTimeout(drainTimer);
        }
        boss.off("error", onBossError);
        running = false;
        if (ownsPool) {
          await pool.end().catch(() => undefined);
        }
      }
    })();

    return stopPromise;
  }

  return {
    pool,
    db,
    boss,
    dbPoolMax,
    bossPoolMax,
    registeredWorkerIds,
    get isRunning() {
      return running;
    },
    get isStopping() {
      return stopping;
    },
    get activeJobCount() {
      return activeJobPromises.size;
    },
    start,
    stop,
  };
}
