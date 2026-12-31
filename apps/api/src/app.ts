import type { MediaCachePort } from "@perca/core";
import {
  type CollectorSafeFetchFn,
  executeLayer1Run,
} from "@perca/core/collectors";
import { type AppDb, createAppDb, createPgPool } from "@perca/core/db";
import {
  createMediaCachePort,
  type MediaCacheRuntimeDeps,
} from "@perca/core/media";
import type { HealthResponse } from "@perca/core/shared";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type pg from "pg";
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
import { createSecurityHeadersMiddleware } from "./http/security-headers.js";
import { createStaticSpaHandler } from "./http/static-spa.js";
import { createMcpRouter } from "./mcp/streamable-http.js";
import { createApiKeysRouter } from "./routes/api-keys.js";
import { createGroupARouter } from "./routes/group-a.js";
import { createGroupBRouter } from "./routes/group-b.js";
import {
  createAcceptInviteRouter,
  createInvitesSettingsRouter,
} from "./routes/invites.js";
import type { EnqueueMediaCacheInput } from "./routes/media.js";
import type {
  Layer1RunEnqueueInput,
  Layer1SyncOutcome,
} from "./routes/runs.js";
import { createSessionRouter } from "./routes/session.js";
import { RunEventsHub, resolveRunEventsChannel } from "./sse/hub.js";
import { createRunEventsRouter } from "./sse/run-events.js";
import {
  enqueueLayer1RunJob,
  enqueueMediaCacheJob,
  sanitizeWorkerErrorMessage,
} from "./worker/queues.js";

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

function isMediaCachePort(
  value: MediaCacheRuntimeDeps | MediaCachePort | undefined,
): value is MediaCachePort {
  return (
    Boolean(value) &&
    typeof (value as MediaCachePort).cacheCampaignAdsMedia === "function" &&
    typeof (value as MediaCachePort).lookupCachedMediaByUrls === "function"
  );
}

