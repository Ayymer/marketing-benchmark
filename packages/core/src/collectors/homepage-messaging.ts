import crypto from "node:crypto";
import * as cheerio from "cheerio";
import {
  safeFetch as defaultSafeFetch,
  detectWafOrChallenge,
  type SafeFetchOptions,
  type SafeFetchResult,
} from "../net/safe-fetch.js";
import type { SafeFetchResponse } from "../ports/index.js";
import {
  redactSecretValue,
  sanitizeAgentOutput,
} from "../services/agent-sanitizer.js";
import type {
  BrandInput,
  CapabilityId,
  HomepageMessagingValue,
  ObservationError,
  ObservationEvidence,
  ObservationLink,
  ObservationStatus,
} from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";

export type CollectorSafeFetchFn = (
  url: string,
  options?: SafeFetchOptions,
) => Promise<SafeFetchResult | SafeFetchResponse>;

export interface CollectorOutput<TValue = Record<string, unknown>> {
  capability: CapabilityId;
  provider: string;
  endpoint: string;
  schemaVersion: string;
  status: ObservationStatus;
  latencyMs: number;
  cached?: boolean;
  costUsd?: number;
  evidence: ObservationEvidence;
  typedValue: TValue;
  warnings: string[];
  links: ObservationLink[];
  error: ObservationError | null;
  fetchedAt: string;
}

export interface ConnectorContext {
  country: string;
  signal?: AbortSignal;
  safeFetch?: CollectorSafeFetchFn;
  shared?: Record<string, unknown>;
}

export interface ConnectorAdapter<TValue = Record<string, unknown>> {
  id: string;
  capability: CapabilityId;
  provider: string;
  endpoint: string;
  schemaVersion: string;
  layer: 1 | 2;
  collect(
    brand: BrandInput,
    context: ConnectorContext,
  ): Promise<CollectorOutput<TValue>>;
}

export interface HomepageFetchShared {
  homepageRes?: SafeFetchResult;
  homepageSourceUrl?: string;
  fetchOptions?: SafeFetchOptions;
  safeFetch?: CollectorSafeFetchFn;
  signal?: AbortSignal;
}

export class CollectorAbortError extends Error {
  constructor(message = "Collector operation aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string };
  return (
    e.name === "AbortError" || e.code === "ABORT_ERR" || e.code === "ABORTED"
  );
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error) {
    if (reason.name === "AbortError") {
      throw reason;
    }
    throw new CollectorAbortError(sanitizeCollectorText(reason.message));
  }
  throw new CollectorAbortError(
    typeof reason === "string" && reason.trim()
      ? sanitizeCollectorText(reason)
      : "Collector operation aborted",
  );
}

export function sanitizeCollectorText(raw: unknown, maxLen = 500): string {
  const str =
    raw instanceof Error
      ? raw.message
      : typeof raw === "string"
        ? raw
        : String(raw ?? "");
  const cleaned = sanitizeAgentOutput(redactSecretValue(str));
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen);
}

export function resolveContextSignal(
  context: ConnectorContext,
): AbortSignal | undefined {
  const shared = context.shared as HomepageFetchShared | undefined;
  return context.signal ?? shared?.signal ?? shared?.fetchOptions?.signal;
}

export function resolveContextSafeFetch(
  context: ConnectorContext,
): CollectorSafeFetchFn {
  const shared = context.shared as HomepageFetchShared | undefined;
  return context.safeFetch ?? shared?.safeFetch ?? defaultSafeFetch;
}

export function buildContextFetchOptions(
  context: ConnectorContext,
  baseOptions: SafeFetchOptions,
): SafeFetchOptions {
  const shared = context.shared as HomepageFetchShared | undefined;
  const signal = resolveContextSignal(context);
  return {
    ...baseOptions,
    ...(shared?.fetchOptions ?? {}),
    ...(signal ? { signal } : {}),
  };
}

