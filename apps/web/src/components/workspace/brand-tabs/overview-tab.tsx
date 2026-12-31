import {
  type BrandCategoryTabId,
  type BrandInput,
  type BrandTrendPoint,
  formatShortDate,
  formatUrlForDisplay,
  formatUsd,
  getStatusDisplay,
  type HomepageMessagingDiff,
  type ObservationRecord,
} from "@perca/core/shared";
import {
  Code2,
  ExternalLink,
  Megaphone,
  RefreshCw,
  Sparkles,
  Star,
  Tag,
} from "lucide-react";
import {
  NotraButton,
  NotraEmpty,
  NotraStatusBadge,
} from "../../notra/primitives";
import { BrandMessagingDiffCard } from "../messaging-diff-view";
import { BrandEvolutionChart } from "../trend-charts";
import {
  asHomepageMessaging,
  asMobileApp,
  asOffersPricing,
  getPaidAdsDisplaySummary,
} from "./adapters";
import { SafeExternalLink } from "./shared";

export interface BrandOverviewTabProps {
  brand: BrandInput;
  observations: ObservationRecord[];
  trends: BrandTrendPoint[];
  messagingDiff?: HomepageMessagingDiff | null;
  messagingObs?: ObservationRecord;
  appObs?: ObservationRecord;
  offersObs?: ObservationRecord;
  adsSnapshotObs?: ObservationRecord;
  adsLinksObs?: ObservationRecord;
  devMode: boolean;
  isRunning: boolean;
  /** Default-deny: must be explicitly `true` (owner/editor) to show refresh trigger. */
  canWrite?: boolean;
  onTabChange: (tab: BrandCategoryTabId) => void;
  onRefreshData: () => void;
}