export function createApp(deps: AppDependencies = {}) {
  const allowPublicSignup = parseAllowPublicSignup(deps.allowPublicSignup);
  const cookiePrefix = deps.cookiePrefix ?? DEFAULT_COOKIE_PREFIX;
  const appBaseUrl = resolveAppBaseUrl(deps);
  const normalizedRunEventsChannel =
    deps.runEventsChannel !== undefined
      ? resolveRunEventsChannel(deps.runEventsChannel)
      : undefined;
  if (
    normalizedRunEventsChannel !== undefined &&
    deps.runEventsHub !== undefined &&
    deps.runEventsHub.channel !== normalizedRunEventsChannel
  ) {
    throw new Error(
      `Mismatched runEventsChannel: deps.runEventsChannel ("${normalizedRunEventsChannel}") does not match deps.runEventsHub.channel ("${deps.runEventsHub.channel}").`,
    );
  }
  const resolvedRunEventsChannel =
    normalizedRunEventsChannel ??
    deps.runEventsHub?.channel ??
    resolveRunEventsChannel();
  const staticSpaHandler = deps.staticDir
    ? createStaticSpaHandler(deps.staticDir)
    : undefined;

  let poolInstance: pg.Pool | undefined = deps.pool;
  let dbInstance: AppDb | undefined = deps.db;
  let authInstance: AuthInstance | undefined = deps.auth;
  let runEventsHubInstance: RunEventsHub | undefined = deps.runEventsHub;

  const getRunEventsHub = (): RunEventsHub => {
    if (runEventsHubInstance) {
      return runEventsHubInstance;
    }
    runEventsHubInstance = new RunEventsHub({
      connectionString: deps.databaseUrl,
      channel: resolvedRunEventsChannel,
    });
    return runEventsHubInstance;
  };

  const getDb = (): AppDb => {
    if (dbInstance) {
      return dbInstance;
    }
    if (poolInstance) {
      dbInstance = createAppDb(poolInstance);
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
    poolInstance = createPgPool({
      connectionString,
      max: 10,
      application_name: "perca_api",
    });
    poolInstance.on("error", (err) => {
      console.error(
        `[perca-api] Postgres pool idle client error: ${sanitizeWorkerErrorMessage(err)}`,
      );
    });
    dbInstance = createAppDb(poolInstance);
    return dbInstance;
  };

  const getPool = (): pg.Pool => {
    if (poolInstance) {
      return poolInstance;
    }
    const db = getDb();
    const client = (db as unknown as { $client?: unknown }).$client;
    if (
      client &&
      typeof client === "object" &&
      typeof (client as pg.Pool).connect === "function"
    ) {
      poolInstance = client as pg.Pool;
      return poolInstance;
    }
    throw new HttpError(
      503,
      "DATABASE_POOL_UNAVAILABLE",
      "Postgres pool is required for durable paid execution.",
    );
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

  const providedMediaCachePort = isMediaCachePort(deps.mediaCache)
    ? deps.mediaCache
    : undefined;
  const providedMediaCacheRuntime = !isMediaCachePort(deps.mediaCache)
    ? deps.mediaCache
    : undefined;
  const resolvedStorage = deps.storage ?? providedMediaCacheRuntime?.storage;
  const groupAMediaCache: MediaCacheRuntimeDeps | undefined =
    providedMediaCacheRuntime ??
    (resolvedStorage
      ? {
          storage: resolvedStorage,
          safeFetch: deps.safeFetch,
        }
      : undefined);

  let lazyMediaCachePort: MediaCachePort | undefined;
  const groupBMediaCache: MediaCachePort | undefined =
    providedMediaCachePort ??
    (groupAMediaCache
      ? {
          cacheCampaignAdsMedia(input) {
            lazyMediaCachePort ??= createMediaCachePort(
              getDb(),
              groupAMediaCache,
            );
            return lazyMediaCachePort.cacheCampaignAdsMedia(input);
          },
          lookupCachedMediaByUrls(workspaceId, urls) {
            lazyMediaCachePort ??= createMediaCachePort(
              getDb(),
              groupAMediaCache,
            );
            return lazyMediaCachePort.lookupCachedMediaByUrls(
              workspaceId,
              urls,
            );
          },
        }
      : undefined);

  const baseApp = new Hono<AppEnv>();

  baseApp.use("*", createSecurityHeadersMiddleware());
  baseApp.onError(handleAppError);
  baseApp.notFound((c) => {
    if (staticSpaHandler) {
      const spaResponse = staticSpaHandler(c);
      if (spaResponse) {
        return spaResponse;
      }
    }
    return jsonError(c, 404, "NOT_FOUND", "Route not found.");
  });

  // Unauthenticated health checks
  const withHealth = baseApp
    .get("/health", (c) => {
      const body: HealthResponse = {
        ok: true,
        service: "perca-api",
      };
      return c.json(body, 200);
    })
    .get("/health/ready", async (c) => {
      c.header("Cache-Control", "no-store");
      try {
        if (poolInstance) {
          await poolInstance.query("SELECT 1");
        } else {
          await getDb().execute(sql`SELECT 1`);
        }
        return c.json(
          {
            ok: true,
            service: "perca-api" as const,
            db: "ready" as const,
          },
          200,
        );
      } catch {
        return c.json(
          {
            ok: false,
            service: "perca-api" as const,
            db: "unavailable" as const,
            error: "Database readiness probe failed.",
          },
          503,
        );
      }
    })
    .get("/api/health", (c) => {
      const body: HealthResponse = {
        ok: true,
        service: "perca-api",
      };
      return c.json(body, 200);
    });

  // Fail closed with 400 AMBIGUOUS_AUTH BEFORE auth handlers (covers /api/auth/*,
  // /api/auth/accept-invite, all /api/* routes, and /mcp + /mcp/*).
  // Hono's `/mcp/*` matches both `/mcp` and `/mcp/...`, avoiding duplicate execution.
  const ambiguousAuthGuard = createAmbiguousAuthGuard(cookiePrefix);
  baseApp.use("/api/*", ambiguousAuthGuard);
  baseApp.use("/mcp/*", ambiguousAuthGuard);

  // Public invite acceptance (must mount before Better Auth wildcard)
  const withAcceptInvite = withHealth.route(
    "/api/auth/accept-invite",
    createAcceptInviteRouter({
      getDb,
      getAuth,
      cookiePrefix,
      rateLimit: deps.acceptInviteRateLimit,
    }),
  );

  // Public Better Auth endpoints with ALLOW_PUBLIC_SIGNUP and disabled /change-password guards
  baseApp.use("/api/auth/*", createDisabledPasswordChangeGuard());
  baseApp.use("/api/auth/*", createPublicSignupGuard(allowPublicSignup));
  baseApp.all("/api/auth/*", (c) => getAuth().handler(c.req.raw));

  // Verified authentication middleware for all protected /api/* and /mcp (+ /mcp/*) routes
  const authMiddleware = createAuthMiddleware({
    getDb,
    getAuth,
    cookiePrefix,
  });
  baseApp.use("/api/*", authMiddleware);
  baseApp.use("/mcp/*", authMiddleware);

  // Extensibility hook for tests and custom routes (runs before default Group A/B
  // routes so test stubs or custom dependency overrides take precedence cleanly).
  if (deps.registerRoutes) {
    deps.registerRoutes(baseApp, resolvedDeps);
  }

  const boss = deps.boss;
  const resolvedEnqueueLayer1Run =
    deps.enqueueLayer1Run ??
    (boss
      ? (input: Layer1RunEnqueueInput) => enqueueLayer1RunJob(boss, input)
      : undefined);

  const resolvedEnqueueMediaCache =
    deps.enqueueMediaCache ??
    (boss
      ? (input: EnqueueMediaCacheInput) => enqueueMediaCacheJob(boss, input)
      : undefined);

  const resolvedRunLayer1Sync =
    deps.runLayer1Sync ??
    (async (input: Layer1RunEnqueueInput): Promise<Layer1SyncOutcome> => {
      const result = await executeLayer1Run(getDb(), input, {
        safeFetch: deps.safeFetch as CollectorSafeFetchFn | undefined,
        notifyChannel: resolvedRunEventsChannel,
        markFailedOnError: true,
      });
      return { status: result.status };
    });

  // Mount session context, owner settings, SSE run events, Streamable HTTP MCP,
  // Group A (33 legacy + reconcile), and Group B (66 legacy + agent library) via
  // chained `.route(...)` so `AppType` preserves full typed Hono RPC inference.
  const wiredApp = withAcceptInvite
    .route("/api/session", createSessionRouter())
    .route("/api/settings/api-keys", createApiKeysRouter())
    .route("/api/settings/invites", createInvitesSettingsRouter(appBaseUrl))
    .route(
      "/",
      createRunEventsRouter({
        hub: deps.runEventsHub,
        getHub: getRunEventsHub,
        getDb,
      }),
    )
    .route(
      "/",
      createMcpRouter({
        getDb,
        appBaseUrl,
        allowedOrigins: deps.mcpAllowedOrigins,
        bodyLimitBytes: deps.mcpBodyLimitBytes,
      }),
    )
    .route(
      "/",
      createGroupARouter({
        getDb,
        getPool,
        storage: resolvedStorage,
        mediaCache: groupAMediaCache,
        vaultOptions: deps.vaultOptions,
        tregTransport: deps.tregTransport,
        safeFetch: deps.safeFetch,
        urlValidator: deps.urlValidator,
        boss,
        pgBossSchema: deps.pgBossSchema,
        notifyChannel: resolvedRunEventsChannel,
        enqueueLayer1Run: resolvedEnqueueLayer1Run,
        runLayer1Sync: resolvedRunLayer1Sync,
        enqueueMediaCache: resolvedEnqueueMediaCache,
        priceFetcher: deps.priceFetcher,
        now: deps.now,
      }),
    )
    .route(
      "/",
      createGroupBRouter({
        getDb,
        mediaCache: groupBMediaCache,
        vaultOptions: deps.vaultOptions,
        safeFetch: deps.safeFetch,
        urlValidator: deps.urlValidator,
        tregTransport: deps.tregTransport,
      }),
    );

  return wiredApp;
}

export const app = createApp();
export type AppType = ReturnType<typeof createApp>;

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
