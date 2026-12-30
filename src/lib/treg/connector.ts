import crypto from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import { getDb, getSqliteFromAppDb, type AppDb } from "@/db";
import {
  approvalTokens,
  collectorCache,
  observations,
  paidOperations,
  projectBrands,
  projects,
  runs,
} from "@/db/schema";
import { safeFetch, type SafeFetchOptions } from "../net/safe-fetch";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import { safeJsonParse } from "../utils";
import { redactDeep, redactSecretValue } from "../vault/crypto";
import {
  markSecretVerified,
  readDecryptedConnectorSecret,
  TREG_SECRET_KEY,
  type VaultOptions,
} from "../vault/store";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  ANYAPI_LINKEDIN_ADS_ENDPOINT,
  assertAllowlistedTregEndpoint,
  assertTregOriginUrl,
  HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
  microToUsd,
  SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
  SCRAPECREATORS_TIKTOK_ADS_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
  TREG_ALLOWED_ORIGIN,
  TregPolicyError,
  verifyFreshTregPrice,
  type TregPriceFetcher,
} from "./pricing";
import { getTregEndpointMeta } from "./endpoints";
import type { CampaignChannel } from "../workspace/campaign-taxonomy";
import type {
  BrandOverrides,
  ObservationLink,
  PaidAdSampleItem,
  PaidAdsValue,
  RunInputsSnapshot,
} from "../types";

const APPROVAL_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PAID_OP_LEASE_MS = 2 * 60 * 1000; // 2 minutes cross-worker in_flight lease
const MAX_COMPLETE_AD_IDS = 5000;
export const MAX_SAMPLE_ADS = 100;
export const TREG_CALL_MAX_BYTES = 1_500_000;

// In-process deduplication keyed strictly by validated `approvalTokenId`
// (token is ALWAYS validated BEFORE checking or joining this map).
const inFlightByApprovalToken = new Map<string, Promise<TregExecuteResult>>();

export interface NormalizedTregTarget {
  brandId: string;
  brandName: string;
  domain: string;
  metaPageId: string;
  targetIdentifier: string;
  channel: CampaignChannel;
  country: string;
  cacheKey: string;
}

interface DeduplicatedTregOperation {
  operationKey: string; // normalized (endpoint, country, targetIdentifier) hash == cacheKey
  metaPageId: string;
  targetIdentifier: string;
  channel: CampaignChannel;
  country: string;
  brands: NormalizedTregTarget[];
}

export interface TregQuoteResult {
  approvalTokenId: string;
  projectId: string;
  endpoint: string;
  channel: CampaignChannel;
  unitPriceUsd: number;
  unitPriceMicro: number;
  cachedCalls: number;
  uncachedCalls: number;
  quotedTotalUsd: number;
  expiresAt: string;
  priceSourceUrl: string;
  targets: Array<{
    brandId: string;
    brandName: string;
    domain: string;
    metaPageId: string;
    targetIdentifier?: string;
    cached: boolean;
    deduplicatedTarget?: boolean;
    estimatedCostUsd: number;
  }>;
}

export interface TregExecuteResult {
  runId: string;
  projectId: string;
  endpoint: string;
  channel: CampaignChannel;
  quotedCostUsd: number;
  actualCostUsd: number | null;
  costStatus: "free" | "confirmed" | "uncertain" | "not_charged";
  deduplicated?: boolean;
  results: Array<{
    brandId: string;
    brandName: string;
    status: string;
    cached: boolean;
    costUsd: number;
    costStatus: "free" | "confirmed" | "uncertain" | "not_charged";
    costSource?: "provider_header" | "estimated_from_quote" | "cache" | "none";
    activeAdCount: number | null;
    adsReturned: number;
    truncated: boolean;
    error: string | null;
  }>;
}

export interface TregDeps extends VaultOptions {
  fetchOptions?: SafeFetchOptions;
  priceFetcher?: TregPriceFetcher;
}

export function makeTregCacheKey(
  endpoint: string,
  metaPageId: string,
  country: string
): string {
  return crypto
    .createHash("sha256")
    .update(`treg:v0:${endpoint}:${country.toUpperCase()}:${metaPageId.trim()}`)
    .digest("hex");
}

function makeInputsHash(endpoint: string, targets: NormalizedTregTarget[]): string {
  const canonical = targets
    .map((t) => ({
      brandId: t.brandId,
      metaPageId: t.metaPageId.trim(),
      country: t.country.toUpperCase(),
    }))
    .sort((a, b) => a.brandId.localeCompare(b.brandId));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ endpoint, targets: canonical }))
    .digest("hex");
}

/**
 * Derives the provider `Idempotency-Key` deterministically from the reserved
 * normalized operation `(endpoint, country, metaPageId)` + approval token,
 * NOT per-brand, so multiple brands sharing a Meta Page ID share one operation.
 */
function makeOperationIdempotencyKey(
  approvalTokenId: string,
  operationKey: string
): string {
  return crypto
    .createHash("sha256")
    .update(`treg-op:v1:${approvalTokenId}:${operationKey}`)
    .digest("hex")
    .slice(0, 36);
}

function groupDeduplicatedOperations(
  targets: NormalizedTregTarget[]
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
  return [...byKey.values()];
}

function buildTregCallUrl(
  endpoint: string,
  op: Pick<DeduplicatedTregOperation, "metaPageId" | "targetIdentifier" | "country">
): string {
  let callParams: URLSearchParams;
  switch (endpoint) {
    case SCRAPECREATORS_TREG_ENDPOINT:
      callParams = new URLSearchParams({
        pageId: op.metaPageId,
        country: op.country,
        status: "ACTIVE",
        sort_by: "total_impressions",
      });
      break;
    case SCRAPECREATORS_GOOGLE_ADS_ENDPOINT:
      callParams = new URLSearchParams({
        domain: op.targetIdentifier,
        country: op.country,
      });
      break;
    case SCRAPECREATORS_TIKTOK_ADS_ENDPOINT:
      callParams = new URLSearchParams({
        query: op.targetIdentifier,
        country: op.country,
      });
      break;
    case ANYAPI_LINKEDIN_ADS_ENDPOINT:
    case HARVESTAPI_LINKEDIN_ADS_ENDPOINT:
      callParams = new URLSearchParams({
        query: op.targetIdentifier,
        country: op.country,
      });
      break;
    default:
      callParams = new URLSearchParams({
        page_id: op.metaPageId,
        country: op.country,
      });
      break;
  }
  return `${TREG_ALLOWED_ORIGIN}/call/${endpoint}?${callParams.toString()}`;
}

