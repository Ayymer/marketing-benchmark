import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type pg from "pg";
import PgBoss from "pg-boss";
import {
  assertPgIdentifier,
  createPgBossTxAdapter,
  createPgClient,
  createPgPool,
  type PgClientOptions,
  type PgPoolOptions,
  type QueryableClient,
  SHARED_EXTENSIONS_SCHEMA,
} from "../db/pool.js";

export const DEFAULT_TEST_DATABASE_URL =
  "postgres://perca:perca_dev_password@127.0.0.1:5432/perca_test";

export const DRIZZLE_MIGRATIONS_TABLE = "__drizzle_migrations" as const;

const ALLOWED_PG_PROTOCOLS = new Set(["postgres:", "postgresql:"]);
const ALLOWED_TEST_DB_NAME_RE = /^(?:perca_test|[a-z0-9_]+_test)$/i;
const GENERATED_TEST_SCHEMA_RE = /^test_[0-9a-f]{32}$/;
const GENERATED_PGBOSS_SCHEMA_RE = /^pgboss_[0-9a-f]{32}$/;
const CHANNEL_TOPIC_RE = /^[a-z][a-z0-9_]*$/;
const MAX_PG_CHANNEL_LENGTH = 63;

const SHARED_EXTENSIONS_ADVISORY_LOCK_KEY = "perca_m1a_shared_extensions_init";

class HarnessTeardownAbortError extends Error {
  constructor(suiteSchema: string) {
    super(
      `PgTestHarness for "${suiteSchema}" is tearing down or already torn down.`,
    );
    this.name = "HarnessTeardownAbortError";
  }
}

export function resolveTestDatabaseUrl(override?: string): string {
  return (
    override ??
    process.env.PERCA_TEST_DATABASE_URL ??
    process.env.DATABASE_URL ??
    DEFAULT_TEST_DATABASE_URL
  );
}

export function extractDatabaseName(connectionString: string): string {
  if (typeof connectionString !== "string") {
    throw new Error(
      "Invalid Postgres connection string provided to test harness.",
    );
  }

  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error(
      "Invalid Postgres connection string provided to test harness.",
    );
  }

  if (!ALLOWED_PG_PROTOCOLS.has(url.protocol)) {
    throw new Error(
      `Unsupported connection string protocol "${url.protocol}". Only postgres:// and postgresql:// are allowed.`,
    );
  }

  const segments = url.pathname.split("/");
  if (segments.length !== 2 || segments[0] !== "" || !segments[1]) {
    throw new Error(
      `Postgres connection string pathname "${url.pathname}" must contain a single non-empty database name segment.`,
    );
  }

  let dbName: string;
  try {
    dbName = decodeURIComponent(segments[1]).trim();
  } catch {
    throw new Error(
      "Postgres connection string contains an invalid percent-encoded database name.",
    );
  }

  if (!dbName || dbName.includes("/")) {
    throw new Error(
      "Postgres connection string must specify a single non-empty test database name.",
    );
  }

  return dbName;
}

export function assertSafeTestDatabaseName(dbName: string): void {
  if (typeof dbName !== "string" || !ALLOWED_TEST_DB_NAME_RE.test(dbName)) {
    throw new Error(
      `Refusing destructive test operation against non-test database "${String(dbName)}". Allowed test database names must be "perca_test" or match "*_test".`,
    );
  }
}

export function assertSafeTestDatabaseUrl(connectionString: string): string {
  const dbName = extractDatabaseName(connectionString);
  assertSafeTestDatabaseName(dbName);
  return dbName;
}

export function assertSafeDropSchemaName(schemaName: string): void {
  if (
    typeof schemaName !== "string" ||
    (!GENERATED_TEST_SCHEMA_RE.test(schemaName) &&
      !GENERATED_PGBOSS_SCHEMA_RE.test(schemaName))
  ) {
    throw new Error(
      `Refusing DROP SCHEMA CASCADE for non-generated schema "${String(schemaName)}". Only generated 32-hex "test_<hex>" and "pgboss_<hex>" schemas may be dropped.`,
    );
  }
}

async function queryCurrentDatabase(client: QueryableClient): Promise<string> {
  const dbResult = await client.query<{ db_name: string }>(
    "SELECT pg_catalog.current_database() AS db_name",
  );
  return dbResult.rows[0]?.db_name ?? "";
}

