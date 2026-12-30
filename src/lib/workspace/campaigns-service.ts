import crypto from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import {
  campaigns,
  collectorCache,
  observations,
  offerCampaigns,
  offers,
  projectBrands,
  projects,
} from "@/db/schema";
import {
  cacheCampaignAdsMedia,
  lookupCachedMediaByUrls,
  type MediaCacheDeps,
} from "../media/media-cache-service";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import type {
  BrandOverrides,
  EuDemographics,
  EuTargetSummary,
  PaidAdsValue,
} from "../types";
import { safeJsonParse } from "../utils";
import {
  analyzeCampaign,
  containsEmbeddedTrackerHost,
  deduplicateCampaignAds,
  formatCompactNumber,
  isAdTrackerOrRedirectUrl,
  isCleanCampaignTitleCandidate,
  isOpaqueOrNumericToken,
  normalizeBucketTitleKey,
  sanitizeCampaignFallbackText,
  sortAnalyzedCampaigns,
  summarizeCampaignPortfolio,
  type AnalyzedCampaign,
  type CampaignPortfolioSummary,
  type CampaignSortKey,
} from "./campaign-insights";
import {
  ACTIVATION_CHANNELS,
  CAMPAIGN_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_PROVENANCES,
  CAMPAIGN_SOURCE_TYPES,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  defaultFormatForActivationChannel,
  inferCampaignFormatFromAds,
  inferCampaignThemeFromText,
  inferTargetSegmentFromText,
  isActivationChannel,
  normalizeCampaignChannel,
  normalizeCampaignFormat,
  normalizeCampaignProvenance,
  normalizeCampaignSourceType,
  normalizeCampaignTargetSegment,
  normalizeCampaignTheme,
  normalizeConfidenceScore,
  normalizeCountryCode,
  type ActivationChannel,
  type CampaignChannel,
  type CampaignFormat,
  type CampaignProvenance,
  type CampaignSourceType,
  type CampaignTargetSegment,
  type CampaignTheme,
} from "./campaign-taxonomy";
import { validateLibraryCitations } from "./libraries-service";
import type { LibraryCitation } from "./libraries-types";

export {
  ACTIVATION_CHANNELS,
  CAMPAIGN_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_PROVENANCES,
  CAMPAIGN_SOURCE_TYPES,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  containsEmbeddedTrackerHost,
  isAdTrackerOrRedirectUrl,
  isCleanCampaignTitleCandidate,
  normalizeBucketTitleKey,
  sanitizeCampaignFallbackText,
};

export type {
  ActivationChannel,
  CampaignChannel,
  CampaignFormat,
  CampaignProvenance,
  CampaignSourceType,
  CampaignTargetSegment,
  CampaignTheme,
};

export type CampaignLockableField =
  | "name"
  | "status"
  | "objective"
  | "targetAudience"
  | "keyMessage"
  | "ctaText"
  | "landingUrl"
  | "startDate"
  | "endDate"
  | "estimatedReach"
  | "channel"
  | "country"
  | "format"
  | "theme"
  | "targetSegment";

export const CAMPAIGN_LOCKABLE_FIELDS: CampaignLockableField[] = [
  "name",
  "status",
  "objective",
  "targetAudience",
  "keyMessage",
  "ctaText",
  "landingUrl",
  "startDate",
  "endDate",
  "estimatedReach",
  "channel",
  "country",
  "format",
  "theme",
  "targetSegment",
];

export interface CampaignAdCard {
  adArchiveId: string | null;
  headline: string | null;
  body: string | null;
  ctaText: string | null;
  platforms: string[];
  startDate: string | null;
  snapshotUrl: string | null;
  displayFormat?: string | null;
  collationId?: string | null;
  collationCount?: number | null;
  imageUrls?: string[];
  videoPreviewUrl?: string | null;
  videoHdUrl?: string | null;
  videoSdUrl?: string | null;
  videoUrl?: string | null;
  videoHeight?: number | null;
  cachedImageAssetIds?: string[];
  cachedImageUrls?: string[];
  cachedThumbnailAssetId?: string | null;
  cachedThumbnailUrl?: string | null;
  cachedVideoAssetId?: string | null;
  cachedVideoUrl?: string | null;
  landingUrl?: string | null;
  impressionRank?: number | null;
  isEuDsaEligible?: boolean | null;
  euTotalReach?: number | null;
  euTargetSummary?: EuTargetSummary | null;
  euDemographics?: EuDemographics | null;
}

export interface LinkedOfferBadge {
  id: string;
  title: string;
  status: string;
}

export interface CampaignRecord {
  id: string;
  brandId: string;
  name: string;
  status: "active" | "draft" | "paused" | "ended";
  objective: string;
  targetAudience: string;
  keyMessage: string;
  ctaText: string;
  landingUrl: string | null;
  startDate: string | null;
  endDate: string | null;
  estimatedReach: string | null;
  sourceType: CampaignSourceType;
  channel: CampaignChannel;
  country: string;
  format: CampaignFormat;
  theme: CampaignTheme;
  targetSegment: CampaignTargetSegment;
  provenance: CampaignProvenance;
  confidenceScore: number | null;
  sourceCitations: LibraryCitation[];
  ads: CampaignAdCard[];
  lockedFields: CampaignLockableField[];
  linkedOffers: LinkedOfferBadge[];
  createdAt: string;
  updatedAt: string;
}

export interface GroupedCampaignDraft {
  groupKey: string;
  name: string;
  objective: string;
  targetAudience: string;
  keyMessage: string;
  ctaText: string;
  landingUrl: string | null;
  startDate: string | null;
  ads: CampaignAdCard[];
}

export interface GroupAdsResult {
  createdCount: number;
  updatedCount: number;
  totalAdsGrouped: number;
  filteredOutCount?: number;
  mergedDuplicatesCount?: number;
  hadImportedAds: boolean;
  campaigns: CampaignRecord[];
}

function normalizeOptionalUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new Error(
      "Landing URL must be a valid http:// or https:// web address without embedded credentials."
    );
  }
  return safe;
}

function sanitizeEuTargetSummary(raw: unknown): EuTargetSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const locations = Array.isArray(obj.locations)
    ? obj.locations
        .filter((l): l is string => typeof l === "string" && Boolean(l.trim()))
        .map((l) => l.trim().slice(0, 80))
        .slice(0, 30)
    : [];
  const ageMin =
    typeof obj.ageMin === "number" && Number.isFinite(obj.ageMin)
      ? Math.max(13, Math.min(100, Math.round(obj.ageMin)))
      : null;
  const ageMax =
    typeof obj.ageMax === "number" && Number.isFinite(obj.ageMax)
      ? Math.max(13, Math.min(100, Math.round(obj.ageMax)))
      : null;
  const gender =
    typeof obj.gender === "string" && obj.gender.trim()
      ? obj.gender.trim().slice(0, 40)
      : null;
  const payer =
    typeof obj.payer === "string" && obj.payer.trim()
      ? obj.payer.trim().slice(0, 140)
      : null;
  if (
    locations.length === 0 &&
    ageMin === null &&
    ageMax === null &&
    gender === null &&
    payer === null
  ) {
    return null;
  }
  return { locations, ageMin, ageMax, gender, payer };
}

function sanitizeEuDemographics(raw: unknown): EuDemographics | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const breakdown = Array.isArray(obj.breakdown)
    ? obj.breakdown
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === "object" && !Array.isArray(item)
        )
        .map((item) => ({
          ageRange: typeof item.ageRange === "string" ? item.ageRange.slice(0, 30) : "Unknown",
          male:
            typeof item.male === "number" && Number.isFinite(item.male)
              ? Math.max(0, Math.round(item.male))
              : 0,
          female:
            typeof item.female === "number" && Number.isFinite(item.female)
              ? Math.max(0, Math.round(item.female))
              : 0,
          unknown:
            typeof item.unknown === "number" && Number.isFinite(item.unknown)
              ? Math.max(0, Math.round(item.unknown))
              : 0,
          total:
            typeof item.total === "number" && Number.isFinite(item.total)
              ? Math.max(0, Math.round(item.total))
              : 0,
        }))
        .slice(0, 20)
    : [];

  const summary =
    typeof obj.summary === "string" && obj.summary.trim()
      ? obj.summary.trim().slice(0, 160)
      : null;
  const pct = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(0, Math.min(100, Math.round(v)))
      : null;

  if (!summary && breakdown.length === 0) return null;
  return {
    summary,
    malePct: pct(obj.malePct),
    femalePct: pct(obj.femalePct),
    unknownPct: pct(obj.unknownPct),
    topAgeRange:
      typeof obj.topAgeRange === "string" && obj.topAgeRange.trim()
        ? obj.topAgeRange.trim().slice(0, 30)
        : null,
    topAgePct: pct(obj.topAgePct),
    breakdown,
  };
}

export function sanitizeAdsArray(raw: unknown): CampaignAdCard[] {
  if (!Array.isArray(raw)) return [];
  const out: CampaignAdCard[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const card: CampaignAdCard = {
      adArchiveId: typeof obj.adArchiveId === "string" ? obj.adArchiveId : null,
      headline: typeof obj.headline === "string" ? obj.headline.slice(0, 160) : null,
      body: typeof obj.body === "string" ? obj.body.slice(0, 320) : null,
      ctaText: typeof obj.ctaText === "string" ? obj.ctaText.slice(0, 80) : null,
      platforms: Array.isArray(obj.platforms)
        ? obj.platforms.filter((p): p is string => typeof p === "string")
        : [],
      startDate: typeof obj.startDate === "string" ? obj.startDate : null,
      snapshotUrl: sanitizeHttpUrl(
        typeof obj.snapshotUrl === "string" ? obj.snapshotUrl : null
      ),
    };

    if (typeof obj.displayFormat === "string" && obj.displayFormat.trim()) {
      card.displayFormat = obj.displayFormat.trim().slice(0, 40);
    }
    if (typeof obj.collationId === "string" && obj.collationId.trim()) {
      card.collationId = obj.collationId.trim().slice(0, 80);
    }
    if (
      typeof obj.collationCount === "number" &&
      Number.isFinite(obj.collationCount) &&
      obj.collationCount > 0
    ) {
      card.collationCount = Math.round(obj.collationCount);
    }
    if (Array.isArray(obj.imageUrls)) {
      const safeImgs = [
        ...new Set(
          obj.imageUrls
            .map((u) => sanitizeHttpUrl(typeof u === "string" ? u : null))
            .filter((u): u is string => Boolean(u))
        ),
      ].slice(0, 8);
      if (safeImgs.length > 0) card.imageUrls = safeImgs;
    }
    const safeVideo = sanitizeHttpUrl(
      typeof obj.videoPreviewUrl === "string" ? obj.videoPreviewUrl : null
    );
    if (safeVideo) card.videoPreviewUrl = safeVideo;

    const safeVideoHd = sanitizeHttpUrl(
      typeof obj.videoHdUrl === "string" ? obj.videoHdUrl : null
    );
    if (safeVideoHd) card.videoHdUrl = safeVideoHd;

    const safeVideoSd = sanitizeHttpUrl(
      typeof obj.videoSdUrl === "string" ? obj.videoSdUrl : null
    );
    if (safeVideoSd) card.videoSdUrl = safeVideoSd;

    const safeVideoUrl = sanitizeHttpUrl(
      typeof obj.videoUrl === "string" ? obj.videoUrl : null
    );
    if (safeVideoUrl) card.videoUrl = safeVideoUrl;

    if (
      typeof obj.videoHeight === "number" &&
      Number.isFinite(obj.videoHeight) &&
      obj.videoHeight > 0
    ) {
      card.videoHeight = Math.round(obj.videoHeight);
    }

    const SAFE_MEDIA_LOCAL_URL_RE = /^\/api\/media\/[A-Za-z0-9_-]+$/;
    if (Array.isArray(obj.cachedImageAssetIds)) {
      const ids = obj.cachedImageAssetIds
        .filter((x): x is string => typeof x === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(x))
        .slice(0, 8);
      if (ids.length > 0) card.cachedImageAssetIds = ids;
    }
    if (Array.isArray(obj.cachedImageUrls)) {
      const urls = obj.cachedImageUrls
        .filter((x): x is string => typeof x === "string" && SAFE_MEDIA_LOCAL_URL_RE.test(x))
        .slice(0, 8);
      if (urls.length > 0) card.cachedImageUrls = urls;
    }
    if (
      typeof obj.cachedThumbnailAssetId === "string" &&
      /^[A-Za-z0-9_-]{1,80}$/.test(obj.cachedThumbnailAssetId)
    ) {
      card.cachedThumbnailAssetId = obj.cachedThumbnailAssetId;
    }
    if (
      typeof obj.cachedThumbnailUrl === "string" &&
      SAFE_MEDIA_LOCAL_URL_RE.test(obj.cachedThumbnailUrl)
    ) {
      card.cachedThumbnailUrl = obj.cachedThumbnailUrl;
    }
    if (
      typeof obj.cachedVideoAssetId === "string" &&
      /^[A-Za-z0-9_-]{1,80}$/.test(obj.cachedVideoAssetId)
    ) {
      card.cachedVideoAssetId = obj.cachedVideoAssetId;
    }
    if (
      typeof obj.cachedVideoUrl === "string" &&
      SAFE_MEDIA_LOCAL_URL_RE.test(obj.cachedVideoUrl)
    ) {
      card.cachedVideoUrl = obj.cachedVideoUrl;
    }

    const safeLanding = sanitizeHttpUrl(
      typeof obj.landingUrl === "string" ? obj.landingUrl : null
    );
    if (safeLanding) card.landingUrl = safeLanding;

    if (
      typeof obj.impressionRank === "number" &&
      Number.isFinite(obj.impressionRank) &&
      obj.impressionRank > 0
    ) {
      card.impressionRank = Math.round(obj.impressionRank);
    }
    if (typeof obj.isEuDsaEligible === "boolean") {
      card.isEuDsaEligible = obj.isEuDsaEligible;
    }
    if (
      typeof obj.euTotalReach === "number" &&
      Number.isFinite(obj.euTotalReach) &&
      obj.euTotalReach >= 0
    ) {
      card.euTotalReach = Math.round(obj.euTotalReach);
    }
    const safeTarget = sanitizeEuTargetSummary(obj.euTargetSummary);
    if (safeTarget) card.euTargetSummary = safeTarget;

    const safeDemo = sanitizeEuDemographics(obj.euDemographics);
    if (safeDemo) card.euDemographics = safeDemo;

    out.push(card);
  }
  return out;
}

