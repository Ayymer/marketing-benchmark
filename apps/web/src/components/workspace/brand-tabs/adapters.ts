import type {
  CommsMarTechValue,
  CompanyIdentityValue,
  HomepageMessagingValue,
  MobileAppValue,
  ObservationRecord,
  OffersPricingValue,
  PaidAdsValue,
} from "@perca/core/shared";

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function asRecord(val: unknown): Record<string, unknown> {
  return isPlainObject(val) ? val : {};
}

export function asHomepageMessaging(
  obs: ObservationRecord | undefined,
): HomepageMessagingValue {
  const v = asRecord(obs?.typedValue);
  return {
    sourceUrl: typeof v.sourceUrl === "string" ? v.sourceUrl : "",
    finalUrl: typeof v.finalUrl === "string" ? v.finalUrl : "",
    httpStatus: typeof v.httpStatus === "number" ? v.httpStatus : 0,
    title: typeof v.title === "string" ? v.title : null,
    metaDescription:
      typeof v.metaDescription === "string" ? v.metaDescription : null,
    h1Claims: Array.isArray(v.h1Claims)
      ? v.h1Claims.filter((x): x is string => typeof x === "string")
      : [],
    h2Claims: Array.isArray(v.h2Claims)
      ? v.h2Claims.filter((x): x is string => typeof x === "string")
      : [],
    topCtas: Array.isArray(v.topCtas)
      ? v.topCtas
          .filter(isPlainObject)
          .map((obj) => ({
            text: typeof obj.text === "string" ? obj.text : "",
            href: typeof obj.href === "string" ? obj.href : null,
          }))
          .filter((c) => Boolean(c.text))
      : [],
    promoSnippets: Array.isArray(v.promoSnippets)
      ? v.promoSnippets.filter((x): x is string => typeof x === "string")
      : [],
    contentHash: typeof v.contentHash === "string" ? v.contentHash : null,
    capturedAt:
      typeof v.capturedAt === "string" ? v.capturedAt : obs?.fetchedAt || "",
    truncated: Boolean(v.truncated),
  };
}

export function asCompanyIdentity(
  obs: ObservationRecord | undefined,
): CompanyIdentityValue {
  const v = asRecord(obs?.typedValue);
  const rawMatch =
    v.match && typeof v.match === "object" && !Array.isArray(v.match)
      ? (v.match as NonNullable<CompanyIdentityValue["match"]>)
      : null;

  return {
    country: typeof v.country === "string" ? v.country : "FR",
    query: typeof v.query === "string" ? v.query : "",
    pinnedSiren: typeof v.pinnedSiren === "string" ? v.pinnedSiren : null,
    usedFallbackAlias: Boolean(v.usedFallbackAlias),
    matchConfidence:
      v.matchConfidence === "pinned" ||
      v.matchConfidence === "high" ||
      v.matchConfidence === "medium" ||
      v.matchConfidence === "low" ||
      v.matchConfidence === "none"
        ? v.matchConfidence
        : "none",
    parentEntityNote:
      typeof v.parentEntityNote === "string" ? v.parentEntityNote : null,
    match: rawMatch,
    candidates: Array.isArray(v.candidates)
      ? v.candidates.filter(isPlainObject).map((c) => ({
          siren: typeof c.siren === "string" ? c.siren : null,
          fullName: typeof c.fullName === "string" ? c.fullName : null,
          nafCode: typeof c.nafCode === "string" ? c.nafCode : null,
          legalFormCode:
            typeof c.legalFormCode === "string" ? c.legalFormCode : null,
          score: typeof c.score === "number" ? c.score : undefined,
        }))
      : [],
  };
}

