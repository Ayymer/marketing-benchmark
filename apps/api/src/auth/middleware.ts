import type { AppDb } from "@perca/core/db";
import { workspaceMembers, workspaces } from "@perca/core/db/schema";
import type { SessionWorkspaceMembership } from "@perca/core/shared";
import { and, asc, eq } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../http/context.js";
import { HttpError } from "../http/errors.js";
import { type AuthInstance, DEFAULT_COOKIE_PREFIX } from "./index.js";
import { verifyAgentPat } from "./pat.js";
import {
  type AgentPrincipal,
  type HumanPrincipal,
  isPatAllowedPath,
  type WorkspaceRole,
} from "./rbac.js";

export const SPOOFABLE_ACTOR_HEADER = "x-benchmark-actor";
export const WORKSPACE_ID_HEADER = "x-workspace-id";

const BEARER_PREFIX_RE = /^Bearer\b/i;
const BEARER_TOKEN_RE = /^Bearer\s+(\S+)$/i;

export function hasBearerAuthHeader(
  authHeader: string | null | undefined,
): boolean {
  if (!authHeader) return false;
  return BEARER_PREFIX_RE.test(authHeader.trim());
}

export function extractBearerToken(
  authHeader: string | null | undefined,
): string | null {
  if (!authHeader) return null;
  const match = BEARER_TOKEN_RE.exec(authHeader.trim());
  return match?.[1] ?? null;
}

export function hasBetterAuthSessionCookie(
  cookieHeader: string | null | undefined,
  cookiePrefix = DEFAULT_COOKIE_PREFIX,
): boolean {
  if (!cookieHeader) return false;

  const sessionCookieNames = new Set<string>([
    `${cookiePrefix}.session_token`,
    `__Secure-${cookiePrefix}.session_token`,
    `${DEFAULT_COOKIE_PREFIX}.session_token`,
    `__Secure-${DEFAULT_COOKIE_PREFIX}.session_token`,
  ]);

  for (const rawPart of cookieHeader.split(";")) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (sessionCookieNames.has(name) && value.length > 0) {
      return true;
    }
  }
  return false;
}

export function extractSetCookieHeaders(
  headers: Headers | undefined | null,
): string[] {
  if (!headers) return [];
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie().filter((v) => v.length > 0);
  }
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

/**
 * Propagates Better Auth `Set-Cookie` headers (session refreshes past `updateAge`
 * and session cookie deletions) onto the outgoing Hono response context.
 */
export function applySetCookiesToContext(
  c: Context<AppEnv>,
  setCookies: readonly string[],
): void {
  for (const cookie of setCookies) {
    c.header("Set-Cookie", cookie, { append: true });
  }
}

export function appendSetCookiesToResponse(
  res: Response,
  setCookies: readonly string[],
): void {
  for (const cookie of setCookies) {
    res.headers.append("Set-Cookie", cookie);
  }
}

export function isPublicSignupPath(pathname: string): boolean {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Fail closed on malformed percent-encoding under /api/auth/*
    return true;
  }
  const normalized = decoded
    .trim()
    .toLowerCase()
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
  return (
    normalized === "/api/auth/sign-up" ||
    normalized.startsWith("/api/auth/sign-up/")
  );
}

export function isPasswordChangePath(pathname: string): boolean {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // Fail closed on malformed percent-encoding under /api/auth/*
    return true;
  }
  const normalized = decoded
    .trim()
    .toLowerCase()
    .replace(/\/+/g, "/")
    .replace(/\/+$/, "");
  return (
    normalized === "/api/auth/change-password" ||
    normalized.startsWith("/api/auth/change-password/")
  );
}

export function createDisabledPasswordChangeGuard(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (isPasswordChangePath(c.req.path)) {
      throw new HttpError(
        403,
        "PASSWORD_CHANGE_DISABLED",
        "Password change is disabled.",
      );
    }
    await next();
  };
}

/**
 * Fails closed with `400 AMBIGUOUS_AUTH` whenever a request presents BOTH a
 * Better Auth session cookie and a `Bearer` Authorization header.
 *
 * Must be mounted BEFORE `/api/auth/accept-invite`, `/api/auth/*`, `/api/*`,
 * and `/mcp` so dual-credential requests can never read `/api/auth/get-session`,
 * trigger `/api/auth/sign-out`, or consume an invite.
 */
export function createAmbiguousAuthGuard(
  cookiePrefix = DEFAULT_COOKIE_PREFIX,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const pathname = c.req.path;
    if (pathname === "/health" || pathname === "/api/health") {
      await next();
      return;
    }

    const authHeader = c.req.header("authorization");
    const cookieHeader = c.req.header("cookie");
    if (
      hasBetterAuthSessionCookie(cookieHeader, cookiePrefix) &&
      hasBearerAuthHeader(authHeader)
    ) {
      throw new HttpError(
        400,
        "AMBIGUOUS_AUTH",
        "Ambiguous authentication: provide either a session cookie or a Bearer API key, not both.",
      );
    }

    await next();
  };
}

