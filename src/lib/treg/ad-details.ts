import crypto from "node:crypto";
import { and, eq, gt, inArray } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import { campaigns, collectorCache, projectBrands } from "@/db/schema";
import { safeFetch, type SafeFetchOptions } from "../net/safe-fetch";
import type { EuDemographicBreakdownItem, EuDemographics, EuTargetSummary } from "../types";
import { safeJsonParse } from "../utils";
import { redactDeep, redactSecretValue } from "../vault/crypto";
import {
  readDecryptedConnectorSecret,
  TREG_SECRET_KEY,
  type VaultOptions,
} from "../vault/store";
import {
  extractMediaFromAdSnapshot,
  TREG_CALL_MAX_BYTES,
} from "./connector";
import {
  assertTregOriginUrl,
  TREG_ALLOWED_ORIGIN,
  TregPolicyError,
} from "./pricing";
import {
  listBrandCampaigns,
  sanitizeAdsArray,
  type CampaignAdCard,
  type CampaignLockableField,
  type CampaignRecord,
} from "../workspace/campaigns-service";
import {
  deduplicateCampaignAds,
  formatCompactNumber,
} from "../workspace/campaign-insights";

export const TREG_AD_DETAILS_FREE_ENDPOINT =
  "scrapecreators.v1-facebook-adlibrary-ad:free";

export const DEFAULT_BATCH_ENRICH_LIMIT = 3;
export const MAX_BATCH_ENRICH_LIMIT = 10;

const AD_DETAILS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_ENRICH_ADS_PER_CAMPAIGN = 3;

const FREE_QUOTA_ERROR_RE =
  /\b(quota|rate\s?limit|too\s+many\s+requests|daily\s+(?:free\s+)?limit|free\s+(?:tier|quota|limit)|limit\s+(?:reached|exceeded)|exhausted|payment\s+required)\b/i;

function matchesFreeQuotaErrorText(raw: string): boolean {
  if (!raw) return false;
  return FREE_QUOTA_ERROR_RE.test(raw.replace(/[_-]+/g, " "));
}

const ERROR_ENVELOPE_KEYS = new Set([
  "error",
  "errors",
  "message",
  "msg",
  "code",
  "error_code",
  "errorCode",
  "detail",
  "details",
  "reason",
  "status",
  "statusText",
  "type",
]);

const WRAPPER_ENVELOPE_KEYS = new Set(["body", "data", "meta", "response"]);

function collectEnvelopeErrorSignals(
  node: unknown,
  inErrorSubtree: boolean,
  depth = 0
): { messages: string[]; quotaStatusHit: boolean; hasExplicitErrorField: boolean } {
  const messages: string[] = [];
  let quotaStatusHit = false;
  let hasExplicitErrorField = false;

  if (depth > 5 || node === null || node === undefined) {
    return { messages, quotaStatusHit, hasExplicitErrorField };
  }

  if (typeof node === "string") {
    if (inErrorSubtree && node.trim()) {
      messages.push(node.trim());
    }
    return { messages, quotaStatusHit, hasExplicitErrorField };
  }

  if (typeof node === "number") {
    if (inErrorSubtree && (node === 429 || node === 402)) {
      quotaStatusHit = true;
      messages.push(`HTTP ${node}`);
    }
    return { messages, quotaStatusHit, hasExplicitErrorField };
  }

  if (Array.isArray(node)) {
    for (const item of node.slice(0, 10)) {
      const sub = collectEnvelopeErrorSignals(item, inErrorSubtree, depth + 1);
      messages.push(...sub.messages);
      if (sub.quotaStatusHit) quotaStatusHit = true;
      if (sub.hasExplicitErrorField) hasExplicitErrorField = true;
    }
    return { messages, quotaStatusHit, hasExplicitErrorField };
  }

  if (!isPlainObject(node)) {
    return { messages, quotaStatusHit, hasExplicitErrorField };
  }

  for (const [key, value] of Object.entries(node)) {
    if (value === null || value === undefined || value === false) continue;
    const isErrKey = ERROR_ENVELOPE_KEYS.has(key);
    const isWrapKey = WRAPPER_ENVELOPE_KEYS.has(key);
    if (!isErrKey && !isWrapKey && !inErrorSubtree) continue;

    if (key === "error" || key === "errors") {
      hasExplicitErrorField = true;
    }
    if ((key === "status" || key === "code") && (value === 429 || value === 402)) {
      quotaStatusHit = true;
    }

    const sub = collectEnvelopeErrorSignals(
      value,
      inErrorSubtree || isErrKey,
      depth + 1
    );
    messages.push(...sub.messages);
    if (sub.quotaStatusHit) quotaStatusHit = true;
    if (sub.hasExplicitErrorField) hasExplicitErrorField = true;
  }

  return { messages, quotaStatusHit, hasExplicitErrorField };
}

export function hasUsableEuData(
  details: Pick<ParsedAdEuDsaDetails, "euTotalReach" | "euTargetSummary" | "euDemographics">
): boolean {
  return (
    (typeof details.euTotalReach === "number" &&
      Number.isFinite(details.euTotalReach) &&
      details.euTotalReach >= 0) ||
    Boolean(details.euTargetSummary) ||
    Boolean(details.euDemographics)
  );
}

export class TregFreeQuotaExceededError extends Error {
  public readonly code = "FREE_QUOTA_REACHED" as const;
  public readonly httpStatus: number;

  constructor(message: string, httpStatus = 429) {
    super(message);
    this.name = "TregFreeQuotaExceededError";
    this.httpStatus = httpStatus;
  }
}

export interface ParsedAdEuDsaDetails {
  adArchiveId: string;
  euTotalReach: number | null;
  euTargetSummary: EuTargetSummary | null;
  euDemographics: EuDemographics | null;
  displayFormat: string | null;
  imageUrls: string[];
  videoPreviewUrl: string | null;
  landingUrl: string | null;
}

