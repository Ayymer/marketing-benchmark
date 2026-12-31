import {
  type BrandCategoryTabId,
  type BrandInput,
  DEV_MODE_STORAGE_KEY,
  type FolderSummary,
  formatRelativeTime,
  PERCA_PRODUCT_NAME,
  type PresetDefinition,
  type ProjectDetailResponse,
  type ProjectSummary,
  type RunDetailResponse,
  type VaultStatusResponse,
} from "@perca/core/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
  Activity,
  AlertTriangle,
  Bookmark,
  Building2,
  ChevronDown,
  Code2,
  Coins,
  Download,
  FileJson,
  FileSpreadsheet,
  FileText,
  Folder,
  GitCompare,
  Landmark,
  LayoutGrid,
  LogOut,
  Megaphone,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldCheck,
  Sparkles,
  Table2,
} from "lucide-react";
import * as React from "react";
import { useAuth } from "../../auth/auth-context";
import {
  type RunEventsConnectionState,
  type RunEventsTerminalEvent,
  useRunEvents,
} from "../../hooks";
import {
  ApiError,
  apiFetchJson,
  createBrowserApiFetch,
  parseApiResponse,
} from "../../lib/api-client";
import { useAppFetch } from "../../lib/fetch-context";
import { queryKeys } from "../../lib/query-keys";
import {
  NotraButton,
  NotraEmpty,
  NotraProgress,
  NotraSeparator,
  NotraSkeleton,
  NotraSpinner,
} from "../notra/primitives";
import {
  type ProjectSubTabId,
  type ProjectWorkspaceContextValue,
  ProjectWorkspaceProvider,
} from "./project-workspace-context";
import { SidebarTree } from "./sidebar-tree";
import { clearAllPersistedTregRuns } from "./treg-session-store";

const LazyNewProjectDialog = React.lazy(() =>
  import("./new-project-dialog").then((m) => ({ default: m.NewProjectDialog })),
);
const LazySettingsVaultDialog = React.lazy(() =>
  import("./settings-vault-dialog").then((m) => ({
    default: m.SettingsVaultDialog,
  })),
);
const LazyBrandDossierDrawer = React.lazy(() =>
  import("./brand-dossier-drawer").then((m) => ({
    default: m.BrandDossierDrawer,
  })),
);
const LazyTregEnrichDialog = React.lazy(() =>
  import("./treg-enrich-dialog").then((m) => ({ default: m.TregEnrichDialog })),
);

export type ProjectExportFormat =
  "json" | "markdown" | "csv" | "battlecard-md" | "brand-dossier-md";

export const PROJECT_SUB_TABS: ReadonlyArray<{
  id: ProjectSubTabId;
  label: string;
}> = [
  { id: "overview", label: "Overview" },
  { id: "price-chart", label: "Price Chart" },
  { id: "changes", label: "What Changed" },
  { id: "campaigns", label: "Campaigns" },
  { id: "tarifs", label: "Tarifs" },
  { id: "flows", label: "Feed & Flows" },
  { id: "swipe-boards", label: "Swipe Boards" },
];

export function buildProjectExportPath(
  projectId: string,
  format: ProjectExportFormat,
  opts?: {
    runId?: string | null;
    compareRunId?: string | null;
    brandId?: string | null;
  },
): string {
  const params = new URLSearchParams({ format });
  if (opts?.runId) params.set("runId", opts.runId);
  if (opts?.compareRunId) params.set("compareRunId", opts.compareRunId);
  if (opts?.brandId) params.set("brandId", opts.brandId);
  return `/api/projects/${encodeURIComponent(projectId)}/export?${params.toString()}`;
}

function parseFilenameFromDisposition(
  header: string | null,
  fallback: string,
): string {
  if (!header) return fallback;
  const match = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(header);
  const raw = match?.[1]?.trim();
  if (!raw) return fallback;
  try {
    const decoded = decodeURIComponent(raw);
    const safe = decoded.replace(/[\\/]/g, "-").trim();
    return safe || fallback;
  } catch {
    return raw.replace(/[\\/]/g, "-").trim() || fallback;
  }
}

function fallbackFilenameForFormat(
  projectName: string,
  format: ProjectExportFormat,
): string {
  const slug =
    projectName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "benchmark";
  switch (format) {
    case "json":
      return `${slug}-benchmark.json`;
    case "markdown":
      return `${slug}-benchmark.md`;
    case "csv":
      return `${slug}-benchmark.csv`;
    case "battlecard-md":
      return `${slug}-battlecard.md`;
    case "brand-dossier-md":
      return `${slug}-brand-dossier.md`;
  }
}

interface ActiveRunTarget {
  workspaceId: string;
  projectId: string;
  runId: string;
}

interface ActiveTregRunEntry {
  runId: string;
  approvedBrandIds: string[];
}

interface ProjectSubmitOrigin {
  workspaceId: string | null;
  sessionGen: number;
  navEpoch: number;
  pathname: string;
}

/**
 * Headless per-project SSE subscriber (P0.1/P0.3): tracks an accepted Layer 1 run
 * independently of whichever project is currently visible in the workspace,
 * handling `onTerminal`, terminal cached snapshots + EOF, and permanent 4xx closures.
 */
function ActiveRunSseSubscriber({
  target,
  activeWorkspaceId,
  fetch: customFetch,
  onConnectionState,
  onFinished,
  onPermanentError,
}: {
  target: ActiveRunTarget;
  activeWorkspaceId: string | null;
  fetch?: typeof globalThis.fetch;
  onConnectionState: (runId: string, state: RunEventsConnectionState) => void;
  onFinished: (target: ActiveRunTarget, failedError?: string | null) => void;
  onPermanentError: (target: ActiveRunTarget, message: string) => void;
}) {
  const onFinishedRef = React.useRef(onFinished);
  onFinishedRef.current = onFinished;
  const onPermanentErrorRef = React.useRef(onPermanentError);
  onPermanentErrorRef.current = onPermanentError;
  const onConnectionStateRef = React.useRef(onConnectionState);
  onConnectionStateRef.current = onConnectionState;
  const settledRef = React.useRef(false);

  const enabled = Boolean(
    activeWorkspaceId && target.workspaceId === activeWorkspaceId,
  );

  const handleTerminal = React.useCallback(
    (event: RunEventsTerminalEvent) => {
      if (settledRef.current) return;
      settledRef.current = true;
      onFinishedRef.current(
        target,
        event.type === "run.failed"
          ? event.payload?.error ||
              "Data refresh failed. Please inspect diagnostics or try again."
          : null,
      );
    },
    [target],
  );

  const runEvents = useRunEvents({
    workspaceId: enabled ? target.workspaceId : null,
    runId: enabled ? target.runId : null,
    projectId: enabled ? target.projectId : null,
    enabled,
    fetch: customFetch,
    onTerminal: handleTerminal,
  });

  const liveRunQuery = useQuery<RunDetailResponse | undefined>({
    queryKey: queryKeys.runs.detail(target.workspaceId, target.runId),
    enabled: false,
    queryFn: () => Promise.resolve(undefined),
  });

  React.useEffect(() => {
    onConnectionStateRef.current(target.runId, runEvents.connectionState);
  }, [target.runId, runEvents.connectionState]);

  const cachedRun = liveRunQuery.data?.run;
  React.useEffect(() => {
    if (settledRef.current || !enabled) return;
    if (
      cachedRun &&
      cachedRun.id === target.runId &&
      (cachedRun.status === "completed" || cachedRun.status === "failed")
    ) {
      settledRef.current = true;
      onFinishedRef.current(
        target,
        cachedRun.status === "failed"
          ? "Data refresh failed. Please inspect diagnostics or try again."
          : null,
      );
      return;
    }
    if (runEvents.isPermanentError) {
      settledRef.current = true;
      onPermanentErrorRef.current(
        target,
        runEvents.lastError ||
          "Live run stream closed permanently. Refresh to check latest status.",
      );
    }
  }, [
    enabled,
    cachedRun,
    target,
    runEvents.isPermanentError,
    runEvents.lastError,
  ]);

  return null;
}

function SubTabIcon({ id }: { id: ProjectSubTabId }) {
  switch (id) {
    case "overview":
      return <LayoutGrid className="size-3.5" />;
    case "price-chart":
      return <Table2 className="size-3.5" />;
    case "changes":
      return <GitCompare className="size-3.5" />;
    case "campaigns":
      return <Megaphone className="size-3.5" />;
    case "tarifs":
      return <Landmark className="size-3.5" />;
    case "flows":
      return <Activity className="size-3.5" />;
    case "swipe-boards":
      return <Bookmark className="size-3.5" />;
  }
}

export interface BenchmarkWorkspaceProps {
  /** Active project ID from `/projects/$projectId`, or `null` for empty-workspace onboarding at `/`. */
  activeProjectId: string | null;
  /** Active brand ID when inside `/projects/$projectId/brands/$brandId/$tab`. */
  activeBrandId?: string | null;
  /** Active project sub-tab when viewing a project route. */
  activeSubTab?: ProjectSubTabId;
  /** Routed child view (e.g. `<Outlet />`). */
  children?: React.ReactNode;
  /** Optional fetch override for tests. */
  fetch?: typeof globalThis.fetch;
}

