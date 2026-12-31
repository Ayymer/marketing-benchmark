import { readFile } from "node:fs/promises";
import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  agentApiKeys,
  approvalTokens,
  authUser,
  brandingDrafts,
  brandProfiles,
  brandSearchSnippets,
  cachedMediaAssets,
  campaigns,
  canonicalJsonStringify,
  clientPoolEstimates,
  collectorCache,
  connectorSecrets,
  createAppDb,
  createPgClient,
  externalCommsItems,
  feeScheduleSnapshots,
  feeSchedules,
  folders,
  getPgConstraintName,
  getPgErrorCode,
  isPgCheckViolation,
  isPgForeignKeyViolation,
  isPgUniqueViolation,
  manualCaptures,
  observations,
  offerCampaigns,
  offers,
  PERCA_MIGRATIONS_DIR,
  PG_SQLSTATE,
  paidOperationAttempts,
  paidOperations,
  parseJsonText,
  priceChartItems,
  projectBrands,
  projects,
  readJsonb,
  runs,
  securityIncidentsItems,
  swipeBoardItems,
  swipeBoards,
  tarifPdfWatches,
  toCanonicalUtcMsIso,
  workspaceMediaSettings,
  workspaceMembers,
  workspaces,
} from "../src/db/index.js";
import {
  getBundledPresetById,
  loadBundledPresets,
  PERCA_PRESETS_DIR,
} from "../src/presets/index.js";
import {
  createPgTestHarness,
  DRIZZLE_MIGRATIONS_TABLE,
  type PgTestHarness,
  resolveTestDatabaseUrl,
} from "../src/testing/pg-harness.js";

const EXPECTED_TABLES = [
  // Tenancy & Auth (8)
  "workspaces",
  "auth_user",
  "auth_session",
  "auth_account",
  "auth_verification",
  "workspace_members",
  "workspace_invites",
  "agent_api_keys",
  // Projects, Runs, Observations, Cache (6)
  "folders",
  "projects",
  "project_brands",
  "runs",
  "observations",
  "collector_cache",
  // Vault & Paid Execution (4)
  "connector_secrets",
  "approval_tokens",
  "paid_operation_attempts",
  "paid_operations",
  // Branding, Offers, Price Chart, Campaigns (7)
  "brand_profiles",
  "brand_search_snippets",
  "branding_drafts",
  "offers",
  "price_chart_items",
  "campaigns",
  "offer_campaigns",
  // Media, Captures, Libraries, Swipe Boards (7)
  "manual_captures",
  "external_comms_items",
  "security_incidents_items",
  "swipe_boards",
  "swipe_board_items",
  "cached_media_assets",
  "workspace_media_settings",
  // B4 Tarifs & Client Pool (4)
  "fee_schedules",
  "tarif_pdf_watches",
  "fee_schedule_snapshots",
  "client_pool_estimates",
] as const;

const GEN_UUID_1 = "11111111-1111-4111-8111-111111111111";
const GEN_UUID_2 = "22222222-2222-4222-8222-222222222222";
const GEN_UUID_3 = "33333333-3333-4333-8333-333333333333";
const GEN_UUID_4 = "44444444-4444-4444-8444-444444444444";

async function listSchemaBaseTables(
  connectionString: string,
  schemaName: string,
): Promise<string[]> {
  const client = createPgClient({ connectionString });
  await client.connect();
  try {
    const res = await client.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = $1
         AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
      [schemaName],
    );
    return res.rows.map((r) => r.table_name);
  } finally {
    await client.end();
  }
}

async function listExistingSchemasFromSet(
  connectionString: string,
  schemaNames: readonly string[],
): Promise<string[]> {
  if (schemaNames.length === 0) {
    return [];
  }
  const client = createPgClient({ connectionString });
  await client.connect();
  try {
    const res = await client.query<{ schema_name: string }>(
      `SELECT schema_name
       FROM information_schema.schemata
       WHERE schema_name = ANY($1::text[])
       ORDER BY schema_name`,
      [schemaNames],
    );
    return res.rows.map((r) => r.schema_name);
  } finally {
    await client.end();
  }
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected operation to reject with a Postgres error.");
}