export interface FetchAdEuDsaResult {
  details: ParsedAdEuDsaDetails;
  cached: boolean;
  tregCallId: string | null;
}

export interface EnrichCampaignEuReachResult {
  campaign: CampaignRecord;
  attemptedCount: number;
  enrichedCount: number;
  unavailableCount?: number;
  cachedCount: number;
  failedCount: number;
  updatedEstimatedReach: boolean;
  quotaReached?: boolean;
  quotaMessage?: string | null;
  warnings: string[];
}

export interface BatchEnrichCampaignItemResult {
  campaignId: string;
  campaignName: string;
  status:
    | "enriched"
    | "unavailable"
    | "skipped_already_enriched"
    | "skipped_cached_unavailable"
    | "skipped_no_ad_ids"
    | "skipped_non_meta"
    | "failed"
    | "stopped_quota";
  attemptedCount: number;
  enrichedCount: number;
  unavailableCount?: number;
  cachedCount: number;
  failedCount: number;
  updatedEstimatedReach: boolean;
  euTotalReach: number | null;
  warnings: string[];
}

export interface EnrichBrandCampaignsEuReachBatchResult {
  endpoint: typeof TREG_AD_DETAILS_FREE_ENDPOINT;
  costUsd: 0;
  limit: number;
  totalCampaigns: number;
  processedCount: number;
  enrichedCampaignCount: number;
  unavailableCampaignCount?: number;
  skippedAlreadyEnrichedCount: number;
  skippedUnavailableCount?: number;
  skippedNoAdIdsCount: number;
  skippedNonMetaCount?: number;
  remainingUnenrichedCount: number;
  quotaReached: boolean;
  quotaMessage: string | null;
  results: BatchEnrichCampaignItemResult[];
  campaigns: CampaignRecord[];
  warnings: string[];
}

const NON_META_SOURCE_TYPES = new Set([
  "treg_google_ads",
  "treg_tiktok_ads",
  "treg_linkedin_ads",
  "agent_activation",
]);

/**
 * Meta EU DSA reach enrichment only applies to Meta campaigns; non-Meta channels
 * (Google/YouTube, TikTok, LinkedIn, TV/OOH/Sponsoring/Events/Partnerships/Press)
 * must never be sent to the Meta Ad Library EU DSA endpoint.
 */
export function isMetaEuReachEligibleCampaign(campaign: {
  channel?: string | null;
  sourceType?: string | null;
}): boolean {
  const channel = String(campaign.channel || "meta").trim().toLowerCase();
  if (channel !== "meta") return false;
  const sourceType = String(campaign.sourceType || "").trim().toLowerCase();
  if (NON_META_SOURCE_TYPES.has(sourceType)) return false;
  return true;
}

