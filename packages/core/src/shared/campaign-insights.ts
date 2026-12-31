import type {
  CampaignChannel,
  CampaignFormat,
  CampaignProvenance,
  CampaignSourceType,
  CampaignTargetSegment,
  CampaignTheme,
} from "./campaign-taxonomy.js";
import type { LibraryCitation } from "./libraries-types.js";
import type { EuDemographics, EuTargetSummary } from "./types.js";
import { sanitizeHttpUrl } from "./url-sanitize.js";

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
  projectId: string;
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
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export type CampaignIntent =
  "App Acquisition" | "Promo / Offer" | "Product Education" | "Brand Awareness";

export type AggressivenessLevel = "Low" | "Medium" | "High";

export type LongevityTier =
  "proven_winner" | "scaling" | "fresh_test" | "unknown";

export type CampaignSortKey = "variants" | "longevity" | "eu_reach" | "recent";

export interface CpmBounds {
  cpmMinEur: number;
  cpmMaxEur: number;
}

export const DEFAULT_CPM_BOUNDS: CpmBounds = {
  cpmMinEur: 6,
  cpmMaxEur: 14,
};

export const EU_REACH_FREQ_MIN = 1.5;
export const EU_REACH_FREQ_MAX = 2.2;
export const CPM_BOUNDS_STORAGE_KEY = "marketing_benchmark_cpm_bounds_v1";

export interface CreativeVariantCluster {
  clusterKey: string;
  representative: CampaignAdCard;
  variantCount: number;
  metaCollationCount: number | null;
  earliestStartDate: string | null;
  latestStartDate: string | null;
  platforms: string[];
  imageUrls: string[];
  videoPreviewUrl: string | null;
  displayFormat: string | null;
  bestImpressionRank: number | null;
  euTotalReach: number | null;
  euTargetSummary: EuTargetSummary | null;
  euDemographics: EuDemographics | null;
  variants: CampaignAdCard[];
}

export interface AggressivenessSignals {
  variantCount: number;
  variantScore: 0 | 1 | 2;
  recentLaunchCount14d: number;
  velocityScore: 0 | 1 | 2;
  platformCount: number;
  platforms: string[];
  channelScore: 0 | 1 | 2;
  hasDirectResponseCta: boolean;
  hasPromoUrgency: boolean;
  primaryCta: string | null;
  directResponseScore: 0 | 1 | 2;
}

export interface AggressivenessInsight {
  level: AggressivenessLevel;
  score: number;
  maxScore: 8;
  reasons: string[];
  signals: AggressivenessSignals;
}

export interface LongevityInsight {
  earliestStartDate: string | null;
  latestStartDate: string | null;
  daysLive: number | null;
  tier: LongevityTier;
  label: string;
  topImpressionRank: number | null;
}

export interface EuInvestmentEstimate {
  euTotalReach: number;
  lowEur: number;
  highEur: number;
  cpmMinEur: number;
  cpmMaxEur: number;
  freqMin: number;
  freqMax: number;
  disclaimer: string;
}

export interface AnalyzedCampaign {
  campaign: CampaignRecord;
  clusters: CreativeVariantCluster[];
  rawAdCount: number;
  uniqueCreativeCount: number;
  platforms: string[];
  intent: CampaignIntent;
  intentReason: string;
  aggressiveness: AggressivenessInsight;
  longevity: LongevityInsight;
  euTotalReach: number | null;
  clustersWithReach: number;
  euTargetSummary: EuTargetSummary | null;
  euDemographics: EuDemographics | null;
  investmentEstimate: EuInvestmentEstimate | null;
  previewMedia: Array<{
    url: string;
    displayFormat: string | null;
    isVideo: boolean;
  }>;
  hasAnyAdArchiveId: boolean;
}

export interface CampaignPortfolioSummary {
  activeCampaignCount: number;
  totalCampaignCount: number;
  uniqueCreativeCount: number;
  rawAdCount: number;
  longestRunning: {
    campaignId: string;
    campaignName: string;
    daysLive: number;
  } | null;
  overallAggressiveness: AggressivenessLevel;
  totalEuReach: number | null;
  campaignsWithReachCount: number;
  totalInvestmentEstimate: EuInvestmentEstimate | null;
}

const AD_TRACKER_HOST_SUFFIXES = [
  "doubleclick.net",
  "dartsearch.net",
  "googleadservices.com",
  "googlesyndication.com",
  "adservice.google.com",
  "google-analytics.com",
  "facebook.com",
  "fb.me",
  "fb.com",
  "meta.com",
  "instagram.com",
  "threads.net",
  "adnxs.com",
  "adsrvr.org",
  "criteo.com",
  "criteo.net",
  "taboola.com",
  "outbrain.com",
  "adform.net",
  "smartadserver.com",
  "sizmek.com",
  "serving-sys.com",
  "flashtalking.com",
  "innovid.com",
  "mediamath.com",
  "weborama.fr",
  "weborama.com",
  "eulerian.net",
  "commander1.com",
  "tagcommander.com",
  "awin1.com",
  "tradedoubler.com",
  "effiliation.com",
  "linksynergy.com",
  "adjust.com",
  "branch.io",
  "bnc.lt",
  "app.link",
  "onelink.me",
  "appsflyer.com",
  "bit.ly",
  "tinyurl.com",
  "t.co",
  "ow.ly",
  "rb.gy",
  "cutt.ly",
  "rebrand.ly",
  "lnkd.in",
  "goo.gl",
  "shorturl.at",
  "buff.ly",
];