function sanitizeLockedFields(raw: unknown): CampaignLockableField[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(CAMPAIGN_LOCKABLE_FIELDS);
  const out: CampaignLockableField[] = [];
  for (const item of raw) {
    if (
      typeof item === "string" &&
      allowed.has(item) &&
      !out.includes(item as CampaignLockableField)
    ) {
      out.push(item as CampaignLockableField);
    }
  }
  return out;
}

async function assertBrandBelongsToProject(
  projectId: string,
  brandId: string,
  db: AppDb
): Promise<boolean> {
  const rows = await db
    .select({ id: projectBrands.id })
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  return rows.length > 0;
}

function sanitizeSourceCitations(raw: unknown): LibraryCitation[] {
  if (!Array.isArray(raw)) return [];
  const out: LibraryCitation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === "string" ? obj.label.trim().slice(0, 160) : "";
    const url = sanitizeHttpUrl(typeof obj.url === "string" ? obj.url : null);
    if (!label || !url) continue;
    out.push({
      label,
      url,
      ...(typeof obj.quote === "string" && obj.quote.trim()
        ? { quote: obj.quote.trim().slice(0, 320) }
        : {}),
      ...(typeof obj.capturedAt === "string" && obj.capturedAt.trim()
        ? { capturedAt: obj.capturedAt.trim().slice(0, 64) }
        : {}),
      ...(typeof obj.evidenceRef === "string" && obj.evidenceRef.trim()
        ? { evidenceRef: obj.evidenceRef.trim().slice(0, 160) }
        : {}),
    });
  }
  return out;
}

function shouldAutoCacheMedia(options?: {
  mediaCache?: MediaCacheDeps;
  autoCacheMedia?: boolean;
}): boolean {
  if (options?.autoCacheMedia === false) return false;
  if (options?.autoCacheMedia === true || Boolean(options?.mediaCache)) return true;
  return process.env.VITEST !== "true";
}

function hydrateAdsWithCachedLookup(
  ads: CampaignAdCard[],
  cacheByUrl: Map<string, { id: string; localUrl: string }>
): CampaignAdCard[] {
  if (cacheByUrl.size === 0 || ads.length === 0) return ads;
  return ads.map((ad) => {
    let changed = false;
    const next: CampaignAdCard = { ...ad };

    if (Array.isArray(ad.imageUrls) && ad.imageUrls.length > 0 && !ad.cachedImageUrls?.length) {
      const ids: string[] = [];
      const urls: string[] = [];
      for (const imgUrl of ad.imageUrls) {
        const safe = sanitizeHttpUrl(imgUrl);
        const hit = safe ? cacheByUrl.get(safe) : undefined;
        if (hit) {
          ids.push(hit.id);
          urls.push(hit.localUrl);
        }
      }
      if (ids.length > 0) {
        next.cachedImageAssetIds = ids;
        next.cachedImageUrls = urls;
        changed = true;
      }
    }

    if (ad.videoPreviewUrl && !ad.cachedThumbnailUrl) {
      const safe = sanitizeHttpUrl(ad.videoPreviewUrl);
      const hit = safe ? cacheByUrl.get(safe) : undefined;
      if (hit) {
        next.cachedThumbnailAssetId = hit.id;
        next.cachedThumbnailUrl = hit.localUrl;
        changed = true;
      }
    }

    if (!ad.cachedVideoUrl) {
      const videoCandidates = [ad.videoHdUrl, ad.videoSdUrl, ad.videoUrl];
      for (const candidate of videoCandidates) {
        const safe = sanitizeHttpUrl(candidate);
        const hit = safe ? cacheByUrl.get(safe) : undefined;
        if (hit) {
          next.cachedVideoAssetId = hit.id;
          next.cachedVideoUrl = hit.localUrl;
          changed = true;
          break;
        }
      }
    }

    return changed ? next : ad;
  });
}

async function hydrateCampaignsWithOffers(
  rows: Array<typeof campaigns.$inferSelect>,
  db: AppDb
): Promise<CampaignRecord[]> {
  if (rows.length === 0) return [];
  const campaignIds = rows.map((c) => c.id);
  const linkRows = await db
    .select({
      campaignId: offerCampaigns.campaignId,
      offerId: offers.id,
      offerTitle: offers.title,
      offerStatus: offers.status,
    })
    .from(offerCampaigns)
    .innerJoin(offers, eq(offers.id, offerCampaigns.offerId))
    .where(inArray(offerCampaigns.campaignId, campaignIds));

  const linksByCampaign = new Map<string, LinkedOfferBadge[]>();
  for (const row of linkRows) {
    const arr = linksByCampaign.get(row.campaignId) || [];
    arr.push({
      id: row.offerId,
      title: row.offerTitle,
      status: row.offerStatus,
    });
    linksByCampaign.set(row.campaignId, arr);
  }

  const parsedAdsByCampaign = new Map<string, CampaignAdCard[]>();
  const urlsToLookup: string[] = [];
  for (const row of rows) {
    const ads = sanitizeAdsArray(safeJsonParse(row.adsJson, []));
    parsedAdsByCampaign.set(row.id, ads);
    for (const ad of ads) {
      if (ad.imageUrls) urlsToLookup.push(...ad.imageUrls);
      if (ad.videoPreviewUrl) urlsToLookup.push(ad.videoPreviewUrl);
      if (ad.videoHdUrl) urlsToLookup.push(ad.videoHdUrl);
      if (ad.videoSdUrl) urlsToLookup.push(ad.videoSdUrl);
      if (ad.videoUrl) urlsToLookup.push(ad.videoUrl);
    }
  }

  const cachedMediaMap = await lookupCachedMediaByUrls(urlsToLookup, db);

  return rows.map((row) => {
    const rawAds = parsedAdsByCampaign.get(row.id) || [];
    const hydratedAds = hydrateAdsWithCachedLookup(rawAds, cachedMediaMap);
    return {
      id: row.id,
      brandId: row.brandId,
      name: row.name,
      status:
        row.status === "draft" || row.status === "paused" || row.status === "ended"
          ? row.status
          : "active",
      objective: row.objective,
      targetAudience: row.targetAudience,
      keyMessage: row.keyMessage,
      ctaText: row.ctaText,
      landingUrl: row.landingUrl,
      startDate: row.startDate,
      endDate: row.endDate,
      estimatedReach: row.estimatedReach,
      sourceType: normalizeCampaignSourceType(row.sourceType, "manual"),
      channel: normalizeCampaignChannel(row.channel, "meta"),
      country: normalizeCountryCode(row.country, "FR"),
      format: normalizeCampaignFormat(row.format, "image"),
      theme: normalizeCampaignTheme(row.theme, "other"),
      targetSegment: normalizeCampaignTargetSegment(
        row.targetSegment,
        "general_brand"
      ),
      provenance: normalizeCampaignProvenance(row.provenance, "observed"),
      confidenceScore: normalizeConfidenceScore(row.confidenceScore),
      sourceCitations: sanitizeSourceCitations(
        safeJsonParse(row.sourceCitationsJson, [])
      ),
      ads: hydratedAds,
      lockedFields: sanitizeLockedFields(safeJsonParse(row.lockedFieldsJson, [])),
      linkedOffers: (linksByCampaign.get(row.id) || []).sort((a, b) =>
        a.title.localeCompare(b.title)
      ),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  });
}

async function setCampaignOfferLinks(
  brandId: string,
  campaignId: string,
  offerIds: string[],
  db: AppDb
): Promise<void> {
  const uniqueIds = [...new Set(offerIds.map((s) => s.trim()).filter(Boolean))];
  const validOffers =
    uniqueIds.length > 0
      ? await db
          .select({ id: offers.id })
          .from(offers)
          .where(and(eq(offers.brandId, brandId), inArray(offers.id, uniqueIds)))
      : [];

  db.transaction((tx) => {
    tx.delete(offerCampaigns)
      .where(eq(offerCampaigns.campaignId, campaignId))
      .run();
    for (const o of validOffers) {
      tx.insert(offerCampaigns)
        .values({ offerId: o.id, campaignId })
        .onConflictDoNothing()
        .run();
    }
  });
}

export async function listBrandCampaigns(
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<CampaignRecord[] | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const rows = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.brandId, brandId))
    .orderBy(desc(campaigns.updatedAt));
  return hydrateCampaignsWithOffers(rows, db);
}

export interface CreateCampaignInput {
  name: string;
  status?: "active" | "draft" | "paused" | "ended";
  objective?: string;
  targetAudience?: string;
  keyMessage?: string;
  ctaText?: string;
  landingUrl?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  estimatedReach?: string | null;
  sourceType?: CampaignSourceType;
  channel?: CampaignChannel;
  country?: string;
  format?: CampaignFormat;
  theme?: CampaignTheme;
  targetSegment?: CampaignTargetSegment;
  provenance?: CampaignProvenance;
  confidenceScore?: number | null;
  sourceCitations?: LibraryCitation[];
  ads?: CampaignAdCard[];
  offerIds?: string[];
}

export interface CampaignMutationOptions {
  mediaCache?: MediaCacheDeps;
  autoCacheMedia?: boolean;
}

export async function createBrandCampaign(
  projectId: string,
  brandId: string,
  input: CreateCampaignInput,
  db: AppDb = getDb(),
  options?: CampaignMutationOptions
): Promise<CampaignRecord | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const name = String(input.name || "").trim();
  if (!name) {
    throw new Error("Campaign name is required.");
  }

  const projRows = await db
    .select({ country: projects.country })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const projectCountry = projRows[0]?.country || "FR";

  const landingUrl = normalizeOptionalUrl(input.landingUrl);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const channel = normalizeCampaignChannel(input.channel, "meta");
  const country = normalizeCountryCode(input.country, projectCountry);
  let safeAds = sanitizeAdsArray(input.ads || []);

  if (safeAds.length > 0 && shouldAutoCacheMedia(options)) {
    const cacheResult = await cacheCampaignAdsMedia(
      { channel, ads: safeAds },
      { db, ...(options?.mediaCache || {}) }
    );
    safeAds = cacheResult.ads;
  }

  const combinedText = [
    name,
    input.objective || "",
    input.keyMessage || "",
    input.targetAudience || "",
    ...safeAds.map((a) => `${a.headline || ""} ${a.body || ""}`),
  ].join(" ");
  const format = input.format
    ? normalizeCampaignFormat(input.format, "image")
    : inferCampaignFormatFromAds(safeAds, channel);
  const theme = input.theme
    ? normalizeCampaignTheme(input.theme, "other")
    : inferCampaignThemeFromText(combinedText, channel);
  const targetSegment = input.targetSegment
    ? normalizeCampaignTargetSegment(input.targetSegment, "general_brand")
    : inferTargetSegmentFromText(combinedText);
  const provenance = normalizeCampaignProvenance(input.provenance, "observed");
  const confidenceScore = normalizeConfidenceScore(input.confidenceScore);
  const sourceCitations = sanitizeSourceCitations(input.sourceCitations || []);
  const sourceType = normalizeCampaignSourceType(input.sourceType, "manual");

  // Human-created campaigns lock their explicitly provided core fields by default
  const isAutoImported =
    sourceType === "treg_meta_ads" ||
    sourceType === "treg_google_ads" ||
    sourceType === "treg_tiktok_ads" ||
    sourceType === "treg_linkedin_ads" ||
    sourceType === "agent_activation";
  const initialLocked: CampaignLockableField[] = isAutoImported ? [] : ["name"];

  await db.insert(campaigns).values({
    id,
    brandId,
    name: name.slice(0, 160),
    status:
      input.status === "draft" ||
      input.status === "paused" ||
      input.status === "ended"
        ? input.status
        : "active",
    objective: String(input.objective || "").trim().slice(0, 160),
    targetAudience: String(input.targetAudience || "").trim().slice(0, 400),
    keyMessage: String(input.keyMessage || "").trim().slice(0, 600),
    ctaText: String(input.ctaText || "").trim().slice(0, 80),
    landingUrl,
    startDate: input.startDate ? String(input.startDate).trim().slice(0, 40) : null,
    endDate: input.endDate ? String(input.endDate).trim().slice(0, 40) : null,
    estimatedReach: input.estimatedReach
      ? String(input.estimatedReach).trim().slice(0, 80)
      : null,
    sourceType,
    channel,
    country,
    format,
    theme,
    targetSegment,
    provenance,
    confidenceScore,
    sourceCitationsJson: JSON.stringify(sourceCitations),
    adsJson: JSON.stringify(safeAds),
    lockedFieldsJson: JSON.stringify(initialLocked),
    createdAt: now,
    updatedAt: now,
  });

  if (Array.isArray(input.offerIds) && input.offerIds.length > 0) {
    await setCampaignOfferLinks(brandId, id, input.offerIds, db);
  }

  const created = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, id))
    .limit(1);
  const hydrated = await hydrateCampaignsWithOffers(created, db);
  return hydrated[0] || null;
}