export function makeAdDetailsCacheKey(adArchiveId: string): string {
  return crypto
    .createHash("sha256")
    .update(`treg:v1:${TREG_AD_DETAILS_FREE_ENDPOINT}:${adArchiveId.trim()}`)
    .digest("hex");
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

const AGE_BRACKET_ORDER = [
  "13-17",
  "18-24",
  "25-34",
  "35-44",
  "45-54",
  "55-64",
  "65+",
];

function ageSortIndex(ageRange: string): number {
  const norm = ageRange.trim().replace(/[–—]/g, "-");
  const idx = AGE_BRACKET_ORDER.indexOf(norm);
  if (idx !== -1) return idx;
  const firstNum = Number.parseInt(norm, 10);
  return Number.isFinite(firstNum) ? 100 + firstNum : 999;
}

function parseAgeBounds(ageRange: string): [string, string] | null {
  const norm = ageRange.trim().replace(/[–—]/g, "-");
  const m = norm.match(/^(\d+)\s*-\s*(\d+)$/);
  if (m) return [m[1], m[2]];
  if (/^\d+\+$/.test(norm)) return [norm.replace("+", ""), "+"];
  return null;
}

function summarizeDemographics(
  rawBreakdowns: unknown
): EuDemographics | null {
  if (!Array.isArray(rawBreakdowns) || rawBreakdowns.length === 0) return null;

  const byAge = new Map<
    string,
    { male: number; female: number; unknown: number }
  >();

  const addEntry = (entry: Record<string, unknown>) => {
    const rawAge =
      typeof entry.age_range === "string"
        ? entry.age_range
        : typeof entry.age === "string"
          ? entry.age
          : null;
    if (!rawAge || !rawAge.trim()) return;
    const ageRange = rawAge.trim().replace(/[–—]/g, "-");
    const male =
      typeof entry.male === "number" && Number.isFinite(entry.male) && entry.male > 0
        ? Math.round(entry.male)
        : 0;
    const female =
      typeof entry.female === "number" && Number.isFinite(entry.female) && entry.female > 0
        ? Math.round(entry.female)
        : 0;
    const unknown =
      typeof entry.unknown === "number" &&
      Number.isFinite(entry.unknown) &&
      entry.unknown > 0
        ? Math.round(entry.unknown)
        : 0;

    const existing = byAge.get(ageRange) || { male: 0, female: 0, unknown: 0 };
    existing.male += male;
    existing.female += female;
    existing.unknown += unknown;
    byAge.set(ageRange, existing);
  };

  for (const item of rawBreakdowns) {
    if (!isPlainObject(item)) continue;
    if (Array.isArray(item.age_gender_breakdowns)) {
      for (const sub of item.age_gender_breakdowns) {
        if (isPlainObject(sub)) addEntry(sub);
      }
    } else if (
      typeof item.age_range === "string" ||
      typeof item.age === "string"
    ) {
      addEntry(item);
    }
  }

  if (byAge.size === 0) return null;

  const breakdown: EuDemographicBreakdownItem[] = [...byAge.entries()]
    .map(([ageRange, counts]) => ({
      ageRange,
      male: counts.male,
      female: counts.female,
      unknown: counts.unknown,
      total: counts.male + counts.female + counts.unknown,
    }))
    .sort((a, b) => ageSortIndex(a.ageRange) - ageSortIndex(b.ageRange));

  const totalMale = breakdown.reduce((s, r) => s + r.male, 0);
  const totalFemale = breakdown.reduce((s, r) => s + r.female, 0);
  const totalUnknown = breakdown.reduce((s, r) => s + r.unknown, 0);
  const grandTotal = totalMale + totalFemale + totalUnknown;

  if (grandTotal <= 0) {
    return {
      summary: null,
      malePct: null,
      femalePct: null,
      unknownPct: null,
      topAgeRange: null,
      topAgePct: null,
      breakdown,
    };
  }

  const malePct = Math.round((totalMale / grandTotal) * 100);
  const femalePct = Math.round((totalFemale / grandTotal) * 100);
  const unknownPct = Math.max(0, 100 - malePct - femalePct);

  // Pick either the single dominant age bracket (>=45%) or the strongest contiguous 2-bracket span (e.g. 25–44)
  let topSingle = breakdown[0];
  for (const row of breakdown) {
    if (row.total > topSingle.total) topSingle = row;
  }
  const topSinglePct = Math.round((topSingle.total / grandTotal) * 100);

  let topAgeRange = topSingle.ageRange.replace("-", "–");
  let topAgePct = topSinglePct;

  if (topSinglePct < 45 && breakdown.length >= 2) {
    let bestPairTotal = -1;
    let bestPairRange = topAgeRange;
    for (let i = 0; i < breakdown.length - 1; i++) {
      const a = breakdown[i];
      const b = breakdown[i + 1];
      const idxA = AGE_BRACKET_ORDER.indexOf(a.ageRange);
      const idxB = AGE_BRACKET_ORDER.indexOf(b.ageRange);
      if (idxA !== -1 && idxB === idxA + 1) {
        const pairTotal = a.total + b.total;
        if (pairTotal > bestPairTotal) {
          const boundsA = parseAgeBounds(a.ageRange);
          const boundsB = parseAgeBounds(b.ageRange);
          if (boundsA && boundsB) {
            bestPairTotal = pairTotal;
            bestPairRange =
              boundsB[1] === "+"
                ? `${boundsA[0]}+`
                : `${boundsA[0]}–${boundsB[1]}`;
          }
        }
      }
    }
    if (bestPairTotal > 0) {
      topAgeRange = bestPairRange;
      topAgePct = Math.round((bestPairTotal / grandTotal) * 100);
    }
  }

  const parts: string[] = [];
  if (malePct > 0 || femalePct > 0) {
    parts.push(
      malePct >= femalePct ? `${malePct}% Male` : `${femalePct}% Female`
    );
  }
  if (topAgePct > 0 && topAgeRange) {
    parts.push(`${topAgePct}% ages ${topAgeRange}`);
  }

  return {
    summary: parts.length > 0 ? parts.join(" · ") : null,
    malePct,
    femalePct,
    unknownPct,
    topAgeRange,
    topAgePct,
    breakdown,
  };
}

/**
 * Parses exact live verified ScrapeCreators/Meta EU DSA ad detail payload
 * (`body.aaa_info` / `body.eu_transparency` + `body.snapshot` media backfill).
 */
export function parseTregAdDetailsPayload(
  rawBody: string,
  adArchiveId: string,
  secretToRedact?: string | null
): ParsedAdEuDsaDetails {
  const cleanBody = redactSecretValue(rawBody, secretToRedact);
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(cleanBody);
  } catch {
    throw new Error("Treg returned invalid JSON for Meta Ad EU DSA detail lookup.");
  }

  parsedRaw = redactDeep(parsedRaw, secretToRedact);
  if (!isPlainObject(parsedRaw)) {
    throw new Error("Treg returned non-object JSON for Meta Ad EU DSA detail lookup.");
  }

  const bodyObj = isPlainObject(parsedRaw.body) ? parsedRaw.body : parsedRaw;
  const aaaInfo =
    (isPlainObject(bodyObj.aaa_info) ? bodyObj.aaa_info : null) ||
    (isPlainObject(bodyObj.eu_transparency) ? bodyObj.eu_transparency : null) ||
    (isPlainObject(parsedRaw.aaa_info) ? parsedRaw.aaa_info : null) ||
    (isPlainObject(parsedRaw.eu_transparency) ? parsedRaw.eu_transparency : null);

  let euTotalReach: number | null = null;
  let euTargetSummary: EuTargetSummary | null = null;
  let euDemographics: EuDemographics | null = null;

  if (aaaInfo) {
    const rawReach = aaaInfo.eu_total_reach ?? aaaInfo.total_reach;
    if (
      typeof rawReach === "number" &&
      Number.isFinite(rawReach) &&
      rawReach >= 0
    ) {
      euTotalReach = Math.round(rawReach);
    }

    const locationsSet = new Set<string>();
    if (Array.isArray(aaaInfo.location_audience)) {
      for (const loc of aaaInfo.location_audience) {
        if (typeof loc === "string" && loc.trim()) {
          locationsSet.add(loc.trim().slice(0, 80));
        } else if (isPlainObject(loc)) {
          if (loc.excluded === true) continue;
          const name =
            (typeof loc.name === "string" && loc.name) ||
            (typeof loc.country === "string" && loc.country) ||
            (typeof loc.location_name === "string" && loc.location_name) ||
            "";
          if (name.trim()) locationsSet.add(name.trim().slice(0, 80));
        }
      }
    }

    const ageAudienceObj = isPlainObject(aaaInfo.age_audience)
      ? aaaInfo.age_audience
      : null;
    const rawAgeMin = ageAudienceObj?.min ?? aaaInfo.age_audience_min;
    const rawAgeMax = ageAudienceObj?.max ?? aaaInfo.age_audience_max;
    const ageMin =
      typeof rawAgeMin === "number" && Number.isFinite(rawAgeMin)
        ? Math.max(13, Math.min(100, Math.round(rawAgeMin)))
        : null;
    const ageMax =
      typeof rawAgeMax === "number" && Number.isFinite(rawAgeMax)
        ? Math.max(13, Math.min(100, Math.round(rawAgeMax)))
        : null;

    const gender =
      typeof aaaInfo.gender_audience === "string" && aaaInfo.gender_audience.trim()
        ? aaaInfo.gender_audience.trim().slice(0, 40)
        : null;

    let payer: string | null = null;
    if (Array.isArray(aaaInfo.payer_beneficiary_data)) {
      for (const item of aaaInfo.payer_beneficiary_data) {
        if (!isPlainObject(item)) continue;
        const candidate =
          (typeof item.payer === "string" && item.payer.trim()) ||
          (typeof item.beneficiary === "string" && item.beneficiary.trim()) ||
          "";
        if (candidate) {
          payer = candidate.slice(0, 140);
          break;
        }
      }
    }

    const locations = [...locationsSet];
    if (
      locations.length > 0 ||
      ageMin !== null ||
      ageMax !== null ||
      gender !== null ||
      payer !== null
    ) {
      euTargetSummary = { locations, ageMin, ageMax, gender, payer };
    }

    euDemographics = summarizeDemographics(
      aaaInfo.age_country_gender_reach_breakdown
    );
  }

  const snapshotObj =
    (isPlainObject(bodyObj.snapshot) ? bodyObj.snapshot : null) ||
    (isPlainObject(parsedRaw.snapshot) ? parsedRaw.snapshot : null);
  const media = extractMediaFromAdSnapshot(snapshotObj);

  return redactDeep(
    {
      adArchiveId: adArchiveId.trim(),
      euTotalReach,
      euTargetSummary,
      euDemographics,
      displayFormat: media.displayFormat,
      imageUrls: media.imageUrls,
      videoPreviewUrl: media.videoPreviewUrl,
      landingUrl: media.landingUrl,
    },
    secretToRedact
  );
}

