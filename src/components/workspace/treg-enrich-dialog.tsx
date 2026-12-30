"use client";

import * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { AlertCircle, AlertTriangle, CheckCircle2, Coins, ShieldCheck, X } from "lucide-react";
import { NotraButton, NotraSpinner, NotraStatusBadge } from "@/components/notra/primitives";
import type { BrandInput } from "@/lib/types";
import type { TregExecuteResult, TregQuoteResult } from "@/lib/treg/connector";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
  type AllowlistedTregEndpoint,
} from "@/lib/treg/endpoints";
import { getStatusDisplay } from "@/lib/ui/labels";
import { formatUsd } from "@/lib/utils";

export interface TregImportBannerSummary {
  tone: "success" | "partial" | "error";
  title: string;
  okCount: number;
  failedCount: number;
  totalCount: number;
}

/**
 * Derives an honest completion banner strictly from per-brand execution statuses
 * so failed or timed-out imports NEVER show a green "Import Complete" banner.
 */
export function summarizeTregImportOutcome(
  execResult: Pick<TregExecuteResult, "results" | "costStatus">
): TregImportBannerSummary {
  const results = Array.isArray(execResult.results) ? execResult.results : [];
  const totalCount = results.length;
  const okCount = results.filter((r) => r.status === "ok").length;
  const failedCount = totalCount - okCount;

  if (totalCount === 0 || okCount === 0) {
    return {
      tone: "error",
      title:
        execResult.costStatus === "uncertain"
          ? "Import Failed — Billing Pending Check"
          : "Import Failed",
      okCount,
      failedCount,
      totalCount,
    };
  }

  if (failedCount > 0) {
    return {
      tone: "partial",
      title: `Import Partially Completed (${okCount}/${totalCount} succeeded)`,
      okCount,
      failedCount,
      totalCount,
    };
  }

  return {
    tone: "success",
    title: "Import Complete",
    okCount,
    failedCount,
    totalCount,
  };
}

