import {
  formatRelativeTime,
  type SwipeBoardDetailRecord,
  type SwipeBoardRecord,
} from "@perca/core/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bookmark,
  ExternalLink,
  FolderKanban,
  Plus,
  Trash2,
} from "lucide-react";
import * as React from "react";
import { useAuth } from "../auth/auth-context";
import {
  NotraButton,
  NotraEmpty,
  NotraSkeleton,
  NotraSpinner,
} from "../components/notra/primitives";
import { SafeExternalLink } from "../components/workspace/brand-tabs/shared";
import { useOptionalProjectWorkspace } from "../components/workspace/project-workspace-context";
import { ScopedPreviewImage } from "../components/workspace/scoped-preview-image";
import { ApiError, apiFetchJson } from "../lib/api-client";
import { useAppFetch } from "../lib/fetch-context";
import { queryKeys } from "../lib/query-keys";

interface SwipeBoardsListResponse {
  boards: SwipeBoardRecord[];
}

interface SwipeBoardDetailResponse {
  board: SwipeBoardDetailRecord;
}

export interface ProjectSwipeBoardsPageProps {
  projectId?: string;
  workspaceId?: string | null;
  canWrite?: boolean;
  fetch?: typeof globalThis.fetch;
}

export function ProjectSwipeBoardsPage({
  projectId: explicitProjectId,
  workspaceId: explicitWorkspaceId,
  canWrite: explicitCanWrite,
  fetch: customFetch,
}: ProjectSwipeBoardsPageProps = {}) {
  const ctx = useOptionalProjectWorkspace();
  const auth = useAuth();
  const queryClient = useQueryClient();
  const appFetch = useAppFetch(customFetch ?? ctx?.fetch);

  const projectId = explicitProjectId ?? ctx?.projectId ?? "";
  const workspaceId =
    explicitWorkspaceId !== undefined
      ? explicitWorkspaceId
      : (ctx?.workspaceId ?? auth.activeWorkspaceId);
  const canWrite =
    explicitCanWrite !== undefined
      ? explicitCanWrite
      : (ctx?.canWrite ?? (auth.role === "owner" || auth.role === "editor"));

  const [selectedBoardId, setSelectedBoardId] = React.useState<string | null>(
    null,
  );
  const [boardName, setBoardName] = React.useState("");
  const [boardDescription, setBoardDescription] = React.useState("");
  const [creating, setCreating] = React.useState(false);
  const [deletingBoardId, setDeletingBoardId] = React.useState<string | null>(
    null,
  );
  const [deletingItemId, setDeletingItemId] = React.useState<string | null>(
    null,
  );
  const [actionError, setActionError] = React.useState<string | null>(null);

  const scopeKey = `${workspaceId ?? "__unbound__"}::${projectId}`;
  const scopeGenRef = React.useRef(0);
  const createGenRef = React.useRef(0);
  const createDraftRevRef = React.useRef(0);
  const deleteBoardGenRef = React.useRef(0);
  const deleteItemGenRef = React.useRef(0);
  const isMountedRef = React.useRef(true);
  const abortControllersRef = React.useRef<Set<AbortController>>(new Set());
  const latestScopeRef = React.useRef(scopeKey);
  latestScopeRef.current = scopeKey;

  const abortAllPending = React.useCallback(() => {
    for (const ctrl of abortControllersRef.current) {
      ctrl.abort();
    }
    abortControllersRef.current.clear();
  }, []);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      scopeGenRef.current += 1;
      abortAllPending();
    };
  }, [abortAllPending]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scope reset
  React.useEffect(() => {
    scopeGenRef.current += 1;
    createGenRef.current += 1;
    createDraftRevRef.current += 1;
    deleteBoardGenRef.current += 1;
    deleteItemGenRef.current += 1;
    abortAllPending();
    setSelectedBoardId(null);
    setBoardName("");
    setBoardDescription("");
    setCreating(false);
    setDeletingBoardId(null);
    setDeletingItemId(null);
    setActionError(null);
  }, [scopeKey, abortAllPending]);

  const boardsQuery = useQuery({
    queryKey: workspaceId
      ? queryKeys.projects.swipeBoards(workspaceId, projectId)
      : ["ws", "__none__", "projects", projectId, "swipe-boards"],
    enabled: Boolean(workspaceId && projectId),
    queryFn: ({ signal }) =>
      apiFetchJson<SwipeBoardsListResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/swipe-boards`,
        {
          method: "GET",
          workspaceId,
          signal,
          fetch: appFetch,
        },
      ),
  });

  const boards = boardsQuery.data?.boards ?? [];

  React.useEffect(() => {
    if (!boardsQuery.isSuccess) {
      return;
    }
    if (boards.length === 0) {
      setSelectedBoardId(null);
      return;
    }
    if (!selectedBoardId || !boards.some((b) => b.id === selectedBoardId)) {
      setSelectedBoardId(boards[0]?.id ?? null);
    }
  }, [boardsQuery.isSuccess, boards, selectedBoardId]);

  const boardDetailQuery = useQuery({
    queryKey:
      workspaceId && selectedBoardId
        ? queryKeys.projects.swipeBoardDetail(
            workspaceId,
            projectId,
            selectedBoardId,
          )
        : [
            "ws",
            "__none__",
            "projects",
            projectId,
            "swipe-boards",
            selectedBoardId ?? "__none__",
          ],
    enabled: Boolean(workspaceId && projectId && selectedBoardId),
    queryFn: ({ signal }) =>
      apiFetchJson<SwipeBoardDetailResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/swipe-boards/${encodeURIComponent(selectedBoardId ?? "")}`,
        {
          method: "GET",
          workspaceId,
          signal,
          fetch: appFetch,
        },
      ),
  });

  const handleCreateBoard = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canWrite || creating || !workspaceId || !projectId) return;
    const cleanName = boardName.trim();
    if (!cleanName) {
      setActionError("Enter a board name.");
      return;
    }

    const controller = new AbortController();
    abortControllersRef.current.add(controller);
    const capturedScope = scopeKey;
    const capturedScopeGen = scopeGenRef.current;
    const capturedWorkspaceId = workspaceId;
    const capturedProjectId = projectId;
    const submittedDraftRev = createDraftRevRef.current;
    const gen = ++createGenRef.current;

    setCreating(true);
    setActionError(null);

    try {
      const created = await apiFetchJson<{ board: SwipeBoardRecord }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/swipe-boards`,
        {
          method: "POST",
          workspaceId: capturedWorkspaceId,
          json: {
            name: cleanName,
            description: boardDescription.trim() || undefined,
          },
          signal: controller.signal,
          fetch: appFetch,
        },
      );
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestScopeRef.current !== capturedScope ||
        scopeGenRef.current !== capturedScopeGen ||
        createGenRef.current !== gen
      ) {
        return;
      }
      // P0.8: Only clear draft inputs if they still match the submitted draft revision
      if (createDraftRevRef.current === submittedDraftRev) {
        setBoardName("");
        setBoardDescription("");
      }
      // P0.8: Immediately merge the created board into the cached boards list so
      // selecting `created.board.id` is never reverted against the pre-refetch list!
      const boardsListKey = queryKeys.projects.swipeBoards(
        capturedWorkspaceId,
        capturedProjectId,
      );
      queryClient.setQueryData<SwipeBoardsListResponse>(
        boardsListKey,
        (prev) => {
          const existing = prev?.boards ?? [];
          if (existing.some((b) => b.id === created.board.id)) {
            return prev;
          }
          return { boards: [created.board, ...existing] };
        },
      );
      setSelectedBoardId(created.board.id);
      await queryClient.invalidateQueries({
        queryKey: boardsListKey,
      });
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestScopeRef.current !== capturedScope ||
        scopeGenRef.current !== capturedScopeGen ||
        createGenRef.current !== gen
      ) {
        return;
      }
      setActionError(
        err instanceof Error ? err.message : "Failed to create swipe board.",
      );
    } finally {
      abortControllersRef.current.delete(controller);
      if (
        isMountedRef.current &&
        latestScopeRef.current === capturedScope &&
        scopeGenRef.current === capturedScopeGen &&
        createGenRef.current === gen
      ) {
        setCreating(false);
      }
    }
  };

  const handleDeleteBoard = async (boardId: string) => {
    if (!canWrite || deletingBoardId || !workspaceId || !projectId) return;

    const controller = new AbortController();
    abortControllersRef.current.add(controller);
    const capturedScope = scopeKey;
    const capturedScopeGen = scopeGenRef.current;
    const capturedWorkspaceId = workspaceId;
    const capturedProjectId = projectId;
    const gen = ++deleteBoardGenRef.current;

    setDeletingBoardId(boardId);
    setActionError(null);

    try {
      await apiFetchJson<{ deleted: boolean }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/swipe-boards/${encodeURIComponent(boardId)}`,
        {
          method: "DELETE",
          workspaceId: capturedWorkspaceId,
          signal: controller.signal,
          fetch: appFetch,
        },
      );
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestScopeRef.current !== capturedScope ||
        scopeGenRef.current !== capturedScopeGen ||
        deleteBoardGenRef.current !== gen
      ) {
        return;
      }
      if (selectedBoardId === boardId) {
        setSelectedBoardId(null);
      }
      await queryClient.invalidateQueries({
        queryKey: queryKeys.projects.swipeBoards(
          capturedWorkspaceId,
          capturedProjectId,
        ),
      });
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestScopeRef.current !== capturedScope ||
        scopeGenRef.current !== capturedScopeGen ||
        deleteBoardGenRef.current !== gen
      ) {
        return;
      }
      setActionError(
        err instanceof Error ? err.message : "Failed to delete swipe board.",
      );
    } finally {
      abortControllersRef.current.delete(controller);
      if (
        isMountedRef.current &&
        latestScopeRef.current === capturedScope &&
        scopeGenRef.current === capturedScopeGen &&
        deleteBoardGenRef.current === gen
      ) {
        setDeletingBoardId(null);
      }
    }
  };

  const handleDeleteItem = async (boardId: string, itemId: string) => {
    if (!canWrite || deletingItemId || !workspaceId || !projectId) return;

    const controller = new AbortController();
    abortControllersRef.current.add(controller);
    const capturedScope = scopeKey;
    const capturedScopeGen = scopeGenRef.current;
    const capturedWorkspaceId = workspaceId;
    const capturedProjectId = projectId;
    const gen = ++deleteItemGenRef.current;

    setDeletingItemId(itemId);
    setActionError(null);

    try {
      await apiFetchJson<{ deleted: boolean }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/swipe-boards/${encodeURIComponent(boardId)}/items/${encodeURIComponent(itemId)}`,
        {
          method: "DELETE",
          workspaceId: capturedWorkspaceId,
          signal: controller.signal,
          fetch: appFetch,
        },
      );
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestScopeRef.current !== capturedScope ||
        scopeGenRef.current !== capturedScopeGen ||
        deleteItemGenRef.current !== gen
      ) {
        return;
      }
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: queryKeys.projects.swipeBoardDetail(
            capturedWorkspaceId,
            capturedProjectId,
            boardId,
          ),
        }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.projects.swipeBoards(
            capturedWorkspaceId,
            capturedProjectId,
          ),
        }),
      ]);
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestScopeRef.current !== capturedScope ||
        scopeGenRef.current !== capturedScopeGen ||
        deleteItemGenRef.current !== gen
      ) {
        return;
      }
      setActionError(
        err instanceof Error ? err.message : "Failed to remove item.",
      );
    } finally {
      abortControllersRef.current.delete(controller);
      if (
        isMountedRef.current &&
        latestScopeRef.current === capturedScope &&
        scopeGenRef.current === capturedScopeGen &&
        deleteItemGenRef.current === gen
      ) {
        setDeletingItemId(null);
      }
    }
  };

  const activeBoard = boardDetailQuery.data?.board ?? null;

  return (
    <div className="space-y-5" data-testid="project-swipe-boards-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">
            Brief &amp; Swipe Boards
          </h3>
          <p className="text-xs text-muted-foreground">
            Curate competitor ads, UX captures, and campaigns into shareable
            creative briefs.
          </p>
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
        >
          {actionError}
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left: Boards List & Create Form */}
        <div className="space-y-4 lg:col-span-4">
          {canWrite && (
            <form
              onSubmit={(e) => void handleCreateBoard(e)}
              className="space-y-2.5 rounded-xl border border-border bg-card p-4 shadow-2xs"
            >
              <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                New Swipe Board
              </h4>
              <input
                type="text"
                aria-label="Swipe board name"
                disabled={creating}
                value={boardName}
                onChange={(e) => {
                  createDraftRevRef.current += 1;
                  setBoardName(e.target.value);
                }}
                placeholder="e.g. Q2 Welcome Bonus Creative Brief"
                className="w-full rounded-lg border border-input bg-background px-3 py-1.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-60"
              />
              <textarea
                rows={2}
                aria-label="Swipe board description"
                disabled={creating}
                value={boardDescription}
                onChange={(e) => {
                  createDraftRevRef.current += 1;
                  setBoardDescription(e.target.value);
                }}
                placeholder="Optional creative brief notes..."
                className="w-full rounded-lg border border-input bg-background px-3 py-1.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-60"
              />
              <NotraButton
                type="submit"
                variant="primary"
                disabled={creating || !boardName.trim()}
                className="w-full justify-center"
              >
                {creating ? <NotraSpinner /> : <Plus className="size-3.5" />}
                {creating ? "Creating..." : "Create Board"}
              </NotraButton>
            </form>
          )}

          <div className="space-y-2">
            {boardsQuery.isLoading ? (
              <NotraSkeleton className="h-32 w-full" radius="xl" />
            ) : boardsQuery.isError ? (
              <div
                role="alert"
                data-testid="swipe-boards-list-error"
                className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive"
              >
                <p>
                  {boardsQuery.error instanceof Error
                    ? boardsQuery.error.message
                    : "Failed to load swipe boards."}
                </p>
                <NotraButton
                  variant="secondary"
                  size="sm"
                  onClick={() => void boardsQuery.refetch()}
                >
                  Retry
                </NotraButton>
              </div>
            ) : boards.length === 0 ? (
              <div className="rounded-xl border border-border bg-card p-5 text-center text-xs text-muted-foreground">
                No swipe boards yet.
              </div>
            ) : (
              boards.map((board) => {
                const isSelected = board.id === selectedBoardId;
                return (
                  <div
                    key={board.id}
                    data-testid={`swipe-board-row-${board.id}`}
                    className={`flex items-start justify-between gap-2 rounded-xl border p-3 transition-colors ${
                      isSelected
                        ? "border-primary bg-primary/5"
                        : "border-border bg-card hover:bg-muted/40"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedBoardId(board.id)}
                      className="min-w-0 flex-1 cursor-pointer text-left"
                    >
                      <div className="flex items-center gap-1.5">
                        <FolderKanban className="size-3.5 shrink-0 text-indigo-600" />
                        <span className="truncate text-xs font-semibold text-foreground">
                          {board.name}
                        </span>
                      </div>
                      {board.description && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                          {board.description}
                        </p>
                      )}
                      <p className="mt-1 text-[10px] text-muted-foreground">
                        {board.itemCount} item{board.itemCount === 1 ? "" : "s"}{" "}
                        · Updated {formatRelativeTime(board.updatedAt)}
                      </p>
                    </button>

                    {canWrite && (
                      <button
                        type="button"
                        aria-label={`Delete board ${board.name}`}
                        disabled={deletingBoardId === board.id}
                        onClick={() => void handleDeleteBoard(board.id)}
                        className="shrink-0 cursor-pointer rounded-md p-1 text-muted-foreground hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Right: Active Board Items */}
        <div className="lg:col-span-8">
          {!selectedBoardId ? (
            <div className="rounded-xl border border-border bg-card">
              <NotraEmpty
                icon={<Bookmark className="size-5 text-primary" />}
                title="Select or create a swipe board"
                description="Pin competitor ads, landing pages, and UX captures into curated creative briefs."
              />
            </div>
          ) : boardDetailQuery.isLoading ? (
            <NotraSkeleton className="h-64 w-full" radius="xl" />
          ) : boardDetailQuery.isError ? (
            <div
              role="alert"
              data-testid="swipe-board-detail-error"
              className="space-y-3 rounded-xl border border-destructive/30 bg-destructive/10 p-6 text-xs text-destructive"
            >
              <p>
                {boardDetailQuery.error instanceof ApiError &&
                boardDetailQuery.error.status === 404
                  ? "Board not found."
                  : boardDetailQuery.error instanceof Error
                    ? boardDetailQuery.error.message
                    : "Failed to load swipe board details."}
              </p>
              <NotraButton
                variant="secondary"
                size="sm"
                onClick={() => void boardDetailQuery.refetch()}
              >
                Retry
              </NotraButton>
            </div>
          ) : !activeBoard ? (
            <div className="rounded-xl border border-border bg-card p-6 text-xs text-muted-foreground">
              Board not found.
            </div>
          ) : (
            <div className="space-y-4 rounded-xl border border-border bg-card p-4 shadow-2xs">
              <div className="border-b border-border/70 pb-3">
                <h4 className="text-sm font-semibold text-foreground">
                  {activeBoard.name}
                </h4>
                {activeBoard.description && (
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {activeBoard.description}
                  </p>
                )}
              </div>

              {activeBoard.items.length === 0 ? (
                <p className="py-6 text-center text-xs text-muted-foreground">
                  No items pinned to this board yet.
                </p>
              ) : (
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {activeBoard.items.map((item) => (
                    <article
                      key={item.id}
                      data-testid={`swipe-board-item-${item.id}`}
                      className="flex flex-col justify-between gap-2.5 rounded-lg border border-border bg-background/60 p-3"
                    >
                      <div className="space-y-2">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-800">
                              {item.brandName}
                            </span>
                            <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                              {item.itemType}
                            </span>
                          </div>
                          {canWrite && (
                            <button
                              type="button"
                              aria-label={`Remove item ${item.title}`}
                              disabled={deletingItemId === item.id}
                              onClick={() =>
                                void handleDeleteItem(activeBoard.id, item.id)
                              }
                              className="cursor-pointer rounded p-1 text-muted-foreground hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50"
                            >
                              <Trash2 className="size-3" />
                            </button>
                          )}
                        </div>

                        {item.thumbnailUrl && (
                          <ScopedPreviewImage
                            src={item.thumbnailUrl}
                            alt={item.title}
                            workspaceId={workspaceId}
                            scopeKey={scopeKey}
                            fetch={appFetch}
                            className="h-28 w-full rounded border border-border/60 object-cover"
                          />
                        )}

                        <h5 className="text-xs font-semibold text-foreground">
                          {item.title}
                        </h5>
                        {item.notes && (
                          <p className="text-[11px] text-muted-foreground">
                            {item.notes}
                          </p>
                        )}
                        {item.tags.length > 0 && (
                          <div className="flex flex-wrap gap-1">
                            {item.tags.map((tag) => (
                              <span
                                key={tag}
                                className="rounded-full border border-border bg-card px-2 py-0.5 text-[10px] text-muted-foreground"
                              >
                                #{tag}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>

                      {item.sourceUrl && (
                        <div className="border-t border-border/60 pt-2">
                          <SafeExternalLink
                            href={item.sourceUrl}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-foreground hover:underline"
                          >
                            Open source
                            <ExternalLink className="size-3" />
                          </SafeExternalLink>
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
