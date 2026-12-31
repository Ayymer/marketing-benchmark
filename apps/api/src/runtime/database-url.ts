export interface ResolveDatabaseUrlOptions {
  override?: string;
  env?: Record<string, string | undefined>;
}

const LOCAL_DEV_DATABASE_URL =
  "postgres://perca:perca_dev_password@127.0.0.1:5432/perca_dev";

/**
 * Resolves the Postgres connection URL with safe RFC 3986 credential encoding:
 * 1. Explicit `override` or `DATABASE_URL` env var (for managed Postgres / dev)
 * 2. Discrete `PERCA_PG_HOST` / `PERCA_PG_PORT` / `PERCA_PG_USER` /
 *    `PERCA_PG_PASSWORD` / `PERCA_PG_DB` variables — percent-encoding user,
 *    password, and database name so passwords containing `/`, `+`, `@`, `?`,
 *    or `#` never corrupt URL parsing (P0.7).
 * 3. Local development loopback fallback.
 */
export function resolveDatabaseUrl(
  options: ResolveDatabaseUrlOptions = {},
): string {
  const env = options.env ?? process.env;
  const explicit = options.override?.trim() || env.DATABASE_URL?.trim();
  if (explicit) {
    return explicit;
  }

  const host = env.PERCA_PG_HOST?.trim();
  const password = env.PERCA_PG_PASSWORD;
  if (host || (password !== undefined && password.length > 0)) {
    const resolvedHost = host || "127.0.0.1";
    const resolvedPort = env.PERCA_PG_PORT?.trim() || "5432";
    const resolvedUser = env.PERCA_PG_USER?.trim() || "perca";
    const resolvedDb = env.PERCA_PG_DB?.trim() || "perca";
    const encodedUser = encodeURIComponent(resolvedUser);
    const encodedPassword = encodeURIComponent(password ?? "");
    const encodedDb = encodeURIComponent(resolvedDb);
    return `postgres://${encodedUser}:${encodedPassword}@${resolvedHost}:${resolvedPort}/${encodedDb}`;
  }

  return LOCAL_DEV_DATABASE_URL;
}
