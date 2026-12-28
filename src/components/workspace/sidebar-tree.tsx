"use client";

import * as React from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Layers,
  Pencil,
  Plus,
  Settings,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { NotraButton, NotraSpinner, NotraStatusBadge } from "@/components/notra/primitives";
import type {
  FolderSummary,
  PresetDefinition,
  ProjectSummary,
} from "@/lib/projects/service";
import type { VaultStatusResponse } from "@/lib/vault/store";

export interface SidebarTreeProps {
  folders: FolderSummary[];
  projects: ProjectSummary[];
  presets: PresetDefinition[];
  activeProjectId: string | null;
  activeBrandId: string | null;
  loadingPreset: boolean;
  vaultStatus: VaultStatusResponse | null;
  devMode: boolean;
  onSelectProject: (projectId: string) => void;
  onSelectBrand: (projectId: string, brandId: string) => void;
  onCreateProject: (folderId?: string | null) => void;
  onLoadPreset: (preset: PresetDefinition) => void;
  onDeleteProject: (projectId: string) => void;
  onAssignProjectFolder: (projectId: string, folderId: string | null) => Promise<void>;
  onCreateFolder: (name: string) => Promise<void>;
  onRenameFolder: (folderId: string, name: string) => Promise<void>;
  onDeleteFolder: (folderId: string) => Promise<void>;
  onOpenSettings: () => void;
}

