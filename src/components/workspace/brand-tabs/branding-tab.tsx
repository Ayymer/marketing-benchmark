"use client";

import * as React from "react";
import { Check, ExternalLink, Lock, Sparkles, Unlock } from "lucide-react";
import {
  NotraButton,
  NotraSpinner,
  NotraStatusBadge,
} from "@/components/notra/primitives";
import { BrandMessagingDiffCard } from "../messaging-diff-view";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import type { HomepageMessagingDiff } from "@/lib/diff/engine";
import type {
  BrandProfileField,
  BrandProfileRecord,
} from "@/lib/workspace/branding-service";
import { formatUrlForDisplay, getStatusDisplay } from "@/lib/ui/labels";
import { formatRelativeTime } from "@/lib/utils";
import { asHomepageMessaging } from "./adapters";
import { SafeExternalLink } from "./shared";

const PROFILE_FIELDS_META: Array<{
  key: BrandProfileField;
  label: string;
  placeholder: string;
}> = [
  {
    key: "targetAudience",
    label: "Target Audience",
    placeholder: "Primary customer segments, personas, and key life-stage triggers...",
  },
  {
    key: "valueProposition",
    label: "Value Proposition",
    placeholder: "Core brand promise, proof points, and main differentiators...",
  },
  {
    key: "toneOfVoice",
    label: "Tone of Voice",
    placeholder: "Personality cues, vocabulary choices, and CTA style...",
  },
  {
    key: "visualGuidelines",
    label: "Visual Guidelines",
    placeholder: "Color cues, layout style, creative formats, and visual identity notes...",
  },
  {
    key: "editorialNotes",
    label: "Editorial Notes",
    placeholder: "Recurring themes, seasonal angles, and analyst observations...",
  },
];

