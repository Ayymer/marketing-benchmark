import {
  formatShortDate,
  type VaultSecretSummary,
  type VaultStatusResponse,
} from "@perca/core/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CheckCircle2,
  KeyRound,
  Loader2,
  Lock,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useAuth } from "../auth/auth-context";
import { ApiError, apiFetchJson } from "../lib/api-client";
import { queryKeys } from "../lib/query-keys";

const TREG_SECRET_KEY = "treg_api_token";
const TREG_PROVIDER = "treg";

interface RequestIdentity {
  userId: string | null;
  workspaceId: string | null;
  sessionGeneration: number;
}

function isSameIdentity(a: RequestIdentity, b: RequestIdentity): boolean {
  return (
    a.userId === b.userId &&
    a.workspaceId === b.workspaceId &&
    a.sessionGeneration === b.sessionGeneration
  );
}

export interface SettingsVaultPageProps {
  /** Optional fetch override (useful for tests). */
  fetch?: typeof globalThis.fetch;
}

export function SettingsVaultPage({
  fetch: customFetch,
}: SettingsVaultPageProps = {}) {
  const { user, activeWorkspaceId, role, sessionGeneration } = useAuth();
  const queryClient = useQueryClient();
  const isOwner = role === "owner";

  const [tokenInput, setTokenInput] = useState("");
  // P0.7: Single serialized action lock shared by Save (PUT) and Remove (DELETE).
  const [pendingAction, setPendingAction] = useState<"save" | "delete" | null>(
    null,
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const identity: RequestIdentity = {
    userId: user?.id ?? null,
    workspaceId: activeWorkspaceId,
    sessionGeneration,
  };
  const latestIdentityRef = useRef<RequestIdentity>(identity);
  latestIdentityRef.current = identity;

  const isMountedRef = useRef(true);
  const inFlightActionRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  // P0.3: Abort any in-flight mutation and wipe unsaved plaintext immediately
  // whenever user, workspace, or session generation changes.
  useEffect(() => {
    void user?.id;
    void activeWorkspaceId;
    void sessionGeneration;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightActionRef.current = false;
    setPendingAction(null);
    setTokenInput("");
    setStatusMessage(null);
    setErrorMessage(null);
  }, [user?.id, activeWorkspaceId, sessionGeneration]);

  const vaultQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.settings.vault(activeWorkspaceId)
      : ["ws", "__none__", "settings", "vault"],
    enabled: Boolean(isOwner && activeWorkspaceId),
    queryFn: () =>
      apiFetchJson<VaultStatusResponse>("/api/settings/vault", {
        method: "GET",
        workspaceId: activeWorkspaceId,
        fetch: customFetch,
      }),
  });

  if (!isOwner) {
    return (
      <section
        className="rounded-xl border border-border bg-card p-6 shadow-xs"
        data-testid="vault-owner-only-notice"
      >
        <div className="flex items-start gap-3">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-badge-warning" />
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Owner access required
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Only workspace owners can view or configure BYOK connector secrets
              in the encrypted vault. Your current role is{" "}
              <span className="font-medium capitalize text-foreground">
                {role ?? "unknown"}
              </span>
              .
            </p>
          </div>
        </div>
      </section>
    );
  }

  const vaultStatus = vaultQuery.data;
  const tregSecret = vaultStatus?.secrets.find(
    (s) => s.secretKey === TREG_SECRET_KEY,
  );
  const isMutating = pendingAction !== null;

  // P1-Sec.1 + P0.3 + P0.7: Execute PUT directly (never via TanStack useMutation,
  // so raw plaintext tokens NEVER enter QueryClient.getMutationCache()), bind to
  // originating (userId, workspaceId, sessionGeneration), and serialize against DELETE.
  const handleSave = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (inFlightActionRef.current || !activeWorkspaceId) {
      return;
    }

    const trimmed = tokenInput.trim();
    if (trimmed.length < 8) {
      setErrorMessage("Connector token must be at least 8 characters.");
      return;
    }

    const originIdentity: RequestIdentity = { ...latestIdentityRef.current };
    const controller = new AbortController();
    abortControllerRef.current = controller;
    inFlightActionRef.current = true;
    setPendingAction("save");
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      const { secret } = await apiFetchJson<{ secret: VaultSecretSummary }>(
        "/api/settings/vault",
        {
          method: "PUT",
          workspaceId: originIdentity.workspaceId,
          json: {
            secretKey: TREG_SECRET_KEY,
            provider: TREG_PROVIDER,
            token: trimmed,
          },
          signal: controller.signal,
          fetch: customFetch,
        },
      );

      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        return;
      }

      // Security invariant: clear plaintext token immediately and never re-display.
      setTokenInput("");
      setErrorMessage(null);
      setStatusMessage(
        `Saved encrypted Treg API token (ending in ••••${secret.hintLast4}, fingerprint ${secret.fingerprintPrefix}).`,
      );
      if (originIdentity.workspaceId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.settings.vault(originIdentity.workspaceId),
        });
      }
    } catch (err) {
      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        return;
      }
      setStatusMessage(null);
      setErrorMessage(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to save vault secret.",
      );
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (
        isMountedRef.current &&
        isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        inFlightActionRef.current = false;
        setPendingAction(null);
      }
    }
  };

  const handleDelete = async () => {
    if (inFlightActionRef.current || !activeWorkspaceId) {
      return;
    }

    const originIdentity: RequestIdentity = { ...latestIdentityRef.current };
    const controller = new AbortController();
    abortControllerRef.current = controller;
    inFlightActionRef.current = true;
    setPendingAction("delete");
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      await apiFetchJson<{ deleted: boolean; secretKey: string }>(
        `/api/settings/vault?secretKey=${encodeURIComponent(TREG_SECRET_KEY)}`,
        {
          method: "DELETE",
          workspaceId: originIdentity.workspaceId,
          signal: controller.signal,
          fetch: customFetch,
        },
      );

      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        return;
      }

      setTokenInput("");
      setErrorMessage(null);
      setStatusMessage("Removed Treg API token from the workspace vault.");
      if (originIdentity.workspaceId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.settings.vault(originIdentity.workspaceId),
        });
      }
    } catch (err) {
      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        return;
      }
      setStatusMessage(null);
      setErrorMessage(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to remove vault secret.",
      );
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (
        isMountedRef.current &&
        isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        inFlightActionRef.current = false;
        setPendingAction(null);
      }
    }
  };

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold tracking-tight text-foreground">
              BYOK Connector Vault
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Store workspace-scoped API credentials encrypted with AES-256-GCM.
              Plaintext secrets are never returned or displayed after saving.
            </p>
          </div>
          {vaultStatus ? (
            <span
              className={
                vaultStatus.vaultReady
                  ? "inline-flex items-center gap-1.5 rounded-full border border-badge-success/30 bg-badge-success/10 px-2.5 py-0.5 text-xs font-medium text-badge-success"
                  : "inline-flex items-center gap-1.5 rounded-full border border-badge-warning/30 bg-badge-warning/10 px-2.5 py-0.5 text-xs font-medium text-badge-warning"
              }
            >
              <Lock className="h-3 w-3" />
              {vaultStatus.vaultReady ? "Vault ready" : "Vault key missing"}
            </span>
          ) : null}
        </div>

        {vaultQuery.isLoading ? (
          <div className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading vault status...
          </div>
        ) : vaultQuery.isError ? (
          <div
            role="alert"
            className="mt-5 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {vaultQuery.error instanceof Error
                ? vaultQuery.error.message
                : "Failed to load vault status."}
            </span>
          </div>
        ) : vaultStatus ? (
          <div className="mt-6 space-y-5">
            {!vaultStatus.vaultReady ? (
              <div
                role="alert"
                className="rounded-lg border border-badge-warning/30 bg-badge-warning/10 p-4 text-sm text-foreground"
              >
                <p className="font-medium text-badge-warning">
                  {vaultStatus.keyError ??
                    "Master vault encryption key is not configured."}
                </p>
                <p className="mt-1 font-mono text-xs text-muted-foreground">
                  {vaultStatus.setupInstructions}
                </p>
              </div>
            ) : null}

            <div className="rounded-lg border border-border bg-background p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-card text-foreground">
                    <KeyRound className="h-4 w-4" />
                  </div>
                  <div>
                    <div className="text-sm font-semibold text-foreground">
                      Treg API Token
                    </div>
                    <div className="font-mono text-xs text-muted-foreground">
                      {TREG_SECRET_KEY} · provider: {TREG_PROVIDER}
                    </div>
                  </div>
                </div>

                {tregSecret ? (
                  <span
                    data-testid="vault-configured-badge"
                    className="inline-flex items-center gap-1.5 rounded-full border border-badge-success/30 bg-badge-success/10 px-2.5 py-0.5 text-xs font-medium text-badge-success"
                  >
                    <CheckCircle2 className="h-3 w-3" />
                    Configured
                  </span>
                ) : (
                  <span
                    data-testid="vault-not-configured-badge"
                    className="inline-flex items-center rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
                  >
                    Not configured
                  </span>
                )}
              </div>

              {tregSecret ? (
                <dl className="mt-4 grid grid-cols-1 gap-3 border-t border-border pt-3 text-xs sm:grid-cols-3">
                  <div>
                    <dt className="text-muted-foreground">Masked hint</dt>
                    <dd className="mt-0.5 font-mono font-medium text-foreground">
                      ••••{tregSecret.hintLast4}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">
                      SHA-256 fingerprint
                    </dt>
                    <dd
                      data-testid="vault-fingerprint"
                      className="mt-0.5 font-mono font-medium text-foreground"
                    >
                      {tregSecret.fingerprintPrefix}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Updated</dt>
                    <dd className="mt-0.5 text-foreground">
                      {formatShortDate(tregSecret.updatedAt)} (v
                      {tregSecret.keyVersion})
                    </dd>
                  </div>
                </dl>
              ) : null}
            </div>

            {statusMessage ? (
              <div
                role="status"
                className="flex items-start gap-2 rounded-lg border border-badge-success/30 bg-badge-success/10 px-3.5 py-2.5 text-sm text-foreground"
              >
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-badge-success" />
                <span>{statusMessage}</span>
              </div>
            ) : null}

            {errorMessage ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            ) : null}

            <form
              onSubmit={(e) => void handleSave(e)}
              className="space-y-3"
              noValidate
            >
              <div className="space-y-1.5">
                <label
                  htmlFor="vault-treg-token"
                  className="block text-xs font-medium text-foreground"
                >
                  {tregSecret ? "Replace Treg API token" : "Add Treg API token"}
                </label>
                <input
                  id="vault-treg-token"
                  name="token"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={tokenInput}
                  onChange={(e) => setTokenInput(e.target.value)}
                  placeholder="Enter Treg API token (minimum 8 characters)"
                  disabled={!vaultStatus.vaultReady || isMutating}
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="submit"
                  disabled={!vaultStatus.vaultReady || isMutating}
                  className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {pendingAction === "save" ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Encrypting &amp; saving...
                    </>
                  ) : (
                    <>
                      <Lock className="h-4 w-4" />
                      {tregSecret ? "Update secret" : "Save secret"}
                    </>
                  )}
                </button>

                {tregSecret ? (
                  <button
                    type="button"
                    disabled={isMutating}
                    onClick={() => void handleDelete()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-destructive/30 bg-background px-3.5 py-2 text-sm font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {pendingAction === "delete" ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : (
                      <Trash2 className="h-4 w-4" />
                    )}
                    Remove secret
                  </button>
                ) : null}
              </div>
            </form>
          </div>
        ) : null}
      </section>
    </div>
  );
}