export function asMobileApp(
  obs: ObservationRecord | undefined,
): MobileAppValue {
  const v = asRecord(obs?.typedValue);
  const iosApp =
    v.iosApp && typeof v.iosApp === "object" && !Array.isArray(v.iosApp)
      ? (v.iosApp as NonNullable<MobileAppValue["iosApp"]>)
      : null;
  const gp =
    v.googlePlayLinkDetected &&
    typeof v.googlePlayLinkDetected === "object" &&
    !Array.isArray(v.googlePlayLinkDetected)
      ? (v.googlePlayLinkDetected as NonNullable<
          MobileAppValue["googlePlayLinkDetected"]
        >)
      : null;

  return {
    country: typeof v.country === "string" ? v.country : "FR",
    pinnedAppleAppId:
      typeof v.pinnedAppleAppId === "string" ? v.pinnedAppleAppId : null,
    itunesApiStatus:
      typeof v.itunesApiStatus === "number" ? v.itunesApiStatus : 0,
    iosApp,
    googlePlayLinkDetected: gp,
  };
}

export function asCommsMarTech(
  obs: ObservationRecord | undefined,
): CommsMarTechValue {
  const v = asRecord(obs?.typedValue);
  const dns = asRecord(v.dns);
  const robots = asRecord(v.robotsTxt);
  const sitemap = asRecord(v.sitemap);

  return {
    dns: {
      spfPresent: Boolean(dns.spfPresent),
      spfRecord: typeof dns.spfRecord === "string" ? dns.spfRecord : null,
      spfIncludes: Array.isArray(dns.spfIncludes)
        ? dns.spfIncludes.map(String)
        : [],
      spfProviders: Array.isArray(dns.spfProviders)
        ? dns.spfProviders.map(String)
        : [],
      dmarcPresent: Boolean(dns.dmarcPresent),
      dmarcPolicy: typeof dns.dmarcPolicy === "string" ? dns.dmarcPolicy : null,
      dmarcRecord: typeof dns.dmarcRecord === "string" ? dns.dmarcRecord : null,
      dkimCommonSelectorsFound: Array.isArray(dns.dkimCommonSelectorsFound)
        ? dns.dkimCommonSelectorsFound.map(String)
        : [],
      mxHosts: Array.isArray(dns.mxHosts) ? dns.mxHosts.map(String) : [],
      nsHosts: Array.isArray(dns.nsHosts) ? dns.nsHosts.map(String) : [],
      txtVerifications: Array.isArray(dns.txtVerifications)
        ? dns.txtVerifications.map(String)
        : [],
      dnsErrors:
        dns.dnsErrors &&
        typeof dns.dnsErrors === "object" &&
        !Array.isArray(dns.dnsErrors)
          ? (dns.dnsErrors as Record<string, string>)
          : {},
      dohFallbackUsed: Boolean(dns.dohFallbackUsed),
    },
    infraHints: Array.isArray(v.infraHints) ? v.infraHints.map(String) : [],
    martechDetected: Array.isArray(v.martechDetected)
      ? v.martechDetected
          .filter(isPlainObject)
          .map((obj) => ({
            category: typeof obj.category === "string" ? obj.category : "other",
            name: typeof obj.name === "string" ? obj.name : "",
          }))
          .filter((m) => Boolean(m.name))
      : [],
    robotsTxt: {
      status: typeof robots.status === "number" ? robots.status : 0,
      reachable: Boolean(robots.reachable),
      wafSignals: Array.isArray(robots.wafSignals)
        ? robots.wafSignals.map(String)
        : [],
      sitemapsDeclared: Array.isArray(robots.sitemapsDeclared)
        ? robots.sitemapsDeclared.map(String)
        : [],
      disallowCount:
        typeof robots.disallowCount === "number" ? robots.disallowCount : null,
      aiBotsMentioned: Array.isArray(robots.aiBotsMentioned)
        ? robots.aiBotsMentioned.map(String)
        : [],
    },
    sitemap: {
      url: typeof sitemap.url === "string" ? sitemap.url : "",
      status: typeof sitemap.status === "number" ? sitemap.status : 0,
      reachable: Boolean(sitemap.reachable),
      type: typeof sitemap.type === "string" ? sitemap.type : null,
      entryCount:
        typeof sitemap.entryCount === "number" ? sitemap.entryCount : null,
      wafBlocked: Boolean(sitemap.wafBlocked),
    },
  };
}

