import { Dialog } from "@base-ui/react/dialog";
import {
  type BrandInput,
  type BrandOverrides,
  CAPABILITY_LABELS,
  type CapabilityId,
  formatRelativeTime,
  formatUsd,
  getStatusDisplay,
  type ObservationRecord,
} from "@perca/core/shared";
import {
  AlertTriangle,
  Check,
  Code2,
  ExternalLink,
  Lock,
  Pin,
  X,
} from "lucide-react";
import * as React from "react";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../lib/api-client";
import {
  NotraButton,
  NotraSeparator,
  NotraSpinner,
  NotraStatusBadge,
} from "../notra/primitives";
import { SafeExternalLink } from "./brand-tabs/shared";

type DossierFieldKey =
  "legalEntityId" | "offerUrls" | "metaPageId" | "appleAppId" | "googlePlayId";

interface DossierBaseline {
  legalEntityId: string | null;
  offerUrls: string[];
  metaPageId: string | null;
  appleAppId: string | null;
  googlePlayId: string | null;
}

function extractDossierBaseline(brand: BrandInput | null): DossierBaseline {
  if (!brand) {
    return {
      legalEntityId: null,
      offerUrls: [],
      metaPageId: null,
      appleAppId: null,
      googlePlayId: null,
    };
  }
  return {
    legalEntityId: brand.overrides.legalEntityId?.trim() || null,
    offerUrls: [...(brand.overrides.offerUrls || [])],
    metaPageId: brand.overrides.metaPageId?.trim() || null,
    appleAppId: brand.overrides.appleAppId?.trim() || null,
    googlePlayId: brand.overrides.googlePlayId?.trim() || null,
  };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function resolveConcreteWorkspaceId(
  workspaceId: string | null | undefined,
): string | null {
  if (workspaceId !== undefined) {
    const trimmed = workspaceId?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }
  return getActiveWorkspaceId()?.trim() || null;
}

export interface BrandDossierDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId?: string | null;
  projectId: string;
  brand: BrandInput | null;
  observations: ObservationRecord[];
  focusCapability?: string;
  /** Default-deny: must be explicitly `true` (owner/editor) to save brand overrides. */
  canWrite?: boolean;
  devMode?: boolean;
  onOverridesSaved?: () => Promise<void> | void;
  /** Optional fetch override for tests. */
  fetch?: typeof globalThis.fetch;
}

