/**
 * Workspace-scoped TanStack Query key factory.
 *
 * INVARIANT: Every workspace-scoped query key MUST be prefixed with
 * `["ws", workspaceId, ...]` so cross-workspace cache collisions are impossible
 * and `queryClient.clear()` on logout / workspace switch leaves zero stale data.
 */

export interface ProjectDetailQueryOpts {
  runId?: string | null;
  compareRunId?: string | null;
}

export interface ProjectDiffQueryOpts {
  before?: string | null;
  after?: string | null;
}

export interface ProjectFeedQueryFilters {
  brandId?: string | null;
  category?: string | null;
  since?: string | null;
  limit?: number | null;
}

export interface ProjectFlowsQueryFilters {
  brandId?: string | null;
  flowCategory?: string | null;
}

export interface BrandCapturesQueryFilters {
  section?: string | null;
  flowId?: string | null;
  flowCategory?: string | null;
}

export interface BrandExternalCommsQueryFilters {
  status?: string | null;
  category?: string | null;
  sentiment?: string | null;
}

export interface BrandSecurityIncidentsQueryFilters {
  status?: string | null;
  category?: string | null;
  severity?: string | null;
}

export const queryKeys = {
  /** Session bootstrap key (cleared on logout via `queryClient.clear()`). */
  session: ["session"] as const,

  /** Root prefix for all cached data belonging to a single workspace. */
  workspaceRoot: (ws: string) => ["ws", ws] as const,

  presets: (ws: string) => ["ws", ws, "presets"] as const,

  folders: (ws: string) => ["ws", ws, "folders"] as const,

  projects: {
    all: (ws: string) => ["ws", ws, "projects"] as const,
    list: (ws: string) => ["ws", ws, "projects", "list"] as const,
    detail: (ws: string, projectId: string, opts?: ProjectDetailQueryOpts) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "detail",
        {
          runId: opts?.runId ?? null,
          compareRunId: opts?.compareRunId ?? null,
        },
      ] as const,
    diff: (ws: string, projectId: string, opts?: ProjectDiffQueryOpts) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "diff",
        {
          before: opts?.before ?? null,
          after: opts?.after ?? null,
        },
      ] as const,
    priceChart: (ws: string, projectId: string, brandId?: string | null) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "price-chart",
        { brandId: brandId ?? null },
      ] as const,
    feed: (ws: string, projectId: string, filters?: ProjectFeedQueryFilters) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "feed",
        {
          brandId: filters?.brandId ?? null,
          category: filters?.category ?? null,
          since: filters?.since ?? null,
          limit: filters?.limit ?? null,
        },
      ] as const,
    flows: (
      ws: string,
      projectId: string,
      filters?: ProjectFlowsQueryFilters,
    ) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "flows",
        {
          brandId: filters?.brandId ?? null,
          flowCategory: filters?.flowCategory ?? null,
        },
      ] as const,
    campaigns: (
      ws: string,
      projectId: string,
      filters?: Record<string, string | number | null | undefined>,
    ) => ["ws", ws, "projects", projectId, "campaigns", filters ?? {}] as const,
    tarifs: (
      ws: string,
      projectId: string,
      filters?: Record<string, string | number | boolean | null | undefined>,
    ) => ["ws", ws, "projects", projectId, "tarifs", filters ?? {}] as const,
    swipeBoards: (ws: string, projectId: string) =>
      ["ws", ws, "projects", projectId, "swipe-boards"] as const,
    swipeBoardDetail: (ws: string, projectId: string, boardId: string) =>
      ["ws", ws, "projects", projectId, "swipe-boards", boardId] as const,
  },

  runs: {
    all: (ws: string) => ["ws", ws, "runs"] as const,
    detail: (ws: string, runId: string) => ["ws", ws, "runs", runId] as const,
  },

  brand: {
    all: (ws: string, projectId: string, brandId: string) =>
      ["ws", ws, "projects", projectId, "brands", brandId] as const,
    profile: (ws: string, projectId: string, brandId: string) =>
      ["ws", ws, "projects", projectId, "brands", brandId, "profile"] as const,
    brandingEvidence: (ws: string, projectId: string, brandId: string) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "brands",
        brandId,
        "branding",
        "evidence",
      ] as const,
    brandingDrafts: (ws: string, projectId: string, brandId: string) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "brands",
        brandId,
        "branding",
        "drafts",
      ] as const,
    searchSnippets: (ws: string, projectId: string, brandId: string) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "brands",
        brandId,
        "branding",
        "search-snippets",
      ] as const,
    offers: (ws: string, projectId: string, brandId: string) =>
      ["ws", ws, "projects", projectId, "brands", brandId, "offers"] as const,
    campaigns: (ws: string, projectId: string, brandId: string) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "brands",
        brandId,
        "campaigns",
      ] as const,
    captures: (
      ws: string,
      projectId: string,
      brandId: string,
      filters?: BrandCapturesQueryFilters,
    ) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "brands",
        brandId,
        "captures",
        {
          section: filters?.section ?? null,
          flowId: filters?.flowId ?? null,
          flowCategory: filters?.flowCategory ?? null,
        },
      ] as const,
    externalComms: (
      ws: string,
      projectId: string,
      brandId: string,
      filters?: BrandExternalCommsQueryFilters,
    ) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "brands",
        brandId,
        "external-comms",
        {
          status: filters?.status ?? null,
          category: filters?.category ?? null,
          sentiment: filters?.sentiment ?? null,
        },
      ] as const,
    securityIncidents: (
      ws: string,
      projectId: string,
      brandId: string,
      filters?: BrandSecurityIncidentsQueryFilters,
    ) =>
      [
        "ws",
        ws,
        "projects",
        projectId,
        "brands",
        brandId,
        "security-incidents",
        {
          status: filters?.status ?? null,
          category: filters?.category ?? null,
          severity: filters?.severity ?? null,
        },
      ] as const,
  },

  settings: {
    all: (ws: string) => ["ws", ws, "settings"] as const,
    vault: (ws: string) => ["ws", ws, "settings", "vault"] as const,
    media: (ws: string) => ["ws", ws, "settings", "media"] as const,
    apiKeys: (ws: string) => ["ws", ws, "settings", "api-keys"] as const,
    invites: (ws: string) => ["ws", ws, "settings", "invites"] as const,
  },
} as const;