function buildChannelDeepLink(
  endpoint: string,
  op: Pick<DeduplicatedTregOperation, "metaPageId" | "targetIdentifier" | "country" | "channel">
): ObservationLink {
  switch (op.channel) {
    case "google_youtube":
      return {
        label: `Google Ads Transparency (${op.targetIdentifier})`,
        url: `https://adstransparency.google.com/?region=${encodeURIComponent(op.country)}&domain=${encodeURIComponent(op.targetIdentifier)}`,
      };
    case "tiktok":
      return {
        label: `TikTok Ad Library (${op.targetIdentifier})`,
        url: `https://library.tiktok.com/ads?region=${encodeURIComponent(op.country)}&adv_name=${encodeURIComponent(op.targetIdentifier)}`,
      };
    case "linkedin":
      return {
        label: `LinkedIn Ad Library (${op.targetIdentifier})`,
        url: `https://www.linkedin.com/ad-library/search?accountOwner=${encodeURIComponent(op.targetIdentifier)}&countries=${encodeURIComponent(op.country)}`,
      };
    default:
      return {
        label: `Meta Ad Library (Page ${op.metaPageId})`,
        url: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${encodeURIComponent(op.country)}&view_all_page_id=${encodeURIComponent(op.metaPageId)}`,
      };
  }
}

async function resolveTargets(
  projectId: string,
  brandIds: string[] | undefined,
  endpoint: string,
  db: AppDb
): Promise<{
  project: typeof projects.$inferSelect;
  targets: NormalizedTregTarget[];
  operations: DeduplicatedTregOperation[];
  allBrands: Array<typeof projectBrands.$inferSelect>;
}> {
  const endpointMeta = getTregEndpointMeta(endpoint);
  const projRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const project = projRows[0];
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }

  const allBrands = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.projectId, projectId));
  allBrands.sort((a, b) => a.position - b.position);

  const selected =
    brandIds && brandIds.length > 0
      ? allBrands.filter((b) => brandIds.includes(b.id))
      : endpointMeta.targetKind === "meta_page_id"
        ? allBrands.filter((b) => {
            const ov = safeJsonParse<BrandOverrides>(b.overridesJson, {});
            return Boolean(ov.metaPageId?.trim());
          })
        : allBrands;

  if (selected.length === 0) {
    throw new TregPolicyError(
      "MISSING_META_PAGE_ID",
      endpointMeta.targetKind === "meta_page_id"
        ? "No brand selected with a pinned Meta Page ID. Open Brand Settings and pin its Meta Page ID first."
        : "No brands selected for Treg multi-channel enrichment.",
      400
    );
  }

  const targets: NormalizedTregTarget[] = [];
  for (const b of selected) {
    const ov = safeJsonParse<BrandOverrides>(b.overridesJson, {});
    const country = project.country.toUpperCase();
    let targetIdentifier = "";

    if (endpointMeta.targetKind === "meta_page_id") {
      const metaPageId = ov.metaPageId?.trim() || "";
      if (!metaPageId) {
        throw new TregPolicyError(
          "MISSING_META_PAGE_ID",
          `Brand "${b.name}" (${b.domain}) does not have a pinned Meta Page ID. Pin it in Brand Settings before requesting Treg Meta Ads enrichment.`,
          400
        );
      }
      targetIdentifier = metaPageId;
    } else if (endpointMeta.targetKind === "domain") {
      targetIdentifier = (ov.googleAdvertiserDomain?.trim() || b.domain || "")
        .toLowerCase()
        .replace(/^www\./, "");
    } else if (endpointMeta.channel === "tiktok") {
      targetIdentifier =
        ov.tiktokAdvertiserQuery?.trim() || b.name.trim() || b.domain.trim();
    } else {
      targetIdentifier =
        ov.linkedinAdvertiserName?.trim() || b.name.trim() || b.domain.trim();
    }

    if (!targetIdentifier) {
      throw new TregPolicyError(
        "MISSING_META_PAGE_ID",
        `Brand "${b.name}" (${b.domain}) is missing a target identifier for ${endpoint}.`,
        400
      );
    }

    targets.push({
      brandId: b.id,
      brandName: b.name,
      domain: b.domain,
      metaPageId: targetIdentifier,
      targetIdentifier,
      channel: endpointMeta.channel,
      country,
      cacheKey: makeTregCacheKey(endpoint, targetIdentifier, country),
    });
  }

  const operations = groupDeduplicatedOperations(targets);
  return { project, targets, operations, allBrands };
}

async function getValidCacheRow(
  cacheKey: string,
  db: AppDb
): Promise<typeof collectorCache.$inferSelect | null> {
  const nowIso = new Date().toISOString();
  const rows = await db
    .select()
    .from(collectorCache)
    .where(and(eq(collectorCache.cacheKey, cacheKey), gt(collectorCache.expiresAt, nowIso)))
    .limit(1);
  return rows[0] || null;
}

type PaidOperationReservationResult =
  | { status: "reserved" }
  | { status: "cached"; cachedRow: typeof collectorCache.$inferSelect };

/**
 * Atomically reserves a cross-worker SQLite `paid_operations` row in `in_flight` state.
 * Fails closed with `DUPLICATE_IN_FLIGHT` if another worker/connection holds an active
 * `in_flight` reservation for the same normalized `(endpoint, metaPageId, country)`,
 * and rechecks live `collector_cache` inside the same atomic transaction so a concurrent
 * execution that already populated the cache never triggers a duplicate paid call.
 */
function acquirePaidOperationReservation(params: {
  db: AppDb;
  operationKey: string;
  endpoint: string;
  metaPageId: string;
  country: string;
  runId: string;
  approvalTokenId: string;
  idempotencyKey: string;
}): PaidOperationReservationResult {
  const sqlite = getSqliteFromAppDb(params.db);
  if (!sqlite) {
    throw new Error("SQLite handle unavailable for paid operation reservation.");
  }
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const leaseExpiresAt = new Date(nowMs + PAID_OP_LEASE_MS).toISOString();

  const tx = sqlite.transaction((): PaidOperationReservationResult => {
    // Reconcile any expired in_flight reservation on this key to uncertain first
    sqlite
      .prepare(
        `UPDATE paid_operations
         SET status = 'uncertain', updated_at = ?
         WHERE operation_key = ? AND status = 'in_flight' AND expires_at <= ?`
      )
      .run(nowIso, params.operationKey, nowIso);

    const existing = sqlite
      .prepare(
        `SELECT status, expires_at FROM paid_operations WHERE operation_key = ?`
      )
      .get(params.operationKey) as { status: string; expires_at: string } | undefined;

    if (existing && existing.status === "in_flight" && existing.expires_at > nowIso) {
      throw new TregPolicyError(
        "DUPLICATE_IN_FLIGHT",
        `A paid Treg request for ${params.metaPageId} (${params.country}) is already in flight. Refusing concurrent duplicate charge.`,
        409
      );
    }

    // Recheck live collector_cache atomically BEFORE acquiring an in_flight reservation:
    // if another concurrent execution populated the cache after our quote/snapshot was taken,
    // skip paid dispatch completely (zero duplicate provider call).
    const freshCache = sqlite
      .prepare(
        `SELECT cache_key, capability, provider, domain, payload_json, fetched_at, expires_at
         FROM collector_cache
         WHERE cache_key = ? AND expires_at > ?
         LIMIT 1`
      )
      .get(params.operationKey, nowIso) as
      | {
          cache_key: string;
          capability: string;
          provider: string;
          domain: string;
          payload_json: string;
          fetched_at: string;
          expires_at: string;
        }
      | undefined;

    if (freshCache) {
      return {
        status: "cached",
        cachedRow: {
          cacheKey: freshCache.cache_key,
          capability: freshCache.capability,
          provider: freshCache.provider,
          domain: freshCache.domain,
          payloadJson: freshCache.payload_json,
          fetchedAt: freshCache.fetched_at,
          expiresAt: freshCache.expires_at,
        },
      };
    }

    if (existing) {
      const info = sqlite
        .prepare(
          `UPDATE paid_operations
           SET endpoint = ?,
               meta_page_id = ?,
               country = ?,
               run_id = ?,
               approval_token_id = ?,
               idempotency_key = ?,
               status = 'in_flight',
               started_at = ?,
               updated_at = ?,
               expires_at = ?
           WHERE operation_key = ? AND status != 'in_flight'`
        )
        .run(
          params.endpoint,
          params.metaPageId,
          params.country,
          params.runId,
          params.approvalTokenId,
          params.idempotencyKey,
          nowIso,
          nowIso,
          leaseExpiresAt,
          params.operationKey
        );
      if (info.changes === 0) {
        throw new TregPolicyError(
          "DUPLICATE_IN_FLIGHT",
          `A paid Treg request for ${params.metaPageId} (${params.country}) is already in flight.`,
          409
        );
      }
    } else {
      try {
        sqlite
          .prepare(
            `INSERT INTO paid_operations
             (operation_key, endpoint, meta_page_id, country, run_id, approval_token_id, idempotency_key, status, started_at, updated_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'in_flight', ?, ?, ?)`
          )
          .run(
            params.operationKey,
            params.endpoint,
            params.metaPageId,
            params.country,
            params.runId,
            params.approvalTokenId,
            params.idempotencyKey,
            nowIso,
            nowIso,
            leaseExpiresAt
          );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/UNIQUE|PRIMARY/i.test(msg)) {
          throw new TregPolicyError(
            "DUPLICATE_IN_FLIGHT",
            `A paid Treg request for ${params.metaPageId} (${params.country}) is already in flight.`,
            409
          );
        }
        throw err;
      }
    }

    return { status: "reserved" };
  });

  return tx();
}

async function updatePaidOperationStatus(
  db: AppDb,
  operationKey: string,
  runId: string,
  status: "completed" | "uncertain" | "failed_not_charged"
): Promise<void> {
  await db
    .update(paidOperations)
    .set({ status, updatedAt: new Date().toISOString() })
    .where(
      and(
        eq(paidOperations.operationKey, operationKey),
        eq(paidOperations.runId, runId)
      )
    );
}

/**
 * Step 1 of metered Treg enrichment:
 * Verifies fresh fixed catalog rate, deduplicates normalized (endpoint, metaPageId, country)
 * targets across brands, checks 24h SQLite cache, and mints a single-use approval token
 * bound to (normalized_inputs, credential_fingerprint, unit_price_micro, uncached_targets, expires_at).
 */
export async function quoteTregMetaAdsEnrichment(
  params: {
    projectId: string;
    brandIds?: string[];
    endpoint?: string;
  },
  deps: TregDeps = {}
): Promise<TregQuoteResult> {
  const db = deps.db || getDb();
  const endpoint = params.endpoint || ALLOWLISTED_TREG_ENDPOINT;
  assertAllowlistedTregEndpoint(endpoint);
  const endpointMeta = getTregEndpointMeta(endpoint);

  // Fails closed if Vault master key is missing/invalid
  const secret = await readDecryptedConnectorSecret(TREG_SECRET_KEY, deps);
  if (!secret) {
    throw new TregPolicyError(
      "TOKEN_NOT_CONFIGURED",
      "No Treg API token is saved in Settings Vault. Add your Treg token before quoting paid enrichment.",
      400
    );
  }

  const { targets, operations } = await resolveTargets(
    params.projectId,
    params.brandIds,
    endpoint,
    db
  );
  const priceQuote = await verifyFreshTregPrice(endpoint, {
    fetchOptions: deps.fetchOptions,
    priceFetcher: deps.priceFetcher,
  });

  const opCacheStatus = new Map<string, boolean>();
  let cachedCalls = 0;
  let uncachedCalls = 0;
  const uncachedOperationKeys: string[] = [];

  for (const op of operations) {
    const cached = Boolean(await getValidCacheRow(op.operationKey, db));
    opCacheStatus.set(op.operationKey, cached);
    if (cached) {
      cachedCalls++;
    } else {
      uncachedCalls++;
      uncachedOperationKeys.push(op.operationKey);
    }
  }
  uncachedOperationKeys.sort();

  const billedOperationsSeen = new Set<string>();
  const targetBreakdown: TregQuoteResult["targets"] = targets.map((target) => {
    const isCached = Boolean(opCacheStatus.get(target.cacheKey));
    const isDuplicateOfSamePage = billedOperationsSeen.has(target.cacheKey);
    billedOperationsSeen.add(target.cacheKey);

    return {
      brandId: target.brandId,
      brandName: target.brandName,
      domain: target.domain,
      metaPageId: target.metaPageId,
      targetIdentifier: target.targetIdentifier,
      cached: isCached,
      deduplicatedTarget: isDuplicateOfSamePage || undefined,
      estimatedCostUsd: isCached || isDuplicateOfSamePage ? 0 : priceQuote.unitPriceUsd,
    };
  });

  const quotedTotalUsd = microToUsd(uncachedCalls * priceQuote.unitPriceMicro);
  const inputsHash = makeInputsHash(endpoint, targets);
  const approvalTokenId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();

  await db.insert(approvalTokens).values({
    tokenId: approvalTokenId,
    projectId: params.projectId,
    endpoint,
    inputsHash,
    credentialFingerprint: secret.fingerprintSha256,
    quotedTotalUsd,
    unitPriceMicro: priceQuote.unitPriceMicro,
    uncachedTargetsJson: JSON.stringify(uncachedOperationKeys),
    expiresAt,
    consumedAt: null,
  });

  return {
    approvalTokenId,
    projectId: params.projectId,
    endpoint,
    channel: endpointMeta.channel,
    unitPriceUsd: priceQuote.unitPriceUsd,
    unitPriceMicro: priceQuote.unitPriceMicro,
    cachedCalls,
    uncachedCalls,
    quotedTotalUsd,
    expiresAt,
    priceSourceUrl: priceQuote.sourceUrl,
    targets: targetBreakdown,
  };
}

export class InvalidTregPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTregPayloadError";
  }
}

function extractSanitizedAdImageUrls(
  ad: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  creativesArr: unknown[]
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushCandidate = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const safe = sanitizeHttpUrl(raw);
    if (!safe || seen.has(safe)) return;
    seen.add(safe);
    out.push(safe);
  };

  const inspectImageContainer = (obj: Record<string, unknown>) => {
    pushCandidate(obj.image_url);
    pushCandidate(obj.imageUrl);
    pushCandidate(obj.resized_image_url);
    pushCandidate(obj.original_image_url);
    pushCandidate(obj.thumbnail_url);
    pushCandidate(obj.thumbnailUrl);
    pushCandidate(obj.preview_image_url);
    pushCandidate(obj.preview_url);
    pushCandidate(obj.previewUrl);
    pushCandidate(obj.cover_image);
    pushCandidate(obj.coverImage);
    pushCandidate(obj.poster_url);
    pushCandidate(obj.posterUrl);
    pushCandidate(obj.media_url);
    pushCandidate(obj.mediaUrl);
    pushCandidate(obj.video_preview_image_url);

    if (Array.isArray(obj.image_urls)) {
      for (const u of obj.image_urls) pushCandidate(u);
    }
    if (Array.isArray(obj.imageUrls)) {
      for (const u of obj.imageUrls) pushCandidate(u);
    }
    if (Array.isArray(obj.images)) {
      for (const img of obj.images) {
        if (typeof img === "string") {
          pushCandidate(img);
        } else if (img && typeof img === "object" && !Array.isArray(img)) {
          const rec = img as Record<string, unknown>;
          pushCandidate(rec.resized_image_url);
          pushCandidate(rec.original_image_url);
          pushCandidate(rec.image_url);
          pushCandidate(rec.thumbnail_url);
          pushCandidate(rec.url);
        }
      }
    }
    if (Array.isArray(obj.cards)) {
      for (const card of obj.cards) {
        if (card && typeof card === "object" && !Array.isArray(card)) {
          const rec = card as Record<string, unknown>;
          pushCandidate(rec.resized_image_url);
          pushCandidate(rec.original_image_url);
          pushCandidate(rec.image_url);
          pushCandidate(rec.video_preview_image_url);
        }
      }
    }
    if (Array.isArray(obj.media)) {
      for (const media of obj.media) {
        if (media && typeof media === "object" && !Array.isArray(media)) {
          const rec = media as Record<string, unknown>;
          pushCandidate(rec.image_url);
          pushCandidate(rec.thumbnail_url);
          pushCandidate(rec.preview_image_url);
          const mType = String(rec.type || rec.media_type || "").toLowerCase();
          if (mType === "image" || mType === "photo") {
            pushCandidate(rec.url);
          }
        }
      }
    }
  };

  for (const c of creativesArr) {
    if (c && typeof c === "object" && !Array.isArray(c)) {
      inspectImageContainer(c as Record<string, unknown>);
    }
  }
  inspectImageContainer(snapshot);
  inspectImageContainer(ad);

  return out.slice(0, 6);
}

function detectAdHasVideo(
  ad: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  creativesArr: unknown[]
): boolean {
  const checkObj = (obj: Record<string, unknown>): boolean => {
    const mediaType = String(
      obj.media_type || obj.display_format || obj.type || ""
    ).toLowerCase();
    if (mediaType === "video") return true;
    if (
      typeof obj.video_url === "string" &&
      obj.video_url.trim().length > 0
    ) {
      return true;
    }
    if (
      typeof obj.video_hd_url === "string" &&
      obj.video_hd_url.trim().length > 0
    ) {
      return true;
    }
    if (
      typeof obj.video_sd_url === "string" &&
      obj.video_sd_url.trim().length > 0
    ) {
      return true;
    }
    if (Array.isArray(obj.videos) && obj.videos.length > 0) return true;
    if (Array.isArray(obj.video_urls) && obj.video_urls.length > 0) return true;
    return false;
  };

  if (checkObj(ad) || checkObj(snapshot)) return true;
  for (const c of creativesArr) {
    if (c && typeof c === "object" && !Array.isArray(c)) {
      if (checkObj(c as Record<string, unknown>)) return true;
    }
  }
  return false;
}

function isPlainObj(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isTemplatePlaceholder(val: string): boolean {
  const trimmed = val.trim();
  return /^\{\{[^}]+\}\}$/.test(trimmed);
}

function pickCleanText(candidates: unknown[]): string {
  let fallback = "";
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!isTemplatePlaceholder(trimmed)) {
      return trimmed;
    }
    if (!fallback) fallback = trimmed;
  }
  return fallback;
}

export function extractMediaFromAdSnapshot(
  snapshot: Record<string, unknown> | null
): {
  displayFormat: string | null;
  imageUrls: string[];
  videoPreviewUrl: string | null;
  videoHdUrl: string | null;
  videoSdUrl: string | null;
  videoUrl: string | null;
  videoHeight: number | null;
  landingUrl: string | null;
} {
  if (!snapshot) {
    return {
      displayFormat: null,
      imageUrls: [],
      videoPreviewUrl: null,
      videoHdUrl: null,
      videoSdUrl: null,
      videoUrl: null,
      videoHeight: null,
      landingUrl: null,
    };
  }

  const displayFormat =
    typeof snapshot.display_format === "string" && snapshot.display_format.trim()
      ? snapshot.display_format.trim().slice(0, 40)
      : null;

  const cards = Array.isArray(snapshot.cards) ? snapshot.cards.filter(isPlainObj) : [];
  const images = Array.isArray(snapshot.images) ? snapshot.images : [];
  const videos = Array.isArray(snapshot.videos) ? snapshot.videos.filter(isPlainObj) : [];

  const imageSet = new Set<string>();
  const addImage = (raw: unknown) => {
    if (typeof raw !== "string" || imageSet.size >= 8) return;
    const safe = sanitizeHttpUrl(raw);
    if (safe) imageSet.add(safe);
  };

  for (const card of cards) {
    addImage(card.resized_image_url);
    if (imageSet.size < 8 && !card.resized_image_url) {
      addImage(card.original_image_url);
    }
  }
  for (const img of images) {
    if (typeof img === "string") {
      addImage(img);
    } else if (isPlainObj(img)) {
      addImage(img.resized_image_url || img.original_image_url || img.url);
    }
  }

  let videoPreviewUrl: string | null = null;
  let videoHdUrl: string | null = null;
  let videoSdUrl: string | null = null;
  let videoUrl: string | null = null;
  let videoHeight: number | null = null;

  const pickUrl = (current: string | null, raw: unknown): string | null => {
    if (current || typeof raw !== "string") return current;
    return sanitizeHttpUrl(raw);
  };
  const pickHeight = (raw: unknown) => {
    if (videoHeight !== null) return;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      videoHeight = Math.round(raw);
    }
  };

  for (const card of cards) {
    videoPreviewUrl = pickUrl(videoPreviewUrl, card.video_preview_image_url);
    videoHdUrl = pickUrl(videoHdUrl, card.video_hd_url || card.videoHdUrl);
    videoSdUrl = pickUrl(videoSdUrl, card.video_sd_url || card.videoSdUrl);
    videoUrl = pickUrl(videoUrl, card.video_url || card.videoUrl);
    pickHeight(card.video_height ?? card.height);
  }
  for (const vid of videos) {
    videoPreviewUrl = pickUrl(
      videoPreviewUrl,
      vid.video_preview_image_url || vid.thumbnail_url || vid.thumbnailUrl
    );
    videoHdUrl = pickUrl(videoHdUrl, vid.video_hd_url || vid.videoHdUrl || vid.hd_url);
    videoSdUrl = pickUrl(videoSdUrl, vid.video_sd_url || vid.videoSdUrl || vid.sd_url);
    videoUrl = pickUrl(videoUrl, vid.video_url || vid.videoUrl || vid.url);
    pickHeight(vid.video_height ?? vid.height);
  }
  videoPreviewUrl = pickUrl(
    videoPreviewUrl,
    snapshot.video_preview_image_url || snapshot.thumbnail_url || snapshot.poster_url
  );
  videoHdUrl = pickUrl(videoHdUrl, snapshot.video_hd_url || snapshot.videoHdUrl);
  videoSdUrl = pickUrl(videoSdUrl, snapshot.video_sd_url || snapshot.videoSdUrl);
  videoUrl = pickUrl(videoUrl, snapshot.video_url || snapshot.videoUrl);
  pickHeight(snapshot.video_height ?? snapshot.height);

  let landingUrl: string | null = null;
  const candidateLinks: unknown[] = [snapshot.link_url];
  for (const card of cards) {
    candidateLinks.push(card.link_url);
  }
  for (const link of candidateLinks) {
    if (typeof link !== "string") continue;
    const safe = sanitizeHttpUrl(link);
    if (safe) {
      landingUrl = safe;
      break;
    }
  }

  return {
    displayFormat,
    imageUrls: [...imageSet],
    videoPreviewUrl,
    videoHdUrl,
    videoSdUrl,
    videoUrl,
    videoHeight,
    landingUrl,
  };
}

/**
 * Strictly parses and validates Treg / Virlo & ScrapeCreators live Meta advertiser payloads.
 * Preserves Virlo fields (`creatives[]`, `publisher_platforms`, `started_at`, `url`,
 * `advertiser.platform_data.ad_count`, `pagination.next_cursor`/`has_more`) AND ScrapeCreators
 * fields (`results[]`, `collation_id`, `collation_count`, `start_date_string`, `is_aaa_eligible`,
 * `snapshot.display_format`, `snapshot.cards[]`, `snapshot.images[]`, `snapshot.videos[]`).
 * Throws `InvalidTregPayloadError` on malformed/unexpected JSON instead of silently
 * returning an empty zero-ad `ok` snapshot.
 */
export function parseTregAdvertiserPayload(
  rawBody: string,
  target: Pick<NormalizedTregTarget, "country" | "metaPageId">,
  callId: string | null,
  costStatus: "free" | "confirmed" | "uncertain" | "not_charged",
  options: {
    secretToRedact?: string | null;
    costSource?: "provider_header" | "estimated_from_quote" | "cache" | "none";
    endpoint?: string;
    sortedByImpressions?: boolean;
  } = {}
): PaidAdsValue {
  // Redact secret material on the FULL raw body BEFORE parsing
  const cleanBody = redactSecretValue(rawBody, options.secretToRedact);

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(cleanBody);
  } catch {
    throw new InvalidTregPayloadError(
      "Treg returned invalid JSON payload; refusing to cache or treat as zero ads."
    );
  }

  // Deep-redact the decoded JSON tree IMMEDIATELY after JSON.parse so Unicode-escaped
  // or JSON-escaped secrets are scrubbed BEFORE any field extraction or `.slice()` truncation.
  parsedRaw = redactDeep(parsedRaw, options.secretToRedact);

  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    throw new InvalidTregPayloadError(
      "Treg returned non-object JSON payload; expected structured advertiser object."
    );
  }

  const parsed = parsedRaw as Record<string, unknown>;
  const bodyContainer = isPlainObj(parsed.body) ? parsed.body : undefined;
  const outputObj = isPlainObj(parsed.output) ? parsed.output : undefined;
  const dataObj = isPlainObj(parsed.data) ? parsed.data : undefined;
  const endpointMeta = getTregEndpointMeta(
    options.endpoint || ALLOWLISTED_TREG_ENDPOINT
  );
  const channel = endpointMeta.channel;

  // Strictly require an explicit array of ads in a recognized container field
  let rawAds: unknown[] | null = null;
  let fromResultsContainer = false;
  if (Array.isArray(parsed.ads)) rawAds = parsed.ads;
  else if (Array.isArray(parsed.data)) rawAds = parsed.data;
  else if (Array.isArray(parsed.results)) {
    rawAds = parsed.results;
    fromResultsContainer = true;
  } else if (Array.isArray(parsed.creatives)) {
    rawAds = parsed.creatives;
  } else if (Array.isArray(parsed.search_results)) {
    rawAds = parsed.search_results;
    fromResultsContainer = true;
  } else if (Array.isArray(parsed.elements)) {
    rawAds = parsed.elements;
  } else if (bodyContainer && Array.isArray(bodyContainer.results)) {
    rawAds = bodyContainer.results;
    fromResultsContainer = true;
  } else if (bodyContainer && Array.isArray(bodyContainer.ads)) {
    rawAds = bodyContainer.ads;
  } else if (bodyContainer && Array.isArray(bodyContainer.data)) {
    rawAds = bodyContainer.data;
  } else if (bodyContainer && Array.isArray(bodyContainer.creatives)) {
    rawAds = bodyContainer.creatives;
  } else if (bodyContainer && Array.isArray(bodyContainer.elements)) {
    rawAds = bodyContainer.elements;
  } else if (dataObj && Array.isArray(dataObj.ads)) {
    rawAds = dataObj.ads;
  } else if (dataObj && Array.isArray(dataObj.results)) {
    rawAds = dataObj.results;
    fromResultsContainer = true;
  } else if (dataObj && Array.isArray(dataObj.elements)) {
    rawAds = dataObj.elements;
  } else if (outputObj && Array.isArray(outputObj.ads)) {
    rawAds = outputObj.ads;
  } else if (outputObj && Array.isArray(outputObj.results)) {
    rawAds = outputObj.results;
    fromResultsContainer = true;
  }

  if (rawAds === null) {
    throw new InvalidTregPayloadError(
      "Treg JSON payload missing expected ads array (`ads`, `data`, `results`, `creatives`, `elements`, or `output.ads`)."
    );
  }

  for (const item of rawAds) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new InvalidTregPayloadError(
        "Treg JSON payload contains malformed non-object ad entry."
      );
    }
  }

  const paginationObj = (
    (isPlainObj(parsed.pagination)
      ? parsed.pagination
      : isPlainObj(parsed.paging)
        ? parsed.paging
        : isPlainObj(bodyContainer?.pagination)
          ? bodyContainer.pagination
          : {}) as Record<string, unknown>
  );
  const advertiserObj = (isPlainObj(parsed.advertiser) ? parsed.advertiser : {}) as Record<
    string,
    unknown
  >;
  const advertiserPlatformData = (
    isPlainObj(advertiserObj.platform_data) ? advertiserObj.platform_data : {}
  ) as Record<string, unknown>;

  const nextCursor =
    (typeof parsed.next_cursor === "string" && parsed.next_cursor) ||
    (typeof paginationObj.next_cursor === "string" && paginationObj.next_cursor) ||
    (typeof parsed.cursor === "string" && parsed.cursor) ||
    (typeof bodyContainer?.cursor === "string" && bodyContainer.cursor) ||
    (typeof bodyContainer?.next_cursor === "string" && bodyContainer.next_cursor) ||
    (typeof paginationObj.next === "string" ? "has_next" : null) ||
    null;

  const reportedTotal =
    typeof parsed.total_count === "number" && Number.isFinite(parsed.total_count)
      ? parsed.total_count
      : typeof parsed.count === "number" && Number.isFinite(parsed.count)
        ? parsed.count
        : typeof parsed.active_ad_count === "number" && Number.isFinite(parsed.active_ad_count)
          ? parsed.active_ad_count
          : typeof parsed.search_results_count === "number" &&
              Number.isFinite(parsed.search_results_count)
            ? parsed.search_results_count
            : typeof bodyContainer?.total_count === "number" &&
                Number.isFinite(bodyContainer.total_count)
              ? bodyContainer.total_count
              : typeof bodyContainer?.search_results_count === "number" &&
                  Number.isFinite(bodyContainer.search_results_count)
                ? bodyContainer.search_results_count
                : typeof advertiserPlatformData.ad_count === "number" &&
                    Number.isFinite(advertiserPlatformData.ad_count)
                  ? advertiserPlatformData.ad_count
                  : rawAds.length;

  const hasMore = Boolean(
    parsed.has_more ||
      bodyContainer?.has_more ||
      paginationObj.has_more ||
      parsed.truncated ||
      nextCursor ||
      reportedTotal > rawAds.length
  );

  // Extract complete stable ad IDs across ALL returned ads (not just the sample slice)
  const extractedIds: string[] = [];
  let allAdIdsStable = true;
  for (const item of rawAds) {
    const ad = item as Record<string, unknown>;
    const rawId =
      ad.ad_archive_id ??
      ad.creative_id ??
      ad.creativeId ??
      ad.ad_id ??
      ad.adId ??
      ad.id ??
      ad.adArchiveID;
    const stableId =
      typeof rawId === "string" || typeof rawId === "number"
        ? String(rawId).trim()
        : "";
    if (!stableId) {
      allAdIdsStable = false;
    } else {
      extractedIds.push(stableId);
    }
  }

  const completeAdIds =
    !hasMore &&
    allAdIdsStable &&
    rawAds.length === reportedTotal &&
    extractedIds.length <= MAX_COMPLETE_AD_IDS
      ? [...new Set(extractedIds)]
      : null;

  const isScrapeCreatorsEndpoint =
    options.endpoint === SCRAPECREATORS_TREG_ENDPOINT;

  const sampleAds: PaidAdSampleItem[] = rawAds.slice(0, MAX_SAMPLE_ADS).map((item, idx) => {
    const ad = item as Record<string, unknown>;
    const creativesArr = Array.isArray(ad.creatives) ? ad.creatives : [];
    const firstCreative = (
      creativesArr.find((c) => isPlainObj(c)) || {}
    ) as Record<string, unknown>;
    const explicitSnapshot = isPlainObj(ad.snapshot) ? ad.snapshot : null;
    const snapshot = (
      explicitSnapshot ||
      (isPlainObj(ad.creative) ? ad.creative : firstCreative)
    ) as Record<string, unknown>;
    const cards =
      explicitSnapshot && Array.isArray(explicitSnapshot.cards)
        ? explicitSnapshot.cards.filter(isPlainObj)
        : [];
    const firstCard = cards[0] || null;

    const bodyObj = (
      isPlainObj(snapshot.body)
        ? snapshot.body
        : isPlainObj(ad.body)
          ? ad.body
          : {}
    ) as Record<string, unknown>;

    const adArchiveId =
      String(
        ad.ad_archive_id ||
          ad.creative_id ||
          ad.creativeId ||
          ad.ad_id ||
          ad.adId ||
          ad.id ||
          ad.adArchiveID ||
          ""
      ).trim() || null;

    const rawSnapshotUrl = String(
      ad.ad_snapshot_url ||
        ad.snapshot_url ||
        ad.ad_library_url ||
        ad.adLibraryUrl ||
        ad.adUrl ||
        ad.url ||
        ""
    );
    let snapshotUrl = sanitizeHttpUrl(rawSnapshotUrl);
    if (!snapshotUrl && explicitSnapshot && adArchiveId && channel === "meta") {
      snapshotUrl = `https://www.facebook.com/ads/library/?id=${encodeURIComponent(adArchiveId)}`;
    }

    const headlineText = pickCleanText([
      ad.headline,
      ad.title,
      snapshot.title,
      snapshot.headline,
      firstCard?.title,
      firstCreative.title,
      ad.advertiser_name,
      ad.advertiserName,
    ]);

    const bodyText = pickCleanText([
      typeof ad.body === "string" ? ad.body : null,
      typeof ad.description === "string" ? ad.description : null,
      typeof ad.caption === "string" ? ad.caption : null,
      typeof ad.ad_text === "string" ? ad.ad_text : null,
      typeof ad.commentary === "string" ? ad.commentary : null,
      typeof ad.adCopy === "string" ? ad.adCopy : null,
      typeof ad.ad_copy === "string" ? ad.ad_copy : null,
      typeof ad.text === "string" ? ad.text : null,
      typeof bodyObj.text === "string" ? bodyObj.text : null,
      typeof firstCard?.body === "string" ? firstCard.body : null,
      typeof firstCreative.body === "string" ? firstCreative.body : null,
      typeof ad.creative_body === "string" ? ad.creative_body : null,
    ]);

    const ctaText = pickCleanText([
      ad.cta_text,
      ad.ctaText,
      ad.cta,
      ad.call_to_action,
      ad.callToAction,
      snapshot.cta_text,
      firstCard?.cta_text,
      firstCreative.cta_text,
    ]);

    const rawPlatforms = Array.isArray(ad.publisher_platforms)
      ? ad.publisher_platforms
      : Array.isArray(ad.publisher_platform)
        ? ad.publisher_platform
        : Array.isArray(ad.platforms)
          ? ad.platforms
          : [];
    let platforms = [
      ...new Set(
        rawPlatforms
          .map((p) => String(p || "").trim().toLowerCase())
          .filter(Boolean)
      ),
    ];

    let startDate: string | null = null;
    const rawStartCandidates: unknown[] = [
      ad.started_at,
      ad.startedAt,
      ad.start_date_string,
      ad.start_date,
      ad.startDate,
      ad.first_shown,
      ad.firstShown,
      ad.first_shown_date,
      ad.firstImpressionAt,
      ad.create_time,
      ad.ad_delivery_start_time,
    ];
    for (const candidate of rawStartCandidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        startDate = candidate.trim();
        break;
      }
      if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
        const ms = candidate > 1e12 ? candidate : candidate * 1000;
        startDate = new Date(ms).toISOString();
        break;
      }
    }

    const media = extractMediaFromAdSnapshot(explicitSnapshot);
    const rawFormatCandidate =
      media.displayFormat ||
      (typeof ad.display_format === "string" && ad.display_format.trim()
        ? ad.display_format.trim()
        : typeof ad.format === "string" && ad.format.trim()
          ? ad.format.trim()
          : typeof ad.ad_type === "string" && ad.ad_type.trim()
            ? ad.ad_type.trim()
            : typeof ad.adType === "string" && ad.adType.trim()
              ? ad.adType.trim()
              : typeof ad.media_type === "string" && ad.media_type.trim()
                ? ad.media_type.trim()
                : null);
    const displayFormat = rawFormatCandidate
      ? rawFormatCandidate.slice(0, 40)
      : null;

    const collationId =
      (typeof ad.collation_id === "string" || typeof ad.collation_id === "number") &&
      String(ad.collation_id).trim()
        ? String(ad.collation_id).trim().slice(0, 80)
        : null;
    const collationCount =
      typeof ad.collation_count === "number" &&
      Number.isFinite(ad.collation_count) &&
      ad.collation_count > 0
        ? Math.round(ad.collation_count)
        : null;

    const landingUrl =
      media.landingUrl ||
      sanitizeHttpUrl(
        typeof firstCreative.link_url === "string"
          ? firstCreative.link_url
          : typeof snapshot.link_url === "string"
            ? snapshot.link_url
            : typeof ad.landing_url === "string"
              ? ad.landing_url
              : typeof ad.landingUrl === "string"
                ? ad.landingUrl
                : typeof ad.landing_page_url === "string"
                  ? ad.landing_page_url
                  : typeof ad.destination_url === "string"
                    ? ad.destination_url
                    : typeof ad.destinationUrl === "string"
                      ? ad.destinationUrl
                      : typeof ad.click_url === "string"
                        ? ad.click_url
                        : typeof ad.clickUrl === "string"
                          ? ad.clickUrl
                          : typeof ad.link_url === "string"
                            ? ad.link_url
                            : null
      );

    const isEuDsaEligible =
      typeof ad.is_aaa_eligible === "boolean" ? ad.is_aaa_eligible : null;

    const rawEuReach =
      ad.eu_total_reach ?? ad.eu_reach ?? ad.euReach ?? null;
    const euTotalReach =
      typeof rawEuReach === "number" &&
      Number.isFinite(rawEuReach) &&
      rawEuReach >= 0
        ? Math.round(rawEuReach)
        : null;

    const includeImpressionRank =
      options.sortedByImpressions === true ||
      (options.sortedByImpressions !== false &&
        (isScrapeCreatorsEndpoint || (fromResultsContainer && explicitSnapshot !== null)));

    const videoPreviewUrl =
      media.videoPreviewUrl ||
      sanitizeHttpUrl(
        typeof ad.video_preview_image_url === "string"
          ? ad.video_preview_image_url
          : typeof ad.cover_image === "string"
            ? ad.cover_image
            : typeof ad.coverImage === "string"
              ? ad.coverImage
              : typeof ad.poster_url === "string"
                ? ad.poster_url
                : typeof ad.thumbnail_url === "string"
                  ? ad.thumbnail_url
                  : typeof ad.thumbnailUrl === "string"
                    ? ad.thumbnailUrl
                    : null
      );

    const videoHdUrl =
      media.videoHdUrl ||
      sanitizeHttpUrl(
        typeof ad.video_hd_url === "string"
          ? ad.video_hd_url
          : typeof ad.videoHdUrl === "string"
            ? ad.videoHdUrl
            : null
      );
    const videoSdUrl =
      media.videoSdUrl ||
      sanitizeHttpUrl(
        typeof ad.video_sd_url === "string"
          ? ad.video_sd_url
          : typeof ad.videoSdUrl === "string"
            ? ad.videoSdUrl
            : null
      );
    const videoUrl =
      media.videoUrl ||
      sanitizeHttpUrl(
        typeof ad.video_url === "string"
          ? ad.video_url
          : typeof ad.videoUrl === "string"
            ? ad.videoUrl
            : typeof ad.youtube_url === "string"
              ? ad.youtube_url
              : typeof ad.youtubeUrl === "string"
                ? ad.youtubeUrl
                : null
      );
    const videoHeight =
      media.videoHeight ??
      (typeof ad.video_height === "number" && Number.isFinite(ad.video_height) && ad.video_height > 0
        ? Math.round(ad.video_height)
        : typeof ad.height === "number" && Number.isFinite(ad.height) && ad.height > 0
          ? Math.round(ad.height)
          : null);

    const mergedImages = new Set<string>(media.imageUrls);
    for (const url of extractSanitizedAdImageUrls(ad, explicitSnapshot ? {} : snapshot, creativesArr)) {
      if (mergedImages.size >= 8) break;
      if (videoPreviewUrl && url === videoPreviewUrl) continue;
      mergedImages.add(url);
    }
    const imageUrls = [...mergedImages];
    const hasVideo =
      detectAdHasVideo(ad, snapshot, creativesArr) ||
      Boolean(videoHdUrl || videoSdUrl || videoUrl) ||
      displayFormat?.toUpperCase() === "VIDEO";

    if (platforms.length === 0) {
      if (channel === "google_youtube") {
        platforms = hasVideo ? ["youtube"] : ["google"];
      } else if (channel === "tiktok") {
        platforms = ["tiktok"];
      } else if (channel === "linkedin") {
        platforms = ["linkedin"];
      }
    }

    const entry: PaidAdSampleItem = {
      adArchiveId,
      headline: headlineText.slice(0, 140) || null,
      body: bodyText.slice(0, 280) || null,
      ctaText: ctaText.slice(0, 60) || null,
      platforms,
      startDate,
      snapshotUrl,
    };

    if (displayFormat) entry.displayFormat = displayFormat;
    if (collationId) entry.collationId = collationId;
    if (collationCount !== null) entry.collationCount = collationCount;
    entry.imageUrls = imageUrls;
    if (videoPreviewUrl) entry.videoPreviewUrl = videoPreviewUrl;
    if (videoHdUrl) entry.videoHdUrl = videoHdUrl;
    if (videoSdUrl) entry.videoSdUrl = videoSdUrl;
    if (videoUrl) entry.videoUrl = videoUrl;
    if (videoHeight !== null) entry.videoHeight = videoHeight;
    if (landingUrl) entry.landingUrl = landingUrl;
    if (hasVideo) entry.hasVideo = true;
    if (includeImpressionRank) entry.impressionRank = idx + 1;
    if (isEuDsaEligible !== null) entry.isEuDsaEligible = isEuDsaEligible;
    if (euTotalReach !== null) entry.euTotalReach = euTotalReach;
    if (channel !== "meta") {
      entry.channel = channel;
      if (target.country) entry.country = target.country;
    }

    return entry;
  });

  const value: PaidAdsValue = {
    mode: "advertiser_snapshot",
    channel,
    country: target.country,
    metaPageId: target.metaPageId,
    targetIdentifier: target.metaPageId,
    activeAdCount: reportedTotal,
    adsReturned: rawAds.length,
    truncated: hasMore,
    nextCursor,
    completeAdIds,
    allAdIdsStable,
    sampleAds,
    tregCallId: callId ? redactSecretValue(callId, options.secretToRedact) : null,
    costStatus,
    costSource: options.costSource,
  };

  return redactDeep(value, options.secretToRedact);
}