const TRACKER_SUBDOMAIN_PREFIX_RE =
  /^(?:ad|clk|click|trk|track|tracker|redir|redirect)\./i;

const TRACKER_PATH_RE =
  /(?:^|\/)(?:ddm\/(?:trackclk|clk|jump|activity)|trackclk|clicktrack|adclick|aclk|pcs\/click|l\.php|clk|redir|redirect|track)(?:\/|$|\?)/i;

const SEMICOLON_TRACKING_RE = /;\s*[a-z0-9_.-]+=/i;

const TRACKING_TOKEN_RE =
  /\b(?:dc_trk_aid|dc_trk_cid|dc_lat|dc_rdid|utm_source|utm_medium|utm_campaign|utm_term|utm_content|fbclid|gclid|msclkid|click_id|ad_id|adset_id)\b/i;

const GENERIC_CAMPAIGN_TITLES = new Set([
  "meta",
  "facebook",
  "fb",
  "instagram",
  "ig",
  "threads",
  "meta ads",
  "facebook ads",
  "instagram ads",
  "ad",
  "ads",
  "sponsored",
  "sponsorise",
  "home",
  "accueil",
  "index",
  "default",
  "landing",
  "lp",
  "redirect",
  "click",
  "link",
  "l",
  "l php",
  "untitled",
  "unknown",
  "n a",
  "na",
  "none",
  "fr",
  "en",
  "de",
  "es",
  "it",
  "page",
  "view",
  "details",
  "web",
  "site",
  "app",
  "go",
  "out",
  "track",
  "promo",
]);

