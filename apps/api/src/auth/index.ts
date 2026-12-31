import { AsyncLocalStorage } from "node:async_hooks";
import type { AppDb } from "@perca/core/db";
import {
  authAccount,
  authSession,
  authUser,
  authVerification,
} from "@perca/core/db/schema";
import { APIError, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { and, eq } from "drizzle-orm";

export const DEFAULT_COOKIE_PREFIX = "better-auth";
const DEV_FALLBACK_SECRET =
  "perca-dev-only-better-auth-secret-do-not-use-in-production-0001";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7; // 7 days

export type PasswordVerifyFn = (data: {
  hash: string;
  password: string;
}) => Promise<boolean>;

export interface CreateAuthOptions {
  db: AppDb;
  secret?: string;
  baseURL?: string;
  basePath?: string;
  trustedOrigins?: string[];
  allowPublicSignup?: boolean;
  cookiePrefix?: string;
  /** Optional database URL used to verify loopback restriction for dev fallback secrets. */
  databaseUrl?: string;
  /**
   * Optional custom password verifier hook (defaults to Better Auth's `verifyPassword`).
   * Useful for deterministic concurrency tests pausing sign-in or password changes after reading the old hash.
   */
  passwordVerify?: PasswordVerifyFn;
}

interface SignInAttemptStore {
  verifiedHash?: string;
}

/**
 * Returns true ONLY when the runtime explicitly declares local development or test mode.
 * Missing/unset `NODE_ENV` fails closed to prevent accidental dev fallbacks in staging/prod.
 */
export function isExplicitDevOrTestEnv(
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean {
  const normalized = nodeEnv?.trim().toLowerCase();
  return normalized === "development" || normalized === "test";
}

export function isLoopbackHost(host: string | undefined | null): boolean {
  if (!host) return false;
  const trimmed = host.trim().toLowerCase();
  if (!trimmed || trimmed.includes(",") || trimmed.includes("/")) {
    return false;
  }
  return LOOPBACK_HOSTS.has(trimmed);
}

/**
 * Validates that a PostgreSQL connection URL targets a known loopback host with
 * ZERO query-string `host` / `hostaddr` overrides or multi-host lists.
 * Absent/empty URLs fail closed (`false`).
 */
export function isLoopbackDatabaseUrl(
  rawUrl: string | undefined | null,
): boolean {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    return false;
  }

  // Reject any query-string host/hostaddr override because pg-connection-string
  // gives `?host=...` precedence over URL.hostname.
  for (const [key] of parsed.searchParams.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === "host" || lowerKey === "hostaddr") {
      return false;
    }
  }

  // Reject multi-host libpq connection strings (e.g. postgres://localhost,remote/db).
  const authorityPart =
    trimmed.slice(`${parsed.protocol}//`.length).split(/[/?#]/)[0] ?? "";
  const hostPortPart = authorityPart.includes("@")
    ? authorityPart.slice(authorityPart.lastIndexOf("@") + 1)
    : authorityPart;
  if (hostPortPart.includes(",")) {
    return false;
  }

  return isLoopbackHost(parsed.hostname);
}

interface PgClientLikeOptions {
  connectionString?: unknown;
  host?: unknown;
}

interface DrizzleDbWithClient {
  $client?: {
    options?: PgClientLikeOptions;
    connectionParameters?: { host?: unknown };
  };
}

/**
 * Evaluates loopback evidence strictly from the ACTUAL injected `pg.Pool` / `pg.Client`.
 * Never falls back to unrelated `process.env.DATABASE_URL` when a pool has no explicit
 * destination (because `pg` resolves missing pool host from `PGHOST`, not `DATABASE_URL`).
 */
function hasLoopbackClientDestination(db: AppDb): boolean {
  const client = (db as DrizzleDbWithClient).$client;
  if (!client) {
    return false;
  }

  const clientOpts = client.options;
  const connHost = client.connectionParameters?.host;

  let hasAnyEvidence = false;

  if (clientOpts) {
    if (typeof clientOpts.connectionString === "string") {
      hasAnyEvidence = true;
      if (!isLoopbackDatabaseUrl(clientOpts.connectionString)) {
        return false;
      }
    }
    if (typeof clientOpts.host === "string") {
      hasAnyEvidence = true;
      if (!isLoopbackHost(clientOpts.host)) {
        return false;
      }
    }
  }

  if (typeof connHost === "string") {
    hasAnyEvidence = true;
    if (!isLoopbackHost(connHost)) {
      return false;
    }
  }

  // If the actual injected client has no explicit loopback connectionString/host
  // (e.g. `new pg.Pool()` configured via PGHOST or opaque mock), fail closed.
  return hasAnyEvidence;
}

/**
 * Resolves whether the target Postgres destination is provably loopback.
 * - When an injected `db` is provided, requires positive loopback evidence from
 *   the ACTUAL injected client/pool (an explicit loopback `databaseUrl` can NEVER
 *   override a remote or unknown injected client, and an unrelated `DATABASE_URL`
 *   env var is NEVER trusted for a `pg.Pool` with empty options / `PGHOST`).
 * - When `databaseUrl` is also supplied alongside `db`, BOTH must be valid loopback
 *   (rejects conflicting or smuggled destinations).
 */
export function hasKnownLoopbackDbDestination(options?: {
  databaseUrl?: string;
  db?: AppDb;
}): boolean {
  if (
    options?.databaseUrl !== undefined &&
    !isLoopbackDatabaseUrl(options.databaseUrl)
  ) {
    return false;
  }

  if (options?.db !== undefined) {
    return hasLoopbackClientDestination(options.db);
  }

  if (options?.databaseUrl !== undefined) {
    return isLoopbackDatabaseUrl(options.databaseUrl);
  }

  return false;
}

export function canUseLocalDevFallbacks(options?: {
  nodeEnv?: string;
  databaseUrl?: string;
  db?: AppDb;
}): boolean {
  return (
    isExplicitDevOrTestEnv(options?.nodeEnv) &&
    hasKnownLoopbackDbDestination({
      databaseUrl: options?.databaseUrl,
      db: options?.db,
    })
  );
}

export function parseAllowPublicSignup(
  raw: string | boolean | undefined = process.env.ALLOW_PUBLIC_SIGNUP,
): boolean {
  if (typeof raw === "boolean") {
    return raw;
  }
  if (typeof raw !== "string") {
    return false;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

export function resolveAuthSecret(
  explicitSecret: string | undefined,
  databaseUrl: string | undefined,
  db: AppDb,
): string {
  const candidate = (
    explicitSecret ??
    process.env.BETTER_AUTH_SECRET ??
    ""
  ).trim();
  if (/change_me/i.test(candidate)) {
    throw new Error(
      "BETTER_AUTH_SECRET contains a placeholder value ('CHANGE_ME'); generate a unique secret with `openssl rand -hex 32`.",
    );
  }
  if (candidate.length >= 32) {
    return candidate;
  }

  if (
    !canUseLocalDevFallbacks({
      nodeEnv: process.env.NODE_ENV,
      databaseUrl,
      db,
    })
  ) {
    throw new Error(
      "BETTER_AUTH_SECRET must be explicitly set (>= 32 characters) unless NODE_ENV is 'development' or 'test' with a known loopback database destination.",
    );
  }

  if (candidate.length > 0) {
    throw new Error(
      "BETTER_AUTH_SECRET is set but shorter than 32 characters; provide a secret with at least 32 characters.",
    );
  }

  return DEV_FALLBACK_SECRET;
}

function resolveBaseURL(explicitBaseURL?: string): string {
  const raw = (
    explicitBaseURL ??
    process.env.BETTER_AUTH_URL ??
    process.env.APP_URL ??
    "http://127.0.0.1:3001"
  ).trim();
  return raw.replace(/\/+$/, "");
}

function resolveTrustedOrigins(baseURL: string, explicit?: string[]): string[] {
  const set = new Set<string>([baseURL]);
  if (isExplicitDevOrTestEnv(process.env.NODE_ENV)) {
    set.add("http://localhost");
    set.add("http://localhost:3001");
    set.add("http://127.0.0.1:3001");
    set.add("http://localhost:5173");
    set.add("http://127.0.0.1:5173");
  }
  for (const origin of explicit ?? []) {
    const trimmed = origin.trim();
    if (trimmed) {
      set.add(trimmed);
    }
  }
  return [...set];
}

export function createAuth(options: CreateAuthOptions) {
  const baseURL = resolveBaseURL(options.baseURL);
  const basePath = options.basePath ?? "/api/auth";
  const allowPublicSignup = parseAllowPublicSignup(options.allowPublicSignup);
  const cookiePrefix = options.cookiePrefix ?? DEFAULT_COOKIE_PREFIX;
  const secret = resolveAuthSecret(
    options.secret,
    options.databaseUrl,
    options.db,
  );
  const localDevOrTest = isExplicitDevOrTestEnv(process.env.NODE_ENV);
  const verifyFn: PasswordVerifyFn = options.passwordVerify ?? verifyPassword;
  const signInStore = new AsyncLocalStorage<SignInAttemptStore>();

  const matchesCurrentCredential = async (
    tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0],
    userId: string,
    submittedPassword: string | undefined,
    verifiedHash: string | undefined,
  ): Promise<boolean> => {
    const [liveAccount] = await tx
      .select({ password: authAccount.password })
      .from(authAccount)
      .where(
        and(
          eq(authAccount.userId, userId),
          eq(authAccount.providerId, "credential"),
        ),
      )
      .for("share");

    if (!liveAccount?.password) {
      return false;
    }
    if (verifiedHash !== undefined) {
      return liveAccount.password === verifiedHash;
    }
    if (submittedPassword !== undefined) {
      return verifyFn({
        hash: liveAccount.password,
        password: submittedPassword,
      });
    }
    return false;
  };

  const auth = betterAuth({
    appName: "Perca",
    baseURL,
    basePath,
    secret,
    // Disable Better Auth's built-in /change-password endpoint until needed in M5.
    disabledPaths: ["/change-password"],
    trustedOrigins: resolveTrustedOrigins(baseURL, options.trustedOrigins),
    database: drizzleAdapter(options.db, {
      provider: "pg",
      schema: {
        user: authUser,
        session: authSession,
        account: authAccount,
        verification: authVerification,
      },
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: !allowPublicSignup,
      autoSignIn: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      password: {
        hash: (password: string): Promise<string> => hashPassword(password),
        verify: async ({ hash, password }): Promise<boolean> => {
          const valid = await verifyFn({ hash, password });
          if (valid) {
            const store = signInStore.getStore();
            if (store) {
              store.verifiedHash = hash;
            }
          }
          return valid;
        },
      },
    },
    databaseHooks: {
      session: {
        create: {
          // Pre-insert check rejects sign-in cleanly if password rotated during verify().
          before: async (session, ctx) => {
            if (ctx?.path !== "/sign-in/email") {
              return { data: session };
            }
            const verifiedHash = signInStore.getStore()?.verifiedHash;
            const submittedPassword =
              typeof ctx.body?.password === "string"
                ? ctx.body.password
                : undefined;

            const stillCurrent = await options.db.transaction((tx) =>
              matchesCurrentCredential(
                tx,
                session.userId,
                submittedPassword,
                verifiedHash,
              ),
            );
            if (!stillCurrent) {
              throw new APIError("UNAUTHORIZED", {
                message: "Credentials were rotated during sign-in.",
              });
            }
            return { data: session };
          },
          // Post-insert serialized check closes the window between before() and INSERT:
          // `auth_account FOR SHARE` strictly orders against `seedOwner`'s `FOR UPDATE` +
          // `DELETE FROM auth_session`, guaranteeing zero surviving sessions on rotation.
          after: async (session, ctx) => {
            if (ctx?.path !== "/sign-in/email" || !session?.id) {
              return;
            }
            const verifiedHash = signInStore.getStore()?.verifiedHash;
            const submittedPassword =
              typeof ctx.body?.password === "string"
                ? ctx.body.password
                : undefined;

            const stillCurrent = await options.db.transaction(async (tx) => {
              const ok = await matchesCurrentCredential(
                tx,
                session.userId,
                submittedPassword,
                verifiedHash,
              );
              if (!ok) {
                await tx
                  .delete(authSession)
                  .where(eq(authSession.id, session.id));
              }
              return ok;
            });

            if (!stillCurrent) {
              throw new APIError("UNAUTHORIZED", {
                message: "Credentials were rotated during sign-in.",
              });
            }
          },
        },
      },
    },
    session: {
      expiresIn: SESSION_MAX_AGE_SECONDS,
      updateAge: 60 * 60 * 24, // refresh daily
    },
    advanced: {
      cookiePrefix,
      useSecureCookies: !localDevOrTest || baseURL.startsWith("https://"),
    },
  });

  const originalHandler = auth.handler.bind(auth);
  auth.handler = (request: Request) =>
    signInStore.run({}, () => originalHandler(request));

  return auth;
}

export type AuthInstance = ReturnType<typeof createAuth>;