export function BrandOverviewTab({
  brand,
  observations,
  trends,
  messagingDiff = null,
  messagingObs,
  appObs,
  offersObs,
  adsSnapshotObs,
  adsLinksObs,
  devMode,
  isRunning,
  canWrite = false,
  onTabChange,
  onRefreshData,
}: BrandOverviewTabProps) {
  if (observations.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card">
        <NotraEmpty
          icon={<Sparkles className="size-5 text-primary" />}
          title={`No snapshot captured for ${brand.name} yet`}
          description="Refresh data to gather website messaging, public offer pages, App Store performance, Ad Library links, and company info."
          actions={
            canWrite ? (
              <NotraButton
                variant="primary"
                onClick={onRefreshData}
                disabled={isRunning}
              >
                <RefreshCw className="size-3.5" />
                Refresh Data
              </NotraButton>
            ) : undefined
          }
        />
      </div>
    );
  }

  const appVal = asMobileApp(appObs);
  const msgVal = asHomepageMessaging(messagingObs);
  const offersVal = asOffersPricing(offersObs);
  const reachableOfferCount = offersVal.offerPages.filter(
    (p) => p.reachable,
  ).length;
  const paidAdsSummary = getPaidAdsDisplaySummary(
    adsSnapshotObs || adsLinksObs,
  );
  const capturedSiteUrl =
    msgVal.finalUrl || msgVal.sourceUrl || `https://${brand.domain}/`;

  return (
    <div className="space-y-5">
      {/* KPI Snapshot Row */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => onTabChange("product")}
          className="cursor-pointer space-y-1.5 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-primary/30"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>App Store Rating</span>
            <Star className="size-3.5 text-amber-500" />
          </div>
          <div className="text-xl font-semibold tabular-nums text-foreground">
            {appVal.iosApp?.rating != null
              ? `${appVal.iosApp.rating.toFixed(2)}★`
              : "—"}
          </div>
          <p className="truncate text-[11px] text-muted-foreground">
            {appVal.iosApp
              ? `${(appVal.iosApp.ratingCount ?? 0).toLocaleString()} reviews · v${appVal.iosApp.version || "?"}`
              : "No matched iOS app"}
          </p>
        </button>

        <button
          type="button"
          onClick={() => onTabChange("branding")}
          className="cursor-pointer space-y-1.5 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-primary/30"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Website &amp; Messaging</span>
            {messagingObs && (
              <NotraStatusBadge
                status={
                  getStatusDisplay(messagingObs.status, devMode).badgeStatus
                }
                label={getStatusDisplay(messagingObs.status, devMode).label}
              />
            )}
          </div>
          <div className="line-clamp-2 text-sm font-semibold leading-snug text-foreground">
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
          className="cursor-pointer space-y-1.5 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-primary/30"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Offers &amp; Pricing</span>
            <Tag className="size-3.5 text-emerald-600" />
          </div>
          <div className="text-xl font-semibold tabular-nums text-foreground">
            {reachableOfferCount} live
          </div>
          <p className="truncate text-[11px] text-muted-foreground">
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
          className="cursor-pointer space-y-1.5 rounded-xl border border-border bg-card p-4 text-left transition-colors hover:border-primary/30"
        >
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Ad Library</span>
            <Megaphone className="size-3.5 text-indigo-600" />
          </div>
          <div
            className={`text-xl font-semibold tabular-nums ${
              paidAdsSummary.isFailedSnapshot ||
              paidAdsSummary.isUncertainBilling
                ? "text-amber-700"
                : "text-foreground"
            }`}
          >
            {paidAdsSummary.kpiValue}
          </div>
          <p className="truncate text-[11px] text-muted-foreground">
            {paidAdsSummary.kpiSubtitle}
          </p>
        </button>
      </div>

      {/* Latest Messaging Diff Card when multi-run comparison is available */}
      {messagingDiff && (
        <BrandMessagingDiffCard diff={messagingDiff} devMode={devMode} />
      )}

      {/* Rating & Review Evolution Charts */}
      <BrandEvolutionChart
        brandName={brand.name}
        points={trends}
        onRefresh={onRefreshData}
        isRunning={isRunning}
        canWrite={canWrite}
      />

      {/* Capture History Timeline */}
      {trends.length > 0 && (
        <div className="space-y-3 rounded-xl border border-border bg-card p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-xs font-semibold text-foreground">
              Capture Timeline
            </h4>
            <SafeExternalLink
              href={capturedSiteUrl}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:underline"
            >
              {formatUrlForDisplay(capturedSiteUrl)}
              <ExternalLink className="size-3" />
            </SafeExternalLink>
          </div>
          <div className="divide-y divide-border/70">
            {[...trends].reverse().map((pt, idx) => {
              const st = getStatusDisplay(
                pt.messagingStatus || "empty",
                devMode,
              );
              return (
                <div
                  key={pt.runId}
                  className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-xs first:pt-0 last:pb-0"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="tabular-nums text-muted-foreground">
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
                  <div className="flex flex-wrap items-center gap-3 text-[11px] tabular-nums text-muted-foreground">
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
        <div className="space-y-3 rounded-xl border border-indigo-200/80 bg-indigo-50/30 p-4">
          <div className="flex items-center gap-2 text-xs font-semibold text-indigo-950">
            <Code2 className="size-4 text-indigo-700" />
            Dev Mode · Observation Diagnostics ({observations.length})
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-[11px]">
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
                    <td className="py-1.5 pr-3 text-muted-foreground">
                      {obs.provider}
                    </td>
                    <td className="max-w-[220px] truncate py-1.5 pr-3 text-muted-foreground">
                      {obs.endpoint}
                    </td>
                    <td className="py-1.5 pr-3">
                      <NotraStatusBadge status={obs.status} />
                    </td>
                    <td className="py-1.5 pr-3">
                      {obs.evidence.httpStatus ?? "—"}
                    </td>
                    <td className="py-1.5 pr-3">{obs.latencyMs}ms</td>
                    <td className="py-1.5 pr-3">
                      {obs.cached ? "hit" : "miss"}
                    </td>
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
