import { eq } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  acceptBrandingDraftProposal,
  addSwipeBoardItem,
  applyCampaignEuReachEnrichment,
  BrandingValidationError,
  buildBrandEvidenceBundle,
  computeClientPoolSnapshotFingerprint,
  computeTarifsSnapshotFingerprint,
  createAppDb,
  createBrandCampaign,
  createBrandingDraftProposal,
  createBrandSearchSnippet,
  createFeeSchedule,
  createRun,
  createSwipeBoard,
  feeSchedules,
  getBrandProfile,
  getClientPoolEstimate,
  getFeeSchedule,
  getSwipeBoard,
  groupImportedAdsIntoCampaigns,
  listBrandCampaigns,
  listFeeScheduleSnapshots,
  listProjectFeeSchedules,
  listSwipeBoardItems,
  type MediaCachePort,
  PERCA_MIGRATIONS_DIR,
  RevisionConflictError,
  recomputeClientPoolEstimate,
  rejectBrandingDraftProposal,
  reorderSwipeBoardItems,
  type SafeFetchPort,
  saveBrandProfile,
  submitAgentDraft,
  syncDatagouvTarifs,
  TarifsValidationError,
  updateBrandCampaign,
  updateClientPoolEstimate,
  updateFeeSchedule,
  updateSwipeBoardItem,
  upsertObservation,
} from "../src/index.js";
import {
  createPgTestHarness,
  type PgTestHarness,
} from "../src/testing/pg-harness.js";
import {
  getBackendPid,
  makeTextFetchResponse,
  must,
  seedBenchmarkProject,
  seedWorkspaces,
  WS_ALPHA,
  WS_BETA,
  waitForPgLockWait,
} from "./helpers/m2a-fixtures.js";

const GATE_CSV = [
  "etablissement;type_offre;frais_tenue_compte;cotisation_carte_debit_immediat;commission_intervention;retrait_deplace_zone_euro;paiement_hors_zone_euro_pct;retrait_hors_zone_euro_pct;frais_inactivite",
  "BNP Paribas;Esprit Libre Reference;30,00;46,00;8,00;1,00;2,90%;2,90%;2,50",
  "BoursoBank;Welcome;0,00;0,00;0,00;0,00;0,00%;1,69%;5,00",
].join("\n");

