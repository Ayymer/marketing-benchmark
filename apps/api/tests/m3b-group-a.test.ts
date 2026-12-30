import {
  createInMemoryStorageProvider,
  createProject,
  createRun,
  MAX_CAPTURE_BYTES,
  type SafeFetchPort,
  type StorageProvider,
  type UrlValidatorPort,
  upsertObservation,
} from "@perca/core";
import { type AppDb, createAppDb, PERCA_MIGRATIONS_DIR } from "@perca/core/db";
import { paidOperationAttempts, paidOperations } from "@perca/core/db/schema";
import { SsrfBlockedError } from "@perca/core/net";
import {
  ensurePaidExecutionQueue,
  executePaidRunJob,
  type PaidBossProducer,
  TREG_PAID_QUEUE_NAME,
  type TregPaidJobPayload,
  type TregPaidTransportRequest,
  type TregPaidTransportResponse,
  type TregPriceFetcher,
} from "@perca/core/paid";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { TREG_SECRET_KEY, upsertConnectorSecret } from "@perca/core/vault";
import { eq } from "drizzle-orm";
import type PgBoss from "pg-boss";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApp } from "../src/app.js";
import { seedOwner } from "../src/cli/seed-owner.js";
import {
  createGroupARouter,
  type GroupARouteDeps,
  MAX_CAPTURE_MULTIPART_ENVELOPE_BYTES,
} from "../src/routes/group-a.js";

const TEST_KEK_HEX = "cc".repeat(32);
const VAULT_OPTS = { env: { PERCA_VAULT_KEY: TEST_KEK_HEX } };
const UNAVAILABLE_VAULT_OPTS = { env: {} };
const TEST_TREG_TOKEN = "treg_live_m3b_group_a_secret_9876";

// Minimal valid 1x1 PNG binary
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

const FIXED_PRICE_FETCHER: TregPriceFetcher = async (endpoint) => ({
  endpoint,
  unitPriceUsd: 0.01,
  unitPriceMicro: 10_000,
  pricingModel: "fixed_per_call",
  sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
  verifiedAt: "2026-12-30T12:00:00.000Z",
});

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
  const cookie = extractCookieHeader(res);
  expect(cookie).toContain("better-auth.session_token=");
  return cookie;
}

async function createInvitedMemberCookie(
  app: ReturnType<typeof createApp>,
  ownerCookie: string,
  email: string,
  password: string,
  role: "editor" | "viewer",
): Promise<string> {
  const inviteRes = await app.request("/api/settings/invites", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: ownerCookie,
    },
    body: JSON.stringify({ email, role }),
  });
  expect(inviteRes.status).toBe(201);
  const { token } = (await inviteRes.json()) as { token: string };

  const acceptRes = await app.request("/api/auth/accept-invite", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, email, password, name: `${role} User` }),
  });
  expect(acceptRes.status).toBe(201);
  return signIn(app, email, password);
}

async function createPat(
  app: ReturnType<typeof createApp>,
  ownerCookie: string,
  scopes: string[],
): Promise<string> {
  const res = await app.request("/api/settings/api-keys", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: ownerCookie,
    },
    body: JSON.stringify({ name: `pat-${scopes.join("-")}`, scopes }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string };
  return body.token;
}

function makeOfflineUrlValidator(): UrlValidatorPort {
  return {
    async validatePublicUrl(rawUrl: string) {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new SsrfBlockedError(rawUrl, "Unsupported protocol");
      }
      if (parsed.username || parsed.password) {
        throw new SsrfBlockedError(rawUrl, "Embedded credentials forbidden");
      }
      const host = parsed.hostname.toLowerCase();
      if (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host.startsWith("169.254.") ||
        host.startsWith("10.") ||
        host.startsWith("192.168.") ||
        host.endsWith(".internal")
      ) {
        throw new SsrfBlockedError(rawUrl, `Private/loopback host ${host}`);
      }
      return { href: parsed.href };
    },
  };
}

function makeOkTregAdsResponse(costMicro = "10000"): TregPaidTransportResponse {
  return {
    ok: true,
    status: 200,
    headers: {
      "content-type": "application/json",
      "x-treg-call-id": "call_m3b_test_001",
      "x-treg-cost-micro": costMicro,
    },
    text: JSON.stringify({
      data: [
        {
          ad_archive_id: "ad_m3b_1",
          headline: "Compte courant 0 EUR",
          body: "Prime de bienvenue 80 EUR",
          cta_text: "Ouvrir un compte",
          publisher_platforms: ["facebook", "instagram"],
          started_at: "2026-12-01T00:00:00Z",
        },
      ],
      total_count: 1,
    }),
    latencyMs: 14,
    truncated: false,
    isBinary: false,
  };
}

function makeMockSafeFetchForPng(body: Buffer = TINY_PNG): SafeFetchPort {
  return async (url) => {
    if (url.includes("127.0.0.1") || url.includes("169.254.169.254")) {
      return {
        ok: false,
        status: 0,
        headers: {} as Record<string, string>,
        contentType: null,
        text: "",
        byteLength: 0,
        isBinary: false,
        truncated: false,
        ssrfBlocked: true,
        error: "SSRF blocked",
      };
    }
    return {
      ok: true,
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": String(body.byteLength),
      } as Record<string, string>,
      contentType: "image/png",
      text: "",
      buffer: body,
      byteLength: body.byteLength,
      isBinary: true,
      truncated: false,
    };
  };
}