export function SidebarTree({
  folders,
  projects,
  presets,
  activeProjectId,
  activeBrandId,
  loadingPreset,
  vaultStatus,
  devMode,
  onSelectProject,
  onSelectBrand,
  onCreateProject,
  onLoadPreset,
  onDeleteProject,
  onAssignProjectFolder,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onOpenSettings,
}: SidebarTreeProps) {
  const [collapsedFolders, setCollapsedFolders] = React.useState<Record<string, boolean>>({});
  const [collapsedProjects, setCollapsedProjects] = React.useState<Record<string, boolean>>({});
  const [creatingFolder, setCreatingFolder] = React.useState(false);
  const [newFolderName, setNewFolderName] = React.useState("");
  const [folderBusy, setFolderBusy] = React.useState(false);
  const [folderError, setFolderError] = React.useState<string | null>(null);
  const [renamingFolderId, setRenamingFolderId] = React.useState<string | null>(null);
  const [renameText, setRenameText] = React.useState("");
  const treeRef = React.useRef<HTMLDivElement>(null);

  // Ensure active project is expanded when selected
  React.useEffect(() => {
    if (activeProjectId) {
      setCollapsedProjects((prev) =>
        prev[activeProjectId] ? { ...prev, [activeProjectId]: false } : prev
      );
    }
  }, [activeProjectId]);

  const uncategorizedProjects = React.useMemo(
    () => projects.filter((p) => !p.folderId || !folders.some((f) => f.id === p.folderId)),
    [projects, folders]
  );

  const tregConfigured = Boolean(
    vaultStatus?.secrets.some((s) => s.secretKey === "treg_api_token")
  );

  function toggleFolder(key: string) {
    setCollapsedFolders((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function toggleProject(projectId: string) {
    setCollapsedProjects((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
  }

  async function handleCreateFolderSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    setFolderBusy(true);
    setFolderError(null);
    try {
      await onCreateFolder(trimmed);
      setNewFolderName("");
      setCreatingFolder(false);
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : "Could not create folder");
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleRenameSubmit(e: React.FormEvent, folderId: string) {
    e.preventDefault();
    const trimmed = renameText.trim();
    if (!trimmed) return;
    setFolderBusy(true);
    try {
      await onRenameFolder(folderId, trimmed);
      setRenamingFolderId(null);
    } finally {
      setFolderBusy(false);
    }
  }

  // Keyboard navigation across all visible tree items (Up/Down/Home/End)
  function handleTreeKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLSelectElement ||
      e.target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    const items = Array.from(
      treeRef.current?.querySelectorAll<HTMLElement>('[data-tree-focusable="true"]') || []
    );
    if (items.length === 0) return;
    const currentIndex = items.findIndex((el) => el === document.activeElement);

    if (e.key === "ArrowDown") {
      e.preventDefault();
      const next = items[(currentIndex + 1) % items.length];
      next?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prev = items[(currentIndex - 1 + items.length) % items.length];
      prev?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      items[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      items[items.length - 1]?.focus();
    }
  }

  function renderProjectNode(project: ProjectSummary) {
    const isProjectSelected = project.id === activeProjectId && !activeBrandId;
    const isProjectActiveBranch = project.id === activeProjectId;
    const isExpanded = !collapsedProjects[project.id];

    return (
      <div key={project.id} role="treeitem" aria-expanded={isExpanded} aria-selected={isProjectSelected} className="space-y-0.5">
        <div
          className={`group flex items-center gap-1 rounded-lg px-1.5 py-1.5 text-xs transition-colors ${
            isProjectSelected
              ? "bg-primary text-primary-foreground font-medium shadow-2xs"
              : isProjectActiveBranch
                ? "bg-muted/80 text-foreground font-medium"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
          }`}
        >
          <button
            type="button"
            aria-label={isExpanded ? `Collapse ${project.name}` : `Expand ${project.name}`}
            onClick={() => toggleProject(project.id)}
            className={`rounded p-0.5 cursor-pointer shrink-0 ${
              isProjectSelected ? "hover:bg-white/15" : "hover:bg-muted"
            }`}
          >
            {isExpanded ? (
              <ChevronDown className="size-3.5" />
            ) : (
              <ChevronRight className="size-3.5" />
            )}
          </button>

          <button
            type="button"
            data-tree-focusable="true"
            onClick={() => onSelectProject(project.id)}
            onKeyDown={(e) => {
              if (e.key === "ArrowRight" && !isExpanded) {
                e.preventDefault();
                toggleProject(project.id);
              } else if (e.key === "ArrowLeft" && isExpanded) {
                e.preventDefault();
                toggleProject(project.id);
              }
            }}
            className="flex-1 min-w-0 text-left cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded px-1 py-0.5"
          >
            <div className="flex items-center gap-1.5">
              <Layers className="size-3.5 shrink-0 opacity-75" />
              <span className="truncate">{project.name}</span>
            </div>
            <div
              className={`mt-0.5 text-[10px] flex items-center gap-1 ${
                isProjectSelected ? "text-primary-foreground/75" : "text-muted-foreground"
              }`}
            >
              <span>{project.country}</span>
              <span>·</span>
              <span>{project.brandCount} brands</span>
            </div>
          </button>

          {folders.length > 0 && (
            <select
              aria-label={`Move ${project.name} to folder`}
              value={project.folderId || ""}
              onChange={(e) => {
                void onAssignProjectFolder(project.id, e.target.value || null);
              }}
              onClick={(e) => e.stopPropagation()}
              title="Move to folder"
              className={`opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity max-w-[68px] truncate rounded border px-1 py-0.5 text-[10px] cursor-pointer ${
                isProjectSelected
                  ? "border-white/25 bg-white/10 text-primary-foreground"
                  : "border-border bg-card text-foreground"
              }`}
            >
              <option value="">Uncategorized</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          )}

          <button
            type="button"
            aria-label={`Delete ${project.name}`}
            onClick={(e) => {
              e.stopPropagation();
              onDeleteProject(project.id);
            }}
            className={`opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-1 cursor-pointer shrink-0 ${
              isProjectSelected
                ? "text-primary-foreground/80 hover:bg-white/15"
                : "text-muted-foreground hover:text-rose-700 hover:bg-rose-50"
            }`}
          >
            <Trash2 className="size-3" />
          </button>
        </div>

        {/* Tracked Brands nested directly under each Saved Project */}
        {isExpanded && (
          <div role="group" className="ml-4 pl-2 border-l border-border/80 space-y-0.5 py-0.5">
            {project.brands.length === 0 ? (
              <p className="px-2 py-1 text-[11px] text-muted-foreground">No brands added</p>
            ) : (
              project.brands.map((brand) => {
                const isBrandSelected =
                  project.id === activeProjectId && brand.id === activeBrandId;
                return (
                  <button
                    key={brand.id}
                    type="button"
                    role="treeitem"
                    aria-selected={isBrandSelected}
                    data-tree-focusable="true"
                    onClick={() => onSelectBrand(project.id, brand.id)}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 ${
                      isBrandSelected
                        ? "bg-indigo-50 text-indigo-950 font-medium border border-indigo-200/80"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground border border-transparent"
                    }`}
                  >
                    <span
                      className={`flex size-5 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold ${
                        isBrandSelected
                          ? "bg-indigo-600 text-white"
                          : "bg-muted text-foreground/80"
                      }`}
                    >
                      {brand.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate leading-tight">{brand.name}</span>
                      <span className="block truncate text-[10px] text-muted-foreground leading-tight">
                        {brand.domain}
                      </span>
                    </span>
                    {brand.entryUrl && (
                      <span
                        title={`Custom Start URL: ${brand.entryUrl}`}
                        className="shrink-0 text-indigo-600/80"
                      >
                        <Globe className="size-3" />
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  }

  return (
    <aside className="w-76 shrink-0 border-r border-border bg-card flex flex-col min-h-screen">
      {/* Brand Header & Primary Actions */}
      <div className="px-4 py-4 border-b border-border space-y-3">
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 items-center justify-center rounded-xl bg-primary text-primary-foreground text-xs font-bold shadow-xs">
            MB
          </div>
          <div className="min-w-0">
            <h1 className="text-sm font-semibold tracking-tight text-foreground truncate">
              Marketing Benchmark
            </h1>
            <p className="text-[11px] text-muted-foreground truncate">
              {devMode ? "v0.4 · Dev Diagnostics Active" : "Competitor Intelligence"}
            </p>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <NotraButton
            variant="primary"
            className="w-full justify-center"
            onClick={() => onCreateProject(null)}
          >
            <Plus className="size-3.5" />
            New Project
          </NotraButton>
          <NotraButton
            variant="secondary"
            className="w-full justify-center"
            onClick={() => {
              setCreatingFolder((v) => !v);
              setFolderError(null);
            }}
          >
            <FolderPlus className="size-3.5" />
            New Folder
          </NotraButton>
        </div>

        {creatingFolder && (
          <form
            onSubmit={handleCreateFolderSubmit}
            className="rounded-lg border border-border bg-muted/30 p-2 space-y-1.5"
          >
            <div className="flex items-center gap-1">
              <input
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setCreatingFolder(false);
                    setNewFolderName("");
                  }
                }}
                placeholder="Folder name (e.g. Retail Banking)"
                className="flex-1 min-w-0 rounded-md border border-input bg-card px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
              <button
                type="submit"
                disabled={folderBusy || !newFolderName.trim()}
                aria-label="Save folder"
                className="rounded-md bg-primary p-1.5 text-primary-foreground hover:bg-primary/90 disabled:opacity-50 cursor-pointer"
              >
                <Check className="size-3" />
              </button>
              <button
                type="button"
                aria-label="Cancel folder creation"
                onClick={() => {
                  setCreatingFolder(false);
                  setNewFolderName("");
                }}
                className="rounded-md p-1.5 text-muted-foreground hover:bg-muted cursor-pointer"
              >
                <X className="size-3" />
              </button>
            </div>
            {folderError && (
              <p className="text-[11px] text-rose-700">{folderError}</p>
            )}
          </form>
        )}

        {presets.length > 0 && projects.length === 0 && (
          <NotraButton
            variant="secondary"
            className="w-full justify-center"
            disabled={loadingPreset}
            onClick={() => onLoadPreset(presets[0])}
          >
            {loadingPreset ? (
              <NotraSpinner />
            ) : (
              <Sparkles className="size-3.5 text-amber-600" />
            )}
            Load FR Banking Demo
          </NotraButton>
        )}
      </div>

      {/* Folders > Projects > Brands Tree */}
      <div
        ref={treeRef}
        role="tree"
        aria-label="Benchmark folders, projects, and brands"
        onKeyDown={handleTreeKeyDown}
        className="flex-1 overflow-y-auto px-3 py-3 space-y-3"
      >
        {/* Named Folders */}
        {folders.map((folder) => {
          const folderProjects = projects.filter((p) => p.folderId === folder.id);
          const isCollapsed = Boolean(collapsedFolders[folder.id]);
          const isRenaming = renamingFolderId === folder.id;

          return (
            <div
              key={folder.id}
              role="treeitem"
              aria-expanded={!isCollapsed}
              aria-selected={false}
              className="space-y-1"
            >
              <div className="group flex items-center gap-1 px-1 py-1 rounded-md hover:bg-muted/50">
                {isRenaming ? (
                  <form
                    onSubmit={(e) => handleRenameSubmit(e, folder.id)}
                    className="flex flex-1 items-center gap-1"
                  >
                    <input
                      autoFocus
                      value={renameText}
                      onChange={(e) => setRenameText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setRenamingFolderId(null);
                      }}
                      className="flex-1 min-w-0 rounded border border-input bg-card px-1.5 py-0.5 text-xs"
                    />
                    <button
                      type="submit"
                      disabled={folderBusy}
                      aria-label="Confirm rename"
                      className="rounded p-1 text-emerald-700 hover:bg-emerald-50 cursor-pointer"
                    >
                      <Check className="size-3" />
                    </button>
                    <button
                      type="button"
                      aria-label="Cancel rename"
                      onClick={() => setRenamingFolderId(null)}
                      className="rounded p-1 text-muted-foreground hover:bg-muted cursor-pointer"
                    >
                      <X className="size-3" />
                    </button>
                  </form>
                ) : (
                  <>
                    <button
                      type="button"
                      data-tree-focusable="true"
                      onClick={() => toggleFolder(folder.id)}
                      onKeyDown={(e) => {
                        if (e.key === "ArrowRight" && isCollapsed) {
                          e.preventDefault();
                          toggleFolder(folder.id);
                        } else if (e.key === "ArrowLeft" && !isCollapsed) {
                          e.preventDefault();
                          toggleFolder(folder.id);
                        }
                      }}
                      className="flex flex-1 items-center gap-1.5 min-w-0 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded px-1 py-0.5"
                    >
                      {isCollapsed ? (
                        <ChevronRight className="size-3 shrink-0" />
                      ) : (
                        <ChevronDown className="size-3 shrink-0" />
                      )}
                      {isCollapsed ? (
                        <Folder className="size-3.5 shrink-0 text-amber-600/80" />
                      ) : (
                        <FolderOpen className="size-3.5 shrink-0 text-amber-600" />
                      )}
                      <span className="truncate">{folder.name}</span>
                      <span className="text-[10px] font-normal opacity-70">
                        ({folderProjects.length})
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`New project in ${folder.name}`}
                      title={`New project in ${folder.name}`}
                      onClick={() => onCreateProject(folder.id)}
                      className="opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-1 text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
                    >
                      <Plus className="size-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Rename folder ${folder.name}`}
                      title="Rename folder"
                      onClick={() => {
                        setRenamingFolderId(folder.id);
                        setRenameText(folder.name);
                      }}
                      className="opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-1 text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
                    >
                      <Pencil className="size-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete folder ${folder.name}`}
                      title="Delete folder (keeps projects)"
                      onClick={() => void onDeleteFolder(folder.id)}
                      className="opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-1 text-muted-foreground hover:text-rose-700 hover:bg-rose-50 cursor-pointer"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </>
                )}
              </div>

              {!isCollapsed && (
                <div role="group" className="pl-2 space-y-1">
                  {folderProjects.length === 0 ? (
                    <p className="px-3 py-1.5 text-[11px] text-muted-foreground italic">
                      Empty folder
                    </p>
                  ) : (
                    folderProjects.map(renderProjectNode)
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* Uncategorized Group */}
        <div
          role="treeitem"
          aria-expanded={!collapsedFolders["__uncategorized"]}
          aria-selected={false}
          className="space-y-1"
        >
          <button
            type="button"
            data-tree-focusable="true"
            onClick={() => toggleFolder("__uncategorized")}
            onKeyDown={(e) => {
              const isCollapsed = Boolean(collapsedFolders["__uncategorized"]);
              if (e.key === "ArrowRight" && isCollapsed) {
                e.preventDefault();
                toggleFolder("__uncategorized");
              } else if (e.key === "ArrowLeft" && !isCollapsed) {
                e.preventDefault();
                toggleFolder("__uncategorized");
              }
            }}
            className="flex w-full items-center gap-1.5 px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded"
          >
            {collapsedFolders["__uncategorized"] ? (
              <ChevronRight className="size-3 shrink-0" />
            ) : (
              <ChevronDown className="size-3 shrink-0" />
            )}
            <span>Uncategorized</span>
            <span className="text-[10px] font-normal opacity-70">
              ({uncategorizedProjects.length})
            </span>
          </button>

          {!collapsedFolders["__uncategorized"] && (
            <div role="group" className="space-y-1">
              {uncategorizedProjects.length === 0 ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  {projects.length === 0
                    ? "No projects yet. Create one or load the demo."
                    : "All projects are organized into folders."}
                </p>
              ) : (
                uncategorizedProjects.map(renderProjectNode)
              )}
            </div>
          )}
        </div>

        {/* Quick demo preset link at bottom of list when projects already exist */}
        {presets.length > 0 && projects.length > 0 && (
          <div className="pt-2 border-t border-border/60">
            <button
              type="button"
              disabled={loadingPreset}
              onClick={() => onLoadPreset(presets[0])}
              className="flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted/50 cursor-pointer disabled:opacity-50"
            >
              {loadingPreset ? (
                <NotraSpinner className="size-3" />
              ) : (
                <Sparkles className="size-3 text-amber-600" />
              )}
              Add FR Banking Demo Project
            </button>
          </div>
        )}
      </div>

      {/* Footer Settings Button */}
      <div className="border-t border-border p-3">
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex w-full items-center justify-between rounded-lg border border-border bg-background px-3 py-2 text-xs hover:bg-muted/50 cursor-pointer transition-colors"
        >
          <span className="flex items-center gap-2 font-medium text-foreground">
            <Settings className="size-3.5" />
            Settings
          </span>
          <NotraStatusBadge
            status={
              !vaultStatus?.vaultReady
                ? "partial"
                : tregConfigured
                  ? "ok"
                  : "unavailable"
            }
            label={
              !vaultStatus?.vaultReady
                ? devMode
                  ? "No key"
                  : "Setup needed"
                : tregConfigured
                  ? "Connected"
                  : "Optional"
            }
          />
        </button>
      </div>
    </aside>
  );
}
