import {
  type BrandInput,
  type CapabilityMatrix,
  formatUrlForDisplay,
  formatUsd,
  getCapabilityDisplay,
  getStatusDisplay,
  type ObservationRecord,
} from "@perca/core/shared";
import { ExternalLink, FileText, Globe, Layers, Sparkles } from "lucide-react";
import type * as React from "react";
import {
  NotraEmpty,
  NotraFramedTable,
  NotraStatusBadge,
} from "../notra/primitives";
import {
  asCommsMarTech,
  asCompanyIdentity,
  asHomepageMessaging,
  asMobileApp,
  asOffersPricing,
  asPaidAds,
  getPaidAdsDisplaySummary,
} from "./brand-tabs/adapters";

function isPaidAdsBillingUncertain(obs: ObservationRecord): boolean {
  if (obs.capability !== "paid_ads") return false;
  return asPaidAds(obs).costStatus === "uncertain";
}

function isFailedPaidAdsSnapshot(obs: ObservationRecord): boolean {
  if (obs.capability !== "paid_ads") return false;
  const pa = asPaidAds(obs);
  return pa.mode === "advertiser_snapshot" && obs.status !== "ok";
}

function selectVisibleObservations(
  obsList: ObservationRecord[],
  devMode: boolean,
): ObservationRecord[] {
  if (devMode || obsList.length <= 1) {
    return obsList;
  }

  const result: ObservationRecord[] = [];
  const seen = new Set<string>();
  const primary = obsList[0];
  if (primary) {
    result.push(primary);
    seen.add(primary.id);
  }

  // Always surface uncertain billing or failed paid snapshots alongside link_only
  // so provider priority sorting never hides pending billing or failed paid runs.
  for (const obs of obsList) {
    if (seen.has(obs.id)) continue;
    if (isPaidAdsBillingUncertain(obs) || isFailedPaidAdsSnapshot(obs)) {
      result.push(obs);
      seen.add(obs.id);
    }
  }

  return result;
}