export function normalizeCollectorFetchResult(
  requestedUrl: string,
  raw: SafeFetchResult | SafeFetchResponse,
): SafeFetchResult {
  const maybeFull = raw as Partial<SafeFetchResult>;
  const headers = raw.headers ?? {};
  const text = raw.text ?? "";
  const wafSignals = Array.isArray(maybeFull.wafSignals)
    ? maybeFull.wafSignals
    : detectWafOrChallenge(raw.status, headers, text);

  return {
    ok: raw.ok,
    status: raw.status,
    finalUrl:
      typeof maybeFull.finalUrl === "string" && maybeFull.finalUrl
        ? maybeFull.finalUrl
        : requestedUrl,
    redirected: Boolean(maybeFull.redirected),
    redirectChain: Array.isArray(maybeFull.redirectChain)
      ? maybeFull.redirectChain
      : [],
    contentType: raw.contentType ?? headers["content-type"] ?? null,
    headers,
    byteLength: raw.byteLength ?? Buffer.byteLength(text, "utf8"),
    truncated: Boolean(raw.truncated),
    text,
    ...(raw.buffer ? { buffer: raw.buffer } : {}),
    isBinary: Boolean(raw.isBinary),
    wafSignals,
    latencyMs:
      typeof maybeFull.latencyMs === "number" ? maybeFull.latencyMs : 0,
    ssrfBlocked: Boolean(raw.ssrfBlocked),
    ...(maybeFull.errorCode ? { errorCode: maybeFull.errorCode } : {}),
    ...(raw.error ? { error: raw.error } : {}),
  };
}

export async function collectorSafeFetch(
  url: string,
  context: ConnectorContext,
  baseOptions: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const signal = resolveContextSignal(context);
  throwIfAborted(signal);

  const fetchFn = resolveContextSafeFetch(context);
  const options = buildContextFetchOptions(context, baseOptions);
  const raw = await fetchFn(url, options);
  const normalized = normalizeCollectorFetchResult(url, raw);

  if (signal?.aborted || normalized.errorCode === "ABORTED") {
    throwIfAborted(signal);
    throw new CollectorAbortError(
      sanitizeCollectorText(normalized.error ?? "Request aborted"),
    );
  }

  return normalized;
}

const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

export function extractHtmlTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match?.[1]) return null;
  const decoded = match[1].replace(
    /&(?:amp|lt|gt|quot|#39|apos|nbsp);/gi,
    (entity) => HTML_ENTITIES[entity.toLowerCase()] ?? entity,
  );
  const cleaned = decoded.replace(/\s+/g, " ").trim();
  return cleaned || null;
}