export function BrandDossierDrawer({
  open,
  onOpenChange,
  workspaceId,
  projectId,
  brand,
  observations,
  focusCapability,
  canWrite = false,
  devMode = false,
  onOverridesSaved,
  fetch: customFetch,
}: BrandDossierDrawerProps) {
  const resolvedWorkspaceId = resolveConcreteWorkspaceId(workspaceId);
  const scopeKey = `${resolvedWorkspaceId ?? "__unbound__"}::${projectId}::${brand?.id ?? "__none__"}`;

  const [legalEntityId, setLegalEntityId] = React.useState(
    brand?.overrides.legalEntityId || "",
  );
  const [offerUrlsText, setOfferUrlsText] = React.useState(
    (brand?.overrides.offerUrls || []).join("\n"),
  );
  const [metaPageId, setMetaPageId] = React.useState(
    brand?.overrides.metaPageId || "",
  );
  const [appleAppId, setAppleAppId] = React.useState(
    brand?.overrides.appleAppId || "",
  );
  const [googlePlayId, setGooglePlayId] = React.useState(
    brand?.overrides.googlePlayId || "",
  );
  const [saving, setSaving] = React.useState(false);
  const [saveMessage, setSaveMessage] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [expandedJson, setExpandedJson] = React.useState<
    Record<string, boolean>
  >({});

  // P0.9: Separate identity/open resets from same-ID brand refreshes so
  // refetches NEVER abort in-flight saves or clobber unsaved edits!
  const dirtyFieldsRef = React.useRef<Set<DossierFieldKey>>(new Set());
  const baselineRef = React.useRef<DossierBaseline>(
    extractDossierBaseline(brand),
  );
  const lastScopeKeyRef = React.useRef(scopeKey);
  const lastOpenRef = React.useRef(open);
  const latestBrandRef = React.useRef(brand);
  latestBrandRef.current = brand;

  const requestGenRef = React.useRef(0);
  const isMountedRef = React.useRef(true);
  const inFlightRef = React.useRef(false);
  const abortControllerRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestGenRef.current += 1;
    };
  }, []);

  // Effect 1 (P0.9): Reset form draft, abort in-flight saves, and clear JSON expansion
  // ONLY on actual scope/identity change or drawer open/close transition.
  React.useEffect(() => {
    const scopeChanged = lastScopeKeyRef.current !== scopeKey;
    const openChanged = lastOpenRef.current !== open;
    if (!scopeChanged && !openChanged) {
      return;
    }
    lastScopeKeyRef.current = scopeKey;
    lastOpenRef.current = open;

    const currentBrand = latestBrandRef.current;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    requestGenRef.current += 1;
    inFlightRef.current = false;
    dirtyFieldsRef.current = new Set();
    baselineRef.current = extractDossierBaseline(currentBrand);

    setSaving(false);
    setSaveMessage(null);
    setSaveError(null);
    setExpandedJson({});

    if (currentBrand) {
      setLegalEntityId(currentBrand.overrides.legalEntityId || "");
      setOfferUrlsText((currentBrand.overrides.offerUrls || []).join("\n"));
      setMetaPageId(currentBrand.overrides.metaPageId || "");
      setAppleAppId(currentBrand.overrides.appleAppId || "");
      setGooglePlayId(currentBrand.overrides.googlePlayId || "");
    } else {
      setLegalEntityId("");
      setOfferUrlsText("");
      setMetaPageId("");
      setAppleAppId("");
      setGooglePlayId("");
    }
  }, [scopeKey, open]);

  // Effect 2 (P0.9): On same-ID brand refresh while open, preserve dirty fields
  // and in-flight saves; update ONLY non-dirty fields from fresh snapshot.
  React.useEffect(() => {
    if (!open || !brand || lastScopeKeyRef.current !== scopeKey) {
      return;
    }
    const fresh = extractDossierBaseline(brand);
    const dirty = dirtyFieldsRef.current;

    if (!dirty.has("legalEntityId")) {
      setLegalEntityId(fresh.legalEntityId || "");
      baselineRef.current.legalEntityId = fresh.legalEntityId;
    }
    if (!dirty.has("offerUrls")) {
      setOfferUrlsText(fresh.offerUrls.join("\n"));
      baselineRef.current.offerUrls = fresh.offerUrls;
    }
    if (!dirty.has("metaPageId")) {
      setMetaPageId(fresh.metaPageId || "");
      baselineRef.current.metaPageId = fresh.metaPageId;
    }
    if (!dirty.has("appleAppId")) {
      setAppleAppId(fresh.appleAppId || "");
      baselineRef.current.appleAppId = fresh.appleAppId;
    }
    if (!dirty.has("googlePlayId")) {
      setGooglePlayId(fresh.googlePlayId || "");
      baselineRef.current.googlePlayId = fresh.googlePlayId;
    }
  }, [brand, open, scopeKey]);

  function markDirty(field: DossierFieldKey) {
    dirtyFieldsRef.current.add(field);
  }

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestGenRef.current += 1;
      inFlightRef.current = false;
      setSaving(false);
    }
    onOpenChange(nextOpen);
  }

  async function handleSaveOverrides(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canWrite || !brand || inFlightRef.current) return;

    const targetWorkspaceId = resolveConcreteWorkspaceId(workspaceId);
    if (!targetWorkspaceId) {
      setSaveError("Select an active workspace before saving identity pins.");
      return;
    }

    // P0.9 + Round 2 P0.5: Build a sparse PATCH containing ONLY fields that
    // were actually edited (dirty) AND differ from baseline, splitting offerUrls
    // losslessly on newlines only (never splitting embedded URL commas)!
    const base = baselineRef.current;
    const dirty = dirtyFieldsRef.current;
    const patchBody: Partial<BrandOverrides> = {};
    const sentFields: DossierFieldKey[] = [];

    if (dirty.has("legalEntityId")) {
      const nextLegalEntityId = legalEntityId.trim() || null;
      if (nextLegalEntityId !== base.legalEntityId) {
        patchBody.legalEntityId = nextLegalEntityId;
        sentFields.push("legalEntityId");
      }
    }
    if (dirty.has("offerUrls")) {
      const nextOfferUrls = offerUrlsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (!arraysEqual(nextOfferUrls, base.offerUrls)) {
        patchBody.offerUrls = nextOfferUrls;
        sentFields.push("offerUrls");
      }
    }
    if (dirty.has("metaPageId")) {
      const nextMetaPageId = metaPageId.trim() || null;
      if (nextMetaPageId !== base.metaPageId) {
        patchBody.metaPageId = nextMetaPageId;
        sentFields.push("metaPageId");
      }
    }
    if (dirty.has("appleAppId")) {
      const nextAppleAppId = appleAppId.trim() || null;
      if (nextAppleAppId !== base.appleAppId) {
        patchBody.appleAppId = nextAppleAppId;
        sentFields.push("appleAppId");
      }
    }
    if (dirty.has("googlePlayId")) {
      const nextGooglePlayId = googlePlayId.trim() || null;
      if (nextGooglePlayId !== base.googlePlayId) {
        patchBody.googlePlayId = nextGooglePlayId;
        sentFields.push("googlePlayId");
      }
    }

    if (sentFields.length === 0) {
      setSaveError(null);
      setSaveMessage("No changes to save.");
      return;
    }

    const capturedGen = requestGenRef.current + 1;
    requestGenRef.current = capturedGen;
    const capturedProjectId = projectId;
    const capturedBrandId = brand.id;

    const controller = new AbortController();
    abortControllerRef.current?.abort();
    abortControllerRef.current = controller;
    inFlightRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);

    try {
      const data = await apiFetchJson<{ brand: BrandInput }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/brands/${encodeURIComponent(capturedBrandId)}`,
        {
          method: "PATCH",
          workspaceId: targetWorkspaceId,
          json: patchBody,
          signal: controller.signal,
          fetch: customFetch,
        },
      );

      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }

      for (const field of sentFields) {
        dirtyFieldsRef.current.delete(field);
      }
      if (data.brand) {
        const returnedBaseline = extractDossierBaseline(data.brand);
        for (const field of sentFields) {
          if (field === "legalEntityId")
            baselineRef.current.legalEntityId = returnedBaseline.legalEntityId;
          else if (field === "offerUrls")
            baselineRef.current.offerUrls = returnedBaseline.offerUrls;
          else if (field === "metaPageId")
            baselineRef.current.metaPageId = returnedBaseline.metaPageId;
          else if (field === "appleAppId")
            baselineRef.current.appleAppId = returnedBaseline.appleAppId;
          else if (field === "googlePlayId")
            baselineRef.current.googlePlayId = returnedBaseline.googlePlayId;
        }
      }

      setSaveMessage("Identity pins saved. Re-run collectors to apply.");
      await onOverridesSaved?.();
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }
      setSaveError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to save overrides",
      );
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (isMountedRef.current && requestGenRef.current === capturedGen) {
        inFlightRef.current = false;
        setSaving(false);
      }
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleDialogOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/30 backdrop-blur-[1px]" />
        <Dialog.Popup className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l border-border bg-card shadow-2xl">
          {brand ? (
            <>
              <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
                <div>
                  <Dialog.Title className="text-base font-semibold text-foreground">
                    {brand.name} — Brand Dossier
                  </Dialog.Title>
                  <Dialog.Description className="mt-0.5 font-mono text-xs text-muted-foreground">
                    {brand.domain}
                    {brand.aliases.length > 0 &&
                      ` · Aliases: ${brand.aliases.join(", ")}`}
                  </Dialog.Description>
                </div>
                <Dialog.Close
                  type="button"
                  aria-label="Close brand dossier drawer"
                  className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  <X className="size-4" />
                </Dialog.Close>
              </div>

              <div className="flex-1 space-y-6 overflow-y-auto px-5 py-4">
                {/* Identity & Override Pins */}
                <form
                  onSubmit={(e) => void handleSaveOverrides(e)}
                  className="space-y-3 rounded-xl border border-border bg-muted/25 p-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Pin className="size-3.5 text-foreground" />
                      <h3 className="text-xs font-semibold text-foreground">
                        Pinned Identity Overrides
                      </h3>
                    </div>
                    {canWrite ? (
                      <span className="text-[11px] text-muted-foreground">
                        Applied on subsequent runs
                      </span>
                    ) : (
                      <span
                        data-testid="dossier-readonly-badge"
                        className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                      >
                        <Lock className="size-2.5" />
                        Read-only
                      </span>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Pin SIREN / Legal Entity ID
                      </span>
                      <input
                        value={legalEntityId}
                        onChange={(e) => {
                          markDirty("legalEntityId");
                          setLegalEntityId(e.target.value);
                        }}
                        disabled={!canWrite || saving}
                        placeholder="e.g. 384288890"
                        className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Meta Page ID (for Layer 2 Treg)
                      </span>
                      <input
                        value={metaPageId}
                        onChange={(e) => {
                          markDirty("metaPageId");
                          setMetaPageId(e.target.value);
                        }}
                        disabled={!canWrite || saving}
                        placeholder="e.g. 123456789012345"
                        className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Apple App ID
                      </span>
                      <input
                        value={appleAppId}
                        onChange={(e) => {
                          markDirty("appleAppId");
                          setAppleAppId(e.target.value);
                        }}
                        disabled={!canWrite || saving}
                        placeholder="e.g. 365595620"
                        className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Google Play Package ID
                      </span>
                      <input
                        value={googlePlayId}
                        onChange={(e) => {
                          markDirty("googlePlayId");
                          setGooglePlayId(e.target.value);
                        }}
                        disabled={!canWrite || saving}
                        placeholder="e.g. com.boursorama.android.clients"
                        className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                      />
                    </label>
                  </div>

                  <label className="block space-y-1">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      Pinned Offer / Pricing URLs (one per line)
                    </span>
                    <textarea
                      rows={2}
                      value={offerUrlsText}
                      onChange={(e) => {
                        markDirty("offerUrls");
                        setOfferUrlsText(e.target.value);
                      }}
                      disabled={!canWrite || saving}
                      placeholder={`https://${brand.domain}/pricing`}
                      className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
                    />
                  </label>

                  {canWrite && (
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <div className="text-xs">
                        {saveMessage && (
                          <span
                            role="status"
                            className="inline-flex items-center gap-1 font-medium text-emerald-700"
                          >
                            <Check className="size-3.5" /> {saveMessage}
                          </span>
                        )}
                        {saveError && (
                          <span
                            role="alert"
                            className="font-medium text-rose-700"
                          >
                            {saveError}
                          </span>
                        )}
                      </div>
                      <NotraButton
                        type="submit"
                        variant="primary"
                        disabled={saving}
                      >
                        {saving ? <NotraSpinner /> : null}
                        {saving ? "Saving..." : "Save Pins"}
                      </NotraButton>
                    </div>
                  )}
                </form>

                <NotraSeparator />

                {/* Raw Observations & Evidence */}
                <div className="space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Capability Observations &amp; Raw Evidence (
                    {observations.length})
                  </h3>

                  {observations.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No observations recorded for this brand yet. Run Layer 1
                      collectors first.
                    </p>
                  ) : (
                    observations.map((obs) => {
                      const capTitle =
                        CAPABILITY_LABELS[obs.capability as CapabilityId]
                          ?.title || obs.capability;
                      const isFocused = focusCapability === obs.capability;
                      const isJsonOpen = Boolean(expandedJson[obs.id]);
                      const statusDisplay = getStatusDisplay(
                        obs.status,
                        devMode,
                      );

                      return (
                        <div
                          key={obs.id}
                          className={`space-y-2.5 rounded-xl border p-4 ${
                            isFocused
                              ? "border-primary/40 bg-primary/[0.02]"
                              : "border-border bg-card"
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-semibold text-foreground">
                                {capTitle}
                              </span>
                              <NotraStatusBadge
                                status={statusDisplay.badgeStatus}
                                label={statusDisplay.label}
                              />
                            </div>
                            <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
                              <span>{obs.provider}</span>
                              <span>·</span>
                              <span>{obs.latencyMs}ms</span>
                              {obs.cached && (
                                <span className="rounded border border-sky-200 bg-sky-50 px-1.5 text-sky-700">
                                  cached
                                </span>
                              )}
                              {obs.costUsd > 0 && (
                                <span className="rounded border border-indigo-200 bg-indigo-50 px-1.5 text-indigo-700">
                                  {formatUsd(obs.costUsd)}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                            <span>Endpoint: {obs.endpoint}</span>
                            <span>Schema: v{obs.schemaVersion}</span>
                            <span>
                              Fetched: {formatRelativeTime(obs.fetchedAt)}
                            </span>
                          </div>

                          {obs.warnings.length > 0 && (
                            <div className="space-y-1">
                              {obs.warnings.map((warning) => (
                                <div
                                  key={`${obs.id}-warn-${warning}`}
                                  className="flex items-start gap-1.5 rounded-md border border-amber-200/80 bg-amber-50/70 px-2.5 py-1.5 text-[11px] text-amber-900"
                                >
                                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-600" />
                                  <span>{warning}</span>
                                </div>
                              ))}
                            </div>
                          )}

                          {obs.links.length > 0 && (
                            <div className="flex flex-wrap gap-2 pt-0.5">
                              {obs.links.map((link) => (
                                <SafeExternalLink
                                  key={`${obs.id}-${link.label}-${link.url}`}
                                  href={link.url}
                                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                                >
                                  {link.label}
                                  <ExternalLink className="size-3" />
                                </SafeExternalLink>
                              ))}
                            </div>
                          )}

                          <div className="pt-1">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedJson((prev) => ({
                                  ...prev,
                                  [obs.id]: !prev[obs.id],
                                }))
                              }
                              className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                            >
                              <Code2 className="size-3.5" />
                              {isJsonOpen ? "Hide" : "Inspect"} Raw Evidence
                              &amp; Typed Value JSON
                            </button>
                            {isJsonOpen && (
                              <pre className="mt-2 max-h-64 overflow-auto rounded-lg border border-border bg-slate-950 p-3 font-mono text-[11px] text-slate-100">
                                {JSON.stringify(
                                  {
                                    evidence: obs.evidence,
                                    typedValue: obs.typedValue,
                                    error: obs.error,
                                  },
                                  null,
                                  2,
                                )}
                              </pre>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="flex items-start justify-between gap-3 p-5">
              <div>
                <Dialog.Title className="text-base font-semibold text-foreground">
                  Brand Dossier
                </Dialog.Title>
                <Dialog.Description className="mt-0.5 text-xs text-muted-foreground">
                  Select a brand to inspect its observations and identity pins.
                </Dialog.Description>
              </div>
              <Dialog.Close
                type="button"
                aria-label="Close brand dossier drawer"
                className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <X className="size-4" />
              </Dialog.Close>
            </div>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