function renderObservationSummary(
  obs: ObservationRecord,
  devMode: boolean,
): React.ReactNode {
  const v = obs.typedValue as Record<string, unknown>;

  if (obs.capability === "homepage_messaging") {
    const hm = asHomepageMessaging(obs);
    if (obs.status === "blocked") {
      return (
        <p className="text-[11px] leading-snug text-muted-foreground">
          {devMode
            ? `Blocked (HTTP ${hm.httpStatus || 403}). No WAF bypass attempted.`
            : "Public webpage restricted by automated bot protection."}
        </p>
      );
    }
    if (obs.status === "error" || obs.status === "unavailable") {
      return (
        <p className="text-[11px] leading-snug text-muted-foreground">
          {devMode
            ? obs.error?.message || obs.warnings[0] || `Status: ${obs.status}`
            : "Public webpage unavailable."}
        </p>
      );
    }
    const headline = hm.h1Claims[0] || hm.title || "No headline detected";
    return (
      <div className="space-y-1">
        <p className="line-clamp-2 text-xs font-medium leading-snug text-foreground">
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
        <p className="text-[11px] leading-snug text-muted-foreground">
          Not available for {ci.country || "this market"} yet.
        </p>
      );
    }
    if (!ci.match) {
      return (
        <p className="text-[11px] leading-snug text-amber-700">
          Unverified match — add Legal Entity ID in Brand Settings.
        </p>
      );
    }
    return (
      <div className="space-y-0.5">
        <p className="line-clamp-1 text-xs font-medium text-foreground">
          {ci.match.fullName || ci.match.legalName}
        </p>
        {devMode ? (
          <p className="font-mono text-[11px] text-muted-foreground">
            SIREN {ci.match.siren} · NAF {ci.match.nafCode || "n/a"}
          </p>
        ) : (
          <p className="line-clamp-1 text-[11px] text-muted-foreground">
            {[ci.match.hqCity, ci.match.category].filter(Boolean).join(" · ") ||
              "Active operating company"}
          </p>
        )}
        {ci.parentEntityNote && (
          <p className="line-clamp-1 text-[10px] text-amber-700">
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
        <p className="text-[11px] text-muted-foreground">No iOS app matched</p>
      );
    }
    return (
      <div className="space-y-0.5">
        <p className="line-clamp-1 text-xs font-medium text-foreground">
          {ma.iosApp.trackName}
        </p>
        <p className="text-[11px] tabular-nums text-muted-foreground">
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
              <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-sky-700">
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
          {emailProtected
            ? "Email protection active"
            : "Partial email protection"}
        </p>
        <p className="text-[11px] text-muted-foreground">
          {cm.robotsTxt.reachable
            ? "Public site accessible"
            : "Site access restricted"}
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
        <p className="text-[11px] leading-snug text-amber-700">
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
    const targetDisplay = pa.targetIdentifier || pa.metaPageId || "n/a";
    if (pa.mode === "advertiser_snapshot") {
      return (
        <div className="space-y-0.5">
          <p
            className={`text-xs font-medium tabular-nums ${
              summary.isFailedSnapshot || summary.isUncertainBilling
                ? "text-amber-700"
                : "text-foreground"
            }`}
          >
            {summary.matrixHeadline}
          </p>
          {devMode && (
            <p className="font-mono text-[10px] text-muted-foreground">
              {summary.channelLabel} · Target {targetDisplay} ·{" "}
              {obs.cached
                ? "Cached ($0.00)"
                : pa.costStatus === "uncertain"
                  ? "Billing pending check"
                  : formatUsd(obs.costUsd)}
            </p>
          )}
        </div>
      );
    }
    return (
      <p className="text-[11px] leading-snug text-sky-700">
        {summary.matrixHeadline}
      </p>
    );
  }

  const keys = Object.keys(v || {}).slice(0, 3);
  return (
    <p className="line-clamp-2 text-[11px] text-muted-foreground">
      {keys.length > 0
        ? keys.map((k) => `${k}: ${String(v[k]).slice(0, 30)}`).join(" · ")
        : devMode
          ? `${obs.provider} (${obs.status})`
          : "Signal captured"}
    </p>
  );
}

export interface CapabilityMatrixViewProps {
  matrix: CapabilityMatrix;
  onSelectBrand: (brand: BrandInput, focusCapability?: string) => void;
  onOpenDossier?: (brand: BrandInput) => void;
  hasRuns: boolean;
  onRunRefresh: () => void;
  isRunning: boolean;
  devMode?: boolean;
  canWrite?: boolean;
}

export function CapabilityMatrixView({
  matrix,
  onSelectBrand,
  onOpenDossier,
  hasRuns,
  onRunRefresh,
  isRunning,
  devMode = false,
  canWrite = true,
}: CapabilityMatrixViewProps) {
  if (!hasRuns) {
    return (
      <div className="rounded-xl border border-border bg-card">
        <NotraEmpty
          icon={<Sparkles className="size-5 text-primary" />}
          title="No data captured yet"
          description="Refresh data to gather competitor website positioning, public offers, App Store ratings, Ad Library links, and company info."
          actions={
            canWrite ? (
              <button
                type="button"
                onClick={onRunRefresh}
                disabled={isRunning}
                className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-primary px-4 py-2 text-xs font-medium text-primary-foreground shadow-xs hover:bg-primary/90 disabled:opacity-50"
              >
                Refresh Data
              </button>
            ) : undefined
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
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onSelectBrand(brand)}
                    className="group flex min-w-0 flex-1 cursor-pointer flex-col items-start text-left"
                  >
                    <span className="text-sm font-semibold text-foreground transition-colors group-hover:text-indigo-700">
                      {brand.name}
                    </span>
                    <span className="text-[11px] text-muted-foreground">
                      {brand.domain}
                    </span>
                    {brand.overrides.entryUrl && (
                      <span
                        title={brand.overrides.entryUrl}
                        className="mt-1 inline-flex max-w-full items-center gap-1 truncate rounded border border-indigo-200/80 bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-700"
                      >
                        <Globe className="size-2.5 shrink-0" />
                        <span className="truncate">
                          {formatUrlForDisplay(brand.overrides.entryUrl)}
                        </span>
                      </span>
                    )}
                    {devMode &&
                      (brand.overrides.legalEntityId ||
                        brand.overrides.metaPageId) && (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {brand.overrides.legalEntityId && (
                            <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.2 font-mono text-[10px] text-emerald-700">
                              SIREN pinned
                            </span>
                          )}
                          {brand.overrides.metaPageId && (
                            <span className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.2 font-mono text-[10px] text-indigo-700">
                              Meta ID pinned
                            </span>
                          )}
                        </div>
                      )}
                  </button>
                  {onOpenDossier && (
                    <button
                      type="button"
                      aria-label={`Open dossier for ${brand.name}`}
                      title={`Open ${brand.name} dossier`}
                      onClick={() => onOpenDossier(brand)}
                      className="shrink-0 cursor-pointer rounded-md border border-border bg-card p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <FileText className="size-3.5" />
                    </button>
                  )}
                </div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-border/70">
          {matrix.capabilities.map((cap) => {
            const meta = getCapabilityDisplay(cap, devMode);
            return (
              <tr key={cap} className="transition-colors hover:bg-muted/20">
                <td className="bg-card px-4 py-3.5 align-top">
                  <div className="space-y-1">
                    <div className="text-xs font-semibold text-foreground">
                      {meta.title}
                    </div>
                    <p className="text-[11px] leading-snug text-muted-foreground">
                      {meta.subtitle}
                    </p>
                    {devMode && meta.devHint && (
                      <div className="inline-flex items-center gap-1 font-mono text-[10px] text-muted-foreground/80">
                        <Layers className="size-3" />
                        {meta.devHint}
                      </div>
                    )}
                  </div>
                </td>
                {matrix.brands.map((brand) => {
                  const cell = matrix.cells[cap]?.[brand.id];
                  const obsList = cell?.observations || [];
                  const visibleObs = selectVisibleObservations(
                    obsList,
                    devMode,
                  );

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
                          className="-m-1.5 w-full cursor-pointer space-y-2.5 rounded-lg p-1.5 text-left transition-colors hover:bg-muted/50"
                        >
                          {visibleObs.map((obs) => {
                            const statusDisplay = getStatusDisplay(
                              obs.status,
                              devMode,
                            );
                            const billingUncertain =
                              isPaidAdsBillingUncertain(obs);
                            return (
                              <div
                                key={obs.id}
                                className="space-y-1.5 border-b border-border/50 pb-2 last:border-b-0 last:pb-0"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-1.5">
                                  <div className="flex flex-wrap items-center gap-1">
                                    <NotraStatusBadge
                                      status={statusDisplay.badgeStatus}
                                      label={statusDisplay.label}
                                    />
                                    {billingUncertain && (
                                      <NotraStatusBadge
                                        status="uncertain"
                                        label="Billing pending check"
                                      />
                                    )}
                                  </div>
                                  {devMode && (
                                    <span className="max-w-[130px] truncate font-mono text-[10px] text-muted-foreground">
                                      {obs.provider} · {obs.latencyMs}ms
                                    </span>
                                  )}
                                </div>
                                {renderObservationSummary(obs, devMode)}
                                {obs.links[0] && (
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
