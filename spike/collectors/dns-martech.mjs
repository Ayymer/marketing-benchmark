/**
 * Collector 2: DNS, Email/Comms Auth, Public Homepage MarTech/Consent Hints, robots.txt & sitemap.xml
 * Zero-key public protocol + single respectful GET requests.
 */

import dns from "node:dns/promises";
import { extractHtmlTitle, safeFetch } from "../lib/http.mjs";
import { COLLECTOR_STATUS, makeCollectorResult } from "../lib/schema.mjs";

const DKIM_SELECTORS = ["default", "google", "selector1", "selector2", "s1", "s2", "k1", "mail"];

const DNS_VERIFICATION_PATTERNS = [
  { name: "Google Site Verification", regex: /google-site-verification=/i },
  { name: "Meta Domain Verification", regex: /facebook-domain-verification=/i },
  { name: "Apple Domain Verification", regex: /apple-domain-verification=/i },
  { name: "Microsoft 365", regex: /^MS=ms\d+/i },
  { name: "HubSpot", regex: /hubspot-developer-verification|hs-domain-verification/i },
  { name: "Brevo / Sendinblue", regex: /brevo-code:|Sendinblue-code:/i },
  { name: "OneTrust", regex: /onetrust-domain-verification=/i },
  { name: "Adobe", regex: /adobe-idp-site-verification=/i },
  { name: "Atlassian", regex: /atlassian-domain-verification=/i },
  { name: "Stripe", regex: /stripe-verification=/i },
  { name: "TikTok Verification", regex: /tiktok-developers-site-verification=/i },
  { name: "Mailchimp / Mandrill", regex: /mandrill_verify/i },
  { name: "Salesforce / Pardot", regex: /pardot_|salesforce/i },
  { name: "Braze", regex: /braze/i },
  { name: "Zendesk", regex: /zendesk/i },
];

const SPF_PROVIDER_PATTERNS = [
  { name: "Salesforce Marketing Cloud / ExactTarget", regex: /exacttarget|cust-spf\.exacttarget|salesforce/i },
  { name: "Google Workspace", regex: /_spf\.google\.com/i },
  { name: "Microsoft 365", regex: /spf\.protection\.outlook\.com/i },
  { name: "Amazon SES", regex: /amazonses\.com/i },
  { name: "SendGrid", regex: /sendgrid\.net/i },
  { name: "Mailgun", regex: /mailgun\.org/i },
  { name: "Brevo / Sendinblue", regex: /spf\.sendinblue\.com|spf\.brevo\.com/i },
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
  // Tag Managers
  { category: "tag_manager", name: "Google Tag Manager", regex: /googletagmanager\.com\/gtm\.js|GTM-[A-Z0-9]+/i },
  { category: "tag_manager", name: "Commanders Act (TagCommander)", regex: /tagcommander\.com|commandersact|tc_vars/i },
  { category: "tag_manager", name: "Tealium", regex: /tags\.tiqcdn\.com|utag\.js/i },
  { category: "tag_manager", name: "Adobe Launch / DTM", regex: /assets\.adobedtm\.com/i },
  // Consent (CMP)
  { category: "cmp", name: "Didomi", regex: /sdk\.privacy-center\.org|didomi/i },
  { category: "cmp", name: "OneTrust", regex: /cdn\.cookielaw\.org|onetrust/i },
  { category: "cmp", name: "Axeptio", regex: /static\.axept\.io|axeptio/i },
  { category: "cmp", name: "Cookiebot", regex: /consent\.cookiebot\.com/i },
  { category: "cmp", name: "TrustCommander", regex: /trustcommander|privacy\.commander1/i },
  { category: "cmp", name: "Usercentrics", regex: /usercentrics\.eu/i },
  // Analytics & Product
  { category: "analytics", name: "Google Analytics 4 / gtag", regex: /googletagmanager\.com\/gtag\/js|G-[A-Z0-9]{6,}/i },
  { category: "analytics", name: "Piano Analytics / AT Internet", regex: /atinternet|piano\.io|pa-cd\.com|xiti\.com/i },
  { category: "analytics", name: "Adobe Analytics", regex: /omtrdc\.net|AppMeasurement/i },
  { category: "analytics", name: "Matomo", regex: /matomo\.js|piwik\.js/i },
  { category: "analytics", name: "Contentsquare", regex: /contentsquare\.net/i },
  { category: "analytics", name: "Hotjar", regex: /static\.hotjar\.com/i },
  { category: "analytics", name: "Amplitude", regex: /cdn\.amplitude\.com|api\.eu\.amplitude\.com/i },
  { category: "analytics", name: "Mixpanel", regex: /cdn\.mxpnl\.com|mixpanel/i },
  { category: "analytics", name: "Segment", regex: /cdn\.segment\.com/i },
  // Experimentation / Personalization
  { category: "experimentation", name: "AB Tasty", regex: /try\.abtasty\.com|abtasty/i },
  { category: "experimentation", name: "Kameleoon", regex: /kameleoon\.eu|kameleoon\.js/i },
  { category: "experimentation", name: "Optimizely", regex: /cdn\.optimizely\.com/i },
  // Ad Pixels
  { category: "ad_pixel", name: "Meta Pixel", regex: /connect\.facebook\.net\/.*fbevents\.js|fbq\(/i },
  { category: "ad_pixel", name: "TikTok Pixel", regex: /analytics\.tiktok\.com/i },
  { category: "ad_pixel", name: "LinkedIn Insight", regex: /snap\.licdn\.com\/li\.lms-analytics/i },
  { category: "ad_pixel", name: "Google Ads / DoubleClick", regex: /googleadservices\.com|doubleclick\.net/i },
  { category: "ad_pixel", name: "Snap Pixel", regex: /sc-static\.net\/scevent/i },
  // CRM / Messaging / Support
  { category: "crm_support", name: "Intercom", regex: /widget\.intercom\.io/i },
  { category: "crm_support", name: "Zendesk", regex: /static\.zdassets\.com|zendesk/i },
  { category: "crm_support", name: "HubSpot", regex: /js\.hs-scripts\.com|hs-analytics/i },
  { category: "crm_support", name: "Crisp", regex: /client\.crisp\.chat/i },
  { category: "crm_support", name: "Batch / Braze", regex: /via\.batch\.com|sdk\.iad-\d+\.braze\.com|js\.appboycdn\.com/i },
  { category: "crm_support", name: "Trustpilot Widget", regex: /widget\.trustpilot\.com/i },
];

async function safeDns(fn) {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    return { ok: false, code: err?.code || "DNS_ERROR", data: [] };
  }
}