export async function dropIsolatedSchema(
  client: QueryableClient,
  schemaName: string,
  expectedDatabaseName?: string,
): Promise<void> {
  assertSafeDropSchemaName(schemaName);

  const currentDb = await queryCurrentDatabase(client);
  assertSafeTestDatabaseName(currentDb);
  if (
    expectedDatabaseName !== undefined &&
    currentDb !== expectedDatabaseName
  ) {
    throw new Error(
      `Refusing DROP SCHEMA CASCADE: live database "${currentDb}" does not match expected test database "${expectedDatabaseName}".`,
    );
  }

  await client.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
}

export async function ensureSharedExtensions(
  client: QueryableClient,
): Promise<void> {
  await client.query("SELECT pg_advisory_lock(hashtext($1))", [
    SHARED_EXTENSIONS_ADVISORY_LOCK_KEY,
  ]);
  try {
    await client.query(
      `CREATE SCHEMA IF NOT EXISTS "${SHARED_EXTENSIONS_SCHEMA}"`,
    );
    await client.query(
      `CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA "${SHARED_EXTENSIONS_SCHEMA}"`,
    );
    await client.query(
      `CREATE EXTENSION IF NOT EXISTS unaccent SCHEMA "${SHARED_EXTENSIONS_SCHEMA}"`,
    );
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [
      SHARED_EXTENSIONS_ADVISORY_LOCK_KEY,
    ]);
  }
}

export function generateSuiteHex(): string {
  return randomUUID().replace(/-/g, "");
}

export type DropSchemaFn = (
  client: QueryableClient,
  schemaName: string,
  expectedDatabaseName?: string,
) => Promise<void>;

export interface CreatePgTestHarnessOptions {
  connectionString?: string;
  poolMax?: number;
  /** Optional hook for failure-injection tests; defaults to `dropIsolatedSchema`. */
  dropSchema?: DropSchemaFn;
}

export interface DrizzleMigrationsConfig {
  readonly migrationsSchema: string;
  readonly migrationsTable: typeof DRIZZLE_MIGRATIONS_TABLE;
}

export interface ResetTablesOptions {
  tables?: readonly string[];
  clearPgBoss?: boolean;
}

export type PgTestBossOverrides = Omit<
  PgBoss.ConstructorOptions,
  "connectionString" | "schema" | "db"
>;

interface TrackedPgBossEntry {
  boss: PgBoss;
  pool: pg.Pool;
  stopped: boolean;
  poolClosed: boolean;
}

export interface PgTestHarness {
  readonly suiteHex: string;
  readonly suiteSchema: string;
  readonly pgBossSchema: string;
  readonly databaseName: string;
  readonly connectionString: string;
  readonly searchPath: readonly string[];
  readonly migrationsConfig: DrizzleMigrationsConfig;
  readonly pool: pg.Pool;
  channel(topic?: string): string;
  createPool(
    overrides?: Omit<PgPoolOptions, "connectionString" | "searchPath">,
  ): pg.Pool;
  createClient(
    overrides?: Omit<PgClientOptions, "connectionString" | "searchPath">,
  ): Promise<pg.Client>;
  createListenClient(
    overrides?: Omit<PgClientOptions, "connectionString" | "searchPath">,
  ): Promise<pg.Client>;
  runMigrations(migrationsFolder: string): Promise<void>;
  startPgBoss(overrides?: PgTestBossOverrides): Promise<PgBoss>;
  withTransaction<T>(
    fn: (client: pg.PoolClient, txAdapter: PgBoss.Db) => Promise<T>,
  ): Promise<T>;
  resetTables(
    optionsOrTables?: readonly string[] | ResetTablesOptions,
  ): Promise<void>;
  teardown(): Promise<void>;
}

