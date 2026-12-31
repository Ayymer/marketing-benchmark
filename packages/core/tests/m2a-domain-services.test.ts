import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  acceptBrandingDraftProposal,
  addSwipeBoardItem,
  applyCampaignEuReachEnrichment,
  assertSafeStorageObjectKey,
  BrandingValidationError,
  buildAgentBrandContext,
  buildBrandEvidenceBundle,
  buildCapabilityMatrix,
  buildProjectMonetizationReport,
  CampaignActivationError,
  CaptureSecurityError,
  campaigns,
  computePlainEnglishFeeDiffs,
  computeProjectMessagingDiff,
  createAppDb,
  createBrandCampaign,
  createBrandingDraftProposal,
  createBrandOffer,
  createBrandSearchSnippet,
  createExternalCommsItem,
  createFeeSchedule,
  createFolder,
  createInMemoryStorageProvider,
  createPriceChartMetricRow,
  createRun,
  createSecurityIncidentItem,
  createSwipeBoard,
  deleteFolder,
  deleteManualCapture,
  deletePriceChartItem,
  deleteSwipeBoardItem,
  feeScheduleSnapshots,
  getBrandProfile,
  getClientPoolEstimate,
  getFeeSchedule,
  getProjectDetail,
  getProjectFeed,
  getRunDetail,
  groupImportedAdsIntoCampaigns,
  ingestBrandActivations,
  LibraryValidationError,
  listAgentProjects,
  listBrandBrandingDrafts,
  listBrandCampaigns,
  listBrandOffers,
  listBrandSearchSnippets,
  listExternalCommsItems,
  listFeeScheduleSnapshots,
  listFolders,
  listProjectFeeSchedules,
  listProjectFlows,
  listProjectPriceChart,
  listProjectSwipeBoards,
  listSecurityIncidentItems,
  listSwipeBoardItems,
  type MediaCachePort,
  observations,
  PERCA_MIGRATIONS_DIR,
  PriceChartMetricConflictError,
  priceChartItems,
  RevisionConflictError,
  readManualCaptureFile,
  recomputeClientPoolEstimate,
  reconcileStaleRuns,
  rejectBrandingDraftProposal,
  renderBattlecardMarkdownExport,
  renderBrandDossierMarkdownExport,
  renderProjectCsvExport,
  renderProjectMarkdownExport,
  reorderSwipeBoardItems,
  type SafeFetchPort,
  sanitizeAgentOutput,
  saveBrandProfile,
  saveManualCapture,
  submitAgentDraft,
  syncDatagouvTarifs,
  TarifsValidationError,
  updateBrandCampaign,
  updateBrandOffer,
  updateBrandOverrides,
  updateBrandSearchSnippet,
  updateExternalCommsItem,
  updateFeeSchedule,
  updateFolder,
  updateProject,
  updateRunProgress,
  upsertObservation,
  upsertPriceChartItem,
  WorkspaceScopeError,
  watchTarifPdf,
} from "../src/index.js";
import {
  createPgTestHarness,
  type PgTestHarness,
} from "../src/testing/pg-harness.js";
import {
  createDeterministicPdfBuffer,
  makeBinaryFetchResponse,
  makeTextFetchResponse,
  must,
  seedBenchmarkProject,
  seedWorkspaces,
  WS_ALPHA,
  WS_BETA,
} from "./helpers/m2a-fixtures.js";

const SAMPLE_DATAGOUV_CSV = [
  "etablissement;type_offre;frais_tenue_compte;cotisation_carte_debit_immediat;commission_intervention;retrait_deplace_zone_euro;paiement_hors_zone_euro_pct;retrait_hors_zone_euro_pct;frais_inactivite",
  "BNP Paribas;Esprit Libre Reference;30,00;46,00;8,00;1,00;2,90%;2,90%;2,50",
  "Societe Generale;Sobrio;24,00;42,00;8,00;1,00;2,70%;2,70%;2,00",
  "BoursoBank;Welcome;0,00;0,00;0,00;0,00;0,00%;1,69%;5,00",
].join("\n");

