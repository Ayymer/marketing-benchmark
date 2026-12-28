import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AXA_BANQUE_ENTRY_URL, initDatabase, type AppDb } from "@/db";
import {
  createFolder,
  createProject,
  deleteFolder,
  getProjectDetail,
  listFolders,
  listProjects,
  loadAvailablePresets,
  updateBrandOverrides,
  updateFolder,
  updateProject,
} from "@/lib/projects/service";
import { homepageMessagingAdapter } from "@/lib/collectors/homepage-messaging";
import { createQueuedLayer1Run, executeLayer1Run } from "@/lib/collectors";
import { SsrfBlockedError } from "@/lib/net/ssrf";
import { CAPABILITY_ORDER, type BrandInput } from "@/lib/types";
import { getCapabilityDisplay, getStatusDisplay } from "@/lib/ui/labels";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

describe("v0.4 Folders, Custom entryUrl, Safe Migration, and Marketer Labels", () => {
  let tmpDir: string;
  let db: AppDb;
  let closeSqlite: () => void;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-v04-test-"));
    const initialized = initDatabase(path.join(tmpDir, "benchmark.db"));
    db = initialized.db;
    closeSqlite = () => initialized.sqlite.close();
  });

  afterEach(() => {
    closeSqlite();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("supports folder CRUD, project assignment, nested sidebar brands, and preserves projects on folder delete", async () => {
    const f1 = await createFolder({ name: "Retail Banking" }, db);
    const f2 = await createFolder({ name: "Payments" }, db);

    const listedFolders = await listFolders(db);
    expect(listedFolders.map((f) => f.name)).toEqual(["Retail Banking", "Payments"]);

    const renamed = await updateFolder(f1.id, { name: "French Banking" }, db);
    expect(renamed?.name).toBe("French Banking");

    const created = await createProject(
      {
        name: "FR Neobanks",
        country: "FR",
        folderId: f1.id,
        brands: [
          { domain: "boursobank.com", name: "BoursoBank" },
          {
            domain: "axa.fr",
            name: "AXA Banque",
            entryUrl: AXA_BANQUE_ENTRY_URL,
          },
        ],
      },
      db,
      { dnsLookup: publicLookup }
    );

    const projectsBefore = await listProjects(db);
    expect(projectsBefore).toHaveLength(1);
    expect(projectsBefore[0].folderId).toBe(f1.id);
    expect(projectsBefore[0].brands.map((b) => b.name)).toEqual([
      "BoursoBank",
      "AXA Banque",
    ]);
    expect(projectsBefore[0].brands[1].entryUrl).toBe(AXA_BANQUE_ENTRY_URL);

    // Reassign project to second folder
    await updateProject(created.id, { folderId: f2.id }, db);
    const afterMove = await listProjects(db);
    expect(afterMove[0].folderId).toBe(f2.id);

    // Deleting folder moves project cleanly to Uncategorized (folderId = null) without deleting it
    const deleted = await deleteFolder(f2.id, db);
    expect(deleted).toBe(true);
    const afterDelete = await listProjects(db);
    expect(afterDelete).toHaveLength(1);
    expect(afterDelete[0].folderId).toBeNull();
  });

  it("rejects SSRF-blocked entryUrl values (loopback, RFC1918, metadata, Tailscale, DNS rebind) cleanly", async () => {
    const proj = await createProject(
      {
        name: "SSRF EntryUrl Test",
        country: "FR",
        brands: [{ domain: "example.com", name: "Example" }],
      },
      db
    );
    const brandId = proj.brands[0].id;

    const blockedUrls = [
      "http://127.0.0.1:8080/admin",
      "http://10.0.0.5/internal",
      "http://192.168.1.1/router",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/tailscale-host",
      "http://localhost:3000/api/settings/vault",
      "file:///etc/passwd",
    ];

    for (const badUrl of blockedUrls) {
      await expect(
        updateBrandOverrides(proj.id, brandId, { entryUrl: badUrl }, db)
      ).rejects.toThrow(SsrfBlockedError);
    }

    // DNS resolving to Tailscale CGNAT 100.64.0.42 must also be rejected
    const tailscaleLookup = async () => [{ address: "100.64.0.42", family: 4 }];
    await expect(
      updateBrandOverrides(
        proj.id,
        brandId,
        { entryUrl: "https://internal.tailnet.example/" },
        db,
        { dnsLookup: tailscaleLookup }
      )
    ).rejects.toThrow(SsrfBlockedError);

    // Valid public URL succeeds and persists
    const updated = await updateBrandOverrides(
      proj.id,
      brandId,
      { entryUrl: "https://www.axa.fr/compte-bancaire.html" },
      db,
      { dnsLookup: publicLookup }
    );
    expect(updated?.overrides.entryUrl).toBe(
      "https://www.axa.fr/compte-bancaire.html"
    );

    // Explicit null clears entryUrl cleanly
    const cleared = await updateBrandOverrides(
      proj.id,
      brandId,
      { entryUrl: null },
      db
    );
    expect(cleared?.overrides.entryUrl).toBeNull();
  });

  it("routes homepage_messaging and Layer 1 runs to brand.overrides.entryUrl when set, falling back to https://{domain}/", async () => {
    const requestedUrls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === AXA_BANQUE_ENTRY_URL) {
        return new Response(
          "<html><head><title>AXA Banque — Compte Bancaire</title></head><body><h1>Ouvrez votre compte AXA Banque</h1></body></html>",
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      return new Response(
        "<html><head><title>Generic Root</title></head><body><h1>Generic Root Heading</h1></body></html>",
        { status: 200, headers: { "content-type": "text/html" } }
      );
    });

    const axaBrand: BrandInput = {
      id: "brand-axa",
      domain: "axa.fr",
      name: "AXA Banque",
      position: 0,
      aliases: [],
      overrides: { entryUrl: AXA_BANQUE_ENTRY_URL },
    };

    const obsCustom = await homepageMessagingAdapter.collect(axaBrand, {
      country: "FR",
      shared: {
        fetchOptions: {
          fetchImpl: mockFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
        },
      },
    });
    expect(obsCustom.status).toBe("ok");
    expect(obsCustom.typedValue.sourceUrl).toBe(AXA_BANQUE_ENTRY_URL);
    expect(obsCustom.typedValue.h1Claims).toContain("Ouvrez votre compte AXA Banque");
    expect(requestedUrls[0]).toBe(AXA_BANQUE_ENTRY_URL);

    // Fallback to https://{domain}/ when entryUrl is absent
    const fallbackBrand: BrandInput = {
      ...axaBrand,
      domain: "example.com",
      overrides: {},
    };
    const obsFallback = await homepageMessagingAdapter.collect(fallbackBrand, {
      country: "FR",
      shared: {
        fetchOptions: {
          fetchImpl: mockFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
        },
      },
    });
    expect(obsFallback.status).toBe("ok");
    expect(obsFallback.typedValue.sourceUrl).toBe("https://example.com/");

    // Also verify executeLayer1Run fetches entryUrl and computes brandTrends across 2 runs
    const proj = await createProject(
      {
        name: "AXA Run Routing",
        country: "US",
        brands: [
          {
            domain: "axa.fr",
            name: "AXA Banque",
            entryUrl: AXA_BANQUE_ENTRY_URL,
          },
        ],
      },
      db,
      { dnsLookup: publicLookup }
    );

    for (let i = 0; i < 2; i++) {
      const { runId, snapshot, brands } = await createQueuedLayer1Run(proj.id, db);
      await executeLayer1Run(runId, snapshot, brands, {
        db,
        fetchOptions: {
          fetchImpl: mockFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
        },
      });
    }

    const detail = await getProjectDetail(proj.id, { db });
    expect(detail).not.toBeNull();
    const bId = proj.brands[0].id;
    const msgObs = detail!.matrix.cells["homepage_messaging"][bId].observations[0];
    expect((msgObs.typedValue as { sourceUrl?: string }).sourceUrl).toBe(
      AXA_BANQUE_ENTRY_URL
    );
    expect(detail!.brandTrends[bId]).toHaveLength(2);
  });

  it("safely migrates a pre-v0.4 SQLite DB, preserving existing rows and backfilling unset axa.fr entryUrl", () => {
    const legacyPath = path.join(tmpDir, "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT 'FR',
        preset_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_brands (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL,
        domain TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        overrides_json TEXT NOT NULL DEFAULT '{}'
      );
      INSERT INTO projects (id, name, country, preset_id, created_at, updated_at)
      VALUES ('p-legacy', 'Legacy Banking', 'FR', 'fr-retail-banking-demo', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO project_brands (id, project_id, domain, name, position, overrides_json)
      VALUES
        ('b-axa-unset', 'p-legacy', 'axa.fr', 'AXA Banque', 0, '{"hintedOfferPaths":["/compte-bancaire.html"]}'),
        ('b-axa-custom', 'p-legacy', 'axa.fr', 'AXA Custom', 1, '{"entryUrl":"https://www.axa.fr/banque.html"}'),
        ('b-bourso', 'p-legacy', 'boursobank.com', 'BoursoBank', 2, '{}');
    `);
    legacy.close();

    // Re-open through initDatabase -> runs additive migrations
    const migrated = initDatabase(legacyPath);
    try {
      const tables = migrated.sqlite
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as Array<{ name: string }>;
      expect(tables.map((t) => t.name)).toContain("folders");

      const projectsAfter = migrated.sqlite
        .prepare("SELECT id, name, folder_id FROM projects")
        .all() as Array<{ id: string; name: string; folder_id: string | null }>;
      expect(projectsAfter).toHaveLength(1);
      expect(projectsAfter[0].folder_id).toBeNull();

      const brandsAfter = migrated.sqlite
        .prepare("SELECT id, overrides_json FROM project_brands ORDER BY position")
        .all() as Array<{ id: string; overrides_json: string }>;
      expect(JSON.parse(brandsAfter[0].overrides_json).entryUrl).toBe(
        AXA_BANQUE_ENTRY_URL
      );
      expect(JSON.parse(brandsAfter[0].overrides_json).hintedOfferPaths).toEqual([
        "/compte-bancaire.html",
      ]);
      // Existing custom entryUrl must be preserved untouched
      expect(JSON.parse(brandsAfter[1].overrides_json).entryUrl).toBe(
        "https://www.axa.fr/banque.html"
      );
      // Other brands untouched
      expect(JSON.parse(brandsAfter[2].overrides_json).entryUrl).toBeUndefined();
    } finally {
      migrated.sqlite.close();
    }
  });

  it("includes AXA Banque entryUrl in the FR Retail Banking demo preset and omits dev jargon in Marketer Mode labels", () => {
    const presets = loadAvailablePresets();
    const frBanking = presets.find((p) => p.id === "fr-retail-banking-demo");
    expect(frBanking).toBeDefined();
    const axa = frBanking!.brands.find((b) => b.domain === "axa.fr");
    expect(axa?.entryUrl).toBe(AXA_BANQUE_ENTRY_URL);

    const forbiddenJargon = [
      "Layer 1",
      "Layer 2",
      "BYOK",
      "Endpoint",
      "Provider",
      "incomparable",
      "link_only",
      "SIREN/NAF",
      "DoH",
      "observations",
      "Master key",
      "Capability Matrix",
    ];

    for (const cap of CAPABILITY_ORDER) {
      const display = getCapabilityDisplay(cap, false);
      const combined = `${display.title} ${display.subtitle}`;
      for (const term of forbiddenJargon) {
        expect(combined.toLowerCase()).not.toContain(term.toLowerCase());
      }
    }

    for (const st of ["ok", "partial", "link_only", "blocked", "unavailable", "error", "incomparable"]) {
      const display = getStatusDisplay(st, false);
      for (const term of forbiddenJargon) {
        expect(display.label.toLowerCase()).not.toContain(term.toLowerCase());
      }
    }
  });
});
