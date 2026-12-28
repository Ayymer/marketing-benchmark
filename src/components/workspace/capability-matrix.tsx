"use client";

import * as React from "react";
import { ExternalLink, Globe, Layers, Sparkles } from "lucide-react";
import {
  NotraEmpty,
  NotraFramedTable,
  NotraStatusBadge,
} from "@/components/notra/primitives";
import type {
  BrandInput,
  ObservationRecord,
} from "@/lib/types";
import type { CapabilityMatrix } from "@/lib/projects/service";
import {
  asCommsMarTech,
  asCompanyIdentity,
  asHomepageMessaging,
  asMobileApp,
  asOffersPricing,
  asPaidAds,
  getPaidAdsDisplaySummary,
} from "./brand-tabs/adapters";
import {
  formatUrlForDisplay,
  getCapabilityDisplay,
  getStatusDisplay,
} from "@/lib/ui/labels";
import { formatUsd } from "@/lib/utils";

function renderObservationSummary(
  obs: ObservationRecord,
  devMode: boolean
): React.ReactNode {
  const v = obs.typedValue as Record<string, unknown>;

  if (obs.capability === "homepage_messaging") {
    const hm = asHomepageMessaging(obs);
    if (obs.status === "blocked") {
      return (
        <p className="text-[11px] text-muted-foreground leading-snug">
          {devMode
            ? `Blocked (HTTP ${hm.httpStatus || 403}). No WAF bypass attempted.`
            : "Public webpage restricted by automated bot protection."}
        </p>
      );
    }
    if (obs.status === "error" || obs.status === "unavailable") {
      return (
        <p className="text-[11px] text-muted-foreground leading-snug">
          {devMode
            ? obs.error?.message || obs.warnings[0] || `Status: ${obs.status}`
            : "Public webpage unavailable."}
        </p>
      );
    }
    const headline = hm.h1Claims[0] || hm.title || "No headline detected";
    return (
      <div className="space-y-1">
        <p className="text-xs font-medium text-foreground line-clamp-2 leading-snug">
          {headline}
        </p>
        <div className="flex flex-wrap gap-1 text-[10px] text-muted-foreground">
          <span>{hm.h1Claims.length} headlines</span>
          <span>·</span>
          <span>{hm.topCtas.length} CTAs</span>
          <span>·</span>
          <span>{hm.promoSnippets.length} promos</span>
        </div>
      </div>
    );
  }

  if (obs.capability === "company_identity") {
    const ci = asCompanyIdentity(obs);
    if (obs.status === "unavailable") {
      return (
        <p className="text-[11px] text-muted-foreground leading-snug">
          Not available for {ci.country || "this market"} yet.
        </p>
      );
    }
    if (!ci.match) {
      return (
        <p className="text-[11px] text-amber-700 leading-snug">
          Unverified match — add Legal Entity ID in Brand Settings.
        </p>
      );
    }
    return (
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-foreground line-clamp-1">
          {ci.match.fullName || ci.match.legalName}
        </p>
        {devMode ? (
          <p className="text-[11px] text-muted-foreground font-mono">
            SIREN {ci.match.siren} · NAF {ci.match.nafCode || "n/a"}
          </p>
        ) : (
          <p className="text-[11px] text-muted-foreground line-clamp-1">
            {[ci.match.hqCity, ci.match.category].filter(Boolean).join(" · ") ||
              "Active operating company"}
          </p>
        )}
        {ci.parentEntityNote && (
          <p className="text-[10px] text-amber-700 line-clamp-1">
            Operates under parent group
          </p>
        )}
      </div>
    );
  }

  if (obs.capability === "mobile_app") {
    const ma = asMobileApp(obs);
    if (!ma.iosApp) {
      return (
        <p className="text-[11px] text-muted-foreground">
          No iOS app matched
        </p>
      );
    }
    return (
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-foreground line-clamp-1">
          {ma.iosApp.trackName}
        </p>
        <p className="text-[11px] text-muted-foreground tabular-nums">
          {ma.iosApp.rating ?? "n/a"}★ (
          {(ma.iosApp.ratingCount ?? 0).toLocaleString()}) · v
          {ma.iosApp.version || "?"}
        </p>
      </div>
    );
  }

  if (obs.capability === "comms_martech") {
    const cm = asCommsMarTech(obs);
    if (devMode) {
      return (
        <div className="space-y-1">
          <div className="flex flex-wrap gap-1 text-[10px]">
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
              DMARC:{cm.dns.dmarcPolicy || "none"}
            </span>
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
              SPF:{cm.dns.spfPresent ? "yes" : "no"}
            </span>
            {cm.dns.dohFallbackUsed && (
              <span className="rounded bg-sky-50 text-sky-700 border border-sky-200 px-1.5 py-0.5">
                DoH
              </span>
            )}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {cm.martechDetected.length} MarTech hints ·{" "}
            {cm.dns.spfProviders.length} ESPs
          </p>
        </div>
      );
    }

    const emailProtected = cm.dns.spfPresent && cm.dns.dmarcPresent;
    return (
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-foreground">
          {emailProtected ? "Email protection active" : "Partial email protection"}
        </p>
        <p className="text-[11px] text-muted-foreground">
          {cm.robotsTxt.reachable ? "Public site accessible" : "Site access restricted"}
        </p>
      </div>
    );
  }

  if (obs.capability === "offers_pricing") {
    const op = asOffersPricing(obs);
    const firstReachable = op.offerPages.find((p) => p.reachable);
    if (!firstReachable) {
      const first = op.offerPages[0];
      return (
        <p className="text-[11px] text-amber-700 leading-snug">
          {devMode
            ? `Unreachable (HTTP ${first?.status || "err"}). Reachability only.`
            : "Public pricing page unavailable — add a URL in Brand Settings."}
        </p>
      );
    }
    return (
      <div className="space-y-0.5">
        <p className="text-xs font-medium text-foreground">
          {devMode
            ? `Reachable (HTTP ${firstReachable.status})`
            : firstReachable.isPdf
              ? "Fee brochure (PDF) found"
              : "Offer page live"}
        </p>
        <p className="text-[11px] text-muted-foreground">
          {firstReachable.isPdf
            ? "PDF tariff document"
            : firstReachable.hasStaticPriceTokens
              ? "Pricing mentions visible"
              : "Interactive or non-static pricing"}
        </p>
      </div>
    );
  }

  if (obs.capability === "paid_ads") {
    const pa = asPaidAds(obs);
    const summary = getPaidAdsDisplaySummary(obs);
    if (pa.mode === "advertiser_snapshot") {
      return (
        <div className="space-y-0.5">
          <p
            className={`text-xs font-medium tabular-nums ${
              summary.isFailedSnapshot ? "text-amber-700" : "text-foreground"
            }`}
          >
            {summary.matrixHeadline}
          </p>
          {devMode && (
            <p className="text-[10px] text-muted-foreground font-mono">
              Page {pa.metaPageId || "n/a"} ·{" "}
              {obs.cached
                ? "Cached ($0.00)"
                : pa.costStatus === "uncertain"
                  ? "Cost uncertain"
                  : formatUsd(obs.costUsd)}
            </p>
          )}
        </div>
      );
    }
    return (
      <p className="text-[11px] text-sky-700 leading-snug">
        {summary.matrixHeadline}
      </p>
    );
  }

  const keys = Object.keys(v || {}).slice(0, 3);
  return (
    <p className="text-[11px] text-muted-foreground line-clamp-2">
      {keys.length > 0
        ? keys.map((k) => `${k}: ${String(v[k]).slice(0, 30)}`).join(" · ")
        : devMode
          ? `${obs.provider} (${obs.status})`
          : "Signal captured"}
    </p>
  );
}

