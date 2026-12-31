import { Dialog } from "@base-ui/react/dialog";
import {
  formatRelativeTime,
  type VaultSecretSummary,
  type VaultStatusResponse,
} from "@perca/core/shared";
import { QueryClientContext } from "@tanstack/react-query";
import { KeyRound, ShieldAlert, ShieldCheck, Trash2, X } from "lucide-react";
import * as React from "react";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../lib/api-client";
import { queryKeys } from "../../lib/query-keys";
import {
  NotraButton,
  NotraSpinner,
  NotraStatusBadge,
} from "../notra/primitives";

const TREG_SECRET_KEY = "treg_api_token";
const TREG_PROVIDER = "treg";

type VaultMutationKind = "save" | "delete";

let nextVaultDialogInstanceId = 1;

interface ActiveWorkspaceVaultMutation {
  kind: VaultMutationKind;
  originInstanceId: number;
  originUiGen: number;
  promise: Promise<void>;
}

/**
 * P0.3: Per-workspace serialized write lock surviving dialog close/reopen so a
 * dispatched PUT or DELETE MUST settle before another write to the same
 * workspace can be issued (preventing overlapping server writes where a prior
 * PUT resurrects a removed secret or overwrites a replacement).
 */
const activeWorkspaceVaultMutations = new Map<
  string,
  ActiveWorkspaceVaultMutation
>();
const vaultMutationListeners = new Map<string, Set<() => void>>();

function subscribeWorkspaceVaultMutation(
  workspaceId: string,
  listener: () => void,
): () => void {
  let set = vaultMutationListeners.get(workspaceId);
  if (!set) {
    set = new Set();
    vaultMutationListeners.set(workspaceId, set);
  }
  set.add(listener);
  return () => {
    const existing = vaultMutationListeners.get(workspaceId);
    if (!existing) return;
    existing.delete(listener);
    if (existing.size === 0) {
      vaultMutationListeners.delete(workspaceId);
    }
  };
}

function notifyWorkspaceVaultMutation(workspaceId: string): void {
  const listeners = vaultMutationListeners.get(workspaceId);
  if (!listeners) return;
  for (const fn of [...listeners]) {
    fn();
  }
}

export function resetPendingVaultMutationsForTest(): void {
  activeWorkspaceVaultMutations.clear();
  vaultMutationListeners.clear();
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

export interface SettingsVaultDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId?: string | null;
  /** Default-deny: must be explicitly `true` (owner) to view or mutate vault secrets. */
  isOwner?: boolean;
  /**
   * Round 2 P1-Sec.1: Required concrete signed-in owner user ID when `isOwner === true`.
   * Omitting or passing an empty value fails closed (refuses vault access & mutations).
   */
  userId?: string | null;
  /**
   * Round 2 P1-Sec.1: Required monotonic auth session generation when `isOwner === true`.
   * Omitting or passing an invalid value fails closed (refuses vault access & mutations).
   */
  sessionGeneration?: number | null;
  /** Optional parent-supplied vault status; rejected if its workspaceId does not match the bound workspace. */
  vaultStatus?: VaultStatusResponse | null;
  onRefreshVault?: () => Promise<void> | void;
  devMode?: boolean;
  /** Optional fetch override for tests. */
  fetch?: typeof globalThis.fetch;
}

