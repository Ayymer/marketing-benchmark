import {
  createPgClient,
  PERCA_MIGRATIONS_DIR,
  type QueryableClient,
  SHARED_EXTENSIONS_SCHEMA,
} from "@perca/core/db";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { resolveDatabaseUrl } from "../runtime/database-url.js";
import { isDirectExecution } from "../runtime/entrypoint.js";
import { sanitizeWorkerErrorMessage } from "../worker/queues.js";

const MIGRATE_ADVISORY_LOCK_KEY = "perca_db_migrate_v2";
const REQUIRED_EXTENSIONS = ["pg_trgm", "unaccent"] as const;

export interface RunDatabaseMigrationsOptions {
  databaseUrl?: string;
  migrationsFolder?: string;
  migrationsSchema?: string;
  migrationsTable?: string;
  searchPath?: readonly string[];
}

export interface RunDatabaseMigrationsResult {
  ok: true;
  migrationsFolder: string;
  extensionsEnsured: boolean;
}

/**
 * Ensures the shared `extensions` schema and `pg_trgm` / `unaccent` extensions
 * exist. When both extensions are already installed in `extensions`, this
 * returns without issuing DDL so least-privilege database roles succeed cleanly.
 */
export async function ensureRequiredExtensions(
  client: QueryableClient,
): Promise<boolean> {
  const existing = await client.query<{ extname: string }>(
    `SELECT e.extname
     FROM pg_extension e
     JOIN pg_namespace n ON n.oid = e.extnamespace
     WHERE n.nspname = $1
       AND e.extname = ANY($2::text[])`,
    [SHARED_EXTENSIONS_SCHEMA, [...REQUIRED_EXTENSIONS]],
  );
  const installed = new Set(existing.rows.map((row) => row.extname));
  if (REQUIRED_EXTENSIONS.every((name) => installed.has(name))) {
    return false;
  }

  await client.query(
    `CREATE SCHEMA IF NOT EXISTS "${SHARED_EXTENSIONS_SCHEMA}"`,
  );
  await client.query(
    `CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA "${SHARED_EXTENSIONS_SCHEMA}"`,
  );
  await client.query(
    `CREATE EXTENSION IF NOT EXISTS unaccent SCHEMA "${SHARED_EXTENSIONS_SCHEMA}"`,
  );
  return true;
}

/**
 * Idempotently runs `@perca/core`'s Drizzle Postgres migrations under a
 * session-level Postgres advisory lock so concurrent container bootups never
 * race on DDL or extension setup.
 */
export async function runDatabaseMigrations(
  options: RunDatabaseMigrationsOptions = {},
): Promise<RunDatabaseMigrationsResult> {
  const databaseUrl = resolveDatabaseUrl({ override: options.databaseUrl });
  const migrationsFolder =
    options.migrationsFolder?.trim() ||
    process.env.PERCA_MIGRATIONS_DIR?.trim() ||
    PERCA_MIGRATIONS_DIR;

  const client = createPgClient({
    connectionString: databaseUrl,
    searchPath: options.searchPath,
    application_name: "perca_db_migrate",
  });

  await client.connect();
  let lockAcquired = false;
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [
      MIGRATE_ADVISORY_LOCK_KEY,
    ]);
    lockAcquired = true;

    const extensionsEnsured = await ensureRequiredExtensions(client);

    const db = drizzle(client);
    await migrate(db, {
      migrationsFolder,
      ...(options.migrationsSchema
        ? { migrationsSchema: options.migrationsSchema }
        : {}),
      ...(options.migrationsTable
        ? { migrationsTable: options.migrationsTable }
        : {}),
    });

    return {
      ok: true,
      migrationsFolder,
      extensionsEnsured,
    };
  } finally {
    if (lockAcquired) {
      await client
        .query("SELECT pg_advisory_unlock(hashtext($1))", [
          MIGRATE_ADVISORY_LOCK_KEY,
        ])
        .catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}

async function runCli(): Promise<void> {
  const result = await runDatabaseMigrations();
  console.log(JSON.stringify(result));
}

if (isDirectExecution(import.meta.url)) {
  runCli().catch((error: unknown) => {
    console.error(
      `[perca-migrate] failed: ${sanitizeWorkerErrorMessage(error)}`,
    );
    process.exitCode = 1;
  });
}