describe("M2a — Async Postgres Domain Services, Sanitizer & Workspace Isolation", () => {
  let harness: PgTestHarness;
  let db: ReturnType<typeof createAppDb>;

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
  });

  beforeEach(async () => {
    await harness.resetTables();
    await seedWorkspaces(db);
  });

  afterAll(async () => {
    await harness?.teardown();
  });

  it("handles Folders, Projects, Brands (F1A overrides + entryUrl), Runs, retry-safe Observations & Diff", async () => {
    const folder = await createFolder(db, WS_ALPHA, { name: "Banking France" });
    expect(folder.name).toBe("Banking France");
    const renamed = await updateFolder(db, WS_ALPHA, folder.id, {
      name: "FR Retail",
    });
    expect(renamed?.name).toBe("FR Retail");

    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );
    await updateProject(db, WS_ALPHA, project.id, { folderId: folder.id });

    // Preserve F1A advertiser overrides & entryUrl on partial override update
    const updatedBrand = await updateBrandOverrides(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      { entryUrl: "https://www.boursobank.com/compte" },
    );
    expect(updatedBrand?.overrides.metaPageId).toBe("123456789012345");
    expect(updatedBrand?.overrides.googleAdvertiserDomain).toBe(
      "boursobank.com",
    );
    expect(updatedBrand?.overrides.tiktokAdvertiserQuery).toBe("BoursoBank");
    expect(updatedBrand?.overrides.linkedinAdvertiserName).toBe("BoursoBank");
    expect(updatedBrand?.overrides.entryUrl).toBe(
      "https://www.boursobank.com/compte",
    );

    // Run + retry-safe observation upsert populates project_id and increments runs.revision
    const run1 = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
      }),
      "run1",
    );
    expect(run1.revision).toBe(0);

    const obs1 = must(
      await upsertObservation(db, WS_ALPHA, project.id, {
        runId: run1.id,
        brandId: brandA.id,
        capability: "messaging_positioning",
        provider: "homepage_fetch",
        endpoint: "https://www.boursobank.com/compte",
        schemaVersion: "1.0.0",
        status: "ok",
        typedValue: {
          title: "BoursoBank — La banque la moins chere",
          h1: "Ouvrez un compte 0€",
          metaDescription: "Compte bancaire sans frais et prime bienvenue 150€",
          heroCtas: ["Ouvrir un compte"],
        },
        evidence: {
          sourceUrl: "https://www.boursobank.com/compte",
          httpStatus: 200,
          capturedAt: new Date().toISOString(),
        },
      }),
      "obs1",
    );
    expect(obs1.runRevision).toBe(1);

    // Retry on the exact same (run_id, brand_id, capability, provider, endpoint)
    const obs1Retry = must(
      await upsertObservation(db, WS_ALPHA, project.id, {
        runId: run1.id,
        brandId: brandA.id,
        capability: "messaging_positioning",
        provider: "homepage_fetch",
        endpoint: "https://www.boursobank.com/compte",
        schemaVersion: "1.0.0",
        status: "ok",
        typedValue: {
          title: "BoursoBank — La banque la moins chere (v2)",
          h1: "Ouvrez un compte 0€ + 150€ offerts",
          metaDescription: "Compte bancaire gratuit",
          heroCtas: ["Ouvrir un compte", "Comparer les cartes"],
        },
      }),
      "obs1Retry",
    );
    expect(obs1Retry.runRevision).toBe(2);
    expect(obs1Retry.observation.id).toBe(obs1.observation.id);

    const rawObsRows = await db
      .select()
      .from(observations)
      .where(eq(observations.runId, run1.id));
    expect(rawObsRows).toHaveLength(1);
    expect(rawObsRows[0]?.projectId).toBe(project.id);

    await updateRunProgress(db, WS_ALPHA, project.id, run1.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
    });

    const run2 = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
      }),
      "run2",
    );
    await upsertObservation(db, WS_ALPHA, project.id, {
      runId: run2.id,
      brandId: brandA.id,
      capability: "messaging_positioning",
      provider: "homepage_fetch",
      endpoint: "https://www.boursobank.com/compte",
      schemaVersion: "1.0.0",
      status: "ok",
      typedValue: {
        title: "BoursoBank — Nouveau positionnement",
        h1: "Passez chez BoursoBank",
        metaDescription: "Banque en ligne leader",
        heroCtas: ["Demarrer"],
      },
    });
    await updateRunProgress(db, WS_ALPHA, project.id, run2.id, {
      status: "completed",
      completedAt: new Date().toISOString(),
    });

    const runDetail = await getRunDetail(db, WS_ALPHA, run1.id);
    expect(runDetail?.observations).toHaveLength(1);

    const detail = must(
      await getProjectDetail(db, WS_ALPHA, project.id, {
        runId: run2.id,
        compareRunId: run1.id,
      }),
      "projectDetail",
    );
    expect(detail.brands).toHaveLength(2);
    expect(detail.messagingDiffs.length).toBeGreaterThanOrEqual(1);

    const diff = await computeProjectMessagingDiff(
      db,
      WS_ALPHA,
      project.id,
      [brandA, brandB],
      run1.id,
      run2.id,
    );
    expect(diff.length).toBeGreaterThanOrEqual(1);

    const matrix = buildCapabilityMatrix(
      detail.brands,
      must(runDetail).observations,
    );
    expect(Object.keys(matrix).length).toBeGreaterThan(0);

    const md = renderProjectMarkdownExport(detail);
    expect(md).toContain("French Neobanks Q4");

    // Stale run reconciliation (P0.5):
    // 1. Stale free Layer 1 run (old heartbeat) IS reconciled
    // 2. Active Layer 1 run with recent heartbeat (old startedAt, fresh updatedAt) is NOT failed
    // 3. Paid Layer 2 run is NEVER reconciled by M2a (left to M2c)
    const oldTime = new Date(Date.now() - 60 * 60 * 1000);
    const staleRun = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
        status: "running",
        startedAt: oldTime,
      }),
      "staleRun",
    );
    expect(staleRun.status).toBe("running");

    const healthyHeartbeatRun = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
        status: "running",
        startedAt: oldTime,
      }),
      "healthyHeartbeatRun",
    );
    // Heartbeat updates `updated_at` to NOW
    await updateRunProgress(db, WS_ALPHA, project.id, healthyHeartbeatRun.id, {
      progress: { totalTasks: 4, completedTasks: 2 },
    });

    const paidRun = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer2_treg",
        status: "running",
        startedAt: oldTime,
      }),
      "paidRun",
    );

    const reconciled = await reconcileStaleRuns(db, WS_ALPHA, {
      staleThresholdMs: 15 * 60 * 1000,
    });
    expect(reconciled).toBe(1);

    const staleAfter = await getRunDetail(db, WS_ALPHA, staleRun.id);
    expect(staleAfter?.run.status).toBe("failed");
    const healthyAfter = await getRunDetail(
      db,
      WS_ALPHA,
      healthyHeartbeatRun.id,
    );
    expect(healthyAfter?.run.status).toBe("running");
    const paidAfter = await getRunDetail(db, WS_ALPHA, paidRun.id);
    expect(paidAfter?.run.status).toBe("running");

    // Deleting folder unassigns project without deleting it
    const deletedFolder = await deleteFolder(db, WS_ALPHA, folder.id);
    expect(deletedFolder).toBe(true);
    expect(await listFolders(db, WS_ALPHA)).toHaveLength(0);
    const detailAfterFolderDelete = await getProjectDetail(
      db,
      WS_ALPHA,
      project.id,
    );
    expect(detailAfterFolderDelete?.project.folderId).toBeNull();
  });

  it("handles Branding Profiles, Search Snippets, Evidence Bundle, Draft Accept/Reject & Human Locks", async () => {
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);

    const empty = await getBrandProfile(db, WS_ALPHA, project.id, brandA.id);
    expect(empty?.revision).toBe(0);
    expect(empty?.valueProposition).toBe("");

    const saved = await saveBrandProfile(db, WS_ALPHA, project.id, brandA.id, {
      valueProposition: "La banque la moins chere 18 ans de suite",
      lockedFields: ["valueProposition"],
      expectedRevision: 0,
    });
    expect(saved?.revision).toBe(1);
    expect(saved?.lockedFields).toEqual(["valueProposition"]);

    // Stale revision fails cleanly
    await expect(
      saveBrandProfile(db, WS_ALPHA, project.id, brandA.id, {
        targetAudience: "Stale edit",
        expectedRevision: 0,
      }),
    ).rejects.toThrow(RevisionConflictError);

    // Search snippets CRUD
    const snippet = must(
      await createBrandSearchSnippet(db, WS_ALPHA, project.id, brandA.id, {
        engine: "Google",
        query: "boursobank frais carte",
        publisher: "BoursoBank",
        snippet:
          "Carte Visa gratuite sans conditions de revenus, 150€ offerts.",
        url: "https://www.boursobank.com/banque/carte-bancaire",
      }),
      "snippet",
    );
    const updatedSnippet = await updateBrandSearchSnippet(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      snippet.id,
      { publisher: "BoursoBank Officiel" },
    );
    expect(updatedSnippet?.publisher).toBe("BoursoBank Officiel");
    expect(
      await listBrandSearchSnippets(db, WS_ALPHA, project.id, brandA.id),
    ).toHaveLength(1);

    // Build evidence bundle
    const bundle = must(
      await buildBrandEvidenceBundle(db, WS_ALPHA, project.id, brandA.id),
      "bundle",
    );
    expect(bundle.evidence.searchSnippets).toHaveLength(1);
    const snippetRef = must(
      bundle.evidenceIndex.find((e) => e.kind === "search_snippet"),
      "snippetRef",
    );
    const snippetUrl = must(snippetRef.url, "snippetRef.url");

    // Proposal touching locked `valueProposition` is rejected
    await expect(
      createBrandingDraftProposal(db, WS_ALPHA, project.id, brandA.id, {
        baseSnapshotFingerprint: bundle.snapshotFingerprint,
        proposedProfile: { valueProposition: "Overwritten proposition" },
        citations: [
          {
            field: "valueProposition",
            evidenceRef: snippetRef.ref,
            label: snippetRef.label,
            url: snippetUrl,
          },
        ],
      }),
    ).rejects.toThrow(BrandingValidationError);

    // Valid draft proposal on unlocked `targetAudience`
    const draft1 = must(
      await createBrandingDraftProposal(db, WS_ALPHA, project.id, brandA.id, {
        baseSnapshotFingerprint: bundle.snapshotFingerprint,
        sourceAgent: "test-agent",
        proposedProfile: {
          targetAudience: "Digital-first French retail banking customers",
        },
        citations: [
          {
            field: "targetAudience",
            evidenceRef: snippetRef.ref,
            label: snippetRef.label,
            url: snippetUrl,
          },
        ],
      }),
      "draft1",
    );
    expect(draft1.status).toBe("pending");

    const draft2 = must(
      await createBrandingDraftProposal(db, WS_ALPHA, project.id, brandA.id, {
        baseSnapshotFingerprint: bundle.snapshotFingerprint,
        sourceAgent: "test-agent",
        proposedProfile: {
          toneOfVoice: "Direct, transparent, price-aggressive",
        },
        citations: [
          {
            field: "toneOfVoice",
            evidenceRef: snippetRef.ref,
            label: snippetRef.label,
            url: snippetUrl,
          },
        ],
      }),
      "draft2",
    );
    expect(
      await listBrandBrandingDrafts(db, WS_ALPHA, project.id, brandA.id),
    ).toHaveLength(2);

    // Reject draft2 — guarded by WHERE status = 'pending' RETURNING id
    const rejected = await rejectBrandingDraftProposal(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      draft2.id,
    );
    expect(rejected?.status).toBe("rejected");

    // Double reject fails with DRAFT_ALREADY_REVIEWED
    await expect(
      rejectBrandingDraftProposal(
        db,
        WS_ALPHA,
        project.id,
        brandA.id,
        draft2.id,
      ),
    ).rejects.toThrow(BrandingValidationError);

    // Accept draft1 — merges unlocked field and preserves human-locked valueProposition
    const accepted = await acceptBrandingDraftProposal(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      draft1.id,
    );
    expect(accepted?.draft.status).toBe("accepted");
    expect(accepted?.profile.targetAudience).toBe(
      "Digital-first French retail banking customers",
    );
    expect(accepted?.profile.valueProposition).toBe(
      "La banque la moins chere 18 ans de suite",
    );
    expect(accepted?.profile.lockedFields).toContain("valueProposition");
  });

  it("handles Offers, same-brand Offer-Campaign links, atomic Price Chart upserts & F1A Multi-Channel Campaigns", async () => {
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
    );

    const campA = must(
      await createBrandCampaign(db, WS_ALPHA, project.id, brandA.id, {
        name: "Welcome 150€ Q4",
        channel: "meta",
        status: "active",
        keyMessage: "150€ offerts pour toute ouverture",
      }),
      "campA",
    );
    const campB = must(
      await createBrandCampaign(db, WS_ALPHA, project.id, brandB.id, {
        name: "Fortuneo Fosfo Q4",
        channel: "meta",
        status: "active",
      }),
      "campB",
    );

    // Offer with cross-brand campaign link attempt -> only same-brand campA links
    const offer = must(
      await createBrandOffer(db, WS_ALPHA, project.id, brandA.id, {
        title: "Carte Welcome",
        category: "Compte Courant",
        priceSummary: "0€/mois",
        welcomeBonus: "150€",
        campaignIds: [campA.id, campB.id],
      }),
      "offer",
    );
    expect(offer.linkedCampaigns).toHaveLength(1);
    expect(offer.linkedCampaigns[0]?.id).toBe(campA.id);

    // Optimistic revision check on offer update
    const updatedOffer = await updateBrandOffer(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      offer.id,
      { priceSummary: "0€/mois (1 paiement/mois)", expectedRevision: 0 },
    );
    expect(updatedOffer?.revision).toBe(1);
    await expect(
      updateBrandOffer(db, WS_ALPHA, project.id, brandA.id, offer.id, {
        priceSummary: "stale",
        expectedRevision: 0,
      }),
    ).rejects.toThrow(RevisionConflictError);

    // Atomic ON CONFLICT (project_id, brand_id, metric_key) DO UPDATE for price_chart_items
    const pc1 = await upsertPriceChartItem(db, WS_ALPHA, project.id, {
      brandId: brandA.id,
      metricKey: "monthly_account_fee",
      metricLabel: "Frais mensuels",
      valueText: "0€",
    });
    const pc2 = await upsertPriceChartItem(db, WS_ALPHA, project.id, {
      brandId: brandA.id,
      metricKey: "monthly_account_fee",
      metricLabel: "Frais mensuels",
      valueText: "0€ / mois",
    });
    expect(pc2?.id).toBe(pc1?.id);
    expect(pc2?.valueText).toBe("0€ / mois");
    expect(await listProjectPriceChart(db, WS_ALPHA, project.id)).toHaveLength(
      1,
    );

    // F1A multi-channel campaigns: group Meta + Google ads with (channel, adArchiveId) identity
    let mediaCacheCalls = 0;
    const mockMediaCache: MediaCachePort = {
      async cacheCampaignAdsMedia({ ads }) {
        mediaCacheCalls += 1;
        return { ads };
      },
      async lookupCachedMediaByUrls() {
        return new Map();
      },
    };

    const run = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer2_treg",
      }),
      "run",
    );
    await upsertObservation(db, WS_ALPHA, project.id, {
      runId: run.id,
      brandId: brandA.id,
      capability: "paid_ads",
      provider: "treg_meta_ads",
      endpoint: "meta_ad_library",
      schemaVersion: "1.0.0",
      status: "ok",
      typedValue: {
        mode: "advertiser_snapshot",
        channel: "meta",
        adsCount: 1,
        sampleAds: [
          {
            adArchiveId: "SHARED-ID-100",
            headline: "Ouvrez chez BoursoBank",
            body: "0€ de frais bancaires + 150€ offerts",
            ctaText: "Ouvrir un compte",
            landingUrl: "https://www.boursobank.com/welcome",
            snapshotUrl: "https://www.facebook.com/ads/library/?id=100",
            imageUrls: ["https://cdn.example.com/ad1.jpg"],
          },
        ],
      },
    });
    await upsertObservation(db, WS_ALPHA, project.id, {
      runId: run.id,
      brandId: brandA.id,
      capability: "paid_ads",
      provider: "treg_google_ads",
      endpoint: "google_ads_transparency",
      schemaVersion: "1.0.0",
      status: "ok",
      typedValue: {
        mode: "advertiser_snapshot",
        channel: "google_youtube",
        adsCount: 1,
        sampleAds: [
          {
            adArchiveId: "SHARED-ID-100",
            headline: "BoursoBank Google Search",
            body: "Compte gratuit 0€",
            landingUrl: "https://www.boursobank.com/welcome-google",
            snapshotUrl: "https://adstransparency.google.com/creative/100",
          },
        ],
      },
    });

    const groupedMeta = must(
      await groupImportedAdsIntoCampaigns(db, WS_ALPHA, project.id, brandA.id, {
        channel: "meta",
        mediaCache: mockMediaCache,
      }),
      "groupedMeta",
    );
    const groupedGoogle = must(
      await groupImportedAdsIntoCampaigns(db, WS_ALPHA, project.id, brandA.id, {
        channel: "google_youtube",
        mediaCache: mockMediaCache,
      }),
      "groupedGoogle",
    );
    expect(groupedMeta.createdCount).toBe(1);
    expect(groupedGoogle.createdCount).toBe(1);
    expect(mediaCacheCalls).toBeGreaterThan(0);

    const allBrandCamps =
      (await listBrandCampaigns(db, WS_ALPHA, project.id, brandA.id)) ?? [];
    const metaCamp = must(
      allBrandCamps.find(
        (c) => c.channel === "meta" && c.sourceType === "treg_meta_ads",
      ),
      "metaCamp",
    );
    const googleCamp = must(
      allBrandCamps.find(
        (c) =>
          c.channel === "google_youtube" && c.sourceType === "treg_google_ads",
      ),
      "googleCamp",
    );
    // Verify F1A (channel, adArchiveId) identity keeps Meta & Google creatives distinct
    expect(metaCamp.id).not.toBe(googleCamp.id);
    expect(metaCamp.ads[0]?.adArchiveId).toBe("SHARED-ID-100");
    expect(googleCamp.ads[0]?.adArchiveId).toBe("SHARED-ID-100");

    // Lock estimatedReach on metaCamp and test lock-safe EU reach enrichment merge (treg/ad-details.ts:910)
    await updateBrandCampaign(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      metaCamp.id,
      {
        estimatedReach: "Human verified 250k",
        lockedFields: ["estimatedReach"],
      },
    );

    const enriched = await applyCampaignEuReachEnrichment(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      metaCamp.id,
      {
        "SHARED-ID-100": {
          euTotalReach: 420_000,
        },
      },
    );
    expect(enriched?.updatedEstimatedReach).toBe(false);
    expect(enriched?.mergedAdCount).toBe(1);
    expect(enriched?.campaign.estimatedReach).toBe("Human verified 250k");
    expect(enriched?.campaign.ads[0]?.euTotalReach).toBe(420_000);

    // P0.1: Duplicate consolidation preserves survivor EU enrichment & refuses cross-channel consolidation
    const nowDup = new Date();
    const survivorId = crypto.randomUUID();
    const staleDupId = crypto.randomUUID();
    const crossChannelDupId = crypto.randomUUID();
    await db.insert(campaigns).values([
      {
        id: survivorId,
        projectId: project.id,
        brandId: brandA.id,
        name: "BoursoBank Duplicate Bucket",
        status: "active",
        objective: "",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        sourceType: "treg_meta_ads",
        channel: "meta",
        country: "FR",
        format: "image",
        theme: "acquisition_promo",
        targetSegment: "mass_retail",
        provenance: "observed",
        adsJson: [
          {
            adArchiveId: "DUP-AD-1",
            headline: "Survivor Creative",
            body: "0€",
            ctaText: "Ouvrir",
            platforms: ["facebook"],
            startDate: null,
            snapshotUrl: "https://www.facebook.com/ads/library/?id=dup1",
            euTotalReach: 550_000,
            euTargetSummary: {
              locations: ["FR", "BE"],
              ageMin: 25,
              ageMax: 54,
              gender: "All",
              payer: "BoursoBank SAS",
            },
            euDemographics: {
              summary: "Top 25-34",
              malePct: 55,
              femalePct: 43,
              unknownPct: 2,
              topAgeRange: "25-34",
              topAgePct: 40,
              breakdown: [],
            },
          },
          {
            adArchiveId: "DUP-AD-3",
            headline: "Survivor Extra Ad",
            body: "0€",
            ctaText: "Ouvrir",
            platforms: ["facebook"],
            startDate: null,
            snapshotUrl: "https://www.facebook.com/ads/library/?id=dup3",
          },
        ],
        lockedFieldsJson: [],
        revision: 1,
        createdAt: new Date(nowDup.getTime() - 2_000),
        updatedAt: nowDup,
      },
      {
        id: staleDupId,
        projectId: project.id,
        brandId: brandA.id,
        name: "BoursoBank Duplicate Bucket",
        status: "active",
        objective: "",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        sourceType: "treg_meta_ads",
        channel: "meta",
        country: "FR",
        format: "image",
        theme: "acquisition_promo",
        targetSegment: "mass_retail",
        provenance: "observed",
        adsJson: [
          {
            adArchiveId: "DUP-AD-1",
            headline: "Stale Duplicate Creative",
            body: "0€",
            ctaText: "Ouvrir",
            platforms: ["facebook"],
            startDate: null,
            snapshotUrl: "https://www.facebook.com/ads/library/?id=dup1",
            euTotalReach: 50_000,
            euTargetSummary: {
              locations: ["FR"],
              ageMin: 18,
              ageMax: 65,
              gender: "All",
              payer: null,
            },
          },
          {
            adArchiveId: "DUP-AD-2",
            headline: "Secondary Ad Carried Over",
            body: "0€",
            ctaText: "Ouvrir",
            platforms: ["facebook"],
            startDate: null,
            snapshotUrl: "https://www.facebook.com/ads/library/?id=dup2",
          },
        ],
        lockedFieldsJson: [],
        revision: 0,
        createdAt: new Date(nowDup.getTime() - 1_000),
        updatedAt: nowDup,
      },
      {
        id: crossChannelDupId,
        projectId: project.id,
        brandId: brandA.id,
        name: "BoursoBank Duplicate Bucket",
        status: "active",
        objective: "",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        sourceType: "treg_google_ads",
        channel: "google_youtube",
        country: "FR",
        format: "search",
        theme: "acquisition_promo",
        targetSegment: "mass_retail",
        provenance: "observed",
        adsJson: [
          {
            adArchiveId: "DUP-AD-1",
            headline: "Google Duplicate Must Not Merge",
            body: "0€",
            ctaText: "Ouvrir",
            platforms: ["google"],
            startDate: null,
            snapshotUrl: "https://adstransparency.google.com/creative/dup1",
          },
        ],
        lockedFieldsJson: [],
        revision: 0,
        createdAt: nowDup,
        updatedAt: nowDup,
      },
    ]);

    const consolidated = must(
      await groupImportedAdsIntoCampaigns(db, WS_ALPHA, project.id, brandA.id, {
        channel: "meta",
      }),
      "consolidated",
    );
    expect(consolidated.mergedDuplicatesCount).toBe(1);
    const afterConsolidation =
      (await listBrandCampaigns(db, WS_ALPHA, project.id, brandA.id)) ?? [];
    const survivorAfter = must(
      afterConsolidation.find((c) => c.id === survivorId),
      "survivorAfter",
    );
    // Stale Meta duplicate was deleted, cross-channel Google row untouched
    expect(afterConsolidation.find((c) => c.id === staleDupId)).toBeUndefined();
    expect(
      afterConsolidation.find((c) => c.id === crossChannelDupId)?.channel,
    ).toBe("google_youtube");
    // Survivor kept its newer 550k EU reach / targeting / demographics AND merged DUP-AD-2
    const dupAd1 = survivorAfter.ads.find((a) => a.adArchiveId === "DUP-AD-1");
    expect(dupAd1?.euTotalReach).toBe(550_000);
    expect(dupAd1?.euTargetSummary?.locations).toEqual(["FR", "BE"]);
    expect(dupAd1?.euDemographics?.topAgeRange).toBe("25-34");
    expect(survivorAfter.ads.some((a) => a.adArchiveId === "DUP-AD-2")).toBe(
      true,
    );

    // Protected survivor MUST NOT consolidate or delete unlocked duplicate rows
    const protectedSurvivorId = crypto.randomUUID();
    const untouchedDupId = crypto.randomUUID();
    await db.insert(campaigns).values([
      {
        id: protectedSurvivorId,
        projectId: project.id,
        brandId: brandA.id,
        name: "BoursoBank Protected Survivor Bucket",
        status: "active",
        objective: "",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        sourceType: "treg_meta_ads",
        channel: "meta",
        country: "FR",
        format: "image",
        theme: "acquisition_promo",
        targetSegment: "mass_retail",
        provenance: "observed",
        adsJson: [
          {
            adArchiveId: "PROT-AD-1",
            headline: "Protected Survivor Ad",
            body: "0€",
            ctaText: "Ouvrir",
            platforms: ["facebook"],
            startDate: null,
            snapshotUrl: "https://www.facebook.com/ads/library/?id=prot1",
          },
        ],
        lockedFieldsJson: ["name"],
        revision: 2,
        createdAt: new Date(nowDup.getTime() - 2_000),
        updatedAt: nowDup,
      },
      {
        id: untouchedDupId,
        projectId: project.id,
        brandId: brandA.id,
        name: "BoursoBank Protected Survivor Bucket",
        status: "active",
        objective: "",
        targetAudience: "",
        keyMessage: "",
        ctaText: "",
        sourceType: "treg_meta_ads",
        channel: "meta",
        country: "FR",
        format: "image",
        theme: "acquisition_promo",
        targetSegment: "mass_retail",
        provenance: "observed",
        adsJson: [
          {
            adArchiveId: "PROT-AD-2",
            headline: "Untouched Duplicate Ad",
            body: "0€",
            ctaText: "Ouvrir",
            platforms: ["facebook"],
            startDate: null,
            snapshotUrl: "https://www.facebook.com/ads/library/?id=prot2",
          },
        ],
        lockedFieldsJson: [],
        revision: 0,
        createdAt: new Date(nowDup.getTime() - 1_000),
        updatedAt: nowDup,
      },
    ]);

    const afterProtectedRun = must(
      await groupImportedAdsIntoCampaigns(db, WS_ALPHA, project.id, brandA.id, {
        channel: "meta",
      }),
      "afterProtectedRun",
    );
    expect(afterProtectedRun.mergedDuplicatesCount).toBe(0);
    const listAfterProtected =
      (await listBrandCampaigns(db, WS_ALPHA, project.id, brandA.id)) ?? [];
    const protSurv = must(
      listAfterProtected.find((c) => c.id === protectedSurvivorId),
      "protSurv",
    );
    const protDup = must(
      listAfterProtected.find((c) => c.id === untouchedDupId),
      "protDup",
    );
    expect(protSurv.ads.map((a) => a.adArchiveId)).toEqual(["PROT-AD-1"]);
    expect(protDup.ads.map((a) => a.adArchiveId)).toEqual(["PROT-AD-2"]);

    // Off-platform brand activation ingestion + JSONB lockedFieldsJson guard (:3075)
    const activationRes = must(
      await ingestBrandActivations(db, WS_ALPHA, project.id, brandA.id, [
        {
          name: "Metro Paris OOH Wave 1",
          channel: "ooh_print",
          confidenceScore: 88,
          keyMessage: "La banque la moins chere 18 ans de suite",
          sourceCitations: [
            {
              url: "https://www.boursobank.com/presse/campagne-metro",
              label: "Communique presse OOH",
            },
          ],
        },
      ]),
      "activationRes",
    );
    expect(activationRes.created).toHaveLength(1);
    const oohId = must(activationRes.created[0]?.id, "oohId");

    // Lock a field on the draft activation campaign -> re-ingest MUST reject as HUMAN_LOCKED
    await updateBrandCampaign(db, WS_ALPHA, project.id, brandA.id, oohId, {
      lockedFields: ["keyMessage"],
    });
    await expect(
      ingestBrandActivations(db, WS_ALPHA, project.id, brandA.id, [
        {
          campaignId: oohId,
          name: "Metro Paris OOH Wave 1",
          channel: "ooh_print",
          confidenceScore: 95,
          keyMessage: "Attempted overwrite",
          sourceCitations: [
            {
              url: "https://www.boursobank.com/presse/campagne-metro",
              label: "Communique presse OOH",
            },
          ],
        },
      ]),
    ).rejects.toThrow(CampaignActivationError);
  });

  it("handles Manual Captures (injected StorageProvider + B5 Flows), External Comms, Security Incidents, Swipe Boards, Feed & Exports", async () => {
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);
    const storage = createInMemoryStorageProvider();

    // Valid PNG signature bytes
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52,
    ]);

    const cap1 = must(
      await saveManualCapture(
        db,
        WS_ALPHA,
        {
          projectId: project.id,
          brandId: brandA.id,
          section: "onboarding",
          slotKey: "step-1",
          title: "Account Opening Welcome",
          fileName: "step1.png",
          mimeType: "image/png",
          buffer: pngBytes,
          flowName: "Account Opening",
          flowCategory: "onboarding",
          stepOrder: 1,
        },
        storage,
      ),
      "cap1",
    );
    expect(cap1.flowId).toBeTruthy();

    const cap2 = must(
      await saveManualCapture(
        db,
        WS_ALPHA,
        {
          projectId: project.id,
          brandId: brandA.id,
          section: "onboarding",
          slotKey: "step-2",
          title: "KYC Verification",
          fileName: "step2.png",
          mimeType: "image/png",
          buffer: pngBytes,
          flowId: must(cap1.flowId, "cap1.flowId"),
          stepOrder: 2,
        },
        storage,
      ),
      "cap2",
    );
    expect(cap2.stepOrder).toBe(2);

    const flowsResult = must(
      await listProjectFlows(db, WS_ALPHA, project.id),
      "flowsResult",
    );
    expect(flowsResult.flows).toHaveLength(1);
    expect(flowsResult.flows[0]?.steps).toHaveLength(2);

    // StorageProvider Range read (200, 206)
    const fullRead = await readManualCaptureFile(
      db,
      WS_ALPHA,
      cap1.id,
      storage,
    );
    expect(fullRead?.storageResult.status).toBe(200);
    const partialRead = await readManualCaptureFile(
      db,
      WS_ALPHA,
      cap1.id,
      storage,
      { rangeHeader: "bytes=0-7" },
    );
    expect(partialRead?.storageResult.status).toBe(206);
    if (partialRead?.storageResult.status === 206) {
      expect(partialRead.storageResult.contentLength).toBe(8);
    }

    // External Comms & Security Incidents
    const ext = must(
      await createExternalCommsItem(
        db,
        WS_ALPHA,
        project.id,
        brandA.id,
        {
          title: "Press Release: 6M customers",
          category: "press",
          summary: "Reached 6 million retail customers in France.",
          status: "published",
          humanLocked: true,
          citations: [
            {
              label: "BoursoBank Press",
              url: "https://www.boursobank.com/presse/6m",
            },
          ],
        },
        { actor: "human" },
      ),
      "ext",
    );
    expect(ext.humanLocked).toBe(true);
    await expect(
      updateExternalCommsItem(
        db,
        WS_ALPHA,
        project.id,
        brandA.id,
        ext.id,
        {
          title: "Agent attempt",
          citations: [{ label: "Source", url: "https://example.com" }],
        },
        { actor: "agent" },
      ),
    ).rejects.toThrow(LibraryValidationError);

    const sec = await createSecurityIncidentItem(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      {
        title: "Mobile app brief outage",
        category: "outage",
        severity: "medium",
        summary: "30 minute login degradation resolved.",
        status: "published",
      },
      { actor: "human" },
    );
    expect(sec?.severity).toBe("medium");

    // Swipe boards: idempotent pin deduplication + reorder
    const board = must(
      await createSwipeBoard(db, WS_ALPHA, project.id, {
        name: "Best Onboarding Flows",
        description: "Account opening screens",
      }),
      "board",
    );
    expect(await listProjectSwipeBoards(db, WS_ALPHA, project.id)).toHaveLength(
      1,
    );

    const pin1 = must(
      await addSwipeBoardItem(db, WS_ALPHA, project.id, board.id, {
        itemType: "capture",
        brandId: brandA.id,
        refId: cap1.id,
        title: "Welcome screen",
      }),
      "pin1",
    );
    expect(pin1.deduplicated).toBe(false);

    const pin1Dup = await addSwipeBoardItem(
      db,
      WS_ALPHA,
      project.id,
      board.id,
      {
        itemType: "capture",
        brandId: brandA.id,
        refId: cap1.id,
        title: "Welcome screen",
      },
    );
    expect(pin1Dup?.deduplicated).toBe(true);
    expect(pin1Dup?.item.id).toBe(pin1.item.id);

    const pin2 = must(
      await addSwipeBoardItem(db, WS_ALPHA, project.id, board.id, {
        itemType: "capture",
        brandId: brandA.id,
        refId: cap2.id,
        title: "KYC screen",
      }),
      "pin2",
    );
    const reordered = await reorderSwipeBoardItems(
      db,
      WS_ALPHA,
      project.id,
      board.id,
      [pin2.item.id, pin1.item.id],
    );
    expect(reordered?.map((i) => i.id)).toEqual([pin2.item.id, pin1.item.id]);
    expect(reordered?.map((i) => i.position)).toEqual([0, 1]);

    const removed = await deleteSwipeBoardItem(
      db,
      WS_ALPHA,
      project.id,
      board.id,
      pin2.item.id,
    );
    expect(removed).toBe(true);
    const remaining = await listSwipeBoardItems(
      db,
      WS_ALPHA,
      project.id,
      board.id,
    );
    expect(remaining?.map((i) => i.position)).toEqual([0]);

    // Change feed & exports
    const feed = must(
      await getProjectFeed(db, WS_ALPHA, project.id),
      "projectFeed",
    );
    expect(feed.events.length).toBeGreaterThan(0);

    const detail = must(
      await getProjectDetail(db, WS_ALPHA, project.id),
      "detail",
    );
    const csv = renderProjectCsvExport(detail);
    expect(csv).toContain("BoursoBank");
    const battlecard = await renderBattlecardMarkdownExport(
      db,
      WS_ALPHA,
      project.id,
    );
    expect(battlecard?.markdown).toContain("French Neobanks Q4");
    const dossier = await renderBrandDossierMarkdownExport(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
    );
    expect(dossier?.markdown).toContain("BoursoBank");

    // Delete capture removes blob from in-memory storage too
    const delCap = await deleteManualCapture(db, WS_ALPHA, cap1.id, storage);
    expect(delCap).toBe(true);

    // P1.7: Positional storage prefix validation & DB-insert failure blob compensation
    expect(() =>
      assertSafeStorageObjectKey(
        `captures/${WS_BETA}/${project.id}/${brandA.id}/evil.png`,
        { workspaceId: WS_ALPHA, projectId: project.id, brandId: brandA.id },
      ),
    ).toThrow(CaptureSecurityError);
    expect(() =>
      assertSafeStorageObjectKey(
        `other/${WS_ALPHA}/${project.id}/${brandA.id}/evil.png`,
        { workspaceId: WS_ALPHA, projectId: project.id, brandId: brandA.id },
      ),
    ).toThrow(CaptureSecurityError);

    const compStorage = createInMemoryStorageProvider();
    const failingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "insert") {
          return () => ({
            values: async () => {
              throw new Error("Simulated DB insert failure");
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await expect(
      saveManualCapture(
        failingDb,
        WS_ALPHA,
        {
          projectId: project.id,
          brandId: brandA.id,
          section: "onboarding",
          slotKey: "rollback-test",
          fileName: "rollback.png",
          mimeType: "image/png",
          buffer: pngBytes,
        },
        compStorage,
      ),
    ).rejects.toThrow("Simulated DB insert failure");
    expect(compStorage.objects.size).toBe(0);
  });

  it("handles B4 Tarifs (nullable benchmark brand_id, nullable boolean, seq snapshots, mocked data.gouv & PDF watch), Client Pool & Monetization", async () => {
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);

    // Non-benchmark without brandId MUST fail
    await expect(
      createFeeSchedule(db, WS_ALPHA, project.id, {
        brandId: null,
        bankName: "Invalid",
        offerName: "No Brand",
        isMarketBenchmark: false,
      }),
    ).rejects.toThrow(TarifsValidationError);

    // Market benchmark with nullable brandId = null + tri-state freeEurAtmUnlimited = null
    const bench = await createFeeSchedule(db, WS_ALPHA, project.id, {
      brandId: null,
      bankName: "LCL",
      offerName: "Essentiel",
      isMarketBenchmark: true,
      annualAccountFeeEur: 24,
      annualCardFeeEur: 45,
      freeEurAtmUnlimited: null,
    });
    expect(bench?.brandId).toBeNull();
    expect(bench?.freeEurAtmUnlimited).toBeNull();

    // Brand schedule with explicit false -> then updated to true, creating ordered seq snapshots
    const sched = must(
      await createFeeSchedule(db, WS_ALPHA, project.id, {
        brandId: brandA.id,
        bankName: "BoursoBank",
        offerName: "Metal",
        monthlySubscriptionEur: 9.9,
        annualAccountFeeEur: 0,
        annualCardFeeEur: 0,
        inactivityFeeMonthEur: 0,
        freeEurAtmUnlimited: false,
        freeEurAtmCountMonth: 3,
        paidAtmFeeEur: 1.5,
        fxPaymentPct: 0,
        fxWithdrawalPct: 0,
        frontDoorHook: "Carte Metal 9,90€/mois sans frais a l'etranger",
      }),
      "sched",
    );
    expect(sched.freeEurAtmUnlimited).toBe(false);

    const schedV2 = await updateFeeSchedule(
      db,
      WS_ALPHA,
      project.id,
      sched.id,
      {
        monthlySubscriptionEur: 10.9,
        freeEurAtmUnlimited: true,
        expectedRevision: 0,
      },
    );
    expect(schedV2?.revision).toBe(1);
    expect(schedV2?.freeEurAtmUnlimited).toBe(true);

    const snaps = must(
      await listFeeScheduleSnapshots(db, WS_ALPHA, project.id, sched.id),
      "snaps",
    );
    expect(snaps).toHaveLength(2);
    expect(must(snaps[0]).seq).toBeLessThan(must(snaps[1]).seq);
    expect(snaps[0]?.fees.freeEurAtmUnlimited).toBe(false);
    expect(snaps[1]?.fees.freeEurAtmUnlimited).toBe(true);

    const diffs = await computePlainEnglishFeeDiffs(db, WS_ALPHA, project.id);
    expect(diffs.length).toBeGreaterThanOrEqual(1);
    expect(diffs[0]?.changes.length).toBeGreaterThanOrEqual(1);

    // Mocked data.gouv CSV sync ($0 network)
    let csvFetches = 0;
    const mockCsvFetch: SafeFetchPort = async () => {
      csvFetches += 1;
      return makeTextFetchResponse(SAMPLE_DATAGOUV_CSV);
    };

    const sync1 = await syncDatagouvTarifs(db, WS_ALPHA, project.id, {
      safeFetch: mockCsvFetch,
    });
    expect(sync1).not.toBeNull();
    expect(sync1?.cached).toBe(false);
    expect(sync1?.benchmarkSchedulesUpserted).toBeGreaterThanOrEqual(2);
    expect(sync1?.matchedBrandSchedules).toBeGreaterThanOrEqual(1);
    expect(csvFetches).toBe(1);

    // Second sync uses workspace-scoped collector_cache (zero extra fetch!)
    const sync2 = await syncDatagouvTarifs(db, WS_ALPHA, project.id, {
      safeFetch: mockCsvFetch,
    });
    expect(sync2?.cached).toBe(true);
    expect(csvFetches).toBe(1);

    // Mocked PDF watcher: initial -> 304 unchanged -> changed -> invalid non-PDF
    let pdfMode: "v1" | "304" | "v2" | "html" = "v1";
    const mockPdfFetch: SafeFetchPort = async () => {
      if (pdfMode === "304") {
        return makeBinaryFetchResponse(Buffer.alloc(0), {
          status: 304,
          headers: { etag: '"v1"' },
        });
      }
      if (pdfMode === "html") {
        return makeTextFetchResponse("<html>Not a PDF</html>", {
          contentType: "text/html",
        });
      }
      return makeBinaryFetchResponse(createDeterministicPdfBuffer(pdfMode), {
        headers: { etag: pdfMode === "v1" ? '"v1"' : '"v2"' },
      });
    };

    const w1 = must(
      await watchTarifPdf(
        db,
        WS_ALPHA,
        project.id,
        brandA.id,
        {
          label: "Brochure Particuliers",
          pdfUrl: "https://www.boursobank.com/tarifs.pdf",
        },
        { safeFetch: mockPdfFetch },
      ),
      "w1",
    );
    expect(w1.outcome).toBe("initial");

    pdfMode = "304";
    const w2 = await watchTarifPdf(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      { watchId: w1.watch.id },
      { safeFetch: mockPdfFetch },
    );
    expect(w2?.outcome).toBe("unchanged");

    pdfMode = "v2";
    const w3 = await watchTarifPdf(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
      { watchId: w1.watch.id },
      { safeFetch: mockPdfFetch },
    );
    expect(w3?.outcome).toBe("changed");
    expect(w3?.watch.lastSha256).not.toBe(w1.watch.lastSha256);

    pdfMode = "html";
    await expect(
      watchTarifPdf(
        db,
        WS_ALPHA,
        project.id,
        brandA.id,
        { watchId: w1.watch.id },
        { safeFetch: mockPdfFetch },
      ),
    ).rejects.toThrow(TarifsValidationError);

    // Client pool recompute & Monetization Report
    const recomputed = await recomputeClientPoolEstimate(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
    );
    expect(recomputed?.skipped).toBe(false);
    expect(recomputed?.estimate.brandId).toBe(brandA.id);

    const report = await buildProjectMonetizationReport(
      db,
      WS_ALPHA,
      project.id,
    );
    expect(report).not.toBeNull();
    expect(report?.traditionalBaseline.scheduleCount).toBeGreaterThanOrEqual(3);
    expect(report?.personaSimulator.length).toBeGreaterThanOrEqual(4);
    expect(report?.monetizationSignals.length).toBeGreaterThanOrEqual(4);
  });

  it("enforces Agent Hub security policies (autoCacheMedia: false, agent:write_unlocked_tarif scope gate) & full Output Sanitizer", async () => {
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);

    const listed = await listAgentProjects(db, WS_ALPHA);
    expect(listed.projects).toHaveLength(1);
    const ctx = await buildAgentBrandContext(
      db,
      WS_ALPHA,
      project.id,
      brandA.id,
    );
    expect(ctx?.brand.id).toBe(brandA.id);

    // 1. Agent activation MUST force autoCacheMedia: false even if a MediaCachePort is injected
    let spyCacheCalls = 0;
    const spyMediaCache: MediaCachePort = {
      async cacheCampaignAdsMedia({ ads }) {
        spyCacheCalls += 1;
        return { ads };
      },
      async lookupCachedMediaByUrls() {
        return new Map();
      },
    };

    const actRes = await submitAgentDraft(
      db,
      { workspaceId: WS_ALPHA, actor: "agent", scopes: ["agent:draft"] },
      project.id,
      brandA.id,
      {
        target: "brand_activation",
        payload: {
          name: "Podcast Sponsorship Wave",
          channel: "sponsoring",
          confidenceScore: 80,
          ads: [
            {
              adArchiveId: "pod-1",
              headline: "BoursoBank Podcast",
              body: "Sponsored segment",
              ctaText: "Discover",
              platforms: ["podcast"],
              imageUrls: ["https://internal.example.com/should-not-fetch.png"],
              videoUrl: null,
              startDate: null,
              snapshotUrl: "https://www.boursobank.com/podcast",
            },
          ],
        },
        citations: [
          {
            label: "Podcast Sponsorship",
            url: "https://www.boursobank.com/podcast",
          },
        ],
      },
      { mediaCache: spyMediaCache },
    );
    expect(actRes?.target).toBe("brand_activation");
    expect(spyCacheCalls).toBe(0);

    // 2. Scope gate: standard `agent:draft` token MUST be rejected with 403 FORBIDDEN_SCOPE on `tarif` & `client_pool`
    await expect(
      submitAgentDraft(
        db,
        { workspaceId: WS_ALPHA, actor: "agent", scopes: ["agent:draft"] },
        project.id,
        brandA.id,
        {
          target: "tarif",
          payload: { offerName: "Ultim", monthlySubscriptionEur: 0 },
          citations: [
            { label: "Tarifs PDF", url: "https://www.boursobank.com/tarifs" },
          ],
        },
      ),
    ).rejects.toMatchObject({
      name: "AgentHubError",
      code: "FORBIDDEN_SCOPE",
      httpStatus: 403,
    });

    await expect(
      submitAgentDraft(
        db,
        { workspaceId: WS_ALPHA, actor: "agent", scopes: ["agent:draft"] },
        project.id,
        brandA.id,
        {
          target: "client_pool",
          payload: { confidence: "medium" },
          citations: [
            {
              label: "Annual Report",
              url: "https://www.boursobank.com/rapport",
            },
          ],
        },
      ),
    ).rejects.toMatchObject({
      name: "AgentHubError",
      code: "FORBIDDEN_SCOPE",
      httpStatus: 403,
    });

    // 3. Explicit `agent:write_unlocked_tarif` scope permits direct unlocked tarif & client_pool writes
    const tarifDraft = await submitAgentDraft(
      db,
      {
        workspaceId: WS_ALPHA,
        actor: "agent",
        scopes: ["agent:draft", "agent:write_unlocked_tarif"],
      },
      project.id,
      brandA.id,
      {
        target: "tarif",
        payload: { offerName: "Ultim", monthlySubscriptionEur: 0 },
        citations: [
          { label: "Tarifs PDF", url: "https://www.boursobank.com/tarifs" },
        ],
      },
    );
    expect(tarifDraft?.target).toBe("tarif");
    expect(tarifDraft?.action).toBe("created");

    const poolDraft = await submitAgentDraft(
      db,
      {
        workspaceId: WS_ALPHA,
        actor: "agent",
        scopes: ["agent:draft", "agent:write_unlocked_tarif"],
      },
      project.id,
      brandA.id,
      {
        target: "client_pool",
        payload: { confidence: "medium" },
        citations: [
          { label: "Annual Report", url: "https://www.boursobank.com/rapport" },
        ],
      },
    );
    expect(poolDraft?.target).toBe("client_pool");

    // 4. Complete sanitizeAgentOutput() redaction & P0.7 edge-case coverage (Rev 2.1 §5.3)
    const sharedLeaf = { label: "Reusable safe leaf", count: 2 };
    const circularObj: Record<string, unknown> = {
      name: "root",
      patTrailingDash: "prc_pat_1234567890abcde-",
      patUnderscorePrefix: "foo_prc_pat_1234567890abcdef",
      patLegacyDash: "mb_pat_deadbeef1234567-",
      dbUrl:
        "postgres://perca:super_secret_pw@db.internal.local:5432/perca_prod",
      signedUrl:
        "https://cdn.example.com/file.png?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123",
      evidenceUrl:
        "https://cdn.example.com/file.png?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIA123&token=topsecret&keep=ok",
      localRelPath: "/var/data/uploads/secret.png",
      storage_key: "ws-alpha/captures/123.png",
      storage_bucket: "perca-private-blobs",
      local_rel_path: "uploads/123.png",
      dek_key_id: "kms-key-1",
      wrapped_dek_b64: "YWJjZGVmZ2hpamtsbW5vcA==",
      key_hash: "0123456789abcdef0123456789abcdef",
      token_hash: "fedcba9876543210fedcba9876543210",
      prc_pat_key_secret_1234567890: "value-under-pat-key",
      "postgres://admin:keypw@db.local:5432/app": "value-under-db-url-key",
      nestedArray: [
        "prefix_prc_pat_0123456789abcdef-",
        { nestedShared: sharedLeaf },
      ],
      siblingA: sharedLeaf,
      siblingB: sharedLeaf,
      safeField: "BoursoBank 0€",
    };
    circularObj.selfRef = circularObj;

    const clean = sanitizeAgentOutput(circularObj) as Record<string, unknown>;
    expect(clean.safeField).toBe("BoursoBank 0€");
    expect(clean.patTrailingDash).toBe("[REDACTED]");
    expect(clean.patUnderscorePrefix).toBe("foo_[REDACTED]");
    expect(clean.patLegacyDash).toBe("[REDACTED]");
    expect(String(clean.dbUrl)).not.toContain("super_secret_pw");
    expect(clean.signedUrl).toBe("[REDACTED]");
    expect(String(clean.evidenceUrl)).not.toContain("deadbeef");
    expect(String(clean.evidenceUrl)).not.toContain("topsecret");
    expect(String(clean.evidenceUrl)).toContain("keep=ok");
    expect(clean.localRelPath).toBe("[REDACTED]");
    expect(clean.storage_key).toBe("[REDACTED]");
    expect(clean.storage_bucket).toBe("[REDACTED]");
    expect(clean.local_rel_path).toBe("[REDACTED]");
    expect(clean.dek_key_id).toBe("[REDACTED]");
    expect(clean.wrapped_dek_b64).toBe("[REDACTED]");
    expect(clean.key_hash).toBe("[REDACTED]");
    expect(clean.token_hash).toBe("[REDACTED]");
    // Dynamic credential-shaped object keys MUST be sanitized
    const cleanKeys = Object.keys(clean);
    expect(cleanKeys.some((k) => k.includes("prc_pat_"))).toBe(false);
    expect(cleanKeys.some((k) => k.includes("keypw"))).toBe(false);
    // Nested arrays sanitized, shared non-cyclic siblings preserved, true cycle marked [Circular]
    expect(Array.isArray(clean.nestedArray)).toBe(true);
    expect((clean.nestedArray as unknown[])[0]).toBe("prefix_[REDACTED]");
    expect(clean.siblingA).toEqual({ label: "Reusable safe leaf", count: 2 });
    expect(clean.siblingB).toEqual({ label: "Reusable safe leaf", count: 2 });
    expect(clean.selfRef).toBe("[Circular]");

    // P1.1: Malformed actor & non-array scopes rejected fail-closed
    await expect(
      submitAgentDraft(
        db,
        {
          workspaceId: WS_ALPHA,
          actor: "superuser" as unknown as "agent",
          scopes: ["agent:draft"],
        },
        project.id,
        brandA.id,
        {
          target: "offer",
          payload: { title: "Bad Actor" },
          citations: [{ label: "Src", url: "https://example.com" }],
        },
      ),
    ).rejects.toMatchObject({
      name: "AgentHubError",
      code: "INVALID_INPUT",
      httpStatus: 400,
    });

    await expect(
      submitAgentDraft(
        db,
        {
          workspaceId: WS_ALPHA,
          actor: "agent",
          scopes: "agent:draft" as unknown as readonly ["agent:draft"],
        },
        project.id,
        brandA.id,
        {
          target: "offer",
          payload: { title: "Bad Scopes" },
          citations: [{ label: "Src", url: "https://example.com" }],
        },
      ),
    ).rejects.toMatchObject({
      name: "AgentHubError",
      code: "FORBIDDEN_SCOPE",
      httpStatus: 403,
    });
  });

  it("enforces strict workspaceId requirement and cross-workspace isolation across all services", async () => {
    // Empty workspaceId fails fast
    await expect(listFolders(db, "")).rejects.toThrow(WorkspaceScopeError);
    await expect(listFolders(db, "   ")).rejects.toThrow(WorkspaceScopeError);

    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);
    const offer = must(
      await createBrandOffer(db, WS_ALPHA, project.id, brandA.id, {
        title: "Alpha Offer",
      }),
      "offer",
    );
    const camp = must(
      await createBrandCampaign(db, WS_ALPHA, project.id, brandA.id, {
        name: "Alpha Campaign",
      }),
      "camp",
    );
    const board = must(
      await createSwipeBoard(db, WS_ALPHA, project.id, {
        name: "Alpha Board",
      }),
      "board",
    );
    const sched = must(
      await createFeeSchedule(db, WS_ALPHA, project.id, {
        brandId: brandA.id,
        bankName: "BoursoBank",
        offerName: "Alpha Tarif",
        annualAccountFeeEur: 0,
      }),
      "sched",
    );

    // WS_BETA cannot read or mutate ANY WS_ALPHA entities
    expect(await getProjectDetail(db, WS_BETA, project.id)).toBeNull();
    expect(
      await updateProject(db, WS_BETA, project.id, { name: "Hijacked" }),
    ).toBe(false);
    expect(
      await getBrandProfile(db, WS_BETA, project.id, brandA.id),
    ).toBeNull();
    expect(
      await saveBrandProfile(db, WS_BETA, project.id, brandA.id, {
        valueProposition: "Hijacked",
      }),
    ).toBeNull();
    expect(
      await listBrandOffers(db, WS_BETA, project.id, brandA.id),
    ).toBeNull();
    expect(
      await updateBrandOffer(db, WS_BETA, project.id, brandA.id, offer.id, {
        title: "Hijacked",
      }),
    ).toBeNull();
    expect(
      await listBrandCampaigns(db, WS_BETA, project.id, brandA.id),
    ).toBeNull();
    expect(
      await updateBrandCampaign(db, WS_BETA, project.id, brandA.id, camp.id, {
        name: "Hijacked",
      }),
    ).toBeNull();
    expect(
      await listExternalCommsItems(db, WS_BETA, project.id, brandA.id),
    ).toBeNull();
    expect(
      await listSecurityIncidentItems(db, WS_BETA, project.id, brandA.id),
    ).toBeNull();
    expect(await listProjectSwipeBoards(db, WS_BETA, project.id)).toBeNull();
    expect(
      await listSwipeBoardItems(db, WS_BETA, project.id, board.id),
    ).toBeNull();
    expect(await getProjectFeed(db, WS_BETA, project.id)).toBeNull();
    expect(await listProjectFeeSchedules(db, WS_BETA, project.id)).toBeNull();
    expect(await getFeeSchedule(db, WS_BETA, project.id, sched.id)).toBeNull();
    expect(
      await updateFeeSchedule(db, WS_BETA, project.id, sched.id, {
        annualAccountFeeEur: 999,
      }),
    ).toBeNull();
    const betaPool = await getClientPoolEstimate(
      db,
      WS_BETA,
      project.id,
      brandA.id,
    );
    expect(betaPool.brandExists).toBe(false);
    expect(
      await buildProjectMonetizationReport(db, WS_BETA, project.id),
    ).toBeNull();
    expect(await listAgentProjects(db, WS_BETA)).toMatchObject({
      projects: [],
    });
    expect(
      await buildAgentBrandContext(db, WS_BETA, project.id, brandA.id),
    ).toBeNull();

    // P0.3: Passing Alpha's preloaded `detail` under WS_BETA MUST fail closed (return null)
    const alphaDetail = must(
      await getProjectDetail(db, WS_ALPHA, project.id),
      "alphaDetail",
    );
    expect(
      await renderBattlecardMarkdownExport(db, WS_BETA, project.id, {
        detail: alphaDetail,
      }),
    ).toBeNull();
    expect(
      await renderBrandDossierMarkdownExport(
        db,
        WS_BETA,
        project.id,
        brandA.id,
        { detail: alphaDetail },
      ),
    ).toBeNull();

    // Also passing mismatched preloaded detail under WS_ALPHA with a different WS_BETA project returns null
    const betaProj = await seedBenchmarkProject(db, WS_BETA, {
      name: "Beta Project",
    });
    const betaDetail = must(
      await getProjectDetail(db, WS_BETA, betaProj.project.id),
      "betaDetail",
    );
    expect(
      await renderBattlecardMarkdownExport(db, WS_ALPHA, project.id, {
        detail: betaDetail,
      }),
    ).toBeNull();
    expect(
      await submitAgentDraft(
        db,
        { workspaceId: WS_BETA, actor: "agent", scopes: ["agent:draft"] },
        project.id,
        brandA.id,
        {
          target: "offer",
          payload: { title: "Cross-tenant offer" },
          citations: [{ label: "Cross-tenant", url: "https://example.com" }],
        },
      ),
    ).toBeNull();

    // Verify WS_ALPHA entities remain completely untouched
    const alphaSched = await getFeeSchedule(db, WS_ALPHA, project.id, sched.id);
    expect(alphaSched?.annualAccountFeeEur).toBe(0);
    const alphaCamp = await db
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.id, camp.id), eq(campaigns.brandId, brandA.id)));
    expect(alphaCamp[0]?.name).toBe("Alpha Campaign");
    const alphaSnaps = await db
      .select()
      .from(feeScheduleSnapshots)
      .where(eq(feeScheduleSnapshots.feeScheduleId, sched.id));
    expect(alphaSnaps).toHaveLength(1);
  });

  it("R4-P0.1: rejects duplicate creates and ambiguous upserts when legacy trailing-'_' and canonical metric keys coexist", async () => {
    const db = createAppDb(harness.pool);
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA, {
      name: "Price Chart Alias Collision Test",
    });
    const canonicalKey = "a".repeat(63);
    const legacyKey = `${canonicalKey}_`;
    const now = new Date();

    // 1. Persist legacy 64-char trailing-'_' spelling verbatim (as old normalizer / migration could)
    await db.insert(priceChartItems).values({
      id: "legacy-row-1",
      projectId: project.id,
      brandId: brandA.id,
      metricKey: legacyKey,
      metricLabel: `${canonicalKey} b`,
      valueText: "€10",
      notes: "Legacy note",
      sourceUrl: "https://example.com/legacy",
      updatedAt: now,
    });

    // Create-only for canonical 63-char spelling or equivalent label MUST reject with conflict
    await expect(
      createPriceChartMetricRow(db, WS_ALPHA, project.id, {
        brandId: brandA.id,
        metricLabel: canonicalKey,
      }),
    ).rejects.toBeInstanceOf(PriceChartMetricConflictError);

    await expect(
      createPriceChartMetricRow(db, WS_ALPHA, project.id, {
        brandId: brandA.id,
        metricLabel: `${canonicalKey} b`,
      }),
    ).rejects.toBeInstanceOf(PriceChartMetricConflictError);

    // 2. Persist BOTH spellings simultaneously for the same brand
    await db.insert(priceChartItems).values({
      id: "canonical-row-2",
      projectId: project.id,
      brandId: brandA.id,
      metricKey: canonicalKey,
      metricLabel: canonicalKey,
      valueText: "€99",
      notes: "Canonical note",
      sourceUrl: "https://example.com/canonical",
      updatedAt: now,
    });

    // Editing either spelling while both coexist MUST reject with conflict instead of overwriting the other cell
    await expect(
      upsertPriceChartItem(db, WS_ALPHA, project.id, {
        brandId: brandA.id,
        metricKey: legacyKey,
        metricLabel: `${canonicalKey} b`,
        valueText: "€15",
        notes: "Updated legacy",
        sourceUrl: "https://example.com/updated",
      }),
    ).rejects.toBeInstanceOf(PriceChartMetricConflictError);

    // Verify BOTH persisted rows' values, notes, and source URLs are completely untouched
    const rowsAfterConflict = await listProjectPriceChart(
      db,
      WS_ALPHA,
      project.id,
    );
    const legacyAfter = rowsAfterConflict?.find((r) => r.id === "legacy-row-1");
    const canonicalAfter = rowsAfterConflict?.find(
      (r) => r.id === "canonical-row-2",
    );
    expect(legacyAfter?.valueText).toBe("€10");
    expect(legacyAfter?.notes).toBe("Legacy note");
    expect(legacyAfter?.sourceUrl).toBe("https://example.com/legacy");
    expect(canonicalAfter?.valueText).toBe("€99");
    expect(canonicalAfter?.notes).toBe("Canonical note");
    expect(canonicalAfter?.sourceUrl).toBe("https://example.com/canonical");
  });

  it("R4-Final: reconciles 2-brand legacy K_ rows project-wide on save and deletes canonical/alias spellings atomically", async () => {
    const db = createAppDb(harness.pool);
    const { project, brandA, brandB } = await seedBenchmarkProject(
      db,
      WS_ALPHA,
      {
        name: "Two-Brand Legacy Reconciliation",
      },
    );
    const canonicalKey = "b".repeat(63);
    const legacyKey = `${canonicalKey}_`;
    const now = new Date();

    // Both Brand A and Brand B persisted on legacy trailing-'_' key K_
    await db.insert(priceChartItems).values([
      {
        id: "two-brand-a",
        projectId: project.id,
        brandId: brandA.id,
        metricKey: legacyKey,
        metricLabel: `${canonicalKey} x`,
        valueText: "€5",
        notes: "Brand A note",
        sourceUrl: "https://example.com/a",
        updatedAt: now,
      },
      {
        id: "two-brand-b",
        projectId: project.id,
        brandId: brandB.id,
        metricKey: legacyKey,
        metricLabel: `${canonicalKey} x`,
        valueText: "€12",
        notes: "Brand B note",
        sourceUrl: "https://example.com/b",
        updatedAt: now,
      },
    ]);

    // Saving Brand A reconciles BOTH Brand A and Brand B to canonical key K, preserving Brand B's fields
    const updatedA = await upsertPriceChartItem(db, WS_ALPHA, project.id, {
      brandId: brandA.id,
      metricKey: legacyKey,
      metricLabel: `${canonicalKey} x`,
      valueText: "€7",
      notes: "Brand A updated",
      sourceUrl: "https://example.com/a-v2",
    });
    expect(updatedA?.metricKey).toBe(canonicalKey);

    const afterSave = await listProjectPriceChart(db, WS_ALPHA, project.id);
    expect(afterSave).toHaveLength(2);
    const rowA = afterSave?.find((r) => r.brandId === brandA.id);
    const rowB = afterSave?.find((r) => r.brandId === brandB.id);
    expect(rowA?.metricKey).toBe(canonicalKey);
    expect(rowA?.valueText).toBe("€7");
    expect(rowB?.metricKey).toBe(canonicalKey);
    expect(rowB?.valueText).toBe("€12");
    expect(rowB?.notes).toBe("Brand B note");
    expect(rowB?.sourceUrl).toBe("https://example.com/b");

    // Deleting by legacy key spelling K_ cleanly deletes the reconciled canonical rows K
    const deleted = await deletePriceChartItem(db, WS_ALPHA, project.id, {
      metricKey: legacyKey,
    });
    expect(deleted).toBe(true);
    expect(await listProjectPriceChart(db, WS_ALPHA, project.id)).toEqual([]);
  });
});
