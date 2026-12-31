import {
  type BrandEvidenceBundle,
  type BrandingDraftRecord,
  type BrandProfileField,
  type BrandProfileRecord,
  formatRelativeTime,
  formatShortDate,
} from "@perca/core/shared";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Download,
  ExternalLink,
  FileUp,
  Image as ImageIcon,
  Lock,
  ShieldAlert,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import * as React from "react";
import {
  ApiError,
  apiFetchJson,
  createBrowserApiFetch,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import { NotraButton, NotraSpinner } from "../../notra/primitives";
import { SafeExternalLink } from "./shared";

const FIELD_LABELS: Record<BrandProfileField, string> = {
  valueProposition: "Brand Promise",
  toneOfVoice: "Tone of Voice",
  targetAudience: "Likely Target Audience",
  visualGuidelines: "Visual Direction",
  editorialNotes: "Editorial Notes",
};

export interface BrandingEvidenceControlsProps {
  projectId: string;
  brandId: string;
  brandDomain: string;
  workspaceId?: string | null;
  canWrite?: boolean;
  pendingCount: number;
  importOpen: boolean;
  onToggleImport: () => void;
}

export function BrandingEvidenceControls({
  projectId,
  brandId,
  brandDomain,
  workspaceId,
  canWrite = false,
  pendingCount,
  importOpen,
  onToggleImport,
}: BrandingEvidenceControlsProps) {
  const effectiveWorkspaceId =
    workspaceId !== undefined ? workspaceId : getActiveWorkspaceId();
  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${projectId}::${brandId}`;

  const [exporting, setExporting] = React.useState(false);
  const [downloading, setDownloading] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [exportError, setExportError] = React.useState<string | null>(null);
  const scopeLifetimeRef = React.useRef(0);
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scope reset
  React.useEffect(() => {
    scopeLifetimeRef.current += 1;
    setExporting(false);
    setDownloading(false);
    setCopied(false);
    setExportError(null);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    return () => {
      scopeLifetimeRef.current += 1;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [scopeKey]);

  const evidenceUrl = `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/branding/evidence`;

  async function triggerDownloadEvidence(
    capturedLifetime: number,
    capturedWorkspaceId: string | null,
  ) {
    setDownloading(true);
    setExportError(null);
    let tempUrl: string | null = null;
    try {
      const wrappedFetch = createBrowserApiFetch(
        getActiveWorkspaceId,
        undefined,
        {
          hasWorkspaceOverride: true,
          workspaceOverride: capturedWorkspaceId,
        },
      );
      const res = await wrappedFetch(`${evidenceUrl}?download=1`, {
        method: "GET",
        cache: "no-store",
        redirect: "error",
      });
      if (!res.ok) {
        throw new Error(`Could not download evidence (HTTP ${res.status})`);
      }
      const blob = await res.blob();
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      tempUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = tempUrl;
      anchor.download = `${brandDomain.replace(/[^a-z0-9.-]/gi, "_")}-branding-evidence.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      setExportError(err instanceof Error ? err.message : "Download failed");
    } finally {
      if (tempUrl) {
        URL.revokeObjectURL(tempUrl);
      }
      if (scopeLifetimeRef.current === capturedLifetime) {
        setDownloading(false);
      }
    }
  }

  async function handleCopyEvidence() {
    const capturedLifetime = scopeLifetimeRef.current;
    const capturedWorkspaceId = effectiveWorkspaceId;

    setExporting(true);
    setExportError(null);
    setCopied(false);
    try {
      const json = await apiFetchJson<BrandEvidenceBundle>(evidenceUrl, {
        method: "GET",
        cache: "no-store",
        workspaceId: capturedWorkspaceId,
      });
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      const text = JSON.stringify(json, null, 2);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        if (scopeLifetimeRef.current !== capturedLifetime) return;
        setCopied(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          if (scopeLifetimeRef.current === capturedLifetime) {
            setCopied(false);
          }
        }, 3000);
      } else {
        await triggerDownloadEvidence(capturedLifetime, capturedWorkspaceId);
      }
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      setExportError(err instanceof Error ? err.message : "Export failed");
    } finally {
      if (scopeLifetimeRef.current === capturedLifetime) {
        setExporting(false);
      }
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <NotraButton
        type="button"
        variant="secondary"
        size="sm"
        disabled={exporting}
        onClick={() => void handleCopyEvidence()}
        title="Copy brand-scoped JSON evidence bundle for an external analyst or AI agent"
      >
        {exporting ? (
          <NotraSpinner />
        ) : copied ? (
          <ClipboardCheck className="size-3.5 text-emerald-600" />
        ) : (
          <Copy className="size-3.5" />
        )}
        {copied ? "Evidence Copied" : "Export Evidence"}
      </NotraButton>
      <button
        type="button"
        disabled={downloading}
        onClick={() =>
          void triggerDownloadEvidence(
            scopeLifetimeRef.current,
            effectiveWorkspaceId,
          )
        }
        aria-label="Download brand-scoped evidence JSON"
        title="Download brand-scoped evidence JSON"
        className="inline-flex h-7 cursor-pointer items-center justify-center rounded-lg border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/70 hover:text-foreground disabled:opacity-50"
      >
        {downloading ? (
          <NotraSpinner className="size-3" />
        ) : (
          <Download className="size-3.5" />
        )}
      </button>
      {canWrite && (
        <NotraButton
          type="button"
          variant={importOpen ? "primary" : "secondary"}
          size="sm"
          onClick={onToggleImport}
        >
          <Upload className="size-3.5" />
          Import Cited Draft
          {pendingCount > 0 && (
            <span className="ml-0.5 rounded-full bg-amber-100 px-1.5 py-0.2 text-[10px] font-semibold text-amber-800">
              {pendingCount}
            </span>
          )}
        </NotraButton>
      )}
      {exportError && (
        <span className="text-[11px] text-rose-700">{exportError}</span>
      )}
    </div>
  );
}

