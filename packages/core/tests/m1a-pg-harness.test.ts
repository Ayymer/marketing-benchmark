import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import {
  createPgBossTxAdapter,
  createPgClient,
  type QueryableClient,
  SHARED_EXTENSIONS_SCHEMA,
  withSearchPathInConnectionString,
} from "../src/db/index.js";
import {
  assertSafeDropSchemaName,
  assertSafeTestDatabaseName,
  assertSafeTestDatabaseUrl,
  createPgTestHarness,
  DRIZZLE_MIGRATIONS_TABLE,
  dropIsolatedSchema,
  type PgTestHarness,
  resolveTestDatabaseUrl,
} from "../src/testing/pg-harness.js";

async function schemaExists(
  connectionString: string,
  schemaName: string,
): Promise<boolean> {
  const client = createPgClient({ connectionString });
  await client.connect();
  try {
    const res = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM information_schema.schemata
         WHERE schema_name = $1
       ) AS exists`,
      [schemaName],
    );
    return res.rows[0]?.exists === true;
  } finally {
    await client.end();
  }
}

async function waitForCondition<T>(
  check: () => Promise<T | null | undefined>,
  timeoutMs = 10_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== null && result !== undefined) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

async function createConcurrentHarnesses(
  count: number,
  registry: PgTestHarness[],
): Promise<PgTestHarness[]> {
  const settled = await Promise.allSettled(
    Array.from({ length: count }, () =>
      createPgTestHarness().then((harness) => {
        registry.push(harness);
        return harness;
      }),
    ),
  );

  const rejected = settled.filter(
    (item): item is PromiseRejectedResult => item.status === "rejected",
  );
  if (rejected.length > 0) {
    throw new AggregateError(
      rejected.map((item) => item.reason),
      `Failed to create ${rejected.length}/${count} concurrent harnesses.`,
    );
  }

  return settled.map(
    (item) => (item as PromiseFulfilledResult<PgTestHarness>).value,
  );
}

describe("M1a Postgres 16 isolated test harness", () => {
  const activeHarnesses: PgTestHarness[] = [];

  afterAll(async () => {
    const errors: unknown[] = [];
    for (const harness of [...activeHarnesses]) {
      try {
        await harness.teardown();
      } catch (error) {
        errors.push(error);
      }
    }
    activeHarnesses.length = 0;
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        "Failed to tear down harnesses in afterAll",
      );
    }
  });

  describe("safety guards (negative tests)", () => {
    it("refuses non-test database names, non-postgres protocols, and malformed pathnames", async () => {
      const forbiddenDbNames = [
        "perca_dev",
        "postgres",
        "perca",
        "production",
        "perca_test_prod",
        "template1",
        "",
      ];

      for (const dbName of forbiddenDbNames) {
        expect(() => assertSafeTestDatabaseName(dbName)).toThrow(
          /Refusing destructive test operation/i,
        );
      }

      const forbiddenUrls = [
        "postgres://perca:pw@127.0.0.1:5432/perca_dev",
        "postgres://perca:pw@127.0.0.1:5432/postgres",
        "http://perca:pw@127.0.0.1:5432/perca_test",
        "mysql://perca:pw@127.0.0.1:5432/perca_test",
        "postgres://perca:pw@127.0.0.1:5432//perca_test",
        "postgres://perca:pw@127.0.0.1:5432/extra/perca_test",
        "postgres://perca:pw@127.0.0.1:5432/",
      ];

      for (const url of forbiddenUrls) {
        expect(() => assertSafeTestDatabaseUrl(url)).toThrow();
      }

      expect(
        assertSafeTestDatabaseUrl(
          "postgresql://perca:pw@127.0.0.1:5432/perca_test",
        ),
      ).toBe("perca_test");

      await expect(
        createPgTestHarness({
          connectionString: "postgres://perca:pw@127.0.0.1:5432/perca_dev",
        }),
      ).rejects.toThrow(/Refusing destructive test operation/i);
    });

    it("enforces strict 32-hex schema guard and refuses dropping non-generated schemas", async () => {
      const forbiddenSchemas = [
        "public",
        "extensions",
        "pg_catalog",
        "information_schema",
        "pgboss",
        "test_0123456789abcdef", // 16 hex chars (must be exact 32)
        "test_0123456789abcdef0123456789abcde", // 31 hex chars
        "test_0123456789abcdef0123456789abcdef0", // 33 hex chars
        "test_0123456789ABCDEF0123456789ABCDEF", // uppercase hex
        "pgboss_0123456789abcdef", // 16 hex chars
        "test_01234567-89ab-cdef-0123-456789abcdef",
        "pgboss_01234567-89ab-cdef-0123-456789abcdef",
        "app_data",
        "",
      ];

      const executedSql: string[] = [];
      const mockClient: QueryableClient = {
        async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
          text: string,
        ) {
          executedSql.push(text);
          return {
            rows: [{ db_name: "perca_test" }] as unknown as R[],
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
          };
        },
      };

      for (const schemaName of forbiddenSchemas) {
        expect(() => assertSafeDropSchemaName(schemaName)).toThrow(
          /Refusing DROP SCHEMA CASCADE/i,
        );
        await expect(
          dropIsolatedSchema(mockClient, schemaName, "perca_test"),
        ).rejects.toThrow(/Refusing DROP SCHEMA CASCADE/i);
      }

      // Runtime non-string check
      expect(() => assertSafeDropSchemaName(null as unknown as string)).toThrow(
        /Refusing DROP SCHEMA CASCADE/i,
      );

      // Schema validation fails before touching the DB connection.
      expect(executedSql).toHaveLength(0);
    });

    it("refuses DROP SCHEMA CASCADE when live current_database() is non-test or mismatched", async () => {
      const executedSql: string[] = [];
      const mockNonTestClient: QueryableClient = {
        async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
          text: string,
        ) {
          executedSql.push(text);
          return {
            rows: [{ db_name: "perca_dev" }] as unknown as R[],
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
          };
        },
      };

      await expect(
        dropIsolatedSchema(
          mockNonTestClient,
          "test_0123456789abcdef0123456789abcdef",
          "perca_test",
        ),
      ).rejects.toThrow(/perca_dev/);

      expect(executedSql).toEqual([
        "SELECT pg_catalog.current_database() AS db_name",
      ]);

      const mismatchedSql: string[] = [];
      const mockDifferentTestDbClient: QueryableClient = {
        async query<R extends pg.QueryResultRow = pg.QueryResultRow>(
          text: string,
        ) {
          mismatchedSql.push(text);
          return {
            rows: [{ db_name: "other_test" }] as unknown as R[],
            command: "SELECT",
            rowCount: 1,
            oid: 0,
            fields: [],
          };
        },
      };

      await expect(
        dropIsolatedSchema(
          mockDifferentTestDbClient,
          "test_0123456789abcdef0123456789abcdef",
          "perca_test",
        ),
      ).rejects.toThrow(/does not match expected test database/i);

      expect(mismatchedSql).toEqual([
        "SELECT pg_catalog.current_database() AS db_name",
      ]);
    });
  });

  describe("P0.1 connectionString options normalization", () => {
    it("preserves URL-encoded credentials, unrelated query params, and strips conflicting search_path", () => {
      const suiteSchema = "test_0123456789abcdef0123456789abcdef";
      const targetPath = [suiteSchema, SHARED_EXTENSIONS_SCHEMA, "public"];

      const input =
        "postgres://perca%2Buser:p%40ss%3Aw%2Ford%251@127.0.0.1:5432/perca_test" +
        "?sslmode=disable" +
        "&options=-c%20statement_timeout%3D2500" +
        "&options=-c+search_path%3Dpublic" +
        "&options=--search_path%3Dpg_catalog" +
        "&options=-csearch_path%3Dpublic" +
        "&options=";

      const normalized = withSearchPathInConnectionString(
        input,
        targetPath,
        "-c lock_timeout=1500 -c search_path=evil",
      );

      const parsed = new URL(normalized);
      expect(parsed.username).toBe("perca%2Buser");
      expect(parsed.password).toBe("p%40ss%3Aw%2Ford%251");
      expect(parsed.searchParams.get("sslmode")).toBe("disable");
      expect(parsed.searchParams.getAll("options")).toEqual([
        `-c statement_timeout=2500 -c lock_timeout=1500 -c search_path=${suiteSchema},extensions,public`,
      ]);
    });

    it("enforces isolated search_path even with query options, conflicting search_path, empty options, and duplicate options on live Postgres 16", async () => {
      const baseUrl = resolveTestDatabaseUrl();
      const base = new URL(baseUrl);
      base.searchParams.append("options", "-c statement_timeout=2500");
      base.searchParams.append("options", "-c search_path=public");
      base.searchParams.append("options", "");

      const harness = await createPgTestHarness({
        connectionString: base.toString(),
      });
      activeHarnesses.push(harness);

      const expectedSearchPath = harness.searchPath.join(",");

      // App pool preserves statement_timeout=2500ms AND enforces isolated search_path.
      const poolSettings = await harness.pool.query<{
        search_path: string;
        statement_timeout: string;
      }>(
        "SELECT current_setting('search_path') AS search_path, current_setting('statement_timeout') AS statement_timeout",
      );
      expect(poolSettings.rows[0]).toEqual({
        search_path: expectedSearchPath,
        statement_timeout: "2500ms",
      });

      // Dedicated migration client & LISTEN client also enforce both settings.
      const migClient = await harness.createClient();
      const migSettings = await migClient.query<{
        search_path: string;
        statement_timeout: string;
      }>(
        "SELECT current_setting('search_path') AS search_path, current_setting('statement_timeout') AS statement_timeout",
      );
      expect(migSettings.rows[0]).toEqual({
        search_path: expectedSearchPath,
        statement_timeout: "2500ms",
      });

      const listenClient = await harness.createListenClient();
      const listenSettings = await listenClient.query<{
        search_path: string;
        statement_timeout: string;
      }>(
        "SELECT current_setting('search_path') AS search_path, current_setting('statement_timeout') AS statement_timeout",
      );
      expect(listenSettings.rows[0]).toEqual({
        search_path: expectedSearchPath,
        statement_timeout: "2500ms",
      });

      // pg-boss pool enforces both settings and blocks isolation-bypassing overrides.
      const boss = await harness.startPgBoss();
      const bossSettings = await boss
        .getDb()
        .executeSql(
          "SELECT current_setting('search_path') AS search_path, current_setting('statement_timeout') AS statement_timeout",
          [],
        );
      expect(bossSettings.rows[0]).toEqual({
        search_path: expectedSearchPath,
        statement_timeout: "2500ms",
      });

      await expect(
        harness.startPgBoss({
          db: boss.getDb(),
        } as unknown as Parameters<PgTestHarness["startPgBoss"]>[0]),
      ).rejects.toThrow(/does not allow overriding "db"/i);

      await harness.teardown();
    });
  });

  describe("search_path, shared extensions & hyphen-free identifiers", () => {
    it("enforces search_path across pool, migration client, LISTEN client, and pg-boss", async () => {
      const harness = await createPgTestHarness();
      activeHarnesses.push(harness);

      expect(harness.suiteSchema).toMatch(/^test_[0-9a-f]{32}$/);
      expect(harness.pgBossSchema).toMatch(/^pgboss_[0-9a-f]{32}$/);
      expect(harness.suiteSchema).not.toContain("-");
      expect(harness.pgBossSchema).not.toContain("-");
      expect(harness.searchPath).toEqual([
        harness.suiteSchema,
        SHARED_EXTENSIONS_SCHEMA,
        "public",
      ]);

      const expectedSearchPath = harness.searchPath.join(",");

      const poolPath = await harness.pool.query<{
        search_path: string;
        schemas: string[];
      }>(
        "SELECT current_setting('search_path') AS search_path, current_schemas(false)::text[] AS schemas",
      );
      expect(poolPath.rows[0]?.search_path).toBe(expectedSearchPath);
      expect(poolPath.rows[0]?.schemas).toEqual([...harness.searchPath]);

      const migrationClient = await harness.createClient();
      const migPath = await migrationClient.query<{ search_path: string }>(
        "SHOW search_path",
      );
      expect(migPath.rows[0]?.search_path).toBe(expectedSearchPath);

      const listenClient = await harness.createListenClient();
      const listenPath = await listenClient.query<{ search_path: string }>(
        "SHOW search_path",
      );
      expect(listenPath.rows[0]?.search_path).toBe(expectedSearchPath);

      const boss = await harness.startPgBoss();
      const bossPath = await boss.getDb().executeSql("SHOW search_path", []);
      expect(
        (bossPath.rows[0] as { search_path?: string } | undefined)?.search_path,
      ).toBe(expectedSearchPath);

      // Verify shared pg_trgm extension is callable unqualified via extensions schema.
      const trgm = await harness.pool.query<{ sim: number }>(
        "SELECT similarity('boursobank', 'bourso') AS sim",
      );
      expect(Number(trgm.rows[0]?.sim)).toBeGreaterThan(0.4);

      // Verify unqualified CREATE TABLE lands in the isolated suite schema, not public.
      await migrationClient.query(
        "CREATE TABLE smoke_check (id serial PRIMARY KEY, note text NOT NULL)",
      );
      const tableLoc = await harness.pool.query<{ table_schema: string }>(
        `SELECT table_schema
         FROM information_schema.tables
         WHERE table_name = 'smoke_check'
           AND table_schema = $1`,
        [harness.suiteSchema],
      );
      expect(tableLoc.rows).toEqual([{ table_schema: harness.suiteSchema }]);

      await harness.teardown();
      expect(
        await schemaExists(harness.connectionString, harness.suiteSchema),
      ).toBe(false);
      expect(
        await schemaExists(harness.connectionString, harness.pgBossSchema),
      ).toBe(false);
    });
  });

  describe("concurrent suite isolation & clean teardown", () => {
    it("isolates rows, unique constraints, resetTables, and LISTEN/NOTIFY across 3 concurrent suites", async () => {
      const suites = await createConcurrentHarnesses(3, activeHarnesses);

      const receivedBySuite = new Map<string, string[]>();
      const notificationPromises: Promise<void>[] = [];

      // Setup identical table names & LISTEN subscriptions concurrently.
      await Promise.all(
        suites.map(async (suite, idx) => {
          await suite.pool.query(
            `CREATE TABLE benchmark_items (
               id serial PRIMARY KEY,
               slug text UNIQUE NOT NULL,
               owner_tag text NOT NULL
             )`,
          );

          const channelName = suite.channel("run_events");
          expect(channelName).toBe(`perca_${suite.suiteHex}_run_events`);

          const listener = await suite.createListenClient();
          const bucket: string[] = [];
          receivedBySuite.set(suite.suiteHex, bucket);

          const received = new Promise<void>((resolve, reject) => {
            const timeout = setTimeout(() => {
              reject(
                new Error(`Timed out waiting for NOTIFY on ${channelName}`),
              );
            }, 5_000);

            listener.on("notification", (msg) => {
              if (msg.payload) {
                bucket.push(`${msg.channel}:${msg.payload}`);
                clearTimeout(timeout);
                resolve();
              }
            });
          });
          notificationPromises.push(received);

          await listener.query(`LISTEN "${channelName}"`);

          // Insert conflicting slug 'shared-slug' concurrently across all 3 suites.
          await suite.pool.query(
            "INSERT INTO benchmark_items (slug, owner_tag) VALUES ($1, $2)",
            ["shared-slug", `suite-${idx}`],
          );
        }),
      );

      // Emit NOTIFY events concurrently across all 3 suites and await deterministic delivery.
      await Promise.all(
        suites.map((suite, idx) =>
          suite.pool.query("SELECT pg_notify($1, $2)", [
            suite.channel("run_events"),
            `payload-${idx}`,
          ]),
        ),
      );
      await Promise.all(notificationPromises);

      // Verify zero cross-schema row leakage and zero cross-channel NOTIFY leakage.
      for (const [idx, suite] of suites.entries()) {
        const rows = await suite.pool.query<{
          id: number;
          slug: string;
          owner_tag: string;
        }>("SELECT id, slug, owner_tag FROM benchmark_items ORDER BY id");

        expect(rows.rows).toEqual([
          { id: 1, slug: "shared-slug", owner_tag: `suite-${idx}` },
        ]);

        const events = receivedBySuite.get(suite.suiteHex) ?? [];
        expect(events).toEqual([
          `${suite.channel("run_events")}:payload-${idx}`,
        ]);
      }

      // Reset suite 0 tables and verify suites 1 & 2 are completely untouched.
      const [suite0, suite1, suite2] = suites;
      if (!suite0 || !suite1 || !suite2) {
        throw new Error("Expected 3 suites");
      }

      // Refuse truncating non-owned table names.
      await expect(suite0.resetTables(["nonexistent_table"])).rejects.toThrow(
        /does not belong to isolated schema/i,
      );

      await suite0.resetTables();
      const afterReset0 = await suite0.pool.query(
        "SELECT count(*)::int AS cnt FROM benchmark_items",
      );
      expect(afterReset0.rows[0]?.cnt).toBe(0);

      // Confirm RESTART IDENTITY worked on suite 0.
      const reinserted = await suite0.pool.query<{ id: number }>(
        "INSERT INTO benchmark_items (slug, owner_tag) VALUES ('fresh', 'suite-0') RETURNING id",
      );
      expect(reinserted.rows[0]?.id).toBe(1);

      const afterReset1 = await suite1.pool.query<{ owner_tag: string }>(
        "SELECT owner_tag FROM benchmark_items",
      );
      const afterReset2 = await suite2.pool.query<{ owner_tag: string }>(
        "SELECT owner_tag FROM benchmark_items",
      );
      expect(afterReset1.rows).toEqual([{ owner_tag: "suite-1" }]);
      expect(afterReset2.rows).toEqual([{ owner_tag: "suite-2" }]);

      // Teardown all 3 suites and verify every schema is dropped cleanly.
      const droppedSchemas = suites.flatMap((suite) => [
        suite.suiteSchema,
        suite.pgBossSchema,
      ]);
      await Promise.all(suites.map((suite) => suite.teardown()));

      const dbUrl = resolveTestDatabaseUrl();
      for (const schemaName of droppedSchemas) {
        expect(await schemaExists(dbUrl, schemaName)).toBe(false);
      }
    });
  });

  describe("P0.3 failure-injection: partial startup & retryable teardown", () => {
    it("closes owned pg-boss pool cleanly when boss.start() rejects partway through", async () => {
      const harness = await createPgTestHarness();
      activeHarnesses.push(harness);

      const leakedAppName = `perca_fail_boss_${harness.suiteHex.slice(0, 8)}`;

      // `migrate: false` forces pg-boss to open a real Postgres connection and execute
      // contractor.check() against an uncreated pgboss_<hex> schema, failing startup.
      await expect(
        harness.startPgBoss({
          migrate: false,
          application_name: leakedAppName,
        }),
      ).rejects.toThrow();

      // Verify zero backend connections remain open for the failed bossPool.
      const openCount = await waitForCondition(async () => {
        const res = await harness.pool.query<{ cnt: number }>(
          "SELECT count(*)::int AS cnt FROM pg_stat_activity WHERE application_name = $1",
          [leakedAppName],
        );
        return res.rows[0]?.cnt === 0 ? 0 : null;
      }, 5_000);
      expect(openCount).toBe(0);

      await harness.teardown();
    });

    it("drops remaining schema when first schema drop fails and allows retrying teardown", async () => {
      let failPgBossDropOnce = true;

      const harness = await createPgTestHarness({
        dropSchema: async (client, schemaName, expectedDbName) => {
          if (failPgBossDropOnce && schemaName.startsWith("pgboss_")) {
            failPgBossDropOnce = false;
            throw new Error("Simulated transient failure dropping pgboss");
          }
          await dropIsolatedSchema(client, schemaName, expectedDbName);
        },
      });
      activeHarnesses.push(harness);

      // Start pg-boss so both pgboss_<hex> and test_<hex> exist in Postgres.
      await harness.startPgBoss();
      expect(
        await schemaExists(harness.connectionString, harness.suiteSchema),
      ).toBe(true);
      expect(
        await schemaExists(harness.connectionString, harness.pgBossSchema),
      ).toBe(true);

      // First teardown fails on pgBossSchema, but MUST still drop suiteSchema!
      let firstError: unknown;
      try {
        await harness.teardown();
      } catch (error) {
        firstError = error;
      }
      expect(firstError).toBeInstanceOf(AggregateError);

      expect(
        await schemaExists(harness.connectionString, harness.suiteSchema),
      ).toBe(false);
      expect(
        await schemaExists(harness.connectionString, harness.pgBossSchema),
      ).toBe(true);

      // Retrying teardown succeeds and drops the remaining pgBossSchema cleanly.
      await expect(harness.teardown()).resolves.toBeUndefined();
      expect(
        await schemaExists(harness.connectionString, harness.pgBossSchema),
      ).toBe(false);

      // Concurrent/repeated teardown after success is an idempotent no-op.
      await expect(
        Promise.all([harness.teardown(), harness.teardown()]),
      ).resolves.toEqual([undefined, undefined]);
    });
  });

  describe("P0.4 isolated Drizzle migration journal", () => {
    it("isolates __drizzle_migrations per suite, avoids global drizzle schema, and preserves journal across resetTables()", async () => {
      const migrationsDir = await mkdtemp(
        path.join(tmpdir(), "perca-m1a-drizzle-"),
      );
      try {
        await mkdir(path.join(migrationsDir, "meta"), { recursive: true });
        await writeFile(
          path.join(migrationsDir, "meta", "_journal.json"),
          JSON.stringify(
            {
              version: "7",
              dialect: "postgresql",
              entries: [
                {
                  idx: 0,
                  version: "7",
                  when: 1735560000000,
                  tag: "0000_m1a_smoke",
                  breakpoints: true,
                },
              ],
            },
            null,
            2,
          ),
          "utf8",
        );
        await writeFile(
          path.join(migrationsDir, "0000_m1a_smoke.sql"),
          "CREATE TABLE migration_smoke (id serial PRIMARY KEY, label text NOT NULL);\n",
          "utf8",
        );

        const [suiteA, suiteB] = await createConcurrentHarnesses(
          2,
          activeHarnesses,
        );
        if (!suiteA || !suiteB) {
          throw new Error("Expected 2 harnesses");
        }

        expect(suiteA.migrationsConfig).toEqual({
          migrationsSchema: suiteA.suiteSchema,
          migrationsTable: DRIZZLE_MIGRATIONS_TABLE,
        });

        // Run migrations concurrently in both isolated suites.
        await Promise.all([
          suiteA.runMigrations(migrationsDir),
          suiteB.runMigrations(migrationsDir),
        ]);

        // Assert zero global `drizzle` schema was created.
        expect(await schemaExists(suiteA.connectionString, "drizzle")).toBe(
          false,
        );

        // Verify each suite has its own isolated journal and domain table.
        for (const [idx, suite] of [suiteA, suiteB].entries()) {
          const journalRows = await suite.pool.query<{ cnt: number }>(
            `SELECT count(*)::int AS cnt FROM "${suite.suiteSchema}"."${DRIZZLE_MIGRATIONS_TABLE}"`,
          );
          expect(journalRows.rows[0]?.cnt).toBe(1);

          await suite.pool.query(
            "INSERT INTO migration_smoke (label) VALUES ($1)",
            [`row-${idx}`],
          );
        }

        // Refuse explicit truncation of __drizzle_migrations.
        await expect(
          suiteA.resetTables([DRIZZLE_MIGRATIONS_TABLE]),
        ).rejects.toThrow(/preserves "__drizzle_migrations"/i);

        // Start pg-boss on suiteA, enqueue a job, and prove resetTables() clears domain rows
        // AND pg-boss storage while keeping __drizzle_migrations intact.
        const bossA = await suiteA.startPgBoss();
        await bossA.createQueue("m1a.reset-check");
        await bossA.send("m1a.reset-check", { ping: true });
        expect(await bossA.getQueueSize("m1a.reset-check")).toBe(1);

        await suiteA.resetTables();

        const smokeCountAfterReset = await suiteA.pool.query<{ cnt: number }>(
          "SELECT count(*)::int AS cnt FROM migration_smoke",
        );
        expect(smokeCountAfterReset.rows[0]?.cnt).toBe(0);

        const journalCountAfterReset = await suiteA.pool.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM "${suiteA.suiteSchema}"."${DRIZZLE_MIGRATIONS_TABLE}"`,
        );
        expect(journalCountAfterReset.rows[0]?.cnt).toBe(1);
        expect(await bossA.getQueueSize("m1a.reset-check")).toBe(0);

        // Suite B data remains untouched.
        const suiteBRows = await suiteB.pool.query<{ label: string }>(
          "SELECT label FROM migration_smoke",
        );
        expect(suiteBRows.rows).toEqual([{ label: "row-1" }]);

        await Promise.all([suiteA.teardown(), suiteB.teardown()]);
      } finally {
        await rm(migrationsDir, { recursive: true, force: true });
      }
    });
  });

  describe("pg-boss@10.4.2 transactional enqueue & rollback contract", () => {
    it("atomically rolls back or commits domain writes + treg.execute-paid jobs via 3rd-arg db txAdapter", async () => {
      const harness = await createPgTestHarness();
      activeHarnesses.push(harness);

      await harness.pool.query(
        `CREATE TABLE paid_attempts (
           id text PRIMARY KEY,
           operation_key text NOT NULL,
           pg_boss_job_id text
         )`,
      );

      const boss = await harness.startPgBoss();
      const queueName = "treg.execute-paid";
      await boss.createQueue(queueName, {
        name: queueName,
        retryLimit: 0,
        expireInSeconds: 300,
      });

      // Case A: Rollback — insert row + transactional boss.send(), then ROLLBACK.
      const rolledBackClient = await harness.pool.connect();
      let rolledBackJobId: string | null = null;
      try {
        await rolledBackClient.query("BEGIN");
        const txAdapter = createPgBossTxAdapter(rolledBackClient);

        await rolledBackClient.query(
          "INSERT INTO paid_attempts (id, operation_key) VALUES ($1, $2)",
          ["attempt-rollback", "op-rollback"],
        );

        rolledBackJobId = await boss.send(
          queueName,
          { attemptId: "attempt-rollback", operationKey: "op-rollback" },
          {
            retryLimit: 0,
            expireInSeconds: 300,
            db: txAdapter,
          },
        );
        expect(rolledBackJobId).toBeTruthy();

        await rolledBackClient.query("ROLLBACK");
      } finally {
        rolledBackClient.release();
      }

      const attemptsAfterRollback = await harness.pool.query<{ cnt: number }>(
        "SELECT count(*)::int AS cnt FROM paid_attempts",
      );
      expect(attemptsAfterRollback.rows[0]?.cnt).toBe(0);

      const queueSizeAfterRollback = await boss.getQueueSize(queueName);
      expect(queueSizeAfterRollback).toBe(0);

      if (!rolledBackJobId) {
        throw new Error("Expected rolledBackJobId to be non-null inside tx");
      }
      const rolledBackJob = await boss.getJobById(queueName, rolledBackJobId);
      expect(rolledBackJob).toBeNull();

      // Case B: Commit — insert row + transactional boss.send(), then COMMIT & process via worker.
      const committedJobId = await harness.withTransaction(
        async (txClient, txAdapter) => {
          const jobId = await boss.send(
            queueName,
            { attemptId: "attempt-commit", operationKey: "op-commit" },
            {
              retryLimit: 0,
              expireInSeconds: 300,
              db: txAdapter,
            },
          );
          if (!jobId) {
            throw new Error("pg-boss send returned null jobId");
          }

          await txClient.query(
            "INSERT INTO paid_attempts (id, operation_key, pg_boss_job_id) VALUES ($1, $2, $3)",
            ["attempt-commit", "op-commit", jobId],
          );

          return jobId;
        },
      );

      const committedRows = await harness.pool.query<{
        id: string;
        operation_key: string;
        pg_boss_job_id: string;
      }>("SELECT id, operation_key, pg_boss_job_id FROM paid_attempts");
      expect(committedRows.rows).toEqual([
        {
          id: "attempt-commit",
          operation_key: "op-commit",
          pg_boss_job_id: committedJobId,
        },
      ]);

      const storedJob = await boss.getJobById<{
        attemptId: string;
        operationKey: string;
      }>(queueName, committedJobId);
      expect(storedJob).not.toBeNull();
      expect(storedJob?.id).toBe(committedJobId);
      expect(storedJob?.retryLimit).toBe(0);
      expect(storedJob?.data).toEqual({
        attemptId: "attempt-commit",
        operationKey: "op-commit",
      });

      // Verify a real pg-boss worker picks up and durably completes the exact committed job.
      const processedJob = await new Promise<{
        id: string;
        data: { attemptId: string; operationKey: string };
      }>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error("Timed out waiting for pg-boss worker job pickup"));
        }, 10_000);

        void boss
          .work<{ attemptId: string; operationKey: string }>(
            queueName,
            { batchSize: 1, pollingIntervalSeconds: 0.5 },
            async (jobs) => {
              const job = jobs[0];
              if (!job) {
                return;
              }
              clearTimeout(timeout);
              resolve({ id: job.id, data: job.data });
            },
          )
          .catch((error: unknown) => {
            clearTimeout(timeout);
            reject(error);
          });
      });

      expect(processedJob).toEqual({
        id: committedJobId,
        data: { attemptId: "attempt-commit", operationKey: "op-commit" },
      });

      // Deterministically assert durable state === "completed" in pg-boss.
      const completedJob = await waitForCondition(async () => {
        const job = await boss.getJobById<{
          attemptId: string;
          operationKey: string;
        }>(queueName, committedJobId, { includeArchive: true });
        return job?.state === "completed" ? job : null;
      }, 5_000);
      expect(completedJob.state).toBe("completed");

      // Verify ordered teardown stops worker, drains pg-boss, and drops both schemas cleanly.
      const { suiteSchema, pgBossSchema, connectionString } = harness;
      await harness.teardown();

      // Verify idempotent second teardown call is a safe no-op.
      await expect(harness.teardown()).resolves.toBeUndefined();

      expect(await schemaExists(connectionString, suiteSchema)).toBe(false);
      expect(await schemaExists(connectionString, pgBossSchema)).toBe(false);
    });
  });
});