export function SettingsVaultDialog({
  open,
  onOpenChange,
  workspaceId,
  isOwner = false,
  userId,
  sessionGeneration,
  vaultStatus: externalVaultStatus,
  onRefreshVault,
  devMode = false,
  fetch: customFetch,
}: SettingsVaultDialogProps) {
  const queryClient = React.useContext(QueryClientContext);

  // P0.2: Resolve to one concrete workspace ID (never constant "__active__").
  const resolvedWorkspaceId = resolveConcreteWorkspaceId(workspaceId);

  // Round 2 P1-Sec.1: Require concrete (userId, sessionGeneration) session binding
  // for owner access — NEVER fall back to constant defaults ("__anon__", 0)!
  const boundUserId = userId?.trim() || null;
  const boundSessionGeneration =
    typeof sessionGeneration === "number" &&
    Number.isSafeInteger(sessionGeneration) &&
    sessionGeneration >= 0
      ? sessionGeneration
      : null;
  const hasValidSessionBinding = Boolean(
    boundUserId !== null && boundSessionGeneration !== null,
  );
  const ownerSessionAuthorized = Boolean(
    isOwner && resolvedWorkspaceId && hasValidSessionBinding,
  );

  const sessionScopeKey = ownerSessionAuthorized
    ? `${resolvedWorkspaceId}::owner::${boundUserId}::${boundSessionGeneration}`
    : `${resolvedWorkspaceId ?? "__unbound__"}::${isOwner ? "owner-unbound-session" : "non-owner"}`;

  const [fetchedVaultStatus, setFetchedVaultStatus] = React.useState<{
    scopeKey: string;
    workspaceId: string;
    status: VaultStatusResponse;
  } | null>(null);
  const [loadingStatus, setLoadingStatus] = React.useState(false);

  // Round 2 P1-Sec.1: Synchronously scope plaintext draft, error, and success
  // by `sessionScopeKey` so on the VERY FIRST render after userId/sessionGeneration/workspace
  // rollover, prior-session plaintext can NEVER appear in the input even before effects run!
  const [scopedTokenInput, setScopedTokenInput] = React.useState<{
    scopeKey: string;
    value: string;
  }>({ scopeKey: sessionScopeKey, value: "" });
  const tokenInput =
    scopedTokenInput.scopeKey === sessionScopeKey ? scopedTokenInput.value : "";
  const setTokenInput = React.useCallback(
    (nextValue: string) => {
      setScopedTokenInput({ scopeKey: sessionScopeKey, value: nextValue });
    },
    [sessionScopeKey],
  );

  const [scopedError, setScopedError] = React.useState<{
    scopeKey: string;
    message: string;
  } | null>(null);
  const error =
    scopedError && scopedError.scopeKey === sessionScopeKey
      ? scopedError.message
      : null;
  const setErrorForScope = React.useCallback(
    (message: string | null, targetScopeKey = sessionScopeKey) => {
      setScopedError(message ? { scopeKey: targetScopeKey, message } : null);
    },
    [sessionScopeKey],
  );

  const [scopedSuccess, setScopedSuccess] = React.useState<{
    scopeKey: string;
    message: string;
  } | null>(null);
  const success =
    scopedSuccess && scopedSuccess.scopeKey === sessionScopeKey
      ? scopedSuccess.message
      : null;
  const setSuccessForScope = React.useCallback(
    (message: string | null, targetScopeKey = sessionScopeKey) => {
      setScopedSuccess(message ? { scopeKey: targetScopeKey, message } : null);
    },
    [sessionScopeKey],
  );

  // Reflects the shared per-workspace mutation lock (persists across close/reopen).
  const [pendingAction, setPendingAction] =
    React.useState<VaultMutationKind | null>(() =>
      resolvedWorkspaceId
        ? (activeWorkspaceVaultMutations.get(resolvedWorkspaceId)?.kind ?? null)
        : null,
    );

  const instanceIdRef = React.useRef<number>(0);
  if (instanceIdRef.current === 0) {
    instanceIdRef.current = nextVaultDialogInstanceId;
    nextVaultDialogInstanceId += 1;
  }
  const boundWorkspaceIdRef = React.useRef<string | null>(resolvedWorkspaceId);
  const lastSessionScopeKeyRef = React.useRef<string>(sessionScopeKey);
  const uiGenRef = React.useRef(0);
  const loadGenRef = React.useRef(0);
  const isMountedRef = React.useRef(true);
  const loadAbortRef = React.useRef<AbortController | null>(null);
  const onRefreshVaultRef = React.useRef(onRefreshVault);
  onRefreshVaultRef.current = onRefreshVault;

  const resetLocalDraftAndMessages = React.useCallback(
    (nextWorkspaceId: string | null, nextScopeKey: string) => {
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      uiGenRef.current += 1;
      loadGenRef.current += 1;
      boundWorkspaceIdRef.current = nextWorkspaceId;

      setScopedTokenInput({ scopeKey: nextScopeKey, value: "" });
      setLoadingStatus(false);
      setScopedError(null);
      setScopedSuccess(null);
      setPendingAction(
        nextWorkspaceId
          ? (activeWorkspaceVaultMutations.get(nextWorkspaceId)?.kind ?? null)
          : null,
      );
    },
    [],
  );

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      loadAbortRef.current?.abort();
      loadAbortRef.current = null;
      uiGenRef.current += 1;
      loadGenRef.current += 1;
    };
  }, []);

  // P0.2 + P1-Sec.2 + Round 2 P1-Sec.1: Wipe plaintext draft and discard prior-session
  // status whenever workspace, ownership, userId, or sessionGeneration changes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional lifetime reset on sessionScopeKey
  React.useEffect(() => {
    if (lastSessionScopeKeyRef.current === sessionScopeKey) {
      return;
    }
    lastSessionScopeKeyRef.current = sessionScopeKey;
    resetLocalDraftAndMessages(resolvedWorkspaceId, sessionScopeKey);
    setFetchedVaultStatus(null);
  }, [sessionScopeKey, resetLocalDraftAndMessages]);

  // Wipe plaintext draft and cancel read-only GET when dialog closes (WITHOUT releasing
  // the per-workspace write lock for an already-dispatched PUT/DELETE — P0.3!).
  React.useEffect(() => {
    if (!open) {
      resetLocalDraftAndMessages(resolvedWorkspaceId, sessionScopeKey);
    } else {
      boundWorkspaceIdRef.current = resolvedWorkspaceId;
      setPendingAction(
        resolvedWorkspaceId
          ? (activeWorkspaceVaultMutations.get(resolvedWorkspaceId)?.kind ??
              null)
          : null,
      );
    }
  }, [open, resolvedWorkspaceId, sessionScopeKey, resetLocalDraftAndMessages]);

  // Clear local optimistic fetched status when parent provides a freshly matching vaultStatus.
  React.useEffect(() => {
    if (
      externalVaultStatus !== undefined &&
      resolvedWorkspaceId &&
      externalVaultStatus?.workspaceId?.trim() === resolvedWorkspaceId
    ) {
      setFetchedVaultStatus(null);
    }
  }, [externalVaultStatus, resolvedWorkspaceId]);

  const loadVaultStatus = React.useCallback(async () => {
    if (!ownerSessionAuthorized || !open || !resolvedWorkspaceId) return;
    const capturedLoadGen = loadGenRef.current + 1;
    loadGenRef.current = capturedLoadGen;
    const capturedScopeKey = sessionScopeKey;
    const targetWorkspaceId = resolvedWorkspaceId;

    const controller = new AbortController();
    loadAbortRef.current?.abort();
    loadAbortRef.current = controller;

    setLoadingStatus(true);
    try {
      const status = await apiFetchJson<VaultStatusResponse>(
        "/api/settings/vault",
        {
          method: "GET",
          workspaceId: targetWorkspaceId,
          signal: controller.signal,
          fetch: customFetch,
        },
      );
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        loadGenRef.current !== capturedLoadGen
      ) {
        return;
      }
      if (
        status.workspaceId &&
        status.workspaceId.trim() !== targetWorkspaceId
      ) {
        return;
      }
      setFetchedVaultStatus({
        scopeKey: capturedScopeKey,
        workspaceId: targetWorkspaceId,
        status,
      });
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        loadGenRef.current !== capturedLoadGen
      ) {
        return;
      }
      setErrorForScope(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to load vault status",
        capturedScopeKey,
      );
    } finally {
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
      if (isMountedRef.current && loadGenRef.current === capturedLoadGen) {
        setLoadingStatus(false);
      }
    }
  }, [
    ownerSessionAuthorized,
    open,
    resolvedWorkspaceId,
    sessionScopeKey,
    customFetch,
    setErrorForScope,
  ]);

  // Subscribe to the per-workspace write lock so closing/reopening reflects in-flight
  // writes and refreshes workspace status automatically upon settlement (P0.3).
  React.useEffect(() => {
    if (!resolvedWorkspaceId) {
      setPendingAction(null);
      return;
    }

    let trackedMutation =
      activeWorkspaceVaultMutations.get(resolvedWorkspaceId);
    setPendingAction(trackedMutation?.kind ?? null);

    return subscribeWorkspaceVaultMutation(resolvedWorkspaceId, () => {
      if (!isMountedRef.current) return;
      const active = activeWorkspaceVaultMutations.get(resolvedWorkspaceId);
      const nextKind = active?.kind ?? null;
      setPendingAction(nextKind);
      if (trackedMutation && !active && open && ownerSessionAuthorized) {
        const handledByThisLiveHandler =
          trackedMutation.originInstanceId === instanceIdRef.current &&
          trackedMutation.originUiGen === uiGenRef.current;
        if (!handledByThisLiveHandler) {
          if (onRefreshVaultRef.current) {
            void onRefreshVaultRef.current();
          } else {
            void loadVaultStatus();
          }
        }
      }
      trackedMutation = active;
    });
  }, [resolvedWorkspaceId, open, ownerSessionAuthorized, loadVaultStatus]);

  // P0.2: Reject mismatched externalVaultStatus (e.g., A's status while targeting B).
  const externalStatusMatchesWorkspace = Boolean(
    ownerSessionAuthorized &&
      resolvedWorkspaceId &&
      externalVaultStatus &&
      externalVaultStatus.workspaceId?.trim() === resolvedWorkspaceId,
  );
  const externalStatusMismatched = Boolean(
    externalVaultStatus &&
      (!resolvedWorkspaceId ||
        (externalVaultStatus.workspaceId?.trim() ?? "") !==
          resolvedWorkspaceId),
  );

  // Fetch GET /api/settings/vault automatically when opened by an authorized owner session
  // and either parent omitted vaultStatus OR parent supplied a mismatched-workspace status.
  React.useEffect(() => {
    if (
      open &&
      ownerSessionAuthorized &&
      resolvedWorkspaceId &&
      (externalVaultStatus === undefined || externalStatusMismatched)
    ) {
      void loadVaultStatus();
    }
  }, [
    open,
    ownerSessionAuthorized,
    resolvedWorkspaceId,
    externalVaultStatus,
    externalStatusMismatched,
    loadVaultStatus,
  ]);

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      resetLocalDraftAndMessages(resolvedWorkspaceId, sessionScopeKey);
    }
    onOpenChange(nextOpen);
  }

  // Strictly refuse to expose externalVaultStatus metadata when !ownerSessionAuthorized OR workspace mismatches!
  const scopedFetchedStatus =
    fetchedVaultStatus &&
    fetchedVaultStatus.scopeKey === sessionScopeKey &&
    fetchedVaultStatus.workspaceId === resolvedWorkspaceId
      ? fetchedVaultStatus.status
      : null;

  const effectiveVaultStatus = ownerSessionAuthorized
    ? (scopedFetchedStatus ??
      (externalStatusMatchesWorkspace ? (externalVaultStatus ?? null) : null))
    : null;

  const hasValidWorkspaceBinding = Boolean(
    ownerSessionAuthorized &&
      resolvedWorkspaceId &&
      effectiveVaultStatus &&
      effectiveVaultStatus.workspaceId?.trim() === resolvedWorkspaceId,
  );

  const tregSecret = effectiveVaultStatus?.secrets.find(
    (s) => s.secretKey === TREG_SECRET_KEY,
  );
  const isMutating =
    pendingAction !== null ||
    Boolean(
      resolvedWorkspaceId &&
        activeWorkspaceVaultMutations.has(resolvedWorkspaceId),
    );

  function invalidateVaultCache(targetWorkspaceId: string) {
    if (queryClient && targetWorkspaceId) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.settings.vault(targetWorkspaceId),
      });
    }
  }

  function verifySubmitWorkspaceBinding(): string | null {
    if (
      !ownerSessionAuthorized ||
      !boundUserId ||
      boundSessionGeneration === null
    ) {
      setErrorForScope(
        "Verified owner session identity is required before modifying vault secrets.",
      );
      return null;
    }
    const currentWs = resolveConcreteWorkspaceId(workspaceId);
    if (!currentWs) {
      setErrorForScope(
        "No active workspace bound. Select a workspace and retry.",
      );
      return null;
    }
    if (
      boundWorkspaceIdRef.current !== null &&
      currentWs !== boundWorkspaceIdRef.current
    ) {
      const nextScope = `${currentWs}::owner::${boundUserId}::${boundSessionGeneration}`;
      lastSessionScopeKeyRef.current = nextScope;
      resetLocalDraftAndMessages(currentWs, nextScope);
      setFetchedVaultStatus(null);
      setErrorForScope(
        "Active workspace changed. Unsaved token was cleared — please verify workspace and try again.",
        nextScope,
      );
      return null;
    }
    if (!hasValidWorkspaceBinding) {
      setErrorForScope(
        "Vault status does not match the active workspace yet. Wait for refresh before editing.",
      );
      return null;
    }
    return currentWs;
  }

  async function handleSaveToken(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!ownerSessionAuthorized) return;

    const targetWorkspaceId = verifySubmitWorkspaceBinding();
    if (!targetWorkspaceId) return;
    if (activeWorkspaceVaultMutations.has(targetWorkspaceId)) return;

    const trimmed = tokenInput.trim();
    if (trimmed.length < 8) {
      setErrorForScope("Connector token must be at least 8 characters.");
      return;
    }

    const capturedUiGen = uiGenRef.current;
    const capturedScopeKey = sessionScopeKey;
    const baselineStatus = effectiveVaultStatus;

    setErrorForScope(null, capturedScopeKey);
    setSuccessForScope(null, capturedScopeKey);

    let resolveLock!: () => void;
    const lockPromise = new Promise<void>((res) => {
      resolveLock = res;
    });
    activeWorkspaceVaultMutations.set(targetWorkspaceId, {
      kind: "save",
      originInstanceId: instanceIdRef.current,
      originUiGen: capturedUiGen,
      promise: lockPromise,
    });
    setPendingAction("save");
    notifyWorkspaceVaultMutation(targetWorkspaceId);

    try {
      const { secret } = await apiFetchJson<{ secret: VaultSecretSummary }>(
        "/api/settings/vault",
        {
          method: "PUT",
          workspaceId: targetWorkspaceId,
          json: {
            secretKey: TREG_SECRET_KEY,
            provider: TREG_PROVIDER,
            token: trimmed,
          },
          fetch: customFetch,
        },
      );

      invalidateVaultCache(targetWorkspaceId);

      const stillSameDialogSession =
        isMountedRef.current && uiGenRef.current === capturedUiGen;

      if (stillSameDialogSession) {
        setScopedTokenInput({ scopeKey: capturedScopeKey, value: "" });
        setSuccessForScope(
          `Saved encrypted Treg API token (ending in ••••${secret.hintLast4}).`,
          capturedScopeKey,
        );
        if (baselineStatus) {
          setFetchedVaultStatus({
            scopeKey: capturedScopeKey,
            workspaceId: targetWorkspaceId,
            status: {
              ...baselineStatus,
              secrets: [
                ...baselineStatus.secrets.filter(
                  (s) => s.secretKey !== secret.secretKey,
                ),
                secret,
              ],
            },
          });
        }
        if (onRefreshVaultRef.current) {
          await onRefreshVaultRef.current();
        } else if (externalVaultStatus === undefined) {
          await loadVaultStatus();
        }
      } else if (onRefreshVaultRef.current) {
        await Promise.resolve(onRefreshVaultRef.current()).catch(
          () => undefined,
        );
      }
    } catch (err) {
      if (isMountedRef.current && uiGenRef.current === capturedUiGen) {
        setSuccessForScope(null, capturedScopeKey);
        setErrorForScope(
          err instanceof ApiError || err instanceof Error
            ? err.message
            : "Failed to save token",
          capturedScopeKey,
        );
      }
    } finally {
      activeWorkspaceVaultMutations.delete(targetWorkspaceId);
      resolveLock();
      notifyWorkspaceVaultMutation(targetWorkspaceId);
      if (isMountedRef.current && uiGenRef.current === capturedUiGen) {
        setPendingAction(null);
      }
    }
  }

  async function handleRemoveToken() {
    if (!ownerSessionAuthorized) return;

    const targetWorkspaceId = verifySubmitWorkspaceBinding();
    if (!targetWorkspaceId) return;
    if (activeWorkspaceVaultMutations.has(targetWorkspaceId)) return;

    const capturedUiGen = uiGenRef.current;
    const capturedScopeKey = sessionScopeKey;
    const baselineStatus = effectiveVaultStatus;

    setErrorForScope(null, capturedScopeKey);
    setSuccessForScope(null, capturedScopeKey);

    let resolveLock!: () => void;
    const lockPromise = new Promise<void>((res) => {
      resolveLock = res;
    });
    activeWorkspaceVaultMutations.set(targetWorkspaceId, {
      kind: "delete",
      originInstanceId: instanceIdRef.current,
      originUiGen: capturedUiGen,
      promise: lockPromise,
    });
    setPendingAction("delete");
    notifyWorkspaceVaultMutation(targetWorkspaceId);

    try {
      await apiFetchJson<{ deleted: boolean; secretKey: string }>(
        `/api/settings/vault?secretKey=${encodeURIComponent(TREG_SECRET_KEY)}`,
        {
          method: "DELETE",
          workspaceId: targetWorkspaceId,
          fetch: customFetch,
        },
      );

      invalidateVaultCache(targetWorkspaceId);

      const stillSameDialogSession =
        isMountedRef.current && uiGenRef.current === capturedUiGen;

      if (stillSameDialogSession) {
        setScopedTokenInput({ scopeKey: capturedScopeKey, value: "" });
        setSuccessForScope("Removed saved API token.", capturedScopeKey);
        if (baselineStatus) {
          setFetchedVaultStatus({
            scopeKey: capturedScopeKey,
            workspaceId: targetWorkspaceId,
            status: {
              ...baselineStatus,
              secrets: baselineStatus.secrets.filter(
                (s) => s.secretKey !== TREG_SECRET_KEY,
              ),
            },
          });
        }
        if (onRefreshVaultRef.current) {
          await onRefreshVaultRef.current();
        } else if (externalVaultStatus === undefined) {
          await loadVaultStatus();
        }
      } else if (onRefreshVaultRef.current) {
        await Promise.resolve(onRefreshVaultRef.current()).catch(
          () => undefined,
        );
      }
    } catch (err) {
      if (isMountedRef.current && uiGenRef.current === capturedUiGen) {
        setSuccessForScope(null, capturedScopeKey);
        setErrorForScope(
          err instanceof ApiError || err instanceof Error
            ? err.message
            : "Failed to remove token",
          capturedScopeKey,
        );
      }
    } finally {
      activeWorkspaceVaultMutations.delete(targetWorkspaceId);
      resolveLock();
      notifyWorkspaceVaultMutation(targetWorkspaceId);
      if (isMountedRef.current && uiGenRef.current === capturedUiGen) {
        setPendingAction(null);
      }
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleDialogOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 w-full max-w-lg -translate-x-1/2 -translate-y-1/2 space-y-4 rounded-2xl border border-border bg-card p-5 shadow-2xl">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex size-9 items-center justify-center rounded-lg border border-border bg-muted/50">
                <KeyRound className="size-4 text-foreground" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-foreground">
                  {devMode
                    ? "Settings Vault (OWASP Key Separation)"
                    : "Settings Vault"}
                </Dialog.Title>
                <Dialog.Description className="text-xs text-muted-foreground">
                  {devMode
                    ? "AES-256-GCM workspace-scoped encrypted store · Plaintext is never returned"
                    : "Manage optional API connections for metered Ad Library imports"}
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close
              type="button"
              aria-label="Close settings vault dialog"
              className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted"
            >
              <X className="size-4" />
            </Dialog.Close>
          </div>

          {!isOwner ? (
            <div
              data-testid="vault-dialog-owner-only"
              className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700" />
                <div>
                  <p className="font-semibold">Owner access required</p>
                  <p className="mt-0.5 text-amber-900/90">
                    Only workspace owners can view, save, or remove encrypted
                    BYOK connector credentials.
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => handleDialogOpenChange(false)}
                >
                  Close
                </NotraButton>
              </div>
            </div>
          ) : !resolvedWorkspaceId ? (
            <div
              data-testid="vault-dialog-unbound-workspace"
              className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700" />
                <div>
                  <p className="font-semibold">Workspace selection required</p>
                  <p className="mt-0.5 text-amber-900/90">
                    Select a concrete workspace before viewing or editing
                    encrypted BYOK credentials.
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => handleDialogOpenChange(false)}
                >
                  Close
                </NotraButton>
              </div>
            </div>
          ) : !hasValidSessionBinding ? (
            /* Round 2 P1-Sec.1: Fail closed when caller omits concrete userId or sessionGeneration! */
            <div
              data-testid="vault-dialog-session-binding-required"
              className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700" />
                <div>
                  <p className="font-semibold">
                    Verified session identity required
                  </p>
                  <p className="mt-0.5 text-amber-900/90">
                    An active signed-in owner identity and session generation
                    are required before accessing encrypted vault credentials.
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => handleDialogOpenChange(false)}
                >
                  Close
                </NotraButton>
              </div>
            </div>
          ) : loadingStatus && !effectiveVaultStatus ? (
            <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
              <NotraSpinner />
              Loading workspace vault status...
            </div>
          ) : !hasValidWorkspaceBinding ? (
            <div
              data-testid="vault-dialog-workspace-mismatch"
              className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700" />
                <div>
                  <p className="font-semibold">Vault status out of sync</p>
                  <p className="mt-0.5 text-amber-900/90">
                    Vault writes are disabled until status for the active
                    workspace is loaded.
                  </p>
                </div>
              </div>
              {error && (
                <p role="alert" className="font-medium text-rose-700">
                  {error}
                </p>
              )}
              <div className="flex justify-end gap-2">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => void loadVaultStatus()}
                >
                  Retry Load
                </NotraButton>
                <NotraButton
                  type="button"
                  variant="ghost"
                  onClick={() => handleDialogOpenChange(false)}
                >
                  Close
                </NotraButton>
              </div>
            </div>
          ) : (
            /* Round 2 P1-Sec.1: Key sensitive vault subtree by concrete sessionScopeKey
               so owner replacement or session rollover remounts the password input cleanly! */
            <div key={sessionScopeKey} className="space-y-4">
              {/* Storage encryption status banner */}
              {effectiveVaultStatus?.vaultReady ? (
                <div className="space-y-1 rounded-xl border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-900">
                  <div className="flex items-center gap-2 font-medium">
                    <ShieldCheck className="size-4 text-emerald-700" />
                    {devMode
                      ? `Master key active (${effectiveVaultStatus.keySource || "env"})`
                      : "Encrypted credential storage is active"}
                  </div>
                </div>
              ) : (
                <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 text-xs text-amber-950">
                  <div className="flex items-center gap-2 font-semibold text-amber-900">
                    <ShieldAlert className="size-4 shrink-0 text-amber-700" />
                    {devMode
                      ? "Vault fail-closed: Master key not configured"
                      : "Encryption setup required for paid Ad Library imports"}
                  </div>
                  <p className="text-[11px] leading-relaxed text-amber-900/90">
                    {devMode
                      ? effectiveVaultStatus?.keyError ||
                        "Configure a 32-byte master key to store BYOK credentials. Free Layer 1 benchmark runs remain 100% usable."
                      : "To save optional API keys securely, ask your workspace admin to configure an encryption key on the server. Free data refreshes continue working normally."}
                  </p>
                  <pre className="overflow-x-auto rounded-lg bg-amber-950/95 p-2.5 font-mono text-[11px] text-amber-100">
                    {effectiveVaultStatus?.setupInstructions ||
                      "export BENCHMARK_VAULT_KEY=$(openssl rand -hex 32)"}
                  </pre>
                </div>
              )}

              {/* Meta Ad Library / Treg API Token Card */}
              <div className="space-y-3 rounded-xl border border-border p-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-semibold text-foreground">
                      {devMode
                        ? "Treg API Token (`X-Treg-Token`)"
                        : "Ad Library Connector (Treg)"}
                    </h4>
                    <p className="text-[11px] text-muted-foreground">
                      {devMode
                        ? "Workspace-scoped AES-256-GCM BYOK secret for allowlisted Treg endpoints."
                        : "Optional key to import live active ads with upfront cost approval."}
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
                    <span>
                      Updated {formatRelativeTime(tregSecret.updatedAt)}
                    </span>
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
                      onClick={() => void handleRemoveToken()}
                      disabled={isMutating || !hasValidWorkspaceBinding}
                      className="text-rose-700 hover:bg-rose-50 hover:text-rose-800"
                    >
                      {pendingAction === "delete" ? (
                        <NotraSpinner className="size-3" />
                      ) : (
                        <Trash2 className="size-3" />
                      )}
                      {pendingAction === "delete" ? "Removing..." : "Remove"}
                    </NotraButton>
                  </div>
                )}

                <form
                  onSubmit={(e) => void handleSaveToken(e)}
                  className="space-y-2.5"
                >
                  <input
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label="Treg API token"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    disabled={
                      !effectiveVaultStatus?.vaultReady ||
                      !hasValidWorkspaceBinding ||
                      isMutating
                    }
                    placeholder={
                      tregSecret
                        ? "Enter a new token to replace the saved one..."
                        : "Paste your Treg API token..."
                    }
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-50"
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
                      disabled={
                        !effectiveVaultStatus?.vaultReady ||
                        !hasValidWorkspaceBinding ||
                        isMutating ||
                        tokenInput.trim().length < 8
                      }
                    >
                      {pendingAction === "save" ? <NotraSpinner /> : null}
                      {pendingAction === "save"
                        ? "Saving..."
                        : tregSecret
                          ? "Replace Token"
                          : "Save Token"}
                    </NotraButton>
                  </div>
                </form>

                {success && (
                  <p
                    role="status"
                    className="text-xs font-medium text-emerald-700"
                  >
                    {success}
                  </p>
                )}
                {error && (
                  <p role="alert" className="text-xs font-medium text-rose-700">
                    {error}
                  </p>
                )}
              </div>
            </div>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
