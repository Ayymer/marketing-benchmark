import {
  type CreativeVariantCluster,
  formatCompactNumber,
  formatShortCalendarDate,
  sanitizeHttpUrl,
} from "@perca/core/shared";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Image as ImageIcon,
  Play,
  Users,
} from "lucide-react";
import * as React from "react";
import {
  createBrowserApiFetch,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import { SafeExternalLink } from "./shared";

const SAFE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

type PreviewUrlClassification =
  | { kind: "scoped"; canonicalUrl: string }
  | { kind: "external"; safeUrl: string }
  | { kind: "blocked" };

function classifyPreviewUrl(
  rawUrl: string | null | undefined,
): PreviewUrlClassification {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || trimmed.includes("\\") || trimmed.includes("..")) {
    return { kind: "blocked" };
  }

  const validateApiPath = (pathOnly: string): string | null => {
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
  };

  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) return { kind: "blocked" };
    const pathOnly = trimmed.split(/[?#]/)[0] ?? "";
    const canonical = validateApiPath(pathOnly);
    return canonical
      ? { kind: "scoped", canonicalUrl: canonical }
      : { kind: "blocked" };
  }

  // Absolute HTTP(S) URL: route same-origin inputs through canonical scoped check (P1-Sec.1)
  const safeExternal = sanitizeHttpUrl(trimmed);
  if (!safeExternal) return { kind: "blocked" };
  try {
    const parsed = new URL(safeExternal);
    const appOrigin =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : null;
    if (appOrigin && parsed.origin === appOrigin) {
      const canonical = validateApiPath(parsed.pathname);
      return canonical
        ? { kind: "scoped", canonicalUrl: canonical }
        : { kind: "blocked" };
    }
    return { kind: "external", safeUrl: safeExternal };
  } catch {
    return { kind: "blocked" };
  }
}

