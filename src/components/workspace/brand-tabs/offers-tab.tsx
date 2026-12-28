"use client";

import * as React from "react";
import {
  Check,
  ExternalLink,
  FileText,
  FolderKanban,
  Link2,
  Pencil,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import {
  NotraButton,
  NotraFramedTable,
  NotraSpinner,
  NotraStatusBadge,
} from "@/components/notra/primitives";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import type {
  OfferRecord,
  PriceChartItemRecord,
} from "@/lib/workspace/offers-service";
import type { CampaignRecord } from "@/lib/workspace/campaigns-service";
import type { ManualCaptureRecord } from "@/lib/workspace/captures-service";
import { formatUrlForDisplay } from "@/lib/ui/labels";
import { asOffersPricing } from "./adapters";
import { SafeExternalLink } from "./shared";
import {
  ManualCaptureSlotCard,
  type ManualCaptureSlotConfig,
} from "./manual-capture-slot";

interface OfferFormState {
  id?: string;
  title: string;
  category: string;
  priceSummary: string;
  conditions: string;
  welcomeBonus: string;
  targetInsight: string;
  sourceUrl: string;
  status: "active" | "draft" | "archived";
  campaignIds: string[];
}

const EMPTY_OFFER_FORM: OfferFormState = {
  title: "",
  category: "",
  priceSummary: "",
  conditions: "",
  welcomeBonus: "",
  targetInsight: "",
  sourceUrl: "",
  status: "active",
  campaignIds: [],
};

const FEE_BROCHURE_SLOT: ManualCaptureSlotConfig = {
  section: "offers_pricing",
  slotKey: "private_fee_brochure",
  title: "Fee Brochure PDF & Tariff Captures",
  description:
    "Upload official fee schedules, tariff PDFs, or pricing screenshots for quick side-by-side verification.",
  tag: "PDF / Images",
  accept: ".pdf,.png,.jpg,.jpeg,.webp,.txt,.md",
};

export function BrandOffersTab({
  projectId,
  brand,
  offersObs,
  highlightedOfferId,
  devMode,
  onOpenSettings,
  onJumpToCampaign,
}: {
  projectId: string;
  brand: BrandInput;
  offersObs?: ObservationRecord;
  highlightedOfferId?: string | null;
  devMode: boolean;
  onOpenSettings: () => void;
  onJumpToCampaign?: (campaignId: string) => void;
}) {
  const offersVal = asOffersPricing(offersObs);

  const [offers, setOffers] = React.useState<OfferRecord[]>([]);
  const [campaigns, setCampaigns] = React.useState<CampaignRecord[]>([]);
  const [priceItems, setPriceItems] = React.useState<PriceChartItemRecord[]>([]);
  const [brochureCaptures, setBrochureCaptures] = React.useState<
    ManualCaptureRecord[]
  >([]);
  const [loading, setLoading] = React.useState(true);

  const [formOpen, setFormOpen] = React.useState(false);
  const [form, setForm] = React.useState<OfferFormState>(EMPTY_OFFER_FORM);
  const [savingOffer, setSavingOffer] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Price chart inline editing state
  const [seedingRows, setSeedingRows] = React.useState(false);
  const [newMetricLabel, setNewMetricLabel] = React.useState("");
  const [newMetricValue, setNewMetricValue] = React.useState("");
  const [editingPriceRow, setEditingPriceRow] = React.useState<{
    metricKey: string;
    metricLabel: string;
    valueText: string;
    notes: string;
    sourceUrl: string;
  } | null>(null);
  const [savingPrice, setSavingPrice] = React.useState(false);

  const loadData = React.useCallback(async () => {
    setLoading(true);
    try {
      const [oRes, cRes, pRes, capRes] = await Promise.all([
        fetch(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers`
        ),
        fetch(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns`
        ),
        fetch(
          `/api/projects/${encodeURIComponent(projectId)}/price-chart?brandId=${encodeURIComponent(brand.id)}`
        ),
        fetch(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/captures?section=offers_pricing`
        ),
      ]);

      if (oRes.ok) {
        const json = await oRes.json();
        setOffers(Array.isArray(json.offers) ? json.offers : []);
      }
      if (cRes.ok) {
        const json = await cRes.json();
        setCampaigns(Array.isArray(json.campaigns) ? json.campaigns : []);
      }
      if (pRes.ok) {
        const json = await pRes.json();
        setPriceItems(Array.isArray(json.items) ? json.items : []);
      }
      if (capRes.ok) {
        const json = await capRes.json();
        setBrochureCaptures(Array.isArray(json.captures) ? json.captures : []);
      }
    } finally {
      setLoading(false);
    }
  }, [projectId, brand.id]);

  React.useEffect(() => {
    setFormOpen(false);
    setEditingPriceRow(null);
    setError(null);
    void loadData();
  }, [loadData]);

  function openNewOffer() {
    setForm(EMPTY_OFFER_FORM);
    setFormOpen(true);
    setError(null);
  }

  function openEditOffer(offer: OfferRecord) {
    setForm({
      id: offer.id,
      title: offer.title,
      category: offer.category,
      priceSummary: offer.priceSummary,
      conditions: offer.conditions,
      welcomeBonus: offer.welcomeBonus,
      targetInsight: offer.targetInsight,
      sourceUrl: offer.sourceUrl || "",
      status: offer.status,
      campaignIds: offer.linkedCampaigns.map((c) => c.id),
    });
    setFormOpen(true);
    setError(null);
  }

  async function handleSaveOffer(e: React.FormEvent) {
    e.preventDefault();
    if (!form.title.trim()) {
      setError("Offer title is required.");
      return;
    }
    setSavingOffer(true);
    setError(null);
    try {
      const url = form.id
        ? `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers/${encodeURIComponent(form.id)}`
        : `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers`;
      const res = await fetch(url, {
        method: form.id ? "PATCH" : "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: form.title.trim(),
          category: form.category.trim(),
          priceSummary: form.priceSummary.trim(),
          conditions: form.conditions.trim(),
          welcomeBonus: form.welcomeBonus.trim(),
          targetInsight: form.targetInsight.trim(),
          sourceUrl: form.sourceUrl.trim() || null,
          status: form.status,
          campaignIds: form.campaignIds,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not save offer");
      setFormOpen(false);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save offer");
    } finally {
      setSavingOffer(false);
    }
  }

  async function handleDeleteOffer(offerId: string) {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers/${encodeURIComponent(offerId)}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      await loadData();
    }
  }

  async function handleToggleCampaignLink(
    offer: OfferRecord,
    campaignId: string,
    currentlyLinked: boolean
  ) {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers/${encodeURIComponent(offer.id)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          currentlyLinked
            ? { unlinkCampaignId: campaignId }
            : { linkCampaignId: campaignId }
        ),
      }
    );
    if (res.ok) {
      await loadData();
    }
  }

  async function handleSeedBankingRows() {
    setSeedingRows(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "seed_banking_rows", brandId: brand.id }),
        }
      );
      if (res.ok) {
        await loadData();
      }
    } finally {
      setSeedingRows(false);
    }
  }

  async function handleAddCustomPriceRow(e: React.FormEvent) {
    e.preventDefault();
    if (!newMetricLabel.trim()) return;
    setSavingPrice(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            brandId: brand.id,
            metricLabel: newMetricLabel.trim(),
            valueText: newMetricValue.trim(),
          }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not add price row");
      setNewMetricLabel("");
      setNewMetricValue("");
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add price row");
    } finally {
      setSavingPrice(false);
    }
  }

  async function handleSaveEditingPrice(e: React.FormEvent) {
    e.preventDefault();
    if (!editingPriceRow) return;
    setSavingPrice(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            brandId: brand.id,
            metricKey: editingPriceRow.metricKey,
            metricLabel: editingPriceRow.metricLabel,
            valueText: editingPriceRow.valueText,
            notes: editingPriceRow.notes,
            sourceUrl: editingPriceRow.sourceUrl.trim() || null,
          }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not update price row");
      setEditingPriceRow(null);
      await loadData();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save price row");
    } finally {
      setSavingPrice(false);
    }
  }

  async function handleDeletePriceRow(itemId: string) {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/price-chart?itemId=${encodeURIComponent(itemId)}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      await loadData();
    }
  }

  return (
    <div className="space-y-5">
      {/* Structured Brand Offers Catalog (v0.5) */}
      <div className="rounded-xl border border-border bg-card p-5 space-y-4 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
              <Tag className="size-4 text-indigo-600" />
              Offers &amp; Product Catalog
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Track {brand.name}&apos;s structured offers, welcome bonuses, conditions, and two-way links to Campaign Folders.
            </p>
          </div>
          <NotraButton type="button" variant="primary" size="sm" onClick={openNewOffer}>
            <Plus className="size-3.5" />
            Add Offer
          </NotraButton>
        </div>

        {error && (
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
            {error}
          </div>
        )}

        {formOpen && (
          <form
            onSubmit={handleSaveOffer}
            className="rounded-xl border border-indigo-200 bg-indigo-50/30 p-4 space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-indigo-950">
                {form.id ? "Edit Offer" : "New Brand Offer"}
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
                <span className="text-[11px] font-medium text-foreground">Offer Title *</span>
                <input
                  required
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  placeholder="e.g. Carte Ultim, Compte Metal, Livret Boosté..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">Category</span>
                  <input
                    value={form.category}
                    onChange={(e) => setForm({ ...form, category: e.target.value })}
                    placeholder="e.g. Everyday Card, Savings"
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">Status</span>
                  <select
                    value={form.status}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        status: e.target.value as OfferFormState["status"],
                      })
                    }
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  >
                    <option value="active">Active</option>
                    <option value="draft">Draft</option>
                    <option value="archived">Archived</option>
                  </select>
                </label>
              </div>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Price Summary</span>
                <input
                  value={form.priceSummary}
                  onChange={(e) => setForm({ ...form, priceSummary: e.target.value })}
                  placeholder="e.g. €0/mo (with 1 payment/mo, else €9)"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Welcome Bonus / Promo</span>
                <input
                  value={form.welcomeBonus}
                  onChange={(e) => setForm({ ...form, welcomeBonus: e.target.value })}
                  placeholder="e.g. Up to €150 bonus (Pink Weekend)"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">Key Conditions</span>
                <textarea
                  rows={2}
                  value={form.conditions}
                  onChange={(e) => setForm({ ...form, conditions: e.target.value })}
                  placeholder="Income requirements, minimum deposit, inactivity fee..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Target Audience Insight</span>
                <input
                  value={form.targetInsight}
                  onChange={(e) => setForm({ ...form, targetInsight: e.target.value })}
                  placeholder="Who this offer is positioned for..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">Source URL</span>
                <input
                  type="url"
                  value={form.sourceUrl}
                  onChange={(e) => setForm({ ...form, sourceUrl: e.target.value })}
                  placeholder={`https://${brand.domain}/tarifs`}
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs font-mono"
                />
              </label>

              {campaigns.length > 0 && (
                <div className="md:col-span-2 space-y-1.5">
                  <span className="text-[11px] font-medium text-foreground">
                    Linked Campaign Folders
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {campaigns.map((c) => {
                      const checked = form.campaignIds.includes(c.id);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() =>
                            setForm((prev) => ({
                              ...prev,
                              campaignIds: checked
                                ? prev.campaignIds.filter((id) => id !== c.id)
                                : [...prev.campaignIds, c.id],
                            }))
                          }
                          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium cursor-pointer transition-colors ${
                            checked
                              ? "border-indigo-300 bg-indigo-100 text-indigo-900"
                              : "border-border bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <FolderKanban className="size-3" />
                          {c.name}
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
              <NotraButton type="submit" size="sm" variant="primary" disabled={savingOffer}>
                {savingOffer ? <NotraSpinner /> : <Check className="size-3" />}
                {form.id ? "Save Changes" : "Create Offer"}
              </NotraButton>
            </div>
          </form>
        )}

        {loading ? (
          <p className="text-xs text-muted-foreground">Loading offers...</p>
        ) : offers.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-muted/20 p-5 text-center">
            <p className="text-xs text-muted-foreground">
              No structured offers saved for {brand.name} yet. Click Add Offer to document cards, plans, fees, and welcome bonuses.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {offers.map((offer) => {
              const isHighlighted = highlightedOfferId === offer.id;
              const unlinkedCampaigns = campaigns.filter(
                (c) => !offer.linkedCampaigns.some((lc) => lc.id === c.id)
              );

              return (
                <div
                  key={offer.id}
                  id={`offer-card-${offer.id}`}
                  className={`rounded-xl border p-4 space-y-2.5 transition-colors ${
                    isHighlighted
                      ? "border-indigo-400 bg-indigo-50/30 ring-2 ring-indigo-200"
                      : "border-border bg-background"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="space-y-0.5 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h4 className="text-xs font-semibold text-foreground">
                          {offer.title}
                        </h4>
                        {offer.category && (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                            {offer.category}
                          </span>
                        )}
                        <NotraStatusBadge
                          status={
                            offer.status === "active"
                              ? "ok"
                              : offer.status === "draft"
                                ? "partial"
                                : "unavailable"
                          }
                          label={offer.status}
                        />
                      </div>
                      {offer.priceSummary && (
                        <div className="text-xs font-medium text-indigo-800">
                          {offer.priceSummary}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <NotraButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => openEditOffer(offer)}
                      >
                        <Pencil className="size-3" />
                      </NotraButton>
                      <NotraButton
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => void handleDeleteOffer(offer.id)}
                      >
                        <Trash2 className="size-3 text-rose-600" />
                      </NotraButton>
                    </div>
                  </div>

                  {offer.welcomeBonus && (
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 px-2.5 py-1.5 text-[11px] font-medium text-emerald-950">
                      Bonus: {offer.welcomeBonus}
                    </div>
                  )}

                  {offer.conditions && (
                    <p className="text-[11px] text-muted-foreground leading-relaxed">
                      <span className="font-medium text-foreground">Conditions:</span>{" "}
                      {offer.conditions}
                    </p>
                  )}

                  {offer.targetInsight && (
                    <p className="text-[11px] text-muted-foreground">
                      <span className="font-medium text-foreground">Target:</span>{" "}
                      {offer.targetInsight}
                    </p>
                  )}

                  {offer.sourceUrl && (
                    <div>
                      <SafeExternalLink
                        href={offer.sourceUrl}
                        className="inline-flex items-center gap-1 text-[11px] text-indigo-700 hover:underline font-mono"
                      >
                        {formatUrlForDisplay(offer.sourceUrl)}
                        <ExternalLink className="size-2.5" />
                      </SafeExternalLink>
                    </div>
                  )}

                  {/* Two-way Linked Campaigns badges + inline picker */}
                  <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-border/60">
                    <span className="inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                      <Link2 className="size-3" /> Linked Campaigns:
                    </span>
                    {offer.linkedCampaigns.length === 0 ? (
                      <span className="text-[10px] text-muted-foreground">None</span>
                    ) : (
                      offer.linkedCampaigns.map((lc) => (
                        <span
                          key={lc.id}
                          className="inline-flex items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-900"
                        >
                          <button
                            type="button"
                            onClick={() => onJumpToCampaign?.(lc.id)}
                            className="inline-flex items-center gap-1 hover:underline cursor-pointer"
                          >
                            <FolderKanban className="size-2.5" />
                            {lc.name}
                          </button>
                          <button
                            type="button"
                            title="Unlink campaign"
                            onClick={() =>
                              void handleToggleCampaignLink(offer, lc.id, true)
                            }
                            className="ml-0.5 text-indigo-700 hover:text-rose-700 cursor-pointer"
                          >
                            <X className="size-2.5" />
                          </button>
                        </span>
                      ))
                    )}

                    {unlinkedCampaigns.length > 0 && (
                      <select
                        aria-label={`Link campaign to ${offer.title}`}
                        defaultValue=""
                        onChange={(e) => {
                          if (e.target.value) {
                            void handleToggleCampaignLink(
                              offer,
                              e.target.value,
                              false
                            );
                            e.target.value = "";
                          }
                        }}
                        className="rounded-md border border-input bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground"
                      >
                        <option value="">+ Link campaign...</option>
                        {unlinkedCampaigns.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Per-Brand Editable Price Chart (Grille tarifaire) */}
      <div className="rounded-xl border border-border bg-card p-5 space-y-4 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              {brand.name} Price Chart (Grille tarifaire)
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Values edited here also appear automatically in the side-by-side Project Price Chart.
            </p>
          </div>
          <NotraButton
            type="button"
            variant="secondary"
            size="sm"
            disabled={seedingRows}
            onClick={() => void handleSeedBankingRows()}
          >
            {seedingRows ? (
              <NotraSpinner />
            ) : (
              <Sparkles className="size-3 text-amber-600" />
            )}
            Add Banking Fee Rows
          </NotraButton>
        </div>

        {editingPriceRow && (
          <form
            onSubmit={handleSaveEditingPrice}
            className="rounded-xl border border-indigo-200 bg-indigo-50/30 p-3.5 space-y-2.5"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-indigo-950">
                Edit &ldquo;{editingPriceRow.metricLabel}&rdquo;
              </span>
              <button
                type="button"
                onClick={() => setEditingPriceRow(null)}
                className="text-xs text-muted-foreground hover:text-foreground cursor-pointer"
              >
                Cancel
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
              <input
                value={editingPriceRow.valueText}
                onChange={(e) =>
                  setEditingPriceRow({
                    ...editingPriceRow,
                    valueText: e.target.value,
                  })
                }
                placeholder="Price / value"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
              <input
                value={editingPriceRow.notes}
                onChange={(e) =>
                  setEditingPriceRow({
                    ...editingPriceRow,
                    notes: e.target.value,
                  })
                }
                placeholder="Notes or conditions"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
              <input
                type="url"
                value={editingPriceRow.sourceUrl}
                onChange={(e) =>
                  setEditingPriceRow({
                    ...editingPriceRow,
                    sourceUrl: e.target.value,
                  })
                }
                placeholder="Source URL (optional)"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs font-mono"
              />
            </div>
            <div className="flex justify-end">
              <NotraButton
                type="submit"
                size="sm"
                variant="primary"
                disabled={savingPrice}
              >
                <Check className="size-3" /> Save Row
              </NotraButton>
            </div>
          </form>
        )}

        {priceItems.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No price chart rows yet for {brand.name}. Use &ldquo;Add Banking Fee Rows&rdquo; or add a custom metric below.
          </p>
        ) : (
          <NotraFramedTable>
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="px-3 py-2 font-semibold text-foreground">Metric</th>
                  <th className="px-3 py-2 font-semibold text-foreground">Value</th>
                  <th className="px-3 py-2 font-semibold text-foreground">Notes &amp; Source</th>
                  <th className="px-2 py-2 w-16" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {priceItems.map((item) => (
                  <tr key={item.id} className="hover:bg-muted/20">
                    <td className="px-3 py-2 font-medium text-foreground">
                      {item.metricLabel}
                    </td>
                    <td className="px-3 py-2">
                      {item.valueText ? (
                        <span className="font-medium text-foreground">
                          {item.valueText}
                        </span>
                      ) : (
                        <span className="italic text-muted-foreground">Not set</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-2">
                        {item.notes && <span>{item.notes}</span>}
                        {item.sourceUrl && (
                          <SafeExternalLink
                            href={item.sourceUrl}
                            className="inline-flex items-center gap-0.5 text-indigo-700 hover:underline text-[11px]"
                          >
                            Source <ExternalLink className="size-2.5" />
                          </SafeExternalLink>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-2 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() =>
                          setEditingPriceRow({
                            metricKey: item.metricKey,
                            metricLabel: item.metricLabel,
                            valueText: item.valueText,
                            notes: item.notes,
                            sourceUrl: item.sourceUrl || "",
                          })
                        }
                        className="p-1 text-muted-foreground hover:text-foreground cursor-pointer"
                        title="Edit row"
                      >
                        <Pencil className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeletePriceRow(item.id)}
                        className="p-1 text-muted-foreground hover:text-rose-700 cursor-pointer"
                        title="Delete row"
                      >
                        <Trash2 className="size-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </NotraFramedTable>
        )}

        <form
          onSubmit={handleAddCustomPriceRow}
          className="flex flex-wrap items-center gap-2"
        >
          <input
            value={newMetricLabel}
            onChange={(e) => setNewMetricLabel(e.target.value)}
            placeholder="Custom metric (e.g. Overdraft fee, Pro tier...)"
            className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs w-60"
          />
          <input
            value={newMetricValue}
            onChange={(e) => setNewMetricValue(e.target.value)}
            placeholder="Value (e.g. €0, 1.5%, €9.90/mo)"
            className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs w-52"
          />
          <NotraButton
            type="submit"
            size="sm"
            variant="secondary"
            disabled={savingPrice || !newMetricLabel.trim()}
          >
            <Plus className="size-3" />
            Add Row
          </NotraButton>
        </form>
      </div>

      {/* Live Fee Brochure PDF Manual Capture Upload Card */}
      <ManualCaptureSlotCard
        projectId={projectId}
        brandId={brand.id}
        slot={FEE_BROCHURE_SLOT}
        captures={brochureCaptures}
        onChanged={loadData}
      />

      {/* Automated Public Offer & Pricing Pages Check */}
      <div className="rounded-xl border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Public Offer &amp; Pricing Pages
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Checked public tariff pages, fee brochures, and pinned offer URLs for {brand.name}.
            </p>
          </div>
          <NotraButton variant="secondary" size="sm" onClick={onOpenSettings}>
            <SlidersHorizontal className="size-3.5" />
            Edit Pinned URLs
          </NotraButton>
        </div>

        {!offersObs || offersVal.offerPages.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No offer pages checked yet. Click Refresh Data or pin a pricing URL in Brand Settings.
          </p>
        ) : (
          <div className="space-y-2.5">
            {offersVal.offerPages.map((page, idx) => {
              const targetUrl = page.finalUrl || page.requestedUrl;
              return (
                <div
                  key={idx}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background p-3.5"
                >
                  <div className="space-y-1 min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <SafeExternalLink
                        href={targetUrl}
                        className="text-xs font-semibold text-foreground hover:text-indigo-700 hover:underline inline-flex items-center gap-1 truncate max-w-full"
                      >
                        {page.title || formatUrlForDisplay(targetUrl)}
                        <ExternalLink className="size-3 shrink-0" />
                      </SafeExternalLink>
                      <NotraStatusBadge
                        status={page.reachable ? "ok" : "unavailable"}
                        label={page.reachable ? "Live" : "Unavailable"}
                      />
                      {page.isPdf && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground">
                          <FileText className="size-2.5" /> PDF Brochure
                        </span>
                      )}
                      {page.source === "pinned_override" && (
                        <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-700">
                          Pinned
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-muted-foreground truncate">
                      {targetUrl}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span>
                        {page.reachable
                          ? page.isPdf
                            ? "Downloadable fee document"
                            : page.hasStaticPriceTokens
                              ? "Static price mentions detected on page"
                              : "Interactive or script-rendered pricing"
                          : "Could not load page publicly"}
                      </span>
                      {devMode && (
                        <span className="font-mono">
                          · HTTP {page.status} · {page.latencyMs}ms · {page.source}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="rounded-lg border border-border/80 bg-muted/30 px-3.5 py-2.5 text-[11px] text-muted-foreground">
          Note: Automated checks confirm whether public offer pages are live and show visible price mentions. Interactive calculators and multi-page fee PDFs still require manual review.
        </div>
      </div>

      {brand.overrides.offerUrls && brand.overrides.offerUrls.length > 0 && (
        <div className="rounded-xl border border-border bg-card p-4 space-y-2">
          <h4 className="text-xs font-semibold text-foreground">
            Pinned Offer URLs ({brand.overrides.offerUrls.length})
          </h4>
          <ul className="space-y-1">
            {brand.overrides.offerUrls.map((url, idx) => (
              <li key={idx} className="text-xs">
                <SafeExternalLink
                  href={url}
                  className="inline-flex items-center gap-1 text-indigo-700 hover:underline font-mono text-[11px]"
                >
                  {url} <ExternalLink className="size-3" />
                </SafeExternalLink>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
