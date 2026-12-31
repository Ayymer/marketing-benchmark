import {
  type AnalyzedCampaign,
  type CampaignChannel,
  type CampaignIntent,
  type CampaignRecord,
  formatCompactNumber,
  formatEuroRange,
  formatShortCalendarDate,
  formatUrlForDisplay,
  type OfferRecord,
  sanitizeHttpUrl,
} from "@perca/core/shared";
import {
  ChevronDown,
  ChevronUp,
  Clock,
  ExternalLink,
  Flame,
  Image as ImageIcon,
  Link2,
  Lock,
  Pencil,
  Play,
  RefreshCw,
  Sparkles,
  Tag,
  Trash2,
  Users,
  X,
} from "lucide-react";
import * as React from "react";
import {
  createBrowserApiFetch,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import {
  NotraButton,
  NotraSpinner,
  NotraStatusBadge,
} from "../../notra/primitives";
import { CampaignVariantsDrawer } from "./campaign-variants-drawer";
import { SafeExternalLink } from "./shared";

const INTENT_BADGE_STYLES: Record<CampaignIntent, string> = {
  "App Acquisition": "border-violet-200 bg-violet-50 text-violet-900",
  "Promo / Offer": "border-emerald-200 bg-emerald-50 text-emerald-900",
  "Product Education": "border-sky-200 bg-sky-50 text-sky-900",
  "Brand Awareness": "border-slate-200 bg-slate-100 text-slate-700",
};

const CHANNEL_LABELS: Record<CampaignChannel, string> = {
  meta: "Meta",
  google_youtube: "Google / YouTube",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
  tv_cinema: "TV / Cinema",
  ooh_print: "OOH / Print",
  sponsoring: "Sponsoring",
  events: "Events",
  partnerships: "Partnerships",
  press: "Press",
};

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

function buildEffectivePreviewMedia(
  analyzed: AnalyzedCampaign,
): AnalyzedCampaign["previewMedia"] {
  const out: AnalyzedCampaign["previewMedia"] = [];
  const seen = new Set<string>();

  // P0.11: Prefer decodable image stills or thumbnails ONLY (never feed cachedVideoUrl
  // into an <img> element). Keep isVideo flag accurate when a video stream exists.
  for (const cluster of analyzed.clusters) {
    if (out.length >= 3) break;
    const rep = cluster.representative;
    const cachedImg = rep.cachedImageUrls?.[0]?.trim() || null;
    const cachedThumb = rep.cachedThumbnailUrl?.trim() || null;
    const externalImg = cluster.imageUrls[0]?.trim() || null;
    const externalVideoThumb = cluster.videoPreviewUrl?.trim() || null;

    const candidate =
      cachedImg || cachedThumb || externalImg || externalVideoThumb || null;

    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      const isVideo =
        Boolean(rep.cachedVideoUrl) ||
        (!cachedImg &&
          !externalImg &&
          Boolean(cachedThumb || externalVideoThumb)) ||
        cluster.displayFormat?.toUpperCase() === "VIDEO";
      out.push({
        url: candidate,
        displayFormat: cluster.displayFormat,
        isVideo,
      });
    }
  }

  if (out.length > 0) return out;
  return analyzed.previewMedia;
}

