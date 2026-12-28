/**
 * Collector 3: EU DSA Ad Libraries Feasibility Probe
 * - Meta Ad Library (web + unauthenticated Graph API capability probe)
 * - Google Ads Transparency Center (public domain search URL)
 * - TikTok Commercial Content Library (web + unauthenticated API capability probe)
 *
 * Strictly respectful: never bypasses JS challenges or auth walls.
 * Always produces verified deep-link URLs as Layer 1 fallback.
 */

import { safeFetch } from "../lib/http.mjs";
import { COLLECTOR_STATUS, makeCollectorResult } from "../lib/schema.mjs";

/**
 * Run once per benchmark run to verify unauthenticated API responses without repeating auth-fail calls per brand.
 */
export async function probeAdLibraryApisOnce() {
  const [metaApi, tiktokApi] = await Promise.all([
    safeFetch(
      "https://graph.facebook.com/v21.0/ads_archive?search_terms=test&ad_reached_countries=[%27FR%27]",
      { timeoutMs: 8000 }
    ),
    safeFetch("https://open.tiktokapis.com/v2/research/adlib/ad/query/", {
      method: "POST",
      timeoutMs: 8000,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ filters: { ad_published_date_range: { min: "20260101", max: "20260102" } } }),
    }),
  ]);

  return {
    metaGraphApi: {
      endpoint: "https://graph.facebook.com/v21.0/ads_archive",
      status: metaApi.status,
      latencyMs: Math.round(metaApi.latencyMs),
      zeroKeyWorks: false,
      reason: `HTTP ${metaApi.status}: ${metaApi.text.slice(0, 140)}`,
    },
    tiktokAdLibApi: {
      endpoint: "https://open.tiktokapis.com/v2/research/adlib/ad/query/",
      status: tiktokApi.status,
      latencyMs: Math.round(tiktokApi.latencyMs),
      zeroKeyWorks: false,
      reason: `HTTP ${tiktokApi.status}: ${tiktokApi.text.slice(0, 140)}`,
    },
  };
}

export async function collectEuAdLibraries(brand, context) {
  const t0 = performance.now();
  const country = (context.country || "FR").toUpperCase();
  const apiCapabilities = context.adLibraryApiCapabilities || null;

  const metaWebUrl = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${encodeURIComponent(country)}&q=${encodeURIComponent(brand.name)}&search_type=keyword_unordered`;
  const googleWebUrl = `https://adstransparency.google.com/?region=${encodeURIComponent(country)}&domain=${encodeURIComponent(brand.domain)}`;
  const tiktokWebUrl = `https://library.tiktok.com/ads?region=${encodeURIComponent(country)}&adv_name=${encodeURIComponent(brand.name)}`;

  const [metaRes, googleRes, tiktokRes] = await Promise.all([
    safeFetch(metaWebUrl, { timeoutMs: 9000, maxBytes: 40_000 }),
    safeFetch(googleWebUrl, { timeoutMs: 10000, maxBytes: 80_000 }),
    safeFetch(tiktokWebUrl, { timeoutMs: 10000, maxBytes: 60_000 }),
  ]);

  const classifyWebProbe = (platform, res) => {
    if (res.error) {
      return {
        platform,
        status: res.status,
        latencyMs: Math.round(res.latencyMs),
        automatedExtraction: "blocked",
        detail: `Network error: ${res.error}`,
      };
    }
    if (res.status === 403 || res.wafSignals.length > 0) {
      return {
        platform,
        status: res.status,
        latencyMs: Math.round(res.latencyMs),
        automatedExtraction: "blocked_js_challenge",
        detail: `HTTP ${res.status} (${res.wafSignals.join(", ") || "forbidden"}); browser/token required.`,
      };
    }
    if (res.ok) {
      // Check whether response is a client-side SPA shell without embedded ad listings
      const looksLikeSpaShell =
        res.text.includes("pumbaa-rule") ||
        /<title><\/title>/i.test(res.text) ||
        !/ad_archive_id|creative_body/i.test(res.text);
      return {
        platform,
        status: res.status,
        latencyMs: Math.round(res.latencyMs),
        bytes: res.byteLength,
        automatedExtraction: looksLikeSpaShell ? "spa_shell_link_only" : "html_extractable",
        detail: looksLikeSpaShell
          ? `HTTP 200 (${res.byteLength} bytes), client-rendered SPA shell — no static ad count/creatives in raw HTML; usable as verified deep link.`
          : "HTTP 200 with static content.",
      };
    }
    return {
      platform,
      status: res.status,
      latencyMs: Math.round(res.latencyMs),
      automatedExtraction: "unavailable",
      detail: `HTTP ${res.status}`,
    };
  };

  const platforms = {
    meta: {
      ...classifyWebProbe("meta_ad_library", metaRes),
      deepLink: metaWebUrl,
      officialApiZeroKey: apiCapabilities?.metaGraphApi || null,
    },
    google: {
      ...classifyWebProbe("google_ads_transparency", googleRes),
      deepLink: googleWebUrl,
      officialApiZeroKey: {
        zeroKeyWorks: false,
        note: "No zero-key REST lookup by domain; EU DSA bulk exports exist via Transparency Report / BigQuery, or live lookup via Layer 2 connector.",
      },
    },
    tiktok: {
      ...classifyWebProbe("tiktok_commercial_content", tiktokRes),
      deepLink: tiktokWebUrl,
      officialApiZeroKey: apiCapabilities?.tiktokAdLibApi || null,
    },
  };

  return makeCollectorResult({
    collectorId: "eu_dsa_ad_libraries",
    status: COLLECTOR_STATUS.LINK_ONLY,
    latencyMs: performance.now() - t0,
    summary: `Link-only in Layer 1: Meta=${platforms.meta.status}/${platforms.meta.automatedExtraction}, Google=${platforms.google.status}/${platforms.google.automatedExtraction}, TikTok=${platforms.tiktok.status}/${platforms.tiktok.automatedExtraction}.`,
    data: {
      country,
      platforms,
    },
    warnings: [
      "Zero-key server-side ad creative extraction is not available across Meta (403 JS challenge + OAuth API), Google (SPA shell), or TikTok (SPA shell + OAuth API). Layer 1 provides verified deep-link URLs; Layer 2 BYOK connectors (Meta Graph token, TikTok Research API, Apify/Treg) unlock counts & creatives.",
    ],
    links: [
      { label: `Meta Ad Library (${country})`, url: metaWebUrl },
      { label: `Google Ads Transparency (${country})`, url: googleWebUrl },
      { label: `TikTok Commercial Library (${country})`, url: tiktokWebUrl },
    ],
  });
}
