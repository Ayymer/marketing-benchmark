"use client";

import * as React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { KeyRound, ShieldAlert, ShieldCheck, Trash2, X } from "lucide-react";
import { NotraButton, NotraStatusBadge } from "@/components/notra/primitives";
import type { VaultStatusResponse } from "@/lib/vault/store";
import { formatRelativeTime } from "@/lib/utils";

export function SettingsVaultDialog({
  open,
  onOpenChange,
  vaultStatus,
  onRefreshVault,
  devMode = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  vaultStatus: VaultStatusResponse | null;
  onRefreshVault: () => Promise<void>;
  devMode?: boolean;
}) {
  const [tokenInput, setTokenInput] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);

  const tregSecret = vaultStatus?.secrets.find(
    (s) => s.secretKey === "treg_api_token"
  );

  async function handleSaveToken(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await fetch("/api/settings/vault", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          secretKey: "treg_api_token",
          provider: "treg",
          token: tokenInput,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Failed to save API token");
      }
      setTokenInput("");
      setSuccess(
        `Saved encrypted Meta Ads token (ending in ••••${json.secret.hintLast4}).`
      );
      await onRefreshVault();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save token");
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveToken() {
    setBusy(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await fetch("/api/settings/vault?secretKey=treg_api_token", {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Failed to remove token");
      setSuccess("Removed saved API token.");
      await onRefreshVault();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to remove token");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 w-full max-w-lg -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-border bg-card p-5 shadow-2xl space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex size-9 items-center justify-center rounded-lg border border-border bg-muted/50">
                <KeyRound className="size-4 text-foreground" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-foreground">
                  {devMode ? "Settings Vault (OWASP Key Separation)" : "Settings"}
                </Dialog.Title>
                <Dialog.Description className="text-xs text-muted-foreground">
                  {devMode
                    ? "AES-256-GCM encrypted SQLite token store · Plaintext is never returned"
                    : "Manage optional API connections for Meta Ad Library imports"}
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close className="rounded-lg p-1.5 text-muted-foreground hover:bg-muted cursor-pointer">
              <X className="size-4" />
            </Dialog.Close>
          </div>

          {/* Storage encryption status banner */}
          {vaultStatus?.vaultReady ? (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-900 space-y-1">
              <div className="flex items-center gap-2 font-medium">
                <ShieldCheck className="size-4 text-emerald-700" />
                {devMode
                  ? `Master key active (${vaultStatus.keySource})`
                  : "Encrypted credential storage is active"}
              </div>
              {vaultStatus.permissionWarning && devMode && (
                <p className="text-[11px] text-amber-800">
                  {vaultStatus.permissionWarning}
                </p>
              )}
            </div>
          ) : (
            <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 text-xs text-amber-950 space-y-2">
              <div className="flex items-center gap-2 font-semibold text-amber-900">
                <ShieldAlert className="size-4 text-amber-700 shrink-0" />
                {devMode
                  ? "Vault fail-closed: Master key not configured"
                  : "Encryption setup required for paid Ad Library imports"}
              </div>
              <p className="text-[11px] leading-relaxed text-amber-900/90">
                {devMode
                  ? vaultStatus?.keyError ||
                    "Configure a 32-byte master key outside DATA_DIR to store BYOK credentials. Free Layer 1 benchmark runs remain 100% usable."
                  : "To save optional API keys securely, ask your workspace admin to configure an encryption key on the server. Free data refreshes continue working normally."}
              </p>
              <pre className="rounded-lg bg-amber-950/95 p-2.5 text-[11px] text-amber-100 font-mono overflow-x-auto">
                {`export BENCHMARK_VAULT_KEY=$(openssl rand -hex 32)`}
              </pre>
            </div>
          )}

          {/* Meta Ad Library / Treg API Token Card */}
          <div className="rounded-xl border border-border p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h4 className="text-xs font-semibold text-foreground">
                  {devMode ? "Treg API Token (`X-Treg-Token`)" : "Meta Ad Library Connector (Treg)"}
                </h4>
                <p className="text-[11px] text-muted-foreground">
                  {devMode ? (
                    <>
                      Allowlisted v0 scope:{" "}
                      <code>virloai.meta-ads.library.advertiser</code> only
                    </>
                  ) : (
                    "Optional key to import live active Meta ads with upfront cost approval."
                  )}
                </p>
              </div>
              <NotraStatusBadge
                status={tregSecret ? "ok" : "unavailable"}
                label={
                  tregSecret
                    ? `Connected · ••••${tregSecret.hintLast4}`
                    : "Not connected"
                }
              />
            </div>

            {tregSecret && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 px-3 py-2 text-[11px] text-muted-foreground">
                <span>Updated {formatRelativeTime(tregSecret.updatedAt)}</span>
                <span>
                  Last used:{" "}
                  {tregSecret.lastVerifiedAt
                    ? formatRelativeTime(tregSecret.lastVerifiedAt)
                    : "Not yet used"}
                </span>
                <NotraButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={handleRemoveToken}
                  disabled={busy}
                  className="text-rose-700 hover:text-rose-800 hover:bg-rose-50"
                >
                  <Trash2 className="size-3" />
                  Remove
                </NotraButton>
              </div>
            )}

            <form onSubmit={handleSaveToken} className="space-y-2.5">
              <input
                type="password"
                autoComplete="off"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                disabled={!vaultStatus?.vaultReady || busy}
                placeholder={
                  tregSecret
                    ? "Enter a new token to replace the saved one..."
                    : "Paste your Treg API token..."
                }
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-50"
              />
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">
                  {devMode
                    ? "Sent via X-Treg-Token · Never Authorization: Bearer"
                    : "Encrypted at rest and never shown again"}
                </span>
                <NotraButton
                  type="submit"
                  variant="primary"
                  disabled={!vaultStatus?.vaultReady || busy || tokenInput.trim().length < 8}
                >
                  {tregSecret ? "Replace Token" : "Save Token"}
                </NotraButton>
              </div>
            </form>

            {success && (
              <p className="text-xs font-medium text-emerald-700">{success}</p>
            )}
            {error && <p className="text-xs font-medium text-rose-700">{error}</p>}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
