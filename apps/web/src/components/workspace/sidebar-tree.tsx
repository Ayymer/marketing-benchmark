import type {
  FolderSummary,
  PresetDefinition,
  ProjectSummary,
  VaultStatusResponse,
} from "@perca/core/shared";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Layers,
  Lock,
  Pencil,
  Plus,
  Settings,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import * as React from "react";
import { cn } from "../../lib/cn";
import {
  NotraButton,
  NotraSpinner,
  NotraStatusBadge,
} from "../notra/primitives";

export interface SidebarTreeProps {
  folders: FolderSummary[];
  projects: ProjectSummary[];
  presets: PresetDefinition[];
  activeProjectId: string | null;
  activeBrandId: string | null;
  loadingPreset: boolean;
  vaultStatus: VaultStatusResponse | null;
  devMode: boolean;
  /** Default-deny: must be explicitly `true` (owner/editor) to render mutating controls. */
  canWrite?: boolean;
  /** Default-deny: must be explicitly `true` (owner) to view vault status or open vault settings. */
  isOwner?: boolean;
  onSelectProject: (projectId: string) => void;
  onSelectBrand: (projectId: string, brandId: string) => void;
  onCreateProject: (folderId?: string | null) => void;
  onLoadPreset: (preset: PresetDefinition) => void;
  onDeleteProject: (projectId: string) => void;
  onAssignProjectFolder: (
    projectId: string,
    folderId: string | null,
  ) => Promise<void>;
  onCreateFolder: (name: string) => Promise<void>;
  onRenameFolder: (folderId: string, name: string) => Promise<void>;
  onDeleteFolder: (folderId: string) => Promise<void>;
  /** Owner-only Vault Settings trigger. Never invoked when `isOwner` is not `true`. */
  onOpenSettings: () => void;
  /** Optional non-vault workspace settings trigger for editors/viewers. */
  onOpenGeneralSettings?: () => void;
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
  canWrite = false,
  isOwner = false,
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
  onOpenGeneralSettings,
}: SidebarTreeProps) {
  const [collapsedFolders, setCollapsedFolders] = React.useState<
    Record<string, boolean>
  >({});
  const [collapsedProjects, setCollapsedProjects] = React.useState<
    Record<string, boolean>
  >({});
  const [creatingFolder, setCreatingFolder] = React.useState(false);
  const [newFolderName, setNewFolderName] = React.useState("");
  const [folderBusy, setFolderBusy] = React.useState(false);
  const [folderError, setFolderError] = React.useState<string | null>(null);
  const [renamingFolderId, setRenamingFolderId] = React.useState<string | null>(
    null,
  );
  const [renameText, setRenameText] = React.useState("");
  const treeRef = React.useRef<HTMLDivElement>(null);
  const createInputRef = React.useRef<HTMLInputElement>(null);
  const renameInputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (activeProjectId) {
      setCollapsedProjects((prev) =>
        prev[activeProjectId] ? { ...prev, [activeProjectId]: false } : prev,
      );
    }
  }, [activeProjectId]);

  React.useEffect(() => {
    if (!canWrite) {
      setCreatingFolder(false);
      setRenamingFolderId(null);
      setFolderError(null);
    }
  }, [canWrite]);

  React.useEffect(() => {
    if (creatingFolder) {
      createInputRef.current?.focus();
    }
  }, [creatingFolder]);

  React.useEffect(() => {
    if (renamingFolderId) {
      renameInputRef.current?.focus();
    }
  }, [renamingFolderId]);

  const uncategorizedProjects = React.useMemo(
    () =>
      projects.filter(
        (p) => !p.folderId || !folders.some((f) => f.id === p.folderId),
      ),
    [projects, folders],
  );

  // Only owners may inspect Vault secret status.
  const tregConfigured =
    isOwner &&
    Boolean(vaultStatus?.secrets.some((s) => s.secretKey === "treg_api_token"));

  function toggleFolder(key: string) {
    setCollapsedFolders((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function toggleProject(projectId: string) {
    setCollapsedProjects((prev) => ({
      ...prev,
      [projectId]: !prev[projectId],
    }));
  }

  async function handleCreateFolderSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    const trimmed = newFolderName.trim();
    if (!trimmed) return;
    setFolderBusy(true);
    setFolderError(null);
    try {
      await onCreateFolder(trimmed);
      setNewFolderName("");
      setCreatingFolder(false);
    } catch (err) {
      setFolderError(
        err instanceof Error ? err.message : "Could not create folder",
      );
    } finally {
      setFolderBusy(false);
    }
  }

  async function handleRenameSubmit(e: React.FormEvent, folderId: string) {
    e.preventDefault();
    if (!canWrite) return;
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

  function handleTreeKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (
      e.target instanceof HTMLInputElement ||
      e.target instanceof HTMLSelectElement ||
      e.target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    const items = Array.from(
      treeRef.current?.querySelectorAll<HTMLElement>(
        '[data-tree-focusable="true"]',
      ) || [],
    );
    if (items.length === 0) return;
    const activeEl =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const currentIndex = activeEl ? items.indexOf(activeEl) : -1;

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
      <div
        key={project.id}
        role="treeitem"
        tabIndex={-1}
        aria-expanded={isExpanded}
        aria-selected={isProjectSelected}
        className="space-y-0.5"
      >
        <div
          className={cn(
            "group flex items-center gap-1 rounded-lg px-1.5 py-1.5 text-xs transition-colors",
            isProjectSelected
              ? "bg-primary font-medium text-primary-foreground shadow-2xs"
              : isProjectActiveBranch
                ? "bg-muted/80 font-medium text-foreground"
                : "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
          )}
        >
          <button
            type="button"
            aria-label={
              isExpanded ? `Collapse ${project.name}` : `Expand ${project.name}`
            }
            onClick={() => toggleProject(project.id)}
            className={cn(
              "shrink-0 cursor-pointer rounded p-0.5",
              isProjectSelected ? "hover:bg-white/15" : "hover:bg-muted",
            )}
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
            className="min-w-0 flex-1 cursor-pointer rounded px-1 py-0.5 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <div className="flex items-center gap-1.5">
              <Layers className="size-3.5 shrink-0 opacity-75" />
              <span className="truncate">{project.name}</span>
            </div>
            <div
              className={cn(
                "mt-0.5 flex items-center gap-1 text-[10px]",
                isProjectSelected
                  ? "text-primary-foreground/75"
                  : "text-muted-foreground",
              )}
            >
              <span>{project.country}</span>
              <span>·</span>
              <span>{project.brandCount} brands</span>
            </div>
          </button>

          {canWrite && folders.length > 0 && (
            <select
              aria-label={`Move ${project.name} to folder`}
              value={project.folderId || ""}
              onChange={(e) => {
                void onAssignProjectFolder(project.id, e.target.value || null);
              }}
              onClick={(e) => e.stopPropagation()}
              title="Move to folder"
              className={cn(
                "max-w-[68px] cursor-pointer truncate rounded border px-1 py-0.5 text-[10px] opacity-0 transition-opacity focus:opacity-100 group-hover:opacity-100",
                isProjectSelected
                  ? "border-white/25 bg-white/10 text-primary-foreground"
                  : "border-border bg-card text-foreground",
              )}
            >
              <option value="">Uncategorized</option>
              {folders.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          )}

          {canWrite && (
            <button
              type="button"
              aria-label={`Delete ${project.name}`}
              onClick={(e) => {
                e.stopPropagation();
                onDeleteProject(project.id);
              }}
              className={cn(
                "shrink-0 cursor-pointer rounded p-1 opacity-0 focus:opacity-100 group-hover:opacity-100",
                isProjectSelected
                  ? "text-primary-foreground/80 hover:bg-white/15"
                  : "text-muted-foreground hover:bg-rose-50 hover:text-rose-700",
              )}
            >
              <Trash2 className="size-3" />
            </button>
          )}
        </div>

        {isExpanded && (
          // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA tree group container
          <div
            role="group"
            className="ml-4 space-y-0.5 border-l border-border/80 py-0.5 pl-2"
          >
            {project.brands.length === 0 ? (
              <p className="px-2 py-1 text-[11px] text-muted-foreground">
                No brands added
              </p>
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
                    className={cn(
                      "flex w-full cursor-pointer items-center gap-2 rounded-md border px-2 py-1.5 text-left text-xs transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                      isBrandSelected
                        ? "border-indigo-200/80 bg-indigo-50 font-medium text-indigo-950"
                        : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                    )}
                  >
                    <span
                      className={cn(
                        "flex size-5 shrink-0 items-center justify-center rounded-md text-[10px] font-semibold",
                        isBrandSelected
                          ? "bg-indigo-600 text-white"
                          : "bg-muted text-foreground/80",
                      )}
                    >
                      {brand.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate leading-tight">
                        {brand.name}
                      </span>
                      <span className="block truncate text-[10px] leading-tight text-muted-foreground">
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
    <aside className="flex min-h-screen w-76 shrink-0 flex-col border-r border-border bg-card">
      <div className="space-y-3 border-b border-border px-4 py-4">
        <div className="flex items-center gap-2.5">
          <div className="flex size-8 items-center justify-center rounded-xl bg-primary text-xs font-bold text-primary-foreground shadow-xs">
            MB
          </div>
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold tracking-tight text-foreground">
              Marketing Benchmark
            </h1>
            <p className="truncate text-[11px] text-muted-foreground">
              {devMode
                ? "v2 · Dev Diagnostics Active"
                : "Competitor Intelligence"}
            </p>
          </div>
        </div>

        {canWrite && (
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
        )}

        {canWrite && creatingFolder && (
          <form
            onSubmit={handleCreateFolderSubmit}
            className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-2"
          >
            <div className="flex items-center gap-1">
              <input
                ref={createInputRef}
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setCreatingFolder(false);
                    setNewFolderName("");
                  }
                }}
                placeholder="Folder name (e.g. Retail Banking)"
                className="min-w-0 flex-1 rounded-md border border-input bg-card px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
              <button
                type="submit"
                disabled={folderBusy || !newFolderName.trim()}
                aria-label="Save folder"
                className="cursor-pointer rounded-md bg-primary p-1.5 text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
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
                className="cursor-pointer rounded-md p-1.5 text-muted-foreground hover:bg-muted"
              >
                <X className="size-3" />
              </button>
            </div>
            {folderError && (
              <p className="text-[11px] text-rose-700">{folderError}</p>
            )}
          </form>
        )}

        {canWrite && presets[0] && projects.length === 0 && (
          <NotraButton
            variant="secondary"
            className="w-full justify-center"
            disabled={loadingPreset}
            onClick={() => {
              const firstPreset = presets[0];
              if (firstPreset) onLoadPreset(firstPreset);
            }}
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

      <div
        ref={treeRef}
        role="tree"
        aria-label="Benchmark folders, projects, and brands"
        onKeyDown={handleTreeKeyDown}
        className="flex-1 space-y-3 overflow-y-auto px-3 py-3"
      >
        {folders.map((folder) => {
          const folderProjects = projects.filter(
            (p) => p.folderId === folder.id,
          );
          const isCollapsed = Boolean(collapsedFolders[folder.id]);
          const isRenaming = canWrite && renamingFolderId === folder.id;

          return (
            <div
              key={folder.id}
              role="treeitem"
              tabIndex={-1}
              aria-expanded={!isCollapsed}
              aria-selected={false}
              className="space-y-1"
            >
              <div className="group flex items-center gap-1 rounded-md px-1 py-1 hover:bg-muted/50">
                {isRenaming ? (
                  <form
                    onSubmit={(e) => handleRenameSubmit(e, folder.id)}
                    className="flex flex-1 items-center gap-1"
                  >
                    <input
                      ref={renameInputRef}
                      value={renameText}
                      onChange={(e) => setRenameText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") setRenamingFolderId(null);
                      }}
                      className="min-w-0 flex-1 rounded border border-input bg-card px-1.5 py-0.5 text-xs"
                    />
                    <button
                      type="submit"
                      disabled={folderBusy}
                      aria-label="Confirm rename"
                      className="cursor-pointer rounded p-1 text-emerald-700 hover:bg-emerald-50"
                    >
                      <Check className="size-3" />
                    </button>
                    <button
                      type="button"
                      aria-label="Cancel rename"
                      onClick={() => setRenamingFolderId(null)}
                      className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-muted"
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
                      className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-left text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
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
                    {canWrite && (
                      <>
                        <button
                          type="button"
                          aria-label={`New project in ${folder.name}`}
                          title={`New project in ${folder.name}`}
                          onClick={() => onCreateProject(folder.id)}
                          className="cursor-pointer rounded p-1 text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground focus:opacity-100 group-hover:opacity-100"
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
                          className="cursor-pointer rounded p-1 text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground focus:opacity-100 group-hover:opacity-100"
                        >
                          <Pencil className="size-3" />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete folder ${folder.name}`}
                          title="Delete folder (keeps projects)"
                          onClick={() => void onDeleteFolder(folder.id)}
                          className="cursor-pointer rounded p-1 text-muted-foreground opacity-0 hover:bg-rose-50 hover:text-rose-700 focus:opacity-100 group-hover:opacity-100"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </>
                    )}
                  </>
                )}
              </div>

              {!isCollapsed && (
                // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA tree group container
                <div role="group" className="space-y-1 pl-2">
                  {folderProjects.length === 0 ? (
                    <p className="px-3 py-1.5 text-[11px] italic text-muted-foreground">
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

        <div
          role="treeitem"
          tabIndex={-1}
          aria-expanded={!collapsedFolders.__uncategorized}
          aria-selected={false}
          className="space-y-1"
        >
          <button
            type="button"
            data-tree-focusable="true"
            onClick={() => toggleFolder("__uncategorized")}
            onKeyDown={(e) => {
              const isCollapsed = Boolean(collapsedFolders.__uncategorized);
              if (e.key === "ArrowRight" && isCollapsed) {
                e.preventDefault();
                toggleFolder("__uncategorized");
              } else if (e.key === "ArrowLeft" && !isCollapsed) {
                e.preventDefault();
                toggleFolder("__uncategorized");
              }
            }}
            className="flex w-full cursor-pointer items-center gap-1.5 rounded px-2 py-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            {collapsedFolders.__uncategorized ? (
              <ChevronRight className="size-3 shrink-0" />
            ) : (
              <ChevronDown className="size-3 shrink-0" />
            )}
            <span>Uncategorized</span>
            <span className="text-[10px] font-normal opacity-70">
              ({uncategorizedProjects.length})
            </span>
          </button>

          {!collapsedFolders.__uncategorized && (
            // biome-ignore lint/a11y/useSemanticElements: WAI-ARIA tree group container
            <div role="group" className="space-y-1">
              {uncategorizedProjects.length === 0 ? (
                <p className="px-3 py-2 text-xs text-muted-foreground">
                  {projects.length === 0
                    ? canWrite
                      ? "No projects yet. Create one or load the demo."
                      : "No projects in this workspace yet."
                    : "All projects are organized into folders."}
                </p>
              ) : (
                uncategorizedProjects.map(renderProjectNode)
              )}
            </div>
          )}
        </div>

        {canWrite && presets[0] && projects.length > 0 && (
          <div className="border-t border-border/60 pt-2">
            <button
              type="button"
              disabled={loadingPreset}
              onClick={() => {
                const firstPreset = presets[0];
                if (firstPreset) onLoadPreset(firstPreset);
              }}
              className="flex w-full cursor-pointer items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11px] text-muted-foreground hover:bg-muted/50 hover:text-foreground disabled:opacity-50"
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

      <div className="space-y-1.5 border-t border-border p-3">
        {isOwner ? (
          <button
            type="button"
            onClick={onOpenSettings}
            data-owner="true"
            className="flex w-full cursor-pointer items-center justify-between rounded-lg border border-border bg-background px-3 py-2 text-xs transition-colors hover:bg-muted/50"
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
        ) : onOpenGeneralSettings ? (
          <button
            type="button"
            onClick={onOpenGeneralSettings}
            data-owner="false"
            className="flex w-full cursor-pointer items-center justify-between rounded-lg border border-border bg-background px-3 py-2 text-xs transition-colors hover:bg-muted/50"
          >
            <span className="flex items-center gap-2 font-medium text-foreground">
              <Settings className="size-3.5" />
              Workspace Settings
            </span>
            <span className="text-[10px] text-muted-foreground">General</span>
          </button>
        ) : (
          <div
            data-owner="false"
            className="flex w-full items-center justify-between rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
          >
            <span className="flex items-center gap-2 font-medium">
              <Lock className="size-3.5" />
              Vault Settings
            </span>
            <span className="text-[10px]">Owner only</span>
          </div>
        )}
      </div>
    </aside>
  );
}
