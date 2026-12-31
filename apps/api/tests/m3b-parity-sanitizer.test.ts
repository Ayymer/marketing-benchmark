import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AgentHubError,
  createInMemoryStorageProvider,
  type SafeFetchPort,
  sanitizeAgentOutput,
  type UrlValidatorPort,
} from "@perca/core";
import { type AppDb, createAppDb, PERCA_MIGRATIONS_DIR } from "@perca/core/db";
import { campaigns, collectorCache } from "@perca/core/db/schema";
import { SsrfBlockedError } from "@perca/core/net";
import {
  ensurePaidExecutionQueue,
  type PaidBossProducer,
  type TregPaidTransport,
  type TregPaidTransportResponse,
  type TregPriceFetcher,
} from "@perca/core/paid";
import type { HealthResponse } from "@perca/core/shared";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { eq } from "drizzle-orm";
import { hc } from "hono/client";
import type PgBoss from "pg-boss";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import {
  type AppType,
  createApp,
  createAuth,
  app as defaultExportedApp,
  HttpError,
  requireCapability,
  requirePrincipal,
} from "../src/app.js";
import { seedOwner } from "../src/cli/seed-owner.js";
import { makeAdDetailsCacheKey } from "../src/treg/ad-details.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.resolve(
  __dirname,
  "../../../docs/m0-http-contract-manifest.md",
);

const TEST_VAULT_KEY_HEX = "ab".repeat(32);
const TEST_TREG_TOKEN = "treg_live_m3b3_parity_secret_token_987654";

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

