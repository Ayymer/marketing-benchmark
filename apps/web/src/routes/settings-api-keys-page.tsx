import {
  AGENT_SCOPES,
  type AgentApiKeySummary,
  type AgentScope,
  formatShortDate,
  type IssueAgentApiKeyResponse,
} from "@perca/core/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useAuth } from "../auth/auth-context";
import { ApiError, apiFetchJson } from "../lib/api-client";
import { cn } from "../lib/cn";
import { queryKeys } from "../lib/query-keys";

const SCOPE_META: Record<
  AgentScope,
  { label: string; description: string; privileged?: boolean }
> = {
  "agent:read": {
    label: "agent:read",
    description:
      "Read projects, brand contexts, and curated libraries via /api/agent/* and /mcp.",
  },
  "agent:draft": {
    label: "agent:draft",
    description:
      "Submit reviewable cited drafts (external comms, security, offers, branding, activations).",
  },
  "agent:write_unlocked_tarif": {
    label: "agent:write_unlocked_tarif",
    description:
      "Opt-in: directly mutate unlocked tarif & client-pool rows with mandatory citations.",
    privileged: true,
  },
};

type CopyStatus = "idle" | "copied" | "fallback";

interface RequestIdentity {
  userId: string | null;
  workspaceId: string | null;
  sessionGeneration: number;
}

function buildOwnerKey(identity: RequestIdentity): string {
  return `${identity.userId ?? ""}:${identity.workspaceId ?? ""}:${identity.sessionGeneration}`;
}

function isSameIdentity(a: RequestIdentity, b: RequestIdentity): boolean {
  return (
    a.userId === b.userId &&
    a.workspaceId === b.workspaceId &&
    a.sessionGeneration === b.sessionGeneration
  );
}

function getKeyStatus(
  apiKey: AgentApiKeySummary,
): "active" | "revoked" | "expired" {
  if (apiKey.revokedAt) return "revoked";
  if (apiKey.expiresAt && new Date(apiKey.expiresAt).getTime() <= Date.now()) {
    return "expired";
  }
  return "active";
}

export interface SettingsApiKeysPageProps {
  /** Optional fetch override (useful for tests). */
  fetch?: typeof globalThis.fetch;
}

