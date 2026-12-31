import type { AppDb } from "@perca/core/db";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AuthInstance, DEFAULT_COOKIE_PREFIX } from "../auth/index.js";
import {
  type AuthenticatedInviteAcceptor,
  acceptWorkspaceInvite,
  createWorkspaceInvite,
  INVITE_ROLES,
  listWorkspaceInvites,
  MAX_INVITE_TTL_HOURS,
  MIN_INVITE_TTL_HOURS,
  revokeWorkspaceInvite,
} from "../auth/invites.js";
import {
  applySetCookiesToContext,
  extractSetCookieHeaders,
  hasBetterAuthSessionCookie,
  SPOOFABLE_ACTOR_HEADER,
} from "../auth/middleware.js";
import { requireCapability, requireOwner } from "../auth/rbac.js";
import {
  type AcceptInviteRateLimitOptions,
  type AppEnv,
  getAppDb,
  requirePrincipal,
} from "../http/context.js";
import { HttpError, jsonError, validateRequest } from "../http/errors.js";

const MAX_ACCEPT_INVITE_BODY_BYTES = 8 * 1024; // 8 KiB
const DEFAULT_RATE_LIMIT_MAX_ATTEMPTS = 10;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_RATE_LIMIT_MAX_KEYS = 10_000;

const createInviteSchema = z.object({
  email: z.string().trim().email(),
  role: z.enum(INVITE_ROLES),
  expiresInHours: z
    .number()
    .int()
    .min(MIN_INVITE_TTL_HOURS)
    .max(MAX_INVITE_TTL_HOURS)
    .optional(),
});

const acceptInviteSchema = z.object({
  token: z.string().trim().min(1).max(256),
  email: z.string().trim().email().max(320),
  password: z.string().min(8).max(128).optional(),
  name: z.string().trim().min(1).max(120).optional(),
});

interface SlidingWindowBucket {
  timestamps: number[];
}

/**
 * Eviction-safe bounded sliding-window rate limiter:
 * - Only genuinely expired buckets are pruned when capacity is reached.
 * - Active (unexpired) buckets are NEVER evicted; if all `maxKeys` slots hold
 *   active buckets, new untracked keys fail closed (`allowed: false`) rather
 *   than resetting active client budgets.
 */
class EvictionSafeRateLimiter {
  private readonly buckets = new Map<string, SlidingWindowBucket>();
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxKeys: number;

  constructor(options: {
    maxAttempts: number;
    windowMs: number;
    maxKeys: number;
  }) {
    this.maxAttempts = options.maxAttempts;
    this.windowMs = options.windowMs;
    this.maxKeys = options.maxKeys;
  }

  consume(
    key: string,
    nowMs = Date.now(),
  ): { allowed: boolean; retryAfterSec: number } {
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key);

    if (existing) {
      const active = existing.timestamps.filter((ts) => ts > cutoff);
      if (active.length >= this.maxAttempts) {
        const oldest = active[0] ?? nowMs;
        const retryAfterSec = Math.max(
          1,
          Math.ceil((oldest + this.windowMs - nowMs) / 1000),
        );
        existing.timestamps = active;
        return { allowed: false, retryAfterSec };
      }
      active.push(nowMs);
      existing.timestamps = active;
      return { allowed: true, retryAfterSec: 0 };
    }

    // New key: prune expired buckets if at capacity, but NEVER evict an active bucket.
    if (this.buckets.size >= this.maxKeys) {
      this.pruneExpired(cutoff);
      if (this.buckets.size >= this.maxKeys) {
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil(this.windowMs / 1000)),
        };
      }
    }

    this.buckets.set(key, { timestamps: [nowMs] });
    return { allowed: true, retryAfterSec: 0 };
  }

  private pruneExpired(cutoff: number): void {
    for (const [key, bucket] of this.buckets.entries()) {
      const active = bucket.timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        bucket.timestamps = active;
      }
    }
  }
}