export function BenchmarkWorkspace({
  activeProjectId,
  activeBrandId = null,
  activeSubTab = "overview",
  children,
  fetch: customFetch,
}: BenchmarkWorkspaceProps) {
  const {
    user,
    activeWorkspaceId,
    role,
    memberships,
    sessionGeneration,
    isSigningOut,
    unconfirmedSignOut,
    signOutError,
    signOut,
    retrySignOut,
    switchWorkspace,
  } = useAuth();
  const queryClient = useQueryClient();
  const router = useRouter({ warn: false });
  const appFetch = useAppFetch(customFetch);

  // Strict default-deny RBAC flags
  const isOwner = role === "owner";
  const canWrite = role === "owner" || role === "editor";

  // Global Dev Mode toggle persisted in localStorage
  const [devMode, setDevMode] = React.useState<boolean>(() => {
    try {
      if (typeof window !== "undefined") {
        return window.localStorage.getItem(DEV_MODE_STORAGE_KEY) === "true";
      }
    } catch {
      // ignore storage errors
    }
    return false;
  });

  const toggleDevMode = () => {
    setDevMode((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(
          DEV_MODE_STORAGE_KEY,
          next ? "true" : "false",
        );
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  // Run selectors (reset on workspace/project change)
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null);
  const [compareRunId, setCompareRunId] = React.useState<string | null>(null);

  // SSE live Layer 1 refresh run targets keyed by originating `${workspaceId}::${projectId}` (P0.1, ZERO setInterval!)
  const [activeRunsByScope, setActiveRunsByScope] = React.useState<
    Record<string, ActiveRunTarget>
  >({});
  const [startingRunsByScope, setStartingRunsByScope] = React.useState<
    Record<string, boolean>
  >({});
  const [runConnectionStateById, setRunConnectionStateById] = React.useState<
    Record<string, RunEventsConnectionState>
  >({});
  const [runErrorsByScope, setRunErrorsByScope] = React.useState<
    Record<string, string>
  >({});

  // Workspace/project-scoped Treg background run handoff state (bound to current owner session)
  const [activeTregRunsByScope, setActiveTregRunsByScope] = React.useState<
    Record<string, ActiveTregRunEntry>
  >({});
  // Tracks server-recovered Treg run IDs explicitly cleared in this owner session (P1-Sec.2)
  const [dismissedServerTregRunIds, setDismissedServerTregRunIds] =
    React.useState<Record<string, true>>({});
  // P0.4 (Round 2): Pin the run ID bound to the currently open Treg dialog so resolving
  // one uncertain run never swaps the open dialog to a second uncertain run before dismissal!
  const [openTregDialogRunId, setOpenTregDialogRunId] = React.useState<
    string | null
  >(null);
  // P0.4 (Round 4): Track the exact (workspaceId, projectId) of the currently open Treg dialog
  // so a late 202 from another project's dismissed execute NEVER hijacks the open dialog!
  const openTregDialogScopeRef = React.useRef<{
    workspaceId: string;
    projectId: string;
  } | null>(null);

  // Lazy dialog states
  const [vaultOpen, setVaultOpen] = React.useState(false);
  const [tregOpen, setTregOpen] = React.useState(false);
  const [tregDefaultBrandId, setTregDefaultBrandId] = React.useState<
    string | null
  >(null);
  const [newProjectOpen, setNewProjectOpen] = React.useState(false);
  const [newProjectFolderId, setNewProjectFolderId] = React.useState<
    string | null
  >(null);
  const [dossierState, setDossierState] = React.useState<{
    open: boolean;
    brand: BrandInput | null;
    focusCapability?: string;
  }>({ open: false, brand: null });

  // Export menu & download state
  const [exportMenuOpen, setExportMenuOpen] = React.useState(false);
  const [exportingFormat, setExportingFormat] =
    React.useState<ProjectExportFormat | null>(null);
  const [exportError, setExportError] = React.useState<string | null>(null);

  // Sidebar / workspace action state
  const [loadingPreset, setLoadingPreset] = React.useState(false);
  const [switchingWorkspace, setSwitchingWorkspace] = React.useState(false);
  const [workspaceActionError, setWorkspaceActionError] = React.useState<
    string | null
  >(null);

  // Scope, session, and navigation lifetime guards for all async mutations/downloads (P0.2, P0.5, P0.6)
  const scopeKey = `${activeWorkspaceId ?? "__unbound__"}::${activeProjectId ?? "__none__"}`;
  const latestScopeRef = React.useRef(scopeKey);
  latestScopeRef.current = scopeKey;
  const latestWorkspaceRef = React.useRef<string | null>(activeWorkspaceId);
  latestWorkspaceRef.current = activeWorkspaceId;
  const latestProjectIdRef = React.useRef<string | null>(activeProjectId);
  latestProjectIdRef.current = activeProjectId;
  const latestUserIdRef = React.useRef<string | null>(user?.id ?? null);
  latestUserIdRef.current = user?.id ?? null;
  const latestSessionGenRef = React.useRef<number>(sessionGeneration);
  latestSessionGenRef.current = sessionGeneration;
  const latestPathnameRef = React.useRef<string>(
    router?.state?.location?.pathname ??
      (typeof window !== "undefined" ? window.location.pathname : "/"),
  );
  const navigationEpochRef = React.useRef<number>(0);
  const isMountedRef = React.useRef(true);

  // Separate monotonic generations per independent operation (P0.1/P0.2)
  const refreshGenByScopeRef = React.useRef<Map<string, number>>(new Map());
  const presetGenRef = React.useRef(0);
  const listRefreshGenRef = React.useRef(0);
  const deleteRedirectGenRef = React.useRef(0);
  const activeListInvalidationRef = React.useRef<Promise<boolean> | null>(null);
  const lastListInvalidationOutcomeRef = React.useRef<{
    gen: number;
    ok: boolean;
    completedFailure: boolean;
  }>({ gen: 0, ok: false, completedFailure: false });
  const downloadGenRef = React.useRef(0);
  const deletedProjectIdsRef = React.useRef<Set<string>>(new Set());
  const newProjectSubmitOriginRef = React.useRef<ProjectSubmitOrigin | null>(
    null,
  );

  const activeAbortControllersRef = React.useRef<Set<AbortController>>(
    new Set(),
  );
  const downloadAbortRef = React.useRef<AbortController | null>(null);

  const abortAllPending = React.useCallback(() => {
    for (const ctrl of activeAbortControllersRef.current) {
      ctrl.abort();
    }
    activeAbortControllersRef.current.clear();
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
  }, []);

  React.useEffect(() => {
    if (!router) return;
    latestPathnameRef.current = router.state.location.pathname;
    const unsub = router.subscribe("onResolved", () => {
      const nextPath = router.state.location.pathname;
      if (nextPath !== latestPathnameRef.current) {
        latestPathnameRef.current = nextPath;
        navigationEpochRef.current += 1;
      }
    });
    return unsub;
  }, [router]);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      refreshGenByScopeRef.current.clear();
      presetGenRef.current += 1;
      listRefreshGenRef.current += 1;
      deleteRedirectGenRef.current += 1;
      activeListInvalidationRef.current = null;
      lastListInvalidationOutcomeRef.current = {
        gen: listRefreshGenRef.current,
        ok: false,
        completedFailure: false,
      };
      downloadGenRef.current += 1;
      openTregDialogScopeRef.current = null;
      abortAllPending();
    };
  }, [abortAllPending]);

  // Reset visible-project transient UI state whenever workspace or project changes.
  // NOTE (Round 2 P0.1): Do NOT bump or discard originating-project refresh requests here!
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional visible-scope reset
  React.useEffect(() => {
    downloadGenRef.current += 1;
    downloadAbortRef.current?.abort();
    downloadAbortRef.current = null;
    setSelectedRunId(null);
    setCompareRunId(null);
    setExportMenuOpen(false);
    setExportingFormat(null);
    setExportError(null);
    setDossierState({ open: false, brand: null });
    setTregOpen(false);
    openTregDialogScopeRef.current = null;
    setOpenTregDialogRunId(null);
  }, [scopeKey]);

  // Clear cross-workspace live runs, pending mutations & dialogs immediately when workspace changes
  React.useEffect(() => {
    void activeWorkspaceId;
    abortAllPending();
    refreshGenByScopeRef.current.clear();
    deletedProjectIdsRef.current.clear();
    presetGenRef.current += 1;
    listRefreshGenRef.current += 1;
    deleteRedirectGenRef.current += 1;
    activeListInvalidationRef.current = null;
    lastListInvalidationOutcomeRef.current = {
      gen: listRefreshGenRef.current,
      ok: false,
      completedFailure: false,
    };
    setLoadingPreset(false);
    setStartingRunsByScope({});
    setActiveRunsByScope({});
    setRunConnectionStateById({});
    setRunErrorsByScope({});
    setVaultOpen(false);
    setNewProjectOpen(false);
    setTregOpen(false);
    openTregDialogScopeRef.current = null;
    setOpenTregDialogRunId(null);
    setWorkspaceActionError(null);
  }, [activeWorkspaceId, abortAllPending]);

  // P1-Sec.1/P1-Sec.2: Purge BOTH parent Treg map AND module-level dialog handoff stores
  // whenever authenticated user or session generation changes.
  const prevAuthIdentityRef = React.useRef<string>(
    `${user?.id ?? "__anon__"}::${sessionGeneration}`,
  );
  React.useEffect(() => {
    const nextKey = `${user?.id ?? "__anon__"}::${sessionGeneration}`;
    if (prevAuthIdentityRef.current !== nextKey) {
      prevAuthIdentityRef.current = nextKey;
      clearAllPersistedTregRuns();
      deletedProjectIdsRef.current.clear();
      setActiveTregRunsByScope({});
      setDismissedServerTregRunIds({});
      openTregDialogScopeRef.current = null;
      setOpenTregDialogRunId(null);
    }
  }, [user?.id, sessionGeneration]);

  // Close export dropdown on Escape key
  React.useEffect(() => {
    if (!exportMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setExportMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [exportMenuOpen]);

  // Workspace-scoped TanStack Queries
  const foldersQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.folders(activeWorkspaceId)
      : ["ws", "__none__", "folders"],
    enabled: Boolean(activeWorkspaceId),
    queryFn: ({ signal }) =>
      apiFetchJson<{ folders: FolderSummary[] }>("/api/folders", {
        method: "GET",
        workspaceId: activeWorkspaceId,
        signal,
        fetch: appFetch,
      }),
  });

  // Shared, generation-independent queryFn for workspace project lists (P0.5):
  // captures `listRefreshGenRef.current` at invocation time instead of binding
  // a one-off delete generation in an outer closure, so any subsequent
  // `invalidateQueries` / `fetchQuery` before a React rerender always runs cleanly
  // while superseded in-flight snapshots still reject and never overwrite cache.
  const createProjectsListQueryFn = React.useCallback(
    (targetWorkspaceId: string | null) =>
      async ({
        signal,
      }: {
        signal: AbortSignal;
      }): Promise<{ projects: ProjectSummary[] }> => {
        const fetchGen = listRefreshGenRef.current;
        const fetchSessionGen = latestSessionGenRef.current;
        const res = await apiFetchJson<{ projects: ProjectSummary[] }>(
          "/api/projects",
          {
            method: "GET",
            workspaceId: targetWorkspaceId,
            signal,
            fetch: appFetch,
          },
        );
        if (
          signal.aborted ||
          listRefreshGenRef.current !== fetchGen ||
          latestWorkspaceRef.current !== targetWorkspaceId ||
          latestSessionGenRef.current !== fetchSessionGen
        ) {
          throw new DOMException("Superseded project list fetch", "AbortError");
        }
        return {
          projects: (res.projects ?? []).filter(
            (p) => !deletedProjectIdsRef.current.has(p.id),
          ),
        };
      },
    [appFetch],
  );

  const projectsQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.projects.list(activeWorkspaceId)
      : ["ws", "__none__", "projects", "list"],
    enabled: Boolean(activeWorkspaceId),
    queryFn: createProjectsListQueryFn(activeWorkspaceId),
  });

  const presetsQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.presets(activeWorkspaceId)
      : ["ws", "__none__", "presets"],
    enabled: Boolean(activeWorkspaceId),
    queryFn: ({ signal }) =>
      apiFetchJson<{ presets: PresetDefinition[] }>("/api/presets", {
        method: "GET",
        workspaceId: activeWorkspaceId,
        signal,
        fetch: appFetch,
      }),
  });

  // CRITICAL INVARIANT: NEVER fetch /api/settings/vault when !isOwner!
  const vaultQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.settings.vault(activeWorkspaceId)
      : ["ws", "__none__", "settings", "vault"],
    enabled: Boolean(isOwner && activeWorkspaceId),
    queryFn: ({ signal }) =>
      apiFetchJson<VaultStatusResponse>("/api/settings/vault", {
        method: "GET",
        workspaceId: activeWorkspaceId,
        signal,
        fetch: appFetch,
      }),
  });

  const projectDetailQuery = useQuery({
    queryKey:
      activeWorkspaceId && activeProjectId
        ? queryKeys.projects.detail(activeWorkspaceId, activeProjectId, {
            runId: selectedRunId,
            compareRunId,
          })
        : [
            "ws",
            "__none__",
            "projects",
            activeProjectId ?? "__none__",
            "detail",
          ],
    enabled: Boolean(activeWorkspaceId && activeProjectId),
    queryFn: ({ signal }) => {
      const params = new URLSearchParams();
      if (selectedRunId) params.set("runId", selectedRunId);
      if (compareRunId) params.set("compareRunId", compareRunId);
      const qs = params.toString();
      return apiFetchJson<ProjectDetailResponse>(
        `/api/projects/${encodeURIComponent(activeProjectId ?? "")}${qs ? `?${qs}` : ""}`,
        {
          method: "GET",
          workspaceId: activeWorkspaceId,
          signal,
          fetch: appFetch,
        },
      );
    },
  });

  const detail = projectDetailQuery.data ?? null;
  const folders = foldersQuery.data?.folders ?? [];
  const projects = projectsQuery.data?.projects ?? [];
  const presets = presetsQuery.data?.presets ?? [];
  const vaultStatus = isOwner ? (vaultQuery.data ?? null) : null;

  const handleActiveRunConnectionState = React.useCallback(
    (runId: string, state: RunEventsConnectionState) => {
      setRunConnectionStateById((prev) =>
        prev[runId] === state ? prev : { ...prev, [runId]: state },
      );
    },
    [],
  );

  const handleActiveRunFinished = React.useCallback(
    (target: ActiveRunTarget, failedError?: string | null) => {
      const targetScope = `${target.workspaceId}::${target.projectId}`;
      setActiveRunsByScope((prev) => {
        const current = prev[targetScope];
        if (!current || current.runId !== target.runId) return prev;
        const next = { ...prev };
        delete next[targetScope];
        return next;
      });
      setRunConnectionStateById((prev) => {
        if (!(target.runId in prev)) return prev;
        const next = { ...prev };
        delete next[target.runId];
        return next;
      });
      if (failedError && target.workspaceId === latestWorkspaceRef.current) {
        setRunErrorsByScope((prev) => ({
          ...prev,
          [targetScope]: failedError,
        }));
      }
      void queryClient.invalidateQueries({
        queryKey: queryKeys.projects.list(target.workspaceId),
      });
      void queryClient.invalidateQueries({
        queryKey: [
          "ws",
          target.workspaceId,
          "projects",
          target.projectId,
          "detail",
        ],
      });
    },
    [queryClient],
  );

  const handleActiveRunPermanentError = React.useCallback(
    (target: ActiveRunTarget, message: string) => {
      const targetScope = `${target.workspaceId}::${target.projectId}`;
      setActiveRunsByScope((prev) => {
        const current = prev[targetScope];
        if (!current || current.runId !== target.runId) return prev;
        const next = { ...prev };
        delete next[targetScope];
        return next;
      });
      setRunConnectionStateById((prev) => {
        if (!(target.runId in prev)) return prev;
        const next = { ...prev };
        delete next[target.runId];
        return next;
      });
      if (target.workspaceId === latestWorkspaceRef.current) {
        setRunErrorsByScope((prev) => ({
          ...prev,
          [targetScope]: message,
        }));
      }
    },
    [],
  );

  const visibleRunScope =
    activeWorkspaceId && activeProjectId
      ? `${activeWorkspaceId}::${activeProjectId}`
      : null;
  const visibleRunTarget = visibleRunScope
    ? (activeRunsByScope[visibleRunScope] ?? null)
    : null;
  const startingVisibleRun = visibleRunScope
    ? Boolean(startingRunsByScope[visibleRunScope])
    : false;
  const runError = visibleRunScope
    ? (runErrorsByScope[visibleRunScope] ?? null)
    : null;
  const visibleRunConnectionState: RunEventsConnectionState = visibleRunTarget
    ? (runConnectionStateById[visibleRunTarget.runId] ?? "connecting")
    : "idle";

  // Subscribe to SSE-updated run detail cache entry for the currently visible project's run
  const liveRunQuery = useQuery<RunDetailResponse | undefined>({
    queryKey:
      activeWorkspaceId && visibleRunTarget
        ? queryKeys.runs.detail(activeWorkspaceId, visibleRunTarget.runId)
        : ["ws", "__none__", "runs", "__idle__"],
    enabled: false,
    queryFn: () => Promise.resolve(undefined),
  });

  const liveRunData = liveRunQuery.data?.run;
  const liveProgress =
    liveRunData &&
    "progress" in liveRunData &&
    liveRunData.progress &&
    typeof liveRunData.progress === "object"
      ? (liveRunData.progress as {
          totalTasks?: number;
          completedTasks?: number;
          currentBrand?: string | null;
        })
      : null;

  const isRunningActiveProject = Boolean(
    startingVisibleRun ||
      (visibleRunTarget &&
        visibleRunTarget.workspaceId === activeWorkspaceId &&
        visibleRunTarget.projectId === activeProjectId),
  );

  // Navigation helpers
  const navigateTo = React.useCallback(
    (href: string, replace = false) => {
      if (router) {
        void router.navigate({ href, replace });
      }
    },
    [router],
  );

  const handleSelectProject = React.useCallback(
    (projectId: string) => {
      navigateTo(`/projects/${encodeURIComponent(projectId)}/overview`);
    },
    [navigateTo],
  );

  const handleNavigateBrand = React.useCallback(
    (
      brandId: string,
      tab: BrandCategoryTabId = "overview",
      search?: { highlightCampaign?: string; highlightOffer?: string },
    ) => {
      const targetProjectId = activeProjectId ?? detail?.project.id;
      if (!targetProjectId) return;
      const params = new URLSearchParams();
      if (search?.highlightCampaign) {
        params.set("highlightCampaign", search.highlightCampaign);
      }
      if (search?.highlightOffer) {
        params.set("highlightOffer", search.highlightOffer);
      }
      const qs = params.toString();
      navigateTo(
        `/projects/${encodeURIComponent(targetProjectId)}/brands/${encodeURIComponent(brandId)}/${encodeURIComponent(tab)}${qs ? `?${qs}` : ""}`,
      );
    },
    [activeProjectId, detail?.project.id, navigateTo],
  );

  const handleNavigateProjectTab = React.useCallback(
    (tab: ProjectSubTabId) => {
      const targetProjectId = activeProjectId ?? detail?.project.id;
      if (!targetProjectId) return;
      navigateTo(
        `/projects/${encodeURIComponent(targetProjectId)}/${encodeURIComponent(tab)}`,
      );
    },
    [activeProjectId, detail?.project.id, navigateTo],
  );

  // Layer 1 Refresh trigger -> POST /api/projects/:id/runs (202 { runId }) -> per-project SSE (Round 2 P0.1)
  const handleStartRefresh = React.useCallback(async () => {
    if (!canWrite || !activeWorkspaceId || !activeProjectId) {
      return;
    }
    const originScope = `${activeWorkspaceId}::${activeProjectId}`;
    if (startingRunsByScope[originScope] || activeRunsByScope[originScope]) {
      return;
    }

    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    const capturedWorkspaceId = activeWorkspaceId;
    const capturedProjectId = activeProjectId;
    const capturedSessionGen = latestSessionGenRef.current;
    const gen = (refreshGenByScopeRef.current.get(originScope) ?? 0) + 1;
    refreshGenByScopeRef.current.set(originScope, gen);

    setStartingRunsByScope((prev) => ({ ...prev, [originScope]: true }));
    setRunErrorsByScope((prev) => {
      if (!(originScope in prev)) return prev;
      const next = { ...prev };
      delete next[originScope];
      return next;
    });

    try {
      const res = await apiFetchJson<{ runId: string; status?: string }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/runs`,
        {
          method: "POST",
          workspaceId: capturedWorkspaceId,
          signal: controller.signal,
          fetch: appFetch,
        },
      );
      // Round 2 P0.1: Do NOT discard accepted runs just because the user navigated
      // to another project in the same workspace! Guard strictly by workspace, session,
      // deletion status, and this originating project's refresh generation.
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen ||
        deletedProjectIdsRef.current.has(capturedProjectId) ||
        refreshGenByScopeRef.current.get(originScope) !== gen
      ) {
        return;
      }
      if (res?.runId) {
        setActiveRunsByScope((prev) => ({
          ...prev,
          [originScope]: {
            workspaceId: capturedWorkspaceId,
            projectId: capturedProjectId,
            runId: res.runId,
          },
        }));
      }
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen ||
        deletedProjectIdsRef.current.has(capturedProjectId) ||
        refreshGenByScopeRef.current.get(originScope) !== gen
      ) {
        return;
      }
      setRunErrorsByScope((prev) => ({
        ...prev,
        [originScope]:
          err instanceof Error ? err.message : "Failed to start data refresh.",
      }));
    } finally {
      activeAbortControllersRef.current.delete(controller);
      if (
        isMountedRef.current &&
        latestWorkspaceRef.current === capturedWorkspaceId &&
        latestSessionGenRef.current === capturedSessionGen &&
        refreshGenByScopeRef.current.get(originScope) === gen
      ) {
        setStartingRunsByScope((prev) => {
          if (!(originScope in prev)) return prev;
          const next = { ...prev };
          delete next[originScope];
          return next;
        });
      }
    }
  }, [
    canWrite,
    activeWorkspaceId,
    activeProjectId,
    startingRunsByScope,
    activeRunsByScope,
    appFetch,
  ]);

  // Workspace-scoped Export download via createBrowserApiFetch + revoked Object URL (ZERO raw <a href="/api/...">)
  const handleDownloadExport = React.useCallback(
    async (format: ProjectExportFormat, brandId?: string | null) => {
      if (!activeWorkspaceId || !activeProjectId || !detail) return;
      const targetBrandId =
        format === "brand-dossier-md"
          ? (brandId ?? activeBrandId ?? detail.brands[0]?.id ?? null)
          : null;
      if (format === "brand-dossier-md" && !targetBrandId) {
        setExportError("Select a brand to export a Brand Dossier.");
        return;
      }

      downloadAbortRef.current?.abort();
      const controller = new AbortController();
      downloadAbortRef.current = controller;

      const capturedScope = scopeKey;
      const capturedWorkspaceId = activeWorkspaceId;
      const capturedProjectId = activeProjectId;
      const capturedProjectName = detail.project.name;
      const gen = ++downloadGenRef.current;

      setExportingFormat(format);
      setExportError(null);
      setExportMenuOpen(false);

      // P0.4: Pin export strictly to the displayed detail's snapshot & baseline IDs
      // (or explicit selector overrides) so a newer in-progress run cannot hijack exports.
      const effectiveExportRunId = selectedRunId ?? detail.activeRunId ?? null;
      const effectiveExportCompareRunId =
        compareRunId ?? detail.beforeRunId ?? null;

      const url = buildProjectExportPath(capturedProjectId, format, {
        runId: effectiveExportRunId,
        compareRunId: effectiveExportCompareRunId,
        brandId: targetBrandId,
      });

      try {
        const browserFetch = createBrowserApiFetch(
          () => capturedWorkspaceId,
          appFetch,
          {
            hasWorkspaceOverride: true,
            workspaceOverride: capturedWorkspaceId,
          },
        );
        const res = await browserFetch(url, {
          method: "GET",
          signal: controller.signal,
        });
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          latestScopeRef.current !== capturedScope ||
          downloadGenRef.current !== gen
        ) {
          return;
        }
        if (!res.ok) {
          await parseApiResponse<never>(res);
          return;
        }

        const blob = await res.blob();
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          latestScopeRef.current !== capturedScope ||
          downloadGenRef.current !== gen
        ) {
          return;
        }

        const filename = parseFilenameFromDisposition(
          res.headers.get("content-disposition"),
          fallbackFilenameForFormat(capturedProjectName, format),
        );

        const objectUrl = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = objectUrl;
        link.download = filename;
        link.rel = "noopener";
        link.style.display = "none";
        document.body.appendChild(link);
        try {
          link.click();
        } finally {
          link.remove();
          URL.revokeObjectURL(objectUrl);
        }
      } catch (err) {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          latestScopeRef.current !== capturedScope ||
          downloadGenRef.current !== gen
        ) {
          return;
        }
        setExportError(
          err instanceof Error ? err.message : "Failed to download export.",
        );
      } finally {
        if (downloadAbortRef.current === controller) {
          downloadAbortRef.current = null;
        }
        if (
          isMountedRef.current &&
          latestScopeRef.current === capturedScope &&
          downloadGenRef.current === gen
        ) {
          setExportingFormat(null);
        }
      }
    },
    [
      activeWorkspaceId,
      activeProjectId,
      detail,
      activeBrandId,
      scopeKey,
      selectedRunId,
      compareRunId,
      appFetch,
    ],
  );

  // Round 4 P0.2 + Round 2 P0.3/P0.5: Coordinate ALL project-list invalidations
  // through QueryClient after cancelling any older in-flight GET and bumping
  // listRefreshGenRef, using the shared generation-independent queryFn and
  // propagating refresh success/failure so a failed superseding folder refresh
  // triggers a fresh retry before handleDeleteProject redirects.
  const invalidateProjectList = React.useCallback(
    async (targetWorkspaceId: string): Promise<boolean> => {
      const targetGen = ++listRefreshGenRef.current;
      const listKey = queryKeys.projects.list(targetWorkspaceId);
      const task = (async (): Promise<boolean> => {
        await queryClient.cancelQueries({ queryKey: listKey, exact: true });
        try {
          await queryClient.fetchQuery<{ projects: ProjectSummary[] }>({
            queryKey: listKey,
            staleTime: 0,
            retry: false,
            queryFn: createProjectsListQueryFn(targetWorkspaceId),
          });
          lastListInvalidationOutcomeRef.current = {
            gen: targetGen,
            ok: true,
            completedFailure: false,
          };
          return true;
        } catch {
          const wasSuperseded = listRefreshGenRef.current !== targetGen;
          if (lastListInvalidationOutcomeRef.current.gen <= targetGen) {
            lastListInvalidationOutcomeRef.current = {
              gen: targetGen,
              ok: false,
              completedFailure: !wasSuperseded,
            };
          }
          return false;
        }
      })();
      activeListInvalidationRef.current = task;
      try {
        return await task;
      } finally {
        if (activeListInvalidationRef.current === task) {
          activeListInvalidationRef.current = null;
        }
      }
    },
    [queryClient, createProjectsListQueryFn],
  );

  // Sidebar & folder mutations (all workspace-scoped + independently guarded: P0.2, P0.5, P0.6)
  const handleLoadPreset = async (preset: PresetDefinition) => {
    if (!canWrite || !activeWorkspaceId || loadingPreset) return;
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    const capturedWorkspaceId = activeWorkspaceId;
    const capturedSessionGen = latestSessionGenRef.current;
    const capturedNavEpoch = navigationEpochRef.current;
    const capturedPathname = latestPathnameRef.current;
    const gen = ++presetGenRef.current;

    setLoadingPreset(true);
    setWorkspaceActionError(null);
    try {
      const created = await apiFetchJson<{ id: string }>("/api/projects", {
        method: "POST",
        workspaceId: capturedWorkspaceId,
        json: { presetId: preset.id },
        signal: controller.signal,
        fetch: appFetch,
      });

      // P0.2: Always invalidate the originating workspace's project list when a write succeeds
      // (as long as the session & workspace have not changed) regardless of unrelated actions.
      if (
        latestWorkspaceRef.current === capturedWorkspaceId &&
        latestSessionGenRef.current === capturedSessionGen
      ) {
        await invalidateProjectList(capturedWorkspaceId);
      }

      // P0.6: Recheck lifetime, session, workspace, and current route AFTER the final await
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen ||
        navigationEpochRef.current !== capturedNavEpoch ||
        latestPathnameRef.current !== capturedPathname ||
        presetGenRef.current !== gen
      ) {
        return;
      }

      deleteRedirectGenRef.current += 1;
      navigateTo(`/projects/${encodeURIComponent(created.id)}/overview`);
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen ||
        presetGenRef.current !== gen
      ) {
        return;
      }
      setWorkspaceActionError(
        err instanceof Error ? err.message : "Failed to load demo preset.",
      );
    } finally {
      activeAbortControllersRef.current.delete(controller);
      if (
        isMountedRef.current &&
        latestWorkspaceRef.current === capturedWorkspaceId &&
        latestSessionGenRef.current === capturedSessionGen &&
        presetGenRef.current === gen
      ) {
        setLoadingPreset(false);
      }
    }
  };

  const handleDeleteProject = async (id: string) => {
    if (!canWrite || !activeWorkspaceId) return;
    const capturedWorkspaceId = activeWorkspaceId;
    const capturedSessionGen = latestSessionGenRef.current;
    const capturedNavEpoch = navigationEpochRef.current;
    const deletedScopeKey = `${capturedWorkspaceId}::${id}`;
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);

    try {
      await apiFetchJson<{ deleted: boolean }>(
        `/api/projects/${encodeURIComponent(id)}`,
        {
          method: "DELETE",
          workspaceId: capturedWorkspaceId,
          signal: controller.signal,
          fetch: appFetch,
        },
      );

      // Record deleted project ID so no stale/overlapping list GET can resurrect it (Round 2 P0.2)
      deletedProjectIdsRef.current.add(id);

      // Round 4 P0.3: Retire active run, starting Refresh, and Treg tracking ONLY AFTER
      // DELETE is confirmed by the server so a failed DELETE never breaks an active run!
      refreshGenByScopeRef.current.set(
        deletedScopeKey,
        (refreshGenByScopeRef.current.get(deletedScopeKey) ?? 0) + 1,
      );
      setActiveRunsByScope((prev) => {
        if (!(deletedScopeKey in prev)) return prev;
        const next = { ...prev };
        delete next[deletedScopeKey];
        return next;
      });
      setStartingRunsByScope((prev) => {
        if (!(deletedScopeKey in prev)) return prev;
        const next = { ...prev };
        delete next[deletedScopeKey];
        return next;
      });
      setRunErrorsByScope((prev) => {
        if (!(deletedScopeKey in prev)) return prev;
        const next = { ...prev };
        delete next[deletedScopeKey];
        return next;
      });
      setActiveTregRunsByScope((prev) => {
        if (!(deletedScopeKey in prev)) return prev;
        const next = { ...prev };
        delete next[deletedScopeKey];
        return next;
      });

      // P0.5: Cancel and evict the deleted project's entire query subtree immediately
      // so Back navigation or revisits can NEVER render stale cached editable data!
      const deletedProjectPrefix = [
        "ws",
        capturedWorkspaceId,
        "projects",
        id,
      ] as const;
      await queryClient.cancelQueries({ queryKey: deletedProjectPrefix });
      queryClient.removeQueries({ queryKey: deletedProjectPrefix });

      if (
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen
      ) {
        return;
      }

      // Round 4 P0.2 + M6a M5b-4: Coordinate post-delete list reads strictly through
      // QueryClient after cancelling older in-flight reads, guarding cache writes by
      // monotonic listRefreshGenRef while tracking redirect ownership separately in
      // deleteRedirectGenRef so concurrent folder mutations (handleDeleteFolder /
      // handleAssignProjectFolder) can refresh the list without cancelling redirect
      // away from a deleted project route!
      const listKey = queryKeys.projects.list(capturedWorkspaceId);
      const deleteGen = ++deleteRedirectGenRef.current;
      const postDeleteListGen = ++listRefreshGenRef.current;
      await queryClient.cancelQueries({ queryKey: listKey, exact: true });
      queryClient.setQueryData<{ projects: ProjectSummary[] }>(
        listKey,
        (prev) =>
          prev
            ? {
                projects: prev.projects.filter(
                  (p) => p.id !== id && !deletedProjectIdsRef.current.has(p.id),
                ),
              }
            : prev,
      );

      const isDeleteOwner = () =>
        isMountedRef.current &&
        !controller.signal.aborted &&
        latestWorkspaceRef.current === capturedWorkspaceId &&
        latestSessionGenRef.current === capturedSessionGen &&
        deleteRedirectGenRef.current === deleteGen;

      if (!isDeleteOwner()) {
        return;
      }

      const fetchFreshProjectList = async (): Promise<ProjectSummary[]> => {
        const onControllerAbort = () => {
          void queryClient.cancelQueries({ queryKey: listKey, exact: true });
        };
        if (controller.signal.aborted) {
          throw new DOMException(
            "Delete project list fetch aborted",
            "AbortError",
          );
        }
        controller.signal.addEventListener("abort", onControllerAbort, {
          once: true,
        });
        try {
          const freshRes = await queryClient.fetchQuery<{
            projects: ProjectSummary[];
          }>({
            queryKey: listKey,
            staleTime: 0,
            retry: false,
            queryFn: createProjectsListQueryFn(capturedWorkspaceId),
          });
          return (freshRes.projects ?? []).filter(
            (p) => !deletedProjectIdsRef.current.has(p.id),
          );
        } finally {
          controller.signal.removeEventListener("abort", onControllerAbort);
        }
      };

      // Round 4 P0.2 + Round 2 P0.3 + Round 4 P0.4: Coordinate post-delete list
      // reads strictly through QueryClient. Re-evaluate the latest generation
      // after every supersession, count ONLY completed non-superseded failures
      // against the retry limit, and await a fresh retry while this delete still
      // owns navigation whenever a superseding folder refresh fails (e.g. 500).
      const awaitActiveListInvalidations = async (): Promise<boolean> => {
        while (true) {
          const pending = activeListInvalidationRef.current;
          if (!pending) return true;
          await pending.catch(() => false);
          if (!isDeleteOwner()) {
            return false;
          }
        }
      };

      const MAX_OWN_COMPLETED_FAILURES = 2;
      const MAX_SUPERSEDED_COMPLETED_FAILURES = 5;
      let ownCompletedFailures = 0;
      let supersededCompletedFailures = 0;
      let currentAttemptGen = postDeleteListGen;
      let postDeleteProjects: ProjectSummary[] | null = null;
      let resolvedFromFreshRead = false;

      while (true) {
        if (!isDeleteOwner()) {
          return;
        }

        if (listRefreshGenRef.current !== currentAttemptGen) {
          if (!(await awaitActiveListInvalidations())) {
            return;
          }

          const latestGen = listRefreshGenRef.current;
          const latestOutcome = lastListInvalidationOutcomeRef.current;
          if (latestOutcome.gen === latestGen && latestOutcome.ok) {
            const cached = queryClient.getQueryData<{
              projects: ProjectSummary[];
            }>(listKey);
            postDeleteProjects = (cached?.projects ?? []).filter(
              (p) => !deletedProjectIdsRef.current.has(p.id),
            );
            resolvedFromFreshRead = true;
            break;
          }

          if (
            latestOutcome.gen === latestGen &&
            latestOutcome.completedFailure
          ) {
            supersededCompletedFailures += 1;
            if (
              supersededCompletedFailures >= MAX_SUPERSEDED_COMPLETED_FAILURES
            ) {
              break;
            }
          }

          currentAttemptGen = ++listRefreshGenRef.current;
          await queryClient.cancelQueries({ queryKey: listKey, exact: true });
          if (!isDeleteOwner()) {
            return;
          }
          if (listRefreshGenRef.current !== currentAttemptGen) {
            continue;
          }
        }

        try {
          postDeleteProjects = await fetchFreshProjectList();
          if (!isDeleteOwner()) {
            return;
          }
          if (listRefreshGenRef.current === currentAttemptGen) {
            resolvedFromFreshRead = true;
            break;
          }
          // Superseded while resolving -> re-evaluate latest generation on next iteration.
        } catch {
          if (!isDeleteOwner()) {
            return;
          }
          if (listRefreshGenRef.current !== currentAttemptGen) {
            // Cancelled/superseded by a concurrent folder mutation — do NOT count
            // as a completed failure; re-evaluate the superseding generation!
            continue;
          }
          ownCompletedFailures += 1;
          if (ownCompletedFailures >= MAX_OWN_COMPLETED_FAILURES) {
            break;
          }
          currentAttemptGen = ++listRefreshGenRef.current;
          await queryClient.cancelQueries({ queryKey: listKey, exact: true });
        }
      }

      if (!resolvedFromFreshRead) {
        const cached = queryClient.getQueryData<{
          projects: ProjectSummary[];
        }>(listKey);
        postDeleteProjects = (cached?.projects ?? []).filter(
          (p) => !deletedProjectIdsRef.current.has(p.id),
        );
      }

      // Round 4 P0.1 + P0.5 + P0.6 + M5b-4: Recheck mounted lifetime, session, workspace,
      // route stability, and delete-redirect ownership AFTER all awaits. If the unchanged
      // current route belongs to ANY confirmed deleted project ID, redirect using the
      // latest post-delete list!
      if (!isDeleteOwner() || navigationEpochRef.current !== capturedNavEpoch) {
        return;
      }

      const currentProjectId = latestProjectIdRef.current;
      if (
        currentProjectId &&
        deletedProjectIdsRef.current.has(currentProjectId)
      ) {
        const remaining = (postDeleteProjects ?? []).filter(
          (p) => !deletedProjectIdsRef.current.has(p.id),
        );
        if (remaining[0]) {
          navigateTo(
            `/projects/${encodeURIComponent(remaining[0].id)}/overview`,
            true,
          );
        } else {
          navigateTo("/", true);
        }
      }
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen
      ) {
        return;
      }
      setWorkspaceActionError(
        err instanceof Error ? err.message : "Failed to delete project.",
      );
    } finally {
      activeAbortControllersRef.current.delete(controller);
    }
  };

  const handleCreateFolder = async (name: string) => {
    if (!canWrite || !activeWorkspaceId) return;
    const capturedWorkspaceId = activeWorkspaceId;
    const capturedSessionGen = latestSessionGenRef.current;
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    try {
      await apiFetchJson("/api/folders", {
        method: "POST",
        workspaceId: capturedWorkspaceId,
        json: { name },
        signal: controller.signal,
        fetch: appFetch,
      });
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen
      ) {
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: queryKeys.folders(capturedWorkspaceId),
      });
    } finally {
      activeAbortControllersRef.current.delete(controller);
    }
  };

  const handleRenameFolder = async (folderId: string, name: string) => {
    if (!canWrite || !activeWorkspaceId) return;
    const capturedWorkspaceId = activeWorkspaceId;
    const capturedSessionGen = latestSessionGenRef.current;
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    try {
      await apiFetchJson(`/api/folders/${encodeURIComponent(folderId)}`, {
        method: "PATCH",
        workspaceId: capturedWorkspaceId,
        json: { name },
        signal: controller.signal,
        fetch: appFetch,
      });
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen
      ) {
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: queryKeys.folders(capturedWorkspaceId),
      });
    } finally {
      activeAbortControllersRef.current.delete(controller);
    }
  };

  const handleDeleteFolder = async (folderId: string) => {
    if (!canWrite || !activeWorkspaceId) return;
    const capturedWorkspaceId = activeWorkspaceId;
    const capturedSessionGen = latestSessionGenRef.current;
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    try {
      await apiFetchJson(`/api/folders/${encodeURIComponent(folderId)}`, {
        method: "DELETE",
        workspaceId: capturedWorkspaceId,
        signal: controller.signal,
        fetch: appFetch,
      });
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen
      ) {
        return;
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.folders(capturedWorkspaceId),
        }),
        invalidateProjectList(capturedWorkspaceId),
      ]);
    } finally {
      activeAbortControllersRef.current.delete(controller);
    }
  };

  const handleAssignProjectFolder = async (
    projectId: string,
    folderId: string | null,
  ) => {
    if (!canWrite || !activeWorkspaceId) return;
    const capturedWorkspaceId = activeWorkspaceId;
    const capturedSessionGen = latestSessionGenRef.current;
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    try {
      await apiFetchJson(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: "PATCH",
        workspaceId: capturedWorkspaceId,
        json: { folderId },
        signal: controller.signal,
        fetch: appFetch,
      });
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestWorkspaceRef.current !== capturedWorkspaceId ||
        latestSessionGenRef.current !== capturedSessionGen
      ) {
        return;
      }
      await Promise.all([
        invalidateProjectList(capturedWorkspaceId),
        queryClient.invalidateQueries({
          queryKey: [
            "ws",
            capturedWorkspaceId,
            "projects",
            projectId,
            "detail",
          ],
        }),
      ]);
    } finally {
      activeAbortControllersRef.current.delete(controller);
    }
  };

  const handleWorkspaceChange = async (nextWorkspaceId: string) => {
    if (
      !nextWorkspaceId ||
      nextWorkspaceId === activeWorkspaceId ||
      isSigningOut
    ) {
      return;
    }
    setSwitchingWorkspace(true);
    setWorkspaceActionError(null);
    try {
      await switchWorkspace(nextWorkspaceId);
      navigateTo("/", true);
    } catch (err) {
      setWorkspaceActionError(
        err instanceof Error ? err.message : "Failed to switch workspace.",
      );
    } finally {
      setSwitchingWorkspace(false);
    }
  };

  const handleSignOut = async () => {
    setWorkspaceActionError(null);
    // P1-Sec.2: Immediately purge client Treg handoff stores & bump epoch on sign-out
    clearAllPersistedTregRuns();
    setActiveTregRunsByScope({});
    setDismissedServerTregRunIds({});
    const outcome = await signOut();
    if (outcome.confirmed) {
      navigateTo("/login", true);
    }
  };

  const handleRetrySignOut = async () => {
    setWorkspaceActionError(null);
    const outcome = await retrySignOut();
    if (outcome.confirmed) {
      navigateTo("/login", true);
    }
  };

  const handleOverridesSaved = React.useCallback(async () => {
    if (!activeWorkspaceId) return;
    await queryClient.invalidateQueries({
      queryKey: queryKeys.projects.list(activeWorkspaceId),
    });
    if (activeProjectId) {
      await queryClient.invalidateQueries({
        queryKey: [
          "ws",
          activeWorkspaceId,
          "projects",
          activeProjectId,
          "detail",
        ],
      });
    }
  }, [activeWorkspaceId, activeProjectId, queryClient]);

  const tregScopeKey =
    activeWorkspaceId && activeProjectId
      ? `${activeWorkspaceId}::${activeProjectId}`
      : null;
  const localTregRun = tregScopeKey
    ? (activeTregRunsByScope[tregScopeKey] ?? null)
    : null;
  // P1-Sec.2: Recover shared in-progress or uncertain Layer 2 Treg runs strictly
  // from the authorized server read (`detail.runs`) when no local session entry exists.
  const serverRecoveredTregRunId = React.useMemo(() => {
    if (!isOwner || !detail) return null;
    const match = detail.runs.find(
      (r) =>
        r.layerScope === "layer2_treg" &&
        !dismissedServerTregRunIds[r.id] &&
        (r.status === "queued" ||
          r.status === "running" ||
          r.costStatus === "uncertain"),
    );
    return match?.id ?? null;
  }, [isOwner, detail, dismissedServerTregRunIds]);
  const activeTregRunId = localTregRun?.runId ?? serverRecoveredTregRunId;
  const activeTregApprovedBrandIds =
    localTregRun &&
    (!openTregDialogRunId || localTregRun.runId === openTregDialogRunId)
      ? localTregRun.approvedBrandIds
      : null;
  const activeTregRun = activeTregRunId ? { runId: activeTregRunId } : null;

  const handleOpenImportAds = React.useCallback(
    (brandId?: string | null) => {
      if (!isOwner || !activeWorkspaceId || !activeProjectId) return;
      setTregDefaultBrandId(brandId ?? activeBrandId ?? null);
      // Round 2 P0.4 + Round 4 P0.4: Snapshot both the active Treg run ID and the
      // open dialog's (workspaceId, projectId) scope at dialog open time.
      openTregDialogScopeRef.current = {
        workspaceId: activeWorkspaceId,
        projectId: activeProjectId,
      };
      setOpenTregDialogRunId(activeTregRunId);
      setTregOpen(true);
    },
    [
      isOwner,
      activeWorkspaceId,
      activeProjectId,
      activeBrandId,
      activeTregRunId,
    ],
  );

  const handleOpenDossier = React.useCallback(
    (brand: BrandInput, focusCapability?: string) => {
      setDossierState({ open: true, brand, focusCapability });
    },
    [],
  );
  const tregConfigured =
    isOwner &&
    Boolean(vaultStatus?.secrets.some((s) => s.secretKey === "treg_api_token"));

  const layer1Runs = (detail?.runs ?? []).filter(
    (r) => r.layerScope === "layer1",
  );
  const activeBrand =
    detail && activeBrandId
      ? (detail.brands.find((b) => b.id === activeBrandId) ?? null)
      : null;

  const dossierObservations = React.useMemo(() => {
    if (!detail || !dossierState.brand) return [];
    const list = [];
    for (const cap of detail.matrix.capabilities) {
      const cell = detail.matrix.cells[cap]?.[dossierState.brand.id];
      if (cell) list.push(...cell.observations);
    }
    return list;
  }, [detail, dossierState.brand]);

  const progressTotal = liveProgress?.totalTasks ?? 0;
  const progressDone = liveProgress?.completedTasks ?? 0;
  const progressPct =
    progressTotal > 0
      ? Math.min(100, (progressDone / progressTotal) * 100)
      : 12;

  const workspaceContextValue =
    React.useMemo<ProjectWorkspaceContextValue>(() => {
      return {
        workspaceId: activeWorkspaceId,
        projectId: activeProjectId ?? "",
        detail,
        loadingDetail: projectDetailQuery.isLoading,
        selectedRunId,
        compareRunId,
        devMode,
        canWrite,
        isOwner,
        isRunning: isRunningActiveProject,
        onStartRefresh: handleStartRefresh,
        onOpenImportAds: handleOpenImportAds,
        onOpenDossier: handleOpenDossier,
        onOverridesSaved: handleOverridesSaved,
        onNavigateBrand: handleNavigateBrand,
        onNavigateProjectTab: handleNavigateProjectTab,
        fetch: appFetch,
      };
    }, [
      activeWorkspaceId,
      activeProjectId,
      detail,
      projectDetailQuery.isLoading,
      selectedRunId,
      compareRunId,
      devMode,
      canWrite,
      isOwner,
      isRunningActiveProject,
      handleStartRefresh,
      handleOpenImportAds,
      handleOpenDossier,
      handleOverridesSaved,
      handleNavigateBrand,
      handleNavigateProjectTab,
      appFetch,
    ]);

  const settingsHref = isOwner ? "/settings/vault" : "/settings/media";

  return (
    <div
      className="flex min-h-screen bg-background text-foreground"
      data-testid="benchmark-workspace"
    >
      {/* Left Sidebar */}
      <SidebarTree
        folders={folders}
        projects={projects}
        presets={presets}
        activeProjectId={activeProjectId}
        activeBrandId={activeBrandId}
        loadingPreset={loadingPreset}
        vaultStatus={vaultStatus}
        devMode={devMode}
        canWrite={canWrite}
        isOwner={isOwner}
        onSelectProject={handleSelectProject}
        onSelectBrand={(projId, brandId) =>
          navigateTo(
            `/projects/${encodeURIComponent(projId)}/brands/${encodeURIComponent(brandId)}/overview`,
          )
        }
        onCreateProject={(folderId) => {
          if (!canWrite) return;
          setNewProjectFolderId(folderId ?? null);
          setNewProjectOpen(true);
        }}
        onLoadPreset={(preset) => void handleLoadPreset(preset)}
        onDeleteProject={(id) => void handleDeleteProject(id)}
        onAssignProjectFolder={handleAssignProjectFolder}
        onCreateFolder={handleCreateFolder}
        onRenameFolder={handleRenameFolder}
        onDeleteFolder={handleDeleteFolder}
        onOpenSettings={() => {
          if (isOwner) setVaultOpen(true);
        }}
        onOpenGeneralSettings={() => navigateTo("/settings/media")}
      />

      {/* Right Main Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Global Top Header Bar */}
        <header className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 border-b border-border bg-card/90 px-6 py-2.5 backdrop-blur-sm">
          <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            {detail ? (
              <>
                <span className="truncate font-medium text-foreground">
                  {detail.project.name}
                </span>
                {activeBrand && (
                  <>
                    <span>/</span>
                    <span className="truncate font-medium text-indigo-700">
                      {activeBrand.name}
                    </span>
                  </>
                )}
              </>
            ) : (
              <span className="font-medium text-foreground">
                {PERCA_PRODUCT_NAME} Workspace
              </span>
            )}
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {memberships.length > 1 && (
              <label className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2 py-1 text-xs text-muted-foreground">
                <Building2 className="size-3.5 shrink-0" />
                <span className="sr-only">Active workspace</span>
                <select
                  aria-label="Active workspace"
                  value={activeWorkspaceId ?? ""}
                  disabled={switchingWorkspace || isSigningOut}
                  onChange={(e) => void handleWorkspaceChange(e.target.value)}
                  className="bg-transparent text-xs font-medium text-foreground focus:outline-none disabled:opacity-60"
                >
                  {memberships.map((m) => (
                    <option key={m.workspaceId} value={m.workspaceId}>
                      {m.workspaceName} ({m.role})
                    </option>
                  ))}
                </select>
              </label>
            )}

            {role && (
              <span
                data-testid="workspace-role-badge"
                className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-0.5 text-[11px] font-medium capitalize text-muted-foreground"
              >
                <ShieldCheck className="size-3" />
                {role}
              </span>
            )}

            <button
              type="button"
              role="switch"
              aria-checked={devMode}
              onClick={toggleDevMode}
              className={`inline-flex cursor-pointer items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                devMode
                  ? "border-indigo-300 bg-indigo-50 text-indigo-900"
                  : "border-border bg-background text-muted-foreground hover:text-foreground"
              }`}
            >
              <Code2 className="size-3.5" />
              <span>Dev Mode</span>
              <span
                className={`inline-flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
                  devMode ? "bg-indigo-600" : "bg-muted-foreground/30"
                }`}
              >
                <span
                  className={`size-3 rounded-full bg-white shadow-xs transition-transform ${
                    devMode ? "translate-x-3" : "translate-x-0"
                  }`}
                />
              </span>
            </button>

            <button
              type="button"
              onClick={() => navigateTo(settingsHref)}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
            >
              <Settings className="size-3.5" />
              Admin
            </button>

            <button
              type="button"
              disabled={isSigningOut}
              onClick={() => void handleSignOut()}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-secondary px-2.5 py-1 text-xs font-medium text-secondary-foreground hover:bg-muted disabled:opacity-60"
            >
              <LogOut className="size-3.5" />
              {isSigningOut ? "Signing out..." : "Sign out"}
            </button>
          </div>
        </header>

        {/* Main Workspace Canvas */}
        <main className="flex min-w-0 flex-1 flex-col">
          {/* Unconfirmed sign-out warning */}
          {unconfirmedSignOut && (
            <div className="mx-auto w-full max-w-[1440px] px-6 pt-4">
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/40 bg-destructive/10 px-4 py-3 text-xs text-destructive"
              >
                <div className="flex items-center gap-2">
                  <AlertTriangle className="size-4 shrink-0" />
                  <span>
                    {signOutError ||
                      "Server sign-out was not confirmed. Retry to revoke your session cookie."}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => void handleRetrySignOut()}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-destructive px-3 py-1.5 text-xs font-medium text-destructive-foreground"
                >
                  <RotateCcw className="size-3.5" />
                  Retry sign out
                </button>
              </div>
            </div>
          )}

          {/* Workspace or Export error notices */}
          {(workspaceActionError || runError || exportError) && (
            <div className="mx-auto w-full max-w-[1440px] px-6 pt-4">
              <div
                role="alert"
                className="flex items-center justify-between gap-3 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
              >
                <span>{workspaceActionError || runError || exportError}</span>
                <button
                  type="button"
                  onClick={() => {
                    setWorkspaceActionError(null);
                    if (visibleRunScope) {
                      setRunErrorsByScope((prev) => {
                        if (!(visibleRunScope in prev)) return prev;
                        const next = { ...prev };
                        delete next[visibleRunScope];
                        return next;
                      });
                    }
                    setExportError(null);
                  }}
                  className="cursor-pointer text-[11px] font-medium underline"
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {/* Background per-project SSE subscribers (Round 2 P0.1) */}
          {Object.values(activeRunsByScope).map((target) => (
            <ActiveRunSseSubscriber
              key={`${target.workspaceId}::${target.projectId}::${target.runId}`}
              target={target}
              activeWorkspaceId={activeWorkspaceId}
              fetch={appFetch}
              onConnectionState={handleActiveRunConnectionState}
              onFinished={handleActiveRunFinished}
              onPermanentError={handleActiveRunPermanentError}
            />
          ))}

          {/* Live SSE Refresh Progress Bar */}
          {visibleRunTarget &&
            visibleRunTarget.workspaceId === activeWorkspaceId &&
            visibleRunTarget.projectId === activeProjectId && (
              <div
                className="mx-auto w-full max-w-[1440px] px-6 pt-4"
                data-testid="live-run-sse-bar"
              >
                <div className="rounded-xl border border-sky-200 bg-sky-50/70 px-4 py-3">
                  <NotraProgress
                    value={progressPct}
                    label={
                      liveProgress?.currentBrand
                        ? `Refreshing ${liveProgress.currentBrand}...`
                        : "Refreshing competitor data..."
                    }
                    detail={
                      progressTotal > 0
                        ? `${progressDone}/${progressTotal} checks · SSE ${visibleRunConnectionState}`
                        : `Live SSE (${visibleRunConnectionState})`
                    }
                  />
                </div>
              </div>
            )}

          {!activeProjectId ? (
            <div
              className="flex flex-1 items-center justify-center p-8"
              data-testid="empty-workspace-onboarding"
            >
              <NotraEmpty
                icon={<LayoutGrid className="size-5 text-primary" />}
                title={`Welcome to ${PERCA_PRODUCT_NAME}`}
                description="Organize competitor benchmarks into folders, track website positioning changes over time, compare French banking fee schedules, and inspect ad libraries from one workspace."
                actions={
                  canWrite ? (
                    <>
                      <NotraButton
                        variant="primary"
                        size="lg"
                        onClick={() => {
                          setNewProjectFolderId(null);
                          setNewProjectOpen(true);
                        }}
                      >
                        <Plus className="size-3.5" />
                        Create Project
                      </NotraButton>
                      {presets[0] && (
                        <NotraButton
                          variant="secondary"
                          size="lg"
                          disabled={loadingPreset}
                          onClick={() => {
                            const firstPreset = presets[0];
                            if (firstPreset) void handleLoadPreset(firstPreset);
                          }}
                        >
                          <Sparkles className="size-3.5 text-amber-600" />
                          Load FR Banking Demo
                        </NotraButton>
                      )}
                    </>
                  ) : undefined
                }
              />
            </div>
          ) : projectDetailQuery.isLoading && !detail ? (
            <div className="mx-auto w-full max-w-[1440px] space-y-4 p-6">
              <NotraSkeleton className="h-10 w-72" />
              <NotraSkeleton className="h-64 w-full" radius="xl" />
            </div>
          ) : projectDetailQuery.isError &&
            (!detail ||
              (projectDetailQuery.error instanceof ApiError &&
                (projectDetailQuery.error.status === 404 ||
                  projectDetailQuery.error.status === 403))) ? (
            <div
              className="mx-auto w-full max-w-[1440px] p-6"
              data-testid="project-detail-error"
            >
              <div
                role="alert"
                className="space-y-3 rounded-xl border border-destructive/30 bg-destructive/10 p-6 text-sm text-destructive"
              >
                <p>
                  {projectDetailQuery.error instanceof Error
                    ? projectDetailQuery.error.message
                    : "Project could not be loaded."}
                </p>
                <div className="flex items-center gap-2">
                  <NotraButton
                    variant="secondary"
                    size="sm"
                    onClick={() => void projectDetailQuery.refetch()}
                  >
                    Retry
                  </NotraButton>
                  <NotraButton
                    variant="secondary"
                    size="sm"
                    onClick={() => navigateTo("/", true)}
                  >
                    Back to Workspace
                  </NotraButton>
                </div>
              </div>
            </div>
          ) : detail ? (
            <ProjectWorkspaceProvider value={workspaceContextValue}>
              {activeBrandId ? (
                <div className="mx-auto w-full max-w-[1440px] space-y-4 p-6">
                  {/* Brand-level quick export bar */}
                  <div className="flex items-center justify-end gap-2">
                    <NotraButton
                      variant="secondary"
                      size="sm"
                      disabled={exportingFormat !== null}
                      onClick={() =>
                        void handleDownloadExport(
                          "brand-dossier-md",
                          activeBrandId,
                        )
                      }
                    >
                      <Download className="size-3.5" />
                      {exportingFormat === "brand-dossier-md"
                        ? "Exporting Dossier..."
                        : "Export Brand Dossier (.md)"}
                    </NotraButton>
                  </div>
                  {children}
                </div>
              ) : (
                <div className="mx-auto w-full max-w-[1440px] space-y-5 p-6">
                  {/* Project Header */}
                  <div className="flex flex-wrap items-start justify-between gap-4">
                    <div className="space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2.5">
                        <h2 className="text-xl font-semibold tracking-tight text-foreground">
                          {detail.project.name}
                        </h2>
                        <span className="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                          {detail.project.country}
                        </span>
                        {canWrite && (
                          <label className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground">
                            <Folder className="size-3 text-amber-600" />
                            <select
                              aria-label="Project folder"
                              value={detail.project.folderId || ""}
                              onChange={(e) => {
                                void handleAssignProjectFolder(
                                  detail.project.id,
                                  e.target.value || null,
                                );
                              }}
                              className="cursor-pointer bg-transparent text-[11px] text-foreground focus:outline-none"
                            >
                              <option value="">Uncategorized</option>
                              {folders.map((f) => (
                                <option key={f.id} value={f.id}>
                                  {f.name}
                                </option>
                              ))}
                            </select>
                          </label>
                        )}
                      </div>
                      {detail.project.description && (
                        <p className="max-w-2xl text-xs text-muted-foreground">
                          {detail.project.description}
                        </p>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {canWrite && (
                        <NotraButton
                          variant="primary"
                          size="lg"
                          onClick={() => void handleStartRefresh()}
                          disabled={isRunningActiveProject}
                        >
                          {isRunningActiveProject ? (
                            <NotraSpinner />
                          ) : (
                            <RefreshCw className="size-3.5" />
                          )}
                          {isRunningActiveProject
                            ? "Refreshing..."
                            : "Refresh Data"}
                        </NotraButton>
                      )}

                      {isOwner && (
                        <NotraButton
                          variant="accent"
                          size="lg"
                          onClick={() => handleOpenImportAds(null)}
                          disabled={isRunningActiveProject}
                        >
                          <Coins className="size-3.5" />
                          {devMode ? "Treg Meta Ads" : "Ad Library Import"}
                          {activeTregRun && (
                            <span
                              data-testid="active-treg-run-badge"
                              className="ml-1 rounded-full bg-white/25 px-1.5 py-0.5 text-[10px] font-semibold"
                            >
                              Active
                            </span>
                          )}
                        </NotraButton>
                      )}

                      {/* Workspace-scoped Export Menu (ZERO raw <a href="/api/...">) */}
                      <div className="relative">
                        <NotraButton
                          variant="secondary"
                          size="lg"
                          aria-haspopup="menu"
                          aria-expanded={exportMenuOpen}
                          disabled={exportingFormat !== null}
                          onClick={() => setExportMenuOpen((v) => !v)}
                        >
                          {exportingFormat ? (
                            <NotraSpinner />
                          ) : (
                            <Download className="size-3.5" />
                          )}
                          {exportingFormat ? "Exporting..." : "Export"}
                          <ChevronDown className="size-3 opacity-70" />
                        </NotraButton>

                        {exportMenuOpen && (
                          <div
                            role="menu"
                            aria-label="Export project data"
                            className="absolute right-0 z-30 mt-1.5 w-56 rounded-xl border border-border bg-card p-1.5 shadow-lg"
                          >
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => void handleDownloadExport("json")}
                              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-foreground hover:bg-muted"
                            >
                              <FileJson className="size-3.5 text-muted-foreground" />
                              Project JSON (.json)
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() =>
                                void handleDownloadExport("markdown")
                              }
                              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-foreground hover:bg-muted"
                            >
                              <FileText className="size-3.5 text-muted-foreground" />
                              Project Markdown (.md)
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => void handleDownloadExport("csv")}
                              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-foreground hover:bg-muted"
                            >
                              <FileSpreadsheet className="size-3.5 text-muted-foreground" />
                              Matrix CSV (.csv)
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() =>
                                void handleDownloadExport("battlecard-md")
                              }
                              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-foreground hover:bg-muted"
                            >
                              <Sparkles className="size-3.5 text-muted-foreground" />
                              Battlecard (.md)
                            </button>
                            {detail.brands[0] && (
                              <button
                                type="button"
                                role="menuitem"
                                onClick={() =>
                                  void handleDownloadExport(
                                    "brand-dossier-md",
                                    detail.brands[0]?.id,
                                  )
                                }
                                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-xs text-foreground hover:bg-muted"
                              >
                                <FileText className="size-3.5 text-muted-foreground" />
                                Brand Dossier ({detail.brands[0].name})
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Project Sub-Navigation & Snapshot Selectors */}
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <nav
                      aria-label="Project sections"
                      className="inline-flex flex-wrap rounded-lg border border-border bg-card p-1"
                    >
                      {PROJECT_SUB_TABS.map((tab) => {
                        const isActive = activeSubTab === tab.id;
                        const hasChangesDot =
                          tab.id === "changes" &&
                          detail.messagingDiffs.some(
                            (d) => d.comparisonStatus === "changed",
                          );
                        return (
                          <button
                            key={tab.id}
                            type="button"
                            aria-current={isActive ? "page" : undefined}
                            onClick={() => handleNavigateProjectTab(tab.id)}
                            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                              isActive
                                ? "bg-primary text-primary-foreground shadow-2xs"
                                : "text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            <SubTabIcon id={tab.id} />
                            {tab.label}
                            {hasChangesDot && (
                              <span className="ml-0.5 size-1.5 rounded-full bg-indigo-500" />
                            )}
                          </button>
                        );
                      })}
                    </nav>

                    {layer1Runs.length > 0 && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <label className="flex items-center gap-1.5">
                          <span className="text-muted-foreground">
                            Snapshot:
                          </span>
                          <select
                            aria-label="Snapshot run"
                            value={selectedRunId || detail.activeRunId || ""}
                            onChange={(e) =>
                              setSelectedRunId(e.target.value || null)
                            }
                            className="rounded-lg border border-input bg-card px-2 py-1 text-xs"
                          >
                            {layer1Runs.map((r, idx) => (
                              <option key={r.id} value={r.id}>
                                #{layer1Runs.length - idx} ·{" "}
                                {formatRelativeTime(r.startedAt)}
                              </option>
                            ))}
                          </select>
                        </label>

                        {activeSubTab === "changes" &&
                          layer1Runs.length >= 2 && (
                            <label className="flex items-center gap-1.5">
                              <span className="text-muted-foreground">
                                Compare to:
                              </span>
                              <select
                                aria-label="Compare baseline run"
                                value={compareRunId || detail.beforeRunId || ""}
                                onChange={(e) =>
                                  setCompareRunId(e.target.value || null)
                                }
                                className="rounded-lg border border-input bg-card px-2 py-1 text-xs"
                              >
                                {layer1Runs.map((r, idx) => (
                                  <option key={r.id} value={r.id}>
                                    #{layer1Runs.length - idx} ·{" "}
                                    {formatRelativeTime(r.startedAt)}
                                  </option>
                                ))}
                              </select>
                            </label>
                          )}
                      </div>
                    )}
                  </div>

                  <NotraSeparator />

                  {children}
                </div>
              )}
            </ProjectWorkspaceProvider>
          ) : null}
        </main>
      </div>

      {/* Lazy-Loaded Base UI ^1.0.0 Dialogs */}
      {isOwner && vaultOpen && (
        <React.Suspense fallback={null}>
          <LazySettingsVaultDialog
            open={vaultOpen}
            onOpenChange={setVaultOpen}
            workspaceId={activeWorkspaceId}
            isOwner={isOwner}
            userId={user?.id ?? null}
            sessionGeneration={sessionGeneration}
            vaultStatus={vaultStatus}
            onRefreshVault={async () => {
              if (activeWorkspaceId) {
                await queryClient.invalidateQueries({
                  queryKey: queryKeys.settings.vault(activeWorkspaceId),
                });
              }
            }}
            devMode={devMode}
            fetch={appFetch}
          />
        </React.Suspense>
      )}

      {isOwner && detail && tregOpen && (
        <React.Suspense fallback={null}>
          <LazyTregEnrichDialog
            open={tregOpen}
            onOpenChange={(nextOpen) => {
              setTregOpen(nextOpen);
              if (!nextOpen) {
                openTregDialogScopeRef.current = null;
                setOpenTregDialogRunId(null);
              }
            }}
            workspaceId={activeWorkspaceId}
            projectId={detail.project.id}
            brands={detail.brands}
            defaultBrandId={tregDefaultBrandId ?? activeBrandId}
            activeRunId={openTregDialogRunId}
            activeRunApprovedBrandIds={activeTregApprovedBrandIds}
            userId={user?.id ?? null}
            sessionGeneration={sessionGeneration}
            onRunQueued={(() => {
              // P1-Sec.2: Bind callback strictly to originating owner identity & session lifetime
              const boundUserId = user?.id ?? null;
              const boundSessionGen = sessionGeneration;
              const boundWorkspaceId = activeWorkspaceId;
              return ({
                runId,
                workspaceId: runWsId,
                projectId: runProjId,
                approvedBrandIds,
              }) => {
                if (
                  !isMountedRef.current ||
                  latestUserIdRef.current !== boundUserId ||
                  latestSessionGenRef.current !== boundSessionGen ||
                  latestWorkspaceRef.current !== boundWorkspaceId ||
                  runWsId !== boundWorkspaceId
                ) {
                  return;
                }
                const key = `${runWsId}::${runProjId}`;
                setDismissedServerTregRunIds((prev) => {
                  if (!(runId in prev)) return prev;
                  const next = { ...prev };
                  delete next[runId];
                  return next;
                });
                setActiveTregRunsByScope((prev) => ({
                  ...prev,
                  [key]: { runId, approvedBrandIds },
                }));
                // Round 4 P0.4: Only update the currently open dialog's run ID if the
                // open dialog strictly belongs to the queued run's workspace & project!
                const openScope = openTregDialogScopeRef.current;
                if (
                  openScope &&
                  openScope.workspaceId === runWsId &&
                  openScope.projectId === runProjId &&
                  latestWorkspaceRef.current === runWsId &&
                  latestProjectIdRef.current === runProjId
                ) {
                  setOpenTregDialogRunId(runId);
                }
              };
            })()}
            onRunCleared={(() => {
              const boundUserId = user?.id ?? null;
              const boundSessionGen = sessionGeneration;
              const boundWorkspaceId = activeWorkspaceId;
              const boundProjectId = detail.project.id;
              const boundScopeKey = tregScopeKey;
              return (clearedRunId) => {
                if (
                  !isMountedRef.current ||
                  latestUserIdRef.current !== boundUserId ||
                  latestSessionGenRef.current !== boundSessionGen
                ) {
                  return;
                }
                setDismissedServerTregRunIds((prev) =>
                  prev[clearedRunId] ? prev : { ...prev, [clearedRunId]: true },
                );
                // Round 2 P0.4 + Round 4 P0.4: Clear only the matching open dialog's run ID
                // without affecting another project's open dialog or promoting a second run.
                const openScope = openTregDialogScopeRef.current;
                if (
                  openScope &&
                  openScope.workspaceId === boundWorkspaceId &&
                  openScope.projectId === boundProjectId
                ) {
                  setOpenTregDialogRunId((prev) =>
                    prev === clearedRunId ? null : prev,
                  );
                }
                if (!boundScopeKey) return;
                setActiveTregRunsByScope((prev) => {
                  const current = prev[boundScopeKey];
                  if (!current || current.runId !== clearedRunId) return prev;
                  const next = { ...prev };
                  delete next[boundScopeKey];
                  return next;
                });
              };
            })()}
            isOwner={isOwner}
            vaultReady={Boolean(vaultStatus?.vaultReady)}
            tregConfigured={tregConfigured}
            devMode={devMode}
            onOpenSettings={() => setVaultOpen(true)}
            onCompleted={handleOverridesSaved}
            fetch={appFetch}
          />
        </React.Suspense>
      )}

      {canWrite && newProjectOpen && (
        <React.Suspense fallback={null}>
          <LazyNewProjectDialog
            open={newProjectOpen}
            onOpenChange={setNewProjectOpen}
            workspaceId={activeWorkspaceId}
            canWrite={canWrite}
            folders={folders}
            presets={presets}
            defaultFolderId={newProjectFolderId}
            onSubmitting={() => {
              // Round 2 P0.3: Capture route & session synchronously at submission time (before POST)
              newProjectSubmitOriginRef.current = {
                workspaceId: activeWorkspaceId,
                sessionGen: latestSessionGenRef.current,
                navEpoch: navigationEpochRef.current,
                pathname: latestPathnameRef.current,
              };
            }}
            onCreated={async (projectId) => {
              const origin = newProjectSubmitOriginRef.current ?? {
                workspaceId: activeWorkspaceId,
                sessionGen: latestSessionGenRef.current,
                navEpoch: navigationEpochRef.current,
                pathname: latestPathnameRef.current,
              };
              newProjectSubmitOriginRef.current = null;

              if (
                origin.workspaceId &&
                latestWorkspaceRef.current === origin.workspaceId &&
                latestSessionGenRef.current === origin.sessionGen
              ) {
                await invalidateProjectList(origin.workspaceId);
              }
              // Round 2 P0.3 (P0.6): Recheck mounted lifetime, session, workspace & route
              // captured at SUBMISSION time after list invalidation completes!
              if (
                !isMountedRef.current ||
                latestWorkspaceRef.current !== origin.workspaceId ||
                latestSessionGenRef.current !== origin.sessionGen ||
                navigationEpochRef.current !== origin.navEpoch ||
                latestPathnameRef.current !== origin.pathname
              ) {
                return;
              }
              deleteRedirectGenRef.current += 1;
              navigateTo(`/projects/${encodeURIComponent(projectId)}/overview`);
            }}
            fetch={appFetch}
          />
        </React.Suspense>
      )}

      {detail && dossierState.open && dossierState.brand && (
        <React.Suspense fallback={null}>
          <LazyBrandDossierDrawer
            open={dossierState.open}
            onOpenChange={(open) =>
              setDossierState((prev) => ({
                ...prev,
                open,
                ...(open ? {} : { brand: null }),
              }))
            }
            workspaceId={activeWorkspaceId}
            projectId={detail.project.id}
            brand={dossierState.brand}
            observations={dossierObservations}
            focusCapability={dossierState.focusCapability}
            canWrite={canWrite}
            devMode={devMode}
            onOverridesSaved={handleOverridesSaved}
            fetch={appFetch}
          />
        </React.Suspense>
      )}
    </div>
  );
}
