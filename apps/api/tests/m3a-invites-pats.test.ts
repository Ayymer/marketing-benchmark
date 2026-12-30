import { type AppDb, createAppDb, PERCA_MIGRATIONS_DIR } from "@perca/core/db";
import {
  agentApiKeys,
  authSession,
  authUser,
  workspaceInvites,
  workspaceMembers,
  workspaces,
} from "@perca/core/db/schema";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { verifyPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  acceptWorkspaceInvite,
  createApp,
  createAuth,
  createWorkspaceInvite,
  HttpError,
  hashTokenSha256,
  hasKnownLoopbackDbDestination,
  isLoopbackDatabaseUrl,
  requireCapability,
  requirePrincipal,
  verifyAgentPat,
} from "../src/app.js";
import { DEFAULT_SEED_WORKSPACE_ID, seedOwner } from "../src/cli/seed-owner.js";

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
): Promise<{ status: number; cookie: string; body: unknown }> {
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const cookie = extractCookieHeader(res);
  const body = await res.json().catch(() => null);
  return { status: res.status, cookie, body };
}

async function waitForLockWaitOnInvite(
  pool: PgTestHarness["pool"],
  blockerPid: number,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await pool.query<{ waiting: number }>(
      `SELECT COUNT(*)::int AS waiting
       FROM pg_stat_activity
       WHERE datname = current_database()
         AND wait_event_type = 'Lock'
         AND $1::int = ANY(pg_blocking_pids(pid))`,
      [blockerPid],
    );
    if ((res.rows[0]?.waiting ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(
    `Timed out waiting for Postgres lock wait blocked by pid=${blockerPid}.`,
  );
}

describe("M3a — Invites, PATs, Owner Seed & Cross-Workspace Isolation", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let app: ReturnType<typeof createApp>;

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
      appBaseUrl: "https://perca.example.ch",
      allowPublicSignup: false,
      registerRoutes(honoApp) {
        honoApp.get("/api/agent/ping", requireCapability("agent:read"), (c) => {
          const principal = requirePrincipal(c);
          return c.json({
            ok: true,
            workspaceId: principal.workspaceId,
            actor: principal.actor,
            scopes: principal.scopes,
          });
        });
        honoApp.post("/mcp", requireCapability("agent:read"), (c) => {
          const principal = requirePrincipal(c);
          return c.json({
            ok: true,
            workspaceId: principal.workspaceId,
            actor: principal.actor,
          });
        });
        honoApp.get("/api/whoami", requireCapability("workspace:read"), (c) => {
          const principal = requirePrincipal(c);
          return c.json({
            kind: principal.kind,
            actor: principal.actor,
            userId: principal.userId,
            workspaceId: principal.workspaceId,
            role: principal.role,
          });
        });
      },
    });
  });

  it("seeds owner idempotently with migration-aligned 'default' ID and fails closed on ID/slug conflicts (P0.1)", async () => {
    // Fresh default seed aligns with migration CLI's "default" workspace ID and slug
    expect(DEFAULT_SEED_WORKSPACE_ID).toBe("default");
    const defaultSeed = await seedOwner(db, {
      email: "DefaultOwner@Perca.test",
      password: "default-owner-password-1",
    });
    expect(defaultSeed.workspace.id).toBe("default");
    expect(defaultSeed.workspace.slug).toBe("default");
    expect(defaultSeed.workspace.created).toBe(true);

    // Re-running for the same workspace is idempotent and preserves existing password
    const idempotentRerun = await seedOwner(db, {
      email: "defaultowner@perca.test",
      password: "different-password-ignored",
    });
    expect(idempotentRerun.workspace.created).toBe(false);
    expect(idempotentRerun.user.created).toBe(false);
    expect(idempotentRerun.membership.created).toBe(false);
    expect(idempotentRerun.user.id).toBe(defaultSeed.user.id);

    // Setting ONLY workspaceId for a different tenant creates that tenant (does NOT hijack 'default')
    const tenant2 = await seedOwner(db, {
      workspaceId: "tenant_beta",
      email: "beta-owner@perca.test",
      password: "beta-owner-password-123",
    });
    expect(tenant2.workspace.id).toBe("tenant_beta");
    expect(tenant2.workspace.slug).toBe("tenant_beta");
    expect(tenant2.workspace.created).toBe(true);
    expect(tenant2.membership.workspaceId).toBe("tenant_beta");

    // Verify beta-owner was NOT granted membership in 'default'
    const betaInDefault = await db
      .select()
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, "default"),
          eq(workspaceMembers.userId, tenant2.user.id),
        ),
      );
    expect(betaInDefault).toHaveLength(0);

    // Conflicting explicit workspaceId + existing slug fails closed before writing
    await expect(
      seedOwner(db, {
        workspaceId: "ws_conflict_id",
        workspaceSlug: "default",
        email: "conflict1@perca.test",
        password: "conflict-password-123",
      }),
    ).rejects.toThrow(/Workspace conflict/i);

    // Conflicting existing workspaceId + different explicit slug fails closed before writing
    await expect(
      seedOwner(db, {
        workspaceId: "default",
        workspaceSlug: "different-slug",
        email: "conflict2@perca.test",
        password: "conflict-password-123",
      }),
    ).rejects.toThrow(/Workspace conflict/i);

    // Conflicting id and slug belonging to two different workspaces fails closed
    await expect(
      seedOwner(db, {
        workspaceId: "default",
        workspaceSlug: "tenant_beta",
        email: "conflict3@perca.test",
        password: "conflict-password-123",
      }),
    ).rejects.toThrow(/Workspace conflict/i);

    // None of the rejected conflict calls created users or extra workspaces
    const conflictUsers = await db
      .select()
      .from(authUser)
      .where(eq(authUser.email, "conflict1@perca.test"));
    expect(conflictUsers).toHaveLength(0);

    const allWs = await db.select().from(workspaces);
    expect(allWs.map((w) => w.id).sort()).toEqual(["default", "tenant_beta"]);

    // Real Better Auth sign-in with original seeded password succeeds
    const login = await signIn(
      app,
      "defaultowner@perca.test",
      "default-owner-password-1",
    );
    expect(login.status).toBe(200);
    expect(login.cookie).toContain("better-auth.session_token=");

    const whoamiRes = await app.request("/api/whoami", {
      headers: { cookie: login.cookie },
    });
    expect(whoamiRes.status).toBe(200);
    await expect(whoamiRes.json()).resolves.toEqual({
      kind: "human",
      actor: "human",
      userId: defaultSeed.user.id,
      workspaceId: "default",
      role: "owner",
    });

    const badLogin = await signIn(
      app,
      "defaultowner@perca.test",
      "wrong-password-123",
    );
    expect(badLogin.status).toBeGreaterThanOrEqual(400);
    expect(badLogin.status).toBeLessThan(500);
  });

  it("rejects default seedOwner when only a non-default tenant holds slug 'default' (Round 2 P0.1)", async () => {
    const now = new Date();
    await db.insert(workspaces).values({
      id: "tenant_b",
      slug: "default",
      name: "Tenant B Holding Default Slug",
      createdAt: now,
      updatedAt: now,
    });

    // Neither workspaceId nor workspaceSlug supplied -> migration default ID "default" is authoritative
    await expect(
      seedOwner(db, {
        email: "new-default-owner@perca.test",
        password: "default-owner-password-123",
      }),
    ).rejects.toThrow(/Workspace conflict/i);

    // Zero writes occurred: no user created and no owner granted in tenant_b
    const createdUsers = await db
      .select()
      .from(authUser)
      .where(eq(authUser.email, "new-default-owner@perca.test"));
    expect(createdUsers).toHaveLength(0);

    const tenantBMembers = await db
      .select()
      .from(workspaceMembers)
      .where(eq(workspaceMembers.workspaceId, "tenant_b"));
    expect(tenantBMembers).toHaveLength(0);
  });

  it("prevents a concurrent old-password sign-in paused after reading the old hash from surviving resetPassword (Round 2 P0.2)", async () => {
    const seeded = await seedOwner(db, {
      workspaceId: "ws_rot",
      workspaceSlug: "rot",
      email: "owner@rot.test",
      password: "old-owner-password-123",
    });

    let triggerRotationOnNextVerify = true;
    const raceApp = createApp({
      db,
      baseURL: "http://localhost",
      allowPublicSignup: false,
      passwordVerify: async ({ hash, password }) => {
        const matched = await verifyPassword({ hash, password });
        if (matched && triggerRotationOnNextVerify) {
          triggerRotationOnNextVerify = false;
          // Pause sign-in right AFTER reading & verifying the old hash and rotate password + delete sessions
          await seedOwner(db, {
            workspaceId: "ws_rot",
            workspaceSlug: "rot",
            email: "owner@rot.test",
            password: "new-rotated-password-456",
            resetPassword: true,
          });
        }
        return matched;
      },
    });

    // Old-password sign-in MUST fail (401), issue NO session cookie, and leave ZERO sessions in DB
    const staleSignIn = await signIn(
      raceApp,
      "owner@rot.test",
      "old-owner-password-123",
    );
    expect(staleSignIn.status).toBe(401);
    expect(staleSignIn.cookie).toBe("");

    const survivingSessions = await db
      .select()
      .from(authSession)
      .where(eq(authSession.userId, seeded.user.id));
    expect(survivingSessions).toHaveLength(0);

    // Signing in with the rotated password succeeds cleanly
    const freshSignIn = await signIn(
      raceApp,
      "owner@rot.test",
      "new-rotated-password-456",
    );
    expect(freshSignIn.status).toBe(200);
    expect(freshSignIn.cookie).toContain("better-auth.session_token=");
  });

  it("disables /api/auth/change-password (including encoded/subpath variants) with zero mutations and keeps AMBIGUOUS_AUTH ahead of it", async () => {
    const seeded = await seedOwner(db, {
      workspaceId: "ws_chg",
      workspaceSlug: "chg",
      email: "owner@chg.test",
      password: "old-owner-password-123",
    });

    // Direct Better Auth /change-password handler is disabled (404)
    const directAuth = createAuth({ db, baseURL: "http://localhost" });
    const directRes = await directAuth.handler(
      new Request("http://localhost/api/auth/change-password", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          currentPassword: "old-owner-password-123",
          newPassword: "direct-password-456",
        }),
      }),
    );
    expect(directRes.status).toBe(404);

    const login = await signIn(app, "owner@chg.test", "old-owner-password-123");
    expect(login.status).toBe(200);

    const patRes = await app.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: login.cookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Ambiguous Check PAT",
        scopes: ["agent:read"],
      }),
    });
    expect(patRes.status).toBe(201);
    const { token: patToken } = (await patRes.json()) as { token: string };

    // 1. Dual cookie + Bearer PAT on /api/auth/change-password still fails closed with 400 AMBIGUOUS_AUTH first
    const dualRes = await app.request("/api/auth/change-password", {
      method: "POST",
      headers: {
        cookie: login.cookie,
        authorization: `Bearer ${patToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        currentPassword: "old-owner-password-123",
        newPassword: "blocked-password-456",
        revokeOtherSessions: true,
      }),
    });
    expect(dualRes.status).toBe(400);
    await expect(dualRes.json()).resolves.toMatchObject({
      code: "AMBIGUOUS_AUTH",
    });

    // 2. Authenticated POST /api/auth/change-password and encoded/subpath variants return 403 PASSWORD_CHANGE_DISABLED
    const sessionsBefore = await db
      .select()
      .from(authSession)
      .where(eq(authSession.userId, seeded.user.id));

    for (const targetPath of [
      "/api/auth/change-password",
      "/api/auth/%63hange-password",
      "/api/auth//change-password",
      "/api/auth/change-password/extra",
    ]) {
      const res = await app.request(targetPath, {
        method: "POST",
        headers: {
          cookie: login.cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          currentPassword: "old-owner-password-123",
          newPassword: "attempted-new-password-789",
          revokeOtherSessions: true,
        }),
      });
      expect(res.status, `expected 403 for ${targetPath}`).toBe(403);
      await expect(res.json()).resolves.toMatchObject({
        code: "PASSWORD_CHANGE_DISABLED",
      });
      expect(extractCookieHeader(res)).toBe("");
    }

    // Zero DB password or session mutations occurred
    const sessionsAfter = await db
      .select()
      .from(authSession)
      .where(eq(authSession.userId, seeded.user.id));
    expect(sessionsAfter.map((s) => s.id)).toEqual(
      sessionsBefore.map((s) => s.id),
    );

    const existingStillWorks = await signIn(
      app,
      "owner@chg.test",
      "old-owner-password-123",
    );
    expect(existingStillWorks.status).toBe(200);

    const attemptedRejected = await signIn(
      app,
      "owner@chg.test",
      "attempted-new-password-789",
    );
    expect(attemptedRejected.status).toBe(401);

    // seedOwner resetPassword remains authoritative and revokes prior sessions
    await seedOwner(db, {
      workspaceId: "ws_chg",
      workspaceSlug: "chg",
      email: "owner@chg.test",
      password: "operator-reset-password-456",
      resetPassword: true,
    });

    const postResetSessions = await db
      .select()
      .from(authSession)
      .where(eq(authSession.userId, seeded.user.id));
    expect(postResetSessions).toHaveLength(0);

    const resetSignIn = await signIn(
      app,
      "owner@chg.test",
      "operator-reset-password-456",
    );
    expect(resetSignIn.status).toBe(200);
  });

  it("prevents invite-squatting email verification and cross-workspace owner account takeover (P0.2)", async () => {
    // Attacker owns ws_attacker, invites victim@corp.test, and accepts the raw token themselves
    await seedOwner(db, {
      workspaceId: "ws_attacker",
      workspaceSlug: "attacker",
      email: "attacker@evil.test",
      password: "attacker-password-123",
    });
    const { cookie: attackerCookie } = await signIn(
      app,
      "attacker@evil.test",
      "attacker-password-123",
    );

    const invRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: attackerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "victim@corp.test", role: "viewer" }),
    });
    expect(invRes.status).toBe(201);
    const { token } = (await invRes.json()) as { token: string };

    const squatRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token,
        email: "victim@corp.test",
        password: "attacker-chosen-password",
        name: "Squatted Account",
      }),
    });
    expect(squatRes.status).toBe(201);

    // Invite-created user MUST NOT be marked emailVerified=true
    const [squattedUser] = await db
      .select()
      .from(authUser)
      .where(eq(authUser.email, "victim@corp.test"));
    expect(squattedUser?.emailVerified).toBe(false);

    // Operator seeding victim@corp.test as owner of ws_corp MUST fail closed (zero promotion)
    await expect(
      seedOwner(db, {
        workspaceId: "ws_corp",
        workspaceSlug: "corp",
        email: "victim@corp.test",
        password: "operator-intended-password",
      }),
    ).rejects.toThrow(/unverified account/i);

    const victimInCorp = await db
      .select()
      .from(workspaceMembers)
      .where(eq(workspaceMembers.workspaceId, "ws_corp"));
    expect(victimInCorp).toHaveLength(0);

    // Even for an existing VERIFIED user, promoting into another workspace without matching
    // password proof or explicit trustExistingUserId fails closed
    const verifiedOwner = await seedOwner(db, {
      workspaceId: "ws_primary",
      workspaceSlug: "primary",
      email: "legit@corp.test",
      password: "legit-password-12345",
    });

    await expect(
      seedOwner(db, {
        workspaceId: "ws_secondary",
        workspaceSlug: "secondary",
        email: "legit@corp.test",
        password: "wrong-password-12345",
      }),
    ).rejects.toThrow(/credential proof|trustExistingUserId/i);

    // With explicit trusted account binding (trustExistingUserId), verified user CAN be bound
    const bound = await seedOwner(db, {
      workspaceId: "ws_secondary",
      workspaceSlug: "secondary",
      email: "legit@corp.test",
      password: "unused-when-trusted-binding",
      trustExistingUserId: verifiedOwner.user.id,
    });
    expect(bound.user.id).toBe(verifiedOwner.user.id);
    expect(bound.membership.workspaceId).toBe("ws_secondary");
    expect(bound.membership.role).toBe("owner");

    // resetPassword: true rotates credentials AND revokes prior sessions
    const legitLogin = await signIn(
      app,
      "legit@corp.test",
      "legit-password-12345",
    );
    expect(legitLogin.status).toBe(200);
    const sessionsBefore = await db
      .select()
      .from(authSession)
      .where(eq(authSession.userId, verifiedOwner.user.id));
    expect(sessionsBefore.length).toBeGreaterThan(0);

    await seedOwner(db, {
      workspaceId: "ws_primary",
      workspaceSlug: "primary",
      email: "legit@corp.test",
      password: "rotated-password-67890",
      resetPassword: true,
    });

    const sessionsAfter = await db
      .select()
      .from(authSession)
      .where(eq(authSession.userId, verifiedOwner.user.id));
    expect(sessionsAfter).toHaveLength(0);
  });

  it("enforces full invite lifecycle, 72h upper bound (P1-Sec.3), hash-only storage, email mismatch, expiry, and revocation", async () => {
    await seedOwner(db, {
      workspaceId: "ws_alpha",
      workspaceSlug: "alpha",
      workspaceName: "Alpha",
      email: "owner@alpha.test",
      password: "owner-password-123",
    });
    const { cookie: ownerCookie } = await signIn(
      app,
      "owner@alpha.test",
      "owner-password-123",
    );

    // Owner cannot create an owner-role invite via the editor/viewer invite endpoint
    const ownerRoleInviteRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: {
        cookie: ownerCookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({ email: "coowner@alpha.test", role: "owner" }),
    });
    expect(ownerRoleInviteRes.status).toBe(400);

    // Rev 2.1 §5.3.3: Invite lifetime strictly capped at 72 hours (P1-Sec.3)
    for (const invalidHours of [0, 73, 720]) {
      const ttlRes = await app.request("/api/settings/invites", {
        method: "POST",
        headers: {
          cookie: ownerCookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "longttl@alpha.test",
          role: "viewer",
          expiresInHours: invalidHours,
        }),
      });
      expect(ttlRes.status).toBe(400);
    }

    // Service-level guard also rejects > 72h
    const [ownerRow] = await db
      .select()
      .from(authUser)
      .where(eq(authUser.email, "owner@alpha.test"));
    await expect(
      createWorkspaceInvite(db, {
        workspaceId: "ws_alpha",
        invitedByUserId: ownerRow?.id ?? "missing",
        email: "longttl@alpha.test",
        role: "viewer",
        expiresInHours: 73,
      }),
    ).rejects.toThrow(HttpError);

    // Create editor invite at exact 72h max
    const createRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: {
        cookie: ownerCookie,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "Alice@Alpha.test",
        role: "editor",
        expiresInHours: 72,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      invite: { id: string; email: string; role: string; status: string };
      token: string;
      inviteUrl: string;
    };
    expect(created.invite.email).toBe("alice@alpha.test");
    expect(created.invite.role).toBe("editor");
    expect(created.invite.status).toBe("pending");
    expect(created.token.length).toBeGreaterThan(20);
    expect(created.inviteUrl).toContain("https://perca.example.ch/invite/");

    // DB stores ONLY sha256(token), never plaintext
    const [dbInvite] = await db
      .select()
      .from(workspaceInvites)
      .where(eq(workspaceInvites.id, created.invite.id));
    expect(dbInvite).toBeDefined();
    expect(dbInvite?.tokenHashSha256).toBe(hashTokenSha256(created.token));
    expect(dbInvite?.tokenHashSha256).not.toBe(created.token);

    // Listing invites never exposes token hashes or raw tokens
    const listRes = await app.request("/api/settings/invites", {
      headers: { cookie: ownerCookie },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(created.token);
    expect(listText).not.toContain(dbInvite?.tokenHashSha256 ?? "");

    // Email mismatch fails with 400 and does NOT consume the invite
    const mismatchRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: created.token,
        email: "mallory@alpha.test",
        password: "mallory-password-123",
        name: "Mallory",
      }),
    });
    expect(mismatchRes.status).toBe(400);
    await expect(mismatchRes.json()).resolves.toMatchObject({
      code: "INVITE_EMAIL_MISMATCH",
    });

    // Case-insensitive email acceptance succeeds
    const acceptRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: created.token,
        email: "ALICE@alpha.TEST",
        password: "alice-password-123",
        name: "Alice Editor",
      }),
    });
    expect(acceptRes.status).toBe(201);
    const accepted = (await acceptRes.json()) as {
      user: { id: string; email: string };
      membership: { workspaceId: string; role: string; status: string };
      invite: { id: string; acceptedAt: string };
    };
    expect(accepted.user.email).toBe("alice@alpha.test");
    expect(accepted.membership.workspaceId).toBe("ws_alpha");
    expect(accepted.membership.role).toBe("editor");

    // Accepted user can sign in with Better Auth immediately
    const aliceLogin = await signIn(
      app,
      "alice@alpha.test",
      "alice-password-123",
    );
    expect(aliceLogin.status).toBe(200);
    const aliceWhoami = await app.request("/api/whoami", {
      headers: { cookie: aliceLogin.cookie },
    });
    expect(aliceWhoami.status).toBe(200);
    await expect(aliceWhoami.json()).resolves.toMatchObject({
      userId: accepted.user.id,
      workspaceId: "ws_alpha",
      role: "editor",
    });

    // Re-accepting the same invite fails with 409 INVITE_ALREADY_ACCEPTED
    const secondAcceptRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: created.token,
        email: "alice@alpha.test",
        password: "alice-password-123",
        name: "Alice Editor",
      }),
    });
    expect(secondAcceptRes.status).toBe(409);
    await expect(secondAcceptRes.json()).resolves.toMatchObject({
      code: "INVITE_ALREADY_ACCEPTED",
    });

    // Revoking an already-accepted invite fails with 409
    const revokeAcceptedRes = await app.request(
      `/api/settings/invites/${created.invite.id}`,
      {
        method: "DELETE",
        headers: { cookie: ownerCookie },
      },
    );
    expect(revokeAcceptedRes.status).toBe(409);

    // Revoked invite cannot be accepted
    const revocableRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "bob@alpha.test", role: "viewer" }),
    });
    const revocable = (await revocableRes.json()) as {
      invite: { id: string };
      token: string;
    };
    const delRes = await app.request(
      `/api/settings/invites/${revocable.invite.id}`,
      {
        method: "DELETE",
        headers: { cookie: ownerCookie },
      },
    );
    expect(delRes.status).toBe(200);

    const acceptRevokedRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: revocable.token,
        email: "bob@alpha.test",
        password: "bob-password-123",
        name: "Bob Viewer",
      }),
    });
    expect(acceptRevokedRes.status).toBe(400);
    await expect(acceptRevokedRes.json()).resolves.toMatchObject({
      code: "INVITE_REVOKED",
    });

    // Expired invite cannot be accepted
    const expRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "expired@alpha.test", role: "viewer" }),
    });
    const expInvite = (await expRes.json()) as {
      invite: { id: string };
      token: string;
    };
    await db
      .update(workspaceInvites)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(workspaceInvites.id, expInvite.invite.id));

    const acceptExpiredRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: expInvite.token,
        email: "expired@alpha.test",
        password: "expired-password-123",
        name: "Expired User",
      }),
    });
    expect(acceptExpiredRes.status).toBe(400);
    await expect(acceptExpiredRes.json()).resolves.toMatchObject({
      code: "INVITE_EXPIRED",
    });
  });

  it("enforces atomic single-use invite acceptance under concurrent double-accept race", async () => {
    await seedOwner(db, {
      workspaceId: "ws_race",
      workspaceSlug: "race",
      workspaceName: "Race Workspace",
      email: "owner@race.test",
      password: "owner-password-123",
    });
    const { cookie: ownerCookie } = await signIn(
      app,
      "owner@race.test",
      "owner-password-123",
    );

    const createRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "racer@race.test", role: "editor" }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      invite: { id: string };
      token: string;
    };

    // Fire 5 simultaneous accept-invite requests using the same token
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        app.request("/api/auth/accept-invite", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `198.51.100.${idx + 1}`,
          },
          body: JSON.stringify({
            token: created.token,
            email: "racer@race.test",
            password: "racer-password-123",
            name: `Racer ${idx}`,
          }),
        }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409, 409, 409, 409]);

    const users = await db
      .select()
      .from(authUser)
      .where(eq(authUser.email, "racer@race.test"));
    expect(users).toHaveLength(1);
    const racerUser = users[0];
    if (!racerUser) {
      throw new Error("Expected racer user to exist.");
    }

    const memberships = await db
      .select()
      .from(workspaceMembers)
      .where(eq(workspaceMembers.userId, racerUser.id));
    expect(memberships).toHaveLength(1);
  });

  it("rejects invite acceptance when a FOR UPDATE lock wait crosses expires_at (P0.5)", async () => {
    const seeded = await seedOwner(db, {
      workspaceId: "ws_clock",
      workspaceSlug: "clock",
      email: "owner@clock.test",
      password: "owner-password-123",
    });

    const created = await createWorkspaceInvite(db, {
      workspaceId: seeded.workspace.id,
      invitedByUserId: seeded.user.id,
      email: "late@clock.test",
      role: "viewer",
    });

    // Set invite expiry ~350ms from now
    const expiresAt = new Date(Date.now() + 350);
    await db
      .update(workspaceInvites)
      .set({ expiresAt })
      .where(eq(workspaceInvites.id, created.invite.id));

    // Connection 1 locks the invite row BEFORE expiry
    const blocker = await harness.createClient();
    try {
      await blocker.query("BEGIN");
      const pidRes = await blocker.query<{ pid: number }>(
        "SELECT pg_backend_pid()::int AS pid",
      );
      const blockerPid = pidRes.rows[0]?.pid;
      if (!blockerPid) throw new Error("Missing blocker pid");

      await blocker.query(
        "SELECT id FROM workspace_invites WHERE id = $1 FOR UPDATE",
        [created.invite.id],
      );

      // Connection 2 starts acceptWorkspaceInvite BEFORE expiry (its tx NOW() < expires_at)
      const acceptPromise = acceptWorkspaceInvite(db, {
        token: created.token,
        email: "late@clock.test",
        password: "late-password-123",
        name: "Late Acceptor",
      });

      // Wait deterministically until Connection 2 is blocked on Connection 1's row lock
      await waitForLockWaitOnInvite(harness.pool, blockerPid);

      // Wait until wall clock crosses expires_at, then roll back Connection 1
      const remainingMs = expiresAt.getTime() - Date.now();
      if (remainingMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, remainingMs + 100));
      } else {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await blocker.query("ROLLBACK");

      // Connection 2 must check clock_timestamp() AFTER lock acquisition and fail with INVITE_EXPIRED
      await expect(acceptPromise).rejects.toMatchObject({
        status: 400,
        code: "INVITE_EXPIRED",
      });

      const [inviteRow] = await db
        .select()
        .from(workspaceInvites)
        .where(eq(workspaceInvites.id, created.invite.id));
      expect(inviteRow?.acceptedAt).toBeNull();
    } finally {
      await blocker.end().catch(() => undefined);
    }
  });

  it("revalidates locked active owner membership inside invite & PAT mutation transactions on mid-request demotion/suspension (P0.4)", async () => {
    const seeded = await seedOwner(db, {
      workspaceId: "ws_race_owner",
      workspaceSlug: "race-owner",
      email: "owner@race-owner.test",
      password: "owner-password-123",
    });
    const { cookie: ownerCookie } = await signIn(
      app,
      "owner@race-owner.test",
      "owner-password-123",
    );

    // Helper: sends a streaming POST request whose body pauses briefly so we can demote/suspend
    // the caller AFTER requireOwner() middleware has already passed and BEFORE body parsing + INSERT.
    const sendWithMidRequestRoleMutation = async (
      path: string,
      payload: Record<string, unknown>,
      mutateMember: () => Promise<void>,
    ) => {
      let releaseBody!: () => void;
      const bodyReady = new Promise<void>((resolve) => {
        releaseBody = resolve;
      });

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          await bodyReady;
          controller.enqueue(new TextEncoder().encode(JSON.stringify(payload)));
          controller.close();
        },
      });

      const requestInit: RequestInit & { duplex: "half" } = {
        method: "POST",
        headers: {
          cookie: ownerCookie,
          "content-type": "application/json",
        },
        body: stream,
        duplex: "half",
      };

      const responsePromise = app.request(path, requestInit);

      // Allow auth + requireOwner middleware to finish and reach body read
      await new Promise((resolve) => setTimeout(resolve, 60));
      await mutateMember();
      releaseBody();

      return responsePromise;
    };

    // 1. Demote owner -> viewer between auth check and PAT insert -> MUST reject 403 and mint ZERO PATs
    const patRes = await sendWithMidRequestRoleMutation(
      "/api/settings/api-keys",
      { name: "Demoted Write PAT", scopes: ["agent:draft"] },
      async () => {
        await db
          .update(workspaceMembers)
          .set({ role: "viewer" })
          .where(eq(workspaceMembers.id, seeded.membership.id));
      },
    );
    expect(patRes.status).toBe(403);

    const mintedKeys = await db
      .select()
      .from(agentApiKeys)
      .where(eq(agentApiKeys.workspaceId, "ws_race_owner"));
    expect(mintedKeys).toHaveLength(0);

    // Restore owner, then suspend between auth check and invite insert -> MUST reject 403 and mint ZERO invites
    await db
      .update(workspaceMembers)
      .set({ role: "owner", status: "active" })
      .where(eq(workspaceMembers.id, seeded.membership.id));

    const inviteRes = await sendWithMidRequestRoleMutation(
      "/api/settings/invites",
      { email: "raced-invite@race-owner.test", role: "editor" },
      async () => {
        await db
          .update(workspaceMembers)
          .set({ status: "suspended" })
          .where(eq(workspaceMembers.id, seeded.membership.id));
      },
    );
    expect(inviteRes.status).toBe(403);

    const mintedInvites = await db
      .select()
      .from(workspaceInvites)
      .where(eq(workspaceInvites.workspaceId, "ws_race_owner"));
    expect(mintedInvites).toHaveLength(0);
  });

  it("enforces full PAT lifecycle: prefix/hash-only storage, last_used_at, revocation, expiry, live member demotion/suspension/removal, and read-only resilience", async () => {
    const seeded = await seedOwner(db, {
      workspaceId: "ws_pat",
      workspaceSlug: "pat",
      workspaceName: "PAT Workspace",
      email: "owner@pat.test",
      password: "owner-password-123",
    });
    const { cookie: ownerCookie } = await signIn(
      app,
      "owner@pat.test",
      "owner-password-123",
    );

    // Issue PAT with omitted scopes -> defaults strictly to ["agent:read"]
    const createDefaultRes = await app.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Default Reader PAT" }),
    });
    expect(createDefaultRes.status).toBe(201);
    const defaultPat = (await createDefaultRes.json()) as {
      apiKey: {
        id: string;
        keyPrefix: string;
        scopes: string[];
        lastUsedAt: string | null;
      };
      token: string;
    };
    expect(defaultPat.token.startsWith("prc_pat_")).toBe(true);
    expect(defaultPat.apiKey.keyPrefix.startsWith("prc_pat_")).toBe(true);
    expect(defaultPat.apiKey.keyPrefix.length).toBe("prc_pat_".length + 8);
    expect(defaultPat.apiKey.scopes).toEqual(["agent:read"]);
    expect(defaultPat.apiKey.lastUsedAt).toBeNull();

    // Also issue a write-scoped PAT to verify demoted-viewer scope stripping
    const writePatRes = await app.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Draft Writer PAT",
        scopes: ["agent:draft", "agent:write_unlocked_tarif"],
      }),
    });
    expect(writePatRes.status).toBe(201);
    const writePat = (await writePatRes.json()) as { token: string };

    // DB stores ONLY key_hash_sha256, never raw token
    const [dbKey] = await db
      .select()
      .from(agentApiKeys)
      .where(eq(agentApiKeys.id, defaultPat.apiKey.id));
    expect(dbKey?.keyHashSha256).toBe(hashTokenSha256(defaultPat.token));
    expect(dbKey?.keyHashSha256).not.toBe(defaultPat.token);

    // GET /api/settings/api-keys returns metadata only (never hashes or secrets)
    const listRes = await app.request("/api/settings/api-keys", {
      headers: { cookie: ownerCookie },
    });
    expect(listRes.status).toBe(200);
    const listRaw = await listRes.text();
    expect(listRaw).not.toContain(defaultPat.token);
    expect(listRaw).not.toContain(dbKey?.keyHashSha256 ?? "");

    // Unknown scope is rejected with 400
    const badScopeRes = await app.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "Bad Scope", scopes: ["agent:admin"] }),
    });
    expect(badScopeRes.status).toBe(400);

    // Valid PAT authenticates /api/agent/ping and /mcp and updates last_used_at
    const agentRes = await app.request("/api/agent/ping", {
      headers: { authorization: `Bearer ${defaultPat.token}` },
    });
    expect(agentRes.status).toBe(200);
    await expect(agentRes.json()).resolves.toEqual({
      ok: true,
      workspaceId: "ws_pat",
      actor: "agent",
      scopes: ["agent:read"],
    });

    const mcpRes = await app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${defaultPat.token}` },
    });
    expect(mcpRes.status).toBe(200);

    const [afterUse] = await db
      .select()
      .from(agentApiKeys)
      .where(eq(agentApiKeys.id, defaultPat.apiKey.id));
    expect(afterUse?.lastUsedAt).not.toBeNull();

    // Read-only DB failure on last_used_at update does NOT break PAT verification
    const readOnlyDbProxy = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "update") {
          return () => {
            throw new Error("cannot execute UPDATE in a read-only transaction");
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as AppDb;
    const verifiedUnderReadOnly = await verifyAgentPat(
      readOnlyDbProxy,
      defaultPat.token,
    );
    expect(verifiedUnderReadOnly).not.toBeNull();
    expect(verifiedUnderReadOnly?.apiKeyId).toBe(defaultPat.apiKey.id);

    // Demoting PAT owner to active 'viewer' strips write scopes (write-only PAT rejected 401)
    await db
      .update(workspaceMembers)
      .set({ role: "viewer" })
      .where(eq(workspaceMembers.id, seeded.membership.id));

    const demotedWritePatRes = await app.request("/api/agent/ping", {
      headers: { authorization: `Bearer ${writePat.token}` },
    });
    expect(demotedWritePatRes.status).toBe(401);

    // Suspending the PAT owner's membership immediately rejects even read PATs
    await db
      .update(workspaceMembers)
      .set({ role: "owner", status: "suspended" })
      .where(eq(workspaceMembers.id, seeded.membership.id));

    const suspendedRes = await app.request("/api/agent/ping", {
      headers: { authorization: `Bearer ${defaultPat.token}` },
    });
    expect(suspendedRes.status).toBe(401);

    // Removing membership also rejects
    await db
      .update(workspaceMembers)
      .set({ status: "removed" })
      .where(eq(workspaceMembers.id, seeded.membership.id));

    const removedRes = await app.request("/api/agent/ping", {
      headers: { authorization: `Bearer ${defaultPat.token}` },
    });
    expect(removedRes.status).toBe(401);

    // Reactivating membership restores live PAT access
    await db
      .update(workspaceMembers)
      .set({ status: "active" })
      .where(eq(workspaceMembers.id, seeded.membership.id));

    const restoredRes = await app.request("/api/agent/ping", {
      headers: { authorization: `Bearer ${defaultPat.token}` },
    });
    expect(restoredRes.status).toBe(200);

    // Revoking PAT immediately rejects it
    const revokeRes = await app.request(
      `/api/settings/api-keys/${defaultPat.apiKey.id}`,
      {
        method: "DELETE",
        headers: { cookie: ownerCookie },
      },
    );
    expect(revokeRes.status).toBe(200);

    const revokedUseRes = await app.request("/api/agent/ping", {
      headers: { authorization: `Bearer ${defaultPat.token}` },
    });
    expect(revokedUseRes.status).toBe(401);

    // Expired PAT is immediately rejected
    const expPatRes = await app.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Expiring PAT",
        scopes: ["agent:read"],
        expiresInDays: 1,
      }),
    });
    const expPat = (await expPatRes.json()) as {
      apiKey: { id: string };
      token: string;
    };
    await db
      .update(agentApiKeys)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(agentApiKeys.id, expPat.apiKey.id));

    const expiredUseRes = await app.request("/api/agent/ping", {
      headers: { authorization: `Bearer ${expPat.token}` },
    });
    expect(expiredUseRes.status).toBe(401);
  });

  it("enforces accept-invite body limit, peer/trusted-proxy rate limiting, eviction protection, and post-match recipient charging (P1-Sec.1 & Round 2 P1-Sec.2)", async () => {
    await seedOwner(db, {
      workspaceId: "ws_rl",
      workspaceSlug: "rl",
      email: "owner@rl.test",
      password: "owner-password-123",
    });

    // 1. Direct peer mode (default trustedProxies: []) — ignores spoofed X-Forwarded-For, isolates peers,
    //    never evicts active buckets, and never spends a recipient's invite budget on invalid tokens.
    const throttledApp = createApp({
      db,
      baseURL: "http://localhost",
      allowPublicSignup: false,
      acceptInviteRateLimit: {
        maxAttempts: 2,
        maxInviteAttempts: 2,
        maxTrackedKeys: 2,
        windowMs: 60_000,
        resolvePeerAddress: (c) => c.req.header("x-test-peer") ?? null,
      },
    });

    const { cookie: ownerCookie } = await signIn(
      throttledApp,
      "owner@rl.test",
      "owner-password-123",
    );
    const invCreateRes = await throttledApp.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, "content-type": "application/json" },
      body: JSON.stringify({ email: "alice-genuine@rl.test", role: "editor" }),
    });
    expect(invCreateRes.status).toBe(201);
    const genuineInvite = (await invCreateRes.json()) as { token: string };

    // Oversized body (> 8 KiB) rejected with 413 PAYLOAD_TOO_LARGE
    const oversizedRes = await throttledApp.request("/api/auth/accept-invite", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-peer": "203.0.113.10",
      },
      body: JSON.stringify({
        token: "prc_inv_oversized",
        email: "big@perca.test",
        name: "A".repeat(9_000),
        password: "valid-password-123",
      }),
    });
    expect(oversizedRes.status).toBe(413);
    await expect(oversizedRes.json()).resolves.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
    });

    // Attacker at peer 203.0.113.11 rotates spoofed X-Forwarded-For headers AND targets alice-genuine@rl.test
    // with invalid tokens -> still hits 429 on 3rd attempt (XFF ignored!)
    for (let i = 0; i < 2; i += 1) {
      const res = await throttledApp.request("/api/auth/accept-invite", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-peer": "203.0.113.11",
          "x-forwarded-for": `198.51.100.${i + 1}`,
          "x-real-ip": `198.51.100.${i + 1}`,
        },
        body: JSON.stringify({
          token: `prc_inv_invalid_guess_${i}`,
          email: "alice-genuine@rl.test",
          name: "Attacker",
          password: "valid-password-123",
        }),
      });
      expect(res.status).toBe(400);
    }

    const spoofBypassAttempt = await throttledApp.request(
      "/api/auth/accept-invite",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-peer": "203.0.113.11",
          "x-forwarded-for": "198.51.100.99",
        },
        body: JSON.stringify({
          token: "prc_inv_invalid_guess_3",
          email: "alice-genuine@rl.test",
          name: "Attacker",
          password: "valid-password-123",
        }),
      },
    );
    expect(spoofBypassAttempt.status).toBe(429);
    expect(spoofBypassAttempt.headers.get("retry-after")).toBeTruthy();

    // Genuine Alice at her own peer 203.0.113.55 is NOT blocked by attacker's IP OR by attacker's
    // invalid tokens naming alice-genuine@rl.test (recipient budget untouched -> 201!)
    const aliceAcceptRes = await throttledApp.request(
      "/api/auth/accept-invite",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-peer": "203.0.113.55",
        },
        body: JSON.stringify({
          token: genuineInvite.token,
          email: "alice-genuine@rl.test",
          name: "Genuine Alice",
          password: "alice-real-password-123",
        }),
      },
    );
    expect(aliceAcceptRes.status).toBe(201);

    // Capacity protection (maxTrackedKeys = 2 is now full with 203.0.113.11 & 203.0.113.55):
    // a 3rd peer fails closed with 429 and CANNOT evict 203.0.113.11's active rate-limited bucket!
    const thirdPeerRes = await throttledApp.request("/api/auth/accept-invite", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-peer": "203.0.113.77",
      },
      body: JSON.stringify({
        token: "prc_inv_eviction_probe",
        email: "probe@rl.test",
        name: "Probe",
        password: "valid-password-123",
      }),
    });
    expect(thirdPeerRes.status).toBe(429);

    const attackerStillBlocked = await throttledApp.request(
      "/api/auth/accept-invite",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-peer": "203.0.113.11",
        },
        body: JSON.stringify({
          token: "prc_inv_after_eviction_probe",
          email: "probe@rl.test",
          name: "Attacker",
          password: "valid-password-123",
        }),
      },
    );
    expect(attackerStillBlocked.status).toBe(429);

    // 2. Trusted-proxy mode: extracts right-most untrusted hop from X-Forwarded-For,
    //    ignoring client-spoofed left-most hops.
    const proxyApp = createApp({
      db,
      baseURL: "http://localhost",
      allowPublicSignup: false,
      acceptInviteRateLimit: {
        maxAttempts: 2,
        windowMs: 60_000,
        trustedProxies: ["10.0.0.1"],
        resolvePeerAddress: () => "10.0.0.1",
      },
    });

    for (let i = 0; i < 2; i += 1) {
      const res = await proxyApp.request("/api/auth/accept-invite", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": `192.0.2.${i + 1}, 198.51.100.200`,
        },
        body: JSON.stringify({
          token: `prc_inv_proxy_${i}`,
          email: "proxy@rl.test",
          name: "Proxy",
          password: "valid-password-123",
        }),
      });
      expect(res.status).toBe(400);
    }

    const proxyRateLimited = await proxyApp.request("/api/auth/accept-invite", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "192.0.2.99, 198.51.100.200",
      },
      body: JSON.stringify({
        token: "prc_inv_proxy_3",
        email: "proxy@rl.test",
        name: "Proxy",
        password: "valid-password-123",
      }),
    });
    expect(proxyRateLimited.status).toBe(429);
  });

  it("enforces strict cross-workspace isolation and authenticated session proof for multi-workspace joins", async () => {
    await seedOwner(db, {
      workspaceId: "ws_a",
      workspaceSlug: "workspace-a",
      workspaceName: "Workspace A",
      email: "owner-a@perca.test",
      password: "password-a-12345",
    });
    await seedOwner(db, {
      workspaceId: "ws_b",
      workspaceSlug: "workspace-b",
      workspaceName: "Workspace B",
      email: "owner-b@perca.test",
      password: "password-b-12345",
    });

    const { cookie: cookieA } = await signIn(
      app,
      "owner-a@perca.test",
      "password-a-12345",
    );
    const { cookie: cookieB } = await signIn(
      app,
      "owner-b@perca.test",
      "password-b-12345",
    );

    // Workspace A creates an invite and a PAT
    const inviteARes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({ email: "member-a@perca.test", role: "editor" }),
    });
    const inviteA = (await inviteARes.json()) as { invite: { id: string } };

    const patARes = await app.request("/api/settings/api-keys", {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({ name: "Key A", scopes: ["agent:read"] }),
    });
    const patA = (await patARes.json()) as {
      apiKey: { id: string };
      token: string;
    };

    // Workspace B cannot see Workspace A's invites or PATs
    const listInvitesB = (await (
      await app.request("/api/settings/invites", {
        headers: { cookie: cookieB },
      })
    ).json()) as { invites: unknown[] };
    expect(listInvitesB.invites).toHaveLength(0);

    const listKeysB = (await (
      await app.request("/api/settings/api-keys", {
        headers: { cookie: cookieB },
      })
    ).json()) as { apiKeys: unknown[] };
    expect(listKeysB.apiKeys).toHaveLength(0);

    // Workspace B cannot revoke Workspace A's invite or PAT (404, no cross-workspace mutation)
    const delInviteCross = await app.request(
      `/api/settings/invites/${inviteA.invite.id}`,
      { method: "DELETE", headers: { cookie: cookieB } },
    );
    expect(delInviteCross.status).toBe(404);

    const delPatCross = await app.request(
      `/api/settings/api-keys/${patA.apiKey.id}`,
      { method: "DELETE", headers: { cookie: cookieB } },
    );
    expect(delPatCross.status).toBe(404);

    // Workspace A PAT still works and rejects X-Workspace-Id: ws_b
    const patACrossHeader = await app.request("/api/agent/ping", {
      headers: {
        authorization: `Bearer ${patA.token}`,
        "x-workspace-id": "ws_b",
      },
    });
    expect(patACrossHeader.status).toBe(403);
    await expect(patACrossHeader.json()).resolves.toMatchObject({
      code: "WORKSPACE_FORBIDDEN",
    });

    const patAValid = await app.request("/api/agent/ping", {
      headers: { authorization: `Bearer ${patA.token}` },
    });
    expect(patAValid.status).toBe(200);

    // Owner B cannot spoof X-Workspace-Id: ws_a
    const ownerBCrossHeader = await app.request("/api/whoami", {
      headers: { cookie: cookieB, "x-workspace-id": "ws_a" },
    });
    expect(ownerBCrossHeader.status).toBe(403);
    await expect(ownerBCrossHeader.json()).resolves.toMatchObject({
      code: "WORKSPACE_FORBIDDEN",
    });

    // Multi-workspace user: invite owner-b into ws_a as viewer
    const crossInviteRes = await app.request("/api/settings/invites", {
      method: "POST",
      headers: { cookie: cookieA, "content-type": "application/json" },
      body: JSON.stringify({ email: "owner-b@perca.test", role: "viewer" }),
    });
    const crossInvite = (await crossInviteRes.json()) as { token: string };

    // Unauthenticated attempt for existing user fails closed (zero password oracle!)
    const unauthJoinAttempt = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: crossInvite.token,
        email: "owner-b@perca.test",
        password: "password-b-12345",
        name: "Owner B",
      }),
    });
    expect(unauthJoinAttempt.status).toBe(409);
    await expect(unauthJoinAttempt.json()).resolves.toMatchObject({
      code: "ACCOUNT_EXISTS_SIGN_IN_REQUIRED",
    });

    // Wrong authenticated user (owner-a cookie) cannot claim owner-b's invite
    const wrongSessionAttempt = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: {
        cookie: cookieA,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        token: crossInvite.token,
        email: "owner-b@perca.test",
      }),
    });
    expect(wrongSessionAttempt.status).toBe(403);
    await expect(wrongSessionAttempt.json()).resolves.toMatchObject({
      code: "INVITE_SESSION_MISMATCH",
    });

    // Authenticated owner-b session proves account control and joins ws_a as viewer
    const joinRes = await app.request("/api/auth/accept-invite", {
      method: "POST",
      headers: {
        cookie: cookieB,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        token: crossInvite.token,
        email: "owner-b@perca.test",
      }),
    });
    expect(joinRes.status).toBe(201);

    // Without X-Workspace-Id, multi-workspace user fails closed (400 WORKSPACE_SELECTION_REQUIRED)
    const ambiguousWsRes = await app.request("/api/whoami", {
      headers: { cookie: cookieB },
    });
    expect(ambiguousWsRes.status).toBe(400);
    await expect(ambiguousWsRes.json()).resolves.toMatchObject({
      code: "WORKSPACE_SELECTION_REQUIRED",
    });

    // With X-Workspace-Id: ws_a, owner-b has role "viewer"
    const asViewerInA = await app.request("/api/whoami", {
      headers: { cookie: cookieB, "x-workspace-id": "ws_a" },
    });
    expect(asViewerInA.status).toBe(200);
    await expect(asViewerInA.json()).resolves.toMatchObject({
      workspaceId: "ws_a",
      role: "viewer",
    });
    const viewerSettingsA = await app.request("/api/settings/api-keys", {
      headers: { cookie: cookieB, "x-workspace-id": "ws_a" },
    });
    expect(viewerSettingsA.status).toBe(403);

    // With X-Workspace-Id: ws_b, owner-b remains "owner"
    const asOwnerInB = await app.request("/api/settings/api-keys", {
      headers: { cookie: cookieB, "x-workspace-id": "ws_b" },
    });
    expect(asOwnerInB.status).toBe(200);
  });

  it("fails closed on missing/non-dev NODE_ENV or non-loopback DATABASE_URL for default credentials (P1-Sec.2)", async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalAuthSecret = process.env.BETTER_AUTH_SECRET;
    const originalOwnerPass = process.env.PERCA_OWNER_PASSWORD;
    const originalDbUrl = process.env.DATABASE_URL;

    try {
      delete process.env.BETTER_AUTH_SECRET;
      delete process.env.PERCA_OWNER_PASSWORD;

      // 1. Missing NODE_ENV fails closed for BOTH createAuth and seedOwner
      delete process.env.NODE_ENV;
      delete process.env.DATABASE_URL;
      expect(() => createAuth({ db })).toThrow(/BETTER_AUTH_SECRET/i);
      await expect(seedOwner(db)).rejects.toThrow(/PERCA_OWNER_PASSWORD/i);

      // 2. Non-dev/test NODE_ENV ("staging") fails closed
      process.env.NODE_ENV = "staging";
      expect(() => createAuth({ db })).toThrow(/BETTER_AUTH_SECRET/i);
      await expect(seedOwner(db)).rejects.toThrow(/PERCA_OWNER_PASSWORD/i);

      // 3. NODE_ENV="development" with non-loopback DATABASE_URL or pg query-string host override fails closed (Round 2 P1-Sec.1)
      process.env.NODE_ENV = "development";
      const remoteUrl =
        "postgres://perca:secret@pg-prod.infomaniak.example.ch:5432/perca";
      expect(() => createAuth({ db, databaseUrl: remoteUrl })).toThrow(
        /BETTER_AUTH_SECRET/i,
      );
      await expect(seedOwner(db, { databaseUrl: remoteUrl })).rejects.toThrow(
        /PERCA_OWNER_PASSWORD/i,
      );

      for (const smuggledUrl of [
        "postgres://localhost/db?host=remote.example",
        "postgres://127.0.0.1:5432/perca?HOST=remote.example",
        "postgres://127.0.0.1:5432/perca?hostaddr=203.0.113.5",
        "postgres://localhost,remote.example/perca",
        "",
      ]) {
        expect(isLoopbackDatabaseUrl(smuggledUrl)).toBe(false);
        expect(() => createAuth({ db, databaseUrl: smuggledUrl })).toThrow(
          /BETTER_AUTH_SECRET/i,
        );
        await expect(
          seedOwner(db, { databaseUrl: smuggledUrl }),
        ).rejects.toThrow(/PERCA_OWNER_PASSWORD/i);
      }

      // 4. Missing DATABASE_URL + injected DB without a known loopback destination fails closed (Round 2 P1-Sec.1)
      delete process.env.DATABASE_URL;
      const unknownDestinationDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "$client") {
            return { options: {} };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as AppDb;
      expect(hasKnownLoopbackDbDestination({ db: unknownDestinationDb })).toBe(
        false,
      );
      expect(() => createAuth({ db: unknownDestinationDb })).toThrow(
        /BETTER_AUTH_SECRET/i,
      );
      await expect(seedOwner(unknownDestinationDb)).rejects.toThrow(
        /PERCA_OWNER_PASSWORD/i,
      );

      const remoteHostDb = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "$client") {
            return { options: { host: "remote.example" } };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as AppDb;
      expect(hasKnownLoopbackDbDestination({ db: remoteHostDb })).toBe(false);
      expect(() => createAuth({ db: remoteHostDb })).toThrow(
        /BETTER_AUTH_SECRET/i,
      );
      await expect(seedOwner(remoteHostDb)).rejects.toThrow(
        /PERCA_OWNER_PASSWORD/i,
      );

      // 4b. Explicit loopback databaseUrl MUST NOT override a remote injected client (Round 4 P1-Sec.1)
      const loopbackUrl = "postgres://perca:pass@127.0.0.1:5432/perca_dev";
      expect(
        hasKnownLoopbackDbDestination({
          db: remoteHostDb,
          databaseUrl: loopbackUrl,
        }),
      ).toBe(false);
      expect(() =>
        createAuth({ db: remoteHostDb, databaseUrl: loopbackUrl }),
      ).toThrow(/BETTER_AUTH_SECRET/i);
      await expect(
        seedOwner(remoteHostDb, { databaseUrl: loopbackUrl }),
      ).rejects.toThrow(/PERCA_OWNER_PASSWORD/i);

      // 4c. Real pg.Pool configured via remote PGHOST with unrelated loopback DATABASE_URL MUST fail closed (Round 4 P1-Sec.1)
      const originalPgHost = process.env.PGHOST;
      const pgHostPool = new pg.Pool();
      try {
        process.env.PGHOST = "remote.example";
        process.env.DATABASE_URL = loopbackUrl;
        const pgHostDb = createAppDb(pgHostPool);
        expect(hasKnownLoopbackDbDestination({ db: pgHostDb })).toBe(false);
        expect(() => createAuth({ db: pgHostDb })).toThrow(
          /BETTER_AUTH_SECRET/i,
        );
        await expect(seedOwner(pgHostDb)).rejects.toThrow(
          /PERCA_OWNER_PASSWORD/i,
        );
      } finally {
        await pgHostPool.end();
        if (originalPgHost === undefined) {
          delete process.env.PGHOST;
        } else {
          process.env.PGHOST = originalPgHost;
        }
      }

      // 5. Explicit credentials succeed even on staging + remote DB URL
      process.env.NODE_ENV = "staging";
      expect(() =>
        createAuth({
          db,
          secret: "explicit-production-grade-secret-at-least-32-chars",
          databaseUrl: remoteUrl,
        }),
      ).not.toThrow();
    } finally {
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalNodeEnv;
      }
      if (originalAuthSecret === undefined) {
        delete process.env.BETTER_AUTH_SECRET;
      } else {
        process.env.BETTER_AUTH_SECRET = originalAuthSecret;
      }
      if (originalOwnerPass === undefined) {
        delete process.env.PERCA_OWNER_PASSWORD;
      } else {
        process.env.PERCA_OWNER_PASSWORD = originalOwnerPass;
      }
      if (originalDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDbUrl;
      }
    }
  });
});
