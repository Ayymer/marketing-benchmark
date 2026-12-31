import {
  type BrandInput,
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  type ExternalCommsCategory,
  type ExternalCommsItemRecord,
  type ExternalCommsSentiment,
  formatShortDate,
  formatUrlForDisplay,
  LIBRARY_ITEM_STATUSES,
  type LibraryItemStatus,
} from "@perca/core/shared";
import {
  Check,
  ExternalLink,
  Lock,
  Megaphone,
  Pencil,
  Plus,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import * as React from "react";
import { type AuthContextValue, useAuth } from "../../../auth";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import {
  NotraButton,
  NotraEmpty,
  NotraSpinner,
  NotraStatusBadge,
} from "../../notra/primitives";
import { SafeExternalLink } from "./shared";

const CATEGORY_LABELS: Record<ExternalCommsCategory, string> = {
  press: "Press",
  comparison_site: "Comparison Site",
  sponsored: "Sponsored",
  partnership: "Partnership",
  social: "Social",
  other: "Other",
};

const SENTIMENT_STYLES: Record<ExternalCommsSentiment, string> = {
  positive: "border-emerald-200 bg-emerald-50 text-emerald-800",
  neutral: "border-slate-200 bg-slate-50 text-slate-700",
  negative: "border-rose-200 bg-rose-50 text-rose-800",
};

interface ExternalCommsFormState {
  id?: string;
  initialItem?: ExternalCommsItemRecord;
  title: string;
  category: ExternalCommsCategory;
  summary: string;
  sourceUrl: string;
  publishedAt: string;
  dateDirty: boolean;
  sentiment: ExternalCommsSentiment;
  status: LibraryItemStatus;
  humanLocked: boolean;
}

const EMPTY_FORM: ExternalCommsFormState = {
  title: "",
  category: "press",
  summary: "",
  sourceUrl: "",
  publishedAt: "",
  dateDirty: false,
  sentiment: "neutral",
  status: "published",
  humanLocked: false,
};

const pendingExternalWritesByScope = new Map<string, Set<Promise<unknown>>>();

function trackExternalWrite(scopeKey: string, promise: Promise<unknown>): void {
  let set = pendingExternalWritesByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    pendingExternalWritesByScope.set(scopeKey, set);
  }
  set.add(promise);
  void promise.finally(() => {
    const cur = pendingExternalWritesByScope.get(scopeKey);
    if (!cur) return;
    cur.delete(promise);
    if (cur.size === 0) pendingExternalWritesByScope.delete(scopeKey);
  });
}

async function awaitPendingExternalWrites(scopeKey: string): Promise<void> {
  while (true) {
    const pending = pendingExternalWritesByScope.get(scopeKey);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled(Array.from(pending));
  }
}

export interface BrandExternalTabProps {
  projectId: string;
  brand: BrandInput;
  workspaceId?: string | null;
  canWrite?: boolean;
}

interface BrandExternalTabInnerProps extends BrandExternalTabProps {
  effectiveWorkspaceId: string | null;
}

