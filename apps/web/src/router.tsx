import type { ProjectSummary } from "@perca/core/shared";
import { QueryClient, useQuery } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Navigate,
  Outlet,
  type RouterHistory,
} from "@tanstack/react-router";
import { AlertTriangle, Loader2, RotateCcw } from "lucide-react";
import { useAuth } from "./auth/auth-context";
import { RequireAuth, sanitizeRedirectTarget } from "./auth/require-auth";
import { BenchmarkWorkspace } from "./components/workspace/benchmark-workspace";
import { apiFetchJson } from "./lib/api-client";
import { AppFetchProvider, useAppFetch } from "./lib/fetch-context";
import { queryKeys } from "./lib/query-keys";
import { InvitePage } from "./routes/invite-page";
import { LoginPage } from "./routes/login-page";
import { ProjectCampaignsPage } from "./routes/project-campaigns-page";
import { ProjectFlowsPage } from "./routes/project-flows-page";
import {
  ProjectBrandTabView,
  ProjectChangesView,
  ProjectLayout,
  ProjectOverviewView,
  ProjectPriceChartView,
} from "./routes/project-layout";
import { ProjectSwipeBoardsPage } from "./routes/project-swipe-boards-page";
import { ProjectTarifsPage } from "./routes/project-tarifs-page";
import { SettingsApiKeysPage } from "./routes/settings-api-keys-page";
import { SettingsInvitesPage } from "./routes/settings-invites-page";
import { SettingsLayout } from "./routes/settings-layout";
import { SettingsMediaPage } from "./routes/settings-media-page";
import { SettingsVaultPage } from "./routes/settings-vault-page";

export interface AppRouterContext {
  fetch?: typeof globalThis.fetch;
}

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: 1,
      },
    },
  });
}

function RootLayoutComponent() {
  const { fetch } = rootRoute.useRouteContext();
  return (
    <AppFetchProvider fetch={fetch}>
      <Outlet />
    </AppFetchProvider>
  );
}

function WorkspaceIndexInner() {
  const { activeWorkspaceId } = useAuth();
  const appFetch = useAppFetch();

  const projectsQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.projects.list(activeWorkspaceId)
      : ["ws", "__none__", "projects", "list"],
    enabled: Boolean(activeWorkspaceId),
    queryFn: ({ signal }) =>
      apiFetchJson<{ projects: ProjectSummary[] }>("/api/projects", {
        method: "GET",
        workspaceId: activeWorkspaceId,
        signal,
        fetch: appFetch,
      }),
  });

  if (projectsQuery.isLoading) {
    return (
      <div
        className="flex min-h-screen items-center justify-center bg-background px-4 text-foreground"
        data-testid="workspace-index-loading"
      >
        <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-5 py-4 shadow-xs">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          <span className="text-sm text-muted-foreground">
            Loading workspace projects...
          </span>
        </div>
      </div>
    );
  }

  if (projectsQuery.isError) {
    return (
      <div
        className="flex min-h-screen items-center justify-center bg-background px-4 text-foreground"
        data-testid="workspace-index-error"
      >
        <div
          role="alert"
          className="w-full max-w-md space-y-4 rounded-xl border border-destructive/40 bg-card p-6 shadow-xs"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
            <div>
              <h1 className="text-base font-semibold text-foreground">
                Could not load workspace projects
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {projectsQuery.error instanceof Error
                  ? projectsQuery.error.message
                  : "An error occurred while loading your projects."}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void projectsQuery.refetch()}
            className="inline-flex w-full cursor-pointer items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <RotateCcw className="h-4 w-4" />
            Retry
          </button>
        </div>
      </div>
    );
  }

  const firstProject = projectsQuery.data?.projects?.[0];
  if (firstProject) {
    return (
      <Navigate
        to="/projects/$projectId/overview"
        params={{ projectId: firstProject.id }}
        replace
      />
    );
  }

  return <BenchmarkWorkspace activeProjectId={null} fetch={appFetch} />;
}

function WorkspaceIndexRouteComponent() {
  return (
    <RequireAuth>
      <WorkspaceIndexInner />
    </RequireAuth>
  );
}

function LoginRouteComponent() {
  const search = loginRoute.useSearch();
  return <LoginPage redirectTo={search.redirect} />;
}

function InviteRouteComponent() {
  const params = inviteRoute.useParams();
  const appFetch = useAppFetch();
  return <InvitePage token={params.token} fetch={appFetch} />;
}

function SettingsLayoutRouteComponent() {
  return (
    <RequireAuth>
      <SettingsLayout />
    </RequireAuth>
  );
}

function SettingsIndexRouteComponent() {
  const { role } = useAuth();
  return (
    <Navigate
      to={role === "owner" ? "/settings/vault" : "/settings/media"}
      replace
    />
  );
}

function SettingsVaultRouteComponent() {
  const appFetch = useAppFetch();
  return <SettingsVaultPage fetch={appFetch} />;
}

