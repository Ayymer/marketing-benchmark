"use client";

import * as React from "react";
import {
  AlertTriangle,
  Camera,
  Check,
  ExternalLink,
  Image as ImageIcon,
  Lock,
  MessageSquareQuote,
  Pencil,
  Plus,
  Sparkles,
  Tag,
  Trash2,
  Unlock,
  Users,
  VideoOff,
  X,
} from "lucide-react";
import {
  NotraButton,
  NotraSpinner,
  NotraStatusBadge,
} from "@/components/notra/primitives";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import type {
  BrandProfileField,
  BrandProfileRecord,
} from "@/lib/workspace/branding-service";
import type {
  BrandingDraftRecord,
  SearchSnippetRecord,
} from "@/lib/workspace/branding-evidence-service";
import type { ManualCaptureRecord } from "@/lib/workspace/captures-service";
import {
  analyzeBrandFreePromoTheme,
  buildVisualShowcaseCards,
  deriveReasonsToBelieve,
  type ReasonToBelieveItem,
  type VisualShowcaseItem,
} from "@/lib/workspace/branding-signals";
import {
  formatShortDate,
  formatUrlForDisplay,
  getStatusDisplay,
} from "@/lib/ui/labels";
import { formatRelativeTime } from "@/lib/utils";
import { asHomepageMessaging, asPaidAds } from "./adapters";
import { SafeExternalLink } from "./shared";
import {
  ManualCaptureSlotCard,
  type ManualCaptureSlotConfig,
} from "./manual-capture-slot";
import {
  BrandingDraftReviewPanel,
  BrandingEvidenceControls,
} from "./branding-evidence-panel";
import { LinkedSearchSnippetsCard } from "./branding-search-snippets";

const BRANDING_VISUAL_SLOTS: ManualCaptureSlotConfig[] = [
  {
    section: "branding",
    slotKey: "homepage_hero_screenshot",
    title: "Homepage Hero Screenshot",
    description:
      "Pin a full-width capture of the public homepage hero when automated previews are unavailable.",
    tag: "Hero Visual",
    accept: ".png,.jpg,.jpeg,.webp",
  },
  {
    section: "branding",
    slotKey: "brand_visual_reference",
    title: "Brand & Creative Visuals",
    description:
      "Pin ad creatives, color palette references, typography specimens, or campaign hero art.",
    tag: "Brand Visuals",
    accept: ".png,.jpg,.jpeg,.webp,.pdf",
  },
];

const PROFILE_FIELDS_META: Array<{
  key: BrandProfileField;
  label: string;
  placeholder: string;
}> = [
  {
    key: "valueProposition",
    label: "Brand Promise",
    placeholder: "Core brand promise, positioning angle, and primary differentiator...",
  },
  {
    key: "toneOfVoice",
    label: "Tone of Voice",
    placeholder: "Personality cues, vocabulary choices, and editorial cadence...",
  },
  {
    key: "targetAudience",
    label: "Likely Target Audience",
    placeholder: "Primary customer segments, personas, and life-stage triggers...",
  },
  {
    key: "visualGuidelines",
    label: "Visual Direction",
    placeholder: "Color cues, layout style, creative formats, and visual identity notes...",
  },
  {
    key: "editorialNotes",
    label: "Editorial Notes",
    placeholder: "Recurring themes, seasonal angles, and analyst observations...",
  },
];

function ShowcaseVisualFrame({
  card,
  onRequestPin,
}: {
  card: VisualShowcaseItem;
  onRequestPin: () => void;
}) {
  const [imgFailed, setImgFailed] = React.useState(false);

  React.useEffect(() => {
    setImgFailed(false);
  }, [card.imageUrl]);

  if (card.imageUrl && !imgFailed) {
    return (
      <div className="relative h-40 w-full overflow-hidden rounded-lg border border-border bg-muted/30">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={card.imageUrl}
          alt={card.title}
          onError={() => setImgFailed(true)}
          className="h-full w-full object-cover"
        />
        <span className="absolute top-2 left-2 rounded-full bg-background/90 backdrop-blur-xs border border-border/80 px-2 py-0.5 text-[10px] font-medium text-foreground">
          {card.isPinnedCapture ? "Pinned Visual" : card.kind === "ad_creative" ? "Ad Creative" : "Preview"}
        </span>
      </div>
    );
  }

  return (
    <div className="flex h-40 w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-muted/20 px-4 text-center">
      <div className="flex size-8 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground">
        <ImageIcon className="size-4" />
      </div>
      <div className="space-y-0.5">
        <p className="text-[11px] font-medium text-foreground">
          {card.kind === "homepage_hero"
            ? "No homepage screenshot pinned yet"
            : "Creative image preview unavailable"}
        </p>
        <p className="text-[10px] text-muted-foreground">
          Pin a screenshot or open the source link below to inspect visuals.
        </p>
      </div>
      <NotraButton
        type="button"
        size="sm"
        variant="secondary"
        onClick={onRequestPin}
      >
        <Camera className="size-3" />
        Pin Screenshot
      </NotraButton>
    </div>
  );
}