function BrandExternalTabInner({
  projectId,
  brand,
  effectiveWorkspaceId,
  canWrite = false,
}: BrandExternalTabInnerProps) {
  const [items, setItems] = React.useState<ExternalCommsItemRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [categoryFilter, setCategoryFilter] = React.useState<
    "all" | ExternalCommsCategory
  >("all");
  const [sentimentFilter, setSentimentFilter] = React.useState<
    "all" | ExternalCommsSentiment
  >("all");
  const [statusFilter, setStatusFilter] = React.useState<
    "all" | LibraryItemStatus
  >("all");

  const [formOpen, setFormOpen] = React.useState(false);
  const [form, setForm] = React.useState<ExternalCommsFormState>(EMPTY_FORM);
  const [saving, setSaving] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${projectId}::${brand.id}`;
  const mountedRef = React.useRef(true);
  const readGenRef = React.useRef(0);
  const writeVersionRef = React.useRef(0);
  const activeReadAbortRef = React.useRef<AbortController | null>(null);
  const loadingRef = React.useRef(true);
  loadingRef.current = loading;
  const editSessionRef = React.useRef(0);
  const draftRevRef = React.useRef(0);
  const activeFormIdRef = React.useRef<string | undefined>(undefined);
  activeFormIdRef.current = formOpen ? form.id : undefined;

  const baseUrl = `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/external-comms`;

  function invalidateReadsForWrite(): boolean {
    const hadActiveRead =
      loadingRef.current || activeReadAbortRef.current !== null;
    writeVersionRef.current += 1;
    readGenRef.current += 1;
    activeReadAbortRef.current?.abort();
    activeReadAbortRef.current = null;
    return hadActiveRead;
  }

  function updateForm(
    updater:
      | ExternalCommsFormState
      | ((prev: ExternalCommsFormState) => ExternalCommsFormState),
  ) {
    draftRevRef.current += 1;
    setForm(updater);
  }

  const loadItems = React.useCallback(async () => {
    activeReadAbortRef.current?.abort();
    const controller = new AbortController();
    activeReadAbortRef.current = controller;
    const myGen = ++readGenRef.current;

    setLoading(true);
    try {
      if (pendingExternalWritesByScope.has(scopeKey)) {
        await awaitPendingExternalWrites(scopeKey);
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          readGenRef.current !== myGen
        ) {
          return;
        }
      }
      const myWriteVer = writeVersionRef.current;
      const json = await apiFetchJson<{ items?: ExternalCommsItemRecord[] }>(
        baseUrl,
        {
          method: "GET",
          cache: "no-store",
          workspaceId: effectiveWorkspaceId,
          signal: controller.signal,
        },
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        readGenRef.current !== myGen ||
        writeVersionRef.current !== myWriteVer
      ) {
        return;
      }
      setItems(Array.isArray(json.items) ? json.items : []);
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        readGenRef.current !== myGen
      ) {
        return;
      }
      setError(
        err instanceof Error
          ? err.message
          : "Failed to load external communications",
      );
    } finally {
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        readGenRef.current === myGen
      ) {
        setLoading(false);
      }
    }
  }, [baseUrl, effectiveWorkspaceId, scopeKey]);

  React.useEffect(() => {
    mountedRef.current = true;
    void loadItems();

    return () => {
      mountedRef.current = false;
      readGenRef.current += 1;
      activeReadAbortRef.current?.abort();
    };
  }, [loadItems]);

  const visibleItems = React.useMemo(() => {
    return items.filter((item) => {
      if (categoryFilter !== "all" && item.category !== categoryFilter) {
        return false;
      }
      if (sentimentFilter !== "all" && item.sentiment !== sentimentFilter) {
        return false;
      }
      if (statusFilter !== "all" && item.status !== statusFilter) {
        return false;
      }
      return true;
    });
  }, [items, categoryFilter, sentimentFilter, statusFilter]);

  function openNewForm() {
    if (!canWrite) return;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setForm(EMPTY_FORM);
    setFormOpen(true);
    setError(null);
  }

  function openEditForm(item: ExternalCommsItemRecord) {
    if (!canWrite) return;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setForm({
      id: item.id,
      initialItem: item,
      title: item.title,
      category: item.category,
      summary: item.summary,
      sourceUrl: item.sourceUrl || "",
      publishedAt: item.publishedAt ? item.publishedAt.slice(0, 10) : "",
      dateDirty: false,
      sentiment: item.sentiment,
      status: item.status,
      humanLocked: item.humanLocked,
    });
    setFormOpen(true);
    setError(null);
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    if (!form.title.trim()) {
      setError("Title is required.");
      return;
    }

    const capturedSession = editSessionRef.current;
    const capturedDraftRev = draftRevRef.current;
    const submittedId = form.id;

    let payload: Record<string, unknown>;
    if (!submittedId || !form.initialItem) {
      payload = {
        title: form.title.trim(),
        category: form.category,
        summary: form.summary.trim(),
        sourceUrl: form.sourceUrl.trim() || null,
        publishedAt: form.publishedAt.trim() || null,
        sentiment: form.sentiment,
        status: form.status,
        humanLocked: form.humanLocked,
      };
    } else {
      // P0.9: Send ONLY dirty fields plus expectedRevision so untouched ISO
      // timestamps and sanitized display fields are never overwritten.
      const orig = form.initialItem;
      const dirty: Record<string, unknown> = {};
      if (form.title.trim() !== orig.title) dirty.title = form.title.trim();
      if (form.category !== orig.category) dirty.category = form.category;
      if (form.summary.trim() !== orig.summary)
        dirty.summary = form.summary.trim();
      const nextUrl = form.sourceUrl.trim() || null;
      if (nextUrl !== (orig.sourceUrl || null)) dirty.sourceUrl = nextUrl;
      if (form.dateDirty) {
        dirty.publishedAt = form.publishedAt.trim() || null;
      }
      if (form.sentiment !== orig.sentiment) dirty.sentiment = form.sentiment;
      if (form.status !== orig.status) dirty.status = form.status;
      if (form.humanLocked !== orig.humanLocked) {
        dirty.humanLocked = form.humanLocked;
      }
      if (Object.keys(dirty).length === 0) {
        setFormOpen(false);
        return;
      }
      payload = {
        ...dirty,
        expectedRevision: orig.revision,
      };
    }

    invalidateReadsForWrite();
    setSaving(true);
    setError(null);
    const writePromise = (async () => {
      try {
        const targetUrl = submittedId
          ? `${baseUrl}/${encodeURIComponent(submittedId)}`
          : baseUrl;
        const res = await apiFetchJson<{ item: ExternalCommsItemRecord }>(
          targetUrl,
          {
            method: submittedId ? "PATCH" : "POST",
            json: payload,
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        // P0.4: Only close editor if user did not make newer edits in the same session.
        if (
          editSessionRef.current === capturedSession &&
          draftRevRef.current === capturedDraftRev
        ) {
          setFormOpen(false);
        } else if (editSessionRef.current === capturedSession && res.item) {
          setForm((prev) => ({
            ...prev,
            id: res.item.id,
            initialItem: res.item,
          }));
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof ApiError && err.status === 409) {
          setError(
            `Revision conflict (409): ${err.message || "This entry was updated in another session. Reload to inspect the latest version."}`,
          );
        } else {
          setError(err instanceof Error ? err.message : "Failed to save entry");
        }
      } finally {
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    })();

    trackExternalWrite(scopeKey, writePromise);
    await writePromise;
    // P0.2: Always run replacement read after write settles (success or failure).
    if (mountedRef.current) {
      await loadItems();
    }
  }

  async function handleDelete(itemId: string) {
    if (!canWrite) return;
    invalidateReadsForWrite();
    setDeletingId(itemId);
    setError(null);
    const writePromise = (async () => {
      try {
        await apiFetchJson<{ deleted: boolean }>(
          `${baseUrl}/${encodeURIComponent(itemId)}`,
          {
            method: "DELETE",
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        // P0.4: Check live activeFormIdRef, never stale closure form.id.
        if (activeFormIdRef.current === itemId) {
          editSessionRef.current += 1;
          setFormOpen(false);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : "Failed to delete entry");
      } finally {
        if (mountedRef.current) {
          setDeletingId(null);
        }
      }
    })();
    trackExternalWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadItems();
    }
  }

  return (
    <div className="space-y-5">
      <div className="space-y-4 rounded-xl border border-border bg-card p-5 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Megaphone className="size-4 text-indigo-600" />
              <h3 className="text-sm font-semibold text-foreground">
                External Communications &amp; Mentions
              </h3>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                {items.length} logged
              </span>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Track press coverage, comparison-site placements, sponsorships,
              and partner announcements for {brand.name}.
            </p>
          </div>
          {canWrite && (
            <NotraButton
              type="button"
              variant="primary"
              size="sm"
              onClick={openNewForm}
            >
              <Plus className="size-3.5" />
              Add External Mention
            </NotraButton>
          )}
        </div>

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setCategoryFilter("all")}
              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                categoryFilter === "all"
                  ? "border-indigo-300 bg-indigo-50 text-indigo-900"
                  : "border-border bg-background text-muted-foreground hover:text-foreground"
              }`}
            >
              All channels
            </button>
            {EXTERNAL_COMMS_CATEGORIES.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategoryFilter(cat)}
                className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-colors ${
                  categoryFilter === cat
                    ? "border-indigo-300 bg-indigo-50 text-indigo-900"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {CATEGORY_LABELS[cat]}
              </button>
            ))}
          </div>

          <div className="ml-auto flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by sentiment"
              value={sentimentFilter}
              onChange={(e) =>
                setSentimentFilter(
                  e.target.value as "all" | ExternalCommsSentiment,
                )
              }
              className="rounded-lg border border-input bg-background px-2 py-1 text-[11px]"
            >
              <option value="all">All sentiments</option>
              {EXTERNAL_COMMS_SENTIMENTS.map((s) => (
                <option key={s} value={s}>
                  {s.charAt(0).toUpperCase() + s.slice(1)}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) =>
                setStatusFilter(e.target.value as "all" | LibraryItemStatus)
              }
              className="rounded-lg border border-input bg-background px-2 py-1 text-[11px]"
            >
              <option value="all">All statuses</option>
              {LIBRARY_ITEM_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {st.charAt(0).toUpperCase() + st.slice(1)}
                </option>
              ))}
            </select>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {error}
          </div>
        )}

        {canWrite && formOpen && (
          <form
            onSubmit={handleSave}
            className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/30 p-4"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-indigo-950">
                {form.id ? "Edit External Mention" : "New External Mention"}
              </span>
              <button
                type="button"
                aria-label="Close external comms form"
                onClick={() => {
                  editSessionRef.current += 1;
                  setFormOpen(false);
                }}
                className="cursor-pointer p-1 text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="space-y-1 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">
                  Headline / Title *
                </span>
                <input
                  required
                  value={form.title}
                  onChange={(e) =>
                    updateForm({ ...form, title: e.target.value })
                  }
                  placeholder={`e.g. ${brand.name} named best online bank by MoneyVox`}
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Channel / Type
                </span>
                <select
                  value={form.category}
                  onChange={(e) =>
                    updateForm({
                      ...form,
                      category: e.target.value as ExternalCommsCategory,
                    })
                  }
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                >
                  {EXTERNAL_COMMS_CATEGORIES.map((cat) => (
                    <option key={cat} value={cat}>
                      {CATEGORY_LABELS[cat]}
                    </option>
                  ))}
                </select>
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">
                    Sentiment
                  </span>
                  <select
                    value={form.sentiment}
                    onChange={(e) =>
                      updateForm({
                        ...form,
                        sentiment: e.target.value as ExternalCommsSentiment,
                      })
                    }
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  >
                    {EXTERNAL_COMMS_SENTIMENTS.map((s) => (
                      <option key={s} value={s}>
                        {s.charAt(0).toUpperCase() + s.slice(1)}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">
                    Status
                  </span>
                  <select
                    value={form.status}
                    onChange={(e) =>
                      updateForm({
                        ...form,
                        status: e.target.value as LibraryItemStatus,
                      })
                    }
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  >
                    {LIBRARY_ITEM_STATUSES.map((st) => (
                      <option key={st} value={st}>
                        {st.charAt(0).toUpperCase() + st.slice(1)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Source URL
                </span>
                <input
                  type="url"
                  value={form.sourceUrl}
                  onChange={(e) =>
                    updateForm({ ...form, sourceUrl: e.target.value })
                  }
                  placeholder="https://www.moneyvox.fr/..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Published Date
                </span>
                <input
                  type="date"
                  value={form.publishedAt}
                  onChange={(e) =>
                    updateForm({
                      ...form,
                      publishedAt: e.target.value,
                      dateDirty: true,
                    })
                  }
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">
                  Summary
                </span>
                <textarea
                  rows={3}
                  value={form.summary}
                  onChange={(e) =>
                    updateForm({ ...form, summary: e.target.value })
                  }
                  placeholder="Key takeaways, positioning claims, or editorial context..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs leading-relaxed"
                />
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={() =>
                  updateForm((prev) => ({
                    ...prev,
                    humanLocked: !prev.humanLocked,
                  }))
                }
                className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                  form.humanLocked
                    ? "border-amber-200 bg-amber-50 text-amber-800"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {form.humanLocked ? (
                  <Lock className="size-3" />
                ) : (
                  <Unlock className="size-3" />
                )}
                {form.humanLocked ? "Human Locked" : "Unlocked"}
              </button>

              <div className="flex items-center gap-2">
                <NotraButton
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    editSessionRef.current += 1;
                    setFormOpen(false);
                  }}
                >
                  Cancel
                </NotraButton>
                <NotraButton
                  type="submit"
                  size="sm"
                  variant="primary"
                  disabled={saving}
                >
                  {saving ? <NotraSpinner /> : <Check className="size-3" />}
                  {form.id ? "Save Changes" : "Create Entry"}
                </NotraButton>
              </div>
            </div>
          </form>
        )}

        {loading ? (
          <p className="text-xs text-muted-foreground">
            Loading external communications...
          </p>
        ) : items.length === 0 ? (
          <NotraEmpty
            icon={<Megaphone className="size-5 text-indigo-600" />}
            title="No external mentions logged yet"
            description={`Track how ${brand.name} appears across independent press, comparison sites, partnerships, and sponsored placements.`}
            actions={
              canWrite ? (
                <NotraButton
                  type="button"
                  size="sm"
                  variant="primary"
                  onClick={openNewForm}
                >
                  <Plus className="size-3.5" />
                  Add First Mention
                </NotraButton>
              ) : undefined
            }
          />
        ) : visibleItems.length === 0 ? (
          <div className="space-y-2 rounded-xl border border-dashed border-border bg-muted/20 p-5 text-center">
            <p className="text-xs text-muted-foreground">
              No external communications match the active filters.
            </p>
            <NotraButton
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                setCategoryFilter("all");
                setSentimentFilter("all");
                setStatusFilter("all");
              }}
            >
              Reset Filters
            </NotraButton>
          </div>
        ) : (
          <div className="space-y-2.5">
            {visibleItems.map((item) => (
              <article
                key={item.id}
                className="space-y-2 rounded-xl border border-border bg-background p-4"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h4 className="text-xs font-semibold text-foreground">
                        {item.title}
                      </h4>
                      <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-800">
                        {CATEGORY_LABELS[item.category]}
                      </span>
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${SENTIMENT_STYLES[item.sentiment]}`}
                      >
                        {item.sentiment}
                      </span>
                      <NotraStatusBadge
                        status={
                          item.status === "published"
                            ? "ok"
                            : item.status === "draft"
                              ? "partial"
                              : "unavailable"
                        }
                        label={item.status}
                      />
                      {item.humanLocked && (
                        <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800">
                          <Lock className="size-2.5" />
                          Locked
                        </span>
                      )}
                    </div>

                    {item.summary && (
                      <p className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground">
                        {item.summary}
                      </p>
                    )}
                  </div>

                  {canWrite && (
                    <div className="flex shrink-0 items-center gap-1">
                      <NotraButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Edit mention ${item.title}`}
                        onClick={() => openEditForm(item)}
                      >
                        <Pencil className="size-3" />
                      </NotraButton>
                      <NotraButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Delete mention ${item.title}`}
                        disabled={deletingId === item.id}
                        onClick={() => void handleDelete(item.id)}
                      >
                        <Trash2 className="size-3 text-rose-600" />
                      </NotraButton>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                  <div className="flex flex-wrap items-center gap-2">
                    {item.sourceUrl && (
                      <SafeExternalLink
                        href={item.sourceUrl}
                        className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline"
                      >
                        {formatUrlForDisplay(item.sourceUrl)}
                        <ExternalLink className="size-2.5" />
                      </SafeExternalLink>
                    )}
                    {item.publishedAt && (
                      <span>· {formatShortDate(item.publishedAt)}</span>
                    )}
                  </div>
                  <span className="text-[10px] capitalize">
                    Added by {item.createdBy}
                  </span>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function BrandExternalTab(props: BrandExternalTabProps) {
  // P0.5 & P1-Sec.2: Subscribe to reactive AuthContext when workspaceId is omitted.
  let auth: AuthContextValue | null = null;
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: useAuth calls useContext unconditionally before throwing outside AuthProvider
    auth = useAuth();
  } catch {
    auth = null;
  }
  const effectiveWorkspaceId =
    props.workspaceId !== undefined
      ? props.workspaceId
      : auth
        ? auth.activeWorkspaceId
        : getActiveWorkspaceId();
  const sessionGen =
    props.workspaceId === undefined && auth ? auth.sessionGeneration : 0;
  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${sessionGen}::${props.projectId}::${props.brand.id}`;

  return (
    <BrandExternalTabInner
      key={scopeKey}
      {...props}
      effectiveWorkspaceId={effectiveWorkspaceId}
    />
  );
}

export default BrandExternalTab;
