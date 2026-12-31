import crypto from "node:crypto";
import {
  createProject,
  type MediaCachePort,
  type SafeFetchPort,
  sanitizeAgentOutput,
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
  type TregPaidTransport,
  type VaultKeyProviderOptions,
} from "@perca/core";
import { type AppDb, createAppDb, PERCA_MIGRATIONS_DIR } from "@perca/core/db";
import {
  collectorCache,
  manualCaptures,
  observations,
  runs,
} from "@perca/core/db/schema";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  createApp,
  SPOOFABLE_ACTOR_HEADER,
  WORKSPACE_ID_HEADER,
} from "../src/app.js";
import { seedOwner } from "../src/cli/seed-owner.js";
import { createGroupBRouter } from "../src/routes/group-b.js";
import {
  makeAdDetailsCacheKey,
  TREG_AD_DETAILS_FREE_ENDPOINT,
} from "../src/treg/ad-details.js";

const TEST_VAULT_KEY_HEX = crypto.randomBytes(32).toString("hex");
const TEST_TREG_TOKEN = "treg_live_9876543210abcdefABCDEF1234";

function must<T>(val: T | undefined | null, label = "value"): T {
  if (val === undefined || val === null) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return val;
}

function extractCookieHeader(res: Response): string {
  const rawCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [];
  const pairs = rawCookies
    .map((header) => header.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair));
  if (pairs.length > 0) {
    return pairs.join("; ");
  }
  const fallback = res.headers.get("set-cookie");
  return fallback ? (fallback.split(";")[0]?.trim() ?? "") : "";
}

async function signIn(
  app: ReturnType<typeof createApp>,
  email: string,
  password: string,
): Promise<string> {
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return extractCookieHeader(res);
}

async function inviteAndAccept(
  app: ReturnType<typeof createApp>,
  ownerCookie: string,
  email: string,
  password: string,
  name: string,
  role: "editor" | "viewer",
): Promise<string> {
  const inviteRes = await app.request("/api/settings/invites", {
    method: "POST",
    headers: {
      cookie: ownerCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, role }),
  });
  expect(inviteRes.status).toBe(201);
  const inviteBody = (await inviteRes.json()) as { token: string };

  const acceptRes = await app.request("/api/auth/accept-invite", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: inviteBody.token,
      email,
      name,
      password,
    }),
  });
  expect(acceptRes.ok).toBe(true);
  return signIn(app, email, password);
}

