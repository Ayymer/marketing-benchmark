"use client";

import * as React from "react";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Image as ImageIcon,
  Play,
  Users,
} from "lucide-react";
import {
  formatCompactNumber,
  formatShortCalendarDate,
  type CreativeVariantCluster,
} from "@/lib/workspace/campaign-insights";
import { SafeExternalLink } from "./shared";

function ClusterThumb({
  imageUrl,
  isVideo,
  displayFormat,
}: {
  imageUrl: string | null;
  isVideo: boolean;
  displayFormat: string | null;
}) {
  const [failed, setFailed] = React.useState(false);

  return (
    <div className="relative h-16 w-20 shrink-0 overflow-hidden rounded-lg border border-border bg-muted/40 flex items-center justify-center">
      {imageUrl && !failed ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={imageUrl}
          alt="Creative preview"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
          className="h-full w-full object-cover"
        />
      ) : (
        <div className="flex flex-col items-center justify-center gap-0.5 text-muted-foreground/70">
          {isVideo ? <Play className="size-4" /> : <ImageIcon className="size-4" />}
          <span className="text-[9px] uppercase font-medium">
            {displayFormat || "Ad"}
          </span>
        </div>
      )}
      {isVideo && imageUrl && !failed && (
        <span className="absolute inset-0 flex items-center justify-center bg-black/25">
          <Play className="size-4 text-white fill-white" />
        </span>
      )}
      {displayFormat && (
        <span className="absolute bottom-1 left-1 rounded bg-black/70 px-1 py-0.2 text-[9px] font-semibold text-white uppercase">
          {displayFormat}
        </span>
      )}
    </div>
  );
}

export function CampaignVariantsDrawer({
  clusters,
  devMode,
}: {
  clusters: CreativeVariantCluster[];
  devMode: boolean;
}) {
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
    <div className="space-y-2.5 pt-3 border-t border-border/70">
      <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        <span>Deduplicated Creative Clusters ({clusters.length})</span>
        <span className="font-normal normal-case">
          Collapsed by Meta collation ID or identical copy + CTA
        </span>
      </div>

      <div className="space-y-2">
        {clusters.map((cluster) => {
          const rep = cluster.representative;
          const previewUrl = cluster.imageUrls[0] || cluster.videoPreviewUrl || null;
          const isVideo =
            (!cluster.imageUrls[0] && Boolean(cluster.videoPreviewUrl)) ||
            cluster.displayFormat?.toUpperCase() === "VIDEO";
          const isOpen = Boolean(expandedClusterKeys[cluster.clusterKey]);
          const startFmt = formatShortCalendarDate(cluster.earliestStartDate);
          const endFmt = formatShortCalendarDate(cluster.latestStartDate);

          return (
            <div
              key={cluster.clusterKey}
              className="rounded-xl border border-border/80 bg-card/70 p-3 space-y-2"
            >
              <div className="flex items-start gap-3">
                <ClusterThumb
                  imageUrl={previewUrl}
                  isVideo={isVideo}
                  displayFormat={cluster.displayFormat}
                />

                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="text-xs font-semibold text-foreground truncate">
                        {rep.headline || "Meta Ad Creative"}
                      </span>
                      <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.2 text-[10px] font-semibold text-indigo-800 shrink-0">
                        ×{cluster.variantCount}{" "}
                        {cluster.variantCount === 1 ? "variant" : "variants"}
                      </span>
                      {cluster.bestImpressionRank !== null && (
                        <span className="rounded-full border border-emerald-200 bg-emerald-50 px-1.5 py-0.2 text-[10px] font-semibold text-emerald-800 shrink-0">
                          #{cluster.bestImpressionRank} imp.
                        </span>
                      )}
                    </div>

                    {startFmt && (
                      <span className="text-[10px] text-muted-foreground shrink-0">
                        {startFmt}
                        {endFmt && endFmt !== startFmt ? ` – ${endFmt}` : ""}
                      </span>
                    )}
                  </div>

                  {rep.body && (
                    <p className="text-[11px] text-muted-foreground leading-relaxed line-clamp-2">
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
                        <span className="rounded bg-indigo-50 border border-indigo-200 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                          {rep.ctaText}
                        </span>
                      )}
                      {cluster.euTotalReach !== null && (
                        <span className="inline-flex items-center gap-1 rounded bg-sky-50 border border-sky-200 px-1.5 py-0.5 text-[10px] font-medium text-sky-900">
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
                        className="inline-flex items-center gap-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground cursor-pointer"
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
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <span className="text-muted-foreground tabular-nums">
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
                          <span className="text-[10px] text-emerald-700 font-medium">
                            #{v.impressionRank}
                          </span>
                        )}
                        {v.euTotalReach != null && (
                          <span className="text-[10px] text-sky-800 font-medium">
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
