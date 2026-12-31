import pg from "pg";
import type PgBoss from "pg-boss";

export const SHARED_EXTENSIONS_SCHEMA = "extensions" as const;

const PG_IDENTIFIER_RE = /^[a-z_][a-z0-9_]*$/;
const MAX_PG_IDENTIFIER_LENGTH = 63;

export interface QueryableClient {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>>;
}

export type PgBossDbAdapter = PgBoss.Db;

export interface PgPoolOptions extends pg.PoolConfig {
  searchPath?: readonly string[];
}

export interface PgClientOptions extends pg.ClientConfig {
  searchPath?: readonly string[];
}

export function assertPgIdentifier(
  identifier: string,
  label = "identifier",
): string {
  if (
    typeof identifier !== "string" ||
    identifier.length === 0 ||
    identifier.length > MAX_PG_IDENTIFIER_LENGTH ||
    !PG_IDENTIFIER_RE.test(identifier)
  ) {
    throw new Error(
      `Invalid Postgres ${label} "${identifier}": must match ${PG_IDENTIFIER_RE.source} and be <= ${MAX_PG_IDENTIFIER_LENGTH} chars.`,
    );
  }
  return identifier;
}

export function buildSearchPath(schemas: readonly string[]): string {
  if (schemas.length === 0) {
    throw new Error("searchPath must include at least one schema.");
  }
  return schemas
    .map((schema) => assertPgIdentifier(schema, "schema"))
    .join(",");
}

export function buildSearchPathOption(schemas: readonly string[]): string {
  return `-c search_path=${buildSearchPath(schemas)}`;
}

/**
 * Tokenizes a Postgres startup `options` string on unescaped whitespace while
 * preserving backslash-escaped characters (e.g. `\ `).
 */
function tokenizePgOptions(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let escaped = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === undefined) {
      break;
    }

    if (escaped) {
      current += `\\${ch}`;
      escaped = false;
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += ch;
  }

  if (escaped) {
    current += "\\";
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function stripSearchPathTokens(tokens: readonly string[]): string[] {
  const kept: string[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      break;
    }

    // Matches `-c search_path=...` or `-c search_path <value>`
    if (token === "-c") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        const lowerNext = next.toLowerCase();
        if (lowerNext.startsWith("search_path=")) {
          i += 1;
          continue;
        }
        if (lowerNext === "search_path") {
          i += tokens[i + 2] !== undefined ? 2 : 1;
          continue;
        }
      }
      kept.push(token);
      continue;
    }

    const lower = token.toLowerCase();

    // Matches `-csearch_path=...` or `--search_path=...`
    if (
      lower.startsWith("-csearch_path=") ||
      lower.startsWith("--search_path=")
    ) {
      continue;
    }

    // Matches `--search_path <value>`
    if (lower === "--search_path") {
      if (tokens[i + 1] !== undefined) {
        i += 1;
      }
      continue;
    }

    kept.push(token);
  }

  return kept;
}

export function normalizePgOptionsString(
  rawOptionStrings: readonly (string | undefined)[],
  searchPath?: readonly string[],
): string | undefined {
  const tokens: string[] = [];
  for (const raw of rawOptionStrings) {
    if (raw && raw.trim().length > 0) {
      tokens.push(...tokenizePgOptions(raw));
    }
  }

  const hasSearchPath = searchPath !== undefined && searchPath.length > 0;
  const filteredTokens = hasSearchPath ? stripSearchPathTokens(tokens) : tokens;

  if (hasSearchPath) {
    filteredTokens.push(buildSearchPathOption(searchPath));
  }

  if (filteredTokens.length === 0) {
    return undefined;
  }

  return filteredTokens.join(" ");
}

export function withSearchPathInConnectionString(
  connectionString: string,
  schemas?: readonly string[],
  extraOptions?: string,
): string {
  const url = new URL(connectionString);
  const queryOptions = url.searchParams.getAll("options");
  url.searchParams.delete("options");

  const normalized = normalizePgOptionsString(
    [...queryOptions, extraOptions],
    schemas,
  );
  if (normalized) {
    url.searchParams.set("options", normalized);
  }
  return url.toString();
}

function normalizePgConnectionConfig<
  T extends {
    connectionString?: string;
    options?: string;
    searchPath?: readonly string[];
  },
>(config: T): Omit<T, "searchPath"> {
  const { searchPath, connectionString, options, ...rest } = config;

  if (connectionString !== undefined) {
    const normalizedConnectionString = withSearchPathInConnectionString(
      connectionString,
      searchPath,
      options,
    );
    return {
      ...rest,
      connectionString: normalizedConnectionString,
    } as Omit<T, "searchPath">;
  }

  const normalizedOptions = normalizePgOptionsString([options], searchPath);
  return {
    ...rest,
    ...(normalizedOptions ? { options: normalizedOptions } : {}),
  } as Omit<T, "searchPath">;
}

export function createPgPool(config: PgPoolOptions): pg.Pool {
  const normalized = normalizePgConnectionConfig(config);
  return new pg.Pool({
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...normalized,
  });
}

export function createPgClient(config: PgClientOptions): pg.Client {
  const normalized = normalizePgConnectionConfig(config);
  return new pg.Client({
    connectionTimeoutMillis: 10_000,
    ...normalized,
  });
}

export function createPgBossTxAdapter(client: pg.PoolClient): PgBoss.Db {
  return {
    async executeSql(text: string, values?: unknown[]) {
      const result = await client.query(text, values);
      return { rows: result.rows };
    },
  };
}
