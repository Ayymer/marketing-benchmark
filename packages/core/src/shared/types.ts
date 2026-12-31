export type ObservationStatus =
  "ok" | "partial" | "link_only" | "blocked" | "unavailable" | "error";

export type CapabilityId =
  | "homepage_messaging"
  | "company_identity"
  | "mobile_app"
  | "comms_martech"
  | "offers_pricing"
  | "paid_ads";

export const CAPABILITY_ORDER: CapabilityId[] = [
  "homepage_messaging",
  "company_identity",
  "mobile_app",
  "comms_martech",
  "offers_pricing",
  "paid_ads",
];

export const CAPABILITY_LABELS: Record<
  CapabilityId,
  { title: string; subtitle: string; layerHint: string }
> = {
  homepage_messaging: {
    title: "Homepage Messaging",
    subtitle: "Hero H1/H2 claims, meta description, top CTAs & promo snippets",
    layerHint: "Layer 1 Free · Weekly Diff Signal",
  },
  company_identity: {
    title: "Company Identity",
    subtitle: "Operating legal entity, SIREN/NAF, HQ & parent disambiguation",
    layerHint: "Layer 1 Free (FR Registry)",
  },
  mobile_app: {
    title: "Mobile App",
    subtitle: "Apple App Store metadata, ratings, version & Play Store links",
    layerHint: "Layer 1 Free (iTunes API)",
  },
  comms_martech: {
    title: "Comms & MarTech",
    subtitle:
      "DNS (SPF/DMARC/MX/DKIM + DoH fallback), pre-consent tags & robots",
    layerHint: "Layer 1 Free (DNS + HTML)",
  },
  offers_pricing: {
    title: "Offers & Pricing",
    subtitle:
      "Public offer/pricing URL reachability & static price token check",
    layerHint: "Layer 1 Partial (Reachability)",
  },
  paid_ads: {
    title: "Paid Ads & EU DSA",
    subtitle: "EU DSA deep links (Layer 1) + metered Meta Ad Library (Layer 2)",
    layerHint: "Layer 1 Link-Only · Layer 2 BYOK",
  },
};

export interface BrandOverrides {
  entryUrl?: string | null;
  legalEntityId?: string | null;
  offerUrls?: string[];
  hintedOfferPaths?: string[];
  appleAppId?: string | null;
  googlePlayId?: string | null;
  metaPageId?: string | null;
  googleAdvertiserDomain?: string | null;
  tiktokAdvertiserQuery?: string | null;
  linkedinAdvertiserName?: string | null;
  adTopicFilter?: {
    includeKeywords?: string[];
    excludeKeywords?: string[];
  } | null;
}

export interface BrandInput {
  id: string;
  domain: string;
  name: string;
  position: number;
  aliases: string[];
  overrides: BrandOverrides;
}

export interface ObservationLink {
  label: string;
  url: string;
}

export interface ObservationError {
  code: string;
  message: string;
  retryable?: boolean;
}

export interface ObservationEvidence {
  sourceUrl?: string;
  finalUrl?: string;
  httpStatus?: number;
  capturedAt?: string;
  wafSignals?: string[];
  method?: string;
  notes?: string[];
  rawSnippet?: string;
  [key: string]: unknown;
}

export interface ObservationRecord<TValue = Record<string, unknown>> {
  id: string;
  projectId: string;
  runId: string;
  brandId: string;
  capability: CapabilityId | string;
  provider: string;
  endpoint: string;
  schemaVersion: string;
  status: ObservationStatus;
  latencyMs: number;
  cached: boolean;
  costUsd: number;
  evidence: ObservationEvidence;
  typedValue: TValue;
  warnings: string[];
  links: ObservationLink[];
  error: ObservationError | null;
  fetchedAt: string;
}

export interface HomepageMessagingValue {
  sourceUrl: string;
  finalUrl: string;
  httpStatus: number;
  title: string | null;
  metaDescription: string | null;
  h1Claims: string[];
  h2Claims: string[];
  topCtas: Array<{ text: string; href: string | null }>;
  promoSnippets: string[];
  contentHash: string | null;
  capturedAt: string;
  truncated?: boolean;
}