export function asOffersPricing(
  obs: ObservationRecord | undefined,
): OffersPricingValue {
  const v = asRecord(obs?.typedValue);
  return {
    pinnedOfferUrls: Array.isArray(v.pinnedOfferUrls)
      ? v.pinnedOfferUrls.map(String)
      : [],
    offerPages: Array.isArray(v.offerPages)
      ? v.offerPages.filter(isPlainObject).map((p) => ({
          requestedUrl:
            typeof p.requestedUrl === "string" ? p.requestedUrl : "",
          finalUrl: typeof p.finalUrl === "string" ? p.finalUrl : "",
          source: typeof p.source === "string" ? p.source : "",
          status: typeof p.status === "number" ? p.status : 0,
          reachable: Boolean(p.reachable),
          contentType: typeof p.contentType === "string" ? p.contentType : null,
          isPdf: Boolean(p.isPdf),
          title: typeof p.title === "string" ? p.title : null,
          hasStaticPriceTokens: Boolean(p.hasStaticPriceTokens),
          wafSignals: Array.isArray(p.wafSignals)
            ? p.wafSignals.filter((s): s is string => typeof s === "string")
            : [],
          latencyMs: typeof p.latencyMs === "number" ? p.latencyMs : 0,
          error: typeof p.error === "string" ? p.error : null,
        }))
      : [],
    anyReachable: Boolean(v.anyReachable),
    coverageCaveat:
      typeof v.coverageCaveat === "string" ? v.coverageCaveat : "",
  };
}

export function asPaidAds(obs: ObservationRecord | undefined): PaidAdsValue {
  const v = asRecord(obs?.typedValue);
  const mode =
    v.mode === "advertiser_snapshot" ? "advertiser_snapshot" : "link_only";
  return {
    mode,
    channel: typeof v.channel === "string" ? v.channel : undefined,
    country: typeof v.country === "string" ? v.country : undefined,
    metaPageId: typeof v.metaPageId === "string" ? v.metaPageId : null,
    targetIdentifier:
      typeof v.targetIdentifier === "string" ? v.targetIdentifier : null,
    activeAdCount: typeof v.activeAdCount === "number" ? v.activeAdCount : null,
    adsReturned: typeof v.adsReturned === "number" ? v.adsReturned : 0,
    truncated: Boolean(v.truncated),
    nextCursor: typeof v.nextCursor === "string" ? v.nextCursor : null,
    completeAdIds: Array.isArray(v.completeAdIds)
      ? v.completeAdIds.map(String)
      : null,
    allAdIdsStable:
      typeof v.allAdIdsStable === "boolean" ? v.allAdIdsStable : undefined,
    sampleAds: Array.isArray(v.sampleAds)
      ? v.sampleAds.filter(isPlainObject).map((ad) => ({
          adArchiveId:
            typeof ad.adArchiveId === "string" ? ad.adArchiveId : null,
          headline: typeof ad.headline === "string" ? ad.headline : null,
          body: typeof ad.body === "string" ? ad.body : null,
          ctaText: typeof ad.ctaText === "string" ? ad.ctaText : null,
          platforms: Array.isArray(ad.platforms)
            ? ad.platforms.filter((p): p is string => typeof p === "string")
            : [],
          startDate: typeof ad.startDate === "string" ? ad.startDate : null,
          snapshotUrl:
            typeof ad.snapshotUrl === "string" ? ad.snapshotUrl : null,
          ...(typeof ad.displayFormat === "string"
            ? { displayFormat: ad.displayFormat }
            : {}),
          ...(typeof ad.collationId === "string"
            ? { collationId: ad.collationId }
            : {}),
          ...(typeof ad.collationCount === "number" &&
          Number.isFinite(ad.collationCount)
            ? { collationCount: ad.collationCount }
            : {}),
          ...(Array.isArray(ad.imageUrls)
            ? {
                imageUrls: ad.imageUrls.filter(
                  (u): u is string => typeof u === "string" && Boolean(u),
                ),
              }
            : {}),
          ...(typeof ad.videoPreviewUrl === "string"
            ? { videoPreviewUrl: ad.videoPreviewUrl }
            : {}),
          ...(typeof ad.landingUrl === "string"
            ? { landingUrl: ad.landingUrl }
            : {}),
          ...(typeof ad.impressionRank === "number" &&
          Number.isFinite(ad.impressionRank)
            ? { impressionRank: ad.impressionRank }
            : {}),
          ...(typeof ad.isEuDsaEligible === "boolean"
            ? { isEuDsaEligible: ad.isEuDsaEligible }
            : {}),
          ...(typeof ad.euTotalReach === "number" &&
          Number.isFinite(ad.euTotalReach)
            ? { euTotalReach: ad.euTotalReach }
            : {}),
          ...(isPlainObject(ad.euTargetSummary)
            ? {
                euTargetSummary: ad.euTargetSummary as unknown as NonNullable<
                  PaidAdsValue["sampleAds"]
                >[number]["euTargetSummary"],
              }
            : {}),
          ...(isPlainObject(ad.euDemographics)
            ? {
                euDemographics: ad.euDemographics as unknown as NonNullable<
                  PaidAdsValue["sampleAds"]
                >[number]["euDemographics"],
              }
            : {}),
          ...(ad.hasVideo === true ? { hasVideo: true } : {}),
          ...(typeof ad.channel === "string" ? { channel: ad.channel } : {}),
          ...(typeof ad.country === "string" ? { country: ad.country } : {}),
        }))
      : [],
    platforms:
      v.platforms &&
      typeof v.platforms === "object" &&
      !Array.isArray(v.platforms)
        ? (v.platforms as PaidAdsValue["platforms"])
        : undefined,
    tregCallId: typeof v.tregCallId === "string" ? v.tregCallId : null,
    costStatus:
      v.costStatus === "free" ||
      v.costStatus === "confirmed" ||
      v.costStatus === "uncertain" ||
      v.costStatus === "not_charged"
        ? v.costStatus
        : undefined,
    costSource:
      v.costSource === "provider_header" ||
      v.costSource === "estimated_from_quote" ||
      v.costSource === "cache" ||
      v.costSource === "none"
        ? v.costSource
        : undefined,
  };
}

