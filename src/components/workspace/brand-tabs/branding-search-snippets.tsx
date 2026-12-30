"use client";

import * as React from "react";
import {
  Check,
  ExternalLink,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { NotraButton, NotraSpinner } from "@/components/notra/primitives";
import {
  SEARCH_ENGINES,
  type SearchEngineType,
} from "@/lib/workspace/branding-signals";
import type { SearchSnippetRecord } from "@/lib/workspace/branding-evidence-service";
import { formatUrlForDisplay } from "@/lib/ui/labels";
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

export function LinkedSearchSnippetsCard({
  projectId,
  brandId,
  brandName,
  metaDescriptionFallback,
  monitoredUrl,
  snippets,
  loading,
  onChanged,
}: {
  projectId: string;
  brandId: string;
  brandName: string;
  metaDescriptionFallback: string | null;
  monitoredUrl: string;
  snippets: SearchSnippetRecord[];
  loading: boolean;
  onChanged: () => Promise<void>;
}) {
  const [showForm, setShowForm] = React.useState(false);
  const [editingId, setEditingId] = React.useState<string | null>(null);
  const [form, setForm] = React.useState<SnippetFormState>(() =>
    defaultFormState(brandName)
  );
  const [saving, setSaving] = React.useState(false);
  const [deletingId, setDeletingId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const baseUrl = `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/branding/search-snippets`;

  function openAdd() {
    setEditingId(null);
    setForm(defaultFormState(brandName));
    setError(null);
    setShowForm(true);
  }

  function openEdit(item: SearchSnippetRecord) {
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
    setShowForm(false);
    setEditingId(null);
    setError(null);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const targetUrl = editingId
        ? `${baseUrl}/${encodeURIComponent(editingId)}`
        : baseUrl;
      const res = await fetch(targetUrl, {
        method: editingId ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(form),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Could not save search snippet");
      }
      closeForm();
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(snippetId: string) {
    setDeletingId(snippetId);
    setError(null);
    try {
      const res = await fetch(`${baseUrl}/${encodeURIComponent(snippetId)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const json = await res.json().catch(() => ({}));
        throw new Error(json.error || "Could not delete snippet");
      }
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Delete failed");
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="rounded-xl border border-border bg-card p-5 space-y-4">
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
            Manually curated SERP citations showing how {brandName} appears in search results across engines and locales (no paid search API calls).
          </p>
        </div>

        <NotraButton
          type="button"
          size="sm"
          variant={showForm ? "secondary" : "primary"}
          onClick={() => (showForm ? closeForm() : openAdd())}
        >
          {showForm ? <X className="size-3.5" /> : <Plus className="size-3.5" />}
          {showForm ? "Close" : "Add Snippet"}
        </NotraButton>
      </div>

      {metaDescriptionFallback && (
        <div className="rounded-lg border border-border/70 bg-muted/20 px-3.5 py-2.5 flex flex-wrap items-start justify-between gap-2 text-xs">
          <div className="space-y-0.5 min-w-0 flex-1">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              Captured Site Meta Description
            </span>
            <p className="text-foreground leading-relaxed">
              {metaDescriptionFallback}
            </p>
          </div>
          <SafeExternalLink
            href={monitoredUrl}
            className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline shrink-0"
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

      {showForm && (
        <form
          onSubmit={handleSubmit}
          className="rounded-xl border border-indigo-200 bg-indigo-50/25 p-4 space-y-3"
        >
          <div className="text-xs font-semibold text-foreground">
            {editingId ? "Edit Search Snippet" : "Add Linked Search Snippet"}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-foreground">
                Engine
              </label>
              <select
                value={form.engine}
                onChange={(e) =>
                  setForm((f) => ({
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
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-foreground">
                Locale
              </label>
              <input
                value={form.locale}
                onChange={(e) =>
                  setForm((f) => ({ ...f, locale: e.target.value }))
                }
                placeholder="fr-FR"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-foreground">
                Captured Date
              </label>
              <input
                type="date"
                value={form.capturedDate.slice(0, 10)}
                onChange={(e) =>
                  setForm((f) => ({ ...f, capturedDate: e.target.value }))
                }
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-foreground">
                Search Query *
              </label>
              <input
                required
                value={form.query}
                onChange={(e) =>
                  setForm((f) => ({ ...f, query: e.target.value }))
                }
                placeholder={`e.g. ${brandName} carte gratuite`}
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </div>
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-foreground">
                Publisher / Result Source
              </label>
              <input
                value={form.publisher}
                onChange={(e) =>
                  setForm((f) => ({ ...f, publisher: e.target.value }))
                }
                placeholder="e.g. BoursoBank, MoneyVox, Trustpilot"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-medium text-foreground">
              Result URL (http:// or https://) *
            </label>
            <input
              required
              type="url"
              value={form.url}
              onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
              placeholder="https://www.boursobank.com/banque/compte-bancaire"
              className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-medium text-foreground">
              Observed Search Snippet *
            </label>
            <textarea
              required
              rows={3}
              value={form.snippet}
              onChange={(e) =>
                setForm((f) => ({ ...f, snippet: e.target.value }))
              }
              placeholder="Paste the exact search result snippet or title+description observed..."
              className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs leading-relaxed"
            />
          </div>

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
        <p className="text-xs text-muted-foreground">Loading search snippets...</p>
      ) : snippets.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          No search snippets logged yet. Add a Google, Kagi, or Bing result to document how {brandName} frames its brand in organic search.
        </p>
      ) : (
        <div className="space-y-2.5">
          {snippets.map((item) => (
            <div
              key={item.id}
              className="rounded-xl border border-border bg-background p-3.5 space-y-2"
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

                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => openEdit(item)}
                    title="Edit snippet"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
                  >
                    <Pencil className="size-3" />
                  </button>
                  <button
                    type="button"
                    disabled={deletingId === item.id}
                    onClick={() => void handleDelete(item.id)}
                    title="Delete snippet"
                    className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-rose-50 hover:text-rose-700 cursor-pointer"
                  >
                    <Trash2 className="size-3" />
                  </button>
                </div>
              </div>

              <p className="text-xs text-foreground leading-relaxed">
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
