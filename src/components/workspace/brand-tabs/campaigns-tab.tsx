"use client";

import * as React from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Coins,
  ExternalLink,
  FolderKanban,
  Layers,
  Plus,
  Tag,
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
import {
  analyzeCampaign,
  CPM_BOUNDS_STORAGE_KEY,
  DEFAULT_CPM_BOUNDS,
  sanitizeCpmBounds,
  sortAnalyzedCampaigns,
  summarizeCampaignPortfolio,
  type CampaignIntent,
  type CampaignSortKey,
  type CpmBounds,
} from "@/lib/workspace/campaign-insights";
import { getStatusDisplay } from "@/lib/ui/labels";
import { formatRelativeTime, formatUsd } from "@/lib/utils";
import { asPaidAds, getPaidAdsDisplaySummary } from "./adapters";
import { SafeExternalLink } from "./shared";
import {
  CampaignExecutiveKpiStrip,
  CampaignSortFilterBar,
} from "./campaign-insights-bar";
import { CampaignCard } from "./campaign-card";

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
  const [enrichingIds, setEnrichingIds] = React.useState<Record<string, boolean>>({});
  const [formOpen, setFormOpen] = React.useState(false);
  const [form, setForm] = React.useState<CampaignFormState>(EMPTY_FORM);
  const [saving, setSaving] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  // Sort, filter, CPM bounds, and Dev Mode raw snapshot inspector
  const [sortBy, setSortBy] = React.useState<CampaignSortKey>("variants");
  const [intentFilter, setIntentFilter] = React.useState<"All" | CampaignIntent>("All");
  const [platformFilter, setPlatformFilter] = React.useState<string>("all");
  const [cpmBounds, setCpmBounds] = React.useState<CpmBounds>(DEFAULT_CPM_BOUNDS);
  const [rawDevOpen, setRawDevOpen] = React.useState(false);

  React.useEffect(() => {
    try {
      const raw = window.localStorage.getItem(CPM_BOUNDS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CpmBounds>;
        setCpmBounds(sanitizeCpmBounds(parsed));
      }
    } catch {
      // ignore localStorage errors
    }
  }, []);

  function handleCpmBoundsChange(next: CpmBounds) {
    const clean = sanitizeCpmBounds(next);
    setCpmBounds(clean);
    try {
      window.localStorage.setItem(CPM_BOUNDS_STORAGE_KEY, JSON.stringify(clean));
    } catch {
      // ignore localStorage errors
    }
  }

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

  const analyzedCampaigns = React.useMemo(
    () => campaigns.map((c) => analyzeCampaign(c, { cpmBounds })),
    [campaigns, cpmBounds]
  );

  const portfolio = React.useMemo(
    () => summarizeCampaignPortfolio(analyzedCampaigns, cpmBounds),
    [analyzedCampaigns, cpmBounds]
  );

  const availablePlatforms = React.useMemo(() => {
    const set = new Set<string>();
    for (const item of analyzedCampaigns) {
      for (const p of item.platforms) set.add(p);
    }
    return [...set].sort();
  }, [analyzedCampaigns]);

  const visibleCampaigns = React.useMemo(() => {
    const filtered = analyzedCampaigns.filter((item) => {
      if (intentFilter !== "All" && item.intent !== intentFilter) return false;
      if (platformFilter !== "all" && !item.platforms.includes(platformFilter)) {
        return false;
      }
      return true;
    });
    return sortAnalyzedCampaigns(filtered, sortBy);
  }, [analyzedCampaigns, intentFilter, platformFilter, sortBy]);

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
        form.id
          ? "Campaign folder updated (edited fields locked)."
          : "Campaign folder created."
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

  async function handlePullEuReach(campaignId: string) {
    setEnrichingIds((prev) => ({ ...prev, [campaignId]: true }));
    setError(null);
    setStatusMessage(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns/${encodeURIComponent(campaignId)}/enrich-reach`,
        { method: "POST" }
      );
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Could not pull EU DSA reach");
      }
      if (json.campaign) {
        setCampaigns((prev) =>
          prev.map((c) => (c.id === campaignId ? json.campaign : c))
        );
      }
      const cacheNote =
        json.cachedCount > 0 ? ` (${json.cachedCount} from 24h cache)` : "";
      setStatusMessage(
        `Pulled EU DSA reach & demographics for ${json.enrichedCount}/${json.attemptedCount} unique creatives${cacheNote}.${
          json.warnings?.length ? ` Note: ${json.warnings[0]}` : ""
        }`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "EU DSA reach lookup failed");
    } finally {
      setEnrichingIds((prev) => ({ ...prev, [campaignId]: false }));
    }
  }

  return (
    <div className="space-y-5">
      {/* Header & Primary Actions */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
            <FolderKanban className="size-4 text-indigo-600" />
            Campaign Intelligence &amp; Folders
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Deduplicated creatives, intent, push intensity, longevity, and free on-demand EU DSA reach estimates for {brand.name}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <NotraButton variant="accent" size="sm" onClick={onOpenImportAds}>
            <Coins className="size-3.5" />
            Import Meta Ads
          </NotraButton>
          <NotraButton
            type="button"
            variant="secondary"
            size="sm"
            disabled={grouping}
            onClick={() => void handleGroupImportedAds()}
          >
            {grouping ? (
              <NotraSpinner />
            ) : (
              <Layers className="size-3.5 text-indigo-600" />
            )}
            Group Imported Ads
          </NotraButton>
          <NotraButton
            type="button"
            variant="primary"
            size="sm"
            onClick={openNewForm}
          >
            <Plus className="size-3.5" />
            New Campaign Folder
          </NotraButton>
        </div>
      </div>

      {/* Top Executive KPI Strip (4 Notra Cards) */}
      <CampaignExecutiveKpiStrip portfolio={portfolio} cpmBounds={cpmBounds} />

      {/* Status / Error / Failed Import Banners */}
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
      {adsSnapshotObs && summary.isFailedSnapshot && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 text-xs text-amber-950">
          <AlertTriangle className="size-4 shrink-0 mt-0.5 text-amber-700" />
          <div className="space-y-0.5">
            <p className="font-semibold">
              {adsVal.costStatus === "uncertain"
                ? "Latest Meta Ad Library request timed out — billing status pending check"
                : "Latest Meta Ad Library import did not succeed"}
            </p>
            <p className="text-amber-900/90 leading-relaxed">
              {summary.errorMessage}
            </p>
          </div>
        </div>
      )}

      {/* Create / Edit Campaign Folder Form */}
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
              <span className="text-[11px] font-medium text-foreground">
                Campaign Name *
              </span>
              <input
                required
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="e.g. Pink Weekend, Welcome Bonus Q4..."
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Status
              </span>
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
              <span className="text-[11px] font-medium text-foreground">
                Objective
              </span>
              <input
                value={form.objective}
                onChange={(e) => setForm({ ...form, objective: e.target.value })}
                placeholder="e.g. New account acquisition, App installs"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Target Audience
              </span>
              <input
                value={form.targetAudience}
                onChange={(e) =>
                  setForm({ ...form, targetAudience: e.target.value })
                }
                placeholder="e.g. Frequent travelers, Students 18-25"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="space-y-1 md:col-span-2">
              <span className="text-[11px] font-medium text-foreground">
                Key Message / Hook
              </span>
              <textarea
                rows={2}
                value={form.keyMessage}
                onChange={(e) =>
                  setForm({ ...form, keyMessage: e.target.value })
                }
                placeholder="Primary offer hook or positioning promise..."
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Primary CTA
              </span>
              <input
                value={form.ctaText}
                onChange={(e) => setForm({ ...form, ctaText: e.target.value })}
                placeholder="e.g. Ouvrir un compte, Install Now"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Landing URL
              </span>
              <input
                type="url"
                value={form.landingUrl}
                onChange={(e) =>
                  setForm({ ...form, landingUrl: e.target.value })
                }
                placeholder={`https://${brand.domain}/...`}
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs font-mono"
              />
            </label>

            <div className="grid grid-cols-3 gap-2 md:col-span-2">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Start Date
                </span>
                <input
                  value={form.startDate}
                  onChange={(e) =>
                    setForm({ ...form, startDate: e.target.value })
                  }
                  placeholder="YYYY-MM-DD"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  End Date
                </span>
                <input
                  value={form.endDate}
                  onChange={(e) => setForm({ ...form, endDate: e.target.value })}
                  placeholder="YYYY-MM-DD"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Est. Reach
                </span>
                <input
                  value={form.estimatedReach}
                  onChange={(e) =>
                    setForm({ ...form, estimatedReach: e.target.value })
                  }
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
            <NotraButton
              type="submit"
              size="sm"
              variant="primary"
              disabled={saving}
            >
              {saving ? <NotraSpinner /> : <Check className="size-3" />}
              {form.id ? "Save Changes" : "Create Folder"}
            </NotraButton>
          </div>
        </form>
      )}

      {/* Sort & Filter Bar */}
      {campaigns.length > 0 && (
        <CampaignSortFilterBar
          sortBy={sortBy}
          onSortChange={setSortBy}
          intentFilter={intentFilter}
          onIntentChange={setIntentFilter}
          platformFilter={platformFilter}
          onPlatformChange={setPlatformFilter}
          availablePlatforms={availablePlatforms}
          cpmBounds={cpmBounds}
          onCpmBoundsChange={handleCpmBoundsChange}
          resultCount={visibleCampaigns.length}
          totalCount={campaigns.length}
        />
      )}

      {/* Visual Deduplicated Campaign Cards */}
      {loading ? (
        <p className="text-xs text-muted-foreground">
          Loading campaign folders...
        </p>
      ) : campaigns.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-muted/20 p-6 text-center space-y-3">
          <p className="text-xs text-muted-foreground max-w-md mx-auto">
            {summary.isImportedOk && (adsVal.sampleAds?.length || 0) > 0
              ? `${adsVal.activeAdCount ?? adsVal.adsReturned ?? adsVal.sampleAds?.length} active Meta ads are imported and ready. Click "Group Imported Ads" to organize them into deduplicated Campaign Folders with intent & longevity insights.`
              : `No campaign folders yet. Import ${brand.name}'s Meta ads or create a campaign folder manually.`}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {summary.isImportedOk && (adsVal.sampleAds?.length || 0) > 0 ? (
              <NotraButton
                type="button"
                variant="primary"
                size="sm"
                disabled={grouping}
                onClick={() => void handleGroupImportedAds()}
              >
                {grouping ? <NotraSpinner /> : <Layers className="size-3.5" />}
                Group Imported Ads into Campaigns
              </NotraButton>
            ) : (
              <NotraButton
                type="button"
                variant="accent"
                size="sm"
                onClick={onOpenImportAds}
              >
                <Coins className="size-3.5" />
                Import Meta Ads
              </NotraButton>
            )}
          </div>
        </div>
      ) : visibleCampaigns.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-muted/20 p-5 text-center space-y-2">
          <p className="text-xs text-muted-foreground">
            No campaigns match the active intent/platform filters.
          </p>
          <NotraButton
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setIntentFilter("All");
              setPlatformFilter("all");
            }}
          >
            Reset Filters
          </NotraButton>
        </div>
      ) : (
        <div className="space-y-3">
          {visibleCampaigns.map((analyzed) => (
            <CampaignCard
              key={analyzed.campaign.id}
              analyzed={analyzed}
              brandOffers={brandOffers}
              isHighlighted={highlightedCampaignId === analyzed.campaign.id}
              enriching={Boolean(enrichingIds[analyzed.campaign.id])}
              devMode={devMode}
              onEdit={openEditForm}
              onDelete={(cid) => void handleDeleteCampaign(cid)}
              onToggleOfferLink={(c, oid, linked) =>
                void handleToggleOfferLink(c, oid, linked)
              }
              onJumpToOffer={onJumpToOffer}
              onPullEuReach={(cid) => void handlePullEuReach(cid)}
            />
          ))}
        </div>
      )}

      {/* Compact Public Ad Libraries Strip */}
      <div className="rounded-xl border border-border bg-card p-4 space-y-3 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold text-foreground">
              Public EU Ad Libraries
            </h4>
            <p className="text-[11px] text-muted-foreground">
              Verify active creatives directly in Meta, Google &amp; TikTok transparency libraries.
            </p>
          </div>
          {adsSnapshotObs && summary.isImportedOk && (
            <span className="text-[11px] text-muted-foreground">
              Last Meta import: {formatRelativeTime(adsSnapshotObs.fetchedAt)} (
              {summary.snapshotBadgeLabel})
            </span>
          )}
        </div>

        {adsLinksObs && adsLinksObs.links.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            {adsLinksObs.links.map((link, idx) => (
              <SafeExternalLink
                key={idx}
                href={link.url}
                className="group flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5 hover:border-indigo-300 hover:bg-indigo-50/30 transition-colors"
              >
                <span className="text-xs font-medium text-foreground group-hover:text-indigo-700 truncate">
                  {link.label}
                </span>
                <ExternalLink className="size-3 text-muted-foreground group-hover:text-indigo-700 shrink-0" />
              </SafeExternalLink>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Refresh data to generate verified Ad Library links for {brand.name}.
          </p>
        )}
      </div>

      {/* Dev Mode Only: Raw Imported Snapshot Inspector */}
      {devMode && adsSnapshotObs && (
        <div className="rounded-xl border border-dashed border-border bg-muted/20 p-4 space-y-3">
          <button
            type="button"
            onClick={() => setRawDevOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 text-xs font-semibold text-foreground cursor-pointer"
          >
            <span className="inline-flex items-center gap-1.5">
              <Code2 className="size-3.5 text-indigo-600" />
              Dev Mode: Raw Imported Meta Snapshot ({adsVal.sampleAds?.length || 0} parsed / {adsVal.adsReturned ?? 0} returned)
            </span>
            <span className="inline-flex items-center gap-2">
              <NotraStatusBadge
                status={getStatusDisplay(adsSnapshotObs.status, true).badgeStatus}
                label={summary.snapshotBadgeLabel}
              />
              {rawDevOpen ? (
                <ChevronDown className="size-3.5 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3.5 text-muted-foreground" />
              )}
            </span>
          </button>

          <div className="rounded-lg bg-muted/60 px-3 py-2 text-[11px] font-mono text-muted-foreground flex flex-wrap gap-3">
            <span>Provider: {adsSnapshotObs.provider}</span>
            <span>Endpoint: {adsSnapshotObs.endpoint}</span>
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

          {rawDevOpen && (
            <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
              {(adsVal.sampleAds || []).map((ad, i) => (
                <div
                  key={ad.adArchiveId || i}
                  className="rounded-lg border border-border bg-background p-2.5 text-[11px] font-mono space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">
                      #{ad.impressionRank ?? i + 1} · ID {ad.adArchiveId || "n/a"}
                      {ad.collationId ? ` · collation ${ad.collationId}` : ""}
                      {ad.displayFormat ? ` · ${ad.displayFormat}` : ""}
                    </span>
                    <span className="text-muted-foreground">
                      {ad.startDate || "no date"}
                    </span>
                  </div>
                  {ad.headline && (
                    <div className="text-foreground truncate">{ad.headline}</div>
                  )}
                  {ad.landingUrl && (
                    <div className="text-indigo-700 truncate">{ad.landingUrl}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
