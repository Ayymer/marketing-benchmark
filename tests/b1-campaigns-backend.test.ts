import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { closeDbForTests, getDb, initDatabase, type AppDb } from "@/db";
import {
  campaigns,
  collectorCache,
  observations,
  offerCampaigns,
  offers,
  projectBrands,
  runs,
} from "@/db/schema";
import {
  createProject,
  normalizeAdTopicFilter,
  updateBrandOverrides,
} from "@/lib/projects/service";
import {
  clusterAdsIntoCampaignDrafts,
  createBrandCampaign,
  filterAdsByTopicFilter,
  groupImportedAdsIntoCampaigns,
  isAdTrackerOrRedirectUrl,
  isCleanCampaignTitleCandidate,
  listBrandCampaigns,
  updateBrandCampaign,
  type CampaignAdCard,
} from "@/lib/workspace/campaigns-service";
import {
  DEFAULT_BATCH_ENRICH_LIMIT,
  enrichBrandCampaignsEuReachBatch,
  enrichCampaignEuReach,
  fetchAdEuDsaDetails,
  isCampaignEuReachEnriched,
  makeAdDetailsCacheKey,
  TREG_AD_DETAILS_FREE_ENDPOINT,
  TregFreeQuotaExceededError,
} from "@/lib/treg/ad-details";
import {
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";
import { SCRAPECREATORS_TREG_ENDPOINT } from "@/lib/treg/pricing";
import { PATCH as patchBrandRoute } from "@/app/api/projects/[id]/brands/[brandId]/route";
import { POST as postBatchEnrichRoute } from "@/app/api/projects/[id]/brands/[brandId]/campaigns/enrich-reach-batch/route";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

async function insertPaidAdsObservation(
  db: AppDb,
  projectId: string,
  brandId: string,
  sampleAds: CampaignAdCard[],
  runId = `run_${crypto.randomUUID()}`
) {
  const now = new Date().toISOString();
  await db.insert(runs).values({
    id: runId,
    projectId,
    status: "completed",
    layerScope: "layer2_treg",
    inputsSnapshotJson: "{}",
    quotedCostUsd: 0.00188,
    actualCostUsd: 0.00188,
    costStatus: "confirmed",
    progressJson: "{}",
    startedAt: now,
    completedAt: now,
  });
  await db.insert(observations).values({
    id: `obs_${crypto.randomUUID()}`,
    runId,
    brandId,
    capability: "paid_ads",
    provider: "treg_meta_ads",
    endpoint: SCRAPECREATORS_TREG_ENDPOINT,
    schemaVersion: "1.1.0",
    status: "ok",
    latencyMs: 120,
    cached: false,
    costUsd: 0.00188,
    evidenceJson: "{}",
    typedValueJson: JSON.stringify({
      mode: "advertiser_snapshot",
      country: "FR",
      metaPageId: "132746953466063",
      activeAdCount: sampleAds.length,
      adsReturned: sampleAds.length,
      truncated: false,
      sampleAds,
    }),
    warningsJson: "[]",
    linksJson: "[]",
    errorJson: null,
    fetchedAt: now,
  });
}

async function createOfferForBrand(
  db: AppDb,
  brandId: string,
  title: string
): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db.insert(offers).values({
    id,
    brandId,
    title,
    category: "Checking",
    priceSummary: "0€/mois",
    conditions: "",
    welcomeBonus: "150€",
    targetInsight: "",
    sourceUrl: null,
    status: "active",
    lockedFieldsJson: "[]",
    position: 0,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

function buildEuDsaResponsePayload(reach: number) {
  return {
    body: {
      aaa_info: {
        eu_total_reach: reach,
        payer_beneficiary_data: [{ payer: "BANK SA", beneficiary: "Bank" }],
        location_audience: [{ name: "France", excluded: false }],
        gender_audience: "All",
        age_audience: { min: 18, max: 65 },
        age_country_gender_reach_breakdown: [
          {
            country: "FR",
            age_gender_breakdowns: [
              { age_range: "25-34", male: Math.round(reach * 0.55), female: Math.round(reach * 0.45), unknown: 0 },
            ],
          },
        ],
      },
      snapshot: {
        display_format: "IMAGE",
        images: [{ resized_image_url: "https://scontent.xx.fbcdn.net/v/test.jpg" }],
      },
    },
  };
}

describe("B1 Backend Slice: Campaigns Cleanup, Topic Filter & Batch Free EU Reach", () => {
  let tmpDir: string;
  let dataDir: string;
  let db: AppDb;
  let closeSqlite: () => void;
  let validMasterKeyHex: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-b1-campaigns-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const initialized = initDatabase(path.join(dataDir, "benchmark.db"));
    db = initialized.db;
    closeSqlite = () => initialized.sqlite.close();
    validMasterKeyHex = crypto.randomBytes(32).toString("hex");
  });

  afterEach(() => {
    closeDbForTests();
    closeSqlite();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. Clean auto-grouped campaign naming (tracker-URL cleanup & fallbacks)
  // =========================================================================

  it("never uses tracker/redirect URLs, semicolon tracking IDs, numeric IDs, or generic labels as campaign folder titles", () => {
    // Direct helper checks
    expect(
      isAdTrackerOrRedirectUrl(
        "https://ad.doubleclick.net/ddm/trackclk/N12345.6789/B37393574.412345;dc_trk_aid=601234567;dc_trk_cid=223456789"
      )
    ).toBe(true);
    expect(
      isAdTrackerOrRedirectUrl(
        "https://l.facebook.com/l.php?u=https%3A%2F%2Fwww.bank.fr%2Foffre&h=AT0abc"
      )
    ).toBe(true);
    expect(
      isAdTrackerOrRedirectUrl(
        "https://www.bank.fr/clk/B37393574;dc_trk_aid=601234567"
      )
    ).toBe(true);
    expect(
      isAdTrackerOrRedirectUrl("https://www.boursobank.com/bourse/pea")
    ).toBe(false);

    expect(isCleanCampaignTitleCandidate("B37393574.412345;dc_trk_aid=601234567")).toBe(false);
    expect(isCleanCampaignTitleCandidate("1234567890")).toBe(false);
    expect(isCleanCampaignTitleCandidate("Meta")).toBe(false);
    expect(isCleanCampaignTitleCandidate("ad.doubleclick.net")).toBe(false);
    expect(isCleanCampaignTitleCandidate("https://l.facebook.com/l.php")).toBe(false);
    expect(isCleanCampaignTitleCandidate("{{product.name}}")).toBe(false);
    expect(isCleanCampaignTitleCandidate("Carte bancaire gratuite au quotidien")).toBe(true);

    const drafts = clusterAdsIntoCampaignDrafts([
      // Case A: ad.doubleclick.net + semicolon tracking params -> falls back to clean headline
      {
        adArchiveId: "trk-1",
        headline: "Carte bancaire gratuite au quotidien",
        body: "Payez sans contact partout en France.",
        ctaText: "En savoir plus",
        platforms: ["facebook"],
        startDate: "2026-12-01T08:00:00.000Z",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=trk-1",
        landingUrl:
          "https://ad.doubleclick.net/ddm/trackclk/N1234.5678/B37393574.412345;dc_trk_aid=601234567;dc_trk_cid=223456789;dc_lat=",
      },
      // Case B: l.facebook.com redirect + generic "Meta" headline + accented theme body -> normalized creative theme
      {
        adArchiveId: "trk-2",
        headline: "Meta",
        body: "Épargne performante : ouvrez votre Livret ou Assurance Vie en 5 minutes.",
        ctaText: "Découvrir",
        platforms: ["instagram"],
        startDate: "2026-12-02T08:00:00.000Z",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=trk-2",
        landingUrl:
          "https://l.facebook.com/l.php?u=https%3A%2F%2Fwww.bank.fr%2Fepargne&h=AT1xyz",
      },
      // Case C: tracker URL + purely numeric headline + no theme -> falls back to concise body copy
      {
        adArchiveId: "trk-3",
        headline: "9876543210",
        body: "Suivez vos dépenses en temps réel depuis votre mobile. Simple et sécurisé.",
        ctaText: "En savoir plus",
        platforms: ["facebook"],
        startDate: "2026-12-03T08:00:00.000Z",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=trk-3",
        landingUrl: "https://www.bank.fr/123456789",
      },
      // Case D: semicolon tracking ID in headline + generic body -> falls back cleanly to General Brand Ads
      {
        adArchiveId: "trk-4",
        headline: "B37393574.999;dc_trk_aid=777",
        body: "Meta",
        ctaText: "En savoir plus",
        platforms: ["facebook"],
        startDate: "2026-12-04T08:00:00.000Z",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=trk-4",
        landingUrl: "https://ad.doubleclick.net/ddm/clk/123456",
      },
      // Case E: clean non-tracker landing URL with numeric trailing ID -> skips numeric segment, falls back to clean parent segment
      {
        adArchiveId: "clean-5",
        headline: "{{product.name}}",
        body: "Une carte pensée pour votre quotidien.",
        ctaText: "Découvrir",
        platforms: ["instagram"],
        startDate: "2026-12-05T08:00:00.000Z",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=clean-5",
        landingUrl: "https://www.bank.fr/carte-gold/99887766",
      },
    ]);

    const names = drafts.map((d) => d.name);
    expect(names).toContain("Carte bancaire gratuite au quotidien");
    expect(names).toContain("Savings & Investing");
    expect(names).toContain("Suivez vos dépenses en temps réel depuis votre mobile");
    expect(names).toContain("General Brand Ads");
    expect(names).toContain("Carte Gold");

    // Guarantee NO draft title or landingUrl leaked tracker junk or generic labels
    for (const draft of drafts) {
      expect(draft.name).not.toMatch(/doubleclick|facebook\.com|dc_trk_aid|B37393574|^\d+$/i);
      expect(draft.name.toLowerCase()).not.toBe("meta");
      if (draft.landingUrl) {
        expect(isAdTrackerOrRedirectUrl(draft.landingUrl)).toBe(false);
      }
    }
  });

  // =========================================================================
  // 2. Duplicate auto-grouped folder merging & preserving manual folders + offer links
  // =========================================================================

  it("merges duplicate auto-grouped buckets while preserving manual folders, human-locked fields, enriched reach, and offer links", async () => {
    // Pure clustering: multiple URLs for Savings & Investing, Welcome Bonus & Cashback, and multiple General Brand Ads collapse into 1 each
    const drafts = clusterAdsIntoCampaignDrafts([
      {
        adArchiveId: "s1",
        headline: "Livret Épargne",
        body: "Faites fructifier votre épargne dès 10€.",
        ctaText: "Découvrir",
        platforms: ["facebook"],
        startDate: "2026-11-01T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/epargne/livret-a",
      },
      {
        adArchiveId: "s2",
        headline: "Bourse & PEA",
        body: "Investissez en bourse avec notre PEA.",
        ctaText: "Découvrir",
        platforms: ["instagram"],
        startDate: "2026-11-05T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/bourse/pea",
      },
      {
        adArchiveId: "w1",
        headline: "80€ offerts",
        body: "Offre de bienvenue compte courant.",
        ctaText: "En profiter",
        platforms: ["facebook"],
        startDate: "2026-11-10T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/offre-bienvenue-a",
      },
      {
        adArchiveId: "w2",
        headline: "Cashback 150€",
        body: "Prime de bienvenue exceptionnelle.",
        ctaText: "En profiter",
        platforms: ["instagram"],
        startDate: "2026-11-12T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/cashback-b",
      },
      {
        adArchiveId: "g1",
        headline: "Meta",
        body: null,
        ctaText: null,
        platforms: ["facebook"],
        startDate: "2026-11-15T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://l.facebook.com/l.php?h=1",
      },
      {
        adArchiveId: "g2",
        headline: "123456789",
        body: "Meta",
        ctaText: null,
        platforms: ["instagram"],
        startDate: "2026-11-16T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://ad.doubleclick.net/ddm/trackclk/B37393574;dc_trk_aid=1",
      },
    ]);

    expect(drafts).toHaveLength(3);
    expect(drafts.find((d) => d.name === "Savings & Investing")?.ads).toHaveLength(2);
    expect(drafts.find((d) => d.name === "Welcome Bonus & Cashback")?.ads).toHaveLength(2);
    expect(drafts.find((d) => d.name === "General Brand Ads")?.ads).toHaveLength(2);

    // End-to-end DB test: pre-existing duplicate auto-grouped folders + legacy tracker folders + manual folders + offer links
    const proj = await createProject(
      {
        name: "Duplicate Merge DB Test",
        country: "FR",
        brands: [{ domain: "bank.fr", name: "Bank FR" }],
      },
      db
    );
    const bId = proj.brands[0].id;

    const offerA = await createOfferForBrand(db, bId, "Livret Boosté");
    const offerB = await createOfferForBrand(db, bId, "PEA Zéro Frais");
    const offerManual = await createOfferForBrand(db, bId, "Compte Premium");
    const offerTracker = await createOfferForBrand(db, bId, "Offre Bienvenue 150€");

    // Create 1 manual folder (must be untouched!)
    const manualFolder = await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Manual Q4 Editorial Campaign",
        objective: "Manual strategic initiative",
        keyMessage: "Handcrafted positioning",
        sourceType: "manual",
        offerIds: [offerManual],
      },
      db
    );

    // Create 1 human-edited auto folder (locked name & keyMessage — must be preserved!)
    const editedFolder = await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Human Curated Folder",
        sourceType: "treg_meta_ads",
        ads: [
          {
            adArchiveId: "curated-1",
            headline: "Ancien titre",
            body: "Contenu",
            ctaText: "Voir",
            platforms: ["facebook"],
            startDate: "2026-10-01T00:00:00.000Z",
            snapshotUrl: null,
          },
        ],
      },
      db
    );
    await updateBrandCampaign(
      proj.id,
      bId,
      editedFolder!.id,
      { name: "Human Renamed Savings", keyMessage: "DO NOT OVERWRITE" },
      db
    );

    // Seed TWO duplicate pure auto-grouped "Savings & Investing" rows (with different offers & enriched reach)
    const now = new Date().toISOString();
    const dupSav1 = crypto.randomUUID();
    const dupSav2 = crypto.randomUUID();
    const dupGen1 = crypto.randomUUID();
    const dupGen2 = crypto.randomUUID();
    const legacyTrackerRow = crypto.randomUUID();

    await db.insert(campaigns).values([
      {
        id: dupSav1,
        brandId: bId,
        name: "Savings & Investing",
        status: "active",
        objective: "Deposit growth",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        landingUrl: null,
        startDate: "2026-11-01T00:00:00.000Z",
        endDate: null,
        estimatedReach: "42k EU reach",
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify([
          {
            adArchiveId: "s1",
            headline: "Livret Épargne",
            body: "Faites fructifier votre épargne dès 10€.",
            ctaText: "Découvrir",
            platforms: ["facebook"],
            startDate: "2026-11-01T00:00:00.000Z",
            snapshotUrl: null,
            euTotalReach: 42000,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: now,
      },
      {
        id: dupSav2,
        brandId: bId,
        name: "  savings & investing  ",
        status: "active",
        objective: "Deposit growth",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        landingUrl: null,
        startDate: "2026-11-05T00:00:00.000Z",
        endDate: null,
        estimatedReach: null,
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify([
          {
            adArchiveId: "s2",
            headline: "Bourse & PEA",
            body: "Investissez en bourse avec notre PEA.",
            ctaText: "Découvrir",
            platforms: ["instagram"],
            startDate: "2026-11-05T00:00:00.000Z",
            snapshotUrl: null,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: now,
      },
      {
        id: dupGen1,
        brandId: bId,
        name: "General Brand Ads",
        status: "active",
        objective: "Brand & acquisition",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        landingUrl: null,
        startDate: null,
        endDate: null,
        estimatedReach: null,
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify([
          {
            adArchiveId: "g1",
            headline: "Meta",
            body: null,
            ctaText: null,
            platforms: ["facebook"],
            startDate: null,
            snapshotUrl: null,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: now,
      },
      {
        id: dupGen2,
        brandId: bId,
        name: "general brand ads",
        status: "active",
        objective: "Brand & acquisition",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        landingUrl: null,
        startDate: null,
        endDate: null,
        estimatedReach: null,
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify([
          {
            adArchiveId: "g2",
            headline: "12345",
            body: null,
            ctaText: null,
            platforms: ["instagram"],
            startDate: null,
            snapshotUrl: null,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: now,
      },
      // Legacy tracker-named auto folder whose ad now belongs to Welcome Bonus & Cashback
      {
        id: legacyTrackerRow,
        brandId: bId,
        name: "B37393574.412345;dc_trk_aid=601234567",
        status: "active",
        objective: "Brand & acquisition",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        landingUrl: "https://ad.doubleclick.net/ddm/trackclk/B37393574;dc_trk_aid=601234567",
        startDate: null,
        endDate: null,
        estimatedReach: null,
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify([
          {
            adArchiveId: "w1",
            headline: "80€ offerts",
            body: "Offre de bienvenue compte courant.",
            ctaText: "En profiter",
            platforms: ["facebook"],
            startDate: "2026-11-10T00:00:00.000Z",
            snapshotUrl: null,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: now,
      },
    ]);

    await db.insert(offerCampaigns).values([
      { offerId: offerA, campaignId: dupSav1 },
      { offerId: offerB, campaignId: dupSav2 },
      { offerId: offerTracker, campaignId: legacyTrackerRow },
    ]);

    await insertPaidAdsObservation(db, proj.id, bId, [
      {
        adArchiveId: "s1",
        headline: "Livret Épargne",
        body: "Faites fructifier votre épargne dès 10€.",
        ctaText: "Découvrir",
        platforms: ["facebook"],
        startDate: "2026-11-01T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/epargne/livret-a",
      },
      {
        adArchiveId: "s2",
        headline: "Bourse & PEA",
        body: "Investissez en bourse avec notre PEA.",
        ctaText: "Découvrir",
        platforms: ["instagram"],
        startDate: "2026-11-05T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/bourse/pea",
      },
      {
        adArchiveId: "w1",
        headline: "80€ offerts",
        body: "Offre de bienvenue compte courant.",
        ctaText: "En profiter",
        platforms: ["facebook"],
        startDate: "2026-11-10T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://ad.doubleclick.net/ddm/trackclk/B37393574;dc_trk_aid=601234567",
      },
      {
        adArchiveId: "w2",
        headline: "150€ offerts",
        body: "Prime de bienvenue compte courant.",
        ctaText: "En profiter",
        platforms: ["instagram"],
        startDate: "2026-11-12T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/offre-bienvenue",
      },
      {
        adArchiveId: "g1",
        headline: "Meta",
        body: null,
        ctaText: null,
        platforms: ["facebook"],
        startDate: null,
        snapshotUrl: null,
      },
      {
        adArchiveId: "g2",
        headline: "12345",
        body: null,
        ctaText: null,
        platforms: ["instagram"],
        startDate: null,
        snapshotUrl: null,
      },
    ]);

    const result = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(result).not.toBeNull();
    expect(result!.mergedDuplicatesCount).toBeGreaterThanOrEqual(2);

    const list = result!.campaigns;
    // Exactly 1 Savings & Investing, 1 Welcome Bonus & Cashback, 1 General Brand Ads, + 2 preserved human folders
    expect(list.filter((c) => c.name === "Savings & Investing")).toHaveLength(1);
    expect(list.filter((c) => c.name === "Welcome Bonus & Cashback")).toHaveLength(1);
    expect(list.filter((c) => c.name === "General Brand Ads")).toHaveLength(1);
    expect(list.some((c) => c.name.includes("dc_trk_aid"))).toBe(false);

    // Merged Savings & Investing preserves BOTH offers and enriched euTotalReach!
    const savings = list.find((c) => c.name === "Savings & Investing")!;
    expect(savings.ads).toHaveLength(2);
    expect(savings.ads.find((a) => a.adArchiveId === "s1")?.euTotalReach).toBe(42000);
    expect(savings.linkedOffers.map((o) => o.id).sort()).toEqual(
      [offerA, offerB].sort()
    );

    // Legacy tracker folder renamed cleanly to Welcome Bonus & Cashback with clean landingUrl & preserved offer link
    const welcome = list.find((c) => c.name === "Welcome Bonus & Cashback")!;
    expect(welcome.ads).toHaveLength(2);
    expect(welcome.landingUrl).toBe("https://www.bank.fr/offre-bienvenue");
    expect(welcome.linkedOffers.map((o) => o.id)).toEqual([offerTracker]);

    // Manual & human-edited folders preserved intact with their offer links & locked fields
    const preservedManual = list.find((c) => c.id === manualFolder!.id)!;
    expect(preservedManual.sourceType).toBe("manual");
    expect(preservedManual.name).toBe("Manual Q4 Editorial Campaign");
    expect(preservedManual.linkedOffers.map((o) => o.id)).toEqual([offerManual]);

    const preservedEdited = list.find((c) => c.id === editedFolder!.id)!;
    expect(preservedEdited.name).toBe("Human Renamed Savings");
    expect(preservedEdited.keyMessage).toBe("DO NOT OVERWRITE");
    expect(preservedEdited.lockedFields).toEqual(
      expect.arrayContaining(["name", "keyMessage"])
    );
  });

  // =========================================================================
  // 3. Brand-level adTopicFilter (API validation, normalization & edge cases)
  // =========================================================================

  it("validates, normalizes, persists adTopicFilter in overrides_json, and handles empty, exclude-only, and include+exclude accent-insensitive filtering", async () => {
    // Normalization edge cases
    expect(normalizeAdTopicFilter(null)).toBeNull();
    expect(normalizeAdTopicFilter(undefined)).toBeNull();
    expect(
      normalizeAdTopicFilter({ includeKeywords: ["   ", ""], excludeKeywords: [] })
    ).toBeNull();
    expect(
      normalizeAdTopicFilter({
        includeKeywords: ["  Épargne ", "epargne", "Compte  bancaire"],
        excludeKeywords: ["Assurance Auto", "assurance auto", "Santé"],
      })
    ).toEqual({
      includeKeywords: ["Épargne", "Compte bancaire"],
      excludeKeywords: ["Assurance Auto", "Santé"],
    });

    // Multi-business-line AXA-style ads (banking vs insurance vs local agency)
    const mixedAds: CampaignAdCard[] = [
      {
        adArchiveId: "axa-bank-1",
        headline: "Compte bancaire AXA Banque 0€",
        body: "Ouvrez votre compte bancaire et profitez d'une carte gratuite.",
        ctaText: "Ouvrir un compte",
        platforms: ["facebook"],
        startDate: "2026-12-01T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.axa.fr/compte-bancaire.html",
      },
      {
        adArchiveId: "axa-sav-2",
        headline: "Livret d'épargne AXA",
        body: "Boostez votre epargne sans frais cachés.",
        ctaText: "Découvrir",
        platforms: ["instagram"],
        startDate: "2026-12-02T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.axa.fr/banque/epargne",
      },
      {
        adArchiveId: "axa-ins-3",
        headline: "Assurance-Auto jeune conducteur",
        body: "Devis assurance auto rapide en ligne.",
        ctaText: "Obtenir un devis",
        platforms: ["facebook"],
        startDate: "2026-12-03T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.axa.fr/assurance-auto",
      },
      {
        adArchiveId: "axa-agency-4",
        headline: "Votre Agence Locale AXA Lyon",
        body: "Rencontrez votre conseiller banque et assurance santé en agence locale.",
        ctaText: "Prendre RDV",
        platforms: ["facebook"],
        startDate: "2026-12-04T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://agence.axa.fr/lyon",
      },
      {
        adArchiveId: "axa-health-5",
        headline: "Mutuelle Sante Famille",
        body: "Protection sante complète pour toute la famille.",
        ctaText: "Simuler",
        platforms: ["instagram"],
        startDate: "2026-12-05T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.axa.fr/mutuelle-sante",
      },
    ];

    // Edge case 1: empty / unset filter keeps ALL ads
    expect(filterAdsByTopicFilter(mixedAds, null).matched).toHaveLength(5);
    expect(
      filterAdsByTopicFilter(mixedAds, { includeKeywords: [], excludeKeywords: [] }).matched
    ).toHaveLength(5);

    // Edge case 2: exclude-only (accent- & case-insensitive: "santé" matches "Sante", "assurance auto" matches "Assurance-Auto")
    const excludeOnly = filterAdsByTopicFilter(mixedAds, {
      excludeKeywords: ["assurance auto", "agence locale", "santé"],
    });
    expect(excludeOnly.filteredOutCount).toBe(3);
    expect(excludeOnly.matched.map((a) => a.adArchiveId)).toEqual([
      "axa-bank-1",
      "axa-sav-2",
    ]);

    // Edge case 3: include + exclude (exclude overrides include even when ad mentions "banque" + "agence locale")
    const includeAndExclude = filterAdsByTopicFilter(mixedAds, {
      includeKeywords: ["banque", "ÉPARGNE"],
      excludeKeywords: ["agence locale", "assurance auto"],
    });
    expect(includeAndExclude.filteredOutCount).toBe(3);
    expect(includeAndExclude.matched.map((a) => a.adArchiveId)).toEqual([
      "axa-bank-1",
      "axa-sav-2",
    ]);

    // API route test: PATCH /api/projects/[id]/brands/[brandId] using isolated DATA_DIR
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    closeDbForTests();

    try {
      const routeDb = getDb();
      const proj = await createProject(
        {
          name: "AXA Topic Filter API Test",
          country: "FR",
          brands: [{ domain: "axa.fr", name: "AXA Banque" }],
        },
        routeDb
      );
      const bId = proj.brands[0].id;

      // Invalid payload rejected with 400
      const badRes = await patchBrandRoute(
        new Request(`http://localhost/api/projects/${proj.id}/brands/${bId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ adTopicFilter: { includeKeywords: [42] } }),
        }),
        { params: Promise.resolve({ id: proj.id, brandId: bId }) }
      );
      expect(badRes.status).toBe(400);

      // Valid PATCH persists normalized adTopicFilter inside overrides_json
      const okRes = await patchBrandRoute(
        new Request(`http://localhost/api/projects/${proj.id}/brands/${bId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            adTopicFilter: {
              includeKeywords: ["  Banque ", "Épargne", "epargne"],
              excludeKeywords: ["Assurance Auto", "Agence Locale", "Santé"],
            },
          }),
        }),
        { params: Promise.resolve({ id: proj.id, brandId: bId }) }
      );
      expect(okRes.status).toBe(200);
      const okJson = await okRes.json();
      expect(okJson.brand.overrides.adTopicFilter).toEqual({
        includeKeywords: ["Banque", "Épargne"],
        excludeKeywords: ["Assurance Auto", "Agence Locale", "Santé"],
      });

      // Verify stored directly in project_brands.overrides_json
      const storedRow = await routeDb
        .select({ overridesJson: projectBrands.overridesJson })
        .from(projectBrands)
        .where(eq(projectBrands.id, bId))
        .limit(1);
      expect(JSON.parse(storedRow[0].overridesJson).adTopicFilter).toEqual({
        includeKeywords: ["Banque", "Épargne"],
        excludeKeywords: ["Assurance Auto", "Agence Locale", "Santé"],
      });

      // Auto-grouping respects brand's saved adTopicFilter
      await insertPaidAdsObservation(routeDb, proj.id, bId, mixedAds);
      const grouped = await groupImportedAdsIntoCampaigns(proj.id, bId, routeDb);
      expect(grouped?.totalAdsGrouped).toBe(2);
      expect(grouped?.filteredOutCount).toBe(3);
      const groupedAdIds = grouped!.campaigns.flatMap((c) =>
        c.ads.map((a) => a.adArchiveId)
      );
      expect(groupedAdIds.sort()).toEqual(["axa-bank-1", "axa-sav-2"]);

      // Clearing filter with empty arrays normalizes to null & re-grouping includes all 5 ads
      const clearRes = await patchBrandRoute(
        new Request(`http://localhost/api/projects/${proj.id}/brands/${bId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            adTopicFilter: { includeKeywords: [], excludeKeywords: [] },
          }),
        }),
        { params: Promise.resolve({ id: proj.id, brandId: bId }) }
      );
      expect(clearRes.status).toBe(200);
      expect((await clearRes.json()).brand.overrides.adTopicFilter).toBeNull();

      const groupedAll = await groupImportedAdsIntoCampaigns(proj.id, bId, routeDb);
      expect(groupedAll?.totalAdsGrouped).toBe(5);
      expect(groupedAll?.filteredOutCount).toBe(0);

      // Re-enabling exclude-only filter prunes newly-excluded pure auto-grouped folders cleanly
      await updateBrandOverrides(
        proj.id,
        bId,
        { adTopicFilter: { excludeKeywords: ["assurance auto", "agence locale", "santé"] } },
        routeDb
      );
      const regroupedFiltered = await groupImportedAdsIntoCampaigns(
        proj.id,
        bId,
        routeDb
      );
      expect(regroupedFiltered?.totalAdsGrouped).toBe(2);
      expect(regroupedFiltered?.filteredOutCount).toBe(3);
      const remainingIds = regroupedFiltered!.campaigns.flatMap((c) =>
        c.ads.map((a) => a.adArchiveId)
      );
      expect(remainingIds.sort()).toEqual(["axa-bank-1", "axa-sav-2"]);
    } finally {
      closeDbForTests();
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
    }
  });

  // =========================================================================
  // 4. Batch free EU DSA reach: skips already-enriched, enforces limit & stops gracefully on quota with $0.00
  // =========================================================================

  it("batch-enriches up to limit unenriched campaigns using only the free endpoint ($0.00), skips already-enriched ones, and stops gracefully on quota exhaustion", async () => {
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    const token = "treg_live_batch_free_secret_777";
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "Batch Free EU Reach Test",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const bId = proj.brands[0].id;

    // Campaign 1: already enriched -> MUST be skipped (0 network calls)
    const alreadyEnriched = await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Already Enriched Campaign",
        sourceType: "treg_meta_ads",
        estimatedReach: "120k EU reach",
        ads: [
          {
            adArchiveId: "ad-already-1",
            headline: "Already enriched",
            body: "Has reach",
            ctaText: "Voir",
            platforms: ["facebook"],
            startDate: "2026-12-01T00:00:00.000Z",
            snapshotUrl: null,
            euTotalReach: 120000,
          },
        ],
      },
      db
    );
    expect(isCampaignEuReachEnriched(alreadyEnriched!)).toBe(true);

    // Campaign 2: manual with no adArchiveIds -> skipped_no_ad_ids
    await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Manual Without Ads",
        sourceType: "manual",
        ads: [],
      },
      db
    );

    // Campaigns 3, 4, 5, 6: unenriched with adArchiveIds (4 total, default limit is 3)
    const unenrichedIds = ["ad-u1", "ad-u2", "ad-u3", "ad-u4"];
    for (let i = 0; i < unenrichedIds.length; i++) {
      await createBrandCampaign(
        proj.id,
        bId,
        {
          name: `Unenriched Campaign ${i + 1}`,
          sourceType: "treg_meta_ads",
          ads: [
            {
              adArchiveId: unenrichedIds[i],
              headline: `Headline ${i + 1}`,
              body: `Body ${i + 1}`,
              ctaText: "Découvrir",
              platforms: ["facebook", "instagram"],
              startDate: "2026-12-10T00:00:00.000Z",
              snapshotUrl: null,
              impressionRank: i + 1,
              isEuDsaEligible: true,
            },
          ],
        },
        db
      );
    }

    const calledUrls: string[] = [];
    const okFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      calledUrls.push(s);
      const parsed = new URL(s);
      const id = parsed.searchParams.get("id");
      const reachById: Record<string, number> = {
        "ad-u1": 150000,
        "ad-u2": 250000,
        "ad-u3": 350000,
        "ad-u4": 450000,
      };
      return new Response(
        JSON.stringify(buildEuDsaResponsePayload(reachById[id || ""] || 50000)),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        }
      );
    });

    // Call 1 with default limit (3): skips already-enriched & no-ads, enriches top 3 unenriched
    const batch1 = await enrichBrandCampaignsEuReachBatch(
      proj.id,
      bId,
      {},
      {
        db,
        env,
        dataDir,
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: okFetch as unknown as typeof fetch,
        },
      }
    );

    expect(batch1).not.toBeNull();
    expect(batch1!.endpoint).toBe(TREG_AD_DETAILS_FREE_ENDPOINT);
    expect(batch1!.costUsd).toBe(0);
    expect(batch1!.limit).toBe(DEFAULT_BATCH_ENRICH_LIMIT);
    expect(batch1!.skippedAlreadyEnrichedCount).toBe(1);
    expect(batch1!.skippedNoAdIdsCount).toBe(1);
    expect(batch1!.processedCount).toBe(3);
    expect(batch1!.enrichedCampaignCount).toBe(3);
    expect(batch1!.remainingUnenrichedCount).toBe(1);
    expect(batch1!.quotaReached).toBe(false);

    // Verify ONLY the free endpoint was called and ad-already-1 was NEVER fetched
    expect(calledUrls).toHaveLength(3);
    for (const u of calledUrls) {
      expect(u).toContain(`/call/${TREG_AD_DETAILS_FREE_ENDPOINT}?id=`);
      expect(u).not.toContain("ad-already-1");
    }

    // Call 2: now 4 campaigns are enriched, only 1 (ad-u4) remains -> quota error (429) on ad-u4 stops gracefully with $0.00!
    // Add one more unenriched campaign (ad-u5) so we prove the loop stops immediately on quota without calling ad-u5!
    await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Unenriched Campaign 5",
        sourceType: "treg_meta_ads",
        ads: [
          {
            adArchiveId: "ad-u5",
            headline: "Headline 5",
            body: "Body 5",
            ctaText: "Découvrir",
            platforms: ["facebook"],
            startDate: "2026-12-11T00:00:00.000Z",
            snapshotUrl: null,
            impressionRank: 5,
            isEuDsaEligible: true,
          },
        ],
      },
      db
    );

    const quotaUrls: string[] = [];
    const quotaFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      quotaUrls.push(s);
      if (s.includes("ad-u4")) {
        return new Response(
          JSON.stringify({ error: "Daily free tier quota exceeded" }),
          { status: 429, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify(buildEuDsaResponsePayload(99999)), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const batchQuota = await enrichBrandCampaignsEuReachBatch(
      proj.id,
      bId,
      { limit: 5 },
      {
        db,
        env,
        dataDir,
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: quotaFetch as unknown as typeof fetch,
        },
      }
    );

    expect(batchQuota!.costUsd).toBe(0);
    expect(batchQuota!.quotaReached).toBe(true);
    expect(batchQuota!.quotaMessage).toMatch(/quota reached/i);
    expect(batchQuota!.skippedAlreadyEnrichedCount).toBe(4);
    expect(batchQuota!.enrichedCampaignCount).toBe(0);
    expect(batchQuota!.remainingUnenrichedCount).toBe(2);
    expect(
      batchQuota!.results.find((r) => r.status === "stopped_quota")
    ).toBeDefined();
    // Crucial: stopped IMMEDIATELY after ad-u4 returned 429 — NEVER called ad-u5 or any paid endpoint!
    expect(quotaUrls).toHaveLength(1);
    expect(quotaUrls[0]).toContain(`/call/${TREG_AD_DETAILS_FREE_ENDPOINT}?id=ad-u4`);

    // Also verify HTTP 402 & HTTP 403 quota body raise TregFreeQuotaExceededError directly
    await expect(
      fetchAdEuDsaDetails("ad-u5", {
        db,
        env,
        dataDir,
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: vi.fn(async () =>
            new Response("Payment Required: free tier exhausted", { status: 402 })
          ) as unknown as typeof fetch,
        },
      })
    ).rejects.toThrow(TregFreeQuotaExceededError);

    // Verify API route validation for POST /api/projects/[id]/brands/[brandId]/campaigns/enrich-reach-batch
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    closeDbForTests();
    try {
      const routeDb = getDb();
      const apiProj = await createProject(
        {
          name: "Batch Route Validation Test",
          country: "FR",
          brands: [{ domain: "revolut.com", name: "Revolut" }],
        },
        routeDb
      );
      const apiBrandId = apiProj.brands[0].id;

      // Out-of-bounds integer limits clamp cleanly to 1..10 (0 -> 1, 11 -> 10, 100 -> 10)
      const zeroRes = await postBatchEnrichRoute(
        new Request(
          `http://localhost/api/projects/${apiProj.id}/brands/${apiBrandId}/campaigns/enrich-reach-batch`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ limit: 0 }),
          }
        ),
        { params: Promise.resolve({ id: apiProj.id, brandId: apiBrandId }) }
      );
      expect(zeroRes.status).toBe(200);
      expect((await zeroRes.json()).limit).toBe(1);

      const elevenRes = await postBatchEnrichRoute(
        new Request(
          `http://localhost/api/projects/${apiProj.id}/brands/${apiBrandId}/campaigns/enrich-reach-batch`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ limit: 11 }),
          }
        ),
        { params: Promise.resolve({ id: apiProj.id, brandId: apiBrandId }) }
      );
      expect(elevenRes.status).toBe(200);
      expect((await elevenRes.json()).limit).toBe(10);

      const hundredRes = await postBatchEnrichRoute(
        new Request(
          `http://localhost/api/projects/${apiProj.id}/brands/${apiBrandId}/campaigns/enrich-reach-batch`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ limit: 100 }),
          }
        ),
        { params: Promise.resolve({ id: apiProj.id, brandId: apiBrandId }) }
      );
      expect(hundredRes.status).toBe(200);
      expect((await hundredRes.json()).limit).toBe(10);

      // Non-integer limit -> HTTP 400
      const floatRes = await postBatchEnrichRoute(
        new Request(
          `http://localhost/api/projects/${apiProj.id}/brands/${apiBrandId}/campaigns/enrich-reach-batch`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ limit: 2.5 }),
          }
        ),
        { params: Promise.resolve({ id: apiProj.id, brandId: apiBrandId }) }
      );
      expect(floatRes.status).toBe(400);

      const strRes = await postBatchEnrichRoute(
        new Request(
          `http://localhost/api/projects/${apiProj.id}/brands/${apiBrandId}/campaigns/enrich-reach-batch`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ limit: "3" }),
          }
        ),
        { params: Promise.resolve({ id: apiProj.id, brandId: apiBrandId }) }
      );
      expect(strRes.status).toBe(400);

      // Empty body defaults limit to 3 and returns 200 with $0.00 when brand has no unenriched campaigns
      const emptyBodyRes = await postBatchEnrichRoute(
        new Request(
          `http://localhost/api/projects/${apiProj.id}/brands/${apiBrandId}/campaigns/enrich-reach-batch`,
          { method: "POST" }
        ),
        { params: Promise.resolve({ id: apiProj.id, brandId: apiBrandId }) }
      );
      expect(emptyBodyRes.status).toBe(200);
      const emptyBodyJson = await emptyBodyRes.json();
      expect(emptyBodyJson.limit).toBe(3);
      expect(emptyBodyJson.costUsd).toBe(0);
      expect(emptyBodyJson.endpoint).toBe(TREG_AD_DETAILS_FREE_ENDPOINT);
      expect(emptyBodyJson.enrichedCampaignCount).toBe(0);

      // Unknown brand -> HTTP 404
      const notFoundRes = await postBatchEnrichRoute(
        new Request(
          `http://localhost/api/projects/${apiProj.id}/brands/nonexistent/campaigns/enrich-reach-batch`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ limit: 2 }),
          }
        ),
        { params: Promise.resolve({ id: apiProj.id, brandId: "nonexistent" }) }
      );
      expect(notFoundRes.status).toBe(404);
    } finally {
      closeDbForTests();
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
    }
  });

  // =========================================================================
  // 5. Regression B1: Locked null values, manually supplied fields & manual folder isolation
  // =========================================================================

  it("B1: never overwrites locked null fields, preserves manual folder fields without silent conversion, and recomputes unlocked merged reach", async () => {
    const proj = await createProject(
      {
        name: "B1 Locked Fields & Manual Isolation",
        country: "FR",
        brands: [{ domain: "bank.fr", name: "Bank FR" }],
      },
      db
    );
    const bId = proj.brands[0].id;
    const now = new Date().toISOString();

    // 1. Manual folder with SAME name as an auto theme ("Savings & Investing"), manually supplied objective/keyMessage,
    // and NO overlapping ads -> MUST remain sourceType "manual", never mutated or converted!
    const manualSameName = await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Savings & Investing",
        objective: "Human strategic deposit goal",
        keyMessage: "Private banking savings brief",
        ctaText: "Talk to advisor",
        sourceType: "manual",
      },
      db
    );

    // 2. Protected hybrid folder with explicitly locked NULL startDate & estimatedReach + manual objective
    //    and an overlapping adArchiveId ("wb-locked-1")
    const lockedHybridId = crypto.randomUUID();
    await db.insert(campaigns).values({
      id: lockedHybridId,
      brandId: bId,
      name: "Welcome Bonus & Cashback",
      status: "active",
      objective: "Human-defined Q4 objective",
      targetAudience: "Human-defined audience",
      keyMessage: "Human-defined key message",
      ctaText: "Human CTA",
      landingUrl: null,
      startDate: null,
      endDate: null,
      estimatedReach: null,
      sourceType: "hybrid",
      adsJson: JSON.stringify([
        {
          adArchiveId: "wb-locked-1",
          headline: "100€ offerts",
          body: "Prime de bienvenue",
          ctaText: "En profiter",
          platforms: ["facebook"],
          startDate: "2026-11-01T00:00:00.000Z",
          snapshotUrl: null,
        },
      ]),
      lockedFieldsJson: JSON.stringify(["startDate", "estimatedReach", "landingUrl"]),
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: now,
    });

    // 3. Two duplicate PURE auto-grouped "Savings & Investing" rows with distinct enriched cards (42k + 38k = 80k)
    const autoSav1 = crypto.randomUUID();
    const autoSav2 = crypto.randomUUID();
    await db.insert(campaigns).values([
      {
        id: autoSav1,
        brandId: bId,
        name: "Savings & Investing",
        status: "active",
        objective: "Deposit growth",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        landingUrl: null,
        startDate: "2026-11-10T00:00:00.000Z",
        endDate: null,
        estimatedReach: "42k EU reach",
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify([
          {
            adArchiveId: "sav-a",
            headline: "Livret Épargne",
            body: "Épargne libre sans plafond",
            ctaText: "Découvrir",
            platforms: ["facebook"],
            startDate: "2026-11-10T00:00:00.000Z",
            snapshotUrl: null,
            euTotalReach: 42000,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: now,
      },
      {
        id: autoSav2,
        brandId: bId,
        name: "savings & investing",
        status: "active",
        objective: "Deposit growth",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        landingUrl: null,
        startDate: "2026-11-02T00:00:00.000Z",
        endDate: null,
        estimatedReach: "38k EU reach",
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify([
          {
            adArchiveId: "sav-b",
            headline: "PEA Bourse",
            body: "Investissez en bourse avec le PEA",
            ctaText: "Découvrir",
            platforms: ["instagram"],
            startDate: "2026-11-02T00:00:00.000Z",
            snapshotUrl: null,
            euTotalReach: 38000,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: now,
      },
    ]);

    await insertPaidAdsObservation(db, proj.id, bId, [
      {
        adArchiveId: "wb-locked-1",
        headline: "100€ offerts",
        body: "Prime de bienvenue compte courant",
        ctaText: "Ouvrir",
        platforms: ["facebook"],
        startDate: "2026-10-15T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/offre-bienvenue",
      },
      {
        adArchiveId: "sav-a",
        headline: "Livret Épargne",
        body: "Épargne libre sans plafond",
        ctaText: "Découvrir",
        platforms: ["facebook"],
        startDate: "2026-11-10T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/epargne",
      },
      {
        adArchiveId: "sav-b",
        headline: "PEA Bourse",
        body: "Investissez en bourse avec le PEA",
        ctaText: "Découvrir",
        platforms: ["instagram"],
        startDate: "2026-11-02T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.bank.fr/pea",
      },
    ]);

    const res = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(res).not.toBeNull();
    const list = res!.campaigns;

    // Manual folder stayed completely intact: still sourceType "manual", 0 hijacked ads, manual fields untouched
    const manualAfter = list.find((c) => c.id === manualSameName!.id)!;
    expect(manualAfter.sourceType).toBe("manual");
    expect(manualAfter.objective).toBe("Human strategic deposit goal");
    expect(manualAfter.keyMessage).toBe("Private banking savings brief");
    expect(manualAfter.ctaText).toBe("Talk to advisor");
    expect(manualAfter.ads).toHaveLength(0);

    // Pure auto Savings & Investing collapsed to 1 row AND recomputed unlocked aggregate reach (42k + 38k = 80k)
    const autoSavingsRows = list.filter(
      (c) => c.name === "Savings & Investing" && c.sourceType === "treg_meta_ads"
    );
    expect(autoSavingsRows).toHaveLength(1);
    expect(autoSavingsRows[0].ads).toHaveLength(2);
    expect(autoSavingsRows[0].estimatedReach).toBe("80k EU reach");
    expect(autoSavingsRows[0].startDate).toBe("2026-11-02T00:00:00.000Z");

    // Protected hybrid folder preserved ALL locked NULL fields AND manually supplied objective/keyMessage/ctaText
    const hybridAfter = list.find((c) => c.id === lockedHybridId)!;
    expect(hybridAfter.startDate).toBeNull();
    expect(hybridAfter.estimatedReach).toBeNull();
    expect(hybridAfter.landingUrl).toBeNull();
    expect(hybridAfter.objective).toBe("Human-defined Q4 objective");
    expect(hybridAfter.targetAudience).toBe("Human-defined audience");
    expect(hybridAfter.keyMessage).toBe("Human-defined key message");
    expect(hybridAfter.ctaText).toBe("Human CTA");
  });

  // =========================================================================
  // 6. Regression B2 & Cleanup #8: Enriched reach (including 0) survives adTopicFilter toggle & clearing
  // =========================================================================

  it("B2 & #8: retains enriched EU reach (including valid 0), demographics & thumbnails across adTopicFilter toggle/clear, protects enriched/offer-linked rows, and keeps visible estimatedReach accurate", async () => {
    const proj = await createProject(
      {
        name: "B2 Filter Toggle Reach Retention",
        country: "FR",
        brands: [{ domain: "axa.fr", name: "AXA Banque" }],
      },
      db
    );
    const bId = proj.brands[0].id;
    const linkedOfferId = await createOfferForBrand(db, bId, "Offre Auto Liée");

    const sampleAds: CampaignAdCard[] = [
      {
        adArchiveId: "bank-30k",
        headline: "Compte bancaire AXA",
        body: "Votre compte bancaire 0€ avec carte.",
        ctaText: "Ouvrir",
        platforms: ["facebook"],
        startDate: "2026-12-01T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.axa.fr/compte-bancaire",
      },
      {
        adArchiveId: "bank-zero",
        headline: "Livret Épargne AXA",
        body: "Ouvrez votre livret épargne en ligne.",
        ctaText: "Découvrir",
        platforms: ["instagram"],
        startDate: "2026-12-02T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.axa.fr/epargne",
      },
      {
        adArchiveId: "ins-85k",
        headline: "Assurance Auto AXA",
        body: "Devis assurance auto en 2 minutes.",
        ctaText: "Simuler",
        platforms: ["facebook"],
        startDate: "2026-12-03T00:00:00.000Z",
        snapshotUrl: null,
        landingUrl: "https://www.axa.fr/assurance-auto",
      },
    ];

    await insertPaidAdsObservation(db, proj.id, bId, sampleAds);
    const initial = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(initial!.campaigns).toHaveLength(3);

    // Seed enriched EU data directly on the campaign rows (30k, explicit 0, and 85k + demographics + thumbnail)
    // and link an offer to the off-topic insurance folder
    const insCamp = initial!.campaigns.find((c) =>
      c.ads.some((a) => a.adArchiveId === "ins-85k")
    )!;
    const bankCamp = initial!.campaigns.find((c) =>
      c.ads.some((a) => a.adArchiveId === "bank-30k")
    )!;
    const zeroCamp = initial!.campaigns.find((c) =>
      c.ads.some((a) => a.adArchiveId === "bank-zero")
    )!;

    await db
      .update(campaigns)
      .set({
        adsJson: JSON.stringify([
          { ...bankCamp.ads[0], euTotalReach: 30000 },
        ]),
        estimatedReach: "30k EU reach",
      })
      .where(eq(campaigns.id, bankCamp.id));

    await db
      .update(campaigns)
      .set({
        adsJson: JSON.stringify([
          { ...zeroCamp.ads[0], euTotalReach: 0 },
        ]),
        estimatedReach: "0 EU reach",
      })
      .where(eq(campaigns.id, zeroCamp.id));

    await db
      .update(campaigns)
      .set({
        adsJson: JSON.stringify([
          {
            ...insCamp.ads[0],
            euTotalReach: 85000,
            imageUrls: ["https://scontent.xx.fbcdn.net/v/ins_thumb.jpg"],
            euDemographics: {
              summary: "54% Male · 48% ages 25–44",
              malePct: 54,
              femalePct: 46,
              unknownPct: 0,
              topAgeRange: "25–44",
              topAgePct: 48,
              breakdown: [],
            },
          },
        ]),
        estimatedReach: "85k EU reach",
      })
      .where(eq(campaigns.id, insCamp.id));

    await db.insert(offerCampaigns).values({
      offerId: linkedOfferId,
      campaignId: insCamp.id,
    });

    // Step 1: Enable adTopicFilter excluding "assurance auto" and regroup
    await updateBrandOverrides(
      proj.id,
      bId,
      { adTopicFilter: { excludeKeywords: ["assurance auto"] } },
      db
    );
    const filtered = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(filtered!.totalAdsGrouped).toBe(2);
    expect(filtered!.filteredOutCount).toBe(1);

    // Enriched + offer-linked off-topic row is NOT deleted, keeps its offer link, hides off-topic card,
    // and clears unlocked estimatedReach to stay consistent with 0 visible enriched cards!
    const insFiltered = filtered!.campaigns.find((c) => c.id === insCamp.id)!;
    expect(insFiltered).toBeDefined();
    expect(insFiltered.ads).toHaveLength(0);
    expect(insFiltered.estimatedReach).toBeNull();
    expect(insFiltered.linkedOffers.map((o) => o.id)).toEqual([linkedOfferId]);

    // Valid numeric 0 reach is preserved on zeroCamp!
    const zeroFiltered = filtered!.campaigns.find((c) => c.id === zeroCamp.id)!;
    expect(zeroFiltered.ads[0].euTotalReach).toBe(0);
    expect(zeroFiltered.estimatedReach).toBe("0 EU reach");

    // Step 2: Clear adTopicFilter and regroup -> ins-85k rehydrates ALL enriched fields & restores 85k EU reach!
    await updateBrandOverrides(proj.id, bId, { adTopicFilter: null }, db);
    const restored = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(restored!.totalAdsGrouped).toBe(3);

    const insRestored = restored!.campaigns.find((c) => c.id === insCamp.id)!;
    expect(insRestored.ads).toHaveLength(1);
    expect(insRestored.ads[0].euTotalReach).toBe(85000);
    expect(insRestored.ads[0].imageUrls).toEqual([
      "https://scontent.xx.fbcdn.net/v/ins_thumb.jpg",
    ]);
    expect(insRestored.ads[0].euDemographics?.summary).toBe(
      "54% Male · 48% ages 25–44"
    );
    expect(insRestored.estimatedReach).toBe("85k EU reach");
    expect(insRestored.linkedOffers.map((o) => o.id)).toEqual([linkedOfferId]);
  });

  // =========================================================================
  // 7. Regression P1 #3: Embedded tracker domains, HTML tags & surrogate-pair emoji safety
  // =========================================================================

  it("P1 #3: strips embedded tracker domains, HTML tags, and emojis cleanly without UTF-16 surrogate corruption in titles and keyMessage", () => {
    expect(
      isCleanCampaignTitleCandidate("ad.doubleclick.net | Découvrez nos cartes")
    ).toBe(false);
    expect(
      isCleanCampaignTitleCandidate("Voir l.facebook.com/l.php maintenant")
    ).toBe(false);
    expect(
      isCleanCampaignTitleCandidate("<b>Nouvelle carte</b>")
    ).toBe(false);

    const drafts = clusterAdsIntoCampaignDrafts([
      {
        adArchiveId: "emb-1",
        headline: "ad.doubleclick.net | Découvrez nos cartes",
        body: "<b>Profitez</b> de nos services via l.facebook.com/l.php dès aujourd'hui.",
        ctaText: "Voir",
        platforms: ["facebook"],
        startDate: "2026-12-01T00:00:00.000Z",
        snapshotUrl: null,
      },
      {
        adArchiveId: "emb-2",
        headline: "Voir l.facebook.com/l.php maintenant",
        body: "🚀 Paiement sans contact rapide et fluide sur mobile.",
        ctaText: "Découvrir",
        platforms: ["instagram"],
        startDate: "2026-12-02T00:00:00.000Z",
        snapshotUrl: null,
      },
      {
        adArchiveId: "emb-3",
        headline: "Meta",
        body: "🚀 <strong>Application mobile nouvelle génération</strong> pour gérer votre budget.",
        ctaText: "Installer",
        platforms: ["facebook"],
        startDate: "2026-12-03T00:00:00.000Z",
        snapshotUrl: null,
      },
    ]);

    const d1 = drafts.find((d) => d.ads.some((a) => a.adArchiveId === "emb-1"))!;
    expect(d1.name).toBe("Découvrez nos cartes");
    expect(d1.keyMessage).not.toMatch(/doubleclick|facebook\.com|<b>|<\/b>/i);

    const d2 = drafts.find((d) => d.ads.some((a) => a.adArchiveId === "emb-2"))!;
    expect(d2.name).toBe("Voir maintenant");
    expect(d2.name).not.toMatch(/facebook\.com|l\.php/i);
    expect(d2.keyMessage).not.toMatch(/facebook\.com|l\.php/i);

    const d3 = drafts.find((d) => d.ads.some((a) => a.adArchiveId === "emb-3"))!;
    expect(d3.name).toBe("Application mobile nouvelle génération pour gérer votre budget");
    expect(d3.name).not.toContain("\uFFFD");
    expect(d3.name).not.toMatch(/[\uD800-\uDFFF]/);
    expect(d3.keyMessage).not.toMatch(/<strong>|<\/strong>|\uFFFD/);
    expect(d3.keyMessage).not.toMatch(/[\uD800-\uDFFF]/);
  });

  // =========================================================================
  // 8. Regression P1 #4: Legacy mixed bucket splits into distinct themes instead of overwriting twice
  // =========================================================================

  it("P1 #4: partitions a legacy Meta folder with two distinct themes into separate campaigns while preserving each ad's enrichment", async () => {
    const proj = await createProject(
      {
        name: "P1 #4 Legacy Split Test",
        country: "FR",
        brands: [{ domain: "bank.fr", name: "Bank FR" }],
      },
      db
    );
    const bId = proj.brands[0].id;
    const now = new Date().toISOString();

    // Seed ONE legacy "Meta" auto folder containing BOTH a Savings/Livret ad (30k) and a Credit ad (50k)
    await db.insert(campaigns).values({
      id: crypto.randomUUID(),
      brandId: bId,
      name: "Meta",
      status: "active",
      objective: "Brand & acquisition",
      targetAudience: "",
      keyMessage: "",
      ctaText: "",
      landingUrl: null,
      startDate: null,
      endDate: null,
      estimatedReach: "80k EU reach",
      sourceType: "treg_meta_ads",
      adsJson: JSON.stringify([
        {
          adArchiveId: "leg-livret",
          headline: "Livret Épargne",
          body: "Faites fructifier votre épargne avec notre livret.",
          ctaText: "Découvrir",
          platforms: ["facebook"],
          startDate: "2026-11-10T00:00:00.000Z",
          snapshotUrl: null,
          euTotalReach: 30000,
        },
        {
          adArchiveId: "leg-credit",
          headline: "Crédit Immobilier",
          body: "Simulez votre prêt immobilier en 2 minutes.",
          ctaText: "Simuler",
          platforms: ["instagram"],
          startDate: "2026-11-12T00:00:00.000Z",
          snapshotUrl: null,
          euTotalReach: 50000,
        },
      ]),
      lockedFieldsJson: "[]",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: now,
    });

    await insertPaidAdsObservation(db, proj.id, bId, [
      {
        adArchiveId: "leg-livret",
        headline: "Livret Épargne",
        body: "Faites fructifier votre épargne avec notre livret.",
        ctaText: "Découvrir",
        platforms: ["facebook"],
        startDate: "2026-11-10T00:00:00.000Z",
        snapshotUrl: null,
      },
      {
        adArchiveId: "leg-credit",
        headline: "Crédit Immobilier",
        body: "Simulez votre prêt immobilier en 2 minutes.",
        ctaText: "Simuler",
        platforms: ["instagram"],
        startDate: "2026-11-12T00:00:00.000Z",
        snapshotUrl: null,
      },
    ]);

    const grouped = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(grouped!.campaigns).toHaveLength(2);

    const savings = grouped!.campaigns.find((c) => c.name === "Savings & Investing")!;
    const credit = grouped!.campaigns.find((c) => c.name === "Credit & Lending")!;
    expect(savings).toBeDefined();
    expect(credit).toBeDefined();

    // Each folder has ONLY its own partitioned card AND retains its enriched reach & aggregate estimatedReach!
    expect(savings.ads.map((a) => a.adArchiveId)).toEqual(["leg-livret"]);
    expect(savings.ads[0].euTotalReach).toBe(30000);
    expect(savings.estimatedReach).toBe("30k EU reach");

    expect(credit.ads.map((a) => a.adArchiveId)).toEqual(["leg-credit"]);
    expect(credit.ads[0].euTotalReach).toBe(50000);
    expect(credit.estimatedReach).toBe("50k EU reach");
  });

  // =========================================================================
  // 9. Regression P1 #5 & P1 #6: Empty HTTP 200 `{}` advances batches; nested quota errors never cached
  // =========================================================================

  it("P1 #5 & P1 #6: marks empty HTTP 200 {} responses unavailable and advances batches until cache expiry; rejects nested quota error envelopes without caching", async () => {
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: "treg_live_p1_56" },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "P1 #5 #6 Batch Edge Cases",
        country: "FR",
        brands: [{ domain: "bank.fr", name: "Bank FR" }],
      },
      db
    );
    const bId = proj.brands[0].id;

    await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Campaign Empty 200",
        sourceType: "treg_meta_ads",
        ads: [
          {
            adArchiveId: "ad-empty-200",
            headline: "Empty",
            body: "No EU data",
            ctaText: "Voir",
            platforms: ["facebook"],
            startDate: "2026-12-01T00:00:00.000Z",
            snapshotUrl: null,
            impressionRank: 1,
            isEuDsaEligible: true,
          },
        ],
      },
      db
    );

    await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Campaign Valid Zero Reach",
        sourceType: "treg_meta_ads",
        ads: [
          {
            adArchiveId: "ad-zero-reach",
            headline: "Zero reach",
            body: "EU eligible with 0 reach",
            ctaText: "Voir",
            platforms: ["facebook"],
            startDate: "2026-12-02T00:00:00.000Z",
            snapshotUrl: null,
            impressionRank: 2,
            isEuDsaEligible: true,
          },
        ],
      },
      db
    );

    await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "Campaign Nested Quota",
        sourceType: "treg_meta_ads",
        ads: [
          {
            adArchiveId: "ad-nested-quota",
            headline: "Nested quota",
            body: "Will hit nested quota error",
            ctaText: "Voir",
            platforms: ["facebook"],
            startDate: "2026-12-03T00:00:00.000Z",
            snapshotUrl: null,
            impressionRank: 3,
            isEuDsaEligible: true,
          },
        ],
      },
      db
    );

    const seenIds: string[] = [];
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const id = new URL(String(url)).searchParams.get("id") || "";
      seenIds.push(id);
      if (id === "ad-empty-200") {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (id === "ad-zero-reach") {
        return new Response(JSON.stringify(buildEuDsaResponsePayload(0)), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (id === "ad-nested-quota") {
        return new Response(
          JSON.stringify({ error: { message: "Daily quota exceeded" } }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ body: { error: "daily_quota_exceeded" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    // Batch 1 (limit: 1): hits ad-empty-200 -> marked "unavailable", NOT "enriched"!
    const b1 = await enrichBrandCampaignsEuReachBatch(
      proj.id,
      bId,
      { limit: 1 },
      {
        db,
        env,
        dataDir,
        fetchOptions: { dnsLookup: publicLookup, fetchImpl: mockFetch as unknown as typeof fetch },
      }
    );
    expect(b1!.enrichedCampaignCount).toBe(0);
    expect(b1!.unavailableCampaignCount).toBe(1);
    expect(b1!.results.find((r) => r.campaignName === "Campaign Empty 200")?.status).toBe(
      "unavailable"
    );
    expect(b1!.remainingUnenrichedCount).toBe(2);

    // Batch 2 (limit: 1): skips cached unavailable ad-empty-200 (0 calls for it!) and advances to ad-zero-reach!
    seenIds.length = 0;
    const b2 = await enrichBrandCampaignsEuReachBatch(
      proj.id,
      bId,
      { limit: 1 },
      {
        db,
        env,
        dataDir,
        fetchOptions: { dnsLookup: publicLookup, fetchImpl: mockFetch as unknown as typeof fetch },
      }
    );
    expect(seenIds).toEqual(["ad-zero-reach"]);
    expect(b2!.skippedUnavailableCount).toBe(1);
    expect(b2!.enrichedCampaignCount).toBe(1);
    const zeroCampAfter = b2!.campaigns.find(
      (c) => c.name === "Campaign Valid Zero Reach"
    )!;
    expect(zeroCampAfter.ads[0].euTotalReach).toBe(0);
    expect(zeroCampAfter.estimatedReach).toBe("0 EU reach");

    // Batch 3 (limit: 2): hits nested HTTP 200 {"error":{"message":"Daily quota exceeded"}} -> stops gracefully with quotaReached: true and NEVER caches it!
    seenIds.length = 0;
    const b3 = await enrichBrandCampaignsEuReachBatch(
      proj.id,
      bId,
      { limit: 2 },
      {
        db,
        env,
        dataDir,
        fetchOptions: { dnsLookup: publicLookup, fetchImpl: mockFetch as unknown as typeof fetch },
      }
    );
    expect(seenIds).toEqual(["ad-nested-quota"]);
    expect(b3!.costUsd).toBe(0);
    expect(b3!.quotaReached).toBe(true);
    expect(b3!.enrichedCampaignCount).toBe(0);
    expect(
      b3!.results.find((r) => r.campaignName === "Campaign Nested Quota")?.status
    ).toBe("stopped_quota");

    // Confirm nested quota error was NEVER cached in collector_cache
    const nestedCacheRows = await db
      .select()
      .from(collectorCache)
      .where(eq(collectorCache.cacheKey, makeAdDetailsCacheKey("ad-nested-quota")));
    expect(nestedCacheRows).toHaveLength(0);

    // Also verify {"body":{"error":"daily_quota_exceeded"}} throws TregFreeQuotaExceededError and is NEVER cached
    await expect(
      fetchAdEuDsaDetails("ad-body-quota", {
        db,
        env,
        dataDir,
        fetchOptions: { dnsLookup: publicLookup, fetchImpl: mockFetch as unknown as typeof fetch },
      })
    ).rejects.toThrow(TregFreeQuotaExceededError);
    const bodyQuotaCacheRows = await db
      .select()
      .from(collectorCache)
      .where(eq(collectorCache.cacheKey, makeAdDetailsCacheKey("ad-body-quota")));
    expect(bodyQuotaCacheRows).toHaveLength(0);

    // Expire ad-empty-200 cache row -> becomes eligible again in next batch!
    await db
      .update(collectorCache)
      .set({ expiresAt: "2020-01-01T00:00:00.000Z" })
      .where(eq(collectorCache.cacheKey, makeAdDetailsCacheKey("ad-empty-200")));
    seenIds.length = 0;
    const b4 = await enrichBrandCampaignsEuReachBatch(
      proj.id,
      bId,
      { limit: 1 },
      {
        db,
        env,
        dataDir,
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: vi.fn(async (url: string | URL | Request) => {
            seenIds.push(new URL(String(url)).searchParams.get("id") || "");
            return new Response(JSON.stringify(buildEuDsaResponsePayload(12000)), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }) as unknown as typeof fetch,
        },
      }
    );
    expect(seenIds).toEqual(["ad-empty-200"]);
    expect(b4!.enrichedCampaignCount).toBe(1);
    expect(b4!.campaigns.find((c) => c.name === "Campaign Empty 200")?.estimatedReach).toBe(
      "12k EU reach"
    );
  });
});