function SettingsMediaRouteComponent() {
  const appFetch = useAppFetch();
  return <SettingsMediaPage fetch={appFetch} />;
}

function SettingsApiKeysRouteComponent() {
  const appFetch = useAppFetch();
  return <SettingsApiKeysPage fetch={appFetch} />;
}

function SettingsInvitesRouteComponent() {
  const appFetch = useAppFetch();
  return <SettingsInvitesPage fetch={appFetch} />;
}

function ProjectLayoutRouteComponent() {
  const params = projectRoute.useParams();
  const appFetch = useAppFetch();
  return (
    <RequireAuth>
      <ProjectLayout projectId={params.projectId} fetch={appFetch} />
    </RequireAuth>
  );
}

function ProjectIndexRouteComponent() {
  const params = projectRoute.useParams();
  return (
    <Navigate
      to="/projects/$projectId/overview"
      params={{ projectId: params.projectId }}
      replace
    />
  );
}

function ProjectBrandTabRouteComponent() {
  const params = projectBrandTabRoute.useParams();
  const search = projectBrandTabRoute.useSearch();
  return (
    <ProjectBrandTabView
      brandId={params.brandId}
      tab={params.tab}
      highlightCampaign={search.highlightCampaign}
      highlightOffer={search.highlightOffer}
    />
  );
}

const rootRoute = createRootRouteWithContext<AppRouterContext>()({
  component: RootLayoutComponent,
});

const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: WorkspaceIndexRouteComponent,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: (search: Record<string, unknown>): { redirect?: string } => {
    if (
      typeof search.redirect === "string" &&
      search.redirect.trim().length > 0
    ) {
      return { redirect: sanitizeRedirectTarget(search.redirect) };
    }
    return {};
  },
  component: LoginRouteComponent,
});

const inviteRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/invite/$token",
  component: InviteRouteComponent,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: SettingsLayoutRouteComponent,
});

const settingsIndexRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/",
  component: SettingsIndexRouteComponent,
});

const settingsVaultRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/vault",
  component: SettingsVaultRouteComponent,
});

const settingsMediaRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/media",
  component: SettingsMediaRouteComponent,
});

const settingsApiKeysRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/api-keys",
  component: SettingsApiKeysRouteComponent,
});

const settingsInvitesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/invites",
  component: SettingsInvitesRouteComponent,
});

const projectRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/projects/$projectId",
  component: ProjectLayoutRouteComponent,
});

const projectIndexRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/",
  component: ProjectIndexRouteComponent,
});

const projectOverviewRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/overview",
  component: ProjectOverviewView,
});

const projectPriceChartRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/price-chart",
  component: ProjectPriceChartView,
});

const projectChangesRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/changes",
  component: ProjectChangesView,
});

const projectCampaignsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/campaigns",
  component: ProjectCampaignsPage,
});

const projectTarifsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/tarifs",
  component: ProjectTarifsPage,
});

const projectFlowsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/flows",
  component: ProjectFlowsPage,
});

const projectSwipeBoardsRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/swipe-boards",
  component: ProjectSwipeBoardsPage,
});

const projectBrandTabRoute = createRoute({
  getParentRoute: () => projectRoute,
  path: "/brands/$brandId/$tab",
  validateSearch: (
    search: Record<string, unknown>,
  ): { highlightCampaign?: string; highlightOffer?: string } => {
    const out: { highlightCampaign?: string; highlightOffer?: string } = {};
    if (
      typeof search.highlightCampaign === "string" &&
      search.highlightCampaign.trim().length > 0
    ) {
      out.highlightCampaign = search.highlightCampaign.trim();
    }
    if (
      typeof search.highlightOffer === "string" &&
      search.highlightOffer.trim().length > 0
    ) {
      out.highlightOffer = search.highlightOffer.trim();
    }
    return out;
  },
  component: ProjectBrandTabRouteComponent,
});

export const routeTree = rootRoute.addChildren([
  indexRoute,
  loginRoute,
  inviteRoute,
  settingsRoute.addChildren([
    settingsIndexRoute,
    settingsVaultRoute,
    settingsMediaRoute,
    settingsApiKeysRoute,
    settingsInvitesRoute,
  ]),
  projectRoute.addChildren([
    projectIndexRoute,
    projectOverviewRoute,
    projectPriceChartRoute,
    projectChangesRoute,
    projectCampaignsRoute,
    projectTarifsRoute,
    projectFlowsRoute,
    projectSwipeBoardsRoute,
    projectBrandTabRoute,
  ]),
]);

export interface CreateAppRouterOptions {
  history?: RouterHistory;
  fetch?: typeof globalThis.fetch;
}

export function createAppRouter(options: CreateAppRouterOptions = {}) {
  return createRouter({
    routeTree,
    history: options.history,
    context: {
      fetch: options.fetch,
    },
  });
}

export const router = createAppRouter();

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
