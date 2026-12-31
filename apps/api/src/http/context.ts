import type {
  MediaCachePort,
  SafeFetchPort,
  UrlValidatorPort,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import type { MediaCacheRuntimeDeps } from "@perca/core/media";
import type {
  PaidBossProducer,
  TregPaidTransport,
  TregPriceFetcher,
} from "@perca/core/paid";
import type { SessionContextResponse } from "@perca/core/shared";
import type { StorageProvider } from "@perca/core/storage";
import type { VaultKeyProviderOptions } from "@perca/core/vault";
import type { Context, Hono } from "hono";
import type pg from "pg";
import type { AuthInstance, PasswordVerifyFn } from "../auth/index.js";
import type { AuthPrincipal } from "../auth/rbac.js";
import type { EnqueueMediaCacheInput } from "../routes/media.js";
import type {
  Layer1RunEnqueueInput,
  Layer1SyncOutcome,
} from "../routes/runs.js";
import type { RunEventsHub } from "../sse/hub.js";
import { HttpError } from "./errors.js";

export interface AppVariables {
  db: AppDb;
  auth: AuthInstance;
  principal: AuthPrincipal | undefined;
  /**
   * Single-snapshot session bootstrap context resolved by `createAuthMiddleware`
   * on `GET /api/session`, avoiding a second DB read in the route handler.
   */
  sessionContext?: SessionContextResponse;
}

export interface AppEnv {
  Variables: AppVariables;
}

export interface AcceptInviteRateLimitOptions {
  /** Maximum attempts allowed per client peer within `windowMs`. Defaults to `10`. */
  maxAttempts?: number;
  /** Maximum attempts allowed per matched invite within `windowMs`. Defaults to `maxAttempts`. */
  maxInviteAttempts?: number;
  /** Sliding window duration in milliseconds. Defaults to 15 minutes. */
  windowMs?: number;
  /**
   * Upper bound on tracked active keys per limiter map. Active buckets are never
   * evicted; when full, untracked keys fail closed with `429 RATE_LIMITED`.
   * Defaults to `10_000`.
   */
  maxTrackedKeys?: number;
  /**
   * Explicit list of trusted reverse-proxy peer IP addresses permitted to supply
   * `X-Forwarded-For` / `X-Real-IP`. Empty by default (untrusted forwarding headers ignored).
   */
  trustedProxies?: readonly string[];
  /** Optional peer address resolver (defaults to Node `incoming.socket.remoteAddress`). */
  resolvePeerAddress?: (c: Context<AppEnv>) => string | null | undefined;
}

export interface ResolvedAppDependencies {
  getDb: () => AppDb;
  getAuth: () => AuthInstance;
  allowPublicSignup: boolean;
  cookiePrefix: string;
  appBaseUrl: string;
}

export type AppRouteRegistrar = (
  app: Hono<AppEnv>,
  deps: ResolvedAppDependencies,
) => void;

export interface AppDependencies {
  db?: AppDb;
  pool?: pg.Pool;
  auth?: AuthInstance;
  authSecret?: string;
  databaseUrl?: string;
  baseURL?: string;
  appBaseUrl?: string;
  trustedOrigins?: string[];
  allowPublicSignup?: boolean;
  cookiePrefix?: string;
  passwordVerify?: PasswordVerifyFn;
  acceptInviteRateLimit?: AcceptInviteRateLimitOptions;
  /** Optional object/blob storage provider for captures and media cache. */
  storage?: StorageProvider;
  /** Optional media cache runtime deps (Group A) or MediaCachePort (Group B). */
  mediaCache?: MediaCacheRuntimeDeps | MediaCachePort;
  /** Optional Vault KEK provider options for encrypted connector secrets. */
  vaultOptions?: VaultKeyProviderOptions;
  /** Optional Treg transport override (free + paid). */
  tregTransport?: TregPaidTransport;
  /** Optional SSRF-hardened fetch port override. */
  safeFetch?: SafeFetchPort;
  /** Optional SSRF URL validator override. */
  urlValidator?: UrlValidatorPort;
  /** Optional pg-boss producer for durable paid execution queue. */
  boss?: PaidBossProducer;
  /** Optional explicit pg-boss schema name (validated via `assertPgIdentifier`). */
  pgBossSchema?: string;
  /** Optional dedicated RunEventsHub for `GET /api/runs/:id/events` SSE streams. */
  runEventsHub?: RunEventsHub;
  /** Optional Postgres `LISTEN`/`NOTIFY` channel name for run events. */
  runEventsChannel?: string;
  /** Optional explicit list of allowed browser Origins for Streamable HTTP `/mcp`. */
  mcpAllowedOrigins?: string[];
  /** Optional maximum JSON request body size in bytes for `POST /mcp` (default `1 MiB`). */
  mcpBodyLimitBytes?: number;
  /** Optional directory containing the built `@perca/web` SPA (`index.html` + `/assets/*`). */
  staticDir?: string;
  /** Optional async Layer 1 run enqueue callback. */
  enqueueLayer1Run?: (
    input: Layer1RunEnqueueInput,
  ) => Promise<string> | Promise<void>;
  /** Optional synchronous Layer 1 run execution callback (`?sync=1`). */
  runLayer1Sync?: (
    input: Layer1RunEnqueueInput,
  ) => Promise<Layer1SyncOutcome> | Promise<void>;
  /** Optional async media cache job enqueue callback. */
  enqueueMediaCache?: (
    input: EnqueueMediaCacheInput,
  ) => Promise<{ jobId: string } | string>;
  /** Optional custom price fetcher for offline deterministic Treg quote/execute. */
  priceFetcher?: TregPriceFetcher;
  /** Optional clock override for deterministic Treg TTL/lease tests. */
  now?: () => Date;
  /**
   * Modular route registration hook so tests and downstream extensions can
   * mount custom routes or override defaults without modifying core auth plumbing.
   */
  registerRoutes?: AppRouteRegistrar;
}

export function getPrincipal(c: Context<AppEnv>): AuthPrincipal | undefined {
  return c.get("principal");
}

export function requirePrincipal(c: Context<AppEnv>): AuthPrincipal {
  const principal = c.get("principal");
  if (!principal) {
    throw new HttpError(401, "UNAUTHENTICATED", "Authentication required.");
  }
  return principal;
}

export function getAppDb(c: Context<AppEnv>): AppDb {
  const db = c.get("db");
  if (!db) {
    throw new HttpError(
      503,
      "DATABASE_UNAVAILABLE",
      "Database connection is not configured.",
    );
  }
  return db;
}
