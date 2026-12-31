import type { BrandInput, PriceChartItemRecord } from "@perca/core/shared";
import { Check, ExternalLink, Plus, Sparkles, Trash2 } from "lucide-react";
import * as React from "react";
import { ApiError, apiFetchJson } from "../../lib/api-client";
import {
  NotraButton,
  NotraFramedTable,
  NotraSpinner,
} from "../notra/primitives";
import { SafeExternalLink } from "./brand-tabs/shared";

interface MetricRow {
  metricKey: string;
  metricLabel: string;
  byBrand: Record<string, PriceChartItemRecord>;
}

interface EditingCellDraft {
  draftId: number;
  editRevision: number;
  brandId: string;
  metricKey: string;
  metricLabel: string;
  valueText: string;
  notes: string;
  sourceUrl: string;
}

/**
 * Module-scoped map of in-flight writes per `scopeKey` (`workspaceId::projectId`).
 * Survives component unmount/remount so a newly mounted instance for the same scope
 * awaits any still-in-flight DELETE/POST before issuing its initial GET.
 */
const pendingWritesByScope = new Map<string, Set<Promise<unknown>>>();

function trackScopedWrite(scopeKey: string, promise: Promise<unknown>): void {
  let set = pendingWritesByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    pendingWritesByScope.set(scopeKey, set);
  }
  set.add(promise);
  void promise.finally(() => {
    const current = pendingWritesByScope.get(scopeKey);
    if (!current) return;
    current.delete(promise);
    if (current.size === 0) {
      pendingWritesByScope.delete(scopeKey);
    }
  });
}

async function awaitPendingScopedWrites(scopeKey: string): Promise<void> {
  while (true) {
    const pending = pendingWritesByScope.get(scopeKey);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled(Array.from(pending));
  }
}

export function resetPendingPriceChartWritesForTest(): void {
  pendingWritesByScope.clear();
}

/**
 * Mirrors idempotent `normalizeMetricKey` in `packages/core/src/services/offers-service.ts`.
 * Strips leading/trailing `_` AFTER slicing to 64 chars so 63 'a's + ' b' normalizes
 * to the exact same canonical 63-char key as 63 'a's.
 */
export function normalizePriceChartMetricKey(input: string): string {
  return String(input || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64)
    .replace(/^_+|_+$/g, "");
}

function canonicalMetricKey(rawKey: string): string {
  return normalizePriceChartMetricKey(rawKey) || rawKey;
}

function getCellKey(brandId: string, metricKey: string): string {
  return `${brandId}::${canonicalMetricKey(metricKey)}`;
}

function mergeConfirmedPriceChartItem(
  prev: PriceChartItemRecord[],
  confirmed: PriceChartItemRecord,
): PriceChartItemRecord[] {
  const canonicalKey = canonicalMetricKey(confirmed.metricKey);
  let replaced = false;
  const next = prev.map((item) => {
    if (
      item.brandId === confirmed.brandId &&
      canonicalMetricKey(item.metricKey) === canonicalKey
    ) {
      replaced = true;
      return confirmed;
    }
    return item;
  });
  return replaced ? next : [...next, confirmed];
}

export interface ProjectPriceChartProps {
  projectId: string;
  workspaceId?: string | null;
  brands: BrandInput[];
  canWrite?: boolean;
  onSelectBrand?: (brandId: string) => void;
}

