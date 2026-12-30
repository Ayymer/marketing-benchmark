import dns from "node:dns/promises";
import {
  safeFetch as defaultSafeFetch,
  type SafeFetchOptions,
  type SafeFetchResult,
} from "../net/safe-fetch.js";
import type { BrandInput, CommsMarTechValue } from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import {
  CollectorAbortError,
  type CollectorOutput,
  type CollectorSafeFetchFn,
  type ConnectorAdapter,
  type ConnectorContext,
  collectorSafeFetch,
  isAbortError,
  normalizeCollectorFetchResult,
  resolveContextSignal,
  sanitizeCollectorText,
  throwIfAborted,
} from "./homepage-messaging.js";

export const DKIM_SELECTORS = [
  "default",
  "google",
  "selector1",
  "selector2",
  "s1",
  "s2",
  "k1",
  "mail",
];

const DNS_VERIFICATION_PATTERNS = [
  { name: "Google Site Verification", regex: /google-site-verification=/i },
  { name: "Meta Domain Verification", regex: /facebook-domain-verification=/i },
  { name: "Apple Domain Verification", regex: /apple-domain-verification=/i },
  { name: "Microsoft 365", regex: /^MS=ms\d+/i },
  {
    name: "HubSpot",
    regex: /hubspot-developer-verification|hs-domain-verification/i,
  },
  { name: "Brevo / Sendinblue", regex: /brevo-code:|Sendinblue-code:/i },
  { name: "OneTrust", regex: /onetrust-domain-verification=/i },
  { name: "Adobe", regex: /adobe-idp-site-verification=/i },
  { name: "Atlassian", regex: /atlassian-domain-verification=/i },
  { name: "Stripe", regex: /stripe-verification=/i },
  {
    name: "TikTok Verification",
    regex: /tiktok-developers-site-verification=/i,
  },
  { name: "Mailchimp / Mandrill", regex: /mandrill_verify/i },
  { name: "Salesforce / Pardot", regex: /pardot_|salesforce/i },
  { name: "Braze", regex: /braze/i },
  { name: "Zendesk", regex: /zendesk/i },
];

const SPF_PROVIDER_PATTERNS = [
  {
    name: "Salesforce Marketing Cloud / ExactTarget",
    regex: /exacttarget|cust-spf\.exacttarget|salesforce/i,
  },
  { name: "Google Workspace", regex: /_spf\.google\.com/i },
  { name: "Microsoft 365", regex: /spf\.protection\.outlook\.com/i },
  { name: "Amazon SES", regex: /amazonses\.com/i },
  { name: "SendGrid", regex: /sendgrid\.net/i },
  { name: "Mailgun", regex: /mailgun\.org/i },
  {
    name: "Brevo / Sendinblue",
    regex: /spf\.sendinblue\.com|spf\.brevo\.com/i,
  },
  { name: "Mailjet", regex: /spf\.mailjet\.com/i },
  { name: "SparkPost / MessageBird", regex: /sparkpostmail\.com/i },
  { name: "Braze", regex: /braze\.(com|eu)/i },
  { name: "Zendesk", regex: /mail\.zendesk\.com/i },
  { name: "HubSpot", regex: /hubspotemail\.net/i },
  { name: "Adobe Campaign", regex: /adobe|neolane/i },
  { name: "Splio", regex: /splio/i },
  { name: "Selligent", regex: /selligent/i },
  { name: "Proofpoint", regex: /pphosted\.com/i },
  { name: "Mimecast", regex: /mimecast/i },
];

