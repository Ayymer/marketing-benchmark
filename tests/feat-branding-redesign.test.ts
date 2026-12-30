import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { initDatabase, type AppDb } from "@/db";
import { brandProfiles, observations, runs } from "@/db/schema";
import { extractHomepageMessaging } from "@/lib/collectors/homepage-messaging";
import { compareHomepageMessaging } from "@/lib/diff/engine";
import { createProject, updateBrandOverrides } from "@/lib/projects/service";
import {
  executeTregMetaAdsEnrichment,
  parseTregAdvertiserPayload,
  quoteTregMetaAdsEnrichment,
} from "@/lib/treg/connector";
import { ALLOWLISTED_TREG_ENDPOINT } from "@/lib/treg/pricing";
import {
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";
import {
  analyzeBrandFreePromoTheme,
  analyzeFreePromoTheme,
  buildVisualShowcaseCards,
  deriveReasonsToBelieve,
  filterMeaningfulHeadings,
  isBoilerplateHeading,
} from "@/lib/workspace/branding-signals";
import {
  draftBrandProfileFromLatestCapture,
  getBrandProfile,
  saveBrandProfile,
} from "@/lib/workspace/branding-service";
import {
  acceptBrandingDraftProposal,
  BrandingValidationError,
  buildBrandEvidenceBundle,
  createBrandingDraftProposal,
  createBrandSearchSnippet,
  deleteBrandSearchSnippet,
  listBrandBrandingDrafts,
  listBrandSearchSnippets,
  rejectBrandingDraftProposal,
  updateBrandSearchSnippet,
} from "@/lib/workspace/branding-evidence-service";
import {
  listBrandManualCaptures,
  saveManualCapture,
} from "@/lib/workspace/captures-service";
import { createBrandOffer } from "@/lib/workspace/offers-service";
import { filterProductVaultCaptures } from "@/components/workspace/brand-tabs/product-tab";
import type { HomepageMessagingValue, ObservationRecord } from "@/lib/types";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

const fixedPrice001 = async () => ({
  endpoint: ALLOWLISTED_TREG_ENDPOINT,
  unitPriceUsd: 0.01,
  pricingModel: "fixed_per_call" as const,
  sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
  verifiedAt: new Date().toISOString(),
});

describe("Branding Tab Redesign, Visual Gallery, Free Theme Pilot & Cited Draft Gate", () => {
  let tmpDir: string;
  let dataDir: string;
  let dbPath: string;
  let db: AppDb;
  let sqlite: Database.Database;
  let validMasterKeyHex: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-branding-redesign-"));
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
  // 1. Boilerplate H2 Filtering Without Breaking homepage-messaging 1.0.0 Diffs
  // =========================================================================

  it("filters noisy boilerplate H2 headings at the signal layer while keeping homepage-messaging 1.0.0 schema and diff hashes intact", () => {
    const html = `
      <!doctype html>
      <html lang="fr">
        <head>
          <title>BoursoBank — La banque la moins chère</title>
          <meta name="description" content="Ouvrez votre compte bancaire en ligne gratuit avec BoursoBank." />
        </head>
        <body>
          <h1>La banque que l'on a envie de recommander</h1>
          <h2>Carte bancaire gratuite sous conditions d'utilisation*</h2>
          <h2>Épargne, Bourse et crédit 100% en ligne</h2>
          <h2>Détails des conditions</h2>
          <h2>Mentions légales</h2>
          <h2>Gestion des cookies</h2>
          <h2>Plan du site</h2>
          <p>Jusqu'à 150 € offerts pour toute première ouverture de compte.</p>
          <a href="/ouvrir-compte" class="btn primary">Ouvrir un compte</a>
        </body>
      </html>
    `;

    const t1 = "2026-12-20T10:00:00.000Z";
    const t2 = "2026-12-27T10:00:00.000Z";
    const snap1 = extractHomepageMessaging(
      html,
      "https://www.boursobank.com/",
      "https://www.boursobank.com/",
      200,
      t1
    );
    const snap2 = extractHomepageMessaging(
      html,
      "https://www.boursobank.com/",
      "https://www.boursobank.com/",
      200,
      t2
    );

    // Collector 1.0.0 output MUST still contain raw H2 claims & stable contentHash!
    expect(snap1.h2Claims).toContain("Détails des conditions");
    expect(snap1.contentHash).toBe(snap2.contentHash);

    const makeObs = (
      id: string,
      val: HomepageMessagingValue,
      fetchedAt: string
    ): ObservationRecord<HomepageMessagingValue> => ({
      id,
      runId: `run-${id}`,
      brandId: "brand-bourso",
      capability: "homepage_messaging",
      provider: "direct_public_html",
      endpoint: "GET https://{domain}/",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 80,
      cached: false,
      costUsd: 0,
      evidence: { sourceUrl: val.sourceUrl, finalUrl: val.finalUrl, capturedAt: fetchedAt },
      typedValue: val,
      warnings: [],
      links: [{ label: "Homepage", url: val.finalUrl }],
      error: null,
      fetchedAt,
    });

    const unchangedDiff = compareHomepageMessaging({
      brandId: "brand-bourso",
      brandName: "BoursoBank",
      domain: "boursobank.com",
      before: makeObs("o1", snap1, t1),
      after: makeObs("o2", snap2, t2),
    });
    expect(unchangedDiff.comparisonStatus).toBe("unchanged");

    // Presentation/signal layer cleanly strips boilerplate headings
    expect(isBoilerplateHeading("Détails des conditions")).toBe(true);
    expect(isBoilerplateHeading("Mentions légales")).toBe(true);
    expect(isBoilerplateHeading("Gestion des cookies")).toBe(true);
    expect(isBoilerplateHeading("Carte bancaire gratuite sous conditions d'utilisation*")).toBe(false);

    const filtered = filterMeaningfulHeadings(snap1.h2Claims);
    expect(filtered).toEqual([
      "Carte bancaire gratuite sous conditions d'utilisation*",
      "Épargne, Bourse et crédit 100% en ligne",
    ]);

    const rtbs = deriveReasonsToBelieve({
      messagingObs: makeObs("o2", snap2, t2) as unknown as ObservationRecord,
      messagingVal: snap2,
      effectiveStartUrl: "https://www.boursobank.com/",
    });
    expect(rtbs.length).toBeGreaterThanOrEqual(2);
    expect(rtbs.length).toBeLessThanOrEqual(3);
    expect(rtbs.some((r) => /détails des conditions|mentions légales|cookies/i.test(r.claim))).toBe(false);
    expect(rtbs.every((r) => r.sourceUrl === "https://www.boursobank.com/")).toBe(true);
  });

  // =========================================================================
  // 2. Honest "free" Promo Theme Pilot
  // =========================================================================

  it('honestly analyzes the "free" theme: separates page vs unique-creative counts, excludes duplicates/boilerplate/100€ false hits, retains conditions, and flags unreadable media assets', () => {
    const report = analyzeFreePromoTheme({
      pages: [
        {
          id: "page-1",
          title: "BoursoBank Homepage",
          url: "https://www.boursobank.com/",
          capturedAt: "2026-12-27T10:00:00.000Z",
          status: "ok",
          texts: [
            "BoursoBank — La banque en ligne",
            "Carte Ultim gratuite sous conditions d'utilisation*",
            "Jusqu'à 150 € offerts pour l'ouverture de votre compte",
            "Détails des conditions : numéro vert gratuit",
            "Mentions légales — service client gratuit",
          ],
        },
        {
          // Duplicate canonical URL (trailing slash variant) -> must count ONCE
          id: "page-1-dup",
          title: "BoursoBank Homepage Duplicate",
          url: "https://www.boursobank.com",
          capturedAt: "2026-12-27T10:05:00.000Z",
          status: "ok",
          texts: ["Carte gratuite"],
        },
        {
          // Welcome bonus page ONLY mentioning 100 € / 150 € -> must NOT falsely match "0 €"
          id: "page-2",
          title: "Offre de Bienvenue 150 €",
          url: "https://www.boursobank.com/offres/bienvenue",
          capturedAt: "2026-12-27T10:10:00.000Z",
          status: "ok",
          texts: [
            "Jusqu'à 150 € offerts pour toute ouverture",
            "100 € de prime de bienvenue dès le premier dépôt",
            "Cotisation 10,00 € / mois",
          ],
        },
      ],
      rawSavedAdCount: 28,
      adsSnapshotOk: true,
      adsCapturedAt: "2026-12-27T11:00:00.000Z",
      sampleAds: [
        // 3 duplicate variants of the SAME ad creative -> must collapse to 1 unique creative!
        {
          adArchiveId: "ad-1a",
          headline: "Carte bancaire à 0 €",
          body: "Profitez d'une carte sans frais à l'étranger, sous conditions d'un paiement par mois*.",
          ctaText: "Ouvrir un compte",
          platforms: ["facebook"],
          startDate: "2026-12-20T09:00:00.000Z",
          snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-1a",
          landingUrl: "https://www.boursobank.com/carte-ultim",
          imageUrls: ["https://cdn.example.com/ultim.jpg"],
        },
        {
          adArchiveId: "ad-1b",
          headline: "Carte bancaire à 0 €",
          body: "Profitez d'une carte sans frais à l'étranger, sous conditions d'un paiement par mois*.",
          ctaText: "Ouvrir un compte",
          platforms: ["instagram"],
          startDate: "2026-12-21T09:00:00.000Z",
          snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-1b",
          landingUrl: "https://www.boursobank.com/carte-ultim",
          imageUrls: ["https://cdn.example.com/ultim.jpg"],
        },
        {
          adArchiveId: "ad-1c",
          headline: "Carte bancaire à 0 €",
          body: "Profitez d'une carte sans frais à l'étranger, sous conditions d'un paiement par mois*.",
          ctaText: "Ouvrir un compte",
          platforms: ["instagram"],
          startDate: "2026-12-22T09:00:00.000Z",
          snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-1c",
        },
        // False monetary hit ad: 100 € & 150 € welcome bonus ONLY -> must NOT match "free"
        {
          adArchiveId: "ad-2",
          headline: "Pink Weekend : 150 € offerts",
          body: "Recevez 100 € immédiatement puis 50 € avec la mobilité bancaire.",
          ctaText: "En profiter",
          platforms: ["facebook"],
          startDate: "2026-12-23T09:00:00.000Z",
          snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-2",
        },
        // Unreadable video-only creative (no copy) -> excluded from text denominator, flagged honestly
        {
          adArchiveId: "ad-3-video",
          headline: null,
          body: null,
          ctaText: "En savoir plus",
          platforms: ["instagram"],
          startDate: "2026-12-24T09:00:00.000Z",
          snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-3-video",
          hasVideo: true,
        },
        // Distinct English "free" creative with "selon utilisation" condition
        {
          adArchiveId: "ad-4",
          headline: "Free everyday banking",
          body: "No hidden monthly fee, selon utilisation de votre carte.",
          ctaText: "Learn More",
          platforms: ["facebook"],
          startDate: "2026-12-25T09:00:00.000Z",
          snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-4",
        },
      ],
    });

    // Separate page counts: 2 unique eligible pages, only 1 matches "free" (150 €/100 € page excluded!)
    expect(report.pages.eligibleCount).toBe(2);
    expect(report.pages.matchingCount).toBe(1);
    expect(report.pages.excludedBoilerplateCount).toBeGreaterThanOrEqual(2);
    expect(report.pages.items[0]?.matchedTerms).toContain("gratuite");
    expect(
      report.pages.items[0]?.conditions.some((c) => /sous conditions/i.test(c))
    ).toBe(true);
    expect(report.pages.items[0]?.sourceUrl).toBe("https://www.boursobank.com/");
    expect(report.pages.items[0]?.capturedAt).toBe("2026-12-27T10:00:00.000Z");

    // Separate unique creative counts:
    // 6 raw sample ads -> 4 unique creatives (2 duplicates collapsed) -> 1 video-only unreadable -> 3 eligible text creatives -> 2 matching!
    expect(report.creatives.rawSavedAdCount).toBe(28);
    expect(report.creatives.uniqueCreativeCount).toBe(4);
    expect(report.creatives.duplicateVariantsCollapsed).toBe(2);
    expect(report.creatives.unreadableMediaCount).toBe(1);
    expect(report.creatives.eligibleCount).toBe(3);
    expect(report.creatives.matchingCount).toBe(2);

    // Duplicate creative counted ONCE with variantCount=3 and attached conditions preserved
    const ultimMatch = report.creatives.items.find((i) => i.id === "ad-1a");
    expect(ultimMatch).toBeDefined();
    expect(ultimMatch?.variantCount).toBe(3);
    expect(ultimMatch?.matchedTerms).toEqual(expect.arrayContaining(["0 €", "sans frais"]));
    expect(
      ultimMatch?.conditions.some((c) => /sous conditions/i.test(c))
    ).toBe(true);
    expect(ultimMatch?.sourceUrl).toBe("https://www.facebook.com/ads/library/?id=ad-1a");

    // 100 € / 150 € bonus ad is NOT in matches
    expect(report.creatives.items.some((i) => i.id === "ad-2")).toBe(false);

    // "selon utilisation" condition preserved on ad-4
    const freeAdMatch = report.creatives.items.find((i) => i.id === "ad-4");
    expect(freeAdMatch?.matchedTerms).toContain("Free");
    expect(
      freeAdMatch?.conditions.some((c) => /selon utilisation/i.test(c))
    ).toBe(true);

    // Unreadable video-only asset flagged honestly with dated clickable link
    expect(report.creatives.unreadableAssets).toHaveLength(1);
    expect(report.creatives.unreadableAssets[0]?.id).toBe("ad-3-video");
    expect(report.creatives.unreadableAssets[0]?.hasVideo).toBe(true);
    expect(report.creatives.unreadableAssets[0]?.sourceUrl).toBe(
      "https://www.facebook.com/ads/library/?id=ad-3-video"
    );

    // Also verify buildVisualShowcaseCards pairs 1 Homepage Hero + 2 distinct active Ads
    const cards = buildVisualShowcaseCards({
      brandName: "BoursoBank",
      effectiveStartUrl: "https://www.boursobank.com/",
      adsSnapshotObs: {
        id: "obs-ads",
        runId: "r1",
        brandId: "b1",
        capability: "paid_ads",
        provider: "treg_meta_ads",
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 50,
        cached: false,
        costUsd: 0,
        evidence: {},
        typedValue: {},
        warnings: [],
        links: [],
        error: null,
        fetchedAt: "2026-12-27T11:00:00.000Z",
      },
      adsVal: {
        mode: "advertiser_snapshot",
        sampleAds: [
          {
            adArchiveId: "ad-1a",
            headline: "Carte bancaire à 0 €",
            body: "Sans frais à l'étranger",
            platforms: ["facebook"],
            startDate: "2026-12-20T09:00:00.000Z",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-1a",
            landingUrl: "https://www.boursobank.com/carte-ultim",
            imageUrls: ["https://cdn.example.com/ultim.jpg"],
          },
          {
            adArchiveId: "ad-1b",
            headline: "Carte bancaire à 0 €",
            body: "Sans frais à l'étranger",
            platforms: ["instagram"],
            startDate: "2026-12-21T09:00:00.000Z",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-1b",
          },
          {
            adArchiveId: "ad-2",
            headline: "Pink Weekend : 150 € offerts",
            body: "Offre de bienvenue",
            platforms: ["facebook"],
            startDate: "2026-12-23T09:00:00.000Z",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-2",
          },
        ],
      },
    });
    expect(cards).toHaveLength(3);
    expect(cards[0]?.kind).toBe("homepage_hero");
    expect(cards[1]?.kind).toBe("ad_creative");
    expect(cards[2]?.kind).toBe("ad_creative");
    expect(cards[1]?.signaturePhrase).not.toBe(cards[2]?.signaturePhrase);
  });

  // =========================================================================
  // 3. Brand-Scoped Evidence Export & Cited Draft Import (Human Gate) + Migration #5
  // =========================================================================

  it("exports brand-scoped evidence with zero vault secrets, enforces locked/stale/citation checks on draft import, and preserves human locks on explicit accept and re-run", async () => {
    const env = { VAULT_MASTER_KEY: validMasterKeyHex };
    const secretToken = "treg_live_super_secret_token_99887766";
    await saveConnectorSecret(
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: secretToken,
      },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "FR Banking Branding Audit",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const brandId = proj.brands[0].id;
    const now = "2026-12-27T12:00:00.000Z";

    await db.insert(runs).values({
      id: "run-ev-1",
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
        id: "obs-hp-1",
        runId: "run-ev-1",
        brandId,
        capability: "homepage_messaging",
        provider: "direct_public_html",
        endpoint: "GET https://{domain}/",
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 65,
        cached: false,
        costUsd: 0,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          sourceUrl: "https://boursobank.com/",
          finalUrl: "https://www.boursobank.com/",
          httpStatus: 200,
          title: "BoursoBank — La banque moins chère",
          metaDescription: "Compte bancaire en ligne gratuit.",
          h1Claims: ["La banque que l'on a envie de recommander"],
          h2Claims: ["Carte gratuite sous conditions*", "Détails des conditions"],
          topCtas: [{ text: "Ouvrir un compte", href: "https://www.boursobank.com/ouvrir" }],
          promoSnippets: ["Jusqu'à 150 € offerts"],
          contentHash: "hash-bourso-1",
          capturedAt: now,
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: now,
      },
      {
        id: "obs-ad-1",
        runId: "run-ev-1",
        brandId,
        capability: "paid_ads",
        provider: "treg_meta_ads",
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 110,
        cached: false,
        costUsd: 0.01,
        evidenceJson: "{}",
        typedValueJson: JSON.stringify({
          mode: "advertiser_snapshot",
          country: "FR",
          metaPageId: "132746953466063",
          activeAdCount: 2,
          adsReturned: 2,
          truncated: false,
          sampleAds: [
            {
              adArchiveId: "meta-101",
              headline: "Carte Ultim 0 €",
              body: "Sans frais à l'étranger sous conditions d'utilisation.",
              ctaText: "En savoir plus",
              platforms: ["facebook", "instagram"],
              startDate: "2026-12-20T08:00:00.000Z",
              snapshotUrl: "https://www.facebook.com/ads/library/?id=meta-101",
              landingUrl: "https://www.boursobank.com/ultim",
              imageUrls: ["https://cdn.example.com/ad101.jpg"],
            },
          ],
        }),
        warningsJson: "[]",
        linksJson: "[]",
        errorJson: null,
        fetchedAt: now,
      },
    ]);

    await createBrandOffer(
      proj.id,
      brandId,
      {
        title: "BoursoBank Ultim",
        priceSummary: "0 €/mois sous conditions",
        sourceUrl: "https://www.boursobank.com/ultim",
      },
      db
    );

    await saveManualCapture(
      {
        projectId: proj.id,
        brandId,
        section: "branding",
        slotKey: "homepage_hero_screenshot",
        title: "Hero Screenshot Dec 2026",
        fileName: "hero.png",
        mimeType: "image/png",
        buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      },
      { db, dataDir }
    );

    // Human locks valueProposition
    await saveBrandProfile(
      proj.id,
      brandId,
      { valueProposition: "HUMAN LOCKED PROMISE — DO NOT TOUCH" },
      db
    );

    // 3a. Export Evidence Bundle
    const bundle = await buildBrandEvidenceBundle(proj.id, brandId, db);
    expect(bundle).not.toBeNull();
    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain(secretToken);
    expect(serialized).not.toContain("ciphertext");
    expect(serialized).not.toContain("storedRelPath");
    expect(bundle!.snapshotFingerprint).toMatch(/^[a-f0-9]{32}$/);
    expect(bundle!.evidenceTimestamps.homepageCapturedAt).toBe(now);
    expect(bundle!.evidenceTimestamps.adsCapturedAt).toBe(now);
    expect(bundle!.currentProfile.lockedFields).toContain("valueProposition");
    expect(bundle!.evidence.homepageMessaging?.filteredH2Claims).not.toContain(
      "Détails des conditions"
    );
    expect(bundle!.evidenceIndex.some((e) => e.ref === "homepage:obs-hp-1")).toBe(true);
    expect(bundle!.evidenceIndex.some((e) => e.ref === "ad:meta-101")).toBe(true);

    // 3b. Reject draft targeting human-locked field
    await expect(
      createBrandingDraftProposal(
        proj.id,
        brandId,
        {
          baseSnapshotFingerprint: bundle!.snapshotFingerprint,
          sourceAgent: "BrandAnalystBot",
          proposedProfile: { valueProposition: "Agent tries to overwrite locked promise" },
          citations: [
            {
              field: "valueProposition",
              evidenceRef: "homepage:obs-hp-1",
              label: "Homepage",
              url: "https://www.boursobank.com/",
            },
          ],
        },
        db
      )
    ).rejects.toMatchObject({ code: "LOCKED_FIELD_CONFLICT", httpStatus: 409 });

    // 3c. Reject stale snapshot fingerprint
    await expect(
      createBrandingDraftProposal(
        proj.id,
        brandId,
        {
          baseSnapshotFingerprint: "stale-fingerprint-00000000000000",
          proposedProfile: { toneOfVoice: "Direct and price-led." },
          citations: [
            {
              field: "toneOfVoice",
              evidenceRef: "homepage:obs-hp-1",
              label: "Homepage",
              url: "https://www.boursobank.com/",
            },
          ],
        },
        db
      )
    ).rejects.toMatchObject({ code: "STALE_DRAFT", httpStatus: 409 });

    // 3d. Reject uncited claims & unknown evidenceRef
    await expect(
      createBrandingDraftProposal(
        proj.id,
        brandId,
        {
          baseSnapshotFingerprint: bundle!.snapshotFingerprint,
          proposedProfile: { toneOfVoice: "Bold and reassuring." },
          citations: [],
        },
        db
      )
    ).rejects.toMatchObject({ code: "MISSING_CITATION", httpStatus: 400 });

    await expect(
      createBrandingDraftProposal(
        proj.id,
        brandId,
        {
          baseSnapshotFingerprint: bundle!.snapshotFingerprint,
          proposedProfile: { toneOfVoice: "Bold and reassuring." },
          citations: [
            {
              field: "toneOfVoice",
              evidenceRef: "homepage:nonexistent-id",
              label: "Hallucinated Source",
              url: "https://www.boursobank.com/",
            },
          ],
        },
        db
      )
    ).rejects.toMatchObject({ code: "INVALID_EVIDENCE_REF", httpStatus: 400 });

    // 3e. Valid cited draft enters Pending state WITHOUT mutating brand_profiles
    const pendingDraft = await createBrandingDraftProposal(
      proj.id,
      brandId,
      {
        baseSnapshotFingerprint: bundle!.snapshotFingerprint,
        sourceAgent: "BrandAnalystBot",
        notes: "Synthesized from Dec 2026 homepage & Meta snapshot",
        proposedProfile: {
          toneOfVoice: "Accessible, peer-recommended, and explicitly price-led.",
          targetAudience: "Digital-first everyday banking customers and frequent travelers.",
        },
        proposedReasonsToBelieve: [
          {
            claim: "Carte Ultim à 0 € sans frais à l'étranger sous conditions d'utilisation",
            sourceLabel: "Meta Ad Library",
            sourceUrl: "https://www.facebook.com/ads/library/?id=meta-101",
            evidenceRef: "ad:meta-101",
            inferred: false,
          },
        ],
        citations: [
          {
            field: "toneOfVoice",
            evidenceRef: "homepage:obs-hp-1",
            label: "Homepage capture",
            url: "https://www.boursobank.com/",
            inferred: true,
          },
          {
            field: "targetAudience",
            evidenceRef: "ad:meta-101",
            label: "Active Meta ad",
            url: "https://www.facebook.com/ads/library/?id=meta-101",
            inferred: true,
          },
        ],
      },
      db
    );

    expect(pendingDraft?.status).toBe("pending");
    const profileBeforeAccept = await getBrandProfile(proj.id, brandId, db);
    expect(profileBeforeAccept?.toneOfVoice).toBe("");
    expect(profileBeforeAccept?.targetAudience).toBe("");

    // Reject flow leaves brand_profiles unchanged
    const rejected = await rejectBrandingDraftProposal(
      proj.id,
      brandId,
      pendingDraft!.id,
      db
    );
    expect(rejected?.status).toBe("rejected");
    const profileAfterReject = await getBrandProfile(proj.id, brandId, db);
    expect(profileAfterReject?.toneOfVoice).toBe("");

    // Submit a fresh pending draft and explicitly Accept
    const draftToAccept = await createBrandingDraftProposal(
      proj.id,
      brandId,
      {
        baseSnapshotFingerprint: bundle!.snapshotFingerprint,
        sourceAgent: "BrandAnalystBot",
        proposedProfile: {
          toneOfVoice: "Accessible, peer-recommended, and price-led.",
          targetAudience: "Digital-first customers & frequent travelers.",
        },
        proposedReasonsToBelieve: [
          {
            claim: "Carte Ultim à 0 € sans frais à l'étranger sous conditions",
            sourceLabel: "Meta Ad Library",
            sourceUrl: "https://www.facebook.com/ads/library/?id=meta-101",
            evidenceRef: "ad:meta-101",
            inferred: false,
          },
        ],
        citations: [
          {
            field: "toneOfVoice",
            evidenceRef: "homepage:obs-hp-1",
            label: "Homepage capture",
            url: "https://www.boursobank.com/",
            inferred: true,
          },
          {
            field: "targetAudience",
            evidenceRef: "ad:meta-101",
            label: "Active Meta ad",
            url: "https://www.facebook.com/ads/library/?id=meta-101",
            inferred: true,
          },
        ],
      },
      db
    );

    const accepted = await acceptBrandingDraftProposal(
      proj.id,
      brandId,
      draftToAccept!.id,
      db
    );
    expect(accepted?.draft.status).toBe("accepted");
    expect(accepted?.profile.valueProposition).toBe(
      "HUMAN LOCKED PROMISE — DO NOT TOUCH"
    );
    expect(accepted?.profile.toneOfVoice).toBe(
      "Accessible, peer-recommended, and price-led."
    );
    expect(accepted?.profile.targetAudience).toBe(
      "Digital-first customers & frequent travelers."
    );
    expect(accepted?.profile.reasonsToBelieve).toHaveLength(1);
    expect(accepted?.profile.lockedFields).toEqual(["valueProposition"]);

    // Re-run capture draft: locked valueProposition MUST remain untouched!
    const rerun = await draftBrandProfileFromLatestCapture(proj.id, brandId, db);
    expect(rerun?.profile.valueProposition).toBe(
      "HUMAN LOCKED PROMISE — DO NOT TOUCH"
    );
    expect(rerun?.skippedLockedFields).toContain("valueProposition");

    const listedDrafts = await listBrandBrandingDrafts(proj.id, brandId, db);
    expect(listedDrafts?.length).toBe(2);
  });

  it("applies migration #5 cleanly onto an existing v0.5 database without losing brand_profiles rows", () => {
    const legacyDbPath = path.join(tmpDir, "legacy-v05.db");
    const legacySqlite = new Database(legacyDbPath);
    legacySqlite.pragma("foreign_keys = ON");
    legacySqlite.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      CREATE TABLE folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
      CREATE TABLE projects (id TEXT PRIMARY KEY, folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT 'FR', preset_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE project_brands (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, domain TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, aliases_json TEXT NOT NULL DEFAULT '[]', overrides_json TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE brand_profiles (
        brand_id TEXT PRIMARY KEY NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
        target_audience TEXT NOT NULL DEFAULT '',
        value_proposition TEXT NOT NULL DEFAULT '',
        tone_of_voice TEXT NOT NULL DEFAULT '',
        visual_guidelines TEXT NOT NULL DEFAULT '',
        editorial_notes TEXT NOT NULL DEFAULT '',
        locked_fields_json TEXT NOT NULL DEFAULT '[]',
        draft_sources_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations VALUES (1, '001_projects_folder_id_fk', '2026-12-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES (2, '002_legacy_preset_axa_entry_url', '2026-12-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES (3, '003_v041_hardening_columns_and_paid_ops', '2026-12-01T00:00:00Z');
      INSERT INTO schema_migrations VALUES (4, '004_v05_core_marketing_workspace', '2026-12-01T00:00:00Z');
      INSERT INTO projects VALUES ('p-legacy', NULL, 'Legacy Project', '', 'FR', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      INSERT INTO project_brands VALUES ('b-legacy', 'p-legacy', 'boursobank.com', 'BoursoBank', 0, '[]', '{}');
      INSERT INTO brand_profiles VALUES ('b-legacy', 'Existing audience', 'Existing promise', 'Warm', '', '', '["valueProposition"]', '[]', '2026-12-01T00:00:00Z');
    `);
    legacySqlite.close();

    const upgraded = initDatabase(legacyDbPath);
    try {
      const migratedRow = upgraded.sqlite
        .prepare(
          "SELECT value_proposition, reasons_to_believe_json, showcase_items_json FROM brand_profiles WHERE brand_id = 'b-legacy'"
        )
        .get() as {
        value_proposition: string;
        reasons_to_believe_json: string;
        showcase_items_json: string;
      };
      expect(migratedRow.value_proposition).toBe("Existing promise");
      expect(migratedRow.reasons_to_believe_json).toBe("[]");
      expect(migratedRow.showcase_items_json).toBe("[]");

      const mig5 = upgraded.sqlite
        .prepare("SELECT version, name FROM schema_migrations WHERE version = 5")
        .get() as { version: number; name: string } | undefined;
      expect(mig5?.version).toBe(5);
    } finally {
      upgraded.sqlite.close();
    }
  });

  // =========================================================================
  // 4. Search Snippet CRUD (URL Sanitization) & Product Vault Count Isolation
  // =========================================================================

  it("supports search snippet CRUD with strict URL sanitization and isolates Product Vault capture counts from section=branding uploads", async () => {
    const proj = await createProject(
      {
        name: "Snippets & Vault Test",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const brandId = proj.brands[0].id;

    // Reject javascript: URL on create
    await expect(
      createBrandSearchSnippet(
        proj.id,
        brandId,
        {
          engine: "Google",
          query: "BoursoBank avis",
          url: "javascript:alert(1)",
          snippet: "Malicious snippet",
        },
        db
      )
    ).rejects.toBeInstanceOf(BrandingValidationError);

    // Reject credentialed URL on create
    await expect(
      createBrandSearchSnippet(
        proj.id,
        brandId,
        {
          engine: "Kagi",
          query: "BoursoBank tarifs",
          url: "https://user:pass@boursobank.com/tarifs",
          snippet: "Bad URL",
        },
        db
      )
    ).rejects.toMatchObject({ code: "INVALID_URL" });

    // Create, list, update, reject bad URL on update, and delete
    const created = await createBrandSearchSnippet(
      proj.id,
      brandId,
      {
        engine: "Kagi",
        query: "boursobank carte gratuite",
        locale: "fr-FR",
        capturedDate: "2026-12-27",
        publisher: "BoursoBank",
        url: "https://www.boursobank.com/banque/carte-bancaire-gratuite-ultim",
        snippet: "Carte Ultim gratuite dès 1 paiement par mois, sans frais à l'étranger.",
      },
      db
    );
    expect(created?.engine).toBe("Kagi");

    const listed = await listBrandSearchSnippets(proj.id, brandId, db);
    expect(listed).toHaveLength(1);

    await expect(
      updateBrandSearchSnippet(
        proj.id,
        brandId,
        created!.id,
        { url: "javascript:void(0)" },
        db
      )
    ).rejects.toMatchObject({ code: "INVALID_URL" });

    const updated = await updateBrandSearchSnippet(
      proj.id,
      brandId,
      created!.id,
      { engine: "Google", publisher: "BoursoBank Officiel" },
      db
    );
    expect(updated?.engine).toBe("Google");
    expect(updated?.publisher).toBe("BoursoBank Officiel");

    const deleted = await deleteBrandSearchSnippet(proj.id, brandId, created!.id, db);
    expect(deleted).toBe(true);
    expect(await listBrandSearchSnippets(proj.id, brandId, db)).toHaveLength(0);

    // Product Vault capture count isolation from section="branding" uploads
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await saveManualCapture(
      {
        projectId: proj.id,
        brandId,
        section: "product_ux",
        slotKey: "logged_in_app_ui",
        title: "App Home Screen",
        fileName: "app-home.png",
        mimeType: "image/png",
        buffer: pngBytes,
      },
      { db, dataDir }
    );
    await saveManualCapture(
      {
        projectId: proj.id,
        brandId,
        section: "offers_pricing",
        slotKey: "private_fee_brochure",
        title: "Tarifs PDF",
        fileName: "tarifs.pdf",
        mimeType: "application/pdf",
        buffer: Buffer.from("%PDF-1.4\n"),
      },
      { db, dataDir }
    );
    await saveManualCapture(
      {
        projectId: proj.id,
        brandId,
        section: "branding",
        slotKey: "homepage_hero_screenshot",
        title: "Homepage Hero Screenshot",
        fileName: "hero.png",
        mimeType: "image/png",
        buffer: pngBytes,
      },
      { db, dataDir }
    );
    await saveManualCapture(
      {
        projectId: proj.id,
        brandId,
        section: "branding",
        slotKey: "brand_visual_reference",
        title: "Brand Creative Ref",
        fileName: "creative.png",
        mimeType: "image/png",
        buffer: pngBytes,
      },
      { db, dataDir }
    );

    const allCaptures = (await listBrandManualCaptures(proj.id, brandId, { db })) || [];
    const brandingOnly =
      (await listBrandManualCaptures(proj.id, brandId, { db, section: "branding" })) ||
      [];
    const productVaultOnly = filterProductVaultCaptures(allCaptures);

    expect(allCaptures).toHaveLength(4);
    expect(brandingOnly).toHaveLength(2);
    expect(productVaultOnly).toHaveLength(2);
    expect(productVaultOnly.every((c) => c.section !== "branding")).toBe(true);
  });

  // =========================================================================
  // 5. Treg landingUrl / imageUrls Parsing Preservation & 1.5MB maxBytes
  // =========================================================================

  it("keeps landingUrl separate from snapshotUrl, preserves sanitized imageUrls, and handles >400KB Virlo payloads without false truncation", async () => {
    const rawVirlo = JSON.stringify({
      data: [
        {
          id: "virlo-ad-9001",
          url: "https://www.facebook.com/ads/library/?id=virlo-ad-9001",
          started_at: "2026-12-22T09:00:00.000Z",
          publisher_platforms: ["facebook", "instagram"],
          creatives: [
            {
              title: "Carte Ultim 0 €",
              body: "Voyagez sans frais partout dans le monde.",
              cta_text: "Ouvrir un compte",
              link_url: "https://www.boursobank.com/banque/carte-ultim",
              image_url: "https://scontent.xx.fbcdn.net/v/t39.35426-6/hero.jpg?sig=abc",
              thumbnail_url: "javascript:alert(1)",
              images: [
                {
                  resized_image_url:
                    "https://scontent.xx.fbcdn.net/v/t39.35426-6/card-2.jpg?sig=def",
                },
                {
                  original_image_url: "https://user:pass@evil.example.com/leak.jpg",
                },
              ],
            },
          ],
        },
        {
          id: "virlo-ad-9002",
          url: "https://www.facebook.com/ads/library/?id=virlo-ad-9002",
          started_at: "2026-12-23T09:00:00.000Z",
          publisher_platforms: ["instagram"],
          creatives: [
            {
              media_type: "video",
              video_url: "https://video.xx.fbcdn.net/v/clip.mp4",
              link_url: "https://www.boursobank.com/app",
            },
          ],
        },
      ],
      advertiser: {
        platform_data: { ad_count: 2 },
      },
    });

    const parsed = parseTregAdvertiserPayload(
      rawVirlo,
      { country: "FR", metaPageId: "132746953466063" },
      "call-9001",
      "confirmed"
    );

    expect(parsed.sampleAds?.[0]?.snapshotUrl).toBe(
      "https://www.facebook.com/ads/library/?id=virlo-ad-9001"
    );
    expect(parsed.sampleAds?.[0]?.landingUrl).toBe(
      "https://www.boursobank.com/banque/carte-ultim"
    );
    expect(parsed.sampleAds?.[0]?.imageUrls).toEqual([
      "https://scontent.xx.fbcdn.net/v/t39.35426-6/hero.jpg?sig=abc",
      "https://scontent.xx.fbcdn.net/v/t39.35426-6/card-2.jpg?sig=def",
    ]);
    expect(parsed.sampleAds?.[1]?.hasVideo).toBe(true);
    expect(parsed.sampleAds?.[1]?.landingUrl).toBe("https://www.boursobank.com/app");

    // Verify large (~550 KB) Virlo payload with long signed CDN URLs succeeds under 1_500_000 maxBytes
    const env = { VAULT_MASTER_KEY: validMasterKeyHex };
    await saveConnectorSecret(
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: "treg_live_large_payload_test_key",
      },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "Large Virlo Payload Test",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const bId = proj.brands[0].id;
    await updateBrandOverrides(proj.id, bId, { metaPageId: "132746953466063" }, db);

    const longSignedSig = "s".repeat(1800);
    const largeAds = Array.from({ length: 260 }, (_, idx) => ({
      id: `large-ad-${idx}`,
      url: `https://www.facebook.com/ads/library/?id=large-ad-${idx}`,
      started_at: "2026-12-20T09:00:00.000Z",
      publisher_platforms: ["facebook"],
      creatives: [
        {
          title: `BoursoBank Ad ${idx}`,
          body: "Compte gratuit sans frais cachés.",
          cta_text: "Ouvrir",
          link_url: "https://www.boursobank.com/compte",
          image_url: `https://scontent.xx.fbcdn.net/v/img-${idx}.jpg?sig=${longSignedSig}`,
        },
      ],
    }));
    const largePayload = JSON.stringify({
      data: largeAds,
      advertiser: { platform_data: { ad_count: largeAds.length } },
    });
    expect(Buffer.byteLength(largePayload, "utf8")).toBeGreaterThan(500_000);
    expect(Buffer.byteLength(largePayload, "utf8")).toBeLessThan(1_500_000);

    const largeFetch = vi.fn(async () => {
      return new Response(largePayload, {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-treg-cost-micro": "10000",
          "x-treg-call-id": "call_large_1",
        },
      });
    });

    const quote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [bId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    const exec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: quote.approvalTokenId, brandIds: [bId] },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: {
          fetchImpl: largeFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
        },
      }
    );

    expect(exec.results[0]?.status).toBe("ok");
    expect(exec.results[0]?.adsReturned).toBe(260);
    const obsRows = await db
      .select()
      .from(observations)
      .where(eq(observations.runId, exec.runId));
    expect(obsRows[0]?.status).toBe("ok");
    const storedVal = JSON.parse(obsRows[0].typedValueJson);
    expect(storedVal.sampleAds[0].landingUrl).toBe("https://www.boursobank.com/compte");
    expect(storedVal.sampleAds[0].imageUrls[0]).toContain("scontent.xx.fbcdn.net");

    // Sanity check convenience wrapper `analyzeBrandFreePromoTheme`
    const pilotFromObs = analyzeBrandFreePromoTheme({
      adsSnapshotObs: {
        id: obsRows[0].id,
        runId: obsRows[0].runId,
        brandId: bId,
        capability: "paid_ads",
        provider: "treg_meta_ads",
        endpoint: ALLOWLISTED_TREG_ENDPOINT,
        schemaVersion: "1.0.0",
        status: "ok",
        latencyMs: 10,
        cached: false,
        costUsd: 0.01,
        evidence: {},
        typedValue: storedVal,
        warnings: [],
        links: [],
        error: null,
        fetchedAt: obsRows[0].fetchedAt,
      },
      adsVal: storedVal,
    });
    expect(pilotFromObs.creatives.rawSavedAdCount).toBe(260);
    expect(pilotFromObs.creatives.matchingCount).toBe(100);
  });
});
