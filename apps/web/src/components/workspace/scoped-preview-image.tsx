import { sanitizeHttpUrl } from "@perca/core/shared";
import * as React from "react";
import {
  createBrowserApiFetch,
  getActiveWorkspaceId,
} from "../../lib/api-client";

const SAFE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

export type PreviewUrlClassification =
  | { kind: "scoped"; canonicalUrl: string }
  | { kind: "external"; safeUrl: string }
  | { kind: "blocked" };

function validateCanonicalMediaOrCapturePath(pathOnly: string): string | null {
  const mediaMatch = /^\/api\/media\/([A-Za-z0-9_-]{1,128})$/.exec(pathOnly);
  if (mediaMatch?.[1]) {
    return `/api/media/${encodeURIComponent(mediaMatch[1])}`;
  }
  const captureMatch = /^\/api\/captures\/([A-Za-z0-9_-]{1,128})\/file$/.exec(
    pathOnly,
  );
  if (captureMatch?.[1]) {
    return `/api/captures/${encodeURIComponent(captureMatch[1])}/file?inline=1`;
  }
  return null;
}

/**
 * Classifies an image preview URL using the canonical same-origin media/capture
 * allowlist (`brand-tabs/campaign-card.tsx` parity):
 * - Relative `/api/media/:id` and `/api/captures/:id/file` -> `{ kind: "scoped", canonicalUrl }`
 * - Absolute HTTP(S) URLs matching `window.location.origin` -> strictly routed through
 *   the same canonical allowlist so arbitrary same-origin endpoints (e.g. `/api/settings/vault`)
 *   are rejected (`{ kind: "blocked" }`) and NEVER fetched!
 * - Cross-origin safe HTTP(S) URLs -> `{ kind: "external", safeUrl }` (unless `scopedOnly` is true),
 *   fetched strictly with `credentials: "omit"` and `redirect: "error"` so same-site redirects
 *   cannot trigger credentialed requests back to disallowed app endpoints.
 */
export function classifyScopedPreviewUrl(
  rawUrl: string | null | undefined,
  options: { scopedOnly?: boolean; appOrigin?: string | null } = {},
): PreviewUrlClassification {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || trimmed.includes("\\") || trimmed.includes("..")) {
    return { kind: "blocked" };
  }

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) return { kind: "blocked" };
    const pathOnly = trimmed.split(/[?#]/)[0] ?? "";
    const canonical = validateCanonicalMediaOrCapturePath(pathOnly);
    return canonical
      ? { kind: "scoped", canonicalUrl: canonical }
      : { kind: "blocked" };
  }

  const safeExternal = sanitizeHttpUrl(trimmed);
  if (!safeExternal) return { kind: "blocked" };

  try {
    const parsed = new URL(safeExternal);
    const appOrigin =
      options.appOrigin !== undefined
        ? options.appOrigin
        : typeof window !== "undefined" && window.location?.origin
          ? window.location.origin
          : null;

    if (appOrigin && parsed.origin === appOrigin) {
      const canonical = validateCanonicalMediaOrCapturePath(parsed.pathname);
      return canonical
        ? { kind: "scoped", canonicalUrl: canonical }
        : { kind: "blocked" };
    }
    if (options.scopedOnly) {
      return { kind: "blocked" };
    }
    return { kind: "external", safeUrl: safeExternal };
  } catch {
    return { kind: "blocked" };
  }
}

export interface ScopedPreviewImageProps {
  src: string | null | undefined;
  alt: string;
  workspaceId: string | null | undefined;
  scopeKey: string;
  className?: string;
  scopedOnly?: boolean;
  fallback?: React.ReactNode;
  fetch?: typeof globalThis.fetch;
}