function parseManifestHandlers(markdown: string): Array<{
  num: number;
  method: string;
  legacyPath: string;
  honoPath: string;
}> {
  const rowRe =
    /^\|\s*(\d+)\s*\|\s*`(GET|POST|PUT|PATCH|DELETE)`\s*\|\s*`([^`]+)`\s*\|/gm;
  const entries: Array<{
    num: number;
    method: string;
    legacyPath: string;
    honoPath: string;
  }> = [];

  for (const match of markdown.matchAll(rowRe)) {
    const num = Number.parseInt(match[1] ?? "0", 10);
    const method = match[2] ?? "";
    const legacyPath = match[3] ?? "";
    const honoPath = legacyPath.replace(/\[([^\]]+)\]/g, ":$1");
    entries.push({ num, method, legacyPath, honoPath });
  }
  return entries;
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
  const cookie = extractCookieHeader(res);
  expect(cookie).toContain("better-auth.session_token=");
  return cookie;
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
        throw new SsrfBlockedError(rawUrl, `Private host blocked: ${host}`);
      }
      return {
        href: parsed.href,
      };
    },
  };
}

function makeMockSafeFetchForPng(): SafeFetchPort {
  return async () => ({
    ok: true,
    status: 200,
    headers: { "content-type": "image/png" },
    contentType: "image/png",
    text: "",
    buffer: TINY_PNG,
    byteLength: TINY_PNG.byteLength,
    isBinary: true,
    truncated: false,
  });
}

describe("M3b-3 — Programmatic 99-Handler Manifest Parity, AppType RPC & Expanded Sanitizer Gate", () => {
  describe("1. Programmatic 99-Handler Contract Manifest Parity", () => {
    it("matches 99/99 manifest handlers and all M3 additive routes on default createApp() & exported app", () => {
      const markdown = fs.readFileSync(MANIFEST_PATH, "utf8");
      const manifestHandlers = parseManifestHandlers(markdown);

      expect(manifestHandlers).toHaveLength(99);
      const countByMethod = manifestHandlers.reduce<Record<string, number>>(
        (acc, entry) => {
          acc[entry.method] = (acc[entry.method] ?? 0) + 1;
          return acc;
        },
        {},
      );
      expect(countByMethod).toEqual({
        GET: 39,
        POST: 27,
        DELETE: 17,
        PATCH: 15,
        PUT: 1,
      });

      const freshApp = createApp();
      for (const candidate of [freshApp, defaultExportedApp]) {
        const registered = new Set(
          candidate.routes
            .filter((r) => r.method !== "ALL")
            .map((r) => `${r.method.toUpperCase()} ${r.path}`),
        );

        // Verify 99/99 exact (METHOD, PATH) parity from docs/m0-http-contract-manifest.md
        const missingManifestRoutes = manifestHandlers
          .map((entry) => `${entry.method} ${entry.honoPath}`)
          .filter((sig) => !registered.has(sig));

        expect(missingManifestRoutes).toEqual([]);

        // Verify all M3 additive routes exist cleanly
        const requiredM3Routes = [
          "GET /health",
          "GET /api/health",
          "POST /api/auth/accept-invite",
          "GET /api/settings/api-keys",
          "POST /api/settings/api-keys",
          "DELETE /api/settings/api-keys/:id",
          "GET /api/settings/invites",
          "POST /api/settings/invites",
          "DELETE /api/settings/invites/:id",
          "POST /api/projects/:id/enrich/treg/reconcile",
          "GET /api/agent/projects/:id/brands/:brandId/libraries/:library",
        ];
        const missingM3Routes = requiredM3Routes.filter(
          (sig) => !registered.has(sig),
        );
        expect(missingM3Routes).toEqual([]);
      }
    });
  });

  describe("2. Preserved Typed AppType Hono RPC Inference", () => {
    it("preserves full compile-time and runtime Hono RPC typing across M3a, Group A, and Group B routes", async () => {
      const freshApp = createApp();
      const client = hc<AppType>("http://localhost", {
        fetch: (input: string | URL | Request, init?: RequestInit) =>
          freshApp.request(input, init),
      });

      // Compile-time checks proving AppType is fully inferred (NOT BlankSchema)
      // M3a routes
      expectTypeOf(client.health.$get).toBeFunction();
      expectTypeOf(client.api.health.$get).toBeFunction();
      expectTypeOf(client.api.auth["accept-invite"].$post).toBeFunction();
      expectTypeOf(client.api.settings["api-keys"].$get).toBeFunction();
      expectTypeOf(client.api.settings["api-keys"].$post).toBeFunction();
      expectTypeOf(
        client.api.settings["api-keys"][":id"].$delete,
      ).toBeFunction();
      expectTypeOf(client.api.settings.invites.$get).toBeFunction();
      expectTypeOf(client.api.settings.invites.$post).toBeFunction();
      expectTypeOf(client.api.settings.invites[":id"].$delete).toBeFunction();

      // Group A routes
      expectTypeOf(client.api.presets.$get).toBeFunction();
      expectTypeOf(client.api.folders.$get).toBeFunction();
      expectTypeOf(client.api.folders.$post).toBeFunction();
      expectTypeOf(client.api.projects.$get).toBeFunction();
      expectTypeOf(client.api.projects.$post).toBeFunction();
      expectTypeOf(client.api.projects[":id"].$get).toBeFunction();
      expectTypeOf(client.api.projects[":id"].export.$get).toBeFunction();
      expectTypeOf(
        client.api.projects[":id"].enrich.treg.quote.$post,
      ).toBeFunction();
      expectTypeOf(
        client.api.projects[":id"].enrich.treg.execute.$post,
      ).toBeFunction();
      expectTypeOf(
        client.api.projects[":id"].enrich.treg.reconcile.$post,
      ).toBeFunction();
      expectTypeOf(client.api.media.cache.$post).toBeFunction();
      expectTypeOf(client.api.media[":assetId"].$get).toBeFunction();
      expectTypeOf(client.api.captures[":captureId"].file.$get).toBeFunction();
      expectTypeOf(client.api.settings.vault.$get).toBeFunction();
      expectTypeOf(client.api.settings.vault.$put).toBeFunction();
      expectTypeOf(client.api.settings.vault.$delete).toBeFunction();

      // Group B routes
      expectTypeOf(
        client.api.projects[":id"].brands[":brandId"].profile.$get,
      ).toBeFunction();
      expectTypeOf(
        client.api.projects[":id"].brands[":brandId"].campaigns.$get,
      ).toBeFunction();
      expectTypeOf(
        client.api.projects[":id"].brands[":brandId"].campaigns[":campaignId"][
          "enrich-reach"
        ].$post,
      ).toBeFunction();
      expectTypeOf(
        client.api.projects[":id"]["swipe-boards"].$get,
      ).toBeFunction();
      expectTypeOf(
        client.api.projects[":id"]["swipe-boards"][":boardId"].items.$post,
      ).toBeFunction();
      expectTypeOf(client.api.projects[":id"].tarifs.$get).toBeFunction();
      expectTypeOf(
        client.api.projects[":id"].tarifs.monetization.$get,
      ).toBeFunction();
      expectTypeOf(client.api.agent.projects.$get).toBeFunction();
      expectTypeOf(
        client.api.agent.projects[":id"].brands[":brandId"].context.$get,
      ).toBeFunction();
      expectTypeOf(
        client.api.agent.projects[":id"].brands[":brandId"].libraries[
          ":library"
        ].$get,
      ).toBeFunction();
      expectTypeOf(
        client.api.agent.projects[":id"].brands[":brandId"].drafts.$post,
      ).toBeFunction();

      // Runtime RPC call against typed /health route
      const healthRes = await client.health.$get();
      expect(healthRes.status).toBe(200);
      const healthBody = await healthRes.json();
      expectTypeOf(healthBody).toEqualTypeOf<HealthResponse>();
      expect(healthBody).toEqual({ ok: true, service: "perca-api" });

      // Runtime RPC call against typed /api/health route
      const apiHealthRes = await client.api.health.$get();
      expect(apiHealthRes.status).toBe(200);
      expect(await apiHealthRes.json()).toEqual({
        ok: true,
        service: "perca-api",
      });
    });
  });

  describe("3. End-to-End Default App Interoperability, Sanitizer Leakage Gate, /mcp Auth & P1 Polish", () => {
    let harness: PgTestHarness;
    let db: AppDb;
    let boss: PgBoss;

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
    });

    it("exercises auth, projects, captures, media, swipe boards, tarifs, and agent endpoints end-to-end through default createApp() without registerRoutes", async () => {
      const storage = createInMemoryStorageProvider();
      const app = createApp({
        db,
        pool: harness.pool,
        baseURL: "http://localhost",
        authSecret: "m3b-3-default-interop-secret-0123456789",
        allowPublicSignup: false,
        storage,
        vaultOptions: { env: { PERCA_VAULT_KEY: TEST_VAULT_KEY_HEX } },
        safeFetch: makeMockSafeFetchForPng(),
        urlValidator: makeOfflineUrlValidator(),
        priceFetcher: FIXED_PRICE_FETCHER,
        boss,
        pgBossSchema: harness.pgBossSchema,
      });

      // 1. Seed owner & sign in
      await seedOwner(db, {
        workspaceId: "ws-m3b3-e2e",
        workspaceSlug: "m3b3-e2e",
        workspaceName: "M3b-3 E2E Workspace",
        email: "owner@m3b3.test",
        password: "OwnerPassword123!",
        name: "Owner E2E",
      });
      const ownerCookie = await signIn(
        app,
        "owner@m3b3.test",
        "OwnerPassword123!",
      );

      // Invite & accept an editor through default M3a routes
      const invRes = await app.request("/api/settings/invites", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({ email: "editor@m3b3.test", role: "editor" }),
      });
      expect(invRes.status).toBe(201);
      const { token: inviteToken } = (await invRes.json()) as { token: string };

      const accRes = await app.request("/api/auth/accept-invite", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: inviteToken,
          email: "editor@m3b3.test",
          name: "Editor E2E",
          password: "EditorPassword123!",
        }),
      });
      expect(accRes.status).toBe(201);
      const editorCookie = await signIn(
        app,
        "editor@m3b3.test",
        "EditorPassword123!",
      );

      // Issue an agent PAT
      const patRes = await app.request("/api/settings/api-keys", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "E2E Agent PAT",
          scopes: ["agent:read", "agent:draft"],
        }),
      });
      expect(patRes.status).toBe(201);
      const { token: patToken } = (await patRes.json()) as { token: string };

      // Typed hc<AppType> client works end-to-end against real routes!
      const rpc = hc<AppType>("http://localhost", {
        fetch: (input: string | URL | Request, init?: RequestInit) =>
          app.request(input, init),
      });
      const presetsRpcRes = await rpc.api.presets.$get(
        {},
        { headers: { cookie: editorCookie } },
      );
      expect(presetsRpcRes.status).toBe(200);
      const presetsPayload = await presetsRpcRes.json();
      expect(presetsPayload.presets.length).toBeGreaterThan(0);

      // 2. Group A: Create & read project
      const createProjRes = await app.request("/api/projects", {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "M3b-3 Interop Benchmark",
          brands: [
            {
              name: "Helvetia Bank",
              domain: "helvetia.example.com",
              entryUrl: "https://helvetia.example.com",
              isSubject: true,
            },
          ],
        }),
      });
      expect(createProjRes.status).toBe(201);
      const { id: projectId, brands } = (await createProjRes.json()) as {
        id: string;
        brands: Array<{ id: string; name: string }>;
      };
      const brandId = brands[0]?.id ?? "";

      const patchBrandRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}`,
        {
          method: "PATCH",
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: JSON.stringify({ metaPageId: "1234567890" }),
        },
      );
      expect(patchBrandRes.status).toBe(200);
      expect(brandId).toBeTruthy();

      const detailRes = await app.request(`/api/projects/${projectId}`, {
        headers: { cookie: editorCookie },
      });
      expect(detailRes.status).toBe(200);

      // 3. Group A: Upload & stream capture
      const form = new FormData();
      form.append(
        "file",
        new File([TINY_PNG], "homepage.png", { type: "image/png" }),
      );
      form.append("section", "homepage");
      form.append("title", "Homepage Hero");
      const capUploadRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}/captures`,
        {
          method: "POST",
          headers: { cookie: editorCookie },
          body: form,
        },
      );
      expect(capUploadRes.status).toBe(201);
      const { capture } = (await capUploadRes.json()) as {
        capture: { id: string };
      };

      const capFileRes = await app.request(
        `/api/captures/${capture.id}/file?inline=1`,
        {
          headers: { cookie: editorCookie },
        },
      );
      expect(capFileRes.status).toBe(200);
      expect(capFileRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await capFileRes.arrayBuffer())).toEqual(TINY_PNG);

      // 4. Group A: Cache media (201 fresh, 200 dedup) + byte-range streaming (206)
      const mediaUrl = "https://cdn.example.com/creative-hero.png";
      const mediaFreshRes = await app.request("/api/media/cache", {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ url: mediaUrl, mediaKind: "image" }),
      });
      expect(mediaFreshRes.status).toBe(201);
      const mediaFresh = (await mediaFreshRes.json()) as {
        asset: { id: string; localUrl: string };
        localUrl: string;
        deduplicated: boolean;
      };
      expect(mediaFresh.deduplicated).toBe(false);
      expect(mediaFresh.localUrl).toBe(mediaFresh.asset.localUrl);

      const mediaDupRes = await app.request("/api/media/cache", {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({ url: mediaUrl, mediaKind: "image" }),
      });
      expect(mediaDupRes.status).toBe(200);
      expect(
        ((await mediaDupRes.json()) as { deduplicated: boolean }).deduplicated,
      ).toBe(true);

      const mediaRangeRes = await app.request(
        `/api/media/${mediaFresh.asset.id}`,
        {
          headers: { cookie: editorCookie, range: "bytes=0-7" },
        },
      );
      expect(mediaRangeRes.status).toBe(206);
      expect(mediaRangeRes.headers.get("accept-ranges")).toBe("bytes");
      expect(mediaRangeRes.headers.get("x-content-type-options")).toBe(
        "nosniff",
      );

      // 5. Group B: Swipe board + duplicate pin returns 200 { deduplicated: true }
      const boardRes = await app.request(
        `/api/projects/${projectId}/swipe-boards`,
        {
          method: "POST",
          headers: { cookie: editorCookie, "content-type": "application/json" },
          body: JSON.stringify({ name: "Q1 Creative Board" }),
        },
      );
      expect(boardRes.status).toBe(201);
      const { board } = (await boardRes.json()) as { board: { id: string } };

      const pin1Res = await app.request(
        `/api/projects/${projectId}/swipe-boards/${board.id}/items`,
        {
          method: "POST",
          headers: { cookie: editorCookie, "content-type": "application/json" },
          body: JSON.stringify({
            brandId,
            itemType: "capture",
            refId: capture.id,
            title: "Hero Pin",
          }),
        },
      );
      expect(pin1Res.status).toBe(201);
      expect(
        ((await pin1Res.json()) as { deduplicated: boolean }).deduplicated,
      ).toBe(false);

      const pin2Res = await app.request(
        `/api/projects/${projectId}/swipe-boards/${board.id}/items`,
        {
          method: "POST",
          headers: { cookie: editorCookie, "content-type": "application/json" },
          body: JSON.stringify({
            brandId,
            itemType: "capture",
            refId: capture.id,
            title: "Hero Pin",
          }),
        },
      );
      expect(pin2Res.status).toBe(200);
      expect(
        ((await pin2Res.json()) as { deduplicated: boolean }).deduplicated,
      ).toBe(true);

      // 6. Group B: Tarifs schedule + monetization report
      const tarifRes = await app.request(`/api/projects/${projectId}/tarifs`, {
        method: "POST",
        headers: { cookie: editorCookie, "content-type": "application/json" },
        body: JSON.stringify({
          brandId,
          bankName: "Helvetia Bank",
          offerName: "Standard Metal",
          monthlySubscriptionEur: 9.9,
          fxPaymentPct: 0,
        }),
      });
      expect(tarifRes.status).toBe(201);

      const monetizationRes = await app.request(
        `/api/projects/${projectId}/tarifs/monetization`,
        {
          headers: { cookie: editorCookie },
        },
      );
      expect(monetizationRes.status).toBe(200);

      // 7. Group B: Agent Hub via PAT (projects, context, draft submit, library read)
      const agentProjectsRes = await app.request("/api/agent/projects", {
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(agentProjectsRes.status).toBe(200);

      const agentContextRes = await app.request(
        `/api/agent/projects/${projectId}/brands/${brandId}/context`,
        { headers: { authorization: `Bearer ${patToken}` } },
      );
      expect(agentContextRes.status).toBe(200);

      const agentDraftRes = await app.request(
        `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${patToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            target: "external_comms",
            payload: {
              title: "Helvetia launches instant SEPA",
              category: "press",
              summary: "Instant SEPA transfers enabled across EU accounts.",
              sourceUrl: "https://helvetia.example.com/news/sepa",
            },
            citations: [
              {
                label: "Press release",
                url: "https://helvetia.example.com/news/sepa",
              },
            ],
          }),
        },
      );
      expect(agentDraftRes.status).toBe(201);

      const agentLibRes = await app.request(
        `/api/agent/projects/${projectId}/brands/${brandId}/libraries/external_comms`,
        { headers: { authorization: `Bearer ${patToken}` } },
      );
      expect(agentLibRes.status).toBe(200);
      const agentLibBody = (await agentLibRes.json()) as {
        library: string;
        items: Array<{ title: string }>;
      };
      expect(agentLibBody.library).toBe("external_comms");
      expect(
        agentLibBody.items.some(
          (item) => item.title === "Helvetia launches instant SEPA",
        ),
      ).toBe(true);
    });

    it("enforces expanded sanitizeAgentOutput() leakage gate across /api/agent/** responses, Zod validation errors, and service errors", async () => {
      const storage = createInMemoryStorageProvider();

      // Synthetic secret canary values representing every forbidden artifact class
      const canaryPat = "prc_pat_CanaryLeakCheckToken1234567890abcdef";
      const canaryBetterAuthSecret = "better_auth_canary_supersecret_value_99";
      const canaryS3Secret = "s3_secret_access_key_canary_value_88";
      const canaryAwsSecret = "aws_secret_access_key_canary_value_77";
      const canaryDbPass = "DbCanarySuperPass55";
      const canaryDbUrl = `postgresql://perca_admin:${canaryDbPass}@db.internal:5432/perca_prod`;
      const canaryWrappedDek = "d3JhcHBlZC1kZWstY2FuYXJ5LWI2NA==";
      const canaryCiphertext = "Y2lwaGVydGV4dC1jYW5hcnktYjY0";
      const canaryIv = "aXYtY2FuYXJ5LWI2NA==";
      const canaryAuthTag = "YXV0aC10YWctY2FuYXJ5LWI2NA==";
      const canaryFingerprint = "a".repeat(64);
      const canaryKeyHash = "b".repeat(64);
      const canaryTokenHash = "c".repeat(64);
      const canaryLocalRelPath = "captures/ws_secret/canary_local_file.png";
      const canaryStoredRelPath = "media/ws_secret/canary_stored_blob.bin";
      const canaryAmzSig = "deadbeefcafe0123456789abcdef9876543210";
      const canaryAmzCred =
        "AKIAIOSFODNN7CANARY/20261230/eu-west-1/s3/aws4_request";
      const canaryAmzToken = "FwoGZXIvYXdzECanarySessionTokenXYZ";
      const canarySignedUrl =
        `https://r2.example.com/perca/asset.png?X-Amz-Signature=${canaryAmzSig}` +
        `&X-Amz-Credential=${encodeURIComponent(canaryAmzCred)}` +
        `&X-Amz-Security-Token=${canaryAmzToken}&v=1`;

      const app = createApp({
        db,
        pool: harness.pool,
        baseURL: "http://localhost",
        authSecret: "m3b-3-sanitizer-test-secret-0123456789",
        allowPublicSignup: false,
        storage,
        vaultOptions: { env: { PERCA_VAULT_KEY: TEST_VAULT_KEY_HEX } },
        safeFetch: makeMockSafeFetchForPng(),
        urlValidator: makeOfflineUrlValidator(),
        registerRoutes(honoApp) {
          // Synthetic service-error route under /api/agent/** to exercise handleAppError
          // with every single forbidden key and secret pattern in message + details
          honoApp.get(
            "/api/agent/test-service-error",
            requireCapability("agent:read"),
            () => {
              throw new AgentHubError(
                "INVALID_INPUT",
                [
                  `path=/var/data/perca/${canaryLocalRelPath}`,
                  `pat=${canaryPat}`,
                  `BETTER_AUTH_SECRET=${canaryBetterAuthSecret}`,
                  `S3_SECRET_ACCESS_KEY=${canaryS3Secret}`,
                  `AWS_SECRET_ACCESS_KEY=${canaryAwsSecret}`,
                  `DATABASE_URL=${canaryDbUrl}`,
                  `signed=${canarySignedUrl}`,
                  `fp=${canaryFingerprint}`,
                ].join(" | "),
                500,
                {
                  localRelPath: `/Users/alice/${canaryLocalRelPath}`,
                  local_rel_path: `/var/data/${canaryLocalRelPath}`,
                  stored_rel_path: `/var/data/${canaryStoredRelPath}`,
                  wrappedDekB64: canaryWrappedDek,
                  wrapped_dek_b64: canaryWrappedDek,
                  ciphertext_b64: canaryCiphertext,
                  iv_b64: canaryIv,
                  auth_tag_b64: canaryAuthTag,
                  fingerprint_sha256: canaryFingerprint,
                  key_hash_sha256: canaryKeyHash,
                  token_hash_sha256: canaryTokenHash,
                  BETTER_AUTH_SECRET: canaryBetterAuthSecret,
                  S3_SECRET_ACCESS_KEY: canaryS3Secret,
                  AWS_SECRET_ACCESS_KEY: canaryAwsSecret,
                  DATABASE_URL: canaryDbUrl,
                  signedUrl: canarySignedUrl,
                },
              );
            },
          );
          honoApp.get(
            "/api/agent/test-http-error",
            requireCapability("agent:read"),
            () => {
              throw new HttpError(
                400,
                "BAD_AGENT_INPUT",
                `Invalid ref ${canarySignedUrl} with ${canaryPat} and ${canaryDbUrl}`,
                {
                  localRelPath: canaryLocalRelPath,
                  stored_rel_path: canaryStoredRelPath,
                  wrapped_dek_b64: canaryWrappedDek,
                  ciphertext_b64: canaryCiphertext,
                  iv_b64: canaryIv,
                  auth_tag_b64: canaryAuthTag,
                  key_hash_sha256: canaryKeyHash,
                  token_hash_sha256: canaryTokenHash,
                },
              );
            },
          );
        },
      });

      await seedOwner(db, {
        workspaceId: "ws-m3b3-sanitize",
        workspaceSlug: "m3b3-sanitize",
        workspaceName: "Sanitizer Gate Workspace",
        email: "owner@sanitize.test",
        password: "OwnerPassword123!",
        name: "Sanitizer Owner",
      });
      const ownerCookie = await signIn(
        app,
        "owner@sanitize.test",
        "OwnerPassword123!",
      );

      // Populate real vault secret, invite, PAT, project, capture, cached media, and external comms
      const vaultPutRes = await app.request("/api/settings/vault", {
        method: "PUT",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          secretKey: "treg_api_token",
          token: TEST_TREG_TOKEN,
        }),
      });
      expect(vaultPutRes.status).toBe(200);

      const invRes = await app.request("/api/settings/invites", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          email: "invited@sanitize.test",
          role: "viewer",
        }),
      });
      expect(invRes.status).toBe(201);

      const patRes = await app.request("/api/settings/api-keys", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Sanitizer Gate PAT",
          scopes: ["agent:read", "agent:draft"],
        }),
      });
      expect(patRes.status).toBe(201);
      const { token: livePatToken } = (await patRes.json()) as {
        token: string;
      };

      const projRes = await app.request("/api/projects", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "Sanitizer Gate Project",
          brands: [
            {
              name: "VaultBrand",
              domain: "vaultbrand.example.com",
              entryUrl: "https://vaultbrand.example.com",
              isSubject: true,
            },
          ],
        }),
      });
      expect(projRes.status).toBe(201);
      const { id: projectId, brands } = (await projRes.json()) as {
        id: string;
        brands: Array<{ id: string }>;
      };
      const brandId = brands[0]?.id ?? "";

      const patchBrandRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}`,
        {
          method: "PATCH",
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: JSON.stringify({ metaPageId: "1234567890" }),
        },
      );
      expect(patchBrandRes.status).toBe(200);

      // Upload a capture (persists local_rel_path in DB) and cache a media asset (persists stored_rel_path in DB)
      const capForm = new FormData();
      capForm.append(
        "file",
        new File([TINY_PNG], "capture.png", { type: "image/png" }),
      );
      capForm.append("section", "homepage");
      const capRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}/captures`,
        { method: "POST", headers: { cookie: ownerCookie }, body: capForm },
      );
      expect(capRes.status).toBe(201);

      const mediaRes = await app.request("/api/media/cache", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          url: "https://cdn.example.com/sanitize-target.png",
          mediaKind: "image",
        }),
      });
      expect(mediaRes.status).toBe(201);

      // Submit an agent draft whose summary & sourceUrl embed signed S3 params, PAT, DATABASE_URL, and env secrets
      const draftRes = await app.request(
        `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${livePatToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            target: "external_comms",
            payload: {
              title: "Leakage Gate Draft",
              category: "press",
              summary: [
                `Token ${canaryPat}`,
                `BETTER_AUTH_SECRET=${canaryBetterAuthSecret}`,
                `S3_SECRET_ACCESS_KEY=${canaryS3Secret}`,
                `AWS_SECRET_ACCESS_KEY=${canaryAwsSecret}`,
                `DATABASE_URL=${canaryDbUrl}`,
                `Asset ${canarySignedUrl}`,
              ].join(" "),
              sourceUrl: canarySignedUrl,
            },
            citations: [{ label: "Signed source", url: canarySignedUrl }],
          }),
        },
      );
      expect(draftRes.status).toBe(201);

      const forbiddenKeysInAgentSuccess = [
        "localRelPath",
        "local_rel_path",
        "stored_rel_path",
        "wrappedDekB64",
        "wrapped_dek_b64",
        "ciphertext_b64",
        "iv_b64",
        "auth_tag_b64",
        "fingerprint_sha256",
        "key_hash_sha256",
        "token_hash_sha256",
      ];

      const forbiddenSecretValues = [
        TEST_TREG_TOKEN,
        livePatToken,
        canaryPat,
        canaryBetterAuthSecret,
        canaryS3Secret,
        canaryAwsSecret,
        canaryDbPass,
        canaryWrappedDek,
        canaryCiphertext,
        canaryIv,
        canaryAuthTag,
        canaryFingerprint,
        canaryKeyHash,
        canaryTokenHash,
        canaryAmzSig,
        canaryAmzCred,
        encodeURIComponent(canaryAmzCred),
        canaryAmzToken,
        "X-Amz-Signature",
        "X-Amz-Credential",
        "X-Amz-Security-Token",
      ];

      // A. Check all /api/agent/** success responses
      const agentResponses = [
        await draftRes.text(),
        await (
          await app.request("/api/agent/projects", {
            headers: { authorization: `Bearer ${livePatToken}` },
          })
        ).text(),
        await (
          await app.request(
            `/api/agent/projects/${projectId}/brands/${brandId}/context`,
            { headers: { authorization: `Bearer ${livePatToken}` } },
          )
        ).text(),
        await (
          await app.request(
            `/api/agent/projects/${projectId}/brands/${brandId}/libraries/external_comms`,
            { headers: { authorization: `Bearer ${livePatToken}` } },
          )
        ).text(),
      ];

      for (const bodyText of agentResponses) {
        for (const forbiddenKey of forbiddenKeysInAgentSuccess) {
          expect(bodyText).not.toContain(forbiddenKey);
        }
        for (const secretVal of forbiddenSecretValues) {
          expect(bodyText).not.toContain(secretVal);
        }
      }

      // B. Check Zod validation error on /api/agent/**/drafts (including invalid discriminator echoing secrets)
      const zodErrRes = await app.request(
        `/api/agent/projects/${projectId}/brands/${brandId}/drafts`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${livePatToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            target: `invalid_${canaryPat}_${canaryDbUrl}_${canarySignedUrl}`,
            payload: {},
          }),
        },
      );
      expect(zodErrRes.status).toBe(400);
      const zodErrText = await zodErrRes.text();
      expect(zodErrText).toContain("VALIDATION_ERROR");
      for (const secretVal of forbiddenSecretValues) {
        expect(zodErrText).not.toContain(secretVal);
      }

      // C. Check service errors (AgentHubError & HttpError) on /api/agent/**
      for (const errPath of [
        "/api/agent/test-service-error",
        "/api/agent/test-http-error",
      ]) {
        const errRes = await app.request(errPath, {
          headers: { authorization: `Bearer ${livePatToken}` },
        });
        expect(errRes.status).toBeGreaterThanOrEqual(400);
        const errText = await errRes.text();
        for (const secretVal of [
          ...forbiddenSecretValues,
          canaryLocalRelPath,
          canaryStoredRelPath,
        ]) {
          expect(errText).not.toContain(secretVal);
        }
      }

      // D. Direct unit gate on sanitizeAgentOutput() across every forbidden key & pattern
      const sanitizedDirect = sanitizeAgentOutput({
        localRelPath: `/var/data/${canaryLocalRelPath}`,
        local_rel_path: `/var/data/${canaryLocalRelPath}`,
        stored_rel_path: `/var/data/${canaryStoredRelPath}`,
        wrappedDekB64: canaryWrappedDek,
        wrapped_dek_b64: canaryWrappedDek,
        ciphertext_b64: canaryCiphertext,
        iv_b64: canaryIv,
        auth_tag_b64: canaryAuthTag,
        fingerprint_sha256: canaryFingerprint,
        key_hash_sha256: canaryKeyHash,
        token_hash_sha256: canaryTokenHash,
        BETTER_AUTH_SECRET: canaryBetterAuthSecret,
        S3_SECRET_ACCESS_KEY: canaryS3Secret,
        AWS_SECRET_ACCESS_KEY: canaryAwsSecret,
        DATABASE_URL: canaryDbUrl,
        patInText: `Bearer ${canaryPat} and ${canaryDbUrl}`,
        signedUrl: canarySignedUrl,
        assetUrl: canarySignedUrl,
      });
      const sanitizedJson = JSON.stringify(sanitizedDirect);
      for (const secretVal of [
        ...forbiddenSecretValues,
        canaryLocalRelPath,
        canaryStoredRelPath,
      ]) {
        expect(sanitizedJson).not.toContain(secretVal);
      }
      // Sensitive key `signedUrl` is fully redacted while normal URL keys preserve non-sensitive params and strip X-Amz-*
      expect(sanitizedDirect.signedUrl).toBe("[REDACTED]");
      expect(sanitizedDirect.assetUrl).toBe(
        "https://r2.example.com/perca/asset.png?v=1",
      );
    });

    it("executes auth middleware exactly once on /mcp and enforces 400 AMBIGUOUS_AUTH and 401 unauthenticated", async () => {
      const auth = createAuth({
        db,
        secret: "m3b-3-mcp-single-auth-secret-0123456789",
        baseURL: "http://localhost",
        allowPublicSignup: false,
      });
      const getSessionSpy = vi.spyOn(auth.api, "getSession");

      const app = createApp({
        db,
        pool: harness.pool,
        auth,
        baseURL: "http://localhost",
        allowPublicSignup: false,
        registerRoutes(honoApp) {
          honoApp.post("/mcp", requireCapability("agent:read"), (c) =>
            c.json({ ok: true, workspaceId: requirePrincipal(c).workspaceId }),
          );
          honoApp.post("/mcp/tools", requireCapability("agent:read"), (c) =>
            c.json({ ok: true, workspaceId: requirePrincipal(c).workspaceId }),
          );
        },
      });

      await seedOwner(db, {
        workspaceId: "ws-m3b3-mcp",
        workspaceSlug: "m3b3-mcp",
        workspaceName: "MCP Single Auth Workspace",
        email: "owner@mcp.test",
        password: "OwnerPassword123!",
        name: "MCP Owner",
      });
      const ownerCookie = await signIn(
        app,
        "owner@mcp.test",
        "OwnerPassword123!",
      );

      // 1. Unauthenticated /mcp -> 401 UNAUTHENTICATED
      getSessionSpy.mockClear();
      const unauthRes = await app.request("/mcp", { method: "POST" });
      expect(unauthRes.status).toBe(401);
      expect(((await unauthRes.json()) as { code: string }).code).toBe(
        "UNAUTHENTICATED",
      );
      expect(getSessionSpy).toHaveBeenCalledTimes(0);

      // 2. Dual credentials on /mcp -> 400 AMBIGUOUS_AUTH before session verification
      getSessionSpy.mockClear();
      const ambigRes = await app.request("/mcp", {
        method: "POST",
        headers: {
          cookie: ownerCookie,
          authorization: "Bearer prc_pat_FakeDualAuthToken1234567890",
        },
      });
      expect(ambigRes.status).toBe(400);
      expect(((await ambigRes.json()) as { code: string }).code).toBe(
        "AMBIGUOUS_AUTH",
      );
      expect(getSessionSpy).toHaveBeenCalledTimes(0);

      // 3. Valid session cookie on /mcp -> 200 and getSession called EXACTLY ONCE (not twice!)
      getSessionSpy.mockClear();
      const okMcpRes = await app.request("/mcp", {
        method: "POST",
        headers: { cookie: ownerCookie },
      });
      expect(okMcpRes.status).toBe(200);
      expect(getSessionSpy).toHaveBeenCalledTimes(1);

      // 4. Valid session cookie on /mcp/tools -> 200 and getSession called EXACTLY ONCE
      getSessionSpy.mockClear();
      const okSubRes = await app.request("/mcp/tools", {
        method: "POST",
        headers: { cookie: ownerCookie },
      });
      expect(okSubRes.status).toBe(200);
      expect(getSessionSpy).toHaveBeenCalledTimes(1);
    });

    it("enforces P1 polish: validates & prefers explicit pgBossSchema and skips campaign revision bump on failed/empty EU DSA lookups", async () => {
      // 1. Invalid pgBossSchema is rejected immediately via assertPgIdentifier
      expect(() =>
        createApp({
          db,
          pool: harness.pool,
          pgBossSchema: "pgboss; DROP TABLE projects",
        }),
      ).toThrow(/Invalid Postgres pg-boss schema/i);

      // 2. Explicit pgBossSchema claims paid job directly without calling boss.getJobById SQL discovery
      const getJobByIdSpy = vi.spyOn(boss, "getJobById");
      let tregResponder: () => TregPaidTransportResponse = () => ({
        ok: true,
        status: 200,
        headers: {},
        text: JSON.stringify({
          body: {
            results: [
              {
                ad_archive_id: "explicit_schema_ad_1",
                snapshot: {
                  title: "Explicit Schema Ad",
                  body: { text: "Direct pgBossSchema claim test" },
                },
              },
            ],
          },
        }),
        latencyMs: 5,
        truncated: false,
        isBinary: false,
      });

      const tregTransport: TregPaidTransport = {
        async callTreg() {
          return tregResponder();
        },
      };

      const app = createApp({
        db,
        pool: harness.pool,
        baseURL: "http://localhost",
        authSecret: "m3b-3-p1-polish-secret-0123456789",
        allowPublicSignup: false,
        vaultOptions: { env: { PERCA_VAULT_KEY: TEST_VAULT_KEY_HEX } },
        priceFetcher: FIXED_PRICE_FETCHER,
        tregTransport,
        boss: boss as PaidBossProducer,
        pgBossSchema: harness.pgBossSchema,
        urlValidator: makeOfflineUrlValidator(),
      });

      await seedOwner(db, {
        workspaceId: "ws-m3b3-p1",
        workspaceSlug: "m3b3-p1",
        workspaceName: "P1 Polish Workspace",
        email: "owner@p1.test",
        password: "OwnerPassword123!",
        name: "P1 Owner",
      });
      const ownerCookie = await signIn(
        app,
        "owner@p1.test",
        "OwnerPassword123!",
      );

      const vaultPutRes = await app.request("/api/settings/vault", {
        method: "PUT",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          secretKey: "treg_api_token",
          token: TEST_TREG_TOKEN,
        }),
      });
      expect(vaultPutRes.status).toBe(200);

      const projRes = await app.request("/api/projects", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: "P1 Polish Project",
          brands: [
            {
              name: "MetaBrand",
              domain: "metabrand.example.com",
              entryUrl: "https://metabrand.example.com",
              metaPageId: "1234567890",
              isSubject: true,
            },
          ],
        }),
      });
      expect(projRes.status).toBe(201);
      const { id: projectId, brands } = (await projRes.json()) as {
        id: string;
        brands: Array<{ id: string }>;
      };
      const brandId = brands[0]?.id ?? "";

      const patchBrandRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}`,
        {
          method: "PATCH",
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: JSON.stringify({ metaPageId: "1234567890" }),
        },
      );
      expect(patchBrandRes.status).toBe(200);

      const quoteRes = await app.request(
        `/api/projects/${projectId}/enrich/treg/quote`,
        {
          method: "POST",
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: JSON.stringify({ brandIds: [brandId] }),
        },
      );
      expect(quoteRes.status).toBe(200);
      const { quote } = (await quoteRes.json()) as {
        quote: { approvalTokenId: string };
      };

      getJobByIdSpy.mockClear();
      const poolQuerySpy = vi.spyOn(harness.pool, "query");
      const execRes = await app.request(
        `/api/projects/${projectId}/enrich/treg/execute?sync=1`,
        {
          method: "POST",
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: JSON.stringify({
            approvalTokenId: quote.approvalTokenId,
            brandIds: [brandId],
          }),
        },
      );
      expect(execRes.status).toBe(200);
      // Explicit pgBossSchema claimed directly via UPDATE "<schema>".job without
      // calling boss.getJobById for SQL discovery (the single getJobById call is
      // executePaidRunJob's active-job fencing check).
      const explicitUpdateRan = poolQuerySpy.mock.calls.some(
        ([sqlText]) =>
          typeof sqlText === "string" &&
          sqlText.includes(`UPDATE "${harness.pgBossSchema}".job`),
      );
      expect(explicitUpdateRan).toBe(true);
      expect(getJobByIdSpy).toHaveBeenCalledTimes(1);
      poolQuerySpy.mockRestore();
      getJobByIdSpy.mockRestore();

      // 3. ad-details.ts: failed AND empty EU DSA lookups must NOT bump campaigns.revision
      const campRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}/campaigns`,
        {
          method: "POST",
          headers: { cookie: ownerCookie, "content-type": "application/json" },
          body: JSON.stringify({
            name: "Revision Guard Meta Campaign",
            channel: "meta",
            ads: [
              {
                adArchiveId: "meta_ad_rev_guard_1",
                headline: "Test Meta Ad",
                body: "Testing revision preservation",
              },
            ],
          }),
        },
      );
      expect(campRes.status).toBe(201);
      const { campaign: createdCamp } = (await campRes.json()) as {
        campaign: { id: string };
      };

      // Attach a Meta Ad Archive ID onto the campaign so EU DSA enrichment has a candidate
      await db
        .update(campaigns)
        .set({
          adsJson: [
            {
              adArchiveId: "meta_ad_rev_guard_1",
              headline: "Test Meta Ad",
              body: "Testing revision preservation",
            },
          ],
        })
        .where(eq(campaigns.id, createdCamp.id));

      const readRevision = async () => {
        const [row] = await db
          .select({ revision: campaigns.revision })
          .from(campaigns)
          .where(eq(campaigns.id, createdCamp.id))
          .limit(1);
        return row?.revision;
      };

      const revBefore = await readRevision();
      expect(revBefore).toBeTypeOf("number");

      // Case 3a: Failed lookup (HTTP 500)
      tregResponder = () => ({
        ok: false,
        status: 500,
        headers: {},
        text: "upstream error",
        latencyMs: 5,
        truncated: false,
        isBinary: false,
      });

      const failedEnrichRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}/campaigns/${createdCamp.id}/enrich-reach`,
        { method: "POST", headers: { cookie: ownerCookie } },
      );
      expect(failedEnrichRes.status).toBe(200);
      const failedBody = (await failedEnrichRes.json()) as {
        failedCount: number;
        enrichedCount: number;
        updatedEstimatedReach: boolean;
      };
      expect(failedBody.failedCount).toBe(1);
      expect(failedBody.enrichedCount).toBe(0);
      expect(failedBody.updatedEstimatedReach).toBe(false);
      expect(await readRevision()).toBe(revBefore);

      // Case 3b: Empty payload (HTTP 200 `{}` with zero EU data and zero media backfill)
      tregResponder = () => ({
        ok: true,
        status: 200,
        headers: {},
        text: JSON.stringify({ body: {} }),
        latencyMs: 5,
        truncated: false,
        isBinary: false,
      });

      const emptyEnrichRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}/campaigns/${createdCamp.id}/enrich-reach`,
        { method: "POST", headers: { cookie: ownerCookie } },
      );
      expect(emptyEnrichRes.status).toBe(200);
      const emptyBody = (await emptyEnrichRes.json()) as {
        unavailableCount: number;
        enrichedCount: number;
        updatedEstimatedReach: boolean;
      };
      expect(emptyBody.unavailableCount).toBe(1);
      expect(emptyBody.enrichedCount).toBe(0);
      expect(emptyBody.updatedEstimatedReach).toBe(false);
      expect(await readRevision()).toBe(revBefore);

      // Case 3c: Control — valid EU reach lookup (after clearing cached empty entry) DOES bump revision by 1
      await db
        .delete(collectorCache)
        .where(
          eq(
            collectorCache.cacheKey,
            makeAdDetailsCacheKey("meta_ad_rev_guard_1"),
          ),
        );
      tregResponder = () => ({
        ok: true,
        status: 200,
        headers: {},
        text: JSON.stringify({
          body: {
            aaa_info: {
              eu_total_reach: 42_000,
            },
          },
        }),
        latencyMs: 5,
        truncated: false,
        isBinary: false,
      });

      const okEnrichRes = await app.request(
        `/api/projects/${projectId}/brands/${brandId}/campaigns/${createdCamp.id}/enrich-reach`,
        { method: "POST", headers: { cookie: ownerCookie } },
      );
      expect(okEnrichRes.status).toBe(200);
      expect(await readRevision()).toBe((revBefore ?? 0) + 1);
    });
  });
});
