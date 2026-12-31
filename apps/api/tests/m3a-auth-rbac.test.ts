import {
  buildAgentBrandContext,
  createInMemoryStorageProvider,
  createProject,
  getProjectDetail,
  listAgentProjects,
  type MediaCachePort,
  readCachedMediaAsset,
  readManualCaptureFile,
  renderBattlecardMarkdownExport,
  saveManualCapture,
  submitAgentDraft,
  type UnifiedAgentDraftInput,
} from "@perca/core";
import { type AppDb, createAppDb, PERCA_MIGRATIONS_DIR } from "@perca/core/db";
import {
  authSession,
  cachedMediaAssets,
  campaigns,
  collectorCache,
  workspaceInvites,
  workspaceMembers,
} from "@perca/core/db/schema";
import type { AgentDraftTarget } from "@perca/core/shared";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { and, eq } from "drizzle-orm";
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
  type AgentPrincipal,
  ALL_RBAC_CAPABILITIES,
  createApp,
  HttpError,
  type HumanPrincipal,
  isAuthorized,
  isPatAllowedPath,
  type RbacCapability,
  requireCapability,
  requiredCapabilityForAgentDraftTarget,
  requireOwner,
  requirePrincipal,
  SPOOFABLE_ACTOR_HEADER,
  toAgentAuthContext,
} from "../src/app.js";
import { seedOwner } from "../src/cli/seed-owner.js";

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