function CreativePreviewStrip({
  media,
  rawAdCount,
  uniqueCreativeCount,
  topImpressionRank,
  effectiveWorkspaceId,
  scopeKey,
}: {
  media: AnalyzedCampaign["previewMedia"];
  rawAdCount: number;
  uniqueCreativeCount: number;
  topImpressionRank: number | null;
  effectiveWorkspaceId: string | null;
  scopeKey: string;
}) {
  const [failedUrls, setFailedUrls] = React.useState<Record<string, boolean>>(
    {},
  );
  const [scopedObjectUrls, setScopedObjectUrls] = React.useState<
    Record<string, string>
  >({});
  const objectUrlsRef = React.useRef<Record<string, string>>({});

  const mediaSignature = media.map((m) => m.url).join("|");

  // Fetch workspace-scoped binary blobs for canonical /api/media/:id & /api/captures/:id/file
  // with cache: "no-store", redirect: "error", and strict image MIME validation.
  // biome-ignore lint/correctness/useExhaustiveDependencies: mediaSignature tracks media URL list
  React.useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;

    const needed = new Map<string, { rawUrl: string; canonicalUrl: string }>();
    for (const item of media) {
      const classified = classifyPreviewUrl(item.url);
      if (classified.kind === "scoped") {
        needed.set(`${scopeKey}::${item.url}`, {
          rawUrl: item.url,
          canonicalUrl: classified.canonicalUrl,
        });
      }
    }

    const nextMap: Record<string, string> = {};
    let changed = false;
    for (const [key, blobUrl] of Object.entries(objectUrlsRef.current)) {
      if (needed.has(key)) {
        nextMap[key] = blobUrl;
      } else {
        URL.revokeObjectURL(blobUrl);
        changed = true;
      }
    }
    if (changed) {
      objectUrlsRef.current = nextMap;
      setScopedObjectUrls({ ...nextMap });
    }

    const wrappedFetch = createBrowserApiFetch(
      getActiveWorkspaceId,
      undefined,
      {
        hasWorkspaceOverride: true,
        workspaceOverride: effectiveWorkspaceId,
      },
    );

    for (const [key, { rawUrl, canonicalUrl }] of needed.entries()) {
      if (objectUrlsRef.current[key]) continue;
      void wrappedFetch(canonicalUrl, {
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
          const objectUrl = URL.createObjectURL(blob);
          const previous = objectUrlsRef.current[key];
          if (previous) {
            URL.revokeObjectURL(previous);
          }
          objectUrlsRef.current = {
            ...objectUrlsRef.current,
            [key]: objectUrl,
          };
          setScopedObjectUrls({ ...objectUrlsRef.current });
        })
        .catch(() => {
          if (!cancelled && !controller.signal.aborted) {
            setFailedUrls((prev) => ({ ...prev, [rawUrl]: true }));
          }
        });
    }

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [mediaSignature, scopeKey, effectiveWorkspaceId]);

  React.useEffect(() => {
    return () => {
      for (const blobUrl of Object.values(objectUrlsRef.current)) {
        URL.revokeObjectURL(blobUrl);
      }
      objectUrlsRef.current = {};
    };
  }, []);

  function resolveSrc(url: string): string | null {
    const classified = classifyPreviewUrl(url);
    if (classified.kind === "scoped") {
      return scopedObjectUrls[`${scopeKey}::${url}`] ?? null;
    }
    if (classified.kind === "external") {
      return classified.safeUrl;
    }
    return null;
  }

  const visibleMedia = media
    .filter((m) => !failedUrls[m.url])
    .map((m) => ({ ...m, resolvedSrc: resolveSrc(m.url) }))
    .filter((m): m is typeof m & { resolvedSrc: string } =>
      Boolean(m.resolvedSrc),
    );
  const primary = visibleMedia[0] || null;
  const secondary = visibleMedia.slice(1, 3);

  return (
    <div className="space-y-2">
      <div className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden rounded-xl border border-border bg-gradient-to-br from-muted/60 via-muted/30 to-indigo-50/40">
        {primary ? (
          <>
            <img
              src={primary.resolvedSrc}
              alt="Campaign creative preview"
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() =>
                setFailedUrls((prev) => ({ ...prev, [primary.url]: true }))
              }
              className="h-full w-full object-cover"
            />
            {primary.isVideo && (
              <span className="absolute inset-0 flex items-center justify-center bg-black/25">
                <span className="flex size-8 items-center justify-center rounded-full bg-black/65 text-white">
                  <Play className="ml-0.5 size-4 fill-white" />
                </span>
              </span>
            )}
            {primary.displayFormat && (
              <span className="absolute top-1.5 left-1.5 rounded-md bg-black/75 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-white">
                {primary.displayFormat}
              </span>
            )}
          </>
        ) : (
          <div className="flex flex-col items-center justify-center gap-1 px-3 text-center text-muted-foreground/75">
            <ImageIcon className="size-5" />
            <span className="text-[10px] font-medium">
              {rawAdCount > 0
                ? "Creative preview unavailable"
                : "Manual folder"}
            </span>
          </div>
        )}

        {topImpressionRank !== null && (
          <span className="absolute top-1.5 right-1.5 rounded-md bg-emerald-600/90 px-1.5 py-0.5 text-[9px] font-semibold text-white">
            #{topImpressionRank} imp.
          </span>
        )}
      </div>

      {secondary.length > 0 && (
        <div className="grid grid-cols-2 gap-1.5">
          {secondary.map((item) => (
            <div
              key={item.url}
              className="relative h-10 overflow-hidden rounded-md border border-border bg-muted/40"
            >
              <img
                src={item.resolvedSrc}
                alt="Additional variant preview"
                loading="lazy"
                referrerPolicy="no-referrer"
                onError={() =>
                  setFailedUrls((prev) => ({ ...prev, [item.url]: true }))
                }
                className="h-full w-full object-cover"
              />
              {item.isVideo && (
                <span className="absolute inset-0 flex items-center justify-center bg-black/25">
                  <Play className="size-3 fill-white text-white" />
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1">
        <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-800">
          ×{rawAdCount} {rawAdCount === 1 ? "variant" : "variants"}
        </span>
        {uniqueCreativeCount > 0 && uniqueCreativeCount !== rawAdCount && (
          <span className="text-[10px] text-muted-foreground">
            ({uniqueCreativeCount} unique)
          </span>
        )}
      </div>
    </div>
  );
}

export interface CampaignCardProps {
  analyzed: AnalyzedCampaign;
  brandOffers: OfferRecord[];
  workspaceId?: string | null;
  canWrite?: boolean;
  isOwner?: boolean;
  isHighlighted: boolean;
  enriching: boolean;
  devMode: boolean;
  onEdit: (campaign: CampaignRecord) => void;
  onDelete: (campaignId: string) => void;
  onToggleOfferLink: (
    campaign: CampaignRecord,
    offerId: string,
    currentlyLinked: boolean,
  ) => void;
  onJumpToOffer?: (offerId: string) => void;
  onPullEuReach: (campaignId: string) => void;
}

export function CampaignCard({
  analyzed,
  brandOffers,
  workspaceId,
  canWrite = false,
  isOwner = false,
  isHighlighted,
  enriching,
  devMode,
  onEdit,
  onDelete,
  onToggleOfferLink,
  onJumpToOffer,
  onPullEuReach,
}: CampaignCardProps) {
  const effectiveWorkspaceId =
    workspaceId !== undefined ? workspaceId : getActiveWorkspaceId();

  const {
    campaign,
    clusters,
    rawAdCount,
    uniqueCreativeCount,
    platforms,
    intent,
    intentReason,
    aggressiveness,
    longevity,
    euTotalReach,
    euTargetSummary,
    euDemographics,
    investmentEstimate,
    hasAnyAdArchiveId,
  } = analyzed;

  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const effectiveMedia = React.useMemo(
    () => buildEffectivePreviewMedia(analyzed),
    [analyzed],
  );

  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${campaign.projectId}::${campaign.brandId}::${campaign.id}`;

  const unlinkedOffers = brandOffers.filter(
    (o) => !campaign.linkedOffers.some((lo) => lo.id === o.id),
  );

  const startLabel = formatShortCalendarDate(longevity.earliestStartDate);
  const endLabel =
    campaign.status === "ended" && campaign.endDate
      ? formatShortCalendarDate(campaign.endDate)
      : campaign.status === "active"
        ? "Active"
        : campaign.status;

  const displayHook =
    campaign.keyMessage ||
    clusters[0]?.representative.body ||
    clusters[0]?.representative.headline ||
    "";

  const aggTone =
    aggressiveness.level === "High"
      ? "border-rose-200 bg-rose-50 text-rose-900"
      : aggressiveness.level === "Medium"
        ? "border-amber-200 bg-amber-50 text-amber-900"
        : "border-slate-200 bg-slate-50 text-slate-700";

  const longevityTone =
    longevity.tier === "proven_winner"
      ? "border-emerald-200 bg-emerald-50 text-emerald-900"
      : longevity.tier === "scaling"
        ? "border-indigo-200 bg-indigo-50 text-indigo-900"
        : longevity.tier === "fresh_test"
          ? "border-sky-200 bg-sky-50 text-sky-900"
          : "border-border bg-muted/40 text-muted-foreground";

  const aggTooltip = `Aggressiveness score ${aggressiveness.score}/${aggressiveness.maxScore}: Volume (${aggressiveness.signals.variantCount} variants, +${aggressiveness.signals.variantScore}), Velocity (${aggressiveness.signals.recentLaunchCount14d} launched <14d, +${aggressiveness.signals.velocityScore}), Channels (${aggressiveness.signals.platformCount} platforms, +${aggressiveness.signals.channelScore}), DR/Promo intensity (+${aggressiveness.signals.directResponseScore}).`;

  const euBarParts: string[] = [];
  if (euTargetSummary?.locations && euTargetSummary.locations.length > 0) {
    euBarParts.push(euTargetSummary.locations.slice(0, 3).join(", "));
  }
  if (euTargetSummary?.ageMin != null || euTargetSummary?.ageMax != null) {
    euBarParts.push(
      `${euTargetSummary?.ageMin ?? 18}–${euTargetSummary?.ageMax ?? 65}`,
    );
  }
  if (euDemographics?.summary) {
    euBarParts.push(euDemographics.summary);
  } else if (euTargetSummary?.gender) {
    euBarParts.push(euTargetSummary.gender);
  }
  if (euTotalReach !== null) {
    euBarParts.push(`${formatCompactNumber(euTotalReach)} EU reach`);
  }

  const channelLabel =
    CHANNEL_LABELS[campaign.channel] ?? campaign.channel.replace(/_/g, " ");

  return (
    <div
      id={`campaign-folder-${campaign.id}`}
      data-highlighted={isHighlighted ? "true" : undefined}
      className={`space-y-3 rounded-xl border p-4 shadow-2xs transition-colors ${
        isHighlighted
          ? "border-indigo-400 bg-indigo-50/30 ring-2 ring-indigo-200"
          : "border-border bg-card"
      }`}
    >
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[164px_minmax(0,1fr)_236px]">
        {/* LEFT: Thumbnail Strip + Variant Pill */}
        <CreativePreviewStrip
          media={effectiveMedia}
          rawAdCount={rawAdCount}
          uniqueCreativeCount={uniqueCreativeCount}
          topImpressionRank={longevity.topImpressionRank}
          effectiveWorkspaceId={effectiveWorkspaceId}
          scopeKey={scopeKey}
        />

        {/* MIDDLE: Campaign Identity, Multi-Channel Badge, Intent, Hook, Offers & Real EU Targeting */}
        <div className="min-w-0 space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="text-sm font-semibold text-foreground">
              {campaign.name}
            </h4>
            <NotraStatusBadge
              status={
                campaign.status === "active"
                  ? "ok"
                  : campaign.status === "draft"
                    ? "partial"
                    : "unavailable"
              }
              label={campaign.status}
            />
            <span className="rounded-full border border-indigo-200 bg-indigo-50/80 px-2 py-0.5 text-[10px] font-semibold text-indigo-900">
              {channelLabel}
            </span>
            <span
              title={intentReason}
              className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${INTENT_BADGE_STYLES[intent]}`}
            >
              {intent}
            </span>
            {campaign.lockedFields.length > 0 && (
              <span
                title={`Protected human-locked fields: ${campaign.lockedFields.join(", ")}`}
                className="inline-flex items-center gap-0.5 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800"
              >
                <Lock className="size-2.5" />
                {campaign.lockedFields.length} locked
              </span>
            )}
          </div>

          {/* Active date range + CTA + Platforms + Landing URL */}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
            {startLabel && (
              <span className="inline-flex items-center gap-1 font-medium text-foreground/80">
                <Clock className="size-3 text-muted-foreground" />
                {startLabel} – {endLabel}
                {longevity.daysLive !== null ? ` · ${longevity.daysLive}d` : ""}
              </span>
            )}
            {campaign.ctaText && (
              <span className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.2 text-[10px] font-medium text-indigo-800">
                {campaign.ctaText}
              </span>
            )}
            {platforms.map((p) => (
              <span
                key={p}
                className="rounded bg-muted px-1.5 py-0.2 text-[10px] capitalize text-muted-foreground"
              >
                {p.replace(/_/g, " ")}
              </span>
            ))}
            {campaign.landingUrl && (
              <SafeExternalLink
                href={campaign.landingUrl}
                className="inline-flex max-w-[260px] items-center gap-1 truncate text-[11px] text-indigo-700 hover:underline"
              >
                {formatUrlForDisplay(campaign.landingUrl)}
                <ExternalLink className="size-2.5 shrink-0" />
              </SafeExternalLink>
            )}
          </div>

          {/* Verbatim key hook */}
          {displayHook && (
            <p className="line-clamp-3 rounded-lg bg-muted/35 px-3 py-2 text-xs leading-relaxed text-foreground/90">
              {displayHook}
            </p>
          )}

          {/* Real EU DSA Targeting Bar */}
          {euBarParts.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-sky-200/80 bg-sky-50/60 px-2.5 py-1.5 text-[11px] text-sky-950">
              <Users className="size-3.5 shrink-0 text-sky-700" />
              <span className="font-medium">{euBarParts.join(" · ")}</span>
              {euTargetSummary?.payer && (
                <span className="text-[10px] text-sky-800/80">
                  (Payer: {euTargetSummary.payer})
                </span>
              )}
            </div>
          )}

          {/* Linked Offers */}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
              <Link2 className="size-3" /> Offers:
            </span>
            {campaign.linkedOffers.length === 0 ? (
              <span className="text-[11px] text-muted-foreground">None</span>
            ) : (
              campaign.linkedOffers.map((lo) => (
                <span
                  key={lo.id}
                  className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-900"
                >
                  <button
                    type="button"
                    onClick={() => onJumpToOffer?.(lo.id)}
                    className="inline-flex cursor-pointer items-center gap-1 hover:underline"
                  >
                    <Tag className="size-2.5" />
                    {lo.title}
                  </button>
                  {canWrite && (
                    <button
                      type="button"
                      aria-label={`Unlink offer ${lo.title}`}
                      title="Unlink offer"
                      onClick={() => onToggleOfferLink(campaign, lo.id, true)}
                      className="ml-0.5 cursor-pointer text-emerald-700 hover:text-rose-700"
                    >
                      <X className="size-2.5" />
                    </button>
                  )}
                </span>
              ))
            )}

            {canWrite && unlinkedOffers.length > 0 && (
              <select
                aria-label={`Link offer to ${campaign.name}`}
                defaultValue=""
                onChange={(e) => {
                  if (e.target.value) {
                    onToggleOfferLink(campaign, e.target.value, false);
                    e.target.value = "";
                  }
                }}
                className="rounded-md border border-input bg-background px-2 py-0.5 text-[11px] text-muted-foreground"
              >
                <option value="">+ Link offer...</option>
                {unlinkedOffers.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.title}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        {/* RIGHT: Insight Pills (Aggressiveness, Longevity, Honest EU Spend Estimate) */}
        <div className="flex flex-col justify-between gap-2.5 border-t border-border/70 pt-3 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-4">
          <div className="space-y-2">
            {/* Aggressiveness Pill */}
            <div
              title={aggTooltip}
              className={`space-y-1 rounded-lg border px-2.5 py-2 ${aggTone}`}
            >
              <div className="flex items-center justify-between gap-1 text-[11px] font-semibold">
                <span className="inline-flex items-center gap-1">
                  <Flame className="size-3" />
                  {aggressiveness.level} Push
                </span>
                <span className="text-[10px] font-normal tabular-nums opacity-80">
                  {aggressiveness.score}/{aggressiveness.maxScore}
                </span>
              </div>
              {aggressiveness.reasons.length > 0 && (
                <p className="text-[10px] leading-snug opacity-90">
                  {aggressiveness.reasons.join(" · ")}
                </p>
              )}
            </div>

            {/* Performance / Longevity Pill */}
            <div
              className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${longevityTone}`}
            >
              <span>{longevity.label}</span>
              {longevity.daysLive !== null && (
                <span className="text-[10px] tabular-nums opacity-80">
                  {longevity.daysLive}d
                </span>
              )}
            </div>

            {/* Honest EU-Reach Spend Estimate OR Owner-Only Pull */}
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/25 px-2.5 py-2">
              {investmentEstimate ? (
                <>
                  <div className="flex items-baseline justify-between gap-1">
                    <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                      Est. Spend
                    </span>
                    <span className="text-xs font-semibold tabular-nums text-foreground">
                      {formatEuroRange(investmentEstimate)}
                    </span>
                  </div>
                  <p className="text-[10px] leading-snug text-muted-foreground">
                    {investmentEstimate.disclaimer}
                  </p>
                  {isOwner && hasAnyAdArchiveId && (
                    <NotraButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={enriching}
                      onClick={() => onPullEuReach(campaign.id)}
                      className="h-6 w-full text-[10px]"
                    >
                      {enriching ? (
                        <NotraSpinner className="size-3" />
                      ) : (
                        <RefreshCw className="size-2.5" />
                      )}
                      Refresh EU Reach
                    </NotraButton>
                  )}
                </>
              ) : (
                <>
                  <div className="text-[11px] font-medium text-muted-foreground">
                    EU reach not pulled yet
                  </div>
                  {isOwner && hasAnyAdArchiveId ? (
                    <NotraButton
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={enriching}
                      onClick={() => onPullEuReach(campaign.id)}
                      className="w-full"
                    >
                      {enriching ? (
                        <NotraSpinner className="size-3" />
                      ) : (
                        <Sparkles className="size-3 text-indigo-600" />
                      )}
                      Pull EU Reach &amp; Spend
                    </NotraButton>
                  ) : (
                    <p className="text-[10px] text-muted-foreground">
                      {hasAnyAdArchiveId
                        ? "Workspace owner required to enrich EU DSA reach."
                        : "Import & group Meta ads to enable EU DSA reach lookup."}
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Card Footer: Variants Drawer Toggle + Edit/Delete */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
        <button
          type="button"
          onClick={() => setDrawerOpen((v) => !v)}
          className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-indigo-700 hover:text-indigo-900"
        >
          {drawerOpen ? (
            <ChevronUp className="size-3.5" />
          ) : (
            <ChevronDown className="size-3.5" />
          )}
          {drawerOpen ? "Hide" : "Show"} Variants &amp; Creatives (
          {uniqueCreativeCount} unique / {rawAdCount} ads)
        </button>

        {canWrite && (
          <div className="flex items-center gap-1">
            <NotraButton
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onEdit(campaign)}
            >
              <Pencil className="size-3" />
              Edit
            </NotraButton>
            <NotraButton
              type="button"
              size="sm"
              variant="ghost"
              aria-label={`Delete campaign ${campaign.name}`}
              onClick={() => onDelete(campaign.id)}
            >
              <Trash2 className="size-3 text-rose-600" />
            </NotraButton>
          </div>
        )}
      </div>

      {drawerOpen && (
        <CampaignVariantsDrawer
          clusters={clusters}
          devMode={devMode}
          workspaceId={effectiveWorkspaceId}
        />
      )}
    </div>
  );
}
