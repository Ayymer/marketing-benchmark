import type { SafeFetchResult } from "../net/safe-fetch.js";
import type {
  BrandInput,
  MobileAppValue,
  ObservationLink,
} from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import { extractStoreLinksFromHtml } from "./comms-martech.js";
import {
  type CollectorOutput,
  type ConnectorAdapter,
  type ConnectorContext,
  collectorSafeFetch,
  resolveContextSignal,
  sanitizeCollectorText,
  throwIfAborted,
} from "./homepage-messaging.js";

export interface ItunesAppItem {
  trackId: number;
  trackName: string;
  bundleId: string;
  sellerName: string;
  sellerUrl?: string;
  primaryGenreName?: string;
  averageUserRating?: number;
  userRatingCount?: number;
  version?: string;
  currentVersionReleaseDate?: string;
  formattedPrice?: string;
  screenshotUrls?: string[];
  trackViewUrl?: string;
}

function normalizeHost(urlStr: string): string {
  try {
    return new URL(urlStr).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

/**
 * False-positive guard for iTunes Search API:
 * Requires either `sellerUrl` matching the brand's domain OR a strong exact-word match
 * combined with real user rating volume (>= 10 ratings), preventing false positives like `example.com`.
 */
export function matchItunesApp(
  results: ItunesAppItem[],
  brand: Pick<BrandInput, "domain" | "name" | "aliases">,
): { app: ItunesAppItem; score: number } | null {
  if (!Array.isArray(results) || results.length === 0) return null;
  const apex = (brand.domain.split(".")[0] || "").toLowerCase();
  const brandLower = brand.name.toLowerCase();
  const aliases = (brand.aliases || []).map((a) => a.toLowerCase());
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactWordRe = new RegExp(
    `(^|[^a-z0-9])(${escapeRe(brandLower)}|${escapeRe(apex)})($|[^a-z0-9])`,
    "i",
  );

  let best: { app: ItunesAppItem; score: number } | null = null;
  let bestScore = -1;

  for (const app of results) {
    let score = 0;
    const sellerHost = normalizeHost(app.sellerUrl || "");
    const trackName = String(app.trackName || "").toLowerCase();
    const sellerName = String(app.sellerName || "").toLowerCase();
    const bundleId = String(app.bundleId || "").toLowerCase();
    const domainMatched = Boolean(
      sellerHost &&
        (sellerHost === brand.domain ||
          sellerHost.endsWith(`.${brand.domain}`)),
    );

    if (domainMatched) score += 100;
    if (bundleId.split(".").includes(apex)) score += 35;
    if (exactWordRe.test(trackName)) score += 30;
    if (exactWordRe.test(sellerName)) score += 25;
    if (aliases.some((a) => trackName.includes(a) || sellerName.includes(a))) {
      score += 20;
    }
    if ((app.userRatingCount || 0) >= 50) score += 10;

    const credible =
      domainMatched || (score >= 55 && (app.userRatingCount || 0) >= 10);
    if (credible && score > bestScore) {
      bestScore = score;
      best = { app, score };
    }
  }

  return best;
}

function summarizeItunesApp(
  app: ItunesAppItem,
  matchMethod: string,
  matchScore: number,
): NonNullable<MobileAppValue["iosApp"]> {
  return {
    matchMethod,
    matchScore,
    trackId: app.trackId,
    trackName: app.trackName,
    bundleId: app.bundleId,
    sellerName: app.sellerName,
    sellerUrl: sanitizeHttpUrl(app.sellerUrl),
    primaryGenre: app.primaryGenreName || null,
    rating:
      typeof app.averageUserRating === "number"
        ? Number(app.averageUserRating.toFixed(2))
        : null,
    ratingCount: app.userRatingCount ?? null,
    version: app.version || null,
    currentVersionReleaseDate: app.currentVersionReleaseDate || null,
    formattedPrice: app.formattedPrice || null,
    screenshotCount: Array.isArray(app.screenshotUrls)
      ? app.screenshotUrls.length
      : 0,
    storeUrl: sanitizeHttpUrl(app.trackViewUrl),
  };
}

export const mobileAppAdapter: ConnectorAdapter<MobileAppValue> = {
  id: "apple_itunes_app",
  capability: "mobile_app",
  provider: "apple_itunes_api",
  endpoint: "https://itunes.apple.com/lookup|search",
  schemaVersion: "1.0.0",
  layer: 1,

  async collect(
    brand: BrandInput,
    context: ConnectorContext,
  ): Promise<CollectorOutput<MobileAppValue>> {
    const t0 = performance.now();
    const signal = resolveContextSignal(context);
    throwIfAborted(signal);

    const fetchedAt = new Date().toISOString();
    const country = (context.country || "FR").toLowerCase();
    const sharedHomepageRes = context.shared?.homepageRes as
      | SafeFetchResult
      | undefined;

    const warnings: string[] = [];
    const links: ObservationLink[] = [];

    const storeLinks =
      sharedHomepageRes?.ok && sharedHomepageRes.wafSignals.length === 0
        ? extractStoreLinksFromHtml(sharedHomepageRes.text)
        : {
            appleAppId: null,
            appleUrl: null,
            googlePlayId: null,
            googlePlayUrl: null,
          };

    const pinnedAppleAppId = brand.overrides?.appleAppId?.trim() || null;
    const lookupAppleId = pinnedAppleAppId || storeLinks.appleAppId;
    const googlePlayId =
      brand.overrides?.googlePlayId?.trim() || storeLinks.googlePlayId;
    const googlePlayUrl = sanitizeHttpUrl(
      storeLinks.googlePlayUrl ||
        (googlePlayId
          ? `https://play.google.com/store/apps/details?id=${encodeURIComponent(googlePlayId)}`
          : null),
    );

    let iosApp: MobileAppValue["iosApp"] = null;
    let itunesStatus = 0;
    let itunesError: string | null = null;
    let sourceUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(brand.name)}&country=${encodeURIComponent(country)}`;

    if (lookupAppleId) {
      sourceUrl = `https://itunes.apple.com/lookup?id=${encodeURIComponent(lookupAppleId)}&country=${encodeURIComponent(country)}`;
      const res = await collectorSafeFetch(sourceUrl, context, {
        timeoutMs: 8_000,
      });
      itunesStatus = res.status;
      if (res.ok) {
        try {
          const json = JSON.parse(res.text) as { results?: ItunesAppItem[] };
          if (json.results?.[0]) {
            iosApp = summarizeItunesApp(
              json.results[0],
              pinnedAppleAppId
                ? "pinned_apple_app_id"
                : "homepage_app_id_lookup",
              100,
            );
          } else {
            warnings.push(
              `Apple App ID "${lookupAppleId}" returned no iTunes store match in country=${country}.`,
            );
          }
        } catch (e) {
          itunesError = sanitizeCollectorText(e);
        }
      } else {
        itunesError = sanitizeCollectorText(res.error || `HTTP ${res.status}`);
      }
    }

    if (!iosApp && !pinnedAppleAppId) {
      sourceUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(brand.name)}&country=${encodeURIComponent(country)}&entity=software&limit=5`;
      const res = await collectorSafeFetch(sourceUrl, context, {
        timeoutMs: 8_000,
      });
      itunesStatus = res.status;
      if (res.ok) {
        try {
          const json = JSON.parse(res.text) as {
            results?: ItunesAppItem[];
            resultCount?: number;
          };
          const matched = matchItunesApp(json.results || [], brand);
          if (matched) {
            iosApp = summarizeItunesApp(
              matched.app,
              "itunes_search_api",
              matched.score,
            );
          } else {
            warnings.push(
              `No confident iOS app match for "${brand.name}" in store=${country} (raw hits=${json.resultCount ?? 0}).`,
            );
          }
        } catch (e) {
          itunesError = sanitizeCollectorText(e);
        }
      } else {
        itunesError = sanitizeCollectorText(res.error || `HTTP ${res.status}`);
        warnings.push(`Apple iTunes API failed: ${itunesError}`);
      }
    }

    if (iosApp?.storeUrl) {
      links.push({
        label: `Apple App Store (${iosApp.trackName})`,
        url: iosApp.storeUrl,
      });
    }
    if (googlePlayUrl && googlePlayId) {
      links.push({
        label: `Google Play (${googlePlayId})`,
        url: googlePlayUrl,
      });
    }

    const status = iosApp ? "ok" : itunesError ? "error" : "partial";

    return {
      capability: "mobile_app",
      provider: this.provider,
      endpoint: this.endpoint,
      schemaVersion: this.schemaVersion,
      status,
      latencyMs: Math.round(performance.now() - t0),
      evidence: {
        sourceUrl,
        httpStatus: itunesStatus,
        capturedAt: fetchedAt,
        matchMethod: iosApp?.matchMethod || null,
      },
      typedValue: {
        country: country.toUpperCase(),
        pinnedAppleAppId,
        itunesApiStatus: itunesStatus,
        iosApp,
        googlePlayLinkDetected:
          googlePlayId && googlePlayUrl
            ? { packageId: googlePlayId, url: googlePlayUrl }
            : null,
      },
      warnings,
      links,
      error: itunesError
        ? { code: "ITUNES_ERROR", message: itunesError }
        : null,
      fetchedAt,
    };
  },
};
