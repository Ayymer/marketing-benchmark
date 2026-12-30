import { fileURLToPath } from "node:url";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";
import * as schema from "./schema/index.js";

export type AppDb = NodePgDatabase<typeof schema>;
export type AppDbTransaction = Parameters<
  Parameters<AppDb["transaction"]>[0]
>[0];
export type AppDbOrTx = AppDb | AppDbTransaction;

/**
 * Absolute path to `@perca/core`'s Drizzle SQL migrations directory, resolved
 * via `import.meta.url` (works identically from `src/` and compiled `dist/`,
 * never dependent on `process.cwd()`).
 */
export const PERCA_MIGRATIONS_DIR = fileURLToPath(
  new URL("../../drizzle", import.meta.url),
);

export function createAppDb(
  client: pg.Pool | pg.PoolClient | pg.Client,
): AppDb {
  return drizzle(client, { schema });
}
