import {
  BRAND_CATEGORY_TABS,
  type BrandCategoryTabId,
  capabilityToBrandTab,
  type ObservationRecord,
} from "@perca/core/shared";
import { Outlet, useRouterState } from "@tanstack/react-router";
import * as React from "react";
import { NotraEmpty } from "../components/notra/primitives";
import { BenchmarkWorkspace } from "../components/workspace/benchmark-workspace";
import {
  BrandWorkspace,
  type BrandWorkspaceLazyTabId,
  type BrandWorkspaceTabSlotRenderer,
} from "../components/workspace/brand-workspace";
import { CapabilityMatrixView } from "../components/workspace/capability-matrix";
import { MessagingDiffView } from "../components/workspace/messaging-diff-view";
import { ProjectPriceChart } from "../components/workspace/project-price-chart";
import {
  type ProjectSubTabId,
  useProjectWorkspace,
} from "../components/workspace/project-workspace-context";
import { ProjectTrendsPreview } from "../components/workspace/trend-charts";

// Clean React.lazy dynamic imports targeting Rollup manualChunks (`chunk-branding`, `chunk-offers`, `chunk-campaigns`)
const LazyBrandBrandingTab = React.lazy(() =>
  import("../components/workspace/brand-tabs/branding-tab").then((m) => ({
    default: m.BrandBrandingTab,
  })),
);
const LazyBrandCampaignsTab = React.lazy(() =>
  import("../components/workspace/brand-tabs/campaigns-tab").then((m) => ({
    default: m.BrandCampaignsTab,
  })),
);
const LazyBrandOffersTab = React.lazy(() =>
  import("../components/workspace/brand-tabs/offers-tab").then((m) => ({
    default: m.BrandOffersTab,
  })),
);
const LazyBrandExternalTab = React.lazy(() =>
  import("../components/workspace/brand-tabs/external-tab").then((m) => ({
    default: m.BrandExternalTab,
  })),
);
const LazyBrandSecurityTab = React.lazy(() =>
  import("../components/workspace/brand-tabs/security-tab").then((m) => ({
    default: m.BrandSecurityTab,
  })),
);

const VALID_BRAND_TAB_IDS = new Set<string>(
  BRAND_CATEGORY_TABS.map((t) => t.id),
);

export function normalizeBrandTabId(
  raw: string | undefined,
): BrandCategoryTabId {
  if (raw && VALID_BRAND_TAB_IDS.has(raw)) {
    return raw as BrandCategoryTabId;
  }
  return "overview";
}