/**
 * Fetches on-demand EU DSA reach, targeting, demographics & media backfill for a single Meta Ad Archive ID
 * using the verified free daily Treg endpoint with 24h SQLite cache (`collector_cache`).
 * Enforces `X-Treg-Token`, `maxRedirects: 0`, and `allowedOrigins: ["https://treg.to"]`.
 * Fails closed cleanly if Vault master key is missing/locked or Treg token is unconfigured.
 */
export async function fetchAdEuDsaDetails(
  adArchiveId: string,
  deps: VaultOptions & {
    fetchOptions?: SafeFetchOptions;
    domain?: string;
    bypassCache?: boolean;
  } = {}
): Promise<FetchAdEuDsaResult> {
  const cleanId = String(adArchiveId || "").trim();
  if (!/^[0-9A-Za-z_-]{3,80}$/.test(cleanId)) {
    throw new Error("Invalid Meta Ad Archive ID.");
  }

  const db = deps.db || getDb();
  const cacheKey = makeAdDetailsCacheKey(cleanId);

  if (!deps.bypassCache) {
    const nowIso = new Date().toISOString();
    const cachedRows = await db
      .select()
      .from(collectorCache)
      .where(
        and(
          eq(collectorCache.cacheKey, cacheKey),
          gt(collectorCache.expiresAt, nowIso)
        )
      )
      .limit(1);

    if (cachedRows[0]) {
      const parsed = safeJsonParse<ParsedAdEuDsaDetails | null>(
        cachedRows[0].payloadJson,
        null
      );
      if (parsed && typeof parsed === "object" && parsed.adArchiveId === cleanId) {
        return {
          details: parsed,
          cached: true,
          tregCallId: null,
        };
      }
      // Evict malformed cache row cleanly
      await db
        .delete(collectorCache)
        .where(eq(collectorCache.cacheKey, cacheKey));
    }
  }

  // Fails closed if Vault master key is missing/locked or Treg token is unconfigured
  const secret = await readDecryptedConnectorSecret(TREG_SECRET_KEY, deps);
  if (!secret) {
    throw new TregPolicyError(
      "TOKEN_NOT_CONFIGURED",
      "No Treg API token is saved in Settings Vault. Connect your Treg token in Settings to pull free daily EU DSA reach.",
      400
    );
  }

  const params = new URLSearchParams({ id: cleanId });
  const url = `${TREG_ALLOWED_ORIGIN}/call/${TREG_AD_DETAILS_FREE_ENDPOINT}?${params.toString()}`;
  assertTregOriginUrl(url);

  const res = await safeFetch(url, {
    method: "GET",
    timeoutMs: 15000,
    maxBytes: TREG_CALL_MAX_BYTES,
    headers: {
      accept: "application/json",
      "X-Treg-Token": secret.plaintext,
    },
    ...(deps.fetchOptions || {}),
    // Non-overridable security invariants
    maxRedirects: 0,
    allowedOrigins: [TREG_ALLOWED_ORIGIN],
  });

  if (res.error) {
    throw new Error(
      `EU DSA ad detail lookup failed: ${redactSecretValue(res.error, secret.plaintext)}`
    );
  }

  if (res.status === 429 || res.status === 402) {
    throw new TregFreeQuotaExceededError(
      `Treg free daily EU DSA quota reached (HTTP ${res.status}). Stopped gracefully with $0.00 spent.`,
      res.status
    );
  }

  if (res.status === 401 || res.status === 403) {
    const safeSnippet = redactSecretValue(res.text || "", secret.plaintext);
    if (res.status === 403 && matchesFreeQuotaErrorText(safeSnippet)) {
      throw new TregFreeQuotaExceededError(
        `Treg free daily EU DSA quota reached (HTTP 403). Stopped gracefully with $0.00 spent.`,
        403
      );
    }
    throw new TregPolicyError(
      "TOKEN_NOT_CONFIGURED",
      `Treg rejected credentials (HTTP ${res.status}). Check your Treg token in Settings.`,
      res.status
    );
  }

  if (!res.ok) {
    const safeSnippet = redactSecretValue(res.text || "", secret.plaintext);
    if (matchesFreeQuotaErrorText(safeSnippet)) {
      throw new TregFreeQuotaExceededError(
        `Treg free daily EU DSA quota reached (HTTP ${res.status}). Stopped gracefully with $0.00 spent.`,
        res.status
      );
    }
    throw new Error(
      `Treg free EU DSA lookup returned HTTP ${res.status}. Try again later (daily free tier may be rate-limited).`
    );
  }

  if (res.truncated || res.isBinary) {
    throw new Error(
      "Treg EU DSA lookup returned a truncated or unexpected binary response."
    );
  }

  // Detect HTTP 200 JSON error envelopes (including nested error objects & snake_case error codes)
  // BEFORE parsing or caching successful ad details!
  const cleanProbe = redactSecretValue(res.text || "", secret.plaintext);
  try {
    const maybeObj = JSON.parse(cleanProbe);
    if (isPlainObject(maybeObj)) {
      const bodyProbe = isPlainObject(maybeObj.body) ? maybeObj.body : maybeObj;
      const hasAnyData =
        isPlainObject(bodyProbe.aaa_info) ||
        isPlainObject(bodyProbe.eu_transparency) ||
        isPlainObject(bodyProbe.snapshot) ||
        isPlainObject(maybeObj.aaa_info) ||
        isPlainObject(maybeObj.eu_transparency) ||
        isPlainObject(maybeObj.snapshot);
      if (!hasAnyData) {
        const signals = collectEnvelopeErrorSignals(maybeObj, false);
        const combinedErr = [...new Set(signals.messages)].join(" — ");
        if (signals.quotaStatusHit || matchesFreeQuotaErrorText(combinedErr)) {
          throw new TregFreeQuotaExceededError(
            `Treg free daily EU DSA quota reached (${(combinedErr || "quota exceeded").slice(0, 160)}). Stopped gracefully with $0.00 spent.`,
            429
          );
        }
        if (signals.hasExplicitErrorField && combinedErr) {
          throw new Error(
            `Treg free EU DSA lookup returned an error: ${combinedErr.slice(0, 160)}`
          );
        }
      }
    }
  } catch (err) {
    if (err instanceof TregFreeQuotaExceededError) {
      throw err;
    }
    if (err instanceof Error && err.message.startsWith("Treg free EU DSA lookup returned an error:")) {
      throw err;
    }
    // Let parseTregAdDetailsPayload handle invalid JSON normally
  }

  const details = parseTregAdDetailsPayload(res.text, cleanId, secret.plaintext);
  const rawCallId = res.headers["x-treg-call-id"] || null;
  const tregCallId = rawCallId
    ? redactSecretValue(rawCallId, secret.plaintext)
    : null;

  const fetchedAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + AD_DETAILS_CACHE_TTL_MS).toISOString();

  await db
    .insert(collectorCache)
    .values({
      cacheKey,
      capability: "paid_ads_eu_dsa",
      provider: "treg_meta_ads_free",
      domain: deps.domain || "facebook.com",
      payloadJson: JSON.stringify(details),
      fetchedAt,
      expiresAt,
    })
    .onConflictDoUpdate({
      target: collectorCache.cacheKey,
      set: {
        payloadJson: JSON.stringify(details),
        fetchedAt,
        expiresAt,
      },
    });

  return {
    details,
    cached: false,
    tregCallId,
  };
}

