import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import {
  createPinnedLookup,
  SsrfBlockedError,
  validatePublicUrl,
  type DnsLookupFn,
  type ResolvedAddress,
} from "./ssrf";

export const APP_USER_AGENT =
  "Mozilla/5.0 (compatible; MarketingBenchmark/0.4; +open-data-benchmark)";

const WAF_SIGNATURES: Array<{
  name: string;
  test: (status: number, headers: Record<string, string>, body: string) => boolean;
}> = [
  {
    name: "Cloudflare Challenge",
    test: (status, h, b) =>
      /cf-mitigated|challenge-platform|__cf_chl|turnstile/i.test(b) ||
      Boolean(h["cf-mitigated"]) ||
      (status === 403 && /cloudflare/i.test(h["server"] || "")),
  },
  {
    name: "DataDome",
    test: (status, h, b) =>
      (status >= 400 && Boolean(h["x-datadome"])) ||
      /geo\.captcha-delivery\.com|datadome.*captcha/i.test(b),
  },
  {
    name: "Akamai Bot Manager Block",
    test: (status, _h, b) =>
      status >= 400 &&
      (/Access Denied.*edgesuite|Reference #\d+\.\w+/i.test(b) || /akamai/i.test(b)),
  },
  {
    name: "Imperva / Incapsula",
    test: (status, h, b) =>
      status >= 400 &&
      (/incapsula|_Incapsula_Resource/i.test(b) || Boolean(h["x-iinfo"])),
  },
  {
    name: "Meta JS Challenge",
    test: (_status, _h, b) => /executeChallenge\(\)/i.test(b),
  },
];

export function detectWafOrChallenge(
  status: number,
  headersObj: Record<string, string>,
  bodyText = ""
): string[] {
  const sample = bodyText.slice(0, 12000);
  const hits = WAF_SIGNATURES.filter((sig) => sig.test(status, headersObj, sample)).map(
    (s) => s.name
  );
  if (hits.length > 0) return hits;
  if (status === 403 || status === 429) {
    return [`HTTP ${status} (access restricted or rate-limited)`];
  }
  return [];
}

export interface PinnedRequestTransport {
  httpRequest?: typeof http.request;
  httpsRequest?: typeof https.request;
}

export interface SafeFetchOptions {
  timeoutMs?: number;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  maxBytes?: number;
  maxRedirects?: number;
  allowedOrigins?: string[];
  allowBinary?: boolean;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  transport?: PinnedRequestTransport;
}

export interface SafeFetchResult {
  ok: boolean;
  status: number;
  finalUrl: string;
  redirected: boolean;
  redirectChain: string[];
  contentType: string;
  headers: Record<string, string>;
  byteLength: number;
  truncated: boolean;
  text: string;
  buffer?: Buffer;
  isBinary: boolean;
  wafSignals: string[];
  latencyMs: number;
  ssrfBlocked: boolean;
  error: string | null;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BINARY_CONTENT_TYPE_RE =
  /application\/pdf|image\/|audio\/|video\/|octet-stream|font\/|application\/zip|application\/gzip|application\/wasm/i;
const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "cookie",
  "x-treg-token",
  "idempotency-key",
  "x-api-key",
  "proxy-authorization",
]);

function stripSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_HEADER_KEYS.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

function bufferLooksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 2048);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

interface RawHopResponse {
  status: number;
  headers: Record<string, string>;
  byteLength: number;
  truncated: boolean;
  text: string;
  buffer?: Buffer;
  isBinary: boolean;
}

/**
 * Executes a single HTTP/HTTPS hop via Node's `http`/`https` modules with the socket
 * DNS `lookup` strictly pinned to the already-validated IP addresses, preserving the
 * original hostname for the `Host` header and TLS SNI (`servername`), and streaming
 * the response body with a hard `maxBytes` cap.
 */