/**
 * Renders an image preview with strict security guarantees:
 * - Same-origin `/api/media/:id` & `/api/captures/:id/file`: fetched via `createBrowserApiFetch`
 *   with `X-Workspace-Id`, `credentials: "include"`, `cache: "no-store"`, `redirect: "error"`.
 * - External cross-origin HTTP(S) URLs: fetched strictly via credential-free fetch
 *   (`credentials: "omit"`, `cache: "no-store"`, `redirect: "error"`) so an editor-controlled
 *   same-site sibling origin can NEVER redirect a preview back to `/api/settings/vault` or any
 *   other app endpoint with session cookies!
 * - Both paths validate strict raster image MIME types and render an isolated `blob:` URL
 *   that is always revoked on URL change, scope change, and unmount.
 */
export function ScopedPreviewImage({
  src,
  alt,
  workspaceId,
  scopeKey,
  className,
  scopedOnly = false,
  fallback = null,
  fetch: customFetch,
}: ScopedPreviewImageProps) {
  const classified = React.useMemo(
    () => classifyScopedPreviewUrl(src, { scopedOnly }),
    [src, scopedOnly],
  );

  const [blobState, setBlobState] = React.useState<{
    key: string;
    objectUrl: string | null;
    failed: boolean;
  }>({ key: "", objectUrl: null, failed: false });
  const objectUrlRef = React.useRef<string | null>(null);

  const fetchKey =
    classified.kind === "scoped"
      ? `scoped::${scopeKey}::${workspaceId ?? "__none__"}::${classified.canonicalUrl}`
      : classified.kind === "external"
        ? `external::${scopeKey}::${classified.safeUrl}`
        : "";

  React.useEffect(() => {
    // Always revoke any prior object URL on transition or unmount
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }

    if (classified.kind === "blocked") {
      setBlobState({ key: "", objectUrl: null, failed: false });
      return;
    }

    const controller = new AbortController();
    let disposed = false;
    setBlobState({ key: fetchKey, objectUrl: null, failed: false });

    const performFetch = async (): Promise<Response> => {
      if (classified.kind === "scoped") {
        const wrappedFetch = createBrowserApiFetch(
          getActiveWorkspaceId,
          customFetch,
          {
            hasWorkspaceOverride: true,
            workspaceOverride: workspaceId ?? null,
          },
        );
        return wrappedFetch(classified.canonicalUrl, {
          method: "GET",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal,
        });
      }

      // External cross-origin preview (P1-Sec.2): strictly credential-free and
      // redirect-rejected so sibling/external origins cannot bounce into app routes.
      const baseFetch =
        customFetch ??
        ((input: RequestInfo | URL, init?: RequestInit) =>
          globalThis.fetch(input, init));
      return baseFetch(classified.safeUrl, {
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        signal: controller.signal,
      });
    };

    void performFetch()
      .then(async (res) => {
        if (
          !res.ok ||
          res.redirected ||
          res.type === "opaqueredirect" ||
          res.type === "opaque" ||
          (res.status >= 300 && res.status < 400)
        ) {
          throw new Error(`HTTP ${res.status}`);
        }
        const mime = (res.headers.get("content-type") ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase();
        if (!mime || !SAFE_IMAGE_MIME_TYPES.has(mime)) {
          throw new Error(`Unsupported preview MIME type: ${mime || "none"}`);
        }
        const blob = await res.blob();
        if (disposed || controller.signal.aborted) {
          return;
        }
        const nextUrl = URL.createObjectURL(blob);
        if (disposed || controller.signal.aborted) {
          URL.revokeObjectURL(nextUrl);
          return;
        }
        objectUrlRef.current = nextUrl;
        setBlobState({ key: fetchKey, objectUrl: nextUrl, failed: false });
      })
      .catch(() => {
        if (disposed || controller.signal.aborted) return;
        setBlobState({ key: fetchKey, objectUrl: null, failed: true });
      });

    return () => {
      disposed = true;
      controller.abort();
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    };
  }, [classified, fetchKey, workspaceId, customFetch]);

  if (classified.kind === "blocked") {
    return <>{fallback}</>;
  }

  const resolvedUrl =
    blobState.key === fetchKey && !blobState.failed
      ? blobState.objectUrl
      : null;

  if (!resolvedUrl) {
    return <>{fallback}</>;
  }

  return (
    <img src={resolvedUrl} alt={alt} loading="lazy" className={className} />
  );
}
