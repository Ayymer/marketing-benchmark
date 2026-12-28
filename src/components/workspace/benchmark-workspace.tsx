"use client";

import * as React from "react";
import {
  Code2,
  Coins,
  Download,
  FileJson,
  FileText,
  Folder,
  GitCompare,
  LayoutGrid,
  Plus,
  RefreshCw,
  Sparkles,
  Table2,
} from "lucide-react";
import {
  NotraButton,
  NotraEmpty,
  NotraProgress,
  NotraSeparator,
  NotraSkeleton,
  NotraSpinner,
} from "@/components/notra/primitives";
import { SidebarTree } from "./sidebar-tree";
import { CapabilityMatrixView } from "./capability-matrix";
import { MessagingDiffView } from "./messaging-diff-view";
import { ProjectPriceChart } from "./project-price-chart";
import { ProjectTrendsPreview } from "./trend-charts";
import { BrandWorkspace } from "./brand-workspace";
import { SettingsVaultDialog } from "./settings-vault-dialog";
import { TregEnrichDialog } from "./treg-enrich-dialog";
import { NewProjectDialog } from "./new-project-dialog";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import type {
  BrandTrendPoint,
  CapabilityMatrix,
  FolderSummary,
  PresetDefinition,
  ProjectSummary,
  RunSummary,
} from "@/lib/projects/service";
import type { HomepageMessagingDiff } from "@/lib/diff/engine";
import type { VaultStatusResponse } from "@/lib/vault/store";
import {
  capabilityToBrandTab,
  DEV_MODE_STORAGE_KEY,
  type BrandCategoryTabId,
} from "@/lib/ui/labels";
import { formatRelativeTime } from "@/lib/utils";

interface ProjectDetailPayload {
  project: {
    id: string;
    folderId: string | null;
    name: string;
    description: string;
    country: string;
    presetId: string | null;
    createdAt: string;
    updatedAt: string;
  };
  brands: BrandInput[];
  runs: RunSummary[];
  activeRunId: string | null;
  beforeRunId: string | null;
  afterRunId: string | null;
  matrix: CapabilityMatrix;
  messagingDiffs: HomepageMessagingDiff[];
  brandTrends: Record<string, BrandTrendPoint[]>;
}

export function buildProjectExportUrl(
  projectId: string,
  format: "json" | "markdown",
  opts?: { runId?: string | null; compareRunId?: string | null }
): string {
  const params = new URLSearchParams({ format });
  if (opts?.runId) params.set("runId", opts.runId);
  if (opts?.compareRunId) params.set("compareRunId", opts.compareRunId);
  return `/api/projects/${encodeURIComponent(projectId)}/export?${params.toString()}`;
}

