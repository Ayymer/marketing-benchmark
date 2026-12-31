import {
  BRAND_CATEGORY_TABS,
  type BrandCategoryTabId,
  type BrandInput,
  type BrandTrendPoint,
  formatUrlForDisplay,
  type HomepageMessagingDiff,
  type ObservationRecord,
} from "@perca/core/shared";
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
  Sparkles,
  Tag,
  TrendingUp,
} from "lucide-react";
import * as React from "react";
import { NotraButton, NotraEmpty, NotraSkeleton } from "../notra/primitives";
import { asPaidAds } from "./brand-tabs/adapters";
import { BrandSettingsPanel } from "./brand-tabs/brand-settings-panel";
import { BrandCompanyTab } from "./brand-tabs/company-tab";
import { BrandOverviewTab } from "./brand-tabs/overview-tab";
import { BrandProductTab } from "./brand-tabs/product-tab";
import { SafeExternalLink } from "./brand-tabs/shared";

export type BrandWorkspaceLazyTabId =
  "branding" | "campaigns" | "offers" | "external" | "security";

export interface BrandWorkspaceTabSlotContext {
  workspaceId?: string | null;
  projectId: string;
  brand: BrandInput;
  effectiveStartUrl: string;
  observations: ObservationRecord[];
  messagingObs?: ObservationRecord;
  companyObs?: ObservationRecord;
  appObs?: ObservationRecord;
  trustObs?: ObservationRecord;
  offersObs?: ObservationRecord;
  adsSnapshotObs?: ObservationRecord;
  adsLinksObs?: ObservationRecord;
  highlightedCampaignId: string | null;
  highlightedOfferId: string | null;
  devMode: boolean;
  canWrite: boolean;
  isOwner: boolean;
  onOpenSettings: () => void;
  onOpenImportAds: () => void;
  onJumpToCampaign: (campaignId: string) => void;
  onJumpToOffer: (offerId: string) => void;
}

export type BrandWorkspaceTabSlotRenderer = (
  ctx?: BrandWorkspaceTabSlotContext,
) => React.ReactNode;

const TAB_ICONS: Record<
  BrandCategoryTabId,
  React.ComponentType<{ className?: string }>
> = {
  overview: TrendingUp,
  branding: Palette,
  campaigns: Megaphone,
  offers: Tag,
  product: Smartphone,
  external: Newspaper,
  security: Shield,
  company: Building2,
};

function isLazyTabId(tab: BrandCategoryTabId): tab is BrandWorkspaceLazyTabId {
  return (
    tab === "branding" ||
    tab === "campaigns" ||
    tab === "offers" ||
    tab === "external" ||
    tab === "security"
  );
}

function LazyTabFallback({ label }: { label: string }) {
  return (
    <div
      data-testid="brand-tab-suspense-fallback"
      className="space-y-3 rounded-xl border border-border bg-card p-5"
    >
      <NotraSkeleton className="h-5 w-48" />
      <NotraSkeleton className="h-24 w-full" />
      <p className="text-xs text-muted-foreground">Loading {label}...</p>
    </div>
  );
}

export interface BrandWorkspaceProps {
  workspaceId?: string | null;
  projectId: string;
  projectName: string;
  brand: BrandInput;
  observations: ObservationRecord[];
  trends: BrandTrendPoint[];
  messagingDiff: HomepageMessagingDiff | null;
  activeTab: BrandCategoryTabId;
  onTabChange: (tab: BrandCategoryTabId) => void;
  /** Optional URL-synced highlighted campaign ID (e.g. `?highlightCampaign=`). */
  highlightCampaignId?: string | null;
  /** Optional URL-synced highlighted offer ID (e.g. `?highlightOffer=`). */
  highlightOfferId?: string | null;
  onJumpToCampaign?: (campaignId: string) => void;
  onJumpToOffer?: (offerId: string) => void;
  devMode: boolean;
  isRunning: boolean;
  /** Default-deny: must be explicitly `true` (owner/editor) for mutating actions. */
  canWrite?: boolean;
  /** Default-deny: must be explicitly `true` (owner) for Treg / credentialed actions. */
  isOwner?: boolean;
  onBackToProject: () => void;
  onRefreshData: () => void;
  onOpenImportAds: () => void;
  onOverridesSaved: () => Promise<void> | void;
  /**
   * Typed slot map for Wave 3/4 lazy-loaded tabs (`chunk-branding`, `chunk-offers`,
   * `chunk-campaigns`, `external`, `security`). Rendered inside `<React.Suspense>`.
   */
  renderTab?: Partial<
    Record<BrandWorkspaceLazyTabId, BrandWorkspaceTabSlotRenderer>
  >;
  /** Optional fetch override for tests. */
  fetch?: typeof globalThis.fetch;
}

