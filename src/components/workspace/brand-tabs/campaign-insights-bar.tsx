"use client";

import * as React from "react";
import {
  ArrowUpDown,
  Clock,
  Flame,
  FolderKanban,
  Layers,
  SlidersHorizontal,
} from "lucide-react";
import {
  formatCompactNumber,
  formatEuroRange,
  type CampaignIntent,
  type CampaignPortfolioSummary,
  type CampaignSortKey,
  type CpmBounds,
} from "@/lib/workspace/campaign-insights";

const ALL_INTENTS: Array<"All" | CampaignIntent> = [
  "All",
  "App Acquisition",
  "Promo / Offer",
  "Product Education",
  "Brand Awareness",
];

const CORE_PLATFORMS = ["facebook", "instagram", "threads"];

function formatPlatformLabel(p: string): string {
  if (p === "audience_network") return "Audience Network";
  return p.charAt(0).toUpperCase() + p.slice(1);
}

export function CampaignExecutiveKpiStrip({
  portfolio,
  cpmBounds,
}: {
  portfolio: CampaignPortfolioSummary;
  cpmBounds: CpmBounds;
}) {
  const pushTone =
    portfolio.overallAggressiveness === "High"
      ? "border-rose-200 bg-rose-50 text-rose-800"
      : portfolio.overallAggressiveness === "Medium"
        ? "border-amber-200 bg-amber-50 text-amber-900"
        : "border-slate-200 bg-slate-50 text-slate-700";

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
      {/* 1. Active Campaigns */}
      <div className="rounded-xl border border-border bg-card p-4 shadow-2xs space-y-1.5">
        <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
          <span>Active Campaigns</span>
          <FolderKanban className="size-3.5 text-indigo-600" />
        </div>
        <div className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
          {portfolio.activeCampaignCount}
        </div>
        <p className="text-[11px] text-muted-foreground">
          {portfolio.totalCampaignCount === 1
            ? "1 campaign folder"
            : `${portfolio.totalCampaignCount} campaign folders total`}
        </p>
      </div>

      {/* 2. Unique Creatives */}
      <div className="rounded-xl border border-border bg-card p-4 shadow-2xs space-y-1.5">
        <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
          <span>Unique Creatives</span>
          <Layers className="size-3.5 text-sky-600" />
        </div>
        <div className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
          {portfolio.uniqueCreativeCount}
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">
            unique
          </span>
        </div>
        <p className="text-[11px] text-muted-foreground">
          {portfolio.rawAdCount > 0
            ? `out of ${portfolio.rawAdCount} active ads (deduplicated)`
            : "No grouped ads yet"}
        </p>
      </div>

      {/* 3. Longest-Running Winner */}
      <div className="rounded-xl border border-border bg-card p-4 shadow-2xs space-y-1.5">
        <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
          <span>Longest-Running Winner</span>
          <Clock className="size-3.5 text-emerald-600" />
        </div>
        <div className="text-xl font-semibold tracking-tight text-foreground tabular-nums">
          {portfolio.longestRunning
            ? `${portfolio.longestRunning.daysLive}d live`
            : "—"}
        </div>
        <p
          className="text-[11px] text-muted-foreground truncate"
          title={portfolio.longestRunning?.campaignName || undefined}
        >
          {portfolio.longestRunning
            ? portfolio.longestRunning.campaignName
            : "No launch dates captured yet"}
        </p>
      </div>

      {/* 4. Push & Investment Summary */}
      <div className="rounded-xl border border-border bg-card p-4 shadow-2xs space-y-1.5">
        <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
          <span>Push &amp; Est. Investment</span>
          <Flame className="size-3.5 text-amber-600" />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${pushTone}`}
          >
            {portfolio.overallAggressiveness} push
          </span>
          {portfolio.totalInvestmentEstimate && (
            <span className="text-sm font-semibold text-foreground tabular-nums">
              {formatEuroRange(portfolio.totalInvestmentEstimate)}
            </span>
          )}
        </div>
        <p className="text-[11px] text-muted-foreground">
          {portfolio.totalEuReach !== null
            ? `${formatCompactNumber(portfolio.totalEuReach)} EU reach · est. @ €${cpmBounds.cpmMinEur}–€${cpmBounds.cpmMaxEur} CPM`
            : "EU reach not pulled yet · click Pull EU Reach on any card"}
        </p>
      </div>
    </div>
  );
}

export function CampaignSortFilterBar({
  sortBy,
  onSortChange,
  intentFilter,
  onIntentChange,
  platformFilter,
  onPlatformChange,
  availablePlatforms,
  cpmBounds,
  onCpmBoundsChange,
  resultCount,
  totalCount,
}: {
  sortBy: CampaignSortKey;
  onSortChange: (next: CampaignSortKey) => void;
  intentFilter: "All" | CampaignIntent;
  onIntentChange: (next: "All" | CampaignIntent) => void;
  platformFilter: string;
  onPlatformChange: (next: string) => void;
  availablePlatforms: string[];
  cpmBounds: CpmBounds;
  onCpmBoundsChange: (next: CpmBounds) => void;
  resultCount: number;
  totalCount: number;
}) {
  const platformOptions = React.useMemo(() => {
    const merged = new Set<string>(CORE_PLATFORMS);
    for (const p of availablePlatforms) {
      if (p) merged.add(p);
    }
    return [...merged];
  }, [availablePlatforms]);

  return (
    <div className="rounded-xl border border-border bg-card p-3.5 shadow-2xs space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* Intent filter pills */}
        <div className="flex flex-wrap items-center gap-1.5">
          {ALL_INTENTS.map((intent) => {
            const active = intentFilter === intent;
            return (
              <button
                key={intent}
                type="button"
                onClick={() => onIntentChange(intent)}
                className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "border-indigo-300 bg-indigo-50 text-indigo-900"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {intent}
              </button>
            );
          })}
        </div>

        {/* Sort selector + CPM range */}
        <div className="flex flex-wrap items-center gap-2.5">
          <label className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <ArrowUpDown className="size-3" />
            <span>Sort</span>
            <select
              aria-label="Sort campaigns"
              value={sortBy}
              onChange={(e) => onSortChange(e.target.value as CampaignSortKey)}
              className="rounded-lg border border-input bg-background px-2 py-1 text-[11px] font-medium text-foreground"
            >
              <option value="variants">Most Variants</option>
              <option value="longevity">Longest Running</option>
              <option value="eu_reach">Highest EU Reach</option>
              <option value="recent">Most Recent</option>
            </select>
          </label>

          <div
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-muted/30 px-2.5 py-1 text-[11px]"
            title="Editable sector CPM assumptions used to estimate spend from confirmed EU DSA reach (default French retail banking €6–€14 CPM, 1.5–2.2× freq)"
          >
            <SlidersHorizontal className="size-3 text-muted-foreground" />
            <span className="text-muted-foreground font-medium">CPM €</span>
            <input
              type="number"
              min={1}
              max={200}
              step={1}
              aria-label="Minimum CPM in EUR"
              value={cpmBounds.cpmMinEur}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (Number.isFinite(val) && val > 0) {
                  onCpmBoundsChange({
                    cpmMinEur: val,
                    cpmMaxEur: Math.max(val, cpmBounds.cpmMaxEur),
                  });
                }
              }}
              className="w-11 rounded border border-input bg-background px-1.5 py-0.5 text-[11px] tabular-nums text-foreground text-center"
            />
            <span className="text-muted-foreground">–</span>
            <input
              type="number"
              min={1}
              max={250}
              step={1}
              aria-label="Maximum CPM in EUR"
              value={cpmBounds.cpmMaxEur}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (Number.isFinite(val) && val > 0) {
                  onCpmBoundsChange({
                    cpmMinEur: Math.min(cpmBounds.cpmMinEur, val),
                    cpmMaxEur: val,
                  });
                }
              }}
              className="w-11 rounded border border-input bg-background px-1.5 py-0.5 text-[11px] tabular-nums text-foreground text-center"
            />
          </div>
        </div>
      </div>

      {/* Platform filter row */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-border/60">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-muted-foreground mr-1">
            Platform:
          </span>
          <button
            type="button"
            onClick={() => onPlatformChange("all")}
            className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
              platformFilter === "all"
                ? "border-primary/40 bg-primary/10 text-foreground"
                : "border-border bg-background text-muted-foreground hover:text-foreground"
            }`}
          >
            All
          </button>
          {platformOptions.map((plat) => {
            const active = platformFilter === plat;
            return (
              <button
                key={plat}
                type="button"
                onClick={() => onPlatformChange(plat)}
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "border-primary/40 bg-primary/10 text-foreground"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {formatPlatformLabel(plat)}
              </button>
            );
          })}
        </div>

        <span className="text-[11px] text-muted-foreground tabular-nums">
          Showing {resultCount} of {totalCount} campaigns
        </span>
      </div>
    </div>
  );
}