export interface UpdateCampaignInput {
  name?: string;
  status?: "active" | "draft" | "paused" | "ended";
  objective?: string;
  targetAudience?: string;
  keyMessage?: string;
  ctaText?: string;
  landingUrl?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  estimatedReach?: string | null;
  channel?: CampaignChannel;
  country?: string;
  format?: CampaignFormat;
  theme?: CampaignTheme;
  targetSegment?: CampaignTargetSegment;
  confidenceScore?: number | null;
  sourceCitations?: LibraryCitation[];
  lockedFields?: CampaignLockableField[];
  autoLockEditedFields?: boolean;
  offerIds?: string[];
  linkOfferId?: string;
  unlinkOfferId?: string;
}

export async function updateBrandCampaign(
  projectId: string,
  brandId: string,
  campaignId: string,
  patch: UpdateCampaignInput,
  db: AppDb = getDb()
): Promise<CampaignRecord | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const rows = await db
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.brandId, brandId)))
    .limit(1);
  const existing = rows[0];
  if (!existing) return null;

  const nextName =
    patch.name !== undefined ? String(patch.name).trim() : existing.name;
  if (!nextName) {
    throw new Error("Campaign name cannot be empty.");
  }

  const nextLandingUrl =
    patch.landingUrl !== undefined
      ? normalizeOptionalUrl(patch.landingUrl)
      : existing.landingUrl;

  const nextValues = {
    name: nextName.slice(0, 160),
    status:
      patch.status === "active" ||
      patch.status === "draft" ||
      patch.status === "paused" ||
      patch.status === "ended"
        ? patch.status
        : existing.status,
    objective:
      patch.objective !== undefined
        ? String(patch.objective).trim().slice(0, 160)
        : existing.objective,
    targetAudience:
      patch.targetAudience !== undefined
        ? String(patch.targetAudience).trim().slice(0, 400)
        : existing.targetAudience,
    keyMessage:
      patch.keyMessage !== undefined
        ? String(patch.keyMessage).trim().slice(0, 600)
        : existing.keyMessage,
    ctaText:
      patch.ctaText !== undefined
        ? String(patch.ctaText).trim().slice(0, 80)
        : existing.ctaText,
    landingUrl: nextLandingUrl,
    startDate:
      patch.startDate !== undefined
        ? patch.startDate
          ? String(patch.startDate).trim().slice(0, 40)
          : null
        : existing.startDate,
    endDate:
      patch.endDate !== undefined
        ? patch.endDate
          ? String(patch.endDate).trim().slice(0, 40)
          : null
        : existing.endDate,
    estimatedReach:
      patch.estimatedReach !== undefined
        ? patch.estimatedReach
          ? String(patch.estimatedReach).trim().slice(0, 80)
          : null
        : existing.estimatedReach,
    channel:
      patch.channel !== undefined
        ? normalizeCampaignChannel(patch.channel, normalizeCampaignChannel(existing.channel))
        : existing.channel,
    country:
      patch.country !== undefined
        ? normalizeCountryCode(patch.country, normalizeCountryCode(existing.country))
        : existing.country,
    format:
      patch.format !== undefined
        ? normalizeCampaignFormat(patch.format, normalizeCampaignFormat(existing.format))
        : existing.format,
    theme:
      patch.theme !== undefined
        ? normalizeCampaignTheme(patch.theme, normalizeCampaignTheme(existing.theme))
        : existing.theme,
    targetSegment:
      patch.targetSegment !== undefined
        ? normalizeCampaignTargetSegment(
            patch.targetSegment,
            normalizeCampaignTargetSegment(existing.targetSegment)
          )
        : existing.targetSegment,
    confidenceScore:
      patch.confidenceScore !== undefined
        ? normalizeConfidenceScore(patch.confidenceScore)
        : existing.confidenceScore,
    sourceCitationsJson:
      patch.sourceCitations !== undefined
        ? JSON.stringify(sanitizeSourceCitations(patch.sourceCitations))
        : existing.sourceCitationsJson,
  };

  const existingLocked = sanitizeLockedFields(
    safeJsonParse(existing.lockedFieldsJson, [])
  );
  const lockedSet = new Set<CampaignLockableField>(
    patch.lockedFields !== undefined
      ? sanitizeLockedFields(patch.lockedFields)
      : existingLocked
  );

  if (patch.autoLockEditedFields !== false) {
    const fieldMap: Array<[CampaignLockableField, unknown, unknown]> = [
      ["name", nextValues.name, existing.name],
      ["status", nextValues.status, existing.status],
      ["objective", nextValues.objective, existing.objective],
      ["targetAudience", nextValues.targetAudience, existing.targetAudience],
      ["keyMessage", nextValues.keyMessage, existing.keyMessage],
      ["ctaText", nextValues.ctaText, existing.ctaText],
      ["landingUrl", nextValues.landingUrl, existing.landingUrl],
      ["startDate", nextValues.startDate, existing.startDate],
      ["endDate", nextValues.endDate, existing.endDate],
      ["estimatedReach", nextValues.estimatedReach, existing.estimatedReach],
      ["channel", nextValues.channel, existing.channel],
      ["country", nextValues.country, existing.country],
      ["format", nextValues.format, existing.format],
      ["theme", nextValues.theme, existing.theme],
      ["targetSegment", nextValues.targetSegment, existing.targetSegment],
    ];
    for (const [key, nextVal, prevVal] of fieldMap) {
      if (patch[key] !== undefined && nextVal !== prevVal) {
        lockedSet.add(key);
      }
    }
  }

  const now = new Date().toISOString();
  await db
    .update(campaigns)
    .set({
      ...nextValues,
      lockedFieldsJson: JSON.stringify([...lockedSet]),
      updatedAt: now,
    })
    .where(eq(campaigns.id, campaignId));

  if (Array.isArray(patch.offerIds)) {
    await setCampaignOfferLinks(brandId, campaignId, patch.offerIds, db);
  } else {
    if (patch.linkOfferId) {
      const targetOffer = await db
        .select({ id: offers.id })
        .from(offers)
        .where(and(eq(offers.id, patch.linkOfferId), eq(offers.brandId, brandId)))
        .limit(1);
      if (targetOffer[0]) {
        await db
          .insert(offerCampaigns)
          .values({ offerId: targetOffer[0].id, campaignId })
          .onConflictDoNothing();
      }
    }
    if (patch.unlinkOfferId) {
      await db
        .delete(offerCampaigns)
        .where(
          and(
            eq(offerCampaigns.offerId, patch.unlinkOfferId),
            eq(offerCampaigns.campaignId, campaignId)
          )
        );
    }
  }

  const updated = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .limit(1);
  const hydrated = await hydrateCampaignsWithOffers(updated, db);
  return hydrated[0] || null;
}

export async function deleteBrandCampaign(
  projectId: string,
  brandId: string,
  campaignId: string,
  db: AppDb = getDb()
): Promise<boolean> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return false;
  }
  const existing = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.brandId, brandId)))
    .limit(1);
  if (existing.length === 0) return false;
  await db.delete(campaigns).where(eq(campaigns.id, campaignId));
  return true;
}

/* =========================================================================
 * Deterministic Rule-First Grouping of Imported Meta Ads into Campaign Folders
 * ========================================================================= */