export function SettingsApiKeysPage({
  fetch: customFetch,
}: SettingsApiKeysPageProps = {}) {
  const { user, activeWorkspaceId, role, sessionGeneration } = useAuth();
  const queryClient = useQueryClient();
  const isOwner = role === "owner";

  const [name, setName] = useState("");
  const [selectedScopes, setSelectedScopes] = useState<AgentScope[]>([
    "agent:read",
  ]);
  const [expiresInDays, setExpiresInDays] = useState<string>("90");
  const [isCreating, setIsCreating] = useState(false);
  const [revokingKeyId, setRevokingKeyId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Ephemeral one-time secret state scoped strictly to (userId, workspaceId, sessionGeneration).
  // NEVER persisted in storage, QueryClient query cache, or QueryClient mutation cache (P0.3, P1-Sec.1).
  const [oneTimeSecret, setOneTimeSecret] = useState<{
    secretId: number;
    ownerKey: string;
    name: string;
    token: string;
  } | null>(null);
  const [copyStatus, setCopyStatus] = useState<CopyStatus>("idle");

  const identity: RequestIdentity = {
    userId: user?.id ?? null,
    workspaceId: activeWorkspaceId,
    sessionGeneration,
  };
  const currentOwnerKey = buildOwnerKey(identity);
  const latestIdentityRef = useRef<RequestIdentity>(identity);
  latestIdentityRef.current = identity;

  const isMountedRef = useRef(true);
  const activeAbortControllersRef = useRef<Set<AbortController>>(new Set());
  const secretSeqRef = useRef(0);
  const activeSecretIdRef = useRef<number | null>(null);
  const copyAttemptRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      activeSecretIdRef.current = null;
      copyAttemptRef.current += 1;
      for (const ctrl of activeAbortControllersRef.current) {
        ctrl.abort();
      }
      activeAbortControllersRef.current.clear();
    };
  }, []);

  // P0.3 + P1-Sec.1 + P1-Sec.2: Abort in-flight requests, invalidate pending
  // copy attempts, wipe ephemeral secret, and reset draft fields to safe
  // least-privilege defaults whenever user, workspace, or session changes.
  useEffect(() => {
    void user?.id;
    void activeWorkspaceId;
    void sessionGeneration;
    for (const ctrl of activeAbortControllersRef.current) {
      ctrl.abort();
    }
    activeAbortControllersRef.current.clear();
    activeSecretIdRef.current = null;
    copyAttemptRef.current += 1;
    setIsCreating(false);
    setRevokingKeyId(null);
    setName("");
    setSelectedScopes(["agent:read"]);
    setExpiresInDays("90");
    setOneTimeSecret(null);
    setCopyStatus("idle");
    setErrorMessage(null);
  }, [user?.id, activeWorkspaceId, sessionGeneration]);

  const apiKeysQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.settings.apiKeys(activeWorkspaceId)
      : ["ws", "__none__", "settings", "api-keys"],
    enabled: Boolean(isOwner && activeWorkspaceId),
    queryFn: () =>
      apiFetchJson<{ apiKeys: AgentApiKeySummary[] }>(
        "/api/settings/api-keys",
        {
          method: "GET",
          workspaceId: activeWorkspaceId,
          fetch: customFetch,
        },
      ),
  });

  if (!isOwner) {
    return (
      <section
        className="rounded-xl border border-border bg-card p-6 shadow-xs"
        data-testid="api-keys-owner-only-notice"
      >
        <div className="flex items-start gap-3">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-badge-warning" />
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Owner access required
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Only workspace owners can issue or revoke Personal Access Tokens
              for Perche / MCP integrations.
            </p>
          </div>
        </div>
      </section>
    );
  }

  const toggleScope = (scope: AgentScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    );
  };

  // P1-Sec.1 + P0.3: Execute PAT creation directly (never via TanStack useMutation,
  // keeping raw `prc_pat_...` secrets completely out of QueryClient.getMutationCache())
  // and discard stale completions if user/workspace/session changed mid-flight.
  const handleCreate = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isCreating || !activeWorkspaceId) return;

    const cleanName = name.trim();
    if (!cleanName) {
      setErrorMessage("Provide a descriptive name for the API key.");
      return;
    }
    if (selectedScopes.length === 0) {
      setErrorMessage("Select at least one agent scope.");
      return;
    }

    const payload: {
      name: string;
      scopes: AgentScope[];
      expiresInDays?: number;
    } = {
      name: cleanName,
      scopes: [...selectedScopes],
    };

    const trimmedExpiry = expiresInDays.trim();
    if (trimmedExpiry.length > 0) {
      const days = Number(trimmedExpiry);
      if (!Number.isInteger(days) || days < 1 || days > 365) {
        setErrorMessage("Expiration must be between 1 and 365 days.");
        return;
      }
      payload.expiresInDays = days;
    }

    const originIdentity: RequestIdentity = { ...latestIdentityRef.current };
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    setIsCreating(true);
    setErrorMessage(null);

    try {
      const created = await apiFetchJson<IssueAgentApiKeyResponse>(
        "/api/settings/api-keys",
        {
          method: "POST",
          workspaceId: originIdentity.workspaceId,
          json: payload,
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

      const nextSecretId = ++secretSeqRef.current;
      activeSecretIdRef.current = nextSecretId;
      copyAttemptRef.current += 1;

      setName("");
      setSelectedScopes(["agent:read"]);
      setExpiresInDays("90");
      setErrorMessage(null);
      setCopyStatus("idle");
      setOneTimeSecret({
        secretId: nextSecretId,
        ownerKey: buildOwnerKey(originIdentity),
        name: created.apiKey.name,
        token: created.token,
      });

      if (originIdentity.workspaceId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.settings.apiKeys(originIdentity.workspaceId),
        });
      }
    } catch (err) {
      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        return;
      }
      setErrorMessage(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to create API key.",
      );
    } finally {
      activeAbortControllersRef.current.delete(controller);
      if (
        isMountedRef.current &&
        isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        setIsCreating(false);
      }
    }
  };

  const handleRevoke = async (keyId: string) => {
    if (revokingKeyId !== null || !activeWorkspaceId) return;

    const originIdentity: RequestIdentity = { ...latestIdentityRef.current };
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    setRevokingKeyId(keyId);
    setErrorMessage(null);

    try {
      await apiFetchJson<{ apiKey: AgentApiKeySummary; revoked: boolean }>(
        `/api/settings/api-keys/${encodeURIComponent(keyId)}`,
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

      setErrorMessage(null);
      if (originIdentity.workspaceId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.settings.apiKeys(originIdentity.workspaceId),
        });
      }
    } catch (err) {
      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        return;
      }
      setErrorMessage(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to revoke API key.",
      );
    } finally {
      activeAbortControllersRef.current.delete(controller);
      if (
        isMountedRef.current &&
        isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        setRevokingKeyId(null);
      }
    }
  };

  // P1-Sec.1 + P1-Sec.3: Bind copy completion strictly to the displayed secret
  // ID, copy attempt, and originating identity; require resolved writeText
  // before confirming "Copied" and show manual-copy fallback otherwise.
  const handleCopyToken = async () => {
    if (!visibleSecret) return;
    const targetSecretId = visibleSecret.secretId;
    const originIdentity: RequestIdentity = { ...latestIdentityRef.current };
    const attemptId = ++copyAttemptRef.current;

    if (
      typeof navigator === "undefined" ||
      !navigator.clipboard ||
      typeof navigator.clipboard.writeText !== "function"
    ) {
      if (
        isMountedRef.current &&
        isSameIdentity(originIdentity, latestIdentityRef.current) &&
        activeSecretIdRef.current === targetSecretId &&
        copyAttemptRef.current === attemptId
      ) {
        setCopyStatus("fallback");
      }
      return;
    }
    try {
      await navigator.clipboard.writeText(visibleSecret.token);
      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current) ||
        activeSecretIdRef.current !== targetSecretId ||
        copyAttemptRef.current !== attemptId
      ) {
        return;
      }
      setCopyStatus("copied");
    } catch {
      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current) ||
        activeSecretIdRef.current !== targetSecretId ||
        copyAttemptRef.current !== attemptId
      ) {
        return;
      }
      setCopyStatus("fallback");
    }
  };

  const visibleSecret =
    oneTimeSecret && oneTimeSecret.ownerKey === currentOwnerKey
      ? oneTimeSecret
      : null;

  const apiKeys = apiKeysQuery.data?.apiKeys ?? [];

  return (
    <div className="space-y-6">
      {visibleSecret ? (
        <section
          role="status"
          data-testid="one-time-pat-banner"
          className="rounded-xl border border-badge-success/40 bg-badge-success/10 p-5 shadow-xs"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                Personal Access Token created: {visibleSecret.name}
              </h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Copy this secret now. For security, it is never stored in
                plaintext and will not be shown again once dismissed.
              </p>
            </div>
            <button
              type="button"
              aria-label="Dismiss one-time token"
              onClick={() => {
                activeSecretIdRef.current = null;
                copyAttemptRef.current += 1;
                setOneTimeSecret(null);
                setCopyStatus("idle");
              }}
              className="rounded-md p-1 text-muted-foreground hover:bg-card hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <code
              data-testid="one-time-pat-value"
              className="flex-1 overflow-x-auto rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs text-foreground select-all"
            >
              {visibleSecret.token}
            </code>
            <button
              type="button"
              onClick={() => void handleCopyToken()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              {copyStatus === "copied" ? (
                <>
                  <Check className="h-3.5 w-3.5" />
                  Copied
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" />
                  Copy token
                </>
              )}
            </button>
          </div>

          {copyStatus === "fallback" ? (
            <p
              role="alert"
              data-testid="pat-manual-copy-fallback"
              className="mt-2 text-xs font-medium text-badge-warning"
            >
              Automatic clipboard copy is unavailable or denied. Select and copy
              the token manually above before dismissing.
            </p>
          ) : null}
        </section>
      ) : null}

      <section className="rounded-xl border border-border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          Issue Personal Access Token
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Tokens authenticate Perche MCP and{" "}
          <code className="font-mono text-xs">/api/agent/*</code> requests with
          explicit least-privilege scopes.
        </p>

        {errorMessage ? (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        <form
          key={currentOwnerKey}
          onSubmit={(e) => void handleCreate(e)}
          className="mt-5 space-y-4"
          noValidate
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <label
                htmlFor="pat-name"
                className="block text-xs font-medium text-foreground"
              >
                Token name
              </label>
              <input
                id="pat-name"
                name="name"
                type="text"
                maxLength={120}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Perche Claude Desktop"
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="pat-expiry-days"
                className="block text-xs font-medium text-foreground"
              >
                Expires in (days)
              </label>
              <input
                id="pat-expiry-days"
                name="expiresInDays"
                type="number"
                min={1}
                max={365}
                value={expiresInDays}
                onChange={(e) => setExpiresInDays(e.target.value)}
                placeholder="Optional (1-365)"
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </div>
          </div>

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium text-foreground">
              Scopes
            </legend>
            <div className="space-y-2">
              {AGENT_SCOPES.map((scope) => {
                const meta = SCOPE_META[scope];
                const checked = selectedScopes.includes(scope);
                return (
                  <label
                    key={scope}
                    className="flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-background px-3.5 py-2.5 hover:bg-muted/50"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleScope(scope)}
                      className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
                    />
                    <div className="text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-medium text-foreground">
                          {meta.label}
                        </span>
                        {meta.privileged ? (
                          <span className="rounded-full border border-badge-warning/30 bg-badge-warning/10 px-2 py-0.5 text-[10px] font-medium text-badge-warning">
                            Opt-in write
                          </span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-muted-foreground">
                        {meta.description}
                      </p>
                    </div>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <button
            type="submit"
            disabled={isCreating}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isCreating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Issuing token...
              </>
            ) : (
              <>
                <Plus className="h-4 w-4" />
                Create API key
              </>
            )}
          </button>
        </form>
      </section>

      <section className="rounded-xl border border-border bg-card p-6 shadow-xs">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold text-foreground">
            Issued API Keys ({apiKeys.length})
          </h2>
        </div>

        {apiKeysQuery.isLoading ? (
          <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading API keys...
          </div>
        ) : apiKeysQuery.isError ? (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          >
            {apiKeysQuery.error instanceof Error
              ? apiKeysQuery.error.message
              : "Failed to load API keys."}
          </div>
        ) : apiKeys.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">
            No API keys issued for this workspace yet.
          </p>
        ) : (
          <div className="mt-4 divide-y divide-border rounded-lg border border-border bg-background">
            {apiKeys.map((item) => {
              const status = getKeyStatus(item);
              const isRevoked = status === "revoked";
              return (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {item.name}
                      </span>
                      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                        {item.keyPrefix}…
                      </code>
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize",
                          status === "active"
                            ? "border-badge-success/30 bg-badge-success/10 text-badge-success"
                            : status === "revoked"
                              ? "border-badge-destructive/30 bg-badge-destructive/10 text-badge-destructive"
                              : "border-badge-warning/30 bg-badge-warning/10 text-badge-warning",
                        )}
                      >
                        {status}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.scopes.map((scope) => (
                        <span
                          key={scope}
                          className="rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                        >
                          {scope}
                        </span>
                      ))}
                    </div>
                    <div className="text-xs text-muted-foreground">
                      Created {formatShortDate(item.createdAt)}
                      {item.lastUsedAt
                        ? ` · Last used ${formatShortDate(item.lastUsedAt)}`
                        : " · Never used"}
                      {item.expiresAt
                        ? ` · Expires ${formatShortDate(item.expiresAt)}`
                        : ""}
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={isRevoked || revokingKeyId !== null}
                    onClick={() => void handleRevoke(item.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-destructive/30 bg-card px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {isRevoked ? "Revoked" : "Revoke"}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
