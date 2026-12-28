/**
 * Respectful HTTP fetch helper for single-request open-data checks.
 * Never bypasses anti-bot/WAF/CAPTCHA gates; reports status and signals transparently.
 */

export const SPIKE_USER_AGENT =
  "Mozilla/5.0 (compatible; MarketingBenchmarkSpike/0.1; +open-data-feasibility-check)";

const WAF_SIGNATURES = [
  { name: "Cloudflare Challenge", test: (status, h, b) => /cf-mitigated|challenge-platform|__cf_chl|turnstile/i.test(b) || Boolean(h["cf-mitigated"]) || (status === 403 && /cloudflare/i.test(h["server"] || "")) },
  { name: "DataDome", test: (status, h, b) => (status >= 400 && Boolean(h["x-datadome"])) || /geo\.captcha-delivery\.com|datadome.*captcha/i.test(b) },
  { name: "Akamai Bot Manager Block", test: (status, _h, b) => status >= 400 && (/Access Denied.*edgesuite|Reference #\d+\.\w+/i.test(b) || /akamai/i.test(b)) },
  { name: "Imperva / Incapsula", test: (status, h, b) => status >= 400 && (/incapsula|_Incapsula_Resource/i.test(b) || Boolean(h["x-iinfo"])) },
  { name: "Meta JS Challenge", test: (_status, _h, b) => /executeChallenge\(\)/i.test(b) },
];

export function detectWafOrChallenge(status, headersObj, bodyText = "") {
  const sample = bodyText.slice(0, 12000);
  const hits = WAF_SIGNATURES.filter((sig) => sig.test(status, headersObj, sample)).map((s) => s.name);
  if (hits.length > 0) return hits;
  if (status === 403 || status === 429) {
    return [`HTTP ${status} (access restricted or rate-limited)`];
  }
  return [];
}

export async function safeFetch(url, options = {}) {
  const {
    timeoutMs = 10000,
    method = "GET",
    headers = {},
    body = undefined,
    maxBytes = 400_000,
  } = options;

  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      method,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "user-agent": SPIKE_USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": "fr-FR,fr;q=0.9,en;q=0.8",
        ...headers,
      },
      body,
    });

    const headersObj = {};
    for (const [k, v] of res.headers.entries()) {
      headersObj[k.toLowerCase()] = v;
    }

    const contentType = headersObj["content-type"] || "";
    const isBinary = /application\/pdf|image\/|octet-stream|font\//i.test(contentType);

    let text = "";
    let byteLength = Number(headersObj["content-length"] || 0);

    if (isBinary) {
      // Do not download full binary PDFs/images; read small slice or cancel cleanly.
      if (res.body && typeof res.body.cancel === "function") {
        await res.body.cancel().catch(() => {});
      }
    } else {
      const raw = await res.text();
      byteLength = Buffer.byteLength(raw, "utf8");
      text = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
    }

    const latencyMs = performance.now() - t0;
    const wafSignals = detectWafOrChallenge(res.status, headersObj, text);

    return {
      ok: res.ok,
      status: res.status,
      finalUrl: res.url,
      redirected: res.redirected,
      contentType,
      headers: headersObj,
      byteLength,
      text,
      isBinary,
      wafSignals,
      latencyMs,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      finalUrl: url,
      redirected: false,
      contentType: "",
      headers: {},
      byteLength: 0,
      text: "",
      isBinary: false,
      wafSignals: [],
      latencyMs: performance.now() - t0,
      error: err?.name === "TimeoutError" ? `Timeout after ${timeoutMs}ms` : String(err?.message || err),
    };
  }
}

export function extractHtmlTitle(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).replace(/\s+/g, " ").trim() : null;
}

export function decodeEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}
