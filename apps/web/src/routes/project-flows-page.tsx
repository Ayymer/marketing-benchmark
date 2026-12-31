import {
  type BrandInput,
  FEED_FILTER_CATEGORIES,
  type FeedFilterCategory,
  FLOW_CATEGORIES,
  type FlowCategory,
  formatRelativeTime,
  type ProjectFeedResponse,
  type ProjectFlowsResult,
} from "@perca/core/shared";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  ExternalLink,
  Image as ImageIcon,
  Layers,
  Workflow,
} from "lucide-react";
import * as React from "react";
import { useAuth } from "../auth/auth-context";
import {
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

export interface ProjectFlowsPageProps {
  projectId?: string;
  workspaceId?: string | null;
  brands?: BrandInput[];
  fetch?: typeof globalThis.fetch;
}

export function ProjectFlowsPage({
  projectId: explicitProjectId,
  workspaceId: explicitWorkspaceId,
  brands: explicitBrands,
  fetch: customFetch,
}: ProjectFlowsPageProps = {}) {
  const ctx = useOptionalProjectWorkspace();
  const auth = useAuth();
  const appFetch = useAppFetch(customFetch ?? ctx?.fetch);

  const projectId = explicitProjectId ?? ctx?.projectId ?? "";
  const workspaceId =
    explicitWorkspaceId !== undefined
      ? explicitWorkspaceId
      : (ctx?.workspaceId ?? auth.activeWorkspaceId);
  const brands = explicitBrands ?? ctx?.detail?.brands ?? [];

  const [brandFilter, setBrandFilter] = React.useState<string>("");
  const [feedCategory, setFeedCategory] =
    React.useState<FeedFilterCategory>("all");
  const [flowCategory, setFlowCategory] = React.useState<string>("");

  const scopeKey = `${workspaceId ?? "__unbound__"}::${projectId}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset filters on scope change
  React.useEffect(() => {
    setBrandFilter("");
    setFeedCategory("all");
    setFlowCategory("");
  }, [scopeKey]);

  const feedFilters = React.useMemo(
    () => ({
      brandId: brandFilter || null,
      category: feedCategory === "all" ? null : feedCategory,
    }),
    [brandFilter, feedCategory],
  );

  const flowFilters = React.useMemo(
    () => ({
      brandId: brandFilter || null,
      flowCategory: flowCategory || null,
    }),
    [brandFilter, flowCategory],
  );

  const feedQuery = useQuery({
    queryKey: workspaceId
      ? queryKeys.projects.feed(workspaceId, projectId, feedFilters)
      : ["ws", "__none__", "projects", projectId, "feed", feedFilters],
    enabled: Boolean(workspaceId && projectId),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      if (brandFilter) params.set("brandId", brandFilter);
      if (feedCategory && feedCategory !== "all") {
        params.set("category", feedCategory);
      }
      const qs = params.toString();
      return apiFetchJson<ProjectFeedResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/feed${qs ? `?${qs}` : ""}`,
        {
          method: "GET",
          workspaceId,
          signal,
          fetch: appFetch,
        },
      );
    },
  });

  const flowsQuery = useQuery({
    queryKey: workspaceId
      ? queryKeys.projects.flows(workspaceId, projectId, flowFilters)
      : ["ws", "__none__", "projects", projectId, "flows", flowFilters],
    enabled: Boolean(workspaceId && projectId),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      if (brandFilter) params.set("brandId", brandFilter);
      if (flowCategory) params.set("flowCategory", flowCategory);
      const qs = params.toString();
      return apiFetchJson<ProjectFlowsResult>(
        `/api/projects/${encodeURIComponent(projectId)}/flows${qs ? `?${qs}` : ""}`,
        {
          method: "GET",
          workspaceId,
          signal,
          fetch: appFetch,
        },
      );
    },
  });

  const events = feedQuery.data?.events ?? [];
  const flows = flowsQuery.data?.flows ?? [];

  return (
    <div className="space-y-6" data-testid="project-flows-page">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">
            Activity Feed &amp; UX Flow Sequences
          </h3>
          <p className="text-xs text-muted-foreground">
            Chronological cross-brand change timeline alongside step-by-step
            product onboarding and UX capture flows.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <select
            aria-label="Filter feed and flows by brand"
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
            aria-label="Filter feed by category"
            value={feedCategory}
            onChange={(e) =>
              setFeedCategory(e.target.value as FeedFilterCategory)
            }
            className="rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
          >
            {FEED_FILTER_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                Feed: {cat.replace(/_/g, " ")}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter UX flows by category"
            value={flowCategory}
            onChange={(e) =>
              setFlowCategory(e.target.value as FlowCategory | "")
            }
            className="rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs text-foreground"
          >
            <option value="">All Flow Categories</option>
            {FLOW_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                Flow: {cat.replace(/_/g, " ")}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* UX Flow Sequences */}
      <section className="space-y-3">
        <div className="flex items-center gap-2">
          <Workflow className="size-4 text-indigo-600" />
          <h4 className="text-sm font-semibold text-foreground">
            UX Flow Sequences ({flows.length})
          </h4>
        </div>

        {flowsQuery.isLoading ? (
          <NotraSkeleton className="h-36 w-full" radius="xl" />
        ) : flowsQuery.isError ? (
          <div
            role="alert"
            className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive"
          >
            {flowsQuery.error instanceof Error
              ? flowsQuery.error.message
              : "Failed to load UX flows."}
          </div>
        ) : flows.length === 0 ? (
          <div className="rounded-xl border border-border bg-card">
            <NotraEmpty
              icon={<Layers className="size-5 text-primary" />}
              title="No UX flows captured yet"
              description="Upload multi-step onboarding, card, or KYC screens under a brand's Product & UX tab to compare journeys side by side."
            />
          </div>
        ) : (
          <div className="space-y-3">
            {flows.map((flow) => (
              <article
                key={flow.flowId}
                data-testid={`ux-flow-${flow.flowId}`}
                className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-2xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-800">
                      {flow.brandName}
                    </span>
                    <h5 className="text-sm font-semibold text-foreground">
                      {flow.flowName}
                    </h5>
                    <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                      {flow.flowCategory.replace(/_/g, " ")}
                    </span>
                  </div>
                  <span className="text-[11px] text-muted-foreground">
                    {flow.stepCount} step{flow.stepCount === 1 ? "" : "s"}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  {flow.steps.map((step, idx) => {
                    const isImageStep = step.mimeType.startsWith("image/");
                    const fallbackPlaceholder = (
                      <div className="flex h-28 items-center justify-center rounded border border-dashed border-border bg-muted/30 text-muted-foreground">
                        <ImageIcon className="size-4" />
                      </div>
                    );
                    return (
                      <div
                        key={step.captureId}
                        className="space-y-1.5 rounded-lg border border-border/80 bg-background/60 p-2.5"
                      >
                        <div className="flex items-center justify-between text-[10px] font-medium text-muted-foreground">
                          <span>Step {step.stepOrder ?? idx + 1}</span>
                          <span className="truncate">{step.fileName}</span>
                        </div>
                        {isImageStep ? (
                          <ScopedPreviewImage
                            src={step.fileUrl}
                            alt={step.stepCaption || step.title}
                            workspaceId={workspaceId}
                            scopeKey={scopeKey}
                            scopedOnly
                            fetch={appFetch}
                            className="h-28 w-full rounded border border-border/60 object-cover"
                            fallback={fallbackPlaceholder}
                          />
                        ) : (
                          fallbackPlaceholder
                        )}
                        <p className="line-clamp-2 text-xs font-medium text-foreground">
                          {step.stepCaption || step.title}
                        </p>
                      </div>
                    );
                  })}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      {/* Activity Feed */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity className="size-4 text-indigo-600" />
            <h4 className="text-sm font-semibold text-foreground">
              Cross-Brand Activity Feed ({events.length})
            </h4>
          </div>
        </div>

        {feedQuery.isLoading ? (
          <NotraSkeleton className="h-36 w-full" radius="xl" />
        ) : feedQuery.isError ? (
          <div
            role="alert"
            className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive"
          >
            {feedQuery.error instanceof Error
              ? feedQuery.error.message
              : "Failed to load activity feed."}
          </div>
        ) : events.length === 0 ? (
          <div className="rounded-xl border border-border bg-card">
            <NotraEmpty
              icon={<Activity className="size-5 text-primary" />}
              title="No activity events match the current filter"
              description="Run benchmark refreshes or record competitor updates to populate the activity timeline."
            />
          </div>
        ) : (
          <div className="divide-y divide-border rounded-xl border border-border bg-card shadow-2xs">
            {events.map((ev) => (
              <div
                key={ev.id}
                data-testid={`feed-event-${ev.id}`}
                className="flex flex-wrap items-start justify-between gap-3 p-4"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-800">
                      {ev.brandName}
                    </span>
                    <NotraStatusBadge
                      status={
                        ev.severity === "critical" || ev.severity === "high"
                          ? "error"
                          : ev.category === "messaging"
                            ? "partial"
                            : "ok"
                      }
                      label={ev.category.replace(/_/g, " ")}
                    />
                    <span className="text-[11px] text-muted-foreground">
                      {formatRelativeTime(ev.timestamp)}
                    </span>
                  </div>
                  <h5 className="text-sm font-medium text-foreground">
                    {ev.title}
                  </h5>
                  {ev.summary && (
                    <p className="text-xs text-muted-foreground">
                      {ev.summary}
                    </p>
                  )}
                </div>

                {ev.sourceUrl && (
                  <SafeExternalLink
                    href={ev.sourceUrl}
                    className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-foreground hover:underline"
                  >
                    Source
                    <ExternalLink className="size-3" />
                  </SafeExternalLink>
                )}
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