export function ProjectPriceChart({
  projectId,
  workspaceId,
  brands,
  canWrite = true,
  onSelectBrand,
}: ProjectPriceChartProps) {
  const scopeKey = `${workspaceId === undefined ? "__active__" : (workspaceId ?? "__null__")}::${projectId}`;

  const [items, setItems] = React.useState<PriceChartItemRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [seeding, setSeeding] = React.useState(false);
  const [newMetricLabel, setNewMetricLabel] = React.useState("");
  const [addingRow, setAddingRow] = React.useState(false);
  const [editingCell, setEditingCell] = React.useState<EditingCellDraft | null>(
    null,
  );
  const [savingCellKeys, setSavingCellKeys] = React.useState<string[]>([]);
  const [deletingMetricKeys, setDeletingMetricKeys] = React.useState<string[]>(
    [],
  );
  const [error, setError] = React.useState<string | null>(null);

  // Monotonically incrementing lifetime token invalidated on every scope change AND unmount.
  const scopeLifetimeRef = React.useRef(0);
  const loadGenRef = React.useRef(0);
  const draftSeqRef = React.useRef(0);
  const customMetricDraftRevRef = React.useRef(0);

  const editingCellRef = React.useRef<EditingCellDraft | null>(null);
  editingCellRef.current = editingCell;

  const itemsRef = React.useRef<PriceChartItemRecord[]>([]);
  itemsRef.current = items;

  const deletedMetricKeysRef = React.useRef<Set<string>>(new Set());
  const deletingMetricKeysRef = React.useRef<Set<string>>(new Set());
  const savingCellKeysRef = React.useRef<Set<string>>(new Set());
  const mutationChainRef = React.useRef<Promise<void>>(Promise.resolve());
  const abortControllerRef = React.useRef<AbortController | null>(null);

  const isCurrentLifetime = React.useCallback(
    (lifetime: number) => scopeLifetimeRef.current === lifetime,
    [],
  );

  const fetchScopedItems = React.useCallback(
    async (
      capturedLifetime: number,
      capturedProjectId: string,
      capturedWorkspaceId: string | null | undefined,
      signal?: AbortSignal,
    ): Promise<PriceChartItemRecord[] | null> => {
      const json = await apiFetchJson<{ items?: PriceChartItemRecord[] }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/price-chart`,
        { workspaceId: capturedWorkspaceId, signal },
      );
      if (!isCurrentLifetime(capturedLifetime)) {
        return null;
      }
      return Array.isArray(json?.items) ? json.items : [];
    },
    [isCurrentLifetime],
  );

  const loadItemsForLifetime = React.useCallback(
    async (
      capturedLifetime: number,
      capturedScopeKey: string,
      capturedProjectId: string,
      capturedWorkspaceId: string | null | undefined,
    ) => {
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const gen = ++loadGenRef.current;
      setLoading(true);
      try {
        // Coordinate returning reads (including across unmount/remount) with any
        // still-pending writes for this exact scope before issuing GET.
        if ((pendingWritesByScope.get(capturedScopeKey)?.size ?? 0) > 0) {
          await awaitPendingScopedWrites(capturedScopeKey);
          if (
            controller.signal.aborted ||
            !isCurrentLifetime(capturedLifetime) ||
            loadGenRef.current !== gen
          ) {
            return;
          }
        }

        const nextItems = await fetchScopedItems(
          capturedLifetime,
          capturedProjectId,
          capturedWorkspaceId,
          controller.signal,
        );
        if (
          nextItems === null ||
          !isCurrentLifetime(capturedLifetime) ||
          loadGenRef.current !== gen
        ) {
          return;
        }
        setItems(nextItems);
        setError(null);
      } catch (err) {
        if (
          controller.signal.aborted ||
          !isCurrentLifetime(capturedLifetime) ||
          loadGenRef.current !== gen
        ) {
          return;
        }
        setItems([]);
        setError(
          err instanceof Error ? err.message : "Could not load price chart",
        );
      } finally {
        if (isCurrentLifetime(capturedLifetime) && loadGenRef.current === gen) {
          setLoading(false);
        }
      }
    },
    [fetchScopedItems, isCurrentLifetime],
  );

  // Invalidate previous lifetime on scope change AND unmount, reset state, and load new scope.
  React.useEffect(() => {
    abortControllerRef.current?.abort();
    const nextLifetime = ++scopeLifetimeRef.current;
    loadGenRef.current += 1;
    customMetricDraftRevRef.current += 1;
    deletedMetricKeysRef.current.clear();
    deletingMetricKeysRef.current.clear();
    savingCellKeysRef.current.clear();

    setItems([]);
    setEditingCell(null);
    setNewMetricLabel("");
    setError(null);
    setSeeding(false);
    setAddingRow(false);
    setSavingCellKeys([]);
    setDeletingMetricKeys([]);
    setLoading(true);

    void loadItemsForLifetime(nextLifetime, scopeKey, projectId, workspaceId);

    return () => {
      scopeLifetimeRef.current += 1;
      abortControllerRef.current?.abort();
    };
  }, [scopeKey, projectId, workspaceId, loadItemsForLifetime]);

  // Keep a single monotonic promise chain so old queued writes can never run in parallel
  // with new writes, skip any queued task whose lifetime has already been invalidated,
  // and register in-flight write promises in module-scoped pendingWritesByScope.
  const enqueueMutation = React.useCallback(
    (
      capturedLifetime: number,
      capturedScopeKey: string,
      task: () => Promise<void>,
    ): Promise<void> => {
      const run = async () => {
        if (!isCurrentLifetime(capturedLifetime)) return;
        await task();
      };
      const next = mutationChainRef.current.then(run, run);
      const settled = next.catch(() => undefined);
      mutationChainRef.current = settled;
      trackScopedWrite(capturedScopeKey, settled);
      return next;
    },
    [isCurrentLifetime],
  );

  // Group and index rows by canonical metric key so legacy trailing-'_' aliases (K_)
  // and canonical keys (K) always render as one unified project row.
  const rows: MetricRow[] = React.useMemo(() => {
    const map = new Map<string, MetricRow>();
    for (const item of items) {
      const key = canonicalMetricKey(item.metricKey);
      let row = map.get(key);
      if (!row) {
        row = {
          metricKey: key,
          metricLabel: item.metricLabel,
          byBrand: {},
        };
        map.set(key, row);
      }
      row.byBrand[item.brandId] = item;
    }
    return [...map.values()];
  }, [items]);

  async function handleSeedBankingRows() {
    if (!canWrite || loading) return;
    const capturedLifetime = scopeLifetimeRef.current;
    const capturedScopeKey = scopeKey;
    const capturedProjectId = projectId;
    const capturedWorkspaceId = workspaceId;

    setSeeding(true);
    setError(null);

    await enqueueMutation(capturedLifetime, capturedScopeKey, async () => {
      try {
        const json = await apiFetchJson<{ items?: PriceChartItemRecord[] }>(
          `/api/projects/${encodeURIComponent(capturedProjectId)}/price-chart`,
          {
            method: "POST",
            workspaceId: capturedWorkspaceId,
            json: { action: "seed_banking_rows" },
          },
        );
        if (!isCurrentLifetime(capturedLifetime)) return;
        loadGenRef.current += 1;
        deletedMetricKeysRef.current.clear();
        setItems(Array.isArray(json?.items) ? json.items : []);
        setLoading(false);
      } catch (err) {
        if (!isCurrentLifetime(capturedLifetime)) return;
        setError(err instanceof Error ? err.message : "Failed to seed rows");
      } finally {
        if (isCurrentLifetime(capturedLifetime)) {
          setSeeding(false);
        }
      }
    });
  }

  async function handleAddCustomMetric(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite || loading || addingRow) return;
    const label = newMetricLabel.trim();
    const firstBrand = brands[0];
    if (!label || !firstBrand) return;

    const candidateKey = normalizePriceChartMetricKey(label);
    if (!candidateKey) {
      setError("Metric label must include at least one letter or number.");
      return;
    }

    if (
      itemsRef.current.some(
        (item) => canonicalMetricKey(item.metricKey) === candidateKey,
      )
    ) {
      setError(`Metric "${label}" already exists.`);
      return;
    }

    const capturedLifetime = scopeLifetimeRef.current;
    const capturedScopeKey = scopeKey;
    const capturedProjectId = projectId;
    const capturedWorkspaceId = workspaceId;
    const capturedBrandId = firstBrand.id;
    const submittedCustomMetricRev = customMetricDraftRevRef.current;

    setAddingRow(true);
    setError(null);

    await enqueueMutation(capturedLifetime, capturedScopeKey, async () => {
      try {
        // Atomic server-side create-only action: never overwrites an existing metric row
        // even under concurrent multi-tab edits or legacy/equivalent metric keys.
        const created = await apiFetchJson<{ item?: PriceChartItemRecord }>(
          `/api/projects/${encodeURIComponent(capturedProjectId)}/price-chart`,
          {
            method: "POST",
            workspaceId: capturedWorkspaceId,
            json: {
              action: "create_metric_row",
              brandId: capturedBrandId,
              metricLabel: label,
            },
          },
        );
        if (!isCurrentLifetime(capturedLifetime)) return;

        deletedMetricKeysRef.current.delete(
          canonicalMetricKey(created?.item?.metricKey ?? candidateKey),
        );
        if (customMetricDraftRevRef.current === submittedCustomMetricRev) {
          setNewMetricLabel("");
        }
        if (created?.item) {
          const confirmedItem = created.item;
          loadGenRef.current += 1;
          setItems((prev) => mergeConfirmedPriceChartItem(prev, confirmedItem));
          setLoading(false);
        }

        const refreshed = await fetchScopedItems(
          capturedLifetime,
          capturedProjectId,
          capturedWorkspaceId,
        );
        if (refreshed !== null && isCurrentLifetime(capturedLifetime)) {
          loadGenRef.current += 1;
          setItems(refreshed);
          setLoading(false);
        }
      } catch (err) {
        if (!isCurrentLifetime(capturedLifetime)) return;
        setError(err instanceof Error ? err.message : "Failed to add metric");
        if (err instanceof ApiError && err.status === 409) {
          try {
            const refreshed = await fetchScopedItems(
              capturedLifetime,
              capturedProjectId,
              capturedWorkspaceId,
            );
            if (refreshed !== null && isCurrentLifetime(capturedLifetime)) {
              loadGenRef.current += 1;
              setItems(refreshed);
              setLoading(false);
            }
          } catch {
            // Preserve the 409 conflict message if refresh fails.
          }
        }
      } finally {
        if (isCurrentLifetime(capturedLifetime)) {
          setAddingRow(false);
        }
      }
    });
  }

  async function handleSaveCell(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite || !editingCell) return;

    const submittedDraft = { ...editingCell };
    const canonicalKey = canonicalMetricKey(submittedDraft.metricKey);
    const cellKey = getCellKey(submittedDraft.brandId, canonicalKey);
    if (
      deletingMetricKeysRef.current.has(canonicalKey) ||
      deletedMetricKeysRef.current.has(canonicalKey)
    ) {
      setError(`Row "${submittedDraft.metricLabel}" was deleted.`);
      if (editingCellRef.current?.draftId === submittedDraft.draftId) {
        setEditingCell(null);
      }
      return;
    }

    const capturedLifetime = scopeLifetimeRef.current;
    const capturedScopeKey = scopeKey;
    const capturedProjectId = projectId;
    const capturedWorkspaceId = workspaceId;

    savingCellKeysRef.current.add(cellKey);
    setSavingCellKeys(Array.from(savingCellKeysRef.current));
    setError(null);

    await enqueueMutation(capturedLifetime, capturedScopeKey, async () => {
      let saveConfirmed = false;
      try {
        if (
          deletingMetricKeysRef.current.has(canonicalKey) ||
          deletedMetricKeysRef.current.has(canonicalKey)
        ) {
          if (
            isCurrentLifetime(capturedLifetime) &&
            editingCellRef.current?.draftId === submittedDraft.draftId
          ) {
            setEditingCell(null);
          }
          return;
        }

        const saved = await apiFetchJson<{ item?: PriceChartItemRecord }>(
          `/api/projects/${encodeURIComponent(capturedProjectId)}/price-chart`,
          {
            method: "POST",
            workspaceId: capturedWorkspaceId,
            json: {
              brandId: submittedDraft.brandId,
              metricKey: canonicalKey,
              metricLabel: submittedDraft.metricLabel,
              valueText: submittedDraft.valueText,
              notes: submittedDraft.notes,
              sourceUrl: submittedDraft.sourceUrl.trim() || null,
            },
          },
        );
        saveConfirmed = true;
        if (!isCurrentLifetime(capturedLifetime)) return;

        // Merge the confirmed item locally BEFORE closing the editor so reopening this
        // cell while refresh GET is pending or after GET fails always sees the saved values.
        const confirmedItem: PriceChartItemRecord = {
          id: saved?.item?.id ?? `local-${cellKey}`,
          projectId: saved?.item?.projectId ?? capturedProjectId,
          brandId: saved?.item?.brandId ?? submittedDraft.brandId,
          metricKey: saved?.item?.metricKey ?? canonicalKey,
          metricLabel: saved?.item?.metricLabel ?? submittedDraft.metricLabel,
          valueText: saved?.item?.valueText ?? submittedDraft.valueText,
          notes: saved?.item?.notes ?? submittedDraft.notes,
          sourceUrl:
            saved?.item !== undefined
              ? (saved.item.sourceUrl ?? null)
              : submittedDraft.sourceUrl.trim() || null,
          updatedAt: saved?.item?.updatedAt ?? new Date().toISOString(),
        };

        loadGenRef.current += 1;
        setItems((prev) => mergeConfirmedPriceChartItem(prev, confirmedItem));
        setLoading(false);

        // Only close the editor if the user has neither switched cells NOR edited
        // value/notes/sourceUrl since this save was submitted.
        if (
          editingCellRef.current?.draftId === submittedDraft.draftId &&
          editingCellRef.current?.editRevision === submittedDraft.editRevision
        ) {
          setEditingCell(null);
        }
      } catch (err) {
        if (!isCurrentLifetime(capturedLifetime)) return;
        setError(err instanceof Error ? err.message : "Failed to save cell");
        return;
      } finally {
        if (isCurrentLifetime(capturedLifetime)) {
          savingCellKeysRef.current.delete(cellKey);
          setSavingCellKeys(Array.from(savingCellKeysRef.current));
        }
      }

      if (!saveConfirmed) return;

      // Refresh in a separate try/catch so a refresh failure cannot discard the locally merged item.
      try {
        const refreshed = await fetchScopedItems(
          capturedLifetime,
          capturedProjectId,
          capturedWorkspaceId,
        );
        if (refreshed !== null && isCurrentLifetime(capturedLifetime)) {
          loadGenRef.current += 1;
          setItems(refreshed);
          setLoading(false);
        }
      } catch {
        // Confirmed item is already merged locally; keep it intact.
      }
    });
  }

  async function handleDeleteMetricRow(metricKey: string) {
    if (!canWrite) return;
    const canonicalKey = canonicalMetricKey(metricKey);

    // Block deletion while any cell save on this canonical row is in flight.
    for (const key of savingCellKeysRef.current) {
      if (key.endsWith(`::${canonicalKey}`)) {
        return;
      }
    }

    const capturedLifetime = scopeLifetimeRef.current;
    const capturedScopeKey = scopeKey;
    const capturedProjectId = projectId;
    const capturedWorkspaceId = workspaceId;

    deletingMetricKeysRef.current.add(canonicalKey);
    deletedMetricKeysRef.current.add(canonicalKey);
    setDeletingMetricKeys(Array.from(deletingMetricKeysRef.current));
    setError(null);

    // Immediately invalidate any open editor for the row being deleted.
    if (
      editingCellRef.current &&
      canonicalMetricKey(editingCellRef.current.metricKey) === canonicalKey
    ) {
      setEditingCell(null);
    }

    await enqueueMutation(capturedLifetime, capturedScopeKey, async () => {
      let deleteConfirmed = false;
      try {
        const res = await apiFetchJson<{ deleted?: boolean }>(
          `/api/projects/${encodeURIComponent(capturedProjectId)}/price-chart?metricKey=${encodeURIComponent(canonicalKey)}`,
          {
            method: "DELETE",
            workspaceId: capturedWorkspaceId,
          },
        );
        if (!isCurrentLifetime(capturedLifetime)) return;

        if (res?.deleted !== true) {
          deletedMetricKeysRef.current.delete(canonicalKey);
          setError("Could not delete row; refreshing latest price chart.");
        } else {
          deleteConfirmed = true;
          // Remove the deleted row locally as soon as DELETE is confirmed so a
          // subsequent refresh GET failure can NEVER leave a deleted row editable.
          loadGenRef.current += 1;
          setItems((prev) =>
            prev.filter(
              (item) => canonicalMetricKey(item.metricKey) !== canonicalKey,
            ),
          );
          setLoading(false);
        }
      } catch (err) {
        if (!isCurrentLifetime(capturedLifetime)) return;
        if (!deleteConfirmed) {
          deletedMetricKeysRef.current.delete(canonicalKey);
        }
        setError(err instanceof Error ? err.message : "Failed to delete row");
        return;
      } finally {
        if (isCurrentLifetime(capturedLifetime)) {
          deletingMetricKeysRef.current.delete(canonicalKey);
          setDeletingMetricKeys(Array.from(deletingMetricKeysRef.current));
        }
      }

      // Refresh in a separate try/catch so a refresh failure cannot undo confirmed deletion state.
      try {
        const refreshed = await fetchScopedItems(
          capturedLifetime,
          capturedProjectId,
          capturedWorkspaceId,
        );
        if (refreshed !== null && isCurrentLifetime(capturedLifetime)) {
          loadGenRef.current += 1;
          setItems(refreshed);
          setLoading(false);
        }
      } catch (refreshErr) {
        if (!isCurrentLifetime(capturedLifetime)) return;
        if (deleteConfirmed) {
          setError(
            refreshErr instanceof Error
              ? `Row deleted, but refresh failed: ${refreshErr.message}`
              : "Row deleted, but could not refresh price chart.",
          );
        }
      }
    });
  }

  const isEditingRowDeleting = Boolean(
    editingCell &&
      deletingMetricKeys.includes(canonicalMetricKey(editingCell.metricKey)),
  );
  const isEditingCellSaving = Boolean(
    editingCell &&
      savingCellKeys.includes(
        getCellKey(editingCell.brandId, editingCell.metricKey),
      ),
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            Side-by-Side Price Chart (Grille tarifaire)
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {canWrite
              ? "Compare fees, cards, bonuses, or any custom pricing dimension across every tracked brand. Click any cell to edit."
              : "Compare fees, cards, bonuses, and custom pricing dimensions across every tracked brand."}
          </p>
        </div>
        {canWrite && (
          <div className="flex flex-wrap items-center gap-2">
            <NotraButton
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading || seeding}
              onClick={() => void handleSeedBankingRows()}
            >
              {seeding ? (
                <NotraSpinner />
              ) : (
                <Sparkles className="size-3 text-amber-600" />
              )}
              Add Banking Fee Rows
            </NotraButton>
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {error}
        </div>
      )}

      {canWrite && editingCell && (
        <form
          onSubmit={handleSaveCell}
          className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-4"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-semibold text-indigo-950">
              Edit &ldquo;{editingCell.metricLabel}&rdquo; —{" "}
              {brands.find((b) => b.id === editingCell.brandId)?.name}
            </div>
            <NotraButton
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setEditingCell(null)}
            >
              Cancel
            </NotraButton>
          </div>
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Price / Value
              </span>
              <input
                value={editingCell.valueText}
                onChange={(e) =>
                  setEditingCell((prev) =>
                    prev
                      ? {
                          ...prev,
                          valueText: e.target.value,
                          editRevision: prev.editRevision + 1,
                        }
                      : null,
                  )
                }
                placeholder="e.g. €0/mo (1 tx/mo)"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Notes / Conditions
              </span>
              <input
                value={editingCell.notes}
                onChange={(e) =>
                  setEditingCell((prev) =>
                    prev
                      ? {
                          ...prev,
                          notes: e.target.value,
                          editRevision: prev.editRevision + 1,
                        }
                      : null,
                  )
                }
                placeholder="Optional condition or tier caveat"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Source URL
              </span>
              <input
                type="url"
                value={editingCell.sourceUrl}
                onChange={(e) =>
                  setEditingCell((prev) =>
                    prev
                      ? {
                          ...prev,
                          sourceUrl: e.target.value,
                          editRevision: prev.editRevision + 1,
                        }
                      : null,
                  )
                }
                placeholder="https://..."
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>
          </div>
          <div className="flex justify-end">
            <NotraButton
              type="submit"
              size="sm"
              variant="primary"
              disabled={isEditingCellSaving || isEditingRowDeleting}
            >
              {isEditingCellSaving ? (
                <NotraSpinner />
              ) : (
                <Check className="size-3" />
              )}
              Save Cell
            </NotraButton>
          </div>
        </form>
      )}

      {loading ? (
        <div className="rounded-xl border border-border bg-card p-6 text-xs text-muted-foreground">
          Loading price chart...
        </div>
      ) : rows.length === 0 ? (
        <div className="space-y-3 rounded-xl border border-dashed border-border bg-muted/20 p-6 text-center">
          <p className="text-xs text-muted-foreground">
            {canWrite
              ? "No price chart rows yet. Start with the 1-click Banking Fee Rows template or add any custom pricing metric below."
              : "No price chart rows have been added to this project yet."}
          </p>
          {canWrite && (
            <div className="flex justify-center">
              <NotraButton
                type="button"
                variant="primary"
                size="sm"
                disabled={loading || seeding}
                onClick={() => void handleSeedBankingRows()}
              >
                <Sparkles className="size-3" />
                Add Banking Fee Rows
              </NotraButton>
            </div>
          )}
        </div>
      ) : (
        <NotraFramedTable>
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                <th className="min-w-[180px] px-3.5 py-2.5 font-semibold text-foreground">
                  Pricing Dimension
                </th>
                {brands.map((brand) => (
                  <th
                    key={brand.id}
                    className="min-w-[160px] px-3.5 py-2.5 font-semibold text-foreground"
                  >
                    {onSelectBrand ? (
                      <button
                        type="button"
                        onClick={() => onSelectBrand(brand.id)}
                        className="cursor-pointer text-left hover:text-indigo-700 hover:underline"
                      >
                        {brand.name}
                      </button>
                    ) : (
                      brand.name
                    )}
                  </th>
                ))}
                {canWrite && <th className="w-8 px-2 py-2.5" />}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => {
                const isRowDeleting = deletingMetricKeys.includes(
                  row.metricKey,
                );
                const isRowSaving = savingCellKeys.some((key) =>
                  key.endsWith(`::${row.metricKey}`),
                );
                return (
                  <tr key={row.metricKey} className="hover:bg-muted/20">
                    <td className="px-3.5 py-2.5 align-top font-medium text-foreground">
                      {row.metricLabel}
                    </td>
                    {brands.map((brand) => {
                      const cell = row.byBrand[brand.id];
                      const cellKey = getCellKey(brand.id, row.metricKey);
                      const isCellSaving = savingCellKeys.includes(cellKey);
                      return (
                        <td key={brand.id} className="px-3.5 py-2.5 align-top">
                          {canWrite ? (
                            <button
                              type="button"
                              disabled={isRowDeleting || isCellSaving}
                              onClick={() => {
                                if (
                                  deletingMetricKeysRef.current.has(
                                    row.metricKey,
                                  ) ||
                                  deletedMetricKeysRef.current.has(
                                    row.metricKey,
                                  ) ||
                                  savingCellKeysRef.current.has(cellKey)
                                ) {
                                  return;
                                }
                                draftSeqRef.current += 1;
                                setEditingCell({
                                  draftId: draftSeqRef.current,
                                  editRevision: 0,
                                  brandId: brand.id,
                                  metricKey: row.metricKey,
                                  metricLabel: row.metricLabel,
                                  valueText: cell?.valueText || "",
                                  notes: cell?.notes || "",
                                  sourceUrl: cell?.sourceUrl || "",
                                });
                              }}
                              className="-mx-2 -my-1 w-full cursor-pointer rounded-lg border border-transparent px-2 py-1 text-left transition-colors hover:border-indigo-200 hover:bg-indigo-50/40 disabled:pointer-events-none disabled:opacity-50"
                            >
                              <div
                                className={`text-xs ${
                                  cell?.valueText
                                    ? "font-medium text-foreground"
                                    : "italic text-muted-foreground"
                                }`}
                              >
                                {cell?.valueText || "+ Add value"}
                              </div>
                              {cell?.notes && (
                                <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                                  {cell.notes}
                                </div>
                              )}
                            </button>
                          ) : (
                            <div>
                              <div
                                className={`text-xs ${
                                  cell?.valueText
                                    ? "font-medium text-foreground"
                                    : "text-muted-foreground"
                                }`}
                              >
                                {cell?.valueText || "—"}
                              </div>
                              {cell?.notes && (
                                <div className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">
                                  {cell.notes}
                                </div>
                              )}
                            </div>
                          )}
                          {cell?.sourceUrl && (
                            <SafeExternalLink
                              href={cell.sourceUrl}
                              className="mt-1 inline-flex items-center gap-0.5 text-[10px] text-indigo-700 hover:underline"
                            >
                              Source <ExternalLink className="size-2.5" />
                            </SafeExternalLink>
                          )}
                        </td>
                      );
                    })}
                    {canWrite && (
                      <td className="px-2 py-2.5 align-top">
                        <button
                          type="button"
                          disabled={isRowDeleting || isRowSaving}
                          aria-label={`Remove ${row.metricLabel} row`}
                          title={`Remove ${row.metricLabel} row`}
                          onClick={() =>
                            void handleDeleteMetricRow(row.metricKey)
                          }
                          className="cursor-pointer p-1 text-muted-foreground hover:text-rose-700 disabled:pointer-events-none disabled:opacity-50"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </NotraFramedTable>
      )}

      {canWrite && (
        <form
          onSubmit={handleAddCustomMetric}
          className="flex flex-wrap items-center gap-2 pt-1"
        >
          <input
            value={newMetricLabel}
            disabled={loading || addingRow}
            onChange={(e) => {
              customMetricDraftRevRef.current += 1;
              setNewMetricLabel(e.target.value);
            }}
            placeholder="Add custom row (e.g. Overdraft fee, Pro tier, Delivery cost...)"
            className="w-80 max-w-full rounded-lg border border-input bg-card px-3 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-50"
          />
          <NotraButton
            type="submit"
            size="sm"
            variant="secondary"
            disabled={loading || addingRow || !newMetricLabel.trim()}
          >
            <Plus className="size-3" />
            Add Custom Metric
          </NotraButton>
        </form>
      )}
    </div>
  );
}