function selectCampaignEnrichCandidates(ads: CampaignAdCard[]): CampaignAdCard[] {
  const clusters = deduplicateCampaignAds(ads);
  const candidates: CampaignAdCard[] = [];
  const seenIds = new Set<string>();
  const prioritizedClusters = [...clusters].sort((a, b) => {
    const aElig = a.representative.isEuDsaEligible === false ? 1 : 0;
    const bElig = b.representative.isEuDsaEligible === false ? 1 : 0;
    if (aElig !== bElig) return aElig - bElig;
    const rankA = a.bestImpressionRank ?? Number.POSITIVE_INFINITY;
    const rankB = b.bestImpressionRank ?? Number.POSITIVE_INFINITY;
    if (rankA !== rankB) return rankA - rankB;
    return b.variantCount - a.variantCount;
  });

  for (const cluster of prioritizedClusters) {
    if (candidates.length >= MAX_ENRICH_ADS_PER_CAMPAIGN) break;
    const rep =
      cluster.variants.find((v) => v.adArchiveId && !seenIds.has(v.adArchiveId)) ||
      null;
    if (rep && rep.adArchiveId) {
      seenIds.add(rep.adArchiveId);
      candidates.push(rep);
    }
  }
  return candidates;
}

/**
 * Enriches up to the top 3 unique ads in a Campaign Folder via the free daily EU DSA endpoint,
 * caches 24h in SQLite, persists onto `campaigns.ads_json`, and updates `campaigns.estimated_reach`
 * unless `"estimatedReach"` is human-locked.
 */