export function executePinnedNodeRequest(params: {
  parsedUrl: URL;
  hostname: string;
  resolvedAddresses: ResolvedAddress[];
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  allowBinary?: boolean;
  transport?: PinnedRequestTransport;
}): Promise<RawHopResponse> {
  const {
    parsedUrl,
    hostname,
    resolvedAddresses,
    method,
    headers,
    body,
    timeoutMs,
    maxBytes,
    allowBinary = false,
    transport,
  } = params;

  const isHttps = parsedUrl.protocol === "https:";
  const requestFn = isHttps
    ? transport?.httpsRequest || https.request
    : transport?.httpRequest || http.request;

  const pinnedLookup = createPinnedLookup(hostname, resolvedAddresses);

  return new Promise<RawHopResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const reqHeaders: Record<string, string> = {
      ...headers,
      host: parsedUrl.host,
    };
    if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "accept-encoding")) {
      reqHeaders["accept-encoding"] = "gzip, deflate, br";
    }
    if (body !== undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(body, "utf8"));
    }

    const reqOptions: https.RequestOptions = {
      protocol: parsedUrl.protocol,
      hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: reqHeaders,
      agent: false,
      lookup: pinnedLookup,
      ...(isHttps ? { servername: hostname } : {}),
    };

    const req = requestFn(reqOptions, (res) => {
      const status = res.statusCode || 0;
      const headersObj: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        headersObj[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
      }

      // Immediately skip body on redirects, 204/304, or HEAD
      if (
        REDIRECT_STATUSES.has(status) ||
        status === 204 ||
        status === 304 ||
        method.toUpperCase() === "HEAD"
      ) {
        res.resume();
        res.destroy();
        finish(() =>
          resolve({
            status,
            headers: headersObj,
            byteLength: Number(headersObj["content-length"] || 0),
            truncated: false,
            text: "",
            isBinary: false,
          })
        );
        return;
      }

      const contentType = headersObj["content-type"] || "";
      const isBinaryByHeader = BINARY_CONTENT_TYPE_RE.test(contentType);
      if (isBinaryByHeader && !allowBinary) {
        res.resume();
        res.destroy();
        finish(() =>
          resolve({
            status,
            headers: headersObj,
            byteLength: Number(headersObj["content-length"] || 0),
            truncated: false,
            text: "",
            isBinary: true,
          })
        );
        return;
      }

      // Handle compressed encodings while enforcing independent hard byte limits
      // on BOTH compressed wire bytes AND decoded bytes (prevents zip-bomb bypasses).
      const encoding = (headersObj["content-encoding"] || "").toLowerCase().trim();
      let stream: NodeJS.ReadableStream = res;
      let decompressor: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | null = null;
      const zlibOpts = {
        chunkSize: 16 * 1024,
        maxOutputLength: maxBytes + 1,
      };
      if (encoding === "gzip" || encoding === "x-gzip") {
        decompressor = zlib.createGunzip(zlibOpts);
      } else if (encoding === "deflate") {
        decompressor = zlib.createInflate(zlibOpts);
      } else if (encoding === "br") {
        decompressor = zlib.createBrotliDecompress(zlibOpts);
      }

      const chunks: Buffer[] = [];
      let wireBytes = 0;
      let totalBytes = 0;
      let truncated = false;

      const stopAndResolve = () => {
        const combined = Buffer.concat(chunks);
        const binaryDetected = isBinaryByHeader || bufferLooksBinary(combined);
        finish(() =>
          resolve({
            status,
            headers: headersObj,
            byteLength: Math.max(totalBytes, wireBytes),
            truncated,
            text: binaryDetected ? "" : combined.toString("utf8"),
            ...(allowBinary ? { buffer: combined } : {}),
            isBinary: binaryDetected,
          })
        );
      };

      const abortForLimit = () => {
        truncated = true;
        res.destroy();
        if (decompressor) decompressor.destroy();
        req.destroy();
        stopAndResolve();
      };

      if (decompressor) {
        // Track compressed wire bytes independently before feeding the decompressor
        res.on("data", (wireChunk: Buffer | string) => {
          if (settled || truncated) return;
          const buf = Buffer.isBuffer(wireChunk) ? wireChunk : Buffer.from(wireChunk);
          wireBytes += buf.length;
          if (wireBytes > maxBytes) {
            abortForLimit();
          }
        });
        res.pipe(decompressor);
        stream = decompressor;
      }

      stream.on("data", (chunk: Buffer | string) => {
        if (settled || truncated) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (!decompressor) {
          wireBytes = totalBytes;
        }
        if (totalBytes > maxBytes) {
          const remaining = maxBytes - (totalBytes - buf.length);
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
          }
          abortForLimit();
          return;
        }
        chunks.push(buf);
      });

      stream.on("end", () => {
        stopAndResolve();
      });

      const handleStreamErr = (err: Error & { code?: string }) => {
        if (truncated || err.code === "ERR_BUFFER_TOO_LARGE" || /exceeded/i.test(err.message)) {
          truncated = true;
          stopAndResolve();
          return;
        }
        finish(() => reject(err));
      };

      stream.on("error", handleStreamErr);
      res.on("error", handleStreamErr);
    });

    const timer = setTimeout(() => {
      const err = new Error(`Timeout after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      req.destroy(err);
      finish(() => reject(err));
    }, timeoutMs);

    req.on("error", (err) => {
      finish(() => reject(err));
    });

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function readWebResponseWithLimit(
  res: Response,
  maxBytes: number,
  allowBinary = false
): Promise<{
  text: string;
  buffer?: Buffer;
  byteLength: number;
  truncated: boolean;
  isBinary: boolean;
}> {
  if (res.status === 204 || res.status === 304) {
    if (res.body && typeof res.body.cancel === "function") {
      await res.body.cancel().catch(() => {});
    }
    return {
      text: "",
      byteLength: 0,
      truncated: false,
      isBinary: false,
    };
  }

  const contentType = res.headers.get("content-type") || "";
  const isBinaryByHeader = BINARY_CONTENT_TYPE_RE.test(contentType);
  if (isBinaryByHeader && !allowBinary) {
    if (res.body && typeof res.body.cancel === "function") {
      await res.body.cancel().catch(() => {});
    }
    return {
      text: "",
      byteLength: Number(res.headers.get("content-length") || 0),
      truncated: false,
      isBinary: true,
    };
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let truncated = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          const remaining = maxBytes - (totalBytes - value.byteLength);
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const combined = Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))
    );
    const isBinary = isBinaryByHeader || bufferLooksBinary(combined);
    return {
      text: isBinary ? "" : combined.toString("utf8"),
      ...(allowBinary ? { buffer: combined } : {}),
      byteLength: totalBytes,
      truncated,
      isBinary,
    };
  }

  const rawBuf = Buffer.from(await res.arrayBuffer());
  const truncated = rawBuf.length > maxBytes;
  const capped = truncated ? rawBuf.subarray(0, maxBytes) : rawBuf;
  const isBinary = isBinaryByHeader || bufferLooksBinary(capped);
  return {
    text: isBinary ? "" : capped.toString("utf8"),
    ...(allowBinary ? { buffer: capped } : {}),
    byteLength: rawBuf.length,
    truncated,
    isBinary,
  };
}

/**
 * Outbound HTTP helper that enforces SSRF public-address validation and socket-level
 * DNS pinning BEFORE the initial request and BEFORE EVERY redirect hop (manual redirect).
 * Supports strict `allowedOrigins` and `maxRedirects: 0` (immediate 3xx rejection),
 * streams bodies with a hard byte limit + `truncated` flag, and strips sensitive headers
 * across cross-origin redirects.
 */
export async function safeFetch(
  url: string,
  options: SafeFetchOptions = {}
): Promise<SafeFetchResult> {
  const {
    timeoutMs = 10000,
    method = "GET",
    headers = {},
    body = undefined,
    maxBytes = 400_000,
    maxRedirects = 3,
    allowedOrigins,
    allowBinary = false,
    fetchImpl,
    dnsLookup,
    transport,
  } = options;

  const t0 = performance.now();
  let currentUrl = url;
  const redirectChain: string[] = [];
  let activeHeaders: Record<string, string> = {
    "user-agent": APP_USER_AGENT,
    accept:
      "text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "fr-FR,fr;q=0.9,en;q=0.8",
    ...headers,
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      // Strictly validate destination IP(s) before EVERY network connection
      const validated = await validatePublicUrl(currentUrl, dnsLookup);

      // Enforce strict origin allowlist when configured (e.g. https://treg.to)
      if (allowedOrigins && allowedOrigins.length > 0) {
        if (!allowedOrigins.includes(validated.parsedUrl.origin)) {
          throw new SsrfBlockedError(
            currentUrl,
            `Origin "${validated.parsedUrl.origin}" is not in allowedOrigins (${allowedOrigins.join(", ")})`
          );
        }
      }

      const hopMethod = hop > 0 && method !== "HEAD" ? "GET" : method;
      const hopBody = hop === 0 ? body : undefined;

      let status: number;
      let headersObj: Record<string, string>;
      let byteLength = 0;
      let truncated = false;
      let text = "";
      let buffer: Buffer | undefined = undefined;
      let isBinary = false;

      if (fetchImpl) {
        const res = await fetchImpl(currentUrl, {
          method: hopMethod,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
          headers: activeHeaders,
          body: hopBody,
        });

        status = res.status;
        headersObj = {};
        for (const [k, v] of res.headers.entries()) {
          headersObj[k.toLowerCase()] = v;
        }

        const isRedirect =
          REDIRECT_STATUSES.has(status) ||
          (maxRedirects === 0 && status >= 300 && status < 400);

        if (isRedirect) {
          if (res.body && typeof res.body.cancel === "function") {
            await res.body.cancel().catch(() => {});
          }
        } else {
          const readResult = await readWebResponseWithLimit(res, maxBytes, allowBinary);
          text = readResult.text;
          buffer = readResult.buffer;
          byteLength = readResult.byteLength;
          truncated = readResult.truncated;
          isBinary = readResult.isBinary;
        }
      } else {
        const hopRes = await executePinnedNodeRequest({
          parsedUrl: validated.parsedUrl,
          hostname: validated.hostname,
          resolvedAddresses: validated.resolvedAddresses,
          method: hopMethod,
          headers: activeHeaders,
          body: hopBody,
          timeoutMs,
          maxBytes,
          allowBinary,
          transport,
        });
        status = hopRes.status;
        headersObj = hopRes.headers;
        byteLength = hopRes.byteLength;
        truncated = hopRes.truncated;
        text = hopRes.text;
        buffer = hopRes.buffer;
        isBinary = hopRes.isBinary;
      }

      const isRedirectStatus =
        REDIRECT_STATUSES.has(status) ||
        (maxRedirects === 0 && status >= 300 && status < 400);

      if (isRedirectStatus) {
        if (maxRedirects === 0) {
          return {
            ok: false,
            status,
            finalUrl: currentUrl,
            redirected: false,
            redirectChain,
            contentType: headersObj["content-type"] || "",
            headers: headersObj,
            byteLength: 0,
            truncated: false,
            text: "",
            isBinary: false,
            wafSignals: [],
            latencyMs: performance.now() - t0,
            ssrfBlocked: false,
            error: `Redirects are disabled for this request (rejected HTTP ${status})`,
          };
        }

        if (headersObj["location"]) {
          if (hop >= maxRedirects) {
            return {
              ok: false,
              status,
              finalUrl: currentUrl,
              redirected: redirectChain.length > 0,
              redirectChain,
              contentType: headersObj["content-type"] || "",
              headers: headersObj,
              byteLength: 0,
              truncated: false,
              text: "",
              isBinary: false,
              wafSignals: [],
              latencyMs: performance.now() - t0,
              ssrfBlocked: false,
              error: `Exceeded maximum redirect hops (${maxRedirects})`,
            };
          }

          const nextUrlObj = new URL(headersObj["location"], currentUrl);
          if (nextUrlObj.origin !== validated.parsedUrl.origin) {
            activeHeaders = stripSensitiveHeaders(activeHeaders);
          }
          redirectChain.push(currentUrl);
          currentUrl = nextUrlObj.href;
          continue;
        }
      }

      const contentType = headersObj["content-type"] || "";
      const latencyMs = performance.now() - t0;
      const wafSignals = detectWafOrChallenge(status, headersObj, text);

      return {
        ok: status >= 200 && status < 300,
        status,
        finalUrl: currentUrl,
        redirected: redirectChain.length > 0,
        redirectChain,
        contentType,
        headers: headersObj,
        byteLength,
        truncated,
        text,
        ...(buffer !== undefined ? { buffer } : {}),
        isBinary,
        wafSignals,
        latencyMs,
        ssrfBlocked: false,
        error: null,
      };
    }

    return {
      ok: false,
      status: 0,
      finalUrl: currentUrl,
      redirected: redirectChain.length > 0,
      redirectChain,
      contentType: "",
      headers: {},
      byteLength: 0,
      truncated: false,
      text: "",
      isBinary: false,
      wafSignals: [],
      latencyMs: performance.now() - t0,
      ssrfBlocked: false,
      error: `Exceeded maximum redirect hops (${maxRedirects})`,
    };
  } catch (err) {
    const isSsrf = err instanceof SsrfBlockedError;
    const isTimeout =
      err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      status: 0,
      finalUrl: currentUrl,
      redirected: redirectChain.length > 0,
      redirectChain,
      contentType: "",
      headers: {},
      byteLength: 0,
      truncated: false,
      text: "",
      isBinary: false,
      wafSignals: [],
      latencyMs: performance.now() - t0,
      ssrfBlocked: isSsrf,
      error: isTimeout
        ? `Timeout after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  }
}

export function decodeEntities(str: string): string {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
}

export function extractHtmlTitle(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1]).replace(/\s+/g, " ").trim() : null;
}
