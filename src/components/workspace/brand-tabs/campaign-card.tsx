"use client";

import * as React from "react";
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
import {
  NotraButton,
  NotraSpinner,
  NotraStatusBadge,
} from "@/components/notra/primitives";
import type { OfferRecord } from "@/lib/workspace/offers-service";
import type { CampaignRecord } from "@/lib/workspace/campaigns-service";
import {
  formatCompactNumber,
  formatEuroRange,
  formatShortCalendarDate,
  type AnalyzedCampaign,
  type CampaignIntent,
} from "@/lib/workspace/campaign-insights";
import { formatUrlForDisplay } from "@/lib/ui/labels";
import { SafeExternalLink } from "./shared";
import { CampaignVariantsDrawer } from "./campaign-variants-drawer";

const INTENT_BADGE_STYLES: Record<CampaignIntent, string> = {
  "App Acquisition": "border-violet-200 bg-violet-50 text-violet-900",
  "Promo / Offer": "border-emerald-200 bg-emerald-50 text-emerald-900",
  "Product Education": "border-sky-200 bg-sky-50 text-sky-900",
  "Brand Awareness": "border-slate-200 bg-slate-100 text-slate-700",
};

function CreativePreviewStrip({
  media,
  rawAdCount,
  uniqueCreativeCount,
  topImpressionRank,
}: {
  media: AnalyzedCampaign["previewMedia"];
  rawAdCount: number;
  uniqueCreativeCount: number;
  topImpressionRank: number | null;
}) {
  const [failedUrls, setFailedUrls] = React.useState<Record<string, boolean>>({});
  const visibleMedia = media.filter((m) => !failedUrls[m.url]);
  const primary = visibleMedia[0] || null;
  const secondary = visibleMedia.slice(1, 3);

  return (
    <div className="space-y-2">
      <div className="relative aspect-[4/3] w-full overflow-hidden rounded-xl border border-border bg-gradient-to-br from-muted/60 via-muted/30 to-indigo-50/40 flex items-center justify-center">
        {primary ? (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={primary.url}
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
                  <Play className="size-4 fill-white ml-0.5" />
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
              {rawAdCount > 0 ? "Creative preview unavailable" : "Manual folder"}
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
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={item.url}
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
                  <Play className="size-3 text-white fill-white" />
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

export function CampaignCard({
  analyzed,
  brandOffers,
  isHighlighted,
  enriching,
  devMode,
  onEdit,
  onDelete,
  onToggleOfferLink,
  onJumpToOffer,
  onPullEuReach,
}: {
  analyzed: AnalyzedCampaign;
  brandOffers: OfferRecord[];
  isHighlighted: boolean;
  enriching: boolean;
  devMode: boolean;
  onEdit: (campaign: CampaignRecord) => void;
  onDelete: (campaignId: string) => void;
  onToggleOfferLink: (
    campaign: CampaignRecord,
    offerId: string,
    currentlyLinked: boolean
  ) => void;
  onJumpToOffer?: (offerId: string) => void;
  onPullEuReach: (campaignId: string) => void;
}) {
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
    previewMedia,
    hasAnyAdArchiveId,
  } = analyzed;

  const [drawerOpen, setDrawerOpen] = React.useState(false);

  const unlinkedOffers = brandOffers.filter(
    (o) => !campaign.linkedOffers.some((lo) => lo.id === o.id)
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

  // Build concise EU targeting bar parts when EU DSA data has been pulled
  const euBarParts: string[] = [];
  if (euTargetSummary?.locations && euTargetSummary.locations.length > 0) {
    euBarParts.push(euTargetSummary.locations.slice(0, 3).join(", "));
  }
  if (euTargetSummary?.ageMin != null || euTargetSummary?.ageMax != null) {
    euBarParts.push(
      `${euTargetSummary?.ageMin ?? 18}–${euTargetSummary?.ageMax ?? 65}`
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

  return (
    <div
      id={`campaign-folder-${campaign.id}`}
      className={`rounded-xl border p-4 shadow-2xs transition-colors space-y-3 ${
        isHighlighted
          ? "border-indigo-400 bg-indigo-50/30 ring-2 ring-indigo-200"
          : "border-border bg-card"
      }`}
    >
      <div className="grid grid-cols-1 lg:grid-cols-[164px_minmax(0,1fr)_236px] gap-4">
        {/* LEFT: Thumbnail Strip + Variant Pill */}
        <CreativePreviewStrip
          media={previewMedia}
          rawAdCount={rawAdCount}
          uniqueCreativeCount={uniqueCreativeCount}
          topImpressionRank={longevity.topImpressionRank}
        />

        {/* MIDDLE: Campaign Identity, Intent, Hook, Offers & Real EU Targeting */}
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
                className="inline-flex items-center gap-1 text-[11px] text-indigo-700 hover:underline truncate max-w-[260px]"
              >
                {formatUrlForDisplay(campaign.landingUrl)}
                <ExternalLink className="size-2.5 shrink-0" />
              </SafeExternalLink>
            )}
          </div>

          {/* Verbatim key hook */}
          {displayHook && (
            <p className="text-xs text-foreground/90 leading-relaxed rounded-lg bg-muted/35 px-3 py-2 line-clamp-3">
              {displayHook}
            </p>
          )}

          {/* Real EU DSA Targeting Bar (only when pulled) */}
          {euBarParts.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-sky-200/80 bg-sky-50/60 px-2.5 py-1.5 text-[11px] text-sky-950">
              <Users className="size-3.5 text-sky-700 shrink-0" />
              <span className="font-medium">{euBarParts.join(" · ")}</span>
              {euTargetSummary?.payer && (
                <span className="text-[10px] text-sky-800/80">
                  (Payer: {euTargetSummary.payer})
                </span>
              )}
            </div>
          )}

          {/* Linked Offers (two-way linking preserved) */}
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
                    className="inline-flex items-center gap-1 hover:underline cursor-pointer"
                  >
                    <Tag className="size-2.5" />
                    {lo.title}
                  </button>
                  <button
                    type="button"
                    title="Unlink offer"
                    onClick={() => onToggleOfferLink(campaign, lo.id, true)}
                    className="ml-0.5 text-emerald-700 hover:text-rose-700 cursor-pointer"
                  >
                    <X className="size-2.5" />
                  </button>
                </span>
              ))
            )}

            {unlinkedOffers.length > 0 && (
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
        <div className="flex flex-col justify-between gap-2.5 border-t lg:border-t-0 lg:border-l border-border/70 pt-3 lg:pt-0 lg:pl-4">
          <div className="space-y-2">
            {/* Aggressiveness Pill with transparent reasons */}
            <div
              title={aggTooltip}
              className={`rounded-lg border px-2.5 py-2 space-y-1 ${aggTone}`}
            >
              <div className="flex items-center justify-between gap-1 text-[11px] font-semibold">
                <span className="inline-flex items-center gap-1">
                  <Flame className="size-3" />
                  {aggressiveness.level} Push
                </span>
                <span className="text-[10px] font-normal opacity-80 tabular-nums">
                  {aggressiveness.score}/{aggressiveness.maxScore}
                </span>
              </div>
              {aggressiveness.reasons.length > 0 && (
                <p className="text-[10px] opacity-90 leading-snug">
                  {aggressiveness.reasons.join(" · ")}
                </p>
              )}
            </div>

            {/* Performance / Longevity Pill */}
            <div
              className={`rounded-lg border px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px] font-medium ${longevityTone}`}
            >
              <span>{longevity.label}</span>
              {longevity.daysLive !== null && (
                <span className="text-[10px] tabular-nums opacity-80">
                  {longevity.daysLive}d
                </span>
              )}
            </div>

            {/* Honest EU-Reach Spend Estimate OR 1-Click Free Pull */}
            <div className="rounded-lg border border-border bg-muted/25 px-2.5 py-2 space-y-1.5">
              {investmentEstimate ? (
                <>
                  <div className="flex items-baseline justify-between gap-1">
                    <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                      Est. Spend
                    </span>
                    <span className="text-xs font-semibold text-foreground tabular-nums">
                      {formatEuroRange(investmentEstimate)}
                    </span>
                  </div>
                  <p className="text-[10px] text-muted-foreground leading-snug">
                    {investmentEstimate.disclaimer}
                  </p>
                  {hasAnyAdArchiveId && (
                    <NotraButton
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={enriching}
                      onClick={() => onPullEuReach(campaign.id)}
                      className="w-full h-6 text-[10px]"
                    >
                      {enriching ? (
                        <NotraSpinner className="size-3" />
                      ) : (
                        <RefreshCw className="size-2.5" />
                      )}
                      Refresh EU Reach (Free)
                    </NotraButton>
                  )}
                </>
              ) : (
                <>
                  <div className="text-[11px] font-medium text-muted-foreground">
                    EU reach not pulled yet
                  </div>
                  {hasAnyAdArchiveId ? (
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
                      Pull EU Reach &amp; Spend (Free daily)
                    </NotraButton>
                  ) : (
                    <p className="text-[10px] text-muted-foreground">
                      Import &amp; group Meta ads to enable free EU DSA reach lookup.
                    </p>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Card Footer: Variants Drawer Toggle + Edit/Delete */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60">
        <button
          type="button"
          onClick={() => setDrawerOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-700 hover:text-indigo-900 cursor-pointer"
        >
          {drawerOpen ? (
            <ChevronUp className="size-3.5" />
          ) : (
            <ChevronDown className="size-3.5" />
          )}
          {drawerOpen ? "Hide" : "Show"} Variants &amp; Creatives (
          {uniqueCreativeCount} unique / {rawAdCount} ads)
        </button>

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
            onClick={() => onDelete(campaign.id)}
          >
            <Trash2 className="size-3 text-rose-600" />
          </NotraButton>
        </div>
      </div>

      {drawerOpen && (
        <CampaignVariantsDrawer clusters={clusters} devMode={devMode} />
      )}
    </div>
  );
}
