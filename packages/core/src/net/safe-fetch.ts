import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import type {
  SafeFetchPort,
  SafeFetchRequestOptions,
  SafeFetchResponse,
} from "../ports/index.js";
import {
  createPinnedLookup,
  type DnsLookupFn,
  type ResolvedAddress,
  SsrfBlockedError,
  validatePublicUrl,
} from "./ssrf.js";

export const PERCA_USER_AGENT =
  "Mozilla/5.0 (compatible; Perca/2.0; +open-data-benchmark)";

const WAF_SIGNATURES: ReadonlyArray<{
  name: string;
  test: (
    status: number,
    headers: Record<string, string>,
    body: string,
  ) => boolean;
}> = [
  {
    name: "Cloudflare Challenge",
    test: (status, h, b) =>
      /cf-mitigated|challenge-platform|__cf_chl|turnstile/i.test(b) ||
      Boolean(h["cf-mitigated"]) ||
      (status === 403 && /cloudflare/i.test(h.server || "")),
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
      (/Access Denied.*edgesuite|Reference #\d+\.\w+/i.test(b) ||
        /akamai/i.test(b)),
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
  bodyText = "",
): string[] {
  const sample = bodyText.slice(0, 12_000);
  const hits = WAF_SIGNATURES.filter((sig) =>
    sig.test(status, headersObj, sample),
  ).map((s) => s.name);
  if (hits.length > 0) return hits;
  if (status === 403 || status === 429) {
    return [`HTTP ${status} (access restricted or rate-limited)`];
  }
  return [];
}

export interface PinnedConnectionMeta {
  readonly url: URL;
  readonly hostname: string;
  readonly pinnedAddress: string;
  readonly family: 4 | 6;
  readonly resolvedAddresses: readonly ResolvedAddress[];
}

export type PinnedHttpRequestFn = (
  options: http.RequestOptions,
  cb: (res: http.IncomingMessage) => void,
  pinned: PinnedConnectionMeta,
) => http.ClientRequest;

export type PinnedHttpsRequestFn = (
  options: https.RequestOptions,
  cb: (res: http.IncomingMessage) => void,
  pinned: PinnedConnectionMeta,
) => http.ClientRequest;

/**
 * Explicit socket-pinned transport seam for offline tests. Every call ALWAYS
 * receives pre-validated `pinned` address metadata alongside Node `RequestOptions`
 * with `agent: false` and `lookup: createPinnedLookup(...)` — never bypassing
 * SSRF validation or DNS pinning.
 */
export interface PinnedRequestTransport {
  httpRequest?: PinnedHttpRequestFn;
  httpsRequest?: PinnedHttpsRequestFn;
}

export interface SafeFetchOptions extends SafeFetchRequestOptions {
  body?: string;
  allowedOrigins?: string[];
  /**
   * When true (default for `allowBinary: true`), responses exceeding `maxBytes`
   * (either via declared `Content-Length` OR live streamed bytes) are immediately
   * aborted and rejected with `status: 413` and `errorCode: "MEDIA_TOO_LARGE"`.
   * When false (default for text HTML scrapes), text bodies are truncated cleanly
   * at `maxBytes` with `truncated: true`.
   */
  rejectOnMaxBytes?: boolean;
  dnsLookup?: DnsLookupFn;
  /** Optional pinned socket transport for offline tests (never unpinned `fetch`). */
  transport?: PinnedRequestTransport;
}

export type SafeFetchErrorCode =
  | "SSRF_BLOCKED"
  | "MEDIA_TOO_LARGE"
  | "TIMEOUT"
  | "ABORTED"
  | "REDIRECT_BLOCKED"
  | "TOO_MANY_REDIRECTS"
  | "NETWORK_ERROR";

export interface SafeFetchResult extends SafeFetchResponse {
  finalUrl: string;
  redirected: boolean;
  redirectChain: string[];
  wafSignals: string[];
  latencyMs: number;
  ssrfBlocked: boolean;
  errorCode?: SafeFetchErrorCode;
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

function stripSensitiveHeaders(
  headers: Record<string, string>,
): Record<string, string> {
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

class PayloadTooLargeError extends Error {
  public readonly byteLength: number;
  public readonly headers: Record<string, string>;

  constructor(
    message: string,
    byteLength: number,
    headers: Record<string, string>,
  ) {
    super(message);
    this.name = "PayloadTooLargeError";
    this.byteLength = byteLength;
    this.headers = headers;
  }
}

class RequestAbortedError extends Error {
  constructor(message = "Request aborted by caller signal") {
    super(message);
    this.name = "AbortError";
  }
}

class RequestTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Timeout after ${timeoutMs}ms`);
    this.name = "TimeoutError";
  }
}

/**
 * Races an async operation (such as DNS lookup) against the shared request
 * timeout deadline and caller `AbortSignal`, guaranteeing cleanup of all timers
 * and abort listeners.
 */
async function raceWithDeadlineAndSignal<T>(
  operation: Promise<T>,
  remainingMs: number,
  totalTimeoutMs: number,
  signal?: AbortSignal,
): Promise<T> {
  // Always suppress unhandled rejections on `operation` if timeout/abort settles first
  operation.catch(() => undefined);

  if (signal?.aborted) {
    throw new RequestAbortedError();
  }
  if (remainingMs <= 0) {
    throw new RequestTimeoutError(totalTimeoutMs);
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const onAbort = () => {
      finish(() => reject(new RequestAbortedError()));
    };
    const timer = setTimeout(() => {
      finish(() => reject(new RequestTimeoutError(totalTimeoutMs)));
    }, remainingMs);
    timer.unref();

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    operation.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    );
  });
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
 * DNS `lookup` strictly pinned to pre-validated IP addresses, preserving the original
 * hostname for the `Host` header and TLS SNI (`servername`), supporting `AbortSignal`,
 * centralized stream/decompressor error teardown, and hard `Content-Length` + live
 * compressed-wire & decoded byte limits.
 */
export function executePinnedNodeRequest(params: {
  parsedUrl: URL;
  hostname: string;
  resolvedAddresses: ResolvedAddress[];
  method: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  totalTimeoutMs?: number;
  maxBytes: number;
  allowBinary?: boolean;
  rejectOnMaxBytes?: boolean;
  signal?: AbortSignal;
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
    totalTimeoutMs = timeoutMs,
    maxBytes,
    allowBinary = false,
    rejectOnMaxBytes = allowBinary,
    signal,
    transport,
  } = params;

  if (signal?.aborted) {
    return Promise.reject(new RequestAbortedError());
  }
  if (timeoutMs <= 0) {
    return Promise.reject(new RequestTimeoutError(totalTimeoutMs));
  }

  const primaryPinned = resolvedAddresses[0];
  if (!primaryPinned) {
    return Promise.reject(
      new SsrfBlockedError(
        parsedUrl.href,
        `No validated pinned IP addresses available for "${hostname}"`,
      ),
    );
  }

  const isHttps = parsedUrl.protocol === "https:";
  const pinnedLookup = createPinnedLookup(hostname, resolvedAddresses);
  const pinnedMeta: PinnedConnectionMeta = {
    url: parsedUrl,
    hostname,
    pinnedAddress: primaryPinned.address,
    family: primaryPinned.family,
    resolvedAddresses,
  };

  return new Promise<RawHopResponse>((resolve, reject) => {
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let activeDecompressor:
      | zlib.Gunzip
      | zlib.Inflate
      | zlib.BrotliDecompress
      | null = null;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const destroyStreams = (err?: Error) => {
      if (activeDecompressor) {
        activeDecompressor.unpipe?.();
        if (!activeDecompressor.destroyed) {
          activeDecompressor.destroy();
        }
        activeDecompressor = null;
      }
      if (activeRes) {
        activeRes.unpipe?.();
        if (!activeRes.destroyed) {
          activeRes.destroy();
        }
        activeRes = null;
      }
      if (!req.destroyed) {
        req.destroy(err);
      }
    };

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };

    const reqHeaders: Record<string, string> = {
      ...headers,
      host: parsedUrl.host,
    };
    if (
      !Object.keys(reqHeaders).some(
        (k) => k.toLowerCase() === "accept-encoding",
      )
    ) {
      reqHeaders["accept-encoding"] = allowBinary
        ? "identity"
        : "gzip, deflate, br";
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
      ...(isHttps && net.isIP(hostname) === 0 ? { servername: hostname } : {}),
    };

    const onAbort = () => {
      const err = new RequestAbortedError();
      destroyStreams(err);
      finish(() => reject(err));
    };

    const handleResponse = (res: http.IncomingMessage) => {
      activeRes = res;
      const status = res.statusCode || 0;
      const headersObj: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        headersObj[k.toLowerCase()] = Array.isArray(v)
          ? v.join(", ")
          : String(v);
      }

      // Immediately skip body on redirects, 204/304, or HEAD
      if (
        REDIRECT_STATUSES.has(status) ||
        status === 204 ||
        status === 304 ||
        method.toUpperCase() === "HEAD"
      ) {
        res.resume();
        destroyStreams();
        finish(() =>
          resolve({
            status,
            headers: headersObj,
            byteLength:
              status === 204 || status === 304
                ? 0
                : Number(headersObj["content-length"] || 0),
            truncated: false,
            text: "",
            isBinary: false,
          }),
        );
        return;
      }

      const contentType = headersObj["content-type"] || "";
      const isBinaryByHeader = BINARY_CONTENT_TYPE_RE.test(contentType);
      if (isBinaryByHeader && !allowBinary) {
        res.resume();
        destroyStreams();
        finish(() =>
          resolve({
            status,
            headers: headersObj,
            byteLength: Number(headersObj["content-length"] || 0),
            truncated: false,
            text: "",
            isBinary: true,
          }),
        );
        return;
      }

      // Pre-check Content-Length header when hard size enforcement is active
      if (rejectOnMaxBytes && headersObj["content-length"]) {
        const declaredLen = Number(headersObj["content-length"]);
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          destroyStreams();
          finish(() =>
            reject(
              new PayloadTooLargeError(
                `Response exceeds maximum size limit of ${maxBytes} bytes (Content-Length: ${declaredLen}).`,
                declaredLen,
                headersObj,
              ),
            ),
          );
          return;
        }
      }

      // Handle compressed encodings while enforcing independent hard byte limits
      // on BOTH compressed wire bytes AND decoded bytes (prevents zip-bomb OOM).
      const encoding = (headersObj["content-encoding"] || "")
        .toLowerCase()
        .trim();
      let stream: NodeJS.ReadableStream = res;
      let decompressor:
        | zlib.Gunzip
        | zlib.Inflate
        | zlib.BrotliDecompress
        | null = null;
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
      activeDecompressor = decompressor;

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
          }),
        );
      };

      const abortForLimit = () => {
        truncated = true;
        if (rejectOnMaxBytes) {
          chunks.length = 0;
        }
        destroyStreams();
        if (rejectOnMaxBytes) {
          finish(() =>
            reject(
              new PayloadTooLargeError(
                `Response stream exceeded maximum size limit of ${maxBytes} bytes.`,
                Math.max(totalBytes, wireBytes),
                headersObj,
              ),
            ),
          );
          return;
        }
        stopAndResolve();
      };

      if (decompressor) {
        res.on("data", (wireChunk: Buffer | string) => {
          if (settled || truncated) return;
          const buf = Buffer.isBuffer(wireChunk)
            ? wireChunk
            : Buffer.from(wireChunk);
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
          if (!rejectOnMaxBytes) {
            const remaining = maxBytes - (totalBytes - buf.length);
            if (remaining > 0) {
              chunks.push(buf.subarray(0, remaining));
            }
          }
          abortForLimit();
          return;
        }
        chunks.push(buf);
      });

      stream.on("end", () => {
        if (!truncated) {
          stopAndResolve();
        }
      });

      const handleStreamErr = (err: Error & { code?: string }) => {
        if (settled) return;
        if (
          truncated ||
          err.code === "ERR_BUFFER_TOO_LARGE" ||
          /exceeded/i.test(err.message)
        ) {
          truncated = true;
          destroyStreams();
          if (rejectOnMaxBytes) {
            chunks.length = 0;
            finish(() =>
              reject(
                new PayloadTooLargeError(
                  `Response stream exceeded maximum size limit of ${maxBytes} bytes.`,
                  Math.max(totalBytes, wireBytes, maxBytes + 1),
                  headersObj,
                ),
              ),
            );
            return;
          }
          stopAndResolve();
          return;
        }
        // Centralized teardown on malformed gzip/deflate/br or socket errors
        chunks.length = 0;
        destroyStreams();
        finish(() => reject(err));
      };

      stream.on("error", handleStreamErr);
      res.on("error", handleStreamErr);
    };

    const req = isHttps
      ? transport?.httpsRequest
        ? transport.httpsRequest(reqOptions, handleResponse, pinnedMeta)
        : https.request(reqOptions, handleResponse)
      : transport?.httpRequest
        ? transport.httpRequest(reqOptions, handleResponse, pinnedMeta)
        : http.request(reqOptions, handleResponse);

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      const err = new RequestTimeoutError(totalTimeoutMs);
      destroyStreams(err);
      finish(() => reject(err));
    }, timeoutMs);
    timer.unref();

    req.on("error", (err) => {
      destroyStreams();
      finish(() => reject(err));
    });

    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

/**
 * Unified DNS-pinned SSRF-guarded HTTP/HTTPS client supporting both text and
 * binary streaming with `Content-Length` + live byte-count enforcement, manual
 * per-hop redirect validation, `304 Not Modified` preservation, shared timeout
 * + `AbortSignal` enforcement across DNS + every hop + reads, and neutral headers.
 *
 * Production requests ALWAYS run over socket-level DNS-pinned Node transport.
 */
export async function safeFetch(
  url: string,
  options: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const {
    timeoutMs = 10_000,
    method = "GET",
    headers = {},
    body = undefined,
    maxBytes = 400_000,
    maxRedirects = 3,
    allowedOrigins,
    allowBinary = false,
    rejectOnMaxBytes = allowBinary,
    signal,
    dnsLookup,
    transport,
  } = options;

  const t0 = performance.now();
  const deadlineMs = Date.now() + timeoutMs;
  let currentUrl = url;
  const redirectChain: string[] = [];
  let activeHeaders: Record<string, string> = {
    "user-agent": PERCA_USER_AGENT,
    accept: allowBinary
      ? "*/*"
      : "text/html,application/xhtml+xml,application/json,application/xml;q=0.9,*/*;q=0.8",
    "accept-language": "fr-FR,fr;q=0.9,en;q=0.8",
    ...headers,
  };

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (signal?.aborted) {
        throw new RequestAbortedError();
      }

      const dnsRemainingMs = deadlineMs - Date.now();
      if (dnsRemainingMs <= 0) {
        throw new RequestTimeoutError(timeoutMs);
      }

      // Strictly validate destination IP(s) BEFORE every hop under shared deadline & signal
      const validated = await raceWithDeadlineAndSignal(
        validatePublicUrl(currentUrl, dnsLookup),
        dnsRemainingMs,
        timeoutMs,
        signal,
      );

      if (allowedOrigins && allowedOrigins.length > 0) {
        if (!allowedOrigins.includes(validated.parsedUrl.origin)) {
          throw new SsrfBlockedError(
            currentUrl,
            `Origin "${validated.parsedUrl.origin}" is not in allowedOrigins (${allowedOrigins.join(", ")})`,
          );
        }
      }

      const hopMethod = hop > 0 && method !== "HEAD" ? "GET" : method;
      const hopBody = hop === 0 ? body : undefined;
      const hopRemainingMs = deadlineMs - Date.now();

      const hopRes = await executePinnedNodeRequest({
        parsedUrl: validated.parsedUrl,
        hostname: validated.hostname,
        resolvedAddresses: validated.resolvedAddresses,
        method: hopMethod,
        headers: activeHeaders,
        body: hopBody,
        timeoutMs: hopRemainingMs,
        totalTimeoutMs: timeoutMs,
        maxBytes,
        allowBinary,
        rejectOnMaxBytes,
        signal,
        transport,
      });

      const {
        status,
        headers: headersObj,
        byteLength,
        truncated,
        text,
        buffer,
        isBinary,
      } = hopRes;

      // Only treat genuine HTTP redirect statuses (301/302/303/307/308) as redirects;
      // 304 Not Modified succeeds cleanly even when maxRedirects === 0!
      const isRedirectStatus = REDIRECT_STATUSES.has(status);

      if (isRedirectStatus) {
        if (maxRedirects === 0) {
          return {
            ok: false,
            status,
            finalUrl: currentUrl,
            redirected: false,
            redirectChain,
            contentType: headersObj["content-type"] || null,
            headers: headersObj,
            byteLength: 0,
            truncated: false,
            text: "",
            isBinary: false,
            wafSignals: [],
            latencyMs: performance.now() - t0,
            ssrfBlocked: false,
            errorCode: "REDIRECT_BLOCKED",
            error: `Redirects are disabled for this request (rejected HTTP ${status})`,
          };
        }

        if (headersObj.location) {
          if (hop >= maxRedirects) {
            return {
              ok: false,
              status,
              finalUrl: currentUrl,
              redirected: redirectChain.length > 0,
              redirectChain,
              contentType: headersObj["content-type"] || null,
              headers: headersObj,
              byteLength: 0,
              truncated: false,
              text: "",
              isBinary: false,
              wafSignals: [],
              latencyMs: performance.now() - t0,
              ssrfBlocked: false,
              errorCode: "TOO_MANY_REDIRECTS",
              error: `Exceeded maximum redirect hops (${maxRedirects})`,
            };
          }

          const nextUrlObj = new URL(headersObj.location, currentUrl);
          if (nextUrlObj.origin !== validated.parsedUrl.origin) {
            activeHeaders = stripSensitiveHeaders(activeHeaders);
          }
          redirectChain.push(currentUrl);
          currentUrl = nextUrlObj.href;
          continue;
        }
      }

      const contentType = headersObj["content-type"] || null;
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
      };
    }

    return {
      ok: false,
      status: 0,
      finalUrl: currentUrl,
      redirected: redirectChain.length > 0,
      redirectChain,
      contentType: null,
      headers: {},
      byteLength: 0,
      truncated: false,
      text: "",
      isBinary: false,
      wafSignals: [],
      latencyMs: performance.now() - t0,
      ssrfBlocked: false,
      errorCode: "TOO_MANY_REDIRECTS",
      error: `Exceeded maximum redirect hops (${maxRedirects})`,
    };
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return {
        ok: false,
        status: 413,
        finalUrl: currentUrl,
        redirected: redirectChain.length > 0,
        redirectChain,
        contentType: err.headers["content-type"] || null,
        headers: err.headers,
        byteLength: err.byteLength,
        truncated: true,
        text: "",
        isBinary: allowBinary,
        wafSignals: [],
        latencyMs: performance.now() - t0,
        ssrfBlocked: false,
        errorCode: "MEDIA_TOO_LARGE",
        error: err.message,
      };
    }

    const isSsrf = err instanceof SsrfBlockedError;
    const isTimeout =
      err instanceof RequestTimeoutError ||
      (err instanceof Error && err.name === "TimeoutError");
    const isAbort =
      err instanceof RequestAbortedError ||
      (err instanceof Error && err.name === "AbortError") ||
      Boolean(signal?.aborted);

    const errorCode: SafeFetchErrorCode = isSsrf
      ? "SSRF_BLOCKED"
      : isTimeout
        ? "TIMEOUT"
        : isAbort
          ? "ABORTED"
          : "NETWORK_ERROR";

    return {
      ok: false,
      status: 0,
      finalUrl: currentUrl,
      redirected: redirectChain.length > 0,
      redirectChain,
      contentType: null,
      headers: {},
      byteLength: 0,
      truncated: false,
      text: "",
      isBinary: false,
      wafSignals: [],
      latencyMs: performance.now() - t0,
      ssrfBlocked: isSsrf,
      errorCode,
      error: isTimeout
        ? `Timeout after ${timeoutMs}ms`
        : isAbort
          ? "Request aborted"
          : err instanceof Error
            ? err.message
            : String(err),
    };
  }
}

/**
 * Creates a `SafeFetchPort` bound to optional default `SafeFetchOptions`
 * (always using socket-level DNS-pinned transport).
 */
export function createSafeFetch(
  defaults: Partial<SafeFetchOptions> = {},
): SafeFetchPort {
  return (url, options) =>
    safeFetch(url, {
      ...defaults,
      ...options,
      headers: {
        ...(defaults.headers ?? {}),
        ...(options?.headers ?? {}),
      },
    });
}
