import crypto from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { readJsonb } from "../db/jsonb.js";
import {
  campaigns,
  collectorCache,
  observations,
  offerCampaigns,
  offers,
  projectBrands,
} from "../db/schema/index.js";
import { type MediaCachePort, RevisionConflictError } from "../ports/index.js";
import {
  type AnalyzedCampaign,
  analyzeCampaign,
  CAMPAIGN_LOCKABLE_FIELDS,
  type CampaignAdCard,
  type CampaignLockableField,
  type CampaignPortfolioSummary,
  type CampaignRecord,
  type CampaignSortKey,
  containsEmbeddedTrackerHost,
  deduplicateCampaignAds,
  formatCompactNumber,
  isAdTrackerOrRedirectUrl,
  isCleanCampaignTitleCandidate,
  isOpaqueOrNumericToken,
  type LinkedOfferBadge,
  normalizeBucketTitleKey,
  sanitizeCampaignFallbackText,
  sortAnalyzedCampaigns,
  summarizeCampaignPortfolio,
} from "../shared/campaign-insights.js";
import {
  ACTIVATION_CHANNELS,
  type ActivationChannel,
  CAMPAIGN_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_PROVENANCES,
  CAMPAIGN_SOURCE_TYPES,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  type CampaignChannel,
  type CampaignFormat,
  type CampaignProvenance,
  type CampaignSourceType,
  type CampaignTargetSegment,
  type CampaignTheme,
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
} from "../shared/campaign-taxonomy.js";
import type { LibraryCitation } from "../shared/libraries-types.js";
import type {
  BrandOverrides,
  EuDemographics,
  EuTargetSummary,
  PaidAdsValue,
} from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import { validateLibraryCitations } from "./libraries-service.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedBrand,
  getScopedProject,
  lockScopedBrandForUpdate,
} from "./workspace-scope.js";