function normalizeTextForMatch(text: string | null | undefined): string {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateAtWordBoundary(text: string, maxLen: number): string {
  const cleaned = text.trim().replace(/\s+/g, " ");
  const chars = Array.from(cleaned);
  if (chars.length <= maxLen) return cleaned;
  const slice = chars.slice(0, maxLen).join("");
  const lastSpace = slice.lastIndexOf(" ");
  const candidate =
    lastSpace >= Math.floor(maxLen * 0.5) ? slice.slice(0, lastSpace) : slice;
  return candidate.replace(/[\s,.:;!?–—-]+$/u, "").trim();
}

function extractCleanHeadlineTitle(
  headline: string | null | undefined
): string | null {
  if (!headline || typeof headline !== "string") return null;

  // Try full sanitized string first, then pipe/dash-separated parts (e.g. "ad.doubleclick.net | Découvrez nos cartes")
  const candidates: string[] = [];
  const fullSanitized = sanitizeCampaignFallbackText(headline);
  if (fullSanitized) candidates.push(fullSanitized);

  const parts = headline.split(/\s*[|—]\s*/);
  if (parts.length > 1) {
    for (const part of parts) {
      const cleanedPart = sanitizeCampaignFallbackText(part);
      if (cleanedPart) candidates.push(cleanedPart);
    }
  }

  for (const cand of candidates) {
    if (!isCleanCampaignTitleCandidate(cand)) continue;
    const truncated = truncateAtWordBoundary(cand, 70);
    if (isCleanCampaignTitleCandidate(truncated)) {
      return truncated;
    }
  }
  return null;
}

function extractConciseBodyTitle(
  body: string | null | undefined
): string | null {
  if (!body || typeof body !== "string") return null;
  const withoutHashtags = body.replace(/#[a-z0-9_À-ÿ-]+/gi, " ").trim();
  if (!withoutHashtags) return null;

  const segments = withoutHashtags
    .split(/(?:\r?\n+|(?<=[.!?…])\s+|\s+[—|]\s+)/)
    .map((seg) => sanitizeCampaignFallbackText(seg))
    .filter(Boolean);

  for (const seg of segments) {
    const truncated = truncateAtWordBoundary(seg, 64);
    if (isCleanCampaignTitleCandidate(truncated)) {
      return truncated;
    }
  }
  return null;
}

function normalizeLandingKey(url: string | null | undefined): string | null {
  const safe = sanitizeHttpUrl(url);
  if (!safe) return null;
  if (isAdTrackerOrRedirectUrl(safe)) return null;
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const cleanPath = parsed.pathname.replace(/\/+$/, "").toLowerCase() || "/";
    return `${host}${cleanPath}`;
  } catch {
    return null;
  }
}

function derivePromoKeywordTheme(text: string): {
  key: string;
  name: string;
  objective: string;
  audience: string;
} | null {
  const lower = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (/pink\s*weekend/i.test(lower)) {
    return {
      key: "promo:pink_weekend",
      name: "Pink Weekend Promo",
      objective: "Limited-time acquisition burst",
      audience: "New account prospects",
    };
  }
  if (
    /\b(offert|offerts|bienvenue|bonus|prime|cashback|parrainage)\b|jusqu['’]?\s*a\s*\d+\s*€|\d+\s*€\s*offerts?/i.test(
      lower
    )
  ) {
    return {
      key: "promo:welcome_bonus",
      name: "Welcome Bonus & Cashback",
      objective: "New customer acquisition",
      audience: "Switchers & new online banking prospects",
    };
  }
  if (
    /\b(voyage|voyageur|voyageurs|etranger|devises|fx|travel|ultim|metal)\b|sans frais a l['’]etranger/i.test(
      lower
    )
  ) {
    return {
      key: "promo:travel_cards",
      name: "Travel & International Cards",
      objective: "Card acquisition & international usage",
      audience: "Frequent travelers & international spenders",
    };
  }
  if (
    /\b(epargne|livret|bourse|pea|assurance\s*vie|invest|investir|investissement|placement|trading)\b/i.test(
      lower
    )
  ) {
    return {
      key: "promo:savings_investing",
      name: "Savings & Investing",
      objective: "Deposit & investment growth",
      audience: "Savers & retail investors",
    };
  }
  if (/\b(credit|pret|immobilier|conso|rachat)\b/i.test(lower)) {
    return {
      key: "promo:credit_lending",
      name: "Credit & Lending",
      objective: "Loan origination",
      audience: "Borrowers & home buyers",
    };
  }
  if (/\b(pro|entreprise|independant|business|freelance)\b/i.test(lower)) {
    return {
      key: "promo:pro_business",
      name: "Business & Pro Accounts",
      objective: "SME / freelancer acquisition",
      audience: "Freelancers & small businesses",
    };
  }
  return null;
}

function titleFromLandingKey(landingKey: string): string | null {
  if (landingKey.startsWith("play.google.com/")) {
    return "App Acquisition (Android)";
  }
  if (
    landingKey.startsWith("apps.apple.com/") ||
    landingKey.startsWith("itunes.apple.com/")
  ) {
    return "App Acquisition (iOS)";
  }
  const parts = landingKey.split("/").filter(Boolean);
  // Skip index 0 (the hostname) so we never name a folder after a raw domain
  const pathSegments = parts.slice(1);
  for (let i = pathSegments.length - 1; i >= 0; i--) {
    let seg = pathSegments[i];
    try {
      seg = decodeURIComponent(seg);
    } catch {
      // keep raw segment if malformed percent-encoding
    }
    if (!seg || seg.includes(";") || seg.includes("=")) continue;
    const withoutExt = seg.replace(/\.(html|htm|php|aspx|jsp)$/i, "");
    if (!withoutExt || isOpaqueOrNumericToken(withoutExt)) continue;
    const cleaned = withoutExt.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    if (!isCleanCampaignTitleCandidate(cleaned)) continue;
    const titled = cleaned
      .split(" ")
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ")
      .slice(0, 80);
    if (isCleanCampaignTitleCandidate(titled)) {
      return titled;
    }
  }
  return null;
}

export function hasActiveAdTopicFilter(
  filter: BrandOverrides["adTopicFilter"] | null | undefined
): boolean {
  if (!filter) return false;
  const hasInclude =
    Array.isArray(filter.includeKeywords) &&
    filter.includeKeywords.some((k) => Boolean(normalizeTextForMatch(k)));
  const hasExclude =
    Array.isArray(filter.excludeKeywords) &&
    filter.excludeKeywords.some((k) => Boolean(normalizeTextForMatch(k)));
  return hasInclude || hasExclude;
}

/**
 * Applies case- and accent-insensitive brand topic include/exclude keyword filtering.
 * - When filter is unset/empty, keeps all ads unchanged.
 * - Exclude keywords always take precedence over include keywords.
 */
export function filterAdsByTopicFilter(
  ads: CampaignAdCard[],
  filter: BrandOverrides["adTopicFilter"] | null | undefined
): { matched: CampaignAdCard[]; filteredOutCount: number } {
  if (!filter) {
    return { matched: ads, filteredOutCount: 0 };
  }
  const includeTerms = (filter.includeKeywords || [])
    .map((k) => normalizeTextForMatch(k))
    .filter(Boolean);
  const excludeTerms = (filter.excludeKeywords || [])
    .map((k) => normalizeTextForMatch(k))
    .filter(Boolean);

  if (includeTerms.length === 0 && excludeTerms.length === 0) {
    return { matched: ads, filteredOutCount: 0 };
  }

  const matched: CampaignAdCard[] = [];
  for (const ad of ads) {
    const cleanLanding =
      ad.landingUrl && !isAdTrackerOrRedirectUrl(ad.landingUrl)
        ? ad.landingUrl
        : "";
    const haystack = normalizeTextForMatch(
      [ad.headline, ad.body, ad.ctaText, cleanLanding].filter(Boolean).join(" ")
    );

    if (
      excludeTerms.length > 0 &&
      excludeTerms.some((term) => haystack.includes(term))
    ) {
      continue;
    }
    if (
      includeTerms.length > 0 &&
      !includeTerms.some((term) => haystack.includes(term))
    ) {
      continue;
    }
    matched.push(ad);
  }

  return {
    matched,
    filteredOutCount: ads.length - matched.length,
  };
}

/**
 * Pure deterministic rule-first grouping of Meta Ad Library creatives into Campaign Folder drafts.
 * Precedence:
 * 1. Recognized normalized creative/promo theme (collapses repeated URLs sharing a theme)
 * 2. Clean non-tracker landing URL path title (never tracker/redirect URLs, tracking IDs, or generic labels)
 * 3. Clean ad headline
 * 4. Concise body copy
 * 5. Fallback: "General Brand Ads"
 * All buckets are deduplicated by normalized canonical title key so repeated buckets never spawn duplicates.
 */
export function clusterAdsIntoCampaignDrafts(
  ads: CampaignAdCard[],
  options?: { adTopicFilter?: BrandOverrides["adTopicFilter"] }
): GroupedCampaignDraft[] {
  const effectiveAds = options?.adTopicFilter
    ? filterAdsByTopicFilter(ads, options.adTopicFilter).matched
    : ads;

  const groups = new Map<
    string,
    {
      groupKey: string;
      name: string;
      objective: string;
      targetAudience: string;
      landingUrl: string | null;
      ads: CampaignAdCard[];
    }
  >();

  for (const ad of effectiveAds) {
    const rawLandingCandidate = ad.landingUrl || ad.snapshotUrl;
    const landingKey = normalizeLandingKey(rawLandingCandidate);
    const cleanLandingUrl = landingKey ? sanitizeHttpUrl(rawLandingCandidate) : null;
    const landingTitle = landingKey ? titleFromLandingKey(landingKey) : null;
    const combinedText = `${ad.headline || ""} ${ad.body || ""}`.trim();
    const theme = derivePromoKeywordTheme(combinedText);
    const cleanHeadline = extractCleanHeadlineTitle(ad.headline);
    const conciseBody = extractConciseBodyTitle(ad.body);

    let groupKey: string;
    let defaultName: string;
    let defaultObjective = "Brand & acquisition";
    let defaultAudience = "";

    if (theme) {
      groupKey = theme.key;
      defaultName = theme.name;
      defaultObjective = theme.objective;
      defaultAudience = theme.audience;
    } else if (landingTitle) {
      groupKey = `url:${normalizeBucketTitleKey(landingTitle)}`;
      defaultName = landingTitle;
    } else if (cleanHeadline) {
      groupKey = `hl:${normalizeBucketTitleKey(cleanHeadline)}`;
      defaultName = cleanHeadline;
    } else if (conciseBody) {
      groupKey = `body:${normalizeBucketTitleKey(conciseBody)}`;
      defaultName = conciseBody;
    } else {
      groupKey = "general_brand_ads";
      defaultName = "General Brand Ads";
    }

    const canonicalKey = normalizeBucketTitleKey(defaultName);
    let bucket = groups.get(canonicalKey);
    if (!bucket) {
      bucket = {
        groupKey,
        name: defaultName,
        objective: defaultObjective,
        targetAudience: defaultAudience,
        landingUrl: cleanLandingUrl,
        ads: [],
      };
      groups.set(canonicalKey, bucket);
    } else {
      if (!bucket.landingUrl && cleanLandingUrl) {
        bucket.landingUrl = cleanLandingUrl;
      }
      if (!bucket.targetAudience && defaultAudience) {
        bucket.targetAudience = defaultAudience;
      }
      if (
        bucket.objective === "Brand & acquisition" &&
        defaultObjective !== "Brand & acquisition"
      ) {
        bucket.objective = defaultObjective;
      }
    }
    bucket.ads.push(ad);
  }

  const drafts: GroupedCampaignDraft[] = [];
  for (const bucket of groups.values()) {
    const dedupedAds = mergeAdCards([], bucket.ads);
    const firstHeadline =
      dedupedAds
        .map((a) => extractCleanHeadlineTitle(a.headline))
        .find((h): h is string => Boolean(h)) ||
      dedupedAds
        .map((a) => sanitizeCampaignFallbackText(a.headline))
        .find((h) => Boolean(h) && isCleanCampaignTitleCandidate(h)) ||
      "";
    const firstBody =
      dedupedAds
        .map((a) => sanitizeCampaignFallbackText(a.body))
        .find((b) => Boolean(b)) || "";
    const keyMessage = truncateAtWordBoundary(
      [firstHeadline, firstBody].filter(Boolean).join(" — "),
      400
    );
    const ctaText = dedupedAds.find((a) => a.ctaText)?.ctaText || "";
    const validDates = dedupedAds
      .map((a) => a.startDate)
      .filter((d): d is string => Boolean(d))
      .sort();
    const earliestStart = validDates[0] || null;

    drafts.push({
      groupKey: bucket.groupKey,
      name: bucket.name,
      objective: bucket.objective,
      targetAudience: bucket.targetAudience,
      keyMessage,
      ctaText,
      landingUrl: bucket.landingUrl,
      startDate: earliestStart,
      ads: dedupedAds,
    });
  }

  drafts.sort((a, b) => b.ads.length - a.ads.length || a.name.localeCompare(b.name));
  return drafts;
}

function hasValidNumericReach(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

function computeAggregateEstimatedReach(ads: CampaignAdCard[]): string | null {
  const clusters = deduplicateCampaignAds(ads);
  let totalReach = 0;
  let hasNumericReach = false;
  for (const cluster of clusters) {
    if (hasValidNumericReach(cluster.euTotalReach)) {
      totalReach += cluster.euTotalReach;
      hasNumericReach = true;
    }
  }
  if (!hasNumericReach) return null;
  return `${formatCompactNumber(totalReach)} EU reach`;
}

function mergeAdCards(
  existingAds: CampaignAdCard[],
  incomingAds: CampaignAdCard[]
): CampaignAdCard[] {
  const byKey = new Map<string, CampaignAdCard>();
  const keyOf = (ad: CampaignAdCard) =>
    ad.adArchiveId
      ? `id:${ad.adArchiveId}`
      : `txt:${(ad.headline || "").toLowerCase()}::${(ad.body || "").toLowerCase()}`;

  for (const ad of existingAds) {
    byKey.set(keyOf(ad), ad);
  }
  for (const ad of incomingAds) {
    const k = keyOf(ad);
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, ad);
      continue;
    }
    // Preserve previously enriched EU DSA reach (including valid 0), demographics & media
    const nextReach =
      ad.euTotalReach !== undefined && ad.euTotalReach !== null
        ? ad.euTotalReach
        : prev.euTotalReach;
    byKey.set(k, {
      ...prev,
      ...ad,
      displayFormat: ad.displayFormat ?? prev.displayFormat,
      collationId: ad.collationId ?? prev.collationId,
      collationCount: ad.collationCount ?? prev.collationCount,
      imageUrls:
        ad.imageUrls && ad.imageUrls.length > 0 ? ad.imageUrls : prev.imageUrls,
      videoPreviewUrl: ad.videoPreviewUrl ?? prev.videoPreviewUrl,
      landingUrl: ad.landingUrl ?? prev.landingUrl,
      impressionRank: ad.impressionRank ?? prev.impressionRank,
      isEuDsaEligible: ad.isEuDsaEligible ?? prev.isEuDsaEligible,
      euTotalReach: nextReach,
      euTargetSummary: ad.euTargetSummary ?? prev.euTargetSummary,
      euDemographics: ad.euDemographics ?? prev.euDemographics,
      videoHdUrl: ad.videoHdUrl ?? prev.videoHdUrl,
      videoSdUrl: ad.videoSdUrl ?? prev.videoSdUrl,
      videoUrl: ad.videoUrl ?? prev.videoUrl,
      videoHeight: ad.videoHeight ?? prev.videoHeight,
      cachedImageAssetIds: ad.cachedImageAssetIds ?? prev.cachedImageAssetIds,
      cachedImageUrls: ad.cachedImageUrls ?? prev.cachedImageUrls,
      cachedThumbnailAssetId:
        ad.cachedThumbnailAssetId ?? prev.cachedThumbnailAssetId,
      cachedThumbnailUrl: ad.cachedThumbnailUrl ?? prev.cachedThumbnailUrl,
      cachedVideoAssetId: ad.cachedVideoAssetId ?? prev.cachedVideoAssetId,
      cachedVideoUrl: ad.cachedVideoUrl ?? prev.cachedVideoUrl,
    });
  }
  return [...byKey.values()];
}

const AUTO_GROUPED_SOURCE_TYPES = new Set<string>([
  "treg_meta_ads",
  "treg_google_ads",
  "treg_tiktok_ads",
  "treg_linkedin_ads",
]);

function isPureAutoGroupedRow(row: typeof campaigns.$inferSelect): boolean {
  if (!AUTO_GROUPED_SOURCE_TYPES.has(row.sourceType)) return false;
  const locked = sanitizeLockedFields(safeJsonParse(row.lockedFieldsJson, []));
  return locked.length === 0;
}

function inferChannelFromObservation(
  row: { provider: string; endpoint: string },
  val: Partial<PaidAdsValue>
): CampaignChannel {
  if (val.channel) {
    return normalizeCampaignChannel(val.channel, "meta");
  }
  if (row.provider === "treg_google_ads" || row.endpoint.includes("google")) {
    return "google_youtube";
  }
  if (row.provider === "treg_tiktok_ads" || row.endpoint.includes("tiktok")) {
    return "tiktok";
  }
  if (row.provider === "treg_linkedin_ads" || row.endpoint.includes("linkedin")) {
    return "linkedin";
  }
  return "meta";
}

function sourceTypeForAdChannel(channel: CampaignChannel): CampaignSourceType {
  switch (channel) {
    case "google_youtube":
      return "treg_google_ads";
    case "tiktok":
      return "treg_tiktok_ads";
    case "linkedin":
      return "treg_linkedin_ads";
    default:
      return "treg_meta_ads";
  }
}

function countReachEnrichedAds(ads: CampaignAdCard[]): number {
  return ads.filter(
    (ad) =>
      hasValidNumericReach(ad.euTotalReach) ||
      Boolean(ad.euTargetSummary) ||
      Boolean(ad.euDemographics)
  ).length;
}

interface ArchivedAdEnrichment {
  euTotalReach?: number | null;
  euTargetSummary?: EuTargetSummary | null;
  euDemographics?: EuDemographics | null;
  displayFormat?: string | null;
  imageUrls?: string[];
  videoPreviewUrl?: string | null;
  landingUrl?: string | null;
}

function makeBrandEnrichedAdsCacheKey(brandId: string): string {
  return crypto
    .createHash("sha256")
    .update(`mb:v1:brand_enriched_ads:${brandId}`)
    .digest("hex");
}

function makeFreeEuDsaCacheKey(adArchiveId: string): string {
  return crypto
    .createHash("sha256")
    .update(`treg:v1:scrapecreators.v1-facebook-adlibrary-ad:free:${adArchiveId.trim()}`)
    .digest("hex");
}

function hasAnyEnrichmentFields(ad: Partial<ArchivedAdEnrichment>): boolean {
  return (
    hasValidNumericReach(ad.euTotalReach) ||
    Boolean(ad.euTargetSummary) ||
    Boolean(ad.euDemographics) ||
    (Array.isArray(ad.imageUrls) && ad.imageUrls.length > 0) ||
    Boolean(ad.videoPreviewUrl)
  );
}