function detectInfraHints(headers, nsRecords) {
  const hints = new Set();
  const nsJoined = nsRecords.join(" ").toLowerCase();
  const server = (headers["server"] || "").toLowerCase();
  const via = (headers["via"] || "").toLowerCase();

  if (headers["cf-ray"] || server.includes("cloudflare") || nsJoined.includes("cloudflare")) hints.add("Cloudflare");
  if (headers["x-akamai-transformed"] || server.includes("akamai") || nsJoined.includes("akam")) hints.add("Akamai");
  if (headers["x-amz-cf-id"] || via.includes("cloudfront") || nsJoined.includes("awsdns")) hints.add("AWS / CloudFront / Route53");
  if (headers["x-served-by"]?.includes("cache-") || headers["fastly-debug-digest"] || nsJoined.includes("fastly")) hints.add("Fastly");
  if (nsJoined.includes("ovh")) hints.add("OVH");
  if (nsJoined.includes("gandi")) hints.add("Gandi");
  if (headers["x-datadome"]) hints.add("DataDome");
  if (headers["x-vercel-id"]) hints.add("Vercel");
  if (headers["server"] && !hints.size) hints.add(`Server: ${headers["server"]}`);

  return [...hints];
}

function parseMeta(html) {
  const getMeta = (attr, val) => {
    const re = new RegExp(
      `<meta[^>]+${attr}=["']${val}["'][^>]+content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]+${attr}=["']${val}["']`,
      "i"
    );
    const m = html.match(re);
    return m ? (m[1] || m[2] || "").trim() : null;
  };

  const langMatch = html.match(/<html[^>]+lang=["']([^"']+)["']/i);
  const canonicalMatch = html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i);

  return {
    title: extractHtmlTitle(html),
    description: getMeta("name", "description") || getMeta("property", "og:description"),
    ogSiteName: getMeta("property", "og:site_name"),
    lang: langMatch ? langMatch[1] : null,
    canonical: canonicalMatch ? canonicalMatch[1] : null,
  };
}

