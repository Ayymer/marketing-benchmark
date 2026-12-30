import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLocalStorageProvider,
  createS3StorageConfigFromEnv,
  createS3StorageProvider,
  type StorageProvider,
} from "@perca/core/storage";
import {
  DEFAULT_WORKER_BOSS_POOL_MAX,
  DEFAULT_WORKER_DB_POOL_MAX,
  sanitizeWorkerErrorMessage,
} from "./queues.js";
import {
  createWorkerRuntime,
  type WorkerRuntime,
  type WorkerRuntimeOptions,
} from "./runtime.js";

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function resolveWorkerStorage(): StorageProvider {
  const hasS3Bucket = Boolean(process.env.S3_BUCKET?.trim());
  if (hasS3Bucket) {
    const config = createS3StorageConfigFromEnv(process.env);
    return createS3StorageProvider(config);
  }
  const rootDir =
    process.env.PERCA_STORAGE_DIR?.trim() ||
    path.resolve(process.cwd(), "data/storage");
  return createLocalStorageProvider({ rootDir });
}

export async function startWorkerProcess(
  overrides: Partial<WorkerRuntimeOptions> = {},
): Promise<WorkerRuntime> {
  const connectionString =
    overrides.connectionString ??
    (process.env.DATABASE_URL?.trim() ||
      "postgres://perca:perca_dev_password@127.0.0.1:5432/perca_dev");

  const dbPoolMax =
    overrides.dbPoolMax ??
    parsePositiveIntEnv("WORKER_DB_POOL_MAX", DEFAULT_WORKER_DB_POOL_MAX);
  const bossPoolMax =
    overrides.bossPoolMax ??
    parsePositiveIntEnv("WORKER_BOSS_POOL_MAX", DEFAULT_WORKER_BOSS_POOL_MAX);
  const shutdownTimeoutMs =
    overrides.shutdownTimeoutMs ??
    parsePositiveIntEnv("WORKER_SHUTDOWN_TIMEOUT_MS", 30_000);

  const storage = overrides.storage ?? resolveWorkerStorage();

  const runtime = createWorkerRuntime({
    connectionString,
    dbPoolMax,
    bossPoolMax,
    shutdownTimeoutMs,
    notifyChannel: overrides.notifyChannel ?? process.env.RUN_EVENTS_CHANNEL,
    storage,
    ...overrides,
  });

  await runtime.start();
  return runtime;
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
  let activeRuntime: WorkerRuntime | null = null;
  let signalHandled = false;

  const handleSignal = (sig: NodeJS.Signals) => {
    if (signalHandled) return;
    signalHandled = true;
    console.log(`[perca-worker] received ${sig}, draining active jobs`);
    const stopTask = activeRuntime ? activeRuntime.stop() : Promise.resolve();
    void stopTask
      .then(() => {
        console.log("[perca-worker] graceful shutdown complete");
        process.exit(0);
      })
      .catch((err) => {
        console.error(
          `[perca-worker] shutdown failed: ${sanitizeWorkerErrorMessage(err)}`,
        );
        process.exit(1);
      });
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));

  void startWorkerProcess()
    .then((runtime) => {
      activeRuntime = runtime;
    })
    .catch((err) => {
      console.error(
        `[perca-worker] fatal startup error: ${sanitizeWorkerErrorMessage(err)}`,
      );
      process.exit(1);
    });
}

export * from "./handlers/layer1-run.js";
export * from "./handlers/media-cache.js";
export * from "./handlers/reconcile-stale.js";
export * from "./handlers/tarifs-sync-datagouv.js";
export * from "./handlers/tarifs-watch-pdf.js";
export * from "./handlers/treg-paid.js";
export * from "./queues.js";
export * from "./runtime.js";