function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  // Normalize IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 -> 127.0.0.1)
  if (trimmed.startsWith("::ffff:")) {
    trimmed = trimmed.slice("::ffff:".length);
  }
  return trimmed;
}

interface NodeServerEnvBindings {
  incoming?: {
    socket?: {
      remoteAddress?: string;
    };
  };
}

function extractSocketPeerIp(c: Context<AppEnv>): string | null {
  const env = c.env as NodeServerEnvBindings | undefined;
  return normalizeIp(env?.incoming?.socket?.remoteAddress);
}

/**
 * Resolves the authoritative client IP for rate limiting:
 * - Uses the TCP peer address (`incoming.socket.remoteAddress` or injected resolver).
 * - NEVER trusts `X-Forwarded-For` or `X-Real-IP` unless the TCP peer IP is in
 *   the explicit `trustedProxies` allowlist.
 * - When behind a trusted proxy, walks `X-Forwarded-For` right-to-left skipping
 *   trusted proxy hops so client-injected left-most entries cannot spoof identity.
 */
function resolveClientRateLimitKey(
  c: Context<AppEnv>,
  trustedProxySet: ReadonlySet<string>,
  resolvePeerAddress?: (c: Context<AppEnv>) => string | null | undefined,
): string {
  const peerIp = normalizeIp(
    resolvePeerAddress ? resolvePeerAddress(c) : extractSocketPeerIp(c),
  );

  if (peerIp && trustedProxySet.has(peerIp)) {
    const xff = c.req.header("x-forwarded-for");
    if (xff) {
      const hops = xff
        .split(",")
        .map((part) => normalizeIp(part))
        .filter((ip): ip is string => Boolean(ip));
      for (let i = hops.length - 1; i >= 0; i -= 1) {
        const hop = hops[i];
        if (hop && !trustedProxySet.has(hop)) {
          return `ip:${hop}`;
        }
      }
    }
    const realIp = normalizeIp(c.req.header("x-real-ip"));
    if (realIp && !trustedProxySet.has(realIp)) {
      return `ip:${realIp}`;
    }
    return `ip:${peerIp}`;
  }

  // Untrusted or direct peer: ignore X-Forwarded-For / X-Real-IP completely.
  if (peerIp) {
    return `peer:${peerIp}`;
  }

  return "peer:unknown";
}

export function createInvitesSettingsRouter(appBaseUrl: string) {
  return new Hono<AppEnv>()
    .use("*", requireOwner(), requireCapability("settings:invites"))
    .get("/", async (c) => {
      const db = getAppDb(c);
      const principal = requirePrincipal(c);
      const invites = await listWorkspaceInvites(db, principal.workspaceId);
      return c.json({ invites }, 200);
    })
    .post("/", validateRequest("json", createInviteSchema), async (c) => {
      const db = getAppDb(c);
      const principal = requirePrincipal(c);
      const body = c.req.valid("json");

      const result = await createWorkspaceInvite(db, {
        workspaceId: principal.workspaceId,
        invitedByUserId: principal.userId,
        email: body.email,
        role: body.role,
        expiresInHours: body.expiresInHours,
        appBaseUrl,
      });

      return c.json(result, 201);
    })
    .delete("/:id", async (c) => {
      const db = getAppDb(c);
      const principal = requirePrincipal(c);
      const inviteId = c.req.param("id");

      const revoked = await revokeWorkspaceInvite(
        db,
        principal.workspaceId,
        inviteId,
        principal.userId,
      );
      if (!revoked) {
        throw new HttpError(404, "NOT_FOUND", "Invite not found.");
      }

      return c.json({ invite: revoked, revoked: true }, 200);
    });
}

export interface CreateAcceptInviteRouterOptions {
  getDb: () => AppDb;
  getAuth: () => AuthInstance;
  cookiePrefix?: string;
  rateLimit?: AcceptInviteRateLimitOptions;
}

