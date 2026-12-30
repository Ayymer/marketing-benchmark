import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import zlib from "node:zlib";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeDbForTests,
  getDb,
  initDatabase,
  runVersionedMigrations,
} from "@/db";
import {
  campaigns,
  collectorCache,
  observations,
  paidOperations,
  runs,
  tarifPdfWatches,
} from "@/db/schema";
import { PATCH as patchBrandRoute } from "@/app/api/projects/[id]/brands/[brandId]/route";
import { POST as postAgentDraftRoute } from "@/app/api/agent/projects/[id]/brands/[brandId]/drafts/route";
import { GET as getAgentContextRoute } from "@/app/api/agent/projects/[id]/brands/[brandId]/context/route";
import { DELETE as deleteTarifRoute } from "@/app/api/projects/[id]/tarifs/[scheduleId]/route";
import {
  createProject,
  getProjectDetail,
  updateBrandOverrides,
} from "@/lib/projects/service";
import { saveConnectorSecret, TREG_SECRET_KEY } from "@/lib/vault/store";
import {
  enrichBrandCampaignsEuReachBatch,
  enrichCampaignEuReach,
  isMetaEuReachEligibleCampaign,
  makeAdDetailsCacheKey,
} from "@/lib/treg/ad-details";
import {
  executeTregMetaAdsEnrichment,
  quoteTregMetaAdsEnrichment,
} from "@/lib/treg/connector";
import {
  SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
  TregPolicyError,
  verifyFreshTregPrice,
} from "@/lib/treg/pricing";
import {
  makeChannelAwareCreativeKey,
  recomputeClientPoolEstimate,
} from "@/lib/workspace/client-pool-service";
import { AGENT_DRAFT_TARGETS } from "@/lib/workspace/libraries-types";
import {
  createBrandCampaign,
  groupImportedAdsIntoCampaigns,
  listBrandCampaigns,
} from "@/lib/workspace/campaigns-service";
import { createBrandSearchSnippet } from "@/lib/workspace/branding-evidence-service";
import {
  cacheRemoteMediaAsset,
  readCachedMediaAsset,
  resolveMediaCacheRoot,
} from "@/lib/media/media-cache-service";
import { MediaCacheError } from "@/lib/media/media-cache-types";
import {
  createFeeSchedule,
  listFeeScheduleSnapshots,
  watchTarifPdf,
} from "@/lib/workspace/tarifs-service";
import { TarifsValidationError } from "@/lib/workspace/tarifs-types";
import { safeFetch } from "@/lib/net/safe-fetch";
// @ts-expect-error -- standalone zero-dep ESM MCP server module
import { createMcpHandler, MCP_TOOLS } from "../mcp/server.mjs";

const TEST_MASTER_KEY_B64 = Buffer.alloc(32, 0x4b).toString("base64");
const PUBLIC_DNS_LOOKUP = async () => [{ address: "1.1.1.1", family: 4 }];

