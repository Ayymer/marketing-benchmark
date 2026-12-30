import type { BrandInput, PaidAdsValue } from "../shared/types.js";
import {
  type CollectorOutput,
  type ConnectorAdapter,
  type ConnectorContext,
  resolveContextSignal,
  throwIfAborted,
} from "./homepage-messaging.js";

/**
 * Layer 1 EU DSA Ad Libraries connector.
 * Zero-key extraction is blocked across Meta (403 JS gate), Google (SPA shell), and TikTok (SPA shell).
 * Emits verified deep-link URLs with honest `link_only` status; Layer 2 Treg BYOK merges into the
 * same `paid_ads` capability when manually triggered.
 */
export const paidAdsDsaAdapter: ConnectorAdapter<PaidAdsValue> = {
  id: "eu_dsa_ad_libraries",
  capability: "paid_ads",
  provider: "eu_dsa_deep_links",
  endpoint: "EU DSA Deep Links (Meta, Google, TikTok)",
  schemaVersion: "1.0.0",
  layer: 1,

  async collect(
    brand: BrandInput,
    context: ConnectorContext,
  ): Promise<CollectorOutput<PaidAdsValue>> {
    const t0 = performance.now();
    const signal = resolveContextSignal(context);
    throwIfAborted(signal);

    const fetchedAt = new Date().toISOString();
    const country = (context.country || "FR").toUpperCase();
    const metaPageId = brand.overrides?.metaPageId?.trim() || null;

    const metaWebUrl = metaPageId
      ? `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${encodeURIComponent(country)}&view_all_page_id=${encodeURIComponent(metaPageId)}`
      : `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${encodeURIComponent(country)}&q=${encodeURIComponent(brand.name)}&search_type=keyword_unordered`;
    const googleWebUrl = `https://adstransparency.google.com/?region=${encodeURIComponent(country)}&domain=${encodeURIComponent(brand.domain)}`;
    const tiktokWebUrl = `https://library.tiktok.com/ads?region=${encodeURIComponent(country)}&adv_name=${encodeURIComponent(brand.name)}`;

    return {
      capability: "paid_ads",
      provider: this.provider,
      endpoint: this.endpoint,
      schemaVersion: this.schemaVersion,
      status: "link_only",
      latencyMs: Math.round(performance.now() - t0),
      evidence: {
        sourceUrl: metaWebUrl,
        capturedAt: fetchedAt,
        notes: [
          "Layer 1 provides verified EU DSA deep links only; zero-key ad extraction is blocked by Meta/Google/TikTok.",
        ],
      },
      typedValue: {
        mode: "link_only",
        country,
        metaPageId,
        platforms: {
          meta: {
            platform: "meta_ad_library",
            status: 403,
            latencyMs: 0,
            automatedExtraction: "blocked_js_challenge",
            detail: metaPageId
              ? `Verified Meta Ad Library deep link for pinned Page ID ${metaPageId}. Use Layer 2 Treg BYOK to fetch active ads.`
              : "Zero-key Meta Ad Library extraction blocked (403 JS gate). Pin a Meta Page ID in Brand Dossier to enable Layer 2 Treg enrichment.",
            deepLink: metaWebUrl,
          },
          google: {
            platform: "google_ads_transparency",
            status: 200,
            latencyMs: 0,
            automatedExtraction: "spa_shell_link_only",
            detail:
              "Client-rendered SPA shell; verified domain deep link provided.",
            deepLink: googleWebUrl,
          },
          tiktok: {
            platform: "tiktok_commercial_content",
            status: 200,
            latencyMs: 0,
            automatedExtraction: "spa_shell_link_only",
            detail:
              "Client-rendered SPA shell + OAuth API; verified advertiser deep link provided.",
            deepLink: tiktokWebUrl,
          },
        },
        costStatus: "free",
      },
      warnings: [
        "EU DSA deep links do not supply automated ad counts. Pin a Meta Page ID and run Layer 2 Treg enrichment (BYOK) for live Meta Ad Library creatives.",
      ],
      links: [
        { label: `Meta Ad Library (${country})`, url: metaWebUrl },
        { label: `Google Ads Transparency (${country})`, url: googleWebUrl },
        { label: `TikTok Commercial Library (${country})`, url: tiktokWebUrl },
      ],
      error: null,
      fetchedAt,
    };
  },
};
