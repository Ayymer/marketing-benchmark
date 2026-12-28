"use client";

import * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { Plus, X } from "lucide-react";
import { NotraButton } from "@/components/notra/primitives";
import type { FolderSummary } from "@/lib/projects/service";

export function NewProjectDialog({
  open,
  onOpenChange,
  folders = [],
  defaultFolderId = null,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  folders?: FolderSummary[];
  defaultFolderId?: string | null;
  onCreated: (projectId: string) => Promise<void>;
}) {
  const [name, setName] = React.useState("");
  const [country, setCountry] = React.useState("FR");
  const [folderId, setFolderId] = React.useState<string>(defaultFolderId || "");
  const [domainsText, setDomainsText] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setFolderId(defaultFolderId || "");
      setError(null);
    }
  }, [open, defaultFolderId]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      const domains = domainsText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (domains.length < 1 || domains.length > 6) {
        throw new Error("Enter between 1 and 6 competitor domains.");
      }

      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || `Benchmark (${domains.join(", ")})`,
          country: country.trim().toUpperCase() || "FR",
          folderId: folderId || null,
          brands: domains.map((domain) => ({ domain })),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to create project");

      setName("");
      setDomainsText("");
      onOpenChange(false);
      await onCreated(json.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create project");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-card p-5 shadow-2xl space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <Dialog.Title className="text-sm font-semibold text-foreground">
                New Benchmark Project
              </Dialog.Title>
              <Dialog.Description className="text-xs text-muted-foreground mt-0.5">
                Compare any 1–6 competitor brands in any market.
              </Dialog.Description>
            </div>
            <Dialog.Close className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted cursor-pointer">
              <X className="size-4" />
            </Dialog.Close>
          </div>

          <form onSubmit={handleSubmit} className="space-y-3">
            <label className="block space-y-1">
              <span className="text-xs font-medium text-foreground">Project Name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Payment Platforms EU"
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-xs font-medium text-foreground">Market</span>
                <select
                  value={country}
                  onChange={(e) => setCountry(e.target.value)}
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
                >
                  <option value="FR">France (FR)</option>
                  <option value="US">United States (US)</option>
                  <option value="GB">United Kingdom (GB)</option>
                  <option value="DE">Germany (DE)</option>
                  <option value="ES">Spain (ES)</option>
                </select>
              </label>

              <label className="block space-y-1">
                <span className="text-xs font-medium text-foreground">Folder</span>
                <select
                  value={folderId}
                  onChange={(e) => setFolderId(e.target.value)}
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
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

            <label className="block space-y-1">
              <span className="text-xs font-medium text-foreground">
                Competitor Websites (1–6, one per line)
              </span>
              <textarea
                rows={4}
                required
                value={domainsText}
                onChange={(e) => setDomainsText(e.target.value)}
                placeholder={"stripe.com\nadyen.com\nmollie.com"}
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>

            {error && <p className="text-xs font-medium text-rose-700">{error}</p>}

            <div className="flex items-center justify-end gap-2 pt-1">
              <NotraButton
                type="button"
                variant="secondary"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </NotraButton>
              <NotraButton type="submit" variant="primary" disabled={submitting}>
                <Plus className="size-3.5" />
                {submitting ? "Creating..." : "Create Project"}
              </NotraButton>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