const DOMAIN_OR_URL_TOKEN_RE =
  /(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(\/[^\s|—–,;<>]*)?/gi;

const LEADING_DECORATION_RE =
  /^(?:\uFE0F|\u200D|[\s\p{Extended_Pictographic}\p{Emoji_Presentation}•·*►▶\-–—|:])+/u;

const TRAILING_DECORATION_RE =
  /(?:\uFE0F|\u200D|[\s\p{Extended_Pictographic}\p{Emoji_Presentation}.,:;!?…\-–—|:])+$/u;

const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;

function normalizeCopyKey(text: string | null | undefined): string {
  return String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeBucketTitleKey(
  name: string | null | undefined,
): string {
  const norm = normalizeCopyKey(name);
  return norm ? norm.replace(/\s+/g, "_") : "general_brand_ads";
}

function hostMatchesSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

export function isOpaqueOrNumericToken(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/^[\d\s._-]+$/.test(trimmed)) return true;
  if (/^[A-Za-z]{1,3}\d{5,}(?:[._-][A-Za-z0-9]+)*$/.test(trimmed)) return true;
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  if (/^[0-9a-f]{10,}$/i.test(trimmed)) return true;
  if (!/\s/.test(trimmed) && trimmed.length >= 10) {
    const digitCount = (trimmed.match(/\d/g) || []).length;
    if (digitCount >= 5 && /^[A-Za-z0-9._-]+$/.test(trimmed)) return true;
  }
  return false;
}

function isTrackerHostString(host: string): boolean {
  const cleanHost = host.toLowerCase().replace(/^www\./, "");
  return (
    AD_TRACKER_HOST_SUFFIXES.some((suffix) =>
      hostMatchesSuffix(cleanHost, suffix),
    ) || TRACKER_SUBDOMAIN_PREFIX_RE.test(cleanHost)
  );
}

export function containsEmbeddedTrackerHost(
  text: string | null | undefined,
): boolean {
  if (!text || typeof text !== "string") return false;
  DOMAIN_OR_URL_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null = DOMAIN_OR_URL_TOKEN_RE.exec(text);
  while (match !== null) {
    const fullToken = match[0];
    const host = match[1] || "";
    const pathPart = match[2] || "";
    if (
      isTrackerHostString(host) ||
      (pathPart && TRACKER_PATH_RE.test(pathPart)) ||
      SEMICOLON_TRACKING_RE.test(fullToken) ||
      TRACKING_TOKEN_RE.test(fullToken)
    ) {
      return true;
    }
    match = DOMAIN_OR_URL_TOKEN_RE.exec(text);
  }
  return false;
}

export function sanitizeCampaignFallbackText(
  raw: string | null | undefined,
): string {
  if (!raw || typeof raw !== "string") return "";
  let text = raw
    .replace(HTML_TAG_RE, " ")
    .replace(/[<>]/g, " ")
    .replace(/\{\{[^}]+\}\}/g, " ")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\bwww\.\S+/gi, " ");

  text = text.replace(
    DOMAIN_OR_URL_TOKEN_RE,
    (fullToken, host: string, pathPart?: string) => {
      if (
        isTrackerHostString(host || "") ||
        (pathPart && TRACKER_PATH_RE.test(pathPart)) ||
        SEMICOLON_TRACKING_RE.test(fullToken) ||
        TRACKING_TOKEN_RE.test(fullToken)
      ) {
        return " ";
      }
      return fullToken;
    },
  );

  text = text.replace(/\S*;\s*[a-z0-9_.-]+=\S*/gi, " ");
  text = text.replace(
    /\b(?:dc_trk_aid|dc_trk_cid|dc_lat|dc_rdid|utm_[a-z]+|fbclid|gclid|msclkid|click_id)=\S*/gi,
    " ",
  );

  text = text.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "",
  );

  return text
    .replace(/\s+/g, " ")
    .replace(LEADING_DECORATION_RE, "")
    .replace(TRAILING_DECORATION_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isAdTrackerOrRedirectUrl(
  url: string | null | undefined,
): boolean {
  const safe = sanitizeHttpUrl(url);
  if (!safe) return false;
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (isTrackerHostString(host)) {
      return true;
    }
    const pathAndQuery = `${parsed.pathname}${parsed.search}`;
    if (
      TRACKER_PATH_RE.test(parsed.pathname) ||
      SEMICOLON_TRACKING_RE.test(parsed.pathname) ||
      TRACKING_TOKEN_RE.test(parsed.pathname) ||
      SEMICOLON_TRACKING_RE.test(pathAndQuery)
    ) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export function isCleanCampaignTitleCandidate(
  raw: string | null | undefined,
): boolean {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length < 3) return false;
  if (HTML_TAG_RE.test(trimmed)) {
    HTML_TAG_RE.lastIndex = 0;
    return false;
  }
  HTML_TAG_RE.lastIndex = 0;
  if (/\{\{[^}]+\}\}/.test(trimmed)) return false;
  if (/https?:\/\//i.test(trimmed) || /\bwww\./i.test(trimmed)) return false;
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/.*)?$/i.test(trimmed)) return false;
  if (containsEmbeddedTrackerHost(trimmed)) return false;
  if (
    trimmed.includes(";") ||
    SEMICOLON_TRACKING_RE.test(trimmed) ||
    TRACKING_TOKEN_RE.test(trimmed) ||
    /\b[a-z0-9_-]{2,}=[^\s]*/i.test(trimmed)
  ) {
    return false;
  }
  if (isOpaqueOrNumericToken(trimmed)) return false;

  const norm = normalizeCopyKey(trimmed);
  if (!norm || norm.length < 3) return false;
  if (/^\d[\d\s]*$/.test(norm)) return false;
  if (GENERIC_CAMPAIGN_TITLES.has(norm)) return false;

  const words = norm.split(" ").filter(Boolean);
  if (
    words.length > 0 &&
    words.every(
      (w) => isOpaqueOrNumericToken(w) || GENERIC_CAMPAIGN_TITLES.has(w),
    )
  ) {
    return false;
  }

  return true;
}

function parseValidDateMs(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function normalizePlatformName(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "_");
}

function sortByDateAsc(dates: string[]): string[] {
  return [...dates].sort((a, b) => {
    const ams = parseValidDateMs(a);
    const bms = parseValidDateMs(b);
    if (ams !== null && bms !== null) return ams - bms;
    return a.localeCompare(b);
  });
}

function pickBestRepresentative(ads: CampaignAdCard[]): CampaignAdCard {
  const scored = ads.map((ad, idx) => {
    let score = 0;
    if (
      typeof ad.euTotalReach === "number" &&
      Number.isFinite(ad.euTotalReach)
    ) {
      score += ad.euTotalReach > 0 ? 1000 : 500;
    }
    if (ad.imageUrls && ad.imageUrls.length > 0) score += 100;
    if (ad.videoPreviewUrl) score += 80;
    if (ad.landingUrl && !isAdTrackerOrRedirectUrl(ad.landingUrl)) score += 40;
    if (isCleanCampaignTitleCandidate(ad.headline)) score += 20;
    else if (ad.headline) score += 5;
    if (ad.body) score += 10;
    if (typeof ad.impressionRank === "number" && ad.impressionRank > 0) {
      score += Math.max(0, 50 - ad.impressionRank);
    }
    return { ad, score, idx };
  });
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const first = scored[0];
  if (!first) {
    throw new Error("pickBestRepresentative requires a non-empty array.");
  }
  return first.ad;
}

