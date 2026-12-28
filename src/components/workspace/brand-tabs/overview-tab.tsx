"use client";

import * as React from "react";
import { Code2, Megaphone, RefreshCw, Sparkles, Star, Tag } from "lucide-react";
import {
  NotraButton,
  NotraEmpty,
  NotraStatusBadge,
} from "@/components/notra/primitives";
import { BrandEvolutionChart } from "../trend-charts";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import type { BrandTrendPoint } from "@/lib/projects/service";
import {
  formatShortDate,
  getStatusDisplay,
  type BrandCategoryTabId,
} from "@/lib/ui/labels";
import { formatUsd } from "@/lib/utils";
import {
  asHomepageMessaging,
  asMobileApp,
  asOffersPricing,
  getPaidAdsDisplaySummary,
} from "./adapters";

export function BrandOverviewTab({
  brand,
  observations,
  trends,
  messagingObs,
  appObs,
  offersObs,
  adsSnapshotObs,
  adsLinksObs,
  devMode,
  isRunning,
  onTabChange,
  onRefreshData,
}: {
  brand: BrandInput;
  observations: ObservationRecord[];
  trends: BrandTrendPoint[];
  messagingObs?: ObservationRecord;
  appObs?: ObservationRecord;
  offersObs?: ObservationRecord;
  adsSnapshotObs?: ObservationRecord;
  adsLinksObs?: ObservationRecord;
  devMode: boolean;
  isRunning: boolean;
  onTabChange: (tab: BrandCategoryTabId) => void;
  onRefreshData: () => void;
}) {
  if (observations.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card">
        <NotraEmpty
          icon={<Sparkles className="size-5 text-primary" />}
          title={`No snapshot captured for ${brand.name} yet`}
          description="Refresh data to gather website messaging, public offer pages, App Store performance, Ad Library links, and company info."
          actions={
            <NotraButton variant="primary" onClick={onRefreshData} disabled={isRunning}>
              <RefreshCw className="size-3.5" />
              Refresh Data
            </NotraButton>
          }
        />
      </div>
    );
  }

  const appVal = asMobileApp(appObs);
  const msgVal = asHomepageMessaging(messagingObs);
  const offersVal = asOffersPricing(offersObs);
  const reachableOfferCount = offersVal.offerPages.filter((p) => p.reachable).length;
  const paidAdsSummary = getPaidAdsDisplaySummary(adsSnapshotObs || adsLinksObs);

  return (
    <div className="space-y-5">
      {/* KPI Snapshot Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <button
          type="button"
          onClick={() => onTabChange("product")}
          className="rounded-xl border border-border bg-card p-4 text-left hover:border-primary/30 transition-colors cursor-pointer space-y-1.5"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>App Store Rating</span>
            <Star className="size-3.5 text-amber-500" />
          </div>
          <div className="text-xl font-semibold tabular-nums text-foreground">
            {appVal.iosApp?.rating != null ? `${appVal.iosApp.rating.toFixed(2)}★` : "—"}
          </div>
          <p className="text-[11px] text-muted-foreground truncate">
            {appVal.iosApp
              ? `${(appVal.iosApp.ratingCount ?? 0).toLocaleString()} reviews · v${appVal.iosApp.version || "?"}`
              : "No matched iOS app"}
          </p>
        </button>

        <button
          type="button"
          onClick={() => onTabChange("branding")}
          className="rounded-xl border border-border bg-card p-4 text-left hover:border-primary/30 transition-colors cursor-pointer space-y-1.5"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Website &amp; Messaging</span>
            {messagingObs && (
              <NotraStatusBadge
                status={getStatusDisplay(messagingObs.status, devMode).badgeStatus}
                label={getStatusDisplay(messagingObs.status, devMode).label}
              />
            )}
          </div>
          <div className="text-sm font-semibold text-foreground line-clamp-2 leading-snug">
            {messagingObs?.status === "ok"
              ? msgVal.h1Claims[0] || msgVal.title || "Captured"
              : "Public webpage unavailable"}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {messagingObs?.status === "ok"
              ? `${msgVal.topCtas.length} CTAs · ${msgVal.promoSnippets.length} promo mentions`
              : "Check Branding tab"}
          </p>
        </button>

        <button
          type="button"
          onClick={() => onTabChange("offers")}
          className="rounded-xl border border-border bg-card p-4 text-left hover:border-primary/30 transition-colors cursor-pointer space-y-1.5"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Offers &amp; Pricing</span>
            <Tag className="size-3.5 text-emerald-600" />
          </div>
          <div className="text-xl font-semibold tabular-nums text-foreground">
            {reachableOfferCount} live
          </div>
          <p className="text-[11px] text-muted-foreground truncate">
            {offersVal.offerPages.find((p) => p.reachable)?.isPdf
              ? "PDF fee brochure detected"
              : reachableOfferCount > 0
                ? "Public offer pages reachable"
                : "Pin offer URLs in settings"}
          </p>
        </button>

        <button
          type="button"
          onClick={() => onTabChange("campaigns")}
          className="rounded-xl border border-border bg-card p-4 text-left hover:border-primary/30 transition-colors cursor-pointer space-y-1.5"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Ad Library</span>
            <Megaphone className="size-3.5 text-indigo-600" />
          </div>
          <div
            className={`text-xl font-semibold tabular-nums ${
              paidAdsSummary.isFailedSnapshot ? "text-amber-700" : "text-foreground"
            }`}
          >
            {paidAdsSummary.kpiValue}
          </div>
          <p className="text-[11px] text-muted-foreground truncate">
            {paidAdsSummary.kpiSubtitle}
          </p>
        </button>
      </div>

      {/* Rating & Review Evolution Charts */}
      <BrandEvolutionChart
        brandName={brand.name}
        points={trends}
        onRefresh={onRefreshData}
        isRunning={isRunning}
      />

      {/* Capture History Timeline */}
      {trends.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-4 space-y-3">
          <h4 className="text-xs font-semibold text-foreground">Capture Timeline</h4>
          <div className="divide-y divide-border/70">
            {[...trends].reverse().map((pt, idx) => {
              const st = getStatusDisplay(pt.messagingStatus || "empty", devMode);
              return (
                <div
                  key={pt.runId}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0 text-xs"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="text-muted-foreground tabular-nums">
                      #{trends.length - idx}
                    </span>
                    <span className="font-medium text-foreground">
                      {formatShortDate(pt.startedAt)}
                    </span>
                    <NotraStatusBadge
                      status={st.badgeStatus}
                      label={`Website: ${st.label}`}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
                    {pt.appRating !== null && (
                      <span>
                        {pt.appRating.toFixed(2)}★ (
                        {(pt.appRatingCount ?? 0).toLocaleString()})
                      </span>
                    )}
                    <span>{pt.h1Count} headlines</span>
                    <span>{pt.promoCount} promos</span>
                    <span>{pt.reachableOffers} offer pages</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Dev Mode: Technical Diagnostics Summary */}
      {devMode && (
        <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/30 p-4 space-y-3">
          <div className="flex items-center gap-2 text-xs font-semibold text-indigo-950">
            <Code2 className="size-4 text-indigo-700" />
            Dev Mode · Observation Diagnostics ({observations.length})
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[11px] font-mono">
              <thead>
                <tr className="border-b border-indigo-200/70 text-muted-foreground">
                  <th className="py-1.5 pr-3">Capability</th>
                  <th className="py-1.5 pr-3">Provider</th>
                  <th className="py-1.5 pr-3">Endpoint</th>
                  <th className="py-1.5 pr-3">Status</th>
                  <th className="py-1.5 pr-3">HTTP</th>
                  <th className="py-1.5 pr-3">Latency</th>
                  <th className="py-1.5 pr-3">Cache</th>
                  <th className="py-1.5">Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-indigo-200/40">
                {observations.map((obs) => (
                  <tr key={obs.id}>
                    <td className="py-1.5 pr-3 font-medium text-foreground">
                      {obs.capability}
                    </td>
                    <td className="py-1.5 pr-3 text-muted-foreground">{obs.provider}</td>
                    <td className="py-1.5 pr-3 text-muted-foreground max-w-[220px] truncate">
                      {obs.endpoint}
                    </td>
                    <td className="py-1.5 pr-3">
                      <NotraStatusBadge status={obs.status} />
                    </td>
                    <td className="py-1.5 pr-3">{obs.evidence.httpStatus ?? "—"}</td>
                    <td className="py-1.5 pr-3">{obs.latencyMs}ms</td>
                    <td className="py-1.5 pr-3">{obs.cached ? "hit" : "miss"}</td>
                    <td className="py-1.5">
                      {obs.costUsd > 0 ? formatUsd(obs.costUsd) : "$0.00"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
