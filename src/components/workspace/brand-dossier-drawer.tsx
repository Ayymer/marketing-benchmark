"use client";

import * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import {
  AlertTriangle,
  Check,
  Code2,
  ExternalLink,
  Pin,
  X,
} from "lucide-react";
import {
  NotraButton,
  NotraSeparator,
  NotraStatusBadge,
} from "@/components/notra/primitives";
import {
  CAPABILITY_LABELS,
  type BrandInput,
  type CapabilityId,
  type ObservationRecord,
} from "@/lib/types";
import { sanitizeHttpUrl } from "@/lib/net/url-sanitize";
import { formatRelativeTime, formatUsd } from "@/lib/utils";

export function BrandDossierDrawer({
  open,
  onOpenChange,
  projectId,
  brand,
  observations,
  focusCapability,
  onOverridesSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  brand: BrandInput | null;
  observations: ObservationRecord[];
  focusCapability?: string;
  onOverridesSaved: () => void;
}) {
  const [legalEntityId, setLegalEntityId] = React.useState("");
  const [offerUrlsText, setOfferUrlsText] = React.useState("");
  const [metaPageId, setMetaPageId] = React.useState("");
  const [appleAppId, setAppleAppId] = React.useState("");
  const [googlePlayId, setGooglePlayId] = React.useState("");
  const [saving, setSaving] = React.useState(false);
  const [saveMessage, setSaveMessage] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [expandedJson, setExpandedJson] = React.useState<Record<string, boolean>>({});

  React.useEffect(() => {
    if (brand) {
      setLegalEntityId(brand.overrides.legalEntityId || "");
      setOfferUrlsText((brand.overrides.offerUrls || []).join("\n"));
      setMetaPageId(brand.overrides.metaPageId || "");
      setAppleAppId(brand.overrides.appleAppId || "");
      setGooglePlayId(brand.overrides.googlePlayId || "");
      setSaveMessage(null);
      setSaveError(null);
    }
  }, [brand]);

  async function handleSaveOverrides(e: React.FormEvent) {
    e.preventDefault();
    if (!brand) return;
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);

    try {
      const offerUrls = offerUrlsText
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            legalEntityId: legalEntityId.trim() || null,
            offerUrls,
            metaPageId: metaPageId.trim() || null,
            appleAppId: appleAppId.trim() || null,
            googlePlayId: googlePlayId.trim() || null,
          }),
        }
      );

      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Failed to save overrides");
      }
      setSaveMessage("Identity pins saved. Re-run collectors to apply.");
      onOverridesSaved();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Failed to save");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/30 backdrop-blur-[1px]" />
        <Dialog.Popup className="fixed inset-y-0 right-0 z-50 flex w-full max-w-2xl flex-col border-l border-border bg-card shadow-2xl">
          {brand && (
            <>
              <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-4">
                <div>
                  <Dialog.Title className="text-base font-semibold text-foreground">
                    {brand.name} — Brand Dossier
                  </Dialog.Title>
                  <Dialog.Description className="text-xs font-mono text-muted-foreground mt-0.5">
                    {brand.domain}
                    {brand.aliases.length > 0 && ` · Aliases: ${brand.aliases.join(", ")}`}
                  </Dialog.Description>
                </div>
                <Dialog.Close className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer">
                  <X className="size-4" />
                </Dialog.Close>
              </div>

              <div className="flex-1 overflow-y-auto px-5 py-4 space-y-6">
                {/* Identity & Override Pins */}
                <form
                  onSubmit={handleSaveOverrides}
                  className="rounded-xl border border-border bg-muted/25 p-4 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Pin className="size-3.5 text-foreground" />
                      <h3 className="text-xs font-semibold text-foreground">
                        Pinned Identity Overrides
                      </h3>
                    </div>
                    <span className="text-[11px] text-muted-foreground">
                      Applied on subsequent runs
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Pin SIREN / Legal Entity ID
                      </span>
                      <input
                        value={legalEntityId}
                        onChange={(e) => setLegalEntityId(e.target.value)}
                        placeholder="e.g. 384288890"
                        className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Meta Page ID (for Layer 2 Treg)
                      </span>
                      <input
                        value={metaPageId}
                        onChange={(e) => setMetaPageId(e.target.value)}
                        placeholder="e.g. 123456789012345"
                        className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Apple App ID
                      </span>
                      <input
                        value={appleAppId}
                        onChange={(e) => setAppleAppId(e.target.value)}
                        placeholder="e.g. 365595620"
                        className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="text-[11px] font-medium text-muted-foreground">
                        Google Play Package ID
                      </span>
                      <input
                        value={googlePlayId}
                        onChange={(e) => setGooglePlayId(e.target.value)}
                        placeholder="e.g. com.boursorama.android.clients"
                        className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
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
                      onChange={(e) => setOfferUrlsText(e.target.value)}
                      placeholder={`https://${brand.domain}/pricing`}
                      className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
                    />
                  </label>

                  <div className="flex items-center justify-between gap-2 pt-1">
                    <div className="text-xs">
                      {saveMessage && (
                        <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                          <Check className="size-3.5" /> {saveMessage}
                        </span>
                      )}
                      {saveError && (
                        <span className="text-rose-700 font-medium">{saveError}</span>
                      )}
                    </div>
                    <NotraButton type="submit" variant="primary" disabled={saving}>
                      {saving ? "Saving..." : "Save Pins"}
                    </NotraButton>
                  </div>
                </form>

                <NotraSeparator />

                {/* Raw Observations & Evidence */}
                <div className="space-y-3">
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Capability Observations & Raw Evidence ({observations.length})
                  </h3>

                  {observations.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      No observations recorded for this brand yet. Run Layer 1 collectors first.
                    </p>
                  ) : (
                    observations.map((obs) => {
                      const capTitle =
                        CAPABILITY_LABELS[obs.capability as CapabilityId]?.title ||
                        obs.capability;
                      const isFocused = focusCapability === obs.capability;
                      const isJsonOpen = Boolean(expandedJson[obs.id]);
                      return (
                        <div
                          key={obs.id}
                          className={`rounded-xl border p-4 space-y-2.5 ${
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
                              <NotraStatusBadge status={obs.status} />
                            </div>
                            <div className="flex items-center gap-2 text-[11px] font-mono text-muted-foreground">
                              <span>{obs.provider}</span>
                              <span>·</span>
                              <span>{obs.latencyMs}ms</span>
                              {obs.cached && (
                                <span className="rounded bg-sky-50 border border-sky-200 px-1.5 text-sky-700">
                                  cached
                                </span>
                              )}
                              {obs.costUsd > 0 && (
                                <span className="rounded bg-indigo-50 border border-indigo-200 px-1.5 text-indigo-700">
                                  {formatUsd(obs.costUsd)}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="text-[11px] text-muted-foreground flex flex-wrap gap-x-3 gap-y-1">
                            <span>Endpoint: {obs.endpoint}</span>
                            <span>Schema: v{obs.schemaVersion}</span>
                            <span>Fetched: {formatRelativeTime(obs.fetchedAt)}</span>
                          </div>

                          {obs.warnings.length > 0 && (
                            <div className="space-y-1">
                              {obs.warnings.map((w, i) => (
                                <div
                                  key={i}
                                  className="flex items-start gap-1.5 rounded-md bg-amber-50/70 border border-amber-200/80 px-2.5 py-1.5 text-[11px] text-amber-900"
                                >
                                  <AlertTriangle className="size-3.5 shrink-0 mt-0.5 text-amber-600" />
                                  <span>{w}</span>
                                </div>
                              ))}
                            </div>
                          )}

                          {obs.links.length > 0 && (
                            <div className="flex flex-wrap gap-2 pt-0.5">
                              {obs.links.map((link, i) => {
                                const safeHref = sanitizeHttpUrl(link.url);
                                if (!safeHref) return null;
                                return (
                                  <a
                                    key={i}
                                    href={safeHref}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-1 text-[11px] font-medium text-foreground hover:bg-muted"
                                  >
                                    {link.label}
                                    <ExternalLink className="size-3" />
                                  </a>
                                );
                              })}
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
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground cursor-pointer"
                            >
                              <Code2 className="size-3.5" />
                              {isJsonOpen ? "Hide" : "Inspect"} Raw Evidence & Typed Value JSON
                            </button>
                            {isJsonOpen && (
                              <pre className="mt-2 max-h-64 overflow-auto rounded-lg border border-border bg-slate-950 p-3 text-[11px] text-slate-100 font-mono">
                                {JSON.stringify(
                                  {
                                    evidence: obs.evidence,
                                    typedValue: obs.typedValue,
                                    error: obs.error,
                                  },
                                  null,
                                  2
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
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