/**
 * Strictly parses and validates a cached PaidAdsValue row from `collector_cache`.
 * Deep-redacts immediately after `JSON.parse` and rejects malformed/unexpected cached JSON
 * instead of silently falling back to an empty zero-ad snapshot.
 */
export function parseCachedPaidAdsPayload(
  payloadJson: string,
  secretToRedact?: string | null
): PaidAdsValue {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson);
  } catch {
    throw new InvalidTregPayloadError(
      "Cached Treg payload contains malformed JSON; refusing to return an empty zero-ad snapshot."
    );
  }

  parsed = redactDeep(parsed, secretToRedact);

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidTregPayloadError(
      "Cached Treg payload is not a structured advertiser snapshot object."
    );
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.mode !== "advertiser_snapshot") {
    throw new InvalidTregPayloadError(
      "Cached Treg payload is missing valid `mode: \"advertiser_snapshot\"`."
    );
  }
  if (typeof obj.adsReturned !== "number" || !Number.isFinite(obj.adsReturned) || obj.adsReturned < 0) {
    throw new InvalidTregPayloadError(
      "Cached Treg payload has missing or invalid `adsReturned` count."
    );
  }
  if (
    obj.activeAdCount !== undefined &&
    obj.activeAdCount !== null &&
    (typeof obj.activeAdCount !== "number" || !Number.isFinite(obj.activeAdCount))
  ) {
    throw new InvalidTregPayloadError(
      "Cached Treg payload has invalid `activeAdCount` field."
    );
  }
  if (obj.sampleAds !== undefined && !Array.isArray(obj.sampleAds)) {
    throw new InvalidTregPayloadError(
      "Cached Treg payload has non-array `sampleAds` field."
    );
  }

  return obj as unknown as PaidAdsValue;
}

