import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { initDatabase, type AppDb } from "@/db";
import {
  collectorCache,
  observations,
  offerCampaigns,
  runs,
} from "@/db/schema";
import { redactDeep, redactSecretValue } from "@/lib/vault/crypto";
import { saveConnectorSecret, TREG_PROVIDER, TREG_SECRET_KEY } from "@/lib/vault/store";
import { VaultUnavailableError } from "@/lib/vault/key-provider";
import { ALLOWLISTED_TREG_ENDPOINT, TregPolicyError } from "@/lib/treg/pricing";
import {
  executeTregMetaAdsEnrichment,
  makeTregCacheKey,
  parseTregAdvertiserPayload,
  quoteTregMetaAdsEnrichment,
} from "@/lib/treg/connector";
import { executePinnedNodeRequest } from "@/lib/net/safe-fetch";
import { summarizeTregImportOutcome } from "@/components/workspace/treg-enrich-dialog";
import { buildProjectExportUrl } from "@/components/workspace/benchmark-workspace";
import {
  asCommsMarTech,
  asCompanyIdentity,
  asHomepageMessaging,
  asOffersPricing,
  asPaidAds,
} from "@/components/workspace/brand-tabs/adapters";
import { normalizeDomain, type ObservationRecord } from "@/lib/types";
import { createProject, updateBrandOverrides } from "@/lib/projects/service";
import { extractMetaPageId } from "@/lib/treg/meta-page-id";
import {
  parseAndRankMetaPageSearchResults,
  searchMetaPageIdsViaTreg,
  TREG_FIND_PAGE_ID_ENDPOINT,
} from "@/lib/treg/find-page-id";
import {
  BANKING_PRICE_CHART_TEMPLATE,
  createBrandOffer,
  deleteBrandOffer,
  listBrandOffers,
  listProjectPriceChart,
  seedBankingPriceChartRows,
  updateBrandOffer,
  upsertPriceChartItem,
} from "@/lib/workspace/offers-service";
import {
  draftBrandProfileFromLatestCapture,
  getBrandProfile,
  saveBrandProfile,
} from "@/lib/workspace/branding-service";
import {
  clusterAdsIntoCampaignDrafts,
  createBrandCampaign,
  deleteBrandCampaign,
  groupImportedAdsIntoCampaigns,
  listBrandCampaigns,
  updateBrandCampaign,
} from "@/lib/workspace/campaigns-service";
import {
  buildSafeContentDisposition,
  CaptureSecurityError,
  deleteManualCapture,
  listBrandManualCaptures,
  MAX_CAPTURE_BYTES,
  readManualCaptureFile,
  resolveContainedUploadPath,
  saveManualCapture,
} from "@/lib/workspace/captures-service";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

const fixedPrice001 = async () => ({
  endpoint: ALLOWLISTED_TREG_ENDPOINT,
  unitPriceUsd: 0.01,
  pricingModel: "fixed_per_call" as const,
  sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
  verifiedAt: new Date().toISOString(),
});

