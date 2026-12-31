import { Dialog } from "@base-ui/react/dialog";
import type { FolderSummary, PresetDefinition } from "@perca/core/shared";
import { Plus, ShieldAlert, Sparkles, X } from "lucide-react";
import * as React from "react";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../lib/api-client";
import { NotraButton, NotraSpinner } from "../notra/primitives";

const DEFAULT_PRESET_ID = "fr-retail-banking-demo";

const DEFAULT_PRESETS: PresetDefinition[] = [
  {
    id: DEFAULT_PRESET_ID,
    label: "French Retail & Online Banking (Demo Preset)",
    description:
      "Pre-configured 5-brand French retail banking benchmark (BoursoBank, Fortuneo, Hello bank!, Revolut, AXA Banque).",
    country: "FR",
    brands: [],
  },
];

function resolveConcreteWorkspaceId(
  workspaceId: string | null | undefined,
): string | null {
  if (workspaceId !== undefined) {
    const trimmed = workspaceId?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }
  return getActiveWorkspaceId()?.trim() || null;
}

export interface NewProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId?: string | null;
  /** Default-deny: must be explicitly `true` (owner/editor) to create projects. */
  canWrite?: boolean;
  folders?: FolderSummary[];
  presets?: PresetDefinition[];
  defaultFolderId?: string | null;
  /** Optional callback invoked synchronously when project creation is submitted (before POST). */
  onSubmitting?: () => void;
  onCreated: (projectId: string) => Promise<void> | void;
  /** Optional fetch override for tests. */
  fetch?: typeof globalThis.fetch;
}

type CreationMode = "custom" | "preset";

