import type pg from "pg";
import type { AppDb } from "../../src/db/index.js";
import { workspaces } from "../../src/db/schema/index.js";
import type { SafeFetchResponse } from "../../src/ports/index.js";
import { createProject } from "../../src/services/projects-service.js";

export const WS_ALPHA = "ws-alpha";
export const WS_BETA = "ws-beta";

export function must<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return value;
}

/**
 * `PgTestHarness.resetTables()` truncates `workspaces` too, so M2a tests
 * explicitly re-seed workspaces before creating domain rows.
 */
export async function seedWorkspaces(
  db: AppDb,
  ids: readonly string[] = [WS_ALPHA, WS_BETA],
): Promise<void> {
  const now = new Date();
  for (const id of ids) {
    await db
      .insert(workspaces)
      .values({
        id,
        name: `Workspace ${id}`,
        slug: id,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
  }
}

export async function seedBenchmarkProject(
  db: AppDb,
  workspaceId: string,
  options: {
    name?: string;
    country?: string;
  } = {},
) {
  const created = await createProject(db, workspaceId, {
    name: options.name ?? "French Neobanks Q4",
    description: "Retail banking benchmark in France",
    country: options.country ?? "FR",
    brands: [
      {
        name: "BoursoBank",
        domain: "boursorama.com",
        aliases: ["Boursorama", "Bourso"],
        overrides: {
          entryUrl: "https://www.boursobank.com/banque/compte-bancaire",
          metaPageId: "123456789012345",
          googleAdvertiserDomain: "boursobank.com",
          tiktokAdvertiserQuery: "BoursoBank",
          linkedinAdvertiserName: "BoursoBank",
        },
      },
      {
        name: "Fortuneo",
        domain: "fortuneo.fr",
        aliases: ["Fortuneo Banque"],
        overrides: {
          entryUrl: "https://www.fortuneo.fr/compte-bancaire",
          metaPageId: "998877665544332",
        },
      },
    ],
  });

  const brandA = must(created.brands[0], "brandA");
  const brandB = must(created.brands[1], "brandB");

  return {
    project: created,
    brandA,
    brandB,
  };
}

export function createDeterministicPdfBuffer(marker = "TARIFS-2026"): Buffer {
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% ${marker}\n%%EOF\n`,
    "utf-8",
  );
}

export function makeTextFetchResponse(
  text: string,
  options: {
    status?: number;
    contentType?: string;
    headers?: Record<string, string>;
  } = {},
): SafeFetchResponse {
  const status = options.status ?? 200;
  const contentType = options.contentType ?? "text/csv; charset=utf-8";
  const buffer = Buffer.from(text, "utf-8");
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { "content-type": contentType, ...(options.headers ?? {}) },
    contentType,
    text,
    buffer,
    byteLength: buffer.byteLength,
    isBinary: false,
    truncated: false,
  };
}

export function makeBinaryFetchResponse(
  buffer: Buffer,
  options: {
    status?: number;
    contentType?: string;
    headers?: Record<string, string>;
  } = {},
): SafeFetchResponse {
  const status = options.status ?? 200;
  const contentType = options.contentType ?? "application/pdf";
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { "content-type": contentType, ...(options.headers ?? {}) },
    contentType,
    text: "",
    buffer,
    byteLength: buffer.byteLength,
    isBinary: true,
    truncated: false,
  };
}

export async function getBackendPid(client: pg.PoolClient): Promise<number> {
  const res = await client.query<{ pid: number }>(
    "SELECT pg_backend_pid()::int AS pid",
  );
  return must(res.rows[0]?.pid, "backend pid");
}

/**
 * Deterministically waits until a Postgres backend using `applicationName` is
 * actively blocked on a Postgres lock (`wait_event_type = 'Lock'`).
 * When `expectedBlockerPid` is provided (P1.9), also verifies that
 * `pg_blocking_pids(pid)` contains that exact blocking backend PID.
 */
export async function waitForPgLockWait(
  observerPool: pg.Pool,
  applicationName: string,
  options: { expectedBlockerPid?: number; timeoutMs?: number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const expectedBlockerPid = options.expectedBlockerPid;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const res =
      expectedBlockerPid !== undefined
        ? await observerPool.query<{ waiting: number }>(
            `SELECT COUNT(*)::int AS waiting
             FROM pg_stat_activity
             WHERE datname = current_database()
               AND application_name = $1
               AND wait_event_type = 'Lock'
               AND $2::int = ANY(pg_blocking_pids(pid))`,
            [applicationName, expectedBlockerPid],
          )
        : await observerPool.query<{ waiting: number }>(
            `SELECT COUNT(*)::int AS waiting
             FROM pg_stat_activity
             WHERE datname = current_database()
               AND application_name = $1
               AND wait_event_type = 'Lock'`,
            [applicationName],
          );
    if ((res.rows[0]?.waiting ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for Postgres lock wait on application_name="${applicationName}"${expectedBlockerPid !== undefined ? ` blocked by pid=${expectedBlockerPid}` : ""}.`,
  );
}
