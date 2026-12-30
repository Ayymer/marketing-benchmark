import { safeFetch, type SafeFetchOptions } from "../net/safe-fetch";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  ALLOWLISTED_TREG_ENDPOINTS,
  ANYAPI_LINKEDIN_ADS_ENDPOINT,
  HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
  SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
  SCRAPECREATORS_TIKTOK_ADS_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
  type AllowlistedTregEndpoint,
} from "./endpoints";

export {
  ALLOWLISTED_TREG_ENDPOINT,
  ALLOWLISTED_TREG_ENDPOINTS,
  ANYAPI_LINKEDIN_ADS_ENDPOINT,
  HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
  SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
  SCRAPECREATORS_TIKTOK_ADS_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
  type AllowlistedTregEndpoint,
};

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

export class TregPolicyError extends Error {
  public readonly code:
    | "ENDPOINT_NOT_ALLOWLISTED"
    | "PRICE_UNKNOWN"
    | "PRICE_CHANGED"
    | "TOKEN_NOT_CONFIGURED"
    | "APPROVAL_INVALID"
    | "APPROVAL_EXPIRED"
    | "APPROVAL_CONSUMED"
    | "CREDENTIAL_CHANGED"
    | "DUPLICATE_IN_FLIGHT"
    | "MISSING_META_PAGE_ID";
  public readonly httpStatus: number;

  constructor(
    code: TregPolicyError["code"],
    message: string,
    httpStatus = 400
  ) {
    super(message);
    this.name = "TregPolicyError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface TregPriceQuote {
  endpoint: string;
  unitPriceUsd: number;
  unitPriceMicro?: number;
  pricingModel: "fixed_per_call";
  sourceUrl: string;
  verifiedAt: string;
}

export type TregPriceFetcher = (
  endpoint: string
) => Promise<TregPriceQuote | null>;

export function usdToMicro(usd: number): number {
  return Math.round(usd * 1_000_000);
}

export function microToUsd(micro: number): number {
  return Number((micro / 1_000_000).toFixed(6));
}

export function isAllowlistedTregEndpoint(
  endpoint: string
): endpoint is AllowlistedTregEndpoint {
  return (ALLOWLISTED_TREG_ENDPOINTS as readonly string[]).includes(endpoint);
}

export function assertAllowlistedTregEndpoint(
  endpoint: string
): asserts endpoint is AllowlistedTregEndpoint {
  if (!isAllowlistedTregEndpoint(endpoint)) {
    throw new TregPolicyError(
      "ENDPOINT_NOT_ALLOWLISTED",
      `Endpoint "${endpoint}" is not allowlisted. Permitted endpoints: ${ALLOWLISTED_TREG_ENDPOINTS.join(", ")}.`,
      403
    );
  }
}

export function assertTregOriginUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.origin !== TREG_ALLOWED_ORIGIN || parsed.protocol !== "https:") {
    throw new TregPolicyError(
      "ENDPOINT_NOT_ALLOWLISTED",
      `Refusing Treg request to non-allowlisted origin "${parsed.origin}". Only "${TREG_ALLOWED_ORIGIN}" is permitted.`,
      403
    );
  }
  return parsed;
}

const VARIABLE_PRICING_HTML_RE =
  /\b(price\s+varies|variable\s+pricing|per\s*(row|item|result|record|ad|credit|page)|tiered\s+pricing|usage[- ]based)\b/i;

/**
 * Parses a fixed per-call USD price from Treg catalog HTML or JSON metadata.
 * Verifies endpoint identity and fixed pricing_model; rejects variable/per-row/unknown
 * pricing cleanly by returning null.
 */
export function parseFixedPriceFromCatalogPayload(
  endpoint: string,
  body: string,
  contentType: string
): number | null {
  const trimmedBody = body.trim();
  if (!trimmedBody) return null;

  // 1. JSON catalog payload support (structured metadata or mocked endpoint)
  if (/application\/json/i.test(contentType) || trimmedBody.startsWith("{")) {
    try {
      const json = JSON.parse(trimmedBody) as {
        endpoint?: unknown;
        price_varies?: unknown;
        pricing_model?: unknown;
        unit?: unknown;
        usd_per_call?: unknown;
        cost?: { per_call?: unknown; unit?: unknown; model?: unknown };
      };
      if (!json || typeof json !== "object" || Array.isArray(json)) return null;

      // Verify endpoint identity strictly when present (and require it if payload specifies another endpoint)
      if (typeof json.endpoint === "string" && json.endpoint.trim() !== endpoint) {
        return null;
      }

      if (json.price_varies === true) return null;

      // Verify pricing_model strictly when present
      const model =
        typeof json.pricing_model === "string"
          ? json.pricing_model.trim().toLowerCase()
          : typeof json.cost?.model === "string"
            ? json.cost.model.trim().toLowerCase()
            : null;
      if (model !== null && model !== "fixed_per_call" && model !== "fixed") {
        return null;
      }

      if (typeof json.unit === "string" && json.unit.trim().toLowerCase() !== "call") {
        return null;
      }
      if (
        typeof json.cost?.unit === "string" &&
        json.cost.unit.trim().toLowerCase() !== "call"
      ) {
        return null;
      }

      const val =
        typeof json.usd_per_call === "number"
          ? json.usd_per_call
          : typeof json.cost?.per_call === "number"
            ? json.cost.per_call
            : null;
      if (val !== null && Number.isFinite(val) && val > 0 && usdToMicro(val) > 0) {
        return val;
      }
      return null;
    } catch {
      if (/application\/json/i.test(contentType)) {
        return null;
      }
      // fall through to HTML parsing only for non-JSON content-type
    }
  }

  // 2. Public Treg catalog HTML page: `$0.01/call · virloai.meta-ads.library.advertiser`
  const escaped = endpoint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`\\$(\\d+(?:\\.\\d+)?)\\s*/\\s*call[^<]{0,40}${escaped}`, "i"),
    new RegExp(`${escaped}[^<]{0,60}\\$(\\d+(?:\\.\\d+)?)\\s*/\\s*call`, "i"),
  ];
  for (const re of patterns) {
    const m = body.match(re);
    if (m && m[1]) {
      const matchIdx = m.index ?? 0;
      const contextWindow = body.slice(
        Math.max(0, matchIdx - 120),
        Math.min(body.length, matchIdx + m[0].length + 120)
      );
      if (VARIABLE_PRICING_HTML_RE.test(contextWindow)) {
        return null;
      }
      const parsed = Number(m[1]);
      if (Number.isFinite(parsed) && parsed > 0 && usdToMicro(parsed) > 0) {
        return parsed;
      }
    }
  }
  return null;
}

