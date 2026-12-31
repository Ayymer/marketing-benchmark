import { serve } from "@hono/node-server";
import { assertPgIdentifier, createAppDb, createPgPool } from "@perca/core/db";
import type { StorageProvider } from "@perca/core/storage";
import type pg from "pg";
import type PgBoss from "pg-boss";
import { createApp } from "./app.js";
import { resolveDefaultStaticDir } from "./http/static-spa.js";
import { resolveDatabaseUrl } from "./runtime/database-url.js";
import { isDirectExecution } from "./runtime/entrypoint.js";
import { resolveRuntimeStorage } from "./runtime/storage.js";
import { RunEventsHub, resolveRunEventsChannel } from "./sse/hub.js";
import {
  createApiProducerBoss,
  createWorkerVideoMediaCacheDelegate,
  DEFAULT_API_PRODUCER_BOSS_POOL_MAX,
  ensureWorkerQueues,
  sanitizeWorkerErrorMessage,
} from "./worker/queues.js";

export interface ApiServerRuntime {
  readonly server: ReturnType<typeof serve>;
  readonly pool: pg.Pool;
  readonly boss: PgBoss;
  readonly storage: StorageProvider;
  readonly staticDir: string | undefined;
  readonly runEventsHub: RunEventsHub;
  readonly runEventsChannel: string;
  shutdown(signal?: string): Promise<void>;
}

export interface StartApiServerOptions {
  port?: number;
  hostname?: string;
  databaseUrl?: string;
  pgBossSchema?: string;
  runEventsChannel?: string;
  appBaseUrl?: string;
  mcpAllowedOrigins?: string[];
  shutdownTimeoutMs?: number;
  storage?: StorageProvider;
  staticDir?: string;
}

export interface CloseableHttpServer {
  close(callback?: (err?: Error) => void): unknown;
  closeIdleConnections?: () => void;
  closeAllConnections?: () => void;
}

export interface ApiRuntimeShutdownDeps {
  server: CloseableHttpServer;
  runEventsHub: Pick<RunEventsHub, "close">;
  boss: Pick<PgBoss, "off" | "stop">;
  pool: Pick<pg.Pool, "end">;
  onBossError?: (err: Error) => void;
  shutdownTimeoutMs: number;
  teardownTimeoutMs?: number;
  signal?: string;
}

function parseOriginListEnv(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const parsed = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : undefined;
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

async function awaitBounded(
  task: Promise<unknown>,
  timeoutMs: number,
  label: string,
): Promise<boolean> {
  const boundedMs = Math.max(1, timeoutMs);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    task.catch((err) => {
      console.error(
        `[perca-api] ${label} error: ${sanitizeWorkerErrorMessage(err)}`,
      );
    }),
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, boundedMs);
      timer.unref?.();
    }),
  ]);
  if (timer !== null) {
    clearTimeout(timer);
  }
  if (timedOut) {
    console.warn(`[perca-api] ${label} timed out after ${boundedMs}ms`);
  }
  return !timedOut;
}

/**
 * Gracefully drains an HTTP server up to `shutdownTimeoutMs`:
 * closes idle keep-alive sockets immediately, waits for in-flight requests to
 * finish, and forcefully terminates remaining sockets with
 * `server.closeAllConnections()` if `shutdownTimeoutMs` expires.
 */
export async function drainHttpServer(
  server: CloseableHttpServer,
  serverClosed: Promise<void>,
  shutdownTimeoutMs: number,
): Promise<{ timedOut: boolean }> {
  if (typeof server.closeIdleConnections === "function") {
    server.closeIdleConnections();
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    serverClosed,
    new Promise<void>((resolve) => {
      timer = setTimeout(
        () => {
          timedOut = true;
          resolve();
        },
        Math.max(0, shutdownTimeoutMs),
      );
      timer.unref?.();
    }),
  ]);
  if (timer !== null) {
    clearTimeout(timer);
  }

  if (timedOut && typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
    await Promise.race([
      serverClosed,
      new Promise<void>((resolve) => {
        const settleTimer = setTimeout(resolve, 250);
        settleTimer.unref?.();
      }),
    ]);
  }

  return { timedOut };
}