function getAllSetCookies(res: Response): string[] {
  if (typeof res.headers.getSetCookie === "function") {
    return res.headers.getSetCookie();
  }
  const single = res.headers.get("set-cookie");
  return single ? [single] : [];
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

describe("M3a — Better Auth, Ambiguous Auth, Session Cookies, RBAC Matrix & Core-Backed HTTP Isolation", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let app: ReturnType<typeof createApp>;

  let ownerCookie: string;
  let editorCookie: string;
  let viewerCookie: string;
  let patReadToken: string;
  let patDraftToken: string;
  let patTarifToken: string;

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

    app = createApp({
      db,
      baseURL: "http://localhost",
      allowPublicSignup: false,
      registerRoutes(honoApp) {
        // Human read routes
        honoApp.get("/api/projects", requireCapability("workspace:read"), (c) =>
          c.json({ ok: true, principal: requirePrincipal(c) }),
        );
        honoApp.get(
          "/api/media/:assetId",
          requireCapability("media:read"),
          (c) => c.json({ ok: true, assetId: c.req.param("assetId") }),
        );
        honoApp.get(
          "/api/captures/:captureId/file",
          requireCapability("media:read"),
          (c) => c.json({ ok: true, captureId: c.req.param("captureId") }),
        );

        // Human write routes (owner + editor)
        honoApp.post(
          "/api/projects",
          requireCapability("workspace:write"),
          (c) => c.json({ ok: true }, 201),
        );
        honoApp.post(
          "/api/projects/:id/runs",
          requireCapability("runs:layer1_trigger"),
          (c) => c.json({ ok: true }, 202),
        );
        honoApp.post(
          "/api/media/cache",
          requireCapability("media:cache_and_sync"),
          (c) => c.json({ ok: true }),
        );
        honoApp.post(
          "/api/projects/:id/drafts/:draftId/accept",
          requireCapability("drafts:review_and_lock"),
          (c) => c.json({ ok: true }),
        );

        // Owner-only privileged routes (Vault, Treg paid/reconcile, media settings)
        honoApp.get(
          "/api/settings/vault",
          requireOwner(),
          requireCapability("settings:vault"),
          (c) => c.json({ ok: true }),
        );
        honoApp.patch(
          "/api/settings/media",
          requireOwner(),
          requireCapability("settings:media_write"),
          (c) => c.json({ ok: true }),
        );
        honoApp.post(
          "/api/projects/:id/enrich/treg/execute",
          requireOwner(),
          requireCapability("treg:paid_and_credentialed"),
          (c) => c.json({ ok: true }),
        );
        honoApp.post(
          "/api/projects/:id/enrich/treg/reconcile",
          requireOwner(),
          requireCapability("treg:paid_and_credentialed"),
          (c) => c.json({ ok: true }),
        );

        // Agent routes (/api/agent/** and /mcp)
        honoApp.get(
          "/api/agent/projects",
          requireCapability("agent:read"),
          (c) => {
            const principal = requirePrincipal(c);
            const authCtx = toAgentAuthContext(principal);
            return c.json({ ok: true, authCtx });
          },
        );
        honoApp.get(
          "/api/agent/projects/:id/brands/:brandId/libraries/:library",
          requireCapability("agent:read"),
          (c) => c.json({ ok: true, library: c.req.param("library") }),
        );
        honoApp.post(
          "/api/agent/projects/:id/brands/:brandId/drafts",
          async (c) => {
            const principal = requirePrincipal(c);
            const body = (await c.req.json()) as {
              target: AgentDraftTarget;
              actor?: string;
            };
            const capability = requiredCapabilityForAgentDraftTarget(
              body.target,
            );
            const decision = isAuthorized(principal, capability, c.req.path);
            if (!decision.allowed) {
              throw new HttpError(403, decision.code, decision.reason);
            }
            const authCtx = toAgentAuthContext(principal);
            return c.json({ ok: true, target: body.target, authCtx }, 201);
          },
        );
        honoApp.get(
          "/api/agent/leaky-error",
          requireCapability("agent:read"),
          () => {
            throw new HttpError(
              500,
              "LEAK_TEST",
              "Failed reading /Users/alice/secrets/vault.json with prc_pat_SecretToken1234567890abcd and postgres://perca:supersecret@127.0.0.1:5432/perca_dev hash 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
              {
                local_rel_path: "/var/data/perca/capture.png",
                key_hash_sha256:
                  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                wrapped_dek_b64: "c2VjcmV0LWRlaw==",
              },
            );
          },
        );
        honoApp.post("/mcp", requireCapability("agent:read"), (c) =>
          c.json({
            ok: true,
            authCtx: toAgentAuthContext(requirePrincipal(c)),
          }),
        );
      },
    });

    // Seed workspace owner + sign in
    await seedOwner(db, {
      workspaceId: "ws_rbac",
      workspaceSlug: "rbac",
      workspaceName: "RBAC Workspace",
      email: "owner@rbac.test",
      password: "owner-password-123",
      name: "Owner User",
    });
    ownerCookie = await signIn(app, "owner@rbac.test", "owner-password-123");

    // Create editor & viewer via real invite flow + sign them in
    const editorInv = (await (
      await app.request("/api/settings/invites", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({ email: "editor@rbac.test", role: "editor" }),
      })
    ).json()) as { token: string };
    await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: editorInv.token,
        email: "editor@rbac.test",
        password: "editor-password-123",
        name: "Editor User",
      }),
    });
    editorCookie = await signIn(app, "editor@rbac.test", "editor-password-123");

    const viewerInv = (await (
      await app.request("/api/settings/invites", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({ email: "viewer@rbac.test", role: "viewer" }),
      })
    ).json()) as { token: string };
    await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: viewerInv.token,
        email: "viewer@rbac.test",
        password: "viewer-password-123",
        name: "Viewer User",
      }),
    });
    viewerCookie = await signIn(app, "viewer@rbac.test", "viewer-password-123");

    // Issue 3 distinct PATs (one per scope)
    const issuePat = async (name: string, scopes: string[]) => {
      const res = await app.request("/api/settings/api-keys", {
        method: "POST",
        headers: { cookie: ownerCookie, "content-type": "application/json" },
        body: JSON.stringify({ name, scopes }),
      });
      expect(res.status).toBe(201);
      const data = (await res.json()) as { token: string };
      return data.token;
    };

    patReadToken = await issuePat("Read PAT", ["agent:read"]);
    patDraftToken = await issuePat("Draft PAT", ["agent:draft"]);
    patTarifToken = await issuePat("Tarif PAT", ["agent:write_unlocked_tarif"]);
  });

  it("blocks public /api/auth/sign-up/* with 403 PUBLIC_SIGNUP_DISABLED by default", async () => {
    const res = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "stranger@example.com",
        password: "stranger-password-123",
        name: "Stranger",
      }),
    });
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      code: "PUBLIC_SIGNUP_DISABLED",
    });

    const rootSignupRes = await app.request("/api/auth/sign-up", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(rootSignupRes.status).toBe(403);
    await expect(rootSignupRes.json()).resolves.toMatchObject({
      code: "PUBLIC_SIGNUP_DISABLED",
    });

    // Percent-encoded signup bypass attempt also fails closed with 403
    const encodedSignupRes = await app.request("/api/auth/%73ign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "encoded@example.com",
        password: "stranger-password-123",
        name: "Encoded",
      }),
    });
    expect(encodedSignupRes.status).toBe(403);
    await expect(encodedSignupRes.json()).resolves.toMatchObject({
      code: "PUBLIC_SIGNUP_DISABLED",
    });
  });

  it("enforces live Better Auth sign-out and live human member suspension", async () => {
    const beforeSuspend = await app.request("/api/projects", {
      headers: { cookie: viewerCookie },
    });
    expect(beforeSuspend.status).toBe(200);
    const { principal } = (await beforeSuspend.json()) as {
      principal: { userId: string };
    };

    // Suspending human member immediately denies live session cookie
    await db
      .update(workspaceMembers)
      .set({ status: "suspended" })
      .where(eq(workspaceMembers.userId, principal.userId));

    const afterSuspend = await app.request("/api/projects", {
      headers: { cookie: viewerCookie },
    });
    expect(afterSuspend.status).toBe(403);
    await expect(afterSuspend.json()).resolves.toMatchObject({
      code: "NO_ACTIVE_WORKSPACE",
    });

    // Better Auth sign-out immediately revokes session on subsequent requests
    const signOutRes = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { cookie: editorCookie, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(signOutRes.status).toBe(200);

    const afterSignOut = await app.request("/api/projects", {
      headers: { cookie: editorCookie },
    });
    expect(afterSignOut.status).toBe(401);
  });

  it("fails closed with 400 AMBIGUOUS_AUTH BEFORE auth handlers with zero side effects (P0.3)", async () => {
    // 1. Protected routes + /mcp reject dual credentials
    for (const reqPath of ["/api/agent/projects", "/api/projects", "/mcp"]) {
      const res = await app.request(reqPath, {
        method: reqPath === "/mcp" ? "POST" : "GET",
        headers: {
          cookie: ownerCookie,
          authorization: `Bearer ${patReadToken}`,
        },
      });
      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        code: "AMBIGUOUS_AUTH",
      });
    }

    // 2. /api/auth/get-session rejects dual credentials (does NOT return session)
    const getSessionDual = await app.request("/api/auth/get-session", {
      headers: {
        cookie: ownerCookie,
        authorization: `Bearer ${patReadToken}`,
      },
    });
    expect(getSessionDual.status).toBe(400);
    await expect(getSessionDual.json()).resolves.toMatchObject({
      code: "AMBIGUOUS_AUTH",
    });

    // 3. /api/auth/sign-out rejects dual credentials AND does NOT sign out the cookie session
    const signOutDual = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: {
        cookie: ownerCookie,
        authorization: `Bearer ${patReadToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(signOutDual.status).toBe(400);
    await expect(signOutDual.json()).resolves.toMatchObject({
      code: "AMBIGUOUS_AUTH",
    });

    // Verify ownerCookie session is STILL alive after rejected dual-auth sign-out!
    const stillSignedIn = await app.request("/api/projects", {
      headers: { cookie: ownerCookie },
    });
    expect(stillSignedIn.status).toBe(200);

    // 4. /api/auth/accept-invite rejects dual credentials AND does NOT consume the invite
    const invCreateRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "dualcheck@rbac.test", role: "viewer" }),
    });
    expect(invCreateRes.status).toBe(201);
    const invData = (await invCreateRes.json()) as {
      invite: { id: string };
      token: string;
    };

    const acceptDual = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: {
        cookie: ownerCookie,
        authorization: `Bearer ${patReadToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        token: invData.token,
        email: "dualcheck@rbac.test",
        password: "dualcheck-password-123",
        name: "Dual Check",
      }),
    });
    expect(acceptDual.status).toBe(400);
    await expect(acceptDual.json()).resolves.toMatchObject({
      code: "AMBIGUOUS_AUTH",
    });

    // Verify invite was NOT consumed
    const [inviteAfterDual] = await db
      .select()
      .from(workspaceInvites)
      .where(eq(workspaceInvites.id, invData.invite.id));
    expect(inviteAfterDual?.acceptedAt).toBeNull();

    // Unrelated non-session cookie alongside Bearer PAT is allowed (no false positive)
    const benignCookieRes = await app.request("/api/agent/projects", {
      headers: {
        cookie: "theme=dark; locale=fr",
        authorization: `Bearer ${patReadToken}`,
      },
    });
    expect(benignCookieRes.status).toBe(200);
  });

  it("propagates Better Auth Set-Cookie updates after updateAge and Set-Cookie deletions on invalid/expired sessions (P0.6)", async () => {
    // 1. Backdate auth_session updated_at and expires_at so Better Auth triggers sliding refresh (> updateAge=1d)
    const ownerInfoRes = await app.request("/api/projects", {
      headers: { cookie: ownerCookie },
    });
    expect(ownerInfoRes.status).toBe(200);
    const { principal } = (await ownerInfoRes.json()) as {
      principal: { sessionId: string };
    };

    const threeDaysFromNow = new Date(Date.now() + 3 * 24 * 3_600_000);
    const fourDaysAgo = new Date(Date.now() - 4 * 24 * 3_600_000);
    await db
      .update(authSession)
      .set({
        updatedAt: fourDaysAgo,
        expiresAt: threeDaysFromNow,
      })
      .where(eq(authSession.id, principal.sessionId));

    // Request a protected route -> Better Auth extends DB session AND emits refreshed Set-Cookie
    const refreshedRes = await app.request("/api/projects", {
      headers: { cookie: ownerCookie },
    });
    expect(refreshedRes.status).toBe(200);

    const setCookies = getAllSetCookies(refreshedRes);
    expect(
      setCookies.some((sc) => sc.includes("better-auth.session_token=")),
    ).toBe(true);

    const [updatedSession] = await db
      .select()
      .from(authSession)
      .where(eq(authSession.id, principal.sessionId));
    expect(updatedSession).toBeDefined();
    expect(updatedSession?.expiresAt.getTime()).toBeGreaterThan(
      threeDaysFromNow.getTime() + 24 * 3_600_000,
    );

    // 2. Backdate auth_session expires_at into the past -> 401 AND propagates Set-Cookie deletion header
    await db
      .update(authSession)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(authSession.id, principal.sessionId));

    const expiredRes = await app.request("/api/projects", {
      headers: { cookie: ownerCookie },
    });
    expect(expiredRes.status).toBe(401);
    const deletionCookies = getAllSetCookies(expiredRes);
    expect(
      deletionCookies.some(
        (sc) =>
          sc.includes("better-auth.session_token=") &&
          /Max-Age=0|Expires=Thu, 01 Jan 1970/i.test(sc),
      ),
    ).toBe(true);
  });

  it("completely ignores spoofed x-benchmark-actor headers and body.actor fields", async () => {
    const unauthRes = await app.request("/api/projects", {
      headers: { [SPOOFABLE_ACTOR_HEADER]: "human" },
    });
    expect(unauthRes.status).toBe(401);

    const patSpoofDraftRes = await app.request(
      "/api/agent/projects/p1/brands/b1/drafts",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          [SPOOFABLE_ACTOR_HEADER]: "human",
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "external_comms", actor: "human" }),
      },
    );
    expect(patSpoofDraftRes.status).toBe(201);
    await expect(patSpoofDraftRes.json()).resolves.toMatchObject({
      authCtx: {
        workspaceId: "ws_rbac",
        actor: "agent",
        scopes: ["agent:draft"],
      },
    });

    const patSpoofTarifRes = await app.request(
      "/api/agent/projects/p1/brands/b1/drafts",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patDraftToken}`,
          [SPOOFABLE_ACTOR_HEADER]: "human",
          "content-type": "application/json",
        },
        body: JSON.stringify({ target: "tarif", actor: "human" }),
      },
    );
    expect(patSpoofTarifRes.status).toBe(403);
    await expect(patSpoofTarifRes.json()).resolves.toMatchObject({
      code: "FORBIDDEN_SCOPE",
    });

    const viewerSpoofVault = await app.request("/api/settings/vault", {
      headers: {
        cookie: viewerCookie,
        [SPOOFABLE_ACTOR_HEADER]: "owner",
      },
    });
    expect(viewerSpoofVault.status).toBe(403);

    const ownerSpoofRes = await app.request("/api/agent/projects", {
      headers: {
        cookie: ownerCookie,
        [SPOOFABLE_ACTOR_HEADER]: "agent",
      },
    });
    expect(ownerSpoofRes.status).toBe(200);
    await expect(ownerSpoofRes.json()).resolves.toMatchObject({
      authCtx: {
        workspaceId: "ws_rbac",
        actor: "human",
      },
    });
  });

  it("enforces full 6-role/scope RBAC policy table verbatim (Rev 2.1 §5.3.2)", () => {
    const human = (role: "owner" | "editor" | "viewer"): HumanPrincipal => ({
      kind: "human",
      actor: "human",
      userId: `u_${role}`,
      email: `${role}@rbac.test`,
      name: role,
      workspaceId: "ws_rbac",
      role,
      scopes: [],
      sessionId: `s_${role}`,
    });

    const pat = (
      scope: "agent:read" | "agent:draft" | "agent:write_unlocked_tarif",
    ): AgentPrincipal => ({
      kind: "agent",
      actor: "agent",
      userId: "u_owner",
      workspaceId: "ws_rbac",
      role: "owner",
      scopes: [scope],
      apiKeyId: `k_${scope}`,
      apiKeyPrefix: "prc_pat_12345678",
    });

    const expected: Record<
      RbacCapability,
      [boolean, boolean, boolean, boolean, boolean, boolean]
    > = {
      "workspace:read": [true, true, true, false, false, false],
      "libraries:read": [true, true, true, false, false, false],
      "media:read": [true, true, true, false, false, false],
      "agent:read": [true, true, true, true, true, true],
      "workspace:write": [true, true, false, false, false, false],
      "drafts:submit": [true, true, false, false, true, false],
      "tarifs:agent_write_unlocked": [true, true, false, false, false, true],
      "drafts:review_and_lock": [true, true, false, false, false, false],
      "runs:layer1_trigger": [true, true, false, false, false, false],
      "media:cache_and_sync": [true, true, false, false, false, false],
      "settings:media_write": [true, false, false, false, false, false],
      "treg:paid_and_credentialed": [true, false, false, false, false, false],
      "settings:vault": [true, false, false, false, false, false],
      "settings:invites": [true, false, false, false, false, false],
      "settings:api_keys": [true, false, false, false, false, false],
    };

    const principals = [
      human("owner"),
      human("editor"),
      human("viewer"),
      pat("agent:read"),
      pat("agent:draft"),
      pat("agent:write_unlocked_tarif"),
    ] as const;

    for (const cap of ALL_RBAC_CAPABILITIES) {
      const actual = principals.map(
        (p) => isAuthorized(p, cap, "/api/agent/test").allowed,
      );
      expect(actual, `RBAC mismatch for capability "${cap}"`).toEqual(
        expected[cap],
      );
    }

    expect(isPatAllowedPath("/api/agent/projects")).toBe(true);
    expect(isPatAllowedPath("/mcp")).toBe(true);
    expect(isPatAllowedPath("/api/media/123")).toBe(false);
    expect(isPatAllowedPath("/api/captures/123/file")).toBe(false);
    expect(isPatAllowedPath("/api/projects")).toBe(false);
    expect(isPatAllowedPath("/api/settings/vault")).toBe(false);
    expect(isPatAllowedPath("/api/agent/../settings/vault")).toBe(false);
    expect(isPatAllowedPath("/api/agent/%2e%2e/settings/vault")).toBe(false);

    expect(() => toAgentAuthContext(undefined)).toThrow(HttpError);
  });

  it("enforces HTTP RBAC across all 6 roles/scopes including PAT human-route blocks and owner-only guards", async () => {
    const authHeaders = {
      owner: { cookie: ownerCookie },
      editor: { cookie: editorCookie },
      viewer: { cookie: viewerCookie },
      patRead: { authorization: `Bearer ${patReadToken}` },
      patDraft: { authorization: `Bearer ${patDraftToken}` },
      patTarif: { authorization: `Bearer ${patTarifToken}` },
    };

    type RoleKey = keyof typeof authHeaders;
    const checkMatrix = async (
      label: string,
      req: { method: string; path: string; body?: unknown },
      allowedRoles: RoleKey[],
    ) => {
      const allowedSet = new Set<RoleKey>(allowedRoles);
      for (const [role, headers] of Object.entries(authHeaders) as Array<
        [RoleKey, Record<string, string>]
      >) {
        const res = await app.request(req.path, {
          method: req.method,
          headers: {
            ...headers,
            ...(req.body !== undefined
              ? { "content-type": "application/json" }
              : {}),
          },
          body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
        });
        if (allowedSet.has(role)) {
          expect(
            res.status,
            `${label}: expected ${role} to succeed, got ${res.status}`,
          ).toBeLessThan(300);
        } else {
          expect(
            res.status,
            `${label}: expected ${role} to receive 403, got ${res.status}`,
          ).toBe(403);
        }
      }
    };

    await checkMatrix(
      "GET /api/projects",
      { method: "GET", path: "/api/projects" },
      ["owner", "editor", "viewer"],
    );
    await checkMatrix(
      "GET /api/media/:assetId",
      { method: "GET", path: "/api/media/asset-1" },
      ["owner", "editor", "viewer"],
    );
    await checkMatrix(
      "GET /api/captures/:captureId/file",
      { method: "GET", path: "/api/captures/cap-1/file" },
      ["owner", "editor", "viewer"],
    );
    await checkMatrix(
      "POST /api/projects",
      { method: "POST", path: "/api/projects" },
      ["owner", "editor"],
    );
    await checkMatrix(
      "POST /api/projects/:id/runs",
      { method: "POST", path: "/api/projects/p1/runs" },
      ["owner", "editor"],
    );
    await checkMatrix(
      "POST /api/media/cache",
      { method: "POST", path: "/api/media/cache" },
      ["owner", "editor"],
    );
    await checkMatrix(
      "POST accept draft",
      { method: "POST", path: "/api/projects/p1/drafts/d1/accept" },
      ["owner", "editor"],
    );
    await checkMatrix(
      "GET /api/settings/vault",
      { method: "GET", path: "/api/settings/vault" },
      ["owner"],
    );
    await checkMatrix(
      "PATCH /api/settings/media",
      { method: "PATCH", path: "/api/settings/media" },
      ["owner"],
    );
    await checkMatrix(
      "POST treg/execute",
      { method: "POST", path: "/api/projects/p1/enrich/treg/execute" },
      ["owner"],
    );
    await checkMatrix(
      "POST treg/reconcile",
      { method: "POST", path: "/api/projects/p1/enrich/treg/reconcile" },
      ["owner"],
    );
    await checkMatrix(
      "GET /api/settings/invites",
      { method: "GET", path: "/api/settings/invites" },
      ["owner"],
    );
    await checkMatrix(
      "GET /api/settings/api-keys",
      { method: "GET", path: "/api/settings/api-keys" },
      ["owner"],
    );
    await checkMatrix(
      "GET /api/agent/projects",
      { method: "GET", path: "/api/agent/projects" },
      ["owner", "editor", "viewer", "patRead", "patDraft", "patTarif"],
    );
    await checkMatrix(
      "GET /api/agent/.../libraries/:library",
      {
        method: "GET",
        path: "/api/agent/projects/p1/brands/b1/libraries/external_comms",
      },
      ["owner", "editor", "viewer", "patRead", "patDraft", "patTarif"],
    );
    await checkMatrix("POST /mcp", { method: "POST", path: "/mcp" }, [
      "owner",
      "editor",
      "viewer",
      "patRead",
      "patDraft",
      "patTarif",
    ]);
    await checkMatrix(
      "POST /api/agent/.../drafts (external_comms)",
      {
        method: "POST",
        path: "/api/agent/projects/p1/brands/b1/drafts",
        body: { target: "external_comms" },
      },
      ["owner", "editor", "patDraft"],
    );
    await checkMatrix(
      "POST /api/agent/.../drafts (tarif)",
      {
        method: "POST",
        path: "/api/agent/projects/p1/brands/b1/drafts",
        body: { target: "tarif" },
      },
      ["owner", "editor", "patTarif"],
    );
    await checkMatrix(
      "POST /api/agent/.../drafts (client_pool)",
      {
        method: "POST",
        path: "/api/agent/projects/p1/brands/b1/drafts",
        body: { target: "client_pool" },
      },
      ["owner", "editor", "patTarif"],
    );
  });

  it("sanitizes /api/agent/** error responses so secrets, hashes, and local paths never leak", async () => {
    const res = await app.request("/api/agent/leaky-error", {
      headers: { authorization: `Bearer ${patReadToken}` },
    });
    expect(res.status).toBe(500);
    const raw = await res.text();
    expect(raw).not.toContain("prc_pat_SecretToken1234567890abcd");
    expect(raw).not.toContain("supersecret");
    expect(raw).not.toContain("/Users/alice/secrets/vault.json");
    expect(raw).not.toContain("/var/data/perca/capture.png");
    expect(raw).not.toContain("c2VjcmV0LWRlaw==");
    expect(raw).not.toContain(
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    expect(raw).not.toContain(
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
  });

  it("enforces two-workspace HTTP isolation backed by real @perca/core services (P1-Sec.4: nested IDs, collector_cache, exports, media/captures, brand_activation zero-media)", async () => {
    const storage = createInMemoryStorageProvider();

    const spyMediaCache: MediaCachePort = {
      cacheCampaignAdsMedia: vi.fn(async ({ ads }) => ({ ads })),
      lookupCachedMediaByUrls: vi.fn(async () => new Map()),
    };

    const isoApp = createApp({
      db,
      baseURL: "http://localhost",
      allowPublicSignup: false,
      registerRoutes(honoApp) {
        honoApp.get(
          "/api/projects/:id",
          requireCapability("workspace:read"),
          async (c) => {
            const principal = requirePrincipal(c);
            const detail = await getProjectDetail(
              db,
              principal.workspaceId,
              c.req.param("id"),
            );
            if (!detail) {
              throw new HttpError(404, "NOT_FOUND", "Project not found.");
            }
            return c.json(detail);
          },
        );

        honoApp.get(
          "/api/projects/:id/export/battlecard",
          requireCapability("workspace:read"),
          async (c) => {
            const principal = requirePrincipal(c);
            const exported = await renderBattlecardMarkdownExport(
              db,
              principal.workspaceId,
              c.req.param("id"),
            );
            if (!exported) {
              throw new HttpError(404, "NOT_FOUND", "Project not found.");
            }
            return c.text(exported.markdown, 200);
          },
        );

        honoApp.get(
          "/api/collector-cache/:cacheKey",
          requireCapability("workspace:read"),
          async (c) => {
            const principal = requirePrincipal(c);
            const [row] = await db
              .select()
              .from(collectorCache)
              .where(
                and(
                  eq(collectorCache.workspaceId, principal.workspaceId),
                  eq(collectorCache.cacheKey, c.req.param("cacheKey")),
                ),
              )
              .limit(1);
            if (!row) {
              throw new HttpError(404, "NOT_FOUND", "Cache entry not found.");
            }
            return c.json({ payload: row.payloadJson });
          },
        );

        honoApp.get(
          "/api/captures/:captureId/file",
          requireCapability("media:read"),
          async (c) => {
            const principal = requirePrincipal(c);
            const result = await readManualCaptureFile(
              db,
              principal.workspaceId,
              c.req.param("captureId"),
              storage,
            );
            if (!result || result.storageResult.status === 416) {
              throw new HttpError(404, "NOT_FOUND", "Capture not found.");
            }
            return new Response(result.storageResult.stream, {
              status: 200,
              headers: {
                "content-type": result.capture.mimeType,
                "content-disposition": result.contentDisposition,
              },
            });
          },
        );

        honoApp.get(
          "/api/media/:assetId",
          requireCapability("media:read"),
          async (c) => {
            const principal = requirePrincipal(c);
            const result = await readCachedMediaAsset(
              db,
              principal.workspaceId,
              c.req.param("assetId"),
              storage,
            );
            if (!result || result.storageResult.status === 416) {
              throw new HttpError(404, "NOT_FOUND", "Media asset not found.");
            }
            return new Response(result.storageResult.stream, {
              status: 200,
              headers: {
                "content-type": result.asset.mimeType,
                "cache-control": "private, max-age=300, must-revalidate",
              },
            });
          },
        );

        honoApp.get(
          "/api/agent/projects",
          requireCapability("agent:read"),
          async (c) => {
            const principal = requirePrincipal(c);
            const authCtx = toAgentAuthContext(principal);
            return c.json(await listAgentProjects(db, authCtx.workspaceId));
          },
        );

        honoApp.get(
          "/api/agent/projects/:id/brands/:brandId/context",
          requireCapability("agent:read"),
          async (c) => {
            const principal = requirePrincipal(c);
            const authCtx = toAgentAuthContext(principal);
            const bundle = await buildAgentBrandContext(
              db,
              authCtx.workspaceId,
              c.req.param("id"),
              c.req.param("brandId"),
            );
            if (!bundle) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "Project or brand not found.",
              );
            }
            return c.json(bundle);
          },
        );

        honoApp.post(
          "/api/agent/projects/:id/brands/:brandId/drafts",
          async (c) => {
            const principal = requirePrincipal(c);
            const body = (await c.req.json()) as UnifiedAgentDraftInput;
            const capability = requiredCapabilityForAgentDraftTarget(
              body.target,
            );
            const decision = isAuthorized(principal, capability, c.req.path);
            if (!decision.allowed) {
              throw new HttpError(403, decision.code, decision.reason);
            }
            const result = await submitAgentDraft(
              db,
              toAgentAuthContext(principal),
              c.req.param("id"),
              c.req.param("brandId"),
              body,
              { mediaCache: spyMediaCache },
            );
            if (!result) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "Project or brand not found.",
              );
            }
            return c.json(result, 201);
          },
        );
      },
    });

    // Seed two independent tenants
    await seedOwner(db, {
      workspaceId: "ws_iso_a",
      workspaceSlug: "iso-a",
      email: "owner-iso-a@perca.test",
      password: "password-iso-a-123",
    });
    await seedOwner(db, {
      workspaceId: "ws_iso_b",
      workspaceSlug: "iso-b",
      email: "owner-iso-b@perca.test",
      password: "password-iso-b-123",
    });

    const cookieA = await signIn(
      isoApp,
      "owner-iso-a@perca.test",
      "password-iso-a-123",
    );
    const cookieB = await signIn(
      isoApp,
      "owner-iso-b@perca.test",
      "password-iso-b-123",
    );

    // Issue agent:draft PATs for Workspace A and Workspace B
    const patARes = await isoApp.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({
        name: "ISO A Draft PAT",
        scopes: ["agent:draft"],
      }),
    });
    const { token: patA } = (await patARes.json()) as { token: string };

    const patBRes = await isoApp.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: cookieB, "content-type": "application/json" },
      body: JSON.stringify({
        name: "ISO B Draft PAT",
        scopes: ["agent:draft"],
      }),
    });
    const { token: patB } = (await patBRes.json()) as { token: string };

    // Seed real projects & brands in Workspace A and Workspace B
    const projectA = await createProject(db, "ws_iso_a", {
      name: "Alpha Banking Benchmark",
      country: "FR",
      brands: [{ name: "AlphaBank", domain: "alphabank.fr" }],
    });
    const brandA = projectA.brands[0];
    if (!brandA) throw new Error("Missing brandA");

    const projectB = await createProject(db, "ws_iso_b", {
      name: "Beta Banking Benchmark",
      country: "FR",
      brands: [{ name: "BetaBank", domain: "betabank.fr" }],
    });
    const brandB = projectB.brands[0];
    if (!brandB) throw new Error("Missing brandB");

    // Seed collector_cache under identical cacheKey in Workspace A only
    const now = new Date();
    await db.insert(collectorCache).values({
      workspaceId: "ws_iso_a",
      cacheKey: "shared:domain:alphabank.fr",
      capability: "homepage_messaging",
      provider: "http_probe",
      domain: "alphabank.fr",
      payloadJson: { secretTenantMarker: "ALPHA_ONLY_CACHE_DATA" },
      fetchedAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000),
    });

    // Seed real manual capture & cached media asset owned by Workspace A
    const captureBytes = Buffer.from("ALPHA_CAPTURE_BYTES_ONLY", "utf8");
    const captureA = await saveManualCapture(
      db,
      "ws_iso_a",
      {
        projectId: projectA.id,
        brandId: brandA.id,
        section: "branding",
        slotKey: "hero",
        title: "Alpha Hero Capture",
        fileName: "alpha-hero.txt",
        mimeType: "text/plain",
        buffer: captureBytes,
      },
      storage,
    );
    if (!captureA) throw new Error("Failed to seed captureA");

    const mediaKey = "media/ws_iso_a/asset-alpha.jpg";
    const mediaBytes = Buffer.from("ALPHA_MEDIA_BYTES_ONLY", "utf8");
    await storage.put({
      key: mediaKey,
      body: mediaBytes,
      contentType: "image/jpeg",
    });
    await db.insert(cachedMediaAssets).values({
      id: "asset_iso_a",
      workspaceId: "ws_iso_a",
      contentSha256: "b".repeat(64),
      sourceUrl: "https://cdn.alphabank.fr/creative.jpg",
      localRelPath: mediaKey,
      mimeType: "image/jpeg",
      mediaKind: "image",
      sizeBytes: mediaBytes.byteLength,
      status: "cached",
      refCount: 1,
      createdAt: now,
    });

    // 1. Nested ID substitution & cross-workspace reads
    expect(
      (
        await isoApp.request(`/api/projects/${projectA.id}`, {
          headers: { cookie: cookieA },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await isoApp.request(`/api/projects/${projectA.id}`, {
          headers: { cookie: cookieB },
        })
      ).status,
    ).toBe(404);

    // Substituting Workspace A's brandA inside Workspace B's projectB -> 404
    expect(
      (
        await isoApp.request(
          `/api/agent/projects/${projectB.id}/brands/${brandA.id}/context`,
          { headers: { authorization: `Bearer ${patB}` } },
        )
      ).status,
    ).toBe(404);

    // Agent project listing is strictly workspace-scoped
    const agentProjectsB = (await (
      await isoApp.request("/api/agent/projects", {
        headers: { authorization: `Bearer ${patB}` },
      })
    ).json()) as { projects: Array<{ id: string }> };
    expect(agentProjectsB.projects.map((p) => p.id)).toEqual([projectB.id]);

    // 2. collector_cache isolation
    const cacheA = await isoApp.request(
      "/api/collector-cache/shared:domain:alphabank.fr",
      { headers: { cookie: cookieA } },
    );
    expect(cacheA.status).toBe(200);
    expect(await cacheA.text()).toContain("ALPHA_ONLY_CACHE_DATA");

    const cacheB = await isoApp.request(
      "/api/collector-cache/shared:domain:alphabank.fr",
      { headers: { cookie: cookieB } },
    );
    expect(cacheB.status).toBe(404);

    // 3. Battlecard export isolation
    const exportA = await isoApp.request(
      `/api/projects/${projectA.id}/export/battlecard`,
      { headers: { cookie: cookieA } },
    );
    expect(exportA.status).toBe(200);
    expect(await exportA.text()).toContain("AlphaBank");

    const exportBOnA = await isoApp.request(
      `/api/projects/${projectA.id}/export/battlecard`,
      { headers: { cookie: cookieB } },
    );
    expect(exportBOnA.status).toBe(404);

    const exportPatBlocked = await isoApp.request(
      `/api/projects/${projectA.id}/export/battlecard`,
      { headers: { authorization: `Bearer ${patA}` } },
    );
    expect(exportPatBlocked.status).toBe(403);

    // 4. Direct capture & cached media ownership isolation
    const capReadA = await isoApp.request(`/api/captures/${captureA.id}/file`, {
      headers: { cookie: cookieA },
    });
    expect(capReadA.status).toBe(200);
    expect(await capReadA.text()).toBe("ALPHA_CAPTURE_BYTES_ONLY");

    const capReadB = await isoApp.request(`/api/captures/${captureA.id}/file`, {
      headers: { cookie: cookieB },
    });
    expect(capReadB.status).toBe(404);

    const capReadPat = await isoApp.request(
      `/api/captures/${captureA.id}/file`,
      { headers: { authorization: `Bearer ${patA}` } },
    );
    expect(capReadPat.status).toBe(403);

    const mediaReadA = await isoApp.request("/api/media/asset_iso_a", {
      headers: { cookie: cookieA },
    });
    expect(mediaReadA.status).toBe(200);
    expect(await mediaReadA.text()).toBe("ALPHA_MEDIA_BYTES_ONLY");

    const mediaReadB = await isoApp.request("/api/media/asset_iso_a", {
      headers: { cookie: cookieB },
    });
    expect(mediaReadB.status).toBe(404);

    const mediaReadPat = await isoApp.request("/api/media/asset_iso_a", {
      headers: { authorization: `Bearer ${patA}` },
    });
    expect(mediaReadPat.status).toBe(403);

    // 5. Real submitAgentDraft for brand_activation via PAT triggers ZERO media caching calls
    const activationPayload: UnifiedAgentDraftInput = {
      target: "brand_activation",
      sourceAgent: "perche-test",
      payload: {
        name: "Alpha Summer TV Spot",
        channel: "tv_cinema",
        country: "FR",
        format: "video",
        theme: "everyday_banking",
        targetSegment: "general_brand",
        confidenceScore: 85,
        keyMessage: "80 EUR welcome bonus",
        imageUrls: ["https://cdn.alphabank.fr/tv-poster.jpg"],
        videoUrl: "https://cdn.alphabank.fr/tv-spot.mp4",
        ads: [
          {
            adArchiveId: "ad-alpha-001",
            headline: "Open in 5 minutes",
            body: "80 EUR bonus",
            ctaText: "Sign up",
            platforms: ["TV"],
            startDate: "2026-06-01",
            snapshotUrl: "https://www.alphabank.fr/campaigns/summer-tv",
            imageUrls: ["https://cdn.alphabank.fr/ad-hero.jpg"],
            videoUrl: "https://cdn.alphabank.fr/ad-hero.mp4",
          },
        ],
      },
      citations: [
        {
          label: "AlphaBank Press Release",
          url: "https://www.alphabank.fr/press/summer-tv-campaign",
        },
      ],
    };

    const actRes = await isoApp.request(
      `/api/agent/projects/${projectA.id}/brands/${brandA.id}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patA}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(activationPayload),
      },
    );
    expect(actRes.status).toBe(201);

    // Verify campaign draft was persisted AND spyMediaCache was NEVER called
    const savedCampaigns = await db
      .select()
      .from(campaigns)
      .where(
        and(
          eq(campaigns.projectId, projectA.id),
          eq(campaigns.brandId, brandA.id),
        ),
      );
    expect(savedCampaigns).toHaveLength(1);
    expect(spyMediaCache.cacheCampaignAdsMedia).not.toHaveBeenCalled();

    // Workspace B PAT cannot submit brand_activation against Workspace A's brand (nested ID rejection)
    const crossActRes = await isoApp.request(
      `/api/agent/projects/${projectB.id}/brands/${brandA.id}/drafts`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${patB}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(activationPayload),
      },
    );
    expect(crossActRes.status).toBe(404);
    expect(spyMediaCache.cacheCampaignAdsMedia).not.toHaveBeenCalled();
  });
});
