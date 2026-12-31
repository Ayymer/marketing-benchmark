import type { SafeFetchResult } from "../net/safe-fetch.js";
import type {
  BrandInput,
  ObservationLink,
  OffersPricingValue,
} from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import { extractOfferLinksFromHtml } from "./comms-martech.js";
import {
  type CollectorOutput,
  type ConnectorAdapter,
  type ConnectorContext,
  collectorSafeFetch,
  extractHtmlTitle,
  resolveContextSignal,
  sanitizeCollectorText,
  throwIfAborted,
} from "./homepage-messaging.js";

const COVERAGE_CAVEAT =
  "Layer 1 checks offer URL reachability, content-type, and static price tokens only. It does NOT prove price changes on JS-rendered pages, PDFs, or WAF-blocked domains.";

export const offersPricingAdapter: ConnectorAdapter<OffersPricingValue> = {
  id: "offers_pricing_probe",
  capability: "offers_pricing",
  provider: "direct_offer_probe",
  endpoint: "GET https://{domain}/{offer_path}",
  schemaVersion: "1.0.0",
  layer: 1,

  async collect(
    brand: BrandInput,
    context: ConnectorContext,
  ): Promise<CollectorOutput<OffersPricingValue>> {
    const t0 = performance.now();
    const signal = resolveContextSignal(context);
    throwIfAborted(signal);

    const fetchedAt = new Date().toISOString();
    const sharedHomepageRes = context.shared?.homepageRes as
      | SafeFetchResult
      | undefined;

    const warnings: string[] = [COVERAGE_CAVEAT];
    const links: ObservationLink[] = [];

    const pinnedOfferUrls = (brand.overrides?.offerUrls || []).filter(Boolean);
    const candidateOfferUrls: Array<{ url: string; source: string }> = [];
    const seen = new Set<string>();
    const pushCandidate = (url: string, source: string) => {
      const safe = sanitizeHttpUrl(url);
      if (!safe || seen.has(safe)) return;
      seen.add(safe);
      candidateOfferUrls.push({ url: safe, source });
    };

    // 1. Pinned Offer URLs take top priority
    for (const u of pinnedOfferUrls.slice(0, 2)) {
      pushCandidate(u, "pinned_override");
    }

    // 2. Discovered from homepage HTML
    if (
      candidateOfferUrls.length < 2 &&
      sharedHomepageRes?.ok &&
      sharedHomepageRes.wafSignals.length === 0
    ) {
      const discovered = extractOfferLinksFromHtml(
        sharedHomepageRes.text,
        sharedHomepageRes.finalUrl,
      );
      for (const link of discovered) {
        pushCandidate(link.url, "homepage_link");
        if (candidateOfferUrls.length >= 2) break;
      }
    }

    // 3. Preset/config hinted offer paths
    if (
      candidateOfferUrls.length === 0 &&
      brand.overrides?.hintedOfferPaths?.length
    ) {
      for (const p of brand.overrides.hintedOfferPaths.slice(0, 2)) {
        const full = p.startsWith("http")
          ? p
          : `https://${brand.domain}${p.startsWith("/") ? p : `/${p}`}`;
        pushCandidate(full, "config_hint");
      }
    }

    // 4. Sector-agnostic generic fallback
    if (candidateOfferUrls.length === 0) {
      pushCandidate(`https://${brand.domain}/pricing`, "generic_fallback");
    }

    const offerChecks: OffersPricingValue["offerPages"] = [];
    for (const cand of candidateOfferUrls.slice(0, 2)) {
      throwIfAborted(signal);
      const res = await collectorSafeFetch(cand.url, context, {
        timeoutMs: 8_000,
        maxBytes: 120_000,
      });
      const contentTypeRaw = res.contentType ?? "";
      const reachable = res.ok && res.wafSignals.length === 0;
      const isPdf = /application\/pdf/i.test(contentTypeRaw);
      const title =
        reachable && !isPdf && res.text ? extractHtmlTitle(res.text) : null;
      const hasStaticPriceTokens =
        reachable && !isPdf && res.text
          ? /(\d+[.,]?\d*\s*(€|\$|£|EUR|USD)|\bgratuit\b|\bfree\b|\b\/\s*(mois|mo|month|year|an)\b)/i.test(
              res.text,
            )
          : false;

      offerChecks.push({
        requestedUrl: cand.url,
        finalUrl: res.finalUrl,
        source: cand.source,
        status: res.status,
        reachable,
        contentType: contentTypeRaw.split(";")[0] || null,
        isPdf,
        title,
        hasStaticPriceTokens,
        wafSignals: res.wafSignals,
        latencyMs: Math.round(res.latencyMs),
        error: res.error ? sanitizeCollectorText(res.error) : null,
      });

      if (reachable) {
        const safeFinalUrl = sanitizeHttpUrl(res.finalUrl || cand.url);
        if (safeFinalUrl) {
          links.push({
            label: `Offer/Pricing page (${cand.source})`,
            url: safeFinalUrl,
          });
        }
        if (pinnedOfferUrls.length <= 1) break;
      }
    }

    const anyReachable = offerChecks.some((c) => c.reachable);
    const allBlocked =
      offerChecks.length > 0 &&
      offerChecks.every(
        (c) => c.status === 403 || c.status === 429 || c.wafSignals.length > 0,
      );

    if (!anyReachable) {
      warnings.push(
        `No public pricing/offer page confirmed reachable (${offerChecks
          .map((c) => `${c.requestedUrl} -> HTTP ${c.status || "err"}`)
          .join("; ")}).`,
      );
    }

    const status = allBlocked ? "blocked" : "partial";

    return {
      capability: "offers_pricing",
      provider: this.provider,
      endpoint: this.endpoint,
      schemaVersion: this.schemaVersion,
      status,
      latencyMs: Math.round(performance.now() - t0),
      evidence: {
        sourceUrl:
          offerChecks[0]?.requestedUrl || `https://${brand.domain}/pricing`,
        finalUrl: offerChecks[0]?.finalUrl,
        httpStatus: offerChecks[0]?.status,
        wafSignals: offerChecks[0]?.wafSignals || [],
        capturedAt: fetchedAt,
      },
      typedValue: {
        pinnedOfferUrls,
        offerPages: offerChecks,
        anyReachable,
        coverageCaveat: COVERAGE_CAVEAT,
      },
      warnings,
      links,
      error: null,
      fetchedAt,
    };
  },
};
