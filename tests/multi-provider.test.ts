import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initDatabase, type AppDb } from "@/db";
import { observations, runs } from "@/db/schema";
import {
  createProject,
  getProjectDetail,
  renderProjectMarkdownExport,
} from "@/lib/projects/service";

describe("Second-provider fixture merging into capability matrix", () => {
  let tmpDir: string;
  let db: AppDb;
  let closeSqlite: () => void;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-provider-test-"));
    const initialized = initDatabase(path.join(tmpDir, "benchmark.db"));
    db = initialized.db;
    closeSqlite = () => initialized.sqlite.close();
  });

  afterEach(() => {
    closeSqlite();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("merges a brand-new second provider into the exact same capability matrix and export with zero schema or UI changes", async () => {
    const created = await createProject(
      {
        name: "Multi-Provider Matrix Proof",
        country: "FR",
        brands: [
          { domain: "boursobank.com", name: "BoursoBank" },
          { domain: "fortuneo.fr", name: "Fortuneo" },
        ],
      },
      db
    );
    const [b1, b2] = created.brands;
    const runId = crypto.randomUUID();
    const now = new Date().toISOString();

    await db.insert(runs).values({
      id: runId,
      projectId: created.id,
      status: "completed",
      layerScope: "layer1",
      inputsSnapshotJson: JSON.stringify({
        projectId: created.id,
        projectName: "Multi-Provider Matrix Proof",
        country: "FR",
        capturedAt: now,
        brands: created.brands,
      }),
      quotedCostUsd: 0,
      actualCostUsd: 0,
      costStatus: "free",
      progressJson: "{}",
      startedAt: now,
      completedAt: now,
    });

    // Provider #1: Layer 1 EU DSA deep links on `paid_ads`
    await db.insert(observations).values({
      id: crypto.randomUUID(),
      runId,
      brandId: b1.id,
      capability: "paid_ads",
      provider: "eu_dsa_deep_links",
      endpoint: "EU DSA Deep Links",
      schemaVersion: "1.0.0",
      status: "link_only",
      latencyMs: 5,
      cached: false,
      costUsd: 0,
      evidenceJson: "{}",
      typedValueJson: JSON.stringify({ mode: "link_only", country: "FR" }),
      warningsJson: "[]",
      linksJson: JSON.stringify([{ label: "Meta Ad Library", url: "https://www.facebook.com/ads/library/" }]),
      errorJson: null,
      fetchedAt: now,
    });

    // Provider #2 (NEW fixture provider — never hardcoded in schema or UI!): `meta_graph_api_v21` on `paid_ads`
    await db.insert(observations).values({
      id: crypto.randomUUID(),
      runId,
      brandId: b1.id,
      capability: "paid_ads",
      provider: "meta_graph_api_v21",
      endpoint: "https://graph.facebook.com/v21.0/ads_archive",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 240,
      cached: false,
      costUsd: 0,
      evidenceJson: JSON.stringify({ sourceUrl: "https://graph.facebook.com/v21.0/ads_archive" }),
      typedValueJson: JSON.stringify({
        mode: "advertiser_snapshot",
        country: "FR",
        metaPageId: "12345",
        activeAdCount: 42,
        adsReturned: 42,
        truncated: false,
      }),
      warningsJson: "[]",
      linksJson: "[]",
      errorJson: null,
      fetchedAt: now,
    });

    // Provider #2 on `company_identity`: `pappers_fr_byok` alongside `gouv_fr_recherche_entreprises`
    await db.insert(observations).values([
      {
        id: crypto.randomUUID(),
        runId,
        brandId: b2.id,
        capability: "company_identity",
        provider: "gouv_fr_recherche_entreprises",
        endpoint: "https://recherche-entreprises.api.gouv.fr/search",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 180,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          country: "FR",
          match: { siren: "384288890", fullName: "ARKEA DIRECT BANK", nafCode: "64.19Z" },
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: now,
      },
      {
        id: crypto.randomUUID(),
        runId,
        brandId: b2.id,
        capability: "company_identity",
        provider: "pappers_fr_byok",
        endpoint: "https://api.pappers.fr/v2/entreprise",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 210,
        cached: false,
        costUsd: 0.02,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          country: "FR",
          match: {
            siren: "384288890",
            fullName: "ARKEA DIRECT BANK",
            nafCode: "64.19Z",
            latestRevenueEur: 280000000,
          },
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: now,
      },
    ]);

    const detail = await getProjectDetail(created.id, { db });
    expect(detail).not.toBeNull();

    // Both providers merged cleanly into `paid_ads` for BoursoBank, with higher-fidelity `ok` provider ordered first
    const paidAdsCell = detail!.matrix.cells["paid_ads"][b1.id];
    expect(paidAdsCell.providers).toEqual(["meta_graph_api_v21", "eu_dsa_deep_links"]);
    expect(paidAdsCell.primaryStatus).toBe("ok");
    expect(paidAdsCell.observations).toHaveLength(2);

    // Both providers merged cleanly into `company_identity` for Fortuneo
    const companyCell = detail!.matrix.cells["company_identity"][b2.id];
    expect(companyCell.providers).toContain("gouv_fr_recherche_entreprises");
    expect(companyCell.providers).toContain("pappers_fr_byok");
    expect(companyCell.totalCostUsd).toBe(0.02);

    // Markdown export also renders the new providers automatically
    const md = renderProjectMarkdownExport(detail!);
    expect(md).toContain("meta_graph_api_v21");
    expect(md).toContain("pappers_fr_byok");
  });
});