const MARTECH_PATTERNS = [
  {
    category: "tag_manager",
    name: "Google Tag Manager",
    regex: /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]+/i,
  },
  {
    category: "tag_manager",
    name: "Commanders Act (TagCommander)",
    regex: /tagcommander\.com|commandersact|tc_vars/i,
  },
  {
    category: "tag_manager",
    name: "Tealium",
    regex: /tags\.tiqcdn\.com|utag\.js/i,
  },
  {
    category: "tag_manager",
    name: "Adobe Launch / DTM",
    regex: /assets\.adobedtm\.com/i,
  },
  {
    category: "cmp",
    name: "Didomi",
    regex: /sdk\.privacy-center\.org|didomi/i,
  },
  { category: "cmp", name: "OneTrust", regex: /cdn\.cookielaw\.org|onetrust/i },
  { category: "cmp", name: "Axeptio", regex: /static\.axept\.io|axeptio/i },
  { category: "cmp", name: "Cookiebot", regex: /consent\.cookiebot\.com/i },
  {
    category: "cmp",
    name: "TrustCommander",
    regex: /trustcommander|privacy\.commander1/i,
  },
  { category: "cmp", name: "Usercentrics", regex: /usercentrics\.eu/i },
  {
    category: "analytics",
    name: "Google Analytics 4 / gtag",
    regex: /googletagmanager\.com\/gtag\/js|G-[A-Z0-9]{6,}/i,
  },
  {
    category: "analytics",
    name: "Piano Analytics / AT Internet",
    regex: /atinternet|piano\.io|pa-cd\.com|xiti\.com/i,
  },
  {
    category: "analytics",
    name: "Adobe Analytics",
    regex: /omtrdc\.net|AppMeasurement/i,
  },
  { category: "analytics", name: "Matomo", regex: /matomo\.js|piwik\.js/i },
  {
    category: "analytics",
    name: "Contentsquare",
    regex: /contentsquare\.net/i,
  },
  { category: "analytics", name: "Hotjar", regex: /static\.hotjar\.com/i },
  {
    category: "analytics",
    name: "Amplitude",
    regex: /cdn\.amplitude\.com|api\.eu\.amplitude\.com/i,
  },
  {
    category: "analytics",
    name: "Mixpanel",
    regex: /cdn\.mxpnl\.com|mixpanel/i,
  },
  { category: "analytics", name: "Segment", regex: /cdn\.segment\.com/i },
  {
    category: "experimentation",
    name: "AB Tasty",
    regex: /try\.abtasty\.com|abtasty/i,
  },
  {
    category: "experimentation",
    name: "Kameleoon",
    regex: /kameleoon\.eu|kameleoon\.js/i,
  },
  {
    category: "experimentation",
    name: "Optimizely",
    regex: /cdn\.optimizely\.com/i,
  },
  {
    category: "ad_pixel",
    name: "Meta Pixel",
    regex: /connect\.facebook\.net\/.*fbevents\.js|fbq\(/i,
  },
  {
    category: "ad_pixel",
    name: "TikTok Pixel",
    regex: /analytics\.tiktok\.com/i,
  },
  {
    category: "ad_pixel",
    name: "LinkedIn Insight",
    regex: /snap\.licdn\.com\/li\.lms-analytics/i,
  },
  {
    category: "ad_pixel",
    name: "Google Ads / DoubleClick",
    regex: /googleadservices\.com|doubleclick\.net/i,
  },
  {
    category: "ad_pixel",
    name: "Snap Pixel",
    regex: /sc-static\.net\/scevent/i,
  },
  { category: "crm_support", name: "Intercom", regex: /widget\.intercom\.io/i },
  {
    category: "crm_support",
    name: "Zendesk",
    regex: /static\.zdassets\.com|zendesk/i,
  },
  {
    category: "crm_support",
    name: "HubSpot",
    regex: /js\.hs-scripts\.com|hs-analytics/i,
  },
  { category: "crm_support", name: "Crisp", regex: /client\.crisp\.chat/i },
  {
    category: "crm_support",
    name: "Batch / Braze",
    regex: /via\.batch\.com|sdk\.iad-\d+\.braze\.com|js\.appboycdn\.com/i,
  },
  {
    category: "crm_support",
    name: "Trustpilot Widget",
    regex: /widget\.trustpilot\.com/i,
  },
];

export interface DnsResolverDeps {
  resolveTxt: (hostname: string) => Promise<string[][]>;
  resolveMx: (
    hostname: string,
  ) => Promise<Array<{ exchange: string; priority: number }>>;
  resolveNs: (hostname: string) => Promise<string[]>;
  resolveCname: (hostname: string) => Promise<string[]>;
}

const defaultDnsResolver: DnsResolverDeps = {
  resolveTxt: (h) => dns.resolveTxt(h),
  resolveMx: (h) => dns.resolveMx(h),
  resolveNs: (h) => dns.resolveNs(h),
  resolveCname: (h) => dns.resolveCname(h),
};

const DOH_FALLBACK_CODES = new Set([
  "EREFUSED",
  "ETIMEOUT",
  "ESERVFAIL",
  "ECONNREFUSED",
  "TIMEOUT",
]);

