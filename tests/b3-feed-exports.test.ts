import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDbForTests, getDb } from "@/db";
import {
  brandProfiles,
  campaigns,
  externalCommsItems,
  observations,
  offers,
  runs,
  securityIncidentsItems,
} from "@/db/schema";
import { createProject } from "@/lib/projects/service";
import type {
  BrandInput,
  CommsMarTechValue,
  CompanyIdentityValue,
  HomepageMessagingValue,
  MobileAppValue,
  OffersPricingValue,
  RunInputsSnapshot,
} from "@/lib/types";
import {
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";
import { redactSecretValue } from "@/lib/vault/crypto";
import { sanitizeAgentOutput, sanitizeOutboundString } from "@/lib/workspace/agent-sanitizer";
import { saveBrandProfile } from "@/lib/workspace/branding-service";
import { createBrandCampaign } from "@/lib/workspace/campaigns-service";
import { saveManualCapture } from "@/lib/workspace/captures-service";
import {
  createExternalCommsItem,
  createSecurityIncidentItem,
} from "@/lib/workspace/libraries-service";
import {
  createBrandOffer,
  upsertPriceChartItem,
} from "@/lib/workspace/offers-service";
import * as exportRoute from "@/app/api/projects/[id]/export/route";
import * as feedRoute from "@/app/api/projects/[id]/feed/route";

function makeSnapshot(
  projectId: string,
  projectName: string,
  brands: BrandInput[],
  capturedAt: string
): RunInputsSnapshot {
  return {
    projectId,
    projectName,
    country: "FR",
    capturedAt,
    brands: brands.map((b) => ({
      id: b.id,
      domain: b.domain,
      name: b.name,
      aliases: b.aliases,
      overrides: b.overrides,
    })),
  };
}

function countUnescapedPipes(line: string): number {
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "|") {
      let backslashes = 0;
      for (let j = i - 1; j >= 0 && line[j] === "\\"; j--) {
        backslashes++;
      }
      if (backslashes % 2 === 0) count++;
    }
  }
  return count;
}