function mergeArchivedEnrichment(
  prev: ArchivedAdEnrichment | undefined,
  incoming: ArchivedAdEnrichment
): ArchivedAdEnrichment {
  const nextReach = hasValidNumericReach(incoming.euTotalReach)
    ? incoming.euTotalReach
    : prev && hasValidNumericReach(prev.euTotalReach)
      ? prev.euTotalReach
      : undefined;
  const nextImgs =
    incoming.imageUrls && incoming.imageUrls.length > 0
      ? incoming.imageUrls
      : prev?.imageUrls && prev.imageUrls.length > 0
        ? prev.imageUrls
        : undefined;
  return {
    ...(nextReach !== undefined ? { euTotalReach: nextReach } : {}),
    ...(incoming.euTargetSummary || prev?.euTargetSummary
      ? { euTargetSummary: incoming.euTargetSummary ?? prev?.euTargetSummary }
      : {}),
    ...(incoming.euDemographics || prev?.euDemographics
      ? { euDemographics: incoming.euDemographics ?? prev?.euDemographics }
      : {}),
    ...(incoming.displayFormat || prev?.displayFormat
      ? { displayFormat: incoming.displayFormat ?? prev?.displayFormat }
      : {}),
    ...(nextImgs ? { imageUrls: nextImgs } : {}),
    ...(incoming.videoPreviewUrl || prev?.videoPreviewUrl
      ? { videoPreviewUrl: incoming.videoPreviewUrl ?? prev?.videoPreviewUrl }
      : {}),
    ...(incoming.landingUrl || prev?.landingUrl
      ? { landingUrl: incoming.landingUrl ?? prev?.landingUrl }
      : {}),
  };
}

function makeChannelArchiveKey(
  channel: CampaignChannel,
  adArchiveId: string
): string {
  return `${channel}:${adArchiveId.trim()}`;
}

function normalizeStoredArchiveEntryKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  const sepIdx = trimmed.indexOf(":");
  if (sepIdx > 0) {
    const prefix = trimmed.slice(0, sepIdx).toLowerCase();
    const rest = trimmed.slice(sepIdx + 1).trim();
    if (
      rest &&
      (CAMPAIGN_CHANNELS as readonly string[]).includes(prefix)
    ) {
      return `${prefix}:${rest}`;
    }
  }
  // Legacy unprefixed pre-F1A keys belonged exclusively to Meta campaigns
  return `meta:${trimmed}`;
}

async function loadAndPersistBrandEnrichmentMap(
  brandId: string,
  brandDomain: string,
  existingRows: Array<typeof campaigns.$inferSelect>,
  rawSampleAds: CampaignAdCard[],
  snapshotChannel: CampaignChannel,
  now: string,
  db: AppDb
): Promise<Map<string, ArchivedAdEnrichment>> {
  const archiveKey = makeBrandEnrichedAdsCacheKey(brandId);
  const enrichmentMap = new Map<string, ArchivedAdEnrichment>();

  // 1. Load previously archived enriched cards for this brand from collector_cache
  //    (strictly namespaced by `${channel}:${adArchiveId}`).
  const archiveRows = await db
    .select({ payloadJson: collectorCache.payloadJson })
    .from(collectorCache)
    .where(eq(collectorCache.cacheKey, archiveKey))
    .limit(1);
  if (archiveRows[0]) {
    const stored = safeJsonParse<Record<string, ArchivedAdEnrichment>>(
      archiveRows[0].payloadJson,
      {}
    );
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [rawKey, entry] of Object.entries(stored)) {
        if (rawKey && entry && typeof entry === "object" && hasAnyEnrichmentFields(entry)) {
          const namespacedKey = normalizeStoredArchiveEntryKey(rawKey);
          enrichmentMap.set(
            namespacedKey,
            mergeArchivedEnrichment(enrichmentMap.get(namespacedKey), entry)
          );
        }
      }
    }
  }

  // 2. Pull free Meta EU DSA ad-detail cache rows ONLY when grouping Meta campaigns
  //    so non-Meta channels sharing a raw adArchiveId are never contaminated with Meta reach.
  if (snapshotChannel === "meta") {
    const sampleAdIds = [
      ...new Set(
        rawSampleAds
          .map((a) => a.adArchiveId?.trim())
          .filter((id): id is string => Boolean(id))
      ),
    ];
    if (sampleAdIds.length > 0) {
      const keyToNamespacedId = new Map<string, string>();
      for (const id of sampleAdIds) {
        keyToNamespacedId.set(
          makeFreeEuDsaCacheKey(id),
          makeChannelArchiveKey("meta", id)
        );
      }
      const detailRows = await db
        .select({
          cacheKey: collectorCache.cacheKey,
          payloadJson: collectorCache.payloadJson,
        })
        .from(collectorCache)
        .where(inArray(collectorCache.cacheKey, [...keyToNamespacedId.keys()]));
      for (const row of detailRows) {
        const namespacedId = keyToNamespacedId.get(row.cacheKey);
        if (!namespacedId) continue;
        const parsed = safeJsonParse<ArchivedAdEnrichment | null>(
          row.payloadJson,
          null
        );
        if (parsed && typeof parsed === "object" && hasAnyEnrichmentFields(parsed)) {
          enrichmentMap.set(
            namespacedId,
            mergeArchivedEnrichment(enrichmentMap.get(namespacedId), parsed)
          );
        }
      }
    }
  }

  // 3. Snapshot enriched cards from all existing campaign rows, namespaced by each row's channel
  for (const row of existingRows) {
    const rowChannel = normalizeCampaignChannel(row.channel, "meta");
    const rowAds = sanitizeAdsArray(safeJsonParse(row.adsJson, []));
    for (const ad of rowAds) {
      const adId = ad.adArchiveId?.trim();
      if (!adId || !hasAnyEnrichmentFields(ad)) continue;
      const namespacedKey = makeChannelArchiveKey(rowChannel, adId);
      enrichmentMap.set(
        namespacedKey,
        mergeArchivedEnrichment(enrichmentMap.get(namespacedKey), {
          euTotalReach: ad.euTotalReach,
          euTargetSummary: ad.euTargetSummary,
          euDemographics: ad.euDemographics,
          displayFormat: ad.displayFormat,
          imageUrls: ad.imageUrls,
          videoPreviewUrl: ad.videoPreviewUrl,
          landingUrl: ad.landingUrl,
        })
      );
    }
  }

  // 4. Persist updated archive back to collector_cache so clearing adTopicFilter later rehydrates fully
  if (enrichmentMap.size > 0) {
    const serialized: Record<string, ArchivedAdEnrichment> = {};
    for (const [key, entry] of enrichmentMap.entries()) {
      serialized[key] = entry;
    }
    await db
      .insert(collectorCache)
      .values({
        cacheKey: archiveKey,
        capability: "paid_ads_enrichment_archive",
        provider: "campaigns_service",
        domain: brandDomain || "facebook.com",
        payloadJson: JSON.stringify(serialized),
        fetchedAt: now,
        expiresAt: "2099-12-31T23:59:59.000Z",
      })
      .onConflictDoUpdate({
        target: collectorCache.cacheKey,
        set: {
          payloadJson: JSON.stringify(serialized),
          fetchedAt: now,
          expiresAt: "2099-12-31T23:59:59.000Z",
        },
      });
  }

  return enrichmentMap;
}

function rehydrateAdsWithEnrichment(
  ads: CampaignAdCard[],
  enrichmentMap: Map<string, ArchivedAdEnrichment>,
  channel: CampaignChannel
): CampaignAdCard[] {
  if (enrichmentMap.size === 0) return ads;
  return ads.map((ad) => {
    const adId = ad.adArchiveId?.trim();
    if (!adId) return ad;
    const saved = enrichmentMap.get(makeChannelArchiveKey(channel, adId));
    if (!saved) return ad;
    const nextReach =
      ad.euTotalReach !== undefined && ad.euTotalReach !== null
        ? ad.euTotalReach
        : hasValidNumericReach(saved.euTotalReach)
          ? saved.euTotalReach
          : undefined;
    return {
      ...ad,
      ...(nextReach !== undefined ? { euTotalReach: nextReach } : {}),
      ...(ad.euTargetSummary || saved.euTargetSummary
        ? { euTargetSummary: ad.euTargetSummary ?? saved.euTargetSummary ?? undefined }
        : {}),
      ...(ad.euDemographics || saved.euDemographics
        ? { euDemographics: ad.euDemographics ?? saved.euDemographics ?? undefined }
        : {}),
      displayFormat: ad.displayFormat ?? saved.displayFormat ?? undefined,
      imageUrls:
        ad.imageUrls && ad.imageUrls.length > 0
          ? ad.imageUrls
          : saved.imageUrls && saved.imageUrls.length > 0
            ? saved.imageUrls
            : undefined,
      videoPreviewUrl: ad.videoPreviewUrl ?? saved.videoPreviewUrl ?? undefined,
      landingUrl: ad.landingUrl ?? saved.landingUrl ?? undefined,
    };
  });
}

function mergeDuplicateRowsIntoSurvivor(
  survivor: typeof campaigns.$inferSelect,
  duplicates: Array<typeof campaigns.$inferSelect>,
  now: string,
  db: AppDb
): typeof campaigns.$inferSelect {
  if (duplicates.length === 0) return survivor;

  const locked = new Set(
    sanitizeLockedFields(safeJsonParse(survivor.lockedFieldsJson, []))
  );
  const isManualSurvivor = survivor.sourceType === "manual";

  let mergedAds = sanitizeAdsArray(safeJsonParse(survivor.adsJson, []));
  let nextLandingUrl = survivor.landingUrl;
  let nextStartDate = survivor.startDate;
  let fallbackEstimatedReach = survivor.estimatedReach;

  for (const dup of duplicates) {
    const dupAds = sanitizeAdsArray(safeJsonParse(dup.adsJson, []));
    mergedAds = mergeAdCards(mergedAds, dupAds);

    if (!fallbackEstimatedReach && dup.estimatedReach) {
      fallbackEstimatedReach = dup.estimatedReach;
    }
    if (
      !locked.has("landingUrl") &&
      !(isManualSurvivor && survivor.landingUrl) &&
      (!nextLandingUrl || isAdTrackerOrRedirectUrl(nextLandingUrl)) &&
      dup.landingUrl &&
      !isAdTrackerOrRedirectUrl(dup.landingUrl)
    ) {
      nextLandingUrl = dup.landingUrl;
    }
    if (
      !locked.has("startDate") &&
      !(isManualSurvivor && survivor.startDate) &&
      dup.startDate &&
      (!nextStartDate || dup.startDate < nextStartDate)
    ) {
      nextStartDate = dup.startDate;
    }
  }

  // Strictly respect locked fields (including locked null values!) and recompute unlocked aggregate reach
  const recomputedReach = computeAggregateEstimatedReach(mergedAds);
  const nextEstimatedReach = locked.has("estimatedReach")
    ? survivor.estimatedReach
    : isManualSurvivor && survivor.estimatedReach
      ? survivor.estimatedReach
      : recomputedReach ?? fallbackEstimatedReach;

  const nextLandingFinal = locked.has("landingUrl")
    ? survivor.landingUrl
    : nextLandingUrl;
  const nextStartFinal = locked.has("startDate")
    ? survivor.startDate
    : nextStartDate;
  const dupIds = duplicates.map((d) => d.id);

  db.transaction((tx) => {
    // Preserve all offer links from duplicate rows onto the survivor before deletion
    const dupLinks = tx
      .select({ offerId: offerCampaigns.offerId })
      .from(offerCampaigns)
      .where(inArray(offerCampaigns.campaignId, dupIds))
      .all();

    for (const link of dupLinks) {
      tx.insert(offerCampaigns)
        .values({ offerId: link.offerId, campaignId: survivor.id })
        .onConflictDoNothing()
        .run();
    }

    tx.update(campaigns)
      .set({
        adsJson: JSON.stringify(mergedAds),
        estimatedReach: nextEstimatedReach,
        landingUrl: nextLandingFinal,
        startDate: nextStartFinal,
        updatedAt: now,
      })
      .where(eq(campaigns.id, survivor.id))
      .run();

    tx.delete(campaigns).where(inArray(campaigns.id, dupIds)).run();
  });

  return {
    ...survivor,
    adsJson: JSON.stringify(mergedAds),
    estimatedReach: nextEstimatedReach,
    landingUrl: nextLandingFinal,
    startDate: nextStartFinal,
    updatedAt: now,
  };
}

/**
 * Groups the brand's latest saved Treg Meta Ads observation into Campaign Folders
 * using deterministic rule-first clustering, applying the brand's optional `adTopicFilter`,
 * collapsing duplicate pure auto-grouped folders, preserving enriched reach across filter toggles,
 * and strictly preserving manual/human-edited campaign folders, locked fields, and existing offer links.
 */