function ClusterThumb({
  imageUrl,
  isVideo,
  displayFormat,
  workspaceId,
}: {
  imageUrl: string | null;
  isVideo: boolean;
  displayFormat: string | null;
  workspaceId?: string | null;
}) {
  const effectiveWorkspaceId =
    workspaceId !== undefined ? workspaceId : getActiveWorkspaceId();

  const [failed, setFailed] = React.useState(false);
  const [blobUrl, setBlobUrl] = React.useState<string | null>(null);
  const blobUrlRef = React.useRef<string | null>(null);

  const classification = React.useMemo(
    () => classifyPreviewUrl(imageUrl),
    [imageUrl],
  );
  const canonicalScopedUrl =
    classification.kind === "scoped" ? classification.canonicalUrl : null;

  React.useEffect(() => {
    setFailed(false);
    if (!canonicalScopedUrl) {
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
      setBlobUrl(null);
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const wrappedFetch = createBrowserApiFetch(
      getActiveWorkspaceId,
      undefined,
      {
        hasWorkspaceOverride: true,
        workspaceOverride: effectiveWorkspaceId,
      },
    );

    void wrappedFetch(canonicalScopedUrl, {
      method: "GET",
      cache: "no-store",
      redirect: "error",
      signal: controller.signal,
    })
      .then((res) => {
        if (!res.ok || res.redirected || res.type === "opaqueredirect") {
          throw new Error(`HTTP ${res.status}`);
        }
        const mime = (res.headers.get("content-type") ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase();
        if (!mime || !SAFE_IMAGE_MIME_TYPES.has(mime)) {
          throw new Error(`Unsupported preview MIME type: ${mime || "none"}`);
        }
        return res.blob();
      })
      .then((blob) => {
        if (cancelled || controller.signal.aborted) return;
        const nextUrl = URL.createObjectURL(blob);
        if (blobUrlRef.current) {
          URL.revokeObjectURL(blobUrlRef.current);
        }
        blobUrlRef.current = nextUrl;
        setBlobUrl(nextUrl);
      })
      .catch(() => {
        if (!cancelled && !controller.signal.aborted) {
          setFailed(true);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (blobUrlRef.current) {
        URL.revokeObjectURL(blobUrlRef.current);
        blobUrlRef.current = null;
      }
      setBlobUrl(null);
    };
  }, [canonicalScopedUrl, effectiveWorkspaceId]);

  const resolvedSrc =
    classification.kind === "scoped"
      ? blobUrl
      : classification.kind === "external"
        ? classification.safeUrl
        : null;

  return (
    <div className="relative flex h-16 w-20 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/40">
      {resolvedSrc && !failed ? (
        <img
          src={resolvedSrc}
          alt="Creative preview"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="flex flex-col items-center justify-center gap-0.5 text-muted-foreground/70">
          {isVideo ? (
            <Play className="size-4" />
          ) : (
            <ImageIcon className="size-4" />
          )}
          <span className="text-[9px] font-medium uppercase">
            {displayFormat || "Ad"}
          </span>
        </div>
      )}
      {isVideo && resolvedSrc && !failed && (
        <span className="absolute inset-0 flex items-center justify-center bg-black/25">
          <Play className="size-4 fill-white text-white" />
        </span>
      )}
      {displayFormat && (
        <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1 py-0.2 text-[9px] font-semibold uppercase text-white">
          {displayFormat}
        </span>
      )}
    </div>
  );
}

export interface CampaignVariantsDrawerProps {
  clusters: CreativeVariantCluster[];
  devMode: boolean;
  workspaceId?: string | null;
}

export function CampaignVariantsDrawer({
  clusters,
  devMode,
  workspaceId,
}: CampaignVariantsDrawerProps) {
  const [expandedClusterKeys, setExpandedClusterKeys] = React.useState<
    Record<string, boolean>
  >({});

  function toggleCluster(key: string) {
    setExpandedClusterKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  if (clusters.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-border bg-muted/20 px-3 py-3 text-xs text-muted-foreground">
        No ad creatives linked to this campaign folder yet.
      </div>
    );
  }

  return (
    <div className="space-y-2.5 border-t border-border/70 pt-3">
      <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <span>Deduplicated Creative Clusters ({clusters.length})</span>
        <span className="font-normal normal-case">
          Collapsed by Meta collation ID or identical copy + CTA
        </span>
      </div>

      <div className="space-y-2">
        {clusters.map((cluster) => {
          const rep = cluster.representative;
          const previewUrl =
            rep.cachedImageUrls?.[0] ||
            rep.cachedThumbnailUrl ||
            cluster.imageUrls[0] ||
            cluster.videoPreviewUrl ||
            null;
          const isVideo =
            Boolean(rep.cachedVideoUrl) ||
            (!rep.cachedImageUrls?.[0] &&
              !cluster.imageUrls[0] &&
              Boolean(rep.cachedThumbnailUrl || cluster.videoPreviewUrl)) ||
            cluster.displayFormat?.toUpperCase() === "VIDEO";
          const isOpen = Boolean(expandedClusterKeys[cluster.clusterKey]);
          const startFmt = formatShortCalendarDate(cluster.earliestStartDate);
          const endFmt = formatShortCalendarDate(cluster.latestStartDate);

          return (
            <div
              key={cluster.clusterKey}
              className="space-y-2 rounded-xl border border-border/80 bg-card/70 p-3"
            >
              <div className="flex items-start gap-3">
                <ClusterThumb
                  imageUrl={previewUrl}
                  isVideo={isVideo}
                  displayFormat={cluster.displayFormat}
                  workspaceId={workspaceId}
                />

                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="truncate text-xs font-semibold text-foreground">
                        {rep.headline || "Meta Ad Creative"}
                      </span>
                      <span className="shrink-0 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.2 text-[10px] font-semibold text-indigo-800">
                        ×{cluster.variantCount}{" "}
                        {cluster.variantCount === 1 ? "variant" : "variants"}
                      </span>
                      {cluster.bestImpressionRank !== null && (
                        <span className="shrink-0 rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-0.2 text-[10px] font-semibold text-emerald-800">
                          #{cluster.bestImpressionRank} imp.
                        </span>
                      )}
                    </div>

                    {startFmt && (
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {startFmt}
                        {endFmt && endFmt !== startFmt ? ` – ${endFmt}` : ""}
                      </span>
                    )}
                  </div>

                  {rep.body && (
                    <p className="line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                      {rep.body}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                    <div className="flex flex-wrap items-center gap-1">
                      {cluster.platforms.map((p) => (
                        <span
                          key={p}
                          className="rounded bg-muted px-1.5 py-0.5 text-[10px] capitalize text-muted-foreground"
                        >
                          {p.replace(/_/g, " ")}
                        </span>
                      ))}
                      {rep.ctaText && (
                        <span className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                          {rep.ctaText}
                        </span>
                      )}
                      {cluster.euTotalReach !== null && (
                        <span className="inline-flex items-center gap-1 rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-900">
                          <Users className="size-2.5" />
                          {formatCompactNumber(cluster.euTotalReach)} EU reach
                          {cluster.euDemographics?.summary
                            ? ` · ${cluster.euDemographics.summary}`
                            : ""}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {rep.snapshotUrl && (
                        <SafeExternalLink
                          href={rep.snapshotUrl}
                          className="inline-flex items-center gap-0.5 text-[10px] font-medium text-indigo-700 hover:underline"
                        >
                          Meta Ad Library <ExternalLink className="size-2.5" />
                        </SafeExternalLink>
                      )}
                      <button
                        type="button"
                        onClick={() => toggleCluster(cluster.clusterKey)}
                        className="inline-flex cursor-pointer items-center gap-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground"
                      >
                        {isOpen ? (
                          <ChevronDown className="size-3" />
                        ) : (
                          <ChevronRight className="size-3" />
                        )}
                        {cluster.variants.length}{" "}
                        {cluster.variants.length === 1 ? "ad" : "ads"}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {isOpen && (
                <div className="mt-2 space-y-1 rounded-lg border border-border/60 bg-background/80 p-2">
                  {cluster.variants.map((v, idx) => (
                    <div
                      key={v.adArchiveId || idx}
                      className="flex flex-wrap items-center justify-between gap-2 rounded px-2 py-1.5 text-[11px] hover:bg-muted/40"
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="tabular-nums text-muted-foreground">
                          {v.startDate ? v.startDate.slice(0, 10) : "Date n/a"}
                        </span>
                        <div className="flex flex-wrap gap-1">
                          {(v.platforms || []).map((p) => (
                            <span
                              key={p}
                              className="rounded bg-muted px-1.5 py-0.2 text-[10px] capitalize text-muted-foreground"
                            >
                              {p.replace(/_/g, " ")}
                            </span>
                          ))}
                        </div>
                        {v.impressionRank && (
                          <span className="text-[10px] font-medium text-emerald-700">
                            #{v.impressionRank}
                          </span>
                        )}
                        {v.euTotalReach != null && (
                          <span className="text-[10px] font-medium text-sky-800">
                            {formatCompactNumber(v.euTotalReach)} reach
                          </span>
                        )}
                        {devMode && v.adArchiveId && (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            ID {v.adArchiveId}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        {v.landingUrl && (
                          <SafeExternalLink
                            href={v.landingUrl}
                            className="text-[10px] text-muted-foreground hover:text-foreground hover:underline"
                          >
                            Landing
                          </SafeExternalLink>
                        )}
                        {v.snapshotUrl && (
                          <SafeExternalLink
                            href={v.snapshotUrl}
                            className="inline-flex items-center gap-0.5 text-[10px] font-medium text-indigo-700 hover:underline"
                          >
                            View ad <ExternalLink className="size-2.5" />
                          </SafeExternalLink>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