describe("Slice B3: Cross-Brand Change Feed & 1-Click Work Exports", () => {
  let tmpDir: string;
  let dataDir: string;
  let prevDataDir: string | undefined;
  let prevVaultKey: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR;
    prevVaultKey = process.env.BENCHMARK_VAULT_KEY;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-b3-feed-exports-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    process.env.DATA_DIR = dataDir;
    process.env.BENCHMARK_VAULT_KEY = crypto.randomBytes(32).toString("hex");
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

  async function seedRichProject() {
    const db = getDb();
    const { id: projectId, brands } = await createProject(
      {
        name: "FR Digital Banks Benchmark",
        description: "Quarterly competitive review",
        country: "FR",
        brands: [
          {
            domain: "boursobank.com",
            name: "BoursoBank",
            overrides: {
              entryUrl: "https://www.boursobank.com/",
              legalEntityId: "351058151",
            },
          },
          {
            domain: "fortuneo.fr",
            name: "Fortuneo",
            overrides: {
              entryUrl: "https://www.fortuneo.fr/",
              legalEntityId: "384288890",
            },
          },
        ],
      },
      db,
      { skipEntryUrlDnsCheck: true }
    );

    const [bourso, fortuneo] = brands;
    const run1Id = "run-layer1-001";
    const run2Id = "run-layer1-002";
    const run3Id = "run-layer1-003";

    const snap1 = makeSnapshot(projectId, "FR Digital Banks Benchmark", brands, "2026-04-01T08:00:00.000Z");
    const snap2 = makeSnapshot(projectId, "FR Digital Banks Benchmark", brands, "2026-04-10T08:00:00.000Z");
    const snap3 = makeSnapshot(projectId, "FR Digital Banks Benchmark", brands, "2026-04-15T08:00:00.000Z");

    await db.insert(runs).values([
      {
        id: run1Id,
        projectId,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: JSON.stringify(snap1),
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: JSON.stringify({ totalTasks: 10, completedTasks: 10 }),
        startedAt: "2026-04-01T08:00:00.000Z",
        completedAt: "2026-04-01T08:05:00.000Z",
      },
      {
        id: run2Id,
        projectId,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: JSON.stringify(snap2),
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: JSON.stringify({ totalTasks: 10, completedTasks: 10 }),
        startedAt: "2026-04-10T08:00:00.000Z",
        completedAt: "2026-04-10T08:05:00.000Z",
      },
      {
        id: run3Id,
        projectId,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: JSON.stringify(snap3),
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: JSON.stringify({ totalTasks: 10, completedTasks: 10 }),
        startedAt: "2026-04-15T08:00:00.000Z",
        completedAt: "2026-04-15T08:05:00.000Z",
      },
    ]);

    const boursoMsg1: HomepageMessagingValue = {
      sourceUrl: "https://www.boursobank.com/",
      finalUrl: "https://www.boursobank.com/",
      httpStatus: 200,
      title: "BoursoBank - Banque en ligne",
      metaDescription: "La banque la moins chere",
      h1Claims: ["La banque la moins chere depuis 16 ans"],
      h2Claims: ["Carte gratuite", "Epargne"],
      topCtas: [{ text: "Ouvrir un compte", href: "https://www.boursobank.com/ouvrir" }],
      promoSnippets: ["Jusqu'a 100 EUR offerts"],
      contentHash: "hash-b1",
      capturedAt: "2026-04-01T08:01:00.000Z",
    };

    const boursoMsg2: HomepageMessagingValue = {
      sourceUrl: "https://www.boursobank.com/",
      finalUrl: "https://www.boursobank.com/",
      httpStatus: 200,
      title: "BoursoBank - 150 EUR offerts",
      metaDescription: "La banque la moins chere",
      h1Claims: ["La banque la moins chere depuis 17 ans"],
      h2Claims: ["Carte gratuite", "Epargne"],
      topCtas: [
        { text: "Ouvrir un compte", href: "https://www.boursobank.com/ouvrir" },
        { text: "Profiter de 150 EUR", href: "https://www.boursobank.com/promo" },
      ],
      promoSnippets: ["Jusqu'a 150 EUR offerts"],
      contentHash: "hash-b2",
      capturedAt: "2026-04-10T08:01:00.000Z",
    };

    const boursoApp1: MobileAppValue = {
      country: "FR",
      pinnedAppleAppId: "352915235",
      itunesApiStatus: 200,
      iosApp: {
        matchMethod: "pinned",
        matchScore: 100,
        trackId: 352915235,
        trackName: "BoursoBank",
        bundleId: "com.boursorama.app",
        sellerName: "Boursorama SA",
        sellerUrl: "https://www.boursobank.com/",
        primaryGenre: "Finance",
        rating: 4.7,
        ratingCount: 210000,
        version: "8.1.0",
        currentVersionReleaseDate: "2026-03-20T00:00:00Z",
        formattedPrice: "Gratuit",
        screenshotCount: 6,
        storeUrl: "https://apps.apple.com/fr/app/boursobank/id352915235",
      },
      googlePlayLinkDetected: null,
    };

    const boursoApp2: MobileAppValue = {
      ...boursoApp1,
      iosApp: {
        ...boursoApp1.iosApp!,
        rating: 4.8,
        ratingCount: 225000,
        version: "8.2.0",
        currentVersionReleaseDate: "2026-04-09T00:00:00Z",
      },
      googlePlayLinkDetected: {
        packageId: "com.boursorama.android.clients",
        url: "https://play.google.com/store/apps/details?id=com.boursorama.android.clients",
      },
    };

    const fortuneoOffers1: OffersPricingValue = {
      pinnedOfferUrls: ["https://www.fortuneo.fr/compte-bancaire"],
      offerPages: [
        {
          requestedUrl: "https://www.fortuneo.fr/compte-bancaire",
          finalUrl: "https://www.fortuneo.fr/compte-bancaire",
          source: "pinned",
          status: 200,
          reachable: true,
          contentType: "text/html",
          isPdf: false,
          title: "Compte bancaire Fosfo",
          hasStaticPriceTokens: false,
          wafSignals: [],
          latencyMs: 120,
          error: null,
        },
      ],
      anyReachable: true,
      coverageCaveat: "Static HTML",
    };

    const fortuneoOffers2: OffersPricingValue = {
      pinnedOfferUrls: ["https://www.fortuneo.fr/compte-bancaire"],
      offerPages: [
        {
          requestedUrl: "https://www.fortuneo.fr/compte-bancaire",
          finalUrl: "https://www.fortuneo.fr/compte-bancaire",
          source: "pinned",
          status: 200,
          reachable: true,
          contentType: "text/html",
          isPdf: false,
          title: "Compte bancaire Fosfo - 0 EUR/mois",
          hasStaticPriceTokens: true,
          wafSignals: [],
          latencyMs: 145,
          error: null,
        },
      ],
      anyReachable: true,
      coverageCaveat: "Static HTML",
    };

    // Run 3: Fortuneo offers only changes latencyMs (should NOT emit a diff event!)
    const fortuneoOffers3LatencyOnly: OffersPricingValue = {
      ...fortuneoOffers2,
      offerPages: [
        {
          ...fortuneoOffers2.offerPages[0],
          latencyMs: 310,
        },
      ],
    };

    const boursoCompany: CompanyIdentityValue = {
      country: "FR",
      query: "351058151",
      pinnedSiren: "351058151",
      usedFallbackAlias: false,
      matchConfidence: "pinned",
      parentEntityNote: "Subsidiary of Societe Generale",
      match: {
        siren: "351058151",
        siretSiege: "35105815100123",
        legalName: "BOURSORAMA",
        fullName: "BOURSORAMA SA",
        active: true,
        legalFormCode: "5599",
        nafCode: "64.19Z",
        section: "K",
        category: "GE",
        headcountBracket: "500-999",
        headcountYear: "2024",
        createdAt: "1989-01-01",
        openEstablishments: 2,
        hqCity: "BOULOGNE-BILLANCOURT",
        hqPostalCode: "92100",
        latestFinanceYear: "2024",
        latestRevenueEur: 480000000,
        latestNetIncomeEur: 52000000,
      },
      candidates: [],
    };

    const boursoMartech: CommsMarTechValue = {
      dns: {
        spfPresent: true,
        spfRecord: "v=spf1 include:_spf.salesforce.com ~all",
        spfIncludes: ["_spf.salesforce.com"],
        spfProviders: ["Salesforce Marketing Cloud"],
        dmarcPresent: true,
        dmarcPolicy: "reject",
        dmarcRecord: "v=DMARC1; p=reject",
        dkimCommonSelectorsFound: ["s1"],
        mxHosts: ["mx1.boursobank.com"],
        nsHosts: ["ns1.boursobank.com"],
        txtVerifications: [],
        dnsErrors: {},
        dohFallbackUsed: false,
      },
      infraHints: ["Cloudflare", "Akamai"],
      martechDetected: [
        { category: "Analytics", name: "AT Internet" },
        { category: "Tag Manager", name: "TagCommander" },
      ],
      robotsTxt: {
        status: 200,
        reachable: true,
        wafSignals: [],
        sitemapsDeclared: ["https://www.boursobank.com/sitemap.xml"],
        disallowCount: 5,
        aiBotsMentioned: ["GPTBot"],
      },
      sitemap: {
        url: "https://www.boursobank.com/sitemap.xml",
        status: 200,
        reachable: true,
        type: "urlset",
        entryCount: 450,
        wafBlocked: false,
      },
    };

    await db.insert(observations).values([
      // Run 1
      {
        id: "obs-b-msg-1",
        runId: run1Id,
        brandId: bourso.id,
        capability: "homepage_messaging",
        provider: "direct_public_html",
        endpoint: "homepage",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 110,
        cached: false,
        costUsd: 0,
        evidenceJson: JSON.stringify({ sourceUrl: "https://www.boursobank.com/" }),
        typedValueJson: JSON.stringify(boursoMsg1),
        warningsJson: "[]",
        linksJson: JSON.stringify([{ label: "Homepage", url: "https://www.boursobank.com/" }]),
        errorJson: null,
        fetchedAt: "2026-04-01T08:01:00.000Z",
      },
      {
        id: "obs-b-app-1",
        runId: run1Id,
        brandId: bourso.id,
        capability: "mobile_app",
        provider: "itunes_search_api",
        endpoint: "lookup",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 90,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(boursoApp1),
        warningsJson: "[]",
        linksJson: JSON.stringify([
          { label: "App Store", url: "https://apps.apple.com/fr/app/boursobank/id352915235" },
        ]),
        errorJson: null,
        fetchedAt: "2026-04-01T08:02:00.000Z",
      },
      {
        id: "obs-f-off-1",
        runId: run1Id,
        brandId: fortuneo.id,
        capability: "offers_pricing",
        provider: "direct_public_html",
        endpoint: "offers",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 120,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(fortuneoOffers1),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-01T08:03:00.000Z",
      },
      // Run 2
      {
        id: "obs-b-msg-2",
        runId: run2Id,
        brandId: bourso.id,
        capability: "homepage_messaging",
        provider: "direct_public_html",
        endpoint: "homepage",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 115,
        cached: false,
        costUsd: 0,
        evidenceJson: JSON.stringify({ sourceUrl: "https://www.boursobank.com/" }),
        typedValueJson: JSON.stringify(boursoMsg2),
        warningsJson: "[]",
        linksJson: JSON.stringify([{ label: "Homepage", url: "https://www.boursobank.com/" }]),
        errorJson: null,
        fetchedAt: "2026-04-10T08:01:00.000Z",
      },
      {
        id: "obs-b-app-2",
        runId: run2Id,
        brandId: bourso.id,
        capability: "mobile_app",
        provider: "itunes_search_api",
        endpoint: "lookup",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 85,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(boursoApp2),
        warningsJson: "[]",
        linksJson: JSON.stringify([
          { label: "App Store", url: "https://apps.apple.com/fr/app/boursobank/id352915235" },
        ]),
        errorJson: null,
        fetchedAt: "2026-04-10T08:02:00.000Z",
      },
      {
        id: "obs-b-company-2",
        runId: run2Id,
        brandId: bourso.id,
        capability: "company_identity",
        provider: "recherche_entreprises_gouv_fr",
        endpoint: "search",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 140,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(boursoCompany),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-10T08:02:30.000Z",
      },
      {
        id: "obs-b-martech-2",
        runId: run2Id,
        brandId: bourso.id,
        capability: "comms_martech",
        provider: "dns_html_probe",
        endpoint: "probe",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 210,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(boursoMartech),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-10T08:02:45.000Z",
      },
      {
        id: "obs-f-off-2",
        runId: run2Id,
        brandId: fortuneo.id,
        capability: "offers_pricing",
        provider: "direct_public_html",
        endpoint: "offers",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 145,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(fortuneoOffers2),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-10T08:03:00.000Z",
      },
      // Run 3: Bourso homepage WAF blocked (incomparable -> must NOT produce diff event),
      // Fortuneo offers latency-only change (must NOT produce diff event),
      // keep latest company/app/martech on run 3 so latest activeRun has them too
      {
        id: "obs-b-msg-3-blocked",
        runId: run3Id,
        brandId: bourso.id,
        capability: "homepage_messaging",
        provider: "direct_public_html",
        endpoint: "homepage",
        schemaVersion: "1.0.0",
        status: "blocked",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: JSON.stringify({ wafSignals: ["cloudflare"] }),
        typedValueJson: JSON.stringify({
          ...boursoMsg2,
          httpStatus: 403,
          h1Claims: [],
        }),
        warningsJson: JSON.stringify(["WAF 403"]),
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-15T08:01:00.000Z",
      },
      {
        id: "obs-b-app-3",
        runId: run3Id,
        brandId: bourso.id,
        capability: "mobile_app",
        provider: "itunes_search_api",
        endpoint: "lookup",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 88,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(boursoApp2),
        warningsJson: "[]",
        linksJson: JSON.stringify([
          { label: "App Store", url: "https://apps.apple.com/fr/app/boursobank/id352915235" },
        ]),
        errorJson: null,
        fetchedAt: "2026-04-15T08:02:00.000Z",
      },
      {
        id: "obs-b-company-3",
        runId: run3Id,
        brandId: bourso.id,
        capability: "company_identity",
        provider: "recherche_entreprises_gouv_fr",
        endpoint: "search",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 130,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(boursoCompany),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-15T08:02:30.000Z",
      },
      {
        id: "obs-b-martech-3",
        runId: run3Id,
        brandId: bourso.id,
        capability: "comms_martech",
        provider: "dns_html_probe",
        endpoint: "probe",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 205,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(boursoMartech),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-15T08:02:45.000Z",
      },
      {
        id: "obs-f-off-3",
        runId: run3Id,
        brandId: fortuneo.id,
        capability: "offers_pricing",
        provider: "direct_public_html",
        endpoint: "offers",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 310,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify(fortuneoOffers3LatencyOnly),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-15T08:03:00.000Z",
      },
    ]);

    // Campaigns (one with EU DSA reach milestone, one without)
    await db.insert(campaigns).values([
      {
        id: "camp-bourso-spring",
        brandId: bourso.id,
        name: "Spring Welcome Push",
        status: "active",
        objective: "Acquisition",
        targetAudience: "Digital everyday bankers 25-45",
        keyMessage: "Up to 150 EUR welcome bonus with free Ultim card",
        ctaText: "Ouvrir un compte",
        landingUrl: "https://www.boursobank.com/promo-printemps",
        startDate: "2026-04-05",
        endDate: null,
        estimatedReach: "250k EU",
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify([
          {
            adArchiveId: "ad-101",
            headline: "150 EUR offerts BoursoBank",
            body: "Ouvrez votre compte en 5 minutes",
            ctaText: "Ouvrir un compte",
            platforms: ["Facebook", "Instagram"],
            startDate: "2026-04-05",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-101",
            imageUrls: ["https://cdn.boursobank.com/ads/spring-thumb-1.jpg"],
            euTotalReach: 240000,
          },
          {
            adArchiveId: "ad-102",
            headline: "Carte Ultim 0 EUR",
            body: "Paiements gratuits a l'etranger",
            ctaText: "Decouvrir",
            platforms: ["Instagram"],
            startDate: "2026-04-07",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-102",
            imageUrls: ["https://cdn.boursobank.com/ads/spring-thumb-2.jpg"],
            euTotalReach: 85000,
          },
        ]),
        lockedFieldsJson: "[]",
        createdAt: "2026-04-12T10:00:00.000Z",
        updatedAt: "2026-04-14T10:00:00.000Z",
      },
      {
        id: "camp-fortuneo-fosfo",
        brandId: fortuneo.id,
        name: "Fosfo Travel Card",
        status: "active",
        objective: "Card signups",
        targetAudience: "Frequent travelers",
        keyMessage: "Zero foreign FX fees worldwide",
        ctaText: "Commander Fosfo",
        landingUrl: "https://www.fortuneo.fr/fosfo",
        startDate: "2026-04-02",
        endDate: null,
        estimatedReach: null,
        sourceType: "manual",
        adsJson: JSON.stringify([
          {
            adArchiveId: "ad-201",
            headline: "Fosfo sans frais a l'etranger",
            body: "Carte Mastercard gratuite",
            ctaText: "Commander",
            platforms: ["Facebook"],
            startDate: "2026-04-02",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-201",
            imageUrls: ["https://cdn.fortuneo.fr/ads/fosfo-thumb.png"],
            euTotalReach: 4500,
          },
        ]),
        lockedFieldsJson: '["name"]',
        createdAt: "2026-04-11T09:00:00.000Z",
        updatedAt: "2026-04-11T09:00:00.000Z",
      },
    ]);

    // Offers
    await db.insert(offers).values([
      {
        id: "offer-bourso-ultim",
        brandId: bourso.id,
        title: "BoursoBank Ultim",
        category: "Compte courant",
        priceSummary: "0 EUR/mois (1 paiement/mois)",
        conditions: "9 EUR si inactif",
        welcomeBonus: "Jusqu'a 150 EUR offerts",
        targetInsight: "Mass affluent digital clients",
        sourceUrl: "https://www.boursobank.com/banque/carte-ultim",
        status: "active",
        lockedFieldsJson: "[]",
        position: 0,
        createdAt: "2026-04-02T10:00:00.000Z",
        updatedAt: "2026-04-13T12:00:00.000Z",
      },
      {
        id: "offer-fortuneo-fosfo",
        brandId: fortuneo.id,
        title: "Fortuneo Fosfo Mastercard",
        category: "Compte courant",
        priceSummary: "0 EUR/mois",
        conditions: "Sans condition de revenu",
        welcomeBonus: "80 EUR offerts",
        targetInsight: "Young professionals",
        sourceUrl: "https://www.fortuneo.fr/compte-bancaire/carte-fosfo",
        status: "active",
        lockedFieldsJson: "[]",
        position: 0,
        createdAt: "2026-04-08T10:00:00.000Z",
        updatedAt: "2026-04-08T10:00:00.000Z",
      },
    ]);

    await upsertPriceChartItem(
      projectId,
      {
        brandId: bourso.id,
        metricKey: "account_fee",
        metricLabel: "Account fee",
        valueText: "0 EUR/month",
        notes: "Requires 1 card payment/month",
        sourceUrl: "https://www.boursobank.com/tarifs",
      },
      db
    );

    // Brand profile with both locked and inferred fields
    await saveBrandProfile(
      projectId,
      bourso.id,
      {
        valueProposition: "Low-cost digital bank leader in France with 7M+ clients.",
        lockedFields: ["valueProposition"],
        autoLockEditedFields: false,
      },
      db
    );
    await db
      .update(brandProfiles)
      .set({
        targetAudience: "Digital-first everyday banking customers & savers.",
        draftSourcesJson: JSON.stringify([
          {
            field: "targetAudience",
            label: "Website capture",
            url: "https://www.boursobank.com/",
            capturedAt: "2026-04-10T08:01:00.000Z",
            inferred: true,
          },
        ]),
      })
      .where(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (await import("drizzle-orm")).eq(brandProfiles.brandId, bourso.id)
      );

    // Manual capture
    await saveManualCapture(
      {
        projectId,
        brandId: bourso.id,
        section: "product_ux",
        slotKey: "onboarding_step_1",
        title: "Account Opening Step 1",
        notes: "Clean KYC flow in 4 screens",
        fileName: "onboarding-1.png",
        mimeType: "image/png",
        buffer: Buffer.from("fake-png-bytes"),
      },
      { db, dataDir }
    );

    // External Comms & Security Incidents
    await db.insert(externalCommsItems).values([
      {
        id: "comms-bourso-lesechos",
        projectId,
        brandId: bourso.id,
        title: "BoursoBank passes 7M clients milestone",
        category: "press",
        summary: "Coverage in Les Echos highlighting rapid customer acquisition.",
        sourceUrl: "https://www.lesechos.fr/finance/boursobank-7m",
        publishedAt: "2026-04-16T09:00:00.000Z",
        sentiment: "positive",
        status: "published",
        humanLocked: true,
        citationsJson: "[]",
        createdBy: "human",
        createdAt: "2026-04-16T09:10:00.000Z",
        updatedAt: "2026-04-16T09:10:00.000Z",
      },
    ]);

    await db.insert(securityIncidentsItems).values([
      {
        id: "sec-fortuneo-outage",
        projectId,
        brandId: fortuneo.id,
        title: "Mobile transfer outage (2h)",
        category: "outage",
        severity: "high",
        summary: "SEPA instant transfers unavailable for 2 hours during peak morning window.",
        sourceUrl: "https://status.fortuneo.fr/incidents/2026-04-17",
        occurredAt: "2026-04-17T07:30:00.000Z",
        status: "published",
        humanLocked: false,
        citationsJson: "[]",
        createdBy: "human",
        createdAt: "2026-04-17T09:00:00.000Z",
        updatedAt: "2026-04-17T09:00:00.000Z",
      },
    ]);

    return { projectId, bourso, fortuneo, run1Id, run2Id, run3Id };
  }

  // =========================================================================
  // 1. Cross-Brand Feed: Aggregation, Ordering & Filtering
  // =========================================================================

  it("aggregates all 6 event categories across brands, sorts newest-first deterministically, and skips incomparable/no-op diffs", async () => {
    const { projectId, bourso, fortuneo } = await seedRichProject();

    const res = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = await res.json();
    expect(body.schemaVersion).toBe("1.0.0");
    expect(body.projectId).toBe(projectId);
    expect(body.filters).toEqual({
      brandId: null,
      category: "all",
      since: null,
      limit: 50,
    });

    // Verify all 6 categories represented and incomparable run3 WAF block + latency-only diff were NOT emitted
    expect(body.categoryCounts).toEqual({
      messaging: 1, // run1->run2 bourso only (run2->run3 WAF blocked skipped!)
      campaigns: 2, // bourso + fortuneo
      offers: 3, // 2 curated offers + 1 fortuneo run1->run2 offer page diff (run2->run3 latency-only skipped!)
      app: 1, // run1->run2 bourso app version/rating change
      external_comms: 1,
      security_incidents: 1,
    });
    expect(body.totalMatching).toBe(9);
    expect(body.returnedCount).toBe(9);
    expect(body.truncated).toBe(false);

    // Verify strict newest-first chronological ordering
    const timestamps = body.events.map((e: { timestamp: string }) => Date.parse(e.timestamp));
    for (let i = 1; i < timestamps.length; i++) {
      expect(timestamps[i - 1]).toBeGreaterThanOrEqual(timestamps[i]);
    }

    // Newest event is Fortuneo security incident (2026-04-17), followed by Bourso press (2026-04-16)
    expect(body.events[0].id).toBe("sec-fortuneo-outage".replace(/^/, "security_incident:"));
    expect(body.events[0].brandId).toBe(fortuneo.id);
    expect(body.events[0].severity).toBe("high");
    expect(body.events[0].status).toBe("published");

    expect(body.events[1].id).toBe("external_comms:comms-bourso-lesechos");
    expect(body.events[1].brandId).toBe(bourso.id);
    expect(body.events[1].sentiment).toBe("positive");

    // Campaign reach milestone event carries adCount, euTotalReach, and sourceLinks
    const milestoneEvent = body.events.find(
      (e: { id: string }) => e.id === "campaign:camp-bourso-spring"
    );
    expect(milestoneEvent).toBeDefined();
    expect(milestoneEvent.eventType).toBe("campaign_reach_milestone");
    expect(milestoneEvent.metadata.adCount).toBe(2);
    expect(milestoneEvent.metadata.euTotalReach).toBe(325000);
    expect(milestoneEvent.metadata.reachMilestone).toBe("100k+ EU reach");
    expect(milestoneEvent.sourceLinks.length).toBeGreaterThanOrEqual(2);
  });

  it("supports deterministic tie-breaking by id when multiple events share an identical timestamp", async () => {
    const db = getDb();
    const { id: projectId, brands } = await createProject(
      {
        name: "Tie Break Test",
        brands: [{ domain: "alpha.example.com", name: "Alpha" }],
      },
      db,
      { skipEntryUrlDnsCheck: true }
    );
    const sameTs = "2026-05-01T12:00:00.000Z";
    await db.insert(offers).values([
      {
        id: "z-offer",
        brandId: brands[0].id,
        title: "Z Offer",
        priceSummary: "10 EUR",
        status: "active",
        createdAt: sameTs,
        updatedAt: sameTs,
      },
      {
        id: "a-offer",
        brandId: brands[0].id,
        title: "A Offer",
        priceSummary: "5 EUR",
        status: "active",
        createdAt: sameTs,
        updatedAt: sameTs,
      },
    ]);

    const res1 = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed`),
      { params: Promise.resolve({ id: projectId }) }
    );
    const body1 = await res1.json();
    expect(body1.events.map((e: { id: string }) => e.id)).toEqual([
      "offer:a-offer",
      "offer:z-offer",
    ]);
  });

  it("filters cleanly by brandId, category, since, and validates/clamps limit safely", async () => {
    const { projectId, bourso, fortuneo } = await seedRichProject();

    // brandId filter
    const byBrandRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?brandId=${fortuneo.id}`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(byBrandRes.status).toBe(200);
    const byBrand = await byBrandRes.json();
    expect(byBrand.events.length).toBeGreaterThan(0);
    expect(byBrand.events.every((e: { brandId: string }) => e.brandId === fortuneo.id)).toBe(true);

    // category filter
    const byCatRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?category=security_incidents`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(byCatRes.status).toBe(200);
    const byCat = await byCatRes.json();
    expect(byCat.events).toHaveLength(1);
    expect(byCat.events[0].category).toBe("security_incidents");

    // since filter (ISO date)
    const sinceRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?since=2026-04-14`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(sinceRes.status).toBe(200);
    const sinceBody = await sinceRes.json();
    // 2026-04-17 sec, 2026-04-16 comms, 2026-04-14 camp-bourso-spring
    expect(sinceBody.events).toHaveLength(3);
    expect(
      sinceBody.events.every(
        (e: { timestamp: string }) => Date.parse(e.timestamp) >= Date.parse("2026-04-14T00:00:00.000Z")
      )
    ).toBe(true);

    // limit clamping: 0 -> 1, 999 -> 200, 2 -> 2 with truncated=true
    const clampLow = await (
      await feedRoute.GET(
        new Request(`http://localhost/api/projects/${projectId}/feed?limit=0`),
        { params: Promise.resolve({ id: projectId }) }
      )
    ).json();
    expect(clampLow.filters.limit).toBe(1);
    expect(clampLow.returnedCount).toBe(1);
    expect(clampLow.truncated).toBe(true);

    const clampNeg = await (
      await feedRoute.GET(
        new Request(`http://localhost/api/projects/${projectId}/feed?limit=-25`),
        { params: Promise.resolve({ id: projectId }) }
      )
    ).json();
    expect(clampNeg.filters.limit).toBe(1);

    const clampHigh = await (
      await feedRoute.GET(
        new Request(`http://localhost/api/projects/${projectId}/feed?limit=999`),
        { params: Promise.resolve({ id: projectId }) }
      )
    ).json();
    expect(clampHigh.filters.limit).toBe(200);

    const limitTwo = await (
      await feedRoute.GET(
        new Request(`http://localhost/api/projects/${projectId}/feed?limit=2&brandId=${bourso.id}`),
        { params: Promise.resolve({ id: projectId }) }
      )
    ).json();
    expect(limitTwo.returnedCount).toBe(2);
    expect(limitTwo.truncated).toBe(true);

    // Validation error cases
    const badLimit = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?limit=abc`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(badLimit.status).toBe(400);

    const floatLimit = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?limit=10.5`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(floatLimit.status).toBe(400);

    const badCat = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?category=unknown_cat`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(badCat.status).toBe(400);

    const badSince = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?since=2026-02-31`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(badSince.status).toBe(400);

    const unknownBrand = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?brandId=nonexistent-brand`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(unknownBrand.status).toBe(404);

    const unknownProject = await feedRoute.GET(
      new Request(`http://localhost/api/projects/nonexistent-project/feed`),
      { params: Promise.resolve({ id: "nonexistent-project" }) }
    );
    expect(unknownProject.status).toBe(404);
  });

  // =========================================================================
  // 2. Secret Redaction & Unsafe URL Stripping (Feed + All Exports)
  // =========================================================================

  it("redacts vault secrets, API keys, Bearer tokens, and strips javascript:/data:/credential URLs across feed and all exports", async () => {
    const db = getDb();
    const activeVaultToken = "treg_live_VaultSecretToken9876543210";
    await saveConnectorSecret(
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: activeVaultToken,
      },
      { db }
    );

    const { id: projectId, brands } = await createProject(
      {
        name: "Security Redaction Project",
        brands: [{ domain: "securebank.example.com", name: "SecureBank" }],
      },
      db,
      { skipEntryUrlDnsCheck: true }
    );
    const brand = brands[0];

    const openAiKey = "sk-live-VerySecretOpenAIKey1234567890abcd";
    const ghToken = "ghp_1234567890abcdefghijklmnopqrstuv";
    const bearerTok = "Bearer eyJhbGciOiSuperSecretTokenValue999";
    const vaultKeyText = "vault_key: 0123456789abcdef0123456789abcdef";
    const boundarySecret = "sk-proj-BoundaryCrossingSecret1234567890";
    // Place secret directly across char 130..170 truncation boundary
    const longBoundaryText = `${"A".repeat(125)} ${boundarySecret} trailing text`;

    await db.insert(campaigns).values({
      id: "camp-leak",
      brandId: brand.id,
      name: `Leak Campaign ${activeVaultToken}`,
      status: "active",
      keyMessage: longBoundaryText,
      landingUrl: "javascript:alert('xss')",
      adsJson: JSON.stringify([
        {
          adArchiveId: "ad-leak-1",
          headline: `Promo ${openAiKey}`,
          body: `Call ${bearerTok}`,
          snapshotUrl: "data:text/html,<script>alert(1)</script>",
          imageUrls: [
            "javascript:void(0)",
            "https://admin:hunter2@evil.example.com/thumb.png",
            "https://cdn.securebank.example.com/safe-thumb.png?api_key=querySecret777",
          ],
          euTotalReach: 25000,
        },
      ]),
      createdAt: "2026-04-12T10:00:00.000Z",
      updatedAt: "2026-04-12T10:00:00.000Z",
    });

    await db.insert(offers).values({
      id: "offer-leak",
      brandId: brand.id,
      title: `Offer ${ghToken}`,
      priceSummary: "0 EUR",
      welcomeBonus: vaultKeyText,
      conditions: `Auth ${activeVaultToken}`,
      sourceUrl: "https://user:secretpass@internal.example.com/offer",
      status: "active",
      createdAt: "2026-04-13T10:00:00.000Z",
      updatedAt: "2026-04-13T10:00:00.000Z",
    });

    await db.insert(externalCommsItems).values({
      id: "comms-leak",
      projectId,
      brandId: brand.id,
      title: `Press ${openAiKey}`,
      category: "press",
      summary: `Contains ${activeVaultToken} and ${bearerTok}`,
      sourceUrl: "javascript:alert(2)",
      publishedAt: "2026-04-14T10:00:00.000Z",
      sentiment: "neutral",
      status: "published",
      citationsJson: JSON.stringify([
        { label: "Bad data url", url: "data:application/javascript,alert(1)" },
        { label: "Safe press", url: "https://press.example.com/article?token=urlTokSecret888" },
      ]),
      createdBy: "human",
      createdAt: "2026-04-14T10:00:00.000Z",
      updatedAt: "2026-04-14T10:00:00.000Z",
    });

    const forbiddenSnippets = [
      activeVaultToken,
      openAiKey,
      ghToken,
      "eyJhbGciOiSuperSecretTokenValue999",
      "0123456789abcdef0123456789abcdef",
      "BoundaryCrossingSecret",
      "sk-proj-Boundary",
      "admin:hunter2",
      "user:secretpass",
      "querySecret777",
      "urlTokSecret888",
      "javascript:alert",
      "javascript:void",
      "data:text/html",
      "data:application/javascript",
    ];

    // Check Feed
    const feedRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(feedRes.status).toBe(200);
    const feedText = await feedRes.text();
    for (const secret of forbiddenSnippets) {
      expect(feedText).not.toContain(secret);
    }
    expect(feedText).toContain("[REDACTED]");

    // Check battlecard-md, brand-dossier-md, csv, md, json
    const exportUrls = [
      `http://localhost/api/projects/${projectId}/export?format=battlecard-md`,
      `http://localhost/api/projects/${projectId}/export?format=brand-dossier-md&brandId=${brand.id}`,
      `http://localhost/api/projects/${projectId}/export?format=csv`,
      `http://localhost/api/projects/${projectId}/export?format=md`,
      `http://localhost/api/projects/${projectId}/export?format=json`,
    ];

    for (const url of exportUrls) {
      const expRes = await exportRoute.GET(new Request(url), {
        params: Promise.resolve({ id: projectId }),
      });
      expect(expRes.status).toBe(200);
      const bodyText = await expRes.text();
      for (const secret of forbiddenSnippets) {
        expect(bodyText, `Leaked "${secret}" in ${url}`).not.toContain(secret);
      }
    }
  });

  // =========================================================================
  // 3. Battlecard Markdown Export & GFM Table Escaping
  // =========================================================================

  it("renders multi-brand battlecard-md with comparison matrix, ad thumbnails, and strict Markdown table escaping", async () => {
    const { projectId, bourso, fortuneo } = await seedRichProject();
    const db = getDb();

    // Add hostile Markdown table-breaking & link-injection strings
    await createBrandOffer(
      projectId,
      fortuneo.id,
      {
        title: "Hostile | Offer\nWith | Pipes & [Injected](https://evil.test)",
        priceSummary: "0 EUR | *free* | `code`",
        welcomeBonus: "100 EUR | <script>alert(1)</script>",
        sourceUrl: "https://www.fortuneo.fr/promo(test)",
        status: "active",
      },
      db
    );

    await createBrandCampaign(
      projectId,
      bourso.id,
      {
        name: "Pipe | Campaign\nBreak #Heading",
        status: "active",
        keyMessage: "Win [click](https://phish.test) | fast",
        landingUrl: "https://www.boursobank.com/landing(1)",
        ads: [
          {
            adArchiveId: "ad-esc-1",
            headline: "Headline | with pipes",
            body: "Body copy",
            ctaText: "Go | Now",
            platforms: ["Facebook"],
            startDate: "2026-04-12",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-esc-1",
            imageUrls: ["https://cdn.boursobank.com/thumb(1).jpg"],
            euTotalReach: 50000,
          },
        ],
      },
      db
    );

    const res = await exportRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/export?format=battlecard-md`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(res.headers.get("content-disposition")).toContain("fr-digital-banks-benchmark-battlecard.md");

    const md = await res.text();
    expect(md).toContain("# FR Digital Banks Benchmark — Cross-Brand Executive Battlecard");
    expect(md).toContain("## Executive Comparison Matrix");
    expect(md).toContain("## Recent Cross-Brand Change Feed");
    expect(md).toContain("## Brand Battlecards");

    // Both brands present with legal/SIREN, app rating, EU reach, and thumbnails
    expect(md).toContain("BoursoBank");
    expect(md).toContain("351058151");
    expect(md).toContain("4.8★");
    expect(md).toContain("325k");
    expect(md).toContain("Fortuneo");
    expect(md).toContain("384288890");
    expect(md).toContain("[Ad Thumbnail 1](https://cdn.boursobank.com/ads/spring-thumb-1.jpg)");
    // Parentheses in URLs are encoded so Markdown links cannot break out
    expect(md).toContain("https://cdn.boursobank.com/thumb%281%29.jpg");
    expect(md).toContain("https://www.boursobank.com/landing%281%29");

    // Verify no raw unescaped HTML or link injection
    expect(md).not.toContain("<script>alert(1)</script>");
    expect(md).not.toContain("[Injected](https://evil.test)");
    expect(md).not.toContain("[click](https://phish.test)");

    // Verify every GFM table row in Executive Comparison Matrix has exact column count (8 unescaped pipes for 7 columns)
    const tableLines = md
      .split("\n")
      .filter((line) => line.startsWith("| "));
    expect(tableLines.length).toBe(4); // header + separator + 2 brand rows
    for (const line of tableLines) {
      expect(countUnescapedPipes(line), `Broken table row: ${line}`).toBe(8);
    }
  });

  // =========================================================================
  // 4. Single-Brand Editorial Dossier (`format=brand-dossier-md`)
  // =========================================================================

  it("validates brandId (400 missing, 404 unknown) and renders complete Craft-ready brand-dossier-md", async () => {
    const { projectId, bourso } = await seedRichProject();

    // Missing brandId -> 400
    const missingRes = await exportRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/export?format=brand-dossier-md`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(missingRes.status).toBe(400);

    // Unknown brandId -> 404
    const unknownBrandRes = await exportRoute.GET(
      new Request(
        `http://localhost/api/projects/${projectId}/export?format=brand-dossier-md&brandId=unknown-brand-id`
      ),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(unknownBrandRes.status).toBe(404);

    // Unknown projectId -> 404
    const unknownProjRes = await exportRoute.GET(
      new Request(
        `http://localhost/api/projects/unknown-proj/export?format=brand-dossier-md&brandId=${bourso.id}`
      ),
      { params: Promise.resolve({ id: "unknown-proj" }) }
    );
    expect(unknownProjRes.status).toBe(404);

    // Valid brand dossier
    const res = await exportRoute.GET(
      new Request(
        `http://localhost/api/projects/${projectId}/export?format=brand-dossier-md&brandId=${bourso.id}`
      ),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(res.headers.get("content-disposition")).toContain(
      "fr-digital-banks-benchmark-boursobank-dossier.md"
    );

    const md = await res.text();
    expect(md).toContain("# BoursoBank — Competitive Brand Dossier");
    expect(md).toContain("## 1. Branding Profile");
    expect(md).toContain("### Value Proposition `[Locked]`");
    expect(md).toContain("### Target Audience `[Inferred]`");
    expect(md).toContain("## 2. Active Campaigns & EU DSA Reach");
    expect(md).toContain("Spring Welcome Push");
    expect(md).toContain("325k");
    expect(md).toContain("## 3. Offers & Pricing");
    expect(md).toContain("BoursoBank Ultim");
    expect(md).toContain("### Price Chart (Grille Tarifaire)");
    expect(md).toContain("Account fee");
    expect(md).toContain("## 4. Product, Mobile App & UX Captures");
    expect(md).toContain("Account Opening Step 1");
    expect(md).toContain("onboarding-1.png");
    // Must NEVER leak internal disk path or storedRelPath
    expect(md).not.toContain(tmpDir);
    expect(md).not.toContain("/uploads/");
    expect(md).toContain("## 5. External Comms");
    expect(md).toContain("BoursoBank passes 7M clients milestone");
    expect(md).toContain("`[Locked]`");
    expect(md).toContain("## 6. Security & Incidents");
    expect(md).toContain("## 7. Company Info & MarTech Infrastructure");
    expect(md).toContain("BOURSORAMA SA");
    expect(md).toContain("Salesforce Marketing Cloud");
    expect(md).toContain("AT Internet");
    expect(md).toContain("## 8. Recent Change Timeline");
  });

  // =========================================================================
  // 5. Regression Checks: Existing `json`, `md`/`markdown` + `compareRunId`, & sanitized `csv`
  // =========================================================================

  it("preserves existing json and md/markdown exports with compareRunId intact, and supports sanitized csv export", async () => {
    const { projectId, run1Id, run2Id, bourso } = await seedRichProject();
    const db = getDb();

    // Add a formula-injection brand name edge case check via another project for CSV
    const { id: csvProjId } = await createProject(
      {
        name: '=HYPERLINK("http://evil.test","Click")',
        brands: [{ domain: "csvtest.example.com", name: "+CSVBrand" }],
      },
      db,
      { skipEntryUrlDnsCheck: true }
    );

    // 1. JSON with explicit runId & compareRunId
    const jsonRes = await exportRoute.GET(
      new Request(
        `http://localhost/api/projects/${projectId}/export?format=json&runId=${run2Id}&compareRunId=${run1Id}`
      ),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
    const jsonBody = await jsonRes.json();
    expect(jsonBody.project.id).toBe(projectId);
    expect(jsonBody.activeRunId).toBe(run2Id);
    expect(jsonBody.beforeRunId).toBe(run1Id);
    expect(jsonBody.afterRunId).toBe(run2Id);
    const boursoDiff = jsonBody.messagingDiffs.find(
      (d: { brandId: string }) => d.brandId === bourso.id
    );
    expect(boursoDiff?.comparisonStatus).toBe("changed");

    // 2. Markdown (`format=md` and `format=markdown`) with compareRunId
    for (const fmt of ["md", "markdown"]) {
      const mdRes = await exportRoute.GET(
        new Request(
          `http://localhost/api/projects/${projectId}/export?format=${fmt}&runId=${run2Id}&compareRunId=${run1Id}`
        ),
        { params: Promise.resolve({ id: projectId }) }
      );
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      const mdText = await mdRes.text();
      expect(mdText).toContain("## Capability Comparison Matrix");
      expect(mdText).toContain("## Weekly Homepage Messaging Diff");
      expect(mdText).toContain("CHANGED");
    }

    // 3. CSV export + formula injection neutralization
    const csvRes = await exportRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/export?format=csv&runId=${run2Id}`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    const csvText = await csvRes.text();
    const csvLines = csvText.split("\n");
    expect(csvLines[0]).toBe(
      "Project,Country,Brand,Domain,Capability,Status,Provider,Cached,LatencyMs,CostUsd,FetchedAt,PrimaryLink"
    );
    expect(csvText).toContain("BoursoBank,boursobank.com,Homepage Messaging,ok,direct_public_html");

    const formulaCsvRes = await exportRoute.GET(
      new Request(`http://localhost/api/projects/${csvProjId}/export?format=csv`),
      { params: Promise.resolve({ id: csvProjId }) }
    );
    expect(formulaCsvRes.status).toBe(200);
    const formulaCsvText = await formulaCsvRes.text();
    // Formula-leading values must be prefixed with single quote
    expect(formulaCsvText).toContain(`"'=HYPERLINK(""http://evil.test"",""Click"")"`);
    expect(formulaCsvText).toContain("'+CSVBrand");

    // 4. Smoke test library helpers created via service still show up cleanly
    await createExternalCommsItem(
      projectId,
      bourso.id,
      {
        title: "Partnership announcement",
        category: "partnership",
        sentiment: "positive",
        status: "published",
        sourceUrl: "https://www.boursobank.com/news/partner",
      },
      { db }
    );
    await createSecurityIncidentItem(
      projectId,
      bourso.id,
      {
        title: "Scheduled maintenance",
        category: "trust_posture",
        severity: "low",
        status: "published",
        sourceUrl: "https://status.boursobank.com/",
      },
      { db }
    );
    const feedAfter = await (
      await feedRoute.GET(
        new Request(`http://localhost/api/projects/${projectId}/feed?brandId=${bourso.id}`),
        { params: Promise.resolve({ id: projectId }) }
      )
    ).json();
    expect(
      feedAfter.events.some((e: { title: string }) => e.title === "Partnership announcement")
    ).toBe(true);
    expect(
      feedAfter.events.some((e: { title: string }) => e.title === "Scheduled maintenance")
    ).toBe(true);
  });

  // =========================================================================
  // 6. Astra 6.3 Review Regression Suite (B1, B2, P1 #3, P1 #4, P1 #5)
  // =========================================================================

  it("B1: redacts single-quoted/equals headers, quoted Cookie values, short Basic creds, percent-encoded query params, and is strictly idempotent", async () => {
    const samples = [
      { input: "X-Treg-Token: 'SYNTH_SINGLE_1'", forbidden: "SYNTH_SINGLE_1" },
      { input: 'X-Treg-Token="SYNTH_EQ_DBL_2"', forbidden: "SYNTH_EQ_DBL_2" },
      { input: "X-Treg-Token='SYNTH_EQ_SGL_3'", forbidden: "SYNTH_EQ_SGL_3" },
      { input: 'Cookie: sid="SYNTH_COOKIE_4"; pref="SYNTH_COOKIE_5"', forbidden: "SYNTH_COOKIE_4" },
      { input: 'Cookie: sid="SYNTH_COOKIE_4"; pref="SYNTH_COOKIE_5"', forbidden: "SYNTH_COOKIE_5" },
      { input: "Authorization: Basic YTpi", forbidden: "YTpi" },
      { input: "Standalone Basic YTpi token", forbidden: "YTpi" },
      {
        input: "https://example.test/promo?%61ccess_token=SYNTH_PCT_6&keep=ok",
        forbidden: "SYNTH_PCT_6",
      },
      {
        input: "https://example.test/promo?%61%70%69_%6b%65%79=SYNTH_PCT_7&page=1",
        forbidden: "SYNTH_PCT_7",
      },
    ];

    for (const { input, forbidden } of samples) {
      const pass1 = sanitizeOutboundString(redactSecretValue(input));
      const pass2 = sanitizeOutboundString(redactSecretValue(pass1));
      const pass3 = sanitizeOutboundString(redactSecretValue(pass2));

      expect(pass1, `Failed to redact "${forbidden}" from "${input}"`).not.toContain(forbidden);
      expect(pass1).toContain("[REDACTED]");
      // Strictly idempotent — never grows `[REDACTED]]]]`
      expect(pass2).toBe(pass1);
      expect(pass3).toBe(pass1);
      expect(pass3).not.toContain("[REDACTED]]");
    }

    // Confirm harmless non-credential "Basic plan" is not falsely corrupted
    expect(redactSecretValue("Upgrade to Basic plan today")).toBe(
      "Upgrade to Basic plan today"
    );

    // End-to-end through feed (which runs redactDeep + sanitizeAgentOutput)
    const db = getDb();
    const { id: projectId, brands } = await createProject(
      {
        name: "Idempotent Redaction Project",
        brands: [{ domain: "idem.example.com", name: "IdemBank" }],
      },
      db,
      { skipEntryUrlDnsCheck: true }
    );
    await db.insert(offers).values({
      id: "offer-b1-variants",
      brandId: brands[0].id,
      title: `Header X-Treg-Token: 'SYNTH_H1' and Cookie: sid="SYNTH_C2"`,
      priceSummary: `X-Treg-Token="SYNTH_H2" Basic YTpi`,
      welcomeBonus: "https://example.test/claim?%61ccess_token=SYNTH_Q3&access_token=SYNTH_Q4",
      sourceUrl: "https://example.test/claim?%61ccess_token=SYNTH_Q5&access_token=SYNTH_Q6",
      status: "active",
      createdAt: "2026-04-20T10:00:00.000Z",
      updatedAt: "2026-04-20T10:00:00.000Z",
    });

    const feedRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(feedRes.status).toBe(200);
    const feedText = await feedRes.text();
    for (const secret of ["SYNTH_H1", "SYNTH_H2", "SYNTH_C2", "YTpi", "SYNTH_Q3", "SYNTH_Q4", "SYNTH_Q5", "SYNTH_Q6"]) {
      expect(feedText).not.toContain(secret);
    }
    expect(feedText).not.toContain("[REDACTED]]");
    // Repeat sanitizeAgentOutput directly to confirm zero drift
    const parsed = JSON.parse(feedText);
    expect(sanitizeAgentOutput(parsed)).toEqual(parsed);
  });

  it("B2: scrubs vault secrets from export Content-Disposition filenames, pre-truncated feed link labels, and omits raw invalid query values from errors", async () => {
    const db = getDb();
    const vaultSecret = "treg_live_FilenameVaultSecret99887766";
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: vaultSecret },
      { db }
    );

    const { id: projectId, brands } = await createProject(
      {
        name: `Benchmark ${vaultSecret}`,
        brands: [
          {
            domain: "slugleak.example.com",
            name: `Brand ${vaultSecret}`,
          },
        ],
      },
      db,
      { skipEntryUrlDnsCheck: true }
    );
    const brand = brands[0];

    // Citation label with secret crossing the 120-char truncation boundary
    const longLabelWithBoundarySecret = `${"L".repeat(110)} ${vaultSecret} end`;
    await db.insert(externalCommsItems).values({
      id: "comms-label-boundary",
      projectId,
      brandId: brand.id,
      title: "Label truncation boundary test",
      category: "press",
      summary: "Summary",
      sourceUrl: null,
      publishedAt: "2026-04-21T10:00:00.000Z",
      sentiment: "neutral",
      status: "published",
      citationsJson: JSON.stringify([
        { label: longLabelWithBoundarySecret, url: "https://press.example.com/story" },
      ]),
      createdBy: "human",
      createdAt: "2026-04-21T10:00:00.000Z",
      updatedAt: "2026-04-21T10:00:00.000Z",
    });

    // Check all export Content-Disposition headers never leak vaultSecret (or its slugified prefix)
    const exportUrls = [
      `http://localhost/api/projects/${projectId}/export?format=battlecard-md`,
      `http://localhost/api/projects/${projectId}/export?format=brand-dossier-md&brandId=${brand.id}`,
      `http://localhost/api/projects/${projectId}/export?format=csv`,
      `http://localhost/api/projects/${projectId}/export?format=md`,
      `http://localhost/api/projects/${projectId}/export?format=json`,
    ];
    for (const url of exportUrls) {
      const res = await exportRoute.GET(new Request(url), {
        params: Promise.resolve({ id: projectId }),
      });
      expect(res.status).toBe(200);
      const disp = res.headers.get("content-disposition") || "";
      expect(disp.toLowerCase()).not.toContain("filenamevaultsecret");
      expect(disp.toLowerCase()).not.toContain("99887766");
    }

    // Check feed sourceLinks[0].label does not leak partial secret across 120-char slice
    const feedRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(feedRes.status).toBe(200);
    const feedText = await feedRes.text();
    expect(feedText).not.toContain("FilenameVaultSecret");
    expect(feedText).not.toContain("treg_live_");

    // Check invalid query parameter errors do NOT echo raw input
    const rawBadCat = `bogus_${vaultSecret}`;
    const badCatRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?category=${encodeURIComponent(rawBadCat)}`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(badCatRes.status).toBe(400);
    const badCatText = await badCatRes.text();
    expect(badCatText).not.toContain(rawBadCat);
    expect(badCatText).not.toContain("FilenameVaultSecret");

    const rawBadSince = `not-a-date-${vaultSecret}`;
    const badSinceRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?since=${encodeURIComponent(rawBadSince)}`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(badSinceRes.status).toBe(400);
    const badSinceText = await badSinceRes.text();
    expect(badSinceText).not.toContain(rawBadSince);
    expect(badSinceText).not.toContain("FilenameVaultSecret");
  });

  it("P1 #3: tolerates malformed historical observations (offerPages:[null], string rating, null/{} typed_value_json, missing snapshot brands) without crashing or emitting bogus diffs", async () => {
    const db = getDb();
    const { id: projectId, brands } = await createProject(
      {
        name: "Malformed History Resilience",
        brands: [{ domain: "resilient.example.com", name: "ResilientBank" }],
      },
      db,
      { skipEntryUrlDnsCheck: true }
    );
    const brand = brands[0];

    await db.insert(runs).values([
      {
        id: "run-mal-1",
        projectId,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: "{}", // Missing `brands` array!
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: "{}",
        startedAt: "2026-04-01T08:00:00.000Z",
        completedAt: "2026-04-01T08:05:00.000Z",
      },
      {
        id: "run-mal-2",
        projectId,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: "null", // Null snapshot!
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: "{}",
        startedAt: "2026-04-05T08:00:00.000Z",
        completedAt: "2026-04-05T08:05:00.000Z",
      },
      {
        id: "run-mal-3",
        projectId,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: JSON.stringify(
          makeSnapshot(projectId, "Malformed History Resilience", brands, "2026-04-10T08:00:00.000Z")
        ),
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: "{}",
        startedAt: "2026-04-10T08:00:00.000Z",
        completedAt: "2026-04-10T08:05:00.000Z",
      },
    ]);

    await db.insert(observations).values([
      // Run 1: empty {} app/offer/messaging observations (incomplete -> must NOT cause bogus restoration diffs)
      {
        id: "mal-app-1",
        runId: "run-mal-1",
        brandId: brand.id,
        capability: "mobile_app",
        provider: "itunes_search_api",
        endpoint: "lookup",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: "{}",
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-01T08:01:00.000Z",
      },
      {
        id: "mal-off-1",
        runId: "run-mal-1",
        brandId: brand.id,
        capability: "offers_pricing",
        provider: "direct_public_html",
        endpoint: "offers",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: "null",
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-01T08:02:00.000Z",
      },
      // Run 2: string rating "4.8" + offerPages: [null]
      {
        id: "mal-app-2",
        runId: "run-mal-2",
        brandId: brand.id,
        capability: "mobile_app",
        provider: "itunes_search_api",
        endpoint: "lookup",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          iosApp: {
            trackId: 12345,
            trackName: "ResilientApp",
            rating: "4.8",
            ratingCount: "1200",
            version: "2.0",
          },
        }),
        warningsJson: "[]",
        linksJson: "null",
        errorJson: null,
        fetchedAt: "2026-04-05T08:01:00.000Z",
      },
      {
        id: "mal-off-2",
        runId: "run-mal-2",
        brandId: brand.id,
        capability: "offers_pricing",
        provider: "direct_public_html",
        endpoint: "offers",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          anyReachable: false,
          offerPages: [null],
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-05T08:02:00.000Z",
      },
      // Run 3: rating changes "4.8" -> "4.9" and valid offer page added alongside null
      {
        id: "mal-app-3",
        runId: "run-mal-3",
        brandId: brand.id,
        capability: "mobile_app",
        provider: "itunes_search_api",
        endpoint: "lookup",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          iosApp: {
            trackId: 12345,
            trackName: "ResilientApp",
            rating: "4.9",
            ratingCount: 1500,
            version: "2.1",
          },
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-10T08:01:00.000Z",
      },
      {
        id: "mal-off-3",
        runId: "run-mal-3",
        brandId: brand.id,
        capability: "offers_pricing",
        provider: "direct_public_html",
        endpoint: "offers",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          anyReachable: true,
          offerPages: [
            null,
            {
              requestedUrl: "https://resilient.example.com/tarifs",
              finalUrl: "https://resilient.example.com/tarifs",
              status: 200,
              reachable: true,
              title: "Tarifs",
              hasStaticPriceTokens: true,
            },
          ],
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: "2026-04-10T08:02:00.000Z",
      },
    ]);

    // Feed must not crash for either ?category=all or ?category=campaigns
    const campFeedRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed?category=campaigns`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(campFeedRes.status).toBe(200);

    const allFeedRes = await feedRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/feed`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(allFeedRes.status).toBe(200);
    const allFeed = await allFeedRes.json();
    // Run 1 ({} / null) -> Run 2 must be skipped as incomplete; ONLY Run 2 -> Run 3 emits app & offers diffs!
    expect(allFeed.categoryCounts.app).toBe(1);
    expect(allFeed.categoryCounts.offers).toBe(1);
    expect(allFeed.events.find((e: { category: string }) => e.category === "app")?.summary).toContain(
      "4.80 → 4.90"
    );

    // Battlecard, dossier, and json exports must all succeed cleanly
    for (const url of [
      `http://localhost/api/projects/${projectId}/export?format=battlecard-md`,
      `http://localhost/api/projects/${projectId}/export?format=brand-dossier-md&brandId=${brand.id}`,
      `http://localhost/api/projects/${projectId}/export?format=json`,
    ]) {
      const expRes = await exportRoute.GET(new Request(url), {
        params: Promise.resolve({ id: projectId }),
      });
      expect(expRes.status, `Export failed for ${url}`).toBe(200);
    }
  });

  it("P1 #4: encodes literal | in URLs as %7C and prevents Cookie: titles from consuming GFM table delimiters", async () => {
    const db = getDb();
    const { id: projectId, brands } = await createProject(
      {
        name: "Pipe & Cookie Table Integrity",
        brands: [{ domain: "tablesafe.example.com", name: "TableSafe" }],
      },
      db,
      { skipEntryUrlDnsCheck: true }
    );
    const brand = brands[0];

    await db.insert(offers).values({
      id: "offer-cookie-pipe",
      brandId: brand.id,
      title: "Cookie: policy update",
      category: "Card",
      priceSummary: "0 EUR/mo",
      welcomeBonus: "50 EUR",
      conditions: "Standard terms",
      sourceUrl: "https://example.test/a|b?x=1|2",
      status: "active",
      createdAt: "2026-04-20T10:00:00.000Z",
      updatedAt: "2026-04-20T10:00:00.000Z",
    });

    await db.insert(externalCommsItems).values({
      id: "comms-cookie-pipe",
      projectId,
      brandId: brand.id,
      title: "Cookie: notice & consent guide",
      category: "press",
      summary: "Details about browser cookie notice",
      sourceUrl: "https://example.test/news/a|b",
      publishedAt: "2026-04-21T10:00:00.000Z",
      sentiment: "neutral",
      status: "published",
      citationsJson: "[]",
      createdBy: "human",
      createdAt: "2026-04-21T10:00:00.000Z",
      updatedAt: "2026-04-21T10:00:00.000Z",
    });

    // Check brand-dossier-md tables
    const dossierRes = await exportRoute.GET(
      new Request(
        `http://localhost/api/projects/${projectId}/export?format=brand-dossier-md&brandId=${brand.id}`
      ),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(dossierRes.status).toBe(200);
    const dossierMd = await dossierRes.text();
    expect(dossierMd).toContain("https://example.test/a%7Cb?x=1%7C2");
    expect(dossierMd).toContain("https://example.test/news/a%7Cb");
    expect(dossierMd).not.toContain("https://example.test/a|b");

    // Verify EVERY table in dossier has consistent unescaped pipe count matching its header row
    const dossierLines = dossierMd.split("\n");
    let expectedPipes: number | null = null;
    for (const line of dossierLines) {
      if (line.startsWith("| ")) {
        const pipes = countUnescapedPipes(line);
        if (expectedPipes === null) {
          expectedPipes = pipes;
        } else {
          expect(pipes, `Broken table row in dossier: ${line}`).toBe(expectedPipes);
        }
      } else {
        expectedPipes = null;
      }
    }

    // Check battlecard-md Executive Comparison Matrix table integrity too
    const battleRes = await exportRoute.GET(
      new Request(`http://localhost/api/projects/${projectId}/export?format=battlecard-md`),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(battleRes.status).toBe(200);
    const battleMd = await battleRes.text();
    const battleTableLines = battleMd.split("\n").filter((l) => l.startsWith("| "));
    expect(battleTableLines.length).toBe(3); // header + sep + 1 brand
    for (const line of battleTableLines) {
      expect(countUnescapedPipes(line), `Broken table row in battlecard: ${line}`).toBe(8);
    }
  });

  it("P1 #5: caps timeline/feed events at selected older runId cutoff and labels curated sections as current workspace state", async () => {
    const { projectId, bourso, run1Id, run2Id } = await seedRichProject();
    // Note in seedRichProject:
    // - run1 completed 2026-04-01T08:05:00.000Z
    // - run2 completed 2026-04-10T08:05:00.000Z (messaging/app/offer diffs at 2026-04-10)
    // - run3 completed 2026-04-15T08:05:00.000Z (latest)
    // - comms-bourso-lesechos published 2026-04-16T09:00:00.000Z (AFTER run2!)
    // - sec-fortuneo-outage occurred 2026-04-17T07:30:00.000Z (AFTER run2!)
    // - camp-bourso-spring updated 2026-04-14T10:00:00.000Z (AFTER run2!)

    // Historical battlecard for run2Id (2026-04-10T08:05:00.000Z)
    const histBattleRes = await exportRoute.GET(
      new Request(
        `http://localhost/api/projects/${projectId}/export?format=battlecard-md&runId=${run2Id}`
      ),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(histBattleRes.status).toBe(200);
    const histBattleMd = await histBattleRes.text();
    expect(histBattleMd).toContain("Historical Run Cutoff:");
    expect(histBattleMd).toContain("2026-04-10T08:05:00.000Z");
    expect(histBattleMd).toContain("current workspace state");

    // Extract the "Recent Cross-Brand Change Feed" section and confirm NO future (> 2026-04-10) events appear
    const feedSectionMatch = histBattleMd.match(
      /## Recent Cross-Brand Change Feed([\s\S]*?)## Brand Battlecards/
    );
    expect(feedSectionMatch).toBeTruthy();
    const feedSection = feedSectionMatch![1];
    expect(feedSection).toContain("2026-04-10");
    expect(feedSection).not.toContain("2026-04-14");
    expect(feedSection).not.toContain("2026-04-16");
    expect(feedSection).not.toContain("2026-04-17");
    expect(feedSection).not.toContain("Mobile transfer outage");
    expect(feedSection).not.toContain("7M clients milestone");

    // Historical brand dossier for run1Id (2026-04-01T08:05:00.000Z)
    const histDossierRes = await exportRoute.GET(
      new Request(
        `http://localhost/api/projects/${projectId}/export?format=brand-dossier-md&brandId=${bourso.id}&runId=${run1Id}`
      ),
      { params: Promise.resolve({ id: projectId }) }
    );
    expect(histDossierRes.status).toBe(200);
    const histDossierMd = await histDossierRes.text();
    expect(histDossierMd).toContain("Historical Run Cutoff:");
    expect(histDossierMd).toContain("2026-04-01T08:05:00.000Z");
    expect(histDossierMd).toContain("## 1. Branding Profile (Current Workspace State)");
    expect(histDossierMd).toContain("## 3. Offers & Pricing (Current Workspace State)");
    expect(histDossierMd).toContain("## 5. External Comms (Current Workspace State)");
    // No timeline events existed on or before 2026-04-01T08:05:00.000Z, so future events must not appear in section 8
    expect(histDossierMd).not.toContain("## 8. Recent Change Timeline");
  });
});