export function CapabilityMatrixView({
  matrix,
  onSelectBrand,
  hasRuns,
  onRunRefresh,
  isRunning,
  devMode = false,
}: {
  matrix: CapabilityMatrix;
  onSelectBrand: (brand: BrandInput, focusCapability?: string) => void;
  hasRuns: boolean;
  onRunRefresh: () => void;
  isRunning: boolean;
  devMode?: boolean;
}) {
  if (!hasRuns) {
    return (
      <div className="rounded-xl border border-border bg-card">
        <NotraEmpty
          icon={<Sparkles className="size-5 text-primary" />}
          title="No data captured yet"
          description="Refresh data to gather competitor website positioning, public offers, App Store ratings, Ad Library links, and company info."
          actions={
            <button
              type="button"
              onClick={onRunRefresh}
              disabled={isRunning}
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-xs font-medium text-primary-foreground shadow-xs hover:bg-primary/90 cursor-pointer disabled:opacity-50"
            >
              Refresh Data
            </button>
          }
        />
      </div>
    );
  }

  return (
    <NotraFramedTable>
      <table className="w-full border-collapse text-left">
        <thead>
          <tr className="border-b border-border bg-table-frame/70">
            <th className="w-56 px-4 py-3 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
              Category
            </th>
            {matrix.brands.map((brand) => (
              <th
                key={brand.id}
                className="min-w-[210px] border-l border-border/70 px-4 py-3 align-top"
              >
                <button
                  type="button"
                  onClick={() => onSelectBrand(brand)}
                  className="group flex flex-col items-start text-left cursor-pointer w-full"
                >
                  <span className="text-sm font-semibold text-foreground group-hover:text-indigo-700 transition-colors">
                    {brand.name}
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {brand.domain}
                  </span>
                  {brand.overrides.entryUrl && (
                    <span
                      title={brand.overrides.entryUrl}
                      className="mt-1 inline-flex items-center gap-1 rounded bg-indigo-50 border border-indigo-200/80 px-1.5 py-0.5 text-[10px] text-indigo-700 max-w-full truncate"
                    >
                      <Globe className="size-2.5 shrink-0" />
                      <span className="truncate">
                        {formatUrlForDisplay(brand.overrides.entryUrl)}
                      </span>
                    </span>
                  )}
                  {devMode && (brand.overrides.legalEntityId || brand.overrides.metaPageId) && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {brand.overrides.legalEntityId && (
                        <span className="rounded bg-emerald-50 border border-emerald-200 px-1.5 py-0.2 text-[10px] font-mono text-emerald-700">
                          SIREN pinned
                        </span>
                      )}
                      {brand.overrides.metaPageId && (
                        <span className="rounded bg-indigo-50 border border-indigo-200 px-1.5 py-0.2 text-[10px] font-mono text-indigo-700">
                          Meta ID pinned
                        </span>
                      )}
                    </div>
                  )}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/70">
          {matrix.capabilities.map((cap) => {
            const meta = getCapabilityDisplay(cap, devMode);
            return (
              <tr key={cap} className="hover:bg-muted/20 transition-colors">
                <td className="px-4 py-3.5 align-top bg-card">
                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-foreground">
                      {meta.title}
                    </div>
                    <p className="text-[11px] text-muted-foreground leading-snug">
                      {meta.subtitle}
                    </p>
                    {devMode && meta.devHint && (
                      <div className="inline-flex items-center gap-1 text-[10px] font-mono text-muted-foreground/80">
                        <Layers className="size-3" />
                        {meta.devHint}
                      </div>
                    )}
                  </div>
                </td>
                {matrix.brands.map((brand) => {
                  const cell = matrix.cells[cap]?.[brand.id];
                  const obsList = cell?.observations || [];
                  const visibleObs = devMode ? obsList : obsList.slice(0, 1);

                  return (
                    <td
                      key={brand.id}
                      className="border-l border-border/70 px-3.5 py-3 align-top"
                    >
                      {visibleObs.length === 0 ? (
                        <span className="text-xs text-muted-foreground">—</span>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onSelectBrand(brand, cap)}
                          className="w-full text-left space-y-2.5 rounded-lg p-1.5 -m-1.5 hover:bg-muted/50 transition-colors cursor-pointer"
                        >
                          {visibleObs.map((obs) => {
                            const statusDisplay = getStatusDisplay(obs.status, devMode);
                            return (
                              <div
                                key={obs.id}
                                className="space-y-1.5 border-b last:border-b-0 border-border/50 pb-2 last:pb-0"
                              >
                                <div className="flex items-center justify-between gap-1.5 flex-wrap">
                                  <NotraStatusBadge
                                    status={statusDisplay.badgeStatus}
                                    label={statusDisplay.label}
                                  />
                                  {devMode && (
                                    <span className="text-[10px] font-mono text-muted-foreground truncate max-w-[130px]">
                                      {obs.provider} · {obs.latencyMs}ms
                                    </span>
                                  )}
                                </div>
                                {renderObservationSummary(obs, devMode)}
                                {obs.links.length > 0 && (
                                  <div className="flex items-center gap-1 text-[10px] text-muted-foreground">
                                    <ExternalLink className="size-2.5 shrink-0" />
                                    <span className="truncate">
                                      {obs.links[0].label}
                                    </span>
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </button>
                      )}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </NotraFramedTable>
  );
}