interface PaidAdsChannelLabels {
  channelKey: string;
  shortLabel: string;
  libraryLabel: string;
}

function resolvePaidAdsChannelLabels(
  obs: ObservationRecord,
  pa: PaidAdsValue,
): PaidAdsChannelLabels {
  const rawChannel = (pa.channel || "").trim().toLowerCase();
  const provider = (obs.provider || "").trim().toLowerCase();

  let channelKey = rawChannel;
  if (!channelKey) {
    if (provider.includes("google")) channelKey = "google_youtube";
    else if (provider.includes("tiktok")) channelKey = "tiktok";
    else if (provider.includes("linkedin")) channelKey = "linkedin";
    else if (provider.includes("meta")) channelKey = "meta";
  }

  switch (channelKey) {
    case "google_youtube":
    case "google":
    case "youtube":
      return {
        channelKey: "google_youtube",
        shortLabel: "Google / YouTube",
        libraryLabel: "Google Ads Transparency",
      };
    case "tiktok":
      return {
        channelKey: "tiktok",
        shortLabel: "TikTok",
        libraryLabel: "TikTok Ad Library",
      };
    case "linkedin":
      return {
        channelKey: "linkedin",
        shortLabel: "LinkedIn",
        libraryLabel: "LinkedIn Ad Library",
      };
    case "meta":
      return {
        channelKey: "meta",
        shortLabel: "Meta",
        libraryLabel: "Meta Ad Library",
      };
    default:
      return {
        channelKey: channelKey || "unknown",
        shortLabel: "Paid",
        libraryLabel: "Ad Library",
      };
  }
}