describe("Slice M3b-1 — Hono Routes Group A (33 Legacy Handlers + Reconcile, Postgres-backed)", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let boss: PgBoss;

  let storage: ReturnType<typeof createInMemoryStorageProvider>;
  let tregRequests: TregPaidTransportRequest[];
  let tregResponder: (
    req: TregPaidTransportRequest,
  ) => Promise<TregPaidTransportResponse> | TregPaidTransportResponse;
  let enqueueLayer1Mock: ReturnType<typeof vi.fn>;
  let runLayer1SyncMock: ReturnType<typeof vi.fn>;
  let enqueueMediaCacheMock: ReturnType<typeof vi.fn>;
  let currentNow: (() => Date) | undefined;

  let app: ReturnType<typeof createApp>;
  let ownerCookie: string;
  let editorCookie: string;
  let viewerCookie: string;
  let patReadToken: string;
  let ownerUserId: string;

  let betaOwnerCookie: string;
  const WS_ALPHA = "ws-group-a-alpha";
  const WS_BETA = "ws-group-a-beta";

  function buildTestApp(overrides: Partial<GroupARouteDeps> = {}) {
    return createApp({
      db,
      baseURL: "http://localhost",
      authSecret: "m3b-group-a-test-secret-0123456789abcdef",
      allowPublicSignup: false,
      registerRoutes(honoApp, resolvedDeps) {
        honoApp.route(
          "/",
          createGroupARouter({
            getDb: resolvedDeps.getDb,
            getPool: () => harness.pool,
            storage,
            vaultOptions: VAULT_OPTS,
            urlValidator: makeOfflineUrlValidator(),
            safeFetch: makeMockSafeFetchForPng(),
            priceFetcher: FIXED_PRICE_FETCHER,
            boss,
            tregTransport: {
              async callTreg(req) {
                tregRequests.push(req);
                return tregResponder(req);
              },
            },
            enqueueLayer1Run: enqueueLayer1Mock,
            runLayer1Sync: runLayer1SyncMock,
            enqueueMediaCache: enqueueMediaCacheMock,
            now: () => (currentNow ? currentNow() : new Date()),
            ...overrides,
          }),
        );
      },
    });
  }

  beforeAll(async () => {
    harness = await createPgTestHarness({ poolMax: 10 });
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    boss = await harness.startPgBoss();
    await ensurePaidExecutionQueue(boss);
    db = createAppDb(harness.pool);
  });

  afterAll(async () => {
    await harness.teardown();
  });

  beforeEach(async () => {
    await harness.resetTables({ clearPgBoss: true });
    storage = createInMemoryStorageProvider();
    tregRequests = [];
    tregResponder = () => makeOkTregAdsResponse();
    enqueueLayer1Mock = vi.fn().mockResolvedValue("l1-job-1");
    runLayer1SyncMock = vi.fn().mockResolvedValue({ status: "completed" });
    enqueueMediaCacheMock = vi.fn().mockResolvedValue({ jobId: "media-job-1" });
    currentNow = undefined;

    app = buildTestApp();

    const alphaOwner = await seedOwner(db, {
      email: "owner@alpha.test",
      password: "AlphaPassword123!",
      name: "Alpha Owner",
      workspaceId: WS_ALPHA,
      workspaceSlug: "alpha",
      workspaceName: "Alpha Workspace",
    });
    ownerUserId = alphaOwner.user.id;

    await seedOwner(db, {
      email: "owner@beta.test",
      password: "BetaPassword123!",
      name: "Beta Owner",
      workspaceId: WS_BETA,
      workspaceSlug: "beta",
      workspaceName: "Beta Workspace",
    });

    ownerCookie = await signIn(app, "owner@alpha.test", "AlphaPassword123!");
    editorCookie = await createInvitedMemberCookie(
      app,
      ownerCookie,
      "editor@alpha.test",
      "EditorPassword123!",
      "editor",
    );
    viewerCookie = await createInvitedMemberCookie(
      app,
      ownerCookie,
      "viewer@alpha.test",
      "ViewerPassword123!",
      "viewer",
    );
    patReadToken = await createPat(app, ownerCookie, ["agent:read"]);
    betaOwnerCookie = await signIn(app, "owner@beta.test", "BetaPassword123!");
  });

  // =========================================================================
  // 1. Presets (#12) & Folders (#6–9)
  // =========================================================================
  it("handles GET /api/presets and full /api/folders CRUD with RBAC and workspace isolation", async () => {
    // Unauthenticated rejected
    expect((await app.request("/api/presets")).status).toBe(401);

    // PAT blocked from human routes
    expect(
      (
        await app.request("/api/presets", {
          headers: { authorization: `Bearer ${patReadToken}` },
        })
      ).status,
    ).toBe(403);

    // Viewer can read presets
    const presetsRes = await app.request("/api/presets", {
      headers: { cookie: viewerCookie },
    });
    expect(presetsRes.status).toBe(200);
    const presetsBody = (await presetsRes.json()) as {
      presets: Array<{ id: string }>;
    };
    expect(
      presetsBody.presets.some((p) => p.id === "fr-retail-banking-demo"),
    ).toBe(true);

    // Viewer blocked on folder create
    const viewerCreate = await app.request("/api/folders", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: viewerCookie },
      body: JSON.stringify({ name: "Forbidden Folder" }),
    });
    expect(viewerCreate.status).toBe(403);

    // Editor creates folder
    const createRes = await app.request("/api/folders", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: editorCookie },
      body: JSON.stringify({ name: "French Banks" }),
    });
    expect(createRes.status).toBe(201);
    const { folder } = (await createRes.json()) as {
      folder: { id: string; name: string; position: number };
    };
    expect(folder.name).toBe("French Banks");

    // Viewer reads folders
    const listRes = await app.request("/api/folders", {
      headers: { cookie: viewerCookie },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      folders: Array<{ id: string; name: string }>;
    };
    expect(listed.folders).toHaveLength(1);
    expect(listed.folders[0]?.id).toBe(folder.id);

    // Beta workspace sees 0 folders and gets 404 on Alpha folder PATCH/DELETE
    const betaList = await app.request("/api/folders", {
      headers: { cookie: betaOwnerCookie },
    });
    expect(((await betaList.json()) as { folders: unknown[] }).folders).toEqual(
      [],
    );
    expect(
      (
        await app.request(`/api/folders/${folder.id}`, {
          method: "PATCH",
          headers: {
            "content-type": "application/json",
            cookie: betaOwnerCookie,
          },
          body: JSON.stringify({ name: "Hijacked" }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/folders/${folder.id}`, {
          method: "DELETE",
          headers: { cookie: betaOwnerCookie },
        })
      ).status,
    ).toBe(404);

    // Viewer blocked on PATCH/DELETE
    expect(
      (
        await app.request(`/api/folders/${folder.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: viewerCookie },
          body: JSON.stringify({ name: "Nope" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/folders/${folder.id}`, {
          method: "DELETE",
          headers: { cookie: viewerCookie },
        })
      ).status,
    ).toBe(403);

    // Editor updates and deletes folder
    const patchRes = await app.request(`/api/folders/${folder.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: editorCookie },
      body: JSON.stringify({ name: "EU Retail Banks", position: 2 }),
    });
    expect(patchRes.status).toBe(200);
    expect(
      ((await patchRes.json()) as { folder: { name: string } }).folder.name,
    ).toBe("EU Retail Banks");

    const delRes = await app.request(`/api/folders/${folder.id}`, {
      method: "DELETE",
      headers: { cookie: editorCookie },
    });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, id: folder.id });
    expect(
      (
        await app.request(`/api/folders/${folder.id}`, {
          method: "DELETE",
          headers: { cookie: editorCookie },
        })
      ).status,
    ).toBe(404);
  });

  // =========================================================================
  // 2. Projects (#13–18, #66, #69)
  // =========================================================================
  it("handles Projects CRUD, F1A brand overrides + SSRF_BLOCKED, diff, and secret-scrubbed multi-format exports", async () => {
    // Missing preset -> 404
    expect(
      (
        await app.request("/api/projects", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: editorCookie },
          body: JSON.stringify({ presetId: "non-existent-preset" }),
        })
      ).status,
    ).toBe(404);

    // Create project from bundled preset -> 201
    const presetProjRes = await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: editorCookie },
      body: JSON.stringify({ presetId: "fr-retail-banking-demo" }),
    });
    expect(presetProjRes.status).toBe(201);
    const presetProj = (await presetProjRes.json()) as {
      id: string;
      brands: unknown[];
    };
    expect(presetProj.brands.length).toBeGreaterThanOrEqual(4);
    await app.request(`/api/projects/${presetProj.id}`, {
      method: "DELETE",
      headers: { cookie: editorCookie },
    });

    // Missing brands & presetId -> 400
    expect(
      (
        await app.request("/api/projects", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: editorCookie },
          body: JSON.stringify({ name: "Empty" }),
        })
      ).status,
    ).toBe(400);

    // Viewer blocked on project creation
    expect(
      (
        await app.request("/api/projects", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: viewerCookie },
          body: JSON.stringify({ brands: [{ domain: "boursobank.com" }] }),
        })
      ).status,
    ).toBe(403);

    // Create project with custom brands
    const createRes = await app.request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: editorCookie },
      body: JSON.stringify({
        name: `Benchmark ${TEST_TREG_TOKEN}`,
        description: "French retail banking comparison",
        country: "FR",
        brands: [
          { domain: "boursobank.com", name: "BoursoBank" },
          { domain: "fortuneo.fr", name: "Fortuneo" },
        ],
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      brands: Array<{ id: string; domain: string; name: string }>;
    };
    const projectId = created.id;
    const brandId = created.brands[0]?.id ?? "";
    expect(brandId).toBeTruthy();

    // GET /api/projects & GET /api/projects/:id
    const listRes = await app.request("/api/projects", {
      headers: { cookie: viewerCookie },
    });
    expect(listRes.status).toBe(200);
    expect(
      ((await listRes.json()) as { projects: Array<{ id: string }> }).projects,
    ).toHaveLength(1);

    const detailRes = await app.request(`/api/projects/${projectId}`, {
      headers: { cookie: viewerCookie },
    });
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as {
      project: { id: string };
      brands: unknown[];
    };
    expect(detailBody.project.id).toBe(projectId);
    expect(detailBody.brands).toHaveLength(2);

    // PATCH /api/projects/:id
    const patchProjRes = await app.request(`/api/projects/${projectId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: editorCookie },
      body: JSON.stringify({ description: "Updated description" }),
    });
    expect(patchProjRes.status).toBe(200);
    expect(await patchProjRes.json()).toEqual({ updated: true, id: projectId });

    // PATCH /api/projects/:id/brands/:brandId (#18): F1A multi-channel overrides
    const brandPatchRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: editorCookie },
        body: JSON.stringify({
          entryUrl: "https://www.boursobank.com/banque-en-ligne",
          legalEntityId: "351058151",
          offerUrls: ["https://www.boursobank.com/banque/cartes-bancaires"],
          appleAppId: "361369026",
          googlePlayId: "com.boursorama.android.clients",
          metaPageId: "123456789012",
          googleAdvertiserDomain: "boursobank.com",
          tiktokAdvertiserQuery: "BoursoBank FR",
          linkedinAdvertiserName: "BoursoBank",
          adTopicFilter: {
            includeKeywords: ["carte", "epargne"],
            excludeKeywords: ["recrutement"],
          },
        }),
      },
    );
    expect(brandPatchRes.status).toBe(200);
    const brandBody = (await brandPatchRes.json()) as {
      brand: { overrides: Record<string, unknown> };
    };
    expect(brandBody.brand.overrides).toMatchObject({
      entryUrl: "https://www.boursobank.com/banque-en-ligne",
      legalEntityId: "351058151",
      appleAppId: "361369026",
      googlePlayId: "com.boursorama.android.clients",
      metaPageId: "123456789012",
      googleAdvertiserDomain: "boursobank.com",
      tiktokAdvertiserQuery: "BoursoBank FR",
      linkedinAdvertiserName: "BoursoBank",
    });

    // Subsequent partial PATCH preserves all F1A advertiser overrides!
    const partialPatchRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: editorCookie },
        body: JSON.stringify({ appleAppId: "999888777" }),
      },
    );
    expect(partialPatchRes.status).toBe(200);
    const partialBody = (await partialPatchRes.json()) as {
      brand: { overrides: Record<string, unknown> };
    };
    expect(partialBody.brand.overrides.appleAppId).toBe("999888777");
    expect(partialBody.brand.overrides.googleAdvertiserDomain).toBe(
      "boursobank.com",
    );
    expect(partialBody.brand.overrides.tiktokAdvertiserQuery).toBe(
      "BoursoBank FR",
    );
    expect(partialBody.brand.overrides.linkedinAdvertiserName).toBe(
      "BoursoBank",
    );

    // SSRF rejection -> 400 { error, code: "SSRF_BLOCKED" }
    const ssrfRes = await app.request(
      `/api/projects/${projectId}/brands/${brandId}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: editorCookie },
        body: JSON.stringify({
          entryUrl: "http://169.254.169.254/latest/meta-data/",
        }),
      },
    );
    expect(ssrfRes.status).toBe(400);
    const ssrfBody = (await ssrfRes.json()) as { code: string; error: string };
    expect(ssrfBody.code).toBe("SSRF_BLOCKED");

    // Seed two runs + observations for diff & export secret scrubbing
    const run1 = await createRun(db, WS_ALPHA, projectId, {
      layerScope: "layer1",
      status: "completed",
      startedAt: new Date("2026-12-01T10:00:00.000Z"),
      completedAt: new Date("2026-12-01T10:01:00.000Z"),
    });
    const run2 = await createRun(db, WS_ALPHA, projectId, {
      layerScope: "layer1",
      status: "completed",
      startedAt: new Date("2026-12-10T10:00:00.000Z"),
      completedAt: new Date("2026-12-10T10:01:00.000Z"),
    });
    expect(run1 && run2).toBeTruthy();

    await upsertObservation(db, WS_ALPHA, projectId, {
      runId: run1?.id ?? "",
      brandId,
      capability: "website_messaging",
      provider: "website_html",
      endpoint: "https://boursobank.com",
      schemaVersion: "1",
      status: "ok",
      typedValue: {
        h1: ["Banque moins chere"],
        ctas: ["Ouvrir un compte"],
        promoSnippets: ["80 EUR offerts"],
        finalUrl: "https://boursobank.com",
      },
    });
    await upsertObservation(db, WS_ALPHA, projectId, {
      runId: run2?.id ?? "",
      brandId,
      capability: "website_messaging",
      provider: "website_html",
      endpoint: "https://boursobank.com",
      schemaVersion: "1",
      status: "ok",
      typedValue: {
        h1: [`Banque digitale ${TEST_TREG_TOKEN}`],
        ctas: ["Ouvrir un compte"],
        promoSnippets: ["150 EUR offerts"],
        finalUrl: "https://boursobank.com",
      },
    });

    // Save active vault secret so export scrubbing must strip it
    await upsertConnectorSecret(
      db,
      WS_ALPHA,
      { secretKey: TREG_SECRET_KEY, provider: "treg", token: TEST_TREG_TOKEN },
      VAULT_OPTS,
    );

    // GET /api/projects/:id/diff (#66)
    const diffRes = await app.request(
      `/api/projects/${projectId}/diff?before=${run1?.id}&after=${run2?.id}`,
      { headers: { cookie: viewerCookie } },
    );
    expect(diffRes.status).toBe(200);
    const diffBody = (await diffRes.json()) as {
      projectId: string;
      beforeRunId: string;
      afterRunId: string;
      messagingDiffs: unknown[];
    };
    expect(diffBody.projectId).toBe(projectId);
    expect(diffBody.beforeRunId).toBe(run1?.id);
    expect(diffBody.afterRunId).toBe(run2?.id);
    expect(diffBody.messagingDiffs.length).toBeGreaterThan(0);

    // GET /api/projects/:id/export (#69): brand-dossier-md without brandId -> 400
    expect(
      (
        await app.request(
          `/api/projects/${projectId}/export?format=brand-dossier-md`,
          { headers: { cookie: viewerCookie } },
        )
      ).status,
    ).toBe(400);

    // Check all 5 formats scrub active vault secret + set attachment & Cache-Control: no-store
    const exportChecks = [
      { query: "format=json", contentType: "application/json" },
      { query: "format=md", contentType: "text/markdown" },
      { query: "format=csv", contentType: "text/csv" },
      { query: "format=battlecard-md", contentType: "text/markdown" },
      {
        query: `format=brand-dossier-md&brandId=${brandId}`,
        contentType: "text/markdown",
      },
    ];
    for (const check of exportChecks) {
      const expRes = await app.request(
        `/api/projects/${projectId}/export?${check.query}`,
        { headers: { cookie: viewerCookie } },
      );
      expect(expRes.status).toBe(200);
      expect(expRes.headers.get("content-type")).toContain(check.contentType);
      const disp = expRes.headers.get("content-disposition") ?? "";
      expect(disp).toContain("attachment;");
      expect(disp).not.toContain(TEST_TREG_TOKEN);
      expect(expRes.headers.get("cache-control")).toBe("no-store");
      const text = await expRes.text();
      expect(text).not.toContain(TEST_TREG_TOKEN);
      expect(text).not.toContain(
        Buffer.from(TEST_TREG_TOKEN, "utf8").toString("base64"),
      );
    }

    // Export still works when vault master key is unavailable (does not block export)
    const noVaultApp = buildTestApp({ vaultOptions: UNAVAILABLE_VAULT_OPTS });
    const noVaultExport = await noVaultApp.request(
      `/api/projects/${projectId}/export?format=json`,
      { headers: { cookie: viewerCookie } },
    );
    expect(noVaultExport.status).toBe(200);

    // Cross-workspace isolation on project GET/PATCH/DELETE/diff/export
    expect(
      (
        await app.request(`/api/projects/${projectId}`, {
          headers: { cookie: betaOwnerCookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/projects/${projectId}/diff`, {
          headers: { cookie: betaOwnerCookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/projects/${projectId}/export?format=json`, {
          headers: { cookie: betaOwnerCookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/projects/${projectId}`, {
          method: "DELETE",
          headers: { cookie: betaOwnerCookie },
        })
      ).status,
    ).toBe(404);

    // DELETE /api/projects/:id (#17)
    const delProjRes = await app.request(`/api/projects/${projectId}`, {
      method: "DELETE",
      headers: { cookie: editorCookie },
    });
    expect(delProjRes.status).toBe(200);
    expect(await delProjRes.json()).toEqual({ deleted: true, id: projectId });
  });

  // =========================================================================
  // 3. Runs (#75, #93)
  // =========================================================================
  it("handles POST /api/projects/:id/runs (async 202, sync 201/500) and GET /api/runs/:id", async () => {
    const { id: projectId } = await createProject(db, WS_ALPHA, {
      name: "Runs Test",
      brands: [{ domain: "boursobank.com" }],
    });

    // Viewer & PAT blocked on triggering runs
    expect(
      (
        await app.request(`/api/projects/${projectId}/runs`, {
          method: "POST",
          headers: { cookie: viewerCookie },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request(`/api/projects/${projectId}/runs`, {
          method: "POST",
          headers: { authorization: `Bearer ${patReadToken}` },
        })
      ).status,
    ).toBe(403);

    // Async default -> 202 { runId, status: "queued" }
    const asyncRes = await app.request(`/api/projects/${projectId}/runs`, {
      method: "POST",
      headers: { cookie: editorCookie },
    });
    expect(asyncRes.status).toBe(202);
    const asyncBody = (await asyncRes.json()) as {
      runId: string;
      status: string;
    };
    expect(asyncBody.status).toBe("queued");
    expect(enqueueLayer1Mock).toHaveBeenCalledWith({
      workspaceId: WS_ALPHA,
      projectId,
      runId: asyncBody.runId,
    });

    // GET /api/runs/:id for Layer 1 run
    const runGetRes = await app.request(`/api/runs/${asyncBody.runId}`, {
      headers: { cookie: viewerCookie },
    });
    expect(runGetRes.status).toBe(200);
    const runGetBody = (await runGetRes.json()) as {
      run: { id: string; status: string };
      observations: unknown[];
    };
    expect(runGetBody.run.id).toBe(asyncBody.runId);
    expect(runGetBody.observations).toEqual([]);

    // Beta workspace gets 404 for Alpha run
    expect(
      (
        await app.request(`/api/runs/${asyncBody.runId}`, {
          headers: { cookie: betaOwnerCookie },
        })
      ).status,
    ).toBe(404);

    // ?sync=1 completed -> 201 { runId, status: "completed" }
    const syncOkRes = await app.request(
      `/api/projects/${projectId}/runs?sync=1`,
      {
        method: "POST",
        headers: { cookie: editorCookie },
      },
    );
    expect(syncOkRes.status).toBe(201);
    const syncOkBody = (await syncOkRes.json()) as {
      runId: string;
      status: string;
    };
    expect(syncOkBody.status).toBe("completed");
    expect(runLayer1SyncMock).toHaveBeenCalledTimes(1);

    // ?sync=1 failed -> 500 { runId, status: "failed" }
    runLayer1SyncMock.mockResolvedValueOnce({ status: "failed" });
    const syncFailRes = await app.request(
      `/api/projects/${projectId}/runs?sync=1`,
      {
        method: "POST",
        headers: { cookie: editorCookie },
      },
    );
    expect(syncFailRes.status).toBe(500);
    const syncFailBody = (await syncFailRes.json()) as {
      runId: string;
      status: string;
    };
    expect(syncFailBody.status).toBe("failed");
  });

  // =========================================================================
  // 4. Vault (#96–98) & Treg (#67–68, #99 + Reconcile)
  // =========================================================================
  it("enforces owner-only Vault + Treg quote/execute (queued + sync + provider 401 inside result) + reconcile + find-page-id", async () => {
    const { id: projectId, brands } = await createProject(db, WS_ALPHA, {
      name: "Treg Paid Project",
      country: "FR",
      brands: [
        {
          domain: "boursobank.com",
          name: "BoursoBank",
          overrides: { metaPageId: "111222333444" },
        },
      ],
    });
    const brandId = brands[0]?.id ?? "";

    // --- Vault RBAC & Metadata-Only Invariant (#96–98) ---
    const nonOwnerHeaders: Record<string, string>[] = [
      { cookie: editorCookie },
      { cookie: viewerCookie },
      { authorization: `Bearer ${patReadToken}` },
    ];
    for (const badHeader of nonOwnerHeaders) {
      expect(
        (await app.request("/api/settings/vault", { headers: badHeader }))
          .status,
      ).toBe(403);
      expect(
        (
          await app.request("/api/settings/vault", {
            method: "PUT",
            headers: { "content-type": "application/json", ...badHeader },
            body: JSON.stringify({ token: TEST_TREG_TOKEN }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/api/settings/vault", {
            method: "DELETE",
            headers: badHeader,
          })
        ).status,
      ).toBe(403);
    }

    // PUT /api/settings/vault returns safe metadata only (zero plaintext/ciphertext)
    const putVaultRes = await app.request("/api/settings/vault", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ token: TEST_TREG_TOKEN }),
    });
    expect(putVaultRes.status).toBe(200);
    const putVaultText = await putVaultRes.text();
    expect(putVaultText).not.toContain(TEST_TREG_TOKEN);
    expect(putVaultText).not.toContain("ciphertext");
    const putVaultBody = JSON.parse(putVaultText) as {
      secret: { secretKey: string; hintLast4: string; configured: boolean };
    };
    expect(putVaultBody.secret.secretKey).toBe(TREG_SECRET_KEY);
    expect(putVaultBody.secret.hintLast4).toBe("9876");
    expect(putVaultBody.secret.configured).toBe(true);

    // GET /api/settings/vault returns metadata only & workspace-isolated
    const getVaultRes = await app.request("/api/settings/vault", {
      headers: { cookie: ownerCookie },
    });
    expect(getVaultRes.status).toBe(200);
    const getVaultText = await getVaultRes.text();
    expect(getVaultText).not.toContain(TEST_TREG_TOKEN);
    const getVaultBody = JSON.parse(getVaultText) as {
      vaultReady: boolean;
      secrets: unknown[];
    };
    expect(getVaultBody.vaultReady).toBe(true);
    expect(getVaultBody.secrets).toHaveLength(1);

    const betaVaultRes = await app.request("/api/settings/vault", {
      headers: { cookie: betaOwnerCookie },
    });
    expect(
      ((await betaVaultRes.json()) as { secrets: unknown[] }).secrets,
    ).toEqual([]);

    // VaultUnavailableError -> 503
    const noVaultApp = buildTestApp({ vaultOptions: UNAVAILABLE_VAULT_OPTS });
    const vault503 = await noVaultApp.request("/api/settings/vault", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({ token: TEST_TREG_TOKEN }),
    });
    expect(vault503.status).toBe(503);

    // --- Treg Owner-Only RBAC across all 4 endpoints ---
    for (const badHeader of nonOwnerHeaders) {
      expect(
        (
          await app.request(`/api/projects/${projectId}/enrich/treg/quote`, {
            method: "POST",
            headers: { "content-type": "application/json", ...badHeader },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(`/api/projects/${projectId}/enrich/treg/execute`, {
            method: "POST",
            headers: { "content-type": "application/json", ...badHeader },
            body: JSON.stringify({ approvalTokenId: "tok" }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request(
            `/api/projects/${projectId}/enrich/treg/reconcile`,
            {
              method: "POST",
              headers: { "content-type": "application/json", ...badHeader },
              body: JSON.stringify({ attemptId: "att" }),
            },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request("/api/treg/find-page-id?q=BoursoBank", {
            headers: badHeader,
          })
        ).status,
      ).toBe(403);
    }

    // --- GET /api/treg/find-page-id (#99) ---
    expect(
      (
        await app.request("/api/treg/find-page-id?q=a", {
          headers: { cookie: ownerCookie },
        })
      ).status,
    ).toBe(400);

    tregResponder = () => ({
      ok: true,
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-treg-call-id": `call_${TEST_TREG_TOKEN}_id`,
      },
      text: JSON.stringify({
        searchResults: [
          {
            page_id: "99999999",
            name: "Deleted Page",
            page_is_deleted: true,
            likes: 999999,
          },
          {
            page_id: "22222222",
            name: "Unverified High Likes",
            likes: 50000,
            verification: "NOT_VERIFIED",
          },
          {
            page_id: "11111111",
            name: `BoursoBank Official ${TEST_TREG_TOKEN}`,
            likes: 1000,
            verification: "BLUE_VERIFIED",
            ig_username: "boursobank",
            ig_followers: 80000,
          },
        ],
      }),
      latencyMs: 10,
      truncated: false,
      isBinary: false,
    });

    const findRes = await app.request("/api/treg/find-page-id?q=BoursoBank", {
      headers: { cookie: ownerCookie },
    });
    expect(findRes.status).toBe(200);
    const findText = await findRes.text();
    expect(findText).not.toContain(TEST_TREG_TOKEN);
    const findBody = JSON.parse(findText) as {
      query: string;
      candidates: Array<{ pageId: string; isBlueVerified: boolean }>;
      tregCallId: string | null;
    };
    expect(findBody.query).toBe("BoursoBank");
    expect(findBody.candidates).toHaveLength(2);
    expect(findBody.candidates[0]?.pageId).toBe("11111111");
    expect(findBody.candidates[0]?.isBlueVerified).toBe(true);
    expect(findBody.tregCallId).toContain("[REDACTED]");

    // --- POST /api/projects/:id/enrich/treg/quote (#68) ---
    // Non-allowlisted endpoint -> 403
    const badEndpointRes = await app.request(
      `/api/projects/${projectId}/enrich/treg/quote`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ endpoint: "evil.unapproved.endpoint" }),
      },
    );
    expect(badEndpointRes.status).toBe(403);

    const quoteRes = await app.request(
      `/api/projects/${projectId}/enrich/treg/quote`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ brandIds: [brandId] }),
      },
    );
    expect(quoteRes.status).toBe(200);
    const { quote } = (await quoteRes.json()) as {
      quote: { approvalTokenId: string; quotedTotalUsd: number };
    };
    expect(quote.approvalTokenId).toBeTruthy();
    expect(quote.quotedTotalUsd).toBe(0.01);

    // --- POST /api/projects/:id/enrich/treg/execute?sync=1 (#67) ---
    tregResponder = () => makeOkTregAdsResponse("10000");
    const syncExecRes = await app.request(
      `/api/projects/${projectId}/enrich/treg/execute?sync=1`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({
          approvalTokenId: quote.approvalTokenId,
          brandIds: [brandId],
        }),
      },
    );
    expect(syncExecRes.status).toBe(200);
    const syncExecBody = (await syncExecRes.json()) as {
      result: {
        runId: string;
        status: string;
        costStatus: string;
        results: Array<{
          brandId: string;
          status: string;
          activeAdCount: number;
        }>;
      };
    };
    expect(syncExecBody.result.status).toBe("completed");
    expect(syncExecBody.result.costStatus).toBe("confirmed");
    expect(syncExecBody.result.results).toHaveLength(1);
    expect(syncExecBody.result.results[0]?.brandId).toBe(brandId);
    expect(syncExecBody.result.results[0]?.activeAdCount).toBe(1);

    // Reusing consumed token -> 409 APPROVAL_CONSUMED
    const replayRes = await app.request(
      `/api/projects/${projectId}/enrich/treg/execute`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({
          approvalTokenId: quote.approvalTokenId,
          brandIds: [brandId],
        }),
      },
    );
    expect(replayRes.status).toBe(409);

    // GET /api/runs/:id for Layer 2 run deterministically includes `result.results`!
    const paidRunDetailRes = await app.request(
      `/api/runs/${syncExecBody.result.runId}`,
      { headers: { cookie: viewerCookie } },
    );
    expect(paidRunDetailRes.status).toBe(200);
    const paidRunDetail = (await paidRunDetailRes.json()) as {
      run: { id: string; layerScope: string };
      observations: unknown[];
      result: { runId: string; results: Array<{ brandId: string }> };
    };
    expect(paidRunDetail.run.layerScope).toBe("layer2_treg");
    expect(paidRunDetail.result.runId).toBe(syncExecBody.result.runId);
    expect(paidRunDetail.result.results).toHaveLength(1);
    expect(paidRunDetail.result.results[0]?.brandId).toBe(brandId);

    // --- Default Queued Execute (202) + Provider 401 inside result + Reconcile ---
    const { id: project2Id, brands: p2Brands } = await createProject(
      db,
      WS_ALPHA,
      {
        name: "Treg Queued & Reconcile Project",
        country: "FR",
        brands: [
          {
            domain: "fortuneo.fr",
            name: "Fortuneo",
            overrides: { metaPageId: "555666777888" },
          },
          {
            domain: "revolut.com",
            name: "Revolut",
            overrides: { metaPageId: "999888777666" },
          },
        ],
      },
    );
    const bFortuneo = p2Brands[0]?.id ?? "";
    const bRevolut = p2Brands[1]?.id ?? "";

    // 1) Provider 401 captured INSIDE `result` (never top-level 401!)
    const q401Res = await app.request(
      `/api/projects/${project2Id}/enrich/treg/quote`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ brandIds: [bFortuneo] }),
      },
    );
    expect(q401Res.status).toBe(200);
    const { quote: q401 } = (await q401Res.json()) as {
      quote: { approvalTokenId: string };
    };
    tregResponder = () => ({
      ok: false,
      status: 401,
      headers: { "content-type": "application/json" },
      text: JSON.stringify({ error: "Invalid Treg API key" }),
      latencyMs: 8,
      truncated: false,
      isBinary: false,
    });
    const exec401Res = await app.request(
      `/api/projects/${project2Id}/enrich/treg/execute?sync=1`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({
          approvalTokenId: q401.approvalTokenId,
          brandIds: [bFortuneo],
        }),
      },
    );
    expect(exec401Res.status).toBe(200);
    const exec401Body = (await exec401Res.json()) as {
      result: {
        costStatus: string;
        results: Array<{ status: string; error: string | null }>;
      };
    };
    expect(exec401Body.result.costStatus).toBe("not_charged");
    expect(exec401Body.result.results[0]?.status).toBe("error");

    // 2) Queued execute -> 202 { result: { runId, status: "queued", ... results: [] } }
    const qQueuedRes = await app.request(
      `/api/projects/${project2Id}/enrich/treg/quote`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ brandIds: [bRevolut] }),
      },
    );
    expect(qQueuedRes.status).toBe(200);
    const { quote: qQueued } = (await qQueuedRes.json()) as {
      quote: { approvalTokenId: string };
    };

    const queuedExecRes = await app.request(
      `/api/projects/${project2Id}/enrich/treg/execute`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({
          approvalTokenId: qQueued.approvalTokenId,
          brandIds: [bRevolut],
        }),
      },
    );
    expect(queuedExecRes.status).toBe(202);
    const queuedExecBody = (await queuedExecRes.json()) as {
      result: {
        runId: string;
        status: string;
        quotedCostUsd: number;
        costStatus: string;
        results: unknown[];
      };
    };
    expect(queuedExecBody.result.status).toBe("queued");
    expect(queuedExecBody.result.quotedCostUsd).toBe(0.01);
    expect(queuedExecBody.result.results).toEqual([]);

    // Simulate dispatched + uncertain attempt with expired lease for owner resolution
    const [attemptRow] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.runId, queuedExecBody.result.runId))
      .limit(1);
    expect(attemptRow).toBeTruthy();
    const attemptId = attemptRow?.id ?? "";

    const pastLease = new Date(Date.now() - 60_000);
    await db
      .update(paidOperationAttempts)
      .set({
        status: "dispatching",
        dispatchedAt: new Date(Date.now() - 120_000),
        leaseExpiresAt: pastLease,
      })
      .where(eq(paidOperationAttempts.id, attemptId));
    await db
      .update(paidOperations)
      .set({ status: "in_flight" })
      .where(eq(paidOperations.lastAttemptId, attemptId));

    // Cross-project reconcile attempt rejected 404
    const wrongProjRec = await app.request(
      `/api/projects/${projectId}/enrich/treg/reconcile`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ attemptId }),
      },
    );
    expect(wrongProjRec.status).toBe(404);

    // Step 1: Reconcile stale dispatching attempt -> marks uncertain
    const rec1Res = await app.request(
      `/api/projects/${project2Id}/enrich/treg/reconcile`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ attemptId }),
      },
    );
    expect(rec1Res.status).toBe(200);
    const rec1Body = (await rec1Res.json()) as {
      result: { newStatus: string; action: string };
    };
    expect(rec1Body.result.newStatus).toBe("uncertain");
    expect(rec1Body.result.action).toBe("marked_uncertain");

    // Step 2: Owner explicitly resolves uncertain attempt (spoofed actorRole/resolvedByUserId ignored!)
    const rec2Res = await app.request(
      `/api/projects/${project2Id}/enrich/treg/reconcile`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({
          attemptId,
          resolution: "confirmed_charged",
          confirmedCostMicro: 10_000,
          auditNote: "Verified on Treg billing dashboard",
          actorRole: "viewer",
          resolvedByUserId: "spoofed-attacker-id",
        }),
      },
    );
    expect(rec2Res.status).toBe(200);
    const rec2Body = (await rec2Res.json()) as {
      result: {
        newStatus: string;
        resolvedByUserId: string;
        auditRecord: { actorRole: string; resolvedCostUsd: number };
      };
    };
    expect(rec2Body.result.newStatus).toBe("completed");
    expect(rec2Body.result.resolvedByUserId).toBe(ownerUserId);
    expect(rec2Body.result.auditRecord.actorRole).toBe("owner");
    expect(rec2Body.result.auditRecord.resolvedCostUsd).toBe(0.01);

    // DELETE /api/settings/vault (#98)
    const delVaultRes = await app.request("/api/settings/vault", {
      method: "DELETE",
      headers: { cookie: ownerCookie },
    });
    expect(delVaultRes.status).toBe(200);
    expect(await delVaultRes.json()).toEqual({
      deleted: true,
      secretKey: TREG_SECRET_KEY,
    });
  });

  // =========================================================================
  // 5. Media (#10–11, #94–95) — including 200/206/416, abort cancel, async=1, RBAC
  // =========================================================================
  it("handles Media cache (sync 201/200 + async 202), Range streaming (200/206/416 + abort cancel), and owner-only media settings", async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const spyStorage: StorageProvider = {
      put: (input) => storage.put(input),
      head: (key, opts) => storage.head(key, opts),
      delete: (key) => storage.delete(key),
      async get(key, rangeHeader, opts) {
        const res = await storage.get(key, rangeHeader, opts);
        if (!res || res.status === 416) return res;
        return {
          ...res,
          cancel: async () => {
            await cancelSpy();
            await res.cancel();
          },
        };
      },
    };
    const mediaApp = buildTestApp({ storage: spyStorage });

    // Viewer & PAT blocked on POST /api/media/cache
    expect(
      (
        await mediaApp.request("/api/media/cache", {
          method: "POST",
          headers: { "content-type": "application/json", cookie: viewerCookie },
          body: JSON.stringify({
            url: "https://cdn.example.com/ad-1.png",
            mediaKind: "image",
          }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await mediaApp.request("/api/media/cache", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${patReadToken}`,
          },
          body: JSON.stringify({
            url: "https://cdn.example.com/ad-1.png",
            mediaKind: "image",
          }),
        })
      ).status,
    ).toBe(403);

    // Sync cache fresh -> 201
    const cache1Res = await mediaApp.request("/api/media/cache", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: editorCookie },
      body: JSON.stringify({
        url: "https://cdn.example.com/ad-1.png",
        mediaKind: "image",
      }),
    });
    expect(cache1Res.status).toBe(201);
    const cache1Body = (await cache1Res.json()) as {
      asset: { id: string; localUrl: string; sizeBytes: number };
      localUrl: string;
      deduplicated: boolean;
      reusedByUrl: boolean;
    };
    expect(cache1Body.deduplicated).toBe(false);
    expect(cache1Body.reusedByUrl).toBe(false);
    expect(cache1Body.localUrl).toBe(cache1Body.asset.localUrl);

    // Sync cache duplicate URL -> 200 { deduplicated: true, reusedByUrl: true }
    const cache2Res = await mediaApp.request("/api/media/cache", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: editorCookie },
      body: JSON.stringify({
        url: "https://cdn.example.com/ad-1.png",
        mediaKind: "image",
      }),
    });
    expect(cache2Res.status).toBe(200);
    const cache2Body = (await cache2Res.json()) as {
      deduplicated: boolean;
      reusedByUrl: boolean;
    };
    expect(cache2Body.deduplicated).toBe(true);
    expect(cache2Body.reusedByUrl).toBe(true);

    // Async opt-in (?async=1) -> 202 { jobId, status: "queued" }
    const asyncMediaRes = await mediaApp.request("/api/media/cache?async=1", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: editorCookie },
      body: JSON.stringify({
        url: "https://cdn.example.com/ad-2.png",
        mediaKind: "image",
      }),
    });
    expect(asyncMediaRes.status).toBe(202);
    expect(await asyncMediaRes.json()).toEqual({
      jobId: "media-job-1",
      status: "queued",
    });
    expect(enqueueMediaCacheMock).toHaveBeenCalledTimes(1);

    // GET /api/media/:assetId -> 200 full stream with exact headers
    const assetId = cache1Body.asset.id;
    const fullRes = await mediaApp.request(`/api/media/${assetId}`, {
      headers: { cookie: viewerCookie },
    });
    expect(fullRes.status).toBe(200);
    expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
    expect(fullRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fullRes.headers.get("cache-control")).toBe(
      "private, max-age=300, must-revalidate",
    );
    expect(fullRes.headers.get("etag")).toBeTruthy();
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    expect(fullBuf.equals(TINY_PNG)).toBe(true);

    // GET /api/media/:assetId Range 206
    const rangeRes = await mediaApp.request(`/api/media/${assetId}`, {
      headers: { cookie: viewerCookie, range: "bytes=0-7" },
    });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(
      `bytes 0-7/${TINY_PNG.byteLength}`,
    );
    expect(rangeRes.headers.get("content-length")).toBe("8");
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBuf.equals(TINY_PNG.subarray(0, 8))).toBe(true);

    // GET /api/media/:assetId Range 416 (empty body + Content-Range: bytes */<total>)
    const range416Res = await mediaApp.request(`/api/media/${assetId}`, {
      headers: { cookie: viewerCookie, range: "bytes=99999-100000" },
    });
    expect(range416Res.status).toBe(416);
    expect(range416Res.headers.get("content-range")).toBe(
      `bytes */${TINY_PNG.byteLength}`,
    );
    expect(range416Res.headers.get("accept-ranges")).toBe("bytes");
    expect(range416Res.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await range416Res.arrayBuffer()).byteLength).toBe(0);

    // Cancelling response stream cleanly calls storageResult.cancel()
    const cancelRes = await mediaApp.request(`/api/media/${assetId}`, {
      headers: { cookie: viewerCookie },
    });
    expect(cancelRes.status).toBe(200);
    await cancelRes.body?.cancel();
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelSpy).toHaveBeenCalled();

    // PAT blocked 403 & cross-workspace Beta gets 404
    expect(
      (
        await mediaApp.request(`/api/media/${assetId}`, {
          headers: { authorization: `Bearer ${patReadToken}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await mediaApp.request(`/api/media/${assetId}`, {
          headers: { cookie: betaOwnerCookie },
        })
      ).status,
    ).toBe(404);

    // GET /api/settings/media (human read) & PATCH /api/settings/media (owner-only!)
    const mediaSettingsGet = await mediaApp.request("/api/settings/media", {
      headers: { cookie: viewerCookie },
    });
    expect(mediaSettingsGet.status).toBe(200);
    const msBody = (await mediaSettingsGet.json()) as {
      settings: { maxCacheMb: number };
      stats: { cachedAssets: number };
    };
    expect(msBody.stats.cachedAssets).toBe(1);

    // Editor & viewer blocked 403 on PATCH /api/settings/media
    expect(
      (
        await mediaApp.request("/api/settings/media", {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: editorCookie },
          body: JSON.stringify({ maxCacheMb: 512 }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await mediaApp.request("/api/settings/media", {
          method: "PATCH",
          headers: { "content-type": "application/json", cookie: viewerCookie },
          body: JSON.stringify({ maxCacheMb: 512 }),
        })
      ).status,
    ).toBe(403);

    // Owner succeeds on PATCH /api/settings/media
    const mediaSettingsPatch = await mediaApp.request("/api/settings/media", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: JSON.stringify({
        maxCacheMb: 512,
        channelVideoPolicies: { tiktok: true },
      }),
    });
    expect(mediaSettingsPatch.status).toBe(200);
    const updatedMs = (await mediaSettingsPatch.json()) as {
      settings: {
        maxCacheMb: number;
        channelVideoPolicies: Record<string, boolean>;
      };
    };
    expect(updatedMs.settings.maxCacheMb).toBe(512);
    expect(updatedMs.settings.channelVideoPolicies.tiktok).toBe(true);
  });

  // =========================================================================
  // 6. Captures (#4–5, #35–40) — including 20 MB vs 25 MB upload limits & streaming
  // =========================================================================
  it("handles all 8 Captures endpoints, 20 MB FILE_TOO_LARGE vs 25 MB PAYLOAD_TOO_LARGE, inline streaming, and isolation", async () => {
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const spyStorage: StorageProvider = {
      put: (input) => storage.put(input),
      head: (key, opts) => storage.head(key, opts),
      delete: (key) => storage.delete(key),
      async get(key, rangeHeader, opts) {
        const res = await storage.get(key, rangeHeader, opts);
        if (!res || res.status === 416) return res;
        return {
          ...res,
          cancel: async () => {
            await cancelSpy();
            await res.cancel();
          },
        };
      },
    };
    const capApp = buildTestApp({ storage: spyStorage });

    const { id: projectId, brands } = await createProject(db, WS_ALPHA, {
      name: "Captures Project",
      brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
    });
    const brandId = brands[0]?.id ?? "";

    // Viewer blocked on upload
    const viewerForm = new FormData();
    viewerForm.append(
      "file",
      new File([TINY_PNG], "screen.png", { type: "image/png" }),
    );
    expect(
      (
        await capApp.request(
          `/api/projects/${projectId}/brands/${brandId}/captures`,
          {
            method: "POST",
            headers: { cookie: viewerCookie },
            body: viewerForm,
          },
        )
      ).status,
    ).toBe(403);

    // 1) File > 20 MB (inside < 25 MB multipart) -> 413 { code: "FILE_TOO_LARGE" }
    const oversizedFileBytes = new Uint8Array(MAX_CAPTURE_BYTES + 16);
    const over20Form = new FormData();
    over20Form.append(
      "file",
      new File([oversizedFileBytes], "huge.png", { type: "image/png" }),
    );
    const over20Res = await capApp.request(
      `/api/projects/${projectId}/brands/${brandId}/captures`,
      {
        method: "POST",
        headers: { cookie: editorCookie },
        body: over20Form,
      },
    );
    expect(over20Res.status).toBe(413);
    const over20Body = (await over20Res.json()) as { code: string };
    expect(over20Body.code).toBe("FILE_TOO_LARGE");

    // 2) Multipart envelope > 25 MB -> 413 { code: "PAYLOAD_TOO_LARGE" } from Hono bodyLimit
    const over25Res = await capApp.request(
      `/api/projects/${projectId}/brands/${brandId}/captures`,
      {
        method: "POST",
        headers: {
          cookie: editorCookie,
          "content-type": "multipart/form-data; boundary=----perca",
          "content-length": String(MAX_CAPTURE_MULTIPART_ENVELOPE_BYTES + 1),
        },
        body: new Uint8Array(MAX_CAPTURE_MULTIPART_ENVELOPE_BYTES + 1),
      },
    );
    expect(over25Res.status).toBe(413);
    const over25Body = (await over25Res.json()) as { code: string };
    expect(over25Body.code).toBe("PAYLOAD_TOO_LARGE");

    // 3) Valid upload (#36) -> 201 { capture }
    const uploadForm = new FormData();
    uploadForm.append(
      "file",
      new File([TINY_PNG], "onboarding-step1.png", { type: "image/png" }),
    );
    uploadForm.append("section", "product_ux");
    uploadForm.append("slotKey", "onboarding");
    uploadForm.append("title", "Onboarding Step 1");
    uploadForm.append("flowId", "kyc-flow");
    uploadForm.append("flowName", "KYC Flow");
    uploadForm.append("flowCategory", "onboarding");
    uploadForm.append("stepOrder", "1");

    const uploadRes = await capApp.request(
      `/api/projects/${projectId}/brands/${brandId}/captures`,
      {
        method: "POST",
        headers: { cookie: editorCookie },
        body: uploadForm,
      },
    );
    expect(uploadRes.status).toBe(201);
    const { capture } = (await uploadRes.json()) as {
      capture: { id: string; title: string; flowId: string };
    };
    expect(capture.title).toBe("Onboarding Step 1");
    expect(capture.flowId).toBe("kyc-flow");

    // 4) List with filters (#35)
    const listRes = await capApp.request(
      `/api/projects/${projectId}/brands/${brandId}/captures?section=product_ux&flowId=kyc-flow&flowCategory=onboarding`,
      { headers: { cookie: viewerCookie } },
    );
    expect(listRes.status).toBe(200);
    expect(
      ((await listRes.json()) as { captures: Array<{ id: string }> }).captures,
    ).toHaveLength(1);

    // 5) Get single capture (#38)
    const singleRes = await capApp.request(
      `/api/projects/${projectId}/brands/${brandId}/captures/${capture.id}`,
      { headers: { cookie: viewerCookie } },
    );
    expect(singleRes.status).toBe(200);
    expect(
      ((await singleRes.json()) as { capture: { id: string } }).capture.id,
    ).toBe(capture.id);

    // 6) Patch capture metadata (#39) + invalid flowCategory -> 400
    expect(
      (
        await capApp.request(
          `/api/projects/${projectId}/brands/${brandId}/captures/${capture.id}`,
          {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              cookie: editorCookie,
            },
            body: JSON.stringify({ flowCategory: "not_a_real_category" }),
          },
        )
      ).status,
    ).toBe(400);

    const patchRes = await capApp.request(
      `/api/projects/${projectId}/brands/${brandId}/captures/${capture.id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie: editorCookie },
        body: JSON.stringify({ title: "Updated Step 1", stepOrder: 2 }),
      },
    );
    expect(patchRes.status).toBe(200);
    expect(
      (
        (await patchRes.json()) as {
          capture: { title: string; stepOrder: number };
        }
      ).capture,
    ).toMatchObject({ title: "Updated Step 1", stepOrder: 2 });

    // 7) GET /api/captures/:captureId/file (#4): attachment vs inline=1 + headers + abort cancel
    const fileAttachRes = await capApp.request(
      `/api/captures/${capture.id}/file`,
      { headers: { cookie: viewerCookie } },
    );
    expect(fileAttachRes.status).toBe(200);
    expect(fileAttachRes.headers.get("content-type")).toBe("image/png");
    expect(fileAttachRes.headers.get("content-length")).toBe(
      String(TINY_PNG.byteLength),
    );
    expect(fileAttachRes.headers.get("content-disposition")).toContain(
      "attachment;",
    );
    expect(fileAttachRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fileAttachRes.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(
      Buffer.from(await fileAttachRes.arrayBuffer()).equals(TINY_PNG),
    ).toBe(true);

    const fileInlineRes = await capApp.request(
      `/api/captures/${capture.id}/file?inline=1`,
      { headers: { cookie: viewerCookie } },
    );
    expect(fileInlineRes.status).toBe(200);
    expect(fileInlineRes.headers.get("content-disposition")).toContain(
      "inline;",
    );
    await fileInlineRes.body?.cancel();
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelSpy).toHaveBeenCalled();

    // Cross-workspace Beta gets 404 & PAT gets 403
    expect(
      (
        await capApp.request(`/api/captures/${capture.id}/file`, {
          headers: { cookie: betaOwnerCookie },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await capApp.request(`/api/captures/${capture.id}/file`, {
          headers: { authorization: `Bearer ${patReadToken}` },
        })
      ).status,
    ).toBe(403);

    // 8) DELETE endpoints (#37 missing query -> 400, #37 query delete, #40 param delete, #5 file delete)
    expect(
      (
        await capApp.request(
          `/api/projects/${projectId}/brands/${brandId}/captures`,
          { method: "DELETE", headers: { cookie: editorCookie } },
        )
      ).status,
    ).toBe(400);

    // Delete via #37 (?captureId=)
    const del37Res = await capApp.request(
      `/api/projects/${projectId}/brands/${brandId}/captures?captureId=${capture.id}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(del37Res.status).toBe(200);
    expect(await del37Res.json()).toEqual({ deleted: true });

    // Upload two more captures to test #40 and #5
    const uploadTwo = async () => {
      const f = new FormData();
      f.append(
        "file",
        new File([TINY_PNG], "extra.png", { type: "image/png" }),
      );
      const r = await capApp.request(
        `/api/projects/${projectId}/brands/${brandId}/captures`,
        { method: "POST", headers: { cookie: editorCookie }, body: f },
      );
      expect(r.status).toBe(201);
      return ((await r.json()) as { capture: { id: string } }).capture.id;
    };

    const capId40 = await uploadTwo();
    const del40Res = await capApp.request(
      `/api/projects/${projectId}/brands/${brandId}/captures/${capId40}`,
      { method: "DELETE", headers: { cookie: editorCookie } },
    );
    expect(del40Res.status).toBe(200);
    expect(await del40Res.json()).toEqual({ deleted: true });

    const capId5 = await uploadTwo();
    expect(
      (
        await capApp.request(`/api/captures/${capId5}/file`, {
          method: "DELETE",
          headers: { cookie: viewerCookie },
        })
      ).status,
    ).toBe(403);
    const del5Res = await capApp.request(`/api/captures/${capId5}/file`, {
      method: "DELETE",
      headers: { cookie: editorCookie },
    });
    expect(del5Res.status).toBe(200);
    expect(await del5Res.json()).toEqual({ deleted: true });
  });

  // =========================================================================
  // 7. P0.1 Regression: ?sync=1 never claims/strands another workspace's job
  //    and cleanly waits if a concurrent worker claims its own job first
  // =========================================================================
  it("claims only its own job by id in ?sync=1 without stranding pre-existing cross-workspace queued jobs, and waits if a worker claims first", async () => {
    // Seed Treg secrets for BOTH Workspace Beta and Workspace Alpha
    await upsertConnectorSecret(
      db,
      WS_BETA,
      {
        secretKey: TREG_SECRET_KEY,
        provider: "treg",
        token: "treg_live_beta_isolated_secret_4321",
      },
      VAULT_OPTS,
    );
    await upsertConnectorSecret(
      db,
      WS_ALPHA,
      { secretKey: TREG_SECRET_KEY, provider: "treg", token: TEST_TREG_TOKEN },
      VAULT_OPTS,
    );

    const { id: betaProjId, brands: betaBrands } = await createProject(
      db,
      WS_BETA,
      {
        name: "Beta Queued Paid Project",
        country: "FR",
        brands: [
          {
            domain: "hellobank.fr",
            name: "Hello bank!",
            overrides: { metaPageId: "333444555666" },
          },
        ],
      },
    );
    const betaBrandId = betaBrands[0]?.id ?? "";

    const { id: alphaProjId, brands: alphaBrands } = await createProject(
      db,
      WS_ALPHA,
      {
        name: "Alpha Sync Paid Project",
        country: "FR",
        brands: [
          {
            domain: "boursobank.com",
            name: "BoursoBank",
            overrides: { metaPageId: "777888999000" },
          },
        ],
      },
    );
    const alphaBrandId = alphaBrands[0]?.id ?? "";

    // 1. Workspace Beta enqueues an older paid job via default 202 queued mode
    const betaQuoteRes = await app.request(
      `/api/projects/${betaProjId}/enrich/treg/quote`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: betaOwnerCookie,
        },
        body: JSON.stringify({ brandIds: [betaBrandId] }),
      },
    );
    expect(betaQuoteRes.status).toBe(200);
    const { quote: betaQuote } = (await betaQuoteRes.json()) as {
      quote: { approvalTokenId: string };
    };

    const betaQueuedRes = await app.request(
      `/api/projects/${betaProjId}/enrich/treg/execute`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: betaOwnerCookie,
        },
        body: JSON.stringify({
          approvalTokenId: betaQuote.approvalTokenId,
          brandIds: [betaBrandId],
        }),
      },
    );
    expect(betaQueuedRes.status).toBe(202);
    const betaQueuedBody = (await betaQueuedRes.json()) as {
      result: { runId: string; status: string };
    };
    const [betaAttempt] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.runId, betaQueuedBody.result.runId))
      .limit(1);
    const betaJobId = betaAttempt?.pgBossJobId ?? "";
    expect(betaJobId).toBeTruthy();

    // 2. Workspace Alpha executes ?sync=1 while Beta's older job is at the head of the queue
    const alphaQuoteRes = await app.request(
      `/api/projects/${alphaProjId}/enrich/treg/quote`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ brandIds: [alphaBrandId] }),
      },
    );
    expect(alphaQuoteRes.status).toBe(200);
    const { quote: alphaQuote } = (await alphaQuoteRes.json()) as {
      quote: { approvalTokenId: string };
    };

    tregRequests = [];
    tregResponder = () => makeOkTregAdsResponse("10000");

    const alphaSyncRes = await app.request(
      `/api/projects/${alphaProjId}/enrich/treg/execute?sync=1`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({
          approvalTokenId: alphaQuote.approvalTokenId,
          brandIds: [alphaBrandId],
        }),
      },
    );
    expect(alphaSyncRes.status).toBe(200);
    const alphaSyncBody = (await alphaSyncRes.json()) as {
      result: {
        runId: string;
        status: string;
        costStatus: string;
        results: Array<{ brandId: string; status: string }>;
      };
    };
    expect(alphaSyncBody.result.status).toBe("completed");
    expect(alphaSyncBody.result.costStatus).toBe("confirmed");
    expect(alphaSyncBody.result.results).toHaveLength(1);
    expect(alphaSyncBody.result.results[0]?.brandId).toBe(alphaBrandId);
    expect(tregRequests).toHaveLength(1);

    // Beta's pre-existing queued job MUST remain strictly untouched (`state === "created"`, not active/stranded!)
    const betaJobAfterAlphaSync = await boss.getJobById<TregPaidJobPayload>(
      TREG_PAID_QUEUE_NAME,
      betaJobId,
      { includeArchive: true },
    );
    expect(betaJobAfterAlphaSync).not.toBeNull();
    expect(betaJobAfterAlphaSync?.state).toBe("created");
    expect(betaJobAfterAlphaSync?.startedOn).toBeNull();

    // Alpha's own job MUST be completed
    const [alphaAttempt] = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.runId, alphaSyncBody.result.runId))
      .limit(1);
    const alphaJobId = alphaAttempt?.pgBossJobId ?? "";
    const alphaJobAfterSync = await boss.getJobById<TregPaidJobPayload>(
      TREG_PAID_QUEUE_NAME,
      alphaJobId,
      { includeArchive: true },
    );
    expect(alphaJobAfterSync?.state).toBe("completed");

    // A worker can still cleanly fetch and execute Beta's untouched queued job!
    const fetchedBetaJobs =
      await boss.fetch<TregPaidJobPayload>(TREG_PAID_QUEUE_NAME);
    expect(fetchedBetaJobs).toHaveLength(1);
    expect(fetchedBetaJobs[0]?.id).toBe(betaJobId);
    const betaExecResult = await executePaidRunJob(
      harness.pool,
      fetchedBetaJobs[0]?.data as TregPaidJobPayload,
      {
        boss,
        expectedJobId: betaJobId,
        transport: {
          async callTreg(req) {
            tregRequests.push(req);
            return makeOkTregAdsResponse("10000");
          },
        },
        vaultOptions: VAULT_OPTS,
        priceFetcher: FIXED_PRICE_FETCHER,
      },
    );
    await boss.complete(TREG_PAID_QUEUE_NAME, betaJobId);
    expect(betaExecResult.status).toBe("completed");
    expect(tregRequests).toHaveLength(2);

    // 3. Race case: a background worker claims Alpha's job right after enqueue commit
    //    before the API sync handler transitions `created -> active`.
    //    The API must wait/poll for the worker and return 200 { result } with ZERO
    //    duplicate HTTP calls and NO spurious 409 error.
    const { id: alphaRaceProjId, brands: raceBrands } = await createProject(
      db,
      WS_ALPHA,
      {
        name: "Alpha Worker Race Project",
        country: "FR",
        brands: [
          {
            domain: "axabanque.fr",
            name: "AXA Banque",
            overrides: { metaPageId: "121212121212" },
          },
        ],
      },
    );
    const raceBrandId = raceBrands[0]?.id ?? "";

    const workerPromises: Array<Promise<void>> = [];
    const raceBoss: PaidBossProducer = {
      send: (name, data, options) => boss.send(name, data, options),
      cancel: (name, id, options) => boss.cancel(name, id, options),
      async getJobById<T>(
        name: string,
        id: string,
        options?: Parameters<NonNullable<PaidBossProducer["getJobById"]>>[2],
      ) {
        // Simulate a background worker claiming & executing the job right before
        // the API's sync claim runs (only once for the initial inspection call).
        if (workerPromises.length === 0) {
          const [claimed] =
            await boss.fetch<TregPaidJobPayload>(TREG_PAID_QUEUE_NAME);
          if (claimed && claimed.id === id) {
            workerPromises.push(
              (async () => {
                await new Promise((r) => setTimeout(r, 40));
                await executePaidRunJob(harness.pool, claimed.data, {
                  boss,
                  expectedJobId: claimed.id,
                  transport: {
                    async callTreg(req) {
                      tregRequests.push(req);
                      return makeOkTregAdsResponse("10000");
                    },
                  },
                  vaultOptions: VAULT_OPTS,
                  priceFetcher: FIXED_PRICE_FETCHER,
                });
                await boss.complete(TREG_PAID_QUEUE_NAME, claimed.id);
              })(),
            );
          }
        }
        return boss.getJobById<T>(name, id, options);
      },
    };

    const raceApp = buildTestApp({ boss: raceBoss });
    const raceQuoteRes = await raceApp.request(
      `/api/projects/${alphaRaceProjId}/enrich/treg/quote`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({ brandIds: [raceBrandId] }),
      },
    );
    expect(raceQuoteRes.status).toBe(200);
    const { quote: raceQuote } = (await raceQuoteRes.json()) as {
      quote: { approvalTokenId: string };
    };

    tregRequests = [];
    const raceSyncRes = await raceApp.request(
      `/api/projects/${alphaRaceProjId}/enrich/treg/execute?sync=1`,
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: ownerCookie },
        body: JSON.stringify({
          approvalTokenId: raceQuote.approvalTokenId,
          brandIds: [raceBrandId],
        }),
      },
    );
    await Promise.all(workerPromises);

    expect(raceSyncRes.status).toBe(200);
    const raceSyncBody = (await raceSyncRes.json()) as {
      result: {
        status: string;
        costStatus: string;
        results: Array<{ brandId: string; status: string }>;
      };
    };
    expect(raceSyncBody.result.status).toBe("completed");
    expect(raceSyncBody.result.costStatus).toBe("confirmed");
    expect(raceSyncBody.result.results).toHaveLength(1);
    expect(raceSyncBody.result.results[0]?.brandId).toBe(raceBrandId);
    // Exactly 1 outbound Treg HTTP call (the worker) — zero duplicate execution!
    expect(tregRequests).toHaveLength(1);
  });
});
