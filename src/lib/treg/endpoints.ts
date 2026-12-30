import type {
  CampaignChannel,
  CampaignSourceType,
} from "../workspace/campaign-taxonomy";

export const ALLOWLISTED_TREG_ENDPOINT = "virloai.meta-ads.library.advertiser";
export const SCRAPECREATORS_TREG_ENDPOINT =
  "scrapecreators.v1-facebook-adlibrary-company-ads";
export const SCRAPECREATORS_GOOGLE_ADS_ENDPOINT =
  "scrapecreators.v1-google-company-ads";
export const SCRAPECREATORS_TIKTOK_ADS_ENDPOINT =
  "scrapecreators.v1-tiktok-ad-library-search";
export const ANYAPI_LINKEDIN_ADS_ENDPOINT = "anyapi.linkedin.ads_search";
export const HARVESTAPI_LINKEDIN_ADS_ENDPOINT = "harvestapi.linkedin.ads.search";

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

export interface TregEndpointMeta {
  endpoint: AllowlistedTregEndpoint;
  channel: Extract<CampaignChannel, "meta" | "google_youtube" | "tiktok" | "linkedin">;
  provider: Extract<
    CampaignSourceType,
    "treg_meta_ads" | "treg_google_ads" | "treg_tiktok_ads" | "treg_linkedin_ads"
  >;
  targetKind: "meta_page_id" | "domain" | "query";
}

export const TREG_ENDPOINT_META: Record<AllowlistedTregEndpoint, TregEndpointMeta> = {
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

export function getTregEndpointMeta(endpoint: string): TregEndpointMeta {
  if (endpoint in TREG_ENDPOINT_META) {
    return TREG_ENDPOINT_META[endpoint as AllowlistedTregEndpoint];
  }
  return TREG_ENDPOINT_META[ALLOWLISTED_TREG_ENDPOINT];
}