export function TregEnrichDialog({
  open,
  onOpenChange,
  projectId,
  brands,
  defaultBrandId,
  vaultReady,
  tregConfigured,
  devMode = false,
  onOpenSettings,
  onCompleted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  brands: BrandInput[];
  defaultBrandId?: string | null;
  vaultReady: boolean;
  tregConfigured: boolean;
  devMode?: boolean;
  onOpenSettings: () => void;
  onCompleted: () => Promise<void>;
}) {
  const pinnedBrands = brands.filter((b) => Boolean(b.overrides.metaPageId?.trim()));
  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  const [selectedEndpoint, setSelectedEndpoint] =
    React.useState<AllowlistedTregEndpoint>(SCRAPECREATORS_TREG_ENDPOINT);
  const [quote, setQuote] = React.useState<TregQuoteResult | null>(null);
  const [execResult, setExecResult] = React.useState<TregExecuteResult | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      if (defaultBrandId && pinnedBrands.some((b) => b.id === defaultBrandId)) {
        setSelectedIds([defaultBrandId]);
      } else {
        setSelectedIds(pinnedBrands.map((b) => b.id));
      }
      setSelectedEndpoint(SCRAPECREATORS_TREG_ENDPOINT);
      setQuote(null);
      setExecResult(null);
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId, defaultBrandId]);

  function toggleBrand(id: string) {
    setQuote(null);
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  async function handleRequestQuote() {
    setLoading(true);
    setError(null);
    setQuote(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/enrich/treg/quote`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            brandIds: selectedIds,
            endpoint: selectedEndpoint,
          }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to check price");
      setQuote(json.quote);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to check price");
    } finally {
      setLoading(false);
    }
  }

  async function handleApproveAndExecute() {
    if (!quote) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/enrich/treg/execute`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            approvalTokenId: quote.approvalTokenId,
            brandIds: selectedIds,
            endpoint: quote.endpoint,
          }),
        }
      );
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Import failed");
      setExecResult(json.result);
      await onCompleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Import failed");
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 w-full max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-card p-5 shadow-2xl space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex size-9 items-center justify-center rounded-lg border border-indigo-200 bg-indigo-50">
                <Coins className="size-4 text-indigo-700" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-foreground">
                  {devMode
                    ? "Layer 2 Metered Enrichment — Treg Meta Ads"
                    : "Import Meta Ad Library"}
                </Dialog.Title>
                <Dialog.Description
                  className={`text-xs text-muted-foreground ${devMode ? "font-mono" : ""}`}
                >
                  {devMode
                    ? `${selectedEndpoint} (single page)`
                    : "Fetch active Meta ads sorted by impressions with upfront cost approval"}
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted cursor-pointer">
              <X className="size-4" />
            </Dialog.Close>
          </div>

          {!vaultReady || !tregConfigured ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-4 space-y-2 text-xs text-amber-950">
              <p className="font-medium">
                {!vaultReady
                  ? devMode
                    ? "Vault master key is not configured (fail-closed)."
                    : "Encryption setup is required before connecting an Ad Library key."
                  : "Connect your Meta Ad Library key in Settings first."}
              </p>
              <p className="text-amber-800">
                {devMode
                  ? "Configure your separated master key and save your Treg token in Settings Vault to run metered Meta Ad Library lookups."
                  : "Once connected in Settings, you can review the exact cost before importing active Meta ads."}
              </p>
              <NotraButton
                type="button"
                variant="primary"
                onClick={() => {
                  onOpenChange(false);
                  onOpenSettings();
                }}
              >
                Open Settings
              </NotraButton>
            </div>
          ) : pinnedBrands.length === 0 ? (
            <div className="rounded-xl border border-border bg-muted/40 p-4 text-xs text-muted-foreground space-y-1.5">
              <p className="font-medium text-foreground">
                No brands have a Meta Page ID saved yet
              </p>
              <p>
                Open any brand from the sidebar, click{" "}
                <span className="font-medium text-foreground">Brand Settings</span>, and add its Meta Page ID to enable Ad Library imports.
              </p>
            </div>
          ) : execResult ? (
            (() => {
              const banner = summarizeTregImportOutcome(execResult);
              const bannerClasses =
                banner.tone === "success"
                  ? "border-emerald-200 bg-emerald-50/70 text-emerald-900"
                  : banner.tone === "partial"
                    ? "border-amber-200 bg-amber-50/80 text-amber-950"
                    : "border-rose-200 bg-rose-50/80 text-rose-950";
              return (
                <div className="space-y-3">
                  <div className={`rounded-xl border p-3.5 text-xs space-y-1 ${bannerClasses}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-semibold">
                        {banner.tone === "success" ? (
                          <CheckCircle2 className="size-4 text-emerald-700" />
                        ) : banner.tone === "partial" ? (
                          <AlertTriangle className="size-4 text-amber-700" />
                        ) : (
                          <AlertCircle className="size-4 text-rose-700" />
                        )}
                        {banner.title}
                      </span>
                      <NotraStatusBadge
                        status={getStatusDisplay(execResult.costStatus, devMode).badgeStatus}
                        label={getStatusDisplay(execResult.costStatus, devMode).label}
                      />
                    </div>
                    <p className="opacity-90">
                      Quoted: {formatUsd(execResult.quotedCostUsd)} · Total:{" "}
                      {execResult.actualCostUsd === null
                        ? "Pending confirmation (check Treg account)"
                        : formatUsd(execResult.actualCostUsd)}
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    {execResult.results.map((r) => {
                      const st = getStatusDisplay(r.status, devMode);
                      return (
                        <div
                          key={r.brandId}
                          className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs"
                        >
                          <div>
                            <span className="font-medium text-foreground">{r.brandName}</span>
                            <p className="text-[11px] text-muted-foreground">
                              {r.error
                                ? r.error
                                : `${r.activeAdCount ?? r.adsReturned} ads${r.truncated ? " (first page)" : ""}`}
                            </p>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] font-mono text-muted-foreground">
                              {r.cached ? "$0.00 cached" : formatUsd(r.costUsd)}
                            </span>
                            <NotraStatusBadge status={st.badgeStatus} label={st.label} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="flex justify-end">
                    <NotraButton variant="primary" onClick={() => onOpenChange(false)}>
                      Done
                    </NotraButton>
                  </div>
                </div>
              );
            })()
          ) : (
            <div className="space-y-4">
              <div className="space-y-2">
                <p className="text-xs font-medium text-foreground">
                  Select brands to import active ads for:
                </p>
                <div className="space-y-1.5">
                  {pinnedBrands.map((b) => (
                    <label
                      key={b.id}
                      className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs cursor-pointer hover:bg-muted/40"
                    >
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={selectedIds.includes(b.id)}
                          onChange={() => toggleBrand(b.id)}
                          className="rounded border-input"
                        />
                        <span className="font-medium">{b.name}</span>
                        <span className="text-muted-foreground text-[11px]">
                          {b.domain}
                        </span>
                      </span>
                      <span className="text-[11px] font-mono text-indigo-700">
                        Page {b.overrides.metaPageId}
                      </span>
                    </label>
                  ))}
                </div>
              </div>

              {devMode ? (
                <div className="space-y-1.5">
                  <label className="text-[11px] font-medium text-foreground block">
                    Treg Provider Endpoint
                  </label>
                  <select
                    value={selectedEndpoint}
                    onChange={(e) => {
                      setQuote(null);
                      setSelectedEndpoint(e.target.value as AllowlistedTregEndpoint);
                    }}
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs font-mono"
                  >
                    <option value={SCRAPECREATORS_TREG_ENDPOINT}>
                      scrapecreators.v1-facebook-adlibrary-company-ads (~$0.00188/call · default)
                    </option>
                    <option value={ALLOWLISTED_TREG_ENDPOINT}>
                      virloai.meta-ads.library.advertiser (~$0.01/call · fallback)
                    </option>
                  </select>
                </div>
              ) : (
                <div className="flex items-center justify-between text-[11px] text-muted-foreground rounded-lg border border-border/70 bg-muted/30 px-3 py-2">
                  <span>
                    Source:{" "}
                    <strong className="text-foreground">
                      {selectedEndpoint === SCRAPECREATORS_TREG_ENDPOINT
                        ? "ScrapeCreators (Rich creatives & impression order)"
                        : "Virlo Meta Ads (Fallback)"}
                    </strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setQuote(null);
                      setSelectedEndpoint((prev) =>
                        prev === SCRAPECREATORS_TREG_ENDPOINT
                          ? ALLOWLISTED_TREG_ENDPOINT
                          : SCRAPECREATORS_TREG_ENDPOINT
                      );
                    }}
                    className="text-indigo-700 hover:underline font-medium cursor-pointer"
                  >
                    {selectedEndpoint === SCRAPECREATORS_TREG_ENDPOINT
                      ? "Use fallback"
                      : "Use default"}
                  </button>
                </div>
              )}

              {quote && (
                <div className="rounded-xl border border-indigo-200 bg-indigo-50/60 p-4 space-y-2.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-950">
                      <ShieldCheck className="size-4 text-indigo-700" />
                      Confirmed Cost Estimate
                    </span>
                    <span className="font-mono font-semibold text-indigo-950">
                      Total: {formatUsd(quote.quotedTotalUsd)}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-[11px] text-indigo-900">
                    <div>Rate: {formatUsd(quote.unitPriceUsd)}/brand</div>
                    <div>Fresh lookups: {quote.uncachedCalls}</div>
                    <div>Recent cache: {quote.cachedCalls} ($0)</div>
                  </div>
                  {devMode ? (
                    <div className="rounded-md bg-white/70 border border-indigo-200/70 px-2.5 py-1.5 text-[10px] font-mono text-indigo-950 space-y-0.5">
                      <div>Endpoint: {quote.endpoint}</div>
                      <div>Approval Token: {quote.approvalTokenId}</div>
                      <div>Expires: {quote.expiresAt}</div>
                    </div>
                  ) : (
                    <p className="text-[11px] text-indigo-900/80">
                      Protected against duplicate charges. You will only be billed after approving below.
                    </p>
                  )}
                </div>
              )}

              {error && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
                  <AlertCircle className="size-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => onOpenChange(false)}
                  disabled={loading}
                >
                  Cancel ($0)
                </NotraButton>
                {!quote ? (
                  <NotraButton
                    type="button"
                    variant="primary"
                    onClick={handleRequestQuote}
                    disabled={loading || selectedIds.length === 0}
                  >
                    {loading && <NotraSpinner />}
                    Check Cost Estimate
                  </NotraButton>
                ) : (
                  <NotraButton
                    type="button"
                    variant="accent"
                    onClick={handleApproveAndExecute}
                    disabled={loading}
                  >
                    {loading && <NotraSpinner />}
                    Approve &amp; Import ({formatUsd(quote.quotedTotalUsd)})
                  </NotraButton>
                )}
              </div>
            </div>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
