import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "./context.js";

/**
 * Pragmatic same-origin Content Security Policy for `@perca/web` (Vite React SPA)
 * allowing same-origin scripts/API/SSE/MCP, inline styles for Tailwind/Base UI,
 * and `blob:` / `data:` / `https:` previews for captures and cached media.
 */
export const DEFAULT_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob: https:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const DEFAULT_PERMISSIONS_POLICY =
  "camera=(), microphone=(), geolocation=()";

export const DEFAULT_HSTS_VALUE = "max-age=31536000; includeSubDomains";

const BASE_SECURITY_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ["X-Content-Type-Options", "nosniff"],
  ["X-Frame-Options", "DENY"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["Permissions-Policy", DEFAULT_PERMISSIONS_POLICY],
  ["Content-Security-Policy", DEFAULT_CONTENT_SECURITY_POLICY],
];

function isHttpsRequest(
  url: string,
  forwardedProto: string | undefined,
): boolean {
  if (forwardedProto) {
    const firstProto = forwardedProto.split(",")[0]?.trim().toLowerCase();
    if (firstProto === "https") {
      return true;
    }
    if (firstProto === "http") {
      return false;
    }
  }
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

function applyMissingHeaders(
  c: Context<AppEnv>,
  headersToApply: ReadonlyArray<readonly [string, string]>,
): void {
  const response = c.res;
  const missing = headersToApply.filter(
    ([name]) => !response.headers.has(name),
  );
  if (missing.length === 0) {
    return;
  }

  try {
    for (const [name, value] of missing) {
      response.headers.set(name, value);
    }
    // IMPORTANT: Do NOT reassign `c.res = response` after in-place mutation.
    // Hono's `c.res` setter accesses `res.body`, which on `@hono/node-server`'s
    // lightweight Response reconstructs a native Response from the original
    // `#init.headers` and silently drops all in-place header mutations!
  } catch {
    // Fallback for truly immutable Response objects (e.g. Response.redirect):
    // clone once to preserve body, status, and route-specific headers.
    const clonedHeaders = new Headers(response.headers);
    for (const [name, value] of missing) {
      clonedHeaders.set(name, value);
    }
    c.res = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: clonedHeaders,
    });
  }
}

/**
 * Global security headers middleware applied to every API, MCP, health, and
 * same-origin SPA response without clobbering route-specific headers (e.g.
 * SSE `X-Accel-Buffering: no`, media `Cache-Control`, or custom CSP overrides).
 */
export function createSecurityHeadersMiddleware(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    await next();
    if (!c.res) {
      return;
    }

    const headersToApply: Array<readonly [string, string]> = [
      ...BASE_SECURITY_HEADERS,
    ];
    if (isHttpsRequest(c.req.url, c.req.header("x-forwarded-proto"))) {
      headersToApply.push(["Strict-Transport-Security", DEFAULT_HSTS_VALUE]);
    }

    applyMissingHeaders(c, headersToApply);
  };
}
