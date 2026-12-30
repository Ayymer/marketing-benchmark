import { type AppDb, createAppDb, PERCA_MIGRATIONS_DIR } from "@perca/core/db";
import { workspaceMembers, workspaces } from "@perca/core/db/schema";
import type {
  Layer1RunDetailResponse,
  PaidRunDetailResponse,
  ProjectDetailResponse,
  RunDetailResponse,
  SessionContextResponse,
} from "@perca/core/shared";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { and, eq } from "drizzle-orm";
import { hc, type InferResponseType } from "hono/client";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
} from "vitest";
import { type AppType, createApp } from "../src/app.js";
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

describe("M5a-1 — GET /api/session & Multi-Workspace Bootstrap", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let app: ReturnType<typeof createApp>;

  let ownerCookie: string;
  let editorCookie: string;
  let viewerCookie: string;
  let multiWsCookie: string;
  let agentPat: string;

  let ownerUserId: string;
  let editorUserId: string;
  let viewerUserId: string;
  let multiUserId: string;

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
      pool: harness.pool,
      databaseUrl: harness.connectionString,
      authSecret: "m5a-1-session-test-secret-0123456789abcdef",
      baseURL: "http://localhost:3001",
      appBaseUrl: "http://localhost:3001",
      allowPublicSignup: false,
    });

    // Seed Workspace A + owner
    const seededA = await seedOwner(db, {
      workspaceId: "ws_alpha",
      workspaceSlug: "alpha-corp",
      workspaceName: "Alpha Workspace",
      email: "owner@alpha.test",
      name: "Alpha Owner",
      password: "OwnerPassword123!",
      databaseUrl: harness.connectionString,
    });
    ownerUserId = seededA.user.id;
    ownerCookie = await signIn(app, "owner@alpha.test", "OwnerPassword123!");

    // Invite & accept editor into Workspace A
    const invEditorRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "editor@alpha.test", role: "editor" }),
    });
    expect(invEditorRes.status).toBe(201);
    const invEditor = (await invEditorRes.json()) as { token: string };
    const accEditorRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: invEditor.token,
        email: "editor@alpha.test",
        name: "Alpha Editor",
        password: "EditorPassword123!",
      }),
    });
    expect(accEditorRes.status).toBe(201);
    const accEditor = (await accEditorRes.json()) as { user: { id: string } };
    editorUserId = accEditor.user.id;
    editorCookie = await signIn(app, "editor@alpha.test", "EditorPassword123!");

    // Invite & accept viewer into Workspace A
    const invViewerRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "viewer@alpha.test", role: "viewer" }),
    });
    expect(invViewerRes.status).toBe(201);
    const invViewer = (await invViewerRes.json()) as { token: string };
    const accViewerRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: invViewer.token,
        email: "viewer@alpha.test",
        name: "Alpha Viewer",
        password: "ViewerPassword123!",
      }),
    });
    expect(accViewerRes.status).toBe(201);
    const accViewer = (await accViewerRes.json()) as { user: { id: string } };
    viewerUserId = accViewer.user.id;
    viewerCookie = await signIn(app, "viewer@alpha.test", "ViewerPassword123!");

    // Issue an Agent PAT in Workspace A
    const patRes = await app.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Session Test Agent PAT",
        scopes: ["agent:read", "agent:draft"],
      }),
    });
    expect(patRes.status).toBe(201);
    const patJson = (await patRes.json()) as { token: string };
    agentPat = patJson.token;

    // Seed Workspace B + multi-workspace owner who also joins Workspace A as viewer
    const seededB = await seedOwner(db, {
      workspaceId: "ws_beta",
      workspaceSlug: "beta-corp",
      workspaceName: "Beta Workspace",
      email: "multi@beta.test",
      name: "Multi User",
      password: "MultiPassword123!",
      databaseUrl: harness.connectionString,
    });
    multiUserId = seededB.user.id;
    multiWsCookie = await signIn(app, "multi@beta.test", "MultiPassword123!");

    const crossInvRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "multi@beta.test", role: "viewer" }),
    });
    expect(crossInvRes.status).toBe(201);
    const crossInv = (await crossInvRes.json()) as { token: string };

    const crossAccRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: {
        cookie: multiWsCookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        token: crossInv.token,
        email: "multi@beta.test",
      }),
    });
    expect(crossAccRes.status).toBe(201);
  });

  it("rejects unauthenticated requests with 401 and rejects PATs with 403", async () => {
    const unauthRes = await app.request("/api/session");
    expect(unauthRes.status).toBe(401);
    await expect(unauthRes.json()).resolves.toMatchObject({
      code: "UNAUTHENTICATED",
    });

    const badCookieRes = await app.request("/api/session", {
      headers: { cookie: "better-auth.session_token=not-a-valid-token" },
    });
    expect(badCookieRes.status).toBe(401);

    const patRes = await app.request("/api/session", {
      headers: { authorization: `Bearer ${agentPat}` },
    });
    expect(patRes.status).toBe(403);
    await expect(patRes.json()).resolves.toMatchObject({
      code: "PAT_ROUTE_FORBIDDEN",
    });

    const ambiguousRes = await app.request("/api/session", {
      headers: {
        cookie: ownerCookie,
        authorization: `Bearer ${agentPat}`,
      },
    });
    expect(ambiguousRes.status).toBe(400);
    await expect(ambiguousRes.json()).resolves.toMatchObject({
      code: "AMBIGUOUS_AUTH",
    });
  });

  it("returns exact session context for single-workspace owner, editor, and viewer via hc<AppType>", async () => {
    const rpc = hc<AppType>("http://localhost", {
      fetch: (input: string | URL | Request, init?: RequestInit) =>
        app.request(input, init),
    });

    expectTypeOf(rpc.api.session.$get).toBeFunction();

    // Owner
    const ownerRes = await rpc.api.session.$get(
      {},
      { headers: { cookie: ownerCookie } },
    );
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.headers.get("cache-control")).toBe("no-store");
    const ownerBody = (await ownerRes.json()) as SessionContextResponse;
    expect(ownerBody).toEqual({
      user: {
        id: ownerUserId,
        email: "owner@alpha.test",
        name: "Alpha Owner",
      },
      activeWorkspaceId: "ws_alpha",
      role: "owner",
      memberships: [
        {
          workspaceId: "ws_alpha",
          workspaceName: "Alpha Workspace",
          role: "owner",
        },
      ],
      requiresWorkspaceSelection: false,
    });

    // Editor
    const editorRes = await rpc.api.session.$get(
      {},
      { headers: { cookie: editorCookie } },
    );
    expect(editorRes.status).toBe(200);
    const editorBody = (await editorRes.json()) as SessionContextResponse;
    expect(editorBody).toEqual({
      user: {
        id: editorUserId,
        email: "editor@alpha.test",
        name: "Alpha Editor",
      },
      activeWorkspaceId: "ws_alpha",
      role: "editor",
      memberships: [
        {
          workspaceId: "ws_alpha",
          workspaceName: "Alpha Workspace",
          role: "editor",
        },
      ],
      requiresWorkspaceSelection: false,
    });

    // Viewer
    const viewerRes = await rpc.api.session.$get(
      {},
      { headers: { cookie: viewerCookie } },
    );
    expect(viewerRes.status).toBe(200);
    const viewerBody = (await viewerRes.json()) as SessionContextResponse;
    expect(viewerBody).toEqual({
      user: {
        id: viewerUserId,
        email: "viewer@alpha.test",
        name: "Alpha Viewer",
      },
      activeWorkspaceId: "ws_alpha",
      role: "viewer",
      memberships: [
        {
          workspaceId: "ws_alpha",
          workspaceName: "Alpha Workspace",
          role: "viewer",
        },
      ],
      requiresWorkspaceSelection: false,
    });

    // Forged cross-workspace X-Workspace-Id fails closed with 403
    const forgedRes = await app.request("/api/session", {
      headers: { cookie: ownerCookie, "x-workspace-id": "ws_beta" },
    });
    expect(forgedRes.status).toBe(403);
    await expect(forgedRes.json()).resolves.toMatchObject({
      code: "WORKSPACE_FORBIDDEN",
    });

    // Empty X-Workspace-Id header fails closed with 400
    const emptyHeaderRes = await app.request("/api/session", {
      headers: { cookie: ownerCookie, "x-workspace-id": "   " },
    });
    expect(emptyHeaderRes.status).toBe(400);
    await expect(emptyHeaderRes.json()).resolves.toMatchObject({
      code: "INVALID_WORKSPACE_HEADER",
    });
  });

  it("handles multi-workspace users cleanly with and without X-Workspace-Id while keeping 400 WORKSPACE_SELECTION_REQUIRED on all other /api/* endpoints", async () => {
    // 1. GET /api/session WITHOUT X-Workspace-Id succeeds with requiresWorkspaceSelection: true
    const bootstrapRes = await app.request("/api/session", {
      headers: { cookie: multiWsCookie },
    });
    expect(bootstrapRes.status).toBe(200);
    const bootstrapBody = (await bootstrapRes.json()) as SessionContextResponse;
    expect(bootstrapBody.user).toEqual({
      id: multiUserId,
      email: "multi@beta.test",
      name: "Multi User",
    });
    expect(bootstrapBody.requiresWorkspaceSelection).toBe(true);
    expect(bootstrapBody.memberships).toHaveLength(2);
    expect(bootstrapBody.memberships[0]).toEqual({
      workspaceId: "ws_beta",
      workspaceName: "Beta Workspace",
      role: "owner",
    });
    expect(bootstrapBody.memberships[1]).toEqual({
      workspaceId: "ws_alpha",
      workspaceName: "Alpha Workspace",
      role: "viewer",
    });
    expect(bootstrapBody.activeWorkspaceId).toBe(
      bootstrapBody.memberships[0]?.workspaceId,
    );
    expect(bootstrapBody.role).toBe(bootstrapBody.memberships[0]?.role);

    // 2. GET /api/session WITH X-Workspace-Id: ws_alpha resolves active role = viewer, requiresWorkspaceSelection = false
    const selectedAlphaRes = await app.request("/api/session", {
      headers: { cookie: multiWsCookie, "x-workspace-id": "ws_alpha" },
    });
    expect(selectedAlphaRes.status).toBe(200);
    const selectedAlpha =
      (await selectedAlphaRes.json()) as SessionContextResponse;
    expect(selectedAlpha.activeWorkspaceId).toBe("ws_alpha");
    expect(selectedAlpha.role).toBe("viewer");
    expect(selectedAlpha.requiresWorkspaceSelection).toBe(false);
    expect(selectedAlpha.memberships).toHaveLength(2);

    // 3. GET /api/session WITH X-Workspace-Id: ws_beta resolves active role = owner, requiresWorkspaceSelection = false
    const selectedBetaRes = await app.request("/api/session", {
      headers: { cookie: multiWsCookie, "x-workspace-id": "ws_beta" },
    });
    expect(selectedBetaRes.status).toBe(200);
    const selectedBeta =
      (await selectedBetaRes.json()) as SessionContextResponse;
    expect(selectedBeta.activeWorkspaceId).toBe("ws_beta");
    expect(selectedBeta.role).toBe("owner");
    expect(selectedBeta.requiresWorkspaceSelection).toBe(false);
    expect(selectedBeta.memberships).toHaveLength(2);

    // 4. All OTHER /api/* routes MUST STILL fail closed with 400 WORKSPACE_SELECTION_REQUIRED
    for (const path of ["/api/projects", "/api/folders", "/api/presets"]) {
      const otherRes = await app.request(path, {
        headers: { cookie: multiWsCookie },
      });
      expect(otherRes.status).toBe(400);
      await expect(otherRes.json()).resolves.toMatchObject({
        code: "WORKSPACE_SELECTION_REQUIRED",
      });
    }

    // Non-GET on /api/session without X-Workspace-Id must NOT bypass WORKSPACE_SELECTION_REQUIRED
    const postSessionRes = await app.request("/api/session", {
      method: "POST",
      headers: { cookie: multiWsCookie },
    });
    expect(postSessionRes.status).toBe(400);
    await expect(postSessionRes.json()).resolves.toMatchObject({
      code: "WORKSPACE_SELECTION_REQUIRED",
    });

    // 5. Foreign workspace ID fails closed with 403 WORKSPACE_FORBIDDEN
    await db.insert(workspaces).values({
      id: "ws_gamma",
      slug: "gamma-corp",
      name: "Gamma Workspace",
    });
    const foreignRes = await app.request("/api/session", {
      headers: { cookie: multiWsCookie, "x-workspace-id": "ws_gamma" },
    });
    expect(foreignRes.status).toBe(403);
    await expect(foreignRes.json()).resolves.toMatchObject({
      code: "WORKSPACE_FORBIDDEN",
    });

    // 6. Suspending one membership drops it from memberships and clears requiresWorkspaceSelection
    await db
      .update(workspaceMembers)
      .set({ status: "suspended" })
      .where(
        and(
          eq(workspaceMembers.userId, multiUserId),
          eq(workspaceMembers.workspaceId, "ws_alpha"),
        ),
      );

    const afterSuspendRes = await app.request("/api/session", {
      headers: { cookie: multiWsCookie },
    });
    expect(afterSuspendRes.status).toBe(200);
    const afterSuspend =
      (await afterSuspendRes.json()) as SessionContextResponse;
    expect(afterSuspend.activeWorkspaceId).toBe("ws_beta");
    expect(afterSuspend.role).toBe("owner");
    expect(afterSuspend.requiresWorkspaceSelection).toBe(false);
    expect(afterSuspend.memberships).toEqual([
      {
        workspaceId: "ws_beta",
        workspaceName: "Beta Workspace",
        role: "owner",
      },
    ]);

    // 7. Suspending remaining membership fails closed with 403 NO_ACTIVE_WORKSPACE
    await db
      .update(workspaceMembers)
      .set({ status: "suspended" })
      .where(
        and(
          eq(workspaceMembers.userId, multiUserId),
          eq(workspaceMembers.workspaceId, "ws_beta"),
        ),
      );

    const noActiveRes = await app.request("/api/session", {
      headers: { cookie: multiWsCookie },
    });
    expect(noActiveRes.status).toBe(403);
    await expect(noActiveRes.json()).resolves.toMatchObject({
      code: "NO_ACTIVE_WORKSPACE",
    });
  });

  it("derives memberships and requiresWorkspaceSelection from one snapshot even when an invite is accepted mid-request (P0.1)", async () => {
    let interleaved = false;

    const interleavedApp = createApp({
      db,
      pool: harness.pool,
      databaseUrl: harness.connectionString,
      authSecret: "m5a-1-session-test-secret-0123456789abcdef",
      baseURL: "http://localhost:3001",
      appBaseUrl: "http://localhost:3001",
      allowPublicSignup: false,
      registerRoutes(honoApp) {
        // Runs AFTER authMiddleware and BEFORE createSessionRouter(), simulating
        // a concurrent invite acceptance between middleware auth and route handler.
        honoApp.use("/api/session", async (_c, next) => {
          if (!interleaved) {
            interleaved = true;
            await db.insert(workspaceMembers).values({
              id: "wm_interleaved_beta",
              workspaceId: "ws_beta",
              userId: ownerUserId,
              role: "viewer",
              status: "active",
            });
          }
          await next();
        });
      },
    });

    // 1. In-flight request saw single-workspace [ws_alpha] snapshot in authMiddleware.
    // Even though ws_beta was inserted before the handler ran, the response MUST stay
    // consistent with that single snapshot (1 membership, requiresWorkspaceSelection=false)
    // and NEVER return [ws_alpha, ws_beta] with requiresWorkspaceSelection=false.
    const firstRes = await interleavedApp.request("/api/session", {
      headers: { cookie: ownerCookie },
    });
    expect(interleaved).toBe(true);
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as SessionContextResponse;
    expect(firstBody.memberships).toEqual([
      {
        workspaceId: "ws_alpha",
        workspaceName: "Alpha Workspace",
        role: "owner",
      },
    ]);
    expect(firstBody.activeWorkspaceId).toBe("ws_alpha");
    expect(firstBody.role).toBe("owner");
    expect(firstBody.requiresWorkspaceSelection).toBe(false);

    // 2. Subsequent request sees the committed 2-workspace snapshot and requires selection.
    const secondRes = await interleavedApp.request("/api/session", {
      headers: { cookie: ownerCookie },
    });
    expect(secondRes.status).toBe(200);
    const secondBody = (await secondRes.json()) as SessionContextResponse;
    expect(secondBody.memberships).toHaveLength(2);
    expect(secondBody.memberships.map((m) => m.workspaceId)).toEqual([
      "ws_alpha",
      "ws_beta",
    ]);
    expect(secondBody.requiresWorkspaceSelection).toBe(true);
  });

  it("ensures GET /api/projects/:id and GET /api/runs/:id 200 RPC responses assign cleanly to shared DTOs (P0.2 & P0.3)", () => {
    const rpc = hc<AppType>("http://localhost");
    type ProjectDetailRpc200 = InferResponseType<
      (typeof rpc.api.projects)[":id"]["$get"],
      200
    >;
    type RunDetailRpc200 = InferResponseType<
      (typeof rpc.api.runs)[":id"]["$get"],
      200
    >;

    expectTypeOf<ProjectDetailRpc200>().toExtend<ProjectDetailResponse>();
    expectTypeOf<RunDetailRpc200>().toExtend<RunDetailResponse>();
    expectTypeOf<Layer1RunDetailResponse>().toExtend<RunDetailResponse>();
    expectTypeOf<PaidRunDetailResponse>().toExtend<RunDetailResponse>();
  });
});