async function issuePat(
  app: ReturnType<typeof createApp>,
  ownerCookie: string,
  name: string,
  scopes: Array<"agent:read" | "agent:draft" | "agent:write_unlocked_tarif">,
): Promise<string> {
  const res = await app.request("/api/settings/api-keys", {
    method: "POST",
    headers: {
      cookie: ownerCookie,
      "content-type": "application/json",
    },
    body: JSON.stringify({ name, scopes }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string };
  return body.token;
}

describe("M3b-2 — Hono Routes Group B (66 Legacy Handlers + Agent Library Endpoint)", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let app: ReturnType<typeof createApp>;

  let workspaceId: string;
  let projectId: string;
  let brandId: string;
  let brand2Id: string;

  let ownerCookie: string;
  let editorCookie: string;
  let viewerCookie: string;
  let patReadToken: string;
  let patDraftToken: string;
  let patTarifToken: string;

  let mediaCacheSpy: MediaCachePort;
  let safeFetchMock: ReturnType<typeof vi.fn<SafeFetchPort>>;
  let tregTransportMock: {
    callTreg: ReturnType<typeof vi.fn<TregPaidTransport["callTreg"]>>;
  };
  let vaultOptions: VaultKeyProviderOptions;

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
  });

  afterAll(async () => {
    await harness.teardown();
  });

  beforeEach(async () => {
    await harness.resetTables();

    vaultOptions = {
      env: { BENCHMARK_VAULT_KEY: TEST_VAULT_KEY_HEX },
    };

    mediaCacheSpy = {
      cacheCampaignAdsMedia: vi.fn(async ({ ads }) => ({ ads })),
      lookupCachedMediaByUrls: vi.fn(async () => new Map()),
    };

    safeFetchMock = vi.fn<SafeFetchPort>(async () => ({
      ok: true,
      status: 200,
      headers: { "content-type": "text/plain" },
      contentType: "text/plain",
      text: "",
      byteLength: 0,
      isBinary: false,
      truncated: false,
    }));

    tregTransportMock = {
      callTreg: vi.fn<TregPaidTransport["callTreg"]>(async () => ({
        ok: true,
        status: 200,
        headers: { "x-treg-call-id": "call-eu-001" },
        text: JSON.stringify({
          body: {
            aaa_info: {
              eu_total_reach: 125_000,
              location_audience: [{ name: "France", excluded: false }],
              age_audience: { min: 18, max: 65 },
              gender_audience: "All",
              payer_beneficiary_data: [{ payer: "BoursoBank SA" }],
              age_country_gender_reach_breakdown: [
                {
                  country: "FR",
                  age_gender_breakdowns: [
                    { age_range: "25-34", male: 42_000, female: 38_000 },
                    { age_range: "35-44", male: 25_000, female: 20_000 },
                  ],
                },
              ],
            },
            snapshot: {
              display_format: "IMAGE",
              images: [
                { original_image_url: "https://cdn.example.com/ad-1.jpg" },
              ],
              link_url: "https://www.boursobank.com/offre",
            },
          },
        }),
        latencyMs: 12,
        truncated: false,
        isBinary: false,
      })),
    };

    app = createApp({
      db,
      baseURL: "http://localhost",
      allowPublicSignup: false,
      registerRoutes(honoApp, deps) {
        honoApp.route(
          "/",
          createGroupBRouter({
            getDb: deps.getDb,
            mediaCache: mediaCacheSpy,
            vaultOptions,
            safeFetch: safeFetchMock,
            tregTransport: tregTransportMock,
          }),
        );
      },
    });

    const seeded = await seedOwner(db, {
      email: "owner@perca.test",
      password: "OwnerPassword123!",
      name: "Workspace Owner",
      workspaceName: "Alpha Workspace",
    });
    workspaceId = seeded.workspace.id;

    ownerCookie = await signIn(app, "owner@perca.test", "OwnerPassword123!");
    editorCookie = await inviteAndAccept(
      app,
      ownerCookie,
      "editor@perca.test",
      "EditorPassword123!",
      "Workspace Editor",
      "editor",
    );
    viewerCookie = await inviteAndAccept(
      app,
      ownerCookie,
      "viewer@perca.test",
      "ViewerPassword123!",
      "Workspace Viewer",
      "viewer",
    );

    patReadToken = await issuePat(app, ownerCookie, "Read Agent", [
      "agent:read",
    ]);
    patDraftToken = await issuePat(app, ownerCookie, "Draft Agent", [
      "agent:read",
      "agent:draft",
    ]);
    patTarifToken = await issuePat(app, ownerCookie, "Tarif Agent", [
      "agent:read",
      "agent:write_unlocked_tarif",
    ]);

    const created = await createProject(db, workspaceId, {
      name: "FR Banking Benchmark",
      country: "FR",
      brands: [
        { name: "BoursoBank", domain: "boursobank.com" },
        { name: "Revolut", domain: "revolut.com" },
      ],
    });
    projectId = created.id;
    brandId = must(created.brands[0], "brand 1").id;
    brand2Id = must(created.brands[1], "brand 2").id;
  });

  it("1. Branding (#19–27, #53–55): profile CRUD + draft_from_capture, evidence, search snippets, draft propose/accept/reject", async () => {
    // Seed a completed run + homepage observation so draft_from_capture has sources
    const runId = crypto.randomUUID();
    const now = new Date();
    await db.insert(runs).values({
      id: runId,
      projectId,
      status: "completed",
      layerScope: "layer1",
      inputsSnapshotJson: { brands: [brandId] },
      startedAt: now,
      completedAt: now,
    });
    await db.insert(observations).values({
      id: crypto.randomUUID(),
      projectId,
      runId,
      brandId,
      capability: "website_messaging",
      provider: "direct_http",
      endpoint: "https://boursobank.com/",
      schemaVersion: "1.0.0",
      status: "ok",
      typedValueJson: {
        url: "https://boursobank.com/",
        title: "BoursoBank — La banque la moins chère",
        metaDescription:
          "Compte bancaire gratuit et carte bancaire 0 euro pour les particuliers en France.",
        h1: ["La banque la moins chère depuis 16 ans"],
        h2: ["Carte Ultim gratuite", "Jusqu'à 150€ offerts"],
        ctas: ["Ouvrir un compte"],
        navLinks: ["Comptes", "Cartes", "Bourse"],
      },
      fetchedAt: now,
    });

    // #53 GET profile
    const getRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/profile`,
      { headers: { cookie: viewerCookie } },
    );
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      profile: { brandId: string; lockedFields: string[] };
    };
    expect(getBody.profile.brandId).toBe(brandId);

    // #54 PATCH profile (lock valueProposition)
    const patchRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/profile`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          valueProposition: "Human locked value proposition",
          lockedFields: ["valueProposition"],
        }),
      },
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      profile: { valueProposition: string; lockedFields: string[] };
    };
    expect(patchBody.profile.valueProposition).toBe(
      "Human locked value proposition",
    );
    expect(patchBody.profile.lockedFields).toContain("valueProposition");

    // #55 POST profile action: draft_from_capture
    const draftCaptureRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/profile`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ action: "draft_from_capture" }),
      },
    );
    expect(draftCaptureRes.status).toBe(200);
    const draftCaptureBody = (await draftCaptureRes.json()) as {
      profile: { valueProposition: string };
      updatedFields: string[];
      skippedLockedFields: string[];
      sourcesUsed: unknown[];
      hadCaptures: boolean;
    };
    expect(draftCaptureBody.profile.valueProposition).toBe(
      "Human locked value proposition",
    );
    expect(draftCaptureBody.skippedLockedFields).toContain("valueProposition");
    expect(Array.isArray(draftCaptureBody.sourcesUsed)).toBe(true);

    // #24–27 Search snippets CRUD
    const createSnippetRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/search-snippets`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          engine: "Google",
          query: "boursobank avis",
          url: "https://example.com/boursobank-avis",
          snippet: "Banque en ligne leader en France.",
          publisher: "Le Monde",
        }),
      },
    );
    expect(createSnippetRes.status).toBe(201);
    const { snippet } = (await createSnippetRes.json()) as {
      snippet: { id: string; snippet: string };
    };

    const listSnippetsRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/search-snippets`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listSnippetsRes.status).toBe(200);
    expect(
      ((await listSnippetsRes.json()) as { snippets: unknown[] }).snippets,
    ).toHaveLength(1);

    const patchSnippetRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/search-snippets/${snippet.id}`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ snippet: "Updated snippet text." }),
      },
    );
    expect(patchSnippetRes.status).toBe(200);
    expect(
      ((await patchSnippetRes.json()) as { snippet: { snippet: string } })
        .snippet.snippet,
    ).toBe("Updated snippet text.");

    // #23 GET branding evidence (Cache-Control: no-store + download=1)
    const evidenceRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/evidence`,
      { headers: { cookie: viewerCookie } },
    );
    expect(evidenceRes.status).toBe(200);
    expect(evidenceRes.headers.get("cache-control")).toBe("no-store");
    const evidence = (await evidenceRes.json()) as {
      snapshotFingerprint: string;
      evidenceIndex: Array<{ ref: string; url: string; label: string }>;
    };
    expect(evidence.snapshotFingerprint).toBeTruthy();
    expect(evidence.evidenceIndex.length).toBeGreaterThan(0);

    const downloadEvidenceRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/evidence?download=1`,
      { headers: { cookie: viewerCookie } },
    );
    expect(downloadEvidenceRes.status).toBe(200);
    expect(downloadEvidenceRes.headers.get("content-disposition")).toContain(
      "attachment;",
    );

    const firstEvidence = must(evidence.evidenceIndex[0], "first evidence");

    // #20 POST branding draft + #19 GET drafts + #21 accept + #22 reject
    const createDraftRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/drafts`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          baseSnapshotFingerprint: evidence.snapshotFingerprint,
          sourceAgent: "analyst",
          proposedProfile: {
            toneOfVoice: "Direct, transparent, price-first.",
          },
          citations: [
            {
              field: "toneOfVoice",
              evidenceRef: firstEvidence.ref,
              label: firstEvidence.label,
              url: firstEvidence.url,
            },
          ],
        }),
      },
    );
    expect(createDraftRes.status).toBe(201);
    const { draft: draft1 } = (await createDraftRes.json()) as {
      draft: { id: string };
    };

    const createDraft2Res = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/drafts`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          baseSnapshotFingerprint: evidence.snapshotFingerprint,
          proposedProfile: {
            editorialNotes: "Second proposal to reject.",
          },
          citations: [
            {
              field: "editorialNotes",
              evidenceRef: firstEvidence.ref,
              label: firstEvidence.label,
              url: firstEvidence.url,
            },
          ],
        }),
      },
    );
    expect(createDraft2Res.status).toBe(201);
    const { draft: draft2 } = (await createDraft2Res.json()) as {
      draft: { id: string };
    };

    const listDraftsRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/drafts`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listDraftsRes.status).toBe(200);
    expect(
      ((await listDraftsRes.json()) as { drafts: unknown[] }).drafts,
    ).toHaveLength(2);

    // Viewer cannot accept/reject
    const viewerAccept = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/drafts/${draft1.id}/accept`,
      { method: "POST", headers: { cookie: viewerCookie } },
    );
    expect(viewerAccept.status).toBe(403);

    // #21 Accept draft1
    const acceptRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/drafts/${draft1.id}/accept`,
      { method: "POST", headers: { cookie: editorCookie } },
    );
    expect(acceptRes.status).toBe(200);
    const acceptBody = (await acceptRes.json()) as {
      draft: { status: string };
      profile: { toneOfVoice: string };
    };
    expect(acceptBody.draft.status).toBe("accepted");
    expect(acceptBody.profile.toneOfVoice).toBe(
      "Direct, transparent, price-first.",
    );

    // Double accept returns 409
    const doubleAcceptRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/drafts/${draft1.id}/accept`,
      { method: "POST", headers: { cookie: editorCookie } },
    );
    expect(doubleAcceptRes.status).toBe(409);

    // #22 Reject draft2
    const rejectRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/drafts/${draft2.id}/reject`,
      { method: "POST", headers: { cookie: editorCookie } },
    );
    expect(rejectRes.status).toBe(200);
    expect(
      ((await rejectRes.json()) as { draft: { status: string } }).draft.status,
    ).toBe("rejected");

    // #27 DELETE snippet
    const delSnippetRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/search-snippets/${snippet.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delSnippetRes.status).toBe(200);
    expect(await delSnippetRes.json()).toEqual({ deleted: true });
  });

  it("2. Campaigns (#28–34, #65) & treg/ad-details.ts: CRUD, group_from_ads, discover-activations, owner-only EU reach enrich & batch", async () => {
    // Seed Vault secret & protected internal cache key `media_res:test-lock`
    await saveConnectorSecret(
      db,
      workspaceId,
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: TEST_TREG_TOKEN,
      },
      vaultOptions,
    );
    const mediaResKey = "media_res:test-quota-hold";
    await db.insert(collectorCache).values({
      workspaceId,
      cacheKey: mediaResKey,
      capability: "media_reservation",
      provider: "internal",
      domain: "internal",
      payloadJson: { bytes: 1024 },
      fetchedAt: new Date(),
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    // Seed paid_ads observation for group_from_ads
    const runId = crypto.randomUUID();
    const now = new Date();
    await db.insert(runs).values({
      id: runId,
      projectId,
      status: "completed",
      layerScope: "layer2_treg",
      inputsSnapshotJson: { brands: [brandId] },
      startedAt: now,
      completedAt: now,
    });
    await db.insert(observations).values({
      id: crypto.randomUUID(),
      projectId,
      runId,
      brandId,
      capability: "paid_ads",
      provider: "treg_meta_ads",
      endpoint: "scrapecreators.v1-facebook-adlibrary-company-ads",
      schemaVersion: "1.0.0",
      status: "ok",
      typedValueJson: {
        mode: "advertiser_snapshot",
        channel: "meta",
        country: "FR",
        adsCount: 1,
        sampleAds: [
          {
            adArchiveId: "meta_ad_1001",
            headline: "80€ offerts BoursoBank",
            body: "Ouvrez votre compte gratuit aujourd'hui.",
            ctaText: "Ouvrir un compte",
            landingUrl: "https://www.boursobank.com/welcome",
            startDate: "2026-01-10",
            isActive: true,
            isEuDsaEligible: true,
            impressionRank: 1,
          },
        ],
      },
      fetchedAt: now,
    });

    // #29 POST action: group_from_ads -> 200 GroupAdsResult
    const groupRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ action: "group_from_ads" }),
      },
    );
    expect(groupRes.status).toBe(200);
    const groupBody = (await groupRes.json()) as {
      createdCount: number;
      campaigns: Array<{ id: string; channel: string }>;
    };
    expect(groupBody.createdCount).toBeGreaterThanOrEqual(1);
    const metaCampaignId = must(groupBody.campaigns[0], "meta campaign").id;

    // #29 POST manual create (Google/YouTube non-Meta campaign) -> 201 { campaign }
    const createCampRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Google Search Welcome Bonus",
          status: "active",
          channel: "google_youtube",
          theme: "everyday_banking",
          targetSegment: "mass_market",
          format: "video",
          country: "FR",
          startDate: "2026-01-01",
        }),
      },
    );
    expect(createCampRes.status).toBe(201);
    const { campaign: googleCamp } = (await createCampRes.json()) as {
      campaign: { id: string; channel: string };
    };
    expect(googleCamp.channel).toBe("google_youtube");

    // #28 GET brand campaigns
    const listBrandCampRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listBrandCampRes.status).toBe(200);
    expect(
      ((await listBrandCampRes.json()) as { campaigns: unknown[] }).campaigns
        .length,
    ).toBeGreaterThanOrEqual(2);

    // #65 GET cross-bank project campaigns with singular query filters
    const queryCampRes = await app.request(
      `/api/projects/${projectId}/campaigns?brandId=${brandId}&channel=google_youtube&theme=everyday_banking&targetSegment=mass_market&format=video&country=FR&status=active&minDaysLive=0&sortBy=recent`,
      { headers: { cookie: viewerCookie } },
    );
    expect(queryCampRes.status).toBe(200);
    const queryBody = (await queryCampRes.json()) as {
      projectId: string;
      totalCount: number;
      filters: Record<string, unknown>;
      portfolioSummary: Record<string, unknown>;
      campaigns: Array<{ campaign: { id: string } }>;
    };
    expect(queryBody.projectId).toBe(projectId);
    expect(queryBody.totalCount).toBe(1);
    expect(must(queryBody.campaigns[0], "filtered campaign").campaign.id).toBe(
      googleCamp.id,
    );
    expect(queryBody.portfolioSummary).toBeDefined();

    // Invalid filter returns 400
    const badFilterRes = await app.request(
      `/api/projects/${projectId}/campaigns?sortBy=not_a_sort`,
      { headers: { cookie: viewerCookie } },
    );
    expect(badFilterRes.status).toBe(400);

    // #30 PATCH campaign
    const patchCampRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/${googleCamp.id}`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ keyMessage: "Up to 150€ welcome offer" }),
      },
    );
    expect(patchCampRes.status).toBe(200);
    expect(
      ((await patchCampRes.json()) as { campaign: { keyMessage: string } })
        .campaign.keyMessage,
    ).toBe("Up to 150€ welcome offer");

    // #33 POST discover-activations -> 201 on create, 200 on update
    const discCreateRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/discover-activations`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Roland-Garros Sponsoring",
          channel: "sponsoring",
          confidenceScore: 85,
          sourceCitations: [
            {
              label: "Press release",
              url: "https://example.com/sponsoring?access_token=secret123",
            },
          ],
        }),
      },
    );
    expect(discCreateRes.status).toBe(201);
    const discCreateBody = (await discCreateRes.json()) as {
      created: Array<{ id: string }>;
      updated: unknown[];
      skippedLocked: unknown[];
    };
    expect(discCreateBody.created).toHaveLength(1);
    expect(JSON.stringify(discCreateBody)).not.toContain("secret123");

    const discUpdateRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/discover-activations`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          campaignId: must(discCreateBody.created[0], "activation").id,
          name: "Roland-Garros Sponsoring 2026",
          channel: "sponsoring",
          confidenceScore: 92,
          sourceCitations: [
            { label: "Updated press", url: "https://example.com/sponsoring-2" },
          ],
        }),
      },
    );
    expect(discUpdateRes.status).toBe(200);

    // #32 & #34 enrich-reach & enrich-reach-batch are OWNER-ONLY!
    const editorEnrichRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/${metaCampaignId}/enrich-reach`,
      { method: "POST", headers: { cookie: editorCookie } },
    );
    expect(editorEnrichRes.status).toBe(403);

    const editorBatchRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/enrich-reach-batch`,
      { method: "POST", headers: { cookie: editorCookie } },
    );
    expect(editorBatchRes.status).toBe(403);

    // Non-Meta single enrich returns 400
    const nonMetaEnrichRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/${googleCamp.id}/enrich-reach`,
      { method: "POST", headers: { cookie: ownerCookie } },
    );
    expect(nonMetaEnrichRes.status).toBe(400);

    // Owner Meta single enrich succeeds via mocked tregTransport ($0.00)
    const metaEnrichRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/${metaCampaignId}/enrich-reach`,
      { method: "POST", headers: { cookie: ownerCookie } },
    );
    expect(metaEnrichRes.status).toBe(200);
    const metaEnrichBody = (await metaEnrichRes.json()) as {
      enrichedCount: number;
      cachedCount: number;
      updatedEstimatedReach: boolean;
      campaign: { estimatedReach: string | null };
    };
    expect(metaEnrichBody.enrichedCount).toBe(1);
    expect(metaEnrichBody.cachedCount).toBe(0);
    expect(metaEnrichBody.updatedEstimatedReach).toBe(true);
    expect(tregTransportMock.callTreg).toHaveBeenCalledTimes(1);

    // Second enrich hits 24h workspace collector_cache (0 additional transport calls)
    const metaEnrichCachedRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/${metaCampaignId}/enrich-reach`,
      { method: "POST", headers: { cookie: ownerCookie } },
    );
    expect(metaEnrichCachedRes.status).toBe(200);
    expect(
      ((await metaEnrichCachedRes.json()) as { cachedCount: number })
        .cachedCount,
    ).toBe(1);
    expect(tregTransportMock.callTreg).toHaveBeenCalledTimes(1);

    // #34 Owner batch enrich skips non-Meta campaigns and returns costUsd: 0
    const batchRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/enrich-reach-batch`,
      {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({ limit: 5 }),
      },
    );
    expect(batchRes.status).toBe(200);
    const batchBody = (await batchRes.json()) as {
      endpoint: string;
      costUsd: number;
      skippedNonMetaCount: number;
      skippedAlreadyEnrichedCount: number;
      results: Array<{ status: string }>;
    };
    expect(batchBody.endpoint).toBe(TREG_AD_DETAILS_FREE_ENDPOINT);
    expect(batchBody.costUsd).toBe(0);
    expect(batchBody.skippedNonMetaCount).toBeGreaterThanOrEqual(2);
    expect(batchBody.skippedAlreadyEnrichedCount).toBe(1);
    expect(batchBody.results.some((r) => r.status === "skipped_non_meta")).toBe(
      true,
    );

    // Protected `media_res:*` cache entry is untouched
    const mediaResRows = await db
      .select()
      .from(collectorCache)
      .where(eq(collectorCache.cacheKey, mediaResKey));
    expect(mediaResRows).toHaveLength(1);

    // 503 on VaultUnavailableError when vault key is missing on uncached ad
    await db
      .delete(collectorCache)
      .where(
        eq(collectorCache.cacheKey, makeAdDetailsCacheKey("meta_ad_1001")),
      );
    vaultOptions.env = {};
    const vaultErrRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/${metaCampaignId}/enrich-reach`,
      { method: "POST", headers: { cookie: ownerCookie } },
    );
    expect(vaultErrRes.status).toBe(503);
    vaultOptions.env = { BENCHMARK_VAULT_KEY: TEST_VAULT_KEY_HEX };

    // #31 DELETE campaign
    const delCampRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns/${googleCamp.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delCampRes.status).toBe(200);
    expect(await delCampRes.json()).toEqual({ deleted: true });
  });

  it("3. Offers & Price Chart (#49–52, #72–74): offers CRUD + single, batch, seed, and delete price chart", async () => {
    // #50 POST offer
    const createOfferRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/offers`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          title: "Carte Ultim",
          category: "Checking & Card",
          priceSummary: "0€/mois",
          welcomeBonus: "Jusqu'à 150€",
        }),
      },
    );
    expect(createOfferRes.status).toBe(201);
    const { offer } = (await createOfferRes.json()) as {
      offer: { id: string; title: string };
    };

    // #49 GET offers
    const listOffersRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/offers`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listOffersRes.status).toBe(200);
    expect(
      ((await listOffersRes.json()) as { offers: unknown[] }).offers,
    ).toHaveLength(1);

    // #51 PATCH offer
    const patchOfferRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/offers/${offer.id}`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ priceSummary: "0€/mois (1 paiement/mois)" }),
      },
    );
    expect(patchOfferRes.status).toBe(200);
    expect(
      ((await patchOfferRes.json()) as { offer: { priceSummary: string } })
        .offer.priceSummary,
    ).toBe("0€/mois (1 paiement/mois)");

    // #52 DELETE offer
    const delOfferRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/offers/${offer.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delOfferRes.status).toBe(200);
    expect(await delOfferRes.json()).toEqual({ deleted: true });

    // #73 POST price-chart single ({ item })
    const singlePcRes = await app.request(
      `/api/projects/${projectId}/price-chart`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          item: {
            brandId,
            metricKey: "card_monthly_fee",
            metricLabel: "Frais mensuels carte",
            valueText: "0 €",
          },
        }),
      },
    );
    expect(singlePcRes.status).toBe(200);
    const { item: singleItem } = (await singlePcRes.json()) as {
      item: { id: string; metricKey: string };
    };

    // #73 POST price-chart batch ({ items })
    const batchPcRes = await app.request(
      `/api/projects/${projectId}/price-chart`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          items: [
            {
              brandId,
              metricKey: "fx_fee",
              metricLabel: "Frais paiement hors zone euro",
              valueText: "0 %",
            },
            {
              brandId: brand2Id,
              metricKey: "fx_fee",
              metricLabel: "Frais paiement hors zone euro",
              valueText: "0 % (semaine)",
            },
          ],
        }),
      },
    );
    expect(batchPcRes.status).toBe(200);
    expect(
      ((await batchPcRes.json()) as { items: unknown[] }).items,
    ).toHaveLength(2);

    // #72 GET price-chart
    const listPcRes = await app.request(
      `/api/projects/${projectId}/price-chart`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listPcRes.status).toBe(200);
    expect(
      ((await listPcRes.json()) as { items: unknown[] }).items,
    ).toHaveLength(3);

    // #74 DELETE price-chart by itemId, by metricKey, and 400 when missing both
    const badDelPc = await app.request(
      `/api/projects/${projectId}/price-chart`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(badDelPc.status).toBe(400);

    const delById = await app.request(
      `/api/projects/${projectId}/price-chart?itemId=${singleItem.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delById.status).toBe(200);
    expect(await delById.json()).toEqual({ deleted: true });

    const delByMetric = await app.request(
      `/api/projects/${projectId}/price-chart?metricKey=fx_fee`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delByMetric.status).toBe(200);
    expect(await delByMetric.json()).toEqual({ deleted: true });
  });

  it("4. Libraries (#44–48, #56–60): external-comms & security-incidents CRUD, Cache-Control: no-store, spoofed actor ignored", async () => {
    // #45 POST external-comms with spoofed header AND spoofed body.actor="agent"
    // Must ignore both and derive actor strictly from verified principal ("human").
    const createExtRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/external-comms`,
      {
        method: "POST",
        headers: {
          cookie: editorCookie,
          "content-type": "application/json",
          [SPOOFABLE_ACTOR_HEADER]: "agent",
        },
        body: JSON.stringify({
          title: "BoursoBank 7M Clients Press Release",
          category: "press",
          sentiment: "positive",
          status: "published",
          humanLocked: true,
          actor: "agent",
          createdBy: "agent",
        }),
      },
    );
    expect(createExtRes.status).toBe(201);
    const { item: extItem } = (await createExtRes.json()) as {
      item: { id: string; createdBy: string; humanLocked: boolean };
    };
    expect(extItem.createdBy).toBe("human");
    expect(extItem.humanLocked).toBe(true);

    // #44 GET list + #46 GET single (Cache-Control: no-store)
    const listExtRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/external-comms`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listExtRes.status).toBe(200);
    expect(listExtRes.headers.get("cache-control")).toBe("no-store");
    expect(
      ((await listExtRes.json()) as { items: unknown[] }).items,
    ).toHaveLength(1);

    const getExtRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/external-comms/${extItem.id}`,
      { headers: { cookie: viewerCookie } },
    );
    expect(getExtRes.status).toBe(200);
    expect(getExtRes.headers.get("cache-control")).toBe("no-store");

    // #47 PATCH human-locked item as human even with spoofed x-benchmark-actor: agent -> succeeds (200)
    const patchExtRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/external-comms/${extItem.id}`,
      {
        method: "PATCH",
        headers: {
          cookie: editorCookie,
          "content-type": "application/json",
          [SPOOFABLE_ACTOR_HEADER]: "agent",
        },
        body: JSON.stringify({
          summary: "Confirmed human edit on locked item.",
          actor: "agent",
        }),
      },
    );
    expect(patchExtRes.status).toBe(200);

    // Agent trying to edit that human-locked external_comms item via /api/agent/.../drafts gets 409 HUMAN_LOCKED
    const agentLockedExtRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "external_comms",
          itemId: extItem.id,
          payload: { summary: "Agent overwrite attempt" },
          citations: [{ label: "Source", url: "https://example.com/news" }],
        }),
      },
    );
    expect(agentLockedExtRes.status).toBe(409);
    expect(((await agentLockedExtRes.json()) as { code: string }).code).toBe(
      "HUMAN_LOCKED",
    );

    // #48 DELETE external-comms
    const delExtRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/external-comms/${extItem.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delExtRes.status).toBe(200);
    expect(await delExtRes.json()).toEqual({ deleted: true });

    // #56–60 security-incidents CRUD
    const createSecRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/security-incidents`,
      {
        method: "POST",
        headers: {
          cookie: editorCookie,
          "content-type": "application/json",
          [SPOOFABLE_ACTOR_HEADER]: "agent",
        },
        body: JSON.stringify({
          title: "Brief App Outage",
          category: "outage",
          severity: "medium",
          humanLocked: true,
        }),
      },
    );
    expect(createSecRes.status).toBe(201);
    const { item: secItem } = (await createSecRes.json()) as {
      item: { id: string; createdBy: string };
    };
    expect(secItem.createdBy).toBe("human");

    const listSecRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/security-incidents`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listSecRes.status).toBe(200);
    expect(listSecRes.headers.get("cache-control")).toBe("no-store");

    const getSecRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/security-incidents/${secItem.id}`,
      { headers: { cookie: viewerCookie } },
    );
    expect(getSecRes.status).toBe(200);
    expect(getSecRes.headers.get("cache-control")).toBe("no-store");

    const patchSecRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/security-incidents/${secItem.id}`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ severity: "low" }),
      },
    );
    expect(patchSecRes.status).toBe(200);

    const delSecRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/security-incidents/${secItem.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delSecRes.status).toBe(200);
    expect(await delSecRes.json()).toEqual({ deleted: true });
  });

  it("5. Feed & Flows (#70–71): Cache-Control: no-store, filtering, UX flows from captures", async () => {
    await db.insert(manualCaptures).values({
      id: crypto.randomUUID(),
      projectId,
      brandId,
      section: "onboarding",
      slotKey: "onboarding_step_1",
      title: "Step 1 Email Entry",
      notes: "Clean 1-field step",
      fileName: "step1.png",
      mimeType: "image/png",
      sizeBytes: 512,
      contentSha256: "a".repeat(64),
      storedRelPath: `${workspaceId}/${projectId}/${brandId}/step1.png`,
      flowId: "flow-onboarding-1",
      flowName: "Account Opening",
      flowCategory: "onboarding",
      stepOrder: 1,
      stepCaption: "Email entry screen",
      createdAt: new Date(),
    });

    // #70 GET feed
    const feedRes = await app.request(`/api/projects/${projectId}/feed`, {
      headers: { cookie: viewerCookie },
    });
    expect(feedRes.status).toBe(200);
    expect(feedRes.headers.get("cache-control")).toBe("no-store");
    const feedBody = (await feedRes.json()) as {
      projectId: string;
      events: unknown[];
      categoryCounts: Record<string, number>;
    };
    expect(feedBody.projectId).toBe(projectId);
    expect(Array.isArray(feedBody.events)).toBe(true);

    // Invalid feed category -> 400
    const badFeedRes = await app.request(
      `/api/projects/${projectId}/feed?category=nonexistent`,
      { headers: { cookie: viewerCookie } },
    );
    expect(badFeedRes.status).toBe(400);

    // #71 GET flows
    const flowsRes = await app.request(`/api/projects/${projectId}/flows`, {
      headers: { cookie: viewerCookie },
    });
    expect(flowsRes.status).toBe(200);
    expect(flowsRes.headers.get("cache-control")).toBe("no-store");
    const flowsBody = (await flowsRes.json()) as {
      flows: Array<{ flowId: string; steps: unknown[] }>;
    };
    expect(flowsBody.flows).toHaveLength(1);
    expect(must(flowsBody.flows[0], "flow").flowId).toBe("flow-onboarding-1");
  });

  it("6. Swipe Boards (#76–85): board & item CRUD + duplicate pin returns 200 { deduplicated: true } (NOT 409)", async () => {
    // #77 POST board
    const createBoardRes = await app.request(
      `/api/projects/${projectId}/swipe-boards`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Best Onboarding Hooks",
          description: "Top creative examples",
        }),
      },
    );
    expect(createBoardRes.status).toBe(201);
    const { board } = (await createBoardRes.json()) as {
      board: { id: string; name: string };
    };

    // #76 GET list boards & #78 GET single board
    const listBoardsRes = await app.request(
      `/api/projects/${projectId}/swipe-boards`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listBoardsRes.status).toBe(200);
    expect(listBoardsRes.headers.get("cache-control")).toBe("no-store");

    const getBoardRes = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}`,
      { headers: { cookie: viewerCookie } },
    );
    expect(getBoardRes.status).toBe(200);
    expect(getBoardRes.headers.get("cache-control")).toBe("no-store");

    // #79 PATCH board
    const patchBoardRes = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "Best Acquisition Hooks" }),
      },
    );
    expect(patchBoardRes.status).toBe(200);
    expect(
      ((await patchBoardRes.json()) as { board: { name: string } }).board.name,
    ).toBe("Best Acquisition Hooks");

    // Seed a real campaign to pin so scoped reference validation passes
    const campForPinRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/campaigns`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Zero Fee Card Campaign",
          status: "active",
          channel: "meta",
        }),
      },
    );
    expect(campForPinRes.status).toBe(201);
    const { campaign: pinCamp } = (await campForPinRes.json()) as {
      campaign: { id: string };
    };

    // #82 POST pin item -> 201 { item, deduplicated: false }
    const pinPayload = {
      brandId,
      itemType: "campaign",
      refId: pinCamp.id,
      title: "Zero Fee Card Ad",
      tags: ["welcome", "card"],
    };
    const pin1Res = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}/items`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify(pinPayload),
      },
    );
    expect(pin1Res.status).toBe(201);
    const pin1Body = (await pin1Res.json()) as {
      item: { id: string };
      deduplicated: boolean;
    };
    expect(pin1Body.deduplicated).toBe(false);

    // #82 Duplicate pin -> MUST return 200 { item, deduplicated: true } (NOT 409!)
    const pin2Res = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}/items`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify(pinPayload),
      },
    );
    expect(pin2Res.status).toBe(200);
    const pin2Body = (await pin2Res.json()) as {
      item: { id: string };
      deduplicated: boolean;
    };
    expect(pin2Body.deduplicated).toBe(true);
    expect(pin2Body.item.id).toBe(pin1Body.item.id);

    // #81 GET items, #83 GET item, #84 PATCH item, #85 DELETE item, #80 DELETE board
    const listItemsRes = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}/items`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listItemsRes.status).toBe(200);
    expect(listItemsRes.headers.get("cache-control")).toBe("no-store");

    const getItemRes = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}/items/${pin1Body.item.id}`,
      { headers: { cookie: viewerCookie } },
    );
    expect(getItemRes.status).toBe(200);
    expect(getItemRes.headers.get("cache-control")).toBe("no-store");

    const patchItemRes = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}/items/${pin1Body.item.id}`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ notes: "Strong CTA contrast" }),
      },
    );
    expect(patchItemRes.status).toBe(200);
    expect(
      ((await patchItemRes.json()) as { item: { notes: string } }).item.notes,
    ).toBe("Strong CTA contrast");

    const delItemRes = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}/items/${pin1Body.item.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delItemRes.status).toBe(200);
    expect(await delItemRes.json()).toEqual({ deleted: true });

    const delBoardRes = await app.request(
      `/api/projects/${projectId}/swipe-boards/${board.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delBoardRes.status).toBe(200);
    expect(await delBoardRes.json()).toEqual({ deleted: true });
  });

  it("7. Tarifs, Watch PDF & Client Pool (#41–43, #61–64, #86–92): schedules, monetization, sync-datagouv, watch-pdf 201 vs 200, client-pool", async () => {
    // #87 POST tarif schedule
    const createSchedRes = await app.request(
      `/api/projects/${projectId}/tarifs`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          brandId,
          bankName: "BoursoBank",
          offerName: "Ultim",
          monthlySubscriptionEur: 0,
          annualAccountFeeEur: 0,
          annualCardFeeEur: 0,
          inactivityFeeMonthEur: 9,
          freeEurAtmUnlimited: true,
          fxPaymentPct: 0,
          fxWithdrawalPct: 1.69,
          sourceType: "manual",
          humanLocked: false,
        }),
      },
    );
    expect(createSchedRes.status).toBe(201);
    const { schedule } = (await createSchedRes.json()) as {
      schedule: { id: string; offerName: string };
    };

    // #86 GET tarifs with sourceType filter
    const listTarifsRes = await app.request(
      `/api/projects/${projectId}/tarifs?brandId=${brandId}&sourceType=manual`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listTarifsRes.status).toBe(200);
    expect(listTarifsRes.headers.get("cache-control")).toBe("no-store");
    expect(
      ((await listTarifsRes.json()) as { schedules: unknown[] }).schedules,
    ).toHaveLength(1);

    // #88 GET schedule detail + snapshots
    const getSchedRes = await app.request(
      `/api/projects/${projectId}/tarifs/${schedule.id}`,
      { headers: { cookie: viewerCookie } },
    );
    expect(getSchedRes.status).toBe(200);
    expect(getSchedRes.headers.get("cache-control")).toBe("no-store");
    const getSchedBody = (await getSchedRes.json()) as {
      schedule: { id: string };
      snapshots: unknown[];
    };
    expect(getSchedBody.schedule.id).toBe(schedule.id);
    expect(Array.isArray(getSchedBody.snapshots)).toBe(true);

    // #89 PATCH schedule
    const patchSchedRes = await app.request(
      `/api/projects/${projectId}/tarifs/${schedule.id}`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          frontDoorHook: "0€/mois carte internationale",
          inactivityFeeMonthEur: 10,
        }),
      },
    );
    expect(patchSchedRes.status).toBe(200);

    // #91 GET monetization report
    const monRes = await app.request(
      `/api/projects/${projectId}/tarifs/monetization`,
      { headers: { cookie: viewerCookie } },
    );
    expect(monRes.status).toBe(200);
    expect(monRes.headers.get("cache-control")).toBe("no-store");
    const monBody = (await monRes.json()) as { projectId: string };
    expect(monBody.projectId).toBe(projectId);

    // #92 POST sync-datagouv with mocked CSV ($0.00)
    const sampleCsv = [
      "Etablissement;Tenue de compte;Cotisation carte de paiement internationale à débit immédiat;Commission d'intervention;Frais de retrait d'espèces en zone euro",
      "BNP Paribas;30,00;48,00;8,00;1,00",
      "Société Générale;24,00;45,00;8,00;1,00",
      "Crédit Agricole;24,00;44,00;8,00;1,00",
      "LCL;24,00;45,00;8,00;1,00",
      "BoursoBank;0,00;0,00;0,00;0,00",
    ].join("\n");
    safeFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { "content-type": "text/csv; charset=utf-8" },
      contentType: "text/csv; charset=utf-8",
      text: sampleCsv,
      byteLength: Buffer.byteLength(sampleCsv),
      isBinary: false,
      truncated: false,
    });
    const syncRes = await app.request(
      `/api/projects/${projectId}/tarifs/sync-datagouv`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ force: true }),
      },
    );
    expect(syncRes.status).toBe(200);
    const syncBody = (await syncRes.json()) as {
      createdCount: number;
      benchmarkSchedulesUpserted: number;
    };
    expect(syncBody.createdCount).toBeGreaterThanOrEqual(4);
    expect(syncBody.benchmarkSchedulesUpserted).toBeGreaterThanOrEqual(4);

    // #61–64 watch-pdf: 201 on initial, 200 on unchanged/changed, DELETE via query/body/path
    const pdfV1 = Buffer.from("%PDF-1.4\nBoursoBank Tarifs 2026 v1\n%%EOF");
    const pdfV2 = Buffer.from("%PDF-1.4\nBoursoBank Tarifs 2026 v2\n%%EOF");

    safeFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { "content-type": "application/pdf", etag: '"v1"' },
      contentType: "application/pdf",
      text: "",
      buffer: pdfV1,
      byteLength: pdfV1.length,
      isBinary: true,
      truncated: false,
    });
    const watchInitRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/tarifs/watch-pdf`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          pdfUrl: "https://www.boursobank.com/tarifs.pdf",
          label: "Brochure 2026",
        }),
      },
    );
    expect(watchInitRes.status).toBe(201);
    const watchInitBody = (await watchInitRes.json()) as {
      outcome: string;
      watch: { id: string };
    };
    expect(watchInitBody.outcome).toBe("initial");

    // Unchanged check (304 Not Modified) -> 200
    safeFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 304,
      headers: { etag: '"v1"' },
      contentType: null,
      text: "",
      byteLength: 0,
      isBinary: false,
      truncated: false,
    });
    const watchUnchangedRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/tarifs/watch-pdf`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ watchId: watchInitBody.watch.id }),
      },
    );
    expect(watchUnchangedRes.status).toBe(200);
    expect(
      ((await watchUnchangedRes.json()) as { outcome: string }).outcome,
    ).toBe("unchanged");

    // Changed PDF -> 200
    safeFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { "content-type": "application/pdf", etag: '"v2"' },
      contentType: "application/pdf",
      text: "",
      buffer: pdfV2,
      byteLength: pdfV2.length,
      isBinary: true,
      truncated: false,
    });
    const watchChangedRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/tarifs/watch-pdf`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ watchId: watchInitBody.watch.id }),
      },
    );
    expect(watchChangedRes.status).toBe(200);
    expect(
      ((await watchChangedRes.json()) as { outcome: string }).outcome,
    ).toBe("changed");

    // #61 GET watch-pdf list
    const listWatchRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/tarifs/watch-pdf`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listWatchRes.status).toBe(200);
    expect(listWatchRes.headers.get("cache-control")).toBe("no-store");
    expect(
      ((await listWatchRes.json()) as { watches: unknown[] }).watches,
    ).toHaveLength(1);

    // #63 DELETE watch-pdf via JSON body + create second watch to test #64 DELETE /:watchId
    const delWatchBodyRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/tarifs/watch-pdf`,
      {
        method: "DELETE",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ watchId: watchInitBody.watch.id }),
      },
    );
    expect(delWatchBodyRes.status).toBe(200);
    expect(await delWatchBodyRes.json()).toEqual({
      deleted: true,
      watchId: watchInitBody.watch.id,
    });

    safeFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { "content-type": "application/pdf" },
      contentType: "application/pdf",
      text: "",
      buffer: pdfV1,
      byteLength: pdfV1.length,
      isBinary: true,
      truncated: false,
    });
    const watch2Res = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/tarifs/watch-pdf`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          pdfUrl: "https://www.boursobank.com/tarifs-2.pdf",
        }),
      },
    );
    expect(watch2Res.status).toBe(201);
    const watch2Id = ((await watch2Res.json()) as { watch: { id: string } })
      .watch.id;

    const delWatchPathRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/tarifs/watch-pdf/${watch2Id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delWatchPathRes.status).toBe(200);
    expect(await delWatchPathRes.json()).toEqual({
      deleted: true,
      watchId: watch2Id,
    });

    // #41–43 client-pool GET, PATCH, POST recompute
    const getPoolRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/client-pool`,
      { headers: { cookie: viewerCookie } },
    );
    expect(getPoolRes.status).toBe(200);
    expect(getPoolRes.headers.get("cache-control")).toBe("no-store");

    const recomputeRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/client-pool/recompute`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          sireneRegionalOverride: {
            hqCity: "Boulogne-Billancourt",
            hqPostalCode: "92100",
          },
        }),
      },
    );
    expect(recomputeRes.status).toBe(200);
    expect(((await recomputeRes.json()) as { skipped: boolean }).skipped).toBe(
      false,
    );

    const patchPoolRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}/client-pool`,
      {
        method: "PATCH",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          confidence: "high",
          humanLocked: false,
        }),
      },
    );
    expect(patchPoolRes.status).toBe(200);
    expect(
      ((await patchPoolRes.json()) as { estimate: { confidence: string } })
        .estimate.confidence,
    ).toBe("high");

    // #90 DELETE schedule
    const delSchedRes = await app.request(
      `/api/projects/${projectId}/tarifs/${schedule.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(delSchedRes.status).toBe(200);
    expect(await delSchedRes.json()).toEqual({
      deleted: true,
      scheduleId: schedule.id,
    });
  });

  it("8. Agent Hub (#1–3 + NEW library route): all 7 draft targets, agent:draft vs agent:write_unlocked_tarif, brand_activation zero-media-cache", async () => {
    // #1 GET /api/agent/projects
    const projectsRes = await app.request("/api/agent/projects", {
      headers: { authorization: `Bearer ${patReadToken}` },
    });
    expect(projectsRes.status).toBe(200);
    expect(projectsRes.headers.get("cache-control")).toBe("no-store");
    const projectsBody = (await projectsRes.json()) as {
      projects: Array<{ id: string }>;
    };
    expect(projectsBody.projects).toHaveLength(1);
    expect(must(projectsBody.projects[0], "agent project").id).toBe(projectId);

    // #2 GET /api/agent/projects/:id/brands/:brandId/context
    const ctxRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/context`,
      { headers: { authorization: `Bearer ${patReadToken}` } },
    );
    expect(ctxRes.status).toBe(200);
    expect(ctxRes.headers.get("cache-control")).toBe("no-store");
    const ctxBody = (await ctxRes.json()) as {
      branding: {
        snapshotFingerprint: string;
        evidenceIndex: Array<{ ref: string; url: string; label: string }>;
      };
    };

    // #3 Target 1: external_comms (create 201, update 200)
    const extDraftRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "external_comms",
          payload: {
            title: "Agent External Comm Draft",
            category: "press",
            sentiment: "positive",
            summary: "New milestone announcement.",
          },
          citations: [{ label: "PR", url: "https://example.com/pr-1" }],
        }),
      },
    );
    expect(extDraftRes.status).toBe(201);
    const extDraftBody = (await extDraftRes.json()) as {
      action: string;
      draft: { id: string };
    };
    expect(extDraftBody.action).toBe("created");

    const extUpdateRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "external_comms",
          itemId: extDraftBody.draft.id,
          payload: { summary: "Updated summary." },
          citations: [{ label: "PR 2", url: "https://example.com/pr-2" }],
        }),
      },
    );
    expect(extUpdateRes.status).toBe(200);
    expect(((await extUpdateRes.json()) as { action: string }).action).toBe(
      "updated",
    );

    // #3 Target 2: security_incidents (create 201)
    const secDraftRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "security_incidents",
          payload: {
            title: "Agent Incident Draft",
            category: "data_breach",
            severity: "high",
            summary: "SMS phishing campaign targeting clients.",
          },
          citations: [{ label: "CERT", url: "https://example.com/cert-1" }],
        }),
      },
    );
    expect(secDraftRes.status).toBe(201);

    // NEW: GET /api/agent/projects/:id/brands/:brandId/libraries/:library
    const agentLibExtRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/libraries/external_comms?status=draft&category=press&sentiment=positive`,
      { headers: { authorization: `Bearer ${patReadToken}` } },
    );
    expect(agentLibExtRes.status).toBe(200);
    expect(agentLibExtRes.headers.get("cache-control")).toBe("no-store");
    const agentLibExtBody = (await agentLibExtRes.json()) as {
      library: string;
      items: Array<{ id: string }>;
    };
    expect(agentLibExtBody.library).toBe("external_comms");
    expect(agentLibExtBody.items).toHaveLength(1);

    const agentLibSecRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/libraries/security_incidents?severity=high`,
      { headers: { authorization: `Bearer ${patReadToken}` } },
    );
    expect(agentLibSecRes.status).toBe(200);
    expect(agentLibSecRes.headers.get("cache-control")).toBe("no-store");
    expect(
      ((await agentLibSecRes.json()) as { items: unknown[] }).items,
    ).toHaveLength(1);

    // Invalid library -> 400
    const badLibRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/libraries/invalid_lib`,
      { headers: { authorization: `Bearer ${patReadToken}` } },
    );
    expect(badLibRes.status).toBe(400);

    // #3 Target 3: offer (create 201, update 200)
    const offerDraftRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "offer",
          payload: { title: "Metal Card Draft", priceSummary: "9.90€/mois" },
          citations: [{ label: "Offer", url: "https://example.com/metal" }],
        }),
      },
    );
    expect(offerDraftRes.status).toBe(201);
    const offerId = ((await offerDraftRes.json()) as { draft: { id: string } })
      .draft.id;

    const offerUpdateRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "offer",
          offerId,
          payload: { priceSummary: "9.90€/mois tout inclus" },
          citations: [{ label: "Offer", url: "https://example.com/metal-2" }],
        }),
      },
    );
    expect(offerUpdateRes.status).toBe(200);

    // #3 Target 4: branding (seed snippet first so evidenceIndex is non-empty)
    await app.request(
      `/api/projects/${projectId}/brands/${brandId}/branding/search-snippets`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          engine: "Google",
          query: "boursobank",
          url: "https://example.com/snippet",
          snippet: "Digital bank positioning.",
        }),
      },
    );
    const ctxAfterSnippet = (await (
      await app.request(
        `/api/agent/projects/${projectId}/brands/${brandId}/context`,
        { headers: { authorization: `Bearer ${patReadToken}` } },
      )
    ).json()) as typeof ctxBody;
    const ev = must(ctxAfterSnippet.branding.evidenceIndex[0], "evidence item");
    const brandingDraftRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "branding",
          payload: {
            baseSnapshotFingerprint:
              ctxAfterSnippet.branding.snapshotFingerprint,
            proposedProfile: {
              targetAudience: "Digital-first French retail clients.",
            },
          },
          citations: [
            {
              field: "targetAudience",
              evidenceRef: ev.ref,
              label: ev.label,
              url: ev.url,
            },
          ],
        }),
      },
    );
    expect(brandingDraftRes.status).toBe(201);

    // #3 Target 5: brand_activation — MUST make ZERO mediaCache calls!
    vi.clearAllMocks();
    const actDraftRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "brand_activation",
          payload: {
            name: "Metro OOH Campaign",
            channel: "ooh_print",
            confidenceScore: 80,
            imageUrls: ["https://cdn.example.com/ooh-poster.jpg"],
            videoUrl: "https://cdn.example.com/ooh-spot.mp4",
          },
          citations: [{ label: "OOH", url: "https://example.com/ooh" }],
        }),
      },
    );
    expect(actDraftRes.status).toBe(201);
    expect(mediaCacheSpy.cacheCampaignAdsMedia).not.toHaveBeenCalled();
    expect(mediaCacheSpy.lookupCachedMediaByUrls).not.toHaveBeenCalled();

    // #3 Target 6: tarif — 403 under plain `agent:draft`, 201 under `agent:write_unlocked_tarif`
    const tarifPayload = {
      target: "tarif",
      payload: {
        offerName: "Agent Tarif Entry",
        monthlySubscriptionEur: 0,
        annualCardFeeEur: 0,
      },
      citations: [{ label: "PDF", url: "https://example.com/tarifs.pdf" }],
    };
    const tarifForbiddenRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(tarifPayload),
      },
    );
    expect(tarifForbiddenRes.status).toBe(403);
    expect(((await tarifForbiddenRes.json()) as { code: string }).code).toBe(
      "FORBIDDEN_SCOPE",
    );

    const tarifAllowedRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patTarifToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(tarifPayload),
      },
    );
    expect(tarifAllowedRes.status).toBe(201);

    // #3 Target 7: client_pool — 403 under plain `agent:draft`, 201 under `agent:write_unlocked_tarif`
    const poolPayload = {
      target: "client_pool",
      payload: {
        confidence: "medium",
        personaMix: {
          everyday_digital_pct: 55,
          frequent_traveler_pct: 20,
          investor_affluent_pct: 15,
          occasional_edge_pct: 10,
        },
      },
      citations: [{ label: "Report", url: "https://example.com/report" }],
    };
    const poolForbiddenRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(poolPayload),
      },
    );
    expect(poolForbiddenRes.status).toBe(403);

    const poolAllowedRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patTarifToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(poolPayload),
      },
    );
    expect(poolAllowedRes.status).toBe(201);
  });

  it("9. RBAC across all 6 roles/scopes, cross-workspace isolation & expanded sanitizeAgentOutput() leakage checks", async () => {
    // Viewer blocked from human writes (403) and agent drafts (403)
    const viewerWriteRes = await app.request(
      `/api/projects/${projectId}/swipe-boards`,
      {
        method: "POST",
        headers: { cookie: viewerCookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "Viewer Board" }),
      },
    );
    expect(viewerWriteRes.status).toBe(403);

    const viewerDraftRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: { cookie: viewerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          target: "external_comms",
          payload: { title: "Viewer draft" },
          citations: [{ label: "S", url: "https://example.com/s" }],
        }),
      },
    );
    expect(viewerDraftRes.status).toBe(403);

    // PAT blocked from ALL human routes (403 PAT_ROUTE_FORBIDDEN)
    for (const token of [patReadToken, patDraftToken, patTarifToken]) {
      const humanRouteRes = await app.request(
        `/api/projects/${projectId}/tarifs`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      expect(humanRouteRes.status).toBe(403);
      expect(((await humanRouteRes.json()) as { code: string }).code).toBe(
        "PAT_ROUTE_FORBIDDEN",
      );
    }

    // agent:read PAT blocked from POST /api/agent/.../drafts (403)
    const readPatDraftRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patReadToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "external_comms",
          payload: { title: "Read pat draft" },
          citations: [{ label: "S", url: "https://example.com/s" }],
        }),
      },
    );
    expect(readPatDraftRes.status).toBe(403);

    // agent:write_unlocked_tarif PAT blocked from non-tarif drafts (403)
    const tarifPatExtRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patTarifToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "external_comms",
          payload: { title: "Tarif pat ext draft" },
          citations: [{ label: "S", url: "https://example.com/s" }],
        }),
      },
    );
    expect(tarifPatExtRes.status).toBe(403);

    // Cross-workspace isolation: seed Workspace B
    const seededB = await seedOwner(db, {
      workspaceId: "beta-workspace",
      workspaceSlug: "beta-workspace",
      email: "owner-b@perca.test",
      password: "OwnerBPassword123!",
      name: "Workspace B Owner",
      workspaceName: "Beta Workspace",
    });
    const ownerBCookie = await signIn(
      app,
      "owner-b@perca.test",
      "OwnerBPassword123!",
    );
    const projectB = await createProject(db, seededB.workspace.id, {
      name: "Beta Confidential Project",
      country: "FR",
      brands: [{ name: "SecretBank", domain: "secretbank.fr" }],
    });
    const brandBId = must(projectB.brands[0], "brand B").id;

    // Workspace A owner gets 404 on Workspace B routes
    for (const path of [
      `/api/projects/${projectB.id}/brands/${brandBId}/profile`,
      `/api/projects/${projectB.id}/campaigns`,
      `/api/projects/${projectB.id}/brands/${brandBId}/offers`,
      `/api/projects/${projectB.id}/price-chart`,
      `/api/projects/${projectB.id}/brands/${brandBId}/external-comms`,
      `/api/projects/${projectB.id}/feed`,
      `/api/projects/${projectB.id}/flows`,
      `/api/projects/${projectB.id}/swipe-boards`,
      `/api/projects/${projectB.id}/tarifs`,
      `/api/projects/${projectB.id}/brands/${brandBId}/client-pool`,
      `/api/agent/projects/${projectB.id}/brands/${brandBId}/context`,
      `/api/agent/projects/${projectB.id}/brands/${brandBId}/libraries/external_comms`,
    ]) {
      const res = await app.request(path, { headers: { cookie: ownerCookie } });
      expect(res.status, `Expected 404 on cross-workspace path ${path}`).toBe(
        404,
      );
    }

    // Workspace B owner cannot forge X-Workspace-Id header for Workspace A
    const forgedWsRes = await app.request(`/api/projects/${projectId}/tarifs`, {
      headers: {
        cookie: ownerBCookie,
        [WORKSPACE_ID_HEADER]: workspaceId,
      },
    });
    expect(forgedWsRes.status).toBe(403);

    // Expanded sanitizeAgentOutput() leakage checks across HTTP responses & errors
    const leakedPat = "prc_pat_AbCdEfGhIjKlMnOpQrStUvWxYz012345";
    const leakedDbUrl =
      "postgresql://perca_user:UltraSecretPass99@db.prod:5432/perca";
    const leakedSignedUrl =
      "https://r2.example.com/bucket/file.mp4?X-Amz-Signature=deadbeef123456&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE&X-Amz-Security-Token=tok999";

    await app.request(
      `/api/projects/${projectId}/brands/${brandId}/external-comms`,
      {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          title: `Leak test ${leakedPat}`,
          summary: `DATABASE_URL=${leakedDbUrl} asset=${leakedSignedUrl}`,
          status: "published",
        }),
      },
    );

    // Agent library endpoint must scrub all secret patterns
    const sanitizedLibRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/libraries/external_comms`,
      { headers: { authorization: `Bearer ${patReadToken}` } },
    );
    expect(sanitizedLibRes.status).toBe(200);
    const sanitizedLibText = await sanitizedLibRes.text();
    expect(sanitizedLibText).not.toContain(leakedPat);
    expect(sanitizedLibText).not.toContain("UltraSecretPass99");
    expect(sanitizedLibText).not.toContain("deadbeef123456");
    expect(sanitizedLibText).not.toContain("AKIAIOSFODNN7EXAMPLE");

    // Agent error response must also sanitize secrets & local paths
    const sanitizedErrRes = await app.request(
      `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          target: "external_comms",
          payload: {
            title: "Bad URL test",
            sourceUrl: `javascript:alert('${leakedPat}')`,
          },
          citations: [
            {
              label: `Ref ${leakedPat}`,
              url: "https://example.com/ok",
            },
          ],
        }),
      },
    );
    expect(sanitizedErrRes.status).toBe(400);
    const sanitizedErrText = await sanitizedErrRes.text();
    expect(sanitizedErrText).not.toContain(leakedPat);

    // Direct expanded sanitizer check on vault/storage snake_case & camelCase keys
    const sanitizedStruct = sanitizeAgentOutput({
      localRelPath: "ws/proj/brand/capture.png",
      local_rel_path: "ws/proj/brand/video.mp4",
      stored_rel_path: "ws/proj/brand/raw.bin",
      wrappedDekB64: "d3JhcHBlZF9kZWs=",
      wrapped_dek_b64: "d3JhcHBlZF9kZWs=",
      ciphertext_b64: "Y2lwaGVydGV4dA==",
      iv_b64: "aXZiNjQ=",
      auth_tag_b64: "YXV0aHRhZw==",
      key_hash_sha256: "f".repeat(64),
      signedUrl: leakedSignedUrl,
      signed_url: leakedSignedUrl,
      note: `${leakedPat} ${leakedDbUrl}`,
    });
    expect(sanitizedStruct.localRelPath).toBe("[REDACTED]");
    expect(sanitizedStruct.local_rel_path).toBe("[REDACTED]");
    expect(sanitizedStruct.stored_rel_path).toBe("[REDACTED]");
    expect(sanitizedStruct.wrappedDekB64).toBe("[REDACTED]");
    expect(sanitizedStruct.wrapped_dek_b64).toBe("[REDACTED]");
    expect(sanitizedStruct.ciphertext_b64).toBe("[REDACTED]");
    expect(sanitizedStruct.iv_b64).toBe("[REDACTED]");
    expect(sanitizedStruct.auth_tag_b64).toBe("[REDACTED]");
    expect(sanitizedStruct.key_hash_sha256).toBe("[REDACTED]");
    expect(sanitizedStruct.signedUrl).toBe("[REDACTED]");
    expect(sanitizedStruct.signed_url).toBe("[REDACTED]");
    expect(sanitizedStruct.note).not.toContain(leakedPat);
    expect(sanitizedStruct.note).not.toContain("UltraSecretPass99");
  });
});
