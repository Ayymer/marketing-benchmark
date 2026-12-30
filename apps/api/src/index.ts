import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { assertPgIdentifier, createAppDb, createPgPool } from "@perca/core/db";
import type pg from "pg";
import type PgBoss from "pg-boss";
import { createApp } from "./app.js";
import { RunEventsHub, resolveRunEventsChannel } from "./sse/hub.js";
import {
  createApiProducerBoss,
  DEFAULT_API_PRODUCER_BOSS_POOL_MAX,
  ensureWorkerQueues,
  sanitizeWorkerErrorMessage,
} from "./worker/queues.js";

export interface ApiServerRuntime {
  readonly server: ReturnType<typeof serve>;
  readonly pool: pg.Pool;
  readonly boss: PgBoss;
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

/**
 * Boots the Perca API runtime respecting the Rev 2.1 §1.2 Postgres connection
 * pool budget:
 * - Drizzle `pg.Pool` (`max: 10`)
 * - Producer-only `pg-boss` (`max: 2, supervise: false, schedule: false`)
 * - Dedicated `RunEventsHub` (`1` session-preserving `pg.Client` `LISTEN`)
 */
export async function startApiServer(
  options: StartApiServerOptions = {},
): Promise<ApiServerRuntime> {
  const port = options.port ?? Number(process.env.PORT ?? 3001);
  const hostname = options.hostname ?? process.env.HOST ?? "127.0.0.1";
  const databaseUrl =
    options.databaseUrl ??
    (process.env.DATABASE_URL?.trim() ||
      "postgres://perca:perca_dev_password@127.0.0.1:5432/perca_dev");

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

  const pool = createPgPool({
    connectionString: databaseUrl,
    max: 10,
    application_name: "perca_api",
  });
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
    throw err;
  }

  const app = createApp({
    db,
    pool,
    databaseUrl,
    boss,
    pgBossSchema,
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

    shutdownPromise = (async () => {
      console.log(`[perca-api] received ${signal}, starting graceful shutdown`);

      // 1. Stop accepting new HTTP connections.
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });

      // 2. Close RunEventsHub first so all open SSE streams terminate cleanly
      // and release their in-flight HTTP connections.
      await runEventsHub.close().catch((err) => {
        console.error(
          `[perca-api] RunEventsHub close error: ${sanitizeWorkerErrorMessage(err)}`,
        );
      });

      if (
        "closeIdleConnections" in server &&
        typeof server.closeIdleConnections === "function"
      ) {
        server.closeIdleConnections();
      }

      await Promise.race([
        serverClosed,
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, shutdownTimeoutMs);
          timer.unref?.();
        }),
      ]);

      // 3. Stop producer-only pg-boss instance.
      boss.off("error", onBossError);
      await boss.stop({ graceful: true, close: true }).catch((err) => {
        console.error(
          `[perca-api] pg-boss stop error: ${sanitizeWorkerErrorMessage(err)}`,
        );
      });

      // 4. Close Drizzle pg.Pool.
      await pool.end().catch((err) => {
        console.error(
          `[perca-api] Postgres pool end error: ${sanitizeWorkerErrorMessage(err)}`,
        );
      });
    })();

    return shutdownPromise;
  };

  return {
    server,
    pool,
    boss,
    runEventsHub,
    runEventsChannel,
    shutdown,
  };
}

function isDirectExecution(): boolean {
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  try {
    return (
      path.resolve(entryArg) === path.resolve(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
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
