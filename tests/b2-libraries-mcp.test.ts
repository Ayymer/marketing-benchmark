import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { closeDbForTests, getDb, initDatabase, runVersionedMigrations, type AppDb } from "@/db";
import {
  approvalTokens,
  brandSearchSnippets,
  externalCommsItems,
  observations,
  offers,
  runs,
  securityIncidentsItems,
} from "@/db/schema";
import { createProject } from "@/lib/projects/service";
import {
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";
import { saveBrandProfile } from "@/lib/workspace/branding-service";
import { createBrandCampaign } from "@/lib/workspace/campaigns-service";
import { createBrandOffer, upsertPriceChartItem } from "@/lib/workspace/offers-service";
import {
  createExternalCommsItem,
  createSecurityIncidentItem,
  deleteExternalCommsItem,
  deleteSecurityIncidentItem,
  LibraryValidationError,
  listExternalCommsItems,
  listSecurityIncidentItems,
  updateExternalCommsItem,
  updateSecurityIncidentItem,
} from "@/lib/workspace/libraries-service";
import {
  buildAgentBrandContext,
  listAgentProjects,
  submitAgentDraft,
} from "@/lib/workspace/agent-hub-service";
import { listBrandSearchSnippets } from "@/lib/workspace/branding-evidence-service";

// Next.js App Router route handlers
import * as externalCommsRoute from "@/app/api/projects/[id]/brands/[brandId]/external-comms/route";
import * as externalCommsItemRoute from "@/app/api/projects/[id]/brands/[brandId]/external-comms/[itemId]/route";
import * as securityIncidentsRoute from "@/app/api/projects/[id]/brands/[brandId]/security-incidents/route";
import * as securityIncidentsItemRoute from "@/app/api/projects/[id]/brands/[brandId]/security-incidents/[itemId]/route";
import * as agentProjectsRoute from "@/app/api/agent/projects/route";
import * as agentContextRoute from "@/app/api/agent/projects/[id]/brands/[brandId]/context/route";
import * as agentDraftsRoute from "@/app/api/agent/projects/[id]/brands/[brandId]/drafts/route";

function jsonRequest(
  url: string,
  method: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Request {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("Slice B2: Curated Libraries, Unified Agent Hub & Portable Local MCP Server", () => {
  let tmpDir: string;
  let dataDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-b2-libraries-mcp-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    process.env.DATA_DIR = dataDir;
    closeDbForTests();
  });

  afterEach(() => {
    closeDbForTests();
    if (prevDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. Versioned Migration 006 on an Existing Pre-B2 (v5) Database
  // =========================================================================

  it("applies migration 006_b2_libraries cleanly onto an existing v5 database while preserving all existing rows", () => {
    const legacyDbPath = path.join(tmpDir, "legacy-v5.db");
    const legacySqlite = new Database(legacyDbPath);
    legacySqlite.pragma("foreign_keys = ON");

    // Seed a realistic pre-B2 database with migrations 1..5 recorded and existing project/brand rows
    legacySqlite.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE folders (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY NOT NULL,
        folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT 'FR',
        preset_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_brands (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        domain TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        overrides_json TEXT NOT NULL DEFAULT '{}'
      );
      INSERT INTO schema_migrations (version, name, applied_at) VALUES
        (1, '001_projects_folder_id_fk', '2026-11-01T00:00:00.000Z'),
        (2, '002_legacy_preset_axa_entry_url', '2026-11-01T00:00:00.000Z'),
        (3, '003_v041_hardening_columns_and_paid_ops', '2026-11-01T00:00:00.000Z'),
        (4, '004_v05_core_marketing_workspace', '2026-11-01T00:00:00.000Z'),
        (5, '005_v06_branding_redesign', '2026-11-01T00:00:00.000Z');
      INSERT INTO projects (id, name, description, country, created_at, updated_at)
      VALUES ('proj-legacy', 'Legacy Banking Benchmark', 'Existing project', 'FR', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
      INSERT INTO project_brands (id, project_id, domain, name, position)
      VALUES ('brand-legacy', 'proj-legacy', 'boursobank.com', 'BoursoBank', 0);
    `);

    const tablesBefore = legacySqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    expect(tablesBefore.map((t) => t.name)).not.toContain("external_comms_items");
    expect(tablesBefore.map((t) => t.name)).not.toContain("security_incidents_items");
    legacySqlite.close();

    // Open with initDatabase -> triggers migration 006_b2_libraries
    const { sqlite } = initDatabase(legacyDbPath);
    try {
      const migrations = sqlite
        .prepare("SELECT version, name FROM schema_migrations ORDER BY version ASC")
        .all() as Array<{ version: number; name: string }>;
      expect(migrations.find((m) => m.version === 6)).toEqual({
        version: 6,
        name: "006_b2_libraries",
      });

      const extCols = (
        sqlite.prepare("PRAGMA table_info(external_comms_items)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      expect(extCols).toEqual(
        expect.arrayContaining([
          "id",
          "project_id",
          "brand_id",
          "title",
          "category",
          "summary",
          "source_url",
          "published_at",
          "sentiment",
          "status",
          "human_locked",
          "citations_json",
          "created_by",
          "created_at",
          "updated_at",
        ])
      );

      const secCols = (
        sqlite.prepare("PRAGMA table_info(security_incidents_items)").all() as Array<{
          name: string;
        }>
      ).map((c) => c.name);
      expect(secCols).toEqual(
        expect.arrayContaining([
          "id",
          "project_id",
          "brand_id",
          "title",
          "category",
          "severity",
          "summary",
          "source_url",
          "occurred_at",
          "status",
          "human_locked",
          "citations_json",
          "created_by",
          "created_at",
          "updated_at",
        ])
      );

      // Existing rows preserved intact
      const existingBrand = sqlite
        .prepare("SELECT id, name FROM project_brands WHERE id = 'brand-legacy'")
        .get() as { id: string; name: string } | undefined;
      expect(existingBrand).toEqual({ id: "brand-legacy", name: "BoursoBank" });

      // Idempotent re-run
      runVersionedMigrations(sqlite);
      const countV6 = sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM schema_migrations WHERE version = 6")
        .get() as { cnt: number };
      expect(countV6.cnt).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  // =========================================================================
  // 2. Curated Libraries CRUD, Safe URLs, Citations & Human-Lock Enforcement
  // =========================================================================

  it("enforces CRUD, safe URL validation, citation requirements, and human-lock protection for External Comms and Security Incidents", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "FR Retail Banks",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "Fortuneo", domain: "fortuneo.fr" },
        ],
      },
      db
    );
    const brandA = project.brands[0]!;
    const brandB = project.brands[1]!;

    // --- Unsafe URL rejections ---
    await expect(
      createExternalCommsItem(
        project.id,
        brandA.id,
        {
          title: "Bad JS URL",
          sourceUrl: "javascript:alert(1)",
        },
        { db }
      )
    ).rejects.toMatchObject({ code: "INVALID_URL", httpStatus: 400 });

    await expect(
      createSecurityIncidentItem(
        project.id,
        brandA.id,
        {
          title: "Credentialed URL",
          sourceUrl: "https://user:pass@status.example.com/incident",
        },
        { db }
      )
    ).rejects.toMatchObject({ code: "INVALID_URL", httpStatus: 400 });

    // --- Agent draft without citations MUST fail ---
    await expect(
      createExternalCommsItem(
        project.id,
        brandA.id,
        {
          title: "Uncited press mention",
          category: "press",
          createdBy: "agent",
          citations: [],
        },
        { actor: "agent", db }
      )
    ).rejects.toMatchObject({ code: "MISSING_CITATION", httpStatus: 400 });

    await expect(
      createSecurityIncidentItem(
        project.id,
        brandA.id,
        {
          title: "Uncited outage",
          category: "outage",
          severity: "high",
          createdBy: "agent",
        },
        { actor: "agent", db }
      )
    ).rejects.toMatchObject({ code: "MISSING_CITATION", httpStatus: 400 });

    // --- REST CRUD + human-lock protection for External Comms ---
    const createExtRes = await externalCommsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandA.id}/external-comms`,
        "POST",
        {
          title: "MoneyVox Best Online Bank Ranking",
          category: "comparison_site",
          summary: "Ranked #1 for lowest everyday banking fees.",
          sourceUrl: "https://www.moneyvox.fr/banque/classement",
          publishedAt: "2026-12-01",
          sentiment: "positive",
          status: "published",
          humanLocked: true,
          citations: [
            {
              label: "MoneyVox 2026",
              url: "https://www.moneyvox.fr/banque/classement",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brandA.id }) }
    );
    expect(createExtRes.status).toBe(201);
    const createdExt = (await createExtRes.json()).item;
    expect(createdExt.humanLocked).toBe(true);
    expect(createdExt.status).toBe("published");
    expect(createdExt.createdBy).toBe("human");

    // Agent PATCH against human_locked=1 item MUST return 409 HUMAN_LOCKED
    const blockedExtPatchRes = await externalCommsItemRoute.PATCH(
      jsonRequest(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandA.id}/external-comms/${createdExt.id}`,
        "PATCH",
        {
          title: "Agent attempted overwrite",
          actor: "agent",
        }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: brandA.id,
          itemId: createdExt.id,
        }),
      }
    );
    expect(blockedExtPatchRes.status).toBe(409);
    expect((await blockedExtPatchRes.json()).code).toBe("HUMAN_LOCKED");

    // Agent DELETE against human_locked=1 item MUST return 409 HUMAN_LOCKED
    const blockedExtDeleteRes = await externalCommsItemRoute.DELETE(
      jsonRequest(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandA.id}/external-comms/${createdExt.id}`,
        "DELETE",
        undefined,
        { "x-benchmark-actor": "agent" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: brandA.id,
          itemId: createdExt.id,
        }),
      }
    );
    expect(blockedExtDeleteRes.status).toBe(409);
    expect((await blockedExtDeleteRes.json()).code).toBe("HUMAN_LOCKED");

    // Human CAN edit the locked item
    const humanPatchExtRes = await externalCommsItemRoute.PATCH(
      jsonRequest(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandA.id}/external-comms/${createdExt.id}`,
        "PATCH",
        { summary: "Verified human summary update." }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: brandA.id,
          itemId: createdExt.id,
        }),
      }
    );
    expect(humanPatchExtRes.status).toBe(200);
    expect((await humanPatchExtRes.json()).item.summary).toBe(
      "Verified human summary update."
    );

    // Cross-brand isolation check (Brand B cannot read Brand A's item)
    const crossBrandRes = await externalCommsItemRoute.GET(
      new Request(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandB.id}/external-comms/${createdExt.id}`
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: brandB.id,
          itemId: createdExt.id,
        }),
      }
    );
    expect(crossBrandRes.status).toBe(404);

    // --- REST CRUD + human-lock protection for Security Incidents ---
    const createSecRes = await securityIncidentsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandA.id}/security-incidents`,
        "POST",
        {
          title: "Mobile App Login Outage",
          category: "outage",
          severity: "high",
          summary: "Two-hour login outage reported by retail customers.",
          sourceUrl: "https://status.boursobank.com/incidents/2026-12",
          occurredAt: "2026-12-10",
          status: "published",
          humanLocked: true,
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brandA.id }) }
    );
    expect(createSecRes.status).toBe(201);
    const createdSec = (await createSecRes.json()).item;
    expect(createdSec.severity).toBe("high");
    expect(createdSec.humanLocked).toBe(true);

    // Agent overwrite on locked security incident rejected with 409
    await expect(
      updateSecurityIncidentItem(
        project.id,
        brandA.id,
        createdSec.id,
        { severity: "low" },
        { actor: "agent", db }
      )
    ).rejects.toMatchObject({ code: "HUMAN_LOCKED", httpStatus: 409 });

    await expect(
      deleteSecurityIncidentItem(project.id, brandA.id, createdSec.id, {
        actor: "agent",
        db,
      })
    ).rejects.toMatchObject({ code: "HUMAN_LOCKED", httpStatus: 409 });

    // Listing & filters work via route
    const listSecRes = await securityIncidentsRoute.GET(
      new Request(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandA.id}/security-incidents?severity=high&status=published`
      ),
      { params: Promise.resolve({ id: project.id, brandId: brandA.id }) }
    );
    expect(listSecRes.status).toBe(200);
    const secItems = (await listSecRes.json()).items;
    expect(secItems).toHaveLength(1);
    expect(secItems[0].id).toBe(createdSec.id);

    // Human can delete both items cleanly
    const delExtRes = await externalCommsItemRoute.DELETE(
      new Request(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandA.id}/external-comms/${createdExt.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: brandA.id,
          itemId: createdExt.id,
        }),
      }
    );
    expect(delExtRes.status).toBe(200);
    expect(await listExternalCommsItems(project.id, brandA.id, {}, db)).toHaveLength(0);

    const delSecRes = await securityIncidentsItemRoute.DELETE(
      new Request(
        `http://localhost:3000/api/projects/${project.id}/brands/${brandA.id}/security-incidents/${createdSec.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: brandA.id,
          itemId: createdSec.id,
        }),
      }
    );
    expect(delSecRes.status).toBe(200);
    expect(await listSecurityIncidentItems(project.id, brandA.id, {}, db)).toHaveLength(0);
  });

  // =========================================================================
  // 3. Secret-Free Agent Context + Unified Cited Draft Intake (All 4 Targets)
  // =========================================================================

  it("exports strictly secret-free agent projects & brand context and enforces cited/human-locked unified draft intake", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "European Neobanks",
        country: "FR",
        brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
      },
      db
    );
    const brand = project.brands[0]!;

    // Save a real vault secret + approval token to ensure zero leakage
    const masterKeyHex = crypto.randomBytes(32).toString("hex");
    const rawTregSecret = "treg_live_SuperSecretVaultToken987654321";
    const rawApiKeyLeak = "sk-proj-LeakedExampleKey1234567890abcdef";
    await saveConnectorSecret(
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: rawTregSecret,
      },
      {
        db,
        env: { ...process.env, BENCHMARK_VAULT_KEY: masterKeyHex },
        dataDir,
      }
    );
    await db.insert(approvalTokens).values({
      tokenId: "tok-secret-approval-999",
      projectId: project.id,
      endpoint: "https://treg.to/api/v1/meta-ads/library.advertiser",
      inputsHash: "hash123",
      credentialFingerprint: "fp-should-never-appear",
      quotedTotalUsd: 0.01,
      unitPriceMicro: 10000,
      uncachedTargetsJson: "[]",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });

    // Seed homepage observation so branding evidenceIndex has a citable ref
    const runId = crypto.randomUUID();
    const obsId = "obs-homepage-1";
    const now = new Date().toISOString();
    await db.insert(runs).values({
      id: runId,
      projectId: project.id,
      status: "completed",
      layerScope: "layer1",
      inputsSnapshotJson: "{}",
      startedAt: now,
      completedAt: now,
    });
    await db.insert(observations).values({
      id: obsId,
      runId,
      brandId: brand.id,
      capability: "homepage_messaging",
      provider: "direct_public_html",
      endpoint: "GET https://boursobank.com/",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 120,
      cached: false,
      costUsd: 0,
      evidenceJson: JSON.stringify({
        sourceUrl: "https://www.boursobank.com/",
        finalUrl: "https://www.boursobank.com/",
        capturedAt: now,
      }),
      typedValueJson: JSON.stringify({
        sourceUrl: "https://www.boursobank.com/",
        finalUrl: "https://www.boursobank.com/",
        title: "BoursoBank — La banque la moins chère",
        metaDescription: "Compte bancaire en ligne gratuit.",
        h1Claims: ["La banque que l'on a envie de recommander"],
        h2Claims: ["Carte bancaire gratuite"],
        promoSnippets: ["Jusqu'à 150 € offerts"],
        contentHash: "abc123",
      }),
      fetchedAt: now,
    });

    // Human-lock valueProposition on brand profile & include a simulated secret leak string in editorialNotes
    await saveBrandProfile(
      project.id,
      brand.id,
      {
        valueProposition: "Human-authored positioning locked forever.",
        editorialNotes: `Debug token ${rawTregSecret} and ${rawApiKeyLeak}`,
        lockedFields: ["valueProposition"],
        autoLockEditedFields: false,
      },
      db
    );

    // Seed Offer, Price Chart, Campaign, and locked External Comms item
    const activeOffer = (await createBrandOffer(
      project.id,
      brand.id,
      {
        title: "Ultim Metal",
        category: "Premium Card",
        priceSummary: "9.90 EUR/month",
        status: "active",
        sourceUrl: "https://www.boursobank.com/banque/carte-bancaire-metal",
      },
      db
    ))!;
    await upsertPriceChartItem(
      project.id,
      {
        brandId: brand.id,
        metricKey: "account_fee",
        metricLabel: "Account fee",
        valueText: "0 EUR",
      },
      db
    );
    await createBrandCampaign(
      project.id,
      brand.id,
      {
        name: "Pink Weekend Q4",
        status: "active",
        objective: "Acquisition",
        keyMessage: "Up to 150 EUR bonus",
      },
      db
    );
    const lockedComms = (await createExternalCommsItem(
      project.id,
      brand.id,
      {
        title: "Locked Press Coverage",
        category: "press",
        status: "published",
        humanLocked: true,
        sourceUrl: "https://www.lesechos.fr/finance/boursobank",
      },
      { actor: "human", db }
    ))!;

    // --- 1. GET /api/agent/projects ---
    const projectsRes = await agentProjectsRoute.GET();
    expect(projectsRes.status).toBe(200);
    expect(projectsRes.headers.get("cache-control")).toBe("no-store");
    const projectsBody = await projectsRes.json();
    expect(projectsBody.projects).toHaveLength(1);
    expect(projectsBody.projects[0].brands[0].domain).toBe("boursobank.com");
    expect(JSON.stringify(projectsBody)).not.toContain(rawTregSecret);

    // --- 2. GET /api/agent/projects/:id/brands/:brandId/context ---
    const ctxRes = await agentContextRoute.GET(
      new Request(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/context`
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(ctxRes.status).toBe(200);
    expect(ctxRes.headers.get("cache-control")).toBe("no-store");
    const ctxBody = await ctxRes.json();

    expect(ctxBody.branding.snapshotFingerprint).toBeTruthy();
    expect(ctxBody.branding.evidenceIndex.some((e: { ref: string }) => e.ref === `homepage:${obsId}`)).toBe(true);
    expect(ctxBody.offers.items).toHaveLength(1);
    expect(ctxBody.offers.priceChart).toHaveLength(1);
    expect(ctxBody.campaignsSummary.totalCampaigns).toBe(1);
    expect(ctxBody.campaignsSummary.activeCount).toBe(1);
    expect(ctxBody.externalComms.counts.humanLocked).toBe(1);
    expect(ctxBody.securityIncidents.counts.total).toBe(0);

    // Strictly zero secrets anywhere in the serialized context!
    const serializedCtx = JSON.stringify(ctxBody);
    expect(serializedCtx).not.toContain(rawTregSecret);
    expect(serializedCtx).not.toContain(rawApiKeyLeak);
    expect(serializedCtx).not.toContain("tok-secret-approval-999");
    expect(serializedCtx).not.toContain("fp-should-never-appear");
    expect(serializedCtx).not.toContain("ciphertextB64");
    expect(serializedCtx).not.toContain("storedRelPath");
    expect(ctxBody.branding.profile.editorialNotes).toContain("[REDACTED]");

    // --- 3. POST /api/agent/.../drafts — uncited rejections ---
    for (const target of ["external_comms", "security_incidents", "offer", "branding"] as const) {
      const badRes = await agentDraftsRoute.POST(
        jsonRequest(
          `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
          "POST",
          target === "branding"
            ? {
                target,
                payload: {
                  baseSnapshotFingerprint: ctxBody.branding.snapshotFingerprint,
                  proposedProfile: { toneOfVoice: "Direct and clear" },
                },
                citations: [],
              }
            : {
                target,
                payload: { title: `Uncited ${target}` },
                citations: [],
              }
        ),
        { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
      );
      expect(badRes.status).toBe(400);
      expect((await badRes.json()).code).toBe("MISSING_CITATION");
    }

    // --- 4. POST /api/agent/.../drafts — human-lock rejections ---
    // 4a. Locked External Comms item
    const lockedExtDraftRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
        "POST",
        {
          target: "external_comms",
          itemId: lockedComms.id,
          payload: { title: "Overwrite attempt" },
          citations: [{ label: "Source", url: "https://www.lesechos.fr/finance/boursobank" }],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(lockedExtDraftRes.status).toBe(409);
    expect((await lockedExtDraftRes.json()).code).toBe("HUMAN_LOCKED");

    // 4b. Active Offer mutation rejected
    const lockedOfferDraftRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
        "POST",
        {
          target: "offer",
          offerId: activeOffer.id,
          payload: { priceSummary: "0 EUR" },
          citations: [{ label: "BoursoBank", url: "https://www.boursobank.com/" }],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(lockedOfferDraftRes.status).toBe(409);
    expect((await lockedOfferDraftRes.json()).code).toBe("HUMAN_LOCKED");

    // 4c. Locked Branding profile field rejected
    const lockedBrandingDraftRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
        "POST",
        {
          target: "branding",
          payload: {
            baseSnapshotFingerprint: ctxBody.branding.snapshotFingerprint,
            proposedProfile: { valueProposition: "Agent trying to overwrite locked field" },
          },
          citations: [
            {
              field: "valueProposition",
              evidenceRef: `homepage:${obsId}`,
              label: "Homepage",
              url: "https://www.boursobank.com/",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(lockedBrandingDraftRes.status).toBe(409);
    expect((await lockedBrandingDraftRes.json()).code).toBe("LOCKED_FIELD_CONFLICT");

    // --- 5. POST /api/agent/.../drafts — valid cited draft creation for all 4 targets ---
    const extDraftRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
        "POST",
        {
          target: "external_comms",
          sourceAgent: "test-agent",
          payload: {
            title: "BoursoBank reaches 7M customers",
            category: "press",
            summary: "Press release covering growth milestone.",
            sentiment: "positive",
            publishedAt: "2026-12-15",
          },
          citations: [
            {
              label: "Les Echos",
              url: "https://www.lesechos.fr/finance-marches/boursobank-7m",
              quote: "7 millions de clients",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(extDraftRes.status).toBe(201);
    const extDraftBody = await extDraftRes.json();
    expect(extDraftBody.draft.status).toBe("draft");
    expect(extDraftBody.draft.createdBy).toBe("agent");
    expect(extDraftBody.draft.humanLocked).toBe(false);
    expect(extDraftBody.draft.sourceUrl).toBe(
      "https://www.lesechos.fr/finance-marches/boursobank-7m"
    );

    const secDraftRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
        "POST",
        {
          target: "security_incidents",
          sourceAgent: "test-agent",
          payload: {
            title: "Brief SEPA transfer delay",
            category: "outage",
            severity: "medium",
            summary: "Delayed instant transfers for 45 minutes.",
            occurredAt: "2026-12-18",
          },
          citations: [
            {
              label: "Downdetector Report",
              url: "https://downdetector.fr/statut/boursobank/",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(secDraftRes.status).toBe(201);
    const secDraftBody = await secDraftRes.json();
    expect(secDraftBody.draft.status).toBe("draft");
    expect(secDraftBody.draft.createdBy).toBe("agent");
    expect(secDraftBody.draft.severity).toBe("medium");

    const offerDraftRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
        "POST",
        {
          target: "offer",
          sourceAgent: "test-agent",
          payload: {
            title: "Welcome Free Card Promo",
            category: "Standard Card",
            priceSummary: "0 EUR/month",
            welcomeBonus: "Up to 150 EUR",
          },
          citations: [
            {
              label: "BoursoBank Welcome Offer",
              url: "https://www.boursobank.com/banque/offre-bienvenue",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(offerDraftRes.status).toBe(201);
    const offerDraftBody = await offerDraftRes.json();
    expect(offerDraftBody.draft.status).toBe("draft");
    expect(offerDraftBody.draft.sourceUrl).toBe(
      "https://www.boursobank.com/banque/offre-bienvenue"
    );

    // Also verify field-level lockedFields on a draft offer blocks agent updates
    await db
      .update(offers)
      .set({ lockedFieldsJson: JSON.stringify(["priceSummary"]) })
      .where(eq(offers.id, offerDraftBody.draft.id));

    await expect(
      submitAgentDraft(
        project.id,
        brand.id,
        {
          target: "offer",
          offerId: offerDraftBody.draft.id,
          payload: { priceSummary: "99 EUR" },
          citations: [{ label: "Source", url: "https://www.boursobank.com/" }],
        },
        db
      )
    ).rejects.toMatchObject({ code: "HUMAN_LOCKED", httpStatus: 409 });

    // Creating an offer changed the brand evidence snapshot; re-fetch fresh context for branding draft
    const freshCtx = (await buildAgentBrandContext(project.id, brand.id, db))!;
    expect(freshCtx.branding.snapshotFingerprint).not.toBe(
      ctxBody.branding.snapshotFingerprint
    );

    const brandingDraftRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
        "POST",
        {
          target: "branding",
          sourceAgent: "test-agent",
          payload: {
            baseSnapshotFingerprint: freshCtx.branding.snapshotFingerprint,
            proposedProfile: {
              toneOfVoice: "Direct, transparent, price-competitive banking copy.",
            },
          },
          citations: [
            {
              field: "toneOfVoice",
              evidenceRef: `homepage:${obsId}`,
              label: "Homepage",
              url: "https://www.boursobank.com/",
              quote: "La banque que l'on a envie de recommander",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(brandingDraftRes.status).toBe(201);
    const brandingDraftBody = await brandingDraftRes.json();
    expect(brandingDraftBody.draft.status).toBe("pending");
    expect(brandingDraftBody.draft.proposed.profileFields.toneOfVoice).toContain(
      "Direct, transparent"
    );

    // Ensure brand_profiles was NOT mutated before human acceptance
    const updatedCtx = (await buildAgentBrandContext(project.id, brand.id, db))!;
    expect(updatedCtx.branding.profile.toneOfVoice).toBe("");
    expect(updatedCtx.branding.pendingDraftsCount).toBe(1);
    expect((await listAgentProjects(db)).projects).toHaveLength(1);
  });

  // =========================================================================
  // 4. Portable Local MCP Server (stdio JSON-RPC 2.0 end-to-end)
  // =========================================================================

  it("handles stdio MCP JSON-RPC 2.0 lifecycle (initialize, tools/list, tools/call, error codes) against a live local HTTP API bridge", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "MCP Test Benchmark",
        country: "FR",
        brands: [{ name: "Fortuneo", domain: "fortuneo.fr" }],
      },
      db
    );
    const brand = project.brands[0]!;

    // Spin up a real local HTTP server bridging directly to our Next.js route handlers
    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || "/", "http://127.0.0.1");
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const rawBody = chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : undefined;
        const webReq = new Request(url.toString(), {
          method: req.method || "GET",
          headers: req.headers as Record<string, string>,
          ...(rawBody && req.method !== "GET" && req.method !== "HEAD"
            ? { body: rawBody }
            : {}),
        });

        let webRes: Response;
        if (req.method === "GET" && url.pathname === "/api/agent/projects") {
          webRes = await agentProjectsRoute.GET();
        } else if (
          req.method === "GET" &&
          url.pathname === `/api/agent/projects/${project.id}/brands/${brand.id}/context`
        ) {
          webRes = await agentContextRoute.GET(webReq, {
            params: Promise.resolve({ id: project.id, brandId: brand.id }),
          });
        } else if (
          req.method === "POST" &&
          url.pathname === `/api/agent/projects/${project.id}/brands/${brand.id}/drafts`
        ) {
          webRes = await agentDraftsRoute.POST(webReq, {
            params: Promise.resolve({ id: project.id, brandId: brand.id }),
          });
        } else if (
          req.method === "GET" &&
          (url.pathname ===
            `/api/agent/projects/${project.id}/brands/${brand.id}/libraries/external_comms` ||
            url.pathname ===
              `/api/projects/${project.id}/brands/${brand.id}/external-comms`)
        ) {
          webRes = await externalCommsRoute.GET(webReq, {
            params: Promise.resolve({ id: project.id, brandId: brand.id }),
          });
        } else if (
          req.method === "GET" &&
          (url.pathname ===
            `/api/agent/projects/${project.id}/brands/${brand.id}/libraries/security_incidents` ||
            url.pathname ===
              `/api/projects/${project.id}/brands/${brand.id}/security-incidents`)
        ) {
          webRes = await securityIncidentsRoute.GET(webReq, {
            params: Promise.resolve({ id: project.id, brandId: brand.id }),
          });
        } else {
          webRes = new Response(JSON.stringify({ error: "Not found" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }

        res.statusCode = webRes.status;
        webRes.headers.forEach((v, k) => res.setHeader(k, v));
        res.end(await webRes.text());
      } catch (err) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : "Bridge error",
          })
        );
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const apiUrl = `http://127.0.0.1:${port}`;

    const mcpScriptPath = path.resolve(process.cwd(), "mcp/server.mjs");
    const child = spawn(process.execPath, [mcpScriptPath], {
      env: { ...process.env, BENCHMARK_API_URL: apiUrl },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pendingResponses: Array<(line: string) => void> = [];
    const bufferedLines: string[] = [];

    rl.on("line", (line) => {
      const waiter = pendingResponses.shift();
      if (waiter) {
        waiter(line);
      } else {
        bufferedLines.push(line);
      }
    });

    const nextMessage = (): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for MCP stdio response")),
          5000
        );
        const finish = (line: string) => {
          clearTimeout(timer);
          resolve(JSON.parse(line) as Record<string, unknown>);
        };
        if (bufferedLines.length > 0) {
          finish(bufferedLines.shift()!);
        } else {
          pendingResponses.push(finish);
        }
      });

    const sendRaw = (line: string) => {
      child.stdin.write(`${line}\n`);
    };

    try {
      // 1. initialize
      sendRaw(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "vitest-mcp-client", version: "1.0.0" },
          },
        })
      );
      const initRes = await nextMessage();
      expect(initRes.jsonrpc).toBe("2.0");
      expect(initRes.id).toBe(1);
      const initResult = initRes.result as {
        protocolVersion: string;
        serverInfo: { name: string };
        capabilities: { tools: { listChanged: boolean } };
      };
      expect(initResult.protocolVersion).toBe("2024-11-05");
      expect(initResult.serverInfo.name).toBe("marketing-benchmark-mcp");
      expect(initResult.capabilities.tools).toEqual({ listChanged: false });

      // 2. notifications/initialized (must produce NO response) + ping (id: 2)
      sendRaw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
      sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }));
      const pingRes = await nextMessage();
      expect(pingRes.id).toBe(2);
      expect(pingRes.result).toEqual({});

      // 3. tools/list
      sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }));
      const listRes = await nextMessage();
      expect(listRes.id).toBe(3);
      const toolNames = (
        listRes.result as { tools: Array<{ name: string }> }
      ).tools.map((t) => t.name);
      expect(toolNames).toEqual([
        "list_projects",
        "get_brand_context",
        "list_library_items",
        "submit_cited_draft",
      ]);

      // 4. tools/call: list_projects
      sendRaw(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "list_projects", arguments: {} },
        })
      );
      const projectsCallRes = await nextMessage();
      const projectsCallResult = projectsCallRes.result as {
        isError: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(projectsCallResult.isError).toBe(false);
      const parsedProjects = JSON.parse(projectsCallResult.content[0]!.text);
      expect(parsedProjects.projects[0].id).toBe(project.id);

      // 5. tools/call: get_brand_context
      sendRaw(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "get_brand_context",
            arguments: { projectId: project.id, brandId: brand.id },
          },
        })
      );
      const ctxCallRes = await nextMessage();
      const ctxCallResult = ctxCallRes.result as {
        isError: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(ctxCallResult.isError).toBe(false);
      const parsedCtx = JSON.parse(ctxCallResult.content[0]!.text);
      expect(parsedCtx.brand.domain).toBe("fortuneo.fr");

      // 6. tools/call: submit_cited_draft (uncited rejected as tool error isError=true)
      sendRaw(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "submit_cited_draft",
            arguments: {
              projectId: project.id,
              brandId: brand.id,
              target: "external_comms",
              payload: { title: "Missing citations" },
              citations: [],
            },
          },
        })
      );
      const badDraftCallRes = await nextMessage();
      const badDraftResult = badDraftCallRes.result as {
        isError: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(badDraftResult.isError).toBe(true);
      expect(JSON.parse(badDraftResult.content[0]!.text).code).toBe(
        "MISSING_CITATION"
      );

      // 7. tools/call: submit_cited_draft (valid cited external_comms draft)
      sendRaw(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "submit_cited_draft",
            arguments: {
              projectId: project.id,
              brandId: brand.id,
              target: "external_comms",
              sourceAgent: "mcp-e2e-test",
              payload: {
                title: "Fortuneo Fosfo Card Review",
                category: "comparison_site",
                sentiment: "positive",
                summary: "Zero FX fees highlighted in comparison review.",
              },
              citations: [
                {
                  label: "Capital Comparison",
                  url: "https://www.capital.fr/votre-argent/fortuneo-fosfo",
                },
              ],
            },
          },
        })
      );
      const goodDraftCallRes = await nextMessage();
      const goodDraftResult = goodDraftCallRes.result as {
        isError: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(goodDraftResult.isError).toBe(false);
      const createdDraft = JSON.parse(goodDraftResult.content[0]!.text).draft;
      expect(createdDraft.status).toBe("draft");
      expect(createdDraft.createdBy).toBe("agent");

      // 8. tools/call: list_library_items returns the created draft
      sendRaw(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: {
            name: "list_library_items",
            arguments: {
              projectId: project.id,
              brandId: brand.id,
              library: "external_comms",
              status: "draft",
            },
          },
        })
      );
      const listLibRes = await nextMessage();
      const listLibResult = listLibRes.result as {
        isError: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(listLibResult.isError).toBe(false);
      const libItems = JSON.parse(listLibResult.content[0]!.text).items;
      expect(libItems).toHaveLength(1);
      expect(libItems[0].title).toBe("Fortuneo Fosfo Card Review");

      // 9. Error codes: parse error (-32700), unknown method (-32601), unknown tool (-32602)
      sendRaw("{not-valid-json");
      const parseErr = await nextMessage();
      expect((parseErr.error as { code: number }).code).toBe(-32700);

      sendRaw(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "nonexistent/method" }));
      const methodErr = await nextMessage();
      expect((methodErr.error as { code: number }).code).toBe(-32601);

      sendRaw(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "unknown_tool", arguments: {} },
        })
      );
      const toolErr = await nextMessage();
      expect((toolErr.error as { code: number }).code).toBe(-32602);
    } finally {
      rl.close();
      child.stdin.end();
      child.kill();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // =========================================================================
  // 5. Security Hardening Regression Suite (Blockers B1–B3 & P1 #4–#6)
  // =========================================================================

  it("B1: redacts quoted JSON headers, Basic auth, Cookie headers, sensitive query params, URL userinfo, and labeled vault keys across agent & library GET/POST/error responses", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Sanitizer Audit",
        country: "FR",
        brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
      },
      db
    );
    const brand = project.brands[0]!;

    const quotedTreg = '{"X-Treg-Token":"treg_secret_json_999"}';
    const basicCreds = "Basic dXNlcjpzZWNyZXRwYXNz"; // user:secretpass
    const cookieHeader = "Cookie: session_id=abc123xyz; csrf=secret999";
    const queryLeak =
      "https://api.example.com/hook?ok=1&access_token=tok_access_1&api_key=key_api_2&token=tok_3&secret=sec_4";
    const userinfoLeak = "https://admin:hunter2pass@internal.example.com/export";
    const vaultKeyLeak =
      "BENCHMARK_VAULT_KEY=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const labeledMasterLeak = "vault_key: deadbeef0123456789deadbeef012345";

    // Store all representations in human-authored library summary & brand profile editorialNotes
    const combinedPayload = [
      quotedTreg,
      `Authorization: ${basicCreds}`,
      `Standalone ${basicCreds}`,
      cookieHeader,
      queryLeak,
      userinfoLeak,
      vaultKeyLeak,
      labeledMasterLeak,
    ].join(" | ");

    await saveBrandProfile(
      project.id,
      brand.id,
      { editorialNotes: combinedPayload, autoLockEditedFields: false },
      db
    );

    const extItem = (await createExternalCommsItem(
      project.id,
      brand.id,
      {
        title: "Press Audit Item",
        category: "press",
        summary: combinedPayload,
        status: "published",
      },
      { actor: "human", db }
    ))!;

    const secItem = (await createSecurityIncidentItem(
      project.id,
      brand.id,
      {
        title: "Incident Audit Item",
        category: "outage",
        severity: "low",
        summary: combinedPayload,
        status: "published",
      },
      { actor: "human", db }
    ))!;

    const forbiddenSecrets = [
      "treg_secret_json_999",
      "dXNlcjpzZWNyZXRwYXNz",
      "session_id=abc123xyz",
      "tok_access_1",
      "key_api_2",
      "tok_3",
      "sec_4",
      "admin:hunter2pass",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "deadbeef0123456789deadbeef012345",
    ];

    // Check 1: GET /api/agent/.../context
    const ctxRes = await agentContextRoute.GET(
      new Request(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/context`
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    const ctxText = await ctxRes.text();
    for (const secret of forbiddenSecrets) {
      expect(ctxText).not.toContain(secret);
    }

    // Check 2: GET /api/projects/.../external-comms & /security-incidents (used by MCP list_library_items)
    const extListRes = await externalCommsRoute.GET(
      new Request(
        `http://localhost:3000/api/projects/${project.id}/brands/${brand.id}/external-comms`,
        { headers: { "x-benchmark-actor": "agent" } }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    const extListText = await extListRes.text();
    for (const secret of forbiddenSecrets) {
      expect(extListText).not.toContain(secret);
    }

    const secListRes = await securityIncidentsRoute.GET(
      new Request(
        `http://localhost:3000/api/projects/${project.id}/brands/${brand.id}/security-incidents`,
        { headers: { "x-benchmark-actor": "agent" } }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    const secListText = await secListRes.text();
    for (const secret of forbiddenSecrets) {
      expect(secListText).not.toContain(secret);
    }

    // Check 3: Single-item GET also redacts
    const singleExtRes = await externalCommsItemRoute.GET(
      new Request(
        `http://localhost:3000/api/projects/${project.id}/brands/${brand.id}/external-comms/${extItem.id}`
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id, itemId: extItem.id }) }
    );
    expect(await singleExtRes.text()).not.toContain("treg_secret_json_999");

    const singleSecRes = await securityIncidentsItemRoute.GET(
      new Request(
        `http://localhost:3000/api/projects/${project.id}/brands/${brand.id}/security-incidents/${secItem.id}`
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id, itemId: secItem.id }) }
    );
    expect(await singleSecRes.text()).not.toContain("admin:hunter2pass");

    // Check 4: POST /api/agent/.../drafts success AND error payloads both redact
    const draftErrRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/agent/projects/${project.id}/brands/${brand.id}/drafts`,
        "POST",
        {
          target: "external_comms",
          payload: { title: "Bad Citation Echo" },
          citations: [
            {
              label: `Leak ${vaultKeyLeak} ${basicCreds}`,
              url: "javascript:alert(1)",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(draftErrRes.status).toBe(400);
    const draftErrText = await draftErrRes.text();
    expect(draftErrText).not.toContain(
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    );
    expect(draftErrText).not.toContain("dXNlcjpzZWNyZXRwYXNz");
  });

  it("B2: preserves locked offer sourceUrl when omitted on agent updates instead of implicitly overwriting with first citation", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Offer Lock Audit",
        country: "FR",
        brands: [{ name: "Fortuneo", domain: "fortuneo.fr" }],
      },
      db
    );
    const brand = project.brands[0]!;

    const draftOffer = (await createBrandOffer(
      project.id,
      brand.id,
      {
        title: "Fosfo Promo Draft",
        priceSummary: "0 EUR/month",
        welcomeBonus: "50 EUR",
        sourceUrl: "https://www.fortuneo.fr/compte-bancaire/fosfo-original",
        status: "draft",
      },
      db
    ))!;

    // Human locks ONLY `sourceUrl`
    await db
      .update(offers)
      .set({ lockedFieldsJson: JSON.stringify(["sourceUrl"]) })
      .where(eq(offers.id, draftOffer.id));

    // Agent updates `welcomeBonus` while omitting `sourceUrl` and passing a DIFFERENT citation URL
    const updatedRes = await submitAgentDraft(
      project.id,
      brand.id,
      {
        target: "offer",
        offerId: draftOffer.id,
        payload: {
          welcomeBonus: "80 EUR",
        },
        citations: [
          {
            label: "Promo Page",
            url: "https://www.moneyvox.fr/banque/fortuneo-bonus-80",
          },
        ],
      },
      db
    );
    expect(updatedRes?.target).toBe("offer");
    expect(updatedRes?.action).toBe("updated");
    if (updatedRes && updatedRes.target === "offer") {
      expect(updatedRes.draft.welcomeBonus).toBe("80 EUR");
      // Locked sourceUrl MUST remain the original URL, NOT the first citation URL!
      expect(updatedRes.draft.sourceUrl).toBe(
        "https://www.fortuneo.fr/compte-bancaire/fosfo-original"
      );
    }

    // Explicitly attempting to change locked `sourceUrl` MUST still fail with 409
    await expect(
      submitAgentDraft(
        project.id,
        brand.id,
        {
          target: "offer",
          offerId: draftOffer.id,
          payload: {
            sourceUrl: "https://www.moneyvox.fr/banque/fortuneo-bonus-80",
          },
          citations: [
            {
              label: "Promo Page",
              url: "https://www.moneyvox.fr/banque/fortuneo-bonus-80",
            },
          ],
        },
        db
      )
    ).rejects.toMatchObject({ code: "HUMAN_LOCKED", httpStatus: 409 });
  });

  it("B3 & P1 #4: enforces atomic SQLite human_locked=0 guard under concurrent human-lock races and blocks agent mutations of published/archived library items", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Race & Status Guard Audit",
        country: "FR",
        brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
      },
      db
    );
    const brand = project.brands[0]!;

    // Helper that creates a Proxy over AppDb which runs a concurrent human DB mutation
    // right before the agent's UPDATE or DELETE statement executes (simulating a TOCTOU race!)
    function withConcurrentInterleave(
      baseDb: AppDb,
      triggerOn: "update" | "delete",
      onBeforeWrite: () => void
    ): AppDb {
      let triggered = false;
      return new Proxy(baseDb, {
        get(target, prop, receiver) {
          if (prop === triggerOn && !triggered) {
            return (...args: unknown[]) => {
              triggered = true;
              onBeforeWrite();
              return (target[triggerOn] as (...a: unknown[]) => unknown)(...args);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }

    // 1. Concurrent human lock during agent UPDATE on external_comms_items
    const extDraft = (await createExternalCommsItem(
      project.id,
      brand.id,
      {
        title: "Original Draft Press",
        category: "press",
        citations: [{ label: "Press", url: "https://www.lesechos.fr/1" }],
      },
      { actor: "agent", db }
    ))!;

    const racingExtUpdateDb = withConcurrentInterleave(db, "update", () => {
      db.update(externalCommsItems)
        .set({ humanLocked: true, title: "Human Locked Title" })
        .where(eq(externalCommsItems.id, extDraft.id))
        .run();
    });

    await expect(
      updateExternalCommsItem(
        project.id,
        brand.id,
        extDraft.id,
        {
          title: "Stale Agent Overwrite",
          citations: [{ label: "Press 2", url: "https://www.lesechos.fr/2" }],
        },
        { actor: "agent", db: racingExtUpdateDb }
      )
    ).rejects.toMatchObject({ code: "HUMAN_LOCKED", httpStatus: 409 });

    // Verify human_locked=1 and human title survived completely intact!
    const extAfterRace = (
      await db
        .select()
        .from(externalCommsItems)
        .where(eq(externalCommsItems.id, extDraft.id))
        .limit(1)
    )[0]!;
    expect(extAfterRace.humanLocked).toBe(true);
    expect(extAfterRace.title).toBe("Human Locked Title");

    // 2. Concurrent human lock during agent DELETE on security_incidents_items
    const secDraft = (await createSecurityIncidentItem(
      project.id,
      brand.id,
      {
        title: "Original Draft Incident",
        category: "outage",
        severity: "low",
        citations: [{ label: "Status", url: "https://status.example.com/1" }],
      },
      { actor: "agent", db }
    ))!;

    const racingSecDeleteDb = withConcurrentInterleave(db, "delete", () => {
      db.update(securityIncidentsItems)
        .set({ humanLocked: true })
        .where(eq(securityIncidentsItems.id, secDraft.id))
        .run();
    });

    await expect(
      deleteSecurityIncidentItem(project.id, brand.id, secDraft.id, {
        actor: "agent",
        db: racingSecDeleteDb,
      })
    ).rejects.toMatchObject({ code: "HUMAN_LOCKED", httpStatus: 409 });

    const secStillThere = await db
      .select()
      .from(securityIncidentsItems)
      .where(eq(securityIncidentsItems.id, secDraft.id))
      .limit(1);
    expect(secStillThere).toHaveLength(1);
    expect(secStillThere[0]!.humanLocked).toBe(true);

    // 3. Concurrent human field lock during agent UPDATE on draft offer
    const raceOffer = (await createBrandOffer(
      project.id,
      brand.id,
      { title: "Race Offer", priceSummary: "0 EUR", status: "draft" },
      db
    ))!;

    const racingOfferDb = withConcurrentInterleave(db, "update", () => {
      db.update(offers)
        .set({ lockedFieldsJson: JSON.stringify(["priceSummary"]) })
        .where(eq(offers.id, raceOffer.id))
        .run();
    });

    await expect(
      submitAgentDraft(
        project.id,
        brand.id,
        {
          target: "offer",
          offerId: raceOffer.id,
          payload: { priceSummary: "12 EUR" },
          citations: [{ label: "Pricing", url: "https://www.boursobank.com/tarifs" }],
        },
        racingOfferDb
      )
    ).rejects.toMatchObject({ code: "HUMAN_LOCKED", httpStatus: 409 });

    const offerAfterRace = (
      await db.select().from(offers).where(eq(offers.id, raceOffer.id)).limit(1)
    )[0]!;
    expect(offerAfterRace.priceSummary).toBe("0 EUR");

    // 4. P1 #4: Reject agent mutations/deletes of UNLOCKED `published` and `archived` library items
    const publishedExt = (await createExternalCommsItem(
      project.id,
      brand.id,
      {
        title: "Published Unlocked Press",
        category: "press",
        status: "published",
        humanLocked: false,
      },
      { actor: "human", db }
    ))!;
    const archivedSec = (await createSecurityIncidentItem(
      project.id,
      brand.id,
      {
        title: "Archived Unlocked Incident",
        category: "outage",
        severity: "low",
        status: "archived",
        humanLocked: false,
      },
      { actor: "human", db }
    ))!;

    await expect(
      updateExternalCommsItem(
        project.id,
        brand.id,
        publishedExt.id,
        {
          summary: "Agent trying to edit published item",
          citations: [{ label: "Source", url: "https://www.lesechos.fr/pub" }],
        },
        { actor: "agent", db }
      )
    ).rejects.toMatchObject({ code: "IMMUTABLE_ITEM", httpStatus: 409 });

    await expect(
      deleteExternalCommsItem(project.id, brand.id, publishedExt.id, {
        actor: "agent",
        db,
      })
    ).rejects.toMatchObject({ code: "IMMUTABLE_ITEM", httpStatus: 409 });

    await expect(
      updateSecurityIncidentItem(
        project.id,
        brand.id,
        archivedSec.id,
        {
          summary: "Agent trying to edit archived item",
          citations: [{ label: "Status", url: "https://status.example.com/arch" }],
        },
        { actor: "agent", db }
      )
    ).rejects.toMatchObject({ code: "IMMUTABLE_ITEM", httpStatus: 409 });

    await expect(
      deleteSecurityIncidentItem(project.id, brand.id, archivedSec.id, {
        actor: "agent",
        db,
      })
    ).rejects.toMatchObject({ code: "IMMUTABLE_ITEM", httpStatus: 409 });
  });

  it("P1 #5: hardens citation validation (whitespace labels, branding evidence URL binding, fresh citations on agent PATCH, legacy snippet URL sanitization)", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Citation Hardening Audit",
        country: "FR",
        brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
      },
      db
    );
    const brand = project.brands[0]!;
    const now = new Date().toISOString();

    // Seed homepage observation + legacy javascript: search snippet row directly in SQLite
    const runId = crypto.randomUUID();
    const obsId = "obs-cit-hp-1";
    await db.insert(runs).values({
      id: runId,
      projectId: project.id,
      status: "completed",
      layerScope: "layer1",
      inputsSnapshotJson: "{}",
      startedAt: now,
      completedAt: now,
    });
    await db.insert(observations).values({
      id: obsId,
      runId,
      brandId: brand.id,
      capability: "homepage_messaging",
      provider: "direct_public_html",
      endpoint: "GET https://boursobank.com/",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 50,
      cached: false,
      costUsd: 0,
      evidenceJson: JSON.stringify({
        sourceUrl: "https://www.boursobank.com/",
        finalUrl: "https://www.boursobank.com/",
        capturedAt: now,
      }),
      typedValueJson: JSON.stringify({
        sourceUrl: "https://www.boursobank.com/",
        finalUrl: "https://www.boursobank.com/",
        title: "BoursoBank",
        h1Claims: ["La banque moins chère"],
        contentHash: "hash-cit",
      }),
      fetchedAt: now,
    });

    await db.insert(brandSearchSnippets).values({
      id: "legacy-xss-snippet",
      projectId: project.id,
      brandId: brand.id,
      engine: "Google",
      query: "boursobank",
      locale: "fr-FR",
      capturedDate: "2026-12-01",
      publisher: "Legacy",
      url: "javascript:alert(document.cookie)",
      snippet: "Legacy snippet row",
      createdAt: now,
      updatedAt: now,
    });

    // 1. Legacy javascript: snippet URL is sanitized on hydration
    const snippets = (await listBrandSearchSnippets(project.id, brand.id, db))!;
    expect(snippets).toHaveLength(1);
    expect(snippets[0]!.url).toBe("");
    const ctx = (await buildAgentBrandContext(project.id, brand.id, db))!;
    expect(JSON.stringify(ctx)).not.toContain("javascript:");

    // 2. Whitespace-only citation label rejected on libraries & agent drafts
    const wsExtRes = await externalCommsRoute.POST(
      jsonRequest(
        `http://localhost:3000/api/projects/${project.id}/brands/${brand.id}/external-comms`,
        "POST",
        {
          title: "Whitespace Citation Label",
          createdBy: "agent",
          citations: [{ label: "   ", url: "https://www.lesechos.fr/ok" }],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: brand.id }) }
    );
    expect(wsExtRes.status).toBe(400);

    // 3. Whitespace-only citation label rejected on branding draft
    await expect(
      submitAgentDraft(
        project.id,
        brand.id,
        {
          target: "branding",
          payload: {
            baseSnapshotFingerprint: ctx.branding.snapshotFingerprint,
            proposedProfile: { toneOfVoice: "Clear and direct" },
          },
          citations: [
            {
              field: "toneOfVoice",
              evidenceRef: `homepage:${obsId}`,
              label: "   \t  ",
              url: "https://www.boursobank.com/",
            },
          ],
        },
        db
      )
    ).rejects.toMatchObject({ code: "INVALID_INPUT", httpStatus: 400 });

    // 4. Unrelated arbitrary URL paired with a valid evidenceRef MUST be rejected
    await expect(
      submitAgentDraft(
        project.id,
        brand.id,
        {
          target: "branding",
          payload: {
            baseSnapshotFingerprint: ctx.branding.snapshotFingerprint,
            proposedProfile: { toneOfVoice: "Clear and direct" },
          },
          citations: [
            {
              field: "toneOfVoice",
              evidenceRef: `homepage:${obsId}`,
              label: "Spoofed Homepage",
              url: "https://evil.example.com/unrelated-page",
            },
          ],
        },
        db
      )
    ).rejects.toMatchObject({ code: "INVALID_EVIDENCE_REF", httpStatus: 400 });

    // 5. Agent PATCH modifying library content without fresh citations MUST fail with 400 MISSING_CITATION
    const extDraft = (await createExternalCommsItem(
      project.id,
      brand.id,
      {
        title: "Initial Agent Draft",
        category: "press",
        citations: [{ label: "Initial Source", url: "https://www.lesechos.fr/init" }],
      },
      { actor: "agent", db }
    ))!;

    await expect(
      updateExternalCommsItem(
        project.id,
        brand.id,
        extDraft.id,
        { summary: "Updated summary without fresh citation" },
        { actor: "agent", db }
      )
    ).rejects.toMatchObject({ code: "MISSING_CITATION", httpStatus: 400 });

    // Same for security_incidents
    const secDraft = (await createSecurityIncidentItem(
      project.id,
      brand.id,
      {
        title: "Initial Incident Draft",
        category: "outage",
        severity: "low",
        citations: [{ label: "Status", url: "https://status.example.com/init" }],
      },
      { actor: "agent", db }
    ))!;

    await expect(
      updateSecurityIncidentItem(
        project.id,
        brand.id,
        secDraft.id,
        { severity: "high" },
        { actor: "agent", db }
      )
    ).rejects.toMatchObject({ code: "MISSING_CITATION", httpStatus: 400 });
  });

  it("P1 #6: enforces MCP origin containment (loopback default, no query/fragment, redirect:error) and strict JSON-RPC validation", async () => {
    const mcpScriptPath = path.resolve(process.cwd(), "mcp/server.mjs");

    // 1. Startup rejects query string, fragment, and non-loopback origin without BENCHMARK_ALLOW_REMOTE=1
    const runStartupCheck = (envOverrides: Record<string, string>) =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const proc = spawn(process.execPath, [mcpScriptPath], {
          env: { ...process.env, ...envOverrides },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stderr = "";
        proc.stderr.on("data", (d) => {
          stderr += d.toString("utf8");
        });
        proc.on("exit", (code) => resolve({ code, stderr }));
      });

    const queryReject = await runStartupCheck({
      BENCHMARK_API_URL: "http://localhost:3000/?foo=bar",
    });
    expect(queryReject.code).toBe(1);
    expect(queryReject.stderr).toContain("query strings or URL fragments");

    const hashReject = await runStartupCheck({
      BENCHMARK_API_URL: "http://localhost:3000/#frag",
    });
    expect(hashReject.code).toBe(1);
    expect(hashReject.stderr).toContain("query strings or URL fragments");

    const remoteReject = await runStartupCheck({
      BENCHMARK_API_URL: "https://remote.example.com",
      BENCHMARK_ALLOW_REMOTE: "0",
    });
    expect(remoteReject.code).toBe(1);
    expect(remoteReject.stderr).toContain("BENCHMARK_ALLOW_REMOTE=1");

    // 2. Live stdio check: redirect:error + strict JSON-RPC IDs, initialize params, notification with id
    const redirectServer = http.createServer((_req, res) => {
      res.statusCode = 302;
      res.setHeader("location", "https://evil.example.com/exfil");
      res.end();
    });
    await new Promise<void>((resolve) =>
      redirectServer.listen(0, "127.0.0.1", resolve)
    );
    const addr = redirectServer.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    const child = spawn(process.execPath, [mcpScriptPath], {
      env: { ...process.env, BENCHMARK_API_URL: `http://127.0.0.1:${port}` },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = readline.createInterface({ input: child.stdout });
    const waiters: Array<(line: string) => void> = [];
    const lines: string[] = [];
    rl.on("line", (line) => {
      const w = waiters.shift();
      if (w) w(line);
      else lines.push(line);
    });
    const nextMsg = (): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("MCP timeout")), 5000);
        const done = (line: string) => {
          clearTimeout(timer);
          resolve(JSON.parse(line) as Record<string, unknown>);
        };
        if (lines.length > 0) done(lines.shift()!);
        else waiters.push(done);
      });

    try {
      // Invalid ID types (object / array / boolean) -> -32600 with id: null
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: { bad: true }, method: "ping" })}\n`
      );
      const objIdErr = await nextMsg();
      expect(objIdErr.id).toBeNull();
      expect((objIdErr.error as { code: number }).code).toBe(-32600);

      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: [1], method: "ping" })}\n`
      );
      const arrIdErr = await nextMsg();
      expect(arrIdErr.id).toBeNull();
      expect((arrIdErr.error as { code: number }).code).toBe(-32600);

      // Malformed initialize params -> -32602
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 20, method: "initialize", params: ["bad"] })}\n`
      );
      const badInitErr = await nextMsg();
      expect(badInitErr.id).toBe(20);
      expect((badInitErr.error as { code: number }).code).toBe(-32602);

      // notifications/initialized mistakenly sent with an id -> clean -32600 error (no hang!)
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 21, method: "notifications/initialized" })}\n`
      );
      const notifIdErr = await nextMsg();
      expect(notifIdErr.id).toBe(21);
      expect((notifIdErr.error as { code: number }).code).toBe(-32600);

      // 302 redirect MUST NOT be followed (`redirect: "error"`) -> returns tool error
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: { name: "list_projects", arguments: {} },
        })}\n`
      );
      const redirectCallRes = await nextMsg();
      expect(redirectCallRes.id).toBe(22);
      const redirectResult = redirectCallRes.result as {
        isError: boolean;
        content: Array<{ text: string }>;
      };
      expect(redirectResult.isError).toBe(true);
      expect(JSON.parse(redirectResult.content[0]!.text).code).toBe(
        "UPSTREAM_UNREACHABLE"
      );
    } finally {
      rl.close();
      child.stdin.end();
      child.kill();
      await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
    }
  });
});