export interface CompanyIdentityValue {
  country: string;
  query: string;
  pinnedSiren: string | null;
  usedFallbackAlias: boolean;
  matchConfidence: "pinned" | "high" | "medium" | "low" | "none";
  parentEntityNote: string | null;
  match: {
    siren: string | null;
    siretSiege: string | null;
    legalName: string | null;
    fullName: string | null;
    active: boolean;
    legalFormCode: string | null;
    nafCode: string | null;
    section: string | null;
    category: string | null;
    headcountBracket: string | null;
    headcountYear: string | null;
    createdAt: string | null;
    openEstablishments: number | null;
    hqCity: string | null;
    hqPostalCode: string | null;
    latestFinanceYear: string | null;
    latestRevenueEur: number | null;
    latestNetIncomeEur: number | null;
  } | null;
  candidates: Array<{
    siren: string | null;
    fullName: string | null;
    nafCode: string | null;
    legalFormCode?: string | null;
    score?: number;
  }>;
}

export interface MobileAppValue {
  country: string;
  pinnedAppleAppId: string | null;
  itunesApiStatus: number;
  iosApp: {
    matchMethod: string;
    matchScore: number;
    trackId: number;
    trackName: string;
    bundleId: string;
    sellerName: string;
    sellerUrl: string | null;
    primaryGenre: string | null;
    rating: number | null;
    ratingCount: number | null;
    version: string | null;
    currentVersionReleaseDate: string | null;
    formattedPrice: string | null;
    screenshotCount: number;
    storeUrl: string | null;
  } | null;
  googlePlayLinkDetected: { packageId: string; url: string } | null;
}

export interface CommsMarTechValue {
  dns: {
    spfPresent: boolean;
    spfRecord: string | null;
    spfIncludes: string[];
    spfProviders: string[];
    dmarcPresent: boolean;
    dmarcPolicy: string | null;
    dmarcRecord: string | null;
    dkimCommonSelectorsFound: string[];
    mxHosts: string[];
    nsHosts: string[];
    txtVerifications: string[];
    dnsErrors: Record<string, string>;
    dohFallbackUsed: boolean;
  };
  infraHints: string[];
  martechDetected: Array<{ category: string; name: string }>;
  robotsTxt: {
    status: number;
    reachable: boolean;
    wafSignals: string[];
    sitemapsDeclared: string[];
    disallowCount: number | null;
    aiBotsMentioned: string[];
  };
  sitemap: {
    url: string;
    status: number;
    reachable: boolean;
    type: string | null;
    entryCount: number | null;
    wafBlocked: boolean;
  };
}

export interface OffersPricingValue {
  pinnedOfferUrls: string[];
  offerPages: Array<{
    requestedUrl: string;
    finalUrl: string;
    source: string;
    status: number;
    reachable: boolean;
    contentType: string | null;
    isPdf: boolean;
    title: string | null;
    hasStaticPriceTokens: boolean;
    wafSignals: string[];
    latencyMs: number;
    error: string | null;
  }>;
  anyReachable: boolean;
  coverageCaveat: string;
}

export interface EuTargetSummary {
  locations: string[];
  ageMin: number | null;
  ageMax: number | null;
  gender: string | null;
  payer: string | null;
}

export interface EuDemographicBreakdownItem {
  ageRange: string;
  male: number;
  female: number;
  unknown: number;
  total: number;
}

export interface EuDemographics {
  summary: string | null;
  malePct: number | null;
  femalePct: number | null;
  unknownPct: number | null;
  topAgeRange: string | null;
  topAgePct: number | null;
  breakdown: EuDemographicBreakdownItem[];
}

export interface PaidAdSampleItem {
  adArchiveId?: string | null;
  headline?: string | null;
  body?: string | null;
  ctaText?: string | null;
  platforms?: string[];
  startDate?: string | null;
  snapshotUrl?: string | null;
  displayFormat?: string | null;
  collationId?: string | null;
  collationCount?: number | null;
  imageUrls?: string[];
  videoPreviewUrl?: string | null;
  videoHdUrl?: string | null;
  videoSdUrl?: string | null;
  videoUrl?: string | null;
  videoHeight?: number | null;
  landingUrl?: string | null;
  impressionRank?: number | null;
  isEuDsaEligible?: boolean | null;
  euTotalReach?: number | null;
  euTargetSummary?: EuTargetSummary | null;
  euDemographics?: EuDemographics | null;
  hasVideo?: boolean;
  channel?: string | null;
  country?: string | null;
}