/**
 * Step 2 of metered Treg enrichment:
 * - Validates approval token binding & expiry BEFORE joining any in-flight lock (B6)
 * - Deduplicates normalized (endpoint, metaPageId, country) targets across brands (B6)
 * - Re-verifies exact unit price micro + uncached target set + expiry inside atomic consumption (B7)
 * - Acquires SQLite `paid_operations` cross-worker `in_flight` reservation & persists dispatch state
 *   BEFORE sending the external Treg call (B6, B8)
 * - Disables redirects (`maxRedirects: 0`) & enforces `https://treg.to` origin (B2)
 * - Sends `GET ?page_id=...&country=...` with `X-Treg-Token` (NEVER Authorization: Bearer)
 * - Validates Treg JSON shape strictly & redacts secrets before any truncation (B5, B11)
 * - Reconciles interrupted paid runs as `uncertain` with ZERO auto-retry (B8)
 */
export async function executeTregMetaAdsEnrichment(
  params: {
    projectId: string;
    approvalTokenId: string;
    brandIds?: string[];
    endpoint?: string;
  },
  deps: TregDeps = {}
): Promise<TregExecuteResult> {
  const db = deps.db || getDb();
  const endpoint = params.endpoint || ALLOWLISTED_TREG_ENDPOINT;
  assertAllowlistedTregEndpoint(endpoint);
  const endpointMeta = getTregEndpointMeta(endpoint);

  // Fails closed if Vault master key is missing/invalid
  const secret = await readDecryptedConnectorSecret(TREG_SECRET_KEY, deps);
  if (!secret) {
    throw new TregPolicyError(
      "TOKEN_NOT_CONFIGURED",
      "No Treg API token is saved in Settings Vault.",
      400
    );
  }

  const { project, targets, operations, allBrands } = await resolveTargets(
    params.projectId,
    params.brandIds,
    endpoint,
    db
  );
  const inputsHash = makeInputsHash(endpoint, targets);

  // 1. Validate approval token binding & expiry BEFORE touching any in-flight lock!
  const tokenRows = await db
    .select()
    .from(approvalTokens)
    .where(eq(approvalTokens.tokenId, params.approvalTokenId))
    .limit(1);
  const token = tokenRows[0];
  if (!token) {
    throw new TregPolicyError(
      "APPROVAL_INVALID",
      "Approval token not found. Request a fresh cost quote first.",
      400
    );
  }
  if (
    token.projectId !== params.projectId ||
    token.endpoint !== endpoint ||
    token.inputsHash !== inputsHash
  ) {
    throw new TregPolicyError(
      "APPROVAL_INVALID",
      "Approval token does not match the current project, endpoint, or normalized inputs.",
      400
    );
  }
  if (token.credentialFingerprint !== secret.fingerprintSha256) {
    throw new TregPolicyError(
      "CREDENTIAL_CHANGED",
      "Saved Treg credential changed since this quote was approved. Please request a fresh quote.",
      409
    );
  }
  if (new Date(token.expiresAt).getTime() <= Date.now()) {
    throw new TregPolicyError(
      "APPROVAL_EXPIRED",
      "Approval token has expired. Request a fresh cost quote.",
      409
    );
  }

  // Only join in-flight execution for THIS exact validated approvalTokenId (double-click dedup)
  const existingInFlight = inFlightByApprovalToken.get(params.approvalTokenId);
  if (existingInFlight) {
    const result = await existingInFlight;
    return { ...result, deduplicated: true };
  }

  if (token.consumedAt !== null) {
    throw new TregPolicyError(
      "APPROVAL_CONSUMED",
      "Approval token has already been used (double-click / replay prevented).",
      409
    );
  }

  const executionPromise = (async (): Promise<TregExecuteResult> => {
    // 2. Check cache status per deduplicated operation & re-verify exact unit price + uncached set
    const opCacheMap = new Map<string, typeof collectorCache.$inferSelect | null>();
    const currentUncachedKeys: string[] = [];
    for (const op of operations) {
      const cached = await getValidCacheRow(op.operationKey, db);
      opCacheMap.set(op.operationKey, cached);
      if (!cached) {
        currentUncachedKeys.push(op.operationKey);
      }
    }
    currentUncachedKeys.sort();
    const currentUncachedJson = JSON.stringify(currentUncachedKeys);

    let verifiedUnitPriceUsd = 0;
    let verifiedUnitPriceMicro = token.unitPriceMicro;

    if (currentUncachedKeys.length > 0 || token.quotedTotalUsd > 0) {
      const freshQuote = await verifyFreshTregPrice(endpoint, {
        fetchOptions: deps.fetchOptions,
        priceFetcher: deps.priceFetcher,
      });
      verifiedUnitPriceUsd = freshQuote.unitPriceUsd;
      verifiedUnitPriceMicro = freshQuote.unitPriceMicro;

      if (verifiedUnitPriceMicro !== token.unitPriceMicro) {
        throw new TregPolicyError(
          "PRICE_CHANGED",
          `Quoted unit price changed since approval (approved ${token.unitPriceMicro} µUSD/call, current ${verifiedUnitPriceMicro} µUSD/call). Refusing to execute; please re-quote.`,
          409
        );
      }

      if (currentUncachedJson !== token.uncachedTargetsJson) {
        throw new TregPolicyError(
          "PRICE_CHANGED",
          "Uncached target set changed since approval (cache state changed). Refusing to execute; please re-quote.",
          409
        );
      }

      const freshTotal = microToUsd(currentUncachedKeys.length * verifiedUnitPriceMicro);
      if (Math.abs(freshTotal - token.quotedTotalUsd) > 1e-9) {
        throw new TregPolicyError(
          "PRICE_CHANGED",
          `Quoted total changed since approval (quoted $${token.quotedTotalUsd}, current $${freshTotal}). Refusing to execute; please re-quote.`,
          409
        );
      }
    } else if (currentUncachedJson !== token.uncachedTargetsJson) {
      throw new TregPolicyError(
        "PRICE_CHANGED",
        "Uncached target set changed since approval. Please re-quote.",
        409
      );
    }

    // 3. Pre-check cross-worker SQLite reservation AND fresh cache state before consuming approval token
    const sqlite = getSqliteFromAppDb(db);
    if (sqlite && currentUncachedKeys.length > 0) {
      const nowIsoCheck = new Date().toISOString();
      const checkStmt = sqlite.prepare(
        `SELECT status, expires_at FROM paid_operations WHERE operation_key = ?`
      );
      const cacheCheckStmt = sqlite.prepare(
        `SELECT 1 AS hit FROM collector_cache WHERE cache_key = ? AND expires_at > ? LIMIT 1`
      );
      for (const opKey of currentUncachedKeys) {
        const row = checkStmt.get(opKey) as { status: string; expires_at: string } | undefined;
        if (row && row.status === "in_flight" && row.expires_at > nowIsoCheck) {
          throw new TregPolicyError(
            "DUPLICATE_IN_FLIGHT",
            "A paid Treg request for one of the selected targets is already in flight in another worker. Refusing duplicate charge.",
            409
          );
        }
        const cacheHit = cacheCheckStmt.get(opKey, nowIsoCheck) as { hit: number } | undefined;
        if (cacheHit) {
          throw new TregPolicyError(
            "PRICE_CHANGED",
            "Target cache was populated by a concurrent execution after this quote was created. Refusing duplicate charge; please re-quote.",
            409
          );
        }
      }
    }

    // 4. Atomically consume single-use approval token re-verifying exact unit rate,
    //    uncached target set, binding, and expiry (`expires_at > now`) inside the UPDATE!
    const nowIso = new Date().toISOString();
    const consumed = await db
      .update(approvalTokens)
      .set({ consumedAt: nowIso })
      .where(
        and(
          eq(approvalTokens.tokenId, params.approvalTokenId),
          isNull(approvalTokens.consumedAt),
          gt(approvalTokens.expiresAt, nowIso),
          eq(approvalTokens.projectId, params.projectId),
          eq(approvalTokens.endpoint, endpoint),
          eq(approvalTokens.inputsHash, inputsHash),
          eq(approvalTokens.credentialFingerprint, secret.fingerprintSha256),
          eq(approvalTokens.unitPriceMicro, verifiedUnitPriceMicro),
          eq(approvalTokens.uncachedTargetsJson, currentUncachedJson)
        )
      )
      .returning({ tokenId: approvalTokens.tokenId });

    if (consumed.length === 0) {
      // Re-inspect token to return the exact policy reason
      const latestRows = await db
        .select()
        .from(approvalTokens)
        .where(eq(approvalTokens.tokenId, params.approvalTokenId))
        .limit(1);
      const latest = latestRows[0];
      if (!latest) {
        throw new TregPolicyError("APPROVAL_INVALID", "Approval token not found.", 400);
      }
      if (latest.consumedAt !== null) {
        throw new TregPolicyError(
          "APPROVAL_CONSUMED",
          "Approval token was already consumed by another request.",
          409
        );
      }
      if (latest.expiresAt <= nowIso) {
        throw new TregPolicyError(
          "APPROVAL_EXPIRED",
          "Approval token expired before execution. Request a fresh cost quote.",
          409
        );
      }
      throw new TregPolicyError(
        "PRICE_CHANGED",
        "Approval contract validation failed during atomic consumption. Please re-quote.",
        409
      );
    }

    // 5. Create immutable Layer 2 run record
    const runId = crypto.randomUUID();
    const snapshot: RunInputsSnapshot = {
      projectId: project.id,
      projectName: project.name,
      country: project.country,
      capturedAt: nowIso,
      brands: allBrands.map((b) => ({
        id: b.id,
        domain: b.domain,
        name: b.name,
        aliases: safeJsonParse<string[]>(b.aliasesJson, []),
        overrides: safeJsonParse<BrandOverrides>(b.overridesJson, {}),
      })),
    };

    await db.insert(runs).values({
      id: runId,
      projectId: project.id,
      status: "running",
      layerScope: "layer2_treg",
      inputsSnapshotJson: JSON.stringify(snapshot),
      quotedCostUsd: token.quotedTotalUsd,
      actualCostUsd: null,
      costStatus: token.quotedTotalUsd === 0 ? "free" : "not_charged",
      progressJson: JSON.stringify({
        totalTasks: targets.length,
        completedTasks: 0,
        currentStep: "Starting Treg Meta Ad Library lookup",
      }),
      startedAt: nowIso,
      updatedAt: nowIso,
      dispatchedAt: null,
      completedAt: null,
    });

    let totalActualCost = 0;
    let anyUncertain = false;
    let anyCharged = false;
    let dispatchedAnyPaidCall = false;
    const activeReservedOpKeys: string[] = [];
    const perBrandResults: TregExecuteResult["results"] = [];
    let completed = 0;

  try {
    // 6. Execute each deduplicated normalized (endpoint, targetIdentifier, country) operation once!
    for (const op of operations) {
      const cachedRow = opCacheMap.get(op.operationKey) || null;
      const metaLink: ObservationLink = buildChannelDeepLink(endpoint, op);

        if (cachedRow) {
          let cachedValue: PaidAdsValue;
          try {
            cachedValue = parseCachedPaidAdsPayload(cachedRow.payloadJson, secret.plaintext);
          } catch (cacheErr) {
            // Evict malformed cache row cleanly and record an honest error (never an empty zero-ad ok snapshot)
            const cacheErrMsg = redactSecretValue(
              cacheErr instanceof Error
                ? cacheErr.message
                : "Malformed cached Treg snapshot rejected.",
              secret.plaintext
            );
            await db
              .delete(collectorCache)
              .where(eq(collectorCache.cacheKey, op.operationKey));

            const fetchedAt = new Date().toISOString();
            for (const target of op.brands) {
              await db.insert(observations).values({
                id: crypto.randomUUID(),
                runId,
                brandId: target.brandId,
                capability: "paid_ads",
                provider: endpointMeta.provider,
                endpoint,
                schemaVersion: "1.0.0",
                status: "error",
                latencyMs: 0,
                cached: true,
                costUsd: 0,
                evidenceJson: JSON.stringify({
                  sourceUrl: `${TREG_ALLOWED_ORIGIN}/call/${endpoint}`,
                  capturedAt: cachedRow.fetchedAt,
                  cacheKey: op.operationKey,
                  costSource: "cache",
                  notes: [
                    "Corrupt cached Treg JSON row was rejected and evicted; request a fresh quote to re-fetch.",
                  ],
                }),
                typedValueJson: JSON.stringify({
                  mode: "advertiser_snapshot",
                  country: op.country,
                  metaPageId: op.metaPageId,
                  activeAdCount: null,
                  adsReturned: 0,
                  truncated: false,
                  costStatus: "free",
                  costSource: "cache",
                } satisfies PaidAdsValue),
                warningsJson: JSON.stringify([cacheErrMsg]),
                linksJson: JSON.stringify([metaLink]),
                errorJson: JSON.stringify({
                  code: "MALFORMED_CACHE_ROW",
                  message: cacheErrMsg,
                  retryable: true,
                }),
                fetchedAt,
              });

              perBrandResults.push({
                brandId: target.brandId,
                brandName: target.brandName,
                status: "error",
                cached: true,
                costUsd: 0,
                costStatus: "free",
                costSource: "cache",
                activeAdCount: null,
                adsReturned: 0,
                truncated: false,
                error: cacheErrMsg,
              });
              completed++;
            }
            continue;
          }

          for (const target of op.brands) {
            await db.insert(observations).values({
              id: crypto.randomUUID(),
              runId,
              brandId: target.brandId,
              capability: "paid_ads",
              provider: endpointMeta.provider,
              endpoint,
              schemaVersion: "1.0.0",
              status: "ok",
              latencyMs: 0,
              cached: true,
              costUsd: 0,
              evidenceJson: JSON.stringify({
                sourceUrl: `${TREG_ALLOWED_ORIGIN}/call/${endpoint}`,
                capturedAt: cachedRow.fetchedAt,
                cacheKey: op.operationKey,
                cacheExpiresAt: cachedRow.expiresAt,
                costSource: "cache",
                notes: ["Served from 24h SQLite cache ($0.00)."],
              }),
              typedValueJson: JSON.stringify({
                ...cachedValue,
                costStatus: "free",
                costSource: "cache",
              }),
              warningsJson: JSON.stringify(
                cachedValue.truncated
                  ? [
                      "Single-page Meta Ad Library snapshot is truncated (additional pages exist); removals cannot be inferred.",
                    ]
                  : []
              ),
              linksJson: JSON.stringify([metaLink]),
              errorJson: null,
              fetchedAt: new Date().toISOString(),
            });

            perBrandResults.push({
              brandId: target.brandId,
              brandName: target.brandName,
              status: "ok",
              cached: true,
              costUsd: 0,
              costStatus: "free",
              costSource: "cache",
              activeAdCount: cachedValue.activeAdCount ?? null,
              adsReturned: cachedValue.adsReturned ?? 0,
              truncated: Boolean(cachedValue.truncated),
              error: null,
            });
            completed++;
          }
          continue;
        }

        // Uncached live call:
        // 6a. Deterministic operation-scoped Idempotency-Key (shared across brands with same Meta Page ID)
        const idempotencyKey = makeOperationIdempotencyKey(
          params.approvalTokenId,
          op.operationKey
        );

        // 6b. Acquire cross-worker SQLite `paid_operations` reservation BEFORE dispatch,
        //     rechecking live `collector_cache` atomically so concurrent cache population skips dispatch.
        const reservation = acquirePaidOperationReservation({
          db,
          operationKey: op.operationKey,
          endpoint,
          metaPageId: op.metaPageId,
          country: op.country,
          runId,
          approvalTokenId: params.approvalTokenId,
          idempotencyKey,
        });

        if (reservation.status === "cached") {
          const freshCachedRow = reservation.cachedRow;
          const cachedValue = safeJsonParse<PaidAdsValue>(
            freshCachedRow.payloadJson,
            {
              mode: "advertiser_snapshot",
              channel: endpointMeta.channel,
              country: op.country,
              metaPageId: op.metaPageId,
              targetIdentifier: op.targetIdentifier,
              activeAdCount: null,
              adsReturned: 0,
              truncated: false,
            }
          );
          for (const target of op.brands) {
            await db.insert(observations).values({
              id: crypto.randomUUID(),
              runId,
              brandId: target.brandId,
              capability: "paid_ads",
              provider: endpointMeta.provider,
              endpoint,
              schemaVersion: "1.0.0",
              status: "ok",
              latencyMs: 0,
              cached: true,
              costUsd: 0,
              evidenceJson: JSON.stringify({
                sourceUrl: `${TREG_ALLOWED_ORIGIN}/call/${endpoint}`,
                capturedAt: freshCachedRow.fetchedAt,
                cacheKey: op.operationKey,
                cacheExpiresAt: freshCachedRow.expiresAt,
                costSource: "cache",
                notes: [
                  "Served from live SQLite cache populated concurrently before dispatch ($0.00; zero duplicate provider call).",
                ],
              }),
              typedValueJson: JSON.stringify({
                ...cachedValue,
                costStatus: "free",
                costSource: "cache",
              }),
              warningsJson: JSON.stringify(
                cachedValue.truncated
                  ? [
                      "Single-page Ad Library snapshot is truncated (additional pages exist); removals cannot be inferred.",
                    ]
                  : []
              ),
              linksJson: JSON.stringify([metaLink]),
              errorJson: null,
              fetchedAt: new Date().toISOString(),
            });

            perBrandResults.push({
              brandId: target.brandId,
              brandName: target.brandName,
              status: "ok",
              cached: true,
              costUsd: 0,
              costStatus: "free",
              costSource: "cache",
              activeAdCount: cachedValue.activeAdCount ?? null,
              adsReturned: cachedValue.adsReturned ?? 0,
              truncated: Boolean(cachedValue.truncated),
              error: null,
            });
            completed++;
          }
          continue;
        }

        activeReservedOpKeys.push(op.operationKey);

        // 6c. Persist paid dispatch state BEFORE sending the external Treg call (B8)
        const dispatchIso = new Date().toISOString();
        dispatchedAnyPaidCall = true;
        await db
          .update(runs)
          .set({
            dispatchedAt: dispatchIso,
            updatedAt: dispatchIso,
            costStatus: "uncertain",
            progressJson: JSON.stringify({
              totalTasks: targets.length,
              completedTasks: completed,
              currentStep: `Calling Treg Meta Ad Library for page ${op.metaPageId}`,
            }),
          })
          .where(eq(runs.id, runId));

        // 6d. Strictly GET query params (no body), X-Treg-Token ONLY,
        //     maxRedirects: 0, strict https://treg.to origin, ZERO auto-retry
        const callUrl = buildTregCallUrl(endpoint, op);
        assertTregOriginUrl(callUrl);

        const res = await safeFetch(callUrl, {
          method: "GET",
          timeoutMs: 20000,
          maxBytes: TREG_CALL_MAX_BYTES,
          headers: {
            accept: "application/json",
            "X-Treg-Token": secret.plaintext,
            "Idempotency-Key": idempotencyKey,
            "X-Treg-Route-Max-Cost": String(verifiedUnitPriceUsd),
          },
          ...(deps.fetchOptions || {}),
          // Non-overridable security invariants: zero redirects, strict https://treg.to origin
          maxRedirects: 0,
          allowedOrigins: [TREG_ALLOWED_ORIGIN],
        });

        const fetchedAt = new Date().toISOString();
        const rawCallId = res.headers["x-treg-call-id"] || null;
        const tregCallId = rawCallId
          ? redactSecretValue(rawCallId, secret.plaintext)
          : null;

        // Case A: Network error / timeout / rejected redirect => ambiguous charge, NEVER auto-retry!
        if (res.error) {
          anyUncertain = true;
          await updatePaidOperationStatus(db, op.operationKey, runId, "uncertain");
          const safeErr = redactSecretValue(res.error, secret.plaintext);

          for (const target of op.brands) {
            await db.insert(observations).values({
              id: crypto.randomUUID(),
              runId,
              brandId: target.brandId,
              capability: "paid_ads",
              provider: endpointMeta.provider,
              endpoint,
              schemaVersion: "1.0.0",
              status: "error",
              latencyMs: Math.round(res.latencyMs),
              cached: false,
              costUsd: 0,
              evidenceJson: JSON.stringify({
                sourceUrl: callUrl,
                httpStatus: res.status,
                capturedAt: fetchedAt,
                idempotencyKey,
                tregCallId,
                costStatus: "uncertain",
                notes: [
                  "Ambiguous timeout/network/redirect error on paid Treg call. Cost status marked uncertain; automatic retry is intentionally disabled to prevent double billing.",
                ],
              }),
              typedValueJson: JSON.stringify({
                mode: "advertiser_snapshot",
                country: op.country,
                metaPageId: op.metaPageId,
                activeAdCount: null,
                adsReturned: 0,
                truncated: false,
                tregCallId,
                costStatus: "uncertain",
                costSource: "none",
              } satisfies PaidAdsValue),
              warningsJson: JSON.stringify([
                `Ambiguous network/timeout error (${safeErr}). Marked cost_status="uncertain" with ZERO automatic retry.`,
              ]),
              linksJson: JSON.stringify([metaLink]),
              errorJson: JSON.stringify({
                code: "AMBIGUOUS_TIMEOUT",
                message: safeErr,
                retryable: false,
              }),
              fetchedAt,
            });

            perBrandResults.push({
              brandId: target.brandId,
              brandName: target.brandName,
              status: "error",
              cached: false,
              costUsd: 0,
              costStatus: "uncertain",
              costSource: "none",
              activeAdCount: null,
              adsReturned: 0,
              truncated: false,
              error: safeErr,
            });
            completed++;
          }
          continue;
        }

        // Case B: Auth error (401 / 403) => invalid key, not charged (never store raw error body)
        if (res.status === 401 || res.status === 403) {
          await updatePaidOperationStatus(db, op.operationKey, runId, "failed_not_charged");
          const errMsg = `Treg rejected credentials (HTTP ${res.status}). Check your Treg token in Settings Vault.`;

          for (const target of op.brands) {
            await db.insert(observations).values({
              id: crypto.randomUUID(),
              runId,
              brandId: target.brandId,
              capability: "paid_ads",
              provider: endpointMeta.provider,
              endpoint,
              schemaVersion: "1.0.0",
              status: "error",
              latencyMs: Math.round(res.latencyMs),
              cached: false,
              costUsd: 0,
              evidenceJson: JSON.stringify({
                sourceUrl: callUrl,
                httpStatus: res.status,
                capturedAt: fetchedAt,
                tregCallId,
                costStatus: "not_charged",
              }),
              typedValueJson: JSON.stringify({
                mode: "advertiser_snapshot",
                country: op.country,
                metaPageId: op.metaPageId,
                activeAdCount: null,
                adsReturned: 0,
                truncated: false,
                tregCallId,
                costStatus: "not_charged",
                costSource: "none",
              } satisfies PaidAdsValue),
              warningsJson: JSON.stringify([errMsg]),
              linksJson: JSON.stringify([metaLink]),
              errorJson: JSON.stringify({
                code: "INVALID_TREG_TOKEN",
                message: errMsg,
                retryable: false,
              }),
              fetchedAt,
            });

            perBrandResults.push({
              brandId: target.brandId,
              brandName: target.brandName,
              status: "error",
              cached: false,
              costUsd: 0,
              costStatus: "not_charged",
              costSource: "none",
              activeAdCount: null,
              adsReturned: 0,
              truncated: false,
              error: errMsg,
            });
            completed++;
          }
          continue;
        }

        // Case C: Non-OK provider/Treg error (402, 429, 5xx, etc.) — NEVER store raw provider error body!
        if (!res.ok) {
          const microHeader = res.headers["x-treg-cost-micro"];
          const validMicro =
            typeof microHeader === "string" && /^\d+$/.test(microHeader.trim())
              ? Number(microHeader.trim())
              : null;
          const billedUsd = validMicro !== null ? microToUsd(validMicro) : 0;
          const callCostStatus: "confirmed" | "uncertain" | "not_charged" =
            res.status >= 500 && validMicro === null
              ? "uncertain"
              : billedUsd > 0
                ? "confirmed"
                : "not_charged";

          if (callCostStatus === "uncertain") anyUncertain = true;
          if (billedUsd > 0) {
            anyCharged = true;
            totalActualCost += billedUsd;
          }

          const nextPaidOpStatus: "completed" | "uncertain" | "failed_not_charged" =
            callCostStatus === "confirmed"
              ? "completed"
              : callCostStatus === "uncertain"
                ? "uncertain"
                : "failed_not_charged";

          await updatePaidOperationStatus(
            db,
            op.operationKey,
            runId,
            nextPaidOpStatus
          );

          // Do NOT store raw provider error bodies by default (prevents secret echo leakage)
          const errMsg = `Treg call failed with HTTP ${res.status} (provider error body withheld for security).`;

          op.brands.forEach((target, idx) => {
            const brandCost = idx === 0 ? billedUsd : 0;
            perBrandResults.push({
              brandId: target.brandId,
              brandName: target.brandName,
              status: res.status === 429 ? "blocked" : "error",
              cached: false,
              costUsd: brandCost,
              costStatus: callCostStatus,
              costSource: validMicro !== null ? "provider_header" : "none",
              activeAdCount: null,
              adsReturned: 0,
              truncated: false,
              error: errMsg,
            });
          });

          for (let idx = 0; idx < op.brands.length; idx++) {
            const target = op.brands[idx];
            const brandCost = idx === 0 ? billedUsd : 0;
            await db.insert(observations).values({
              id: crypto.randomUUID(),
              runId,
              brandId: target.brandId,
              capability: "paid_ads",
              provider: endpointMeta.provider,
              endpoint,
              schemaVersion: "1.0.0",
              status: res.status === 429 ? "blocked" : "error",
              latencyMs: Math.round(res.latencyMs),
              cached: false,
              costUsd: brandCost,
              evidenceJson: JSON.stringify({
                sourceUrl: callUrl,
                httpStatus: res.status,
                capturedAt: fetchedAt,
                idempotencyKey,
                tregCallId,
                costStatus: callCostStatus,
                costSource: validMicro !== null ? "provider_header" : "none",
                deduplicatedAcrossBrands: op.brands.length > 1,
              }),
              typedValueJson: JSON.stringify({
                mode: "advertiser_snapshot",
                country: op.country,
                metaPageId: op.metaPageId,
                activeAdCount: null,
                adsReturned: 0,
                truncated: false,
                tregCallId,
                costStatus: callCostStatus,
                costSource: validMicro !== null ? "provider_header" : "none",
              } satisfies PaidAdsValue),
              warningsJson: JSON.stringify([errMsg]),
              linksJson: JSON.stringify([metaLink]),
              errorJson: JSON.stringify({
                code: `TREG_HTTP_${res.status}`,
                message: errMsg,
                retryable: false,
              }),
              fetchedAt,
            });
            completed++;
          }
          continue;
        }

        // Case D: HTTP 200 OK — verify billing header & strict JSON payload shape
        const microHeader = res.headers["x-treg-cost-micro"];
        const validMicro =
          typeof microHeader === "string" && /^\d+$/.test(microHeader.trim())
            ? Number(microHeader.trim())
            : null;
        const hasConfirmedCostHeader = validMicro !== null;
        const callCostUsd = hasConfirmedCostHeader
          ? microToUsd(validMicro)
          : verifiedUnitPriceUsd;
        const callCostStatus: "confirmed" | "uncertain" = hasConfirmedCostHeader
          ? "confirmed"
          : "uncertain";
        const callCostSource: "provider_header" | "estimated_from_quote" =
          hasConfirmedCostHeader ? "provider_header" : "estimated_from_quote";

        if (hasConfirmedCostHeader) {
          totalActualCost += callCostUsd;
          anyCharged = true;
        } else {
          anyUncertain = true;
        }

        // Guard against truncated HTTP 200 response or malformed/unexpected JSON
        if (res.truncated || res.isBinary) {
          const payloadErr = res.truncated
            ? "Treg response exceeded max byte limit and was truncated; refusing to cache incomplete ad payload."
            : "Treg returned unexpected binary response instead of JSON.";
          await updatePaidOperationStatus(
            db,
            op.operationKey,
            runId,
            hasConfirmedCostHeader ? "completed" : "uncertain"
          );

          for (let idx = 0; idx < op.brands.length; idx++) {
            const target = op.brands[idx];
            const brandCost = idx === 0 ? callCostUsd : 0;
            await db.insert(observations).values({
              id: crypto.randomUUID(),
              runId,
              brandId: target.brandId,
              capability: "paid_ads",
              provider: endpointMeta.provider,
              endpoint,
              schemaVersion: "1.0.0",
              status: "error",
              latencyMs: Math.round(res.latencyMs),
              cached: false,
              costUsd: brandCost,
              evidenceJson: JSON.stringify({
                sourceUrl: callUrl,
                httpStatus: res.status,
                capturedAt: fetchedAt,
                idempotencyKey,
                tregCallId,
                costStatus: callCostStatus,
                costSource: callCostSource,
                truncatedResponse: res.truncated,
              }),
              typedValueJson: JSON.stringify({
                mode: "advertiser_snapshot",
                country: op.country,
                metaPageId: op.metaPageId,
                activeAdCount: null,
                adsReturned: 0,
                truncated: true,
                tregCallId,
                costStatus: callCostStatus,
                costSource: callCostSource,
              } satisfies PaidAdsValue),
              warningsJson: JSON.stringify([payloadErr]),
              linksJson: JSON.stringify([metaLink]),
              errorJson: JSON.stringify({
                code: "INVALID_TREG_PAYLOAD",
                message: payloadErr,
                retryable: false,
              }),
              fetchedAt,
            });

            perBrandResults.push({
              brandId: target.brandId,
              brandName: target.brandName,
              status: "error",
              cached: false,
              costUsd: brandCost,
              costStatus: callCostStatus,
              costSource: callCostSource,
              activeAdCount: null,
              adsReturned: 0,
              truncated: true,
              error: payloadErr,
            });
            completed++;
          }
          continue;
        }

        let paidValue: PaidAdsValue;
        try {
          paidValue = parseTregAdvertiserPayload(
            res.text,
            { country: op.country, metaPageId: op.metaPageId },
            tregCallId,
            callCostStatus,
            {
              secretToRedact: secret.plaintext,
              costSource: callCostSource,
              endpoint,
              sortedByImpressions: endpoint === SCRAPECREATORS_TREG_ENDPOINT,
            }
          );
        } catch (parseErr) {
          const payloadErr = redactSecretValue(
            parseErr instanceof Error ? parseErr.message : "Malformed Treg JSON payload",
            secret.plaintext
          );
          await updatePaidOperationStatus(
            db,
            op.operationKey,
            runId,
            hasConfirmedCostHeader ? "completed" : "uncertain"
          );

          for (let idx = 0; idx < op.brands.length; idx++) {
            const target = op.brands[idx];
            const brandCost = idx === 0 ? callCostUsd : 0;
            await db.insert(observations).values({
              id: crypto.randomUUID(),
              runId,
              brandId: target.brandId,
              capability: "paid_ads",
              provider: endpointMeta.provider,
              endpoint,
              schemaVersion: "1.0.0",
              status: "error",
              latencyMs: Math.round(res.latencyMs),
              cached: false,
              costUsd: brandCost,
              evidenceJson: JSON.stringify({
                sourceUrl: callUrl,
                httpStatus: res.status,
                capturedAt: fetchedAt,
                idempotencyKey,
                tregCallId,
                costStatus: callCostStatus,
                costSource: callCostSource,
              }),
              typedValueJson: JSON.stringify({
                mode: "advertiser_snapshot",
                country: op.country,
                metaPageId: op.metaPageId,
                activeAdCount: null,
                adsReturned: 0,
                truncated: false,
                tregCallId,
                costStatus: callCostStatus,
                costSource: callCostSource,
              } satisfies PaidAdsValue),
              warningsJson: JSON.stringify([payloadErr]),
              linksJson: JSON.stringify([metaLink]),
              errorJson: JSON.stringify({
                code: "INVALID_TREG_PAYLOAD",
                message: payloadErr,
                retryable: false,
              }),
              fetchedAt,
            });

            perBrandResults.push({
              brandId: target.brandId,
              brandName: target.brandName,
              status: "error",
              cached: false,
              costUsd: brandCost,
              costStatus: callCostStatus,
              costSource: callCostSource,
              activeAdCount: null,
              adsReturned: 0,
              truncated: false,
              error: payloadErr,
            });
            completed++;
          }
          continue;
        }

        // Valid HTTP 200 payload — cache for 24 hours in SQLite (already redacted)
        const cacheExpiresAt = new Date(Date.now() + CACHE_TTL_MS).toISOString();
        await db
          .insert(collectorCache)
          .values({
            cacheKey: op.operationKey,
            capability: "paid_ads",
            provider: endpointMeta.provider,
            domain: op.brands[0].domain,
            payloadJson: JSON.stringify(paidValue),
            fetchedAt,
            expiresAt: cacheExpiresAt,
          })
          .onConflictDoUpdate({
            target: collectorCache.cacheKey,
            set: {
              payloadJson: JSON.stringify(paidValue),
              fetchedAt,
              expiresAt: cacheExpiresAt,
            },
          });

        await updatePaidOperationStatus(
          db,
          op.operationKey,
          runId,
          hasConfirmedCostHeader ? "completed" : "uncertain"
        );
        await markSecretVerified(TREG_SECRET_KEY, deps);

        const warnings: string[] = [];
        if (paidValue.truncated) {
          warnings.push(
            "Single-page Meta Ad Library response is truncated (next page cursor present); diff engine will not infer removed ads."
          );
        }
        if (!hasConfirmedCostHeader) {
          warnings.push(
            `Provider did not return a valid X-Treg-Cost-Micro billing header; cost ($${callCostUsd}) is estimated from quote and marked uncertain.`
          );
        }

        for (let idx = 0; idx < op.brands.length; idx++) {
          const target = op.brands[idx];
          const brandCost = idx === 0 ? callCostUsd : 0;
          await db.insert(observations).values({
            id: crypto.randomUUID(),
            runId,
            brandId: target.brandId,
            capability: "paid_ads",
            provider: endpointMeta.provider,
            endpoint,
            schemaVersion: "1.0.0",
            status: "ok",
            latencyMs: Math.round(res.latencyMs),
            cached: false,
            costUsd: brandCost,
            evidenceJson: JSON.stringify({
              sourceUrl: callUrl,
              httpStatus: res.status,
              capturedAt: fetchedAt,
              idempotencyKey,
              tregCallId,
              costMicroHeader: hasConfirmedCostHeader ? microHeader : null,
              costSource: callCostSource,
              estimatedCostUsd: !hasConfirmedCostHeader ? callCostUsd : undefined,
              cacheExpiresAt,
              deduplicatedAcrossBrands: op.brands.length > 1,
            }),
            typedValueJson: JSON.stringify(paidValue),
            warningsJson: JSON.stringify(warnings),
            linksJson: JSON.stringify([metaLink]),
            errorJson: null,
            fetchedAt,
          });

          perBrandResults.push({
            brandId: target.brandId,
            brandName: target.brandName,
            status: "ok",
            cached: false,
            costUsd: brandCost,
            costStatus: callCostStatus,
            costSource: callCostSource,
            activeAdCount: paidValue.activeAdCount ?? null,
            adsReturned: paidValue.adsReturned ?? 0,
            truncated: Boolean(paidValue.truncated),
            error: null,
          });
          completed++;
        }
      }

      const finalCostStatus: TregExecuteResult["costStatus"] = anyUncertain
        ? "uncertain"
        : anyCharged
          ? "confirmed"
          : token.quotedTotalUsd === 0
            ? "free"
            : "not_charged";

      const finalActualCost = anyUncertain ? null : Number(totalActualCost.toFixed(6));
      const doneIso = new Date().toISOString();

      await db
        .update(runs)
        .set({
          status: "completed",
          actualCostUsd: finalActualCost,
          costStatus: finalCostStatus,
          updatedAt: doneIso,
          completedAt: doneIso,
          progressJson: JSON.stringify({
            totalTasks: targets.length,
            completedTasks: completed,
            currentStep: "Completed",
          }),
        })
        .where(eq(runs.id, runId));

      return redactDeep(
        {
          runId,
          projectId: project.id,
          endpoint,
          channel: endpointMeta.channel,
          quotedCostUsd: token.quotedTotalUsd,
          actualCostUsd: finalActualCost,
          costStatus: finalCostStatus,
          results: perBrandResults,
        },
        secret.plaintext
      );
    } catch (err) {
      // Failure handler: interrupted paid runs after dispatch MUST reconcile as `uncertain`
      // (NEVER `not_charged` after dispatch, ZERO auto-retry).
      const failIso = new Date().toISOString();
      const safeMsg = redactSecretValue(
        err instanceof Error ? err.message : String(err),
        secret.plaintext
      );
      const reconciledCostStatus = dispatchedAnyPaidCall
        ? "uncertain"
        : token.quotedTotalUsd === 0
          ? "free"
          : "not_charged";

      for (const opKey of activeReservedOpKeys) {
        try {
          await db
            .update(paidOperations)
            .set({ status: "uncertain", updatedAt: failIso })
            .where(
              and(
                eq(paidOperations.operationKey, opKey),
                eq(paidOperations.runId, runId),
                eq(paidOperations.status, "in_flight")
              )
            );
        } catch {
          // best effort
        }
      }

      try {
        await db
          .update(runs)
          .set({
            status: "failed",
            actualCostUsd: dispatchedAnyPaidCall ? null : 0,
            costStatus: reconciledCostStatus,
            updatedAt: failIso,
            completedAt: failIso,
            progressJson: JSON.stringify({
              totalTasks: targets.length,
              completedTasks: completed,
              currentStep: dispatchedAnyPaidCall
                ? `Interrupted after paid dispatch (${safeMsg}) — reconciled as uncertain`
                : `Failed before dispatch (${safeMsg})`,
            }),
          })
          .where(eq(runs.id, runId));
      } catch {
        // best effort
      }

      if (err instanceof TregPolicyError) {
        throw err;
      }
      throw new Error(safeMsg);
    }
  })();

  inFlightByApprovalToken.set(params.approvalTokenId, executionPromise);
  try {
    return await executionPromise;
  } finally {
    inFlightByApprovalToken.delete(params.approvalTokenId);
  }
}

export const quoteTregAdsEnrichment = quoteTregMetaAdsEnrichment;
export const executeTregAdsEnrichment = executeTregMetaAdsEnrichment;
