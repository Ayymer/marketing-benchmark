import crypto from "node:crypto";
import { and, eq, gt } from "drizzle-orm";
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

const AD_DETAILS_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_ENRICH_ADS_PER_CAMPAIGN = 3;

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
  cachedCount: number;
  failedCount: number;
  updatedEstimatedReach: boolean;
  warnings: string[];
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

  if (res.status === 401 || res.status === 403) {
    throw new TregPolicyError(
      "TOKEN_NOT_CONFIGURED",
      `Treg rejected credentials (HTTP ${res.status}). Check your Treg token in Settings.`,
      res.status
    );
  }

  if (!res.ok) {
    throw new Error(
      `Treg free EU DSA lookup returned HTTP ${res.status}. Try again later (daily free tier may be rate-limited).`
    );
  }

  if (res.truncated || res.isBinary) {
    throw new Error(
      "Treg EU DSA lookup returned a truncated or unexpected binary response."
    );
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

  const currentAds = sanitizeAdsArray(safeJsonParse(existing.adsJson, []));
  const clusters = deduplicateCampaignAds(currentAds);

  // Pick up to top 3 unique creative clusters with a valid adArchiveId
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

  if (candidates.length === 0) {
    throw new Error(
      "This campaign folder has no Meta Ad Archive IDs to look up EU DSA reach for."
    );
  }

  const enrichedById = new Map<string, ParsedAdEuDsaDetails>();
  let enrichedCount = 0;
  let cachedCount = 0;
  let failedCount = 0;
  const warnings: string[] = [];

  for (const ad of candidates) {
    const adId = ad.adArchiveId!;
    try {
      const res = await fetchAdEuDsaDetails(adId, {
        ...deps,
        db,
        domain: brandRows[0].domain,
      });
      enrichedById.set(adId, res.details);
      enrichedCount++;
      if (res.cached) cachedCount++;
    } catch (err) {
      // Auth/vault policy errors should abort immediately so user gets actionable feedback
      if (
        err instanceof TregPolicyError ||
        (err instanceof Error && err.name === "VaultUnavailableError")
      ) {
        throw err;
      }
      failedCount++;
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
      ...(details.euTotalReach !== null ? { euTotalReach: details.euTotalReach } : {}),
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

  // Compute total confirmed EU reach across unique clusters to update campaigns.estimated_reach if unlocked
  const updatedClusters = deduplicateCampaignAds(updatedAds);
  const totalReach = updatedClusters.reduce(
    (sum, c) => sum + (typeof c.euTotalReach === "number" && c.euTotalReach > 0 ? c.euTotalReach : 0),
    0
  );

  const lockedFields = safeJsonParse<CampaignLockableField[]>(
    existing.lockedFieldsJson,
    []
  );
  const isReachLocked = Array.isArray(lockedFields) && lockedFields.includes("estimatedReach");
  let updatedEstimatedReach = false;
  let nextEstimatedReach = existing.estimatedReach;

  if (totalReach > 0 && !isReachLocked) {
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
    attemptedCount: candidates.length,
    enrichedCount,
    cachedCount,
    failedCount,
    updatedEstimatedReach,
    warnings,
  };
}