export async function createPgTestHarness(
  options: CreatePgTestHarnessOptions = {},
): Promise<PgTestHarness> {
  const connectionString = resolveTestDatabaseUrl(options.connectionString);
  const databaseName = assertSafeTestDatabaseUrl(connectionString);
  const dropSchemaFn: DropSchemaFn = options.dropSchema ?? dropIsolatedSchema;

  const suiteHex = generateSuiteHex();
  const suiteSchema = `test_${suiteHex}`;
  const pgBossSchema = `pgboss_${suiteHex}`;

  assertSafeDropSchemaName(suiteSchema);
  assertSafeDropSchemaName(pgBossSchema);

  const searchPath: readonly string[] = [
    suiteSchema,
    SHARED_EXTENSIONS_SCHEMA,
    "public",
  ];

  const migrationsConfig: DrizzleMigrationsConfig = {
    migrationsSchema: suiteSchema,
    migrationsTable: DRIZZLE_MIGRATIONS_TABLE,
  };

  const bootstrapClient = createPgClient({
    connectionString,
    application_name: `perca_bootstrap_${suiteHex.slice(0, 8)}`,
  });
  await bootstrapClient.connect();
  try {
    const liveDb = await queryCurrentDatabase(bootstrapClient);
    assertSafeTestDatabaseName(liveDb);
    if (liveDb !== databaseName) {
      throw new Error(
        `Refusing harness bootstrap: live database "${liveDb}" does not match URL database "${databaseName}".`,
      );
    }

    await ensureSharedExtensions(bootstrapClient);
    await bootstrapClient.query(`CREATE SCHEMA "${suiteSchema}"`);
  } finally {
    await bootstrapClient.end();
  }

  const bossEntries = new Set<TrackedPgBossEntry>();
  const listenClients = new Set<pg.Client>();
  const auxClients = new Set<pg.Client>();
  const pools = new Set<pg.Pool>();
  const inFlightMigrations = new Set<Promise<void>>();
  const inFlightBossStarts = new Set<Promise<unknown>>();

  const pool = createPgPool({
    connectionString,
    searchPath,
    max: options.poolMax ?? 5,
    application_name: `perca_pool_${suiteHex.slice(0, 8)}`,
  });
  pools.add(pool);

  let tornDown = false;
  let teardownInFlight: Promise<void> | null = null;
  let pgBossSchemaDropped = false;
  let suiteSchemaDropped = false;

  const channel = (topic = "run_events"): string => {
    if (!CHANNEL_TOPIC_RE.test(topic)) {
      throw new Error(
        `Invalid NOTIFY topic "${topic}": must match ${CHANNEL_TOPIC_RE.source}.`,
      );
    }
    const fullName = `perca_${suiteHex}_${topic}`;
    if (fullName.length > MAX_PG_CHANNEL_LENGTH) {
      throw new Error(
        `Namespaced channel "${fullName}" exceeds Postgres max identifier length (${MAX_PG_CHANNEL_LENGTH}).`,
      );
    }
    return fullName;
  };

  const assertActive = (): void => {
    if (tornDown || teardownInFlight) {
      throw new HarnessTeardownAbortError(suiteSchema);
    }
  };

  const createTrackedPool = (
    overrides?: Omit<PgPoolOptions, "connectionString" | "searchPath">,
  ): pg.Pool => {
    assertActive();
    const nextPool = createPgPool({
      max: 4,
      application_name: `perca_auxpool_${suiteHex.slice(0, 8)}`,
      ...overrides,
      connectionString,
      searchPath,
    });
    pools.add(nextPool);
    return nextPool;
  };

  const createTrackedClient = async (
    overrides?: Omit<PgClientOptions, "connectionString" | "searchPath">,
  ): Promise<pg.Client> => {
    assertActive();
    const client = createPgClient({
      application_name: `perca_client_${suiteHex.slice(0, 8)}`,
      ...overrides,
      connectionString,
      searchPath,
    });
    await client.connect();
    if (tornDown || teardownInFlight) {
      await client.end().catch(() => undefined);
      assertActive();
    }
    auxClients.add(client);
    return client;
  };

  const createListenClient = async (
    overrides?: Omit<PgClientOptions, "connectionString" | "searchPath">,
  ): Promise<pg.Client> => {
    assertActive();
    const client = createPgClient({
      application_name: `perca_listen_${suiteHex.slice(0, 8)}`,
      ...overrides,
      connectionString,
      searchPath,
    });
    await client.connect();
    if (tornDown || teardownInFlight) {
      await client.end().catch(() => undefined);
      assertActive();
    }
    listenClients.add(client);
    return client;
  };

  const runMigrations = async (migrationsFolder: string): Promise<void> => {
    assertActive();
    const task = (async () => {
      const migrationClient = createPgClient({
        connectionString,
        searchPath,
        application_name: `perca_migrate_${suiteHex.slice(0, 8)}`,
      });
      await migrationClient.connect();
      try {
        if (tornDown || teardownInFlight) {
          assertActive();
        }
        const db = drizzle(migrationClient);
        await migrate(db, {
          migrationsFolder,
          migrationsSchema: migrationsConfig.migrationsSchema,
          migrationsTable: migrationsConfig.migrationsTable,
        });
      } finally {
        await migrationClient.end();
      }
    })();

    inFlightMigrations.add(task);
    try {
      await task;
    } finally {
      inFlightMigrations.delete(task);
    }
  };

  const startPgBoss = async (
    overrides?: PgTestBossOverrides,
  ): Promise<PgBoss> => {
    assertActive();
    if (overrides && typeof overrides === "object") {
      const forbiddenKeys = ["db", "schema", "connectionString"] as const;
      for (const key of forbiddenKeys) {
        if (key in overrides) {
          throw new Error(
            `startPgBoss() does not allow overriding "${key}" to preserve suite isolation.`,
          );
        }
      }
    }

    const task = (async () => {
      const bossPool = createPgPool({
        connectionString,
        searchPath,
        max: overrides?.max ?? 2,
        application_name:
          overrides?.application_name ?? `perca_boss_${suiteHex.slice(0, 8)}`,
      });

      const bossDb: PgBoss.Db = {
        async executeSql(text: string, values?: unknown[]) {
          const result = await bossPool.query(text, values);
          return { rows: result.rows };
        },
      };

      let boss: PgBoss;
      try {
        boss = new PgBoss({
          max: 2,
          supervise: false,
          schedule: false,
          application_name: `perca_boss_${suiteHex.slice(0, 8)}`,
          ...overrides,
          schema: pgBossSchema,
          db: bossDb,
        });
        boss.on("error", () => {
          // Prevent unhandled EventEmitter errors during teardown races.
        });
        await boss.start();
      } catch (error) {
        await bossPool.end().catch(() => undefined);
        throw error;
      }

      if (tornDown || teardownInFlight) {
        const cleanupErrors: unknown[] = [];
        try {
          await boss.stop({
            graceful: true,
            timeout: 10_000,
            close: true,
            wait: true,
          });
        } catch (stopError) {
          cleanupErrors.push(stopError);
        }
        try {
          await bossPool.end();
        } catch (endError) {
          cleanupErrors.push(endError);
        }
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            cleanupErrors,
            `Failed to clean up pg-boss instance during teardown for "${suiteSchema}".`,
          );
        }
        assertActive();
      }

      bossEntries.add({
        boss,
        pool: bossPool,
        stopped: false,
        poolClosed: false,
      });
      return boss;
    })();

    inFlightBossStarts.add(task);
    try {
      return await task;
    } finally {
      inFlightBossStarts.delete(task);
    }
  };

  const withTransaction = async <T>(
    fn: (client: pg.PoolClient, txAdapter: PgBoss.Db) => Promise<T>,
  ): Promise<T> => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const txAdapter = createPgBossTxAdapter(client);
      const result = await fn(client, txAdapter);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve original failure if connection dropped mid-tx.
      }
      throw error;
    } finally {
      client.release();
    }
  };

  const resetTables = async (
    optionsOrTables?: readonly string[] | ResetTablesOptions,
  ): Promise<void> => {
    const opts: ResetTablesOptions = Array.isArray(optionsOrTables)
      ? { tables: optionsOrTables }
      : ((optionsOrTables as ResetTablesOptions | undefined) ?? {});

    const ownedTablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = $1
         AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
      [suiteSchema],
    );
    const ownedTableSet = new Set(
      ownedTablesRes.rows.map((row) =>
        assertPgIdentifier(row.table_name, "table"),
      ),
    );

    let targets: string[];
    if (opts.tables) {
      targets = opts.tables.map((name) => {
        const validated = assertPgIdentifier(name, "table");
        if (validated === DRIZZLE_MIGRATIONS_TABLE) {
          throw new Error(
            `resetTables() preserves "${DRIZZLE_MIGRATIONS_TABLE}" and refuses to truncate it.`,
          );
        }
        if (!ownedTableSet.has(validated)) {
          throw new Error(
            `resetTables() refused table "${validated}": table does not belong to isolated schema "${suiteSchema}".`,
          );
        }
        return validated;
      });
    } else {
      targets = [...ownedTableSet].filter(
        (tableName) => tableName !== DRIZZLE_MIGRATIONS_TABLE,
      );
    }

    if (targets.length > 0) {
      const qualified = targets
        .map((tableName) => `"${suiteSchema}"."${tableName}"`)
        .join(", ");
      await pool.query(`TRUNCATE TABLE ${qualified} RESTART IDENTITY CASCADE`);
    }

    const shouldClearPgBoss = opts.clearPgBoss ?? true;
    if (shouldClearPgBoss && bossEntries.size > 0) {
      for (const entry of bossEntries) {
        if (!entry.stopped && !entry.poolClosed) {
          await entry.boss.clearStorage();
        }
      }
    }
  };

  const runTeardown = async (): Promise<void> => {
    const errors: unknown[] = [];

    // 0. Explicitly await any in-flight runMigrations() and startPgBoss()
    //    promises before stopping pg-boss, closing pools, or dropping schemas.
    //    Ignore only expected HarnessTeardownAbortError cancellations; surface
    //    genuine startup, migration, or cleanup failures.
    while (inFlightMigrations.size > 0 || inFlightBossStarts.size > 0) {
      const settled = await Promise.allSettled([
        ...inFlightMigrations,
        ...inFlightBossStarts,
      ]);
      for (const result of settled) {
        if (
          result.status === "rejected" &&
          !(result.reason instanceof HarnessTeardownAbortError)
        ) {
          errors.push(result.reason);
        }
      }
    }

    // 1. Stop and drain all pg-boss instances, then close each owned bossPool.
    for (const entry of [...bossEntries]) {
      if (!entry.stopped) {
        try {
          await entry.boss.stop({
            graceful: true,
            timeout: 10_000,
            close: true,
            wait: true,
          });
          entry.stopped = true;
        } catch (error) {
          errors.push(error);
        }
      }

      if (!entry.poolClosed) {
        try {
          await entry.pool.end();
          entry.poolClosed = true;
        } catch (error) {
          errors.push(error);
        }
      }

      if (entry.stopped && entry.poolClosed) {
        bossEntries.delete(entry);
      }
    }

    // 2. Unsubscribe and release all LISTEN clients.
    for (const client of [...listenClients]) {
      try {
        await client.query("UNLISTEN *").catch(() => undefined);
      } finally {
        try {
          await client.end();
          listenClients.delete(client);
        } catch (error) {
          errors.push(error);
        }
      }
    }

    // 3. Close auxiliary clients and all connection pools.
    for (const client of [...auxClients]) {
      try {
        await client.end();
        auxClients.delete(client);
      } catch (error) {
        errors.push(error);
      }
    }

    for (const trackedPool of [...pools]) {
      try {
        await trackedPool.end();
        pools.delete(trackedPool);
      } catch (error) {
        errors.push(error);
      }
    }

    // 4. Drop isolated pg-boss and suite schemas independently so a failure on one
    //    never prevents dropping the other.
    if (!pgBossSchemaDropped || !suiteSchemaDropped) {
      const adminClient = createPgClient({
        connectionString,
        application_name: `perca_teardown_${suiteHex.slice(0, 8)}`,
      });
      let connected = false;
      try {
        await adminClient.connect();
        connected = true;

        if (!pgBossSchemaDropped) {
          try {
            await dropSchemaFn(adminClient, pgBossSchema, databaseName);
            pgBossSchemaDropped = true;
          } catch (error) {
            errors.push(error);
          }
        }

        if (!suiteSchemaDropped) {
          try {
            await dropSchemaFn(adminClient, suiteSchema, databaseName);
            suiteSchemaDropped = true;
          } catch (error) {
            errors.push(error);
          }
        }
      } catch (error) {
        errors.push(error);
      } finally {
        if (connected) {
          await adminClient.end().catch((error: unknown) => {
            errors.push(error);
          });
        }
      }
    }

    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        `PgTestHarness teardown encountered ${errors.length} error(s).`,
      );
    }

    tornDown = true;
  };

  const teardown = async (): Promise<void> => {
    if (tornDown) {
      return;
    }
    if (teardownInFlight) {
      return teardownInFlight;
    }

    teardownInFlight = runTeardown().finally(() => {
      teardownInFlight = null;
    });
    return teardownInFlight;
  };

  return {
    suiteHex,
    suiteSchema,
    pgBossSchema,
    databaseName,
    connectionString,
    searchPath,
    migrationsConfig,
    pool,
    channel,
    createPool: createTrackedPool,
    createClient: createTrackedClient,
    createListenClient,
    runMigrations,
    startPgBoss,
    withTransaction,
    resetTables,
    teardown,
  };
}
