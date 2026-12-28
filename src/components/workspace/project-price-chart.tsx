"use client";

import * as React from "react";
import { Check, ExternalLink, Plus, Sparkles, Trash2 } from "lucide-react";
import {
  NotraButton,
  NotraFramedTable,
  NotraSpinner,
} from "@/components/notra/primitives";
import type { BrandInput } from "@/lib/types";
import type { PriceChartItemRecord } from "@/lib/workspace/offers-service";
import { SafeExternalLink } from "./brand-tabs/shared";

interface MetricRow {
  metricKey: string;
  metricLabel: string;
  byBrand: Record<string, PriceChartItemRecord>;
}

export function ProjectPriceChart({
  projectId,
  brands,
  onSelectBrand,
}: {
  projectId: string;
  brands: BrandInput[];
  onSelectBrand?: (brandId: string) => void;
}) {
  const [items, setItems] = React.useState<PriceChartItemRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [seeding, setSeeding] = React.useState(false);
  const [newMetricLabel, setNewMetricLabel] = React.useState("");
  const [addingRow, setAddingRow] = React.useState(false);
  const [editingCell, setEditingCell] = React.useState<{
    brandId: string;
    metricKey: string;
    metricLabel: string;
    valueText: string;
    notes: string;
    sourceUrl: string;
  } | null>(null);
  const [savingCell, setSavingCell] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const loadItems = React.useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/price-chart`
      );
      if (res.ok) {
        const json = await res.json();
        setItems(Array.isArray(json.items) ? json.items : []);
      }
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  React.useEffect(() => {
    void loadItems();
  }, [loadItems]);

  const rows: MetricRow[] = React.useMemo(() => {
    const map = new Map<string, MetricRow>();
    for (const item of items) {
      let row = map.get(item.metricKey);
      if (!row) {
        row = {
          metricKey: item.metricKey,
          metricLabel: item.metricLabel,
          byBrand: {},
        };
        map.set(item.metricKey, row);
      }
      row.byBrand[item.brandId] = item;
    }
    return [...map.values()];
  }, [items]);

  async function handleSeedBankingRows() {
    setSeeding(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action: "seed_banking_rows" }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not add banking fee rows");
      setItems(Array.isArray(json.items) ? json.items : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to seed rows");
    } finally {
      setSeeding(false);
    }
  }

  async function handleAddCustomMetric(e: React.FormEvent) {
    e.preventDefault();
    const label = newMetricLabel.trim();
    if (!label || brands.length === 0) return;
    setAddingRow(true);
    setError(null);
    try {
      // Seed an empty cell on the first brand so the row appears immediately for all brands
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            brandId: brands[0].id,
            metricLabel: label,
            valueText: "",
          }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not add metric row");
      setNewMetricLabel("");
      await loadItems();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add metric");
    } finally {
      setAddingRow(false);
    }
  }

  async function handleSaveCell(e: React.FormEvent) {
    e.preventDefault();
    if (!editingCell) return;
    setSavingCell(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            brandId: editingCell.brandId,
            metricKey: editingCell.metricKey,
            metricLabel: editingCell.metricLabel,
            valueText: editingCell.valueText,
            notes: editingCell.notes,
            sourceUrl: editingCell.sourceUrl.trim() || null,
          }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not save price cell");
      setEditingCell(null);
      await loadItems();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save cell");
    } finally {
      setSavingCell(false);
    }
  }

  async function handleDeleteMetricRow(metricKey: string) {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/price-chart?metricKey=${encodeURIComponent(metricKey)}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      await loadItems();
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            Side-by-Side Price Chart (Grille tarifaire)
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Compare fees, cards, bonuses, or any custom pricing dimension across every tracked brand. Click any cell to edit.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <NotraButton
            type="button"
            variant="secondary"
            size="sm"
            disabled={seeding}
            onClick={() => void handleSeedBankingRows()}
          >
            {seeding ? <NotraSpinner /> : <Sparkles className="size-3 text-amber-600" />}
            Add Banking Fee Rows
          </NotraButton>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
          {error}
        </div>
      )}

      {editingCell && (
        <form
          onSubmit={handleSaveCell}
          className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs font-semibold text-indigo-950">
              Edit &ldquo;{editingCell.metricLabel}&rdquo; —{" "}
              {brands.find((b) => b.id === editingCell.brandId)?.name}
            </div>
            <NotraButton
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setEditingCell(null)}
            >
              Cancel
            </NotraButton>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">Price / Value</span>
              <input
                value={editingCell.valueText}
                onChange={(e) =>
                  setEditingCell({ ...editingCell, valueText: e.target.value })
                }
                placeholder="e.g. €0/mo (1 tx/mo)"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">Notes / Conditions</span>
              <input
                value={editingCell.notes}
                onChange={(e) =>
                  setEditingCell({ ...editingCell, notes: e.target.value })
                }
                placeholder="Optional condition or tier caveat"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">Source URL</span>
              <input
                type="url"
                value={editingCell.sourceUrl}
                onChange={(e) =>
                  setEditingCell({ ...editingCell, sourceUrl: e.target.value })
                }
                placeholder="https://..."
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>
          </div>
          <div className="flex justify-end">
            <NotraButton type="submit" size="sm" variant="primary" disabled={savingCell}>
              {savingCell ? <NotraSpinner /> : <Check className="size-3" />}
              Save Cell
            </NotraButton>
          </div>
        </form>
      )}

      {loading ? (
        <div className="rounded-xl border border-border bg-card p-6 text-xs text-muted-foreground">
          Loading price chart...
        </div>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-muted/20 p-6 text-center space-y-3">
          <p className="text-xs text-muted-foreground">
            No price chart rows yet. Start with the 1-click Banking Fee Rows template or add any custom pricing metric below.
          </p>
          <div className="flex justify-center">
            <NotraButton
              type="button"
              variant="primary"
              size="sm"
              disabled={seeding}
              onClick={() => void handleSeedBankingRows()}
            >
              <Sparkles className="size-3" />
              Add Banking Fee Rows
            </NotraButton>
          </div>
        </div>
      ) : (
        <NotraFramedTable>
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                <th className="px-3.5 py-2.5 font-semibold text-foreground min-w-[180px]">
                  Pricing Dimension
                </th>
                {brands.map((brand) => (
                  <th
                    key={brand.id}
                    className="px-3.5 py-2.5 font-semibold text-foreground min-w-[160px]"
                  >
                    {onSelectBrand ? (
                      <button
                        type="button"
                        onClick={() => onSelectBrand(brand.id)}
                        className="hover:text-indigo-700 hover:underline cursor-pointer text-left"
                      >
                        {brand.name}
                      </button>
                    ) : (
                      brand.name
                    )}
                  </th>
                ))}
                <th className="px-2 py-2.5 w-8" />
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => (
                <tr key={row.metricKey} className="hover:bg-muted/20">
                  <td className="px-3.5 py-2.5 font-medium text-foreground align-top">
                    {row.metricLabel}
                  </td>
                  {brands.map((brand) => {
                    const cell = row.byBrand[brand.id];
                    return (
                      <td key={brand.id} className="px-3.5 py-2.5 align-top">
                        <button
                          type="button"
                          onClick={() =>
                            setEditingCell({
                              brandId: brand.id,
                              metricKey: row.metricKey,
                              metricLabel: row.metricLabel,
                              valueText: cell?.valueText || "",
                              notes: cell?.notes || "",
                              sourceUrl: cell?.sourceUrl || "",
                            })
                          }
                          className="w-full text-left rounded-lg border border-transparent hover:border-indigo-200 hover:bg-indigo-50/40 px-2 py-1 -mx-2 -my-1 transition-colors cursor-pointer"
                        >
                          <div
                            className={`text-xs ${
                              cell?.valueText
                                ? "font-medium text-foreground"
                                : "text-muted-foreground italic"
                            }`}
                          >
                            {cell?.valueText || "+ Add value"}
                          </div>
                          {cell?.notes && (
                            <div className="text-[11px] text-muted-foreground line-clamp-2 mt-0.5">
                              {cell.notes}
                            </div>
                          )}
                        </button>
                        {cell?.sourceUrl && (
                          <SafeExternalLink
                            href={cell.sourceUrl}
                            className="inline-flex items-center gap-0.5 text-[10px] text-indigo-700 hover:underline mt-1"
                          >
                            Source <ExternalLink className="size-2.5" />
                          </SafeExternalLink>
                        )}
                      </td>
                    );
                  })}
                  <td className="px-2 py-2.5 align-top">
                    <button
                      type="button"
                      title={`Remove ${row.metricLabel} row`}
                      onClick={() => void handleDeleteMetricRow(row.metricKey)}
                      className="p-1 text-muted-foreground hover:text-rose-700 cursor-pointer"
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
        onSubmit={handleAddCustomMetric}
        className="flex flex-wrap items-center gap-2 pt-1"
      >
        <input
          value={newMetricLabel}
          onChange={(e) => setNewMetricLabel(e.target.value)}
          placeholder="Add custom row (e.g. Overdraft fee, Pro tier, Delivery cost...)"
          className="rounded-lg border border-input bg-card px-3 py-1.5 text-xs w-80 max-w-full focus:outline-none focus:ring-2 focus:ring-primary/20"
        />
        <NotraButton
          type="submit"
          size="sm"
          variant="secondary"
          disabled={addingRow || !newMetricLabel.trim()}
        >
          <Plus className="size-3" />
          Add Custom Metric
        </NotraButton>
      </form>
    </div>
  );
}
