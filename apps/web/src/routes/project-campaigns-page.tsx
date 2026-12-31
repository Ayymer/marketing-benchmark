import {
  type AnalyzedCampaign,
  type BrandInput,
  CAMPAIGN_CHANNELS,
  type CampaignChannel,
  type CampaignPortfolioSummary,
  type CampaignSortKey,
  formatCompactNumber,
} from "@perca/core/shared";
import { useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
  ArrowUpRight,
  ExternalLink,
  Filter,
  Megaphone,
  Sparkles,
} from "lucide-react";
import * as React from "react";
import { useAuth } from "../auth/auth-context";
import {
  NotraButton,
  NotraEmpty,
  NotraSkeleton,
  NotraStatusBadge,
} from "../components/notra/primitives";
import { SafeExternalLink } from "../components/workspace/brand-tabs/shared";
import { useOptionalProjectWorkspace } from "../components/workspace/project-workspace-context";
import { ScopedPreviewImage } from "../components/workspace/scoped-preview-image";
import { apiFetchJson } from "../lib/api-client";
import { useAppFetch } from "../lib/fetch-context";
import { queryKeys } from "../lib/query-keys";

export interface ProjectCampaignMediaRef {
  assetId: string;
  localUrl: string;
  sourceUrl: string;
  mediaKind: "image" | "thumbnail" | "video";
}

export interface ProjectCampaignGalleryItem extends AnalyzedCampaign {
  brandId: string;
  brandName: string;
  brandDomain: string;
  cachedMedia?: ProjectCampaignMediaRef[];
}

export interface ProjectCampaignsResponse {
  projectId: string;
  totalCount: number;
  portfolioSummary?: CampaignPortfolioSummary;
  campaigns: ProjectCampaignGalleryItem[];
}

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

/**
 * P0.1: Select ONLY decodable image stills or thumbnails for campaign gallery previews
 * (never feed a cached video stream `mediaKind === "video"` into `<img>`).
 */
export function selectCampaignImagePreviewSrc(
  item: ProjectCampaignGalleryItem,
): string | null {
  const cachedStill = item.cachedMedia?.find(
    (m) => m.mediaKind === "image" && m.localUrl?.trim(),
  );
  if (cachedStill?.localUrl?.trim()) return cachedStill.localUrl.trim();

  const cachedThumb = item.cachedMedia?.find(
    (m) => m.mediaKind === "thumbnail" && m.localUrl?.trim(),
  );
  if (cachedThumb?.localUrl?.trim()) return cachedThumb.localUrl.trim();

  const firstAd = item.campaign.ads?.[0];
  if (firstAd?.cachedImageUrls?.[0]?.trim()) {
    return firstAd.cachedImageUrls[0].trim();
  }
  if (firstAd?.cachedThumbnailUrl?.trim()) {
    return firstAd.cachedThumbnailUrl.trim();
  }

  const stillPreview = item.previewMedia?.find(
    (m) => !m.isVideo && m.url?.trim(),
  );
  if (stillPreview?.url?.trim()) return stillPreview.url.trim();

  if (firstAd?.imageUrls?.[0]?.trim()) {
    return firstAd.imageUrls[0].trim();
  }
  if (firstAd?.videoPreviewUrl?.trim()) {
    return firstAd.videoPreviewUrl.trim();
  }

  return null;
}

export interface ProjectCampaignsPageProps {
  projectId?: string;
  workspaceId?: string | null;
  brands?: BrandInput[];
  onOpenCampaign?: (brandId: string, campaignId: string) => void;
  fetch?: typeof globalThis.fetch;
}

