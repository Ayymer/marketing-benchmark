import type { AppDb } from "@perca/core/db";
import type { Context, Hono } from "hono";
import type pg from "pg";
import type { AuthInstance, PasswordVerifyFn } from "../auth/index.js";
import type { AuthPrincipal } from "../auth/rbac.js";
import { HttpError } from "./errors.js";

export interface AppVariables {
  db: AppDb;
  auth: AuthInstance;
  principal: AuthPrincipal | undefined;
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
  /**
   * Modular route registration hook so downstream slices (M3b+) can mount
   * domain route groups without modifying auth or core HTTP plumbing files.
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