export interface PaidAdsValue {
  mode: "link_only" | "advertiser_snapshot";
  channel?: string;
  country?: string;
  metaPageId?: string | null;
  targetIdentifier?: string | null;
  activeAdCount?: number | null;
  adsReturned?: number;
  truncated?: boolean;
  nextCursor?: string | null;
  completeAdIds?: string[] | null;
  allAdIdsStable?: boolean;
  sampleAds?: PaidAdSampleItem[];
  platforms?: Record<
    string,
    {
      platform: string;
      status: number;
      latencyMs: number;
      automatedExtraction: string;
      detail: string;
      deepLink: string;
    }
  >;
  tregCallId?: string | null;
  costStatus?: "free" | "confirmed" | "uncertain" | "not_charged";
  costSource?: "provider_header" | "estimated_from_quote" | "cache" | "none";
}

export interface RunInputsSnapshot {
  projectId: string;
  projectName: string;
  country: string;
  capturedAt: string;
  brands: Array<{
    id: string;
    domain: string;
    name: string;
    aliases: string[];
    overrides: BrandOverrides;
  }>;
}

export interface RunProgress {
  totalTasks: number;
  completedTasks: number;
  currentBrand?: string;
  currentStep?: string;
}

export interface MetaPageIdExtractionResult {
  pageId: string | null;
  extractedFromUrl: boolean;
  error?: string;
}

const NUMERIC_PAGE_ID_RE = /^\d{4,25}$/;

export function extractMetaPageId(
  rawInput: string | null | undefined,
): MetaPageIdExtractionResult {
  if (rawInput === null || rawInput === undefined) {
    return { pageId: null, extractedFromUrl: false };
  }
  const trimmed = String(rawInput).trim();
  if (!trimmed) {
    return { pageId: null, extractedFromUrl: false };
  }

  const digitsOnly = trimmed.replace(/\s+/g, "");
  if (NUMERIC_PAGE_ID_RE.test(digitsOnly)) {
    return { pageId: digitsOnly, extractedFromUrl: false };
  }

  const looksLikeUrl =
    /^https?:\/\//i.test(trimmed) ||
    /facebook\.com\/ads\/library/i.test(trimmed) ||
    /view_all_page_id=/i.test(trimmed);

  if (looksLikeUrl) {
    try {
      const normalizedUrl = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : trimmed.startsWith("?")
          ? `https://www.facebook.com/ads/library/${trimmed}`
          : trimmed.startsWith("view_all_page_id=")
            ? `https://www.facebook.com/ads/library/?${trimmed}`
            : `https://${trimmed}`;

      const parsed = new URL(normalizedUrl);
      const param = parsed.searchParams.get("view_all_page_id")?.trim() || "";
      if (NUMERIC_PAGE_ID_RE.test(param)) {
        return { pageId: param, extractedFromUrl: true };
      }
    } catch {
      // fall through
    }

    const fallbackMatch = trimmed.match(
      /(?:^|[?&])view_all_page_id=(\d{4,25})(?:&|#|$)/i,
    );
    if (fallbackMatch?.[1]) {
      return { pageId: fallbackMatch[1], extractedFromUrl: true };
    }

    return {
      pageId: null,
      extractedFromUrl: false,
      error:
        "Could not extract a numeric view_all_page_id from that URL. Paste an advertiser's Meta Ad Library URL or numeric Page ID.",
    };
  }

  return {
    pageId: null,
    extractedFromUrl: false,
    error:
      "Meta Page ID must be numeric (e.g. 123456789012) or a Meta Ad Library URL containing view_all_page_id=.",
  };
}

export function normalizeDomain(input: string): string {
  const raw = String(input || "").trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character rejection
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error(
      "Invalid domain: empty or contains disallowed control characters.",
    );
  }

  if (raw.includes("@")) {
    throw new Error("Invalid domain (credentials not allowed).");
  }

  let candidate = raw;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("Invalid domain URL format.");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Invalid domain protocol: "${parsed.protocol}"`);
    }
    if (parsed.username || parsed.password) {
      throw new Error("Invalid domain (credentials not allowed).");
    }
    candidate = parsed.hostname;
  } else {
    candidate = raw.split("/")[0]?.split("?")[0]?.split("#")[0] ?? "";
  }

  if (candidate.includes(":")) {
    throw new Error("Invalid domain: ports and colons are not allowed.");
  }

  const cleaned = candidate
    .toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.$/, "");

  if (
    !cleaned?.includes(".") ||
    /\s/.test(cleaned) ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(
      cleaned,
    )
  ) {
    throw new Error("Invalid domain format.");
  }
  return cleaned;
}

export function deriveBrandName(domain: string): string {
  const apex = domain.split(".")[0] || domain;
  return apex.charAt(0).toUpperCase() + apex.slice(1);
}
