"use client";

import * as React from "react";
import {
  ArrowLeft,
  Building2,
  ChevronRight,
  ExternalLink,
  Globe,
  Megaphone,
  Newspaper,
  Palette,
  RefreshCw,
  Shield,
  SlidersHorizontal,
  Smartphone,
  Tag,
  TrendingUp,
} from "lucide-react";
import { NotraButton } from "@/components/notra/primitives";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import type { BrandTrendPoint } from "@/lib/projects/service";
import type { HomepageMessagingDiff } from "@/lib/diff/engine";
import {
  BRAND_CATEGORY_TABS,
  formatUrlForDisplay,
  type BrandCategoryTabId,
} from "@/lib/ui/labels";
import { asPaidAds } from "./brand-tabs/adapters";
import { SafeExternalLink } from "./brand-tabs/shared";
import { BrandSettingsPanel } from "./brand-tabs/brand-settings-panel";
import { BrandOverviewTab } from "./brand-tabs/overview-tab";
import { BrandBrandingTab } from "./brand-tabs/branding-tab";
import { BrandCampaignsTab } from "./brand-tabs/campaigns-tab";
import { BrandOffersTab } from "./brand-tabs/offers-tab";
import { BrandProductTab } from "./brand-tabs/product-tab";
import { BrandExternalTab } from "./brand-tabs/external-tab";
import { BrandSecurityTab } from "./brand-tabs/security-tab";
import { BrandCompanyTab } from "./brand-tabs/company-tab";

const TAB_ICONS: Record<BrandCategoryTabId, React.ComponentType<{ className?: string }>> = {
  overview: TrendingUp,
  branding: Palette,
  campaigns: Megaphone,
  offers: Tag,
  product: Smartphone,
  external: Newspaper,
  security: Shield,
  company: Building2,
};