describe("v0.5 Core Marketing Workspace & 5 Bundled Practical Hardening Fixes", () => {
  let tmpDir: string;
  let dataDir: string;
  let dbPath: string;
  let db: AppDb;
  let sqlite: Database.Database;
  let validMasterKeyHex: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-v05-test-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    dbPath = path.join(dataDir, "benchmark.db");
    const initialized = initDatabase(dbPath);
    db = initialized.db;
    sqlite = initialized.sqlite;
    validMasterKeyHex = crypto.randomBytes(32).toString("hex");
  });

  afterEach(() => {
    try {
      sqlite.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 0. 5 Bundled Practical Hardening Fixes
  // =========================================================================

  it("Fix 1: preserves legitimate provider identifier 'treg_meta_ads' in JSON exports while redacting real Treg tokens", () => {
    const realToken = "treg_live_9a8b7c6d5e4f3210";
    const exportObj = {
      provider: "treg_meta_ads",
      secretKey: "treg_api_token",
      leakedToken: realToken,
      genericToken: "treg_sk_1234567890abcdef",
      headerLeak: "X-Treg-Token: secret_xyz_123",
    };

    const redactedObj = redactDeep(exportObj, realToken);
    const jsonText = redactSecretValue(JSON.stringify(redactedObj), realToken);

    expect(redactedObj.provider).toBe("treg_meta_ads");
    expect(redactedObj.secretKey).toBe("treg_api_token");
    expect(redactedObj.leakedToken).toBe("[REDACTED]");
    expect(redactedObj.genericToken).toBe("[REDACTED]");
    expect(redactedObj.headerLeak).toBe("X-Treg-Token: [REDACTED]");
    expect(jsonText).toContain('"provider":"treg_meta_ads"');
    expect(jsonText).not.toContain(realToken);
    expect(jsonText).not.toContain("treg_sk_1234567890abcdef");
  });

  it("Fix 2: deep-redacts decoded Treg JSON immediately after JSON.parse (before slicing) and rejects malformed cached JSON rows", async () => {
    // 2a. Unicode-escaped secret straddling the 140-char headline truncation boundary!
    const secret = "treg_live_unicode_secret_987654";
    // Encode the leading 't' as \u0074 so raw string pre-parse replace cannot match it
    const unicodeEscapedSecret = `\\u0074${secret.slice(1)}`;
    const rawJson = `{"ads":[{"ad_archive_id":"ad-1","headline":"${"X".repeat(132)}${unicodeEscapedSecret}trailing","body":"Hello"}]}`;

    const parsed = parseTregAdvertiserPayload(
      rawJson,
      { country: "FR", metaPageId: "123456" },
      "call-1",
      "confirmed",
      { secretToRedact: secret }
    );

    const headline = parsed.sampleAds?.[0]?.headline || "";
    expect(headline).not.toContain("treg_live");
    expect(headline).not.toContain("unicode_secret");
    expect(headline).toContain("[REDACT"); // Redacted BEFORE .slice(0, 140)!

    // 2b. Malformed cached JSON row in collector_cache MUST be rejected cleanly (never ok + 0 ads)
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: secret },
      { db, env, dataDir }
    );
    const proj = await createProject(
      {
        name: "Malformed Cache Project",
        country: "FR",
        brands: [
          {
            domain: "boursobank.com",
            name: "BoursoBank",
            overrides: { metaPageId: "12345678" },
          },
        ],
      },
      db
    );
    const bId = proj.brands[0].id;
    const cacheKey = makeTregCacheKey(ALLOWLISTED_TREG_ENDPOINT, "12345678", "FR");
    await db.insert(collectorCache).values({
      cacheKey,
      capability: "paid_ads",
      provider: "treg_meta_ads",
      domain: "boursobank.com",
      payloadJson: "{not valid json!!!",
      fetchedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const quote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [bId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    expect(quote.cachedCalls).toBe(1);
    expect(quote.quotedTotalUsd).toBe(0);

    const exec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: quote.approvalTokenId, brandIds: [bId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );

    expect(exec.results[0].status).toBe("error");
    expect(exec.results[0].activeAdCount).toBeNull();
    expect(exec.results[0].error).toContain("malformed JSON");

    // Corrupt row should have been evicted from collector_cache
    const remaining = await db
      .select()
      .from(collectorCache)
      .where(eq(collectorCache.cacheKey, cacheKey));
    expect(remaining).toHaveLength(0);
  });

  it("Fix 3: passes agent: false on executePinnedNodeRequest to prevent keep-alive socket reuse across changing DNS pins", async () => {
    const capturedOptions: http.RequestOptions[] = [];

    const mockHttpRequest = vi.fn(
      (options: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
        capturedOptions.push(options);
        const fakeReq = new (require("node:events").EventEmitter)() as http.ClientRequest;
        fakeReq.write = () => true;
        fakeReq.destroy = () => fakeReq;
        fakeReq.end = () => {
          const fakeRes = new (require("node:stream").Readable)({
            read() {},
          }) as http.IncomingMessage;
          fakeRes.statusCode = 200;
          fakeRes.headers = { "content-type": "text/plain" };
          cb?.(fakeRes);
          fakeRes.push("ok");
          fakeRes.push(null);
          return fakeReq;
        };
        return fakeReq;
      }
    );

    const res = await executePinnedNodeRequest({
      parsedUrl: new URL("http://example.com/test"),
      hostname: "example.com",
      resolvedAddresses: [{ address: "93.184.216.34", family: 4 }],
      method: "GET",
      headers: {},
      timeoutMs: 3000,
      maxBytes: 1024,
      transport: { httpRequest: mockHttpRequest as unknown as typeof http.request },
    });

    expect(res.status).toBe(200);
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0].agent).toBe(false);
  });

  it("Fix 4: derives Treg import completion banner from per-brand statuses and forwards compareRunId in export URLs", () => {
    const allFailed = summarizeTregImportOutcome({
      costStatus: "not_charged",
      results: [
        {
          brandId: "b1",
          brandName: "BoursoBank",
          status: "error",
          cached: false,
          costUsd: 0,
          costStatus: "not_charged",
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: "HTTP 500",
        },
      ],
    });
    expect(allFailed.tone).toBe("error");
    expect(allFailed.title).not.toContain("Complete");

    const allUncertain = summarizeTregImportOutcome({
      costStatus: "uncertain",
      results: [
        {
          brandId: "b1",
          brandName: "BoursoBank",
          status: "error",
          cached: false,
          costUsd: 0,
          costStatus: "uncertain",
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: "Timeout",
        },
      ],
    });
    expect(allUncertain.tone).toBe("error");
    expect(allUncertain.title).toContain("Pending Check");

    const partial = summarizeTregImportOutcome({
      costStatus: "confirmed",
      results: [
        {
          brandId: "b1",
          brandName: "BoursoBank",
          status: "ok",
          cached: false,
          costUsd: 0.01,
          costStatus: "confirmed",
          activeAdCount: 28,
          adsReturned: 28,
          truncated: false,
          error: null,
        },
        {
          brandId: "b2",
          brandName: "Fortuneo",
          status: "error",
          cached: false,
          costUsd: 0,
          costStatus: "not_charged",
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: "HTTP 500",
        },
      ],
    });
    expect(partial.tone).toBe("partial");
    expect(partial.title).toContain("1/2");

    const allOk = summarizeTregImportOutcome({
      costStatus: "confirmed",
      results: [
        {
          brandId: "b1",
          brandName: "BoursoBank",
          status: "ok",
          cached: false,
          costUsd: 0.01,
          costStatus: "confirmed",
          activeAdCount: 28,
          adsReturned: 28,
          truncated: false,
          error: null,
        },
      ],
    });
    expect(allOk.tone).toBe("success");
    expect(allOk.title).toBe("Import Complete");

    const jsonUrl = buildProjectExportUrl("proj-1", "json", {
      runId: "run-2",
      compareRunId: "run-1",
    });
    const mdUrl = buildProjectExportUrl("proj-1", "markdown", {
      runId: "run-2",
      compareRunId: "run-1",
    });
    expect(jsonUrl).toBe("/api/projects/proj-1/export?format=json&runId=run-2&compareRunId=run-1");
    expect(mdUrl).toBe("/api/projects/proj-1/export?format=markdown&runId=run-2&compareRunId=run-1");
  });

  it("Fix 5: filters null/non-object entries safely in array adapters and rejects credential-bearing domains", async () => {
    const baseObs: ObservationRecord = {
      id: "o1",
      runId: "r1",
      brandId: "b1",
      capability: "offers_pricing",
      provider: "test",
      endpoint: "GET",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 10,
      cached: false,
      costUsd: 0,
      evidence: {},
      typedValue: {},
      warnings: [],
      links: [],
      error: null,
      fetchedAt: new Date().toISOString(),
    };

    const offersAdapted = asOffersPricing({
      ...baseObs,
      typedValue: {
        offerPages: [null, "bad", 42, ["arr"], { requestedUrl: "https://a.fr/tarifs", reachable: true }],
      },
    });
    expect(offersAdapted.offerPages).toHaveLength(1);
    expect(offersAdapted.offerPages[0].requestedUrl).toBe("https://a.fr/tarifs");

    const adsAdapted = asPaidAds({
      ...baseObs,
      typedValue: {
        mode: "advertiser_snapshot",
        sampleAds: [null, undefined, "string", ["nested"], { adArchiveId: "123", headline: "Hello" }],
      },
    });
    expect(adsAdapted.sampleAds).toHaveLength(1);
    expect(adsAdapted.sampleAds?.[0]?.adArchiveId).toBe("123");

    const companyAdapted = asCompanyIdentity({
      ...baseObs,
      typedValue: {
        candidates: [null, 123, ["arr"], { siren: "123456789", fullName: "ACME SA" }],
      },
    });
    expect(companyAdapted.candidates).toHaveLength(1);
    expect(companyAdapted.candidates[0].siren).toBe("123456789");

    const msgAdapted = asHomepageMessaging({
      ...baseObs,
      typedValue: {
        topCtas: [null, ["arr"], { text: "Open account", href: "https://a.fr" }],
      },
    });
    expect(msgAdapted.topCtas).toHaveLength(1);

    const martechAdapted = asCommsMarTech({
      ...baseObs,
      typedValue: {
        martechDetected: [null, ["arr"], { category: "analytics", name: "GA4" }],
      },
    });
    expect(martechAdapted.martechDetected).toHaveLength(1);

    // Reject credential-bearing domains cleanly
    expect(() => normalizeDomain("https://user:pass@boursobank.com")).toThrow();
    expect(() => normalizeDomain("user:pass@boursobank.com")).toThrow();
    expect(() => normalizeDomain("admin@boursobank.com")).toThrow();
    expect(() => normalizeDomain("boursobank.com:8443")).toThrow();
    expect(normalizeDomain("https://www.boursobank.com/compte")).toBe("boursobank.com");

    await expect(
      createProject(
        {
          name: "Bad Domain Test",
          country: "FR",
          brands: [{ domain: "https://user:secret@example.com" }],
        },
        db
      )
    ).rejects.toThrow(/credentials not allowed/i);
  });

  // =========================================================================
  // 1. Versioned Migration Idempotency & Legacy DB Preservation
  // =========================================================================

  it("applies v0.5 migration idempotently on legacy v0.4.1 DB while preserving all existing rows", () => {
    const legacyPath = path.join(tmpDir, "legacy-v041.db");
    const legacy = new Database(legacyPath);
    legacy.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE folders (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT 'FR', preset_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE project_brands (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, domain TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, aliases_json TEXT NOT NULL DEFAULT '[]', overrides_json TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE runs (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, status TEXT NOT NULL, layer_scope TEXT NOT NULL, inputs_snapshot_json TEXT NOT NULL, quoted_cost_usd REAL NOT NULL DEFAULT 0, actual_cost_usd REAL, cost_status TEXT NOT NULL DEFAULT 'free', progress_json TEXT NOT NULL DEFAULT '{}', started_at TEXT NOT NULL, updated_at TEXT, dispatched_at TEXT, completed_at TEXT);
      CREATE TABLE observations (id TEXT PRIMARY KEY NOT NULL, run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE, capability TEXT NOT NULL, provider TEXT NOT NULL, endpoint TEXT NOT NULL, schema_version TEXT NOT NULL, status TEXT NOT NULL, latency_ms INTEGER NOT NULL DEFAULT 0, cached INTEGER NOT NULL DEFAULT 0, cost_usd REAL NOT NULL DEFAULT 0, evidence_json TEXT NOT NULL DEFAULT '{}', typed_value_json TEXT NOT NULL DEFAULT '{}', warnings_json TEXT NOT NULL DEFAULT '[]', links_json TEXT NOT NULL DEFAULT '[]', error_json TEXT, fetched_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, '001_projects_folder_id_fk', '2026-12-28T00:00:00Z');
      INSERT INTO schema_migrations VALUES (2, '002_legacy_preset_axa_entry_url', '2026-12-28T00:00:00Z');
      INSERT INTO schema_migrations VALUES (3, '003_v041_hardening_columns_and_paid_ops', '2026-12-28T00:00:00Z');
      INSERT INTO projects VALUES ('p1', NULL, 'FR Banking', '', 'FR', NULL, '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z');
      INSERT INTO project_brands VALUES ('b1', 'p1', 'boursobank.com', 'BoursoBank', 0, '[]', '{"metaPageId":"100064350794391"}');
      INSERT INTO runs VALUES ('r1', 'p1', 'completed', 'layer2_treg', '{}', 0.01, 0.01, 'confirmed', '{}', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z', '2026-12-28T00:00:00Z');
      INSERT INTO observations VALUES ('obs-28-ads', 'r1', 'b1', 'paid_ads', 'treg_meta_ads', 'virloai.meta-ads.library.advertiser', '1.0.0', 'ok', 100, 0, 0.01, '{}', '{"mode":"advertiser_snapshot","activeAdCount":28,"adsReturned":28}', '[]', '[]', NULL, '2026-12-28T00:00:00Z');
    `);
    legacy.close();

    // First init -> creates all 6 v0.5 tables & records migration 4
    const m1 = initDatabase(legacyPath);
    try {
      const tables = (
        m1.sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type='table'")
          .all() as Array<{ name: string }>
      ).map((t) => t.name);
      for (const expectedTable of [
        "brand_profiles",
        "offers",
        "price_chart_items",
        "campaigns",
        "offer_campaigns",
        "manual_captures",
      ]) {
        expect(tables).toContain(expectedTable);
      }

      const migs = m1.sqlite
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .all() as Array<{ version: number }>;
      expect(migs.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

      const preservedObs = m1.sqlite
        .prepare("SELECT id, typed_value_json FROM observations WHERE id = 'obs-28-ads'")
        .get() as { id: string; typed_value_json: string };
      expect(JSON.parse(preservedObs.typed_value_json).activeAdCount).toBe(28);
    } finally {
      m1.sqlite.close();
    }

    // Second init -> strictly idempotent
    const m2 = initDatabase(legacyPath);
    try {
      const migs = m2.sqlite
        .prepare("SELECT version FROM schema_migrations ORDER BY version")
        .all() as Array<{ version: number }>;
      expect(migs.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    } finally {
      m2.sqlite.close();
    }
  });

  // =========================================================================
  // 2. Meta Ad Library URL Extraction + Free 1-Click Find Page ID
  // =========================================================================

  it("extracts Meta Page ID from Ad Library URLs, filters deleted pages, and ranks BLUE_VERIFIED + likes first", async () => {
    const fullUrl =
      "https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=FR&view_all_page_id=100064350794391&search_type=page";
    const fromUrl = extractMetaPageId(fullUrl);
    expect(fromUrl).toEqual({ pageId: "100064350794391", extractedFromUrl: true });

    const fromRaw = extractMetaPageId("  100064350794391 ");
    expect(fromRaw).toEqual({ pageId: "100064350794391", extractedFromUrl: false });

    const invalid = extractMetaPageId("not-a-page-id");
    expect(invalid.pageId).toBeNull();
    expect(invalid.error).toBeTruthy();

    // Persisting a full Meta Ad Library URL via updateBrandOverrides extracts the numeric Page ID
    const proj = await createProject(
      {
        name: "Meta URL Extract",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const updated = await updateBrandOverrides(
      proj.id,
      proj.brands[0].id,
      { metaPageId: fullUrl },
      db
    );
    expect(updated?.overrides.metaPageId).toBe("100064350794391");

    // Ranking & deleted filtering on exact live verified Treg schema
    const searchPayload = JSON.stringify({
      searchResults: [
        {
          page_id: "111111",
          name: "BoursoBank Deleted",
          category: "Bank",
          likes: 999999,
          verification: "BLUE_VERIFIED",
          ig_username: "bourso_old",
          ig_followers: 50000,
          page_is_deleted: true,
        },
        {
          page_id: "222222",
          name: "BoursoBank Fan Page",
          category: "Community",
          likes: 500000,
          verification: "NOT_VERIFIED",
          ig_username: null,
          ig_followers: null,
          page_is_deleted: false,
        },
        {
          page_id: "333333",
          name: "BoursoBank Official",
          category: "Financial Service",
          likes: 180000,
          verification: "BLUE_VERIFIED",
          ig_username: "boursobank",
          ig_followers: 95000,
          page_is_deleted: false,
        },
        {
          page_id: "444444",
          name: "BoursoBank Small Verified",
          category: "Financial Service",
          likes: 12000,
          verification: "BLUE_VERIFIED",
          ig_username: "boursobank_alt",
          ig_followers: 5000,
          page_is_deleted: false,
        },
      ],
    });

    const ranked = parseAndRankMetaPageSearchResults(searchPayload);
    expect(ranked.map((r) => r.pageId)).toEqual(["333333", "444444", "222222"]);
    expect(ranked.find((r) => r.pageId === "111111")).toBeUndefined();
    expect(ranked[0].isBlueVerified).toBe(true);
    expect(ranked[0].igUsername).toBe("boursobank");

    // Fails closed if vault key missing (isolated from host default key file)
    const missingKeyFile = path.join(tmpDir, "missing-vault.key");
    await expect(
      searchMetaPageIdsViaTreg("BoursoBank", {
        db,
        env: {},
        dataDir,
        defaultKeyFile: missingKeyFile,
      })
    ).rejects.toThrow(VaultUnavailableError);

    // Fails closed if token not configured
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await expect(
      searchMetaPageIdsViaTreg("BoursoBank", {
        db,
        env,
        dataDir,
        defaultKeyFile: missingKeyFile,
      })
    ).rejects.toThrow(TregPolicyError);

    // Sends X-Treg-Token to verified free endpoint with maxRedirects: 0
    const token = "treg_live_findpage_123456";
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token },
      { db, env, dataDir }
    );

    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers as Record<string, string>) || {};
      return new Response(searchPayload, {
        status: 200,
        headers: { "content-type": "application/json", "x-treg-call-id": "free-call-1" },
      });
    });

    const liveRes = await searchMetaPageIdsViaTreg("BoursoBank", {
      db,
      env,
      dataDir,
      fetchOptions: {
        fetchImpl: mockFetch as unknown as typeof fetch,
        dnsLookup: publicLookup,
      },
    });
    expect(capturedUrl).toBe(
      `https://treg.to/call/${TREG_FIND_PAGE_ID_ENDPOINT}?query=BoursoBank`
    );
    expect(capturedHeaders["X-Treg-Token"]).toBe(token);
    expect(liveRes.candidates[0].pageId).toBe("333333");
  });

  // =========================================================================
  // 3. Offers + Price Chart + Campaign Folders Two-Way Linking
  // =========================================================================

  it("supports Offers CRUD, Price Chart banking template + custom rows, and two-way offer_campaigns linking with cascade", async () => {
    const proj = await createProject(
      {
        name: "Offers & Campaigns",
        country: "FR",
        brands: [
          { domain: "boursobank.com", name: "BoursoBank" },
          { domain: "fortuneo.fr", name: "Fortuneo" },
        ],
      },
      db
    );
    const b1 = proj.brands[0].id;
    const b2 = proj.brands[1].id;

    // Create a campaign and an offer, link two-way
    const camp = await createBrandCampaign(
      proj.id,
      b1,
      {
        name: "Pink Weekend Q4",
        objective: "New account acquisition",
        keyMessage: "Up to €150 welcome bonus",
        ctaText: "Ouvrir un compte",
        landingUrl: "https://www.boursobank.com/pink-weekend",
      },
      db
    );
    expect(camp).not.toBeNull();

    const offer = await createBrandOffer(
      proj.id,
      b1,
      {
        title: "Carte Ultim",
        category: "Everyday Card",
        priceSummary: "€0/mo with 1 payment",
        welcomeBonus: "Up to €150",
        conditions: "€9/mo inactivity fee if 0 payments",
        targetInsight: "Travelers & main bank switchers",
        sourceUrl: "https://www.boursobank.com/banque/carte-bancaire-gratuite-ultim",
        campaignIds: [camp!.id],
      },
      db
    );
    expect(offer?.linkedCampaigns).toHaveLength(1);
    expect(offer?.linkedCampaigns[0].id).toBe(camp!.id);

    // Reject javascript: sourceUrl on offer creation
    await expect(
      createBrandOffer(
        proj.id,
        b1,
        { title: "Evil Offer", sourceUrl: "javascript:alert(1)" },
        db
      )
    ).rejects.toThrow();

    // Verify reverse side: Campaign shows linked offer!
    const listedCampaigns = await listBrandCampaigns(proj.id, b1, db);
    expect(listedCampaigns?.[0].linkedOffers).toHaveLength(1);
    expect(listedCampaigns?.[0].linkedOffers[0].id).toBe(offer!.id);

    // Unlink cleanly via PATCH
    const unlinked = await updateBrandOffer(
      proj.id,
      b1,
      offer!.id,
      { unlinkCampaignId: camp!.id },
      db
    );
    expect(unlinked?.linkedCampaigns).toHaveLength(0);

    // Re-link and verify cascade delete removes offer_campaigns row
    await updateBrandCampaign(proj.id, b1, camp!.id, { linkOfferId: offer!.id }, db);
    expect((await db.select().from(offerCampaigns)).length).toBe(1);

    await deleteBrandOffer(proj.id, b1, offer!.id, db);
    expect((await db.select().from(offerCampaigns)).length).toBe(0);
    expect((await listBrandOffers(proj.id, b1, db))?.length).toBe(0);

    // Deleting campaign also works cleanly
    expect(await deleteBrandCampaign(proj.id, b1, camp!.id, db)).toBe(true);

    // Price Chart: seed 6 banking fee rows across all project brands + custom row
    const seeded = await seedBankingPriceChartRows(proj.id, { db });
    expect(seeded.length).toBe(BANKING_PRICE_CHART_TEMPLATE.length * 2);

    // Edit one cell and re-seed -> must preserve edited value!
    await upsertPriceChartItem(
      proj.id,
      {
        brandId: b1,
        metricKey: "account_fee",
        metricLabel: "Account fee",
        valueText: "€0/mo",
        notes: "No monthly maintenance fee",
        sourceUrl: "https://www.boursobank.com/tarifs",
      },
      db
    );
    await seedBankingPriceChartRows(proj.id, { db });
    const afterReseed = await listProjectPriceChart(proj.id, { brandId: b1, db });
    const accountFee = afterReseed.find((i) => i.metricKey === "account_fee");
    expect(accountFee?.valueText).toBe("€0/mo");

    // Arbitrary sector-agnostic custom row
    const customRow = await upsertPriceChartItem(
      proj.id,
      {
        brandId: b2,
        metricLabel: "Crypto trading fee",
        valueText: "1.49%",
      },
      db
    );
    expect(customRow?.metricKey).toBe("crypto_trading_fee");
  });

  // =========================================================================
  // 4. Branding Profile Human-Lock Protection During Draft-from-Capture
  // =========================================================================

  it("protects human-locked Branding profile fields during Draft from Latest Capture and attaches clickable citations", async () => {
    const proj = await createProject(
      {
        name: "Branding Lock Test",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const bId = proj.brands[0].id;
    const now = new Date().toISOString();

    // Seed captured homepage_messaging + paid_ads observations
    await db.insert(runs).values({
      id: "r-brand-1",
      projectId: proj.id,
      status: "completed",
      layerScope: "layer1",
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
        id: "obs-msg-1",
        runId: "r-brand-1",
        brandId: bId,
        capability: "homepage_messaging",
        provider: "direct_public_html",
        endpoint: "GET",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          sourceUrl: "https://boursobank.com/",
          finalUrl: "https://www.boursobank.com/",
          httpStatus: 200,
          title: "BoursoBank — La banque moins chère",
          metaDescription: "Ouvrez un compte bancaire en ligne gratuit pour les voyageurs.",
          h1Claims: ["La banque que l'on a envie de recommander"],
          h2Claims: ["Carte gratuite", "Épargne et Bourse"],
          topCtas: [{ text: "Ouvrir un compte", href: "https://www.boursobank.com/ouvrir" }],
          promoSnippets: ["Jusqu'à 150€ offerts"],
          contentHash: "abc",
          capturedAt: now,
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: now,
      },
      {
        id: "obs-ads-1",
        runId: "r-brand-1",
        brandId: bId,
        capability: "paid_ads",
        provider: "treg_meta_ads",
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 120,
        cached: false,
        costUsd: 0.01,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          mode: "advertiser_snapshot",
          country: "FR",
          metaPageId: "100064350794391",
          activeAdCount: 28,
          adsReturned: 28,
          truncated: false,
          sampleAds: [
            {
              adArchiveId: "ad-1",
              headline: "Ouvrez votre compte en ligne",
              body: "Pour les grands voyageurs",
              ctaText: "Install Now",
              platforms: ["facebook", "instagram"],
              startDate: "2026-11-23",
              snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-1",
            },
          ],
        }),
        warningsJson: "[]",
        linksJson: JSON.stringify([
          {
            label: "Meta Ad Library",
            url: "https://www.facebook.com/ads/library/?view_all_page_id=100064350794391",
          },
        ]),
        errorJson: null,
        fetchedAt: now,
      },
    ]);

    // Human edits Value Proposition -> automatically human-locked!
    const saved = await saveBrandProfile(
      proj.id,
      bId,
      { valueProposition: "HUMAN CURATED VALUE PROP — DO NOT OVERWRITE" },
      db
    );
    expect(saved?.lockedFields).toContain("valueProposition");

    // Draft from latest capture MUST preserve locked valueProposition and populate unlocked fields
    const draft = await draftBrandProfileFromLatestCapture(proj.id, bId, db);
    expect(draft).not.toBeNull();
    expect(draft!.hadCaptures).toBe(true);
    expect(draft!.profile.valueProposition).toBe(
      "HUMAN CURATED VALUE PROP — DO NOT OVERWRITE"
    );
    expect(draft!.skippedLockedFields).toContain("valueProposition");
    expect(draft!.updatedFields).toEqual(
      expect.arrayContaining([
        "targetAudience",
        "toneOfVoice",
        "visualGuidelines",
        "editorialNotes",
      ])
    );
    expect(draft!.profile.targetAudience).toContain("travelers");
    expect(draft!.profile.draftSources.length).toBeGreaterThan(0);
    expect(
      draft!.profile.draftSources.some((s) => s.url === "https://www.boursobank.com/")
    ).toBe(true);

    // Unlocking valueProposition allows draft-from-capture to fill it
    await saveBrandProfile(proj.id, bId, { lockedFields: [] }, db);
    const secondDraft = await draftBrandProfileFromLatestCapture(proj.id, bId, db);
    expect(secondDraft?.updatedFields).toContain("valueProposition");
    expect(secondDraft?.profile.valueProposition).toContain(
      "La banque que l'on a envie de recommander"
    );

    const fetched = await getBrandProfile(proj.id, bId, db);
    expect(fetched?.targetAudience).toBe(secondDraft?.profile.targetAudience);
  });

  // =========================================================================
  // 5. Rule-First Ad Grouping into Campaign Folders
  // =========================================================================

  it("groups imported Meta ads into Campaign Folders deterministically while preserving human-locked campaign fields", async () => {
    const drafts = clusterAdsIntoCampaignDrafts([
      {
        adArchiveId: "1",
        headline: "Ouvrez votre compte en ligne",
        body: "Pour les grands voyageurs sans frais à l'étranger",
        ctaText: "Install Now",
        platforms: ["facebook", "instagram"],
        startDate: "2026-11-23T08:00:00.000Z",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=1",
      },
      {
        adArchiveId: "2",
        headline: "Ouvrez votre compte en ligne",
        body: "Pour les grands voyageurs",
        ctaText: "Install Now",
        platforms: ["facebook", "instagram"],
        startDate: "2026-11-24T08:00:00.000Z",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=2",
      },
      {
        adArchiveId: "3",
        headline: "Pink Weekend: jusqu'à 150€ offerts",
        body: "Offre de bienvenue exceptionnelle",
        ctaText: "En profiter",
        platforms: ["instagram"],
        startDate: "2026-12-01T08:00:00.000Z",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=3",
      },
    ]);

    expect(drafts).toHaveLength(2);
    expect(drafts[0].name).toBe("Travel & International Cards");
    expect(drafts[0].ads).toHaveLength(2);
    expect(drafts[1].name).toBe("Pink Weekend Promo");
    expect(drafts[1].ads).toHaveLength(1);

    // End-to-end DB grouping + human-lock preservation on re-run
    const proj = await createProject(
      {
        name: "Campaign Grouping Test",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const bId = proj.brands[0].id;
    const now = new Date().toISOString();

    await db.insert(runs).values({
      id: "r-camp-1",
      projectId: proj.id,
      status: "completed",
      layerScope: "layer2_treg",
      inputsSnapshotJson: "{}",
      quotedCostUsd: 0.01,
      actualCostUsd: 0.01,
      costStatus: "confirmed",
      progressJson: "{}",
      startedAt: now,
      completedAt: now,
    });
    await db.insert(observations).values({
      id: "obs-camp-ads",
      runId: "r-camp-1",
      brandId: bId,
      capability: "paid_ads",
      provider: "treg_meta_ads",
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 90,
      cached: false,
      costUsd: 0.01,
      evidenceJson: "{}",
      typedValueJson: JSON.stringify({
        mode: "advertiser_snapshot",
        country: "FR",
        metaPageId: "100064350794391",
        activeAdCount: 3,
        adsReturned: 3,
        truncated: false,
        sampleAds: [
          {
            adArchiveId: "ad-t1",
            headline: "Ouvrez votre compte en ligne",
            body: "Pour les grands voyageurs",
            ctaText: "Install Now",
            platforms: ["facebook", "instagram"],
            startDate: "2026-11-23T08:00:00.000Z",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-t1",
          },
          {
            adArchiveId: "ad-b1",
            headline: "Jusqu'à 150€ offerts",
            body: "Prime de bienvenue compte courant",
            ctaText: "Ouvrir un compte",
            platforms: ["facebook"],
            startDate: "2026-12-01T08:00:00.000Z",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-b1",
          },
        ],
      }),
      warningsJson: "[]",
      linksJson: "[]",
      errorJson: null,
      fetchedAt: now,
    });

    const firstGroup = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(firstGroup?.createdCount).toBe(2);
    expect(firstGroup?.totalAdsGrouped).toBe(2);

    const travelFolder = firstGroup!.campaigns.find(
      (c) => c.name === "Travel & International Cards"
    )!;
    expect(travelFolder.ads).toHaveLength(1);

    // Human edits keyMessage -> automatically locked
    await updateBrandCampaign(
      proj.id,
      bId,
      travelFolder.id,
      { keyMessage: "CURATED TRAVEL POSITIONING MESSAGE" },
      db
    );

    // Re-running grouping MUST preserve locked keyMessage!
    const secondGroup = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(secondGroup?.createdCount).toBe(0);
    expect(secondGroup?.updatedCount).toBe(2);
    const updatedTravel = secondGroup!.campaigns.find((c) => c.id === travelFolder.id)!;
    expect(updatedTravel.keyMessage).toBe("CURATED TRAVEL POSITIONING MESSAGE");
    expect(updatedTravel.lockedFields).toContain("keyMessage");
  });

  // =========================================================================
  // 6. Manual Capture Vault Upload / Allowlist / Size / Path-Traversal / Delete
  // =========================================================================

  it("enforces Manual Capture Vault allowlist, MIME match, 20MB limit, realpath containment, safe headers, and clean delete", async () => {
    const proj = await createProject(
      {
        name: "Manual Vault Test",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const bId = proj.brands[0].id;

    // 1. Valid PDF upload succeeds & stores inside ${dataDir}/uploads/<project_id>/<brand_id>/<uuid>.pdf
    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
    const saved = await saveManualCapture(
      {
        projectId: proj.id,
        brandId: bId,
        section: "offers_pricing",
        slotKey: "private_fee_brochure",
        title: "BoursoBank Tarifs 2026",
        notes: "Downloaded from customer portal",
        fileName: "boursobank-tarifs-2026.pdf",
        mimeType: "application/pdf",
        buffer: pdfBytes,
      },
      { db, dataDir }
    );
    expect(saved).not.toBeNull();
    expect(saved!.storedRelPath).toMatch(
      new RegExp(`^${proj.id}/${bId}/[0-9a-f-]+\\.pdf$`)
    );

    const diskPath = resolveContainedUploadPath(saved!.storedRelPath, dataDir);
    expect(fs.existsSync(diskPath)).toBe(true);

    // Read back with inline & attachment headers
    const readInline = await readManualCaptureFile(saved!.id, {
      db,
      dataDir,
      preferInline: true,
    });
    expect(readInline?.buffer.equals(pdfBytes)).toBe(true);
    expect(readInline?.contentDisposition).toMatch(/^inline; filename="boursobank-tarifs-2026\.pdf"/);

    const readAttachment = await readManualCaptureFile(saved!.id, {
      db,
      dataDir,
      preferInline: false,
    });
    expect(readAttachment?.contentDisposition).toMatch(/^attachment;/);

    // Header injection sanitization
    const evilDisposition = buildSafeContentDisposition(
      'evil"\r\nX-Injected: yes.pdf',
      "application/pdf",
      false
    );
    expect(evilDisposition).not.toContain("\r");
    expect(evilDisposition).not.toContain("\n");

    // 2. Reject disallowed extensions (.svg, .html)
    await expect(
      saveManualCapture(
        {
          projectId: proj.id,
          brandId: bId,
          section: "product_ux",
          slotKey: "logged_in_app_ui",
          fileName: "xss.svg",
          mimeType: "image/svg+xml",
          buffer: Buffer.from("<svg/>"),
        },
        { db, dataDir }
      )
    ).rejects.toThrow(CaptureSecurityError);

    // 3. Reject MIME mismatch (fake.png with text/html)
    await expect(
      saveManualCapture(
        {
          projectId: proj.id,
          brandId: bId,
          section: "product_ux",
          slotKey: "logged_in_app_ui",
          fileName: "fake.png",
          mimeType: "text/html",
          buffer: Buffer.from("<script>alert(1)</script>"),
        },
        { db, dataDir }
      )
    ).rejects.toThrow(/MIME type/i);

    // 4. Reject files > 20 MB
    const oversized = Buffer.alloc(MAX_CAPTURE_BYTES + 1);
    await expect(
      saveManualCapture(
        {
          projectId: proj.id,
          brandId: bId,
          section: "product_ux",
          slotKey: "custom_evidence",
          fileName: "huge.txt",
          mimeType: "text/plain",
          buffer: oversized,
        },
        { db, dataDir }
      )
    ).rejects.toThrow(/20 MB/i);

    // 5. Reject path traversal & symlink escape via realpath containment
    expect(() => resolveContainedUploadPath("../../etc/passwd", dataDir)).toThrow(
      CaptureSecurityError
    );
    expect(() => resolveContainedUploadPath("/etc/passwd", dataDir)).toThrow(
      CaptureSecurityError
    );

    const outsideSecret = path.join(tmpDir, "outside-secret.txt");
    fs.writeFileSync(outsideSecret, "TOP_SECRET");
    const symlinkPath = path.join(dataDir, "uploads", proj.id, bId, "escape.txt");
    fs.symlinkSync(outsideSecret, symlinkPath);
    expect(() =>
      resolveContainedUploadPath(`${proj.id}/${bId}/escape.txt`, dataDir)
    ).toThrow(CaptureSecurityError);

    // 6. Clean delete removes BOTH DB row AND local file
    const listedBefore = await listBrandManualCaptures(proj.id, bId, { db, dataDir });
    expect(listedBefore).toHaveLength(1);

    const deleted = await deleteManualCapture(saved!.id, {
      db,
      dataDir,
      projectId: proj.id,
      brandId: bId,
    });
    expect(deleted).toBe(true);
    expect(fs.existsSync(diskPath)).toBe(false);
    expect(await listBrandManualCaptures(proj.id, bId, { db, dataDir })).toHaveLength(0);
  });
});