function seedBaseV7Tables(raw: Database.Database, ts: string): void {
  raw.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL);
    CREATE TABLE folders (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
    CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT 'FR', preset_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE project_brands (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, domain TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, aliases_json TEXT NOT NULL DEFAULT '[]', overrides_json TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE offers (id TEXT PRIMARY KEY NOT NULL, brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE, title TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', price_summary TEXT NOT NULL DEFAULT '', conditions TEXT NOT NULL DEFAULT '', welcome_bonus TEXT NOT NULL DEFAULT '', target_insight TEXT NOT NULL DEFAULT '', source_url TEXT, status TEXT NOT NULL DEFAULT 'active', locked_fields_json TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE campaigns (id TEXT PRIMARY KEY NOT NULL, brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', objective TEXT NOT NULL DEFAULT '', target_audience TEXT NOT NULL DEFAULT '', key_message TEXT NOT NULL DEFAULT '', cta_text TEXT NOT NULL DEFAULT '', landing_url TEXT, start_date TEXT, end_date TEXT, estimated_reach TEXT, source_type TEXT NOT NULL DEFAULT 'manual', ads_json TEXT NOT NULL DEFAULT '[]', locked_fields_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES
      (1, '001_projects_folder_id_fk', '${ts}'),
      (2, '002_legacy_preset_axa_entry_url', '${ts}'),
      (3, '003_v041_hardening_columns_and_paid_ops', '${ts}'),
      (4, '004_v05_core_marketing_workspace', '${ts}'),
      (5, '005_v06_branding_redesign', '${ts}'),
      (6, '006_b2_libraries', '${ts}'),
      (7, '007_b5_flows_swipe_boards', '${ts}');
    INSERT INTO projects VALUES ('p-1', NULL, 'FR Retail Banking', 'Seeded', 'FR', NULL, '${ts}', '${ts}');
    INSERT INTO project_brands VALUES ('b-1', 'p-1', 'boursobank.com', 'BoursoBank', 0, '["Bourso"]', '{}');
    INSERT INTO offers VALUES ('off-1', 'b-1', 'Welcome', 'Current Account', '0€', '', '', '', NULL, 'active', '[]', 0, '${ts}', '${ts}');
    INSERT INTO campaigns (id, brand_id, name, status, source_type, created_at, updated_at)
      VALUES ('camp-v7', 'b-1', 'Legacy Meta Campaign', 'active', 'treg_meta_ads', '${ts}', '${ts}');
  `);
}

describe("Slice M0 — SQLite Reconciliation (F1A #8 + B4 #9), Brand PATCH Overrides, Channel Isolation & 7 Unified Agent/MCP Draft Targets", () => {
  let tmpDir: string;
  let prevDataDir: string | undefined;
  let prevVaultKey: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR;
    prevVaultKey = process.env.BENCHMARK_VAULT_KEY;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-m0-reconcile-"));
    const dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    process.env.DATA_DIR = dataDir;
    process.env.BENCHMARK_VAULT_KEY = TEST_MASTER_KEY_B64;
    closeDbForTests();
  });

  afterEach(() => {
    closeDbForTests();
    if (prevDataDir === undefined) delete process.env.DATA_DIR;
    else process.env.DATA_DIR = prevDataDir;
    if (prevVaultKey === undefined) delete process.env.BENCHMARK_VAULT_KEY;
    else process.env.BENCHMARK_VAULT_KEY = prevVaultKey;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. All 5 Migration Lineage Paths (fresh, v7, F1A-only v8, B4-only v8 remap, unified v9)
  // =========================================================================

  describe("SQLite Migration Lineage Safety (All 5 DB States)", () => {
    it("State 1 (Fresh DB): initializes migrations 1..9 cleanly and stays idempotent", () => {
      const dbPath = path.join(tmpDir, "state1-fresh.db");
      const first = initDatabase(dbPath);
      try {
        const ledger = first.sqlite
          .prepare("SELECT version, name FROM schema_migrations ORDER BY version ASC")
          .all() as Array<{ version: number; name: string }>;
        expect(ledger.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(ledger[7]).toEqual({
          version: 8,
          name: "008_f1a_multichannel_media_cache",
        });
        expect(ledger[8]).toEqual({
          version: 9,
          name: "009_b4_tarifs_client_pool",
        });

        runVersionedMigrations(first.sqlite);
        const afterReRun = first.sqlite
          .prepare("SELECT version, name FROM schema_migrations ORDER BY version ASC")
          .all() as Array<{ version: number; name: string }>;
        expect(afterReRun).toEqual(ledger);
      } finally {
        first.sqlite.close();
      }
    });

    it("State 2 (v7 DB): applies F1A (#8) and B4 (#9) while preserving existing v7 rows", () => {
      const dbPath = path.join(tmpDir, "state2-v7.db");
      const ts = "2026-12-01T00:00:00.000Z";
      const raw = new Database(dbPath);
      raw.pragma("foreign_keys = ON");
      seedBaseV7Tables(raw, ts);
      raw.close();

      const upgraded = initDatabase(dbPath);
      try {
        const ledger = upgraded.sqlite
          .prepare("SELECT version, name FROM schema_migrations ORDER BY version ASC")
          .all() as Array<{ version: number; name: string }>;
        expect(ledger.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(ledger[7].name).toBe("008_f1a_multichannel_media_cache");
        expect(ledger[8].name).toBe("009_b4_tarifs_client_pool");

        const camp = upgraded.sqlite
          .prepare(
            "SELECT id, channel, country, format, theme, target_segment, provenance, source_citations_json FROM campaigns WHERE id = 'camp-v7'"
          )
          .get() as Record<string, unknown>;
        expect(camp).toEqual({
          id: "camp-v7",
          channel: "meta",
          country: "FR",
          format: "image",
          theme: "other",
          target_segment: "general_brand",
          provenance: "observed",
          source_citations_json: "[]",
        });

        runVersionedMigrations(upgraded.sqlite);
        const count = upgraded.sqlite
          .prepare("SELECT COUNT(*) AS cnt FROM schema_migrations")
          .get() as { cnt: number };
        expect(count.cnt).toBe(9);
      } finally {
        upgraded.sqlite.close();
      }
    });

    it("State 3 (F1A-only v8 DB): preserves F1A #8 data & applied_at and applies B4 as #9", () => {
      const dbPath = path.join(tmpDir, "state3-f1a-v8.db");
      const ts = "2026-12-01T00:00:00.000Z";
      const f1aTs = "2026-12-10T10:00:00.000Z";
      const raw = new Database(dbPath);
      raw.pragma("foreign_keys = ON");
      seedBaseV7Tables(raw, ts);
      raw.exec(`
        ALTER TABLE campaigns ADD COLUMN channel TEXT NOT NULL DEFAULT 'meta';
        ALTER TABLE campaigns ADD COLUMN country TEXT NOT NULL DEFAULT 'FR';
        ALTER TABLE campaigns ADD COLUMN format TEXT NOT NULL DEFAULT 'image';
        ALTER TABLE campaigns ADD COLUMN theme TEXT NOT NULL DEFAULT 'other';
        ALTER TABLE campaigns ADD COLUMN target_segment TEXT NOT NULL DEFAULT 'general_brand';
        ALTER TABLE campaigns ADD COLUMN provenance TEXT NOT NULL DEFAULT 'observed';
        ALTER TABLE campaigns ADD COLUMN confidence_score INTEGER;
        ALTER TABLE campaigns ADD COLUMN source_citations_json TEXT NOT NULL DEFAULT '[]';
        CREATE TABLE cached_media_assets (
          id TEXT PRIMARY KEY NOT NULL, content_sha256 TEXT NOT NULL, source_url TEXT NOT NULL,
          local_rel_path TEXT NOT NULL, mime_type TEXT NOT NULL, media_kind TEXT NOT NULL,
          width INTEGER, height INTEGER, duration_sec REAL, size_bytes INTEGER NOT NULL DEFAULT 0,
          resolution_cap TEXT, status TEXT NOT NULL DEFAULT 'cached', created_at TEXT NOT NULL
        );
        CREATE TABLE workspace_media_settings (
          id TEXT PRIMARY KEY NOT NULL, channel_video_policies_json TEXT NOT NULL,
          max_cache_mb INTEGER NOT NULL DEFAULT 2048, updated_at TEXT NOT NULL
        );
        INSERT INTO workspace_media_settings VALUES ('default', '{"meta":true,"tiktok":true,"linkedin":false,"google_youtube":false,"tv_cinema":false}', 4096, '${f1aTs}');
        INSERT INTO cached_media_assets VALUES ('asset-1', 'abc123', 'https://cdn.example.com/1.jpg', 'media/ab/abc123.jpg', 'image/jpeg', 'image', 800, 600, NULL, 12345, 'original', 'cached', '${f1aTs}');
        INSERT INTO schema_migrations VALUES (8, '008_f1a_multichannel_media_cache', '${f1aTs}');
      `);
      raw.close();

      const upgraded = initDatabase(dbPath);
      try {
        const ledger = upgraded.sqlite
          .prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC")
          .all() as Array<{ version: number; name: string; applied_at: string }>;
        expect(ledger.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        expect(ledger[7]).toEqual({
          version: 8,
          name: "008_f1a_multichannel_media_cache",
          applied_at: f1aTs,
        });
        expect(ledger[8].version).toBe(9);
        expect(ledger[8].name).toBe("009_b4_tarifs_client_pool");

        // Custom F1A settings & cached assets preserved untouched
        const settings = upgraded.sqlite
          .prepare("SELECT max_cache_mb FROM workspace_media_settings WHERE id = 'default'")
          .get() as { max_cache_mb: number };
        expect(settings.max_cache_mb).toBe(4096);

        const asset = upgraded.sqlite
          .prepare("SELECT id FROM cached_media_assets WHERE id = 'asset-1'")
          .get() as { id: string } | undefined;
        expect(asset?.id).toBe("asset-1");

        // B4 tables created
        const tables = (
          upgraded.sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
        ).map((t) => t.name);
        expect(tables).toEqual(
          expect.arrayContaining([
            "fee_schedules",
            "tarif_pdf_watches",
            "fee_schedule_snapshots",
            "client_pool_estimates",
          ])
        );
      } finally {
        upgraded.sqlite.close();
      }
    });

    it("State 4 (B4-only v8 DB): transactionally remaps 008_b4_tarifs_client_pool -> #9 before applying F1A as #8, preserving all B4 rows", () => {
      const dbPath = path.join(tmpDir, "state4-b4-v8-remap.db");
      const ts = "2026-12-01T00:00:00.000Z";
      const b4Ts = "2026-12-12T15:30:00.000Z";
      const raw = new Database(dbPath);
      raw.pragma("foreign_keys = ON");
      seedBaseV7Tables(raw, ts);
      raw.exec(`
        CREATE TABLE fee_schedules (
          id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          brand_id TEXT REFERENCES project_brands(id) ON DELETE CASCADE, bank_name TEXT NOT NULL,
          offer_name TEXT NOT NULL, is_market_benchmark INTEGER NOT NULL DEFAULT 0, effective_date TEXT,
          source_type TEXT NOT NULL DEFAULT 'manual', source_pdf_url TEXT, source_pdf_sha256 TEXT,
          human_locked INTEGER NOT NULL DEFAULT 0, citations_json TEXT NOT NULL DEFAULT '[]',
          monthly_subscription_eur REAL, annual_account_fee_eur REAL, annual_card_fee_eur REAL,
          inactivity_fee_month_eur REAL, free_eur_atm_unlimited INTEGER, free_eur_atm_count_month INTEGER,
          free_eur_atm_amount_month_eur REAL, paid_atm_fee_eur REAL, paid_atm_fee_pct REAL,
          fx_payment_pct REAL, fx_payment_fixed_eur REAL, fx_withdrawal_pct REAL, fx_withdrawal_fixed_eur REAL,
          intervention_commission_eur REAL, sepa_reject_fee_eur REAL, overdraft_rate_taeg_pct REAL,
          linked_offer_id TEXT REFERENCES offers(id) ON DELETE SET NULL, front_door_hook TEXT NOT NULL DEFAULT '',
          revenue_levers_json TEXT NOT NULL DEFAULT '[]', monetization_note TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE tarif_pdf_watches (
          id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE, label TEXT NOT NULL,
          pdf_url TEXT NOT NULL, etag TEXT, last_modified TEXT, last_sha256 TEXT, last_byte_length INTEGER,
          last_checked_at TEXT, last_changed_at TEXT, status TEXT NOT NULL DEFAULT 'active', last_error TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        CREATE TABLE fee_schedule_snapshots (
          id TEXT PRIMARY KEY NOT NULL, fee_schedule_id TEXT NOT NULL REFERENCES fee_schedules(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          brand_id TEXT REFERENCES project_brands(id) ON DELETE CASCADE, captured_at TEXT NOT NULL,
          source_type TEXT NOT NULL, source_pdf_sha256 TEXT, fees_json TEXT NOT NULL
        );
        CREATE TABLE client_pool_estimates (
          id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
          confidence TEXT NOT NULL DEFAULT 'low', acquisition_demographics_json TEXT NOT NULL DEFAULT '{}',
          geo_distribution_json TEXT NOT NULL DEFAULT '{}', segment_signals_json TEXT NOT NULL DEFAULT '[]',
          persona_mix_json TEXT NOT NULL DEFAULT '{}', human_locked INTEGER NOT NULL DEFAULT 0,
          citations_json TEXT NOT NULL DEFAULT '[]', computed_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        INSERT INTO fee_schedules (id, project_id, brand_id, bank_name, offer_name, is_market_benchmark, monthly_subscription_eur, created_at, updated_at)
          VALUES ('fs-existing', 'p-1', 'b-1', 'BoursoBank', 'Ultim', 0, 0, '${b4Ts}', '${b4Ts}');
        INSERT INTO client_pool_estimates (id, project_id, brand_id, confidence, computed_at, updated_at)
          VALUES ('cp-existing', 'p-1', 'b-1', 'medium', '${b4Ts}', '${b4Ts}');
        INSERT INTO schema_migrations VALUES (8, '008_b4_tarifs_client_pool', '${b4Ts}');
      `);
      raw.close();

      const upgraded = initDatabase(dbPath);
      try {
        const ledger = upgraded.sqlite
          .prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC")
          .all() as Array<{ version: number; name: string; applied_at: string }>;
        expect(ledger.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
        // F1A is now cleanly recorded as #8
        expect(ledger[7].version).toBe(8);
        expect(ledger[7].name).toBe("008_f1a_multichannel_media_cache");
        // B4 was remapped to #9 while preserving original applied_at timestamp
        expect(ledger[8]).toEqual({
          version: 9,
          name: "009_b4_tarifs_client_pool",
          applied_at: b4Ts,
        });

        // Existing B4 rows preserved intact
        const preservedFee = upgraded.sqlite
          .prepare("SELECT id, bank_name, offer_name FROM fee_schedules WHERE id = 'fs-existing'")
          .get() as { id: string; bank_name: string; offer_name: string };
        expect(preservedFee).toEqual({
          id: "fs-existing",
          bank_name: "BoursoBank",
          offer_name: "Ultim",
        });
        const preservedPool = upgraded.sqlite
          .prepare("SELECT id, confidence FROM client_pool_estimates WHERE id = 'cp-existing'")
          .get() as { id: string; confidence: string };
        expect(preservedPool).toEqual({ id: "cp-existing", confidence: "medium" });

        // F1A schema was actually applied on campaigns + media tables
        const campCols = (
          upgraded.sqlite
            .prepare("PRAGMA table_info(campaigns)")
            .all() as Array<{ name: string }>
        ).map((c) => c.name);
        expect(campCols).toEqual(
          expect.arrayContaining([
            "channel",
            "country",
            "format",
            "theme",
            "target_segment",
            "provenance",
            "confidence_score",
            "source_citations_json",
          ])
        );
        const mediaSettings = upgraded.sqlite
          .prepare("SELECT id, max_cache_mb FROM workspace_media_settings WHERE id = 'default'")
          .get() as { id: string; max_cache_mb: number };
        expect(mediaSettings).toEqual({ id: "default", max_cache_mb: 2048 });

        // Second re-run is completely idempotent
        runVersionedMigrations(upgraded.sqlite);
        const ledgerAfter = upgraded.sqlite
          .prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC")
          .all();
        expect(ledgerAfter).toEqual(ledger);
      } finally {
        upgraded.sqlite.close();
      }
    });

    it("State 5 (Unified v9 DB): re-opening and re-running migrations is a strict no-op", () => {
      const dbPath = path.join(tmpDir, "state5-unified-v9.db");
      const first = initDatabase(dbPath);
      const ledger1 = first.sqlite
        .prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC")
        .all();
      first.sqlite.close();

      const second = initDatabase(dbPath);
      try {
        const ledger2 = second.sqlite
          .prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC")
          .all();
        expect(ledger2).toEqual(ledger1);

        runVersionedMigrations(second.sqlite);
        const ledger3 = second.sqlite
          .prepare("SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC")
          .all();
        expect(ledger3).toEqual(ledger1);
      } finally {
        second.sqlite.close();
      }
    });
  });

  // =========================================================================
  // 2. Brand PATCH Preserves F1A Multi-Channel Advertiser Overrides
  // =========================================================================

  it("PATCH /api/projects/[id]/brands/[brandId] preserves and normalizes F1A advertiser overrides instead of stripping them", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Brand Overrides Test",
        country: "FR",
        brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
      },
      db
    );
    const brandId = project.brands[0].id;

    // Set all 3 F1A advertiser overrides + metaPageId via HTTP PATCH route handler
    const res1 = await patchBrandRoute(
      new Request("http://localhost:3000/api/projects/x/brands/y", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          metaPageId: "132746953466063",
          googleAdvertiserDomain: "https://www.boursobank.com/compte",
          tiktokAdvertiserQuery: "  BoursoBank Officiel  ",
          linkedinAdvertiserName: "  BoursoBank  ",
        }),
      }),
      { params: Promise.resolve({ id: project.id, brandId }) }
    );
    expect(res1.status).toBe(200);
    const json1 = (await res1.json()) as {
      brand: { overrides: Record<string, unknown> };
    };
    expect(json1.brand.overrides).toMatchObject({
      metaPageId: "132746953466063",
      googleAdvertiserDomain: "boursobank.com",
      tiktokAdvertiserQuery: "BoursoBank Officiel",
      linkedinAdvertiserName: "BoursoBank",
    });

    // Updating an unrelated override preserves F1A overrides
    const res2 = await patchBrandRoute(
      new Request("http://localhost:3000/api/projects/x/brands/y", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ appleAppId: "392978836" }),
      }),
      { params: Promise.resolve({ id: project.id, brandId }) }
    );
    expect(res2.status).toBe(200);

    const detail = await getProjectDetail(project.id, { db });
    expect(detail?.brands[0].overrides).toMatchObject({
      metaPageId: "132746953466063",
      appleAppId: "392978836",
      googleAdvertiserDomain: "boursobank.com",
      tiktokAdvertiserQuery: "BoursoBank Officiel",
      linkedinAdvertiserName: "BoursoBank",
    });

    // Explicit null clears an override cleanly
    const res3 = await patchBrandRoute(
      new Request("http://localhost:3000/api/projects/x/brands/y", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tiktokAdvertiserQuery: null }),
      }),
      { params: Promise.resolve({ id: project.id, brandId }) }
    );
    expect(res3.status).toBe(200);
    const json3 = (await res3.json()) as {
      brand: { overrides: Record<string, unknown> };
    };
    expect(json3.brand.overrides.tiktokAdvertiserQuery).toBeNull();
    expect(json3.brand.overrides.googleAdvertiserDomain).toBe("boursobank.com");
    expect(json3.brand.overrides.linkedinAdvertiserName).toBe("BoursoBank");
  });

  // =========================================================================
  // 3. Mixed-Provider Channel-Aware Isolation (Meta EU Reach + Client Pool)
  // =========================================================================

  describe("Channel-Aware Creative Identity Isolation", () => {
    it("excludes non-Meta campaigns from single & batch Meta EU DSA reach enrichment", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Mixed Channel EU Reach",
          country: "FR",
          brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
        },
        db
      );
      const brandId = project.brands[0].id;
      await saveConnectorSecret(
        {
          secretKey: TREG_SECRET_KEY,
          provider: "treg",
          token: "treg_test_secret_m0",
        },
        { db }
      );

      const now = new Date().toISOString();
      await db.insert(campaigns).values([
        {
          id: "camp-meta",
          brandId,
          name: "Meta Campaign",
          status: "active",
          sourceType: "treg_meta_ads",
          channel: "meta",
          adsJson: JSON.stringify([
            {
              adArchiveId: "SHARED-9001",
              headline: "Meta Headline",
              body: "Meta Body",
              ctaText: "Ouvrir",
              platforms: ["Facebook"],
              startDate: "2026-11-01",
              snapshotUrl: "https://www.facebook.com/ads/library/?id=SHARED-9001",
            },
          ]),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "camp-google",
          brandId,
          name: "Google YouTube Campaign",
          status: "active",
          sourceType: "treg_google_ads",
          channel: "google_youtube",
          adsJson: JSON.stringify([
            {
              adArchiveId: "SHARED-9001",
              headline: "YouTube Spot",
              body: "Google Ad",
              ctaText: "Découvrir",
              platforms: ["YouTube"],
              startDate: "2026-11-01",
              snapshotUrl: "https://adstransparency.google.com/advertiser/AR1/creative/SHARED-9001",
            },
          ]),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "camp-tiktok",
          brandId,
          name: "TikTok Campaign",
          status: "active",
          sourceType: "treg_tiktok_ads",
          channel: "tiktok",
          adsJson: JSON.stringify([
            {
              adArchiveId: "TT-5555",
              headline: "TikTok Promo",
              body: "Short video",
              ctaText: "Installer",
              platforms: ["TikTok"],
              startDate: "2026-11-01",
              snapshotUrl: "https://library.tiktok.com/ads/detail/?ad_id=TT-5555",
            },
          ]),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "camp-linkedin",
          brandId,
          name: "LinkedIn Campaign",
          status: "active",
          sourceType: "treg_linkedin_ads",
          channel: "linkedin",
          adsJson: JSON.stringify([
            {
              adArchiveId: "LI-7777",
              headline: "LinkedIn B2B",
              body: "Pro account",
              ctaText: "En savoir plus",
              platforms: ["LinkedIn"],
              startDate: "2026-11-01",
              snapshotUrl: "https://www.linkedin.com/ad-library/detail/LI-7777",
            },
          ]),
          createdAt: now,
          updatedAt: now,
        },
      ]);

      expect(isMetaEuReachEligibleCampaign({ channel: "meta", sourceType: "treg_meta_ads" })).toBe(true);
      expect(isMetaEuReachEligibleCampaign({ channel: "google_youtube", sourceType: "treg_google_ads" })).toBe(false);
      expect(isMetaEuReachEligibleCampaign({ channel: "tiktok", sourceType: "treg_tiktok_ads" })).toBe(false);
      expect(isMetaEuReachEligibleCampaign({ channel: "linkedin", sourceType: "treg_linkedin_ads" })).toBe(false);

      const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        expect(url).toContain("id=SHARED-9001");
        return new Response(
          JSON.stringify({
            body: {
              aaa_info: {
                eu_total_reach: 12500,
                location_audience: [{ name: "France" }],
                age_country_gender_reach_breakdown: [
                  {
                    age_gender_breakdowns: [
                      { age_range: "25-34", male: 7500, female: 5000, unknown: 0 },
                    ],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      });

      // Single-campaign enrichment rejects non-Meta channels without calling fetch
      await expect(
        enrichCampaignEuReach(project.id, brandId, "camp-google", {
          db,
          fetchOptions: {
            fetchImpl: mockFetch as unknown as typeof fetch,
            dnsLookup: PUBLIC_DNS_LOOKUP,
          },
        })
      ).rejects.toThrow(/only applies to Meta campaigns/i);
      expect(mockFetch).not.toHaveBeenCalled();

      // Batch enrichment enriches ONLY the Meta campaign and skips all 3 non-Meta campaigns
      const batch = await enrichBrandCampaignsEuReachBatch(
        project.id,
        brandId,
        { limit: 10 },
        {
          db,
          fetchOptions: {
            fetchImpl: mockFetch as unknown as typeof fetch,
            dnsLookup: PUBLIC_DNS_LOOKUP,
          },
        }
      );
      expect(batch).not.toBeNull();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(batch!.processedCount).toBe(1);
      expect(batch!.enrichedCampaignCount).toBe(1);
      expect(batch!.skippedNonMetaCount).toBe(3);
      expect(batch!.remainingUnenrichedCount).toBe(0);

      const byId = new Map(batch!.results.map((r) => [r.campaignId, r]));
      expect(byId.get("camp-meta")?.status).toBe("enriched");
      expect(byId.get("camp-google")?.status).toBe("skipped_non_meta");
      expect(byId.get("camp-tiktok")?.status).toBe("skipped_non_meta");
      expect(byId.get("camp-linkedin")?.status).toBe("skipped_non_meta");
    });

    it("deduplicates B4 client-pool creatives by channel-aware (channel, adArchiveId) so cross-provider IDs never collide", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Channel-Aware Client Pool",
          country: "FR",
          brands: [{ name: "Revolut", domain: "revolut.com" }],
        },
        db
      );
      const brandId = project.brands[0].id;
      const now = new Date().toISOString();

      expect(makeChannelAwareCreativeKey("meta", "SHARED-42")).toBe("meta:SHARED-42");
      expect(makeChannelAwareCreativeKey("google_youtube", "SHARED-42")).toBe(
        "google_youtube:SHARED-42"
      );

      // Seed Meta campaign and Google campaign that share the EXACT SAME raw adArchiveId ("SHARED-42")
      await db.insert(campaigns).values([
        {
          id: "cp-camp-meta",
          brandId,
          name: "Meta Travel Card",
          status: "active",
          sourceType: "treg_meta_ads",
          channel: "meta",
          adsJson: JSON.stringify([
            {
              adArchiveId: "SHARED-42",
              headline: "Meta Card",
              body: "Zero FX",
              ctaText: "Open",
              platforms: ["Instagram"],
              startDate: "2026-11-01",
              snapshotUrl: "https://www.facebook.com/ads/library/?id=SHARED-42",
              euTotalReach: 10000,
              euDemographics: {
                summary: "60% Male · 100% ages 25–34",
                malePct: 60,
                femalePct: 40,
                unknownPct: 0,
                topAgeRange: "25-34",
                topAgePct: 100,
                breakdown: [
                  { ageRange: "25-34", male: 6000, female: 4000, unknown: 0, total: 10000 },
                ],
              },
              euTargetSummary: { locations: ["France"], ageMin: 18, ageMax: 65, gender: "ALL", payer: "Revolut" },
            },
          ]),
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "cp-camp-google",
          brandId,
          name: "Google Travel Card",
          status: "active",
          sourceType: "treg_google_ads",
          channel: "google_youtube",
          adsJson: JSON.stringify([
            {
              adArchiveId: "SHARED-42",
              headline: "Google Card",
              body: "Travel Zero FX",
              ctaText: "Sign up",
              platforms: ["YouTube"],
              startDate: "2026-11-01",
              snapshotUrl: "https://adstransparency.google.com/advertiser/AR1/creative/SHARED-42",
              euTotalReach: 6000,
              euDemographics: {
                summary: "50% Male · 100% ages 18–24",
                malePct: 50,
                femalePct: 50,
                unknownPct: 0,
                topAgeRange: "18-24",
                topAgePct: 100,
                breakdown: [
                  { ageRange: "18-24", male: 3000, female: 3000, unknown: 0, total: 6000 },
                ],
              },
              euTargetSummary: { locations: ["France"], ageMin: 18, ageMax: 45, gender: "ALL", payer: "Revolut" },
            },
          ]),
          createdAt: now,
          updatedAt: now,
        },
      ]);

      // Seed a run + two paid_ads observations:
      // - Meta observation repeating SHARED-42 (MUST deduplicate against Meta campaign)
      // - TikTok observation also using SHARED-42 (MUST NOT collide with Meta or Google)
      const { runs } = await import("@/db/schema");
      await db.insert(runs).values({
        id: "run-cp-1",
        projectId: project.id,
        status: "completed",
        layerScope: "layer2_treg",
        inputsSnapshotJson: "{}",
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: "{}",
        startedAt: now,
        completedAt: now,
      });

      await db.insert(observations).values([
        {
          id: "obs-meta-dup",
          runId: "run-cp-1",
          brandId,
          capability: "paid_ads",
          provider: "treg_meta_ads",
          endpoint: "scrapecreators.v1-facebook-adlibrary-company-ads",
          schemaVersion: "1.0.0",
          status: "ok",
          latencyMs: 100,
          cached: true,
          costUsd: 0,
          evidenceJson: "{}",
          typedValueJson: JSON.stringify({
            mode: "advertiser_snapshot",
            channel: "meta",
            sampleAds: [
              {
                adArchiveId: "SHARED-42",
                euTotalReach: 10000,
                snapshotUrl: "https://www.facebook.com/ads/library/?id=SHARED-42",
              },
            ],
          }),
          warningsJson: "[]",
          linksJson: "[]",
          errorJson: null,
          fetchedAt: now,
        },
        {
          id: "obs-tiktok-distinct",
          runId: "run-cp-1",
          brandId,
          capability: "paid_ads",
          provider: "treg_tiktok_ads",
          endpoint: "scrapecreators.v1-tiktok-ad-library-search",
          schemaVersion: "1.0.0",
          status: "ok",
          latencyMs: 100,
          cached: true,
          costUsd: 0,
          evidenceJson: "{}",
          typedValueJson: JSON.stringify({
            mode: "advertiser_snapshot",
            channel: "tiktok",
            sampleAds: [
              {
                adArchiveId: "SHARED-42",
                euTotalReach: 4000,
                euDemographics: {
                  summary: "50% Female · 100% ages 18–24",
                  malePct: 50,
                  femalePct: 50,
                  unknownPct: 0,
                  topAgeRange: "18-24",
                  topAgePct: 100,
                  breakdown: [
                    { ageRange: "18-24", male: 2000, female: 2000, unknown: 0, total: 4000 },
                  ],
                },
                snapshotUrl: "https://library.tiktok.com/ads/detail/?ad_id=SHARED-42",
              },
            ],
          }),
          warningsJson: "[]",
          linksJson: "[]",
          errorJson: null,
          fetchedAt: now,
        },
      ]);

      const recomputed = await recomputeClientPoolEstimate(project.id, brandId, { db });
      expect(recomputed).not.toBeNull();
      expect(recomputed!.skipped).toBe(false);
      // 3 distinct channel-aware creatives: meta:SHARED-42 (10k, deduped with obs), google_youtube:SHARED-42 (6k), tiktok:SHARED-42 (4k)
      expect(recomputed!.estimate.acquisitionDemographics.enrichedAdsCount).toBe(3);
      expect(recomputed!.estimate.acquisitionDemographics.totalObservedEuReach).toBe(20000);
    });
  });

  // =========================================================================
  // 4. All 7 Unified Agent/MCP Draft Targets + Unified Context Bundle
  // =========================================================================

  it("supports all 7 unified agent/MCP draft targets via HTTP route and MCP stdio handler", async () => {
    expect([...AGENT_DRAFT_TARGETS]).toEqual([
      "external_comms",
      "security_incidents",
      "offer",
      "branding",
      "brand_activation",
      "tarif",
      "client_pool",
    ]);

    const submitTool = MCP_TOOLS.find(
      (t: { name: string }) => t.name === "submit_cited_draft"
    );
    expect(submitTool.inputSchema.properties.target.enum).toEqual([
      "external_comms",
      "security_incidents",
      "offer",
      "branding",
      "brand_activation",
      "tarif",
      "client_pool",
    ]);
    expect(Object.keys(submitTool.inputSchema.properties)).toEqual(
      expect.arrayContaining(["itemId", "offerId", "campaignId", "scheduleId"])
    );

    const db = getDb();
    const project = await createProject(
      {
        name: "Unified 7-Target Agent Hub",
        country: "FR",
        brands: [{ name: "Fortuneo", domain: "fortuneo.fr" }],
      },
      db
    );
    const brandId = project.brands[0].id;

    // Seed a campaign + search snippet so get_brand_context exposes multi-channel fields & a valid evidenceRef
    await createBrandCampaign(
      project.id,
      brandId,
      {
        name: "Fortuneo Fosfo Meta",
        channel: "meta",
        theme: "travel",
        targetSegment: "travelers",
      },
      db
    );
    await createBrandSearchSnippet(
      project.id,
      brandId,
      {
        engine: "Google",
        query: "Fortuneo banque en ligne positionnement",
        snippet: "Fortuneo se positionne comme la banque en ligne autonome et peu chère.",
        url: "https://www.fortuneo.fr/compte-bancaire",
        publisher: "Fortuneo",
      },
      db
    );

    // Fetch unified context via HTTP route
    const ctxRes = await getAgentContextRoute(
      new Request("http://localhost:3000/api/agent/projects/p/brands/b/context"),
      { params: Promise.resolve({ id: project.id, brandId }) }
    );
    expect(ctxRes.status).toBe(200);
    const ctx = (await ctxRes.json()) as {
      branding: {
        snapshotFingerprint: string;
        evidenceIndex: Array<{ ref: string; url: string; label: string }>;
      };
      campaignsSummary: { campaigns: Array<{ channel: string; theme: string }> };
      tarifs: { snapshotFingerprint: string; schedules: unknown[] };
      clientPool: { snapshotFingerprint: string; estimate: unknown };
    };
    expect(ctx.campaignsSummary.campaigns[0]).toMatchObject({
      channel: "meta",
      theme: "travel",
    });
    expect(ctx.tarifs.snapshotFingerprint).toBeTruthy();
    expect(ctx.clientPool.snapshotFingerprint).toBe("empty");
    expect(ctx.branding.evidenceIndex.length).toBeGreaterThan(0);
    const brandingEvidence = ctx.branding.evidenceIndex[0];

    // Wire MCP handler directly to the real Next.js draft route handler
    const mcp = createMcpHandler({
      apiUrl: "http://localhost:3000",
      fetchImpl: async (url: string, init?: RequestInit) => {
        if (url.endsWith("/drafts")) {
          return postAgentDraftRoute(
            new Request(url, {
              method: init?.method || "POST",
              headers: init?.headers as HeadersInit,
              body: init?.body,
            }),
            { params: Promise.resolve({ id: project.id, brandId }) }
          );
        }
        return getAgentContextRoute(new Request(url), {
          params: Promise.resolve({ id: project.id, brandId }),
        });
      },
    });

    const cite = [
      {
        label: "Fortuneo Official Page",
        url: "https://www.fortuneo.fr/compte-bancaire",
      },
    ];

    const submissions: Array<{
      id: number;
      target: string;
      payload: Record<string, unknown>;
      citations: unknown[];
    }> = [
      {
        id: 1,
        target: "branding",
        payload: {
          baseSnapshotFingerprint: ctx.branding.snapshotFingerprint,
          proposedProfile: {
            valueProposition: "Low-fee French online bank for autonomous savers.",
          },
        },
        citations: [
          {
            field: "valueProposition",
            evidenceRef: brandingEvidence.ref,
            label: brandingEvidence.label,
            url: brandingEvidence.url,
            inferred: true,
          },
        ],
      },
      {
        id: 2,
        target: "external_comms",
        payload: {
          title: "Fortuneo tops MoneyVox 2026 ranking",
          category: "comparison_site",
          sentiment: "positive",
          summary: "Ranked cheapest online bank in France.",
        },
        citations: cite,
      },
      {
        id: 3,
        target: "security_incidents",
        payload: {
          title: "Scheduled mobile maintenance window",
          category: "outage",
          severity: "low",
          summary: "Brief Sunday maintenance notice.",
        },
        citations: cite,
      },
      {
        id: 4,
        target: "offer",
        payload: {
          title: "Fosfo Mastercard",
          category: "Current Account",
          priceSummary: "0€/mois",
        },
        citations: cite,
      },
      {
        id: 5,
        target: "brand_activation",
        payload: {
          name: "Fortuneo Roland-Garros Sponsoring",
          channel: "sponsoring",
          confidenceScore: 82,
          keyMessage: "Official partner activation",
        },
        citations: cite,
      },
      {
        id: 6,
        target: "tarif",
        payload: {
          offerName: "Fosfo Mastercard",
          monthlySubscriptionEur: 0,
          fxPaymentPct: 0,
          baseSnapshotFingerprint: ctx.tarifs.snapshotFingerprint,
        },
        citations: cite,
      },
      {
        id: 7,
        target: "client_pool",
        payload: {
          confidence: "medium",
          personaMix: {
            everyday_digital_pct: 50,
            frequent_traveler_pct: 25,
            investor_affluent_pct: 15,
            occasional_edge_pct: 10,
          },
          baseSnapshotFingerprint: ctx.clientPool.snapshotFingerprint,
        },
        citations: cite,
      },
    ];

    for (const sub of submissions) {
      const rpcRes = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: sub.id,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: project.id,
            brandId,
            target: sub.target,
            sourceAgent: "m0-test-agent",
            payload: sub.payload,
            citations: sub.citations,
          },
        },
      })) as {
        result?: {
          isError?: boolean;
          structuredContent?: { target: string; action: string };
        };
        error?: unknown;
      };

      expect(rpcRes.error).toBeUndefined();
      expect(
        rpcRes.result?.isError,
        `Target "${sub.target}" failed: ${JSON.stringify(rpcRes.result)}`
      ).not.toBe(true);
      expect(rpcRes.result?.structuredContent?.target).toBe(sub.target);
      expect(rpcRes.result?.structuredContent?.action).toBe("created");
    }
  });

  // =========================================================================
  // 5. Astra 6.3 Review P0 & P1 Regression Gates
  // =========================================================================

  describe("Astra Review P0 Blockers & P1 Fixes", () => {
    it("P0.1: repairs missing B4 unique indexes, rejects corrupted schemas/ambiguous ledger collisions, and rolls back v8->v9 remap atomically if F1A fails", () => {
      const ts = "2026-12-01T00:00:00.000Z";
      const b4Ts = "2026-12-12T15:30:00.000Z";

      // (a) Missing B4 unique indexes are detected and safely repaired
      const repairPath = path.join(tmpDir, "p01-repair-indexes.db");
      const init1 = initDatabase(repairPath);
      init1.sqlite.exec("DROP INDEX idx_tarif_pdf_watches_unique_url");
      init1.sqlite.exec("DROP INDEX idx_client_pool_estimates_unique_brand");
      init1.sqlite.close();

      const repaired = initDatabase(repairPath);
      try {
        const watchIdxs = (
          repaired.sqlite
            .prepare("PRAGMA index_list(tarif_pdf_watches)")
            .all() as Array<{ name: string; unique: number }>
        ).filter((i) => i.name === "idx_tarif_pdf_watches_unique_url" && i.unique === 1);
        expect(watchIdxs).toHaveLength(1);
        const poolIdxs = (
          repaired.sqlite
            .prepare("PRAGMA index_list(client_pool_estimates)")
            .all() as Array<{ name: string; unique: number }>
        ).filter((i) => i.name === "idx_client_pool_estimates_unique_brand" && i.unique === 1);
        expect(poolIdxs).toHaveLength(1);
      } finally {
        repaired.sqlite.close();
      }

      // (b) Corrupted B4 table (missing required columns/FKs) fails closed explicitly
      const corruptedPath = path.join(tmpDir, "p01-corrupted-b4.db");
      const rawCorrupt = new Database(corruptedPath);
      rawCorrupt.pragma("foreign_keys = ON");
      seedBaseV7Tables(rawCorrupt, ts);
      rawCorrupt.exec(`
        CREATE TABLE fee_schedules (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL);
        INSERT INTO schema_migrations VALUES (8, '008_b4_tarifs_client_pool', '${b4Ts}');
      `);
      rawCorrupt.close();
      expect(() => initDatabase(corruptedPath)).toThrow(/Incompatible B4 schema/i);

      // (c) Ambiguous/unknown ledger collision at version 8 is rejected instead of renamed
      const collisionPath = path.join(tmpDir, "p01-ledger-collision.db");
      const rawColl = new Database(collisionPath);
      rawColl.pragma("foreign_keys = ON");
      seedBaseV7Tables(rawColl, ts);
      rawColl.exec(`
        INSERT INTO schema_migrations VALUES (8, '008_custom_unrelated_migration', '${b4Ts}');
      `);
      rawColl.close();
      expect(() => initDatabase(collisionPath)).toThrow(/Migration lineage conflict at version 8/i);

      // (d) Atomic remap rollback: if F1A #8 fails inside the remap transaction, B4 stays at #8
      const rollbackPath = path.join(tmpDir, "p01-atomic-rollback.db");
      const base = initDatabase(rollbackPath);
      // Convert DB into a B4-only v8 state by dropping F1A tables/columns and remapping ledger to v8 B4
      base.sqlite.pragma("foreign_keys = OFF");
      base.sqlite.exec(`
        DROP TABLE cached_media_assets;
        DROP TABLE workspace_media_settings;
        CREATE TABLE campaigns_v7 (
          id TEXT PRIMARY KEY NOT NULL, brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
          name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', objective TEXT NOT NULL DEFAULT '',
          target_audience TEXT NOT NULL DEFAULT '', key_message TEXT NOT NULL DEFAULT '', cta_text TEXT NOT NULL DEFAULT '',
          landing_url TEXT, start_date TEXT, end_date TEXT, estimated_reach TEXT,
          source_type TEXT NOT NULL DEFAULT 'manual', ads_json TEXT NOT NULL DEFAULT '[]',
          locked_fields_json TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        );
        DROP TABLE campaigns;
        ALTER TABLE campaigns_v7 RENAME TO campaigns;
        DELETE FROM schema_migrations WHERE version IN (8, 9);
        INSERT INTO schema_migrations VALUES (8, '008_b4_tarifs_client_pool', '${b4Ts}');
        CREATE TRIGGER fail_f1a_insert BEFORE INSERT ON schema_migrations
        WHEN NEW.version = 8
        BEGIN
          SELECT RAISE(ABORT, 'simulated F1A failure');
        END;
      `);
      base.sqlite.pragma("foreign_keys = ON");

      expect(() => runVersionedMigrations(base.sqlite)).toThrow(/simulated F1A failure/);
      // Verify the entire transaction rolled back: B4 is STILL at version 8 (NOT stranded at 9 without 8)
      const afterFail = base.sqlite
        .prepare("SELECT version, name FROM schema_migrations WHERE version >= 8 ORDER BY version")
        .all() as Array<{ version: number; name: string }>;
      expect(afterFail).toEqual([{ version: 8, name: "008_b4_tarifs_client_pool" }]);
      base.sqlite.close();
    });

    it("P0.2: two independent valid approvals for the same Google advertiser trigger exactly 1 mocked provider HTTP call", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Concurrent Google Approvals",
          country: "FR",
          brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
        },
        db
      );
      const brandId = project.brands[0].id;
      await saveConnectorSecret(
        { secretKey: TREG_SECRET_KEY, provider: "treg", token: "treg_live_p02_token_1234" },
        { db }
      );

      const priceFetcher = async (endpoint: string) => ({
        endpoint,
        unitPriceUsd: 0.0025,
        unitPriceMicro: 2500,
        pricingModel: "fixed_per_call" as const,
        sourceUrl: "https://treg.to/catalog/scrapecreators/v1-google-company-ads",
        verifiedAt: new Date().toISOString(),
      });

      // Obtain TWO independent valid approvals while cache is empty
      const quoteA = await quoteTregMetaAdsEnrichment(
        {
          projectId: project.id,
          brandIds: [brandId],
          endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
        },
        { db, priceFetcher }
      );
      const quoteB = await quoteTregMetaAdsEnrichment(
        {
          projectId: project.id,
          brandIds: [brandId],
          endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
        },
        { db, priceFetcher }
      );
      expect(quoteA.approvalTokenId).not.toBe(quoteB.approvalTokenId);

      let providerCalls = 0;
      const mockFetch = vi.fn(async () => {
        providerCalls++;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(
          JSON.stringify({
            ads: [
              {
                creativeId: "CR-GOOGLE-1",
                advertiserName: "BoursoBank",
                format: "TEXT",
                headline: "Compte gratuit BoursoBank",
                description: "0€ par mois",
                destinationUrl: "https://www.boursobank.com/compte",
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-treg-cost-micro": "2500",
            },
          }
        );
      });

      const settled = await Promise.allSettled([
        executeTregMetaAdsEnrichment(
          {
            projectId: project.id,
            approvalTokenId: quoteA.approvalTokenId,
            brandIds: [brandId],
            endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
          },
          {
            db,
            priceFetcher,
            fetchOptions: {
              fetchImpl: mockFetch as unknown as typeof fetch,
              dnsLookup: PUBLIC_DNS_LOOKUP,
            },
          }
        ),
        executeTregMetaAdsEnrichment(
          {
            projectId: project.id,
            approvalTokenId: quoteB.approvalTokenId,
            brandIds: [brandId],
            endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
          },
          {
            db,
            priceFetcher,
            fetchOptions: {
              fetchImpl: mockFetch as unknown as typeof fetch,
              dnsLookup: PUBLIC_DNS_LOOKUP,
            },
          }
        ),
      ]);

      expect(providerCalls).toBe(1);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const fulfilled = settled.filter((s) => s.status === "fulfilled");
      const rejected = settled.filter((s) => s.status === "rejected");
      expect(fulfilled.length).toBeGreaterThanOrEqual(1);
      if (rejected.length === 1) {
        const err = (rejected[0] as PromiseRejectedResult).reason as TregPolicyError;
        expect(["DUPLICATE_IN_FLIGHT", "PRICE_CHANGED"]).toContain(err.code);
      }
    });

    it("P0.3: isolates Meta EU DSA reach cache from Google ads sharing adArchiveId AND preserves Meta campaigns when topic-filtered Google grouping runs", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Cross-Channel Grouping Isolation",
          country: "FR",
          brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
        },
        db
      );
      const brandId = project.brands[0].id;
      const now = new Date().toISOString();

      // Seed Meta free EU DSA cache for adArchiveId "COLLIDE-77"
      await db.insert(collectorCache).values({
        cacheKey: makeAdDetailsCacheKey("COLLIDE-77"),
        capability: "paid_ads_eu_dsa",
        provider: "treg_meta_ads_free",
        domain: "boursobank.com",
        payloadJson: JSON.stringify({
          adArchiveId: "COLLIDE-77",
          euTotalReach: 88000,
          euTargetSummary: { locations: ["France"], ageMin: 18, ageMax: 65, gender: "ALL", payer: "BoursoBank" },
          euDemographics: null,
          displayFormat: "IMAGE",
          imageUrls: [],
          videoPreviewUrl: null,
          landingUrl: null,
        }),
        fetchedAt: now,
        expiresAt: "2099-12-31T23:59:59.000Z",
      });

      // Seed an existing pure auto-grouped Meta campaign (would be deleted if Google pruning leaks!)
      await db.insert(campaigns).values({
        id: "meta-camp-keep",
        brandId,
        name: "Assurance Auto Meta",
        status: "active",
        sourceType: "treg_meta_ads",
        channel: "meta",
        adsJson: JSON.stringify([
          {
            adArchiveId: "COLLIDE-77",
            headline: "Assurance Auto",
            body: "Devis auto en 2 minutes",
            ctaText: "Voir",
            platforms: ["Facebook"],
            startDate: "2026-11-01",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=COLLIDE-77",
            euTotalReach: 88000,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: now,
        updatedAt: now,
      });

      // Apply a brand adTopicFilter that EXCLUDES "assurance auto" and INCLUDES "carte bancaire"
      await updateBrandOverrides(
        project.id,
        brandId,
        {
          adTopicFilter: {
            includeKeywords: ["carte bancaire"],
            excludeKeywords: ["assurance auto"],
          },
        },
        db
      );

      // Seed a Google Ads observation containing an ad with the SAME raw adArchiveId "COLLIDE-77"
      await db.insert(runs).values({
        id: "run-p03",
        projectId: project.id,
        status: "completed",
        layerScope: "layer2_treg",
        inputsSnapshotJson: "{}",
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: "{}",
        startedAt: now,
        completedAt: now,
      });
      await db.insert(observations).values({
        id: "obs-google-p03",
        runId: "run-p03",
        brandId,
        capability: "paid_ads",
        provider: "treg_google_ads",
        endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          mode: "advertiser_snapshot",
          channel: "google_youtube",
          country: "FR",
          sampleAds: [
            {
              adArchiveId: "COLLIDE-77",
              headline: "Carte Bancaire Gratuite Ultim",
              body: "Ouvrez votre carte bancaire sans frais",
              ctaText: "Ouvrir",
              platforms: ["YouTube"],
              startDate: "2026-11-15",
              snapshotUrl: "https://adstransparency.google.com/advertiser/AR1/creative/COLLIDE-77",
            },
          ],
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: now,
      });

      const grouped = await groupImportedAdsIntoCampaigns(project.id, brandId, db, {
        channel: "google_youtube",
        autoCacheMedia: false,
      });
      expect(grouped).not.toBeNull();

      const allAfter = (await listBrandCampaigns(project.id, brandId, db)) || [];
      const metaCamp = allAfter.find((c) => c.id === "meta-camp-keep");
      const googleCamp = allAfter.find((c) => c.channel === "google_youtube");

      // 1. Existing Meta campaign MUST remain intact (never deleted or emptied by Google topic pruning!)
      expect(metaCamp).toBeDefined();
      expect(metaCamp!.ads).toHaveLength(1);
      expect(metaCamp!.ads[0].euTotalReach).toBe(88000);

      // 2. Google campaign with same raw adArchiveId MUST NOT inherit Meta's 88,000 EU DSA reach!
      expect(googleCamp).toBeDefined();
      expect(googleCamp!.ads).toHaveLength(1);
      expect(googleCamp!.ads[0].adArchiveId).toBe("COLLIDE-77");
      expect(googleCamp!.ads[0].euTotalReach).toBeUndefined();
      expect(googleCamp!.estimatedReach).toBeNull();
    });

    it("P0.4: rejects pre-planted destination symlinks on media write without touching outside target and enforces O_NOFOLLOW on reads", async () => {
      const db = getDb();
      const dataDir = process.env.DATA_DIR!;
      const pngBytes = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      ]);
      const sha = crypto.createHash("sha256").update(pngBytes).digest("hex");
      const shard = sha.slice(0, 2);

      // Plant an outside file + symlink at the exact deterministic media-cache destination
      const outsideFile = path.join(tmpDir, "outside-secret.txt");
      fs.writeFileSync(outsideFile, "DO_NOT_OVERWRITE", "utf8");
      const cacheRoot = resolveMediaCacheRoot(dataDir);
      const shardDir = path.join(cacheRoot, shard);
      fs.mkdirSync(shardDir, { recursive: true });
      const plantedLink = path.join(shardDir, `${sha}.png`);
      fs.symlinkSync(outsideFile, plantedLink);

      await expect(
        cacheRemoteMediaAsset(
          {
            sourceUrl: "https://cdn.example.com/pixel-symlink.png",
            mediaKind: "image",
            throwOnError: true,
          },
          {
            db,
            dataDir,
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () =>
              new Response(pngBytes, {
                status: 200,
                headers: { "content-type": "image/png" },
              })
            ) as unknown as typeof fetch,
          }
        )
      ).rejects.toMatchObject({ code: "PATH_TRAVERSAL" });

      // Outside target file MUST remain untouched!
      expect(fs.readFileSync(outsideFile, "utf8")).toBe("DO_NOT_OVERWRITE");

      // Clean up planted symlink, write a legitimate asset, then swap to symlink for read test
      fs.unlinkSync(plantedLink);
      const saved = await cacheRemoteMediaAsset(
        {
          sourceUrl: "https://cdn.example.com/pixel-valid.png",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          db,
          dataDir,
          dnsLookup: PUBLIC_DNS_LOOKUP,
          fetchImpl: vi.fn(async () =>
            new Response(pngBytes, {
              status: 200,
              headers: { "content-type": "image/png" },
            })
          ) as unknown as typeof fetch,
        }
      );
      expect(saved.asset.status).toBe("cached");

      // Replace stored file with symlink and verify readCachedMediaAsset fails closed
      fs.unlinkSync(plantedLink);
      fs.symlinkSync(outsideFile, plantedLink);
      await expect(
        readCachedMediaAsset(saved.asset.id, { db, dataDir })
      ).rejects.toBeInstanceOf(MediaCacheError);
    });

    it("P0.5: DELETE /api/projects/[id]/tarifs/[scheduleId] returns 409 HUMAN_LOCKED for agent actor and preserves schedule & snapshots", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Tarif Delete Human-Lock",
          country: "FR",
          brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
        },
        db
      );
      const brandId = project.brands[0].id;

      const created = (await createFeeSchedule(
        project.id,
        {
          brandId,
          bankName: "BoursoBank",
          offerName: "Ultim Locked",
          monthlySubscriptionEur: 0,
          fxPaymentPct: 0,
          humanLocked: true,
        },
        { actor: "human", db }
      ))!;

      const snapsBefore = await listFeeScheduleSnapshots(project.id, created.id, db);
      expect(snapsBefore.length).toBeGreaterThanOrEqual(1);

      // Agent DELETE MUST fail with 409 HUMAN_LOCKED
      const agentDelRes = await deleteTarifRoute(
        new Request(`http://localhost:3000/api/projects/${project.id}/tarifs/${created.id}`, {
          method: "DELETE",
          headers: { "x-benchmark-actor": "agent" },
        }),
        { params: Promise.resolve({ id: project.id, scheduleId: created.id }) }
      );
      expect(agentDelRes.status).toBe(409);
      const agentDelJson = (await agentDelRes.json()) as { code: string };
      expect(agentDelJson.code).toBe("HUMAN_LOCKED");

      // Snapshots must still be intact
      const snapsAfterAgent = await listFeeScheduleSnapshots(project.id, created.id, db);
      expect(snapsAfterAgent).toHaveLength(snapsBefore.length);

      // Human DELETE succeeds
      const humanDelRes = await deleteTarifRoute(
        new Request(`http://localhost:3000/api/projects/${project.id}/tarifs/${created.id}`, {
          method: "DELETE",
          headers: { "x-benchmark-actor": "human" },
        }),
        { params: Promise.resolve({ id: project.id, scheduleId: created.id }) }
      );
      expect(humanDelRes.status).toBe(200);
    });

    it("P0.6: strips signed storage query credentials (X-Amz-Signature, X-Amz-Credential, etc.) from agent HTTP context and MCP get_brand_context", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Signed URL Sanitization",
          country: "FR",
          brands: [{ name: "Hello bank!", domain: "hellobank.fr" }],
        },
        db
      );
      const brandId = project.brands[0].id;
      const now = new Date().toISOString();

      const signedPdfUrl =
        "https://storage.example.com/tarifs/2026.pdf?v=2&X-Amz-Signature=SIG_SECRET_999&X-Amz-Credential=AKIA_CRED_888&X-Amz-Security-Token=STS_TOK_777&X-Goog-Signature=GOOG_SIG_666&AWSAccessKeyId=AWS_KEY_555&sig=SAS_SIG_444&key=API_KEY_333&token=TOK_222";

      await createFeeSchedule(
        project.id,
        {
          brandId,
          bankName: "Hello bank!",
          offerName: "Hello Prime",
          monthlySubscriptionEur: 5,
          sourcePdfUrl: signedPdfUrl,
          citations: [
            {
              label: "Signed Brochure PDF",
              url: signedPdfUrl,
            },
          ],
        },
        { actor: "human", db }
      );

      await db.insert(tarifPdfWatches).values({
        id: "watch-signed-1",
        projectId: project.id,
        brandId,
        label: "Brochure Watch",
        pdfUrl: signedPdfUrl,
        status: "error",
        lastError: `Fetch failed for ${signedPdfUrl} (HTTP 403)`,
        createdAt: now,
        updatedAt: now,
      });

      const forbiddenTokens = [
        "SIG_SECRET_999",
        "AKIA_CRED_888",
        "STS_TOK_777",
        "GOOG_SIG_666",
        "AWS_KEY_555",
        "SAS_SIG_444",
        "API_KEY_333",
        "TOK_222",
        "X-Amz-Signature",
        "X-Amz-Credential",
        "X-Amz-Security-Token",
      ];

      // 1. Direct HTTP /api/agent/.../context
      const httpRes = await getAgentContextRoute(
        new Request(`http://localhost:3000/api/agent/projects/${project.id}/brands/${brandId}/context`),
        { params: Promise.resolve({ id: project.id, brandId }) }
      );
      expect(httpRes.status).toBe(200);
      const httpText = await httpRes.text();
      for (const secret of forbiddenTokens) {
        expect(httpText).not.toContain(secret);
      }
      // Benign query param (?v=2) preserved
      expect(httpText).toContain("https://storage.example.com/tarifs/2026.pdf?v=2");

      // 2. MCP get_brand_context handler
      const mcp = createMcpHandler({
        apiUrl: "http://localhost:3000",
        fetchImpl: async (url: string) =>
          getAgentContextRoute(new Request(url), {
            params: Promise.resolve({ id: project.id, brandId }),
          }),
      });
      const mcpRes = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "get_brand_context",
          arguments: { projectId: project.id, brandId },
        },
      })) as { result?: unknown };
      const mcpText = JSON.stringify(mcpRes);
      for (const secret of forbiddenTokens) {
        expect(mcpText).not.toContain(secret);
      }
      expect(mcpText).toContain("https://storage.example.com/tarifs/2026.pdf?v=2");
    });

    it("P1.1: verifyFreshTregPrice fails closed (PRICE_UNKNOWN) on HTTP 503 and explicit variable-pricing responses instead of returning static $0.00188 fallback", async () => {
      // HTTP 503 MUST fail closed with 502 PRICE_UNKNOWN
      await expect(
        verifyFreshTregPrice(SCRAPECREATORS_TREG_ENDPOINT, {
          fetchOptions: {
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () => new Response("Service Unavailable", { status: 503 })) as unknown as typeof fetch,
          },
        })
      ).rejects.toMatchObject({ code: "PRICE_UNKNOWN", httpStatus: 502 });

      // Explicit variable-pricing JSON MUST fail closed with 422 PRICE_UNKNOWN
      await expect(
        verifyFreshTregPrice(SCRAPECREATORS_TREG_ENDPOINT, {
          fetchOptions: {
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () =>
              new Response(
                JSON.stringify({
                  endpoint: SCRAPECREATORS_TREG_ENDPOINT,
                  price_varies: true,
                  pricing_model: "variable",
                }),
                { status: 200, headers: { "content-type": "application/json" } }
              )
            ) as unknown as typeof fetch,
          },
        })
      ).rejects.toMatchObject({ code: "PRICE_UNKNOWN", httpStatus: 422 });

      // Explicit variable-pricing HTML MUST fail closed with 422 PRICE_UNKNOWN
      await expect(
        verifyFreshTregPrice(SCRAPECREATORS_TREG_ENDPOINT, {
          fetchOptions: {
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () =>
              new Response("<html><body>Price varies per item</body></html>", {
                status: 200,
                headers: { "content-type": "text/html" },
              })
            ) as unknown as typeof fetch,
          },
        })
      ).rejects.toMatchObject({ code: "PRICE_UNKNOWN", httpStatus: 422 });

      // Unrecognized HTTP 200 maintenance HTML MUST fail closed with 422 PRICE_UNKNOWN (no $0.00188 fallback)
      await expect(
        verifyFreshTregPrice(SCRAPECREATORS_TREG_ENDPOINT, {
          fetchOptions: {
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () =>
              new Response("<html><body>Scheduled Maintenance — Back Soon</body></html>", {
                status: 200,
                headers: { "content-type": "text/html" },
              })
            ) as unknown as typeof fetch,
          },
        })
      ).rejects.toMatchObject({ code: "PRICE_UNKNOWN", httpStatus: 422 });

      // HTTP 204 empty response MUST fail closed with 422 PRICE_UNKNOWN (no $0.00188 fallback)
      await expect(
        verifyFreshTregPrice(SCRAPECREATORS_TREG_ENDPOINT, {
          fetchOptions: {
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch,
          },
        })
      ).rejects.toMatchObject({ code: "PRICE_UNKNOWN", httpStatus: 422 });
    });

    it("P1.2: billed HTTP 500 with x-treg-cost-micro keeps paid_operations status consistent with confirmed run billing", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Billed 500 Consistency",
          country: "FR",
          brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
        },
        db
      );
      const brandId = project.brands[0].id;
      await saveConnectorSecret(
        { secretKey: TREG_SECRET_KEY, provider: "treg", token: "treg_live_p12_token_5678" },
        { db }
      );

      const priceFetcher = async (endpoint: string) => ({
        endpoint,
        unitPriceUsd: 0.0025,
        unitPriceMicro: 2500,
        pricingModel: "fixed_per_call" as const,
        sourceUrl: "https://treg.to/catalog/scrapecreators/v1-google-company-ads",
        verifiedAt: new Date().toISOString(),
      });

      const quote = await quoteTregMetaAdsEnrichment(
        {
          projectId: project.id,
          brandIds: [brandId],
          endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
        },
        { db, priceFetcher }
      );

      const execRes = await executeTregMetaAdsEnrichment(
        {
          projectId: project.id,
          approvalTokenId: quote.approvalTokenId,
          brandIds: [brandId],
          endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
        },
        {
          db,
          priceFetcher,
          fetchOptions: {
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () =>
              new Response("Internal Server Error", {
                status: 500,
                headers: { "x-treg-cost-micro": "2500" },
              })
            ) as unknown as typeof fetch,
          },
        }
      );

      expect(execRes.costStatus).toBe("confirmed");
      expect(execRes.actualCostUsd).toBe(0.0025);

      const opRows = await db
        .select()
        .from(paidOperations)
        .where(eq(paidOperations.runId, execRes.runId));
      expect(opRows).toHaveLength(1);
      expect(opRows[0].status).toBe("completed");
      expect(opRows[0].status).not.toBe("failed_not_charged");
    });

    it("P1.4: safeFetch enforces independent wire-byte and decoded-byte limits against gzip zip-bombs", async () => {
      // 1 MB of zeroes compresses to ~1 KB of gzip bytes (classic zip-bomb ratio > 1000x)
      const bombRaw = Buffer.alloc(1024 * 1024, 0x41);
      const bombGzip = zlib.gzipSync(bombRaw);
      expect(bombGzip.byteLength).toBeLessThan(4096);

      const mockHttpsRequest = ((_opts: unknown, cb: (res: http.IncomingMessage) => void) => {
        const req = new EventEmitter() as http.ClientRequest;
        req.write = () => true;
        req.end = () => {
          const passThrough = new PassThrough();
          const resStream = passThrough as unknown as http.IncomingMessage;
          resStream.statusCode = 200;
          resStream.headers = {
            "content-type": "text/plain; charset=utf-8",
            "content-encoding": "gzip",
          };
          cb(resStream);
          passThrough.end(bombGzip);
          return req;
        };
        req.destroy = () => req;
        return req;
      }) as unknown as typeof http.request;

      const res = await safeFetch("https://example.com/bomb", {
        maxBytes: 8192,
        dnsLookup: PUBLIC_DNS_LOOKUP,
        transport: { httpsRequest: mockHttpsRequest },
      });

      expect(res.truncated).toBe(true);
      expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(8192);
    });

    it("P1.5: watchTarifPdf rejects conflicting pdfUrl changes on an existing watchId and requires %PDF- magic bytes even with application/pdf Content-Type", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "PDF Watcher Hardening",
          country: "FR",
          brands: [{ name: "Fortuneo", domain: "fortuneo.fr" }],
        },
        db
      );
      const brandId = project.brands[0].id;
      const validPdf = Buffer.from("%PDF-1.7\n1 0 obj << >> endobj\n%%EOF");

      const initial = (await watchTarifPdf(
        project.id,
        brandId,
        { pdfUrl: "https://www.fortuneo.fr/tarifs-2026.pdf", label: "Fortuneo Tarifs" },
        {
          db,
          fetchOptions: {
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () =>
              new Response(validPdf, {
                status: 200,
                headers: { "content-type": "application/pdf", etag: '"v1"' },
              })
            ) as unknown as typeof fetch,
          },
        }
      ))!;
      expect(initial.outcome).toBe("initial");

      // Changing pdfUrl on existing watchId MUST be rejected with 400 INVALID_INPUT
      await expect(
        watchTarifPdf(
          project.id,
          brandId,
          {
            watchId: initial.watch.id,
            pdfUrl: "https://www.fortuneo.fr/different-brochure.pdf",
          },
          { db }
        )
      ).rejects.toMatchObject({ code: "INVALID_INPUT", httpStatus: 400 });

      // Non-PDF bytes with Content-Type: application/pdf MUST be rejected with 422 INVALID_PDF
      await expect(
        watchTarifPdf(
          project.id,
          brandId,
          { pdfUrl: "https://www.fortuneo.fr/spoofed.pdf" },
          {
            db,
            fetchOptions: {
              dnsLookup: PUBLIC_DNS_LOOKUP,
              fetchImpl: vi.fn(async () =>
                new Response(Buffer.from("NOT_A_REAL_PDF_BINARY_PAYLOAD"), {
                  status: 200,
                  headers: { "content-type": "application/pdf" },
                })
              ) as unknown as typeof fetch,
            },
          }
        )
      ).rejects.toMatchObject({ code: "INVALID_PDF", httpStatus: 422 });
    });

    it("P1.6: Brand PATCH rejects loopback/private googleAdvertiserDomain, control chars in advertiser names, and never echoes raw credentials in errors", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Advertiser Override Validation",
          country: "FR",
          brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
        },
        db
      );
      const brandId = project.brands[0].id;

      for (const badDomain of [
        "localhost",
        "127.0.0.1",
        "127.1",
        "127.0.1",
        "0",
        "0.0.0.0",
        "app.internal",
        "printer.local",
        "https://admin:superSecretPass99@boursobank.com",
      ]) {
        const res = await patchBrandRoute(
          new Request("http://localhost:3000/api/projects/x/brands/y", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ googleAdvertiserDomain: badDomain }),
          }),
          { params: Promise.resolve({ id: project.id, brandId }) }
        );
        expect(res.status).toBe(400);
        const text = await res.text();
        expect(text).not.toContain("superSecretPass99");
      }

      const ctrlRes = await patchBrandRoute(
        new Request("http://localhost:3000/api/projects/x/brands/y", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ tiktokAdvertiserQuery: "Bourso\u0000Bank\r\n" }),
        }),
        { params: Promise.resolve({ id: project.id, brandId }) }
      );
      expect(ctrlRes.status).toBe(400);

      const entryCredRes = await patchBrandRoute(
        new Request("http://localhost:3000/api/projects/x/brands/y", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ entryUrl: "https://user:entrySecret777@boursobank.com/" }),
        }),
        { params: Promise.resolve({ id: project.id, brandId }) }
      );
      expect(entryCredRes.status).toBe(400);
      expect(await entryCredRes.text()).not.toContain("entrySecret777");
    });

    it("Re-review #1: rejects partial unique indexes on client_pool_estimates and wrong-target-column FKs (project_brands(domain))", () => {
      // (a) Partial unique index on client_pool_estimates must be rejected
      const partialPath = path.join(tmpDir, "rereview-partial-idx.db");
      const db1 = initDatabase(partialPath);
      db1.sqlite.exec(`
        DROP INDEX idx_client_pool_estimates_unique_brand;
        CREATE UNIQUE INDEX idx_client_pool_estimates_unique_brand
          ON client_pool_estimates(project_id, brand_id)
          WHERE confidence = 'high';
      `);
      db1.sqlite.close();

      expect(() => initDatabase(partialPath)).toThrow(/partial=true/i);

      // (b) Malformed FK targeting wrong parent column (project_brands(domain) instead of project_brands(id))
      const wrongFkPath = path.join(tmpDir, "rereview-wrong-fk-col.db");
      const db2 = initDatabase(wrongFkPath);
      db2.sqlite.pragma("foreign_keys = OFF");
      db2.sqlite.exec(`
        DROP TABLE client_pool_estimates;
        CREATE TABLE client_pool_estimates (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          brand_id TEXT NOT NULL REFERENCES project_brands(domain) ON DELETE CASCADE,
          confidence TEXT NOT NULL DEFAULT 'low',
          acquisition_demographics_json TEXT NOT NULL DEFAULT '{}',
          geo_distribution_json TEXT NOT NULL DEFAULT '{}',
          segment_signals_json TEXT NOT NULL DEFAULT '[]',
          persona_mix_json TEXT NOT NULL DEFAULT '{}',
          human_locked INTEGER NOT NULL DEFAULT 0,
          citations_json TEXT NOT NULL DEFAULT '[]',
          computed_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX idx_client_pool_estimates_project ON client_pool_estimates(project_id);
        CREATE UNIQUE INDEX idx_client_pool_estimates_unique_brand ON client_pool_estimates(project_id, brand_id);
      `);
      db2.sqlite.pragma("foreign_keys = ON");
      db2.sqlite.close();

      expect(() => initDatabase(wrongFkPath)).toThrow(
        /missing foreign key brand_id -> project_brands\(id\)/i
      );
    });

    it("Re-review #2: scrubs ?sig=... from PDF URLs with parentheses in filename when DNS fails and watch.lastError is returned via MCP context", async () => {
      const db = getDb();
      const project = await createProject(
        {
          name: "Paren Signed URL Watch Error",
          country: "FR",
          brands: [{ name: "Hello bank!", domain: "hellobank.fr" }],
        },
        db
      );
      const brandId = project.brands[0].id;
      const parenUrl =
        "https://storage.example.com/tarifs(2026).pdf?v=1&sig=PAREN_SIG_SECRET_999&sv=2022-11-02&se=2026-12-31&sp=r";

      // Seed initial watch so subsequent DNS failure writes watch.lastError
      const validPdf = Buffer.from("%PDF-1.7\n1 0 obj << >> endobj\n%%EOF");
      const seeded = (await watchTarifPdf(
        project.id,
        brandId,
        { pdfUrl: parenUrl, label: "Tarifs (2026)" },
        {
          db,
          fetchOptions: {
            dnsLookup: PUBLIC_DNS_LOOKUP,
            fetchImpl: vi.fn(async () =>
              new Response(validPdf, {
                status: 200,
                headers: { "content-type": "application/pdf" },
              })
            ) as unknown as typeof fetch,
          },
        }
      ))!;

      // Trigger DNS failure containing the full URL with parentheses and ?sig=...
      await expect(
        watchTarifPdf(
          project.id,
          brandId,
          { watchId: seeded.watch.id, force: true },
          {
            db,
            fetchOptions: {
              dnsLookup: async () => {
                throw new Error(`ENOTFOUND while resolving ${parenUrl}`);
              },
            },
          }
        )
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

      // Verify MCP get_brand_context contains zero `PAREN_SIG_SECRET_999` or `sig=` in pdfUrl or lastError
      const mcp = createMcpHandler({
        apiUrl: "http://localhost:3000",
        fetchImpl: async (url: string) =>
          getAgentContextRoute(new Request(url), {
            params: Promise.resolve({ id: project.id, brandId }),
          }),
      });
      const mcpRes = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 77,
        method: "tools/call",
        params: {
          name: "get_brand_context",
          arguments: { projectId: project.id, brandId },
        },
      })) as { result?: unknown };

      const mcpText = JSON.stringify(mcpRes);
      expect(mcpText).not.toContain("PAREN_SIG_SECRET_999");
      expect(mcpText).not.toContain("sig=");
      expect(mcpText).toContain("https://storage.example.com/tarifs(2026).pdf?v=1");
    });
  });
});
