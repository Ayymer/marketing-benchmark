import { type AppDb, createAppDb, createPgPool } from "@perca/core/db";
import type { HealthResponse } from "@perca/core/shared";
import { Hono } from "hono";
import {
  type AuthInstance,
  createAuth,
  DEFAULT_COOKIE_PREFIX,
  parseAllowPublicSignup,
} from "./auth/index.js";
import {
  createAmbiguousAuthGuard,
  createAuthMiddleware,
  createDisabledPasswordChangeGuard,
  createPublicSignupGuard,
} from "./auth/middleware.js";
import type {
  AppDependencies,
  AppEnv,
  ResolvedAppDependencies,
} from "./http/context.js";
import { HttpError, handleAppError, jsonError } from "./http/errors.js";
import { createApiKeysRouter } from "./routes/api-keys.js";
import {
  createAcceptInviteRouter,
  createInvitesSettingsRouter,
} from "./routes/invites.js";

function resolveAppBaseUrl(deps?: AppDependencies): string {
  return (
    deps?.appBaseUrl ??
    deps?.baseURL ??
    process.env.APP_URL ??
    process.env.BETTER_AUTH_URL ??
    "http://127.0.0.1:3001"
  )
    .trim()
    .replace(/\/+$/, "");
}

export function createApp(deps: AppDependencies = {}) {
  const allowPublicSignup = parseAllowPublicSignup(deps.allowPublicSignup);
  const cookiePrefix = deps.cookiePrefix ?? DEFAULT_COOKIE_PREFIX;
  const appBaseUrl = resolveAppBaseUrl(deps);

  let dbInstance: AppDb | undefined = deps.db;
  let authInstance: AuthInstance | undefined = deps.auth;

  const getDb = (): AppDb => {
    if (dbInstance) {
      return dbInstance;
    }
    if (deps.pool) {
      dbInstance = createAppDb(deps.pool);
      return dbInstance;
    }
    const connectionString = (
      deps.databaseUrl ??
      process.env.DATABASE_URL ??
      ""
    ).trim();
    if (!connectionString) {
      throw new HttpError(
        503,
        "DATABASE_UNAVAILABLE",
        "Database connection is not configured.",
      );
    }
    const pool = createPgPool({
      connectionString,
      max: 10,
      application_name: "perca_api",
    });
    dbInstance = createAppDb(pool);
    return dbInstance;
  };

  const getAuth = (): AuthInstance => {
    if (authInstance) {
      return authInstance;
    }
    authInstance = createAuth({
      db: getDb(),
      secret: deps.authSecret,
      databaseUrl: deps.databaseUrl,
      baseURL: deps.baseURL,
      trustedOrigins: deps.trustedOrigins,
      allowPublicSignup,
      cookiePrefix,
      passwordVerify: deps.passwordVerify,
    });
    return authInstance;
  };

  const resolvedDeps: ResolvedAppDependencies = {
    getDb,
    getAuth,
    allowPublicSignup,
    cookiePrefix,
    appBaseUrl,
  };

  const app = new Hono<AppEnv>();

  app.onError(handleAppError);
  app.notFound((c) => jsonError(c, 404, "NOT_FOUND", "Route not found."));

  // Unauthenticated health checks
  const healthHandler = (c: {
    json: <T>(data: T, status: 200) => Response;
  }) => {
    const body: HealthResponse = {
      ok: true,
      service: "perca-api",
    };
    return c.json(body, 200);
  };
  app.get("/health", healthHandler);
  app.get("/api/health", healthHandler);

  // Fail closed with 400 AMBIGUOUS_AUTH BEFORE auth handlers (covers /api/auth/*,
  // /api/auth/accept-invite, all /api/* routes, and /mcp).
  const ambiguousAuthGuard = createAmbiguousAuthGuard(cookiePrefix);
  app.use("/api/*", ambiguousAuthGuard);
  app.use("/mcp", ambiguousAuthGuard);
  app.use("/mcp/*", ambiguousAuthGuard);

  // Public invite acceptance (must mount before Better Auth wildcard)
  app.route(
    "/api/auth/accept-invite",
    createAcceptInviteRouter({
      getDb,
      getAuth,
      cookiePrefix,
      rateLimit: deps.acceptInviteRateLimit,
    }),
  );

  // Public Better Auth endpoints with ALLOW_PUBLIC_SIGNUP and disabled /change-password guards
  app.use("/api/auth/*", createDisabledPasswordChangeGuard());
  app.use("/api/auth/*", createPublicSignupGuard(allowPublicSignup));
  app.all("/api/auth/*", (c) => getAuth().handler(c.req.raw));

  // Verified authentication middleware for all protected /api/* and /mcp routes
  const authMiddleware = createAuthMiddleware({
    getDb,
    getAuth,
    cookiePrefix,
  });
  app.use("/api/*", authMiddleware);
  app.use("/mcp", authMiddleware);
  app.use("/mcp/*", authMiddleware);

  // Owner-only workspace security management routes
  app.route("/api/settings/api-keys", createApiKeysRouter());
  app.route("/api/settings/invites", createInvitesSettingsRouter(appBaseUrl));

  // Extensibility hook for M3b+ disjoint modular route groups
  if (deps.registerRoutes) {
    deps.registerRoutes(app, resolvedDeps);
  }

  return app;
}