export function BrandWorkspace({
  projectId,
  projectName,
  brand,
  observations,
  trends,
  messagingDiff,
  activeTab,
  onTabChange,
  devMode,
  isRunning,
  onBackToProject,
  onRefreshData,
  onOpenImportAds,
  onOverridesSaved,
}: {
  projectId: string;
  projectName: string;
  brand: BrandInput;
  observations: ObservationRecord[];
  trends: BrandTrendPoint[];
  messagingDiff: HomepageMessagingDiff | null;
  activeTab: BrandCategoryTabId;
  onTabChange: (tab: BrandCategoryTabId) => void;
  devMode: boolean;
  isRunning: boolean;
  onBackToProject: () => void;
  onRefreshData: () => void;
  onOpenImportAds: () => void;
  onOverridesSaved: () => Promise<void>;
}) {
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [highlightedCampaignId, setHighlightedCampaignId] = React.useState<string | null>(null);
  const [highlightedOfferId, setHighlightedOfferId] = React.useState<string | null>(null);
  const tabRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  React.useEffect(() => {
    setHighlightedCampaignId(null);
    setHighlightedOfferId(null);
  }, [brand.id]);

  function handleJumpToCampaign(campaignId: string) {
    setHighlightedCampaignId(campaignId);
    onTabChange("campaigns");
  }

  function handleJumpToOffer(offerId: string) {
    setHighlightedOfferId(offerId);
    onTabChange("offers");
  }

  // Extract latest observations by capability (null-safe adapters guard empty typedValue)
  const messagingObs = observations.find((o) => o.capability === "homepage_messaging");
  const companyObs = observations.find((o) => o.capability === "company_identity");
  const appObs = observations.find((o) => o.capability === "mobile_app");
  const trustObs = observations.find((o) => o.capability === "comms_martech");
  const offersObs = observations.find((o) => o.capability === "offers_pricing");
  const adsObservations = observations.filter((o) => o.capability === "paid_ads");
  const adsSnapshotObs = adsObservations.find(
    (o) => asPaidAds(o).mode === "advertiser_snapshot"
  );
  const adsLinksObs = adsObservations.find((o) => asPaidAds(o).mode === "link_only");

  function handleTabKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, index: number) {
    const count = BRAND_CATEGORY_TABS.length;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (index + 1) % count;
    else if (e.key === "ArrowLeft") nextIdx = (index - 1 + count) % count;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = count - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      const targetTab = BRAND_CATEGORY_TABS[nextIdx];
      onTabChange(targetTab.id);
      tabRefs.current[nextIdx]?.focus();
    }
  }

  const effectiveStartUrl =
    brand.overrides.entryUrl?.trim() || `https://${brand.domain}/`;

  return (
    <div className="space-y-5">
      {/* Breadcrumb + Brand Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <button
              type="button"
              onClick={onBackToProject}
              className="inline-flex items-center gap-1 hover:text-foreground cursor-pointer transition-colors"
            >
              <ArrowLeft className="size-3" />
              {projectName}
            </button>
            <ChevronRight className="size-3 opacity-60" />
            <span className="font-medium text-foreground">{brand.name}</span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex size-9 items-center justify-center rounded-xl bg-indigo-600 text-white text-sm font-bold shadow-xs">
              {brand.name.slice(0, 1).toUpperCase()}
            </div>
            <div>
              <h2 className="text-xl font-semibold tracking-tight text-foreground leading-tight">
                {brand.name}
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground mt-0.5">
                <SafeExternalLink
                  href={effectiveStartUrl}
                  className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
                >
                  <Globe className="size-3" />
                  {formatUrlForDisplay(effectiveStartUrl)}
                  <ExternalLink className="size-2.5 opacity-70" />
                </SafeExternalLink>
                {brand.overrides.entryUrl && (
                  <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.2 text-[10px] font-medium text-indigo-700">
                    Custom Start URL
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <NotraButton
            variant={settingsOpen ? "primary" : "secondary"}
            onClick={() => setSettingsOpen((v) => !v)}
          >
            <SlidersHorizontal className="size-3.5" />
            Brand Settings
          </NotraButton>
          <NotraButton variant="primary" onClick={onRefreshData} disabled={isRunning}>
            <RefreshCw className={`size-3.5 ${isRunning ? "animate-spin" : ""}`} />
            {isRunning ? "Refreshing..." : "Refresh Data"}
          </NotraButton>
        </div>
      </div>

      {/* Inline Brand Settings / Overrides Panel */}
      {settingsOpen && (
        <BrandSettingsPanel
          projectId={projectId}
          brand={brand}
          onClose={() => setSettingsOpen(false)}
          onOverridesSaved={onOverridesSaved}
        />
      )}

      {/* 8-Category Navigation Tabs */}
      <div
        role="tablist"
        aria-label={`${brand.name} intelligence categories`}
        className="flex items-center gap-1 overflow-x-auto rounded-xl border border-border bg-card p-1 shadow-2xs"
      >
        {BRAND_CATEGORY_TABS.map((tab, index) => {
          const Icon = TAB_ICONS[tab.id];
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                tabRefs.current[index] = el;
              }}
              type="button"
              role="tab"
              id={`brand-tab-${tab.id}`}
              aria-selected={isActive}
              aria-controls={`brand-panel-${tab.id}`}
              tabIndex={isActive ? 0 : -1}
              onClick={() => onTabChange(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, index)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-medium whitespace-nowrap transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                isActive
                  ? "bg-primary text-primary-foreground shadow-2xs"
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/60"
              }`}
            >
              <Icon className="size-3.5 shrink-0" />
              <span>{tab.label}</span>
              {tab.plannedBadge && (
                <span
                  className={`rounded-full px-1.5 py-0.2 text-[9px] font-semibold ${
                    isActive
                      ? "bg-white/20 text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                  }`}
                >
                  {tab.plannedBadge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Active Category Panel */}
      <div
        role="tabpanel"
        id={`brand-panel-${activeTab}`}
        aria-labelledby={`brand-tab-${activeTab}`}
        className="space-y-5"
      >
        {activeTab === "overview" && (
          <BrandOverviewTab
            brand={brand}
            observations={observations}
            trends={trends}
            messagingObs={messagingObs}
            appObs={appObs}
            offersObs={offersObs}
            adsSnapshotObs={adsSnapshotObs}
            adsLinksObs={adsLinksObs}
            devMode={devMode}
            isRunning={isRunning}
            onTabChange={onTabChange}
            onRefreshData={onRefreshData}
          />
        )}

        {activeTab === "branding" && (
          <BrandBrandingTab
            projectId={projectId}
            brand={brand}
            effectiveStartUrl={effectiveStartUrl}
            messagingObs={messagingObs}
            adsSnapshotObs={adsSnapshotObs}
            devMode={devMode}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        )}

        {activeTab === "campaigns" && (
          <BrandCampaignsTab
            projectId={projectId}
            brand={brand}
            adsLinksObs={adsLinksObs}
            adsSnapshotObs={adsSnapshotObs}
            highlightedCampaignId={highlightedCampaignId}
            devMode={devMode}
            onOpenImportAds={onOpenImportAds}
            onJumpToOffer={handleJumpToOffer}
          />
        )}

        {activeTab === "offers" && (
          <BrandOffersTab
            projectId={projectId}
            brand={brand}
            offersObs={offersObs}
            highlightedOfferId={highlightedOfferId}
            devMode={devMode}
            onOpenSettings={() => setSettingsOpen(true)}
            onJumpToCampaign={handleJumpToCampaign}
          />
        )}

        {activeTab === "product" && (
          <BrandProductTab
            projectId={projectId}
            brand={brand}
            effectiveStartUrl={effectiveStartUrl}
            messagingObs={messagingObs}
            appObs={appObs}
            devMode={devMode}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        )}

        {activeTab === "external" && <BrandExternalTab brand={brand} />}

        {activeTab === "security" && (
          <BrandSecurityTab
            brand={brand}
            trustObs={trustObs}
            devMode={devMode}
          />
        )}

        {activeTab === "company" && (
          <BrandCompanyTab
            brand={brand}
            companyObs={companyObs}
            trustObs={trustObs}
            observations={observations}
            devMode={devMode}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        )}
      </div>
    </div>
  );
}