/**
 * Executes bounded graceful shutdown starting the deadline immediately when
 * `server.close()` is issued (P1-Sec.6):
 * - Triggers `runEventsHub.close()` without blocking the HTTP drain deadline
 *   (its synchronous subscriber teardown closes open SSE streams immediately,
 *   while a stalled Postgres `UNLISTEN` can never delay `closeAllConnections()`).
 * - Bounds `runEventsHub.close()`, `boss.stop()`, and `pool.end()` so shutdown
 *   always completes inside the container grace period.
 */
export async function shutdownApiRuntime(
  deps: ApiRuntimeShutdownDeps,
): Promise<{ httpTimedOut: boolean }> {
  const signal = deps.signal ?? "SHUTDOWN";
  console.log(`[perca-api] received ${signal}, starting graceful shutdown`);

  // 1. Stop accepting new HTTP connections and anchor the shutdown deadline NOW.
  const deadline = Date.now() + Math.max(0, deps.shutdownTimeoutMs);
  const serverClosed = new Promise<void>((resolve) => {
    deps.server.close(() => resolve());
  });

  // 2. Initiate RunEventsHub teardown immediately (synchronously closes SSE
  // subscribers so open streams release), WITHOUT awaiting UNLISTEN before
  // starting the HTTP drain timer!
  const hubCloseTask = Promise.resolve()
    .then(() => deps.runEventsHub.close())
    .catch((err) => {
      console.error(
        `[perca-api] RunEventsHub close error: ${sanitizeWorkerErrorMessage(err)}`,
      );
    });

  const drainResult = await drainHttpServer(
    deps.server,
    serverClosed,
    Math.max(0, deadline - Date.now()),
  );

  // 3. Bound listener, pg-boss, and Postgres pool teardown cleanly within a
  // short teardown budget so a hung Postgres socket never stalls process exit.
  const teardownBudgetMs = Math.max(
    50,
    deps.teardownTimeoutMs ??
      Math.min(2_500, Math.max(250, deps.shutdownTimeoutMs)),
  );
  const teardownDeadline = Date.now() + teardownBudgetMs;
  const remainingTeardown = () => Math.max(10, teardownDeadline - Date.now());

  await awaitBounded(
    hubCloseTask,
    Math.min(remainingTeardown(), Math.ceil(teardownBudgetMs / 2)),
    "RunEventsHub close",
  );

  if (deps.onBossError) {
    deps.boss.off("error", deps.onBossError);
  }
  await awaitBounded(
    Promise.resolve().then(() =>
      deps.boss.stop({
        graceful: true,
        close: true,
        timeout: remainingTeardown(),
      }),
    ),
    remainingTeardown(),
    "pg-boss stop",
  );

  await awaitBounded(
    Promise.resolve().then(() => deps.pool.end()),
    remainingTeardown(),
    "Postgres pool end",
  );

  return { httpTimedOut: drainResult.timedOut };
}

/**
 * Boots the Perca API runtime respecting the Rev 2.1 §1.2 Postgres connection
 * pool budget:
 * - Drizzle `pg.Pool` (`max: 10`)
 * - Producer-only `pg-boss` (`max: 2, supervise: false, schedule: false`)
 * - Dedicated `RunEventsHub` (`1` session-preserving `pg.Client` `LISTEN`)
 *
 * Also enforces section 1.2 container isolation: all video media downloads and
 * `ffprobe`/`ffmpeg` transcodes are strictly offloaded to the dedicated worker
 * container via `media.cache` (`pg-boss`), never spawned inside this 512 MiB
 * HTTP process (P0.4).
 */
