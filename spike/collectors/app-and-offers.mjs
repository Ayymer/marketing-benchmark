/**
 * Collector 4: Public App Store Metadata (Apple iTunes Search/Lookup API)
 * & Public Pricing / Offer Page Reachability.
 *
 * Sector-agnostic:
 * - Uses Apple App ID discovered from homepage HTML if present, otherwise iTunes Search API with domain/name matching.
 * - Probes at most 1-2 candidate public pricing/offer pages discovered from homepage HTML or optional preset hints.
 */

import { extractHtmlTitle, safeFetch } from "../lib/http.mjs";
import { COLLECTOR_STATUS, makeCollectorResult } from "../lib/schema.mjs";

function normalizeHost(urlStr) {
  try {
    return new URL(urlStr).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function matchItunesApp(results, brand) {
  if (!Array.isArray(results) || results.length === 0) return null;
  const apex = brand.domain.split(".")[0].toLowerCase();
  const brandLower = brand.name.toLowerCase();
  const aliases = (brand.aliases || []).map((a) => a.toLowerCase());
  const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactWordRe = new RegExp(`(^|[^a-z0-9])(${escapeRe(brandLower)}|${escapeRe(apex)})($|[^a-z0-9])`, "i");

  let best = null;
  let bestScore = -1;

  for (const app of results) {
    let score = 0;
    const sellerHost = normalizeHost(app.sellerUrl || "");
    const trackName = String(app.trackName || "").toLowerCase();
    const sellerName = String(app.sellerName || "").toLowerCase();
    const bundleId = String(app.bundleId || "").toLowerCase();
    const domainMatched = Boolean(
      sellerHost && (sellerHost === brand.domain || sellerHost.endsWith(`.${brand.domain}`))
    );

    if (domainMatched) score += 100;
    if (bundleId.split(".").includes(apex)) score += 35;
    if (exactWordRe.test(trackName)) score += 30;
    if (exactWordRe.test(sellerName)) score += 25;
    if (aliases.some((a) => trackName.includes(a) || sellerName.includes(a))) score += 20;
    if ((app.userRatingCount || 0) >= 50) score += 10;

    // Require either sellerUrl domain verification OR a strong exact-word match with real ratings
    const credible = domainMatched || (score >= 55 && (app.userRatingCount || 0) >= 10);
    if (credible && score > bestScore) {
      bestScore = score;
      best = { app, score };
    }
  }

  return best;
}

function summarizeItunesApp(app, matchMethod, matchScore) {
  return {
    matchMethod,
    matchScore,
    trackId: app.trackId,
    trackName: app.trackName,
    bundleId: app.bundleId,
    sellerName: app.sellerName,
    sellerUrl: app.sellerUrl || null,
    primaryGenre: app.primaryGenreName || null,
    rating: typeof app.averageUserRating === "number" ? Number(app.averageUserRating.toFixed(2)) : null,
    ratingCount: app.userRatingCount ?? null,
    version: app.version || null,
    currentVersionReleaseDate: app.currentVersionReleaseDate || null,
    formattedPrice: app.formattedPrice || null,
    screenshotCount: Array.isArray(app.screenshotUrls) ? app.screenshotUrls.length : 0,
    storeUrl: app.trackViewUrl || null,
  };
}

export async function collectAppAndOffers(brand, context) {
  const t0 = performance.now();
  const country = (context.country || "FR").toLowerCase();
  const warnings = [];
  const links = [];

  const homeData = context.dnsMarTechData?.homepage || null;
  const discoveredAppleId = homeData?.storeLinks?.appleAppId || null;
  const discoveredGooglePlayId = homeData?.storeLinks?.googlePlayId || null;

  // 1. Apple iTunes API (lookup by homepage-discovered ID if available, else search)
  let appResult = null;
  let itunesStatus = 0;
  let itunesError = null;

  if (discoveredAppleId) {
    const lookupUrl = `https://itunes.apple.com/lookup?id=${encodeURIComponent(discoveredAppleId)}&country=${encodeURIComponent(country)}`;
    const res = await safeFetch(lookupUrl, { timeoutMs: 8000 });
    itunesStatus = res.status;
    if (res.ok) {
      try {
        const json = JSON.parse(res.text);
        if (json.results?.[0]) {
          appResult = summarizeItunesApp(json.results[0], "homepage_app_id_lookup", 100);
        }
      } catch (e) {
        itunesError = String(e.message);
      }
    } else {
      itunesError = res.error || `HTTP ${res.status}`;
    }
  }

  if (!appResult) {
    const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(brand.name)}&country=${encodeURIComponent(country)}&entity=software&limit=5`;
    const res = await safeFetch(searchUrl, { timeoutMs: 8000 });
    itunesStatus = res.status;
    if (res.ok) {
      try {
        const json = JSON.parse(res.text);
        const matched = matchItunesApp(json.results || [], brand);
        if (matched) {
          appResult = summarizeItunesApp(matched.app, "itunes_search_api", matched.score);
        } else {
          warnings.push(`No confident iOS app match for "${brand.name}" in store=${country} (raw hits=${json.resultCount ?? 0}).`);
        }
      } catch (e) {
        itunesError = String(e.message);
      }
    } else {
      itunesError = res.error || `HTTP ${res.status}`;
      warnings.push(`Apple iTunes API failed: ${itunesError}`);
    }
  }

  if (appResult?.storeUrl) {
    links.push({ label: `Apple App Store (${appResult.trackName})`, url: appResult.storeUrl });
  }
  if (homeData?.storeLinks?.googlePlayUrl) {
    links.push({ label: `Google Play (${discoveredGooglePlayId})`, url: homeData.storeLinks.googlePlayUrl });
  }

  // 2. Public Pricing / Offer Page Reachability (max 2 respectful checks)
  const candidateOfferUrls = [];
  const seen = new Set();
  const pushCandidate = (url, source) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    candidateOfferUrls.push({ url, source });
  };

  // Prefer links discovered directly on the brand's homepage
  for (const link of homeData?.discoveredOfferLinks || []) {
    pushCandidate(link.url, "homepage_link");
    if (candidateOfferUrls.length >= 2) break;
  }

  // Fallback to optional preset hints (if homepage didn't expose links or was WAF-blocked)
  if (candidateOfferUrls.length === 0 && brand.hintedOfferPaths?.length > 0) {
    for (const p of brand.hintedOfferPaths.slice(0, 2)) {
      const full = p.startsWith("http") ? p : `https://${brand.domain}${p.startsWith("/") ? p : `/${p}`}`;
      pushCandidate(full, "config_hint");
    }
  }

  // Generic sector-agnostic fallback for arbitrary domains with no hints
  if (candidateOfferUrls.length === 0) {
    pushCandidate(`https://${brand.domain}/pricing`, "generic_fallback");
  }

  const offerChecks = [];
  for (const cand of candidateOfferUrls.slice(0, 2)) {
    const res = await safeFetch(cand.url, { timeoutMs: 8000, maxBytes: 120_000 });
    const reachable = res.ok && res.wafSignals.length === 0;
    const isPdf = /application\/pdf/i.test(res.contentType);
    const title = reachable && !isPdf && res.text ? extractHtmlTitle(res.text) : null;
    // Basic pricing signal check in static HTML (currencies or plan keywords) — only when page is reachable
    const hasPriceTokens =
      reachable && !isPdf && res.text
        ? /(\d+[.,]?\d*\s*(€|\$|£|EUR|USD)|\bgratuit\b|\bfree\b|\b\/\s*(mois|mo|month|year|an)\b)/i.test(res.text)
        : false;

    offerChecks.push({
      requestedUrl: cand.url,
      finalUrl: res.finalUrl,
      source: cand.source,
      status: res.status,
      reachable,
      contentType: res.contentType.split(";")[0] || null,
      isPdf,
      title,
      hasStaticPriceTokens: hasPriceTokens,
      wafSignals: res.wafSignals,
      latencyMs: Math.round(res.latencyMs),
      error: res.error,
    });

    if (reachable) {
      links.push({ label: `Offer/Pricing page (${cand.source})`, url: res.finalUrl });
      break; // Stop after first confirmed reachable offer/pricing page to stay respectful
    }
  }

  const anyOfferReachable = offerChecks.some((c) => c.reachable);
  if (!anyOfferReachable) {
    warnings.push(
      `No public pricing/offer page confirmed reachable (${offerChecks.map((c) => `${c.requestedUrl} -> HTTP ${c.status || "err"}`).join("; ")}).`
    );
  }

  let status = COLLECTOR_STATUS.OK;
  if (!appResult && !anyOfferReachable) {
    status = itunesError ? COLLECTOR_STATUS.ERROR : COLLECTOR_STATUS.PARTIAL;
  } else if (!appResult || !anyOfferReachable) {
    status = COLLECTOR_STATUS.PARTIAL;
  }

  const appSummary = appResult
    ? `iOS "${appResult.trackName}" ${appResult.rating ?? "n/a"}★ (${appResult.ratingCount ?? 0} ratings, v${appResult.version})`
    : "No iOS app matched";
  const offerSummary = anyOfferReachable
    ? `Offer page reachable (${offerChecks.find((c) => c.reachable)?.status})`
    : `Offer page unreachable (${offerChecks[0]?.status || "n/a"})`;

  return makeCollectorResult({
    collectorId: "app_and_offers",
    status,
    latencyMs: performance.now() - t0,
    summary: `${appSummary} | ${offerSummary}`,
    data: {
      itunesApiStatus: itunesStatus,
      iosApp: appResult,
      googlePlayLinkDetected: discoveredGooglePlayId
        ? { packageId: discoveredGooglePlayId, url: homeData.storeLinks.googlePlayUrl }
        : null,
      offerPages: offerChecks,
    },
    warnings,
    links,
    error: itunesError,
  });
}