export interface PaidAdsDisplaySummary {
  isImportedOk: boolean;
  isFailedSnapshot: boolean;
  isUncertainBilling: boolean;
  channelLabel: string;
  libraryLabel: string;
  kpiValue: string;
  kpiSubtitle: string;
  matrixHeadline: string;
  snapshotBadgeLabel: string;
  errorMessage: string | null;
}

/**
 * Computes honest UI display strings for Paid Ads observations across Meta,
 * Google/YouTube, TikTok, and LinkedIn.
 * - Requires `obs.status === "ok"` before showing ad counts or "Imported" labels.
 * - Flags `costStatus === "uncertain"` independently of `obs.status` without
 *   assuming every uncertain billing outcome was a timeout.
 */
export function getPaidAdsDisplaySummary(
  obs: ObservationRecord | undefined,
): PaidAdsDisplaySummary {
  if (!obs) {
    return {
      isImportedOk: false,
      isFailedSnapshot: false,
      isUncertainBilling: false,
      channelLabel: "Paid",
      libraryLabel: "Ad Libraries",
      kpiValue: "3 libraries",
      kpiSubtitle: "Meta, Google & TikTok links",
      matrixHeadline: "Direct links to Meta, Google & TikTok Ad Libraries.",
      snapshotBadgeLabel: "Links only",
      errorMessage: null,
    };
  }

  const pa = asPaidAds(obs);
  const { shortLabel, libraryLabel } = resolvePaidAdsChannelLabels(obs, pa);
  const isUncertainBilling = pa.costStatus === "uncertain";

  if (pa.mode !== "advertiser_snapshot") {
    return {
      isImportedOk: false,
      isFailedSnapshot: false,
      isUncertainBilling,
      channelLabel: shortLabel,
      libraryLabel,
      kpiValue: "3 libraries",
      kpiSubtitle: "Meta, Google & TikTok links",
      matrixHeadline: "Direct links to Meta, Google & TikTok Ad Libraries.",
      snapshotBadgeLabel: "Links only",
      errorMessage: null,
    };
  }

  if (obs.status !== "ok") {
    const errText =
      obs.error?.message ||
      obs.warnings[0] ||
      (isUncertainBilling
        ? `${libraryLabel} request did not confirm billing status; review pending reconciliation.`
        : `${libraryLabel} import did not complete.`);

    return {
      isImportedOk: false,
      isFailedSnapshot: true,
      isUncertainBilling,
      channelLabel: shortLabel,
      libraryLabel,
      kpiValue: isUncertainBilling ? "Pending billing" : "Import failed",
      kpiSubtitle: isUncertainBilling
        ? `${libraryLabel} · billing pending confirmation`
        : `${libraryLabel} import failed`,
      matrixHeadline: isUncertainBilling
        ? `${libraryLabel} import incomplete (billing pending confirmation)`
        : `${libraryLabel} import failed (no snapshot captured)`,
      snapshotBadgeLabel: isUncertainBilling
        ? "Billing pending check"
        : "Import failed",
      errorMessage: errText,
    };
  }

  const count = pa.activeAdCount ?? pa.adsReturned ?? 0;
  const countHeadline = `${
    pa.activeAdCount !== null && pa.activeAdCount !== undefined
      ? `${pa.activeAdCount} active ${shortLabel} ads`
      : `${pa.adsReturned ?? 0} ${shortLabel} ads captured`
  }${pa.truncated ? " (first page)" : ""}`;

  return {
    isImportedOk: true,
    isFailedSnapshot: false,
    isUncertainBilling,
    channelLabel: shortLabel,
    libraryLabel,
    kpiValue: `${count} ads`,
    kpiSubtitle: isUncertainBilling
      ? `Imported from ${libraryLabel} · billing pending check`
      : `Imported from ${libraryLabel}`,
    matrixHeadline: isUncertainBilling
      ? `${countHeadline} · billing pending check`
      : countHeadline,
    snapshotBadgeLabel: isUncertainBilling
      ? "Billing pending check"
      : pa.activeAdCount != null
        ? `${pa.activeAdCount} active ads`
        : `${pa.adsReturned ?? 0} ads`,
    errorMessage: null,
  };
}