export function createPublicSignupGuard(
  allowPublicSignup: boolean,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!allowPublicSignup && isPublicSignupPath(c.req.path)) {
      throw new HttpError(
        403,
        "PUBLIC_SIGNUP_DISABLED",
        "Public registration is disabled. Use a workspace invitation.",
      );
    }
    await next();
  };
}

function isUnauthenticatedBypassPath(pathname: string): boolean {
  return (
    pathname === "/health" ||
    pathname === "/api/health" ||
    pathname === "/api/auth" ||
    pathname.startsWith("/api/auth/")
  );
}

/**
 * Only `GET /api/session` is permitted to bootstrap a multi-workspace human
 * user without an explicit `X-Workspace-Id` header so the UI can present a
 * workspace selector. All other `/api/*` endpoints continue to fail closed
 * with `400 WORKSPACE_SELECTION_REQUIRED`.
 */
function isSessionBootstrapRequest(
  method: string,
  pathname: string,
  rawUrl: string,
): boolean {
  if (method.toUpperCase() !== "GET") {
    return false;
  }
  if (pathname !== "/api/session") {
    return false;
  }
  try {
    const rawPathname = new URL(rawUrl).pathname;
    if (rawPathname !== "/api/session") {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

export interface CreateAuthMiddlewareOptions {
  getDb: () => AppDb;
  getAuth: () => AuthInstance;
  cookiePrefix?: string;
}

/**
 * Verified-credential-only authentication middleware:
 * - Completely ignores spoofable `x-benchmark-actor` header and `body.actor`
 * - Fails closed with `400 AMBIGUOUS_AUTH` if BOTH a Better Auth session cookie
 *   and a `Bearer` Authorization header are presented
 * - Verifies either a live `Bearer prc_pat_...` PAT (restricted to `/api/agent/**`
 *   and `/mcp`) OR a live Better Auth session (propagating session refresh and
 *   cookie deletion `Set-Cookie` headers)
 * - Verifies live active `workspace_members` row (`status = 'active'`) on every request
 * - Supports explicit active workspace selection via `X-Workspace-Id` (defaulting
 *   cleanly when a user belongs to exactly 1 active workspace, failing closed otherwise)
 */
export function createAuthMiddleware(
  options: CreateAuthMiddlewareOptions,
): MiddlewareHandler<AppEnv> {
  const cookiePrefix = options.cookiePrefix ?? DEFAULT_COOKIE_PREFIX;

  return async (c, next) => {
    const pathname = c.req.path;
    if (isUnauthenticatedBypassPath(pathname)) {
      await next();
      return;
    }

    const db = options.getDb();
    const auth = options.getAuth();
    c.set("db", db);
    c.set("auth", auth);

    // Explicitly never trust spoofable `x-benchmark-actor` or `body.actor`.
    const authHeader = c.req.header("authorization");
    const cookieHeader = c.req.header("cookie");
    const rawWorkspaceHeader = c.req.header(WORKSPACE_ID_HEADER);
    if (
      rawWorkspaceHeader !== undefined &&
      rawWorkspaceHeader.trim().length === 0
    ) {
      throw new HttpError(
        400,
        "INVALID_WORKSPACE_HEADER",
        "X-Workspace-Id header cannot be empty.",
      );
    }
    const requestedWorkspaceId = rawWorkspaceHeader?.trim() ?? null;

    const hasSessionCookie = hasBetterAuthSessionCookie(
      cookieHeader,
      cookiePrefix,
    );
    const hasBearer = hasBearerAuthHeader(authHeader);

    // Defense-in-depth check (primary guard already runs before /api/auth/*).
    if (hasSessionCookie && hasBearer) {
      throw new HttpError(
        400,
        "AMBIGUOUS_AUTH",
        "Ambiguous authentication: provide either a session cookie or a Bearer API key, not both.",
      );
    }

    // 1. PAT Authentication Path (`Authorization: Bearer prc_pat_...`)
    if (authHeader !== undefined && authHeader.trim().length > 0) {
      if (!hasBearer) {
        throw new HttpError(
          401,
          "UNAUTHENTICATED",
          "Unsupported Authorization scheme. Expected Bearer token.",
        );
      }

      const rawToken = extractBearerToken(authHeader);
      if (!rawToken) {
        throw new HttpError(401, "INVALID_API_KEY", "Invalid Bearer token.");
      }

      const verified = await verifyAgentPat(db, rawToken);
      if (!verified) {
        throw new HttpError(
          401,
          "INVALID_API_KEY",
          "Invalid, revoked, or expired personal access token.",
        );
      }

      // Strictly restrict PATs to `/api/agent/**` and `/mcp` (check both parsed & raw path).
      const rawUrlPath = (() => {
        try {
          return new URL(c.req.url).pathname;
        } catch {
          return pathname;
        }
      })();
      if (!isPatAllowedPath(pathname) || !isPatAllowedPath(rawUrlPath)) {
        throw new HttpError(
          403,
          "PAT_ROUTE_FORBIDDEN",
          "Personal access tokens are only permitted on /api/agent/* and /mcp routes.",
        );
      }

      // Prevent cross-workspace header override on workspace-bound PATs.
      if (
        requestedWorkspaceId !== null &&
        requestedWorkspaceId !== verified.workspaceId
      ) {
        throw new HttpError(
          403,
          "WORKSPACE_FORBIDDEN",
          "Personal access token is not authorized for the requested workspace.",
        );
      }

      const principal: AgentPrincipal = {
        kind: "agent",
        actor: "agent",
        userId: verified.userId,
        workspaceId: verified.workspaceId,
        role: verified.role,
        scopes: verified.scopes,
        apiKeyId: verified.apiKeyId,
        apiKeyPrefix: verified.apiKeyPrefix,
      };
      c.set("principal", principal);
      await next();
      return;
    }

    // 2. Better Auth Session Cookie Path
    if (!hasSessionCookie) {
      throw new HttpError(401, "UNAUTHENTICATED", "Authentication required.");
    }

    // Clone headers without spoofable actor header before calling Better Auth.
    const sanitizedHeaders = new Headers(c.req.raw.headers);
    sanitizedHeaders.delete(SPOOFABLE_ACTOR_HEADER);

    const sessionOutcome = await auth.api.getSession({
      headers: sanitizedHeaders,
      returnHeaders: true,
    });

    const sessionSetCookies = extractSetCookieHeaders(sessionOutcome.headers);
    const sessionResult = sessionOutcome.response;

    if (!sessionResult?.session || !sessionResult.user) {
      // Propagate any Better Auth Set-Cookie deletions on 401 responses.
      applySetCookiesToContext(c, sessionSetCookies);
      throw new HttpError(
        401,
        "UNAUTHENTICATED",
        "Invalid or expired session.",
      );
    }

    const isSessionBootstrap = isSessionBootstrapRequest(
      c.req.method,
      pathname,
      c.req.url,
    );

    const activeMemberships: Array<{
      workspaceId: string;
      workspaceName?: string;
      role: string;
      status: string;
    }> = isSessionBootstrap
      ? await db
          .select({
            workspaceId: workspaceMembers.workspaceId,
            workspaceName: workspaces.name,
            role: workspaceMembers.role,
            status: workspaceMembers.status,
          })
          .from(workspaceMembers)
          .innerJoin(
            workspaces,
            eq(workspaces.id, workspaceMembers.workspaceId),
          )
          .where(
            and(
              eq(workspaceMembers.userId, sessionResult.user.id),
              eq(workspaceMembers.status, "active"),
            ),
          )
          .orderBy(
            asc(workspaceMembers.createdAt),
            asc(workspaceMembers.workspaceId),
          )
      : await db
          .select({
            workspaceId: workspaceMembers.workspaceId,
            role: workspaceMembers.role,
            status: workspaceMembers.status,
          })
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.userId, sessionResult.user.id),
              eq(workspaceMembers.status, "active"),
            ),
          )
          .orderBy(
            asc(workspaceMembers.createdAt),
            asc(workspaceMembers.workspaceId),
          );

    const validActiveMemberships = activeMemberships.filter(
      (
        m,
      ): m is {
        workspaceId: string;
        workspaceName?: string;
        role: WorkspaceRole;
        status: string;
      } => m.role === "owner" || m.role === "editor" || m.role === "viewer",
    );

    let selectedMembership:
      | {
          workspaceId: string;
          workspaceName?: string;
          role: WorkspaceRole;
          status: string;
        }
      | undefined;
    let requiresWorkspaceSelection = false;

    if (requestedWorkspaceId !== null) {
      selectedMembership = validActiveMemberships.find(
        (m) => m.workspaceId === requestedWorkspaceId,
      );
      if (!selectedMembership) {
        const rawMatch = activeMemberships.find(
          (m) => m.workspaceId === requestedWorkspaceId,
        );
        applySetCookiesToContext(c, sessionSetCookies);
        if (rawMatch) {
          throw new HttpError(
            403,
            "FORBIDDEN",
            "Workspace membership role is invalid.",
          );
        }
        throw new HttpError(
          403,
          "WORKSPACE_FORBIDDEN",
          "You do not have active membership in the requested workspace.",
        );
      }
    } else if (activeMemberships.length === 0) {
      applySetCookiesToContext(c, sessionSetCookies);
      throw new HttpError(
        403,
        "NO_ACTIVE_WORKSPACE",
        "No active workspace membership found for this account.",
      );
    } else if (validActiveMemberships.length === 0) {
      applySetCookiesToContext(c, sessionSetCookies);
      throw new HttpError(
        403,
        "FORBIDDEN",
        "Workspace membership role is invalid.",
      );
    } else if (validActiveMemberships.length === 1) {
      selectedMembership = validActiveMemberships[0];
    } else if (isSessionBootstrap) {
      selectedMembership = validActiveMemberships[0];
      requiresWorkspaceSelection = true;
    } else {
      applySetCookiesToContext(c, sessionSetCookies);
      throw new HttpError(
        400,
        "WORKSPACE_SELECTION_REQUIRED",
        "Multiple active workspaces found. Specify the X-Workspace-Id header.",
      );
    }

    if (!selectedMembership) {
      applySetCookiesToContext(c, sessionSetCookies);
      throw new HttpError(
        403,
        "FORBIDDEN",
        "Workspace membership role is invalid.",
      );
    }

    const principal: HumanPrincipal = {
      kind: "human",
      actor: "human",
      userId: sessionResult.user.id,
      email: sessionResult.user.email,
      name: sessionResult.user.name,
      workspaceId: selectedMembership.workspaceId,
      role: selectedMembership.role,
      scopes: [],
      sessionId: sessionResult.session.id,
    };

    c.set("principal", principal);
    if (isSessionBootstrap) {
      const memberships: SessionWorkspaceMembership[] =
        validActiveMemberships.map((m) => ({
          workspaceId: m.workspaceId,
          workspaceName: m.workspaceName ?? m.workspaceId,
          role: m.role,
        }));
      c.set("sessionContext", {
        user: {
          id: principal.userId,
          email: principal.email,
          name: principal.name,
        },
        activeWorkspaceId: selectedMembership.workspaceId,
        role: selectedMembership.role,
        memberships,
        requiresWorkspaceSelection,
      });
    }
    await next();

    // Propagate refreshed Set-Cookie headers onto the final response (covers c.json, raw Response, and streams).
    if (sessionSetCookies.length > 0 && c.res) {
      appendSetCookiesToResponse(c.res, sessionSetCookies);
    }
  };
}
