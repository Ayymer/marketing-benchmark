import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { initDatabase, type AppDb } from "@/db";
import { collectorCache, observations } from "@/db/schema";
import { createProject } from "@/lib/projects/service";
import { VaultUnavailableError } from "@/lib/vault/key-provider";
import {
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";
import {
  SCRAPECREATORS_TREG_ENDPOINT,
  TregPolicyError,
  verifyFreshTregPrice,
} from "@/lib/treg/pricing";
import {
  executeTregMetaAdsEnrichment,
  parseTregAdvertiserPayload,
  quoteTregMetaAdsEnrichment,
} from "@/lib/treg/connector";
import {
  enrichCampaignEuReach,
  fetchAdEuDsaDetails,
  makeAdDetailsCacheKey,
  parseTregAdDetailsPayload,
  TREG_AD_DETAILS_FREE_ENDPOINT,
} from "@/lib/treg/ad-details";
import {
  createBrandCampaign,
  groupImportedAdsIntoCampaigns,
  updateBrandCampaign,
  type CampaignAdCard,
  type CampaignRecord,
} from "@/lib/workspace/campaigns-service";
import {
  analyzeCampaign,
  classifyCampaignIntent,
  computeAggressiveness,
  computeLongevity,
  deduplicateCampaignAds,
  estimateEuInvestment,
  sortAnalyzedCampaigns,
  summarizeCampaignPortfolio,
} from "@/lib/workspace/campaign-insights";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function buildScrapeCreators28AdsPayload() {
  const results = Array.from({ length: 28 }, (_, idx) => {
    const n = idx + 1;
    const isApp = n <= 16;
    const isPromo = n > 16 && n <= 23;
    const collationGroup = isApp
      ? `col_app_${Math.ceil(n / 4)}`
      : isPromo
        ? "col_promo_1"
        : `col_edu_${n}`;

    return {
      ad_archive_id: `8800000000${String(n).padStart(2, "0")}`,
      collation_id: collationGroup,
      collation_count: isApp ? 4 : isPromo ? 7 : 1,
      start_date_string:
        n <= 5
          ? "2026-11-20T08:00:00.000Z"
          : n <= 20
            ? "2026-12-10T08:00:00.000Z"
            : "2026-12-22T08:00:00.000Z",
      publisher_platform:
        n % 3 === 0
          ? ["FACEBOOK", "INSTAGRAM", "THREADS"]
          : ["FACEBOOK", "INSTAGRAM"],
      is_aaa_eligible: true,
      url: `https://www.facebook.com/ads/library/?id=8800000000${String(n).padStart(2, "0")}`,
      snapshot: {
        display_format: n % 2 === 0 ? "DCO" : "VIDEO",
        title:
          n % 2 === 0
            ? "{{product.name}}"
            : isApp
              ? "Ouvrez votre compte BoursoBank"
              : isPromo
                ? "Jusqu'à 150€ offerts"
                : "Investissez avec le PEA BoursoBank",
        body: {
          text: isApp
            ? "La banque la moins chère depuis 17 ans. Ouvrez votre compte mobile en 5 minutes."
            : isPromo
              ? "Offre de bienvenue exceptionnelle : jusqu'à 150€ offerts pour toute ouverture."
              : "Découvrez le PEA et le PER BoursoBank sans frais cachés.",
        },
        cta_text: isApp
          ? "Install Now"
          : isPromo
            ? "En profiter"
            : "En savoir plus",
        link_url: isApp
          ? "https://play.google.com/store/apps/details?id=com.boursorama.android.clients"
          : isPromo
            ? "https://www.boursobank.com/offre-bienvenue"
            : "https://www.boursobank.com/bourse/pea",
        cards:
          n % 2 === 0
            ? [
                {
                  title: isApp
                    ? "Appli BoursoBank — Compte 0€"
                    : "Pink Weekend 150€ offerts",
                  body: "Carte gratuite et zéro frais à l'étranger.",
                  resized_image_url: `https://scontent.xx.fbcdn.net/v/ad_${n}_resized.jpg`,
                  original_image_url: `https://scontent.xx.fbcdn.net/v/ad_${n}_orig.jpg`,
                  video_preview_image_url:
                    n === 2
                      ? "https://scontent.xx.fbcdn.net/v/ad_2_vid_preview.jpg"
                      : undefined,
                },
              ]
            : [],
        images:
          n === 1
            ? [{ resized_image_url: "https://scontent.xx.fbcdn.net/v/img_1.jpg" }]
            : [],
        videos:
          n % 2 === 1
            ? [
                {
                  video_preview_image_url: `https://scontent.xx.fbcdn.net/v/vid_${n}.jpg`,
                },
              ]
            : [],
      },
    };
  });

  return {
    results,
    total_count: 28,
    has_more: false,
  };
}

describe("Campaigns Insights, ScrapeCreators Parser & Free EU DSA Reach", () => {
  let tmpDir: string;
  let dataDir: string;
  let db: AppDb;
  let closeSqlite: () => void;
  let validMasterKeyHex: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-camp-insights-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const initialized = initDatabase(path.join(dataDir, "benchmark.db"));
    db = initialized.db;
    closeSqlite = () => initialized.sqlite.close();
    validMasterKeyHex = crypto.randomBytes(32).toString("hex");
  });

  afterEach(() => {
    closeSqlite();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. ScrapeCreators company ads parsing (all 28 ads preserved + rich fields)
  // =========================================================================

  it("parses all 28 ScrapeCreators ads without 10-ad truncation, extracting DCO cards, collation IDs, EU DSA eligibility, landingUrl & impressionRank", async () => {
    const payload = buildScrapeCreators28AdsPayload();
    const parsed = parseTregAdvertiserPayload(
      JSON.stringify(payload),
      { country: "FR", metaPageId: "132746953466063" },
      "call_sc_28",
      "confirmed",
      {
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
        sortedByImpressions: true,
        costSource: "provider_header",
      }
    );

    expect(parsed.adsReturned).toBe(28);
    expect(parsed.activeAdCount).toBe(28);
    expect(parsed.sampleAds).toHaveLength(28);
    expect(parsed.completeAdIds).toHaveLength(28);

    // Check ad #2 (DCO card with template placeholder title falling back to cards[0].title)
    const ad2 = parsed.sampleAds![1];
    expect(ad2.adArchiveId).toBe("880000000002");
    expect(ad2.displayFormat).toBe("DCO");
    expect(ad2.collationId).toBe("col_app_1");
    expect(ad2.collationCount).toBe(4);
    expect(ad2.headline).toBe("Appli BoursoBank — Compte 0€");
    expect(ad2.imageUrls).toEqual([
      "https://scontent.xx.fbcdn.net/v/ad_2_resized.jpg",
    ]);
    expect(ad2.videoPreviewUrl).toBe(
      "https://scontent.xx.fbcdn.net/v/ad_2_vid_preview.jpg"
    );
    expect(ad2.landingUrl).toBe(
      "https://play.google.com/store/apps/details?id=com.boursorama.android.clients"
    );
    expect(ad2.snapshotUrl).toBe(
      "https://www.facebook.com/ads/library/?id=880000000002"
    );
    expect(ad2.isEuDsaEligible).toBe(true);
    expect(ad2.impressionRank).toBe(2);

    // Check ad #28 (preserved past old 10-item cap!)
    const ad28 = parsed.sampleAds![27];
    expect(ad28.adArchiveId).toBe("880000000028");
    expect(ad28.impressionRank).toBe(28);
    expect(ad28.landingUrl).toBe("https://www.boursobank.com/bourse/pea");

    // End-to-end metered quote & execute on allowlisted ScrapeCreators endpoint ($0.00188/call)
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    const secretToken = "treg_live_sc_test_4455";
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: secretToken },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "ScrapeCreators Live Flow",
        country: "FR",
        brands: [
          {
            domain: "boursobank.com",
            name: "BoursoBank",
            overrides: { metaPageId: "132746953466063" },
          },
        ],
      },
      db
    );
    const bId = proj.brands[0].id;

    // Verify verified-fixed fallback works cleanly when catalog page returns 404 (no network error)
    const verifiedPrice = await verifyFreshTregPrice(SCRAPECREATORS_TREG_ENDPOINT, {
      fetchOptions: {
        dnsLookup: publicLookup,
        fetchImpl: vi.fn(async () => new Response("Not Found", { status: 404 })) as unknown as typeof fetch,
      },
    });
    expect(verifiedPrice.unitPriceUsd).toBe(0.00188);
    expect(verifiedPrice.unitPriceMicro).toBe(1880);

    const scPriceFetcher = async () => ({
      endpoint: SCRAPECREATORS_TREG_ENDPOINT,
      unitPriceUsd: 0.00188,
      pricingModel: "fixed_per_call" as const,
      sourceUrl: "https://treg.to/catalog/scrapecreators/v1-facebook-adlibrary-company-ads",
      verifiedAt: new Date().toISOString(),
    });

    // Include a >500KB body (padding harmless field) to prove maxBytes=1_500_000 works without truncation!
    const largePayload = {
      ...payload,
      debug_padding: "P".repeat(520_000),
    };

    const capturedRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    const scFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      capturedRequests.push({
        url: String(url),
        headers: (init?.headers as Record<string, string>) || {},
      });
      return new Response(JSON.stringify(largePayload), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-treg-cost-micro": "1880",
          "x-treg-call-id": "call_sc_live_1",
        },
      });
    });

    const quote = await quoteTregMetaAdsEnrichment(
      {
        projectId: proj.id,
        brandIds: [bId],
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
      },
      { db, env, dataDir, priceFetcher: scPriceFetcher }
    );
    expect(quote.unitPriceUsd).toBe(0.00188);
    expect(quote.quotedTotalUsd).toBe(0.00188);

    const exec = await executeTregMetaAdsEnrichment(
      {
        projectId: proj.id,
        approvalTokenId: quote.approvalTokenId,
        brandIds: [bId],
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
      },
      {
        db,
        env,
        dataDir,
        priceFetcher: scPriceFetcher,
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: scFetch as unknown as typeof fetch,
        },
      }
    );

    expect(exec.costStatus).toBe("confirmed");
    expect(exec.actualCostUsd).toBe(0.00188);
    expect(exec.results[0].adsReturned).toBe(28);
    expect(capturedRequests).toHaveLength(1);

    const reqUrl = new URL(capturedRequests[0].url);
    expect(reqUrl.origin + reqUrl.pathname).toBe(
      `https://treg.to/call/${SCRAPECREATORS_TREG_ENDPOINT}`
    );
    expect(reqUrl.searchParams.get("pageId")).toBe("132746953466063");
    expect(reqUrl.searchParams.get("country")).toBe("FR");
    expect(reqUrl.searchParams.get("status")).toBe("ACTIVE");
    expect(reqUrl.searchParams.get("sort_by")).toBe("total_impressions");
    expect(capturedRequests[0].headers["X-Treg-Token"]).toBe(secretToken);

    // Grouping imported ads preserves all 28 ads in campaigns
    const grouped = await groupImportedAdsIntoCampaigns(proj.id, bId, db);
    expect(grouped?.totalAdsGrouped).toBe(28);
    const obsRows = await db
      .select()
      .from(observations)
      .where(eq(observations.runId, exec.runId));
    expect(JSON.parse(obsRows[0].typedValueJson).sampleAds).toHaveLength(28);
  });

  // =========================================================================
  // 2. Free EU DSA ad-detail lookup + 24h cache + human-lock preservation
  // =========================================================================

  it("looks up free EU DSA reach & demographics with strict redirect/origin guards, 24h SQLite cache, and campaign persistence", async () => {
    const euDsaPayload = {
      body: {
        aaa_info: {
          eu_total_reach: 2232051,
          payer_beneficiary_data: [
            { payer: "BOURSORAMA SA", beneficiary: "BoursoBank" },
          ],
          location_audience: [
            { name: "France", excluded: false },
            { name: "Belgium", excluded: true },
          ],
          gender_audience: "All",
          age_audience: { min: 18, max: 65 },
          age_country_gender_reach_breakdown: [
            {
              country: "FR",
              age_gender_breakdowns: [
                { age_range: "18-24", male: 180000, female: 120000, unknown: 0 },
                { age_range: "25-34", male: 390000, female: 230000, unknown: 0 },
                { age_range: "35-44", male: 340000, female: 200000, unknown: 0 },
                { age_range: "45-54", male: 260000, female: 170000, unknown: 0 },
                { age_range: "55-64", male: 190000, female: 150000, unknown: 0 },
              ],
            },
          ],
        },
        snapshot: {
          display_format: "DCO",
          cards: [
            {
              resized_image_url: "https://scontent.xx.fbcdn.net/v/backfilled_card.jpg",
              video_preview_image_url: "https://scontent.xx.fbcdn.net/v/backfilled_vid.jpg",
            },
          ],
        },
      },
    };

    // Pure parser verification
    const parsedDetails = parseTregAdDetailsPayload(
      JSON.stringify(euDsaPayload),
      "1234567890"
    );
    expect(parsedDetails.euTotalReach).toBe(2232051);
    expect(parsedDetails.euTargetSummary).toEqual({
      locations: ["France"],
      ageMin: 18,
      ageMax: 65,
      gender: "All",
      payer: "BOURSORAMA SA",
    });
    expect(parsedDetails.euDemographics?.malePct).toBe(61);
    expect(parsedDetails.euDemographics?.topAgeRange).toBe("25–44");
    expect(parsedDetails.euDemographics?.topAgePct).toBe(52);
    expect(parsedDetails.euDemographics?.summary).toBe(
      "61% Male · 52% ages 25–44"
    );
    expect(parsedDetails.imageUrls).toEqual([
      "https://scontent.xx.fbcdn.net/v/backfilled_card.jpg",
    ]);
    expect(parsedDetails.videoPreviewUrl).toBe(
      "https://scontent.xx.fbcdn.net/v/backfilled_vid.jpg"
    );
    expect(parsedDetails.displayFormat).toBe("DCO");

    // Vault fail-closed checks
    const missingKeyFile = path.join(tmpDir, "missing.key");
    await expect(
      fetchAdEuDsaDetails("1234567890", {
        db,
        env: {},
        dataDir,
        defaultKeyFile: missingKeyFile,
      })
    ).rejects.toThrow(VaultUnavailableError);

    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await expect(
      fetchAdEuDsaDetails("1234567890", {
        db,
        env,
        dataDir,
        defaultKeyFile: missingKeyFile,
      })
    ).rejects.toThrow(TregPolicyError);

    const token = "treg_live_eu_dsa_secret_9001";
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token },
      { db, env, dataDir }
    );

    // 3xx redirect MUST be rejected immediately (maxRedirects: 0, 1 request total)
    const redirectFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://evil.example/steal" },
      })
    );
    await expect(
      fetchAdEuDsaDetails("1234567890", {
        db,
        env,
        dataDir,
        fetchOptions: {
          dnsLookup: publicLookup,
          maxRedirects: 5, // Must be overridden to 0!
          fetchImpl: redirectFetch as unknown as typeof fetch,
        },
      })
    ).rejects.toThrow(/Redirects are disabled/i);
    expect(redirectFetch).toHaveBeenCalledTimes(1);

    // Live lookup -> caches 24h in collector_cache -> second lookup hits cache with 0 network calls
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    const okFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenHeaders = (init?.headers as Record<string, string>) || {};
      return new Response(JSON.stringify(euDsaPayload), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-treg-call-id": "free_eu_call_1",
        },
      });
    });

    const first = await fetchAdEuDsaDetails("1234567890", {
      db,
      env,
      dataDir,
      fetchOptions: {
        dnsLookup: publicLookup,
        fetchImpl: okFetch as unknown as typeof fetch,
      },
    });
    expect(first.cached).toBe(false);
    expect(first.details.euTotalReach).toBe(2232051);
    expect(seenUrl).toBe(
      `https://treg.to/call/${TREG_AD_DETAILS_FREE_ENDPOINT}?id=1234567890`
    );
    expect(seenHeaders["X-Treg-Token"]).toBe(token);
    expect(okFetch).toHaveBeenCalledTimes(1);

    // Confirm row exists in collector_cache
    const cacheKey = makeAdDetailsCacheKey("1234567890");
    const cacheRows = await db
      .select()
      .from(collectorCache)
      .where(eq(collectorCache.cacheKey, cacheKey));
    expect(cacheRows).toHaveLength(1);

    // Second call hits 24h cache with ZERO network calls
    const second = await fetchAdEuDsaDetails("1234567890", {
      db,
      env,
      dataDir,
      fetchOptions: {
        dnsLookup: publicLookup,
        fetchImpl: okFetch as unknown as typeof fetch,
      },
    });
    expect(second.cached).toBe(true);
    expect(second.details.euTotalReach).toBe(2232051);
    expect(okFetch).toHaveBeenCalledTimes(1);

    // Campaign enrichment: persists onto ads_json, updates estimatedReach when unlocked, respects human lock!
    const proj = await createProject(
      {
        name: "EU Reach Campaign Persist",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const bId = proj.brands[0].id;
    const camp = await createBrandCampaign(
      proj.id,
      bId,
      {
        name: "App Install Push",
        sourceType: "treg_meta_ads",
        ads: [
          {
            adArchiveId: "1234567890",
            headline: "Ouvrez votre compte",
            body: "Compte gratuit",
            ctaText: "Install Now",
            platforms: ["facebook", "instagram"],
            startDate: "2026-11-23T08:00:00.000Z",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=1234567890",
            impressionRank: 1,
          },
        ],
      },
      db
    );

    const enriched = await enrichCampaignEuReach(proj.id, bId, camp!.id, {
      db,
      env,
      dataDir,
      fetchOptions: {
        dnsLookup: publicLookup,
        fetchImpl: okFetch as unknown as typeof fetch,
      },
    });
    expect(enriched?.enrichedCount).toBe(1);
    expect(enriched?.cachedCount).toBe(1); // Reused 24h SQLite cache!
    expect(enriched?.updatedEstimatedReach).toBe(true);
    expect(enriched?.campaign.estimatedReach).toBe("2.2M EU reach");
    expect(enriched?.campaign.ads[0].euTotalReach).toBe(2232051);
    expect(enriched?.campaign.ads[0].imageUrls).toEqual([
      "https://scontent.xx.fbcdn.net/v/backfilled_card.jpg",
    ]);

    // Human edits estimatedReach -> locked -> subsequent enrich MUST NOT overwrite estimatedReach!
    await updateBrandCampaign(
      proj.id,
      bId,
      camp!.id,
      { estimatedReach: "HUMAN CURATED REACH" },
      db
    );
    const enrichedLocked = await enrichCampaignEuReach(proj.id, bId, camp!.id, {
      db,
      env,
      dataDir,
      fetchOptions: {
        dnsLookup: publicLookup,
        fetchImpl: okFetch as unknown as typeof fetch,
      },
    });
    expect(enrichedLocked?.updatedEstimatedReach).toBe(false);
    expect(enrichedLocked?.campaign.estimatedReach).toBe("HUMAN CURATED REACH");
  });

  // =========================================================================
  // 3. Variant deduplication, intent, aggressiveness, longevity & honest spend math
  // =========================================================================

  it("deduplicates 28 ads into clean clusters, classifies intent, scores aggressiveness transparently, computes longevity & never fabricates EU spend", () => {
    const now = new Date("2026-12-28T12:00:00.000Z");

    // Build 28 ads that collapse into 6 unique clusters (via collationId & normalized copy)
    const twentyEightAds: CampaignAdCard[] = [
      // 10 variants sharing collationId "col-1"
      ...Array.from({ length: 10 }, (_, i) => ({
        adArchiveId: `a_${i + 1}`,
        headline: "Ouvrez votre compte en ligne",
        body: "Pour les grands voyageurs",
        ctaText: "Install Now",
        platforms: i % 2 === 0 ? ["facebook", "instagram"] : ["instagram", "threads"],
        startDate: i === 0 ? "2026-11-23T08:00:00.000Z" : "2026-12-20T08:00:00.000Z",
        snapshotUrl: `https://www.facebook.com/ads/library/?id=a_${i + 1}`,
        landingUrl: "https://play.google.com/store/apps/details?id=com.bourso",
        collationId: "col-1",
        impressionRank: i + 1,
      })),
      // 8 variants without collationId, identical normalized headline+body+CTA
      ...Array.from({ length: 8 }, (_, i) => ({
        adArchiveId: `b_${i + 1}`,
        headline: "Ouvrez votre Compte  Mobile!",
        body: "Zero frais a l'etranger.",
        ctaText: "Install Now",
        platforms: ["facebook"],
        startDate: "2026-12-18T08:00:00.000Z",
        snapshotUrl: `https://www.facebook.com/ads/library/?id=b_${i + 1}`,
        impressionRank: 11 + i,
      })),
      // 10 more ads across 4 distinct copies (3 + 3 + 2 + 2)
      ...Array.from({ length: 10 }, (_, i) => {
        const group = i < 3 ? 1 : i < 6 ? 2 : i < 8 ? 3 : 4;
        return {
          adArchiveId: `c_${i + 1}`,
          headline: `Creative Angle ${group}`,
          body: `Unique body copy ${group}`,
          ctaText: "Install Now",
          platforms: ["facebook", "instagram"],
          startDate: "2026-12-01T08:00:00.000Z",
          snapshotUrl: `https://www.facebook.com/ads/library/?id=c_${i + 1}`,
        };
      }),
    ];

    const clusters = deduplicateCampaignAds(twentyEightAds);
    expect(twentyEightAds).toHaveLength(28);
    expect(clusters).toHaveLength(6);
    expect(clusters[0].variantCount).toBe(10);
    expect(clusters[0].platforms).toEqual(["facebook", "instagram", "threads"]);
    expect(clusters[0].earliestStartDate).toBe("2026-11-23T08:00:00.000Z");
    expect(clusters[0].latestStartDate).toBe("2026-12-20T08:00:00.000Z");
    expect(clusters[0].bestImpressionRank).toBe(1);
    expect(clusters[1].variantCount).toBe(8);

    // Intent classification
    const baseCamp = {
      name: "",
      objective: "",
      keyMessage: "",
      ctaText: "",
      landingUrl: null as string | null,
      linkedOffers: [],
    };
    expect(
      classifyCampaignIntent(
        {
          ...baseCamp,
          name: "Mobile Growth",
          ctaText: "Install Now",
          landingUrl: "https://play.google.com/store/apps/details?id=com.bourso",
        },
        []
      ).intent
    ).toBe("App Acquisition");
    expect(
      classifyCampaignIntent(
        {
          ...baseCamp,
          name: "Pink Weekend",
          keyMessage: "Jusqu'à 150€ offerts pour l'ouverture d'un compte",
          ctaText: "En profiter",
        },
        []
      ).intent
    ).toBe("Promo / Offer");
    expect(
      classifyCampaignIntent(
        {
          ...baseCamp,
          name: "PEA & PER",
          keyMessage: "Investissez en Bourse avec le PEA BoursoBank",
          ctaText: "En savoir plus",
        },
        []
      ).intent
    ).toBe("Product Education");
    expect(
      classifyCampaignIntent(
        {
          ...baseCamp,
          name: "Trust Campaign",
          keyMessage: "Elue banque la plus recommandée par nos clients",
          ctaText: "En savoir plus",
        },
        []
      ).intent
    ).toBe("Brand Awareness");

    // Aggressiveness scoring: High vs Low with transparent inspectable reasons
    const highAgg = computeAggressiveness(
      { name: "App Push", keyMessage: "Compte gratuit", ctaText: "Install Now" },
      twentyEightAds,
      now
    );
    expect(highAgg.level).toBe("High");
    expect(highAgg.signals.variantCount).toBe(28);
    expect(highAgg.signals.platformCount).toBe(3);
    expect(highAgg.signals.recentLaunchCount14d).toBeGreaterThan(3);
    expect(highAgg.reasons).toEqual(
      expect.arrayContaining(["28 variants", "3 platforms", "Install Now"])
    );

    const lowAgg = computeAggressiveness(
      { name: "Brand Film", keyMessage: "Notre vision", ctaText: "En savoir plus" },
      [
        {
          adArchiveId: "solo",
          headline: "Notre vision",
          body: "La confiance au quotidien",
          ctaText: "En savoir plus",
          platforms: ["facebook"],
          startDate: "2026-10-01T08:00:00.000Z",
          snapshotUrl: null,
        },
      ],
      now
    );
    expect(lowAgg.level).toBe("Low");
    expect(lowAgg.signals.variantScore).toBe(0);
    expect(lowAgg.signals.velocityScore).toBe(0);

    // Longevity labels
    expect(
      computeLongevity(
        { startDate: "2026-11-23T08:00:00.000Z", endDate: null, status: "active" },
        [],
        now
      )
    ).toMatchObject({ daysLive: 35, tier: "proven_winner", label: "Proven Winner (30d+)" });

    expect(
      computeLongevity(
        { startDate: "2026-12-10T08:00:00.000Z", endDate: null, status: "active" },
        [],
        now
      )
    ).toMatchObject({ daysLive: 18, tier: "scaling", label: "Scaling (14–29d)" });

    expect(
      computeLongevity(
        { startDate: "2026-12-23T08:00:00.000Z", endDate: null, status: "active" },
        [],
        now
      )
    ).toMatchObject({ daysLive: 5, tier: "fresh_test", label: "Fresh Test (<14d)" });

    // Honest EU-reach spend math (NEVER fabricates euro spend when reach is absent!)
    expect(estimateEuInvestment(null)).toBeNull();
    expect(estimateEuInvestment(undefined)).toBeNull();
    expect(estimateEuInvestment(0)).toBeNull();

    const defaultEst = estimateEuInvestment(2_232_051);
    expect(defaultEst).not.toBeNull();
    // lowEur = Math.round((2232051 * 1.5 / 1000) * 6) = 20088
    // highEur = Math.round((2232051 * 2.2 / 1000) * 14) = 68747
    expect(defaultEst!.lowEur).toBe(20088);
    expect(defaultEst!.highEur).toBe(68747);
    expect(defaultEst!.disclaimer).toContain("Estimate based on EU reach");

    const customEst = estimateEuInvestment(1_000_000, {
      cpmMinEur: 10,
      cpmMaxEur: 20,
    });
    expect(customEst!.lowEur).toBe(15000);
    expect(customEst!.highEur).toBe(44000);

    // Full campaign analysis & portfolio KPI summary + sorting
    const campNoReach: CampaignRecord = {
      id: "c1",
      brandId: "b1",
      name: "App Install Push",
      status: "active",
      objective: "App installs",
      targetAudience: "",
      keyMessage: "Ouvrez votre compte",
      ctaText: "Install Now",
      landingUrl: "https://play.google.com/store/apps/details?id=com.bourso",
      startDate: "2026-11-23T08:00:00.000Z",
      endDate: null,
      estimatedReach: null,
      sourceType: "treg_meta_ads",
      channel: "meta",
      country: "FR",
      format: "image",
      theme: "other",
      targetSegment: "general_brand",
      provenance: "observed",
      confidenceScore: null,
      sourceCitations: [],
      ads: twentyEightAds,
      lockedFields: [],
      linkedOffers: [],
      createdAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:00.000Z",
    };

    const analyzedNoReach = analyzeCampaign(campNoReach, { now });
    expect(analyzedNoReach.euTotalReach).toBeNull();
    expect(analyzedNoReach.investmentEstimate).toBeNull(); // Zero fabricated spend!
    expect(analyzedNoReach.uniqueCreativeCount).toBe(6);
    expect(analyzedNoReach.rawAdCount).toBe(28);

    const campWithReach: CampaignRecord = {
      ...campNoReach,
      id: "c2",
      name: "PEA Education",
      ctaText: "En savoir plus",
      landingUrl: "https://www.boursobank.com/bourse/pea",
      startDate: "2026-12-20T08:00:00.000Z",
      ads: [
        {
          adArchiveId: "pea_1",
          headline: "PEA BoursoBank",
          body: "Investissez sans frais cachés",
          ctaText: "En savoir plus",
          platforms: ["facebook"],
          startDate: "2026-12-20T08:00:00.000Z",
          snapshotUrl: "https://www.facebook.com/ads/library/?id=pea_1",
          euTotalReach: 500_000,
        },
      ],
    };

    const analyzedWithReach = analyzeCampaign(campWithReach, { now });
    expect(analyzedWithReach.euTotalReach).toBe(500_000);
    expect(analyzedWithReach.investmentEstimate?.lowEur).toBe(4500);

    const portfolio = summarizeCampaignPortfolio([analyzedNoReach, analyzedWithReach]);
    expect(portfolio.activeCampaignCount).toBe(2);
    expect(portfolio.uniqueCreativeCount).toBe(7);
    expect(portfolio.rawAdCount).toBe(29);
    expect(portfolio.longestRunning?.campaignId).toBe("c1");
    expect(portfolio.longestRunning?.daysLive).toBe(35);
    expect(portfolio.totalEuReach).toBe(500_000);

    expect(
      sortAnalyzedCampaigns([analyzedNoReach, analyzedWithReach], "eu_reach").map(
        (x) => x.campaign.id
      )
    ).toEqual(["c2", "c1"]);
    expect(
      sortAnalyzedCampaigns([analyzedNoReach, analyzedWithReach], "variants").map(
        (x) => x.campaign.id
      )
    ).toEqual(["c1", "c2"]);
  });
});