function resolveProjectLocationInfo(pathname: string): {
  activeSubTab: ProjectSubTabId;
  activeBrandId: string | null;
} {
  const brandMatch = /^\/projects\/[^/]+\/brands\/([^/]+)/.exec(pathname);
  if (brandMatch?.[1]) {
    let decodedBrandId = brandMatch[1];
    try {
      decodedBrandId = decodeURIComponent(brandMatch[1]);
    } catch {
      // keep raw segment
    }
    return { activeSubTab: "overview", activeBrandId: decodedBrandId };
  }

  const subMatch = /^\/projects\/[^/]+\/([^/?#]+)/.exec(pathname);
  const seg = subMatch?.[1];
  switch (seg) {
    case "price-chart":
    case "changes":
    case "campaigns":
    case "tarifs":
    case "flows":
    case "swipe-boards":
    case "overview":
      return { activeSubTab: seg, activeBrandId: null };
    default:
      return { activeSubTab: "overview", activeBrandId: null };
  }
}

export interface ProjectLayoutProps {
  projectId: string;
  fetch?: typeof globalThis.fetch;
  children?: React.ReactNode;
}

export function ProjectLayout({
  projectId,
  fetch: customFetch,
  children,
}: ProjectLayoutProps) {
  const pathname = useRouterState({
    select: (s) => s.location.pathname,
  });
  const { activeSubTab, activeBrandId } = resolveProjectLocationInfo(pathname);

  return (
    <BenchmarkWorkspace
      activeProjectId={projectId}
      activeBrandId={activeBrandId}
      activeSubTab={activeSubTab}
      fetch={customFetch}
    >
      {children ?? <Outlet />}
    </BenchmarkWorkspace>
  );
}

export function ProjectOverviewView() {
  const {
    detail,
    devMode,
    canWrite,
    isRunning,
    onStartRefresh,
    onOpenDossier,
    onNavigateBrand,
  } = useProjectWorkspace();

  if (!detail) return null;

  const completedLayer1Runs = detail.runs.filter(
    (r) => r.layerScope === "layer1" && r.status === "completed",
  );

  return (
    <div className="space-y-5" data-testid="project-overview-view">
      {detail.runs.length > 0 && (
        <ProjectTrendsPreview
          brands={detail.brands}
          brandTrends={detail.brandTrends}
          runCount={completedLayer1Runs.length}
          onSelectBrand={(brandId) => onNavigateBrand(brandId, "overview")}
          onRefresh={() => void onStartRefresh()}
          isRunning={isRunning}
          canWrite={canWrite}
        />
      )}

      <CapabilityMatrixView
        matrix={detail.matrix}
        hasRuns={detail.runs.length > 0}
        onRunRefresh={() => void onStartRefresh()}
        isRunning={isRunning}
        devMode={devMode}
        canWrite={canWrite}
        onSelectBrand={(brand, cap) => {
          onNavigateBrand(brand.id, capabilityToBrandTab(cap));
        }}
        onOpenDossier={(brand) => onOpenDossier(brand)}
      />
    </div>
  );
}

export function ProjectPriceChartView() {
  const { workspaceId, detail, canWrite, onNavigateBrand } =
    useProjectWorkspace();

  if (!detail) return null;

  return (
    <div data-testid="project-price-chart-view">
      <ProjectPriceChart
        projectId={detail.project.id}
        workspaceId={workspaceId}
        brands={detail.brands}
        canWrite={canWrite}
        onSelectBrand={(brandId) => onNavigateBrand(brandId, "offers")}
      />
    </div>
  );
}

export function ProjectChangesView() {
  const {
    detail,
    devMode,
    canWrite,
    isRunning,
    onStartRefresh,
    onNavigateBrand,
  } = useProjectWorkspace();

  if (!detail) return null;

  const completedLayer1Runs = detail.runs.filter(
    (r) => r.layerScope === "layer1" && r.status === "completed",
  );

  return (
    <div data-testid="project-changes-view">
      <MessagingDiffView
        diffs={detail.messagingDiffs}
        beforeRunId={detail.beforeRunId}
        afterRunId={detail.afterRunId}
        layer1RunCount={completedLayer1Runs.length}
        onRunSecond={() => void onStartRefresh()}
        isRunning={isRunning}
        devMode={devMode}
        canWrite={canWrite}
        onOpenBrand={(brandId) => onNavigateBrand(brandId, "branding")}
      />
    </div>
  );
}

export interface ProjectBrandTabViewProps {
  brandId: string;
  tab: string;
  highlightCampaign?: string;
  highlightOffer?: string;
}

export function ProjectBrandTabView({
  brandId,
  tab,
  highlightCampaign,
  highlightOffer,
}: ProjectBrandTabViewProps) {
  const {
    workspaceId,
    detail,
    devMode,
    canWrite,
    isOwner,
    isRunning,
    onStartRefresh,
    onOpenImportAds,
    onOverridesSaved,
    onNavigateBrand,
    onNavigateProjectTab,
    fetch: customFetch,
  } = useProjectWorkspace();

  const normalizedTab = normalizeBrandTabId(tab);
  const brand = detail?.brands.find((b) => b.id === brandId) ?? null;

  const observations: ObservationRecord[] = React.useMemo(() => {
    if (!detail || !brand) return [];
    const list: ObservationRecord[] = [];
    for (const cap of detail.matrix.capabilities) {
      const cell = detail.matrix.cells[cap]?.[brand.id];
      if (cell) list.push(...cell.observations);
    }
    return list;
  }, [detail, brand]);

  const messagingDiff = React.useMemo(() => {
    if (!detail || !brand) return null;
    return detail.messagingDiffs.find((d) => d.brandId === brand.id) ?? null;
  }, [detail, brand]);

  const renderTab = React.useMemo<
    Partial<Record<BrandWorkspaceLazyTabId, BrandWorkspaceTabSlotRenderer>>
  >(
    () => ({
      branding: (slotCtx) =>
        slotCtx ? (
          <LazyBrandBrandingTab
            workspaceId={slotCtx.workspaceId}
            projectId={slotCtx.projectId}
            brand={slotCtx.brand}
            canWrite={slotCtx.canWrite}
            effectiveStartUrl={slotCtx.effectiveStartUrl}
            messagingObs={slotCtx.messagingObs}
            adsSnapshotObs={slotCtx.adsSnapshotObs}
            devMode={slotCtx.devMode}
            onOpenSettings={slotCtx.onOpenSettings}
          />
        ) : null,
      campaigns: (slotCtx) =>
        slotCtx ? (
          <LazyBrandCampaignsTab
            workspaceId={slotCtx.workspaceId}
            projectId={slotCtx.projectId}
            brand={slotCtx.brand}
            canWrite={slotCtx.canWrite}
            isOwner={slotCtx.isOwner}
            adsLinksObs={slotCtx.adsLinksObs}
            adsSnapshotObs={slotCtx.adsSnapshotObs}
            highlightCampaignId={slotCtx.highlightedCampaignId}
            highlightedCampaignId={slotCtx.highlightedCampaignId}
            devMode={slotCtx.devMode}
            onOpenImportAds={slotCtx.onOpenImportAds}
            onJumpToOffer={slotCtx.onJumpToOffer}
          />
        ) : null,
      offers: (slotCtx) =>
        slotCtx ? (
          <LazyBrandOffersTab
            workspaceId={slotCtx.workspaceId}
            projectId={slotCtx.projectId}
            brand={slotCtx.brand}
            canWrite={slotCtx.canWrite}
            offersObs={slotCtx.offersObs}
            highlightOfferId={slotCtx.highlightedOfferId}
            highlightedOfferId={slotCtx.highlightedOfferId}
            devMode={slotCtx.devMode}
            onOpenSettings={slotCtx.onOpenSettings}
            onJumpToCampaign={slotCtx.onJumpToCampaign}
          />
        ) : null,
      external: (slotCtx) =>
        slotCtx ? (
          <LazyBrandExternalTab
            workspaceId={slotCtx.workspaceId}
            projectId={slotCtx.projectId}
            brand={slotCtx.brand}
            canWrite={slotCtx.canWrite}
          />
        ) : null,
      security: (slotCtx) =>
        slotCtx ? (
          <LazyBrandSecurityTab
            workspaceId={slotCtx.workspaceId}
            projectId={slotCtx.projectId}
            brand={slotCtx.brand}
            canWrite={slotCtx.canWrite}
            trustObs={slotCtx.trustObs}
            devMode={slotCtx.devMode}
          />
        ) : null,
    }),
    [],
  );

  if (!detail) return null;

  if (!brand) {
    return (
      <div
        className="rounded-xl border border-border bg-card"
        data-testid="brand-not-found"
      >
        <NotraEmpty
          title="Brand not found"
          description="This brand does not exist in the current project."
          actions={
            <button
              type="button"
              onClick={() => onNavigateProjectTab("overview")}
              className="cursor-pointer rounded-lg bg-primary px-4 py-2 text-xs font-medium text-primary-foreground"
            >
              Back to Project Overview
            </button>
          }
        />
      </div>
    );
  }

  return (
    <div data-testid="project-brand-tab-view">
      <BrandWorkspace
        workspaceId={workspaceId}
        projectId={detail.project.id}
        projectName={detail.project.name}
        brand={brand}
        observations={observations}
        trends={detail.brandTrends[brand.id] ?? []}
        messagingDiff={messagingDiff}
        activeTab={normalizedTab}
        onTabChange={(nextTab) => onNavigateBrand(brand.id, nextTab)}
        highlightCampaignId={highlightCampaign ?? null}
        highlightOfferId={highlightOffer ?? null}
        onJumpToCampaign={(campaignId) =>
          onNavigateBrand(brand.id, "campaigns", {
            highlightCampaign: campaignId,
          })
        }
        onJumpToOffer={(offerId) =>
          onNavigateBrand(brand.id, "offers", {
            highlightOffer: offerId,
          })
        }
        devMode={devMode}
        isRunning={isRunning}
        canWrite={canWrite}
        isOwner={isOwner}
        onBackToProject={() => onNavigateProjectTab("overview")}
        onRefreshData={() => void onStartRefresh()}
        onOpenImportAds={() => onOpenImportAds(brand.id)}
        onOverridesSaved={onOverridesSaved}
        renderTab={renderTab}
        fetch={customFetch}
      />
    </div>
  );
}
