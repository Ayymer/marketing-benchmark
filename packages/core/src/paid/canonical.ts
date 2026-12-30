import crypto from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import type { AppDbOrTx } from "../db/client.js";
import { canonicalJsonStringify } from "../db/jsonb.js";
import type { QueryableClient } from "../db/pool.js";
import { collectorCache } from "../db/schema/projects.js";
import { assertWorkspaceId } from "../services/workspace-scope.js";
import type {
  DeduplicatedTregOperation,
  NormalizedTregTarget,
} from "./types.js";

/**
 * Returns fresh authoritative Postgres wall-clock time (`SELECT NOW()`) on the
 * active connection/transaction (or invokes `nowOverride` when a deterministic
 * test clock is explicitly injected).
 */
export async function queryDbNow(
  client: QueryableClient,
  nowOverride?: () => Date,
): Promise<Date> {
  if (nowOverride) {
    return nowOverride();
  }
  const res = await client.query<{ db_now: Date | string }>(
    "SELECT clock_timestamp() AS db_now",
  );
  const raw = res.rows[0]?.db_now;
  return raw instanceof Date ? raw : new Date(String(raw));
}

/**
 * Prefixes owned by internal subsystems inside `collector_cache` (`media_res:*`
 * for M2b media quota reservations, `migration_pub:*` and `migration_manifest:*`
 * for M2d migration durability markers). Paid cache helpers MUST NEVER read,
 * overwrite, or evict any protected internal key.
 */
export const MEDIA_RESERVATION_CACHE_KEY_PREFIX = "media_res:" as const;
export const MIGRATION_PUB_CACHE_KEY_PREFIX = "migration_pub:" as const;
export const MIGRATION_MANIFEST_CACHE_KEY_PREFIX =
  "migration_manifest:" as const;

export const PROTECTED_INTERNAL_CACHE_KEY_PREFIXES = [
  MEDIA_RESERVATION_CACHE_KEY_PREFIX,
  MIGRATION_PUB_CACHE_KEY_PREFIX,
  MIGRATION_MANIFEST_CACHE_KEY_PREFIX,
] as const;

export function isMediaReservationCacheKey(cacheKey: string): boolean {
  return cacheKey.startsWith(MEDIA_RESERVATION_CACHE_KEY_PREFIX);
}

export function isMigrationInternalCacheKey(cacheKey: string): boolean {
  return (
    cacheKey.startsWith(MIGRATION_PUB_CACHE_KEY_PREFIX) ||
    cacheKey.startsWith(MIGRATION_MANIFEST_CACHE_KEY_PREFIX)
  );
}

export function isProtectedInternalCacheKey(cacheKey: string): boolean {
  return (
    isMediaReservationCacheKey(cacheKey) ||
    isMigrationInternalCacheKey(cacheKey)
  );
}

export function assertNotMediaReservationCacheKey(cacheKey: string): void {
  if (isMediaReservationCacheKey(cacheKey)) {
    throw new Error(
      `Refusing paid collector_cache operation on protected media reservation key "${cacheKey}".`,
    );
  }
  if (isMigrationInternalCacheKey(cacheKey)) {
    throw new Error(
      `Refusing paid collector_cache operation on protected migration internal key "${cacheKey}".`,
    );
  }
}

export function makeTregCacheKey(
  endpoint: string,
  targetIdentifier: string,
  country: string,
): string {
  return crypto
    .createHash("sha256")
    .update(
      `treg:v0:${endpoint}:${country.toUpperCase()}:${targetIdentifier.trim()}`,
    )
    .digest("hex");
}

/**
 * Computes the v2 canonical inputs hash (`inputs_hash_version = 2`) using
 * `canonicalJsonStringify` (exact sorted-key deterministic JSON).
 */
export function makeV2InputsHash(
  endpoint: string,
  targets: readonly Pick<
    NormalizedTregTarget,
    "brandId" | "metaPageId" | "targetIdentifier" | "country"
  >[],
): string {
  const canonicalTargets = targets
    .map((t) => ({
      brandId: t.brandId,
      country: t.country.toUpperCase(),
      metaPageId: t.metaPageId.trim(),
      targetIdentifier: t.targetIdentifier.trim(),
    }))
    .sort((a, b) => a.brandId.localeCompare(b.brandId));

  return crypto
    .createHash("sha256")
    .update(
      canonicalJsonStringify({
        endpoint,
        targets: canonicalTargets,
        version: 2,
      }),
    )
    .digest("hex");
}

/**
 * Serializes the uncached operation key list into canonical sorted-key `text`
 * via `canonicalJsonStringify` (NEVER Postgres `jsonb`).
 */