export const app = createApp();
export type AppType = typeof app;

export {
  type AuthInstance,
  canUseLocalDevFallbacks,
  createAuth,
  DEFAULT_COOKIE_PREFIX,
  hasKnownLoopbackDbDestination,
  isExplicitDevOrTestEnv,
  isLoopbackDatabaseUrl,
  isLoopbackHost,
  type PasswordVerifyFn,
  parseAllowPublicSignup,
} from "./auth/index.js";
export {
  type AuthenticatedInviteAcceptor,
  acceptWorkspaceInvite,
  createWorkspaceInvite,
  DEFAULT_INVITE_TTL_HOURS,
  INVITE_ROLES,
  listWorkspaceInvites,
  MAX_INVITE_TTL_HOURS,
  MIN_INVITE_TTL_HOURS,
  revokeWorkspaceInvite,
} from "./auth/invites.js";
export {
  createAmbiguousAuthGuard,
  createAuthMiddleware,
  createDisabledPasswordChangeGuard,
  createPublicSignupGuard,
  extractBearerToken,
  hasBearerAuthHeader,
  hasBetterAuthSessionCookie,
  isPasswordChangePath,
  SPOOFABLE_ACTOR_HEADER,
  WORKSPACE_ID_HEADER,
} from "./auth/middleware.js";
export {
  assertActiveOwnerTx,
  generatePatToken,
  hashTokenSha256,
  issueAgentPat,
  listAgentPats,
  PAT_PREFIX,
  revokeAgentPat,
  validatePatScopes,
  verifyAgentPat,
} from "./auth/pat.js";
export {
  type AgentPrincipal,
  ALL_RBAC_CAPABILITIES,
  type AuthPrincipal,
  type HumanPrincipal,
  isAuthorized,
  isPatAllowedPath,
  RBAC_POLICY,
  type RbacCapability,
  requireAgentScope,
  requireCapability,
  requiredCapabilityForAgentDraftTarget,
  requireHumanRole,
  requireOwner,
  toAgentAuthContext,
  WORKSPACE_ROLES,
  type WorkspaceRole,
} from "./auth/rbac.js";
export {
  type AcceptInviteRateLimitOptions,
  type AppDependencies,
  type AppEnv,
  type AppRouteRegistrar,
  type AppVariables,
  getAppDb,
  getPrincipal,
  type ResolvedAppDependencies,
  requirePrincipal,
} from "./http/context.js";
export {
  type ApiErrorBody,
  formatErrorBody,
  HttpError,
  handleAppError,
  isAgentSurfacePath,
  jsonError,
  validateRequest,
} from "./http/errors.js";