function ProvenanceBadge({
  isLocked,
  isInferred,
  hasCitations,
}: {
  isLocked: boolean;
  isInferred: boolean;
  hasCitations: boolean;
}) {
  if (isLocked) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800">
        <Lock className="size-2.5" />
        Human Curated
      </span>
    );
  }
  if (isInferred) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-[10px] font-medium text-violet-800">
        <Sparkles className="size-2.5" />
        Inferred
      </span>
    );
  }
  if (hasCitations) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-medium text-sky-800">
        Cited
      </span>
    );
  }
  return null;
}

export function BrandBrandingTab({
  projectId,
  brand,
  effectiveStartUrl,
  messagingObs,
  adsSnapshotObs,
  devMode,
  onOpenSettings,
}: {
  projectId: string;
  brand: BrandInput;
  effectiveStartUrl: string;
  messagingObs?: ObservationRecord;
  adsSnapshotObs?: ObservationRecord;
  devMode: boolean;
  onOpenSettings: () => void;
}) {
  const msgVal = asHomepageMessaging(messagingObs);
  const adsVal = asPaidAds(adsSnapshotObs);
  const monitoredUrl = msgVal.finalUrl || msgVal.sourceUrl || effectiveStartUrl;

  const [profile, setProfile] = React.useState<BrandProfileRecord | null>(null);
  const [formValues, setFormValues] = React.useState<
    Record<BrandProfileField, string>
  >({
    targetAudience: "",
    valueProposition: "",
    toneOfVoice: "",
    visualGuidelines: "",
    editorialNotes: "",
  });
  const [lockedFields, setLockedFields] = React.useState<BrandProfileField[]>([]);
  const [editableRtbs, setEditableRtbs] = React.useState<ReasonToBelieveItem[]>([]);
  const [editMode, setEditMode] = React.useState(false);

  const [brandingCaptures, setBrandingCaptures] = React.useState<
    ManualCaptureRecord[]
  >([]);
  const [showPinDrawer, setShowPinDrawer] = React.useState(false);

  const [searchSnippets, setSearchSnippets] = React.useState<SearchSnippetRecord[]>(
    []
  );
  const [loadingSnippets, setLoadingSnippets] = React.useState(true);

  const [drafts, setDrafts] = React.useState<BrandingDraftRecord[]>([]);
  const [importDraftOpen, setImportDraftOpen] = React.useState(false);

  const [loadingProfile, setLoadingProfile] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [drafting, setDrafting] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null);

  const syncProfileState = React.useCallback((p: BrandProfileRecord) => {
    setProfile(p);
    setFormValues({
      targetAudience: p.targetAudience || "",
      valueProposition: p.valueProposition || "",
      toneOfVoice: p.toneOfVoice || "",
      visualGuidelines: p.visualGuidelines || "",
      editorialNotes: p.editorialNotes || "",
    });
    setLockedFields(p.lockedFields || []);
    setEditableRtbs(p.reasonsToBelieve || []);
  }, []);

  const loadProfile = React.useCallback(async () => {
    setLoadingProfile(true);
    setErrorMessage(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/profile`
      );
      if (res.ok) {
        const json = await res.json();
        syncProfileState(json.profile as BrandProfileRecord);
      }
    } finally {
      setLoadingProfile(false);
    }
  }, [projectId, brand.id, syncProfileState]);

  const loadBrandingCaptures = React.useCallback(async () => {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/captures?section=branding`
    );
    if (res.ok) {
      const json = await res.json();
      setBrandingCaptures(Array.isArray(json.captures) ? json.captures : []);
    }
  }, [projectId, brand.id]);

  const loadSearchSnippets = React.useCallback(async () => {
    setLoadingSnippets(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/branding/search-snippets`
      );
      if (res.ok) {
        const json = await res.json();
        setSearchSnippets(Array.isArray(json.snippets) ? json.snippets : []);
      }
    } finally {
      setLoadingSnippets(false);
    }
  }, [projectId, brand.id]);

  const loadDrafts = React.useCallback(async () => {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/branding/drafts`
    );
    if (res.ok) {
      const json = await res.json();
      setDrafts(Array.isArray(json.drafts) ? json.drafts : []);
    }
  }, [projectId, brand.id]);

  React.useEffect(() => {
    setStatusMessage(null);
    setEditMode(false);
    setImportDraftOpen(false);
    void Promise.all([
      loadProfile(),
      loadBrandingCaptures(),
      loadSearchSnippets(),
      loadDrafts(),
    ]);
  }, [loadProfile, loadBrandingCaptures, loadSearchSnippets, loadDrafts]);

  // Derived editorial signals (boilerplate-free, deterministic)
  const autoReasonsToBelieve = React.useMemo(
    () =>
      deriveReasonsToBelieve({
        messagingObs,
        messagingVal: msgVal,
        adsSnapshotObs,
        adsVal,
        effectiveStartUrl,
      }),
    [messagingObs, msgVal, adsSnapshotObs, adsVal, effectiveStartUrl]
  );

  const displayedReasons =
    profile && profile.reasonsToBelieve.length > 0
      ? profile.reasonsToBelieve
      : autoReasonsToBelieve;

  const showcaseCards = React.useMemo(() => {
    const autoCards = buildVisualShowcaseCards({
      brandName: brand.name,
      effectiveStartUrl,
      messagingObs,
      messagingVal: msgVal,
      adsSnapshotObs,
      adsVal,
      pinnedBrandingCaptures: brandingCaptures,
    });
    if (profile && profile.showcaseItems.length > 0) {
      const existingIds = new Set(profile.showcaseItems.map((s) => s.id));
      const extras = autoCards.filter((c) => !existingIds.has(c.id));
      return [...profile.showcaseItems, ...extras].slice(0, 3);
    }
    return autoCards;
  }, [
    brand.name,
    effectiveStartUrl,
    messagingObs,
    msgVal,
    adsSnapshotObs,
    adsVal,
    brandingCaptures,
    profile,
  ]);

  const freeThemePilot = React.useMemo(
    () =>
      analyzeBrandFreePromoTheme({
        messagingObs,
        messagingVal: msgVal,
        adsSnapshotObs,
        adsVal,
      }),
    [messagingObs, msgVal, adsSnapshotObs, adsVal]
  );

  const pendingDraftCount = drafts.filter((d) => d.status === "pending").length;

  function handleFieldChange(field: BrandProfileField, value: string) {
    setFormValues((prev) => ({ ...prev, [field]: value }));
    setLockedFields((prev) => (prev.includes(field) ? prev : [...prev, field]));
    setStatusMessage(null);
  }

  function toggleLock(field: BrandProfileField) {
    setLockedFields((prev) =>
      prev.includes(field) ? prev.filter((f) => f !== field) : [...prev, field]
    );
    setStatusMessage(null);
  }

  function startEditMode() {
    if (profile) {
      syncProfileState(profile);
      setEditableRtbs(
        profile.reasonsToBelieve.length > 0
          ? profile.reasonsToBelieve
          : autoReasonsToBelieve
      );
    }
    setStatusMessage(null);
    setErrorMessage(null);
    setEditMode(true);
  }

  async function handleSaveProfile(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const cleanedRtbs = editableRtbs.filter(
        (r) => r.claim.trim().length > 0 && r.sourceUrl.trim().length > 0
      );
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/profile`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            ...formValues,
            lockedFields,
            autoLockEditedFields: false,
            reasonsToBelieve: cleanedRtbs,
          }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not save brand positioning");
      syncProfileState(json.profile as BrandProfileRecord);
      setEditMode(false);
      setStatusMessage("Brand positioning saved.");
      void loadDrafts();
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
      syncProfileState(json.profile as BrandProfileRecord);

      if (!json.hadCaptures) {
        setStatusMessage(
          "No captured website or Meta ad snapshot found yet. Click Refresh Data first."
        );
      } else if (
        json.updatedFields.length === 0 &&
        json.skippedLockedFields.length > 0
      ) {
        setStatusMessage(
          "All fields are human-locked — no fields were overwritten. Unlock a field in Edit mode to refresh it."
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
      void loadDrafts();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Draft failed");
    } finally {
      setDrafting(false);
    }
  }

  function getFieldCitations(field: BrandProfileField) {
    return (profile?.draftSources || []).filter((s) => s.field === field);
  }

  function isFieldInferred(field: BrandProfileField): boolean {
    const cits = getFieldCitations(field);
    if (cits.some((c) => c.inferred)) return true;
    // Target Audience and Tone of Voice are inherently interpretive when auto-drafted
    if (
      !lockedFields.includes(field) &&
      (field === "targetAudience" || field === "toneOfVoice") &&
      Boolean(profile?.[field])
    ) {
      return true;
    }
    return false;
  }

  const heroPromise =
    profile?.valueProposition?.trim() ||
    (messagingObs?.status === "ok" ? msgVal.h1Claims[0] || msgVal.title || "" : "");
  const promiseIsFallback = !profile?.valueProposition?.trim() && Boolean(heroPromise);

  return (
    <div className="space-y-6">
      {/* =================================================================
       * 1. Editorial Brand Positioning Dossier (Read-First, Edit on Demand)
       * ================================================================= */}
      <section className="rounded-xl border border-border bg-card p-5 space-y-5 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-base font-semibold tracking-tight text-foreground">
                Brand Positioning Dossier
              </h3>
              {messagingObs && (
                <NotraStatusBadge
                  status={getStatusDisplay(messagingObs.status, devMode).badgeStatus}
                  label={getStatusDisplay(messagingObs.status, devMode).label}
                />
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              Grounded editorial positioning for {brand.name} · Monitored page:{" "}
              <SafeExternalLink
                href={monitoredUrl}
                className="font-medium text-foreground hover:underline inline-flex items-center gap-1"
              >
                {formatUrlForDisplay(monitoredUrl)}
                <ExternalLink className="size-3" />
              </SafeExternalLink>
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <BrandingEvidenceControls
              projectId={projectId}
              brandId={brand.id}
              brandDomain={brand.domain}
              pendingCount={pendingDraftCount}
              importOpen={importDraftOpen}
              onToggleImport={() => setImportDraftOpen((v) => !v)}
            />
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
              Draft from Capture
            </NotraButton>
            {!editMode ? (
              <NotraButton
                type="button"
                variant="primary"
                size="sm"
                disabled={loadingProfile}
                onClick={startEditMode}
              >
                <Pencil className="size-3.5" />
                Edit
              </NotraButton>
            ) : (
              <NotraButton
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setEditMode(false)}
              >
                <X className="size-3.5" />
                Cancel
              </NotraButton>
            )}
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

        {/* Cited Draft Import & Pending Review Gate */}
        <BrandingDraftReviewPanel
          projectId={projectId}
          brandId={brand.id}
          profile={profile}
          drafts={drafts}
          importOpen={importDraftOpen}
          devMode={devMode}
          onCloseImport={() => setImportDraftOpen(false)}
          onDraftsChanged={loadDrafts}
          onProfileUpdated={(updated) => syncProfileState(updated)}
        />

        {messagingObs && messagingObs.status !== "ok" && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3.5 text-xs text-amber-950 flex flex-wrap items-center justify-between gap-2">
            <span>
              {devMode
                ? messagingObs.warnings.join(" ") ||
                  messagingObs.error?.message ||
                  `Homepage status: ${messagingObs.status}`
                : `${brand.name}'s public webpage returned an incomplete read. You can set an alternate public Start URL in Brand Settings or pin screenshots manually below.`}
            </span>
            <NotraButton size="sm" variant="secondary" onClick={onOpenSettings}>
              Edit Start URL
            </NotraButton>
          </div>
        )}

        {loadingProfile ? (
          <p className="text-xs text-muted-foreground">
            Loading brand positioning dossier...
          </p>
        ) : !editMode ? (
          /* ---------------- READ-FIRST EDITORIAL DOSSIER ---------------- */
          <div className="space-y-5">
            {/* Lead Card: Brand Promise */}
            <div className="rounded-xl border border-border/90 bg-gradient-to-br from-muted/30 via-background to-background p-5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Brand Promise
                </span>
                <ProvenanceBadge
                  isLocked={lockedFields.includes("valueProposition")}
                  isInferred={
                    !promiseIsFallback && isFieldInferred("valueProposition")
                  }
                  hasCitations={
                    promiseIsFallback ||
                    getFieldCitations("valueProposition").length > 0
                  }
                />
              </div>

              {heroPromise ? (
                <p className="text-base font-medium leading-relaxed text-foreground">
                  {heroPromise}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground italic">
                  No brand promise recorded yet. Click Draft from Capture, Import Cited Draft, or Edit to define {brand.name}&apos;s core promise.
                </p>
              )}

              {promiseIsFallback && monitoredUrl ? (
                <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground pt-1">
                  <span>Direct homepage headline:</span>
                  <SafeExternalLink
                    href={monitoredUrl}
                    className="inline-flex items-center gap-0.5 text-indigo-700 hover:underline"
                  >
                    {formatUrlForDisplay(monitoredUrl)}
                    <ExternalLink className="size-2.5" />
                  </SafeExternalLink>
                  {msgVal.capturedAt && (
                    <span>· {formatShortDate(msgVal.capturedAt)}</span>
                  )}
                </div>
              ) : (
                getFieldCitations("valueProposition").length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px] text-muted-foreground">
                    <span>Sources:</span>
                    {getFieldCitations("valueProposition").map((src, i) => (
                      <SafeExternalLink
                        key={`${src.url}-${i}`}
                        href={src.url}
                        className="inline-flex items-center gap-0.5 text-indigo-700 hover:underline"
                      >
                        {src.label}
                        {src.capturedAt && ` (${formatShortDate(src.capturedAt)})`}
                        <ExternalLink className="size-2.5" />
                      </SafeExternalLink>
                    ))}
                  </div>
                )
              )}
            </div>

            {/* Tone of Voice & Likely Target Audience */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-xl border border-border bg-background p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    <MessageSquareQuote className="size-3.5 text-indigo-600" />
                    Tone of Voice
                  </div>
                  <ProvenanceBadge
                    isLocked={lockedFields.includes("toneOfVoice")}
                    isInferred={isFieldInferred("toneOfVoice")}
                    hasCitations={getFieldCitations("toneOfVoice").length > 0}
                  />
                </div>
                {profile?.toneOfVoice ? (
                  <p className="text-xs leading-relaxed text-foreground whitespace-pre-wrap">
                    {profile.toneOfVoice}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground italic">
                    Not yet analyzed. Use Draft from Capture or Edit to summarize voice, vocabulary, and promotional cadence.
                  </p>
                )}
                {getFieldCitations("toneOfVoice").length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-1 text-[10px] text-muted-foreground">
                    {getFieldCitations("toneOfVoice").map((src, i) => (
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

              <div className="rounded-xl border border-border bg-background p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    <Users className="size-3.5 text-indigo-600" />
                    Likely Target Audience
                  </div>
                  <ProvenanceBadge
                    isLocked={lockedFields.includes("targetAudience")}
                    isInferred={isFieldInferred("targetAudience")}
                    hasCitations={getFieldCitations("targetAudience").length > 0}
                  />
                </div>
                {profile?.targetAudience ? (
                  <p className="text-xs leading-relaxed text-foreground whitespace-pre-wrap">
                    {profile.targetAudience}
                  </p>
                ) : (
                  <p className="text-xs text-muted-foreground italic">
                    Not yet inferred. Audience cues are derived from captured homepage copy and active ad messaging.
                  </p>
                )}
                {getFieldCitations("targetAudience").length > 0 && (
                  <div className="flex flex-wrap gap-2 pt-1 text-[10px] text-muted-foreground">
                    {getFieldCitations("targetAudience").map((src, i) => (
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
            </div>

            {/* 2 to 3 Cited Reasons to Believe (replaces noisy raw H2 pillars) */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Cited Reasons to Believe
                </h4>
                <span className="text-[11px] text-muted-foreground">
                  {displayedReasons.length} proof{" "}
                  {displayedReasons.length === 1 ? "point" : "points"} · boilerplate filtered
                </span>
              </div>

              {displayedReasons.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No cited proof points extracted yet. Refresh Data or add curated proof points in Edit mode.
                </p>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  {displayedReasons.slice(0, 3).map((rtb, index) => (
                    <div
                      key={rtb.id || index}
                      className="rounded-xl border border-border bg-background p-3.5 flex flex-col justify-between gap-2.5"
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-indigo-700">
                            Proof #{index + 1}
                          </span>
                          {rtb.inferred ? (
                            <span className="rounded-full border border-violet-200 bg-violet-50 px-1.5 py-0.2 text-[9px] font-medium text-violet-800">
                              Inferred
                            </span>
                          ) : (
                            <span className="rounded-full border border-sky-200 bg-sky-50 px-1.5 py-0.2 text-[9px] font-medium text-sky-800">
                              Cited
                            </span>
                          )}
                        </div>
                        <p className="text-xs font-medium leading-relaxed text-foreground">
                          {rtb.claim}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-1.5 pt-2 border-t border-border/60 text-[10px] text-muted-foreground">
                        <SafeExternalLink
                          href={rtb.sourceUrl}
                          className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline truncate max-w-[160px]"
                        >
                          {rtb.sourceLabel}
                          <ExternalLink className="size-2.5 shrink-0" />
                        </SafeExternalLink>
                        {rtb.capturedAt && (
                          <span>{formatShortDate(rtb.capturedAt)}</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Secondary Visual Direction & Editorial Notes (compact read strip) */}
            {(profile?.visualGuidelines || profile?.editorialNotes) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                {profile.visualGuidelines && (
                  <div className="rounded-lg border border-border/70 bg-muted/20 p-3.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Visual Direction
                      </span>
                      <ProvenanceBadge
                        isLocked={lockedFields.includes("visualGuidelines")}
                        isInferred={isFieldInferred("visualGuidelines")}
                        hasCitations={
                          getFieldCitations("visualGuidelines").length > 0
                        }
                      />
                    </div>
                    <p className="text-xs text-foreground leading-relaxed whitespace-pre-wrap">
                      {profile.visualGuidelines}
                    </p>
                  </div>
                )}
                {profile.editorialNotes && (
                  <div className="rounded-lg border border-border/70 bg-muted/20 p-3.5 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Editorial Notes
                      </span>
                      <ProvenanceBadge
                        isLocked={lockedFields.includes("editorialNotes")}
                        isInferred={isFieldInferred("editorialNotes")}
                        hasCitations={
                          getFieldCitations("editorialNotes").length > 0
                        }
                      />
                    </div>
                    <p className="text-xs text-foreground leading-relaxed whitespace-pre-wrap">
                      {profile.editorialNotes}
                    </p>
                  </div>
                )}
              </div>
            )}

            {profile?.updatedAt && (
              <div className="text-[11px] text-muted-foreground pt-2 border-t border-border/60">
                Dossier last updated {formatRelativeTime(profile.updatedAt)}
              </div>
            )}
          </div>
        ) : (
          /* ---------------- ON-DEMAND EDIT MODE ---------------- */
          <form onSubmit={handleSaveProfile} className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {PROFILE_FIELDS_META.map((fieldMeta, idx) => {
                const isLocked = lockedFields.includes(fieldMeta.key);
                const isFullWidth = idx === 0 || idx === PROFILE_FIELDS_META.length - 1;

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
                            ? "Protected from capture drafts and agent proposals. Click to unlock."
                            : "Unlocked. Click to lock."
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
                      rows={idx === 0 ? 2 : 3}
                      value={formValues[fieldMeta.key]}
                      onChange={(e) =>
                        handleFieldChange(fieldMeta.key, e.target.value)
                      }
                      placeholder={fieldMeta.placeholder}
                      className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs leading-relaxed focus:outline-none focus:ring-2 focus:ring-primary/20"
                    />
                  </div>
                );
              })}
            </div>

            {/* Editable Cited Reasons to Believe */}
            <div className="rounded-xl border border-border bg-muted/15 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">
                  Cited Reasons to Believe (up to 3)
                </span>
                {editableRtbs.length < 3 && (
                  <NotraButton
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      setEditableRtbs((prev) => [
                        ...prev,
                        {
                          id: `rtb-custom-${Date.now()}`,
                          claim: "",
                          sourceLabel: "Homepage",
                          sourceUrl: monitoredUrl,
                          capturedAt: new Date().toISOString().slice(0, 10),
                          inferred: false,
                        },
                      ])
                    }
                  >
                    <Plus className="size-3" />
                    Add Proof Point
                  </NotraButton>
                )}
              </div>

              {editableRtbs.map((rtb, idx) => (
                <div
                  key={rtb.id || idx}
                  className="grid grid-cols-1 md:grid-cols-12 gap-2 items-start rounded-lg border border-border bg-card p-2.5"
                >
                  <input
                    value={rtb.claim}
                    onChange={(e) =>
                      setEditableRtbs((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, claim: e.target.value } : item
                        )
                      )
                    }
                    placeholder="Cited proof point..."
                    className="md:col-span-6 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs"
                  />
                  <input
                    value={rtb.sourceLabel}
                    onChange={(e) =>
                      setEditableRtbs((prev) =>
                        prev.map((item, i) =>
                          i === idx
                            ? { ...item, sourceLabel: e.target.value }
                            : item
                        )
                      )
                    }
                    placeholder="Source label"
                    className="md:col-span-2 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs"
                  />
                  <input
                    value={rtb.sourceUrl}
                    onChange={(e) =>
                      setEditableRtbs((prev) =>
                        prev.map((item, i) =>
                          i === idx
                            ? { ...item, sourceUrl: e.target.value }
                            : item
                        )
                      )
                    }
                    placeholder="https://..."
                    className="md:col-span-3 rounded-md border border-input bg-background px-2.5 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setEditableRtbs((prev) => prev.filter((_, i) => i !== idx))
                    }
                    title="Remove proof point"
                    className="md:col-span-1 inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-rose-50 hover:text-rose-700 cursor-pointer"
                  >
                    <Trash2 className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-border/60">
              <NotraButton
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setEditMode(false)}
              >
                Cancel
              </NotraButton>
              <NotraButton
                type="submit"
                variant="primary"
                size="sm"
                disabled={saving}
              >
                {saving ? <NotraSpinner /> : <Check className="size-3.5" />}
                Save Positioning
              </NotraButton>
            </div>
          </form>
        )}
      </section>

      {/* =================================================================
       * 2. Visual Branding & Copy Showcase Gallery (1 Hero + 2 Active Ads)
       * ================================================================= */}
      <section className="rounded-xl border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Visual Branding &amp; Copy Showcase
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Side-by-side audit pairing {brand.name}&apos;s Homepage Hero with up to 2 distinct active Meta ad creatives.
            </p>
          </div>
          <NotraButton
            type="button"
            size="sm"
            variant={showPinDrawer ? "primary" : "secondary"}
            onClick={() => setShowPinDrawer((v) => !v)}
          >
            <Camera className="size-3.5" />
            {showPinDrawer ? "Hide Visual Pin Slots" : "Pin Visuals"}
            {brandingCaptures.length > 0 && (
              <span className="ml-0.5 rounded-full bg-muted px-1.5 py-0.2 text-[10px] text-foreground">
                {brandingCaptures.length}
              </span>
            )}
          </NotraButton>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {showcaseCards.map((card) => (
            <article
              key={card.id}
              className="rounded-xl border border-border bg-background p-4 flex flex-col justify-between gap-3.5"
            >
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {card.title}
                  </span>
                  {card.variantCount && card.variantCount > 1 && (
                    <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                      {card.variantCount} variants
                    </span>
                  )}
                </div>

                <ShowcaseVisualFrame
                  card={card}
                  onRequestPin={() => setShowPinDrawer(true)}
                />

                {/* Verbatim Signature Phrase */}
                <div className="space-y-1">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Verbatim Signature Phrase
                  </div>
                  <blockquote className="rounded-lg border-l-2 border-indigo-400 bg-muted/25 px-3 py-2 text-xs font-medium text-foreground leading-relaxed">
                    &ldquo;{card.signaturePhrase}&rdquo;
                  </blockquote>
                </div>

                {/* Visual Cue */}
                <div className="space-y-0.5">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Visual Cue
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {card.visualCue}
                  </p>
                </div>

                {/* What it suggests */}
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                      What It Suggests
                    </span>
                    {card.inferred && (
                      <span className="rounded-full border border-violet-200 bg-violet-50 px-1.5 py-0.2 text-[9px] font-medium text-violet-800">
                        Inferred
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-foreground leading-relaxed">
                    {card.takeaway}
                  </p>
                </div>
              </div>

              {/* Dated Clickable Source Link */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 border-t border-border/70 text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  {card.sourceUrl ? (
                    <SafeExternalLink
                      href={card.sourceUrl}
                      className="inline-flex items-center gap-1 font-medium text-indigo-700 hover:underline"
                    >
                      {card.sourceLabel}
                      <ExternalLink className="size-3" />
                    </SafeExternalLink>
                  ) : (
                    <span className="text-muted-foreground">
                      {card.sourceLabel}
                    </span>
                  )}
                  {card.landingUrl && card.landingUrl !== card.sourceUrl && (
                    <SafeExternalLink
                      href={card.landingUrl}
                      className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground hover:underline"
                    >
                      Landing Page
                      <ExternalLink className="size-2.5" />
                    </SafeExternalLink>
                  )}
                </div>
                {card.capturedAt && (
                  <span className="text-[10px] text-muted-foreground">
                    {formatShortDate(card.capturedAt)}
                  </span>
                )}
              </div>
            </article>
          ))}

          {showcaseCards.length < 3 && (
            <div className="rounded-xl border border-dashed border-border bg-muted/15 p-5 flex flex-col items-center justify-center text-center gap-2">
              <p className="text-xs font-medium text-foreground">
                Active Ad Creative Slots
              </p>
              <p className="text-[11px] text-muted-foreground max-w-xs leading-relaxed">
                Import a Meta Ad Library snapshot in the Campaigns tab to pair up to 2 distinct active ads alongside {brand.name}&apos;s Homepage Hero.
              </p>
            </div>
          )}
        </div>

        {/* Manual Brand Visual Upload / Pin Slots (section="branding") */}
        {showPinDrawer && (
          <div className="rounded-xl border border-border bg-muted/20 p-4 space-y-3 pt-3">
            <div className="text-xs font-semibold text-foreground">
              Pin Branding Screenshots &amp; Visual References
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
              {BRANDING_VISUAL_SLOTS.map((slot) => (
                <ManualCaptureSlotCard
                  key={slot.slotKey}
                  projectId={projectId}
                  brandId={brand.id}
                  slot={slot}
                  captures={brandingCaptures.filter(
                    (c) => c.section === "branding" && c.slotKey === slot.slotKey
                  )}
                  onChanged={loadBrandingCaptures}
                />
              ))}
            </div>
          </div>
        )}
      </section>

      {/* =================================================================
       * 3. Honest Promo Theme Pilot: "free"
       * ================================================================= */}
      <section className="rounded-xl border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <Tag className="size-4 text-emerald-600" />
              <h3 className="text-sm font-semibold text-foreground">
                Promo Theme Pilot: &ldquo;free&rdquo;
              </h3>
              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-800">
                Deterministic Signal
              </span>
            </div>
            <p className="text-xs text-muted-foreground">
              Tracks explicit zero-fee claims ({freeThemePilot.tokensMonitored.join(", ")}) while excluding boilerplate footers, duplicate ad variants, and welcome bonuses like 100 € / 150 €.
            </p>
          </div>
        </div>

        {/* Strictly separated Page vs. Unique Creative Counts */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          <div className="rounded-xl border border-border bg-background p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Matching / Eligible Pages
              </span>
              <span className="text-sm font-semibold tabular-nums text-foreground">
                {freeThemePilot.pages.matchingCount} /{" "}
                {freeThemePilot.pages.eligibleCount}
              </span>
            </div>

            {freeThemePilot.pages.items.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {freeThemePilot.pages.eligibleCount === 0
                  ? "No eligible captured webpage text available yet."
                  : "No non-boilerplate \"free\" claims detected on captured pages."}
              </p>
            ) : (
              <div className="space-y-2">
                {freeThemePilot.pages.items.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-lg border border-border/80 bg-muted/15 p-3 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1">
                        {item.matchedTerms.map((term) => (
                          <span
                            key={term}
                            className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.2 text-[10px] font-semibold text-emerald-800"
                          >
                            {term}
                          </span>
                        ))}
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                        {item.capturedAt && (
                          <span>{formatShortDate(item.capturedAt)}</span>
                        )}
                        {item.sourceUrl && (
                          <SafeExternalLink
                            href={item.sourceUrl}
                            className="inline-flex items-center gap-0.5 font-medium text-indigo-700 hover:underline"
                          >
                            Source <ExternalLink className="size-2.5" />
                          </SafeExternalLink>
                        )}
                      </div>
                    </div>

                    <p className="text-xs text-foreground leading-relaxed">
                      &ldquo;{item.excerpt}&rdquo;
                    </p>

                    {item.conditions.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <span className="text-[10px] font-medium text-amber-800">
                          Conditions attached:
                        </span>
                        {item.conditions.map((cond, idx) => (
                          <span
                            key={idx}
                            className="rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-900"
                          >
                            {cond}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="rounded-xl border border-border bg-background p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Unique Active Creatives
              </span>
              <span className="text-sm font-semibold tabular-nums text-foreground">
                {freeThemePilot.creatives.matchingCount} /{" "}
                {freeThemePilot.creatives.eligibleCount}
              </span>
            </div>

            {freeThemePilot.creatives.rawSavedAdCount > 0 && (
              <p className="text-[11px] text-muted-foreground">
                {freeThemePilot.creatives.uniqueCreativeCount} unique creative
                {freeThemePilot.creatives.uniqueCreativeCount === 1 ? "" : "s"}{" "}
                analyzed from {freeThemePilot.creatives.rawSavedAdCount} saved ads
                {freeThemePilot.creatives.duplicateVariantsCollapsed > 0
                  ? ` (${freeThemePilot.creatives.duplicateVariantsCollapsed} duplicate variant${freeThemePilot.creatives.duplicateVariantsCollapsed === 1 ? "" : "s"} collapsed)`
                  : ""}
                {freeThemePilot.creatives.unreadableMediaCount > 0
                  ? ` · ${freeThemePilot.creatives.unreadableMediaCount} media-only excluded from text denominator`
                  : ""}
                .
              </p>
            )}

            {freeThemePilot.creatives.items.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {freeThemePilot.creatives.eligibleCount === 0
                  ? "No readable imported Meta ad creatives available yet."
                  : "No matching \"free\" claims found among readable unique creatives."}
              </p>
            ) : (
              <div className="space-y-2">
                {freeThemePilot.creatives.items.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-lg border border-border/80 bg-muted/15 p-3 space-y-1.5"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex flex-wrap items-center gap-1">
                        {item.matchedTerms.map((term) => (
                          <span
                            key={term}
                            className="rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.2 text-[10px] font-semibold text-emerald-800"
                          >
                            {term}
                          </span>
                        ))}
                        {item.variantCount && item.variantCount > 1 && (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            {item.variantCount} variants (counted once)
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                        {item.capturedAt && (
                          <span>{formatShortDate(item.capturedAt)}</span>
                        )}
                        {item.sourceUrl && (
                          <SafeExternalLink
                            href={item.sourceUrl}
                            className="inline-flex items-center gap-0.5 font-medium text-indigo-700 hover:underline"
                          >
                            View Ad <ExternalLink className="size-2.5" />
                          </SafeExternalLink>
                        )}
                      </div>
                    </div>

                    <p className="text-xs text-foreground leading-relaxed">
                      &ldquo;{item.excerpt}&rdquo;
                    </p>

                    {item.conditions.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <span className="text-[10px] font-medium text-amber-800">
                          Conditions attached:
                        </span>
                        {item.conditions.map((cond, idx) => (
                          <span
                            key={idx}
                            className="rounded-md border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] text-amber-900"
                          >
                            {cond}
                          </span>
                        ))}
                      </div>
                    )}

                    {item.captionOnlyNote && (
                      <p className="text-[10px] text-muted-foreground italic">
                        {item.captionOnlyNote}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Honest Unreadable Media / Video Asset Disclosure */}
            {freeThemePilot.creatives.unreadableAssets.length > 0 && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 space-y-1.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-900">
                  <VideoOff className="size-3.5 text-amber-700" />
                  Unreadable Media / Video Assets (
                  {freeThemePilot.creatives.unreadableAssets.length})
                </div>
                <p className="text-[11px] text-amber-900/90">
                  These creatives contain no extractable copy in the snapshot and are excluded from text counts until reviewed manually:
                </p>
                <ul className="space-y-1">
                  {freeThemePilot.creatives.unreadableAssets.map((asset) => (
                    <li
                      key={asset.id}
                      className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-amber-950"
                    >
                      <span>
                        {asset.title} — {asset.reason}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        {asset.capturedAt && (
                          <span className="text-[10px] text-amber-800">
                            {formatShortDate(asset.capturedAt)}
                          </span>
                        )}
                        {asset.sourceUrl && (
                          <SafeExternalLink
                            href={asset.sourceUrl}
                            className="inline-flex items-center gap-0.5 font-medium text-indigo-800 hover:underline"
                          >
                            Inspect <ExternalLink className="size-2.5" />
                          </SafeExternalLink>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-start gap-2 rounded-lg bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
          <AlertTriangle className="size-3.5 shrink-0 mt-0.5 text-muted-foreground" />
          <span>{freeThemePilot.methodologyCaveat}</span>
        </div>
      </section>

      {/* =================================================================
       * 4. Linked Search Snippets (replaces static Search Summary)
       * ================================================================= */}
      <LinkedSearchSnippetsCard
        projectId={projectId}
        brandId={brand.id}
        brandName={brand.name}
        metaDescriptionFallback={
          messagingObs?.status === "ok" ? msgVal.metaDescription : null
        }
        monitoredUrl={monitoredUrl}
        snippets={searchSnippets}
        loading={loadingSnippets}
        onChanged={loadSearchSnippets}
      />
    </div>
  );
}
