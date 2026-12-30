import type {
  CampaignChannel,
  CampaignSourceType,
} from "../shared/campaign-taxonomy.js";

export const ALLOWLISTED_TREG_ENDPOINT = "virloai.meta-ads.library.advertiser";
export const SCRAPECREATORS_TREG_ENDPOINT =
  "scrapecreators.v1-facebook-adlibrary-company-ads";
export const SCRAPECREATORS_GOOGLE_ADS_ENDPOINT =
  "scrapecreators.v1-google-company-ads";
export const SCRAPECREATORS_TIKTOK_ADS_ENDPOINT =
  "scrapecreators.v1-tiktok-ad-library-search";
export const ANYAPI_LINKEDIN_ADS_ENDPOINT = "anyapi.linkedin.ads_search";
export const HARVESTAPI_LINKEDIN_ADS_ENDPOINT =
  "harvestapi.linkedin.ads.search";

export const ALLOWLISTED_TREG_ENDPOINTS = [
  ALLOWLISTED_TREG_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
  SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
  SCRAPECREATORS_TIKTOK_ADS_ENDPOINT,
  ANYAPI_LINKEDIN_ADS_ENDPOINT,
  HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
] as const;

export type AllowlistedTregEndpoint =
  (typeof ALLOWLISTED_TREG_ENDPOINTS)[number];

export const TREG_ALLOWED_ORIGIN = "https://treg.to";
export const TREG_CATALOG_URL = `${TREG_ALLOWED_ORIGIN}/catalog/meta-ads/library.advertiser`;

export const TREG_CATALOG_URLS: Record<AllowlistedTregEndpoint, string> = {
  [ALLOWLISTED_TREG_ENDPOINT]: TREG_CATALOG_URL,
  [SCRAPECREATORS_TREG_ENDPOINT]: `${TREG_ALLOWED_ORIGIN}/catalog/scrapecreators/v1-facebook-adlibrary-company-ads`,
  [SCRAPECREATORS_GOOGLE_ADS_ENDPOINT]: `${TREG_ALLOWED_ORIGIN}/catalog/scrapecreators/v1-google-company-ads`,
  [SCRAPECREATORS_TIKTOK_ADS_ENDPOINT]: `${TREG_ALLOWED_ORIGIN}/catalog/scrapecreators/v1-tiktok-ad-library-search`,
  [ANYAPI_LINKEDIN_ADS_ENDPOINT]: `${TREG_ALLOWED_ORIGIN}/catalog/anyapi/linkedin.ads_search`,
  [HARVESTAPI_LINKEDIN_ADS_ENDPOINT]: `${TREG_ALLOWED_ORIGIN}/catalog/harvestapi/linkedin.ads.search`,
};

/**
 * Live-verified fixed per-call USD rate for ScrapeCreators company ads ($0.00188/call).
 * Always capped server-side via X-Treg-Route-Max-Cost on every live Treg call.
 */
export const VERIFIED_FIXED_TREG_PRICES_USD: Partial<
  Record<AllowlistedTregEndpoint, number>
> = {
  [SCRAPECREATORS_TREG_ENDPOINT]: 0.00188,
};

export interface TregEndpointMeta {
  endpoint: AllowlistedTregEndpoint;
  channel: Extract<
    CampaignChannel,
    "meta" | "google_youtube" | "tiktok" | "linkedin"
  >;
  provider: Extract<
    CampaignSourceType,
    | "treg_meta_ads"
    | "treg_google_ads"
    | "treg_tiktok_ads"
    | "treg_linkedin_ads"
  >;
  targetKind: "meta_page_id" | "domain" | "query";
}

export const TREG_ENDPOINT_META: Record<
  AllowlistedTregEndpoint,
  TregEndpointMeta
> = {
  [ALLOWLISTED_TREG_ENDPOINT]: {
    endpoint: ALLOWLISTED_TREG_ENDPOINT,
    channel: "meta",
    provider: "treg_meta_ads",
    targetKind: "meta_page_id",
  },
  [SCRAPECREATORS_TREG_ENDPOINT]: {
    endpoint: SCRAPECREATORS_TREG_ENDPOINT,
    channel: "meta",
    provider: "treg_meta_ads",
    targetKind: "meta_page_id",
  },
  [SCRAPECREATORS_GOOGLE_ADS_ENDPOINT]: {
    endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
    channel: "google_youtube",
    provider: "treg_google_ads",
    targetKind: "domain",
  },
  [SCRAPECREATORS_TIKTOK_ADS_ENDPOINT]: {
    endpoint: SCRAPECREATORS_TIKTOK_ADS_ENDPOINT,
    channel: "tiktok",
    provider: "treg_tiktok_ads",
    targetKind: "query",
  },
  [ANYAPI_LINKEDIN_ADS_ENDPOINT]: {
    endpoint: ANYAPI_LINKEDIN_ADS_ENDPOINT,
    channel: "linkedin",
    provider: "treg_linkedin_ads",
    targetKind: "query",
  },
  [HARVESTAPI_LINKEDIN_ADS_ENDPOINT]: {
    endpoint: HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
    channel: "linkedin",
    provider: "treg_linkedin_ads",
    targetKind: "query",
  },
};

export function isAllowlistedTregEndpoint(
  endpoint: string,
): endpoint is AllowlistedTregEndpoint {
  return (ALLOWLISTED_TREG_ENDPOINTS as readonly string[]).includes(endpoint);
}

export function getTregEndpointMeta(endpoint: string): TregEndpointMeta {
  if (isAllowlistedTregEndpoint(endpoint)) {
    return TREG_ENDPOINT_META[endpoint];
  }
  return TREG_ENDPOINT_META[ALLOWLISTED_TREG_ENDPOINT];
}