export async function startApiServer(
  options: StartApiServerOptions = {},
): Promise<ApiServerRuntime> {
  const port = options.port ?? Number(process.env.PORT ?? 3001);
  const hostname = options.hostname ?? process.env.HOST ?? "127.0.0.1";
  const databaseUrl = resolveDatabaseUrl({ override: options.databaseUrl });

  const rawPgBossSchema =
    options.pgBossSchema ?? process.env.PG_BOSS_SCHEMA?.trim();
  const pgBossSchema = rawPgBossSchema
    ? assertPgIdentifier(rawPgBossSchema, "pg-boss schema")
    : undefined;

  const runEventsChannel = resolveRunEventsChannel(
    options.runEventsChannel ?? process.env.RUN_EVENTS_CHANNEL,
  );
  const appBaseUrl =
    options.appBaseUrl ??
    (process.env.APP_URL?.trim() ||
      process.env.BETTER_AUTH_URL?.trim() ||
      `http://${hostname}:${port}`);
  const mcpAllowedOrigins =
    options.mcpAllowedOrigins ??
    parseOriginListEnv(process.env.MCP_ALLOWED_ORIGINS);
  const shutdownTimeoutMs =
    options.shutdownTimeoutMs ??
    parsePositiveIntEnv("API_SHUTDOWN_TIMEOUT_MS", 10_000);
  const storage = options.storage ?? resolveRuntimeStorage();
  const staticDir = resolveDefaultStaticDir(options.staticDir);

  const pool = createPgPool({
    connectionString: databaseUrl,
    max: 10,
    application_name: "perca_api",
  });
  // P1-Sec.5: Attach a sanitized pool-level error handler so idle client
  // disconnects (e.g. during Postgres restarts) never crash the API process.
  const onPoolError = (err: Error) => {
    console.error(
      `[perca-api] Postgres pool idle client error: ${sanitizeWorkerErrorMessage(err)}`,
    );
  };
  pool.on("error", onPoolError);
  const db = createAppDb(pool);

  const boss = createApiProducerBoss({
    connectionString: databaseUrl,
    schema: pgBossSchema,
    max: DEFAULT_API_PRODUCER_BOSS_POOL_MAX,
  });
  const onBossError = (err: Error) => {
    console.error(
      `[perca-api] pg-boss producer error: ${sanitizeWorkerErrorMessage(err)}`,
    );
  };
  boss.on("error", onBossError);

  const runEventsHub = new RunEventsHub({
    connectionString: databaseUrl,
    channel: runEventsChannel,
    onError: (err) => {
      console.error(
        `[perca-api] RunEventsHub error: ${sanitizeWorkerErrorMessage(err)}`,
      );
    },
  });

  try {
    await boss.start();
    await ensureWorkerQueues(boss);
    await runEventsHub.ensureListening();
  } catch (err) {
    await runEventsHub.close().catch(() => undefined);
    boss.off("error", onBossError);
    await boss.stop({ graceful: false, close: true }).catch(() => undefined);
    await pool.end().catch(() => undefined);
    pool.off("error", onPoolError);
    throw err;
  }

  // P0.4: Offload all video processing to the dedicated worker container so
  // this 512 MiB HTTP container never spawns ffprobe/ffmpeg in-process.
  const cacheVideoViaWorker = createWorkerVideoMediaCacheDelegate(boss);

  const app = createApp({
    db,
    pool,
    databaseUrl,
    boss,
    pgBossSchema,
    storage,
    mediaCache: {
      storage,
      disallowInProcessVideo: true,
      cacheVideoViaWorker,
    },
    staticDir,
    runEventsHub,
    runEventsChannel,
    appBaseUrl,
    mcpAllowedOrigins,
  });

  const server = serve(
    {
      fetch: app.fetch,
      port,
      hostname,
      // P0.1: Disable @hono/node-server's lightweight global Response override
      // so native Node Response headers are always preserved cleanly.
      overrideGlobalObjects: false,
    },
    (info) => {
      console.log(
        `[perca-api] listening on http://${info.address}:${info.port}`,
      );
    },
  );

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (signal = "SHUTDOWN"): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shutdownPromise = shutdownApiRuntime({
      server: server as unknown as CloseableHttpServer,
      runEventsHub,
      boss,
      pool,
      onBossError,
      shutdownTimeoutMs,
      signal,
    }).then(() => undefined);

    return shutdownPromise;
  };

  return {
    server,
    pool,
    boss,
    storage,
    staticDir,
    runEventsHub,
    runEventsChannel,
    shutdown,
  };
}

if (isDirectExecution(import.meta.url)) {
  let activeRuntime: ApiServerRuntime | null = null;
  let signalHandled = false;

  const handleSignal = (signal: NodeJS.Signals) => {
    if (signalHandled) return;
    signalHandled = true;
    const stopTask = activeRuntime
      ? activeRuntime.shutdown(signal)
      : Promise.resolve();
    void stopTask
      .then(() => {
        console.log("[perca-api] graceful shutdown complete");
        process.exit(0);
      })
      .catch((err) => {
        console.error(
          `[perca-api] shutdown failed: ${sanitizeWorkerErrorMessage(err)}`,
        );
        process.exit(1);
      });
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  void startApiServer()
    .then((runtime) => {
      activeRuntime = runtime;
    })
    .catch((err) => {
      console.error(
        `[perca-api] fatal startup error: ${sanitizeWorkerErrorMessage(err)}`,
      );
      process.exit(1);
    });
}