export interface BrandingDraftReviewPanelProps {
  projectId: string;
  brandId: string;
  workspaceId?: string | null;
  canWrite?: boolean;
  editMode?: boolean;
  profileBusy?: boolean;
  profile: BrandProfileRecord | null;
  drafts: BrandingDraftRecord[];
  importOpen: boolean;
  devMode: boolean;
  onCloseImport: () => void;
  onDraftsChanged: () => Promise<void>;
  onProfileUpdated: (profile: BrandProfileRecord) => void;
  onAcceptingChange?: (accepting: boolean) => void;
  onRegisterWrite?: (promise: Promise<unknown>) => void;
}

export function BrandingDraftReviewPanel({
  projectId,
  brandId,
  workspaceId,
  canWrite = false,
  editMode = false,
  profileBusy = false,
  profile,
  drafts,
  importOpen,
  devMode,
  onCloseImport,
  onDraftsChanged,
  onProfileUpdated,
  onAcceptingChange,
  onRegisterWrite,
}: BrandingDraftReviewPanelProps) {
  const effectiveWorkspaceId =
    workspaceId !== undefined ? workspaceId : getActiveWorkspaceId();
  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${projectId}::${brandId}`;

  const [rawJson, setRawJson] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [actingDraftId, setActingDraftId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const scopeLifetimeRef = React.useRef(0);
  const rawJsonRevisionRef = React.useRef(0);
  const inFlightDecisionRef = React.useRef(false);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scope reset
  React.useEffect(() => {
    scopeLifetimeRef.current += 1;
    rawJsonRevisionRef.current += 1;
    inFlightDecisionRef.current = false;
    setRawJson("");
    setSubmitting(false);
    setActingDraftId(null);
    setError(null);
    setNotice(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    return () => {
      scopeLifetimeRef.current += 1;
      inFlightDecisionRef.current = false;
    };
  }, [scopeKey]);

  const pendingDrafts = drafts.filter((d) => d.status === "pending");

  if (!(canWrite && importOpen) && pendingDrafts.length === 0) {
    return null;
  }

  async function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    const capturedLifetime = scopeLifetimeRef.current;
    try {
      const text = await file.text();
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      rawJsonRevisionRef.current += 1;
      setRawJson(text);
      setError(null);
    } catch {
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      setError("Could not read selected JSON file.");
    }
  }

  async function handleSubmitDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    setError(null);
    setNotice(null);

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      setError(
        "Invalid JSON syntax. Paste a valid cited branding draft JSON object.",
      );
      return;
    }

    const capturedLifetime = scopeLifetimeRef.current;
    const capturedWorkspaceId = effectiveWorkspaceId;
    const submittedRawRev = rawJsonRevisionRef.current;

    setSubmitting(true);
    try {
      const writePromise = apiFetchJson<{ draft: BrandingDraftRecord }>(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/branding/drafts`,
        {
          method: "POST",
          json: parsed,
          workspaceId: capturedWorkspaceId,
        },
      );
      onRegisterWrite?.(writePromise);
      await writePromise;
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      if (rawJsonRevisionRef.current === submittedRawRev) {
        setRawJson("");
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
      setNotice(
        "Cited draft validated and queued for review. Inspect the proposed changes below and click Accept or Reject.",
      );
      await onDraftsChanged();
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      setError(err instanceof Error ? err.message : "Failed to import draft");
    } finally {
      if (scopeLifetimeRef.current === capturedLifetime) {
        setSubmitting(false);
      }
    }
  }

  async function handleDecision(draftId: string, action: "accept" | "reject") {
    if (!canWrite || inFlightDecisionRef.current) return;
    // P0.5 & P0.6: Serialize all profile-changing actions across the entire panel.
    if (action === "accept" && (editMode || profileBusy)) {
      setError(
        "Finish or cancel active profile edits before accepting a draft.",
      );
      return;
    }
    // P0.1: Never allow accepting a draft without a loaded profile revision (including 0).
    if (action === "accept" && profile === null) {
      setError(
        "Brand profile must be loaded before accepting a draft so revision checks can be enforced.",
      );
      return;
    }

    const capturedLifetime = scopeLifetimeRef.current;
    const capturedWorkspaceId = effectiveWorkspaceId;

    inFlightDecisionRef.current = true;
    setActingDraftId(draftId);
    if (action === "accept") {
      onAcceptingChange?.(true);
    }
    setError(null);
    setNotice(null);
    try {
      const payload =
        action === "accept" && profile !== null
          ? { expectedProfileRevision: profile.revision }
          : undefined;
      const writePromise = apiFetchJson<{
        draft?: BrandingDraftRecord;
        profile?: BrandProfileRecord;
      }>(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/branding/drafts/${encodeURIComponent(draftId)}/${action}`,
        {
          method: "POST",
          ...(payload !== undefined ? { json: payload } : {}),
          workspaceId: capturedWorkspaceId,
        },
      );
      onRegisterWrite?.(writePromise);
      const json = await writePromise;
      if (scopeLifetimeRef.current !== capturedLifetime) return;

      if (action === "accept" && json.profile) {
        onProfileUpdated(json.profile);
        setNotice(
          "Draft accepted. Unlocked brand positioning fields were updated.",
        );
      } else {
        setNotice(
          "Draft rejected. Your brand positioning profile was left unchanged.",
        );
      }
      await onDraftsChanged();
    } catch (err) {
      if (scopeLifetimeRef.current !== capturedLifetime) return;
      if (err instanceof ApiError && err.status === 409) {
        setError(
          `Conflict (409): ${err.message || "This draft was already reviewed or the brand profile was updated in another session. Refresh to review the latest state."}`,
        );
      } else {
        setError(
          err instanceof Error ? err.message : `Failed to ${action} draft`,
        );
      }
    } finally {
      if (action === "accept") {
        onAcceptingChange?.(false);
      }
      if (scopeLifetimeRef.current === capturedLifetime) {
        inFlightDecisionRef.current = false;
        setActingDraftId(null);
      }
    }
  }

  return (
    <div className="space-y-4 rounded-xl border border-indigo-200/80 bg-indigo-50/30 p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <Sparkles className="size-4 text-indigo-600" />
            <h4 className="text-sm font-semibold text-foreground">
              Cited Draft Import &amp; Review Gate
            </h4>
            {pendingDrafts.length > 0 && (
              <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                {pendingDrafts.length} pending human review
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            Export this brand&apos;s evidence JSON for an external analyst or
            agent, then paste the cited draft below. Locked fields, stale
            snapshots, and uncited claims are rejected automatically; accepted
            drafts only apply after you click Accept.
          </p>
        </div>
        {canWrite && importOpen && (
          <NotraButton
            type="button"
            variant="ghost"
            size="sm"
            onClick={onCloseImport}
          >
            <X className="size-3.5" />
            Close
          </NotraButton>
        )}
      </div>

      {notice && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
          <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600" />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-rose-600" />
          <span>{error}</span>
        </div>
      )}

      {/* Import Form */}
      {canWrite && importOpen && (
        <form
          onSubmit={handleSubmitDraft}
          className="space-y-3 rounded-xl border border-border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor={`draft-json-${brandId}`}
              className="text-xs font-medium text-foreground"
            >
              Paste Cited Draft JSON or Upload `.json` File
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted">
              <FileUp className="size-3" />
              Load JSON File
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={(e) => void handleFileSelected(e)}
                className="sr-only"
              />
            </label>
          </div>

          <textarea
            id={`draft-json-${brandId}`}
            rows={6}
            value={rawJson}
            onChange={(e) => {
              rawJsonRevisionRef.current += 1;
              setRawJson(e.target.value);
            }}
            placeholder='{"baseSnapshotFingerprint":"...","sourceAgent":"Brand Analyst","proposedProfile":{"toneOfVoice":"..."},"citations":[{"field":"toneOfVoice","evidenceRef":"homepage:...","label":"Homepage","url":"https://...","inferred":true}]}'
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-[11px] leading-relaxed focus:outline-none focus:ring-2 focus:ring-primary/20"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              Validated drafts enter a Pending queue — nothing overwrites your
              profile until you Accept.
            </span>
            <NotraButton
              type="submit"
              variant="primary"
              size="sm"
              disabled={submitting || !rawJson.trim()}
            >
              {submitting ? <NotraSpinner /> : <Upload className="size-3.5" />}
              {submitting ? "Validating..." : "Validate & Queue Draft"}
            </NotraButton>
          </div>
        </form>
      )}

      {/* Pending Drafts Side-by-Side Review */}
      {pendingDrafts.length > 0 && (
        <div className="space-y-3">
          {pendingDrafts.map((draft) => {
            const proposedFields = draft.proposed.profileFields || {};
            const fieldKeys = Object.keys(
              proposedFields,
            ) as BrandProfileField[];
            const proposedRtbs = draft.proposed.reasonsToBelieve || [];
            const proposedShowcase = draft.proposed.showcaseItems || [];
            const hasLockConflict =
              (draft.conflictingLockedFields?.length || 0) > 0;
            const profileUnavailable = profile === null;
            const blocked = Boolean(
              draft.isStale ||
                hasLockConflict ||
                profileUnavailable ||
                editMode ||
                profileBusy,
            );

            return (
              <div
                key={draft.id}
                className="space-y-3.5 rounded-xl border border-border bg-card p-4 shadow-2xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        Proposed Draft · {draft.sourceAgent || "External Agent"}
                      </span>
                      <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800">
                        Pending Review
                      </span>
                      {devMode && (
                        <span className="font-mono text-[10px] text-muted-foreground">
                          fp:{draft.baseSnapshotFingerprint.slice(0, 10)}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground">
                      Submitted {formatRelativeTime(draft.createdAt)}
                      {draft.notes ? ` · ${draft.notes}` : ""}
                    </p>
                  </div>

                  {canWrite && (
                    <div className="flex items-center gap-2">
                      <NotraButton
                        type="button"
                        variant="secondary"
                        size="sm"
                        disabled={actingDraftId !== null}
                        onClick={() => void handleDecision(draft.id, "reject")}
                      >
                        <X className="size-3.5" />
                        Reject
                      </NotraButton>
                      <NotraButton
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={actingDraftId !== null || blocked}
                        onClick={() => void handleDecision(draft.id, "accept")}
                        title={
                          profileUnavailable
                            ? "Wait for brand profile to load before accepting"
                            : blocked
                              ? "Resolve stale snapshot or locked field conflict before accepting"
                              : "Apply proposed unlocked fields to brand profile"
                        }
                      >
                        {actingDraftId === draft.id ? (
                          <NotraSpinner />
                        ) : (
                          <Check className="size-3.5" />
                        )}
                        Accept Draft
                      </NotraButton>
                    </div>
                  )}
                </div>

                {profileUnavailable && (
                  <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    <AlertTriangle className="size-3.5 shrink-0 text-amber-700" />
                    <span>
                      Waiting for the current brand profile to load before
                      approval can be enabled.
                    </span>
                  </div>
                )}

                {draft.isStale && (
                  <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    <AlertTriangle className="size-3.5 shrink-0 text-amber-700" />
                    <span>
                      This draft is based on an older evidence snapshot and can
                      no longer be accepted. Export fresh evidence to generate a
                      new draft.
                    </span>
                  </div>
                )}

                {hasLockConflict && (
                  <div className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    <Lock className="size-3.5 shrink-0 text-amber-700" />
                    <span>
                      Blocked by human lock on:{" "}
                      {(draft.conflictingLockedFields || [])
                        .map((f) => FIELD_LABELS[f])
                        .join(", ")}
                      .
                    </span>
                  </div>
                )}

                {/* Side-by-side proposed profile field diffs */}
                {fieldKeys.length > 0 && (
                  <div className="space-y-2.5">
                    {fieldKeys.map((field) => {
                      const currentVal = profile?.[field] || "";
                      const nextVal = proposedFields[field] || "";
                      const fieldCits = draft.citations.filter(
                        (c) => c.field === field,
                      );

                      return (
                        <div
                          key={field}
                          className="space-y-2 rounded-lg border border-border/80 bg-muted/15 p-3"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-foreground">
                              {FIELD_LABELS[field]}
                            </span>
                            <div className="flex items-center gap-1.5">
                              {fieldCits.some((c) => c.inferred) ? (
                                <span className="rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-medium text-violet-800">
                                  Inferred
                                </span>
                              ) : (
                                <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-medium text-sky-800">
                                  Cited
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="grid grid-cols-1 gap-2.5 text-xs md:grid-cols-2">
                            <div className="space-y-1 rounded-md border border-border/70 bg-background/70 p-2.5">
                              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                                Current
                              </div>
                              <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">
                                {currentVal || "Empty"}
                              </p>
                            </div>
                            <div className="space-y-1 rounded-md border border-emerald-200 bg-emerald-50/40 p-2.5">
                              <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-800">
                                Proposed
                              </div>
                              <p className="whitespace-pre-wrap leading-relaxed text-foreground">
                                {nextVal}
                              </p>
                            </div>
                          </div>

                          {fieldCits.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-muted-foreground">
                              <span>Citations:</span>
                              {fieldCits.map((cit) => (
                                <SafeExternalLink
                                  key={`${cit.evidenceRef}-${cit.url}-${cit.label}`}
                                  href={cit.url}
                                  className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[10px] font-medium text-indigo-700 hover:underline"
                                >
                                  {cit.label}
                                  {cit.capturedAt && (
                                    <span className="font-normal text-muted-foreground">
                                      · {formatShortDate(cit.capturedAt)}
                                    </span>
                                  )}
                                  <ExternalLink className="size-2.5" />
                                </SafeExternalLink>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {/* Proposed Reasons to Believe */}
                {proposedRtbs.length > 0 && (
                  <div className="space-y-2 rounded-lg border border-border/80 bg-muted/15 p-3">
                    <div className="text-xs font-semibold text-foreground">
                      Proposed Reasons to Believe ({proposedRtbs.length}) ·
                      replaces existing proof points
                    </div>
                    <ul className="space-y-1.5">
                      {proposedRtbs.map((rtb) => (
                        <li
                          key={rtb.id || `${rtb.claim}-${rtb.sourceUrl}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-200/80 bg-emerald-50/30 px-2.5 py-1.5 text-xs"
                        >
                          <span className="text-foreground">{rtb.claim}</span>
                          <SafeExternalLink
                            href={rtb.sourceUrl}
                            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-indigo-700 hover:underline"
                          >
                            {rtb.sourceLabel}
                            <ExternalLink className="size-2.5" />
                          </SafeExternalLink>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* P0.8: Proposed Visual Showcase Items (always visible before approval) */}
                {proposedShowcase.length > 0 && (
                  <div className="space-y-2 rounded-lg border border-border/80 bg-muted/15 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-foreground">
                        <ImageIcon className="size-3.5 text-indigo-600" />
                        Proposed Visual Showcase Replacements (
                        {proposedShowcase.length})
                      </span>
                      <span className="text-[10px] font-medium text-amber-800">
                        Accepting replaces the existing visual showcase
                      </span>
                    </div>
                    <div className="space-y-2">
                      {proposedShowcase.map((item) => (
                        <div
                          key={item.id || `${item.title}-${item.sourceUrl}`}
                          className="space-y-1.5 rounded-md border border-emerald-200/80 bg-emerald-50/30 p-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-foreground">
                              {item.title}
                            </span>
                            <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                              {item.kind.replace(/_/g, " ")}
                            </span>
                          </div>
                          <p className="text-[11px] font-medium text-foreground">
                            &ldquo;{item.signaturePhrase}&rdquo;
                          </p>
                          {item.visualCue && (
                            <p className="text-[11px] text-muted-foreground">
                              Visual cue: {item.visualCue}
                            </p>
                          )}
                          <p className="text-[11px] text-foreground">
                            Takeaway: {item.takeaway}
                          </p>
                          <div className="flex flex-wrap items-center gap-3 pt-1 text-[10px] text-muted-foreground">
                            <SafeExternalLink
                              href={item.sourceUrl}
                              className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline"
                            >
                              Source: {item.sourceLabel}
                              <ExternalLink className="size-2.5" />
                            </SafeExternalLink>
                            {item.imageUrl && (
                              <div className="w-full space-y-0.5 pt-0.5">
                                <span className="font-medium text-foreground">
                                  Image destination:
                                </span>{" "}
                                <code className="break-all rounded bg-muted/60 px-1 py-0.5 font-mono text-[10px] text-foreground select-all">
                                  {item.imageUrl}
                                </code>
                              </div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