export async function groupImportedAdsIntoCampaigns(
  projectId: string,
  brandId: string,
  db: AppDb = getDb(),
  options?: CampaignMutationOptions & { channel?: CampaignChannel }
): Promise<GroupAdsResult | null> {
  const brandRows = await db
    .select({
      id: projectBrands.id,
      domain: projectBrands.domain,
      overridesJson: projectBrands.overridesJson,
    })
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  if (!brandRows[0]) {
    return null;
  }

  const projRows = await db
    .select({ country: projects.country })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const projectCountry = normalizeCountryCode(projRows[0]?.country, "FR");

  const brandOverrides = safeJsonParse<BrandOverrides>(
    brandRows[0].overridesJson,
    {}
  );
  const topicFilter = brandOverrides.adTopicFilter ?? null;
  const filterIsActive = hasActiveAdTopicFilter(topicFilter);

  const now = new Date().toISOString();
  let mergedDuplicatesCount = 0;

  const adObsRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.brandId, brandId),
        eq(observations.capability, "paid_ads"),
        eq(observations.status, "ok")
      )
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(20);

  let latestSnapshot: PaidAdsValue | null = null;
  let snapshotChannel: CampaignChannel = options?.channel || "meta";
  for (const row of adObsRows) {
    const val = safeJsonParse<Partial<PaidAdsValue>>(row.typedValueJson, {});
    if (val.mode !== "advertiser_snapshot") continue;
    const obsChannel = inferChannelFromObservation(row, val);
    if (options?.channel && obsChannel !== options.channel) continue;
    latestSnapshot = val as PaidAdsValue;
    snapshotChannel = obsChannel;
    break;
  }

  // Step 1: Collapse pre-existing duplicate PURE auto-grouped folders scoped strictly
  // to the selected `snapshotChannel` so grouping one provider never deletes another's campaigns.
  // Never mutates or converts manual, hybrid, or human-locked folders.
  const initialRows = (
    await db
      .select()
      .from(campaigns)
      .where(eq(campaigns.brandId, brandId))
  ).filter(
    (row) => normalizeCampaignChannel(row.channel, "meta") === snapshotChannel
  );

  if (initialRows.length > 1) {
    const offerLinkRows = await db
      .select({ campaignId: offerCampaigns.campaignId })
      .from(offerCampaigns)
      .where(
        inArray(
          offerCampaigns.campaignId,
          initialRows.map((r) => r.id)
        )
      );
    const linkCountByCampaign = new Map<string, number>();
    for (const row of offerLinkRows) {
      linkCountByCampaign.set(
        row.campaignId,
        (linkCountByCampaign.get(row.campaignId) || 0) + 1
      );
    }

    const byNormName = new Map<string, Array<typeof campaigns.$inferSelect>>();
    for (const row of initialRows) {
      const rowChannel = normalizeCampaignChannel(row.channel, "meta");
      const key = `${rowChannel}:${normalizeBucketTitleKey(row.name)}`;
      const list = byNormName.get(key) || [];
      list.push(row);
      byNormName.set(key, list);
    }

    for (const groupRows of byNormName.values()) {
      const pureAutoRows = groupRows.filter(isPureAutoGroupedRow);
      if (pureAutoRows.length <= 1) continue;

      pureAutoRows.sort((a, b) => {
        const linkDiff =
          (linkCountByCampaign.get(b.id) || 0) -
          (linkCountByCampaign.get(a.id) || 0);
        if (linkDiff !== 0) return linkDiff;
        const aAds = sanitizeAdsArray(safeJsonParse(a.adsJson, []));
        const bAds = sanitizeAdsArray(safeJsonParse(b.adsJson, []));
        const reachDiff =
          countReachEnrichedAds(bAds) - countReachEnrichedAds(aAds);
        if (reachDiff !== 0) return reachDiff;
        if (bAds.length !== aAds.length) return bAds.length - aAds.length;
        return a.createdAt.localeCompare(b.createdAt);
      });

      const survivor = pureAutoRows[0];
      const duplicatesToMerge = pureAutoRows.slice(1);
      if (duplicatesToMerge.length > 0) {
        mergeDuplicateRowsIntoSurvivor(survivor, duplicatesToMerge, now, db);
        mergedDuplicatesCount += duplicatesToMerge.length;
      }
    }
  }

  const snapshotCountry = normalizeCountryCode(
    latestSnapshot?.country,
    projectCountry
  );
  const snapshotSourceType = sourceTypeForAdChannel(snapshotChannel);

  const rawSampleAds = sanitizeAdsArray(latestSnapshot?.sampleAds || []);
  if (rawSampleAds.length === 0) {
    const current = (await listBrandCampaigns(projectId, brandId, db)) || [];
    return {
      createdCount: 0,
      updatedCount: 0,
      totalAdsGrouped: 0,
      filteredOutCount: 0,
      mergedDuplicatesCount,
      hadImportedAds: false,
      campaigns: current,
    };
  }

  // Snapshot all enriched ad cards by (channel, adArchiveId) BEFORE any topic filtering/pruning
  // so clearing adTopicFilter later (or partitioning legacy buckets) always rehydrates enrichment
  // without leaking enrichment across channels.
  const rowsBeforeFilter = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.brandId, brandId));
  const enrichmentMap = await loadAndPersistBrandEnrichmentMap(
    brandId,
    brandRows[0].domain,
    rowsBeforeFilter,
    rawSampleAds,
    snapshotChannel,
    now,
    db
  );
  const rehydratedSampleAds = rehydrateAdsWithEnrichment(
    rawSampleAds,
    enrichmentMap,
    snapshotChannel
  );

  const { matched: filteredAds, filteredOutCount } = filterAdsByTopicFilter(
    rehydratedSampleAds,
    topicFilter
  );

  // Pass 1: If a brand topic filter is active, hide newly excluded ads from pure auto-grouped folders
  // STRICTLY within `snapshotChannel` so grouping one channel never deletes or empties another channel's campaigns.
  // Protect manual, hybrid, human-locked, offer-linked, AND enriched rows from destructive deletion,
  // and keep unlocked aggregate estimatedReach consistent with visible enriched cards.
  if (filterIsActive) {
    const channelRowsBeforeFilter = rowsBeforeFilter.filter(
      (row) => normalizeCampaignChannel(row.channel, "meta") === snapshotChannel
    );
    const preFilterLinkRows =
      channelRowsBeforeFilter.length > 0
        ? await db
            .select({ campaignId: offerCampaigns.campaignId })
            .from(offerCampaigns)
            .where(
              inArray(
                offerCampaigns.campaignId,
                channelRowsBeforeFilter.map((r) => r.id)
              )
            )
        : [];
    const linkedIds = new Set(preFilterLinkRows.map((l) => l.campaignId));

    for (const row of channelRowsBeforeFilter) {
      if (!isPureAutoGroupedRow(row)) continue;
      const rowAds = sanitizeAdsArray(safeJsonParse(row.adsJson, []));
      if (rowAds.length === 0) continue;
      const { matched: keptAds } = filterAdsByTopicFilter(rowAds, topicFilter);
      if (keptAds.length === rowAds.length) continue;

      const hasEnrichedCards = countReachEnrichedAds(rowAds) > 0;
      if (keptAds.length === 0 && !linkedIds.has(row.id) && !hasEnrichedCards) {
        await db.delete(campaigns).where(eq(campaigns.id, row.id));
      } else {
        const nextEstimatedReach = computeAggregateEstimatedReach(keptAds);
        await db
          .update(campaigns)
          .set({
            adsJson: JSON.stringify(keptAds),
            estimatedReach: nextEstimatedReach,
            updatedAt: now,
          })
          .where(eq(campaigns.id, row.id));
      }
    }
  }

  const drafts = clusterAdsIntoCampaignDrafts(filteredAds);
  const existingRows = (
    await db.select().from(campaigns).where(eq(campaigns.brandId, brandId))
  ).filter(
    (row) =>
      normalizeCampaignChannel(row.channel, "meta") === snapshotChannel
  );

  // Track ownership of each adArchiveId across drafts so legacy multi-theme folders partition cleanly
  const adIdToDraftNormName = new Map<string, string>();
  for (const draft of drafts) {
    const normName = normalizeBucketTitleKey(draft.name);
    for (const ad of draft.ads) {
      const adId = ad.adArchiveId?.trim();
      if (adId && !adIdToDraftNormName.has(adId)) {
        adIdToDraftNormName.set(adId, normName);
      }
    }
  }

  const existingByNormName = new Map<string, Array<typeof campaigns.$inferSelect>>();
  for (const row of existingRows) {
    const key = normalizeBucketTitleKey(row.name);
    const list = existingByNormName.get(key) || [];
    list.push(row);
    existingByNormName.set(key, list);
  }

  const assignedRowIds = new Set<string>();
  let createdCount = 0;
  let updatedCount = 0;

  for (const draft of drafts) {
    const normDraftName = normalizeBucketTitleKey(draft.name);
    const draftAdIds = new Set(
      draft.ads.map((a) => a.adArchiveId).filter((x): x is string => Boolean(x))
    );

    // Match by normalized name first (skipping already-assigned rows and pure manual folders with no ad overlap)
    const nameCandidates = (existingByNormName.get(normDraftName) || []).filter(
      (row) => {
        if (assignedRowIds.has(row.id)) return false;
        if (row.sourceType === "manual") {
          if (draftAdIds.size === 0) return false;
          const rowAds = sanitizeAdsArray(safeJsonParse(row.adsJson, []));
          return rowAds.some((a) => a.adArchiveId && draftAdIds.has(a.adArchiveId));
        }
        return true;
      }
    );
    nameCandidates.sort((a, b) => {
      // Prefer non-manual hybrid/human-edited auto rows over pure auto rows, then oldest
      const protDiff =
        Number(!isPureAutoGroupedRow(b)) - Number(!isPureAutoGroupedRow(a));
      if (protDiff !== 0) return protDiff;
      return a.createdAt.localeCompare(b.createdAt);
    });
    let match = nameCandidates[0];

    // Fall back to unassigned rows sharing an adArchiveId (partitioning legacy mixed folders cleanly)
    if (!match && draftAdIds.size > 0) {
      const overlapping = existingRows
        .filter((row) => !assignedRowIds.has(row.id))
        .map((row) => {
          const rowAds = sanitizeAdsArray(safeJsonParse(row.adsJson, []));
          const overlapCount = rowAds.filter(
            (a) => a.adArchiveId && draftAdIds.has(a.adArchiveId)
          ).length;
          return { row, overlapCount };
        })
        .filter((entry) => entry.overlapCount > 0);

      overlapping.sort((a, b) => {
        const protDiff =
          Number(!isPureAutoGroupedRow(b.row)) - Number(!isPureAutoGroupedRow(a.row));
        if (protDiff !== 0) return protDiff;
        if (b.overlapCount !== a.overlapCount) return b.overlapCount - a.overlapCount;
        return a.row.createdAt.localeCompare(b.row.createdAt);
      });
      match = overlapping[0]?.row;
    }

    if (match) {
      assignedRowIds.add(match.id);

      // Absorb other unassigned PURE auto-grouped rows whose ads are completely subsumed by this draft
      // (restricted strictly to pure auto-grouped survivors so manual/protected rows are never destructively mutated).
      if (draftAdIds.size > 0 && isPureAutoGroupedRow(match)) {
        const subsumedDuplicates = existingRows.filter((row) => {
          if (row.id === match!.id || assignedRowIds.has(row.id)) return false;
          if (!isPureAutoGroupedRow(row)) return false;
          const rowAds = sanitizeAdsArray(safeJsonParse(row.adsJson, []));
          const rowAdIds = rowAds
            .map((a) => a.adArchiveId)
            .filter((x): x is string => Boolean(x));
          return (
            rowAdIds.length > 0 &&
            rowAdIds.every((id) => draftAdIds.has(id))
          );
        });

        if (subsumedDuplicates.length > 0) {
          match = mergeDuplicateRowsIntoSurvivor(
            match,
            subsumedDuplicates,
            now,
            db
          );
          mergedDuplicatesCount += subsumedDuplicates.length;
          const deletedSet = new Set(subsumedDuplicates.map((d) => d.id));
          for (const d of subsumedDuplicates) {
            assignedRowIds.add(d.id);
          }
          for (let i = existingRows.length - 1; i >= 0; i--) {
            if (deletedSet.has(existingRows[i].id)) {
              existingRows.splice(i, 1);
            } else if (existingRows[i].id === match.id) {
              existingRows[i] = match;
            }
          }
          for (const [k, arr] of existingByNormName.entries()) {
            const nextArr = arr
              .filter((r) => !deletedSet.has(r.id))
              .map((r) => (r.id === match!.id ? match! : r));
            if (nextArr.length === 0) existingByNormName.delete(k);
            else existingByNormName.set(k, nextArr);
          }
        }
      }

      const locked = new Set(
        sanitizeLockedFields(safeJsonParse(match.lockedFieldsJson, []))
      );
      const isPureAuto = isPureAutoGroupedRow(match);
      const isProtected = !isPureAuto;

      let existingAds = sanitizeAdsArray(safeJsonParse(match.adsJson, []));
      if (isPureAuto) {
        // Partition out cards that now belong to a different draft (e.g., splitting a legacy "Meta" folder)
        existingAds = existingAds.filter((ad) => {
          const adId = ad.adArchiveId?.trim();
          if (!adId) return true;
          const ownerDraft = adIdToDraftNormName.get(adId);
          return !ownerDraft || ownerDraft === normDraftName;
        });
        if (filterIsActive) {
          existingAds = filterAdsByTopicFilter(existingAds, topicFilter).matched;
        }
      }

      const rehydratedDraftAds = rehydrateAdsWithEnrichment(
        draft.ads,
        enrichmentMap,
        snapshotChannel
      );
      let finalMergedAds = mergeAdCards(existingAds, rehydratedDraftAds);
      if (finalMergedAds.length > 0 && shouldAutoCacheMedia(options)) {
        const cacheResult = await cacheCampaignAdsMedia(
          { channel: snapshotChannel, ads: finalMergedAds },
          { db, ...(options?.mediaCache || {}) }
        );
        finalMergedAds = cacheResult.ads;
      }
      const mergedAds = finalMergedAds;

      const nextName =
        locked.has("name") || match.sourceType === "manual"
          ? match.name
          : draft.name;
      const nextObjective =
        locked.has("objective") || (isProtected && Boolean(match.objective.trim()))
          ? match.objective
          : draft.objective;
      const nextTargetAudience =
        locked.has("targetAudience") ||
        (isProtected && Boolean(match.targetAudience.trim()))
          ? match.targetAudience
          : draft.targetAudience || match.targetAudience;
      const nextKeyMessage =
        locked.has("keyMessage") ||
        (isProtected && Boolean(match.keyMessage.trim()))
          ? match.keyMessage
          : draft.keyMessage || match.keyMessage;
      const nextCtaText =
        locked.has("ctaText") || (isProtected && Boolean(match.ctaText.trim()))
          ? match.ctaText
          : draft.ctaText || match.ctaText;
      const nextLandingUrl =
        locked.has("landingUrl") || (isProtected && Boolean(match.landingUrl))
          ? match.landingUrl
          : draft.landingUrl ??
            (match.landingUrl && !isAdTrackerOrRedirectUrl(match.landingUrl)
              ? match.landingUrl
              : null);
      const nextStartDate =
        locked.has("startDate") || (isProtected && Boolean(match.startDate))
          ? match.startDate
          : draft.startDate ?? match.startDate;

      const recomputedReach = computeAggregateEstimatedReach(mergedAds);
      const nextEstimatedReach = locked.has("estimatedReach")
        ? match.estimatedReach
        : isProtected && Boolean(match.estimatedReach)
          ? match.estimatedReach
          : isPureAuto
            ? recomputedReach
            : recomputedReach ?? match.estimatedReach;

      const updatedRow: typeof campaigns.$inferSelect = {
        ...match,
        name: nextName,
        objective: nextObjective,
        targetAudience: nextTargetAudience,
        keyMessage: nextKeyMessage,
        ctaText: nextCtaText,
        landingUrl: nextLandingUrl,
        startDate: nextStartDate,
        estimatedReach: nextEstimatedReach,
        sourceType: match.sourceType === "manual" ? "hybrid" : match.sourceType,
        adsJson: JSON.stringify(mergedAds),
        updatedAt: now,
      };

      await db
        .update(campaigns)
        .set({
          name: updatedRow.name,
          objective: updatedRow.objective,
          targetAudience: updatedRow.targetAudience,
          keyMessage: updatedRow.keyMessage,
          ctaText: updatedRow.ctaText,
          landingUrl: updatedRow.landingUrl,
          startDate: updatedRow.startDate,
          estimatedReach: updatedRow.estimatedReach,
          sourceType: updatedRow.sourceType,
          adsJson: updatedRow.adsJson,
          updatedAt: updatedRow.updatedAt,
        })
        .where(eq(campaigns.id, match.id));

      // Keep in-memory lookup maps updated
      const oldKey = normalizeBucketTitleKey(match.name);
      const newKey = normalizeBucketTitleKey(updatedRow.name);
      if (oldKey !== newKey) {
        const oldArr = (existingByNormName.get(oldKey) || []).filter(
          (r) => r.id !== match!.id
        );
        if (oldArr.length === 0) existingByNormName.delete(oldKey);
        else existingByNormName.set(oldKey, oldArr);
        const newArr = existingByNormName.get(newKey) || [];
        newArr.push(updatedRow);
        existingByNormName.set(newKey, newArr);
      } else {
        existingByNormName.set(
          newKey,
          (existingByNormName.get(newKey) || []).map((r) =>
            r.id === match!.id ? updatedRow : r
          )
        );
      }
      const idx = existingRows.findIndex((r) => r.id === match!.id);
      if (idx >= 0) existingRows[idx] = updatedRow;

      updatedCount++;
    } else {
      const id = crypto.randomUUID();
      let rehydratedDraftAds = rehydrateAdsWithEnrichment(
        draft.ads,
        enrichmentMap,
        snapshotChannel
      );
      if (rehydratedDraftAds.length > 0 && shouldAutoCacheMedia(options)) {
        const cacheResult = await cacheCampaignAdsMedia(
          { channel: snapshotChannel, ads: rehydratedDraftAds },
          { db, ...(options?.mediaCache || {}) }
        );
        rehydratedDraftAds = cacheResult.ads;
      }
      const computedReach = computeAggregateEstimatedReach(rehydratedDraftAds);
      const combinedText = [
        draft.name,
        draft.objective,
        draft.keyMessage,
        draft.targetAudience,
        ...rehydratedDraftAds.map((a) => `${a.headline || ""} ${a.body || ""}`),
      ].join(" ");
      const insertedRow: typeof campaigns.$inferSelect = {
        id,
        brandId,
        name: draft.name,
        status: "active",
        objective: draft.objective,
        targetAudience: draft.targetAudience,
        keyMessage: draft.keyMessage,
        ctaText: draft.ctaText,
        landingUrl: draft.landingUrl,
        startDate: draft.startDate,
        endDate: null,
        estimatedReach: computedReach,
        sourceType: snapshotSourceType,
        channel: snapshotChannel,
        country: snapshotCountry,
        format: inferCampaignFormatFromAds(rehydratedDraftAds, snapshotChannel),
        theme: inferCampaignThemeFromText(combinedText, snapshotChannel),
        targetSegment: inferTargetSegmentFromText(combinedText),
        provenance: "observed",
        confidenceScore: null,
        sourceCitationsJson: "[]",
        adsJson: JSON.stringify(rehydratedDraftAds),
        lockedFieldsJson: "[]",
        createdAt: now,
        updatedAt: now,
      };
      await db.insert(campaigns).values(insertedRow);
      assignedRowIds.add(insertedRow.id);
      existingRows.push(insertedRow);
      const list = existingByNormName.get(normDraftName) || [];
      list.push(insertedRow);
      existingByNormName.set(normDraftName, list);
      createdCount++;
    }
  }

  const finalCampaigns = (await listBrandCampaigns(projectId, brandId, db)) || [];
  return {
    createdCount,
    updatedCount,
    totalAdsGrouped: filteredAds.length,
    filteredOutCount,
    mergedDuplicatesCount,
    hadImportedAds: true,
    campaigns: finalCampaigns,
  };
}