export type {
  ActivationChannel,
  CampaignAdCard,
  CampaignChannel,
  CampaignFormat,
  CampaignLockableField,
  CampaignProvenance,
  CampaignRecord,
  CampaignSourceType,
  CampaignTargetSegment,
  CampaignTheme,
  LinkedOfferBadge,
};
export {
  ACTIVATION_CHANNELS,
  CAMPAIGN_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_LOCKABLE_FIELDS,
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

export interface CampaignMutationOptions {
  mediaCache?: MediaCachePort;
  autoCacheMedia?: boolean;
}

function normalizeOptionalUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new Error(
      "Landing URL must be a valid http:// or https:// web address without embedded credentials.",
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
            Boolean(item) && typeof item === "object" && !Array.isArray(item),
        )
        .map((item) => ({
          ageRange:
            typeof item.ageRange === "string"
              ? item.ageRange.slice(0, 30)
              : "Unknown",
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
      headline:
        typeof obj.headline === "string" ? obj.headline.slice(0, 160) : null,
      body: typeof obj.body === "string" ? obj.body.slice(0, 320) : null,
      ctaText:
        typeof obj.ctaText === "string" ? obj.ctaText.slice(0, 80) : null,
      platforms: Array.isArray(obj.platforms)
        ? obj.platforms.filter((p): p is string => typeof p === "string")
        : [],
      startDate: typeof obj.startDate === "string" ? obj.startDate : null,
      snapshotUrl: sanitizeHttpUrl(
        typeof obj.snapshotUrl === "string" ? obj.snapshotUrl : null,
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
            .filter((u): u is string => Boolean(u)),
        ),
      ].slice(0, 8);
      if (safeImgs.length > 0) card.imageUrls = safeImgs;
    }
    const safeVideo = sanitizeHttpUrl(
      typeof obj.videoPreviewUrl === "string" ? obj.videoPreviewUrl : null,
    );
    if (safeVideo) card.videoPreviewUrl = safeVideo;

    const safeVideoHd = sanitizeHttpUrl(
      typeof obj.videoHdUrl === "string" ? obj.videoHdUrl : null,
    );
    if (safeVideoHd) card.videoHdUrl = safeVideoHd;

    const safeVideoSd = sanitizeHttpUrl(
      typeof obj.videoSdUrl === "string" ? obj.videoSdUrl : null,
    );
    if (safeVideoSd) card.videoSdUrl = safeVideoSd;

    const safeVideoUrl = sanitizeHttpUrl(
      typeof obj.videoUrl === "string" ? obj.videoUrl : null,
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
        .filter(
          (x): x is string =>
            typeof x === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(x),
        )
        .slice(0, 8);
      if (ids.length > 0) card.cachedImageAssetIds = ids;
    }
    if (Array.isArray(obj.cachedImageUrls)) {
      const urls = obj.cachedImageUrls
        .filter(
          (x): x is string =>
            typeof x === "string" && SAFE_MEDIA_LOCAL_URL_RE.test(x),
        )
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
      typeof obj.landingUrl === "string" ? obj.landingUrl : null,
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

function sanitizeSourceCitations(raw: unknown): LibraryCitation[] {
  if (!Array.isArray(raw)) return [];
  const out: LibraryCitation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const label =
      typeof obj.label === "string" ? obj.label.trim().slice(0, 160) : "";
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

function shouldAutoCacheMedia(options?: CampaignMutationOptions): boolean {
  if (options?.autoCacheMedia === false) return false;
  return Boolean(options?.mediaCache);
}

function hydrateAdsWithCachedLookup(
  ads: CampaignAdCard[],
  cacheByUrl: Map<string, { id: string; localUrl: string }>,
): CampaignAdCard[] {
  if (cacheByUrl.size === 0 || ads.length === 0) return ads;
  return ads.map((ad) => {
    let changed = false;
    const next: CampaignAdCard = { ...ad };

    if (
      Array.isArray(ad.imageUrls) &&
      ad.imageUrls.length > 0 &&
      !ad.cachedImageUrls?.length
    ) {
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
  db: AppDbOrTx,
  workspaceId: string,
  rows: Array<typeof campaigns.$inferSelect>,
  mediaCache?: MediaCachePort,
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
    .innerJoin(
      offers,
      and(
        eq(offers.id, offerCampaigns.offerId),
        eq(offers.brandId, offerCampaigns.brandId),
      ),
    )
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
    const ads = sanitizeAdsArray(readJsonb<unknown[]>(row.adsJson, []));
    parsedAdsByCampaign.set(row.id, ads);
    for (const ad of ads) {
      if (ad.imageUrls) urlsToLookup.push(...ad.imageUrls);
      if (ad.videoPreviewUrl) urlsToLookup.push(ad.videoPreviewUrl);
      if (ad.videoHdUrl) urlsToLookup.push(ad.videoHdUrl);
      if (ad.videoSdUrl) urlsToLookup.push(ad.videoSdUrl);
      if (ad.videoUrl) urlsToLookup.push(ad.videoUrl);
    }
  }

  const cachedMediaMap =
    mediaCache && urlsToLookup.length > 0
      ? await mediaCache.lookupCachedMediaByUrls(workspaceId, urlsToLookup)
      : new Map<string, { id: string; localUrl: string }>();

  return rows.map((row) => {
    const rawAds = parsedAdsByCampaign.get(row.id) || [];
    const hydratedAds = hydrateAdsWithCachedLookup(rawAds, cachedMediaMap);
    return {
      id: row.id,
      projectId: row.projectId,
      brandId: row.brandId,
      name: row.name,
      status:
        row.status === "draft" ||
        row.status === "paused" ||
        row.status === "ended"
          ? row.status
          : "active",
      objective: row.objective,
      targetAudience: row.targetAudience,
      keyMessage: row.keyMessage,
      ctaText: row.ctaText,
      landingUrl: row.landingUrl ?? null,
      startDate: row.startDate ?? null,
      endDate: row.endDate ?? null,
      estimatedReach: row.estimatedReach ?? null,
      sourceType: normalizeCampaignSourceType(row.sourceType, "manual"),
      channel: normalizeCampaignChannel(row.channel, "meta"),
      country: normalizeCountryCode(row.country, "FR"),
      format: normalizeCampaignFormat(row.format, "image"),
      theme: normalizeCampaignTheme(row.theme, "other"),
      targetSegment: normalizeCampaignTargetSegment(
        row.targetSegment,
        "general_brand",
      ),
      provenance: normalizeCampaignProvenance(row.provenance, "observed"),
      confidenceScore: normalizeConfidenceScore(row.confidenceScore),
      sourceCitations: sanitizeSourceCitations(
        readJsonb<unknown[]>(row.sourceCitationsJson, []),
      ),
      ads: hydratedAds,
      lockedFields: sanitizeLockedFields(
        readJsonb<unknown[]>(row.lockedFieldsJson, []),
      ),
      linkedOffers: (linksByCampaign.get(row.id) || []).sort((a, b) =>
        a.title.localeCompare(b.title),
      ),
      revision: row.revision,
      createdAt: formatIso(row.createdAt),
      updatedAt: formatIso(row.updatedAt),
    };
  });
}

async function setCampaignOfferLinksTx(
  tx: AppDbOrTx,
  brandId: string,
  campaignId: string,
  offerIds: string[],
): Promise<void> {
  const uniqueIds = [...new Set(offerIds.map((s) => s.trim()).filter(Boolean))];
  const validOffers =
    uniqueIds.length > 0
      ? await tx
          .select({ id: offers.id })
          .from(offers)
          .where(
            and(eq(offers.brandId, brandId), inArray(offers.id, uniqueIds)),
          )
      : [];

  await tx
    .delete(offerCampaigns)
    .where(
      and(
        eq(offerCampaigns.brandId, brandId),
        eq(offerCampaigns.campaignId, campaignId),
      ),
    );
  for (const o of validOffers) {
    await tx
      .insert(offerCampaigns)
      .values({ brandId, offerId: o.id, campaignId })
      .onConflictDoNothing();
  }
}

export async function listBrandCampaigns(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  options?: { mediaCache?: MediaCachePort },
): Promise<CampaignRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }
  const rows = await db
    .select()
    .from(campaigns)
    .where(
      and(eq(campaigns.projectId, projectId), eq(campaigns.brandId, brandId)),
    )
    .orderBy(desc(campaigns.updatedAt));
  return hydrateCampaignsWithOffers(db, wsId, rows, options?.mediaCache);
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

export async function createBrandCampaign(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  input: CreateCampaignInput,
  options?: CampaignMutationOptions,
): Promise<CampaignRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const scoped = await getScopedBrand(db, wsId, projectId, brandId);
  if (!scoped) return null;

  const name = String(input.name || "").trim();
  if (!name) {
    throw new Error("Campaign name is required.");
  }

  const projectCountry = scoped.project.country || "FR";
  const landingUrl = normalizeOptionalUrl(input.landingUrl);
  const channel = normalizeCampaignChannel(input.channel, "meta");
  const country = normalizeCountryCode(input.country, projectCountry);
  let safeAds = sanitizeAdsArray(input.ads || []);

  // Run external media caching strictly OUTSIDE any DB transaction
  if (
    safeAds.length > 0 &&
    shouldAutoCacheMedia(options) &&
    options?.mediaCache
  ) {
    const cacheResult = await options.mediaCache.cacheCampaignAdsMedia({
      workspaceId: wsId,
      channel,
      ads: safeAds,
    });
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

  const isAutoImported =
    sourceType === "treg_meta_ads" ||
    sourceType === "treg_google_ads" ||
    sourceType === "treg_tiktok_ads" ||
    sourceType === "treg_linkedin_ads" ||
    sourceType === "agent_activation";
  const initialLocked: CampaignLockableField[] = isAutoImported ? [] : ["name"];

  const createdRow = await db.transaction(async (tx) => {
    const needsLinkLock =
      Array.isArray(input.offerIds) && input.offerIds.length > 0;
    const brandHandle = needsLinkLock
      ? await lockScopedBrandForUpdate(tx, wsId, projectId, brandId)
      : await getScopedBrand(tx, wsId, projectId, brandId);
    if (!brandHandle) return null;

    const now = new Date();
    const id = crypto.randomUUID();

    const [inserted] = await tx
      .insert(campaigns)
      .values({
        id,
        projectId,
        brandId,
        name: name.slice(0, 160),
        status:
          input.status === "draft" ||
          input.status === "paused" ||
          input.status === "ended"
            ? input.status
            : "active",
        objective: String(input.objective || "")
          .trim()
          .slice(0, 160),
        targetAudience: String(input.targetAudience || "")
          .trim()
          .slice(0, 400),
        keyMessage: String(input.keyMessage || "")
          .trim()
          .slice(0, 600),
        ctaText: String(input.ctaText || "")
          .trim()
          .slice(0, 80),
        landingUrl,
        startDate: input.startDate
          ? String(input.startDate).trim().slice(0, 40)
          : null,
        endDate: input.endDate
          ? String(input.endDate).trim().slice(0, 40)
          : null,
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
        sourceCitationsJson: sourceCitations,
        adsJson: safeAds,
        lockedFieldsJson: initialLocked,
        revision: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (Array.isArray(input.offerIds) && input.offerIds.length > 0) {
      await setCampaignOfferLinksTx(tx, brandId, id, input.offerIds);
    }

    return inserted ?? null;
  });

  if (!createdRow) return null;
  const hydrated = await hydrateCampaignsWithOffers(
    db,
    wsId,
    [createdRow],
    options?.mediaCache,
  );
  return hydrated[0] ?? null;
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
  expectedRevision?: number;
}

export async function updateBrandCampaign(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  campaignId: string,
  patch: UpdateCampaignInput,
  options?: { mediaCache?: MediaCachePort },
): Promise<CampaignRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);

  const updatedRow = await db.transaction(async (tx) => {
    // P1.2: Always acquire parent `project_brands` lock BEFORE `campaigns`/`offers`
    // whenever mutating `offer_campaigns` links to eliminate FK key-share deadlocks.
    const mutatesLinks =
      patch.offerIds !== undefined ||
      Boolean(patch.linkOfferId) ||
      Boolean(patch.unlinkOfferId);
    const scopedBrand = mutatesLinks
      ? await lockScopedBrandForUpdate(tx, wsId, projectId, brandId)
      : await getScopedBrand(tx, wsId, projectId, brandId);
    if (!scopedBrand) {
      return null;
    }

    const rows = await tx
      .select()
      .from(campaigns)
      .where(
        and(
          eq(campaigns.id, campaignId),
          eq(campaigns.projectId, projectId),
          eq(campaigns.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const existing = rows[0];
    if (!existing) return null;

    if (
      patch.expectedRevision !== undefined &&
      existing.revision !== patch.expectedRevision
    ) {
      throw new RevisionConflictError(
        `Campaign revision conflict: expected ${patch.expectedRevision}, actual ${existing.revision}.`,
        {
          campaignId,
          expectedRevision: patch.expectedRevision,
          actualRevision: existing.revision,
        },
      );
    }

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
          ? normalizeCampaignChannel(
              patch.channel,
              normalizeCampaignChannel(existing.channel),
            )
          : existing.channel,
      country:
        patch.country !== undefined
          ? normalizeCountryCode(
              patch.country,
              normalizeCountryCode(existing.country),
            )
          : existing.country,
      format:
        patch.format !== undefined
          ? normalizeCampaignFormat(
              patch.format,
              normalizeCampaignFormat(existing.format),
            )
          : existing.format,
      theme:
        patch.theme !== undefined
          ? normalizeCampaignTheme(
              patch.theme,
              normalizeCampaignTheme(existing.theme),
            )
          : existing.theme,
      targetSegment:
        patch.targetSegment !== undefined
          ? normalizeCampaignTargetSegment(
              patch.targetSegment,
              normalizeCampaignTargetSegment(existing.targetSegment),
            )
          : existing.targetSegment,
      confidenceScore:
        patch.confidenceScore !== undefined
          ? normalizeConfidenceScore(patch.confidenceScore)
          : existing.confidenceScore,
      sourceCitationsJson:
        patch.sourceCitations !== undefined
          ? sanitizeSourceCitations(patch.sourceCitations)
          : readJsonb<unknown[]>(existing.sourceCitationsJson, []),
    };

    const existingLocked = sanitizeLockedFields(
      readJsonb<unknown[]>(existing.lockedFieldsJson, []),
    );
    const lockedSet = new Set<CampaignLockableField>(
      patch.lockedFields !== undefined
        ? sanitizeLockedFields(patch.lockedFields)
        : existingLocked,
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

    const now = new Date();
    const [updated] = await tx
      .update(campaigns)
      .set({
        ...nextValues,
        lockedFieldsJson: [...lockedSet],
        revision: sql`${campaigns.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(campaigns.id, campaignId),
          eq(campaigns.brandId, brandId),
          eq(campaigns.revision, existing.revision),
        ),
      )
      .returning();

    if (!updated) {
      throw new RevisionConflictError(
        "Campaign was updated concurrently before write completed.",
        { campaignId, expectedRevision: existing.revision },
      );
    }

    if (Array.isArray(patch.offerIds)) {
      await setCampaignOfferLinksTx(tx, brandId, campaignId, patch.offerIds);
    } else {
      if (patch.linkOfferId) {
        const targetOffer = await tx
          .select({ id: offers.id })
          .from(offers)
          .where(
            and(
              eq(offers.id, patch.linkOfferId),
              eq(offers.projectId, projectId),
              eq(offers.brandId, brandId),
            ),
          )
          .limit(1);
        if (targetOffer[0]) {
          await tx
            .insert(offerCampaigns)
            .values({
              brandId,
              offerId: targetOffer[0].id,
              campaignId,
            })
            .onConflictDoNothing();
        }
      }
      if (patch.unlinkOfferId) {
        await tx
          .delete(offerCampaigns)
          .where(
            and(
              eq(offerCampaigns.brandId, brandId),
              eq(offerCampaigns.offerId, patch.unlinkOfferId),
              eq(offerCampaigns.campaignId, campaignId),
            ),
          );
      }
    }

    return updated;
  });

  if (!updatedRow) return null;
  const hydrated = await hydrateCampaignsWithOffers(
    db,
    wsId,
    [updatedRow],
    options?.mediaCache,
  );
  return hydrated[0] ?? null;
}

export async function deleteBrandCampaign(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  campaignId: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return false;
  }
  const deleted = await db
    .delete(campaigns)
    .where(
      and(
        eq(campaigns.id, campaignId),
        eq(campaigns.projectId, projectId),
        eq(campaigns.brandId, brandId),
      ),
    )
    .returning({ id: campaigns.id });
  return deleted.length > 0;
}

/* =========================================================================
 * Deterministic Rule-First Grouping & Atomic Lock-Safe Sync (TOCTOU #2 Fix)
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
  headline: string | null | undefined,
): string | null {
  if (!headline || typeof headline !== "string") return null;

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
  body: string | null | undefined,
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
      lower,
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
      lower,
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
      lower,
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
  const pathSegments = parts.slice(1);
  for (let i = pathSegments.length - 1; i >= 0; i--) {
    let seg = pathSegments[i] ?? "";
    try {
      seg = decodeURIComponent(seg);
    } catch {
      // keep raw segment
    }
    if (!seg || seg.includes(";") || seg.includes("=")) continue;
    const withoutExt = seg.replace(/\.(html|htm|php|aspx|jsp)$/i, "");
    if (!withoutExt || isOpaqueOrNumericToken(withoutExt)) continue;
    const cleaned = withoutExt
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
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
  filter: BrandOverrides["adTopicFilter"] | null | undefined,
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

export function filterAdsByTopicFilter(
  ads: CampaignAdCard[],
  filter: BrandOverrides["adTopicFilter"] | null | undefined,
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
      [ad.headline, ad.body, ad.ctaText, cleanLanding]
        .filter(Boolean)
        .join(" "),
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

export function clusterAdsIntoCampaignDrafts(
  ads: CampaignAdCard[],
  options?: { adTopicFilter?: BrandOverrides["adTopicFilter"] },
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
    const cleanLandingUrl = landingKey
      ? sanitizeHttpUrl(rawLandingCandidate)
      : null;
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
      400,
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

  drafts.sort(
    (a, b) => b.ads.length - a.ads.length || a.name.localeCompare(b.name),
  );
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
  incomingAds: CampaignAdCard[],
  options: { preserveExistingEnrichment?: boolean } = {},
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
    const preserveLive = Boolean(options.preserveExistingEnrichment);
    const pickEnriched = <T>(
      prevVal: T | null | undefined,
      adVal: T | null | undefined,
    ): T | null | undefined => {
      if (preserveLive) {
        return prevVal !== undefined && prevVal !== null ? prevVal : adVal;
      }
      return adVal !== undefined && adVal !== null ? adVal : prevVal;
    };

    const nextReach = pickEnriched(prev.euTotalReach, ad.euTotalReach);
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
      isEuDsaEligible: pickEnriched(prev.isEuDsaEligible, ad.isEuDsaEligible),
      euTotalReach: nextReach,
      euTargetSummary: pickEnriched(prev.euTargetSummary, ad.euTargetSummary),
      euDemographics: pickEnriched(prev.euDemographics, ad.euDemographics),
      videoHdUrl: pickEnriched(prev.videoHdUrl, ad.videoHdUrl),
      videoSdUrl: pickEnriched(prev.videoSdUrl, ad.videoSdUrl),
      videoUrl: pickEnriched(prev.videoUrl, ad.videoUrl),
      videoHeight: pickEnriched(prev.videoHeight, ad.videoHeight),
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
  const locked = sanitizeLockedFields(
    readJsonb<unknown[]>(row.lockedFieldsJson, []),
  );
  return locked.length === 0;
}

function inferChannelFromObservation(
  row: { provider: string; endpoint: string },
  val: Partial<PaidAdsValue>,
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
  if (
    row.provider === "treg_linkedin_ads" ||
    row.endpoint.includes("linkedin")
  ) {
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
      Boolean(ad.euDemographics),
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
    .update(
      `treg:v1:scrapecreators.v1-facebook-adlibrary-ad:free:${adArchiveId.trim()}`,
    )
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
  incoming: ArchivedAdEnrichment,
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

export function makeChannelArchiveKey(
  channel: CampaignChannel,
  adArchiveId: string,
): string {
  return `${channel}:${adArchiveId.trim()}`;
}

function normalizeStoredArchiveEntryKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  const sepIdx = trimmed.indexOf(":");
  if (sepIdx > 0) {
    const prefix = trimmed.slice(0, sepIdx).toLowerCase();
    const rest = trimmed.slice(sepIdx + 1).trim();
    if (rest && (CAMPAIGN_CHANNELS as readonly string[]).includes(prefix)) {
      return `${prefix}:${rest}`;
    }
  }
  return `meta:${trimmed}`;
}

async function loadAndPersistBrandEnrichmentMap(
  db: AppDbOrTx,
  workspaceId: string,
  brandId: string,
  brandDomain: string,
  existingRows: Array<typeof campaigns.$inferSelect>,
  rawSampleAds: CampaignAdCard[],
  snapshotChannel: CampaignChannel,
  now: Date,
): Promise<Map<string, ArchivedAdEnrichment>> {
  const archiveKey = makeBrandEnrichedAdsCacheKey(brandId);
  const enrichmentMap = new Map<string, ArchivedAdEnrichment>();

  const archiveRows = await db
    .select({ payloadJson: collectorCache.payloadJson })
    .from(collectorCache)
    .where(
      and(
        eq(collectorCache.workspaceId, workspaceId),
        eq(collectorCache.cacheKey, archiveKey),
      ),
    )
    .limit(1);
  if (archiveRows[0]) {
    const stored = readJsonb<Record<string, ArchivedAdEnrichment>>(
      archiveRows[0].payloadJson,
      {},
    );
    for (const [rawKey, entry] of Object.entries(stored)) {
      if (
        rawKey &&
        entry &&
        typeof entry === "object" &&
        hasAnyEnrichmentFields(entry)
      ) {
        const namespacedKey = normalizeStoredArchiveEntryKey(rawKey);
        enrichmentMap.set(
          namespacedKey,
          mergeArchivedEnrichment(enrichmentMap.get(namespacedKey), entry),
        );
      }
    }
  }

  if (snapshotChannel === "meta") {
    const sampleAdIds = [
      ...new Set(
        rawSampleAds
          .map((a) => a.adArchiveId?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    if (sampleAdIds.length > 0) {
      const keyToNamespacedId = new Map<string, string>();
      for (const id of sampleAdIds) {
        keyToNamespacedId.set(
          makeFreeEuDsaCacheKey(id),
          makeChannelArchiveKey("meta", id),
        );
      }
      const detailRows = await db
        .select({
          cacheKey: collectorCache.cacheKey,
          payloadJson: collectorCache.payloadJson,
        })
        .from(collectorCache)
        .where(
          and(
            eq(collectorCache.workspaceId, workspaceId),
            inArray(collectorCache.cacheKey, [...keyToNamespacedId.keys()]),
          ),
        );
      for (const row of detailRows) {
        const namespacedId = keyToNamespacedId.get(row.cacheKey);
        if (!namespacedId) continue;
        const parsed = readJsonb<ArchivedAdEnrichment>(row.payloadJson, {});
        if (hasAnyEnrichmentFields(parsed)) {
          enrichmentMap.set(
            namespacedId,
            mergeArchivedEnrichment(enrichmentMap.get(namespacedId), parsed),
          );
        }
      }
    }
  }

  for (const row of existingRows) {
    const rowChannel = normalizeCampaignChannel(row.channel, "meta");
    const rowAds = sanitizeAdsArray(readJsonb<unknown[]>(row.adsJson, []));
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
        }),
      );
    }
  }

  if (enrichmentMap.size > 0) {
    const serialized: Record<string, ArchivedAdEnrichment> = {};
    for (const [key, entry] of enrichmentMap.entries()) {
      serialized[key] = entry;
    }
    const farFuture = new Date("2099-12-31T23:59:59.000Z");
    await db
      .insert(collectorCache)
      .values({
        workspaceId,
        cacheKey: archiveKey,
        capability: "paid_ads_enrichment_archive",
        provider: "campaigns_service",
        domain: brandDomain || "facebook.com",
        payloadJson: serialized,
        fetchedAt: now,
        expiresAt: farFuture,
      })
      .onConflictDoUpdate({
        target: [collectorCache.workspaceId, collectorCache.cacheKey],
        set: {
          payloadJson: serialized,
          fetchedAt: now,
          expiresAt: farFuture,
        },
      });
  }

  return enrichmentMap;
}

function rehydrateAdsWithEnrichment(
  ads: CampaignAdCard[],
  enrichmentMap: Map<string, ArchivedAdEnrichment>,
  channel: CampaignChannel,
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
        ? {
            euTargetSummary:
              ad.euTargetSummary ?? saved.euTargetSummary ?? undefined,
          }
        : {}),
      ...(ad.euDemographics || saved.euDemographics
        ? {
            euDemographics:
              ad.euDemographics ?? saved.euDemographics ?? undefined,
          }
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

async function mergeDuplicateRowsIntoSurvivor(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  survivorId: string,
  duplicateIds: string[],
  expectedChannel: CampaignChannel,
): Promise<{
  survivor: typeof campaigns.$inferSelect | null;
  removedIds: string[];
}> {
  if (duplicateIds.length === 0) {
    return { survivor: null, removedIds: [] };
  }

  return db.transaction(async (tx) => {
    // P0.1: Acquire scoped parent `project_brands FOR UPDATE` lock FIRST
    // (matching the single lock order used across all `offer_campaigns` mutations)
    const lockedBrand = await lockScopedBrandForUpdate(
      tx,
      workspaceId,
      projectId,
      brandId,
    );
    if (!lockedBrand) {
      return { survivor: null, removedIds: [] };
    }

    // Lock candidate campaign rows deterministically (`ORDER BY id ASC`)
    const allIds = [...new Set([survivorId, ...duplicateIds])].sort();
    const lockedRows = await tx
      .select()
      .from(campaigns)
      .where(
        and(
          eq(campaigns.projectId, projectId),
          eq(campaigns.brandId, brandId),
          inArray(campaigns.id, allIds),
        ),
      )
      .orderBy(asc(campaigns.id))
      .for("update");

    const survivor = lockedRows.find((r) => r.id === survivorId);
    // P0.1: Revalidate survivor's live channel AND pure-auto eligibility under lock before any consolidation
    if (
      !survivor ||
      !isPureAutoGroupedRow(survivor) ||
      normalizeCampaignChannel(survivor.channel, "meta") !== expectedChannel
    ) {
      return { survivor: null, removedIds: [] };
    }

    // P0.1: Revalidate each duplicate's live channel AND pure-auto eligibility under lock
    const duplicates = lockedRows.filter(
      (r) =>
        r.id !== survivorId &&
        isPureAutoGroupedRow(r) &&
        normalizeCampaignChannel(r.channel, "meta") === expectedChannel,
    );
    if (duplicates.length === 0) {
      return { survivor, removedIds: [] };
    }

    const locked = new Set(
      sanitizeLockedFields(readJsonb<unknown[]>(survivor.lockedFieldsJson, [])),
    );
    const isManualSurvivor = survivor.sourceType === "manual";

    let mergedAds = sanitizeAdsArray(
      readJsonb<unknown[]>(survivor.adsJson, []),
    );
    let nextLandingUrl = survivor.landingUrl;
    let nextStartDate = survivor.startDate;
    let fallbackEstimatedReach = survivor.estimatedReach;

    for (const dup of duplicates) {
      const dupAds = sanitizeAdsArray(readJsonb<unknown[]>(dup.adsJson, []));
      // P0.1: Preserve newer survivor EU reach/targeting/demographic enrichment over stale duplicates
      mergedAds = mergeAdCards(mergedAds, dupAds, {
        preserveExistingEnrichment: true,
      });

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

    const recomputedReach = computeAggregateEstimatedReach(mergedAds);
    const nextEstimatedReach = locked.has("estimatedReach")
      ? survivor.estimatedReach
      : isManualSurvivor && survivor.estimatedReach
        ? survivor.estimatedReach
        : (recomputedReach ?? fallbackEstimatedReach);

    const nextLandingFinal = locked.has("landingUrl")
      ? survivor.landingUrl
      : nextLandingUrl;
    const nextStartFinal = locked.has("startDate")
      ? survivor.startDate
      : nextStartDate;
    const dupIdsToRemove = duplicates.map((d) => d.id);

    const dupLinks = await tx
      .select({ offerId: offerCampaigns.offerId })
      .from(offerCampaigns)
      .where(
        and(
          eq(offerCampaigns.brandId, brandId),
          inArray(offerCampaigns.campaignId, dupIdsToRemove),
        ),
      );

    for (const link of dupLinks) {
      await tx
        .insert(offerCampaigns)
        .values({ brandId, offerId: link.offerId, campaignId: survivor.id })
        .onConflictDoNothing();
    }

    // P1.1: Generate mutation timestamp AFTER acquiring locks inside transaction
    const mutationNow = new Date();
    const [updatedSurvivor] = await tx
      .update(campaigns)
      .set({
        adsJson: mergedAds,
        estimatedReach: nextEstimatedReach,
        landingUrl: nextLandingFinal,
        startDate: nextStartFinal,
        revision: sql`${campaigns.revision} + 1`,
        updatedAt: mutationNow,
      })
      .where(
        and(
          eq(campaigns.id, survivor.id),
          eq(campaigns.revision, survivor.revision),
        ),
      )
      .returning();

    await tx
      .delete(campaigns)
      .where(
        and(
          eq(campaigns.projectId, projectId),
          eq(campaigns.brandId, brandId),
          inArray(campaigns.id, dupIdsToRemove),
        ),
      );

    return {
      survivor: updatedSurvivor ?? survivor,
      removedIds: dupIdsToRemove,
    };
  });
}

/**
 * Groups the brand's latest saved Paid Ads observation into Campaign Folders.
 * Rev 2.1 §5.4 TOCTOU #2 fix:
 * - Runs all external `MediaCachePort` I/O strictly OUTSIDE DB transactions.
 * - Acquires short per-campaign `FOR UPDATE` locks before updating, re-reading
 *   live `locked_fields_json`, `source_type`, and `revision` so concurrent
 *   human locks are NEVER overwritten!
 */
export async function groupImportedAdsIntoCampaigns(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  options?: CampaignMutationOptions & { channel?: CampaignChannel },
): Promise<GroupAdsResult | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const scoped = await getScopedBrand(db, wsId, projectId, brandId);
  if (!scoped) return null;

  const projectCountry = normalizeCountryCode(scoped.project.country, "FR");
  const brandOverrides = readJsonb<BrandOverrides>(
    scoped.brand.overridesJson,
    {},
  );
  const topicFilter = brandOverrides.adTopicFilter ?? null;
  const filterIsActive = hasActiveAdTopicFilter(topicFilter);

  let mergedDuplicatesCount = 0;

  const adObsRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.projectId, projectId),
        eq(observations.brandId, brandId),
        eq(observations.capability, "paid_ads"),
        eq(observations.status, "ok"),
      ),
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(20);

  let latestSnapshot: PaidAdsValue | null = null;
  let snapshotChannel: CampaignChannel = options?.channel || "meta";
  for (const row of adObsRows) {
    const val = readJsonb<Partial<PaidAdsValue>>(row.typedValueJson, {});
    if (val.mode !== "advertiser_snapshot") continue;
    const obsChannel = inferChannelFromObservation(row, val);
    if (options?.channel && obsChannel !== options.channel) continue;
    latestSnapshot = val as PaidAdsValue;
    snapshotChannel = obsChannel;
    break;
  }

  const initialRows = (
    await db
      .select()
      .from(campaigns)
      .where(
        and(eq(campaigns.projectId, projectId), eq(campaigns.brandId, brandId)),
      )
  ).filter(
    (row) => normalizeCampaignChannel(row.channel, "meta") === snapshotChannel,
  );

  if (initialRows.length > 1) {
    const offerLinkRows = await db
      .select({ campaignId: offerCampaigns.campaignId })
      .from(offerCampaigns)
      .where(
        inArray(
          offerCampaigns.campaignId,
          initialRows.map((r) => r.id),
        ),
      );
    const linkCountByCampaign = new Map<string, number>();
    for (const row of offerLinkRows) {
      linkCountByCampaign.set(
        row.campaignId,
        (linkCountByCampaign.get(row.campaignId) || 0) + 1,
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
        const aAds = sanitizeAdsArray(readJsonb<unknown[]>(a.adsJson, []));
        const bAds = sanitizeAdsArray(readJsonb<unknown[]>(b.adsJson, []));
        const reachDiff =
          countReachEnrichedAds(bAds) - countReachEnrichedAds(aAds);
        if (reachDiff !== 0) return reachDiff;
        if (bAds.length !== aAds.length) return bAds.length - aAds.length;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });

      const survivor = pureAutoRows[0];
      const duplicatesToMerge = pureAutoRows.slice(1);
      if (survivor && duplicatesToMerge.length > 0) {
        const merged = await mergeDuplicateRowsIntoSurvivor(
          db,
          wsId,
          projectId,
          brandId,
          survivor.id,
          duplicatesToMerge.map((d) => d.id),
          snapshotChannel,
        );
        mergedDuplicatesCount += merged.removedIds.length;
      }
    }
  }

  const snapshotCountry = normalizeCountryCode(
    latestSnapshot?.country,
    projectCountry,
  );
  const snapshotSourceType = sourceTypeForAdChannel(snapshotChannel);

  const rawSampleAds = sanitizeAdsArray(latestSnapshot?.sampleAds || []);
  if (rawSampleAds.length === 0) {
    const current =
      (await listBrandCampaigns(db, wsId, projectId, brandId, options)) || [];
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

  const rowsBeforeFilter = await db
    .select()
    .from(campaigns)
    .where(
      and(eq(campaigns.projectId, projectId), eq(campaigns.brandId, brandId)),
    );
  const enrichmentMap = await loadAndPersistBrandEnrichmentMap(
    db,
    wsId,
    brandId,
    scoped.brand.domain,
    rowsBeforeFilter,
    rawSampleAds,
    snapshotChannel,
    new Date(),
  );
  const rehydratedSampleAds = rehydrateAdsWithEnrichment(
    rawSampleAds,
    enrichmentMap,
    snapshotChannel,
  );

  const { matched: filteredAds, filteredOutCount } = filterAdsByTopicFilter(
    rehydratedSampleAds,
    topicFilter,
  );

  // Pre-cache media for filtered ads OUTSIDE any DB transaction (Rev 2.1 §5.4)
  let cachedFilteredAds = filteredAds;
  if (
    cachedFilteredAds.length > 0 &&
    shouldAutoCacheMedia(options) &&
    options?.mediaCache
  ) {
    const cacheResult = await options.mediaCache.cacheCampaignAdsMedia({
      workspaceId: wsId,
      channel: snapshotChannel,
      ads: cachedFilteredAds,
    });
    cachedFilteredAds = cacheResult.ads;
  }

  if (filterIsActive) {
    const channelRowsBeforeFilter = rowsBeforeFilter.filter(
      (row) =>
        normalizeCampaignChannel(row.channel, "meta") === snapshotChannel,
    );

    for (const row of channelRowsBeforeFilter) {
      if (!isPureAutoGroupedRow(row)) continue;
      await db.transaction(async (tx) => {
        const [live] = await tx
          .select()
          .from(campaigns)
          .where(and(eq(campaigns.id, row.id), eq(campaigns.brandId, brandId)))
          .for("update")
          .limit(1);
        if (!live || !isPureAutoGroupedRow(live)) return;
        if (
          normalizeCampaignChannel(live.channel, "meta") !== snapshotChannel
        ) {
          return;
        }
        const rowAds = sanitizeAdsArray(readJsonb<unknown[]>(live.adsJson, []));
        if (rowAds.length === 0) return;
        const { matched: keptAds } = filterAdsByTopicFilter(
          rowAds,
          topicFilter,
        );
        if (keptAds.length === rowAds.length) return;

        // P1.3: Recheck `offer_campaigns` link existence INSIDE the locked tx
        const liveLinks = await tx
          .select({ offerId: offerCampaigns.offerId })
          .from(offerCampaigns)
          .where(
            and(
              eq(offerCampaigns.brandId, brandId),
              eq(offerCampaigns.campaignId, live.id),
            ),
          )
          .limit(1);

        const hasEnrichedCards = countReachEnrichedAds(rowAds) > 0;
        if (
          keptAds.length === 0 &&
          liveLinks.length === 0 &&
          !hasEnrichedCards
        ) {
          await tx.delete(campaigns).where(eq(campaigns.id, live.id));
        } else {
          const nextEstimatedReach = computeAggregateEstimatedReach(keptAds);
          await tx
            .update(campaigns)
            .set({
              adsJson: keptAds,
              estimatedReach: nextEstimatedReach,
              revision: sql`${campaigns.revision} + 1`,
              updatedAt: new Date(),
            })
            .where(eq(campaigns.id, live.id));
        }
      });
    }
  }

  const drafts = clusterAdsIntoCampaignDrafts(cachedFilteredAds);
  const existingRows = (
    await db
      .select()
      .from(campaigns)
      .where(
        and(eq(campaigns.projectId, projectId), eq(campaigns.brandId, brandId)),
      )
  ).filter(
    (row) => normalizeCampaignChannel(row.channel, "meta") === snapshotChannel,
  );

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

  const existingByNormName = new Map<
    string,
    Array<typeof campaigns.$inferSelect>
  >();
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
      draft.ads
        .map((a) => a.adArchiveId)
        .filter((x): x is string => Boolean(x)),
    );

    const nameCandidates = (existingByNormName.get(normDraftName) || []).filter(
      (row) => {
        if (assignedRowIds.has(row.id)) return false;
        if (row.sourceType === "manual") {
          if (draftAdIds.size === 0) return false;
          const rowAds = sanitizeAdsArray(
            readJsonb<unknown[]>(row.adsJson, []),
          );
          return rowAds.some(
            (a) => a.adArchiveId && draftAdIds.has(a.adArchiveId),
          );
        }
        return true;
      },
    );
    nameCandidates.sort((a, b) => {
      const protDiff =
        Number(!isPureAutoGroupedRow(b)) - Number(!isPureAutoGroupedRow(a));
      if (protDiff !== 0) return protDiff;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });
    let match = nameCandidates[0];

    if (!match && draftAdIds.size > 0) {
      const overlapping = existingRows
        .filter((row) => !assignedRowIds.has(row.id))
        .map((row) => {
          const rowAds = sanitizeAdsArray(
            readJsonb<unknown[]>(row.adsJson, []),
          );
          const overlapCount = rowAds.filter(
            (a) => a.adArchiveId && draftAdIds.has(a.adArchiveId),
          ).length;
          return { row, overlapCount };
        })
        .filter((entry) => entry.overlapCount > 0);

      overlapping.sort((a, b) => {
        const protDiff =
          Number(!isPureAutoGroupedRow(b.row)) -
          Number(!isPureAutoGroupedRow(a.row));
        if (protDiff !== 0) return protDiff;
        if (b.overlapCount !== a.overlapCount) {
          return b.overlapCount - a.overlapCount;
        }
        return a.row.createdAt.getTime() - b.row.createdAt.getTime();
      });
      match = overlapping[0]?.row;
    }

    if (match) {
      assignedRowIds.add(match.id);

      if (draftAdIds.size > 0 && isPureAutoGroupedRow(match)) {
        const subsumedDuplicates = existingRows.filter((row) => {
          if (row.id === match?.id || assignedRowIds.has(row.id)) return false;
          if (!isPureAutoGroupedRow(row)) return false;
          const rowAds = sanitizeAdsArray(
            readJsonb<unknown[]>(row.adsJson, []),
          );
          const rowAdIds = rowAds
            .map((a) => a.adArchiveId)
            .filter((x): x is string => Boolean(x));
          return (
            rowAdIds.length > 0 && rowAdIds.every((id) => draftAdIds.has(id))
          );
        });

        if (subsumedDuplicates.length > 0) {
          const merged = await mergeDuplicateRowsIntoSurvivor(
            db,
            wsId,
            projectId,
            brandId,
            match.id,
            subsumedDuplicates.map((d) => d.id),
            snapshotChannel,
          );
          if (merged.survivor) match = merged.survivor;
          mergedDuplicatesCount += merged.removedIds.length;
          const deletedSet = new Set(merged.removedIds);
          for (const removedId of merged.removedIds) {
            assignedRowIds.add(removedId);
          }
          for (let i = existingRows.length - 1; i >= 0; i--) {
            const candidate = existingRows[i];
            if (!candidate) continue;
            if (deletedSet.has(candidate.id)) {
              existingRows.splice(i, 1);
            } else if (candidate.id === match.id) {
              existingRows[i] = match;
            }
          }
        }
      }

      const rehydratedDraftAds = rehydrateAdsWithEnrichment(
        draft.ads,
        enrichmentMap,
        snapshotChannel,
      );

      // Short atomic FOR UPDATE transaction re-reading live locked_fields_json,
      // channel (P1.4), live EU enrichment (P0.4) & source_type
      const targetMatchId = match.id;
      let mergedSuccessfully = false;
      const updatedRow = await db.transaction(async (tx) => {
        const [live] = await tx
          .select()
          .from(campaigns)
          .where(
            and(
              eq(campaigns.id, targetMatchId),
              eq(campaigns.brandId, brandId),
            ),
          )
          .for("update")
          .limit(1);
        if (!live) return null;

        // P1.4: Revalidate live channel under lock — do not merge if channel changed concurrently
        if (
          normalizeCampaignChannel(live.channel, "meta") !== snapshotChannel
        ) {
          return null;
        }

        const locked = new Set(
          sanitizeLockedFields(readJsonb<unknown[]>(live.lockedFieldsJson, [])),
        );
        const isPureAuto = isPureAutoGroupedRow(live);
        const isProtected = !isPureAuto;

        let existingAds = sanitizeAdsArray(
          readJsonb<unknown[]>(live.adsJson, []),
        );
        if (isPureAuto) {
          existingAds = existingAds.filter((ad) => {
            const adId = ad.adArchiveId?.trim();
            if (!adId) return true;
            const ownerDraft = adIdToDraftNormName.get(adId);
            return !ownerDraft || ownerDraft === normDraftName;
          });
          if (filterIsActive) {
            existingAds = filterAdsByTopicFilter(
              existingAds,
              topicFilter,
            ).matched;
          }
        }

        // P0.4: Preserve newer live ad-level EU enrichment committed while sync
        // awaited external media caching (never clobber live enrichment with stale pre-read values).
        const mergedAds = mergeAdCards(existingAds, rehydratedDraftAds, {
          preserveExistingEnrichment: true,
        });

        const nextName =
          locked.has("name") || live.sourceType === "manual"
            ? live.name
            : draft.name;
        const nextObjective =
          locked.has("objective") ||
          (isProtected && Boolean(live.objective.trim()))
            ? live.objective
            : draft.objective;
        const nextTargetAudience =
          locked.has("targetAudience") ||
          (isProtected && Boolean(live.targetAudience.trim()))
            ? live.targetAudience
            : draft.targetAudience || live.targetAudience;
        const nextKeyMessage =
          locked.has("keyMessage") ||
          (isProtected && Boolean(live.keyMessage.trim()))
            ? live.keyMessage
            : draft.keyMessage || live.keyMessage;
        const nextCtaText =
          locked.has("ctaText") || (isProtected && Boolean(live.ctaText.trim()))
            ? live.ctaText
            : draft.ctaText || live.ctaText;
        const nextLandingUrl =
          locked.has("landingUrl") || (isProtected && Boolean(live.landingUrl))
            ? live.landingUrl
            : (draft.landingUrl ??
              (live.landingUrl && !isAdTrackerOrRedirectUrl(live.landingUrl)
                ? live.landingUrl
                : null));
        const nextStartDate =
          locked.has("startDate") || (isProtected && Boolean(live.startDate))
            ? live.startDate
            : (draft.startDate ?? live.startDate);

        const recomputedReach = computeAggregateEstimatedReach(mergedAds);
        const nextEstimatedReach = locked.has("estimatedReach")
          ? live.estimatedReach
          : isProtected && live.estimatedReach
            ? live.estimatedReach
            : isPureAuto
              ? recomputedReach
              : (recomputedReach ?? live.estimatedReach);

        const nextSourceType =
          live.sourceType === "manual" ? "hybrid" : live.sourceType;

        // P1.1: Generate mutation timestamp AFTER acquiring FOR UPDATE lock
        const mutationNow = new Date();
        const [saved] = await tx
          .update(campaigns)
          .set({
            name: nextName,
            objective: nextObjective,
            targetAudience: nextTargetAudience,
            keyMessage: nextKeyMessage,
            ctaText: nextCtaText,
            landingUrl: nextLandingUrl,
            startDate: nextStartDate,
            estimatedReach: nextEstimatedReach,
            sourceType: nextSourceType,
            adsJson: mergedAds,
            revision: sql`${campaigns.revision} + 1`,
            updatedAt: mutationNow,
          })
          .where(
            and(
              eq(campaigns.id, live.id),
              eq(campaigns.revision, live.revision),
            ),
          )
          .returning();

        return saved ?? null;
      });

      if (updatedRow) {
        const oldKey = normalizeBucketTitleKey(match.name);
        const newKey = normalizeBucketTitleKey(updatedRow.name);
        if (oldKey !== newKey) {
          const oldArr = (existingByNormName.get(oldKey) || []).filter(
            (r) => r.id !== targetMatchId,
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
              r.id === targetMatchId ? updatedRow : r,
            ),
          );
        }
        const idx = existingRows.findIndex((r) => r.id === targetMatchId);
        if (idx >= 0) existingRows[idx] = updatedRow;
        updatedCount++;
        mergedSuccessfully = true;
      }

      if (mergedSuccessfully) {
        continue;
      }
    }

    {
      const id = crypto.randomUUID();
      const rehydratedDraftAds = rehydrateAdsWithEnrichment(
        draft.ads,
        enrichmentMap,
        snapshotChannel,
      );
      const computedReach = computeAggregateEstimatedReach(rehydratedDraftAds);
      const combinedText = [
        draft.name,
        draft.objective,
        draft.keyMessage,
        draft.targetAudience,
        ...rehydratedDraftAds.map((a) => `${a.headline || ""} ${a.body || ""}`),
      ].join(" ");

      const insertNow = new Date();
      const [insertedRow] = await db
        .insert(campaigns)
        .values({
          id,
          projectId,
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
          format: inferCampaignFormatFromAds(
            rehydratedDraftAds,
            snapshotChannel,
          ),
          theme: inferCampaignThemeFromText(combinedText, snapshotChannel),
          targetSegment: inferTargetSegmentFromText(combinedText),
          provenance: "observed",
          confidenceScore: null,
          sourceCitationsJson: [],
          adsJson: rehydratedDraftAds,
          lockedFieldsJson: [],
          revision: 0,
          createdAt: insertNow,
          updatedAt: insertNow,
        })
        .returning();

      if (insertedRow) {
        assignedRowIds.add(insertedRow.id);
        existingRows.push(insertedRow);
        const list = existingByNormName.get(normDraftName) || [];
        list.push(insertedRow);
        existingByNormName.set(normDraftName, list);
        createdCount++;
      }
    }
  }

  const finalCampaigns =
    (await listBrandCampaigns(db, wsId, projectId, brandId, options)) || [];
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
 * Lock-Safe EU DSA Reach Enrichment Merge Helper (Rev 2.1 §5.4 TOCTOU #3 Fix)
 * Replaces legacy `treg/ad-details.ts:910` unprotected read-modify-write.
 * ========================================================================= */

export interface AdEuDsaEnrichmentPatch {
  euTotalReach?: number | null;
  euTargetSummary?: EuTargetSummary | null;
  euDemographics?: EuDemographics | null;
  displayFormat?: string | null;
  imageUrls?: string[];
  videoPreviewUrl?: string | null;
  landingUrl?: string | null;
}

/**
 * Atomic lock-safe merge of externally fetched Meta EU DSA ad details onto a
 * campaign row (`treg/ad-details.ts:910` fix):
 * - External HTTP fetches happen strictly BEFORE calling this helper.
 * - Acquires a short `FOR UPDATE` lock on `campaigns`, verifies channel is
 *   `"meta"` (channel-aware identity), merges ad-level metrics onto `ads_json`,
 *   re-reads live `locked_fields_json`, and updates `estimated_reach` ONLY if
 *   `"estimatedReach"` is still unlocked, incrementing `revision = revision + 1`.
 */
export async function applyCampaignEuReachEnrichment(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  campaignId: string,
  enrichedByAdArchiveId:
    | Map<string, AdEuDsaEnrichmentPatch>
    | Record<string, AdEuDsaEnrichmentPatch>,
  options?: { mediaCache?: MediaCachePort },
): Promise<{
  campaign: CampaignRecord;
  updatedEstimatedReach: boolean;
  mergedAdCount: number;
} | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const patchMap =
    enrichedByAdArchiveId instanceof Map
      ? enrichedByAdArchiveId
      : new Map(Object.entries(enrichedByAdArchiveId));

  const result = await db.transaction(async (tx) => {
    if (!(await getScopedBrand(tx, wsId, projectId, brandId))) {
      return null;
    }

    const rows = await tx
      .select()
      .from(campaigns)
      .where(
        and(
          eq(campaigns.id, campaignId),
          eq(campaigns.projectId, projectId),
          eq(campaigns.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const live = rows[0];
    if (!live) return null;

    if (normalizeCampaignChannel(live.channel, "meta") !== "meta") {
      throw new Error(
        `Meta EU DSA reach enrichment only applies to Meta campaigns (campaign "${live.name}" is on channel "${live.channel}").`,
      );
    }

    const currentAds = sanitizeAdsArray(readJsonb<unknown[]>(live.adsJson, []));
    let mergedAdCount = 0;

    const updatedAds: CampaignAdCard[] = currentAds.map((ad) => {
      if (!ad.adArchiveId) return ad;
      const details =
        patchMap.get(makeChannelArchiveKey("meta", ad.adArchiveId)) ??
        patchMap.get(ad.adArchiveId);
      if (!details) return ad;
      mergedAdCount += 1;

      return {
        ...ad,
        ...(details.euTotalReach !== null && details.euTotalReach !== undefined
          ? { euTotalReach: details.euTotalReach }
          : {}),
        ...(details.euTargetSummary
          ? { euTargetSummary: details.euTargetSummary }
          : {}),
        ...(details.euDemographics
          ? { euDemographics: details.euDemographics }
          : {}),
        displayFormat: ad.displayFormat || details.displayFormat || undefined,
        imageUrls:
          ad.imageUrls && ad.imageUrls.length > 0
            ? ad.imageUrls
            : details.imageUrls && details.imageUrls.length > 0
              ? details.imageUrls
              : undefined,
        videoPreviewUrl:
          ad.videoPreviewUrl || details.videoPreviewUrl || undefined,
        landingUrl: ad.landingUrl || details.landingUrl || undefined,
      };
    });

    const recomputedReach = computeAggregateEstimatedReach(updatedAds);
    const liveLocked = sanitizeLockedFields(
      readJsonb<unknown[]>(live.lockedFieldsJson, []),
    );
    const isReachLocked = liveLocked.includes("estimatedReach");
    const updatedEstimatedReach = Boolean(recomputedReach) && !isReachLocked;
    const nextEstimatedReach = updatedEstimatedReach
      ? recomputedReach
      : live.estimatedReach;

    const [saved] = await tx
      .update(campaigns)
      .set({
        adsJson: updatedAds,
        estimatedReach: nextEstimatedReach,
        revision: sql`${campaigns.revision} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(eq(campaigns.id, live.id), eq(campaigns.revision, live.revision)),
      )
      .returning();

    if (!saved) {
      throw new RevisionConflictError(
        "Campaign changed concurrently during EU reach enrichment merge.",
        { campaignId },
      );
    }

    return { saved, updatedEstimatedReach, mergedAdCount };
  });

  if (!result) return null;
  const hydrated = await hydrateCampaignsWithOffers(
    db,
    wsId,
    [result.saved],
    options?.mediaCache,
  );
  const campaign = hydrated[0];
  if (!campaign) return null;

  return {
    campaign,
    updatedEstimatedReach: result.updatedEstimatedReach,
    mergedAdCount: result.mergedAdCount,
  };
}

/* =========================================================================
 * F1A Cross-Bank Campaigns Query (workspace-scoped)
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
  return [...new Set(arr.map((v) => String(v || "").trim()).filter(Boolean))];
}

export async function queryProjectCampaigns(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  filters: CrossBankCampaignFilters = {},
  options: { now?: Date; mediaCache?: MediaCachePort } = {},
): Promise<CrossBankCampaignsResult | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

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
    (CAMPAIGN_CHANNELS as readonly string[]).includes(c.toLowerCase()),
  ) as CampaignChannel[];
  const requestedThemes = parseListFilter(filters.theme).filter((t) =>
    (CAMPAIGN_THEMES as readonly string[]).includes(t.toLowerCase()),
  ) as CampaignTheme[];
  const requestedSegments = parseListFilter(filters.targetSegment).filter((s) =>
    (CAMPAIGN_TARGET_SEGMENTS as readonly string[]).includes(s.toLowerCase()),
  ) as CampaignTargetSegment[];
  const requestedFormats = parseListFilter(filters.format).filter((f) =>
    (CAMPAIGN_FORMATS as readonly string[]).includes(f.toLowerCase()),
  ) as CampaignFormat[];
  const requestedCountry = filters.country
    ? normalizeCountryCode(filters.country, "")
    : null;
  const requestedStatus =
    filters.status &&
    ["active", "draft", "paused", "ended"].includes(
      filters.status.toLowerCase(),
    )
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
          .where(
            and(
              eq(campaigns.projectId, projectId),
              inArray(campaigns.brandId, effectiveBrandIds),
            ),
          )
          .orderBy(desc(campaigns.updatedAt))
      : [];

  const hydrated = await hydrateCampaignsWithOffers(
    db,
    wsId,
    rawRows,
    options.mediaCache,
  );

  const filteredRecords = hydrated.filter((c) => {
    if (
      requestedChannels.length > 0 &&
      !requestedChannels.includes(c.channel)
    ) {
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
      (a) =>
        a.longevity.daysLive !== null && a.longevity.daysLive >= minDaysLive,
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
 * Uses JSONB `jsonb_array_length(locked_fields_json) = 0` + FOR UPDATE + revision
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
    details?: Record<string, unknown>,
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
  const locked = sanitizeLockedFields(
    readJsonb<unknown[]>(row.lockedFieldsJson, []),
  );
  if (locked.length > 0) {
    return {
      protected: true,
      reason: `Campaign "${row.name}" has human-locked field(s): ${locked.join(", ")}.`,
    };
  }
  return { protected: false, reason: "" };
}

export async function ingestBrandActivations(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  activations: BrandActivationDraftInput[],
  options: CampaignMutationOptions = {},
): Promise<BrandActivationIngestResult | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const scoped = await getScopedBrand(db, wsId, projectId, brandId);
  if (!scoped) return null;

  if (!Array.isArray(activations) || activations.length === 0) {
    throw new CampaignActivationError(
      "INVALID_INPUT",
      "At least one brand activation draft is required.",
      400,
    );
  }

  const projectCountry = normalizeCountryCode(scoped.project.country, "FR");

  const validatedItems = activations.map((item, idx) => {
    const name = String(item.name || "")
      .trim()
      .slice(0, 160);
    if (!name) {
      throw new CampaignActivationError(
        "INVALID_INPUT",
        `Activation #${idx + 1} is missing a campaign name.`,
        400,
      );
    }

    const channelRaw = String(item.channel || "")
      .trim()
      .toLowerCase();
    if (!isActivationChannel(channelRaw)) {
      throw new CampaignActivationError(
        "INVALID_CHANNEL",
        `Activation #${idx + 1} ("${name}") has invalid channel "${item.channel}". Allowed off-platform activation channels: ${ACTIVATION_CHANNELS.join(", ")}.`,
        400,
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
        400,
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
        400,
      );
    }

    let landingUrl: string | null = null;
    if (
      item.landingUrl !== undefined &&
      item.landingUrl !== null &&
      String(item.landingUrl).trim() !== ""
    ) {
      const safe = sanitizeHttpUrl(item.landingUrl);
      if (!safe) {
        throw new CampaignActivationError(
          "INVALID_URL",
          `Activation #${idx + 1} ("${name}") has an invalid landingUrl.`,
          400,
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
          body:
            String(item.keyMessage || "")
              .trim()
              .slice(0, 320) || null,
          ctaText:
            String(item.ctaText || "")
              .trim()
              .slice(0, 80) || null,
          platforms: [channel],
          startDate: item.startDate
            ? String(item.startDate).trim().slice(0, 40)
            : null,
          snapshotUrl: citations[0]?.url || null,
          displayFormat:
            defaultFormatForActivationChannel(channel).toUpperCase(),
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
            defaultFormatForActivationChannel(channel),
          )
        : defaultFormatForActivationChannel(channel),
      theme: item.theme
        ? normalizeCampaignTheme(item.theme, "brand_sponsoring")
        : inferCampaignThemeFromText(combinedText, channel),
      targetSegment: item.targetSegment
        ? normalizeCampaignTargetSegment(item.targetSegment, "general_brand")
        : inferTargetSegmentFromText(combinedText),
      objective: String(item.objective || "")
        .trim()
        .slice(0, 160),
      targetAudience: String(item.targetAudience || "")
        .trim()
        .slice(0, 400),
      keyMessage: String(item.keyMessage || "")
        .trim()
        .slice(0, 600),
      ctaText: String(item.ctaText || "")
        .trim()
        .slice(0, 80),
      landingUrl,
      startDate: item.startDate
        ? String(item.startDate).trim().slice(0, 40)
        : null,
      endDate: item.endDate ? String(item.endDate).trim().slice(0, 40) : null,
      estimatedReach: item.estimatedReach
        ? String(item.estimatedReach).trim().slice(0, 80)
        : null,
      confidenceScore: item.confidenceScore,
      sourceCitations: citations,
      ads,
    };
  });

  // Pre-cache media OUTSIDE DB transactions (skipped when autoCacheMedia === false, e.g. Agent Hub PATs!)
  const preparedItems = await Promise.all(
    validatedItems.map(async (item) => {
      if (
        item.ads.length > 0 &&
        shouldAutoCacheMedia(options) &&
        options.mediaCache
      ) {
        const res = await options.mediaCache.cacheCampaignAdsMedia({
          workspaceId: wsId,
          channel: item.channel,
          ads: item.ads,
        });
        return { ...item, ads: res.ads };
      }
      return item;
    }),
  );

  const createdIds: string[] = [];
  const updatedIds: string[] = [];
  const skippedLocked: BrandActivationIngestResult["skippedLocked"] = [];
  const now = new Date();

  for (const item of preparedItems) {
    const existingRows = await db
      .select()
      .from(campaigns)
      .where(
        and(eq(campaigns.projectId, projectId), eq(campaigns.brandId, brandId)),
      );

    let targetRow: typeof campaigns.$inferSelect | undefined;
    if (item.campaignId) {
      targetRow = existingRows.find((r) => r.id === item.campaignId);
      if (!targetRow) {
        throw new CampaignActivationError(
          "NOT_FOUND",
          `Target campaign "${item.campaignId}" not found for this brand.`,
          404,
        );
      }
    } else {
      const normName = normalizeBucketTitleKey(item.name);
      targetRow = existingRows.find(
        (r) => normalizeBucketTitleKey(r.name) === normName,
      );
    }

    if (targetRow) {
      const targetId = targetRow.id;
      const outcome = await db.transaction(async (tx) => {
        const [live] = await tx
          .select()
          .from(campaigns)
          .where(
            and(eq(campaigns.id, targetId), eq(campaigns.brandId, brandId)),
          )
          .for("update")
          .limit(1);
        if (!live) {
          throw new CampaignActivationError(
            "NOT_FOUND",
            `Target campaign "${targetId}" not found for this brand.`,
            404,
          );
        }

        const protection = isCampaignHumanProtected(live);
        if (protection.protected) {
          return {
            status: "locked" as const,
            reason: protection.reason,
          };
        }

        // Atomic Postgres JSONB guard (Rev 2.1 §4.2 replacing legacy `= "[]"`):
        const updatedRes = await tx
          .update(campaigns)
          .set({
            name: item.name,
            channel: item.channel,
            country: item.country,
            format: item.format,
            theme: item.theme,
            targetSegment: item.targetSegment,
            objective: item.objective || live.objective,
            targetAudience: item.targetAudience || live.targetAudience,
            keyMessage: item.keyMessage || live.keyMessage,
            ctaText: item.ctaText || live.ctaText,
            landingUrl: item.landingUrl ?? live.landingUrl,
            startDate: item.startDate ?? live.startDate,
            endDate: item.endDate ?? live.endDate,
            estimatedReach: item.estimatedReach ?? live.estimatedReach,
            provenance: "inferred",
            confidenceScore: item.confidenceScore,
            sourceCitationsJson: item.sourceCitations,
            ...(item.ads.length > 0 ? { adsJson: item.ads } : {}),
            revision: sql`${campaigns.revision} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(campaigns.id, live.id),
              eq(campaigns.brandId, brandId),
              eq(campaigns.status, "draft"),
              eq(campaigns.revision, live.revision),
              sql`jsonb_array_length(${campaigns.lockedFieldsJson}) = 0`,
            ),
          )
          .returning({ id: campaigns.id });

        if (updatedRes.length === 0) {
          return {
            status: "locked" as const,
            reason: `Campaign "${live.name}" became human-locked or non-draft concurrently.`,
          };
        }
        return { status: "updated" as const, id: live.id };
      });

      if (outcome.status === "locked") {
        skippedLocked.push({
          name: item.name,
          existingCampaignId: targetId,
          code: "HUMAN_LOCKED",
          reason: outcome.reason,
        });
      } else {
        updatedIds.push(outcome.id);
      }
      continue;
    }

    const id = crypto.randomUUID();
    await db.insert(campaigns).values({
      id,
      projectId,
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
      sourceCitationsJson: item.sourceCitations,
      adsJson: item.ads,
      lockedFieldsJson: [],
      revision: 0,
      createdAt: now,
      updatedAt: now,
    });
    createdIds.push(id);
  }

  if (
    createdIds.length === 0 &&
    updatedIds.length === 0 &&
    skippedLocked.length > 0
  ) {
    throw new CampaignActivationError(
      "HUMAN_LOCKED",
      skippedLocked[0]?.reason ?? "Campaign is human-locked.",
      409,
      { skippedLocked },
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
    (
      await hydrateCampaignsWithOffers(
        db,
        wsId,
        touchedRows,
        options.mediaCache,
      )
    ).map((c) => [c.id, c]),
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