describe("M2a — Mandatory Two-Connection Concurrency Gate (Real Postgres 16)", () => {
  let harness: PgTestHarness;
  let poolA: pg.Pool;
  let poolB: pg.Pool;
  let dbA: ReturnType<typeof createAppDb>;
  let dbB: ReturnType<typeof createAppDb>;
  let appNameB: string;

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    appNameB = `m2a_gate_b_${harness.suiteHex.slice(0, 8)}`;
    poolA = harness.createPool({
      max: 4,
      application_name: `m2a_gate_a_${harness.suiteHex.slice(0, 8)}`,
    });
    poolB = harness.createPool({
      max: 4,
      application_name: appNameB,
    });
    dbA = createAppDb(poolA);
    dbB = createAppDb(poolB);
  });

  beforeEach(async () => {
    await harness.resetTables();
    await seedWorkspaces(dbA);
  });

  afterAll(async () => {
    await harness?.teardown();
  });

  it("Gate 1a: serializes concurrent human edit vs draft accept on ABSENT brand_profiles via parent project_brands FOR UPDATE", async () => {
    const { project, brandA } = await seedBenchmarkProject(dbA, WS_ALPHA);

    await createBrandSearchSnippet(dbA, WS_ALPHA, project.id, brandA.id, {
      engine: "Google",
      query: "boursobank",
      publisher: "BoursoBank",
      snippet: "Banque en ligne la moins chere",
      url: "https://www.boursobank.com/compte",
    });

    const bundle = must(
      await buildBrandEvidenceBundle(dbA, WS_ALPHA, project.id, brandA.id),
      "bundle",
    );
    expect(bundle.currentProfile.updatedAt).toBeNull();
    const ref = must(
      bundle.evidenceIndex.find((e) => e.kind === "search_snippet"),
      "snippetRef",
    );
    const refUrl = must(ref.url, "ref.url");

    const draft = must(
      await createBrandingDraftProposal(dbA, WS_ALPHA, project.id, brandA.id, {
        baseSnapshotFingerprint: bundle.snapshotFingerprint,
        proposedProfile: { valueProposition: "Agent proposed proposition" },
        citations: [
          {
            field: "valueProposition",
            evidenceRef: ref.ref,
            label: ref.label,
            url: refUrl,
          },
        ],
      }),
      "draft",
    );
    expect(draft.status).toBe("pending");

    const clientA = await poolA.connect();
    let acceptPromise: Promise<unknown> | null = null;
    try {
      const blockerPid = await getBackendPid(clientA);
      await clientA.query("BEGIN");
      await clientA.query(
        "SELECT id FROM project_brands WHERE id = $1 FOR UPDATE",
        [brandA.id],
      );

      acceptPromise = acceptBrandingDraftProposal(
        dbB,
        WS_ALPHA,
        project.id,
        brandA.id,
        draft.id,
      );
      await waitForPgLockWait(harness.pool, appNameB, {
        expectedBlockerPid: blockerPid,
      });

      const now = new Date();
      await clientA.query(
        `INSERT INTO brand_profiles (
           brand_id, value_proposition, locked_fields_json, revision, updated_at
         ) VALUES ($1, $2, $3::jsonb, 1, $4)`,
        [
          brandA.id,
          "Human locked value proposition",
          JSON.stringify(["valueProposition"]),
          now,
        ],
      );
      await clientA.query("COMMIT");
    } catch (err) {
      await clientA.query("ROLLBACK").catch(() => undefined);
      if (acceptPromise) await Promise.allSettled([acceptPromise]);
      throw err;
    } finally {
      clientA.release();
    }

    await expect(must(acceptPromise)).rejects.toThrow(BrandingValidationError);

    const finalProfile = await getBrandProfile(
      dbA,
      WS_ALPHA,
      project.id,
      brandA.id,
    );
    expect(finalProfile?.valueProposition).toBe(
      "Human locked value proposition",
    );
    expect(finalProfile?.lockedFields).toContain("valueProposition");
  });

  it("Gate 1b & 1c: rejects stale revision on existing brand_profiles and enforces exact-one winner on concurrent accept vs reject", async () => {
    const { project, brandA } = await seedBenchmarkProject(dbA, WS_ALPHA);

    const seeded = await saveBrandProfile(
      dbA,
      WS_ALPHA,
      project.id,
      brandA.id,
      {
        valueProposition: "Initial value proposition",
        expectedRevision: 0,
      },
    );
    expect(seeded?.revision).toBe(1);

    const [editA, editB] = await Promise.allSettled([
      saveBrandProfile(dbA, WS_ALPHA, project.id, brandA.id, {
        valueProposition: "Human A wins",
        lockedFields: ["valueProposition"],
        expectedRevision: 1,
      }),
      saveBrandProfile(dbB, WS_ALPHA, project.id, brandA.id, {
        valueProposition: "Human B loses",
        lockedFields: ["valueProposition"],
        expectedRevision: 1,
      }),
    ]);

    const editFulfilled = [editA, editB].filter(
      (r) => r.status === "fulfilled",
    );
    const editRejected = [editA, editB].filter((r) => r.status === "rejected");
    expect(editFulfilled).toHaveLength(1);
    expect(editRejected).toHaveLength(1);
    expect((editRejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      RevisionConflictError,
    );

    await createBrandSearchSnippet(dbA, WS_ALPHA, project.id, brandA.id, {
      engine: "Google",
      query: "boursobank audience",
      publisher: "BoursoBank",
      snippet: "Banque leader en France",
      url: "https://www.boursobank.com/leader",
    });

    for (let round = 0; round < 3; round++) {
      const bundle = must(
        await buildBrandEvidenceBundle(dbA, WS_ALPHA, project.id, brandA.id),
        "bundle",
      );
      const ref = must(
        bundle.evidenceIndex.find((e) => e.kind === "search_snippet"),
        "ref",
      );
      const refUrl = must(ref.url, "ref.url");
      const draft = must(
        await createBrandingDraftProposal(
          dbA,
          WS_ALPHA,
          project.id,
          brandA.id,
          {
            baseSnapshotFingerprint: bundle.snapshotFingerprint,
            proposedProfile: {
              targetAudience: `Digital leader round ${round}`,
            },
            citations: [
              {
                field: "targetAudience",
                evidenceRef: ref.ref,
                label: ref.label,
                url: refUrl,
              },
            ],
          },
        ),
        "draft",
      );

      const [resAccept, resReject] = await Promise.allSettled([
        acceptBrandingDraftProposal(
          dbA,
          WS_ALPHA,
          project.id,
          brandA.id,
          draft.id,
        ),
        rejectBrandingDraftProposal(
          dbB,
          WS_ALPHA,
          project.id,
          brandA.id,
          draft.id,
        ),
      ]);

      const winners = [resAccept, resReject].filter(
        (r) => r.status === "fulfilled",
      );
      const losers = [resAccept, resReject].filter(
        (r) => r.status === "rejected",
      );
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      const err = (losers[0] as PromiseRejectedResult).reason;
      expect(err).toBeInstanceOf(BrandingValidationError);
      expect((err as BrandingValidationError).code).toBe(
        "DRAFT_ALREADY_REVIEWED",
      );
    }
  });

  it("Gate 2: deterministically overlaps campaign sync (deferred MediaCachePort) with human lock & newer EU reach enrichment (P0.4 + P0.6)", async () => {
    const { project, brandA } = await seedBenchmarkProject(dbA, WS_ALPHA);

    const run = must(
      await createRun(dbA, WS_ALPHA, project.id, {
        layerScope: "layer1",
      }),
      "run",
    );
    await upsertObservation(dbA, WS_ALPHA, project.id, {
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
            adArchiveId: "RACE-AD-1",
            headline: "Prime 150€ BoursoBank",
            body: "Ouvrez votre compte bancaire 0€ et recevez 150€",
            ctaText: "Ouvrir un compte",
            landingUrl: "https://www.boursobank.com/welcome",
            imageUrls: ["https://cdn.example.com/race-ad-1.jpg"],
          },
        ],
      },
    });

    const initialGroup = await groupImportedAdsIntoCampaigns(
      dbA,
      WS_ALPHA,
      project.id,
      brandA.id,
    );
    expect(initialGroup?.createdCount).toBe(1);

    const camps =
      (await listBrandCampaigns(dbA, WS_ALPHA, project.id, brandA.id)) ?? [];
    const targetCamp = must(camps[0], "targetCamp");

    // Seed initial EU reach = 100k before the overlapping sync starts
    await applyCampaignEuReachEnrichment(
      dbA,
      WS_ALPHA,
      project.id,
      brandA.id,
      targetCamp.id,
      {
        "RACE-AD-1": {
          euTotalReach: 100_000,
          euTargetSummary: {
            locations: ["FR"],
            ageMin: 18,
            ageMax: 65,
            gender: "All",
            payer: "BoursoBank",
          },
        },
      },
    );

    // 2a. Deferred MediaCachePort pauses Conn A's campaign sync AFTER pre-read (with stale 100k reach)
    let markCacheEntered!: () => void;
    const cacheEntered = new Promise<void>((resolve) => {
      markCacheEntered = resolve;
    });
    let releaseCache!: () => void;
    const waitCacheRelease = new Promise<void>((resolve) => {
      releaseCache = resolve;
    });

    const deferredMediaCache: MediaCachePort = {
      async cacheCampaignAdsMedia({ ads }) {
        markCacheEntered();
        await waitCacheRelease;
        return { ads };
      },
      async lookupCachedMediaByUrls() {
        return new Map();
      },
    };

    const overlappingSyncPromise = groupImportedAdsIntoCampaigns(
      dbA,
      WS_ALPHA,
      project.id,
      brandA.id,
      { channel: "meta", mediaCache: deferredMediaCache },
    );

    // P1.2: Ensure deferred media promise is ALWAYS released & settled even if an intermediate assertion throws
    let afterNewerEnrich!: NonNullable<
      Awaited<ReturnType<typeof applyCampaignEuReachEnrichment>>
    >;
    try {
      // Wait until Conn A has finished pre-reading stale campaign/enrichment and is paused on media cache
      await cacheEntered;

      // While Conn A is paused outside any DB transaction, Conn B commits BOTH:
      // (1) Human edit locking `name` and `estimatedReach`
      // (2) Newer EU reach enrichment (777k + richer targeting/demographics)
      const afterHumanLock = must(
        await updateBrandCampaign(
          dbB,
          WS_ALPHA,
          project.id,
          brandA.id,
          targetCamp.id,
          {
            name: "Human Locked During Sync",
            estimatedReach: "Human Verified 250k",
            lockedFields: ["name", "estimatedReach"],
          },
        ),
        "afterHumanLock",
      );

      afterNewerEnrich = must(
        await applyCampaignEuReachEnrichment(
          dbB,
          WS_ALPHA,
          project.id,
          brandA.id,
          targetCamp.id,
          {
            "RACE-AD-1": {
              euTotalReach: 777_000,
              euTargetSummary: {
                locations: ["FR", "BE"],
                ageMin: 25,
                ageMax: 54,
                gender: "All",
                payer: "BoursoBank SAS",
              },
              euDemographics: {
                summary: "58% Male, 25-34 top",
                malePct: 58,
                femalePct: 40,
                unknownPct: 2,
                topAgeRange: "25-34",
                topAgePct: 39,
                breakdown: [
                  {
                    ageRange: "25-34",
                    male: 174_000,
                    female: 120_000,
                    unknown: 6_000,
                    total: 300_000,
                  },
                ],
              },
            },
          },
        ),
        "afterNewerEnrich",
      );
      expect(afterNewerEnrich.updatedEstimatedReach).toBe(false);
      expect(afterNewerEnrich.campaign.revision).toBe(
        afterHumanLock.revision + 1,
      );
    } finally {
      releaseCache();
      await Promise.allSettled([overlappingSyncPromise]);
    }
    await overlappingSyncPromise;

    const afterSync =
      (await listBrandCampaigns(dbA, WS_ALPHA, project.id, brandA.id)) ?? [];
    const finalCamp = must(
      afterSync.find((c) => c.id === targetCamp.id),
      "finalCamp",
    );
    expect(finalCamp.name).toBe("Human Locked During Sync");
    expect(finalCamp.estimatedReach).toBe("Human Verified 250k");
    expect(finalCamp.lockedFields).toContain("name");
    expect(finalCamp.lockedFields).toContain("estimatedReach");
    expect(finalCamp.ads[0]?.euTotalReach).toBe(777_000);
    expect(finalCamp.ads[0]?.euTargetSummary?.locations).toEqual(["FR", "BE"]);
    expect(finalCamp.ads[0]?.euDemographics?.topAgeRange).toBe("25-34");
    expect(finalCamp.revision).toBeGreaterThan(
      afterNewerEnrich.campaign.revision,
    );
    // P1.1: Post-lock timestamp never moves backwards after concurrent human edit
    expect(new Date(finalCamp.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(afterNewerEnrich.campaign.updatedAt).getTime(),
    );

    // Concurrent human edits with the same expectedRevision -> exact 1 succeeds, 1 throws RevisionConflictError
    const [uA, uB] = await Promise.allSettled([
      updateBrandCampaign(dbA, WS_ALPHA, project.id, brandA.id, targetCamp.id, {
        objective: "Acquisition A",
        expectedRevision: finalCamp.revision,
      }),
      updateBrandCampaign(dbB, WS_ALPHA, project.id, brandA.id, targetCamp.id, {
        objective: "Acquisition B",
        expectedRevision: finalCamp.revision,
      }),
    ]);
    expect([uA, uB].filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const uRej = [uA, uB].find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    expect(uRej?.reason).toBeInstanceOf(RevisionConflictError);
  });

  it("Gate 2b (P0.2 / §5.4.6): serializes held campaign FOR UPDATE human estimatedReach lock vs concurrent applyCampaignEuReachEnrichment", async () => {
    const { project, brandA } = await seedBenchmarkProject(dbA, WS_ALPHA);

    const camp = must(
      await createBrandCampaign(dbA, WS_ALPHA, project.id, brandA.id, {
        name: "EU Reach Race Campaign",
        channel: "meta",
        sourceType: "treg_meta_ads",
        status: "active",
        ads: [
          {
            adArchiveId: "EU-LOCK-AD-1",
            headline: "Prime 150€",
            body: "Compte gratuit 0€",
            ctaText: "Ouvrir",
            platforms: ["facebook"],
            startDate: null,
            snapshotUrl: "https://www.facebook.com/ads/library/?id=1",
            imageUrls: [],
            videoUrl: null,
          },
        ],
      }),
      "camp",
    );

    const clientA = await poolA.connect();
    let enrichPromise: ReturnType<
      typeof applyCampaignEuReachEnrichment
    > | null = null;
    try {
      const blockerPid = await getBackendPid(clientA);
      await clientA.query("BEGIN");
      await clientA.query("SELECT id FROM campaigns WHERE id = $1 FOR UPDATE", [
        camp.id,
      ]);

      // Conn B concurrently attempts EU reach enrichment — MUST block on Conn A's row lock
      enrichPromise = applyCampaignEuReachEnrichment(
        dbB,
        WS_ALPHA,
        project.id,
        brandA.id,
        camp.id,
        {
          "EU-LOCK-AD-1": {
            euTotalReach: 888_000,
            euTargetSummary: {
              locations: ["FR"],
              ageMin: 18,
              ageMax: 45,
              gender: "All",
              payer: "BoursoBank",
            },
            euDemographics: {
              summary: "52% Female, 25-34 top",
              malePct: 46,
              femalePct: 52,
              unknownPct: 2,
              topAgeRange: "25-34",
              topAgePct: 41,
              breakdown: [
                {
                  ageRange: "25-34",
                  male: 160_000,
                  female: 200_000,
                  unknown: 4_000,
                  total: 364_000,
                },
              ],
            },
          },
        },
      );
      await waitForPgLockWait(harness.pool, appNameB, {
        expectedBlockerPid: blockerPid,
      });

      // Conn A commits human edit locking `estimatedReach` and bumping `revision`
      await clientA.query(
        `UPDATE campaigns
         SET estimated_reach = $2,
             locked_fields_json = $3::jsonb,
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $1`,
        [camp.id, "Human Locked 310k", JSON.stringify(["estimatedReach"])],
      );
      await clientA.query("COMMIT");
    } catch (err) {
      await clientA.query("ROLLBACK").catch(() => undefined);
      if (enrichPromise) await Promise.allSettled([enrichPromise]);
      throw err;
    } finally {
      clientA.release();
    }

    const enrichRes = must(await must(enrichPromise), "enrichRes");
    // Aggregate human-locked `estimatedReach` is preserved, ad-level EU reach updated, revision bumped past Conn A
    expect(enrichRes.updatedEstimatedReach).toBe(false);
    expect(enrichRes.mergedAdCount).toBe(1);
    expect(enrichRes.campaign.estimatedReach).toBe("Human Locked 310k");
    expect(enrichRes.campaign.lockedFields).toContain("estimatedReach");
    expect(enrichRes.campaign.ads[0]?.euTotalReach).toBe(888_000);
    expect(enrichRes.campaign.ads[0]?.euTargetSummary?.locations).toEqual([
      "FR",
    ]);
    expect(enrichRes.campaign.ads[0]?.euDemographics?.topAgeRange).toBe(
      "25-34",
    );
    expect(enrichRes.campaign.revision).toBe(camp.revision + 2);
  });

  it("Gate 3: serializes concurrent swipe_board_items reorders via parent swipe_boards FOR UPDATE with contiguous 0..N-1 positions", async () => {
    const { project, brandA } = await seedBenchmarkProject(dbA, WS_ALPHA);
    const board = must(
      await createSwipeBoard(dbA, WS_ALPHA, project.id, {
        name: "Ad Inspiration Board",
        description: "Multi-channel ads",
      }),
      "board",
    );

    const itemIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const camp = must(
        await createBrandCampaign(dbA, WS_ALPHA, project.id, brandA.id, {
          name: `Board Campaign #${i}`,
          channel: "meta",
          status: "active",
        }),
        `camp-${i}`,
      );
      const pinned = must(
        await addSwipeBoardItem(dbA, WS_ALPHA, project.id, board.id, {
          itemType: "campaign",
          brandId: brandA.id,
          refId: camp.id,
          title: `Creative #${i}`,
        }),
        `pinned-${i}`,
      );
      itemIds.push(pinned.item.id);
    }

    const beforeBoard = must(
      await getSwipeBoard(dbA, WS_ALPHA, project.id, board.id),
      "beforeBoard",
    );
    const revBefore = beforeBoard.revision;

    const [id0, id1, id2, id3, id4] = itemIds.map((id) => must(id));

    const clientA = await poolA.connect();
    let reorderBPromise: ReturnType<typeof reorderSwipeBoardItems> | null =
      null;
    try {
      const blockerPid = await getBackendPid(clientA);
      await clientA.query("BEGIN");
      await clientA.query(
        "SELECT id FROM swipe_boards WHERE id = $1 FOR UPDATE",
        [board.id],
      );

      reorderBPromise = reorderSwipeBoardItems(
        dbB,
        WS_ALPHA,
        project.id,
        board.id,
        [must(id4), must(id3), must(id2), must(id1), must(id0)],
      );
      await waitForPgLockWait(harness.pool, appNameB, {
        expectedBlockerPid: blockerPid,
      });
      await clientA.query("COMMIT");
    } catch (err) {
      await clientA.query("ROLLBACK").catch(() => undefined);
      if (reorderBPromise) await Promise.allSettled([reorderBPromise]);
      throw err;
    } finally {
      clientA.release();
    }
    await reorderBPromise;

    const [r1, r2, r3] = await Promise.all([
      reorderSwipeBoardItems(dbA, WS_ALPHA, project.id, board.id, [
        must(id2),
        must(id0),
        must(id4),
        must(id1),
        must(id3),
      ]),
      reorderSwipeBoardItems(dbB, WS_ALPHA, project.id, board.id, [
        must(id1),
        must(id4),
        must(id0),
        must(id3),
        must(id2),
      ]),
      updateSwipeBoardItem(dbA, WS_ALPHA, project.id, board.id, must(id0), {
        position: 0,
      }),
    ]);

    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();
    expect(r3).not.toBeNull();

    const finalItems =
      (await listSwipeBoardItems(dbA, WS_ALPHA, project.id, board.id)) ?? [];
    expect(finalItems).toHaveLength(5);
    expect(finalItems.map((i) => i.position)).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(finalItems.map((i) => i.id)).size).toBe(5);

    const afterBoard = must(
      await getSwipeBoard(dbA, WS_ALPHA, project.id, board.id),
      "afterBoard",
    );
    expect(afterBoard.revision).toBe(revBefore + 4);
  });

  it("Gate 4: protects B4 fee_schedules & client_pool_estimates (human lock, recompute overlap, freshness guards, auth TOCTOU & snapshot seq)", async () => {
    const { project, brandA, brandB } = await seedBenchmarkProject(
      dbA,
      WS_ALPHA,
    );

    const sched = must(
      await createFeeSchedule(dbA, WS_ALPHA, project.id, {
        brandId: brandA.id,
        bankName: "BoursoBank",
        offerName: "Welcome",
        annualAccountFeeEur: 0,
        inactivityFeeMonthEur: 5,
      }),
      "sched",
    );
    const baseFp = computeTarifsSnapshotFingerprint([sched]);

    // P0.1: Agent update on existing fee_schedule WITHOUT freshness precondition MUST fail
    await expect(
      submitAgentDraft(
        dbB,
        {
          workspaceId: WS_ALPHA,
          actor: "agent",
          scopes: ["agent:draft", "agent:write_unlocked_tarif"],
        },
        project.id,
        brandA.id,
        {
          target: "tarif",
          scheduleId: sched.id,
          payload: { inactivityFeeMonthEur: 9 },
          citations: [
            { label: "Tarifs PDF", url: "https://www.boursobank.com/tarifs" },
          ],
        },
      ),
    ).rejects.toMatchObject({
      name: "AgentHubError",
      code: "INVALID_INPUT",
      httpStatus: 400,
    });

    // P0.2: Smuggled runtime `brandId` or `isMarketBenchmark` in agent tarif payload MUST fail
    await expect(
      submitAgentDraft(
        dbB,
        {
          workspaceId: WS_ALPHA,
          actor: "agent",
          scopes: ["agent:draft", "agent:write_unlocked_tarif"],
        },
        project.id,
        brandA.id,
        {
          target: "tarif",
          scheduleId: sched.id,
          payload: {
            inactivityFeeMonthEur: 9,
            expectedRevision: 0,
            ...({ brandId: brandB.id } as Record<string, unknown>),
          },
          citations: [
            { label: "Tarifs PDF", url: "https://www.boursobank.com/tarifs" },
          ],
        },
      ),
    ).rejects.toMatchObject({
      name: "AgentHubError",
      code: "INVALID_INPUT",
      httpStatus: 400,
    });

    // 4a. Overlapping human lock (Conn A) vs agent tarif update (Conn B) — verifies pg_blocking_pids
    const clientA = await poolA.connect();
    let agentTarifPromise: ReturnType<typeof submitAgentDraft> | null = null;
    try {
      const blockerPid = await getBackendPid(clientA);
      await clientA.query("BEGIN");
      await clientA.query(
        "SELECT id FROM fee_schedules WHERE id = $1 FOR UPDATE",
        [sched.id],
      );

      agentTarifPromise = submitAgentDraft(
        dbB,
        {
          workspaceId: WS_ALPHA,
          actor: "agent",
          scopes: ["agent:draft", "agent:write_unlocked_tarif"],
        },
        project.id,
        brandA.id,
        {
          target: "tarif",
          scheduleId: sched.id,
          payload: {
            inactivityFeeMonthEur: 9,
            baseSnapshotFingerprint: baseFp,
            baseUpdatedAt: sched.updatedAt,
          },
          citations: [
            { label: "Tarifs PDF", url: "https://www.boursobank.com/tarifs" },
          ],
        },
      );
      await waitForPgLockWait(harness.pool, appNameB, {
        expectedBlockerPid: blockerPid,
      });

      await clientA.query(
        `UPDATE fee_schedules
         SET inactivity_fee_month_eur = 4.5,
             human_locked = true,
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $1`,
        [sched.id],
      );
      await clientA.query("COMMIT");
    } catch (err) {
      await clientA.query("ROLLBACK").catch(() => undefined);
      if (agentTarifPromise) await Promise.allSettled([agentTarifPromise]);
      throw err;
    } finally {
      clientA.release();
    }

    await expect(must(agentTarifPromise)).rejects.toThrow(
      TarifsValidationError,
    );
    const liveSched = await getFeeSchedule(dbA, WS_ALPHA, project.id, sched.id);
    expect(liveSched?.humanLocked).toBe(true);
    expect(liveSched?.inactivityFeeMonthEur).toBe(4.5);

    // P0.2: Concurrent brand reassignment / benchmark conversion under held FOR UPDATE lock
    const reassignSched = must(
      await createFeeSchedule(dbA, WS_ALPHA, project.id, {
        brandId: brandA.id,
        bankName: "BoursoBank",
        offerName: "Reassign Race",
        monthlySubscriptionEur: 2,
      }),
      "reassignSched",
    );
    const clientReassign = await poolA.connect();
    let agentReassignPromise: ReturnType<typeof submitAgentDraft> | null = null;
    try {
      const blockerPid = await getBackendPid(clientReassign);
      await clientReassign.query("BEGIN");
      await clientReassign.query(
        "SELECT id FROM fee_schedules WHERE id = $1 FOR UPDATE",
        [reassignSched.id],
      );

      agentReassignPromise = submitAgentDraft(
        dbB,
        {
          workspaceId: WS_ALPHA,
          actor: "agent",
          scopes: ["agent:draft", "agent:write_unlocked_tarif"],
        },
        project.id,
        brandA.id,
        {
          target: "tarif",
          scheduleId: reassignSched.id,
          payload: {
            monthlySubscriptionEur: 99,
            expectedRevision: 0,
          },
          citations: [
            { label: "Tarifs PDF", url: "https://www.boursobank.com/tarifs" },
          ],
        },
      );
      await waitForPgLockWait(harness.pool, appNameB, {
        expectedBlockerPid: blockerPid,
      });

      // Conn A converts row to market benchmark & detaches brandA before committing
      await clientReassign.query(
        `UPDATE fee_schedules
         SET brand_id = NULL,
             is_market_benchmark = true,
             revision = revision + 1,
             updated_at = NOW()
         WHERE id = $1`,
        [reassignSched.id],
      );
      await clientReassign.query("COMMIT");
    } catch (err) {
      await clientReassign.query("ROLLBACK").catch(() => undefined);
      if (agentReassignPromise)
        await Promise.allSettled([agentReassignPromise]);
      throw err;
    } finally {
      clientReassign.release();
    }

    await expect(must(agentReassignPromise)).rejects.toMatchObject({
      name: "AgentHubError",
      code: "NOT_FOUND",
      httpStatus: 404,
    });
    const afterReassign = await getFeeSchedule(
      dbA,
      WS_ALPHA,
      project.id,
      reassignSched.id,
    );
    expect(afterReassign?.isMarketBenchmark).toBe(true);
    expect(afterReassign?.monthlySubscriptionEur).toBe(2);

    // 4b. Overlapping human lock (Conn A) vs agent client_pool update (Conn B) + P0.1 freshness guard
    const seededPool = must(
      await updateClientPoolEstimate(
        dbA,
        WS_ALPHA,
        project.id,
        brandA.id,
        { confidence: "low" },
        { actor: "human" },
      ),
      "seededPool",
    );
    const poolFp = computeClientPoolSnapshotFingerprint(seededPool);

    // P0.1: Agent update on existing client_pool WITHOUT freshness precondition MUST fail
    await expect(
      submitAgentDraft(
        dbB,
        {
          workspaceId: WS_ALPHA,
          actor: "agent",
          scopes: ["agent:draft", "agent:write_unlocked_tarif"],
        },
        project.id,
        brandA.id,
        {
          target: "client_pool",
          payload: { confidence: "high" },
          citations: [
            {
              label: "Annual Report",
              url: "https://www.boursobank.com/rapport",
            },
          ],
        },
      ),
    ).rejects.toThrow(TarifsValidationError);

    const clientA2 = await poolA.connect();
    let agentPoolPromise: ReturnType<typeof submitAgentDraft> | null = null;
    try {
      const blockerPid = await getBackendPid(clientA2);
      await clientA2.query("BEGIN");
      await clientA2.query(
        "SELECT id FROM project_brands WHERE id = $1 FOR UPDATE",
        [brandA.id],
      );

      agentPoolPromise = submitAgentDraft(
        dbB,
        {
          workspaceId: WS_ALPHA,
          actor: "agent",
          scopes: ["agent:draft", "agent:write_unlocked_tarif"],
        },
        project.id,
        brandA.id,
        {
          target: "client_pool",
          payload: {
            confidence: "high",
            baseSnapshotFingerprint: poolFp,
            baseUpdatedAt: seededPool.updatedAt,
          },
          citations: [
            {
              label: "Annual Report",
              url: "https://www.boursobank.com/rapport",
            },
          ],
        },
      );
      await waitForPgLockWait(harness.pool, appNameB, {
        expectedBlockerPid: blockerPid,
      });

      await clientA2.query(
        `UPDATE client_pool_estimates
         SET confidence = 'medium',
             human_locked = true,
             revision = revision + 1,
             updated_at = NOW()
         WHERE project_id = $1 AND brand_id = $2`,
        [project.id, brandA.id],
      );
      await clientA2.query("COMMIT");
    } catch (err) {
      await clientA2.query("ROLLBACK").catch(() => undefined);
      if (agentPoolPromise) await Promise.allSettled([agentPoolPromise]);
      throw err;
    } finally {
      clientA2.release();
    }

    await expect(must(agentPoolPromise)).rejects.toThrow(TarifsValidationError);
    const livePool = await getClientPoolEstimate(
      dbA,
      WS_ALPHA,
      project.id,
      brandA.id,
    );
    expect(livePool.estimate?.humanLocked).toBe(true);
    expect(livePool.estimate?.confidence).toBe("medium");

    // 4e (P0.6): Deterministic overlapping `recomputeClientPoolEstimate` vs human edit/lock via parent `project_brands FOR UPDATE`
    const clientA3 = await poolA.connect();
    let recomputePromise: ReturnType<
      typeof recomputeClientPoolEstimate
    > | null = null;
    try {
      const blockerPid = await getBackendPid(clientA3);
      await clientA3.query("BEGIN");
      await clientA3.query(
        "SELECT id FROM project_brands WHERE id = $1 FOR UPDATE",
        [brandB.id],
      );

      recomputePromise = recomputeClientPoolEstimate(
        dbB,
        WS_ALPHA,
        project.id,
        brandB.id,
      );
      await waitForPgLockWait(harness.pool, appNameB, {
        expectedBlockerPid: blockerPid,
      });

      const now = new Date();
      await clientA3.query(
        `INSERT INTO client_pool_estimates (
           id, project_id, brand_id, confidence,
           acquisition_demographics_json, geo_distribution_json,
           segment_signals_json, persona_mix_json,
           human_locked, created_by, citations_json,
           revision, computed_at, updated_at
         ) VALUES (
           gen_random_uuid()::text, $1, $2, 'high',
           '{}'::jsonb, '{}'::jsonb, '[]'::jsonb,
           '{"everyday_digital_pct":50,"frequent_traveler_pct":20,"investor_affluent_pct":20,"occasional_edge_pct":10}'::jsonb,
           true, 'human', '[]'::jsonb,
           5, $3, $3
         )`,
        [project.id, brandB.id, now],
      );
      await clientA3.query("COMMIT");
    } catch (err) {
      await clientA3.query("ROLLBACK").catch(() => undefined);
      if (recomputePromise) await Promise.allSettled([recomputePromise]);
      throw err;
    } finally {
      clientA3.release();
    }

    const recomputeRes = await must(recomputePromise);
    expect(recomputeRes?.skipped).toBe(true);
    expect(recomputeRes?.reason).toBe("human_locked");
    expect(recomputeRes?.estimate.confidence).toBe("high");
    expect(recomputeRes?.estimate.revision).toBe(5);
    expect(recomputeRes?.estimate.personaMix.everyday_digital_pct).toBe(50);

    // 4c. Concurrent syncDatagouvTarifs across two connections -> sync_key upsert produces zero duplicates & preserves human_locked row
    const mockFetch: SafeFetchPort = async () =>
      makeTextFetchResponse(GATE_CSV);

    const [syncA, syncB] = await Promise.all([
      syncDatagouvTarifs(dbA, WS_ALPHA, project.id, {
        force: true,
        safeFetch: mockFetch,
      }),
      syncDatagouvTarifs(dbB, WS_ALPHA, project.id, {
        force: true,
        safeFetch: mockFetch,
      }),
    ]);
    expect(syncA).not.toBeNull();
    expect(syncB).not.toBeNull();

    const allSchedules =
      (await listProjectFeeSchedules(dbA, WS_ALPHA, project.id)) ?? [];
    const bnpBenchmarks = allSchedules.filter(
      (s) => s.isMarketBenchmark && s.bankName === "BNP Paribas",
    );
    expect(bnpBenchmarks).toHaveLength(1);

    const boursoWelcome = await getFeeSchedule(
      dbA,
      WS_ALPHA,
      project.id,
      sched.id,
    );
    expect(boursoWelcome?.inactivityFeeMonthEur).toBe(4.5);

    // 4d. Rapid concurrent updates on an unlocked schedule generate strictly increasing fee_schedule_snapshots.seq
    const unlocked = must(
      await createFeeSchedule(dbA, WS_ALPHA, project.id, {
        brandId: brandA.id,
        bankName: "BoursoBank",
        offerName: "Seq Test",
        monthlySubscriptionEur: 1,
      }),
      "unlocked",
    );
    await Promise.all([
      updateFeeSchedule(dbA, WS_ALPHA, project.id, unlocked.id, {
        monthlySubscriptionEur: 2,
      }),
      updateFeeSchedule(dbB, WS_ALPHA, project.id, unlocked.id, {
        monthlySubscriptionEur: 3,
      }),
      updateFeeSchedule(dbA, WS_ALPHA, project.id, unlocked.id, {
        monthlySubscriptionEur: 4,
      }),
    ]);

    const snaps =
      (await listFeeScheduleSnapshots(
        dbA,
        WS_ALPHA,
        project.id,
        unlocked.id,
      )) ?? [];
    expect(snaps).toHaveLength(4);
    for (let i = 1; i < snaps.length; i++) {
      expect(must(snaps[i]).seq).toBeGreaterThan(must(snaps[i - 1]).seq);
    }

    const currentRow = await dbA
      .select()
      .from(feeSchedules)
      .where(eq(feeSchedules.id, unlocked.id));
    await expect(
      updateFeeSchedule(dbB, WS_ALPHA, project.id, unlocked.id, {
        monthlySubscriptionEur: 99,
        expectedRevision: must(currentRow[0]).revision - 1,
      }),
    ).rejects.toThrow(RevisionConflictError);
  });

  it("Gate 5: enforces cross-workspace concurrent read/write isolation across two connections", async () => {
    const alpha = await seedBenchmarkProject(dbA, WS_ALPHA, {
      name: "Alpha Project",
    });
    const beta = await seedBenchmarkProject(dbB, WS_BETA, {
      name: "Beta Project",
    });

    const alphaSched = must(
      await createFeeSchedule(dbA, WS_ALPHA, alpha.project.id, {
        brandId: alpha.brandA.id,
        bankName: "BoursoBank",
        offerName: "Alpha Only",
        monthlySubscriptionEur: 5,
      }),
      "alphaSched",
    );

    const [alphaUpdate, betaReadAlpha, betaWriteAlpha, betaOwnSched] =
      await Promise.all([
        updateFeeSchedule(dbA, WS_ALPHA, alpha.project.id, alphaSched.id, {
          monthlySubscriptionEur: 6,
          expectedRevision: 0,
        }),
        getFeeSchedule(dbB, WS_BETA, alpha.project.id, alphaSched.id),
        updateFeeSchedule(dbB, WS_BETA, alpha.project.id, alphaSched.id, {
          monthlySubscriptionEur: 999,
        }),
        createFeeSchedule(dbB, WS_BETA, beta.project.id, {
          brandId: beta.brandA.id,
          bankName: "BoursoBank",
          offerName: "Beta Only",
          monthlySubscriptionEur: 12,
        }),
      ]);

    expect(alphaUpdate?.monthlySubscriptionEur).toBe(6);
    expect(alphaUpdate?.revision).toBe(1);
    expect(betaReadAlpha).toBeNull();
    expect(betaWriteAlpha).toBeNull();
    expect(betaOwnSched?.monthlySubscriptionEur).toBe(12);

    const verifyAlpha = await getFeeSchedule(
      dbA,
      WS_ALPHA,
      alpha.project.id,
      alphaSched.id,
    );
    expect(verifyAlpha?.monthlySubscriptionEur).toBe(6);
  });
});