/* =========================================================================
 * F1A Cross-Bank Campaigns Query (GET /api/projects/[id]/campaigns)
 * ========================================================================= */

export interface CrossBankCampaignFilters {
  brandId?: string | string[] | null;
  channel?: string | string[] | null;
  theme?: string | string[] | null;
  targetSegment?: string | string[] | null;
  format?: string | string[] | null;
  country?: string | null;
  status?: string | null;
  minDaysLive?: number | null;
  sortBy?: CampaignSortKey | null;
}

export interface CrossBankCampaignMediaRef {
  assetId: string;
  localUrl: string;
  sourceUrl: string;
  mediaKind: "image" | "thumbnail" | "video";
}

export interface CrossBankCampaignItem extends AnalyzedCampaign {
  brandId: string;
  brandName: string;
  brandDomain: string;
  cachedMedia: CrossBankCampaignMediaRef[];
}

export interface CrossBankCampaignsResult {
  projectId: string;
  totalCount: number;
  filters: {
    brandIds: string[];
    channels: CampaignChannel[];
    themes: CampaignTheme[];
    targetSegments: CampaignTargetSegment[];
    formats: CampaignFormat[];
    country: string | null;
    status: string | null;
    minDaysLive: number | null;
    sortBy: CampaignSortKey;
  };
  portfolioSummary: CampaignPortfolioSummary;
  campaigns: CrossBankCampaignItem[];
}

function parseListFilter(raw: string | string[] | null | undefined): string[] {
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(",");
  return [
    ...new Set(
      arr
        .map((v) => String(v || "").trim())
        .filter(Boolean)
    ),
  ];
}

export async function queryProjectCampaigns(
  projectId: string,
  filters: CrossBankCampaignFilters = {},
  options: { db?: AppDb; now?: Date } = {}
): Promise<CrossBankCampaignsResult | null> {
  const db = options.db || getDb();
  const projRows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (projRows.length === 0) return null;

  const brandRows = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.projectId, projectId))
    .orderBy(asc(projectBrands.position), asc(projectBrands.name));

  const brandById = new Map(brandRows.map((b) => [b.id, b]));
  const requestedBrandIds = parseListFilter(filters.brandId);
  const effectiveBrands =
    requestedBrandIds.length > 0
      ? brandRows.filter((b) => requestedBrandIds.includes(b.id))
      : brandRows;
  const effectiveBrandIds = effectiveBrands.map((b) => b.id);

  const requestedChannels = parseListFilter(filters.channel).filter((c) =>
    (CAMPAIGN_CHANNELS as readonly string[]).includes(c.toLowerCase())
  ) as CampaignChannel[];
  const requestedThemes = parseListFilter(filters.theme).filter((t) =>
    (CAMPAIGN_THEMES as readonly string[]).includes(t.toLowerCase())
  ) as CampaignTheme[];
  const requestedSegments = parseListFilter(filters.targetSegment).filter((s) =>
    (CAMPAIGN_TARGET_SEGMENTS as readonly string[]).includes(s.toLowerCase())
  ) as CampaignTargetSegment[];
  const requestedFormats = parseListFilter(filters.format).filter((f) =>
    (CAMPAIGN_FORMATS as readonly string[]).includes(f.toLowerCase())
  ) as CampaignFormat[];
  const requestedCountry = filters.country
    ? normalizeCountryCode(filters.country, "")
    : null;
  const requestedStatus =
    filters.status &&
    ["active", "draft", "paused", "ended"].includes(filters.status.toLowerCase())
      ? filters.status.toLowerCase()
      : null;
  const minDaysLive =
    typeof filters.minDaysLive === "number" &&
    Number.isFinite(filters.minDaysLive) &&
    filters.minDaysLive >= 0
      ? Math.floor(filters.minDaysLive)
      : null;
  const sortBy: CampaignSortKey =
    filters.sortBy === "variants" ||
    filters.sortBy === "longevity" ||
    filters.sortBy === "eu_reach" ||
    filters.sortBy === "recent"
      ? filters.sortBy
      : "recent";

  const rawRows =
    effectiveBrandIds.length > 0
      ? await db
          .select()
          .from(campaigns)
          .where(inArray(campaigns.brandId, effectiveBrandIds))
          .orderBy(desc(campaigns.updatedAt))
      : [];

  const hydrated = await hydrateCampaignsWithOffers(rawRows, db);

  const filteredRecords = hydrated.filter((c) => {
    if (requestedChannels.length > 0 && !requestedChannels.includes(c.channel)) {
      return false;
    }
    if (requestedThemes.length > 0 && !requestedThemes.includes(c.theme)) {
      return false;
    }
    if (
      requestedSegments.length > 0 &&
      !requestedSegments.includes(c.targetSegment)
    ) {
      return false;
    }
    if (requestedFormats.length > 0 && !requestedFormats.includes(c.format)) {
      return false;
    }
    if (requestedCountry && c.country.toUpperCase() !== requestedCountry) {
      return false;
    }
    if (requestedStatus && c.status !== requestedStatus) {
      return false;
    }
    return true;
  });

  const now = options.now ?? new Date();
  let analyzed = filteredRecords.map((c) => analyzeCampaign(c, { now }));

  if (minDaysLive !== null) {
    analyzed = analyzed.filter(
      (a) => a.longevity.daysLive !== null && a.longevity.daysLive >= minDaysLive
    );
  }

  const sorted = sortAnalyzedCampaigns(analyzed, sortBy);
  const portfolioSummary = summarizeCampaignPortfolio(sorted);

  const items: CrossBankCampaignItem[] = sorted.map((item) => {
    const brand = brandById.get(item.campaign.brandId);
    const cachedMedia: CrossBankCampaignMediaRef[] = [];
    const seenAssets = new Set<string>();

    for (const ad of item.campaign.ads) {
      if (ad.cachedImageAssetIds && ad.cachedImageUrls) {
        for (let i = 0; i < ad.cachedImageAssetIds.length; i++) {
          const assetId = ad.cachedImageAssetIds[i];
          const localUrl = ad.cachedImageUrls[i];
          const sourceUrl = ad.imageUrls?.[i] || "";
          if (assetId && localUrl && !seenAssets.has(assetId)) {
            seenAssets.add(assetId);
            cachedMedia.push({
              assetId,
              localUrl,
              sourceUrl,
              mediaKind: "image",
            });
          }
        }
      }
      if (
        ad.cachedThumbnailAssetId &&
        ad.cachedThumbnailUrl &&
        !seenAssets.has(ad.cachedThumbnailAssetId)
      ) {
        seenAssets.add(ad.cachedThumbnailAssetId);
        cachedMedia.push({
          assetId: ad.cachedThumbnailAssetId,
          localUrl: ad.cachedThumbnailUrl,
          sourceUrl: ad.videoPreviewUrl || "",
          mediaKind: "thumbnail",
        });
      }
      if (
        ad.cachedVideoAssetId &&
        ad.cachedVideoUrl &&
        !seenAssets.has(ad.cachedVideoAssetId)
      ) {
        seenAssets.add(ad.cachedVideoAssetId);
        cachedMedia.push({
          assetId: ad.cachedVideoAssetId,
          localUrl: ad.cachedVideoUrl,
          sourceUrl: ad.videoHdUrl || ad.videoSdUrl || ad.videoUrl || "",
          mediaKind: "video",
        });
      }
    }

    return {
      ...item,
      brandId: item.campaign.brandId,
      brandName: brand?.name || "",
      brandDomain: brand?.domain || "",
      cachedMedia,
    };
  });

  return {
    projectId,
    totalCount: items.length,
    filters: {
      brandIds: requestedBrandIds,
      channels: requestedChannels,
      themes: requestedThemes,
      targetSegments: requestedSegments,
      formats: requestedFormats,
      country: requestedCountry || null,
      status: requestedStatus,
      minDaysLive,
      sortBy,
    },
    portfolioSummary,
    campaigns: items,
  };
}

