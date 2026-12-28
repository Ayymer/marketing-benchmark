"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  Coins,
  ExternalLink,
  FolderKanban,
  Layers,
  Link2,
  Lock,
  Pencil,
  Plus,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import {
  NotraButton,
  NotraSpinner,
  NotraStatusBadge,
} from "@/components/notra/primitives";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import type { CampaignRecord } from "@/lib/workspace/campaigns-service";
import type { OfferRecord } from "@/lib/workspace/offers-service";
import { getStatusDisplay } from "@/lib/ui/labels";
import { formatRelativeTime, formatUsd } from "@/lib/utils";
import { asPaidAds, getPaidAdsDisplaySummary } from "./adapters";
import { SafeExternalLink } from "./shared";

interface CampaignFormState {
  id?: string;
  name: string;
  status: "active" | "draft" | "paused" | "ended";
  objective: string;
  targetAudience: string;
  keyMessage: string;
  ctaText: string;
  landingUrl: string;
  startDate: string;
  endDate: string;
  estimatedReach: string;
  offerIds: string[];
}

const EMPTY_FORM: CampaignFormState = {
  name: "",
  status: "active",
  objective: "",
  targetAudience: "",
  keyMessage: "",
  ctaText: "",
  landingUrl: "",
  startDate: "",
  endDate: "",
  estimatedReach: "",
  offerIds: [],
};