export function NewProjectDialog({
  open,
  onOpenChange,
  workspaceId,
  canWrite = false,
  folders = [],
  presets,
  defaultFolderId = null,
  onSubmitting,
  onCreated,
  fetch: customFetch,
}: NewProjectDialogProps) {
  const availablePresets =
    presets && presets.length > 0 ? presets : DEFAULT_PRESETS;
  const defaultPresetId = availablePresets[0]?.id ?? DEFAULT_PRESET_ID;

  // Bind drafts and submissions to one concrete workspace ID (never a constant "__active__" key).
  const resolvedWorkspaceId = resolveConcreteWorkspaceId(workspaceId);
  const scopeKey = resolvedWorkspaceId ?? "__unbound__";

  const [mode, setMode] = React.useState<CreationMode>("custom");
  const [selectedPresetId, setSelectedPresetId] =
    React.useState<string>(defaultPresetId);
  const [name, setName] = React.useState("");
  const [country, setCountry] = React.useState("FR");
  const [folderId, setFolderId] = React.useState<string>(defaultFolderId || "");
  const [domainsText, setDomainsText] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const boundWorkspaceIdRef = React.useRef<string | null>(resolvedWorkspaceId);
  const lastScopeKeyRef = React.useRef<string>(scopeKey);
  const lastOpenRef = React.useRef<boolean>(open);
  const requestGenRef = React.useRef(0);
  const isMountedRef = React.useRef(true);
  const inFlightRef = React.useRef(false);
  const abortControllerRef = React.useRef<AbortController | null>(null);

  const resetDraft = React.useCallback(
    (nextFolderId: string | null, nextWorkspaceId: string | null) => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestGenRef.current += 1;
      inFlightRef.current = false;
      boundWorkspaceIdRef.current = nextWorkspaceId;
      lastScopeKeyRef.current = nextWorkspaceId ?? "__unbound__";

      setMode("custom");
      setSelectedPresetId(defaultPresetId);
      setName("");
      setCountry("FR");
      setFolderId(nextFolderId || "");
      setDomainsText("");
      setSubmitting(false);
      setError(null);
    },
    [defaultPresetId],
  );

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestGenRef.current += 1;
    };
  }, []);

  // Reset draft & abort in-flight submission whenever dialog closes or opens fresh.
  React.useEffect(() => {
    const openChanged = lastOpenRef.current !== open;
    const scopeChanged = lastScopeKeyRef.current !== scopeKey;
    if (!openChanged && !scopeChanged) {
      return;
    }
    lastOpenRef.current = open;
    lastScopeKeyRef.current = scopeKey;

    if (!open || scopeChanged) {
      resetDraft(defaultFolderId, resolvedWorkspaceId);
      return;
    }
    boundWorkspaceIdRef.current = resolvedWorkspaceId;
    setFolderId(defaultFolderId || "");
    setError(null);
  }, [open, scopeKey, defaultFolderId, resolvedWorkspaceId, resetDraft]);

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      resetDraft(defaultFolderId, resolvedWorkspaceId);
    }
    onOpenChange(nextOpen);
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canWrite || inFlightRef.current) return;

    // P0.2: Verify concrete workspace binding at submission time (prevent A->B cross-tenant submit
    // when workspaceId prop was omitted and global active workspace changed out-of-band).
    const currentWorkspaceId = resolveConcreteWorkspaceId(workspaceId);
    if (!currentWorkspaceId) {
      setError("Select an active workspace before creating a project.");
      return;
    }
    if (
      boundWorkspaceIdRef.current !== null &&
      currentWorkspaceId !== boundWorkspaceIdRef.current
    ) {
      resetDraft(defaultFolderId, currentWorkspaceId);
      setError(
        "Active workspace changed while editing. Draft was reset — please review and submit again.",
      );
      return;
    }

    const capturedGen = requestGenRef.current + 1;
    requestGenRef.current = capturedGen;
    const targetWorkspaceId = currentWorkspaceId;

    const controller = new AbortController();
    abortControllerRef.current?.abort();
    abortControllerRef.current = controller;
    inFlightRef.current = true;
    setSubmitting(true);
    setError(null);
    onSubmitting?.();

    try {
      let payload: Record<string, unknown>;

      if (mode === "preset") {
        const chosenPreset =
          availablePresets.find((p) => p.id === selectedPresetId) ??
          availablePresets[0];
        const presetId = chosenPreset?.id ?? DEFAULT_PRESET_ID;
        payload = {
          presetId,
          ...(name.trim() ? { name: name.trim() } : {}),
          country:
            country.trim().toUpperCase() || chosenPreset?.country || "FR",
          folderId: folderId || null,
        };
      } else {
        const domains = domainsText
          .split(/[\n,]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (domains.length < 1 || domains.length > 6) {
          throw new Error("Enter between 1 and 6 competitor domains.");
        }
        payload = {
          name: name.trim() || `Benchmark (${domains.join(", ")})`,
          country: country.trim().toUpperCase() || "FR",
          folderId: folderId || null,
          brands: domains.map((domain) => ({ domain })),
        };
      }

      const created = await apiFetchJson<{ id: string }>("/api/projects", {
        method: "POST",
        workspaceId: targetWorkspaceId,
        json: payload,
        signal: controller.signal,
        fetch: customFetch,
      });

      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }

      resetDraft(defaultFolderId, targetWorkspaceId);
      onOpenChange(false);
      await onCreated(created.id);
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }
      setError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to create project",
      );
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (isMountedRef.current && requestGenRef.current === capturedGen) {
        inFlightRef.current = false;
        setSubmitting(false);
      }
    }
  }

  const workspaceReady = resolvedWorkspaceId !== null;

  return (
    <Dialog.Root open={open} onOpenChange={handleDialogOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 w-full max-w-md -translate-x-1/2 -translate-y-1/2 space-y-4 rounded-2xl border border-border bg-card p-5 shadow-2xl">
          <div className="flex items-start justify-between gap-2">
            <div>
              <Dialog.Title className="text-sm font-semibold text-foreground">
                New Benchmark Project
              </Dialog.Title>
              <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">
                Start from a preset or compare any 1–6 competitor brands in any
                market.
              </Dialog.Description>
            </div>
            <Dialog.Close
              type="button"
              aria-label="Close new project dialog"
              className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted"
            >
              <X className="size-4" />
            </Dialog.Close>
          </div>

          {!canWrite ? (
            <div
              data-testid="new-project-readonly-notice"
              className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700" />
                <div>
                  <p className="font-semibold">Write access required</p>
                  <p className="mt-0.5 text-amber-900/90">
                    Only workspace owners and editors can create new benchmark
                    projects.
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => handleDialogOpenChange(false)}
                >
                  Close
                </NotraButton>
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
              {!workspaceReady && (
                <div
                  role="alert"
                  data-testid="new-project-no-workspace-notice"
                  className="rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2 text-xs text-amber-950"
                >
                  Select an active workspace before creating a project.
                </div>
              )}

              {/* Mode selector: Custom Domains vs Preset */}
              <div
                role="tablist"
                aria-label="Project creation mode"
                className="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/40 p-1"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "custom"}
                  disabled={submitting}
                  onClick={() => {
                    setMode("custom");
                    setError(null);
                  }}
                  className={`cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    mode === "custom"
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  Custom Domains (1–6)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "preset"}
                  disabled={submitting}
                  onClick={() => {
                    setMode("preset");
                    setError(null);
                  }}
                  className={`inline-flex cursor-pointer items-center justify-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    mode === "preset"
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground"
                  }`}
                >
                  <Sparkles className="size-3 text-amber-600" />
                  Starter Preset
                </button>
              </div>

              {mode === "preset" && (
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Preset Benchmark
                  </span>
                  <select
                    value={selectedPresetId}
                    onChange={(e) => setSelectedPresetId(e.target.value)}
                    disabled={submitting}
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
                  >
                    {availablePresets.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.label} ({preset.country})
                      </option>
                    ))}
                  </select>
                  {availablePresets.find((p) => p.id === selectedPresetId)
                    ?.description && (
                    <span className="block text-[11px] text-muted-foreground">
                      {
                        availablePresets.find((p) => p.id === selectedPresetId)
                          ?.description
                      }
                    </span>
                  )}
                </label>
              )}

              <label className="block space-y-1">
                <span className="text-xs font-medium text-foreground">
                  Project Name{" "}
                  {mode === "preset" && (
                    <span className="font-normal text-muted-foreground">
                      (optional override)
                    </span>
                  )}
                </span>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  disabled={submitting || !workspaceReady}
                  placeholder={
                    mode === "preset"
                      ? "Defaults to preset title"
                      : "e.g. Payment Platforms EU"
                  }
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                />
              </label>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Market
                  </span>
                  <select
                    value={country}
                    onChange={(e) => setCountry(e.target.value)}
                    disabled={submitting || !workspaceReady}
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                  >
                    <option value="FR">France (FR)</option>
                    <option value="US">United States (US)</option>
                    <option value="GB">United Kingdom (GB)</option>
                    <option value="DE">Germany (DE)</option>
                    <option value="ES">Spain (ES)</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Folder
                  </span>
                  <select
                    value={folderId}
                    onChange={(e) => setFolderId(e.target.value)}
                    disabled={submitting || !workspaceReady}
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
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

              {mode === "custom" && (
                <label className="block space-y-1">
                  <span className="text-xs font-medium text-foreground">
                    Competitor Websites (1–6, one per line)
                  </span>
                  <textarea
                    rows={4}
                    required
                    disabled={submitting || !workspaceReady}
                    value={domainsText}
                    onChange={(e) => setDomainsText(e.target.value)}
                    placeholder={"stripe.com\nadyen.com\nmollie.com"}
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                  />
                </label>
              )}

              {error && (
                <p role="alert" className="text-xs font-medium text-rose-700">
                  {error}
                </p>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <NotraButton
                  type="button"
                  variant="secondary"
                  disabled={submitting}
                  onClick={() => handleDialogOpenChange(false)}
                >
                  Cancel
                </NotraButton>
                <NotraButton
                  type="submit"
                  variant="primary"
                  disabled={submitting || !workspaceReady}
                >
                  {submitting ? (
                    <NotraSpinner />
                  ) : (
                    <Plus className="size-3.5" />
                  )}
                  {submitting
                    ? "Creating..."
                    : mode === "preset"
                      ? "Create from Preset"
                      : "Create Project"}
                </NotraButton>
              </div>
            </form>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
