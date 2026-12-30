"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Download,
  ExternalLink,
  FileUp,
  Lock,
  ShieldAlert,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { NotraButton, NotraSpinner } from "@/components/notra/primitives";
import type {
  BrandProfileField,
  BrandProfileRecord,
} from "@/lib/workspace/branding-service";
import type { BrandingDraftRecord } from "@/lib/workspace/branding-evidence-service";
import { formatShortDate } from "@/lib/ui/labels";
import { formatRelativeTime } from "@/lib/utils";
import { SafeExternalLink } from "./shared";

const FIELD_LABELS: Record<BrandProfileField, string> = {
  valueProposition: "Brand Promise",
  toneOfVoice: "Tone of Voice",
  targetAudience: "Likely Target Audience",
  visualGuidelines: "Visual Direction",
  editorialNotes: "Editorial Notes",
};

export function BrandingEvidenceControls({
  projectId,
  brandId,
  brandDomain,
  pendingCount,
  importOpen,
  onToggleImport,
}: {
  projectId: string;
  brandId: string;
  brandDomain: string;
  pendingCount: number;
  importOpen: boolean;
  onToggleImport: () => void;
}) {
  const [exporting, setExporting] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [exportError, setExportError] = React.useState<string | null>(null);

  const evidenceUrl = `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/branding/evidence`;

  async function handleCopyEvidence() {
    setExporting(true);
    setExportError(null);
    setCopied(false);
    try {
      const res = await fetch(evidenceUrl);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not export evidence");
      const text = JSON.stringify(json, null, 2);
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 3000);
      } else {
        window.open(`${evidenceUrl}?download=1`, "_blank", "noopener,noreferrer");
      }
    } catch (err) {
      setExportError(err instanceof Error ? err.message : "Export failed");
    } finally {
      setExporting(false);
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
      <a
        href={`${evidenceUrl}?download=1`}
        download={`${brandDomain.replace(/[^a-z0-9.-]/gi, "_")}-branding-evidence.json`}
        title="Download brand-scoped evidence JSON"
        className="inline-flex h-7 items-center justify-center rounded-lg border border-border bg-card px-2 text-[11px] font-medium text-muted-foreground hover:text-foreground hover:bg-muted/70 transition-colors"
      >
        <Download className="size-3.5" />
      </a>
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
      {exportError && (
        <span className="text-[11px] text-rose-700">{exportError}</span>
      )}
    </div>
  );
}