export function BrandCampaignsTab({
  projectId,
  brand,
  adsLinksObs,
  adsSnapshotObs,
  highlightedCampaignId,
  devMode,
  onOpenImportAds,
  onJumpToOffer,
}: {
  projectId: string;
  brand: BrandInput;
  adsLinksObs?: ObservationRecord;
  adsSnapshotObs?: ObservationRecord;
  highlightedCampaignId?: string | null;
  devMode: boolean;
  onOpenImportAds: () => void;
  onJumpToOffer?: (offerId: string) => void;
}) {
  const adsVal = asPaidAds(adsSnapshotObs);
  const summary = getPaidAdsDisplaySummary(adsSnapshotObs);

  const [campaigns, setCampaigns] = React.useState<CampaignRecord[]>([]);
  const [brandOffers, setBrandOffers] = React.useState<OfferRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [grouping, setGrouping] = React.useState(false);
  const [formOpen, setFormOpen] = React.useState(false);
  const [form, setForm] = React.useState<CampaignFormState>(EMPTY_FORM);
  const [saving, setSaving] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const loadData = React.useCallback(async () => {
    setLoading(true);
    try {
      const [cRes, oRes] = await Promise.all([
        fetch(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns`
        ),
        fetch(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers`
        ),
      ]);
      if (cRes.ok) {
        const cJson = await cRes.json();
        setCampaigns(Array.isArray(cJson.campaigns) ? cJson.campaigns : []);
      }
      if (oRes.ok) {
        const oJson = await oRes.json();
        setBrandOffers(Array.isArray(oJson.offers) ? oJson.offers : []);
      }
    } finally {
      setLoading(false);
    }
  }, [projectId, brand.id]);

  React.useEffect(() => {
    setFormOpen(false);
    setStatusMessage(null);
    setError(null);
    void loadData();
  }, [loadData]);

  function openNewForm() {
    setForm(EMPTY_FORM);
    setFormOpen(true);
    setError(null);
  }

  function openEditForm(c: CampaignRecord) {
    setForm({
      id: c.id,
      name: c.name,
      status: c.status,
      objective: c.objective,
      targetAudience: c.targetAudience,
      keyMessage: c.keyMessage,
      ctaText: c.ctaText,
      landingUrl: c.landingUrl || "",
      startDate: c.startDate || "",
      endDate: c.endDate || "",
      estimatedReach: c.estimatedReach || "",
      offerIds: c.linkedOffers.map((o) => o.id),
    });
    setFormOpen(true);
    setError(null);
  }

  async function handleSaveForm(e: React.FormEvent) {
    e.preventDefault();
    if (!form.name.trim()) {
      setError("Campaign name is required.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const url = form.id
        ? `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns/${encodeURIComponent(form.id)}`
        : `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns`;
      const res = await fetch(url, {
        method: form.id ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: form.name.trim(),
          status: form.status,
          objective: form.objective.trim(),
          targetAudience: form.targetAudience.trim(),
          keyMessage: form.keyMessage.trim(),
          ctaText: form.ctaText.trim(),
          landingUrl: form.landingUrl.trim() || null,
          startDate: form.startDate.trim() || null,
          endDate: form.endDate.trim() || null,
          estimatedReach: form.estimatedReach.trim() || null,
          offerIds: form.offerIds,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not save campaign folder");
      setFormOpen(false);
      setStatusMessage(
        form.id ? "Campaign folder updated (edited fields locked)." : "Campaign folder created."
      );
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save campaign");
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteCampaign(campaignId: string) {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns/${encodeURIComponent(campaignId)}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      await loadData();
    }
  }

  async function handleToggleOfferLink(
    campaign: CampaignRecord,
    offerId: string,
    currentlyLinked: boolean
  ) {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns/${encodeURIComponent(campaign.id)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          currentlyLinked ? { unlinkOfferId: offerId } : { linkOfferId: offerId }
        ),
      }
    );
    if (res.ok) {
      await loadData();
    }
  }

  async function handleGroupImportedAds() {
    setGrouping(true);
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "group_imported_ads" }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not group imported ads");
      if (!json.hadImportedAds) {
        setStatusMessage(
          "No imported Meta ads snapshot found yet. Click Import Meta Ads first."
        );
      } else {
        setStatusMessage(
          `Grouped ${json.totalAdsGrouped} ads into Campaign Folders (${json.createdCount} created, ${json.updatedCount} updated; human-locked fields preserved).`
        );
      }
      setCampaigns(Array.isArray(json.campaigns) ? json.campaigns : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Grouping failed");
    } finally {
      setGrouping(false);
    }
  }

  return (
    <div className="space-y-5">
      {/* Campaign Folders (v0.5) */}
      <div className="rounded-xl border border-border bg-card p-5 space-y-4 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
              <FolderKanban className="size-4 text-indigo-600" />
              Campaign Folders
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Organize {brand.name}&apos;s marketing initiatives, grouped Meta creatives, landing pages, and linked offers.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <NotraButton
              type="button"
              variant="secondary"
              size="sm"
              disabled={grouping}
              onClick={() => void handleGroupImportedAds()}
            >
              {grouping ? <NotraSpinner /> : <Layers className="size-3.5 text-indigo-600" />}
              Group Imported Ads into Campaigns
            </NotraButton>
            <NotraButton type="button" variant="primary" size="sm" onClick={openNewForm}>
              <Plus className="size-3.5" />
              New Campaign Folder
            </NotraButton>
          </div>
        </div>

        {statusMessage && (
          <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900">
            {statusMessage}
          </div>
        )}
        {error && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {error}
          </div>
        )}

        {formOpen && (
          <form
            onSubmit={handleSaveForm}
            className="rounded-xl border border-indigo-200 bg-indigo-50/30 p-4 space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-indigo-950">
                {form.id ? "Edit Campaign Folder" : "Create Campaign Folder"}
              </span>
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                className="p-1 text-muted-foreground hover:text-foreground cursor-pointer"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Campaign Name *</span>
                <input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. Pink Weekend, Welcome Bonus Q4..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Status</span>
                <select
                  value={form.status}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      status: e.target.value as CampaignFormState["status"],
                    })
                  }
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                >
                  <option value="active">Active</option>
                  <option value="draft">Draft</option>
                  <option value="paused">Paused</option>
                  <option value="ended">Ended</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Objective</span>
                <input
                  value={form.objective}
                  onChange={(e) => setForm({ ...form, objective: e.target.value })}
                  placeholder="e.g. New account acquisition, App installs"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Target Audience</span>
                <input
                  value={form.targetAudience}
                  onChange={(e) => setForm({ ...form, targetAudience: e.target.value })}
                  placeholder="e.g. Frequent travelers, Students 18-25"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">Key Message / Hook</span>
                <textarea
                  rows={2}
                  value={form.keyMessage}
                  onChange={(e) => setForm({ ...form, keyMessage: e.target.value })}
                  placeholder="Primary offer hook or positioning promise..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Primary CTA</span>
                <input
                  value={form.ctaText}
                  onChange={(e) => setForm({ ...form, ctaText: e.target.value })}
                  placeholder="e.g. Ouvrir un compte, Install Now"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Landing URL</span>
                <input
                  type="url"
                  value={form.landingUrl}
                  onChange={(e) => setForm({ ...form, landingUrl: e.target.value })}
                  placeholder={`https://${brand.domain}/...`}
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs font-mono"
                />
              </label>

              <div className="grid grid-cols-3 gap-2 md:col-span-2">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">Start Date</span>
                  <input
                    value={form.startDate}
                    onChange={(e) => setForm({ ...form, startDate: e.target.value })}
                    placeholder="YYYY-MM-DD"
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">End Date</span>
                  <input
                    value={form.endDate}
                    onChange={(e) => setForm({ ...form, endDate: e.target.value })}
                    placeholder="YYYY-MM-DD"
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">Est. Reach</span>
                  <input
                    value={form.estimatedReach}
                    onChange={(e) => setForm({ ...form, estimatedReach: e.target.value })}
                    placeholder="e.g. 500k–1M EU"
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  />
                </label>
              </div>

              {brandOffers.length > 0 && (
                <div className="md:col-span-2 space-y-1.5">
                  <span className="text-[11px] font-medium text-foreground">
                    Linked Offers (two-way link)
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {brandOffers.map((o) => {
                      const checked = form.offerIds.includes(o.id);
                      return (
                        <button
                          key={o.id}
                          type="button"
                          onClick={() =>
                            setForm((prev) => ({
                              ...prev,
                              offerIds: checked
                                ? prev.offerIds.filter((id) => id !== o.id)
                                : [...prev.offerIds, o.id],
                            }))
                          }
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium cursor-pointer transition-colors ${
                            checked
                              ? "border-indigo-300 bg-indigo-100 text-indigo-900"
                              : "border-border bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <Tag className="size-3" />
                          {o.title}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <NotraButton
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setFormOpen(false)}
              >
                Cancel
              </NotraButton>
              <NotraButton type="submit" size="sm" variant="primary" disabled={saving}>
                {saving ? <NotraSpinner /> : <Check className="size-3" />}
                {form.id ? "Save Changes" : "Create Folder"}
              </NotraButton>
            </div>
          </form>
        )}

        {loading ? (
          <p className="text-xs text-muted-foreground">Loading campaign folders...</p>
        ) : campaigns.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-muted/20 p-5 text-center space-y-2">
            <p className="text-xs text-muted-foreground">
              No campaign folders yet. Group {brand.name}&apos;s imported Meta ads automatically or create a folder manually.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {campaigns.map((campaign) => {
              const isHighlighted = highlightedCampaignId === campaign.id;
              const unlinkedOffers = brandOffers.filter(
                (o) => !campaign.linkedOffers.some((lo) => lo.id === o.id)
              );

              return (
                <div
                  key={campaign.id}
                  id={`campaign-folder-${campaign.id}`}
                  className={`rounded-xl border p-4 space-y-3 transition-colors ${
                    isHighlighted
                      ? "border-indigo-400 bg-indigo-50/30 ring-2 ring-indigo-200"
                      : "border-border bg-background"
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="text-sm font-semibold text-foreground">
                          {campaign.name}
                        </h4>
                        <NotraStatusBadge
                          status={
                            campaign.status === "active"
                              ? "ok"
                              : campaign.status === "draft"
                                ? "partial"
                                : "unavailable"
                          }
                          label={campaign.status}
                        />
                        {campaign.sourceType !== "manual" && (
                          <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-medium text-sky-800">
                            {campaign.sourceType === "hybrid"
                              ? "Grouped + Curated"
                              : "Auto-Grouped Ads"}
                          </span>
                        )}
                        {campaign.lockedFields.length > 0 && (
                          <span
                            title={`Protected human-locked fields: ${campaign.lockedFields.join(", ")}`}
                            className="inline-flex items-center gap-0.5 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800"
                          >
                            <Lock className="size-2.5" />
                            {campaign.lockedFields.length} locked
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
                        {campaign.objective && <span>Objective: {campaign.objective}</span>}
                        {campaign.targetAudience && (
                          <span>Audience: {campaign.targetAudience}</span>
                        )}
                        {campaign.startDate && (
                          <span>
                            Live: {campaign.startDate.slice(0, 10)}
                            {campaign.endDate ? ` → ${campaign.endDate.slice(0, 10)}` : ""}
                          </span>
                        )}
                        {campaign.estimatedReach && (
                          <span>Reach: {campaign.estimatedReach}</span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <NotraButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => openEditForm(campaign)}
                      >
                        <Pencil className="size-3" />
                        Edit
                      </NotraButton>
                      <NotraButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleDeleteCampaign(campaign.id)}
                      >
                        <Trash2 className="size-3 text-rose-600" />
                      </NotraButton>
                    </div>
                  </div>

                  {campaign.keyMessage && (
                    <p className="text-xs text-foreground leading-relaxed bg-muted/30 rounded-lg px-3 py-2">
                      {campaign.keyMessage}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {campaign.ctaText && (
                      <span className="rounded-md border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[11px] font-medium text-indigo-800">
                        CTA: {campaign.ctaText}
                      </span>
                    )}
                    {campaign.landingUrl && (
                      <SafeExternalLink
                        href={campaign.landingUrl}
                        className="inline-flex items-center gap-1 text-[11px] text-indigo-700 hover:underline font-mono"
                      >
                        {campaign.landingUrl}
                        <ExternalLink className="size-3" />
                      </SafeExternalLink>
                    )}
                  </div>

                  {/* Two-way Linked Offers badges */}
                  <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-border/60">
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground">
                      <Link2 className="size-3" /> Linked Offers:
                    </span>
                    {campaign.linkedOffers.length === 0 ? (
                      <span className="text-[11px] text-muted-foreground">None</span>
                    ) : (
                      campaign.linkedOffers.map((lo) => (
                        <span
                          key={lo.id}
                          className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-900"
                        >
                          <button
                            type="button"
                            onClick={() => onJumpToOffer?.(lo.id)}
                            className="inline-flex items-center gap-1 hover:underline cursor-pointer"
                          >
                            <Tag className="size-2.5" />
                            {lo.title}
                          </button>
                          <button
                            type="button"
                            title="Unlink offer"
                            onClick={() => void handleToggleOfferLink(campaign, lo.id, true)}
                            className="ml-0.5 text-emerald-700 hover:text-rose-700 cursor-pointer"
                          >
                            <X className="size-2.5" />
                          </button>
                        </span>
                      ))
                    )}

                    {unlinkedOffers.length > 0 && (
                      <select
                        aria-label={`Link offer to ${campaign.name}`}
                        defaultValue=""
                        onChange={(e) => {
                          if (e.target.value) {
                            void handleToggleOfferLink(campaign, e.target.value, false);
                            e.target.value = "";
                          }
                        }}
                        className="rounded-md border border-input bg-card px-2 py-0.5 text-[11px] text-muted-foreground"
                      >
                        <option value="">+ Link offer...</option>
                        {unlinkedOffers.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.title}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  {/* Grouped Ad Creatives inside Folder */}
                  {campaign.ads.length > 0 && (
                    <div className="space-y-2 pt-2 border-t border-border/60">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        Grouped Ad Creatives ({campaign.ads.length})
                      </div>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                        {campaign.ads.map((ad, idx) => (
                          <div
                            key={ad.adArchiveId || idx}
                            className="rounded-lg border border-border/80 bg-card p-3 space-y-1.5"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="text-xs font-semibold text-foreground line-clamp-1">
                                {ad.headline || "Ad Creative"}
                              </span>
                              {ad.startDate && (
                                <span className="text-[10px] text-muted-foreground shrink-0">
                                  {ad.startDate.slice(0, 10)}
                                </span>
                              )}
                            </div>
                            {ad.body && (
                              <p className="text-[11px] text-muted-foreground line-clamp-2">
                                {ad.body}
                              </p>
                            )}
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex flex-wrap gap-1">
                                {ad.platforms.map((p) => (
                                  <span
                                    key={p}
                                    className="rounded bg-muted px-1.5 py-0.5 text-[10px] capitalize text-muted-foreground"
                                  >
                                    {p}
                                  </span>
                                ))}
                                {ad.ctaText && (
                                  <span className="rounded bg-indigo-50 border border-indigo-200 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                                    {ad.ctaText}
                                  </span>
                                )}
                              </div>
                              {ad.snapshotUrl && (
                                <SafeExternalLink
                                  href={ad.snapshotUrl}
                                  className="inline-flex items-center gap-0.5 text-[10px] font-medium text-indigo-700 hover:underline"
                                >
                                  View ad <ExternalLink className="size-2.5" />
                                </SafeExternalLink>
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

      {/* Ad Libraries Deep Links & Raw Imported Meta Snapshot */}
      <div className="rounded-xl border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Public Ad Libraries
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Inspect {brand.name}&apos;s active creatives across major European ad transparency libraries or import live Meta ads directly.
            </p>
          </div>
          <NotraButton variant="accent" onClick={onOpenImportAds}>
            <Coins className="size-3.5" />
            Import Meta Ads
          </NotraButton>
        </div>

        {adsLinksObs && adsLinksObs.links.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {adsLinksObs.links.map((link, idx) => (
              <SafeExternalLink
                key={idx}
                href={link.url}
                className="group flex items-center justify-between gap-2 rounded-xl border border-border bg-background p-3.5 hover:border-indigo-300 hover:bg-indigo-50/30 transition-colors"
              >
                <div className="space-y-0.5 min-w-0">
                  <div className="text-xs font-semibold text-foreground group-hover:text-indigo-700 truncate">
                    {link.label}
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    Open public library
                  </div>
                </div>
                <ExternalLink className="size-3.5 text-muted-foreground group-hover:text-indigo-700 shrink-0" />
              </SafeExternalLink>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Refresh data to generate verified Ad Library links for {brand.name}.
          </p>
        )}

        {/* Meta Ad Library Snapshot */}
        {adsSnapshotObs && (
          <div className="space-y-3 pt-2 border-t border-border">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h4 className="text-xs font-semibold text-foreground">
                  {summary.isImportedOk
                    ? "Imported Meta Ad Library Snapshot"
                    : "Meta Ad Library Import Attempt"}
                </h4>
                <NotraStatusBadge
                  status={getStatusDisplay(adsSnapshotObs.status, devMode).badgeStatus}
                  label={summary.snapshotBadgeLabel}
                />
              </div>
              <span className="text-[11px] text-muted-foreground">
                Attempted {formatRelativeTime(adsSnapshotObs.fetchedAt)}
              </span>
            </div>

            {devMode && (
              <div className="rounded-lg bg-muted/50 px-3 py-2 text-[11px] font-mono text-muted-foreground flex flex-wrap gap-3">
                <span>Provider: {adsSnapshotObs.provider}</span>
                <span>Page ID: {adsVal.metaPageId || "n/a"}</span>
                <span>
                  Cost:{" "}
                  {adsVal.costStatus === "uncertain"
                    ? `uncertain (est. ${formatUsd(adsSnapshotObs.costUsd)})`
                    : formatUsd(adsSnapshotObs.costUsd)}
                </span>
                <span>Cache: {adsSnapshotObs.cached ? "hit" : "miss"}</span>
                {adsVal.tregCallId && <span>Call ID: {adsVal.tregCallId}</span>}
              </div>
            )}

            {summary.isFailedSnapshot ? (
              <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 text-xs text-amber-950">
                <AlertTriangle className="size-4 shrink-0 mt-0.5 text-amber-700" />
                <div className="space-y-1">
                  <p className="font-semibold">
                    {adsVal.costStatus === "uncertain"
                      ? "Meta Ad Library request timed out — billing status pending check"
                      : "Meta Ad Library import did not succeed"}
                  </p>
                  <p className="text-amber-900/90 leading-relaxed">
                    {summary.errorMessage}
                  </p>
                </div>
              </div>
            ) : adsVal.sampleAds && adsVal.sampleAds.length > 0 ? (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {adsVal.sampleAds.slice(0, 6).map((ad, i) => (
                  <div
                    key={ad.adArchiveId || i}
                    className="rounded-xl border border-border bg-background p-3.5 space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="text-xs font-semibold text-foreground line-clamp-2">
                        {ad.headline || "Meta Ad Creative"}
                      </div>
                      {ad.startDate && (
                        <span className="text-[10px] text-muted-foreground shrink-0">
                          {ad.startDate}
                        </span>
                      )}
                    </div>
                    {ad.body && (
                      <p className="text-xs text-muted-foreground line-clamp-3 leading-relaxed">
                        {ad.body}
                      </p>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap gap-1">
                        {(ad.platforms || []).map((p) => (
                          <span
                            key={p}
                            className="rounded bg-muted px-1.5 py-0.5 text-[10px] capitalize text-muted-foreground"
                          >
                            {p}
                          </span>
                        ))}
                        {ad.ctaText && (
                          <span className="rounded bg-indigo-50 border border-indigo-200 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700">
                            {ad.ctaText}
                          </span>
                        )}
                      </div>
                      {ad.snapshotUrl && (
                        <SafeExternalLink
                          href={ad.snapshotUrl}
                          className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline"
                        >
                          View ad <ExternalLink className="size-3" />
                        </SafeExternalLink>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                No active ads returned in this snapshot.
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
