export const ALLOWLISTED_TREG_ENDPOINT = "virloai.meta-ads.library.advertiser";
export const SCRAPECREATORS_TREG_ENDPOINT =
  "scrapecreators.v1-facebook-adlibrary-company-ads";
export const ALLOWLISTED_TREG_ENDPOINTS = [
  ALLOWLISTED_TREG_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
] as const;
export type AllowlistedTregEndpoint = (typeof ALLOWLISTED_TREG_ENDPOINTS)[number];