function extractStoreLinks(html) {
  const appleMatch = html.match(/https?:\/\/apps\.apple\.com\/[^\s"'<>]+id(\d+)/i);
  const googleMatch = html.match(/https?:\/\/play\.google\.com\/store\/apps\/details\?id=([a-zA-Z0-9._]+)/i);
  return {
    appleAppId: appleMatch ? appleMatch[1] : null,
    appleUrl: appleMatch ? appleMatch[0] : null,
    googlePlayId: googleMatch ? googleMatch[1] : null,
    googlePlayUrl: googleMatch ? googleMatch[0] : null,
  };
}

function extractOfferLinks(html, baseUrl) {
  const results = [];
  const seen = new Set();
  const anchorRegex = /<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const offerKeyword = /\b(pricing|prices|plans|tarifs?|offres?|cartes?|brochure|frais|abonnements?)\b/i;

  let m;
  while ((m = anchorRegex.exec(html)) !== null) {
    const rawHref = m[1].trim();
    const label = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!offerKeyword.test(rawHref) && !offerKeyword.test(label)) continue;

    try {
      const resolved = new URL(rawHref, baseUrl);
      if (!/^https?:$/.test(resolved.protocol)) continue;
      // Keep same-brand domain links only
      const baseHost = new URL(baseUrl).hostname.replace(/^www\./, "");
      const linkHost = resolved.hostname.replace(/^www\./, "");
      if (linkHost !== baseHost && !linkHost.endsWith(`.${baseHost}`)) continue;
      if (seen.has(resolved.href)) continue;
      seen.add(resolved.href);
      results.push({ url: resolved.href, label: label.slice(0, 60) || resolved.pathname });
    } catch {
      // ignore invalid URLs
    }
    if (results.length >= 8) break;
  }
  return results;
}

function parseRobots(text) {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const sitemaps = [];
  let disallowCount = 0;
  const aiBotsMentioned = new Set();
  const aiBotRegex = /\b(GPTBot|OAI-SearchBot|ChatGPT-User|ClaudeBot|Claude-Web|anthropic-ai|PerplexityBot|Google-Extended|CCBot|Bytespider)\b/i;

  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const sm = line.match(/^sitemap:\s*(.+)$/i);
    if (sm) sitemaps.push(sm[1].trim());
    if (/^disallow:\s*\S+/i.test(line)) disallowCount++;
    const ai = line.match(aiBotRegex);
    if (ai) aiBotsMentioned.add(ai[1]);
  }

  return {
    sitemaps: [...new Set(sitemaps)],
    disallowCount,
    aiBotsMentioned: [...aiBotsMentioned],
  };
}

