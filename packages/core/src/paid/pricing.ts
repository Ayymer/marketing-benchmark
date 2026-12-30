import { type SafeFetchOptions, safeFetch } from "../net/safe-fetch.js";
import type { SafeFetchPort } from "../ports/index.js";
import {
  redactSecretValue,
  sanitizeOutboundString,
  stripSensitiveParamsFromUrl,
} from "../services/agent-sanitizer.js";
import {
  TREG_ALLOWED_ORIGIN,
  TREG_CATALOG_URLS,
  VERIFIED_FIXED_TREG_PRICES_USD,
} from "./endpoints.js";
import {
  assertAllowlistedTregEndpoint,
  assertTregOriginUrl,
  microToUsd,
  type TregPaidTransport,
  TregPolicyError,
  type TregPriceFetcher,
  type TregPriceQuote,
  usdToMicro,
} from "./types.js";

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
  contentType: string,
): number | null {
  const trimmedBody = body.trim();
  if (!trimmedBody) return null;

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

      if (
        typeof json.endpoint === "string" &&
        json.endpoint.trim() !== endpoint
      ) {
        return null;
      }

      if (json.price_varies === true) return null;

      const model =
        typeof json.pricing_model === "string"
          ? json.pricing_model.trim().toLowerCase()
          : typeof json.cost?.model === "string"
            ? json.cost.model.trim().toLowerCase()
            : null;
      if (model !== null && model !== "fixed_per_call" && model !== "fixed") {
        return null;
      }

      if (
        typeof json.unit === "string" &&
        json.unit.trim().toLowerCase() !== "call"
      ) {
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
      if (
        val !== null &&
        Number.isFinite(val) &&
        val > 0 &&
        usdToMicro(val) > 0
      ) {
        return val;
      }
      return null;
    } catch {
      if (/application\/json/i.test(contentType)) {
        return null;
      }
    }
  }

  const escaped = endpoint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`\\$(\\d+(?:\\.\\d+)?)\\s*/\\s*call[^<]{0,40}${escaped}`, "i"),
    new RegExp(`${escaped}[^<]{0,60}\\$(\\d+(?:\\.\\d+)?)\\s*/\\s*call`, "i"),
  ];
  for (const re of patterns) {
    const m = body.match(re);
    if (m?.[1]) {
      const matchIdx = m.index ?? 0;
      const contextWindow = body.slice(
        Math.max(0, matchIdx - 120),
        Math.min(body.length, matchIdx + m[0].length + 120),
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
 * Verifies the fresh fixed per-call rate from Treg's public catalog (or an
 * injected offline `priceFetcher`). Enforces strict `https://treg.to` origin
 * and `maxRedirects: 0`, failing closed with `PRICE_UNKNOWN` on any ambiguity.
 */
export async function verifyFreshTregPrice(
  endpoint: string,
  options: {
    safeFetch?: SafeFetchPort;
    fetchOptions?: SafeFetchOptions;
    priceFetcher?: TregPriceFetcher;
    now?: () => Date;
  } = {},
): Promise<TregPriceQuote & { unitPriceMicro: number }> {
  assertAllowlistedTregEndpoint(endpoint);
  const nowFn = options.now ?? (() => new Date());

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
        422,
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

  const res = options.safeFetch
    ? await options.safeFetch(catalogUrl, {
        method: "GET",
        timeoutMs: 8_000,
        maxBytes: 250_000,
        maxRedirects: 0,
      })
    : await safeFetch(catalogUrl, {
        timeoutMs: 8_000,
        maxBytes: 250_000,
        ...(options.fetchOptions ?? {}),
        maxRedirects: 0,
        allowedOrigins: [TREG_ALLOWED_ORIGIN],
      });

  if (res.error || res.truncated || res.isBinary) {
    throw new TregPolicyError(
      "PRICE_UNKNOWN",
      `Could not verify live Treg catalog price (${res.error || (res.truncated ? "truncated catalog response" : "unexpected binary catalog response")}). Refusing metered call.`,
      502,
    );
  }

  const verifiedFallbackPrice = VERIFIED_FIXED_TREG_PRICES_USD[endpoint];

  if (!res.ok) {
    if (res.status === 404 && verifiedFallbackPrice !== undefined) {
      const unitPriceMicro = usdToMicro(verifiedFallbackPrice);
      return {
        endpoint,
        unitPriceUsd: microToUsd(unitPriceMicro),
        unitPriceMicro,
        pricingModel: "fixed_per_call",
        sourceUrl: catalogUrl,
        verifiedAt: nowFn().toISOString(),
      };
    }
    throw new TregPolicyError(
      "PRICE_UNKNOWN",
      `Could not verify live Treg catalog price (HTTP ${res.status}). Refusing metered call.`,
      502,
    );
  }

  const parsedCatalogPrice = parseFixedPriceFromCatalogPayload(
    endpoint,
    res.text,
    res.contentType ?? "",
  );

  if (parsedCatalogPrice === null) {
    throw new TregPolicyError(
      "PRICE_UNKNOWN",
      `Fixed per-call USD price for "${endpoint}" could not be verified from Treg catalog metadata (HTTP ${res.status}). Refusing metered call.`,
      422,
    );
  }

  const unitPriceMicro = usdToMicro(parsedCatalogPrice);
  return {
    endpoint,
    unitPriceUsd: microToUsd(unitPriceMicro),
    unitPriceMicro,
    pricingModel: "fixed_per_call",
    sourceUrl: catalogUrl,
    verifiedAt: nowFn().toISOString(),
  };
}

const HTTP_URL_IN_ERROR_RE = /https?:\/\/[^\s"'<>}\]]+/gi;

function sanitizeTransportErrorText(
  rawError: string,
  explicitSecrets: readonly (string | null | undefined)[],
): string {
  const scrubbedUrls = rawError.replace(HTTP_URL_IN_ERROR_RE, (matchedUrl) =>
    stripSensitiveParamsFromUrl(matchedUrl),
  );
  return sanitizeOutboundString(
    redactSecretValue(scrubbedUrls, [...explicitSecrets]),
  );
}

function collectRequestSecretValues(headers: Record<string, string>): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (
      (lower === "x-treg-token" ||
        lower === "authorization" ||
        lower === "x-api-key" ||
        lower === "cookie") &&
      typeof value === "string" &&
      value.trim().length >= 4
    ) {
      secrets.push(value.trim());
    }
  }
  return secrets;
}

/**
 * Wraps a `SafeFetchPort` (or default DNS-pinned `safeFetch`) into a
 * `TregPaidTransport` with non-overridable security invariants:
 * - Strict `https://treg.to` origin verification
 * - `maxRedirects: 0` (never follow redirects with `X-Treg-Token`)
 * - Full `AbortSignal` propagation for timeout cancellation
 * - Boundary error sanitization scrubbing `X-Treg-Token`, PATs, API keys, and
 *   credential-bearing URLs on both returned errors and thrown exceptions (P1.5).
 */
export function createSafeFetchTregTransport(
  options: {
    safeFetchPort?: SafeFetchPort;
    fetchOptions?: SafeFetchOptions;
  } = {},
): TregPaidTransport {
  return {
    async callTreg(request) {
      assertTregOriginUrl(request.url);
      const startedMs = Date.now();
      const explicitSecrets = collectRequestSecretValues(request.headers);

      try {
        if (options.safeFetchPort) {
          const res = await options.safeFetchPort(request.url, {
            method: request.method,
            headers: request.headers,
            timeoutMs: request.timeoutMs,
            maxBytes: request.maxBytes,
            maxRedirects: 0,
            signal: request.signal,
          });
          return {
            ok: res.ok,
            status: res.status,
            headers: res.headers,
            text: res.text,
            latencyMs: Math.max(0, Date.now() - startedMs),
            truncated: res.truncated,
            isBinary: res.isBinary,
            error: res.error
              ? sanitizeTransportErrorText(res.error, explicitSecrets)
              : undefined,
          };
        }

        const res = await safeFetch(request.url, {
          ...(options.fetchOptions ?? {}),
          method: request.method,
          headers: request.headers,
          timeoutMs: request.timeoutMs,
          maxBytes: request.maxBytes,
          signal: request.signal,
          // Non-overridable security invariants
          maxRedirects: 0,
          allowedOrigins: [TREG_ALLOWED_ORIGIN],
        });

        return {
          ok: res.ok,
          status: res.status,
          headers: res.headers,
          text: res.text,
          latencyMs: res.latencyMs,
          truncated: res.truncated,
          isBinary: res.isBinary,
          error: res.error
            ? sanitizeTransportErrorText(res.error, explicitSecrets)
            : undefined,
        };
      } catch (err) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          status: 0,
          headers: {},
          text: "",
          latencyMs: Math.max(0, Date.now() - startedMs),
          truncated: false,
          isBinary: false,
          error: sanitizeTransportErrorText(rawMsg, explicitSecrets),
        };
      }
    },
  };
}