export async function enrichCampaignEuReach(
  projectId: string,
  brandId: string,
  campaignId: string,
  deps: VaultOptions & { fetchOptions?: SafeFetchOptions; db?: AppDb } = {}
): Promise<EnrichCampaignEuReachResult | null> {
  const db = deps.db || getDb();

  const brandRows = await db
    .select({ id: projectBrands.id, domain: projectBrands.domain })
    .from(projectBrands)
    .where(
      and(
        eq(projectBrands.id, brandId),
        eq(projectBrands.projectId, projectId)
      )
    )
    .limit(1);
  if (!brandRows[0]) return null;

  const campRows = await db
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.brandId, brandId)))
    .limit(1);
  const existing = campRows[0];
  if (!existing) return null;

  if (!isMetaEuReachEligibleCampaign(existing)) {
    throw new Error(
      `Meta EU DSA reach enrichment only applies to Meta campaigns (campaign "${existing.name}" is on channel "${existing.channel}").`
    );
  }

  const currentAds = sanitizeAdsArray(safeJsonParse(existing.adsJson, []));
  const candidates = selectCampaignEnrichCandidates(currentAds);

  if (candidates.length === 0) {
    throw new Error(
      "This campaign folder has no Meta Ad Archive IDs to look up EU DSA reach for."
    );
  }

  const enrichedById = new Map<string, ParsedAdEuDsaDetails>();
  let attemptedCount = 0;
  let enrichedCount = 0;
  let unavailableCount = 0;
  let cachedCount = 0;
  let failedCount = 0;
  let quotaReached = false;
  let quotaMessage: string | null = null;
  const warnings: string[] = [];

  for (const ad of candidates) {
    const adId = ad.adArchiveId!;
    attemptedCount++;
    try {
      const res = await fetchAdEuDsaDetails(adId, {
        ...deps,
        db,
        domain: brandRows[0].domain,
      });
      enrichedById.set(adId, res.details);
      if (res.cached) cachedCount++;
      if (hasUsableEuData(res.details)) {
        enrichedCount++;
      } else {
        unavailableCount++;
        warnings.push(
          `Ad ${adId}: No EU DSA reach or transparency data returned by free endpoint.`
        );
      }
    } catch (err) {
      // Auth/vault policy errors should abort immediately so user gets actionable feedback
      if (
        err instanceof TregPolicyError ||
        (err instanceof Error && err.name === "VaultUnavailableError")
      ) {
        throw err;
      }
      failedCount++;
      if (err instanceof TregFreeQuotaExceededError) {
        quotaReached = true;
        quotaMessage = err.message;
        warnings.push(`Ad ${adId}: ${err.message}`);
        break;
      }
      warnings.push(
        `Ad ${adId}: ${err instanceof Error ? err.message : "EU DSA lookup failed"}`
      );
    }
  }

  // Merge enriched fields back onto matching ad cards in campaigns.ads_json
  const updatedAds: CampaignAdCard[] = currentAds.map((ad) => {
    if (!ad.adArchiveId) return ad;
    const details = enrichedById.get(ad.adArchiveId);
    if (!details) return ad;

    return {
      ...ad,
      ...(details.euTotalReach !== null && details.euTotalReach !== undefined
        ? { euTotalReach: details.euTotalReach }
        : {}),
      ...(details.euTargetSummary ? { euTargetSummary: details.euTargetSummary } : {}),
      ...(details.euDemographics ? { euDemographics: details.euDemographics } : {}),
      displayFormat: ad.displayFormat || details.displayFormat || undefined,
      imageUrls:
        ad.imageUrls && ad.imageUrls.length > 0
          ? ad.imageUrls
          : details.imageUrls.length > 0
            ? details.imageUrls
            : undefined,
      videoPreviewUrl: ad.videoPreviewUrl || details.videoPreviewUrl || undefined,
      landingUrl: ad.landingUrl || details.landingUrl || undefined,
    };
  });

  // Compute total confirmed EU reach across unique clusters (preserving explicit 0 reach)
  const updatedClusters = deduplicateCampaignAds(updatedAds);
  let totalReach = 0;
  let hasNumericReach = false;
  for (const c of updatedClusters) {
    if (
      typeof c.euTotalReach === "number" &&
      Number.isFinite(c.euTotalReach) &&
      c.euTotalReach >= 0
    ) {
      totalReach += c.euTotalReach;
      hasNumericReach = true;
    }
  }

  const lockedFields = safeJsonParse<CampaignLockableField[]>(
    existing.lockedFieldsJson,
    []
  );
  const isReachLocked = Array.isArray(lockedFields) && lockedFields.includes("estimatedReach");
  let updatedEstimatedReach = false;
  let nextEstimatedReach = existing.estimatedReach;

  if (hasNumericReach && !isReachLocked) {
    nextEstimatedReach = `${formatCompactNumber(totalReach)} EU reach`;
    updatedEstimatedReach = true;
  }

  const now = new Date().toISOString();
  await db
    .update(campaigns)
    .set({
      adsJson: JSON.stringify(updatedAds),
      estimatedReach: nextEstimatedReach,
      updatedAt: now,
    })
    .where(eq(campaigns.id, campaignId));

  const refreshedList = await listBrandCampaigns(projectId, brandId, db);
  const updatedCampaign = refreshedList?.find((c) => c.id === campaignId);
  if (!updatedCampaign) return null;

  return {
    campaign: updatedCampaign,
    attemptedCount,
    enrichedCount,
    unavailableCount,
    cachedCount,
    failedCount,
    updatedEstimatedReach,
    quotaReached,
    quotaMessage,
    warnings,
  };
}

export function isCampaignEuReachEnriched(
  campaign: Pick<CampaignRecord, "ads">
): boolean {
  return (campaign.ads || []).some(
    (ad) =>
      (typeof ad.euTotalReach === "number" &&
        Number.isFinite(ad.euTotalReach) &&
        ad.euTotalReach >= 0) ||
      Boolean(ad.euTargetSummary) ||
      Boolean(ad.euDemographics)
  );
}