export function BenchmarkWorkspace({
  initialFolders,
  initialProjects,
  initialPresets,
}: {
  initialFolders: FolderSummary[];
  initialProjects: ProjectSummary[];
  initialPresets: PresetDefinition[];
}) {
  const [folders, setFolders] = React.useState<FolderSummary[]>(initialFolders);
  const [projects, setProjects] = React.useState<ProjectSummary[]>(initialProjects);
  const [activeProjectId, setActiveProjectId] = React.useState<string | null>(
    initialProjects[0]?.id || null
  );
  const [activeBrandId, setActiveBrandId] = React.useState<string | null>(null);
  const [activeBrandTab, setActiveBrandTab] =
    React.useState<BrandCategoryTabId>("overview");

  const [detail, setDetail] = React.useState<ProjectDetailPayload | null>(null);
  const [loadingDetail, setLoadingDetail] = React.useState(false);
  const [projectTab, setProjectTab] = React.useState<
    "overview" | "price_chart" | "changes"
  >("overview");

  // Global Dev Mode toggle persisted in localStorage
  const [devMode, setDevMode] = React.useState(false);

  React.useEffect(() => {
    try {
      const stored = window.localStorage.getItem(DEV_MODE_STORAGE_KEY);
      if (stored === "true") setDevMode(true);
    } catch {
      // ignore storage errors
    }
  }, []);

  function toggleDevMode() {
    setDevMode((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(DEV_MODE_STORAGE_KEY, next ? "true" : "false");
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }

  // Run selectors
  const [selectedRunId, setSelectedRunId] = React.useState<string | null>(null);
  const [compareRunId, setCompareRunId] = React.useState<string | null>(null);

  // Polling state for refresh run (scoped strictly to the project that launched it)
  const [pollingTarget, setPollingTarget] = React.useState<{
    runId: string;
    projectId: string;
  } | null>(null);
  const [pollingRun, setPollingRun] = React.useState<RunSummary | null>(null);
  const [startingRun, setStartingRun] = React.useState(false);

  // Stale-response guards for project detail fetches (P1 #1)
  const detailAbortRef = React.useRef<AbortController | null>(null);
  const detailReqIdRef = React.useRef(0);
  const activeProjectIdRef = React.useRef<string | null>(activeProjectId);

  React.useEffect(() => {
    activeProjectIdRef.current = activeProjectId;
  }, [activeProjectId]);

  React.useEffect(() => {
    return () => {
      detailAbortRef.current?.abort();
    };
  }, []);

  // Dialog states
  const [vaultStatus, setVaultStatus] = React.useState<VaultStatusResponse | null>(null);
  const [vaultOpen, setVaultOpen] = React.useState(false);
  const [tregOpen, setTregOpen] = React.useState(false);
  const [newProjectOpen, setNewProjectOpen] = React.useState(false);
  const [newProjectFolderId, setNewProjectFolderId] = React.useState<string | null>(null);
  const [loadingPreset, setLoadingPreset] = React.useState(false);

  const refreshFolders = React.useCallback(async () => {
    const res = await fetch("/api/folders");
    if (res.ok) {
      const json = await res.json();
      setFolders(json.folders || []);
    }
  }, []);

  const refreshProjects = React.useCallback(async () => {
    const res = await fetch("/api/projects");
    if (res.ok) {
      const json = await res.json();
      setProjects(json.projects || []);
    }
  }, []);

  const refreshVault = React.useCallback(async () => {
    const res = await fetch("/api/settings/vault");
    if (res.ok) {
      const json = (await res.json()) as VaultStatusResponse;
      setVaultStatus(json);
    }
  }, []);

  const loadProjectDetail = React.useCallback(
    async (
      projectId: string,
      opts?: { runId?: string | null; compareRunId?: string | null }
    ) => {
      // Cancel any prior in-flight project detail request and bump generation counter
      detailAbortRef.current?.abort();
      const controller = new AbortController();
      detailAbortRef.current = controller;
      const reqId = ++detailReqIdRef.current;

      setLoadingDetail(true);
      try {
        const params = new URLSearchParams();
        if (opts?.runId) params.set("runId", opts.runId);
        if (opts?.compareRunId) params.set("compareRunId", opts.compareRunId);
        const qs = params.toString();
        const res = await fetch(
          `/api/projects/${encodeURIComponent(projectId)}${qs ? `?${qs}` : ""}`,
          { signal: controller.signal }
        );
        if (controller.signal.aborted || reqId !== detailReqIdRef.current) {
          return;
        }
        if (res.ok) {
          const json = (await res.json()) as ProjectDetailPayload;
          if (controller.signal.aborted || reqId !== detailReqIdRef.current) {
            return;
          }
          setDetail(json);
          setSelectedRunId(json.activeRunId);
          setCompareRunId(json.beforeRunId);
        }
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          return;
        }
      } finally {
        if (reqId === detailReqIdRef.current) {
          setLoadingDetail(false);
        }
      }
    },
    []
  );

  React.useEffect(() => {
    void refreshVault();
  }, [refreshVault]);

  React.useEffect(() => {
    if (activeProjectId) {
      setSelectedRunId(null);
      setCompareRunId(null);
      void loadProjectDetail(activeProjectId);
    } else {
      setDetail(null);
    }
  }, [activeProjectId, loadProjectDetail]);

  // Recover gracefully if activeBrandId does not exist in loaded detail
  React.useEffect(() => {
    if (
      activeBrandId &&
      detail &&
      detail.project.id === activeProjectId &&
      !detail.brands.some((b) => b.id === activeBrandId)
    ) {
      setActiveBrandId(null);
    }
  }, [activeBrandId, activeProjectId, detail]);

  // Scoped polling on GET /api/runs/[id] with permanent 404/410 stop & consecutive-error cutoff (P1 #2)
  React.useEffect(() => {
    if (!pollingTarget) return;
    let cancelled = false;
    let consecutiveErrors = 0;
    const { runId, projectId } = pollingTarget;

    const poll = async () => {
      try {
        const res = await fetch(`/api/runs/${encodeURIComponent(runId)}`);
        if (cancelled) return;

        // Permanently stop polling if run or project was deleted
        if (res.status === 404 || res.status === 410) {
          setPollingTarget(null);
          setPollingRun(null);
          return;
        }

        if (!res.ok) {
          consecutiveErrors++;
          if (consecutiveErrors >= 5) {
            setPollingTarget(null);
            setPollingRun(null);
          }
          return;
        }

        consecutiveErrors = 0;
        const json = await res.json();
        if (cancelled) return;
        const run = json.run as RunSummary;
        setPollingRun(run);
        if (run.status === "completed" || run.status === "failed") {
          setPollingTarget(null);
          setPollingRun(null);
          await refreshProjects();
          if (activeProjectIdRef.current === projectId) {
            await loadProjectDetail(projectId);
          }
        }
      } catch {
        consecutiveErrors++;
        if (!cancelled && consecutiveErrors >= 5) {
          setPollingTarget(null);
          setPollingRun(null);
        }
      }
    };

    void poll();
    const timer = setInterval(poll, 1200);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [pollingTarget, loadProjectDetail, refreshProjects]);

  async function handleLoadPreset(preset: PresetDefinition) {
    setLoadingPreset(true);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ presetId: preset.id }),
      });
      if (res.ok) {
        const json = await res.json();
        await refreshProjects();
        setActiveBrandId(null);
        setActiveProjectId(json.id);
      }
    } finally {
      setLoadingPreset(false);
    }
  }

  async function handleStartRefresh() {
    if (!activeProjectId) return;
    const targetProjectId = activeProjectId;
    setStartingRun(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(targetProjectId)}/runs`,
        { method: "POST" }
      );
      if (res.ok) {
        const json = await res.json();
        setPollingRun(null);
        setPollingTarget({ runId: json.runId, projectId: targetProjectId });
      }
    } finally {
      setStartingRun(false);
    }
  }

  async function handleDeleteProject(id: string) {
    // Reset polling immediately if the deleted project had an active run
    if (pollingTarget?.projectId === id) {
      setPollingTarget(null);
      setPollingRun(null);
    }
    const res = await fetch(`/api/projects/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (res.ok) {
      const next = projects.filter((p) => p.id !== id);
      setProjects(next);
      if (activeProjectId === id) {
        detailAbortRef.current?.abort();
        setDetail(null);
        setActiveBrandId(null);
        setActiveProjectId(next[0]?.id || null);
      }
    }
  }

  async function handleCreateFolder(name: string) {
    const res = await fetch("/api/folders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const json = await res.json();
    if (!res.ok) throw new Error(json.error || "Could not create folder");
    await refreshFolders();
  }

  async function handleRenameFolder(folderId: string, name: string) {
    const res = await fetch(`/api/folders/${encodeURIComponent(folderId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (res.ok) {
      await refreshFolders();
    }
  }

  async function handleDeleteFolder(folderId: string) {
    const res = await fetch(`/api/folders/${encodeURIComponent(folderId)}`, {
      method: "DELETE",
    });
    if (res.ok) {
      await Promise.all([refreshFolders(), refreshProjects()]);
      if (activeProjectId) {
        await loadProjectDetail(activeProjectId, {
          runId: selectedRunId,
          compareRunId,
        });
      }
    }
  }

  async function handleAssignProjectFolder(projectId: string, folderId: string | null) {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ folderId }),
    });
    if (res.ok) {
      await refreshProjects();
      if (activeProjectId === projectId) {
        await loadProjectDetail(projectId, {
          runId: selectedRunId,
          compareRunId,
        });
      }
    }
  }

  function handleSelectProject(projectId: string) {
    setActiveBrandId(null);
    setActiveProjectId(projectId);
  }

  function handleSelectBrand(
    projectId: string,
    brandId: string,
    tab: BrandCategoryTabId = "overview"
  ) {
    if (projectId !== activeProjectId) {
      setActiveProjectId(projectId);
    }
    setActiveBrandId(brandId);
    setActiveBrandTab(tab);
  }

  const tregConfigured = Boolean(
    vaultStatus?.secrets.some((s) => s.secretKey === "treg_api_token")
  );
  const layer1Runs = (detail?.runs || []).filter((r) => r.layerScope === "layer1");
  const completedLayer1Runs = layer1Runs.filter((r) => r.status === "completed");
  const isRunningActiveProject = Boolean(
    startingRun || (pollingTarget && pollingTarget.projectId === activeProjectId)
  );
  const isRunning = isRunningActiveProject;

  const activeBrand =
    detail && activeBrandId
      ? detail.brands.find((b) => b.id === activeBrandId) || null
      : null;

  const activeBrandObservations: ObservationRecord[] = React.useMemo(() => {
    if (!detail || !activeBrand) return [];
    const list: ObservationRecord[] = [];
    for (const cap of detail.matrix.capabilities) {
      const cell = detail.matrix.cells[cap]?.[activeBrand.id];
      if (cell) list.push(...cell.observations);
    }
    return list;
  }, [detail, activeBrand]);

  const activeBrandDiff = React.useMemo(() => {
    if (!detail || !activeBrand) return null;
    return detail.messagingDiffs.find((d) => d.brandId === activeBrand.id) || null;
  }, [detail, activeBrand]);

  const progressPct =
    pollingRun && pollingRun.progress.totalTasks > 0
      ? (pollingRun.progress.completedTasks / pollingRun.progress.totalTasks) * 100
      : 10;

  return (
    <div className="flex min-h-screen bg-background">
      {/* Left Sidebar: Folders > Saved Projects > Brands */}
      <SidebarTree
        folders={folders}
        projects={projects}
        presets={initialPresets}
        activeProjectId={activeProjectId}
        activeBrandId={activeBrandId}
        loadingPreset={loadingPreset}
        vaultStatus={vaultStatus}
        devMode={devMode}
        onSelectProject={handleSelectProject}
        onSelectBrand={(projId, brandId) => handleSelectBrand(projId, brandId, "overview")}
        onCreateProject={(folderId) => {
          setNewProjectFolderId(folderId ?? null);
          setNewProjectOpen(true);
        }}
        onLoadPreset={handleLoadPreset}
        onDeleteProject={handleDeleteProject}
        onAssignProjectFolder={handleAssignProjectFolder}
        onCreateFolder={handleCreateFolder}
        onRenameFolder={handleRenameFolder}
        onDeleteFolder={handleDeleteFolder}
        onOpenSettings={() => setVaultOpen(true)}
      />

      {/* Right Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Global Top Header Bar with Persisted Dev Mode Toggle */}
        <header className="sticky top-0 z-20 flex items-center justify-between gap-4 border-b border-border bg-card/90 backdrop-blur-sm px-6 py-2.5">
          <div className="flex items-center gap-2 min-w-0 text-xs text-muted-foreground">
            {detail ? (
              <>
                <span className="truncate font-medium text-foreground">
                  {detail.project.name}
                </span>
                {activeBrand && (
                  <>
                    <span>/</span>
                    <span className="truncate text-indigo-700 font-medium">
                      {activeBrand.name}
                    </span>
                  </>
                )}
              </>
            ) : (
              <span>Workspace</span>
            )}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              role="switch"
              aria-checked={devMode}
              onClick={toggleDevMode}
              className={`inline-flex items-center gap-2 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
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
          </div>
        </header>

        {/* Main Workspace Canvas */}
        <main className="flex-1 min-w-0 flex flex-col">
          {/* Live Refresh Progress Bar (scoped strictly to the active project) */}
          {pollingTarget && pollingTarget.projectId === activeProjectId && (
            <div className="px-6 pt-4 max-w-[1440px] w-full mx-auto">
              <div className="rounded-xl border border-sky-200 bg-sky-50/70 px-4 py-3">
                <NotraProgress
                  value={progressPct}
                  label={
                    pollingRun?.progress.currentBrand
                      ? `Refreshing ${pollingRun.progress.currentBrand}...`
                      : "Refreshing competitor data..."
                  }
                  detail={
                    pollingRun
                      ? `${pollingRun.progress.completedTasks}/${pollingRun.progress.totalTasks} checks`
                      : "Starting..."
                  }
                />
              </div>
            </div>
          )}

          {!activeProjectId ? (
            <div className="flex-1 flex items-center justify-center p-8">
              <NotraEmpty
                icon={<LayoutGrid className="size-5 text-primary" />}
                title="Welcome to Marketing Benchmark"
                description="Organize your competitor benchmarks into folders, track website positioning changes over time, compare mobile apps and public offers, and inspect ad libraries from one clean workspace."
                actions={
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
                    {initialPresets[0] && (
                      <NotraButton
                        variant="secondary"
                        size="lg"
                        onClick={() => handleLoadPreset(initialPresets[0])}
                      >
                        <Sparkles className="size-3.5 text-amber-600" />
                        Load FR Banking Demo
                      </NotraButton>
                    )}
                  </>
                }
              />
            </div>
          ) : loadingDetail && !detail ? (
            <div className="p-6 space-y-4 max-w-[1440px] w-full mx-auto">
              <NotraSkeleton className="h-10 w-72" />
              <NotraSkeleton className="h-64 w-full" radius="xl" />
            </div>
          ) : detail && activeBrand ? (
            /* FULL-PAGE 8-CATEGORY BRAND WORKSPACE */
            <div className="p-6 max-w-[1440px] w-full mx-auto">
              <BrandWorkspace
                projectId={detail.project.id}
                projectName={detail.project.name}
                brand={activeBrand}
                observations={activeBrandObservations}
                trends={detail.brandTrends[activeBrand.id] || []}
                messagingDiff={activeBrandDiff}
                activeTab={activeBrandTab}
                onTabChange={setActiveBrandTab}
                devMode={devMode}
                isRunning={isRunning}
                onBackToProject={() => setActiveBrandId(null)}
                onRefreshData={handleStartRefresh}
                onOpenImportAds={() => setTregOpen(true)}
                onOverridesSaved={async () => {
                  await refreshProjects();
                  await loadProjectDetail(detail.project.id, {
                    runId: selectedRunId,
                    compareRunId,
                  });
                }}
              />
            </div>
          ) : detail ? (
            /* CROSS-BRAND PROJECT OVERVIEW */
            <div className="p-6 space-y-5 max-w-[1440px] w-full mx-auto">
              {/* Project Header */}
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-1.5">
                  <div className="flex items-center gap-2.5 flex-wrap">
                    <h2 className="text-xl font-semibold tracking-tight text-foreground">
                      {detail.project.name}
                    </h2>
                    <span className="rounded-md border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
                      {detail.project.country}
                    </span>
                    <label className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 text-[11px] text-muted-foreground">
                      <Folder className="size-3 text-amber-600" />
                      <select
                        aria-label="Project folder"
                        value={detail.project.folderId || ""}
                        onChange={(e) => {
                          void handleAssignProjectFolder(
                            detail.project.id,
                            e.target.value || null
                          );
                        }}
                        className="bg-transparent text-[11px] text-foreground focus:outline-none cursor-pointer"
                      >
                        <option value="">Uncategorized</option>
                        {folders.map((f) => (
                          <option key={f.id} value={f.id}>
                            {f.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  {detail.project.description && (
                    <p className="text-xs text-muted-foreground max-w-2xl">
                      {detail.project.description}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <NotraButton
                    variant="primary"
                    size="lg"
                    onClick={handleStartRefresh}
                    disabled={isRunning}
                  >
                    {isRunning ? (
                      <NotraSpinner />
                    ) : (
                      <RefreshCw className="size-3.5" />
                    )}
                    {isRunning ? "Refreshing..." : "Refresh Data"}
                  </NotraButton>

                  <NotraButton
                    variant="accent"
                    size="lg"
                    onClick={() => setTregOpen(true)}
                    disabled={isRunning}
                  >
                    <Coins className="size-3.5" />
                    {devMode ? "Treg Meta Ads" : "Ad Library Import"}
                  </NotraButton>

                  <a
                    href={buildProjectExportUrl(detail.project.id, "json", {
                      runId: selectedRunId,
                      compareRunId,
                    })}
                    className="inline-flex items-center gap-1.5 h-9 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-muted/70"
                  >
                    <FileJson className="size-3.5" />
                    JSON
                  </a>

                  <a
                    href={buildProjectExportUrl(detail.project.id, "markdown", {
                      runId: selectedRunId,
                      compareRunId,
                    })}
                    className="inline-flex items-center gap-1.5 h-9 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-muted/70"
                  >
                    <FileText className="size-3.5" />
                    Markdown
                    <Download className="size-3 opacity-60" />
                  </a>
                </div>
              </div>

              {/* Project Overview Navigation & Snapshot Selectors */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="inline-flex rounded-lg border border-border bg-card p-1">
                  <button
                    type="button"
                    onClick={() => setProjectTab("overview")}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      projectTab === "overview"
                        ? "bg-primary text-primary-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <LayoutGrid className="size-3.5" />
                    Comparison Overview
                  </button>
                  <button
                    type="button"
                    onClick={() => setProjectTab("price_chart")}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      projectTab === "price_chart"
                        ? "bg-primary text-primary-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Table2 className="size-3.5" />
                    Price Chart
                  </button>
                  <button
                    type="button"
                    onClick={() => setProjectTab("changes")}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                      projectTab === "changes"
                        ? "bg-primary text-primary-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <GitCompare className="size-3.5" />
                    What Changed
                    {detail.messagingDiffs.some(
                      (d) => d.comparisonStatus === "changed"
                    ) && (
                      <span className="ml-1 size-1.5 rounded-full bg-indigo-500" />
                    )}
                  </button>
                </div>

                {layer1Runs.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <label className="flex items-center gap-1.5">
                      <span className="text-muted-foreground">Snapshot:</span>
                      <select
                        value={selectedRunId || ""}
                        onChange={(e) => {
                          const nextRun = e.target.value || null;
                          setSelectedRunId(nextRun);
                          void loadProjectDetail(detail.project.id, {
                            runId: nextRun,
                            compareRunId,
                          });
                        }}
                        className="rounded-lg border border-input bg-card px-2 py-1 text-xs"
                      >
                        {layer1Runs.map((r, idx) => (
                          <option key={r.id} value={r.id}>
                            #{layer1Runs.length - idx} · {formatRelativeTime(r.startedAt)}
                          </option>
                        ))}
                      </select>
                    </label>

                    {projectTab === "changes" && layer1Runs.length >= 2 && (
                      <label className="flex items-center gap-1.5">
                        <span className="text-muted-foreground">Compare to:</span>
                        <select
                          value={compareRunId || ""}
                          onChange={(e) => {
                            const nextCompare = e.target.value || null;
                            setCompareRunId(nextCompare);
                            void loadProjectDetail(detail.project.id, {
                              runId: selectedRunId,
                              compareRunId: nextCompare,
                            });
                          }}
                          className="rounded-lg border border-input bg-card px-2 py-1 text-xs"
                        >
                          {layer1Runs.map((r, idx) => (
                            <option key={r.id} value={r.id}>
                              #{layer1Runs.length - idx} · {formatRelativeTime(r.startedAt)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </div>
                )}
              </div>

              <NotraSeparator />

              {projectTab === "overview" ? (
                <div className="space-y-5">
                  {/* Lightweight Multi-Run Trend Preview */}
                  {detail.runs.length > 0 && (
                    <ProjectTrendsPreview
                      brands={detail.brands}
                      brandTrends={detail.brandTrends}
                      runCount={completedLayer1Runs.length}
                      onSelectBrand={(brandId) =>
                        handleSelectBrand(detail.project.id, brandId, "overview")
                      }
                      onRefresh={handleStartRefresh}
                      isRunning={isRunning}
                    />
                  )}

                  {/* Clean Comparison Table — clicking any Brand or Cell opens its full-page 8-Category Workspace */}
                  <CapabilityMatrixView
                    matrix={detail.matrix}
                    hasRuns={detail.runs.length > 0}
                    onRunRefresh={handleStartRefresh}
                    isRunning={isRunning}
                    devMode={devMode}
                    onSelectBrand={(brand, cap) => {
                      handleSelectBrand(
                        detail.project.id,
                        brand.id,
                        capabilityToBrandTab(cap)
                      );
                    }}
                  />
                </div>
              ) : projectTab === "price_chart" ? (
                <ProjectPriceChart
                  projectId={detail.project.id}
                  brands={detail.brands}
                  onSelectBrand={(brandId) =>
                    handleSelectBrand(detail.project.id, brandId, "offers")
                  }
                />
              ) : (
                <MessagingDiffView
                  diffs={detail.messagingDiffs}
                  beforeRunId={detail.beforeRunId}
                  afterRunId={detail.afterRunId}
                  layer1RunCount={completedLayer1Runs.length}
                  onRunSecond={handleStartRefresh}
                  isRunning={isRunning}
                  devMode={devMode}
                  onOpenBrand={(brandId) =>
                    handleSelectBrand(detail.project.id, brandId, "branding")
                  }
                />
              )}
            </div>
          ) : null}
        </main>
      </div>

      {/* Modals */}
      <SettingsVaultDialog
        open={vaultOpen}
        onOpenChange={setVaultOpen}
        vaultStatus={vaultStatus}
        onRefreshVault={refreshVault}
        devMode={devMode}
      />

      {detail && (
        <TregEnrichDialog
          open={tregOpen}
          onOpenChange={setTregOpen}
          projectId={detail.project.id}
          brands={detail.brands}
          defaultBrandId={activeBrandId}
          vaultReady={Boolean(vaultStatus?.vaultReady)}
          tregConfigured={tregConfigured}
          devMode={devMode}
          onOpenSettings={() => setVaultOpen(true)}
          onCompleted={async () => {
            await refreshProjects();
            await loadProjectDetail(detail.project.id, {
              runId: selectedRunId,
              compareRunId,
            });
          }}
        />
      )}

      <NewProjectDialog
        open={newProjectOpen}
        onOpenChange={setNewProjectOpen}
        folders={folders}
        defaultFolderId={newProjectFolderId}
        onCreated={async (projectId) => {
          await refreshProjects();
          setActiveBrandId(null);
          setActiveProjectId(projectId);
        }}
      />
    </div>
  );
}