export function deduplicateCampaignAds(
  ads: CampaignAdCard[],
): CreativeVariantCluster[] {
  const buckets = new Map<string, CampaignAdCard[]>();

  ads.forEach((ad, idx) => {
    let key: string;
    if (ad.collationId?.trim()) {
      key = `collation:${ad.collationId.trim()}`;
    } else {
      const h = normalizeCopyKey(ad.headline);
      const b = normalizeCopyKey(ad.body);
      const c = normalizeCopyKey(ad.ctaText);
      if (h || b || c) {
        key = `copy:${h}|${b}|${c}`;
      } else {
        key = `single:${ad.adArchiveId || idx}`;
      }
    }
    const list = buckets.get(key) || [];
    list.push(ad);
    buckets.set(key, list);
  });

  const clusters: CreativeVariantCluster[] = [];

  for (const [clusterKey, variants] of buckets.entries()) {
    const sortedVariants = [...variants].sort((a, b) => {
      const rankA = a.impressionRank ?? Number.POSITIVE_INFINITY;
      const rankB = b.impressionRank ?? Number.POSITIVE_INFINITY;
      if (rankA !== rankB) return rankA - rankB;
      const msA = parseValidDateMs(a.startDate) ?? 0;
      const msB = parseValidDateMs(b.startDate) ?? 0;
      return msB - msA;
    });

    const representative = pickBestRepresentative(sortedVariants);
    const validDates = sortByDateAsc(
      sortedVariants
        .map((v) => v.startDate)
        .filter((d): d is string => Boolean(d && parseValidDateMs(d) !== null)),
    );

    const platformSet = new Set<string>();
    const imageSet = new Set<string>();
    let videoPreviewUrl: string | null = null;
    let displayFormat: string | null = null;
    let bestImpressionRank: number | null = null;
    let metaCollationCount: number | null = null;
    let euTotalReach: number | null = null;
    let euTargetSummary: EuTargetSummary | null = null;
    let euDemographics: EuDemographics | null = null;

    for (const v of sortedVariants) {
      for (const p of v.platforms || []) {
        const norm = normalizePlatformName(p);
        if (norm) platformSet.add(norm);
      }
      for (const img of v.imageUrls || []) {
        if (imageSet.size < 8) imageSet.add(img);
      }
      if (!videoPreviewUrl && v.videoPreviewUrl) {
        videoPreviewUrl = v.videoPreviewUrl;
      }
      if (!displayFormat && v.displayFormat) {
        displayFormat = v.displayFormat;
      }
      if (
        typeof v.impressionRank === "number" &&
        Number.isFinite(v.impressionRank) &&
        v.impressionRank > 0
      ) {
        bestImpressionRank =
          bestImpressionRank === null
            ? v.impressionRank
            : Math.min(bestImpressionRank, v.impressionRank);
      }
      if (
        typeof v.collationCount === "number" &&
        Number.isFinite(v.collationCount) &&
        v.collationCount > 0
      ) {
        metaCollationCount =
          metaCollationCount === null
            ? v.collationCount
            : Math.max(metaCollationCount, v.collationCount);
      }
      if (
        typeof v.euTotalReach === "number" &&
        Number.isFinite(v.euTotalReach) &&
        v.euTotalReach >= 0
      ) {
        if (euTotalReach === null || v.euTotalReach > euTotalReach) {
          euTotalReach = v.euTotalReach;
          if (v.euTargetSummary) euTargetSummary = v.euTargetSummary;
          if (v.euDemographics) euDemographics = v.euDemographics;
        }
      } else {
        if (!euTargetSummary && v.euTargetSummary)
          euTargetSummary = v.euTargetSummary;
        if (!euDemographics && v.euDemographics)
          euDemographics = v.euDemographics;
      }
    }

    clusters.push({
      clusterKey,
      representative,
      variantCount: sortedVariants.length,
      metaCollationCount,
      earliestStartDate: validDates[0] || null,
      latestStartDate: validDates[validDates.length - 1] || null,
      platforms: [...platformSet].sort(),
      imageUrls: [...imageSet],
      videoPreviewUrl,
      displayFormat,
      bestImpressionRank,
      euTotalReach,
      euTargetSummary,
      euDemographics,
      variants: sortedVariants,
    });
  }

  clusters.sort((a, b) => {
    const rankA = a.bestImpressionRank ?? Number.POSITIVE_INFINITY;
    const rankB = b.bestImpressionRank ?? Number.POSITIVE_INFINITY;
    if (rankA !== rankB) return rankA - rankB;
    if (b.variantCount !== a.variantCount)
      return b.variantCount - a.variantCount;
    const msA =
      parseValidDateMs(a.earliestStartDate) ?? Number.POSITIVE_INFINITY;
    const msB =
      parseValidDateMs(b.earliestStartDate) ?? Number.POSITIVE_INFINITY;
    return msA - msB;
  });

  return clusters;
}

const APP_STORE_URL_RE =
  /(?:play\.google\.com\/store\/apps|apps\.apple\.com|itunes\.apple\.com|onelink\.me|app\.adjust\.com|app\.link)/i;