/* =========================================================================
 * F1A Off-Platform Brand Activations Discovery Ingestion
 * (POST /api/projects/[id]/brands/[brandId]/campaigns/discover-activations)
 * ========================================================================= */

export class CampaignActivationError extends Error {
  public readonly code:
    | "INVALID_CHANNEL"
    | "INVALID_CONFIDENCE"
    | "MISSING_CITATION"
    | "INVALID_URL"
    | "INVALID_INPUT"
    | "HUMAN_LOCKED"
    | "NOT_FOUND";
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: CampaignActivationError["code"],
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "CampaignActivationError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface BrandActivationDraftInput {
  campaignId?: string;
  name: string;
  channel: ActivationChannel | string;
  country?: string;
  format?: CampaignFormat;
  theme?: CampaignTheme;
  targetSegment?: CampaignTargetSegment;
  objective?: string;
  targetAudience?: string;
  keyMessage?: string;
  ctaText?: string;
  landingUrl?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  estimatedReach?: string | null;
  confidenceScore: number;
  sourceCitations: LibraryCitation[];
  imageUrls?: string[];
  videoPreviewUrl?: string | null;
  videoUrl?: string | null;
  ads?: CampaignAdCard[];
}

export interface BrandActivationIngestResult {
  created: CampaignRecord[];
  updated: CampaignRecord[];
  skippedLocked: Array<{
    name: string;
    existingCampaignId: string;
    code: "HUMAN_LOCKED";
    reason: string;
  }>;
}

function isCampaignHumanProtected(row: typeof campaigns.$inferSelect): {
  protected: boolean;
  reason: string;
} {
  if (row.status !== "draft") {
    return {
      protected: true,
      reason: `Campaign "${row.name}" has status "${row.status}" (only unlocked draft campaigns can be updated by activation discovery).`,
    };
  }
  if (row.sourceType === "manual") {
    return {
      protected: true,
      reason: `Campaign "${row.name}" is human-created (manual) and cannot be overwritten by inferred brand activation drafts.`,
    };
  }
  const locked = sanitizeLockedFields(safeJsonParse(row.lockedFieldsJson, []));
  if (locked.length > 0) {
    return {
      protected: true,
      reason: `Campaign "${row.name}" has human-locked field(s): ${locked.join(", ")}.`,
    };
  }
  return { protected: false, reason: "" };
}

export async function ingestBrandActivations(
  projectId: string,
  brandId: string,
  activations: BrandActivationDraftInput[],
  options: CampaignMutationOptions & { db?: AppDb } = {}
): Promise<BrandActivationIngestResult | null> {
  const db = options.db || getDb();
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }

  if (!Array.isArray(activations) || activations.length === 0) {
    throw new CampaignActivationError(
      "INVALID_INPUT",
      "At least one brand activation draft is required.",
      400
    );
  }

  const projRows = await db
    .select({ country: projects.country })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const projectCountry = normalizeCountryCode(projRows[0]?.country, "FR");

  // Validate EVERY item upfront before mutating DB
  const validatedItems = activations.map((item, idx) => {
    const name = String(item.name || "").trim().slice(0, 160);
    if (!name) {
      throw new CampaignActivationError(
        "INVALID_INPUT",
        `Activation #${idx + 1} is missing a campaign name.`,
        400
      );
    }

    const channelRaw = String(item.channel || "").trim().toLowerCase();
    if (!isActivationChannel(channelRaw)) {
      throw new CampaignActivationError(
        "INVALID_CHANNEL",
        `Activation #${idx + 1} ("${name}") has invalid channel "${item.channel}". Allowed off-platform activation channels: ${ACTIVATION_CHANNELS.join(", ")}.`,
        400
      );
    }
    const channel: ActivationChannel = channelRaw;

    if (
      typeof item.confidenceScore !== "number" ||
      !Number.isFinite(item.confidenceScore) ||
      !Number.isInteger(item.confidenceScore) ||
      item.confidenceScore < 0 ||
      item.confidenceScore > 100
    ) {
      throw new CampaignActivationError(
        "INVALID_CONFIDENCE",
        `Activation #${idx + 1} ("${name}") must include an integer confidenceScore between 0 and 100.`,
        400
      );
    }

    let citations: LibraryCitation[];
    try {
      citations = validateLibraryCitations(item.sourceCitations, {
        required: true,
      });
    } catch (err) {
      throw new CampaignActivationError(
        "MISSING_CITATION",
        err instanceof Error
          ? err.message
          : `Activation #${idx + 1} ("${name}") must include at least one valid citation.`,
        400
      );
    }

    let landingUrl: string | null = null;
    if (item.landingUrl !== undefined && item.landingUrl !== null && String(item.landingUrl).trim() !== "") {
      const safe = sanitizeHttpUrl(item.landingUrl);
      if (!safe) {
        throw new CampaignActivationError(
          "INVALID_URL",
          `Activation #${idx + 1} ("${name}") has an invalid landingUrl.`,
          400
        );
      }
      landingUrl = safe;
    } else if (citations[0]?.url) {
      landingUrl = citations[0].url;
    }

    let ads = sanitizeAdsArray(item.ads || []);
    if (
      ads.length === 0 &&
      ((Array.isArray(item.imageUrls) && item.imageUrls.length > 0) ||
        item.videoPreviewUrl ||
        item.videoUrl)
    ) {
      const safeImages = (item.imageUrls || [])
        .map((u) => sanitizeHttpUrl(u))
        .filter((u): u is string => Boolean(u));
      const safeThumb = sanitizeHttpUrl(item.videoPreviewUrl);
      const safeVideo = sanitizeHttpUrl(item.videoUrl);
      ads = [
        {
          adArchiveId: null,
          headline: name,
          body: String(item.keyMessage || "").trim().slice(0, 320) || null,
          ctaText: String(item.ctaText || "").trim().slice(0, 80) || null,
          platforms: [channel],
          startDate: item.startDate ? String(item.startDate).trim().slice(0, 40) : null,
          snapshotUrl: citations[0]?.url || null,
          displayFormat: defaultFormatForActivationChannel(channel).toUpperCase(),
          ...(safeImages.length > 0 ? { imageUrls: safeImages } : {}),
          ...(safeThumb ? { videoPreviewUrl: safeThumb } : {}),
          ...(safeVideo ? { videoUrl: safeVideo } : {}),
          ...(landingUrl ? { landingUrl } : {}),
        },
      ];
    }

    const combinedText = [
      name,
      item.objective || "",
      item.keyMessage || "",
      item.targetAudience || "",
    ].join(" ");

    return {
      campaignId: item.campaignId ? String(item.campaignId).trim() : undefined,
      name,
      channel,
      country: normalizeCountryCode(item.country, projectCountry),
      format: item.format
        ? normalizeCampaignFormat(
            item.format,
            defaultFormatForActivationChannel(channel)
          )
        : defaultFormatForActivationChannel(channel),
      theme: item.theme
        ? normalizeCampaignTheme(item.theme, "brand_sponsoring")
        : inferCampaignThemeFromText(combinedText, channel),
      targetSegment: item.targetSegment
        ? normalizeCampaignTargetSegment(item.targetSegment, "general_brand")
        : inferTargetSegmentFromText(combinedText),
      objective: String(item.objective || "").trim().slice(0, 160),
      targetAudience: String(item.targetAudience || "").trim().slice(0, 400),
      keyMessage: String(item.keyMessage || "").trim().slice(0, 600),
      ctaText: String(item.ctaText || "").trim().slice(0, 80),
      landingUrl,
      startDate: item.startDate ? String(item.startDate).trim().slice(0, 40) : null,
      endDate: item.endDate ? String(item.endDate).trim().slice(0, 40) : null,
      estimatedReach: item.estimatedReach
        ? String(item.estimatedReach).trim().slice(0, 80)
        : null,
      confidenceScore: item.confidenceScore,
      sourceCitations: citations,
      ads,
    };
  });

  const existingRows = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.brandId, brandId));

  const createdIds: string[] = [];
  const updatedIds: string[] = [];
  const skippedLocked: BrandActivationIngestResult["skippedLocked"] = [];
  const now = new Date().toISOString();

  for (const item of validatedItems) {
    let targetRow: typeof campaigns.$inferSelect | undefined;
    if (item.campaignId) {
      targetRow = existingRows.find((r) => r.id === item.campaignId);
      if (!targetRow) {
        throw new CampaignActivationError(
          "NOT_FOUND",
          `Target campaign "${item.campaignId}" not found for this brand.`,
          404
        );
      }
    } else {
      const normName = normalizeBucketTitleKey(item.name);
      targetRow = existingRows.find(
        (r) => normalizeBucketTitleKey(r.name) === normName
      );
    }

    if (targetRow) {
      const protection = isCampaignHumanProtected(targetRow);
      if (protection.protected) {
        skippedLocked.push({
          name: item.name,
          existingCampaignId: targetRow.id,
          code: "HUMAN_LOCKED",
          reason: protection.reason,
        });
        continue;
      }

      let nextAds = item.ads;
      if (nextAds.length > 0 && shouldAutoCacheMedia(options)) {
        const cacheRes = await cacheCampaignAdsMedia(
          { channel: item.channel, ads: nextAds },
          { db, ...(options.mediaCache || {}) }
        );
        nextAds = cacheRes.ads;
      }

      // Atomic SQLite guard: require status='draft' AND locked_fields_json='[]'
      const updatedRes = await db
        .update(campaigns)
        .set({
          name: item.name,
          channel: item.channel,
          country: item.country,
          format: item.format,
          theme: item.theme,
          targetSegment: item.targetSegment,
          objective: item.objective || targetRow.objective,
          targetAudience: item.targetAudience || targetRow.targetAudience,
          keyMessage: item.keyMessage || targetRow.keyMessage,
          ctaText: item.ctaText || targetRow.ctaText,
          landingUrl: item.landingUrl ?? targetRow.landingUrl,
          startDate: item.startDate ?? targetRow.startDate,
          endDate: item.endDate ?? targetRow.endDate,
          estimatedReach: item.estimatedReach ?? targetRow.estimatedReach,
          provenance: "inferred",
          confidenceScore: item.confidenceScore,
          sourceCitationsJson: JSON.stringify(item.sourceCitations),
          ...(nextAds.length > 0 ? { adsJson: JSON.stringify(nextAds) } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(campaigns.id, targetRow.id),
            eq(campaigns.brandId, brandId),
            eq(campaigns.status, "draft"),
            eq(campaigns.lockedFieldsJson, "[]")
          )
        )
        .returning({ id: campaigns.id });

      if (updatedRes.length === 0) {
        skippedLocked.push({
          name: item.name,
          existingCampaignId: targetRow.id,
          code: "HUMAN_LOCKED",
          reason: `Campaign "${targetRow.name}" became human-locked or non-draft concurrently.`,
        });
        continue;
      }
      updatedIds.push(targetRow.id);
      continue;
    }

    let finalAds = item.ads;
    if (finalAds.length > 0 && shouldAutoCacheMedia(options)) {
      const cacheRes = await cacheCampaignAdsMedia(
        { channel: item.channel, ads: finalAds },
        { db, ...(options.mediaCache || {}) }
      );
      finalAds = cacheRes.ads;
    }

    const id = crypto.randomUUID();
    const insertedRow: typeof campaigns.$inferSelect = {
      id,
      brandId,
      name: item.name,
      status: "draft",
      objective: item.objective,
      targetAudience: item.targetAudience,
      keyMessage: item.keyMessage,
      ctaText: item.ctaText,
      landingUrl: item.landingUrl,
      startDate: item.startDate,
      endDate: item.endDate,
      estimatedReach: item.estimatedReach,
      sourceType: "agent_activation",
      channel: item.channel,
      country: item.country,
      format: item.format,
      theme: item.theme,
      targetSegment: item.targetSegment,
      provenance: "inferred",
      confidenceScore: item.confidenceScore,
      sourceCitationsJson: JSON.stringify(item.sourceCitations),
      adsJson: JSON.stringify(finalAds),
      lockedFieldsJson: "[]",
      createdAt: now,
      updatedAt: now,
    };
    await db.insert(campaigns).values(insertedRow);
    existingRows.push(insertedRow);
    createdIds.push(id);
  }

  // If every submitted activation was blocked by human-lock protection, fail with 409 HUMAN_LOCKED
  if (
    createdIds.length === 0 &&
    updatedIds.length === 0 &&
    skippedLocked.length > 0
  ) {
    throw new CampaignActivationError(
      "HUMAN_LOCKED",
      skippedLocked[0].reason,
      409,
      { skippedLocked }
    );
  }

  const allTouchedIds = [...createdIds, ...updatedIds];
  const touchedRows =
    allTouchedIds.length > 0
      ? await db
          .select()
          .from(campaigns)
          .where(inArray(campaigns.id, allTouchedIds))
      : [];
  const hydratedById = new Map(
    (await hydrateCampaignsWithOffers(touchedRows, db)).map((c) => [c.id, c])
  );

  return {
    created: createdIds
      .map((id) => hydratedById.get(id))
      .filter((c): c is CampaignRecord => Boolean(c)),
    updated: updatedIds
      .map((id) => hydratedById.get(id))
      .filter((c): c is CampaignRecord => Boolean(c)),
    skippedLocked,
  };
}