export function createAcceptInviteRouter(
  options: CreateAcceptInviteRouterOptions,
) {
  const cookiePrefix = options.cookiePrefix ?? DEFAULT_COOKIE_PREFIX;
  const maxAttempts =
    options.rateLimit?.maxAttempts ?? DEFAULT_RATE_LIMIT_MAX_ATTEMPTS;
  const maxInviteAttempts = options.rateLimit?.maxInviteAttempts ?? maxAttempts;
  const windowMs = options.rateLimit?.windowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxKeys =
    options.rateLimit?.maxTrackedKeys ?? DEFAULT_RATE_LIMIT_MAX_KEYS;

  // Separate maps ensure invite/recipient traffic can NEVER evict client IP budgets.
  const ipLimiter = new EvictionSafeRateLimiter({
    maxAttempts,
    windowMs,
    maxKeys,
  });
  const inviteLimiter = new EvictionSafeRateLimiter({
    maxAttempts: maxInviteAttempts,
    windowMs,
    maxKeys,
  });

  const trustedProxySet = new Set<string>(
    (options.rateLimit?.trustedProxies ?? [])
      .map((ip) => normalizeIp(ip))
      .filter((ip): ip is string => Boolean(ip)),
  );

  return (
    new Hono<AppEnv>()
      // 1. Hard request body size cap (8 KiB) before JSON parsing.
      .use(
        "*",
        bodyLimit({
          maxSize: MAX_ACCEPT_INVITE_BODY_BYTES,
          onError: (c) =>
            jsonError(
              c,
              413,
              "PAYLOAD_TOO_LARGE",
              "Request body exceeds maximum allowed size.",
            ),
        }),
      )
      // 2. Per-peer-client rate limit before JSON/DB work (ignores untrusted forwarding headers).
      .use("*", async (c, next) => {
        const clientKey = resolveClientRateLimitKey(
          c,
          trustedProxySet,
          options.rateLimit?.resolvePeerAddress,
        );
        const ipResult = ipLimiter.consume(clientKey);
        if (!ipResult.allowed) {
          c.header("Retry-After", String(ipResult.retryAfterSec));
          return jsonError(
            c,
            429,
            "RATE_LIMITED",
            "Too many invitation acceptance attempts. Try again later.",
          );
        }
        await next();
        return undefined;
      })
      .post("/", validateRequest("json", acceptInviteSchema), async (c) => {
        const db = options.getDb();
        const body = c.req.valid("json");

        // 3. Optional Better Auth session proof for already-registered users joining another workspace.
        let authenticatedUser: AuthenticatedInviteAcceptor | null = null;
        const cookieHeader = c.req.header("cookie");
        if (hasBetterAuthSessionCookie(cookieHeader, cookiePrefix)) {
          const sanitizedHeaders = new Headers(c.req.raw.headers);
          sanitizedHeaders.delete(SPOOFABLE_ACTOR_HEADER);
          const sessionOutcome = await options.getAuth().api.getSession({
            headers: sanitizedHeaders,
            returnHeaders: true,
          });
          const setCookies = extractSetCookieHeaders(sessionOutcome.headers);
          applySetCookiesToContext(c, setCookies);
          if (
            sessionOutcome.response?.session &&
            sessionOutcome.response.user
          ) {
            authenticatedUser = {
              userId: sessionOutcome.response.user.id,
              email: sessionOutcome.response.user.email,
            };
          }
        }

        // 4. Charge per-invite/recipient budget ONLY after matching a real invite token.
        const accepted = await acceptWorkspaceInvite(db, {
          ...body,
          authenticatedUser,
          onMatchedInvite: (matched) => {
            const inviteResult = inviteLimiter.consume(`inv:${matched.id}`);
            if (!inviteResult.allowed) {
              c.header("Retry-After", String(inviteResult.retryAfterSec));
              throw new HttpError(
                429,
                "RATE_LIMITED",
                "Too many attempts for this invitation. Try again later.",
              );
            }
          },
        });
        return c.json(accepted, 201);
      })
  );
}