export function serializeUncachedTargetsCanonical(
  operationKeys: readonly string[],
): string {
  const sortedUnique = [...new Set(operationKeys)].sort((a, b) =>
    a.localeCompare(b),
  );
  return canonicalJsonStringify(sortedUnique);
}

/**
 * Derives a stable provider-side `Idempotency-Key` bound strictly to
 * `(workspaceId, operationKey)` so any ambiguous/stale redispatch for the same
 * workspace operation carries the identical idempotency key for provider-side
 * deduplication (P0.1).
 */
export function makeOperationIdempotencyKey(
  workspaceId: string,
  operationKey: string,
): string {
  const wsId = assertWorkspaceId(workspaceId);
  return crypto
    .createHash("sha256")
    .update(`treg-op:v3:${wsId}:${operationKey}`)
    .digest("hex")
    .slice(0, 36);
}

export function groupDeduplicatedOperations(
  targets: readonly NormalizedTregTarget[],
): DeduplicatedTregOperation[] {
  const byKey = new Map<string, DeduplicatedTregOperation>();
  for (const target of targets) {
    let op = byKey.get(target.cacheKey);
    if (!op) {
      op = {
        operationKey: target.cacheKey,
        metaPageId: target.metaPageId,
        targetIdentifier: target.targetIdentifier,
        channel: target.channel,
        country: target.country,
        brands: [],
      };
      byKey.set(target.cacheKey, op);
    }
    op.brands.push(target);
  }
  return [...byKey.values()].sort((a, b) =>
    a.operationKey.localeCompare(b.operationKey),
  );
}

/**
 * Looks up a fresh workspace-scoped paid `collector_cache` row, refusing
 * protected `media_res:*` keys.
 */
export async function getValidWorkspacePaidCacheRow(
  db: AppDbOrTx,
  workspaceId: string,
  cacheKey: string,
  now: Date = new Date(),
): Promise<typeof collectorCache.$inferSelect | null> {
  const wsId = assertWorkspaceId(workspaceId);
  assertNotMediaReservationCacheKey(cacheKey);

  const rows = await db
    .select()
    .from(collectorCache)
    .where(
      and(
        eq(collectorCache.workspaceId, wsId),
        eq(collectorCache.cacheKey, cacheKey),
        eq(collectorCache.capability, "paid_ads"),
        gt(collectorCache.expiresAt, now),
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MEDIA_RESERVATION_CACHE_KEY_PREFIX})`,
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_PUB_CACHE_KEY_PREFIX})`,
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_MANIFEST_CACHE_KEY_PREFIX})`,
      ),
    )
    .limit(1);

  return rows[0] ?? null;
}

/**
 * Evicts a single corrupt/stale paid cache entry strictly scoped to
 * `workspaceId` and `capability = 'paid_ads'`, NEVER touching `media_res:*` keys.
 */
export async function evictWorkspacePaidCacheKey(
  db: AppDbOrTx,
  workspaceId: string,
  cacheKey: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  assertNotMediaReservationCacheKey(cacheKey);

  const deleted = await db
    .delete(collectorCache)
    .where(
      and(
        eq(collectorCache.workspaceId, wsId),
        eq(collectorCache.cacheKey, cacheKey),
        eq(collectorCache.capability, "paid_ads"),
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MEDIA_RESERVATION_CACHE_KEY_PREFIX})`,
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_PUB_CACHE_KEY_PREFIX})`,
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_MANIFEST_CACHE_KEY_PREFIX})`,
      ),
    )
    .returning({ cacheKey: collectorCache.cacheKey });

  return deleted.length > 0;
}

/**
 * Purges expired `paid_ads` entries from `collector_cache` for a workspace.
 * Explicitly excludes `media_res:*` keys so M2b media reservation markers are
 * NEVER evicted.
 */
export async function purgeExpiredPaidCacheEntries(
  db: AppDbOrTx,
  workspaceId: string,
  now: Date = new Date(),
): Promise<number> {
  const wsId = assertWorkspaceId(workspaceId);

  const deleted = await db
    .delete(collectorCache)
    .where(
      and(
        eq(collectorCache.workspaceId, wsId),
        eq(collectorCache.capability, "paid_ads"),
        lt(collectorCache.expiresAt, now),
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MEDIA_RESERVATION_CACHE_KEY_PREFIX})`,
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_PUB_CACHE_KEY_PREFIX})`,
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_MANIFEST_CACHE_KEY_PREFIX})`,
      ),
    )
    .returning({ cacheKey: collectorCache.cacheKey });

  return deleted.length;
}