export function ProjectCampaignsPage({
  projectId: explicitProjectId,
  workspaceId: explicitWorkspaceId,
  brands: explicitBrands,
  onOpenCampaign,
  fetch: customFetch,
}: ProjectCampaignsPageProps = {}) {
  const ctx = useOptionalProjectWorkspace();
  const auth = useAuth();
  const router = useRouter({ warn: false });
  const appFetch = useAppFetch(customFetch ?? ctx?.fetch);

  const projectId = explicitProjectId ?? ctx?.projectId ?? "";
  const workspaceId =
    explicitWorkspaceId !== undefined
      ? explicitWorkspaceId
      : (ctx?.workspaceId ?? auth.activeWorkspaceId);
  const brands = explicitBrands ?? ctx?.detail?.brands ?? [];

  const [brandFilter, setBrandFilter] = React.useState<string>("");
  const [channelFilter, setChannelFilter] = React.useState<string>("");
  const [statusFilter, setStatusFilter] = React.useState<string>("");
  const [sortBy, setSortBy] = React.useState<CampaignSortKey>("recent");

  const scopeKey = `${workspaceId ?? "__unbound__"}::${projectId}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset filters on scope transition
  React.useEffect(() => {
    setBrandFilter("");
    setChannelFilter("");
    setStatusFilter("");
    setSortBy("recent");
  }, [scopeKey]);

  const queryFilters = React.useMemo(
    () => ({
      brandId: brandFilter || undefined,
      channel: channelFilter || undefined,
      status: statusFilter || undefined,
      sortBy,
    }),
    [brandFilter, channelFilter, statusFilter, sortBy],
  );

  const campaignsQuery = useQuery({
    queryKey: workspaceId
      ? queryKeys.projects.campaigns(workspaceId, projectId, queryFilters)
      : ["ws", "__none__", "projects", projectId, "campaigns", queryFilters],
    enabled: Boolean(workspaceId && projectId),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      if (brandFilter) params.set("brandId", brandFilter);
      if (channelFilter) params.set("channel", channelFilter);
      if (statusFilter) params.set("status", statusFilter);
      if (sortBy) params.set("sortBy", sortBy);
      const qs = params.toString();
      return apiFetchJson<ProjectCampaignsResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/campaigns${qs ? `?${qs}` : ""}`,
        {
          method: "GET",
          workspaceId,
          signal,
          fetch: appFetch,
        },
      );
    },
  });

  const handleOpenCampaign = (brandId: string, campaignId: string) => {
    if (onOpenCampaign) {
      onOpenCampaign(brandId, campaignId);
      return;
    }
    if (ctx) {
      ctx.onNavigateBrand(brandId, "campaigns", {
        highlightCampaign: campaignId,
      });
      return;
    }
    if (router && projectId) {
      void router.navigate({
        to: "/projects/$projectId/brands/$brandId/$tab" as never,
        params: {
          projectId,
          brandId,
          tab: "campaigns",
        } as never,
        search: { highlightCampaign: campaignId } as never,
      });
    }
  };

  const data = campaignsQuery.data;
  const campaigns = data?.campaigns ?? [];
  const summary = data?.portfolioSummary;

  return (
    <div className="space-y-5" data-testid="project-campaigns-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">
            Cross-Brand Campaigns Gallery
          </h3>
          <p className="text-xs text-muted-foreground">
            Compare paid ad clusters and omnichannel activations across all
            brands in this benchmark.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <Filter className="size-3.5" />
            Filters:
          </span>

          <select
            aria-label="Filter campaigns by brand"
            value={brandFilter}
            onChange={(e) => setBrandFilter(e.target.value)}
            className="rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
          >
            <option value="">All Brands</option>
            {brands.map((brand) => (
              <option key={brand.id} value={brand.id}>
                {brand.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter campaigns by channel"
            value={channelFilter}
            onChange={(e) => setChannelFilter(e.target.value)}
            className="rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
          >
            <option value="">All Channels</option>
            {CAMPAIGN_CHANNELS.map((ch) => (
              <option key={ch} value={ch}>
                {CHANNEL_LABELS[ch] ?? ch}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter campaigns by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
          >
            <option value="">All Statuses</option>
            <option value="active">Active</option>
            <option value="draft">Draft</option>
            <option value="paused">Paused</option>
            <option value="ended">Ended</option>
          </select>

          <select
            aria-label="Sort campaigns"
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as CampaignSortKey)}
            className="rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
          >
            <option value="recent">Most Recent</option>
            <option value="variants">Most Variants</option>
            <option value="longevity">Longest Running</option>
            <option value="eu_reach">Highest EU Reach</option>
          </select>
        </div>
      </div>

      {summary && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-xl border border-border bg-card p-3">
            <p className="text-[11px] text-muted-foreground">Total Campaigns</p>
            <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
              {data?.totalCount ?? summary.totalCampaignCount}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3">
            <p className="text-[11px] text-muted-foreground">Active</p>
            <p className="mt-1 text-lg font-semibold tabular-nums text-emerald-700">
              {summary.activeCampaignCount}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3">
            <p className="text-[11px] text-muted-foreground">
              Creative Variants
            </p>
            <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
              {summary.uniqueCreativeCount}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-card p-3">
            <p className="text-[11px] text-muted-foreground">
              Observed EU Reach
            </p>
            <p className="mt-1 text-lg font-semibold tabular-nums text-foreground">
              {summary.totalEuReach != null && summary.totalEuReach > 0
                ? formatCompactNumber(summary.totalEuReach)
                : "—"}
            </p>
          </div>
        </div>
      )}

      {campaignsQuery.isLoading ? (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          <NotraSkeleton className="h-44 w-full" radius="xl" />
          <NotraSkeleton className="h-44 w-full" radius="xl" />
          <NotraSkeleton className="h-44 w-full" radius="xl" />
        </div>
      ) : campaignsQuery.isError ? (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive"
        >
          {campaignsQuery.error instanceof Error
            ? campaignsQuery.error.message
            : "Failed to load project campaigns."}
        </div>
      ) : campaigns.length === 0 ? (
        <div className="rounded-xl border border-border bg-card">
          <NotraEmpty
            icon={<Megaphone className="size-5 text-primary" />}
            title="No campaigns found"
            description="Import ads or create campaign folders under a brand workspace to populate the cross-brand gallery."
            actions={
              brandFilter || channelFilter || statusFilter ? (
                <NotraButton
                  variant="secondary"
                  onClick={() => {
                    setBrandFilter("");
                    setChannelFilter("");
                    setStatusFilter("");
                  }}
                >
                  Clear Filters
                </NotraButton>
              ) : undefined
            }
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
          {campaigns.map((item) => {
            const c = item.campaign;
            const channelLabel =
              CHANNEL_LABELS[c.channel as CampaignChannel] ?? c.channel;
            const previewSrc = selectCampaignImagePreviewSrc(item);
            const euReach = item.euTotalReach ?? 0;

            return (
              <article
                key={c.id}
                data-testid={`project-campaign-card-${c.id}`}
                className="flex flex-col justify-between gap-3 rounded-xl border border-border bg-card p-4 shadow-2xs transition-colors hover:border-primary/30"
              >
                <div className="space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="inline-flex items-center gap-1 rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-800">
                        {item.brandName}
                      </span>
                      <h4 className="mt-1.5 line-clamp-2 text-sm font-semibold text-foreground">
                        {c.name}
                      </h4>
                    </div>
                    <NotraStatusBadge
                      status={c.status === "active" ? "ok" : "unavailable"}
                      label={c.status}
                    />
                  </div>

                  {previewSrc && (
                    <div className="overflow-hidden rounded-lg border border-border/70 bg-muted/30">
                      <ScopedPreviewImage
                        src={previewSrc}
                        alt={c.name}
                        workspaceId={workspaceId}
                        scopeKey={scopeKey}
                        fetch={appFetch}
                        className="h-32 w-full object-cover"
                      />
                    </div>
                  )}

                  {c.keyMessage && (
                    <p className="line-clamp-3 text-xs text-muted-foreground">
                      {c.keyMessage}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 font-medium text-foreground">
                      {channelLabel}
                    </span>
                    <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 tabular-nums">
                      {item.uniqueCreativeCount || c.ads?.length || 0} variants
                    </span>
                    {item.longevity?.daysLive != null && (
                      <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 tabular-nums">
                        {item.longevity.daysLive}d live
                      </span>
                    )}
                    {euReach > 0 && (
                      <span className="inline-flex items-center gap-1 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 tabular-nums text-emerald-800">
                        <Sparkles className="size-2.5" />
                        {formatCompactNumber(euReach)} EU reach
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-3">
                  {c.landingUrl ? (
                    <SafeExternalLink
                      href={c.landingUrl}
                      className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                    >
                      Landing page
                      <ExternalLink className="size-3" />
                    </SafeExternalLink>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">
                      {item.brandDomain}
                    </span>
                  )}

                  <NotraButton
                    variant="secondary"
                    size="sm"
                    onClick={() => handleOpenCampaign(item.brandId, c.id)}
                  >
                    Inspect in Brand
                    <ArrowUpRight className="size-3" />
                  </NotraButton>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