export function BrandBrandingTab({
  projectId,
  brand,
  effectiveStartUrl,
  messagingObs,
  messagingDiff,
  devMode,
  onOpenSettings,
}: {
  projectId: string;
  brand: BrandInput;
  effectiveStartUrl: string;
  messagingObs?: ObservationRecord;
  messagingDiff: HomepageMessagingDiff | null;
  devMode: boolean;
  onOpenSettings: () => void;
}) {
  const msgVal = asHomepageMessaging(messagingObs);
  const monitoredUrl = msgVal.finalUrl || effectiveStartUrl;

  const [profile, setProfile] = React.useState<BrandProfileRecord | null>(null);
  const [formValues, setFormValues] = React.useState<Record<BrandProfileField, string>>({
    targetAudience: "",
    valueProposition: "",
    toneOfVoice: "",
    visualGuidelines: "",
    editorialNotes: "",
  });
  const [lockedFields, setLockedFields] = React.useState<BrandProfileField[]>([]);
  const [loadingProfile, setLoadingProfile] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [drafting, setDrafting] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  const loadProfile = React.useCallback(async () => {
    setLoadingProfile(true);
    setErrorMessage(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/profile`
      );
      if (res.ok) {
        const json = await res.json();
        const p = json.profile as BrandProfileRecord;
        setProfile(p);
        setFormValues({
          targetAudience: p.targetAudience || "",
          valueProposition: p.valueProposition || "",
          toneOfVoice: p.toneOfVoice || "",
          visualGuidelines: p.visualGuidelines || "",
          editorialNotes: p.editorialNotes || "",
        });
        setLockedFields(p.lockedFields || []);
      }
    } finally {
      setLoadingProfile(false);
    }
  }, [projectId, brand.id]);

  React.useEffect(() => {
    setStatusMessage(null);
    void loadProfile();
  }, [loadProfile]);

  function handleFieldChange(field: BrandProfileField, value: string) {
    setFormValues((prev) => ({ ...prev, [field]: value }));
    // Auto-lock edited field immediately in UI so user sees human-lock protection
    setLockedFields((prev) => (prev.includes(field) ? prev : [...prev, field]));
    setStatusMessage(null);
  }

  function toggleLock(field: BrandProfileField) {
    setLockedFields((prev) =>
      prev.includes(field) ? prev.filter((f) => f !== field) : [...prev, field]
    );
    setStatusMessage(null);
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/profile`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...formValues,
            lockedFields,
            autoLockEditedFields: false,
          }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not save branding profile");
      const saved = json.profile as BrandProfileRecord;
      setProfile(saved);
      setLockedFields(saved.lockedFields || []);
      setStatusMessage("Brand profile saved.");
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Failed to save profile");
    } finally {
      setSaving(false);
    }
  }

  async function handleDraftFromCapture() {
    setDrafting(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/profile`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "draft_from_capture" }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not draft from capture");
      const drafted = json.profile as BrandProfileRecord;
      setProfile(drafted);
      setFormValues({
        targetAudience: drafted.targetAudience || "",
        valueProposition: drafted.valueProposition || "",
        toneOfVoice: drafted.toneOfVoice || "",
        visualGuidelines: drafted.visualGuidelines || "",
        editorialNotes: drafted.editorialNotes || "",
      });
      setLockedFields(drafted.lockedFields || []);

      if (!json.hadCaptures) {
        setStatusMessage(
          "No captured website or Meta ad snapshot found yet. Click Refresh Data first."
        );
      } else if (json.updatedFields.length === 0 && json.skippedLockedFields.length > 0) {
        setStatusMessage(
          "All fields are human-locked — no fields were overwritten. Unlock a field to draft it."
        );
      } else {
        const skippedNote =
          json.skippedLockedFields.length > 0
            ? ` (${json.skippedLockedFields.length} locked field${json.skippedLockedFields.length === 1 ? "" : "s"} preserved)`
            : "";
        setStatusMessage(
          `Drafted ${json.updatedFields.length} unlocked field${json.updatedFields.length === 1 ? "" : "s"} from latest capture${skippedNote}.`
        );
      }
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Draft failed");
    } finally {
      setDrafting(false);
    }
  }

  return (
    <div className="space-y-5">
      {/* Editable Slow-Moving Branding Profile (v0.5) */}
      <form
        onSubmit={handleSaveProfile}
        className="rounded-xl border border-border bg-card p-5 space-y-4 shadow-2xs"
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Brand Positioning Profile
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Slow-moving brand fundamentals for {brand.name}. Editing any field locks it automatically so future capture drafts never overwrite your notes.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <NotraButton
              type="button"
              variant="secondary"
              size="sm"
              disabled={drafting || loadingProfile}
              onClick={() => void handleDraftFromCapture()}
            >
              {drafting ? (
                <NotraSpinner />
              ) : (
                <Sparkles className="size-3.5 text-indigo-600" />
              )}
              Draft from Latest Capture
            </NotraButton>
            <NotraButton
              type="submit"
              variant="primary"
              size="sm"
              disabled={saving || loadingProfile}
            >
              {saving ? <NotraSpinner /> : <Check className="size-3.5" />}
              Save Profile
            </NotraButton>
          </div>
        </div>

        {statusMessage && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900">
            {statusMessage}
          </div>
        )}
        {errorMessage && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {errorMessage}
          </div>
        )}

        {loadingProfile ? (
          <p className="text-xs text-muted-foreground">Loading brand profile...</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {PROFILE_FIELDS_META.map((fieldMeta, idx) => {
              const isLocked = lockedFields.includes(fieldMeta.key);
              const fieldSources = (profile?.draftSources || []).filter(
                (s) => s.field === fieldMeta.key
              );
              const isFullWidth = idx === PROFILE_FIELDS_META.length - 1;

              return (
                <div
                  key={fieldMeta.key}
                  className={`space-y-1.5 ${isFullWidth ? "md:col-span-2" : ""}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor={`profile-${brand.id}-${fieldMeta.key}`}
                      className="text-xs font-medium text-foreground"
                    >
                      {fieldMeta.label}
                    </label>
                    <button
                      type="button"
                      onClick={() => toggleLock(fieldMeta.key)}
                      title={
                        isLocked
                          ? "Locked by human edit (protected from capture drafts). Click to unlock."
                          : "Unlocked (can be filled by Draft from Latest Capture). Click to lock."
                      }
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors cursor-pointer ${
                        isLocked
                          ? "border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100"
                          : "border-border bg-muted/40 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      {isLocked ? (
                        <>
                          <Lock className="size-2.5" /> Human Locked
                        </>
                      ) : (
                        <>
                          <Unlock className="size-2.5" /> Unlocked
                        </>
                      )}
                    </button>
                  </div>

                  <textarea
                    id={`profile-${brand.id}-${fieldMeta.key}`}
                    rows={3}
                    value={formValues[fieldMeta.key]}
                    onChange={(e) => handleFieldChange(fieldMeta.key, e.target.value)}
                    placeholder={fieldMeta.placeholder}
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-primary/20"
                  />

                  {fieldSources.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
                      <span>Draft sources:</span>
                      {fieldSources.map((src, i) => (
                        <SafeExternalLink
                          key={`${src.url}-${i}`}
                          href={src.url}
                          className="inline-flex items-center gap-0.5 text-indigo-700 hover:underline"
                        >
                          {src.label}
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

        {profile?.updatedAt && (
          <div className="text-[11px] text-muted-foreground pt-1 border-t border-border/60">
            Last updated {formatRelativeTime(profile.updatedAt)}
          </div>
        )}
      </form>

      {/* Live Website & Messaging Snapshot */}
      <div className="rounded-xl border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Website &amp; Messaging Snapshot
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Monitored page:{" "}
              <SafeExternalLink
                href={monitoredUrl}
                className="font-medium text-foreground hover:underline inline-flex items-center gap-1"
              >
                {formatUrlForDisplay(monitoredUrl)}
                <ExternalLink className="size-3" />
              </SafeExternalLink>
            </p>
          </div>
          {messagingObs && (
            <NotraStatusBadge
              status={getStatusDisplay(messagingObs.status, devMode).badgeStatus}
              label={getStatusDisplay(messagingObs.status, devMode).label}
            />
          )}
        </div>

        {!messagingObs ? (
          <p className="text-xs text-muted-foreground">
            No website snapshot captured yet. Click Refresh Data to inspect {brand.name}&apos;s messaging.
          </p>
        ) : messagingObs.status !== "ok" ? (
          <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-4 text-xs text-amber-950 space-y-1.5">
            <p className="font-medium">
              Public webpage messaging is currently unavailable
            </p>
            <p className="text-amber-900/90 leading-relaxed">
              {devMode
                ? messagingObs.warnings.join(" ") ||
                  messagingObs.error?.message ||
                  `Status: ${messagingObs.status}`
                : `${brand.name}'s website restricted or returned an incomplete public page read. You can try setting a different public landing page in Brand Settings or review the page directly.`}
            </p>
            <div className="pt-1 flex items-center gap-2">
              <NotraButton size="sm" variant="secondary" onClick={onOpenSettings}>
                Edit Start URL
              </NotraButton>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              <div className="rounded-lg border border-border/80 bg-muted/20 p-3.5 space-y-1">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Page Title
                </span>
                <p className="text-xs font-medium text-foreground">
                  {msgVal.title || "—"}
                </p>
              </div>
              <div className="rounded-lg border border-border/80 bg-muted/20 p-3.5 space-y-1">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Search Summary
                </span>
                <p className="text-xs text-foreground leading-relaxed">
                  {msgVal.metaDescription || "—"}
                </p>
              </div>
            </div>

            {msgVal.h1Claims.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Main Positioning Headlines
                </h4>
                <div className="space-y-1.5">
                  {msgVal.h1Claims.map((claim, i) => (
                    <div
                      key={i}
                      className="rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm font-medium text-foreground"
                    >
                      {claim}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {msgVal.h2Claims.length > 0 && (
              <div className="space-y-1.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Supporting Value Pillars
                </h4>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {msgVal.h2Claims.map((claim, i) => (
                    <div
                      key={i}
                      className="rounded-lg border border-border/80 bg-muted/20 px-3 py-2 text-xs text-foreground"
                    >
                      {claim}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Key Calls to Action
                </h4>
                {msgVal.topCtas.length === 0 ? (
                  <p className="text-xs text-muted-foreground">None detected</p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {msgVal.topCtas.map((cta, i) =>
                      cta.href ? (
                        <SafeExternalLink
                          key={i}
                          href={cta.href}
                          className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted"
                        >
                          {cta.text}
                          <ExternalLink className="size-2.5 opacity-60" />
                        </SafeExternalLink>
                      ) : (
                        <span
                          key={i}
                          className="inline-flex items-center rounded-full border border-border bg-muted/40 px-2.5 py-1 text-xs text-foreground"
                        >
                          {cta.text}
                        </span>
                      )
                    )}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Promotional Highlights
                </h4>
                {msgVal.promoSnippets.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No promotional offers highlighted on this page.
                  </p>
                ) : (
                  <ul className="space-y-1.5">
                    {msgVal.promoSnippets.map((promo, i) => (
                      <li
                        key={i}
                        className="rounded-lg border border-emerald-200/80 bg-emerald-50/50 px-3 py-1.5 text-xs text-emerald-950"
                      >
                        {promo}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {messagingDiff && (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Latest Messaging Changes
          </h3>
          <BrandMessagingDiffCard diff={messagingDiff} devMode={devMode} />
        </div>
      )}
    </div>
  );
}
