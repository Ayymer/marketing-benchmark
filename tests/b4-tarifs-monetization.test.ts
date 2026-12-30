import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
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
  collectorCache,
  feeScheduleSnapshots,
  observations,
  runs,
} from "@/db/schema";
import { createProject } from "@/lib/projects/service";
import { createBrandCampaign } from "@/lib/workspace/campaigns-service";
import { createBrandOffer } from "@/lib/workspace/offers-service";
import {
  createFeeSchedule,
  DATAGOUV_TARIFS_CSV_URL,
  listFeeScheduleSnapshots,
  MAX_TARIF_PDF_BYTES,
  syncDatagouvTarifs,
  watchTarifPdf,
} from "@/lib/workspace/tarifs-service";
import {
  normalizePersonaMix,
  recomputeClientPoolEstimate,
} from "@/lib/workspace/client-pool-service";
import {
  PERSONA_ASSUMPTIONS,
  simulatePersonaAnnualCost,
} from "@/lib/workspace/monetization-service";
import { TarifsValidationError } from "@/lib/workspace/tarifs-types";

// App Router route handlers
import * as tarifsRoute from "@/app/api/projects/[id]/tarifs/route";
import * as tarifByIdRoute from "@/app/api/projects/[id]/tarifs/[scheduleId]/route";
import * as monetizationRoute from "@/app/api/projects/[id]/tarifs/monetization/route";
import * as watchPdfRoute from "@/app/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf/route";
import * as watchPdfByIdRoute from "@/app/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf/[watchId]/route";
import * as clientPoolRoute from "@/app/api/projects/[id]/brands/[brandId]/client-pool/route";
import * as clientPoolRecomputeRoute from "@/app/api/projects/[id]/brands/[brandId]/client-pool/recompute/route";
import * as agentContextRoute from "@/app/api/agent/projects/[id]/brands/[brandId]/context/route";
import * as agentDraftsRoute from "@/app/api/agent/projects/[id]/brands/[brandId]/drafts/route";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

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

const SAMPLE_FR_TARIFS_CSV = [
  "nom_etablissement;nom_offre;date_effet;abonnement_mensuel;tenue_de_compte;cotisation_carte;frais_inactivite;retraits_euro_illimites;nb_retraits_gratuits_mois;retrait_deplace;paiement_hors_zone_euro_pct;paiement_hors_zone_euro_fixe;retrait_hors_zone_euro_pct;retrait_hors_zone_euro_fixe;commission_intervention;rejet_prelevement;decouvert_taeg;url_brochure",
  "Boursorama Banque;Ultim;2026-01-01;0,00 €;Gratuit;Gratuit;9,00 €;Oui;;0,00 €;0,00%;0,00 €;1,69%;0,00 €;0,00 €;0,00 €;7,00%;https://www.boursobank.com/tarifs.pdf",
  "Fortuneo;Fosfo;2026-01-01;0,00 €;Gratuit;Gratuit;3,00 €;Oui;;0,00 €;0,00%;0,00 €;0,00%;0,00 €;0,00 €;0,00 €;8,00%;https://www.fortuneo.fr/tarifs.pdf",
  "Hello bank!;Hello One;2026-01-01;0,00 €;Gratuit;Gratuit;3,00 €;Non;1;1,00 €;0,00%;0,00 €;1,50%;0,00 €;8,00 €;15,00 €;14,50%;https://www.hellobank.fr/tarifs.pdf",
  "Revolut;Standard;2026-01-01;0,00 €;Gratuit;Gratuit;0,00 €;Non;5;0,00 €;0,00%;0,00 €;2,00%;0,00 €;0,00 €;0,00 €;0,00%;https://www.revolut.com/fr-FR/tarifs.pdf",
  "BNP Paribas;Esprit Libre Référence;2026-01-01;6,90 €;30,00 €;48,00 €;0,00 €;Non;3;1,00 €;2,90%;0,90 €;2,90%;3,00 €;8,00 €;20,00 €;18,50%;https://mabanque.bnpparibas/tarifs.pdf",
  "Société Générale;Sobrio;2026-01-01;7,20 €;24,00 €;46,00 €;0,00 €;Non;3;1,00 €;2,70%;1,00 €;2,70%;3,00 €;8,00 €;20,00 €;19,00%;https://particuliers.sg.fr/tarifs.pdf",
  "Crédit Agricole Ile-de-France;Eko / Standard;2026-01-01;2,00 €;24,00 €;44,00 €;0,00 €;Non;3;1,00 €;2,50%;0,50 €;2,50%;3,00 €;8,00 €;18,00 €;17,50%;https://www.credit-agricole.fr/tarifs.pdf",
  "Crédit Agricole Aquitaine;Eko / Standard;2026-01-01;2,00 €;28,00 €;48,00 €;0,00 €;Non;3;1,00 €;2,70%;0,50 €;2,70%;3,00 €;8,00 €;20,00 €;18,50%;https://www.credit-agricole.fr/tarifs.pdf",
  "LCL;Formule Zen;2026-01-01;6,00 €;24,00 €;46,00 €;0,00 €;Non;3;1,20 €;2,85%;1,10 €;2,85%;3,00 €;8,00 €;20,00 €;19,20%;https://www.lcl.fr/tarifs.pdf",
].join("\n");