function getCampaignBestImpressionRank(campaign: Pick<CampaignRecord, "ads">): number {
  let best = Number.POSITIVE_INFINITY;
  for (const ad of campaign.ads || []) {
    if (
      typeof ad.impressionRank === "number" &&
      Number.isFinite(ad.impressionRank) &&
      ad.impressionRank > 0 &&
      ad.impressionRank < best
    ) {
      best = ad.impressionRank;
    }
  }
  return best;
}

function computeCampaignTotalEuReach(campaign: Pick<CampaignRecord, "ads">): number | null {
  const clusters = deduplicateCampaignAds(campaign.ads || []);
  let sum = 0;
  let count = 0;
  for (const cluster of clusters) {
    if (
      typeof cluster.euTotalReach === "number" &&
      Number.isFinite(cluster.euTotalReach) &&
      cluster.euTotalReach >= 0
    ) {
      sum += cluster.euTotalReach;
      count++;
    }
  }
  return count > 0 ? sum : null;
}

async function loadCachedUnavailableAdIds(
  adIds: string[],
  db: AppDb
): Promise<Set<string>> {
  const uniqueIds = [...new Set(adIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return new Set();

  const keyToId = new Map<string, string>();
  for (const id of uniqueIds) {
    keyToId.set(makeAdDetailsCacheKey(id), id);
  }

  const nowIso = new Date().toISOString();
  const cachedRows = await db
    .select({
      cacheKey: collectorCache.cacheKey,
      payloadJson: collectorCache.payloadJson,
    })
    .from(collectorCache)
    .where(
      and(
        inArray(collectorCache.cacheKey, [...keyToId.keys()]),
        gt(collectorCache.expiresAt, nowIso)
      )
    );

  const unavailable = new Set<string>();
  for (const row of cachedRows) {
    const adId = keyToId.get(row.cacheKey);
    if (!adId) continue;
    const parsed = safeJsonParse<ParsedAdEuDsaDetails | null>(
      row.payloadJson,
      null
    );
    if (parsed && typeof parsed === "object" && parsed.adArchiveId === adId && !hasUsableEuData(parsed)) {
      unavailable.add(adId);
    }
  }
  return unavailable;
}

/**
 * Batch free EU DSA reach helper for a brand's campaign folders.
 * - Uses ONLY the free daily Treg endpoint (`TREG_AD_DETAILS_FREE_ENDPOINT`, $0.00).
 * - Never falls back to paid endpoints.
 * - Skips already-enriched campaigns, campaigns without Meta Ad Archive IDs, and
 *   campaigns whose candidate ads already returned empty/unavailable EU data within cache TTL.
 * - Enriches up to `limit` unenriched campaigns (default 3, clamped to 1..10).
 * - Stops gracefully if the daily free quota is reached.
 */
export async function enrichBrandCampaignsEuReachBatch(
  projectId: string,
  brandId: string,
  options: { limit?: number } = {},
  deps: VaultOptions & { fetchOptions?: SafeFetchOptions; db?: AppDb } = {}
): Promise<EnrichBrandCampaignsEuReachBatchResult | null> {
  const db = deps.db || getDb();

  const brandRows = await db
    .select({ id: projectBrands.id, domain: projectBrands.domain })
    .from(projectBrands)
    .where(
      and(
        eq(projectBrands.id, brandId),
        eq(projectBrands.projectId, projectId)
      )
    )
    .limit(1);
  if (!brandRows[0]) return null;

  const rawLimit =
    options.limit === undefined ? DEFAULT_BATCH_ENRICH_LIMIT : options.limit;
  if (typeof rawLimit !== "number" || !Number.isFinite(rawLimit)) {
    throw new Error(
      `Batch limit must be an integer between 1 and ${MAX_BATCH_ENRICH_LIMIT}.`
    );
  }
  const limit = Math.max(
    1,
    Math.min(MAX_BATCH_ENRICH_LIMIT, Math.trunc(rawLimit))
  );

  const allCampaigns = (await listBrandCampaigns(projectId, brandId, db)) || [];
  const results: BatchEnrichCampaignItemResult[] = [];
  const warnings: string[] = [];

  // Preload cached empty/unavailable ad lookups for Meta campaigns only so non-Meta
  // creative IDs are never sent to or checked against the Meta Ad Library cache.
  const candidateIdsByCampaign = new Map<string, string[]>();
  const allCandidateAdIds: string[] = [];
  for (const camp of allCampaigns) {
    if (!isMetaEuReachEligibleCampaign(camp)) {
      candidateIdsByCampaign.set(camp.id, []);
      continue;
    }
    const cands = selectCampaignEnrichCandidates(camp.ads)
      .map((a) => a.adArchiveId?.trim())
      .filter((id): id is string => Boolean(id));
    candidateIdsByCampaign.set(camp.id, cands);
    allCandidateAdIds.push(...cands);
  }
  const cachedUnavailableIds = await loadCachedUnavailableAdIds(
    allCandidateAdIds,
    db
  );

  let skippedAlreadyEnrichedCount = 0;
  let skippedUnavailableCount = 0;
  let skippedNoAdIdsCount = 0;
  let skippedNonMetaCount = 0;
  const unenrichedEligible: CampaignRecord[] = [];

  for (const camp of allCampaigns) {
    if (!isMetaEuReachEligibleCampaign(camp)) {
      skippedNonMetaCount++;
      results.push({
        campaignId: camp.id,
        campaignName: camp.name,
        status: "skipped_non_meta",
        attemptedCount: 0,
        enrichedCount: 0,
        unavailableCount: 0,
        cachedCount: 0,
        failedCount: 0,
        updatedEstimatedReach: false,
        euTotalReach: computeCampaignTotalEuReach(camp),
        warnings: [],
      });
      continue;
    }

    const candIds = candidateIdsByCampaign.get(camp.id) || [];
    if (candIds.length === 0) {
      skippedNoAdIdsCount++;
      results.push({
        campaignId: camp.id,
        campaignName: camp.name,
        status: "skipped_no_ad_ids",
        attemptedCount: 0,
        enrichedCount: 0,
        unavailableCount: 0,
        cachedCount: 0,
        failedCount: 0,
        updatedEstimatedReach: false,
        euTotalReach: computeCampaignTotalEuReach(camp),
        warnings: [],
      });
      continue;
    }

    if (isCampaignEuReachEnriched(camp)) {
      skippedAlreadyEnrichedCount++;
      results.push({
        campaignId: camp.id,
        campaignName: camp.name,
        status: "skipped_already_enriched",
        attemptedCount: 0,
        enrichedCount: 0,
        unavailableCount: 0,
        cachedCount: 0,
        failedCount: 0,
        updatedEstimatedReach: false,
        euTotalReach: computeCampaignTotalEuReach(camp),
        warnings: [],
      });
      continue;
    }

    if (candIds.every((id) => cachedUnavailableIds.has(id))) {
      skippedUnavailableCount++;
      results.push({
        campaignId: camp.id,
        campaignName: camp.name,
        status: "skipped_cached_unavailable",
        attemptedCount: 0,
        enrichedCount: 0,
        unavailableCount: candIds.length,
        cachedCount: candIds.length,
        failedCount: 0,
        updatedEstimatedReach: false,
        euTotalReach: null,
        warnings: [],
      });
      continue;
    }

    unenrichedEligible.push(camp);
  }

  // Prioritize active campaigns with EU DSA eligible ads, best impression rank, and most ads
  unenrichedEligible.sort((a, b) => {
    const activeDiff =
      Number(b.status === "active") - Number(a.status === "active");
    if (activeDiff !== 0) return activeDiff;
    const aElig = a.ads.some((ad) => ad.isEuDsaEligible !== false) ? 1 : 0;
    const bElig = b.ads.some((ad) => ad.isEuDsaEligible !== false) ? 1 : 0;
    if (bElig !== aElig) return bElig - aElig;
    const rankDiff =
      getCampaignBestImpressionRank(a) - getCampaignBestImpressionRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (b.ads.length !== a.ads.length) return b.ads.length - a.ads.length;
    return a.name.localeCompare(b.name);
  });

  const toProcess = unenrichedEligible.slice(0, limit);
  let processedCount = 0;
  let enrichedCampaignCount = 0;
  let unavailableCampaignCount = 0;
  let quotaReached = false;
  let quotaMessage: string | null = null;

  for (const camp of toProcess) {
    processedCount++;
    const res = await enrichCampaignEuReach(projectId, brandId, camp.id, {
      ...deps,
      db,
    });
    if (!res) continue;

    if (res.warnings.length > 0) {
      warnings.push(...res.warnings);
    }

    const totalReach = computeCampaignTotalEuReach(res.campaign);
    if (res.enrichedCount > 0) {
      enrichedCampaignCount++;
    } else if ((res.unavailableCount ?? 0) > 0 && res.failedCount === 0 && !res.quotaReached) {
      unavailableCampaignCount++;
    }

    if (res.quotaReached) {
      quotaReached = true;
      quotaMessage =
        res.quotaMessage ||
        "Daily free EU DSA quota reached. Stopped gracefully with $0.00 spent.";
      results.push({
        campaignId: camp.id,
        campaignName: res.campaign.name,
        status: res.enrichedCount > 0 ? "enriched" : "stopped_quota",
        attemptedCount: res.attemptedCount,
        enrichedCount: res.enrichedCount,
        unavailableCount: res.unavailableCount ?? 0,
        cachedCount: res.cachedCount,
        failedCount: res.failedCount,
        updatedEstimatedReach: res.updatedEstimatedReach,
        euTotalReach: totalReach,
        warnings: res.warnings,
      });
      break;
    }

    const itemStatus: BatchEnrichCampaignItemResult["status"] =
      res.enrichedCount > 0
        ? "enriched"
        : (res.unavailableCount ?? 0) > 0 && res.failedCount === 0
          ? "unavailable"
          : "failed";

    results.push({
      campaignId: camp.id,
      campaignName: res.campaign.name,
      status: itemStatus,
      attemptedCount: res.attemptedCount,
      enrichedCount: res.enrichedCount,
      unavailableCount: res.unavailableCount ?? 0,
      cachedCount: res.cachedCount,
      failedCount: res.failedCount,
      updatedEstimatedReach: res.updatedEstimatedReach,
      euTotalReach: totalReach,
      warnings: res.warnings,
    });
  }

  const finalCampaigns =
    (await listBrandCampaigns(projectId, brandId, db)) || [];
  const finalUnavailableIds = await loadCachedUnavailableAdIds(
    allCandidateAdIds,
    db
  );
  const remainingUnenrichedCount = finalCampaigns.filter((c) => {
    if (!isMetaEuReachEligibleCampaign(c)) return false;
    const cands = selectCampaignEnrichCandidates(c.ads)
      .map((a) => a.adArchiveId?.trim())
      .filter((id): id is string => Boolean(id));
    if (cands.length === 0) return false;
    if (isCampaignEuReachEnriched(c)) return false;
    if (cands.every((id) => finalUnavailableIds.has(id))) return false;
    return true;
  }).length;

  return {
    endpoint: TREG_AD_DETAILS_FREE_ENDPOINT,
    costUsd: 0,
    limit,
    totalCampaigns: allCampaigns.length,
    processedCount,
    enrichedCampaignCount,
    unavailableCampaignCount,
    skippedAlreadyEnrichedCount,
    skippedUnavailableCount,
    skippedNoAdIdsCount,
    skippedNonMetaCount,
    remainingUnenrichedCount,
    quotaReached,
    quotaMessage,
    results,
    campaigns: finalCampaigns,
    warnings,
  };
}