describe("M1b Postgres 16 full schema baseline & constraints", () => {
  const activeHarnesses: PgTestHarness[] = [];
  const ownedSchemas = new Set<string>();

  function trackHarness(harness: PgTestHarness): PgTestHarness {
    activeHarnesses.push(harness);
    ownedSchemas.add(harness.suiteSchema);
    ownedSchemas.add(harness.pgBossSchema);
    return harness;
  }

  async function createConcurrentHarnesses(
    count: number,
  ): Promise<PgTestHarness[]> {
    const settled = await Promise.allSettled(
      Array.from({ length: count }, () =>
        createPgTestHarness().then((harness) => trackHarness(harness)),
      ),
    );

    const rejected = settled.filter(
      (item): item is PromiseRejectedResult => item.status === "rejected",
    );
    if (rejected.length > 0) {
      throw new AggregateError(
        rejected.map((item) => item.reason),
        `Failed to create ${rejected.length}/${count} concurrent M1b harnesses.`,
      );
    }

    return settled.map(
      (item) => (item as PromiseFulfilledResult<PgTestHarness>).value,
    );
  }

  async function createMigratedHarness(): Promise<PgTestHarness> {
    const harness = trackHarness(await createPgTestHarness());
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    return harness;
  }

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
        "Failed to tear down M1b test harnesses in afterAll",
      );
    }

    // Suite-scoped teardown check: assert only schemas created by THIS suite are gone,
    // so parallel suites (like m1a-pg-harness.test.ts) never collide.
    const leaked = await listExistingSchemasFromSet(resolveTestDatabaseUrl(), [
      ...ownedSchemas,
    ]);
    expect(leaked).toEqual([]);
  });

  describe("1. Migration isolation, idempotency & import.meta.url asset loading", () => {
    it("contains zero hardcoded public schema prefixes and enforces Postgres 16 clauses in 0000_v2_baseline.sql", async () => {
      const sqlText = await readFile(
        path.join(PERCA_MIGRATIONS_DIR, "0000_v2_baseline.sql"),
        "utf8",
      );
      expect(sqlText).not.toMatch(/"public"\./i);
      expect(sqlText).not.toMatch(/\bpublic\./i);
      expect(sqlText).toContain('ON DELETE SET NULL ("folder_id")');
      expect(sqlText).toContain('ON DELETE SET NULL ("linked_offer_id")');
      expect(sqlText).toContain('ON DELETE SET NULL ("project_id")');
      expect(sqlText).toContain('ON DELETE SET NULL ("run_id")');
      expect(sqlText).toContain('ON DELETE SET NULL ("last_attempt_id")');
      expect(sqlText).toContain("GENERATED ALWAYS AS IDENTITY");
      expect(sqlText).toContain("starts_with(");
      expect(sqlText).toContain("IN (0, 1)");
      expect(sqlText).toContain('"owner_generation_token" uuid NOT NULL');
    });

    it("applies 0000_v2_baseline.sql concurrently across 2 isolated suite schemas, reruns idempotently, and puts 0 domain tables in public", async () => {
      const [suiteA, suiteB] = await createConcurrentHarnesses(2);
      if (!suiteA || !suiteB) {
        throw new Error("Expected 2 concurrent harnesses");
      }

      // Concurrent initial migration across two isolated schemas
      await Promise.all([
        suiteA.runMigrations(PERCA_MIGRATIONS_DIR),
        suiteB.runMigrations(PERCA_MIGRATIONS_DIR),
      ]);

      // Idempotent re-run
      await Promise.all([
        suiteA.runMigrations(PERCA_MIGRATIONS_DIR),
        suiteB.runMigrations(PERCA_MIGRATIONS_DIR),
      ]);

      const expectedSorted = [
        ...EXPECTED_TABLES,
        DRIZZLE_MIGRATIONS_TABLE,
      ].sort();

      for (const suite of [suiteA, suiteB]) {
        const suiteTables = await listSchemaBaseTables(
          suite.connectionString,
          suite.suiteSchema,
        );
        expect(suiteTables).toEqual(expectedSorted);

        const journalCount = await suite.pool.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM "${suite.suiteSchema}"."${DRIZZLE_MIGRATIONS_TABLE}"`,
        );
        expect(journalCount.rows[0]?.cnt).toBe(1);
      }

      // Verify zero domain tables leaked into `public`
      const publicTables = await listSchemaBaseTables(
        suiteA.connectionString,
        "public",
      );
      const leakedDomainTables = publicTables.filter((t) =>
        (EXPECTED_TABLES as readonly string[]).includes(t),
      );
      expect(leakedDomainTables).toEqual([]);

      await Promise.all([suiteA.teardown(), suiteB.teardown()]);

      // Shutdown guard: runMigrations / startPgBoss / createListenClient reject after teardown
      await expect(suiteA.runMigrations(PERCA_MIGRATIONS_DIR)).rejects.toThrow(
        /tearing down or already torn down/i,
      );
      await expect(suiteA.startPgBoss()).rejects.toThrow(
        /tearing down or already torn down/i,
      );
      await expect(suiteA.createListenClient()).rejects.toThrow(
        /tearing down or already torn down/i,
      );
    });

    it("loads bundled presets reliably via import.meta.url without process.cwd()", () => {
      expect(PERCA_PRESETS_DIR).toMatch(/packages\/core\/presets$/);
      const presets = loadBundledPresets();
      expect(presets.length).toBeGreaterThanOrEqual(1);
      const demo = getBundledPresetById("fr-retail-banking-demo");
      expect(demo).toBeDefined();
      expect(demo?.country).toBe("FR");
      expect(demo?.brands.map((b) => b.name)).toEqual([
        "BoursoBank",
        "Fortuneo",
        "Hello bank!",
        "Revolut",
        "AXA Banque",
      ]);
    });
  });

  describe("2. Ownership, composite FK, CHECK & UNIQUE negative tests", () => {
    it("enforces all composite ownership FKs (23503), CHECKs (23514), and UNIQUE constraints (23505)", async () => {
      const harness = await createMigratedHarness();
      const db = createAppDb(harness.pool);
      const now = new Date("2026-01-15T10:00:00.000Z");
      const later = new Date("2026-01-15T11:00:00.000Z");

      // Seed 2 workspaces, 3 projects (2 in ws-a, 1 in ws-b), brands, and runs
      await db.insert(workspaces).values([
        { id: "ws-a", slug: "ws-a", name: "Workspace A" },
        { id: "ws-b", slug: "ws-b", name: "Workspace B" },
      ]);
      await db.insert(authUser).values({
        id: "user-1",
        name: "Alice",
        email: "alice@example.com",
      });
      await db.insert(workspaceMembers).values({
        id: "wm-1",
        workspaceId: "ws-a",
        userId: "user-1",
        role: "owner",
        status: "active",
      });
      await db.insert(folders).values([
        { id: "folder-a", workspaceId: "ws-a", name: "Folder A" },
        { id: "folder-b", workspaceId: "ws-b", name: "Folder B" },
      ]);
      await db.insert(projects).values([
        {
          id: "proj-a",
          workspaceId: "ws-a",
          folderId: "folder-a",
          name: "Project A",
        },
        {
          id: "proj-a2",
          workspaceId: "ws-a",
          folderId: "folder-a",
          name: "Project A2",
        },
        {
          id: "proj-b",
          workspaceId: "ws-b",
          folderId: "folder-b",
          name: "Project B",
        },
      ]);
      await db.insert(projectBrands).values([
        {
          id: "brand-a1",
          projectId: "proj-a",
          domain: "boursobank.com",
          name: "BoursoBank",
        },
        {
          id: "brand-a2",
          projectId: "proj-a",
          domain: "fortuneo.fr",
          name: "Fortuneo",
        },
        {
          id: "brand-b1",
          projectId: "proj-b",
          domain: "revolut.com",
          name: "Revolut",
        },
      ]);
      await db.insert(runs).values([
        {
          id: "run-a",
          projectId: "proj-a",
          status: "running",
          layerScope: "layer1",
          inputsSnapshotJson: {},
          startedAt: now,
        },
        {
          id: "run-a2",
          projectId: "proj-a2",
          status: "running",
          layerScope: "layer2_treg",
          inputsSnapshotJson: {},
          startedAt: now,
        },
        {
          id: "run-b",
          projectId: "proj-b",
          status: "running",
          layerScope: "layer1",
          inputsSnapshotJson: {},
          startedAt: now,
        },
      ]);

      // 2a. Cross-workspace project folder -> 23503
      const crossWsFolderErr = await captureError(() =>
        db.insert(projects).values({
          id: "proj-bad-folder",
          workspaceId: "ws-a",
          folderId: "folder-b",
          name: "Bad Folder Link",
        }),
      );
      expect(getPgErrorCode(crossWsFolderErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossWsFolderErr,
          "fk_projects_workspace_folder",
        ),
      ).toBe(true);

      // 2b. Cross-project observations (run from project A + brand from project B) -> 23503
      const crossProjObsErr = await captureError(() =>
        db.insert(observations).values({
          id: "obs-bad-brand",
          projectId: "proj-a",
          runId: "run-a",
          brandId: "brand-b1",
          capability: "meta_ads",
          provider: "treg",
          endpoint: "ads",
          schemaVersion: "1.0",
          status: "ok",
          fetchedAt: now,
        }),
      );
      expect(getPgErrorCode(crossProjObsErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossProjObsErr,
          "fk_observations_project_brand",
        ),
      ).toBe(true);

      // Cross-project observations (brand from project A + run from project B) -> 23503
      const crossProjObsRunErr = await captureError(() =>
        db.insert(observations).values({
          id: "obs-bad-run",
          projectId: "proj-a",
          runId: "run-b",
          brandId: "brand-a1",
          capability: "meta_ads",
          provider: "treg",
          endpoint: "ads",
          schemaVersion: "1.0",
          status: "ok",
          fetchedAt: now,
        }),
      );
      expect(getPgErrorCode(crossProjObsRunErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossProjObsRunErr,
          "fk_observations_project_run",
        ),
      ).toBe(true);

      // Valid observation + duplicate task key -> 23505
      await db.insert(observations).values({
        id: "obs-1",
        projectId: "proj-a",
        runId: "run-a",
        brandId: "brand-a1",
        capability: "website_crawl",
        provider: "layer1",
        endpoint: "home",
        schemaVersion: "1.0",
        status: "ok",
        fetchedAt: now,
      });
      const dupObsErr = await captureError(() =>
        db.insert(observations).values({
          id: "obs-2",
          projectId: "proj-a",
          runId: "run-a",
          brandId: "brand-a1",
          capability: "website_crawl",
          provider: "layer1",
          endpoint: "home",
          schemaVersion: "1.0",
          status: "ok",
          fetchedAt: later,
        }),
      );
      expect(getPgErrorCode(dupObsErr)).toBe(PG_SQLSTATE.UNIQUE_VIOLATION);
      expect(isPgUniqueViolation(dupObsErr, "uq_observations_task_key")).toBe(
        true,
      );

      // 2c. Cross-brand offer_campaigns (offer from brand-a1 + campaign from brand-a2) -> 23503
      await db.insert(offers).values([
        {
          id: "offer-a1",
          projectId: "proj-a",
          brandId: "brand-a1",
          title: "Metal Card",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "offer-b1",
          projectId: "proj-b",
          brandId: "brand-b1",
          title: "Revolut Ultra",
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await db.insert(campaigns).values([
        {
          id: "camp-a1",
          projectId: "proj-a",
          brandId: "brand-a1",
          name: "Bourso Summer",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "camp-a2",
          projectId: "proj-a",
          brandId: "brand-a2",
          name: "Fortuneo Fosfo",
          createdAt: now,
          updatedAt: now,
        },
      ]);
      // Same brand succeeds
      await db.insert(offerCampaigns).values({
        brandId: "brand-a1",
        offerId: "offer-a1",
        campaignId: "camp-a1",
      });
      // Cross-brand fails regardless of which brandId is supplied
      const crossBrandLinkErr1 = await captureError(() =>
        db.insert(offerCampaigns).values({
          brandId: "brand-a1",
          offerId: "offer-a1",
          campaignId: "camp-a2",
        }),
      );
      expect(getPgErrorCode(crossBrandLinkErr1)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossBrandLinkErr1,
          "fk_offer_campaigns_brand_campaign",
        ),
      ).toBe(true);

      const crossBrandLinkErr2 = await captureError(() =>
        db.insert(offerCampaigns).values({
          brandId: "brand-a2",
          offerId: "offer-a1",
          campaignId: "camp-a2",
        }),
      );
      expect(getPgErrorCode(crossBrandLinkErr2)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossBrandLinkErr2,
          "fk_offer_campaigns_brand_offer",
        ),
      ).toBe(true);

      // 2d. fee_schedules CHECK & composite FKs
      // Non-benchmark with brand_id = NULL -> 23514
      const nonBenchmarkNullBrandErr = await captureError(() =>
        db.insert(feeSchedules).values({
          id: "fs-bad-null",
          projectId: "proj-a",
          brandId: null,
          bankName: "Unknown Bank",
          offerName: "Standard",
          isMarketBenchmark: false,
          createdAt: now,
          updatedAt: now,
        }),
      );
      expect(getPgErrorCode(nonBenchmarkNullBrandErr)).toBe(
        PG_SQLSTATE.CHECK_VIOLATION,
      );
      expect(
        isPgCheckViolation(
          nonBenchmarkNullBrandErr,
          "chk_fee_schedules_benchmark_or_brand",
        ),
      ).toBe(true);

      // Benchmark with brand_id = NULL -> ACCEPTED
      await db.insert(feeSchedules).values({
        id: "fs-bench-null",
        projectId: "proj-a",
        brandId: null,
        bankName: "Market Avg FR",
        offerName: "Panier moyen CCSF",
        isMarketBenchmark: true,
        syncKey: null,
        createdBy: "agent",
        createdAt: now,
        updatedAt: now,
      });

      // Benchmark with project-owned brand_id -> ACCEPTED (B4 policy!)
      await db.insert(feeSchedules).values({
        id: "fs-bench-brand",
        projectId: "proj-a",
        brandId: "brand-a1",
        bankName: "BoursoBank",
        offerName: "Welcome (Benchmark)",
        isMarketBenchmark: true,
        syncKey: null,
        createdAt: now,
        updatedAt: now,
      });

      // Cross-project fee_schedules.brand_id -> 23503
      const crossProjFsBrandErr = await captureError(() =>
        db.insert(feeSchedules).values({
          id: "fs-bad-brand",
          projectId: "proj-a",
          brandId: "brand-b1",
          bankName: "Revolut",
          offerName: "Cross Project",
          isMarketBenchmark: false,
          createdAt: now,
          updatedAt: now,
        }),
      );
      expect(getPgErrorCode(crossProjFsBrandErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossProjFsBrandErr,
          "fk_fee_schedules_project_brand",
        ),
      ).toBe(true);

      // Cross-project fee_schedules.linked_offer_id -> 23503
      const crossProjLinkedOfferErr = await captureError(() =>
        db.insert(feeSchedules).values({
          id: "fs-bad-offer",
          projectId: "proj-a",
          brandId: "brand-a1",
          bankName: "BoursoBank",
          offerName: "Bad Linked Offer",
          isMarketBenchmark: false,
          linkedOfferId: "offer-b1",
          createdAt: now,
          updatedAt: now,
        }),
      );
      expect(getPgErrorCode(crossProjLinkedOfferErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossProjLinkedOfferErr,
          "fk_fee_schedules_project_linked_offer",
        ),
      ).toBe(true);

      // Partial unique index on (project_id, sync_key) WHERE sync_key IS NOT NULL -> 23505 on duplicate non-null
      await db.insert(feeSchedules).values({
        id: "fs-sync-1",
        projectId: "proj-a",
        brandId: "brand-a1",
        bankName: "BoursoBank",
        offerName: "Ultim",
        syncKey: "datagouv:boursobank:ultim",
        createdAt: now,
        updatedAt: now,
      });
      const dupSyncKeyErr = await captureError(() =>
        db.insert(feeSchedules).values({
          id: "fs-sync-2",
          projectId: "proj-a",
          brandId: "brand-a1",
          bankName: "BoursoBank",
          offerName: "Ultim Dup",
          syncKey: "datagouv:boursobank:ultim",
          createdAt: now,
          updatedAt: now,
        }),
      );
      expect(getPgErrorCode(dupSyncKeyErr)).toBe(PG_SQLSTATE.UNIQUE_VIOLATION);
      expect(
        isPgUniqueViolation(
          dupSyncKeyErr,
          "idx_fee_schedules_project_sync_key",
        ),
      ).toBe(true);

      // 2e. Cross-project fee_schedule_snapshots -> 23503
      const crossProjSnapErr = await captureError(() =>
        db.insert(feeScheduleSnapshots).values({
          id: "snap-cross-proj",
          projectId: "proj-b",
          feeScheduleId: "fs-sync-1",
          brandId: "brand-b1",
          capturedAt: now,
          sourceType: "manual",
          feesJson: { monthlySubscriptionEur: 0 },
        }),
      );
      expect(getPgErrorCode(crossProjSnapErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossProjSnapErr,
          "fk_fee_schedule_snapshots_project_schedule",
        ),
      ).toBe(true);

      // 2f. Paid tables run ownership & composite FK enforcement (P0.1)
      await db.insert(paidOperationAttempts).values([
        {
          id: "att-a-op1",
          workspaceId: "ws-a",
          operationKey: "op-key-1",
          approvalTokenId: "tok-1",
          projectId: "proj-a",
          runId: "run-a",
          ownerGenerationToken: GEN_UUID_1,
          status: "reserved",
          idempotencyKey: "idem-1",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          leaseExpiresAt: later,
        },
        {
          id: "att-b-op1",
          workspaceId: "ws-b",
          operationKey: "op-key-1",
          approvalTokenId: "tok-2",
          projectId: "proj-b",
          runId: "run-b",
          ownerGenerationToken: GEN_UUID_2,
          status: "reserved",
          idempotencyKey: "idem-2",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-2",
          reservedAt: now,
          leaseExpiresAt: later,
        },
      ]);

      // Cross-project run_id on paid_operation_attempts -> 23503
      const attCrossProjRunErr = await captureError(() =>
        db.insert(paidOperationAttempts).values({
          id: "att-cross-proj-run",
          workspaceId: "ws-a",
          operationKey: "op-cross-proj",
          approvalTokenId: "tok-cross-proj",
          projectId: "proj-a",
          runId: "run-a2", // belongs to proj-a2, not proj-a
          ownerGenerationToken: GEN_UUID_3,
          status: "reserved",
          idempotencyKey: "idem-cp",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          leaseExpiresAt: later,
        }),
      );
      expect(getPgErrorCode(attCrossProjRunErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          attCrossProjRunErr,
          "fk_paid_op_attempts_project_run",
        ),
      ).toBe(true);

      // Cross-workspace run_id on paid_operation_attempts -> 23503
      const attCrossWsRunErr = await captureError(() =>
        db.insert(paidOperationAttempts).values({
          id: "att-cross-ws-run",
          workspaceId: "ws-a",
          operationKey: "op-cross-ws",
          approvalTokenId: "tok-cross-ws",
          projectId: "proj-a",
          runId: "run-b", // belongs to ws-b/proj-b
          ownerGenerationToken: GEN_UUID_3,
          status: "reserved",
          idempotencyKey: "idem-cw",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          leaseExpiresAt: later,
        }),
      );
      expect(getPgErrorCode(attCrossWsRunErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          attCrossWsRunErr,
          "fk_paid_op_attempts_project_run",
        ),
      ).toBe(true);

      // (project_id = NULL, run_id = validRun) bypass on paid_operation_attempts -> 23514
      const attNullProjRunBypassErr = await captureError(() =>
        db.insert(paidOperationAttempts).values({
          id: "att-null-proj-bypass",
          workspaceId: "ws-a",
          operationKey: "op-null-proj",
          approvalTokenId: "tok-null-proj",
          projectId: null,
          runId: "run-b",
          ownerGenerationToken: GEN_UUID_3,
          status: "reserved",
          idempotencyKey: "idem-np",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          leaseExpiresAt: later,
        }),
      );
      expect(getPgErrorCode(attNullProjRunBypassErr)).toBe(
        PG_SQLSTATE.CHECK_VIOLATION,
      );
      expect(
        isPgCheckViolation(
          attNullProjRunBypassErr,
          "chk_paid_op_attempts_run_requires_project",
        ),
      ).toBe(true);

      // Non-UUID owner_generation_token rejected by Postgres uuid type (22P02)
      const attInvalidUuidErr = await captureError(() =>
        db.insert(paidOperationAttempts).values({
          id: "att-bad-uuid",
          workspaceId: "ws-a",
          operationKey: "op-bad-uuid",
          approvalTokenId: "tok-bad-uuid",
          projectId: "proj-a",
          runId: "run-a",
          ownerGenerationToken: "not-a-valid-uuid",
          status: "reserved",
          idempotencyKey: "idem-uuid",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          leaseExpiresAt: later,
        }),
      );
      expect(getPgErrorCode(attInvalidUuidErr)).toBe("22P02");

      // Cross-project run_id on paid_operations -> 23503
      const opCrossProjRunErr = await captureError(() =>
        db.insert(paidOperations).values({
          workspaceId: "ws-a",
          operationKey: "op-cross-proj",
          endpoint: "meta_ads",
          metaPageId: "12345",
          country: "FR",
          projectId: "proj-a",
          runId: "run-a2",
          idempotencyKey: "idem-op-cp",
          status: "in_flight",
          startedAt: now,
          updatedAt: now,
          expiresAt: later,
        }),
      );
      expect(getPgErrorCode(opCrossProjRunErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          opCrossProjRunErr,
          "fk_paid_operations_project_run",
        ),
      ).toBe(true);

      // Cross-workspace run_id on paid_operations -> 23503
      const opCrossWsRunErr = await captureError(() =>
        db.insert(paidOperations).values({
          workspaceId: "ws-a",
          operationKey: "op-cross-ws",
          endpoint: "meta_ads",
          metaPageId: "12345",
          country: "FR",
          projectId: "proj-a",
          runId: "run-b",
          idempotencyKey: "idem-op-cw",
          status: "in_flight",
          startedAt: now,
          updatedAt: now,
          expiresAt: later,
        }),
      );
      expect(getPgErrorCode(opCrossWsRunErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          opCrossWsRunErr,
          "fk_paid_operations_project_run",
        ),
      ).toBe(true);

      // (project_id = NULL, run_id = validRun) bypass on paid_operations -> 23514
      const opNullProjRunBypassErr = await captureError(() =>
        db.insert(paidOperations).values({
          workspaceId: "ws-a",
          operationKey: "op-null-proj",
          endpoint: "meta_ads",
          metaPageId: "12345",
          country: "FR",
          projectId: null,
          runId: "run-b",
          idempotencyKey: "idem-op-np",
          status: "in_flight",
          startedAt: now,
          updatedAt: now,
          expiresAt: later,
        }),
      );
      expect(getPgErrorCode(opNullProjRunBypassErr)).toBe(
        PG_SQLSTATE.CHECK_VIOLATION,
      );
      expect(
        isPgCheckViolation(
          opNullProjRunBypassErr,
          "chk_paid_operations_run_requires_project",
        ),
      ).toBe(true);

      // Cross-workspace last_attempt_id -> 23503
      const crossWsAttemptErr = await captureError(() =>
        db.insert(paidOperations).values({
          workspaceId: "ws-a",
          operationKey: "op-key-1",
          endpoint: "meta_ads",
          metaPageId: "12345",
          country: "FR",
          projectId: "proj-a",
          runId: "run-a",
          lastAttemptId: "att-b-op1",
          idempotencyKey: "idem-1",
          status: "in_flight",
          startedAt: now,
          updatedAt: now,
          expiresAt: later,
        }),
      );
      expect(getPgErrorCode(crossWsAttemptErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          crossWsAttemptErr,
          "fk_paid_operations_last_attempt",
        ),
      ).toBe(true);

      // Mismatched operation_key for same workspace -> 23503
      const mismatchedOpKeyErr = await captureError(() =>
        db.insert(paidOperations).values({
          workspaceId: "ws-a",
          operationKey: "op-key-OTHER",
          endpoint: "meta_ads",
          metaPageId: "12345",
          country: "FR",
          projectId: "proj-a",
          runId: "run-a",
          lastAttemptId: "att-a-op1",
          idempotencyKey: "idem-other",
          status: "in_flight",
          startedAt: now,
          updatedAt: now,
          expiresAt: later,
        }),
      );
      expect(getPgErrorCode(mismatchedOpKeyErr)).toBe(
        PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
      );
      expect(
        isPgForeignKeyViolation(
          mismatchedOpKeyErr,
          "fk_paid_operations_last_attempt",
        ),
      ).toBe(true);

      // Duplicate paid_operation_attempts for same (approval_token_id, operation_key) -> 23505
      const dupAttemptErr = await captureError(() =>
        db.insert(paidOperationAttempts).values({
          id: "att-a-op1-dup",
          workspaceId: "ws-a",
          operationKey: "op-key-1",
          approvalTokenId: "tok-1",
          projectId: "proj-a",
          runId: "run-a",
          ownerGenerationToken: GEN_UUID_4,
          status: "reserved",
          idempotencyKey: "idem-dup",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          leaseExpiresAt: later,
        }),
      );
      expect(getPgErrorCode(dupAttemptErr)).toBe(PG_SQLSTATE.UNIQUE_VIOLATION);
      expect(
        isPgUniqueViolation(dupAttemptErr, "uq_paid_op_attempts_token_key"),
      ).toBe(true);

      // 2g. Duplicate client_pool_estimates for same (project_id, brand_id) -> 23505
      await db.insert(clientPoolEstimates).values({
        id: "cpe-1",
        projectId: "proj-a",
        brandId: "brand-a1",
        createdBy: "agent",
        computedAt: now,
        updatedAt: now,
      });
      const dupCpeErr = await captureError(() =>
        db.insert(clientPoolEstimates).values({
          id: "cpe-2",
          projectId: "proj-a",
          brandId: "brand-a1",
          computedAt: later,
          updatedAt: later,
        }),
      );
      expect(getPgErrorCode(dupCpeErr)).toBe(PG_SQLSTATE.UNIQUE_VIOLATION);
      expect(
        isPgUniqueViolation(
          dupCpeErr,
          "idx_client_pool_estimates_unique_brand",
        ),
      ).toBe(true);

      // 2h. PAT prefix CHECK (P0.2: starts_with rejects SQL `_` wildcard bypass) & connector_secrets key_version IN (0, 1)
      const badPatErr = await captureError(() =>
        db.insert(agentApiKeys).values({
          id: "pat-bad",
          workspaceId: "ws-a",
          userId: "user-1",
          name: "Bad Prefix",
          keyPrefix: "sk_live_1234",
          keyHashSha256: "a".repeat(64),
          scopesJson: ["agent:read"],
        }),
      );
      expect(getPgErrorCode(badPatErr)).toBe(PG_SQLSTATE.CHECK_VIOLATION);
      expect(isPgCheckViolation(badPatErr, "chk_agent_api_keys_prefix")).toBe(
        true,
      );

      // SQL LIKE `_` wildcard bypass attempt MUST be rejected by starts_with()!
      const wildcardBypassPatErr = await captureError(() =>
        db.insert(agentApiKeys).values({
          id: "pat-wildcard-bypass",
          workspaceId: "ws-a",
          userId: "user-1",
          name: "Wildcard Bypass",
          keyPrefix: "prcXpatY1234",
          keyHashSha256: "e".repeat(64),
          scopesJson: ["agent:read"],
        }),
      );
      expect(getPgErrorCode(wildcardBypassPatErr)).toBe(
        PG_SQLSTATE.CHECK_VIOLATION,
      );
      expect(
        isPgCheckViolation(wildcardBypassPatErr, "chk_agent_api_keys_prefix"),
      ).toBe(true);

      await db.insert(agentApiKeys).values({
        id: "pat-ok",
        workspaceId: "ws-a",
        userId: "user-1",
        name: "Perche Agent",
        keyPrefix: "prc_pat_ab12cd34",
        keyHashSha256: "b".repeat(64),
        scopesJson: ["agent:read", "agent:draft"],
      });

      // key_version = 0 (legacy AAD) and key_version = 1 (workspace AAD) both accepted
      await db.insert(connectorSecrets).values([
        {
          id: "sec-legacy",
          workspaceId: "ws-a",
          secretKey: "treg_api_key_legacy",
          provider: "treg",
          keyVersion: 0,
          ciphertextB64: "Y2lwaGVy",
          ivB64: "aXY=",
          authTagB64: "dGFn",
          fingerprintSha256: "c".repeat(64),
          hintLast4: "9876",
          updatedAt: now,
        },
        {
          id: "sec-v1",
          workspaceId: "ws-a",
          secretKey: "treg_api_key_v1",
          provider: "treg",
          keyVersion: 1,
          ciphertextB64: "Y2lwaGVy",
          ivB64: "aXY=",
          authTagB64: "dGFn",
          fingerprintSha256: "d".repeat(64),
          hintLast4: "1234",
          updatedAt: now,
        },
      ]);

      // key_version = -1 AND key_version = 2 MUST BOTH be rejected (P0.2)
      for (const badVersion of [-1, 2]) {
        const badKeyVerErr = await captureError(() =>
          db.insert(connectorSecrets).values({
            id: `sec-bad-${badVersion}`,
            workspaceId: "ws-a",
            secretKey: `bad_key_${badVersion}`,
            provider: "treg",
            keyVersion: badVersion,
            ciphertextB64: "Y2lwaGVy",
            ivB64: "aXY=",
            authTagB64: "dGFn",
            fingerprintSha256: "f".repeat(64),
            hintLast4: "0000",
            updatedAt: now,
          }),
        );
        expect(getPgErrorCode(badKeyVerErr)).toBe(PG_SQLSTATE.CHECK_VIOLATION);
        expect(
          isPgCheckViolation(badKeyVerErr, "chk_connector_secrets_key_version"),
        ).toBe(true);
        expect(getPgConstraintName(badKeyVerErr)).toBe(
          "chk_connector_secrets_key_version",
        );
      }

      await harness.teardown();
    });
  });

  describe("3. Cascade & column-specific ON DELETE SET NULL semantics", () => {
    it("enforces folder/offer/run/attempt SET NULL, fee_schedule cascade, project cascade with paid_operations retention, and workspace cascade", async () => {
      const harness = await createMigratedHarness();
      const db = createAppDb(harness.pool);
      const now = new Date("2026-02-01T09:00:00.000Z");
      const later = new Date("2026-02-01T10:00:00.000Z");

      await db.insert(workspaces).values({
        id: "ws-1",
        slug: "ws-1",
        name: "Primary Workspace",
      });
      await db.insert(folders).values({
        id: "fold-1",
        workspaceId: "ws-1",
        name: "Banking",
      });
      await db.insert(projects).values({
        id: "proj-1",
        workspaceId: "ws-1",
        folderId: "fold-1",
        name: "FR Banking",
      });
      await db.insert(projectBrands).values({
        id: "brand-1",
        projectId: "proj-1",
        domain: "boursobank.com",
        name: "BoursoBank",
      });
      await db.insert(runs).values([
        {
          id: "run-1",
          projectId: "proj-1",
          status: "completed",
          layerScope: "layer2_treg",
          inputsSnapshotJson: {},
          startedAt: now,
        },
        {
          id: "run-solo-del",
          projectId: "proj-1",
          status: "completed",
          layerScope: "layer2_treg",
          inputsSnapshotJson: {},
          startedAt: now,
        },
      ]);
      await db.insert(observations).values({
        id: "obs-1",
        projectId: "proj-1",
        runId: "run-1",
        brandId: "brand-1",
        capability: "meta_ads",
        provider: "treg",
        endpoint: "ads",
        schemaVersion: "1.0",
        status: "ok",
        fetchedAt: now,
      });
      await db.insert(brandProfiles).values({
        brandId: "brand-1",
        updatedAt: now,
      });
      await db.insert(brandSearchSnippets).values({
        id: "snip-1",
        projectId: "proj-1",
        brandId: "brand-1",
        query: "boursobank",
        capturedDate: "2026-02-01",
        url: "https://boursobank.com",
        snippet: "Online bank",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(brandingDrafts).values({
        id: "draft-1",
        projectId: "proj-1",
        brandId: "brand-1",
        baseSnapshotFingerprint: "fp-abc",
        createdAt: now,
      });
      await db.insert(offers).values({
        id: "off-1",
        projectId: "proj-1",
        brandId: "brand-1",
        title: "Bourso Ultim",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(priceChartItems).values({
        id: "pci-1",
        projectId: "proj-1",
        brandId: "brand-1",
        metricKey: "card_fee",
        metricLabel: "Card Fee",
        valueText: "0 EUR",
        updatedAt: now,
      });
      await db.insert(campaigns).values({
        id: "camp-1",
        projectId: "proj-1",
        brandId: "brand-1",
        name: "Ultim Video",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(offerCampaigns).values({
        brandId: "brand-1",
        offerId: "off-1",
        campaignId: "camp-1",
      });
      await db.insert(manualCaptures).values({
        id: "cap-1",
        projectId: "proj-1",
        brandId: "brand-1",
        section: "flows",
        slotKey: "step-1",
        title: "Landing",
        fileName: "landing.png",
        storedRelPath: "captures/proj-1/brand-1/cap-1.png",
        contentSha256: "e".repeat(64),
        mimeType: "image/png",
        sizeBytes: 12345,
        createdAt: now,
      });
      await db.insert(externalCommsItems).values({
        id: "ec-1",
        projectId: "proj-1",
        brandId: "brand-1",
        title: "Press release",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(securityIncidentsItems).values({
        id: "si-1",
        projectId: "proj-1",
        brandId: "brand-1",
        title: "Maintenance window",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(swipeBoards).values({
        id: "sb-1",
        projectId: "proj-1",
        name: "Top Hooks",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(swipeBoardItems).values({
        id: "sbi-1",
        boardId: "sb-1",
        projectId: "proj-1",
        brandId: "brand-1",
        itemType: "campaign",
        refId: "camp-1",
        title: "Ultim Video",
        createdAt: now,
      });
      await db.insert(feeSchedules).values([
        {
          id: "fs-1",
          projectId: "proj-1",
          brandId: "brand-1",
          bankName: "BoursoBank",
          offerName: "Ultim",
          linkedOfferId: "off-1",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "fs-2",
          projectId: "proj-1",
          brandId: "brand-1",
          bankName: "BoursoBank",
          offerName: "Metal",
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await db.insert(feeScheduleSnapshots).values([
        {
          id: "snap-1",
          feeScheduleId: "fs-1",
          projectId: "proj-1",
          brandId: "brand-1",
          capturedAt: now,
          sourceType: "manual",
          feesJson: { monthlySubscriptionEur: 0 },
        },
        {
          id: "snap-2",
          feeScheduleId: "fs-2",
          projectId: "proj-1",
          brandId: "brand-1",
          capturedAt: now,
          sourceType: "manual",
          feesJson: { monthlySubscriptionEur: 9.9 },
        },
      ]);
      await db.insert(tarifPdfWatches).values({
        id: "watch-1",
        projectId: "proj-1",
        brandId: "brand-1",
        label: "Brochure 2026",
        pdfUrl: "https://boursobank.com/tarifs.pdf",
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(approvalTokens).values({
        tokenId: "tok-1",
        workspaceId: "ws-1",
        projectId: "proj-1",
        endpoint: "meta_ads",
        inputsHash: "hash-1",
        credentialFingerprint: "fp-1",
        quotedTotalUsd: 0.05,
        unitPriceMicro: 50_000,
        uncachedTargetsJson: '[{"brandId":"brand-1"}]',
        expiresAt: later,
      });
      await db.insert(paidOperationAttempts).values([
        {
          id: "att-1",
          workspaceId: "ws-1",
          operationKey: "op-1",
          approvalTokenId: "tok-1",
          projectId: "proj-1",
          runId: "run-1",
          ownerGenerationToken: GEN_UUID_1,
          status: "completed",
          idempotencyKey: "idem-1",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          dispatchedAt: now,
          completedAt: later,
          leaseExpiresAt: later,
        },
        {
          id: "att-solo-run",
          workspaceId: "ws-1",
          operationKey: "op-solo-run",
          approvalTokenId: "tok-solo",
          projectId: "proj-1",
          runId: "run-solo-del",
          ownerGenerationToken: GEN_UUID_2,
          status: "completed",
          idempotencyKey: "idem-solo",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          dispatchedAt: now,
          completedAt: later,
          leaseExpiresAt: later,
        },
        {
          id: "att-del-test",
          workspaceId: "ws-1",
          operationKey: "op-del-attempt",
          approvalTokenId: "tok-del-att",
          projectId: "proj-1",
          runId: "run-1",
          ownerGenerationToken: GEN_UUID_3,
          status: "failed_not_charged",
          idempotencyKey: "idem-del-att",
          unitPriceMicro: 50_000,
          credentialFingerprint: "fp-1",
          reservedAt: now,
          leaseExpiresAt: later,
        },
      ]);
      await db.insert(paidOperations).values([
        {
          workspaceId: "ws-1",
          operationKey: "op-1",
          endpoint: "meta_ads",
          metaPageId: "999",
          country: "FR",
          projectId: "proj-1",
          runId: "run-1",
          approvalTokenId: "tok-1",
          lastAttemptId: "att-1",
          idempotencyKey: "idem-1",
          status: "completed",
          startedAt: now,
          updatedAt: later,
          expiresAt: later,
        },
        {
          workspaceId: "ws-1",
          operationKey: "op-solo-run",
          endpoint: "meta_ads",
          metaPageId: "999",
          country: "FR",
          projectId: "proj-1",
          runId: "run-solo-del",
          approvalTokenId: "tok-solo",
          lastAttemptId: "att-solo-run",
          idempotencyKey: "idem-solo",
          status: "completed",
          startedAt: now,
          updatedAt: later,
          expiresAt: later,
        },
        {
          workspaceId: "ws-1",
          operationKey: "op-del-attempt",
          endpoint: "meta_ads",
          metaPageId: "999",
          country: "FR",
          projectId: "proj-1",
          runId: "run-1",
          approvalTokenId: "tok-del-att",
          lastAttemptId: "att-del-test",
          idempotencyKey: "idem-del-att",
          status: "failed_not_charged",
          startedAt: now,
          updatedAt: later,
          expiresAt: later,
        },
      ]);

      // 3a. Deleting folder nulls ONLY projects.folder_id while preserving workspace_id NOT NULL
      await db.delete(folders).where(eq(folders.id, "fold-1"));
      const [projAfterFolderDel] = await db
        .select()
        .from(projects)
        .where(eq(projects.id, "proj-1"));
      expect(projAfterFolderDel?.folderId).toBeNull();
      expect(projAfterFolderDel?.workspaceId).toBe("ws-1");

      // 3b. Deleting offer nulls ONLY fee_schedules.linked_offer_id while preserving project_id NOT NULL
      await db.delete(offers).where(eq(offers.id, "off-1"));
      const [fsAfterOfferDel] = await db
        .select()
        .from(feeSchedules)
        .where(eq(feeSchedules.id, "fs-1"));
      expect(fsAfterOfferDel?.linkedOfferId).toBeNull();
      expect(fsAfterOfferDel?.projectId).toBe("proj-1");

      // 3c. Deleting a single run nulls ONLY run_id on paid_operations & paid_operation_attempts while preserving project_id
      await db.delete(runs).where(eq(runs.id, "run-solo-del"));
      const [opAfterRunDel] = await db
        .select()
        .from(paidOperations)
        .where(eq(paidOperations.operationKey, "op-solo-run"));
      expect(opAfterRunDel?.runId).toBeNull();
      expect(opAfterRunDel?.projectId).toBe("proj-1");
      expect(opAfterRunDel?.workspaceId).toBe("ws-1");

      const [attAfterRunDel] = await db
        .select()
        .from(paidOperationAttempts)
        .where(eq(paidOperationAttempts.id, "att-solo-run"));
      expect(attAfterRunDel?.runId).toBeNull();
      expect(attAfterRunDel?.projectId).toBe("proj-1");
      expect(attAfterRunDel?.workspaceId).toBe("ws-1");

      // 3d. Deleting a referenced paid_operation_attempts row nulls ONLY paid_operations.last_attempt_id
      await db
        .delete(paidOperationAttempts)
        .where(eq(paidOperationAttempts.id, "att-del-test"));
      const [opAfterAttemptDel] = await db
        .select()
        .from(paidOperations)
        .where(eq(paidOperations.operationKey, "op-del-attempt"));
      expect(opAfterAttemptDel?.lastAttemptId).toBeNull();
      expect(opAfterAttemptDel?.workspaceId).toBe("ws-1");
      expect(opAfterAttemptDel?.operationKey).toBe("op-del-attempt");

      // 3e. Deleting fee_schedule cascades fee_schedule_snapshots
      await db.delete(feeSchedules).where(eq(feeSchedules.id, "fs-1"));
      const remainingSnaps = await db.select().from(feeScheduleSnapshots);
      expect(remainingSnaps.map((s) => s.id)).toEqual(["snap-2"]);

      // 3f. Deleting project cascades child domain tables AND runs while preserving paid_operations & paid_operation_attempts
      //     with BOTH project_id = NULL and run_id = NULL (no FK or CHECK conflict!)
      await db.delete(projects).where(eq(projects.id, "proj-1"));

      expect(await db.select().from(projectBrands)).toHaveLength(0);
      expect(await db.select().from(runs)).toHaveLength(0);
      expect(await db.select().from(observations)).toHaveLength(0);
      expect(await db.select().from(campaigns)).toHaveLength(0);
      expect(await db.select().from(swipeBoards)).toHaveLength(0);
      expect(await db.select().from(swipeBoardItems)).toHaveLength(0);
      expect(await db.select().from(feeSchedules)).toHaveLength(0);
      expect(await db.select().from(feeScheduleSnapshots)).toHaveLength(0);
      expect(await db.select().from(approvalTokens)).toHaveLength(0);

      const retainedPaidOps = await db
        .select()
        .from(paidOperations)
        .where(eq(paidOperations.operationKey, "op-1"));
      expect(retainedPaidOps).toHaveLength(1);
      expect(retainedPaidOps[0]?.workspaceId).toBe("ws-1");
      expect(retainedPaidOps[0]?.projectId).toBeNull();
      expect(retainedPaidOps[0]?.runId).toBeNull();
      expect(retainedPaidOps[0]?.lastAttemptId).toBe("att-1");

      const retainedAttempts = await db
        .select()
        .from(paidOperationAttempts)
        .where(eq(paidOperationAttempts.id, "att-1"));
      expect(retainedAttempts).toHaveLength(1);
      expect(retainedAttempts[0]?.workspaceId).toBe("ws-1");
      expect(retainedAttempts[0]?.projectId).toBeNull();
      expect(retainedAttempts[0]?.runId).toBeNull();
      expect(retainedAttempts[0]?.approvalTokenId).toBe("tok-1");

      // 3g. Deleting workspace with folder + project + media + cache + paid_ops cascades cleanly
      await db.insert(folders).values({
        id: "fold-2",
        workspaceId: "ws-1",
        name: "Temp Folder",
      });
      await db.insert(projects).values({
        id: "proj-2",
        workspaceId: "ws-1",
        folderId: "fold-2",
        name: "Temp Project",
      });
      await db.insert(workspaceMediaSettings).values({
        workspaceId: "ws-1",
        updatedAt: now,
      });
      await db.insert(cachedMediaAssets).values({
        id: "media-1",
        workspaceId: "ws-1",
        contentSha256: "f".repeat(64),
        sourceUrl: "https://example.com/ad.jpg",
        localRelPath: "ff/media-1.jpg",
        mimeType: "image/jpeg",
        mediaKind: "image",
        createdAt: now,
      });
      await db.insert(collectorCache).values({
        workspaceId: "ws-1",
        cacheKey: "cache:1",
        capability: "home",
        provider: "layer1",
        domain: "boursobank.com",
        payloadJson: { ok: true },
        fetchedAt: now,
        expiresAt: later,
      });

      await db.delete(workspaces).where(eq(workspaces.id, "ws-1"));
      expect(await db.select().from(folders)).toHaveLength(0);
      expect(await db.select().from(projects)).toHaveLength(0);
      expect(await db.select().from(paidOperations)).toHaveLength(0);
      expect(await db.select().from(paidOperationAttempts)).toHaveLength(0);
      expect(await db.select().from(cachedMediaAssets)).toHaveLength(0);
      expect(await db.select().from(workspaceMediaSettings)).toHaveLength(0);
      expect(await db.select().from(collectorCache)).toHaveLength(0);

      await harness.teardown();
    });
  });

  describe("4. Ordering, JSONB, nullable boolean, canonical text, error classifiers & resetTables fidelity", () => {
    it("preserves snapshot seq order, nullable boolean tri-state, created_by defaults, exact text key order, hardened helpers, and clean resetTables", async () => {
      const harness = await createMigratedHarness();
      const db = createAppDb(harness.pool);
      const identicalTs = new Date("2026-03-01T12:00:00.000Z");
      const laterTs = new Date("2026-03-01T13:00:00.000Z");

      await db.insert(workspaces).values({
        id: "ws-ord",
        slug: "ws-ord",
        name: "Ordering Workspace",
      });
      await db.insert(projects).values({
        id: "proj-ord",
        workspaceId: "ws-ord",
        name: "Ordering Project",
      });
      await db.insert(projectBrands).values({
        id: "brand-ord",
        projectId: "proj-ord",
        domain: "boursobank.com",
        name: "BoursoBank",
        aliasesJson: ["Boursorama", "Bourso"],
        overridesJson: { entryUrl: "https://boursobank.com", rank: 1 },
      });

      // 4a. Nullable boolean tri-state & created_by audit column on fee_schedules + client_pool_estimates
      await db.insert(feeSchedules).values([
        {
          id: "fs-true",
          projectId: "proj-ord",
          brandId: "brand-ord",
          bankName: "BoursoBank",
          offerName: "ATM True",
          freeEurAtmUnlimited: true,
          createdAt: identicalTs,
          updatedAt: identicalTs,
        },
        {
          id: "fs-false",
          projectId: "proj-ord",
          brandId: "brand-ord",
          bankName: "BoursoBank",
          offerName: "ATM False",
          freeEurAtmUnlimited: false,
          createdBy: "agent",
          createdAt: identicalTs,
          updatedAt: identicalTs,
        },
        {
          id: "fs-null",
          projectId: "proj-ord",
          brandId: "brand-ord",
          bankName: "BoursoBank",
          offerName: "ATM Unknown",
          freeEurAtmUnlimited: null,
          createdAt: identicalTs,
          updatedAt: identicalTs,
        },
      ]);

      const atmRows = await db
        .select({
          id: feeSchedules.id,
          freeEurAtmUnlimited: feeSchedules.freeEurAtmUnlimited,
          createdBy: feeSchedules.createdBy,
        })
        .from(feeSchedules)
        .orderBy(asc(feeSchedules.id));

      expect(atmRows).toEqual([
        { id: "fs-false", freeEurAtmUnlimited: false, createdBy: "agent" },
        { id: "fs-null", freeEurAtmUnlimited: null, createdBy: "human" },
        { id: "fs-true", freeEurAtmUnlimited: true, createdBy: "human" },
      ]);

      await db.insert(clientPoolEstimates).values({
        id: "cpe-default",
        projectId: "proj-ord",
        brandId: "brand-ord",
        computedAt: identicalTs,
        updatedAt: identicalTs,
      });
      const [cpeRow] = await db
        .select({ createdBy: clientPoolEstimates.createdBy })
        .from(clientPoolEstimates)
        .where(eq(clientPoolEstimates.id, "cpe-default"));
      expect(cpeRow?.createdBy).toBe("human");

      // 4b. fee_schedule_snapshots.seq strictly orders equal-timestamp snapshots in insertion order
      const insertedOrder = ["snap-z", "snap-a", "snap-m", "snap-b"];
      for (const snapId of insertedOrder) {
        await db.insert(feeScheduleSnapshots).values({
          id: snapId,
          feeScheduleId: "fs-true",
          projectId: "proj-ord",
          brandId: "brand-ord",
          capturedAt: identicalTs,
          sourceType: "manual",
          feesJson: { snapId },
        });
      }

      const orderedSnaps = await db
        .select({
          id: feeScheduleSnapshots.id,
          seq: feeScheduleSnapshots.seq,
        })
        .from(feeScheduleSnapshots)
        .orderBy(
          asc(feeScheduleSnapshots.capturedAt),
          asc(feeScheduleSnapshots.seq),
        );

      expect(orderedSnaps.map((r) => r.id)).toEqual(insertedOrder);
      expect(orderedSnaps.map((r) => r.seq)).toEqual([1, 2, 3, 4]);

      // 4c. approval_tokens.uncached_targets_json (text) preserves exact byte-for-byte JSON key order
      const nonCanonicalKeyOrderPayload =
        '[{"zebra":1,"alpha":2,"middle_key":3,"b":4}]';
      await db.insert(approvalTokens).values({
        tokenId: "tok-verbatim",
        workspaceId: "ws-ord",
        projectId: "proj-ord",
        endpoint: "meta_ads",
        inputsHash: "hash-verbatim",
        inputsHashVersion: 2,
        credentialFingerprint: "fp-verbatim",
        quotedTotalUsd: 0.12,
        unitPriceMicro: 120_000,
        uncachedTargetsJson: nonCanonicalKeyOrderPayload,
        expiresAt: laterTs,
      });

      const [storedToken] = await db
        .select({
          uncachedTargetsJson: approvalTokens.uncachedTargetsJson,
          inputsHashVersion: approvalTokens.inputsHashVersion,
          unitPriceMicro: approvalTokens.unitPriceMicro,
        })
        .from(approvalTokens)
        .where(eq(approvalTokens.tokenId, "tok-verbatim"));

      expect(storedToken?.uncachedTargetsJson).toBe(
        nonCanonicalKeyOrderPayload,
      );
      expect(storedToken?.inputsHashVersion).toBe(2);
      expect(storedToken?.unitPriceMicro).toBe(120_000);

      // 4d. Hardened readJsonb, parseJsonText, canonicalJsonStringify (__proto__), toCanonicalUtcMsIso, and wrapped PG error unwrapping
      const [brandRow] = await db
        .select()
        .from(projectBrands)
        .where(eq(projectBrands.id, "brand-ord"));
      expect(readJsonb<string[]>(brandRow?.aliasesJson, [])).toEqual([
        "Boursorama",
        "Bourso",
      ]);
      expect(
        readJsonb<Record<string, unknown>>(brandRow?.overridesJson, {}),
      ).toEqual({ entryUrl: "https://boursobank.com", rank: 1 });

      // readJsonb MUST NOT JSON.parse plain strings into booleans/numbers/arrays
      expect(readJsonb("false", "fallback")).toBe("false");
      expect(readJsonb("42", "fallback")).toBe("42");
      expect(readJsonb("false", true)).toBe(true);
      expect(readJsonb("42", 0)).toBe(0);
      expect(readJsonb<string[]>('["from-string"]', ["fallback"])).toEqual([
        "fallback",
      ]);
      expect(readJsonb<string[]>({ notAnArray: true }, ["fallback"])).toEqual([
        "fallback",
      ]);
      expect(readJsonb<Record<string, number>>([1, 2], { ok: 1 })).toEqual({
        ok: 1,
      });

      // parseJsonText explicitly parses JSON-encoded text strings
      expect(parseJsonText<string[]>('["from-string"]', [])).toEqual([
        "from-string",
      ]);
      expect(parseJsonText<string[]>("{bad-json", ["fallback"])).toEqual([
        "fallback",
      ]);
      expect(
        parseJsonText<Array<Record<string, number>>>(
          storedToken?.uncachedTargetsJson,
          [],
        ),
      ).toEqual([{ zebra: 1, alpha: 2, middle_key: 3, b: 4 }]);

      // canonicalJsonStringify preserves own "__proto__" keys verbatim without colliding with {}
      const withOwnProto = JSON.parse('{"b":2,"__proto__":{"a":1}}') as Record<
        string,
        unknown
      >;
      const withoutProto = { b: 2 };
      expect(canonicalJsonStringify(withOwnProto)).toBe(
        '{"__proto__":{"a":1},"b":2}',
      );
      expect(canonicalJsonStringify(withOwnProto)).not.toBe(
        canonicalJsonStringify(withoutProto),
      );
      expect(
        canonicalJsonStringify({ z: 1, a: { d: 4, b: identicalTs } }),
      ).toBe('{"a":{"b":"2026-03-01T12:00:00.000Z","d":4},"z":1}');

      expect(toCanonicalUtcMsIso("2026-03-01T12:00:00.123456+00:00")).toBe(
        "2026-03-01T12:00:00.123Z",
      );
      expect(toCanonicalUtcMsIso("2026-03-01T14:00:00+02:00")).toBe(
        "2026-03-01T12:00:00.000Z",
      );
      expect(toCanonicalUtcMsIso(identicalTs)).toBe("2026-03-01T12:00:00.000Z");
      expect(() => toCanonicalUtcMsIso("not-a-date")).toThrow(RangeError);

      // Wrapped error unwrapping walks past non-SQLSTATE outer wrapper codes
      const wrappedUniqueErr = Object.assign(new Error("DrizzleQueryError"), {
        code: "DRIZZLE_ERROR",
        cause: Object.assign(new Error("PoolWrapper"), {
          code: "ERR_DB",
          cause: Object.assign(new Error("duplicate key"), {
            code: "23505",
            constraint: "uq_wrapped_key",
          }),
        }),
      });
      expect(getPgErrorCode(wrappedUniqueErr)).toBe("23505");
      expect(getPgConstraintName(wrappedUniqueErr)).toBe("uq_wrapped_key");
      expect(isPgUniqueViolation(wrappedUniqueErr, "uq_wrapped_key")).toBe(
        true,
      );
      expect(isPgForeignKeyViolation(wrappedUniqueErr)).toBe(false);

      const nonPgWrappedErr = Object.assign(new Error("Generic"), {
        code: "ERR_TIMEOUT",
        cause: Object.assign(new Error("Inner"), { code: "ECONNRESET" }),
      });
      expect(getPgErrorCode(nonPgWrappedErr)).toBeNull();
      expect(isPgUniqueViolation(nonPgWrappedErr)).toBe(false);

      // 4e. resetTables() wipes all domain rows cleanly while preserving __drizzle_migrations
      await harness.resetTables();

      expect(await db.select().from(workspaces)).toHaveLength(0);
      expect(await db.select().from(projects)).toHaveLength(0);
      expect(await db.select().from(feeSchedules)).toHaveLength(0);
      expect(await db.select().from(feeScheduleSnapshots)).toHaveLength(0);
      expect(await db.select().from(approvalTokens)).toHaveLength(0);

      const journalAfterReset = await harness.pool.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM "${harness.suiteSchema}"."${DRIZZLE_MIGRATIONS_TABLE}"`,
      );
      expect(journalAfterReset.rows[0]?.cnt).toBe(1);

      await harness.teardown();
    });
  });
});