const CTA_KEYWORDS =
  /\b(ouvrir|open|ouvrir un compte|s['’]inscrire|sign\s*up|get\s*started|commencer|découvrir|discover|essayer|try|rejoindre|join|profiter|comparer|compare|voir\s+les\s+offres|voir\s+les\s+tarifs|tarifs|pricing|plans|commander|demander|télécharger|download|créer|create|démarrer|start)\b/i;

const PROMO_REGEX =
  /(\b(?:offert[es]?|bonus|prime|cadeau|bienvenue|jusqu['’]à|gratuit[es]?|sans\s+frais|promo(?:tion)?|cashback|parrainage|offre\s+de\s+bienvenue|free|welcome\s+bonus|0\s*€|\d+\s*€\s*(?:offert|de\s+prime|bonus)|\d+\s*%)\b)/i;

const HTML_CONTENT_TYPE_RE =
  /(?:text\/html|application\/xhtml\+xml|text\/plain)/i;

function cleanText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function dedupeStrings(items: string[], maxItems: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const cleaned = cleanText(item);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function safeLinkList(
  label: string,
  rawUrl: string | null | undefined,
): ObservationLink[] {
  const safe = sanitizeHttpUrl(rawUrl);
  return safe ? [{ label, url: safe }] : [];
}

export function extractHomepageMessaging(
  html: string,
  sourceUrl: string,
  finalUrl: string,
  httpStatus: number,
  capturedAt = new Date().toISOString(),
  options: { truncated?: boolean } = {},
): HomepageMessagingValue {
  const $ = cheerio.load(html);

  // Strip non-visible boilerplate before extracting copy
  $("script, style, noscript, svg, template").remove();

  const title = cleanText($("title").first().text()) || null;
  const metaDescription =
    cleanText(
      $('meta[name="description"]').attr("content") ||
        $('meta[property="og:description"]').attr("content") ||
        "",
    ) || null;

  const h1Raw: string[] = [];
  $("h1").each((_, el) => {
    const t = cleanText($(el).text());
    if (t.length >= 2 && t.length <= 240) h1Raw.push(t);
  });

  const h2Raw: string[] = [];
  $("h2").each((_, el) => {
    const t = cleanText($(el).text());
    if (t.length >= 3 && t.length <= 240) h2Raw.push(t);
  });

  const h1Claims = dedupeStrings(h1Raw, 6);
  const h2Claims = dedupeStrings(h2Raw, 10);

  const ctaCandidates: Array<{
    text: string;
    href: string | null;
    priority: number;
  }> = [];
  const seenCtas = new Set<string>();

  $("a, button").each((_, el) => {
    const $el = $(el);
    const tag = el.tagName?.toLowerCase() || "";
    const text = cleanText($el.text());
    if (!text || text.length < 2 || text.length > 70) return;

    const cls = ($el.attr("class") || "").toLowerCase();
    const role = ($el.attr("role") || "").toLowerCase();
    const rawHref = $el.attr("href")?.trim() || null;

    const looksLikeButton =
      tag === "button" ||
      role === "button" ||
      /\b(btn|button|cta|primary)\b/.test(cls);
    const matchesKeyword = CTA_KEYWORDS.test(text);

    if (!looksLikeButton && !matchesKeyword) return;
    if (
      /^(accepter|refuser|tout accepter|cookies?|fermer|close|menu|skip)/i.test(
        text,
      )
    ) {
      return;
    }

    const resolvedHref =
      rawHref && !rawHref.startsWith("#")
        ? sanitizeHttpUrl(rawHref, finalUrl)
        : null;

    const key = text.toLowerCase();
    if (seenCtas.has(key)) return;
    seenCtas.add(key);

    ctaCandidates.push({
      text,
      href: resolvedHref,
      priority: (matchesKeyword ? 2 : 0) + (looksLikeButton ? 1 : 0),
    });
  });

  const topCtas = ctaCandidates
    .sort((a, b) => b.priority - a.priority)
    .slice(0, 8)
    .map(({ text, href }) => ({ text, href }));

  const promoRaw: string[] = [];
  $(
    "h1, h2, h3, p, li, strong, [class*='promo'], [class*='banner'], [class*='offer'], [class*='bonus']",
  ).each((_, el) => {
    const t = cleanText($(el).text());
    if (t.length < 8 || t.length > 220) return;
    if (PROMO_REGEX.test(t)) {
      promoRaw.push(t);
    }
  });
  const promoSnippets = dedupeStrings(promoRaw, 8);

  const hashBasis = JSON.stringify({
    title,
    metaDescription,
    h1Claims,
    h2Claims,
    topCtas: topCtas.map((c) => c.text),
    promoSnippets,
  });
  const contentHash = crypto
    .createHash("sha256")
    .update(hashBasis)
    .digest("hex")
    .slice(0, 16);

  return {
    sourceUrl,
    finalUrl,
    httpStatus,
    title,
    metaDescription,
    h1Claims,
    h2Claims,
    topCtas,
    promoSnippets,
    contentHash,
    capturedAt,
    ...(options.truncated ? { truncated: true } : {}),
  };
}

export function resolveBrandEntryUrl(
  brand: Pick<BrandInput, "domain" | "overrides">,
): string {
  const custom = brand.overrides?.entryUrl?.trim();
  if (custom) return custom;
  return `https://${brand.domain}/`;
}

export const homepageMessagingAdapter: ConnectorAdapter<HomepageMessagingValue> =
  {
    id: "homepage_messaging",
    capability: "homepage_messaging",
    provider: "direct_public_html",
    endpoint: "GET https://{domain}/",
    schemaVersion: "1.0.0",
    layer: 1,

    async collect(
      brand: BrandInput,
      context: ConnectorContext,
    ): Promise<CollectorOutput<HomepageMessagingValue>> {
      const t0 = performance.now();
      const signal = resolveContextSignal(context);
      throwIfAborted(signal);

      const sourceUrl = resolveBrandEntryUrl(brand);
      const shared = (context.shared || {}) as HomepageFetchShared;
      const fetchedAt = new Date().toISOString();

      const sharedRes =
        shared.homepageRes &&
        (!shared.homepageSourceUrl || shared.homepageSourceUrl === sourceUrl)
          ? shared.homepageRes
          : undefined;

      const res =
        sharedRes ??
        (await collectorSafeFetch(sourceUrl, context, {
          timeoutMs: 10_000,
          maxBytes: 400_000,
        }));

      throwIfAborted(signal);

      if (res.ssrfBlocked) {
        const safeErr = sanitizeCollectorText(res.error || "SSRF blocked");
        return {
          capability: "homepage_messaging",
          provider: this.provider,
          endpoint: this.endpoint,
          schemaVersion: this.schemaVersion,
          status: "error",
          latencyMs: Math.round(performance.now() - t0),
          evidence: {
            sourceUrl,
            finalUrl: res.finalUrl,
            httpStatus: res.status,
            capturedAt: fetchedAt,
            notes: ["Blocked by SSRF public-address guard"],
          },
          typedValue: {
            sourceUrl,
            finalUrl: res.finalUrl,
            httpStatus: res.status,
            title: null,
            metaDescription: null,
            h1Claims: [],
            h2Claims: [],
            topCtas: [],
            promoSnippets: [],
            contentHash: null,
            capturedAt: fetchedAt,
          },
          warnings: [safeErr],
          links: safeLinkList("Homepage", sourceUrl),
          error: { code: "SSRF_BLOCKED", message: safeErr },
          fetchedAt,
        };
      }

      if (res.error) {
        const safeErr = sanitizeCollectorText(res.error);
        return {
          capability: "homepage_messaging",
          provider: this.provider,
          endpoint: this.endpoint,
          schemaVersion: this.schemaVersion,
          status: "error",
          latencyMs: Math.round(res.latencyMs || performance.now() - t0),
          evidence: {
            sourceUrl,
            finalUrl: res.finalUrl,
            httpStatus: res.status,
            capturedAt: fetchedAt,
          },
          typedValue: {
            sourceUrl,
            finalUrl: res.finalUrl,
            httpStatus: res.status,
            title: null,
            metaDescription: null,
            h1Claims: [],
            h2Claims: [],
            topCtas: [],
            promoSnippets: [],
            contentHash: null,
            capturedAt: fetchedAt,
          },
          warnings: [`Homepage fetch failed: ${safeErr}`],
          links: safeLinkList("Homepage", sourceUrl),
          error: { code: "FETCH_ERROR", message: safeErr, retryable: true },
          fetchedAt,
        };
      }

      if (!res.ok || res.wafSignals.length > 0) {
        const isBlocked =
          res.status === 403 || res.status === 429 || res.wafSignals.length > 0;
        const reason = isBlocked
          ? `WAF/access restriction (HTTP ${res.status}${res.wafSignals.length ? `: ${res.wafSignals.join(", ")}` : ""}). Public HTML messaging is unavailable without bypassing protection.`
          : `Homepage returned HTTP ${res.status}.`;
        return {
          capability: "homepage_messaging",
          provider: this.provider,
          endpoint: this.endpoint,
          schemaVersion: this.schemaVersion,
          status: isBlocked ? "blocked" : "error",
          latencyMs: Math.round(res.latencyMs || performance.now() - t0),
          evidence: {
            sourceUrl,
            finalUrl: res.finalUrl,
            httpStatus: res.status,
            wafSignals: res.wafSignals,
            capturedAt: fetchedAt,
          },
          typedValue: {
            sourceUrl,
            finalUrl: res.finalUrl,
            httpStatus: res.status,
            title: null,
            metaDescription: null,
            h1Claims: [],
            h2Claims: [],
            topCtas: [],
            promoSnippets: [],
            contentHash: null,
            capturedAt: fetchedAt,
          },
          warnings: [reason],
          links: safeLinkList("Homepage", res.finalUrl || sourceUrl),
          error: {
            code: isBlocked ? "WAF_BLOCKED" : `HTTP_${res.status}`,
            message: reason,
          },
          fetchedAt,
        };
      }

      // Guard against binary or non-HTML responses (never classify as `ok`)
      const mimeType = (res.contentType || "")
        .split(";")[0]
        ?.trim()
        .toLowerCase();
      const isNonHtmlContentType =
        Boolean(mimeType) && !HTML_CONTENT_TYPE_RE.test(mimeType ?? "");
      if (res.isBinary || isNonHtmlContentType) {
        const reason = res.isBinary
          ? `Response is binary (${mimeType || "binary payload"}) rather than public HTML.`
          : `Response returned non-HTML content-type (${mimeType}); cannot extract homepage messaging.`;
        return {
          capability: "homepage_messaging",
          provider: this.provider,
          endpoint: this.endpoint,
          schemaVersion: this.schemaVersion,
          status: "unavailable",
          latencyMs: Math.round(res.latencyMs || performance.now() - t0),
          evidence: {
            sourceUrl,
            finalUrl: res.finalUrl,
            httpStatus: res.status,
            contentType: mimeType || null,
            isBinary: res.isBinary,
            capturedAt: fetchedAt,
          },
          typedValue: {
            sourceUrl,
            finalUrl: res.finalUrl,
            httpStatus: res.status,
            title: null,
            metaDescription: null,
            h1Claims: [],
            h2Claims: [],
            topCtas: [],
            promoSnippets: [],
            contentHash: null,
            capturedAt: fetchedAt,
          },
          warnings: [reason],
          links: safeLinkList("Homepage source", res.finalUrl || sourceUrl),
          error: null,
          fetchedAt,
        };
      }

      const messaging = extractHomepageMessaging(
        res.text,
        sourceUrl,
        res.finalUrl,
        res.status,
        fetchedAt,
        { truncated: res.truncated },
      );

      const isEmptyShell =
        !messaging.title &&
        !messaging.metaDescription &&
        messaging.h1Claims.length === 0 &&
        messaging.h2Claims.length === 0 &&
        messaging.topCtas.length === 0 &&
        messaging.promoSnippets.length === 0;

      const warnings: string[] = [];
      if (res.truncated) {
        warnings.push(
          "Homepage HTML exceeded max byte limit and was truncated; marked partial so the diff engine will not infer removed claims.",
        );
      }
      if (isEmptyShell) {
        warnings.push(
          "Homepage returned HTTP 200 with an empty or script-only shell (no title, meta description, headings, CTAs, or promos extracted); marked partial.",
        );
      } else if (
        messaging.h1Claims.length === 0 &&
        !messaging.metaDescription
      ) {
        warnings.push(
          "Homepage returned HTTP 200 but little static text was extracted (page may be heavily client-rendered).",
        );
      }

      // Truncated HTML or empty shells are NEVER classified as `ok`
      const finalStatus = res.truncated || isEmptyShell ? "partial" : "ok";

      return {
        capability: "homepage_messaging",
        provider: this.provider,
        endpoint: this.endpoint,
        schemaVersion: this.schemaVersion,
        status: finalStatus,
        latencyMs: Math.round(res.latencyMs || performance.now() - t0),
        evidence: {
          sourceUrl,
          finalUrl: res.finalUrl,
          httpStatus: res.status,
          capturedAt: fetchedAt,
          byteLength: res.byteLength,
          truncated: res.truncated,
          emptyShell: isEmptyShell,
          contentHash: messaging.contentHash,
          rawSnippet: messaging.h1Claims[0] || messaging.title || undefined,
        },
        typedValue: messaging,
        warnings,
        links: safeLinkList("Homepage source", res.finalUrl || sourceUrl),
        error: null,
        fetchedAt,
      };
    },
  };