export function BrandingDraftReviewPanel({
  projectId,
  brandId,
  profile,
  drafts,
  importOpen,
  devMode,
  onCloseImport,
  onDraftsChanged,
  onProfileUpdated,
}: {
  projectId: string;
  brandId: string;
  profile: BrandProfileRecord | null;
  drafts: BrandingDraftRecord[];
  importOpen: boolean;
  devMode: boolean;
  onCloseImport: () => void;
  onDraftsChanged: () => Promise<void>;
  onProfileUpdated: (profile: BrandProfileRecord) => void;
}) {
  const [rawJson, setRawJson] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [actingDraftId, setActingDraftId] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);

  const pendingDrafts = drafts.filter((d) => d.status === "pending");

  if (!importOpen && pendingDrafts.length === 0) {
    return null;
  }

  async function handleFileSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setRawJson(text);
      setError(null);
    } catch {
      setError("Could not read selected JSON file.");
    }
  }

  async function handleSubmitDraft(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setNotice(null);

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      setError("Invalid JSON syntax. Paste a valid cited branding draft JSON object.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/branding/drafts`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(parsed),
        }
      );
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Draft validation failed.");
      }
      setRawJson("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      setNotice(
        "Cited draft validated and queued for review. Inspect the proposed changes below and click Accept or Reject."
      );
      await onDraftsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import draft");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleDecision(draftId: string, action: "accept" | "reject") {
    setActingDraftId(draftId);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/branding/drafts/${encodeURIComponent(draftId)}/${action}`,
        { method: "POST" }
      );
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || `Could not ${action} draft`);
      }
      if (action === "accept" && json.profile) {
        onProfileUpdated(json.profile as BrandProfileRecord);
        setNotice("Draft accepted. Unlocked brand positioning fields were updated.");
      } else {
        setNotice("Draft rejected. Your brand positioning profile was left unchanged.");
      }
      await onDraftsChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${action} draft`);
    } finally {
      setActingDraftId(null);
    }
  }

  return (
    <div className="rounded-xl border border-indigo-200/80 bg-indigo-50/30 p-5 space-y-4">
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
            Export this brand&apos;s evidence JSON for an external analyst or agent, then paste the cited draft below. Locked fields, stale snapshots, and uncited claims are rejected automatically; accepted drafts only apply after you click Accept.
          </p>
        </div>
        {importOpen && (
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
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900 flex items-center gap-2">
          <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600" />
          <span>{notice}</span>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 flex items-start gap-2">
          <ShieldAlert className="size-3.5 shrink-0 mt-0.5 text-rose-600" />
          <span>{error}</span>
        </div>
      )}

      {/* Import Form */}
      {importOpen && (
        <form
          onSubmit={handleSubmitDraft}
          className="rounded-xl border border-border bg-card p-4 space-y-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label
              htmlFor={`draft-json-${brandId}`}
              className="text-xs font-medium text-foreground"
            >
              Paste Cited Draft JSON or Upload `.json` File
            </label>
            <label className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground hover:bg-muted cursor-pointer">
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
            onChange={(e) => setRawJson(e.target.value)}
            placeholder='{"baseSnapshotFingerprint":"...","sourceAgent":"Brand Analyst","proposedProfile":{"toneOfVoice":"..."},"citations":[{"field":"toneOfVoice","evidenceRef":"homepage:...","label":"Homepage","url":"https://...","inferred":true}]}'
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-[11px] leading-relaxed focus:outline-none focus:ring-2 focus:ring-primary/20"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              Validated drafts enter a Pending queue — nothing overwrites your profile until you Accept.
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
            const fieldKeys = Object.keys(proposedFields) as BrandProfileField[];
            const hasLockConflict = (draft.conflictingLockedFields?.length || 0) > 0;
            const blocked = Boolean(draft.isStale || hasLockConflict);

            return (
              <div
                key={draft.id}
                className="rounded-xl border border-border bg-card p-4 space-y-3.5 shadow-2xs"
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

                  <div className="flex items-center gap-2">
                    <NotraButton
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={actingDraftId === draft.id}
                      onClick={() => void handleDecision(draft.id, "reject")}
                    >
                      <X className="size-3.5" />
                      Reject
                    </NotraButton>
                    <NotraButton
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={actingDraftId === draft.id || blocked}
                      onClick={() => void handleDecision(draft.id, "accept")}
                      title={
                        blocked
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
                </div>

                {draft.isStale && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-center gap-2">
                    <AlertTriangle className="size-3.5 shrink-0 text-amber-700" />
                    <span>
                      This draft is based on an older evidence snapshot and can no longer be accepted. Export fresh evidence to generate a new draft.
                    </span>
                  </div>
                )}

                {hasLockConflict && (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex items-center gap-2">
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
                      const fieldCits = draft.citations.filter((c) => c.field === field);

                      return (
                        <div
                          key={field}
                          className="rounded-lg border border-border/80 bg-muted/15 p-3 space-y-2"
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

                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs">
                            <div className="rounded-md border border-border/70 bg-background/70 p-2.5 space-y-1">
                              <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                                Current
                              </div>
                              <p className="text-muted-foreground leading-relaxed whitespace-pre-wrap">
                                {currentVal || "Empty"}
                              </p>
                            </div>
                            <div className="rounded-md border border-emerald-200 bg-emerald-50/40 p-2.5 space-y-1">
                              <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-800">
                                Proposed
                              </div>
                              <p className="text-foreground leading-relaxed whitespace-pre-wrap">
                                {nextVal}
                              </p>
                            </div>
                          </div>

                          {fieldCits.length > 0 && (
                            <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-muted-foreground">
                              <span>Citations:</span>
                              {fieldCits.map((cit, idx) => (
                                <SafeExternalLink
                                  key={`${cit.evidenceRef}-${idx}`}
                                  href={cit.url}
                                  className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[10px] font-medium text-indigo-700 hover:underline"
                                >
                                  {cit.label}
                                  {cit.capturedAt && (
                                    <span className="text-muted-foreground font-normal">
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
                {draft.proposed.reasonsToBelieve &&
                  draft.proposed.reasonsToBelieve.length > 0 && (
                    <div className="rounded-lg border border-border/80 bg-muted/15 p-3 space-y-2">
                      <div className="text-xs font-semibold text-foreground">
                        Proposed Reasons to Believe ({draft.proposed.reasonsToBelieve.length})
                      </div>
                      <ul className="space-y-1.5">
                        {draft.proposed.reasonsToBelieve.map((rtb) => (
                          <li
                            key={rtb.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-200/80 bg-emerald-50/30 px-2.5 py-1.5 text-xs"
                          >
                            <span className="text-foreground">{rtb.claim}</span>
                            <SafeExternalLink
                              href={rtb.sourceUrl}
                              className="inline-flex items-center gap-1 text-[11px] text-indigo-700 hover:underline shrink-0"
                            >
                              {rtb.sourceLabel}
                              <ExternalLink className="size-2.5" />
                            </SafeExternalLink>
                          </li>
                        ))}
                      </ul>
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
