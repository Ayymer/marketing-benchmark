import {
  formatUrlForDisplay,
  SEARCH_ENGINES,
  type SearchEngineType,
  type SearchSnippetRecord,
} from "@perca/core/shared";
import {
  Check,
  ExternalLink,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import * as React from "react";
import { apiFetchJson } from "../../../lib/api-client";
import { NotraButton, NotraSpinner } from "../../notra/primitives";
import { SafeExternalLink } from "./shared";

interface SnippetFormState {
  engine: SearchEngineType;
  query: string;
  locale: string;
  capturedDate: string;
  publisher: string;
  url: string;
  snippet: string;
}

function defaultFormState(brandName: string): SnippetFormState {
  return {
    engine: "Google",
    query: `${brandName} avis compte bancaire`,
    locale: "fr-FR",
    capturedDate: new Date().toISOString().slice(0, 10),
    publisher: "",
    url: "",
    snippet: "",
  };
}

export interface LinkedSearchSnippetsCardProps {
  projectId: string;
  brandId: string;
  brandName: string;
  workspaceId?: string | null;
  canWrite?: boolean;
  metaDescriptionFallback: string | null;
  monitoredUrl: string;
  snippets: SearchSnippetRecord[];
  loading: boolean;
  onChanged: () => Promise<void>;
  onRegisterWrite?: (promise: Promise<unknown>) => void;
}

export function LinkedSearchSnippetsCard({
  projectId,
  brandId,
  brandName,
  workspaceId,
  canWrite = false,
  metaDescriptionFallback,
  monitoredUrl,
  snippets,
  loading,
  onChanged,
  onRegisterWrite,
}: LinkedSearchSnippetsCardProps) {
  const scopeKey = `${workspaceId === undefined ? "__active__" : (workspaceId ?? "__null__")}::${projectId}::${brandId}`;

  const [showForm, setShowForm] = React.useState(false);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [form, setForm] = React.useState<SnippetFormState>(() =>
    defaultFormState(brandName),
  );
  const [saving, setSaving] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const scopeLifetimeRef = React.useRef(0);
  const editSessionRef = React.useRef(0);
  const draftRevRef = React.useRef(0);

  // Reset form and invalidate any in-flight mutation when scope changes or unmounts.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scope reset
  React.useEffect(() => {
    scopeLifetimeRef.current += 1;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setShowForm(false);
    setEditingId(null);
    setForm(defaultFormState(brandName));
    setSaving(false);
    setDeletingId(null);
    setError(null);

    return () => {
      scopeLifetimeRef.current += 1;
    };
  }, [scopeKey, brandName]);

  const baseUrl = `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/branding/search-snippets`;

  function updateForm(updater: (prev: SnippetFormState) => SnippetFormState) {
    draftRevRef.current += 1;
    setForm(updater);
  }

  function openAdd() {
    if (!canWrite) return;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setEditingId(null);
    setForm(defaultFormState(brandName));
    setError(null);
    setShowForm(true);
  }

  function openEdit(item: SearchSnippetRecord) {
    if (!canWrite) return;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setEditingId(item.id);
    setForm({
      engine: item.engine,
      query: item.query,
      locale: item.locale,
      capturedDate: item.capturedDate,
      publisher: item.publisher,
      url: item.url,
      snippet: item.snippet,
    });
    setError(null);
    setShowForm(true);
  }

  function closeForm() {
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setShowForm(false);
    setEditingId(null);
    setError(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;

    const capturedLifetime = scopeLifetimeRef.current;
    const capturedSession = editSessionRef.current;
    const capturedDraftRev = draftRevRef.current;
    const capturedWorkspaceId = workspaceId;
    const targetUrl = editingId
      ? `${baseUrl}/${encodeURIComponent(editingId)}`
      : baseUrl;

    setSaving(true);
    setError(null);
    try {
      const writePromise = apiFetchJson<{ snippet: SearchSnippetRecord }>(
        targetUrl,
        {
          method: editingId ? "PATCH" : "POST",
          json: form,
          workspaceId: capturedWorkspaceId,
        },
      );
      onRegisterWrite?.(writePromise);
      const res = await writePromise;
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      if (
        editSessionRef.current === capturedSession &&
        draftRevRef.current === capturedDraftRev
      ) {
        closeForm();
      } else if (
        editSessionRef.current === capturedSession &&
        !editingId &&
        res.snippet?.id
      ) {
        setEditingId(res.snippet.id);
      }
      await onChanged();
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      if (scopeLifetimeRef.current === capturedLifetime) {
        setSaving(false);
      }
    }
  }

  async function handleDelete(snippetId: string) {
    if (!canWrite) return;
    const capturedLifetime = scopeLifetimeRef.current;
    const capturedWorkspaceId = workspaceId;

    setDeletingId(snippetId);
    setError(null);
    try {
      const writePromise = apiFetchJson<{ deleted: boolean }>(
        `${baseUrl}/${encodeURIComponent(snippetId)}`,
        {
          method: "DELETE",
          workspaceId: capturedWorkspaceId,
        },
      );
      onRegisterWrite?.(writePromise);
      await writePromise;
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      await onChanged();
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      setError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      if (scopeLifetimeRef.current === capturedLifetime) {
        setDeletingId(null);
      }
    }
  }

  return (
    <div className="space-y-4 rounded-xl border border-border bg-card p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Search className="size-4 text-indigo-600" />
            <h3 className="text-sm font-semibold text-foreground">
              Linked Search Snippets
            </h3>
            <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
              {snippets.length} saved
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            Manually curated SERP citations showing how {brandName} appears in
            search results across engines and locales (no paid search API
            calls).
          </p>
        </div>

        {canWrite && (
          <NotraButton
            type="button"
            size="sm"
            variant={showForm ? "secondary" : "primary"}
            onClick={() => (showForm ? closeForm() : openAdd())}
          >
            {showForm ? (
              <X className="size-3.5" />
            ) : (
              <Plus className="size-3.5" />
            )}
            {showForm ? "Close" : "Add Snippet"}
          </NotraButton>
        )}
      </div>

      {metaDescriptionFallback && (
        <div className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3.5 py-2.5 text-xs">
          <div className="min-w-0 flex-1 space-y-0.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Captured Site Meta Description
            </span>
            <p className="leading-relaxed text-foreground">
              {metaDescriptionFallback}
            </p>
          </div>
          <SafeExternalLink
            href={monitoredUrl}
            className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline"
          >
            {formatUrlForDisplay(monitoredUrl)}
            <ExternalLink className="size-3" />
          </SafeExternalLink>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {error}
        </div>
      )}

      {canWrite && showForm && (
        <form
          onSubmit={handleSubmit}
          className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/25 p-4"
        >
          <div className="text-xs font-semibold text-foreground">
            {editingId ? "Edit Search Snippet" : "Add Linked Search Snippet"}
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Engine
              </span>
              <select
                value={form.engine}
                onChange={(e) =>
                  updateForm((f) => ({
                    ...f,
                    engine: e.target.value as SearchEngineType,
                  }))
                }
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              >
                {SEARCH_ENGINES.map((eng) => (
                  <option key={eng} value={eng}>
                    {eng}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Locale
              </span>
              <input
                value={form.locale}
                onChange={(e) =>
                  updateForm((f) => ({ ...f, locale: e.target.value }))
                }
                placeholder="fr-FR"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Captured Date
              </span>
              <input
                type="date"
                value={form.capturedDate.slice(0, 10)}
                onChange={(e) =>
                  updateForm((f) => ({ ...f, capturedDate: e.target.value }))
                }
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Search Query *
              </span>
              <input
                required
                value={form.query}
                onChange={(e) =>
                  updateForm((f) => ({ ...f, query: e.target.value }))
                }
                placeholder={`e.g. ${brandName} carte gratuite`}
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Publisher / Result Source
              </span>
              <input
                value={form.publisher}
                onChange={(e) =>
                  updateForm((f) => ({ ...f, publisher: e.target.value }))
                }
                placeholder="e.g. BoursoBank, MoneyVox, Trustpilot"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>
          </div>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-foreground">
              Result URL (http:// or https://) *
            </span>
            <input
              required
              type="url"
              value={form.url}
              onChange={(e) =>
                updateForm((f) => ({ ...f, url: e.target.value }))
              }
              placeholder="https://www.boursobank.com/banque/compte-bancaire"
              className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
            />
          </label>

          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-foreground">
              Observed Search Snippet *
            </span>
            <textarea
              required
              rows={3}
              value={form.snippet}
              onChange={(e) =>
                updateForm((f) => ({ ...f, snippet: e.target.value }))
              }
              placeholder="Paste the exact search result snippet or title+description observed..."
              className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs leading-relaxed"
            />
          </label>

          <div className="flex justify-end gap-2">
            <NotraButton
              type="button"
              size="sm"
              variant="ghost"
              onClick={closeForm}
            >
              Cancel
            </NotraButton>
            <NotraButton
              type="submit"
              size="sm"
              variant="primary"
              disabled={saving}
            >
              {saving ? <NotraSpinner /> : <Check className="size-3.5" />}
              {editingId ? "Update Snippet" : "Save Snippet"}
            </NotraButton>
          </div>
        </form>
      )}

      {loading ? (
        <p className="text-xs text-muted-foreground">
          Loading search snippets...
        </p>
      ) : snippets.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No search snippets logged yet. Add a Google, Kagi, or Bing result to
          document how {brandName} frames its brand in organic search.
        </p>
      ) : (
        <div className="space-y-2.5">
          {snippets.map((item) => (
            <div
              key={item.id}
              className="space-y-2 rounded-xl border border-border bg-background p-3.5"
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold text-indigo-800">
                    {item.engine}
                  </span>
                  <span className="font-medium text-foreground">
                    &ldquo;{item.query}&rdquo;
                  </span>
                  <span className="text-muted-foreground">· {item.locale}</span>
                  <span className="text-muted-foreground">
                    · {item.capturedDate}
                  </span>
                  {item.publisher && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      {item.publisher}
                    </span>
                  )}
                </div>

                {canWrite && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => openEdit(item)}
                      aria-label={`Edit snippet ${item.query}`}
                      title="Edit snippet"
                      className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Pencil className="size-3" />
                    </button>
                    <button
                      type="button"
                      disabled={deletingId === item.id}
                      onClick={() => void handleDelete(item.id)}
                      aria-label={`Delete snippet ${item.query}`}
                      title="Delete snippet"
                      className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  </div>
                )}
              </div>

              <p className="text-xs leading-relaxed text-foreground">
                {item.snippet}
              </p>

              <div className="pt-0.5">
                <SafeExternalLink
                  href={item.url}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline"
                >
                  {formatUrlForDisplay(item.url)}
                  <ExternalLink className="size-3" />
                </SafeExternalLink>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