const APP_INSTALL_CTA_RE =
  /\b(install\s*now|installer|t[ée]l[ée]charger|download|get\s*app|use\s*app|ouvrir\s*l['’]app)\b/i;
const APP_INSTALL_COPY_RE =
  /\b(t[ée]l[ée]chargez?\s+l['’]app|download\s+the\s+app|sur\s+l['’]app\s*store|sur\s+google\s+play|appli\s+mobile)\b/i;

const PROMO_OFFER_RE =
  /\b(offert|offerts|bienvenue|bonus|prime|cashback|parrainage|pink\s*weekend|promo|promotion|remise|r[ée]duction|jusqu['’][àa]\s*\d+\s*€|\d+\s*€\s*offerts?|0\s*€|gratuit[es]?|offre\s+limit[ée]e|limited\s+time)\b/i;

const PRODUCT_EDUCATION_RE =
  /\b(pea|per\b|assurance[- ]vie|livret|[ée]pargne|bourse|etf|cr[ée]dit|pr[êe]t|immobilier|carte\s+ultim|carte\s+metal|compte\s+pro|trading|placement|investir|investissement|comment\s+[çc]a\s+marche|d[ée]couvrez|d[ée]couvrir|fonctionnalit[ée]s?|guide)\b/i;

const DIRECT_RESPONSE_CTA_RE =
  /\b(install\s*now|installer|t[ée]l[ée]charger|download|en\s+profiter|j['’]en\s+profite|ouvrir\s+un\s+compte|sign\s*up|s['’]inscrire|get\s*offer|shop\s*now|apply\s*now|commencer|ouvrir|souscrire)\b/i;

export function classifyCampaignIntent(
  campaign: Pick<
    CampaignRecord,
    | "name"
    | "objective"
    | "keyMessage"
    | "ctaText"
    | "landingUrl"
    | "linkedOffers"
  >,
  ads: CampaignAdCard[],
): { intent: CampaignIntent; reason: string } {
  const allUrls = [
    campaign.landingUrl || "",
    ...ads.map((a) => a.landingUrl || ""),
  ].filter(Boolean);
  const allCtas = [
    campaign.ctaText || "",
    ...ads.map((a) => a.ctaText || ""),
  ].filter(Boolean);
  const combinedCopy = [
    campaign.name,
    campaign.objective,
    campaign.keyMessage,
    ...ads.map((a) => `${a.headline || ""} ${a.body || ""}`),
  ]
    .join(" ")
    .trim();

  const hasAppUrl = allUrls.some((u) => APP_STORE_URL_RE.test(u));
  const hasAppCta = allCtas.some((c) => APP_INSTALL_CTA_RE.test(c));
  const hasAppCopy = APP_INSTALL_COPY_RE.test(combinedCopy);

  if (hasAppUrl || hasAppCta) {
    const why = [
      hasAppUrl ? "App Store / Play Store URL" : null,
      hasAppCta
        ? `CTA "${allCtas.find((c) => APP_INSTALL_CTA_RE.test(c))}"`
        : null,
    ]
      .filter(Boolean)
      .join(" + ");
    return { intent: "App Acquisition", reason: why };
  }
  if (hasAppCopy) {
    return { intent: "App Acquisition", reason: "Mobile app download copy" };
  }

  if (PROMO_OFFER_RE.test(combinedCopy)) {
    return {
      intent: "Promo / Offer",
      reason: "Promotional bonus, cashback, or €0/discount copy",
    };
  }

  if (
    campaign.linkedOffers &&
    campaign.linkedOffers.length > 0 &&
    allCtas.some((c) => DIRECT_RESPONSE_CTA_RE.test(c))
  ) {
    return {
      intent: "Promo / Offer",
      reason: "Linked offer with direct-response CTA",
    };
  }

  if (PRODUCT_EDUCATION_RE.test(combinedCopy)) {
    return {
      intent: "Product Education",
      reason:
        "Product & feature positioning copy (e.g. savings, investing, cards)",
    };
  }

  return {
    intent: "Brand Awareness",
    reason:
      "General brand positioning without direct promo or app-install trigger",
  };
}

export function computeAggressiveness(
  campaign: Pick<CampaignRecord, "name" | "keyMessage" | "ctaText">,
  ads: CampaignAdCard[],
  now: Date = new Date(),
): AggressivenessInsight {
  const variantCount = ads.length;
  const variantScore: 0 | 1 | 2 =
    variantCount >= 7 ? 2 : variantCount >= 3 ? 1 : 0;

  const nowMs = now.getTime();
  const fourteenDaysMs = 14 * 86_400_000;
  let recentLaunchCount14d = 0;
  for (const ad of ads) {
    const startMs = parseValidDateMs(ad.startDate);
    if (
      startMs !== null &&
      nowMs - startMs >= -86_400_000 &&
      nowMs - startMs <= fourteenDaysMs
    ) {
      recentLaunchCount14d++;
    }
  }
  const velocityScore: 0 | 1 | 2 =
    recentLaunchCount14d >= 3 ? 2 : recentLaunchCount14d >= 1 ? 1 : 0;

  const platformSet = new Set<string>();
  for (const ad of ads) {
    for (const p of ad.platforms || []) {
      const norm = normalizePlatformName(p);
      if (norm) platformSet.add(norm);
    }
  }
  const platforms = [...platformSet].sort();
  const platformCount = platforms.length;
  const channelScore: 0 | 1 | 2 =
    platformCount >= 3 ? 2 : platformCount === 2 ? 1 : 0;

  const allCtas = [campaign.ctaText, ...ads.map((a) => a.ctaText)].filter(
    (c): c is string => Boolean(c?.trim()),
  );
  const primaryCta = allCtas[0] || null;
  const hasDirectResponseCta = allCtas.some((c) =>
    DIRECT_RESPONSE_CTA_RE.test(c),
  );
  const combinedText = [
    campaign.name,
    campaign.keyMessage,
    ...ads.map((a) => `${a.headline || ""} ${a.body || ""}`),
  ].join(" ");
  const hasPromoUrgency = PROMO_OFFER_RE.test(combinedText);

  const directResponseScore: 0 | 1 | 2 =
    hasDirectResponseCta && hasPromoUrgency
      ? 2
      : hasDirectResponseCta || hasPromoUrgency
        ? 1
        : 0;

  const score =
    variantScore + velocityScore + channelScore + directResponseScore;
  const level: AggressivenessLevel =
    score >= 5 || (variantCount >= 7 && score >= 4)
      ? "High"
      : score >= 2
        ? "Medium"
        : "Low";

  const reasons: string[] = [];
  if (variantCount > 0) {
    reasons.push(
      `${variantCount} ${variantCount === 1 ? "variant" : "variants"}`,
    );
  }
  if (platformCount > 0) {
    reasons.push(
      `${platformCount} ${platformCount === 1 ? "platform" : "platforms"}`,
    );
  }
  if (recentLaunchCount14d > 0) {
    reasons.push(`${recentLaunchCount14d} launched <14d`);
  }
  if (primaryCta) {
    reasons.push(primaryCta);
  } else if (hasPromoUrgency) {
    reasons.push("Promo hook");
  }

  return {
    level,
    score,
    maxScore: 8,
    reasons,
    signals: {
      variantCount,
      variantScore,
      recentLaunchCount14d,
      velocityScore,
      platformCount,
      platforms,
      channelScore,
      hasDirectResponseCta,
      hasPromoUrgency,
      primaryCta,
      directResponseScore,
    },
  };
}

export function computeLongevity(
  campaign: Pick<CampaignRecord, "startDate" | "endDate" | "status">,
  ads: CampaignAdCard[],
  now: Date = new Date(),
): LongevityInsight {
  const dateCandidates: string[] = [];
  if (campaign.startDate && parseValidDateMs(campaign.startDate) !== null) {
    dateCandidates.push(campaign.startDate);
  }
  for (const ad of ads) {
    if (ad.startDate && parseValidDateMs(ad.startDate) !== null) {
      dateCandidates.push(ad.startDate);
    }
  }
  const sorted = sortByDateAsc(dateCandidates);
  const earliestStartDate = sorted[0] || null;
  const latestStartDate = sorted[sorted.length - 1] || null;

  let daysLive: number | null = null;
  if (earliestStartDate) {
    const startMs = parseValidDateMs(earliestStartDate);
    if (startMs !== null) {
      const endMs =
        campaign.status === "ended" && campaign.endDate
          ? (parseValidDateMs(campaign.endDate) ?? now.getTime())
          : now.getTime();
      daysLive = Math.max(0, Math.floor((endMs - startMs) / 86_400_000));
    }
  }

  let tier: LongevityTier = "unknown";
  let label = "Launch date unknown";
  if (daysLive !== null) {
    if (daysLive >= 30) {
      tier = "proven_winner";
      label = "Proven Winner (30d+)";
    } else if (daysLive >= 14) {
      tier = "scaling";
      label = "Scaling (14–29d)";
    } else {
      tier = "fresh_test";
      label = "Fresh Test (<14d)";
    }
  }

  let topImpressionRank: number | null = null;
  for (const ad of ads) {
    if (
      typeof ad.impressionRank === "number" &&
      Number.isFinite(ad.impressionRank) &&
      ad.impressionRank > 0
    ) {
      topImpressionRank =
        topImpressionRank === null
          ? ad.impressionRank
          : Math.min(topImpressionRank, ad.impressionRank);
    }
  }

  return {
    earliestStartDate,
    latestStartDate,
    daysLive,
    tier,
    label,
    topImpressionRank,
  };
}

export function sanitizeCpmBounds(
  bounds?: Partial<CpmBounds> | null,
): CpmBounds {
  const rawMin =
    typeof bounds?.cpmMinEur === "number" && Number.isFinite(bounds.cpmMinEur)
      ? bounds.cpmMinEur
      : DEFAULT_CPM_BOUNDS.cpmMinEur;
  const rawMax =
    typeof bounds?.cpmMaxEur === "number" && Number.isFinite(bounds.cpmMaxEur)
      ? bounds.cpmMaxEur
      : DEFAULT_CPM_BOUNDS.cpmMaxEur;
  const clampedMin = Math.max(0.5, Math.min(200, rawMin));
  const clampedMax = Math.max(clampedMin, Math.min(250, rawMax));
  return {
    cpmMinEur: Number(clampedMin.toFixed(2)),
    cpmMaxEur: Number(clampedMax.toFixed(2)),
  };
}

export function estimateEuInvestment(
  euTotalReach: number | null | undefined,
  cpmBounds: CpmBounds = DEFAULT_CPM_BOUNDS,
): EuInvestmentEstimate | null {
  if (
    euTotalReach === null ||
    euTotalReach === undefined ||
    !Number.isFinite(euTotalReach) ||
    euTotalReach <= 0
  ) {
    return null;
  }

  const { cpmMinEur, cpmMaxEur } = sanitizeCpmBounds(cpmBounds);
  const lowEur = Math.round(
    ((euTotalReach * EU_REACH_FREQ_MIN) / 1000) * cpmMinEur,
  );
  const highEur = Math.round(
    ((euTotalReach * EU_REACH_FREQ_MAX) / 1000) * cpmMaxEur,
  );

  return {
    euTotalReach: Math.round(euTotalReach),
    lowEur,
    highEur,
    cpmMinEur,
    cpmMaxEur,
    freqMin: EU_REACH_FREQ_MIN,
    freqMax: EU_REACH_FREQ_MAX,
    disclaimer: `Estimate based on EU reach & €${cpmMinEur}–€${cpmMaxEur} CPM (${EU_REACH_FREQ_MIN}–${EU_REACH_FREQ_MAX}× freq)`,
  };
}

function mergeCampaignEuTargetSummary(
  clusters: CreativeVariantCluster[],
): EuTargetSummary | null {
  const locations = new Set<string>();
  let ageMin: number | null = null;
  let ageMax: number | null = null;
  let gender: string | null = null;
  let payer: string | null = null;

  for (const cluster of clusters) {
    const s = cluster.euTargetSummary;
    if (!s) continue;
    for (const loc of s.locations || []) {
      if (loc.trim()) locations.add(loc.trim());
    }
    if (s.ageMin !== null) {
      ageMin = ageMin === null ? s.ageMin : Math.min(ageMin, s.ageMin);
    }
    if (s.ageMax !== null) {
      ageMax = ageMax === null ? s.ageMax : Math.max(ageMax, s.ageMax);
    }
    if (!gender && s.gender) gender = s.gender;
    if (!payer && s.payer) payer = s.payer;
  }

  if (
    locations.size === 0 &&
    ageMin === null &&
    ageMax === null &&
    gender === null &&
    payer === null
  ) {
    return null;
  }

  return {
    locations: [...locations],
    ageMin,
    ageMax,
    gender,
    payer,
  };
}

export function analyzeCampaign(
  campaign: CampaignRecord,
  options: { cpmBounds?: CpmBounds; now?: Date } = {},
): AnalyzedCampaign {
  const now = options.now ?? new Date();
  const cpmBounds = sanitizeCpmBounds(options.cpmBounds);
  const ads = campaign.ads || [];
  const clusters = deduplicateCampaignAds(ads);
  const { intent, reason: intentReason } = classifyCampaignIntent(
    campaign,
    ads,
  );
  const aggressiveness = computeAggressiveness(campaign, ads, now);
  const longevity = computeLongevity(campaign, ads, now);

  let reachSum = 0;
  let clustersWithReach = 0;
  let topDemoCluster: CreativeVariantCluster | null = null;

  for (const cluster of clusters) {
    if (typeof cluster.euTotalReach === "number" && cluster.euTotalReach > 0) {
      reachSum += cluster.euTotalReach;
      clustersWithReach++;
      if (
        cluster.euDemographics &&
        (!topDemoCluster ||
          cluster.euTotalReach > (topDemoCluster.euTotalReach ?? -1))
      ) {
        topDemoCluster = cluster;
      }
    } else if (!topDemoCluster && cluster.euDemographics) {
      topDemoCluster = cluster;
    }
  }

  const euTotalReach = clustersWithReach > 0 ? reachSum : null;
  const euTargetSummary = mergeCampaignEuTargetSummary(clusters);
  const euDemographics = topDemoCluster?.euDemographics || null;
  const investmentEstimate = estimateEuInvestment(euTotalReach, cpmBounds);

  const previewMedia: AnalyzedCampaign["previewMedia"] = [];
  const seenMediaUrls = new Set<string>();
  for (const cluster of clusters) {
    if (previewMedia.length >= 3) break;
    const firstImg = cluster.imageUrls[0] || null;
    if (firstImg && !seenMediaUrls.has(firstImg)) {
      seenMediaUrls.add(firstImg);
      previewMedia.push({
        url: firstImg,
        displayFormat: cluster.displayFormat,
        isVideo: false,
      });
    } else if (
      cluster.videoPreviewUrl &&
      !seenMediaUrls.has(cluster.videoPreviewUrl)
    ) {
      seenMediaUrls.add(cluster.videoPreviewUrl);
      previewMedia.push({
        url: cluster.videoPreviewUrl,
        displayFormat: cluster.displayFormat || "VIDEO",
        isVideo: true,
      });
    }
  }

  const hasAnyAdArchiveId = ads.some((a) => Boolean(a.adArchiveId?.trim()));

  return {
    campaign,
    clusters,
    rawAdCount: ads.length,
    uniqueCreativeCount: clusters.length,
    platforms: aggressiveness.signals.platforms,
    intent,
    intentReason,
    aggressiveness,
    longevity,
    euTotalReach,
    clustersWithReach,
    euTargetSummary,
    euDemographics,
    investmentEstimate,
    previewMedia,
    hasAnyAdArchiveId,
  };
}

export function summarizeCampaignPortfolio(
  analyzed: AnalyzedCampaign[],
  cpmBounds: CpmBounds = DEFAULT_CPM_BOUNDS,
): CampaignPortfolioSummary {
  const activeCampaignCount = analyzed.filter(
    (a) => a.campaign.status === "active",
  ).length;
  const uniqueCreativeCount = analyzed.reduce(
    (sum, a) => sum + a.uniqueCreativeCount,
    0,
  );
  const rawAdCount = analyzed.reduce((sum, a) => sum + a.rawAdCount, 0);

  let longestRunning: CampaignPortfolioSummary["longestRunning"] = null;
  for (const item of analyzed) {
    if (
      item.longevity.daysLive !== null &&
      (!longestRunning || item.longevity.daysLive > longestRunning.daysLive)
    ) {
      longestRunning = {
        campaignId: item.campaign.id,
        campaignName: item.campaign.name,
        daysLive: item.longevity.daysLive,
      };
    }
  }

  let highCount = 0;
  let mediumCount = 0;
  let totalReach = 0;
  let campaignsWithReachCount = 0;
  for (const item of analyzed) {
    if (item.aggressiveness.level === "High") highCount++;
    else if (item.aggressiveness.level === "Medium") mediumCount++;
    if (typeof item.euTotalReach === "number" && item.euTotalReach > 0) {
      totalReach += item.euTotalReach;
      campaignsWithReachCount++;
    }
  }

  const overallAggressiveness: AggressivenessLevel =
    highCount > 0 ? "High" : mediumCount > 0 ? "Medium" : "Low";
  const totalEuReach = campaignsWithReachCount > 0 ? totalReach : null;
  const totalInvestmentEstimate = estimateEuInvestment(totalEuReach, cpmBounds);

  return {
    activeCampaignCount,
    totalCampaignCount: analyzed.length,
    uniqueCreativeCount,
    rawAdCount,
    longestRunning,
    overallAggressiveness,
    totalEuReach,
    campaignsWithReachCount,
    totalInvestmentEstimate,
  };
}

export function sortAnalyzedCampaigns(
  items: AnalyzedCampaign[],
  sortBy: CampaignSortKey,
): AnalyzedCampaign[] {
  const copy = [...items];
  copy.sort((a, b) => {
    switch (sortBy) {
      case "variants":
        return (
          b.rawAdCount - a.rawAdCount ||
          b.uniqueCreativeCount - a.uniqueCreativeCount ||
          a.campaign.name.localeCompare(b.campaign.name)
        );
      case "longevity":
        return (
          (b.longevity.daysLive ?? -1) - (a.longevity.daysLive ?? -1) ||
          b.rawAdCount - a.rawAdCount
        );
      case "eu_reach":
        return (
          (b.euTotalReach ?? -1) - (a.euTotalReach ?? -1) ||
          b.rawAdCount - a.rawAdCount
        );
      case "recent": {
        const msA = parseValidDateMs(a.longevity.latestStartDate) ?? 0;
        const msB = parseValidDateMs(b.longevity.latestStartDate) ?? 0;
        return msB - msA || b.rawAdCount - a.rawAdCount;
      }
      default:
        return 0;
    }
  });
  return copy;
}

export function formatCompactNumber(num: number | null | undefined): string {
  if (num === null || num === undefined || !Number.isFinite(num)) return "—";
  const abs = Math.abs(num);
  if (abs >= 1_000_000) {
    const val = num / 1_000_000;
    return `${val >= 10 ? val.toFixed(0) : val.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (abs >= 1_000) {
    const val = num / 1_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return Math.round(num).toLocaleString("en-US");
}

export function formatEuroRange(est: EuInvestmentEstimate): string {
  const fmt = (n: number) => {
    if (n >= 1_000_000) {
      return `€${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
    }
    if (n >= 1_000) {
      return `€${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1).replace(/\.0$/, "")}k`;
    }
    return `€${Math.round(n).toLocaleString("en-US")}`;
  };
  return `${fmt(est.lowEur)}–${fmt(est.highEur)}`;
}

export function formatShortCalendarDate(
  iso: string | null | undefined,
): string | null {
  if (!iso) return null;
  const ms = parseValidDateMs(iso);
  if (ms === null) return null;
  return new Date(ms).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });
}