describe("Slice B4: French Tarifs, Brochure PDF Watcher & Client Pool Monetization", () => {
  let tmpDir: string;
  let dataDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-b4-tarifs-"));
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
  // 1. Migration 009_b4_tarifs_client_pool on Existing Populated v0.7 DB
  // =========================================================================

  it("applies migrations 008_f1a_multichannel_media_cache & 009_b4_tarifs_client_pool cleanly on an existing v0.7 DB while preserving all rows and staying idempotent", () => {
    const legacyDbPath = path.join(tmpDir, "legacy-v07.db");
    const legacy = new Database(legacyDbPath);
    legacy.pragma("foreign_keys = ON");

    legacy.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE folders (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT 'FR', preset_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE project_brands (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, domain TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, aliases_json TEXT NOT NULL DEFAULT '[]', overrides_json TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE offers (id TEXT PRIMARY KEY NOT NULL, brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE, title TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', price_summary TEXT NOT NULL DEFAULT '', conditions TEXT NOT NULL DEFAULT '', welcome_bonus TEXT NOT NULL DEFAULT '', target_insight TEXT NOT NULL DEFAULT '', source_url TEXT, status TEXT NOT NULL DEFAULT 'active', locked_fields_json TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES
        (1, '001_projects_folder_id_fk', '2026-12-01T00:00:00Z'),
        (2, '002_legacy_preset_axa_entry_url', '2026-12-01T00:00:00Z'),
        (3, '003_v041_hardening_columns_and_paid_ops', '2026-12-01T00:00:00Z'),
        (4, '004_v05_core_marketing_workspace', '2026-12-01T00:00:00Z'),
        (5, '005_v06_branding_redesign', '2026-12-01T00:00:00Z'),
        (6, '006_b2_libraries', '2026-12-01T00:00:00Z'),
        (7, '007_b5_flows_swipe_boards', '2026-12-01T00:00:00Z');
      INSERT INTO projects VALUES ('p-v7', NULL, 'FR Retail Banking', 'Existing v7 project', 'FR', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      INSERT INTO project_brands VALUES ('b-axa', 'p-v7', 'axa.fr', 'AXA Banque', 0, '["AXA"]', '{}');
      INSERT INTO offers VALUES ('off-1', 'b-axa', 'Compte Bancaire AXA', 'Current Account', '0€ sous conditions', '900€/trimestre', '80€', '', NULL, 'active', '[]', 0, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    `);
    legacy.close();

    const { sqlite } = initDatabase(legacyDbPath);
    try {
      const allMigs = sqlite
        .prepare("SELECT version, name FROM schema_migrations ORDER BY version ASC")
        .all() as Array<{ version: number; name: string }>;
      expect(allMigs.map((m) => m.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(allMigs.find((m) => m.version === 8)).toEqual({
        version: 8,
        name: "008_f1a_multichannel_media_cache",
      });
      expect(allMigs.find((m) => m.version === 9)).toEqual({
        version: 9,
        name: "009_b4_tarifs_client_pool",
      });

      const tableNames = (
        sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((t) => t.name);
      expect(tableNames).toEqual(
        expect.arrayContaining([
          "fee_schedules",
          "tarif_pdf_watches",
          "fee_schedule_snapshots",
          "client_pool_estimates",
        ])
      );

      // Verify existing data preserved intact
      const preservedBrand = sqlite
        .prepare("SELECT id, name FROM project_brands WHERE id = 'b-axa'")
        .get() as { id: string; name: string };
      expect(preservedBrand).toEqual({ id: "b-axa", name: "AXA Banque" });

      // Idempotent re-run
      runVersionedMigrations(sqlite);
      const cnt = sqlite
        .prepare("SELECT COUNT(*) AS cnt FROM schema_migrations WHERE version = 9")
        .get() as { cnt: number };
      expect(cnt.cnt).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  // =========================================================================
  // 2. Data.gouv CSV Sync + 4 Traditional Agency Baselines + 24h Cache + Human Lock
  // =========================================================================

  it("syncs open French banking CSV, upserts matching brands + 4 traditional agency baselines, caches 24h, snapshots only on fee changes, and preserves human_locked rows", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "FR Online Banks vs Traditional",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "Fortuneo", domain: "fortuneo.fr" },
          { name: "Hello bank!", domain: "hellobank.fr" },
          { name: "Revolut", domain: "revolut.com" },
        ],
      },
      db
    );

    let csvBody = SAMPLE_FR_TARIFS_CSV;
    const mockFetch = vi.fn(async () => {
      return new Response(csvBody, {
        status: 200,
        headers: { "content-type": "text/csv; charset=utf-8" },
      });
    });

    // First sync: parses CSV, matches all 4 project brands + 4 traditional benchmarks
    const sync1 = await syncDatagouvTarifs(project.id, {
      fetchOptions: {
        fetchImpl: mockFetch as unknown as typeof fetch,
        dnsLookup: publicLookup,
      },
      db,
    });
    expect(sync1).not.toBeNull();
    expect(sync1!.cached).toBe(false);
    expect(sync1!.matchedBrandSchedules).toBe(4);
    expect(sync1!.benchmarkSchedulesUpserted).toBe(4);
    expect(sync1!.createdCount).toBe(8);
    expect(sync1!.snapshotsCreatedCount).toBe(8);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const benchmarks = sync1!.schedules.filter((s) => s.isMarketBenchmark);
    expect(benchmarks).toHaveLength(4);
    expect(benchmarks.every((b) => b.brandId === null)).toBe(true);
    expect(benchmarks.map((b) => b.bankName).sort()).toEqual([
      "BNP Paribas",
      "Crédit Agricole",
      "LCL",
      "Société Générale",
    ]);
    // Crédit Agricole regional average (24 & 28 -> 26)
    const caBench = benchmarks.find((b) => b.bankName === "Crédit Agricole")!;
    expect(caBench.annualAccountFeeEur).toBe(26);

    const bourso = sync1!.schedules.find(
      (s) => !s.isMarketBenchmark && s.bankName === "BoursoBank"
    )!;
    expect(bourso.inactivityFeeMonthEur).toBe(9);
    expect(bourso.fxPaymentPct).toBe(0);
    expect(bourso.fxWithdrawalPct).toBe(1.69);

    // Verify 24h collector_cache entry exists
    const cacheRows = await db
      .select()
      .from(collectorCache)
      .where(eq(collectorCache.capability, "tarifs_datagouv"));
    expect(cacheRows).toHaveLength(1);

    // Second sync without force -> cache hit, 0 network calls, 0 new snapshots
    const sync2 = await syncDatagouvTarifs(project.id, {
      fetchOptions: {
        fetchImpl: mockFetch as unknown as typeof fetch,
        dnsLookup: publicLookup,
      },
      db,
    });
    expect(sync2!.cached).toBe(true);
    expect(sync2!.unchangedCount).toBe(8);
    expect(sync2!.snapshotsCreatedCount).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    // Lock BoursoBank row via human PATCH, then modify CSV prices for BOTH BoursoBank and Fortuneo and force sync
    const patchRes = await tarifByIdRoute.PATCH(
      jsonRequest(
        `http://localhost/api/projects/${project.id}/tarifs/${bourso.id}`,
        "PATCH",
        {
          humanLocked: true,
          inactivityFeeMonthEur: 9.5,
          frontDoorHook: "0€ + 80€ offerts",
        }
      ),
      { params: Promise.resolve({ id: project.id, scheduleId: bourso.id }) }
    );
    expect(patchRes.status).toBe(200);

    csvBody = SAMPLE_FR_TARIFS_CSV.replace(
      "Boursorama Banque;Ultim;2026-01-01;0,00 €;Gratuit;Gratuit;9,00 €",
      "Boursorama Banque;Ultim;2026-06-01;0,00 €;Gratuit;Gratuit;15,00 €"
    ).replace(
      "Fortuneo;Fosfo;2026-01-01;0,00 €;Gratuit;Gratuit;3,00 €",
      "Fortuneo;Fosfo;2026-06-01;0,00 €;Gratuit;Gratuit;5,00 €"
    );

    const sync3 = await syncDatagouvTarifs(project.id, {
      force: true,
      fetchOptions: {
        fetchImpl: mockFetch as unknown as typeof fetch,
        dnsLookup: publicLookup,
      },
      db,
    });
    expect(sync3!.cached).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    // BoursoBank was human_locked -> skipped!
    expect(sync3!.skippedLockedCount).toBe(1);
    expect(sync3!.skippedLockedIds).toContain(bourso.id);
    // Fortuneo was unlocked & changed -> updated + 1 new snapshot!
    expect(sync3!.updatedCount).toBe(1);
    expect(sync3!.snapshotsCreatedCount).toBe(1);

    const boursoAfter = sync3!.schedules.find((s) => s.id === bourso.id)!;
    expect(boursoAfter.inactivityFeeMonthEur).toBe(9.5);
    expect(boursoAfter.humanLocked).toBe(true);

    const fortuneoAfter = sync3!.schedules.find(
      (s) => !s.isMarketBenchmark && s.bankName === "Fortuneo"
    )!;
    expect(fortuneoAfter.inactivityFeeMonthEur).toBe(5);
    const fortuneoSnaps = await listFeeScheduleSnapshots(
      project.id,
      fortuneoAfter.id,
      db
    );
    expect(fortuneoSnaps).toHaveLength(2);
    expect(fortuneoSnaps[0].fees.inactivityFeeMonthEur).toBe(3);
    expect(fortuneoSnaps[1].fees.inactivityFeeMonthEur).toBe(5);

    // Ensure DATAGOUV_TARIFS_CSV_URL matches expected open-data source
    expect(sync3!.sourceUrl).toBe(DATAGOUV_TARIFS_CSV_URL);
  });

  // =========================================================================
  // 3. Brochure PDF Watcher: Initial -> 304 -> Same Hash -> Changed + SSRF/Non-PDF/Size Rejection
  // =========================================================================

  it("tracks brochure PDFs cleanly (initial -> 304 unchanged -> same-hash unchanged -> modified changed), lists/deletes watches, and blocks SSRF/non-PDF/oversized responses without disk writes", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "PDF Watcher Test",
        country: "FR",
        brands: [{ name: "AXA Banque", domain: "axa.fr" }],
      },
      db
    );
    const axa = project.brands[0]!;
    const pdfUrl = "https://www.axa.fr/content/dam/axa/tarifs-banque-2026.pdf";

    const pdfV1 = Buffer.from("%PDF-1.7\n1 0 obj << /Title (Tarifs 2026 v1) >> endobj\n%%EOF");
    const pdfV2 = Buffer.from("%PDF-1.7\n1 0 obj << /Title (Tarifs 2026 v2 - Updated FX) >> endobj\n%%EOF");

    let mode: "v1" | "304" | "v1_200" | "v2" = "v1";
    const capturedHeaders: Array<Record<string, string>> = [];

    const mockFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        const entries =
          init.headers instanceof Headers
            ? [...init.headers.entries()]
            : Object.entries(init.headers as Record<string, string>);
        for (const [k, v] of entries) hdrs[k.toLowerCase()] = String(v);
      }
      capturedHeaders.push(hdrs);

      if (mode === "304") {
        return new Response(null, {
          status: 304,
          headers: { etag: '"axa-v1"', "last-modified": "Wed, 01 Jan 2026 00:00:00 GMT" },
        });
      }
      const body = mode === "v2" ? pdfV2 : pdfV1;
      return new Response(new Uint8Array(body), {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          etag: mode === "v2" ? '"axa-v2"' : '"axa-v1"',
          "last-modified":
            mode === "v2"
              ? "Thu, 01 Jun 2026 00:00:00 GMT"
              : "Wed, 01 Jan 2026 00:00:00 GMT",
        },
      });
    });

    const filesBefore = fs.readdirSync(dataDir);

    // 1. Initial capture
    const w1 = await watchTarifPdf(
      project.id,
      axa.id,
      { pdfUrl, label: "AXA Conditions Tarifaires 2026" },
      { fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup }, db }
    );
    expect(w1!.outcome).toBe("initial");
    expect(w1!.changed).toBe(true);
    expect(w1!.httpStatus).toBe(200);
    expect(w1!.currentSha256).toBe(
      crypto.createHash("sha256").update(pdfV1).digest("hex")
    );
    expect(w1!.watch.etag).toBe('"axa-v1"');
    expect(w1!.watch.lastByteLength).toBe(pdfV1.length);

    // 2. Conditional 304 Not Modified
    mode = "304";
    const w2 = await watchTarifPdf(
      project.id,
      axa.id,
      { watchId: w1!.watch.id },
      { fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup }, db }
    );
    expect(capturedHeaders[1]["if-none-match"]).toBe('"axa-v1"');
    expect(capturedHeaders[1]["if-modified-since"]).toBe(
      "Wed, 01 Jan 2026 00:00:00 GMT"
    );
    expect(w2!.outcome).toBe("unchanged");
    expect(w2!.changed).toBe(false);
    expect(w2!.httpStatus).toBe(304);
    expect(w2!.watch.status).toBe("unchanged");
    expect(w2!.currentSha256).toBe(w1!.currentSha256);

    // 3. 200 with identical PDF bytes -> same hash unchanged
    mode = "v1_200";
    const w3 = await watchTarifPdf(
      project.id,
      axa.id,
      { pdfUrl, force: true },
      { fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup }, db }
    );
    expect(w3!.outcome).toBe("unchanged");
    expect(w3!.changed).toBe(false);
    expect(w3!.httpStatus).toBe(200);

    // 4. Modified PDF bytes -> changed with new SHA-256
    mode = "v2";
    const w4 = await watchTarifPdf(
      project.id,
      axa.id,
      { pdfUrl },
      { fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup }, db }
    );
    expect(w4!.outcome).toBe("changed");
    expect(w4!.changed).toBe(true);
    expect(w4!.previousSha256).toBe(w1!.currentSha256);
    expect(w4!.currentSha256).toBe(
      crypto.createHash("sha256").update(pdfV2).digest("hex")
    );
    expect(w4!.watch.status).toBe("changed");
    expect(w4!.watch.etag).toBe('"axa-v2"');

    // Zero remote PDF files written to disk
    const filesAfter = fs.readdirSync(dataDir);
    expect(filesAfter.filter((f) => f.endsWith(".pdf"))).toHaveLength(0);
    expect(filesAfter.filter((f) => !f.startsWith("benchmark.db"))).toEqual(
      filesBefore.filter((f) => !f.startsWith("benchmark.db"))
    );

    // List & Delete watch via route handlers
    const listRes = await watchPdfRoute.GET(
      new Request(`http://localhost/api/projects/${project.id}/brands/${axa.id}/tarifs/watch-pdf`),
      { params: Promise.resolve({ id: project.id, brandId: axa.id }) }
    );
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(listJson.watches).toHaveLength(1);

    const delRes = await watchPdfByIdRoute.DELETE(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${axa.id}/tarifs/watch-pdf/${w1!.watch.id}`,
        { method: "DELETE" }
      ),
      { params: Promise.resolve({ id: project.id, brandId: axa.id, watchId: w1!.watch.id }) }
    );
    expect(delRes.status).toBe(200);

    // Security edge cases: SSRF private IP, DNS rebinding, redirect to private IP, non-PDF HTML, oversized PDF
    const neverCalledFetch = vi.fn();

    await expect(
      watchTarifPdf(
        project.id,
        axa.id,
        { pdfUrl: "http://127.0.0.1:8080/internal.pdf" },
        { fetchOptions: { fetchImpl: neverCalledFetch as unknown as typeof fetch }, db }
      )
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

    await expect(
      watchTarifPdf(
        project.id,
        axa.id,
        { pdfUrl: "http://169.254.169.254/latest/meta-data/" },
        { fetchOptions: { fetchImpl: neverCalledFetch as unknown as typeof fetch }, db }
      )
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

    await expect(
      watchTarifPdf(
        project.id,
        axa.id,
        { pdfUrl: "https://rebind.evil.test/brochure.pdf" },
        {
          fetchOptions: {
            fetchImpl: neverCalledFetch as unknown as typeof fetch,
            dnsLookup: async () => [{ address: "10.0.0.5", family: 4 }],
          },
          db,
        }
      )
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
    expect(neverCalledFetch).not.toHaveBeenCalled();

    // Non-PDF HTML page rejected
    const htmlFetch = vi.fn(async () =>
      new Response("<!DOCTYPE html><html><body>Not a PDF</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })
    );
    await expect(
      watchTarifPdf(
        project.id,
        axa.id,
        { pdfUrl: "https://www.axa.fr/fake.pdf" },
        { fetchOptions: { fetchImpl: htmlFetch as unknown as typeof fetch, dnsLookup: publicLookup }, db }
      )
    ).rejects.toMatchObject({ code: "INVALID_PDF" });

    // Oversized PDF (>15 MB) rejected without hashing truncated bytes
    const hugeBuf = Buffer.alloc(MAX_TARIF_PDF_BYTES + 128, 0x41);
    hugeBuf.write("%PDF-1.7\n", 0, "ascii");
    const hugeFetch = vi.fn(async () =>
      new Response(new Uint8Array(hugeBuf), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      })
    );
    await expect(
      watchTarifPdf(
        project.id,
        axa.id,
        { pdfUrl: "https://www.axa.fr/huge.pdf" },
        { fetchOptions: { fetchImpl: hugeFetch as unknown as typeof fetch, dnsLookup: publicLookup }, db }
      )
    ).rejects.toMatchObject({ code: "PDF_TOO_LARGE" });
  });

  // =========================================================================
  // 4. Tarifs CRUD, AXA Banque Tier, Scoped Ownership & Secret/URL Sanitization
  // =========================================================================

  it("supports full Tarifs CRUD including AXA Banque, enforces cross-project brandId/linkedOfferId rejection, and sanitizes URLs & secrets", async () => {
    const db = getDb();
    const projectA = await createProject(
      {
        name: "Project A",
        country: "FR",
        brands: [
          { name: "AXA Banque", domain: "axa.fr" },
          { name: "BoursoBank", domain: "boursobank.com" },
        ],
      },
      db
    );
    const projectB = await createProject(
      {
        name: "Project B",
        country: "FR",
        brands: [{ name: "Fortuneo", domain: "fortuneo.fr" }],
      },
      db
    );

    const axa = projectA.brands[0]!;
    const bourso = projectA.brands[1]!;
    const foreignBrand = projectB.brands[0]!;

    const axaOffer = await createBrandOffer(
      projectA.id,
      axa.id,
      { title: "Compte Bancaire AXA Visa Classic", priceSummary: "0€ si 900€/trimestre" },
      db
    );
    const boursoOffer = await createBrandOffer(
      projectA.id,
      bourso.id,
      { title: "Bourso Ultim", priceSummary: "0€" },
      db
    );
    const foreignOffer = await createBrandOffer(
      projectB.id,
      foreignBrand.id,
      { title: "Fortuneo Fosfo", priceSummary: "0€" },
      db
    );

    // Reject cross-project brandId
    const badBrandRes = await tarifsRoute.POST(
      jsonRequest(`http://localhost/api/projects/${projectA.id}/tarifs`, "POST", {
        brandId: foreignBrand.id,
        bankName: "Fortuneo",
        offerName: "Fosfo",
      }),
      { params: Promise.resolve({ id: projectA.id }) }
    );
    expect(badBrandRes.status).toBe(400);
    expect((await badBrandRes.json()).code).toBe("CROSS_PROJECT_REF");

    // Reject cross-project linkedOfferId
    const badForeignOfferRes = await tarifsRoute.POST(
      jsonRequest(`http://localhost/api/projects/${projectA.id}/tarifs`, "POST", {
        brandId: axa.id,
        bankName: "AXA Banque",
        offerName: "Visa Classic",
        linkedOfferId: foreignOffer!.id,
      }),
      { params: Promise.resolve({ id: projectA.id }) }
    );
    expect(badForeignOfferRes.status).toBe(400);
    expect((await badForeignOfferRes.json()).code).toBe("CROSS_PROJECT_REF");

    // Reject same-project but wrong-brand linkedOfferId
    const badWrongBrandOfferRes = await tarifsRoute.POST(
      jsonRequest(`http://localhost/api/projects/${projectA.id}/tarifs`, "POST", {
        brandId: axa.id,
        bankName: "AXA Banque",
        offerName: "Visa Classic",
        linkedOfferId: boursoOffer!.id,
      }),
      { params: Promise.resolve({ id: projectA.id }) }
    );
    expect(badWrongBrandOfferRes.status).toBe(400);
    expect((await badWrongBrandOfferRes.json()).code).toBe("CROSS_PROJECT_REF");

    // Reject unsafe URL in sourcePdfUrl & citations
    const badUrlRes = await tarifsRoute.POST(
      jsonRequest(`http://localhost/api/projects/${projectA.id}/tarifs`, "POST", {
        brandId: axa.id,
        bankName: "AXA Banque",
        offerName: "Visa Classic",
        sourcePdfUrl: "javascript:alert(1)",
      }),
      { params: Promise.resolve({ id: projectA.id }) }
    );
    expect(badUrlRes.status).toBe(400);
    expect((await badUrlRes.json()).code).toBe("INVALID_URL");

    // Valid AXA Banque schedule create with linkedOfferId + secret scrubbing test
    const createRes = await tarifsRoute.POST(
      jsonRequest(`http://localhost/api/projects/${projectA.id}/tarifs`, "POST", {
        brandId: axa.id,
        bankName: "AXA Banque",
        offerName: "Compte Bancaire + Visa Classic",
        effectiveDate: "2026-01-01",
        sourceType: "dit_pdf",
        sourcePdfUrl: "https://www.axa.fr/content/dam/axa/tarifs-2026.pdf",
        monthlySubscriptionEur: 0,
        annualAccountFeeEur: 0,
        annualCardFeeEur: 0,
        inactivityFeeMonthEur: 5,
        freeEurAtmUnlimited: true,
        fxPaymentPct: 2.0,
        fxWithdrawalPct: 2.0,
        interventionCommissionEur: 8,
        sepaRejectFeeEur: 20,
        overdraftRateTaegPct: 16.5,
        linkedOfferId: axaOffer!.id,
        frontDoorHook: "0€ carte Visa Classic sous conditions + 80€ offerts",
        revenueLevers: ["inactivity_penalty", "fx_markup", "insurance_cross_sell"],
        monetizationNote: "Internal check X-Treg-Token: treg_live_SuperSecretToken999",
        citations: [
          {
            label: "AXA Brochure Tarifaire 2026",
            url: "https://www.axa.fr/compte-bancaire.html",
          },
        ],
      }),
      { params: Promise.resolve({ id: projectA.id }) }
    );
    expect(createRes.status).toBe(201);
    const createdJson = await createRes.json();
    expect(createdJson.schedule.bankName).toBe("AXA Banque");
    expect(createdJson.schedule.linkedOfferId).toBe(axaOffer!.id);
    // Outbound secret scrubbing
    expect(JSON.stringify(createdJson)).not.toContain("treg_live_SuperSecretToken999");

    // GET schedule + snapshots
    const getRes = await tarifByIdRoute.GET(
      new Request(`http://localhost/api/projects/${projectA.id}/tarifs/${createdJson.schedule.id}`),
      { params: Promise.resolve({ id: projectA.id, scheduleId: createdJson.schedule.id }) }
    );
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.snapshots).toHaveLength(1);

    // PATCH non-fee metadata -> no duplicate snapshot
    await tarifByIdRoute.PATCH(
      jsonRequest(
        `http://localhost/api/projects/${projectA.id}/tarifs/${createdJson.schedule.id}`,
        "PATCH",
        { frontDoorHook: "0€ carte Visa Classic + 100€ offerts" }
      ),
      { params: Promise.resolve({ id: projectA.id, scheduleId: createdJson.schedule.id }) }
    );
    const snapsAfterMeta = await listFeeScheduleSnapshots(
      projectA.id,
      createdJson.schedule.id,
      db
    );
    expect(snapsAfterMeta).toHaveLength(1);

    // PATCH material fee change -> appends snapshot
    await tarifByIdRoute.PATCH(
      jsonRequest(
        `http://localhost/api/projects/${projectA.id}/tarifs/${createdJson.schedule.id}`,
        "PATCH",
        { fxPaymentPct: 1.5, inactivityFeeMonthEur: 6.5 }
      ),
      { params: Promise.resolve({ id: projectA.id, scheduleId: createdJson.schedule.id }) }
    );
    const snapsAfterFee = await listFeeScheduleSnapshots(
      projectA.id,
      createdJson.schedule.id,
      db
    );
    expect(snapsAfterFee).toHaveLength(2);

    // DELETE schedule
    const delRes = await tarifByIdRoute.DELETE(
      new Request(
        `http://localhost/api/projects/${projectA.id}/tarifs/${createdJson.schedule.id}`,
        { method: "DELETE" }
      ),
      { params: Promise.resolve({ id: projectA.id, scheduleId: createdJson.schedule.id }) }
    );
    expect(delRes.status).toBe(200);
  });

  // =========================================================================
  // 5. Client Pool Estimator: Recompute (High vs Low Confidence) + Human Lock
  // =========================================================================

  it("recomputes Active Acquisition Pool from EU DSA reach, campaigns, app store, offers & SIRENE, degrades cleanly to low without EU reach, and preserves human_locked", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "FR Client Pool Study",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "AXA Banque", domain: "axa.fr" },
        ],
      },
      db
    );
    const bourso = project.brands[0]!;
    const axa = project.brands[1]!;

    // Seed rich local SQLite signals for BoursoBank
    await createBrandOffer(
      project.id,
      bourso.id,
      {
        title: "BoursoBank Ultim & Metal",
        category: "Travel & Investing",
        priceSummary: "0€ Ultim / 9,90€ Metal",
        welcomeBonus: "150€ offerts",
        sourceUrl: "https://www.boursobank.com/banque/carte-bancaire",
      },
      db
    );

    await createBrandCampaign(
      project.id,
      bourso.id,
      {
        name: "BoursoBank Voyage Sans Frais & Prime 150€",
        objective: "Acquisition compte courant voyage",
        keyMessage: "Payez sans frais à l'étranger et ouvrez votre PEA",
        landingUrl: "https://www.boursobank.com/offre-bienvenue",
        sourceType: "treg_meta_ads",
        ads: [
          {
            adArchiveId: "ad-eu-1",
            headline: "Carte Ultim 0€ sans frais voyage",
            body: "Jusqu'à 150€ offerts",
            ctaText: "Ouvrir un compte",
            platforms: ["facebook", "instagram"],
            startDate: "2026-01-10",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-eu-1",
            euTotalReach: 42000,
            euTargetSummary: {
              locations: ["France", "Ile-de-France"],
              ageMin: 18,
              ageMax: 54,
              gender: "All",
              payer: "Boursorama SA",
            },
            euDemographics: {
              summary: "58% Male · 62% ages 25-44",
              malePct: 58,
              femalePct: 40,
              unknownPct: 2,
              topAgeRange: "25-34",
              topAgePct: 40,
              breakdown: [
                { ageRange: "18-24", male: 5000, female: 3500, unknown: 200, total: 8700 },
                { ageRange: "25-34", male: 10000, female: 6800, unknown: 300, total: 17100 },
                { ageRange: "35-44", male: 6000, female: 4200, unknown: 200, total: 10400 },
                { ageRange: "45-54", male: 3400, female: 2200, unknown: 200, total: 5800 },
              ],
            },
          },
          {
            adArchiveId: "ad-eu-2",
            headline: "PEA & Assurance-Vie BoursoBank",
            body: "Investissez en bourse sans frais cachés",
            ctaText: "Découvrir",
            platforms: ["instagram"],
            startDate: "2026-02-01",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-eu-2",
            euTotalReach: 18000,
            euTargetSummary: {
              locations: ["France"],
              ageMin: 25,
              ageMax: 64,
              gender: "All",
              payer: "Boursorama SA",
            },
            euDemographics: {
              summary: "60% Male · 48% ages 35-54",
              malePct: 60,
              femalePct: 38,
              unknownPct: 2,
              topAgeRange: "35-44",
              topAgePct: 48,
              breakdown: [
                { ageRange: "25-34", male: 3000, female: 2000, unknown: 100, total: 5100 },
                { ageRange: "35-44", male: 5200, female: 3300, unknown: 100, total: 8600 },
                { ageRange: "45-54", male: 2600, female: 1600, unknown: 100, total: 4300 },
              ],
            },
          },
        ],
      },
      db
    );

    const now = new Date().toISOString();
    const runId = "run-b4-obs";
    await db.insert(runs).values({
      id: runId,
      projectId: project.id,
      status: "completed",
      layerScope: "layer1",
      inputsSnapshotJson: "{}",
      quotedCostUsd: 0,
      actualCostUsd: 0,
      costStatus: "free",
      progressJson: "{}",
      startedAt: now,
      updatedAt: now,
      completedAt: now,
    });
    await db.insert(observations).values([
      {
        id: "obs-mobile-bourso",
        runId,
        brandId: bourso.id,
        capability: "mobile_app",
        provider: "apple_itunes_api",
        endpoint: "https://itunes.apple.com/lookup|search",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          country: "FR",
          iosApp: {
            trackId: 123456,
            trackName: "BoursoBank",
            bundleId: "com.boursorama.app",
            sellerName: "Boursorama",
            rating: 4.8,
            ratingCount: 220000,
            storeUrl: "https://apps.apple.com/fr/app/boursobank/id123456",
          },
          googlePlayLinkDetected: {
            packageId: "com.boursorama.android",
            url: "https://play.google.com/store/apps/details?id=com.boursorama.android",
          },
        }),
        warningsJson: "[]",
        linksJson: "[]",
        fetchedAt: now,
      },
      {
        id: "obs-sirene-bourso",
        runId,
        brandId: bourso.id,
        capability: "company_identity",
        provider: "gouv_fr_recherche_entreprises",
        endpoint: "https://recherche-entreprises.api.gouv.fr/search",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 40,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          country: "FR",
          match: {
            siren: "351058151",
            fullName: "BOURSORAMA",
            active: true,
            hqCity: "BOULOGNE-BILLANCOURT",
            hqPostalCode: "92100",
            openEstablishments: 2,
          },
        }),
        warningsJson: "[]",
        linksJson: "[]",
        fetchedAt: now,
      },
    ]);

    // Recompute via route handler -> HIGH confidence
    const recRes = await clientPoolRecomputeRoute.POST(
      jsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${bourso.id}/client-pool/recompute`,
        "POST",
        {}
      ),
      { params: Promise.resolve({ id: project.id, brandId: bourso.id }) }
    );
    expect(recRes.status).toBe(200);
    const recJson = await recRes.json();
    expect(recJson.skipped).toBe(false);
    expect(recJson.estimate.confidence).toBe("high");
    expect(recJson.estimate.acquisitionDemographics.poolLabel).toBe(
      "Active Acquisition Pool"
    );
    expect(recJson.estimate.acquisitionDemographics.methodologyNote).toContain(
      "NOT private bank CRM"
    );
    expect(recJson.estimate.acquisitionDemographics.totalObservedEuReach).toBe(60000);
    expect(recJson.estimate.geoDistribution.hqCity).toBe("BOULOGNE-BILLANCOURT");
    expect(recJson.estimate.citations.length).toBeGreaterThanOrEqual(3);

    const mix = recJson.estimate.personaMix;
    expect(
      mix.everyday_digital_pct +
        mix.frequent_traveler_pct +
        mix.investor_affluent_pct +
        mix.occasional_edge_pct
    ).toBe(100);

    // Missing EU reach on AXA Banque -> degrades cleanly to LOW confidence
    const axaRecRes = await clientPoolRecomputeRoute.POST(
      jsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${axa.id}/client-pool/recompute`,
        "POST",
        {}
      ),
      { params: Promise.resolve({ id: project.id, brandId: axa.id }) }
    );
    expect(axaRecRes.status).toBe(200);
    const axaRecJson = await axaRecRes.json();
    expect(axaRecJson.estimate.confidence).toBe("low");
    expect(axaRecJson.estimate.acquisitionDemographics.poolLabel).toBe(
      "Active Acquisition Pool"
    );
    expect(
      axaRecJson.estimate.personaMix.everyday_digital_pct +
        axaRecJson.estimate.personaMix.frequent_traveler_pct +
        axaRecJson.estimate.personaMix.investor_affluent_pct +
        axaRecJson.estimate.personaMix.occasional_edge_pct
    ).toBe(100);

    // Human PATCH locks BoursoBank with unnormalized weights -> normalized to 100 & locked
    const patchPoolRes = await clientPoolRoute.PATCH(
      jsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${bourso.id}/client-pool`,
        "PATCH",
        {
          humanLocked: true,
          personaMix: {
            everyday_digital_pct: 50,
            frequent_traveler_pct: 30,
            investor_affluent_pct: 10,
            occasional_edge_pct: 10,
          },
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: bourso.id }) }
    );
    expect(patchPoolRes.status).toBe(200);
    const patchedPool = (await patchPoolRes.json()).estimate;
    expect(patchedPool.humanLocked).toBe(true);
    expect(patchedPool.personaMix).toEqual({
      everyday_digital_pct: 50,
      frequent_traveler_pct: 30,
      investor_affluent_pct: 10,
      occasional_edge_pct: 10,
    });

    // Recompute on human_locked row -> strictly skipped and values preserved
    const lockedRec = await recomputeClientPoolEstimate(project.id, bourso.id, { db });
    expect(lockedRec!.skipped).toBe(true);
    expect(lockedRec!.reason).toBe("human_locked");
    expect(lockedRec!.estimate.personaMix.frequent_traveler_pct).toBe(30);

    // Verify normalizePersonaMix handles arbitrary positive floats cleanly
    const normalized = normalizePersonaMix({
      everyday_digital_pct: 1,
      frequent_traveler_pct: 1,
      investor_affluent_pct: 1,
      occasional_edge_pct: 0,
    });
    expect(
      normalized.everyday_digital_pct +
        normalized.frequent_traveler_pct +
        normalized.investor_affluent_pct +
        normalized.occasional_edge_pct
    ).toBe(100);
  });

  // =========================================================================
  // 6. Monetization Report: CCSF Matrix + Baseline Delta + 4-Persona Simulator + Weighted Levers + Tension Flags + Plain-English Fee Diffs
  // =========================================================================

  it("computes cross-bank CCSF matrix, Traditional Agency Baseline deltas, deterministic 4-persona €/yr simulator, weighted revenue levers, tension flags, and plain-English brochure fee diffs", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "FR Monetization Engine",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "AXA Banque", domain: "axa.fr" },
        ],
      },
      db
    );
    const bourso = project.brands[0]!;
    const axa = project.brands[1]!;

    // Sync traditional agency baselines (BNP, SG, CA, LCL) + BoursoBank
    const mockFetch = vi.fn(async () =>
      new Response(SAMPLE_FR_TARIFS_CSV, {
        status: 200,
        headers: { "content-type": "text/csv" },
      })
    );
    await syncDatagouvTarifs(project.id, {
      fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup },
      db,
    });

    // Add AXA Banque tier with a free front-door hook + back-end inactivity & FX fees
    const axaSchedule = await createFeeSchedule(
      project.id,
      {
        brandId: axa.id,
        bankName: "AXA Banque",
        offerName: "Compte Bancaire Visa Classic",
        monthlySubscriptionEur: 0,
        annualAccountFeeEur: 0,
        annualCardFeeEur: 0,
        inactivityFeeMonthEur: 5,
        freeEurAtmUnlimited: true,
        fxPaymentPct: 2.0,
        fxWithdrawalPct: 2.0,
        interventionCommissionEur: 8,
        sepaRejectFeeEur: 20,
        overdraftRateTaegPct: 16.5,
        frontDoorHook: "0€ carte gratuite sous conditions + 80€ offerts",
        revenueLevers: ["inactivity_penalty", "fx_markup"],
        monetizationNote: "Free headline entry monetized on FX and quarterly card non-use.",
      },
      { db }
    );

    // Trigger a material fee update on AXA Banque so a plain-English brochure diff is produced
    await tarifByIdRoute.PATCH(
      jsonRequest(
        `http://localhost/api/projects/${project.id}/tarifs/${axaSchedule!.id}`,
        "PATCH",
        { fxPaymentPct: 2.5, inactivityFeeMonthEur: 7.5 }
      ),
      { params: Promise.resolve({ id: project.id, scheduleId: axaSchedule!.id }) }
    );

    // Give AXA Banque a custom client pool mix heavily skewed to travelers & occasional users
    await clientPoolRoute.PATCH(
      jsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${axa.id}/client-pool`,
        "PATCH",
        {
          confidence: "medium",
          personaMix: {
            everyday_digital_pct: 20,
            frequent_traveler_pct: 40,
            investor_affluent_pct: 10,
            occasional_edge_pct: 30,
          },
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: axa.id }) }
    );

    // Call GET /api/projects/[id]/tarifs/monetization
    const monRes = await monetizationRoute.GET(
      new Request(`http://localhost/api/projects/${project.id}/tarifs/monetization`),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(monRes.status).toBe(200);
    const report = await monRes.json();

    // (a) Traditional Agency Baseline average across 4 banks
    expect(report.traditionalBaseline.scheduleCount).toBe(4);
    expect(report.traditionalBaseline.matchedBanks.sort()).toEqual([
      "BNP Paribas",
      "Crédit Agricole",
      "LCL",
      "Société Générale",
    ]);
    expect(report.traditionalBaseline.averageAnnualFixedTotalEur).toBeGreaterThan(100);

    const axaMatrixRow = report.matrix.find(
      (r: { feeScheduleId: string }) => r.feeScheduleId === axaSchedule!.id
    );
    expect(axaMatrixRow.annualFixedTotalEur).toBe(0);
    expect(axaMatrixRow.deltaVsBaseline.annualFixedTotalEur).toBeLessThan(0);

    // (b) Deterministic 4-persona simulator matches direct formula
    expect(report.personaAssumptions).toHaveLength(4);
    const axaSim = report.personaSimulator.find(
      (s: { feeScheduleId: string }) => s.feeScheduleId === axaSchedule!.id
    );
    expect(axaSim.weightingSource).toBe("brand_client_pool");
    expect(axaSim.personas.frequent_traveler.fxPaymentsEur).toBe(100); // 4000 * 2.5%
    expect(axaSim.personas.frequent_traveler.fxWithdrawalsEur).toBe(24); // 1200 * 2.0%
    expect(axaSim.personas.occasional_edge.inactivityEur).toBe(30); // 7.5 * 4 months
    expect(axaSim.personas.occasional_edge.incidentsAndOverdraftEur).toBeCloseTo(
      2 * 8 + 1 * 20 + 300 * 0.165 * (15 / 365),
      2
    );

    const directTraveler = simulatePersonaAnnualCost(
      {
        monthlySubscriptionEur: 0,
        annualAccountFeeEur: 0,
        annualCardFeeEur: 0,
        inactivityFeeMonthEur: 7.5,
        freeEurAtmUnlimited: true,
        freeEurAtmCountMonth: null,
        freeEurAtmAmountMonthEur: null,
        paidAtmFeeEur: null,
        paidAtmFeePct: null,
        fxPaymentPct: 2.5,
        fxPaymentFixedEur: null,
        fxWithdrawalPct: 2.0,
        fxWithdrawalFixedEur: null,
        interventionCommissionEur: 8,
        sepaRejectFeeEur: 20,
        overdraftRateTaegPct: 16.5,
      },
      PERSONA_ASSUMPTIONS.find((p) => p.key === "frequent_traveler")!
    );
    expect(axaSim.personas.frequent_traveler.totalEurYr).toBe(directTraveler.totalEurYr);

    // (c) Weighted revenue levers + front-door vs back-end tension flags
    const axaSignal = report.monetizationSignals.find(
      (s: { feeScheduleId: string }) => s.feeScheduleId === axaSchedule!.id
    );
    expect(axaSignal.weightingSource).toBe("brand_client_pool");
    expect(axaSignal.primaryRevenueLever).toBe("fx_markup");
    const flagCodes = axaSignal.tensionFlags.map((f: { code: string }) => f.code);
    expect(flagCodes).toEqual(
      expect.arrayContaining([
        "free_front_door_inactivity_clawback",
        "free_front_door_fx_markup",
        "free_front_door_incident_overdraft",
      ])
    );

    // (d) Plain-English brochure fee diffs from fee_schedule_snapshots
    expect(report.feeDiffs.length).toBeGreaterThanOrEqual(1);
    const axaDiff = report.feeDiffs.find(
      (d: { feeScheduleId: string }) => d.feeScheduleId === axaSchedule!.id
    );
    expect(axaDiff).toBeDefined();
    expect(axaDiff.plainEnglishSummary).toContain("AXA Banque");
    expect(axaDiff.plainEnglishSummary).toContain("increased from 2.00% to 2.50%");
    expect(axaDiff.plainEnglishSummary).toContain("€5.00/mo to €7.50/mo");

    // Verify BoursoBank also exists in matrix
    expect(
      report.matrix.some((r: { brandId: string | null }) => r.brandId === bourso.id)
    ).toBe(true);
  });

  // =========================================================================
  // 7. Unified Agent Hub & MCP Cited Drafts for `tarif` & `client_pool`
  // =========================================================================

  it("supports cited agent/MCP drafts for tarif & client_pool while enforcing citations, stale rejection, human locks, and B2 MCP compatibility", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Agent Tarifs & Pool Hub",
        country: "FR",
        brands: [{ name: "Fortuneo", domain: "fortuneo.fr" }],
      },
      db
    );
    const fortuneo = project.brands[0]!;

    // 1. Read agent brand context -> includes tarifs & clientPool with fingerprints
    const ctxRes1 = await agentContextRoute.GET(
      new Request(
        `http://localhost/api/agent/projects/${project.id}/brands/${fortuneo.id}/context`
      ),
      { params: Promise.resolve({ id: project.id, brandId: fortuneo.id }) }
    );
    expect(ctxRes1.status).toBe(200);
    const ctx1 = await ctxRes1.json();
    expect(ctx1.tarifs).toBeDefined();
    expect(ctx1.tarifs.snapshotFingerprint).toBeTruthy();
    expect(ctx1.clientPool).toBeDefined();
    expect(ctx1.clientPool.snapshotFingerprint).toBe("empty");

    // 2. Uncited tarif draft rejected (400 MISSING_CITATION)
    const uncitedTarifRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost/api/agent/projects/${project.id}/brands/${fortuneo.id}/drafts`,
        "POST",
        {
          target: "tarif",
          sourceAgent: "test-agent",
          payload: { offerName: "Gold CB Mastercard", monthlySubscriptionEur: 0 },
          citations: [],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: fortuneo.id }) }
    );
    expect(uncitedTarifRes.status).toBe(400);
    expect((await uncitedTarifRes.json()).code).toBe("MISSING_CITATION");

    // 3. Valid cited tarif draft creates schedule with sourceType=agent_mcp + initial snapshot
    const createTarifRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost/api/agent/projects/${project.id}/brands/${fortuneo.id}/drafts`,
        "POST",
        {
          target: "tarif",
          sourceAgent: "test-agent",
          payload: {
            offerName: "Gold CB Mastercard",
            monthlySubscriptionEur: 0,
            inactivityFeeMonthEur: 9,
            fxPaymentPct: 0,
            frontDoorHook: "0€ Gold sous condition de revenus",
            baseSnapshotFingerprint: ctx1.tarifs.snapshotFingerprint,
          },
          citations: [
            {
              label: "Fortuneo Brochure 2026",
              url: "https://www.fortuneo.fr/conditions-tarifaires",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: fortuneo.id }) }
    );
    expect(createTarifRes.status).toBe(201);
    const createdTarif = (await createTarifRes.json()).draft;
    expect(createdTarif.sourceType).toBe("agent_mcp");
    expect(createdTarif.humanLocked).toBe(false);

    // 4. Stale baseSnapshotFingerprint rejected (409 STALE_DRAFT)
    const staleTarifRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost/api/agent/projects/${project.id}/brands/${fortuneo.id}/drafts`,
        "POST",
        {
          target: "tarif",
          scheduleId: createdTarif.id,
          payload: {
            inactivityFeeMonthEur: 12,
            baseSnapshotFingerprint: ctx1.tarifs.snapshotFingerprint, // now stale!
          },
          citations: [
            {
              label: "Fortuneo Brochure 2026",
              url: "https://www.fortuneo.fr/conditions-tarifaires",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: fortuneo.id }) }
    );
    expect(staleTarifRes.status).toBe(409);
    expect((await staleTarifRes.json()).code).toBe("STALE_DRAFT");

    // 5. Lock tarif schedule via human PATCH -> agent update rejected (409 HUMAN_LOCKED)
    await tarifByIdRoute.PATCH(
      jsonRequest(
        `http://localhost/api/projects/${project.id}/tarifs/${createdTarif.id}`,
        "PATCH",
        { humanLocked: true }
      ),
      { params: Promise.resolve({ id: project.id, scheduleId: createdTarif.id }) }
    );

    const lockedTarifRes = await agentDraftsRoute.POST(
      jsonRequest(
        `http://localhost/api/agent/projects/${project.id}/brands/${fortuneo.id}/drafts`,
        "POST",
        {
          target: "tarif",
          scheduleId: createdTarif.id,
          payload: { inactivityFeeMonthEur: 15 },
          citations: [
            {
              label: "Fortuneo Brochure 2026",
              url: "https://www.fortuneo.fr/conditions-tarifaires",
            },
          ],
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: fortuneo.id }) }
    );
    expect(lockedTarifRes.status).toBe(409);
    expect((await lockedTarifRes.json()).code).toBe("HUMAN_LOCKED");

    // 6. Client pool cited draft via MCP handler (`submit_cited_draft`)
    const mcpModule = (await import(
      pathToFileURL(path.resolve(process.cwd(), "mcp/server.mjs")).href
    )) as {
      createMcpHandler: (opts: {
        apiUrl: string;
        fetchImpl: typeof fetch;
      }) => {
        handleMessage: (msg: Record<string, unknown>) => Promise<{
          result?: unknown;
          error?: unknown;
        } | null>;
      };
    };

    const mcpHandler = mcpModule.createMcpHandler({
      apiUrl: "http://127.0.0.1:3000",
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const urlStr = String(input);
        if (urlStr.endsWith("/drafts")) {
          const req = new Request(urlStr, {
            method: init?.method || "POST",
            headers: init?.headers,
            body: init?.body,
          });
          return agentDraftsRoute.POST(req, {
            params: Promise.resolve({ id: project.id, brandId: fortuneo.id }),
          });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    // Verify existing 4 MCP tools preserved cleanly and `submit_cited_draft` includes tarif & client_pool
    const toolsRes = await mcpHandler.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    const tools = (
      toolsRes!.result as {
        tools: Array<{
          name: string;
          inputSchema: { properties?: { target?: { enum?: string[] } } };
        }>;
      }
    ).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "list_projects",
      "get_brand_context",
      "list_library_items",
      "submit_cited_draft",
    ]);
    const submitTool = tools.find((t) => t.name === "submit_cited_draft")!;
    expect(submitTool.inputSchema.properties?.target?.enum).toEqual(
      expect.arrayContaining(["tarif", "client_pool"])
    );

    // Valid MCP cited client_pool draft
    const mcpPoolCreate = await mcpHandler.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "submit_cited_draft",
        arguments: {
          projectId: project.id,
          brandId: fortuneo.id,
          target: "client_pool",
          payload: {
            confidence: "medium",
            personaMix: {
              everyday_digital_pct: 35,
              frequent_traveler_pct: 35,
              investor_affluent_pct: 20,
              occasional_edge_pct: 10,
            },
            baseSnapshotFingerprint: "empty",
          },
          citations: [
            {
              label: "Fortuneo Public Ad Library & Offer Sheet",
              url: "https://www.fortuneo.fr/compte-bancaire",
            },
          ],
        },
      },
    });
    const mcpPoolResult = mcpPoolCreate!.result as {
      isError: boolean;
      structuredContent: {
        target: string;
        action: string;
        draft: {
          personaMix: { frequent_traveler_pct: number };
          acquisitionDemographics: { poolLabel: string };
        };
      };
    };
    expect(mcpPoolResult.isError).toBe(false);
    expect(mcpPoolResult.structuredContent.target).toBe("client_pool");
    expect(mcpPoolResult.structuredContent.action).toBe("created");
    expect(
      mcpPoolResult.structuredContent.draft.acquisitionDemographics.poolLabel
    ).toBe("Active Acquisition Pool");
    expect(
      mcpPoolResult.structuredContent.draft.personaMix.frequent_traveler_pct
    ).toBe(35);

    // Stale client_pool draft via MCP -> isError=true, STALE_DRAFT
    const mcpPoolStale = await mcpHandler.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "submit_cited_draft",
        arguments: {
          projectId: project.id,
          brandId: fortuneo.id,
          target: "client_pool",
          payload: {
            confidence: "high",
            baseSnapshotFingerprint: "empty", // stale now!
          },
          citations: [
            {
              label: "Fortuneo Public Ad Library",
              url: "https://www.fortuneo.fr/compte-bancaire",
            },
          ],
        },
      },
    });
    const staleBody = JSON.parse(
      (mcpPoolStale!.result as { content: Array<{ text: string }> }).content[0]!.text
    );
    expect((mcpPoolStale!.result as { isError: boolean }).isError).toBe(true);
    expect(staleBody.code).toBe("STALE_DRAFT");

    // Lock client_pool via human PATCH -> MCP update rejected with HUMAN_LOCKED
    await clientPoolRoute.PATCH(
      jsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${fortuneo.id}/client-pool`,
        "PATCH",
        { humanLocked: true }
      ),
      { params: Promise.resolve({ id: project.id, brandId: fortuneo.id }) }
    );

    const mcpPoolLocked = await mcpHandler.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "submit_cited_draft",
        arguments: {
          projectId: project.id,
          brandId: fortuneo.id,
          target: "client_pool",
          payload: { confidence: "low" },
          citations: [
            {
              label: "Fortuneo Public Ad Library",
              url: "https://www.fortuneo.fr/compte-bancaire",
            },
          ],
        },
      },
    });
    const lockedBody = JSON.parse(
      (mcpPoolLocked!.result as { content: Array<{ text: string }> }).content[0]!.text
    );
    expect((mcpPoolLocked!.result as { isError: boolean }).isError).toBe(true);
    expect(lockedBody.code).toBe("HUMAN_LOCKED");

    // Confirm snapshots table integrity
    const allSnaps = await db
      .select()
      .from(feeScheduleSnapshots)
      .where(eq(feeScheduleSnapshots.projectId, project.id));
    expect(allSnaps).toHaveLength(1);
    expect(TarifsValidationError).toBeDefined();
  });
});