/**
 * Verifies the fresh fixed per-call rate from Treg's public catalog at runtime.
 * Enforces strict https://treg.to origin and disables redirects (`maxRedirects: 0`).
 * Fails closed (`PRICE_UNKNOWN`) if catalog is unreachable, truncated, or price is unknown/variable.
 */
export async function verifyFreshTregPrice(
  endpoint: string,
  options: { fetchOptions?: SafeFetchOptions; priceFetcher?: TregPriceFetcher } = {}
): Promise<TregPriceQuote & { unitPriceMicro: number }> {
  assertAllowlistedTregEndpoint(endpoint);

  if (options.priceFetcher) {
    const quote = await options.priceFetcher(endpoint);
    const micro =
      quote && typeof quote.unitPriceMicro === "number"
        ? Math.round(quote.unitPriceMicro)
        : quote && Number.isFinite(quote.unitPriceUsd)
          ? usdToMicro(quote.unitPriceUsd)
          : 0;
    if (
      !quote ||
      quote.endpoint !== endpoint ||
      quote.pricingModel !== "fixed_per_call" ||
      !Number.isFinite(quote.unitPriceUsd) ||
      quote.unitPriceUsd <= 0 ||
      micro <= 0
    ) {
      throw new TregPolicyError(
        "PRICE_UNKNOWN",
        `Refusing metered call: fresh fixed price for "${endpoint}" is unknown or non-fixed.`,
        422
      );
    }
    return {
      ...quote,
      unitPriceMicro: micro,
      unitPriceUsd: microToUsd(micro),
    };
  }

  const catalogUrl = TREG_CATALOG_URLS[endpoint];
  assertTregOriginUrl(catalogUrl);

  const res = await safeFetch(catalogUrl, {
    timeoutMs: 8000,
    maxBytes: 250_000,
    ...(options.fetchOptions || {}),
    // Non-overridable security invariants for Treg catalog verification
    maxRedirects: 0,
    allowedOrigins: [TREG_ALLOWED_ORIGIN],
  });

  // Always fail closed on network/redirect errors (B2 security invariant)
  if (res.error || res.truncated || res.isBinary) {
    throw new TregPolicyError(
      "PRICE_UNKNOWN",
      `Could not verify live Treg catalog price (${res.error || (res.truncated ? "truncated catalog response" : "unexpected binary catalog response")}). Refusing metered call.`,
      502
    );
  }

  const verifiedFallbackPrice = VERIFIED_FIXED_TREG_PRICES_USD[endpoint];

  // Fail closed on non-OK HTTP responses (e.g. 503/500/429/401/403).
  // Only allow the verified-fixed fallback on HTTP 404 for endpoints explicitly
  // covered in VERIFIED_FIXED_TREG_PRICES_USD (catalog route missing on treg.to).
  if (!res.ok) {
    if (res.status === 404 && verifiedFallbackPrice !== undefined) {
      const unitPriceMicro = usdToMicro(verifiedFallbackPrice);
      return {
        endpoint,
        unitPriceUsd: microToUsd(unitPriceMicro),
        unitPriceMicro,
        pricingModel: "fixed_per_call",
        sourceUrl: catalogUrl,
        verifiedAt: new Date().toISOString(),
      };
    }
    throw new TregPolicyError(
      "PRICE_UNKNOWN",
      `Could not verify live Treg catalog price (HTTP ${res.status}). Refusing metered call.`,
      502
    );
  }

  const parsedCatalogPrice = parseFixedPriceFromCatalogPayload(
    endpoint,
    res.text,
    res.contentType
  );

  // Strict fail-closed on HTTP 2xx: never fall back to a static rate on unrecognized
  // 200 HTML maintenance pages, 204 empty responses, or variable-pricing metadata.
  if (parsedCatalogPrice === null) {
    throw new TregPolicyError(
      "PRICE_UNKNOWN",
      `Fixed per-call USD price for "${endpoint}" could not be verified from Treg catalog metadata (HTTP ${res.status}). Refusing metered call.`,
      422
    );
  }

  const unitPriceMicro = usdToMicro(parsedCatalogPrice);
  return {
    endpoint,
    unitPriceUsd: microToUsd(unitPriceMicro),
    unitPriceMicro,
    pricingModel: "fixed_per_call",
    sourceUrl: catalogUrl,
    verifiedAt: new Date().toISOString(),
  };
}