export function BrandWorkspace({
  workspaceId,
  projectId,
  projectName,
  brand,
  observations,
  trends,
  messagingDiff,
  activeTab,
  onTabChange,
  highlightCampaignId,
  highlightOfferId,
  onJumpToCampaign,
  onJumpToOffer,
  devMode,
  isRunning,
  canWrite = false,
  isOwner = false,
  onBackToProject,
  onRefreshData,
  onOpenImportAds,
  onOverridesSaved,
  renderTab,
  fetch: customFetch,
}: BrandWorkspaceProps) {
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [localHighlightedCampaignId, setLocalHighlightedCampaignId] =
    React.useState<string | null>(null);
  const [localHighlightedOfferId, setLocalHighlightedOfferId] = React.useState<
    string | null
  >(null);
  const tabRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const scopeKey = `${workspaceId === undefined ? "__active__" : (workspaceId ?? "__null__")}::${projectId}::${brand.id}`;

  // Reset local transient UI state whenever workspace, project, or brand changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scope reset
  React.useEffect(() => {
    setSettingsOpen(false);
    setLocalHighlightedCampaignId(null);
    setLocalHighlightedOfferId(null);
  }, [scopeKey]);

  // Close settings panel if write permissions are revoked.
  React.useEffect(() => {
    if (!canWrite) {
      setSettingsOpen(false);
    }
  }, [canWrite]);

  const effectiveHighlightedCampaignId =
    highlightCampaignId !== undefined
      ? highlightCampaignId
      : localHighlightedCampaignId;
  const effectiveHighlightedOfferId =
    highlightOfferId !== undefined ? highlightOfferId : localHighlightedOfferId;

  function handleJumpToCampaign(campaignId: string) {
    setLocalHighlightedCampaignId(campaignId);
    if (onJumpToCampaign) {
      onJumpToCampaign(campaignId);
    } else {
      onTabChange("campaigns");
    }
  }

  function handleJumpToOffer(offerId: string) {
    setLocalHighlightedOfferId(offerId);
    if (onJumpToOffer) {
      onJumpToOffer(offerId);
    } else {
      onTabChange("offers");
    }
  }

  // Extract latest observations by capability (null-safe adapters guard empty typedValue)
  const messagingObs = observations.find(
    (o) => o.capability === "homepage_messaging",
  );
  const companyObs = observations.find(
    (o) => o.capability === "company_identity",
  );
  const appObs = observations.find((o) => o.capability === "mobile_app");
  const trustObs = observations.find((o) => o.capability === "comms_martech");
  const offersObs = observations.find((o) => o.capability === "offers_pricing");
  const adsObservations = observations.filter(
    (o) => o.capability === "paid_ads",
  );
  const adsSnapshotObs = adsObservations.find(
    (o) => asPaidAds(o).mode === "advertiser_snapshot",
  );
  const adsLinksObs = adsObservations.find(
    (o) => asPaidAds(o).mode === "link_only",
  );

  function handleTabKeyDown(
    e: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    const count = BRAND_CATEGORY_TABS.length;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (index + 1) % count;
    else if (e.key === "ArrowLeft") nextIdx = (index - 1 + count) % count;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = count - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      const targetTab = BRAND_CATEGORY_TABS[nextIdx];
      if (targetTab) {
        onTabChange(targetTab.id);
        tabRefs.current[nextIdx]?.focus();
      }
    }
  }

  const effectiveStartUrl =
    brand.overrides.entryUrl?.trim() || `https://${brand.domain}/`;

  const slotContext: BrandWorkspaceTabSlotContext = {
    workspaceId,
    projectId,
    brand,
    effectiveStartUrl,
    observations,
    messagingObs,
    companyObs,
    appObs,
    trustObs,
    offersObs,
    adsSnapshotObs,
    adsLinksObs,
    highlightedCampaignId: effectiveHighlightedCampaignId,
    highlightedOfferId: effectiveHighlightedOfferId,
    devMode,
    canWrite,
    isOwner,
    onOpenSettings: () => {
      if (canWrite) setSettingsOpen(true);
    },
    onOpenImportAds,
    onJumpToCampaign: handleJumpToCampaign,
    onJumpToOffer: handleJumpToOffer,
  };

  const activeTabMeta = BRAND_CATEGORY_TABS.find((t) => t.id === activeTab);

  return (
    <div className="space-y-5">
      {/* Breadcrumb + Brand Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <button
              type="button"
              onClick={onBackToProject}
              className="inline-flex cursor-pointer items-center gap-1 transition-colors hover:text-foreground"
            >
              <ArrowLeft className="size-3" />
              {projectName}
            </button>
            <ChevronRight className="size-3 opacity-60" />
            <span className="font-medium text-foreground">{brand.name}</span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex size-9 items-center justify-center rounded-xl bg-indigo-600 text-sm font-bold text-white shadow-xs">
              {brand.name.slice(0, 1).toUpperCase()}
            </div>
            <div>
              <h2 className="text-xl font-semibold leading-tight tracking-tight text-foreground">
                {brand.name}
              </h2>
              <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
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

        {canWrite && (
          <div className="flex flex-wrap items-center gap-2">
            <NotraButton
              variant={settingsOpen ? "primary" : "secondary"}
              onClick={() => setSettingsOpen((v) => !v)}
            >
              <SlidersHorizontal className="size-3.5" />
              Brand Settings
            </NotraButton>
            <NotraButton
              variant="primary"
              onClick={onRefreshData}
              disabled={isRunning}
            >
              <RefreshCw
                className={`size-3.5 ${isRunning ? "animate-spin" : ""}`}
              />
              {isRunning ? "Refreshing..." : "Refresh Data"}
            </NotraButton>
          </div>
        )}
      </div>

      {/* Inline Brand Settings / Overrides Panel */}
      {canWrite && settingsOpen && (
        <BrandSettingsPanel
          workspaceId={workspaceId}
          projectId={projectId}
          brand={brand}
          canWrite={canWrite}
          isOwner={isOwner}
          onClose={() => setSettingsOpen(false)}
          onOverridesSaved={onOverridesSaved}
          fetch={customFetch}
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
              className={`inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-2 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                isActive
                  ? "bg-primary text-primary-foreground shadow-2xs"
                  : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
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
            messagingDiff={messagingDiff}
            messagingObs={messagingObs}
            appObs={appObs}
            offersObs={offersObs}
            adsSnapshotObs={adsSnapshotObs}
            adsLinksObs={adsLinksObs}
            devMode={devMode}
            isRunning={isRunning}
            canWrite={canWrite}
            onTabChange={onTabChange}
            onRefreshData={onRefreshData}
          />
        )}

        {activeTab === "product" && (
          <BrandProductTab
            workspaceId={workspaceId}
            projectId={projectId}
            brand={brand}
            effectiveStartUrl={effectiveStartUrl}
            messagingObs={messagingObs}
            appObs={appObs}
            devMode={devMode}
            canWrite={canWrite}
            onOpenSettings={() => {
              if (canWrite) setSettingsOpen(true);
            }}
            fetch={customFetch}
          />
        )}

        {activeTab === "company" && (
          <BrandCompanyTab
            brand={brand}
            companyObs={companyObs}
            trustObs={trustObs}
            observations={observations}
            devMode={devMode}
            canWrite={canWrite}
            onOpenSettings={() => {
              if (canWrite) setSettingsOpen(true);
            }}
          />
        )}

        {isLazyTabId(activeTab) && (
          <React.Suspense
            fallback={
              <LazyTabFallback label={activeTabMeta?.label || activeTab} />
            }
          >
            {renderTab?.[activeTab] ? (
              renderTab[activeTab]?.(slotContext)
            ) : (
              <div
                data-testid={`brand-tab-slot-fallback-${activeTab}`}
                className="rounded-xl border border-border bg-card"
              >
                <NotraEmpty
                  icon={<Sparkles className="size-5 text-primary" />}
                  title={`${activeTabMeta?.label || activeTab} view not connected`}
                  description={`Provide a "${activeTab}" renderer via BrandWorkspace's renderTab slot map to display ${brand.name}'s ${activeTabMeta?.label || activeTab} workspace.`}
                />
              </div>
            )}
          </React.Suspense>
        )}
      </div>
    </div>
  );
}