function raceWithAbort<T>(
  operation: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) {
    operation.catch(() => undefined);
    try {
      throwIfAborted(signal);
    } catch (err) {
      return Promise.reject(err);
    }
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      try {
        throwIfAborted(signal);
      } catch (err) {
        reject(err);
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * RFC 7505 null DKIM guard: returns true ONLY when record contains an active public key
 * (`p=<base64>` of >=16 chars) and NOT an empty revoked/null key (`v=DKIM1; p=`).
 */
export function isActiveDkimTxtRecord(rawTxtValue: string): boolean {
  const trimmed = rawTxtValue.trim();
  if (/v=DKIM1;\s*p=\s*(?:;|$)/i.test(trimmed)) return false;
  return /\bp=[A-Za-z0-9+/=]{16,}/.test(trimmed);
}

/**
 * Resolves DNS TXT via local UDP first; if local DNS fails with EREFUSED/ETIMEOUT/ESERVFAIL,
 * falls back cleanly to Cloudflare DNS-over-HTTPS (`cloudflare-dns.com/dns-query`).
 */
export async function resolveTxtWithDohFallback(
  hostname: string,
  deps: {
    dnsResolver?: DnsResolverDeps;
    fetchOptions?: SafeFetchOptions;
    safeFetch?: CollectorSafeFetchFn;
    signal?: AbortSignal;
  } = {},
): Promise<{
  ok: boolean;
  records: string[];
  code?: string;
  usedDoh: boolean;
}> {
  const signal = deps.signal ?? deps.fetchOptions?.signal;
  throwIfAborted(signal);

  const resolver = deps.dnsResolver || defaultDnsResolver;
  try {
    const chunksList = await raceWithAbort(
      resolver.resolveTxt(hostname),
      signal,
    );
    return {
      ok: true,
      records: chunksList.map((chunks) => chunks.join("")),
      usedDoh: false,
    };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throwIfAborted(signal);
      throw err;
    }
    const code = (err as { code?: string })?.code || "DNS_ERROR";
    if (!DOH_FALLBACK_CODES.has(code)) {
      return { ok: false, records: [], code, usedDoh: false };
    }

    const dohUrl = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=TXT`;
    const fetchFn = deps.safeFetch ?? defaultSafeFetch;
    const rawRes = await fetchFn(dohUrl, {
      timeoutMs: 6_000,
      headers: { accept: "application/dns-json" },
      ...(deps.fetchOptions || {}),
      ...(signal ? { signal } : {}),
    });
    const res = normalizeCollectorFetchResult(dohUrl, rawRes);
    if (signal?.aborted || res.errorCode === "ABORTED") {
      throwIfAborted(signal);
      throw new CollectorAbortError(
        sanitizeCollectorText(res.error ?? "DoH request aborted"),
      );
    }

    if (!res.ok || res.error) {
      return {
        ok: false,
        records: [],
        code: `${code}_DOH_FAILED`,
        usedDoh: true,
      };
    }

    try {
      const json = JSON.parse(res.text) as {
        Status?: number;
        Answer?: Array<{ type?: number; data?: string }>;
      };
      if (json.Status !== 0 || !Array.isArray(json.Answer)) {
        return {
          ok: false,
          records: [],
          code: `DOH_STATUS_${json.Status ?? "ERR"}`,
          usedDoh: true,
        };
      }
      const records = json.Answer.filter(
        (a) => a.type === 16 && typeof a.data === "string",
      ).map((a) => String(a.data).replace(/^"|"$/g, "").replace(/"\s+"/g, ""));
      return { ok: true, records, usedDoh: true };
    } catch {
      return {
        ok: false,
        records: [],
        code: `${code}_DOH_PARSE_ERR`,
        usedDoh: true,
      };
    }
  }
}

async function safeDnsCall<T>(
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<{ ok: boolean; data: T | null; code?: string }> {
  throwIfAborted(signal);
  try {
    return { ok: true, data: await raceWithAbort(fn(), signal) };
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throwIfAborted(signal);
      throw err;
    }
    return {
      ok: false,
      data: null,
      code: (err as { code?: string })?.code || "DNS_ERROR",
    };
  }
}

export function extractStoreLinksFromHtml(html: string): {
  appleAppId: string | null;
  appleUrl: string | null;
  googlePlayId: string | null;
  googlePlayUrl: string | null;
} {
  const appleMatch = html.match(
    /https?:\/\/apps\.apple\.com\/[^\s"'<>]+id(\d+)/i,
  );
  const googleMatch = html.match(
    /https?:\/\/play\.google\.com\/store\/apps\/details\?id=([a-zA-Z0-9._]+)/i,
  );
  return {
    appleAppId: appleMatch?.[1] ?? null,
    appleUrl: appleMatch?.[0] ?? null,
    googlePlayId: googleMatch?.[1] ?? null,
    googlePlayUrl: googleMatch?.[0] ?? null,
  };
}

export function extractOfferLinksFromHtml(
  html: string,
  baseUrl: string,
): Array<{ url: string; label: string }> {
  const results: Array<{ url: string; label: string }> = [];
  const seen = new Set<string>();
  const anchorRegex = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const offerKeyword =
    /\b(pricing|prices|plans|tarifs?|offres?|cartes?|brochure|frais|abonnements?)\b/i;

  let m: RegExpExecArray | null = anchorRegex.exec(html);
  while (m !== null) {
    const rawHref = (m[1] || "").trim();
    const label = (m[2] || "")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (offerKeyword.test(rawHref) || offerKeyword.test(label)) {
      try {
        const safe = sanitizeHttpUrl(rawHref, baseUrl);
        if (safe) {
          const resolved = new URL(safe);
          const baseHost = new URL(baseUrl).hostname.replace(/^www\./, "");
          const linkHost = resolved.hostname.replace(/^www\./, "");
          if (
            (linkHost === baseHost || linkHost.endsWith(`.${baseHost}`)) &&
            !seen.has(resolved.href)
          ) {
            seen.add(resolved.href);
            results.push({
              url: resolved.href,
              label: label.slice(0, 60) || resolved.pathname,
            });
          }
        }
      } catch {
        // ignore malformed URLs
      }
      if (results.length >= 8) break;
    }
    m = anchorRegex.exec(html);
  }
  return results;
}

function detectInfraHints(
  headers: Record<string, string>,
  nsRecords: string[],
): string[] {
  const hints = new Set<string>();
  const nsJoined = nsRecords.join(" ").toLowerCase();
  const server = (headers.server || "").toLowerCase();
  const via = (headers.via || "").toLowerCase();

  if (
    headers["cf-ray"] ||
    server.includes("cloudflare") ||
    nsJoined.includes("cloudflare")
  ) {
    hints.add("Cloudflare");
  }
  if (
    headers["x-akamai-transformed"] ||
    server.includes("akamai") ||
    nsJoined.includes("akam")
  ) {
    hints.add("Akamai");
  }
  if (
    headers["x-amz-cf-id"] ||
    via.includes("cloudfront") ||
    nsJoined.includes("awsdns")
  ) {
    hints.add("AWS / CloudFront / Route53");
  }
  if (
    headers["x-served-by"]?.includes("cache-") ||
    headers["fastly-debug-digest"] ||
    nsJoined.includes("fastly")
  ) {
    hints.add("Fastly");
  }
  if (nsJoined.includes("ovh")) hints.add("OVH");
  if (nsJoined.includes("gandi")) hints.add("Gandi");
  if (headers["x-datadome"]) hints.add("DataDome");
  if (headers["x-vercel-id"]) hints.add("Vercel");
  if (headers.server && !hints.size) hints.add(`Server: ${headers.server}`);

  return [...hints];
}

function parseRobots(text: string): {
  sitemaps: string[];
  disallowCount: number;
  aiBotsMentioned: string[];
} {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const sitemaps: string[] = [];
  let disallowCount = 0;
  const aiBotsMentioned = new Set<string>();
  const aiBotRegex =
    /\b(GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-Web|anthropic-ai|PerplexityBot|Google-Extended|CCBot|Bytespider)\b/i;

  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const sm = line.match(/^sitemap:\s*(.+)$/i);
    if (sm?.[1]) sitemaps.push(sm[1].trim());
    if (/^disallow:\s*\S+/i.test(line)) disallowCount++;
    const ai = line.match(aiBotRegex);
    if (ai?.[1]) aiBotsMentioned.add(ai[1]);
  }

  return {
    sitemaps: [...new Set(sitemaps)],
    disallowCount,
    aiBotsMentioned: [...aiBotsMentioned],
  };
}

export const commsMarTechAdapter: ConnectorAdapter<CommsMarTechValue> = {
  id: "comms_martech",
  capability: "comms_martech",
  provider: "dns_doh_and_html",
  endpoint: "DNS + Cloudflare DoH + Public HTML",
  schemaVersion: "1.0.0",
  layer: 1,

  async collect(
    brand: BrandInput,
    context: ConnectorContext,
  ): Promise<CollectorOutput<CommsMarTechValue>> {
    const t0 = performance.now();
    const signal = resolveContextSignal(context);
    throwIfAborted(signal);

    const fetchedAt = new Date().toISOString();
    const domain = brand.domain;
    const warnings: string[] = [];
    const dnsResolver =
      (context.shared?.dnsResolver as DnsResolverDeps | undefined) ||
      defaultDnsResolver;
    const fetchOptions = (context.shared?.fetchOptions ||
      {}) as SafeFetchOptions;
    const safeFetchFn =
      context.safeFetch ??
      (context.shared?.safeFetch as CollectorSafeFetchFn | undefined);
    const sharedHomepageRes = context.shared?.homepageRes as
      | SafeFetchResult
      | undefined;

    const dohDeps = {
      dnsResolver,
      fetchOptions,
      safeFetch: safeFetchFn,
      signal,
    };

    const [txtRes, dmarcRes, mxRes, nsRes, dkimChecks] = await Promise.all([
      resolveTxtWithDohFallback(domain, dohDeps),
      resolveTxtWithDohFallback(`_dmarc.${domain}`, dohDeps),
      safeDnsCall(() => dnsResolver.resolveMx(domain), signal),
      safeDnsCall(() => dnsResolver.resolveNs(domain), signal),
      Promise.all(
        DKIM_SELECTORS.map(async (selector) => {
          const host = `${selector}._domainkey.${domain}`;
          const r = await resolveTxtWithDohFallback(host, dohDeps);
          if (r.ok && r.records.length > 0) {
            const val = r.records.join(" ");
            if (isActiveDkimTxtRecord(val)) return selector;
            return null;
          }
          const c = await safeDnsCall(
            () => dnsResolver.resolveCname(host),
            signal,
          );
          if (c.ok && c.data && c.data.length > 0) {
            return `${selector} (CNAME->${c.data[0]})`;
          }
          return null;
        }),
      ),
    ]);

    throwIfAborted(signal);

    const dohFallbackUsed = txtRes.usedDoh || dmarcRes.usedDoh;
    if (dohFallbackUsed) {
      warnings.push(
        "Used Cloudflare DoH fallback (cloudflare-dns.com/dns-query) for DNS TXT lookup.",
      );
    }

    const dnsErrors: Record<string, string> = {};
    if (!txtRes.ok && txtRes.code) dnsErrors.txt = txtRes.code;
    if (!dmarcRes.ok && dmarcRes.code) dnsErrors.dmarc = dmarcRes.code;
    if (!mxRes.ok && mxRes.code) dnsErrors.mx = mxRes.code;
    if (!nsRes.ok && nsRes.code) dnsErrors.ns = nsRes.code;
    if (Object.keys(dnsErrors).length > 0) {
      warnings.push(`Partial DNS lookup errors: ${JSON.stringify(dnsErrors)}`);
    }

    const txtRecords = txtRes.records || [];
    const spfRecord = txtRecords.find((t) => /^v=spf1\b/i.test(t)) || null;
    const spfIncludes = spfRecord
      ? [...spfRecord.matchAll(/include:([^\s]+)/gi)]
          .map((m) => m[1] || "")
          .filter(Boolean)
      : [];
    const spfProviders = spfRecord
      ? SPF_PROVIDER_PATTERNS.filter((p) => p.regex.test(spfRecord)).map(
          (p) => p.name,
        )
      : [];

    const dmarcRecords = dmarcRes.records || [];
    const dmarcRecord =
      dmarcRecords.find((t) => /^v=DMARC1\b/i.test(t)) || null;
    const dmarcPolicy =
      dmarcRecord
        ?.match(/\bp=(none|quarantine|reject)\b/i)?.[1]
        ?.toLowerCase() || null;

    const mxHosts = (mxRes.data || [])
      .sort((a, b) => a.priority - b.priority)
      .map((m) => m.exchange.toLowerCase());
    const nsHosts = (nsRes.data || []).map((n) => n.toLowerCase());
    const dkimFound = dkimChecks.filter((v): v is string => Boolean(v));

    if (dkimFound.length === 0) {
      warnings.push(
        `No active DKIM keys found on ${DKIM_SELECTORS.length} common selectors (null DKIM p= records are ignored).`,
      );
    }

    const verifications = DNS_VERIFICATION_PATTERNS.filter((p) =>
      txtRecords.some((t) => p.regex.test(t)),
    ).map((p) => p.name);

    const homepageUrl = `https://${domain}/`;
    const [homeRes, robotsRes] = await Promise.all([
      sharedHomepageRes
        ? Promise.resolve(sharedHomepageRes)
        : collectorSafeFetch(homepageUrl, context, { timeoutMs: 10_000 }),
      collectorSafeFetch(`https://${domain}/robots.txt`, context, {
        timeoutMs: 7_000,
      }),
    ]);

    const robotsParsed =
      robotsRes.ok && robotsRes.text ? parseRobots(robotsRes.text) : null;
    const candidateSitemap =
      robotsParsed?.sitemaps?.[0] || `https://${domain}/sitemap.xml`;
    const sitemapRes = await collectorSafeFetch(candidateSitemap, context, {
      timeoutMs: 7_000,
      maxBytes: 150_000,
    });

    let sitemapSummary: CommsMarTechValue["sitemap"] = {
      url: candidateSitemap,
      status: sitemapRes.status,
      reachable: false,
      type: null,
      entryCount: null,
      wafBlocked: sitemapRes.wafSignals.length > 0,
    };

    if (
      sitemapRes.ok &&
      /xml|<urlset|<sitemapindex/i.test(
        `${sitemapRes.contentType || ""}${sitemapRes.text.slice(0, 400)}`,
      )
    ) {
      const isIndex = /<sitemapindex\b/i.test(sitemapRes.text);
      const isUrlset = /<urlset\b/i.test(sitemapRes.text);
      const locs = (sitemapRes.text.match(/<loc>/gi) || []).length;
      sitemapSummary = {
        url: sitemapRes.finalUrl,
        status: sitemapRes.status,
        reachable: true,
        type: isIndex ? "sitemapindex" : isUrlset ? "urlset" : "xml",
        entryCount: locs,
        wafBlocked: false,
      };
    }

    const infraHints = detectInfraHints(homeRes.headers, nsHosts);
    const homeOk = homeRes.ok && homeRes.wafSignals.length === 0;
    const martechDetected = homeOk
      ? MARTECH_PATTERNS.filter((p) => p.regex.test(homeRes.text)).map((p) => ({
          category: p.category,
          name: p.name,
        }))
      : [];

    if (!homeOk) {
      warnings.push(
        homeRes.error
          ? `Homepage HTML unavailable (${sanitizeCollectorText(homeRes.error)}); showing DNS signals only.`
          : `Homepage HTTP ${homeRes.status} (${homeRes.wafSignals.join(", ") || "restricted"}); pre-consent HTML MarTech hints unavailable.`,
      );
    }

    const dnsOk = txtRes.ok || mxRes.ok || nsRes.ok;
    const status = !dnsOk && !homeOk ? "error" : !homeOk ? "partial" : "ok";
    const safeHomeUrl = sanitizeHttpUrl(homeRes.finalUrl || homepageUrl);

    return {
      capability: "comms_martech",
      provider: this.provider,
      endpoint: this.endpoint,
      schemaVersion: this.schemaVersion,
      status,
      latencyMs: Math.round(performance.now() - t0),
      evidence: {
        sourceUrl: homepageUrl,
        finalUrl: homeRes.finalUrl,
        httpStatus: homeRes.status,
        wafSignals: homeRes.wafSignals,
        capturedAt: fetchedAt,
        dohFallbackUsed,
      },
      typedValue: {
        dns: {
          spfPresent: Boolean(spfRecord),
          spfRecord,
          spfIncludes,
          spfProviders,
          dmarcPresent: Boolean(dmarcRecord),
          dmarcPolicy,
          dmarcRecord,
          dkimCommonSelectorsFound: dkimFound,
          mxHosts,
          nsHosts,
          txtVerifications: verifications,
          dnsErrors,
          dohFallbackUsed,
        },
        infraHints,
        martechDetected,
        robotsTxt: {
          status: robotsRes.status,
          reachable: robotsRes.ok && robotsRes.wafSignals.length === 0,
          wafSignals: robotsRes.wafSignals,
          sitemapsDeclared: robotsParsed?.sitemaps || [],
          disallowCount: robotsParsed?.disallowCount ?? null,
          aiBotsMentioned: robotsParsed?.aiBotsMentioned || [],
        },
        sitemap: sitemapSummary,
      },
      warnings,
      links: safeHomeUrl ? [{ label: "Homepage", url: safeHomeUrl }] : [],
      error:
        !dnsOk && !homeOk
          ? {
              code: "DNS_AND_HTML_FAILED",
              message: "Both DNS and HTML checks failed.",
            }
          : null,
      fetchedAt,
    };
  },
};