export async function collectDnsAndMarTech(brand) {
  const t0 = performance.now();
  const domain = brand.domain;
  const warnings = [];

  // 1. DNS lookups (all parallel, pure DNS)
  const [txtRes, dmarcRes, mxRes, nsRes, dkimChecks] = await Promise.all([
    safeDns(() => dns.resolveTxt(domain)),
    safeDns(() => dns.resolveTxt(`_dmarc.${domain}`)),
    safeDns(() => dns.resolveMx(domain)),
    safeDns(() => dns.resolveNs(domain)),
    Promise.all(
      DKIM_SELECTORS.map(async (selector) => {
        const host = `${selector}._domainkey.${domain}`;
        const r = await safeDns(() => dns.resolveTxt(host));
        if (r.ok && r.data.length > 0) {
          const val = r.data.map((chunks) => chunks.join("")).join(" ");
          // Require a non-empty public key (p=<base64>) so RFC 7505 null DKIM ("v=DKIM1; p=") isn't counted as an active key
          if (/\bp=[A-Za-z0-9+/]{16,}/.test(val)) return selector;
          if (/v=DKIM1;\s*p=\s*$/i.test(val.trim())) return null;
        }
        // Some brands delegate DKIM via CNAME
        const c = await safeDns(() => dns.resolveCname(host));
        if (c.ok && c.data.length > 0) return `${selector} (CNAME->${c.data[0]})`;
        return null;
      })
    ),
  ]);

  const dnsErrors = {};
  if (!txtRes.ok) dnsErrors.txt = txtRes.code;
  if (!dmarcRes.ok) dnsErrors.dmarc = dmarcRes.code;
  if (!mxRes.ok) dnsErrors.mx = mxRes.code;
  if (!nsRes.ok) dnsErrors.ns = nsRes.code;
  if (Object.keys(dnsErrors).length > 0) {
    warnings.push(`Partial DNS lookup errors: ${JSON.stringify(dnsErrors)}`);
  }

  const txtRecords = (txtRes.data || []).map((chunks) => chunks.join(""));
  const spfRecord = txtRecords.find((t) => /^v=spf1\b/i.test(t)) || null;
  const spfIncludes = spfRecord
    ? [...spfRecord.matchAll(/include:([^\s]+)/gi)].map((m) => m[1])
    : [];
  const spfProviders = spfRecord
    ? SPF_PROVIDER_PATTERNS.filter((p) => p.regex.test(spfRecord)).map((p) => p.name)
    : [];

  const dmarcRecords = (dmarcRes.data || []).map((chunks) => chunks.join(""));
  const dmarcRecord = dmarcRecords.find((t) => /^v=DMARC1\b/i.test(t)) || null;
  const dmarcPolicy = dmarcRecord?.match(/\bp=(none|quarantine|reject)\b/i)?.[1]?.toLowerCase() || null;

  const mxHosts = (mxRes.data || [])
    .sort((a, b) => a.priority - b.priority)
    .map((m) => m.exchange.toLowerCase());

  const nsHosts = (nsRes.data || []).map((n) => n.toLowerCase());
  const dkimFound = dkimChecks.filter(Boolean);
  if (dkimFound.length === 0) {
    warnings.push(
      `No DKIM found on ${DKIM_SELECTORS.length} common selectors (custom selectors require an observed email header).`
    );
  }

  const verifications = DNS_VERIFICATION_PATTERNS.filter((p) =>
    txtRecords.some((t) => p.regex.test(t))
  ).map((p) => p.name);

  // 2. Public homepage + robots.txt (parallel respectful single GETs)
  const homepageUrl = `https://${domain}/`;
  const [homeRes, robotsRes] = await Promise.all([
    safeFetch(homepageUrl, { timeoutMs: 10000 }),
    safeFetch(`https://${domain}/robots.txt`, { timeoutMs: 7000 }),
  ]);

  // 3. Sitemap probe (single GET on first sitemap from robots.txt or /sitemap.xml)
  const robotsParsed = robotsRes.ok && robotsRes.text ? parseRobots(robotsRes.text) : null;
  const candidateSitemap = robotsParsed?.sitemaps?.[0] || `https://${domain}/sitemap.xml`;
  const sitemapRes = await safeFetch(candidateSitemap, { timeoutMs: 7000, maxBytes: 150_000 });

  let sitemapSummary = {
    url: candidateSitemap,
    status: sitemapRes.status,
    reachable: false,
    type: null,
    entryCount: null,
    wafBlocked: sitemapRes.wafSignals.length > 0,
  };

  if (sitemapRes.ok && /xml|<urlset|<sitemapindex/i.test(sitemapRes.contentType + sitemapRes.text.slice(0, 400))) {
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

  // Homepage analysis
  const infraHints = detectInfraHints(homeRes.headers, nsHosts);
  let homepageData = {
    url: homepageUrl,
    finalUrl: homeRes.finalUrl,
    status: homeRes.status,
    latencyMs: Math.round(homeRes.latencyMs),
    bytes: homeRes.byteLength,
    wafSignals: homeRes.wafSignals,
    meta: null,
    martechDetected: [],
    storeLinks: { appleAppId: null, appleUrl: null, googlePlayId: null, googlePlayUrl: null },
    discoveredOfferLinks: [],
    error: homeRes.error,
  };

  if (homeRes.ok && homeRes.wafSignals.length === 0) {
    const meta = parseMeta(homeRes.text);
    const martechDetected = MARTECH_PATTERNS.filter((p) => p.regex.test(homeRes.text)).map((p) => ({
      category: p.category,
      name: p.name,
    }));
    const storeLinks = extractStoreLinks(homeRes.text);
    const discoveredOfferLinks = extractOfferLinks(homeRes.text, homeRes.finalUrl);

    homepageData = {
      ...homepageData,
      meta,
      martechDetected,
      storeLinks,
      discoveredOfferLinks,
    };
  } else {
    warnings.push(
      homeRes.error
        ? `Homepage fetch failed: ${homeRes.error}`
        : `Homepage HTTP ${homeRes.status} (${homeRes.wafSignals.join(", ") || "non-200"}); MarTech HTML signals unavailable without browser/consent.`
    );
  }

  const dnsOk = txtRes.ok || mxRes.ok || nsRes.ok;
  const homeOk = homeRes.ok && homeRes.wafSignals.length === 0;
  let status = COLLECTOR_STATUS.OK;
  if (!dnsOk && !homeOk) status = COLLECTOR_STATUS.ERROR;
  else if (!homeOk) status = COLLECTOR_STATUS.PARTIAL;

  const martechCount = homepageData.martechDetected.length;
  const summary = homeOk
    ? `DNS OK (DMARC=${dmarcPolicy || "none"}, SPF=${spfRecord ? "yes" : "no"}), HTML 200 (${martechCount} MarTech hints), robots=${robotsRes.status}, sitemap=${sitemapSummary.reachable ? sitemapSummary.type : sitemapRes.status}`
    : `DNS OK (DMARC=${dmarcPolicy || "none"}, SPF=${spfRecord ? "yes" : "no"}), Homepage blocked/failed (HTTP ${homeRes.status || "err"}), robots=${robotsRes.status}`;

  return makeCollectorResult({
    collectorId: "dns_and_martech",
    status,
    latencyMs: performance.now() - t0,
    summary,
    data: {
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
      },
      infraHints,
      homepage: homepageData,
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
    links: [{ label: "Homepage", url: homeRes.finalUrl || homepageUrl }],
  });
}
