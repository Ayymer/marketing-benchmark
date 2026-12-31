import type {
  SessionContextResponse,
  SessionUserSummary,
  SessionWorkspaceMembership,
  WorkspaceRole,
} from "@perca/core/shared";
import { useQueryClient } from "@tanstack/react-query";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { clearAllPersistedTregRuns } from "../components/workspace/treg-session-store";
import {
  ApiError,
  apiFetchJson,
  createApiClient,
  type PercaApiClient,
  setActiveWorkspaceId,
} from "../lib/api-client";

export const ACTIVE_WORKSPACE_STORAGE_KEY = "perca_active_workspace_id";

export function readStoredWorkspaceId(): string | null {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) {
      return null;
    }
    const raw = window.sessionStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    const trimmed = raw?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function writeStoredWorkspaceId(workspaceId: string | null): void {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) {
      return;
    }
    const trimmed = workspaceId?.trim() ?? "";
    if (trimmed.length > 0) {
      window.sessionStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, trimmed);
    } else {
      window.sessionStorage.removeItem(ACTIVE_WORKSPACE_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted browser/jsdom/SSR environments.
  }
}

export interface SignOutResult {
  confirmed: boolean;
  error?: string;
}

export interface AuthContextValue {
  user: SessionUserSummary | null;
  /**
   * Verified Better Auth user when the account has a valid cookie session but
   * `GET /api/session` returned `403 NO_ACTIVE_WORKSPACE` (used strictly for
   * accepting workspace invitations — `isAuthenticated` stays `false` so
   * protected routes remain closed).
   */
  verifiedAccount: SessionUserSummary | null;
  noActiveWorkspace: boolean;
  /** Authoritative active workspace ID (`null` when unauthenticated or awaiting selection). */
  activeWorkspaceId: string | null;
  role: WorkspaceRole | null;
  memberships: SessionWorkspaceMembership[];
  requiresWorkspaceSelection: boolean;
  /** True only when user has an active workspace session (never true for zero-membership accounts). */
  isAuthenticated: boolean;
  isLoading: boolean;
  isSigningOut: boolean;
  /** True when local state/cache was cleared, but `POST /api/auth/sign-out` did not confirm server revocation. */
  unconfirmedSignOut: boolean;
  signOutError: string | null;
  /** Monotonic generation incremented on every user, workspace, or auth-state transition. */
  sessionGeneration: number;
  error: ApiError | Error | null;
  signIn: (
    email: string,
    password: string,
  ) => Promise<SessionContextResponse | null>;
  signOut: () => Promise<SignOutResult>;
  retrySignOut: () => Promise<SignOutResult>;
  switchWorkspace: (nextWorkspaceId: string) => Promise<SessionContextResponse>;
  refreshSession: (
    overrideWorkspaceId?: string | null,
  ) => Promise<SessionContextResponse | null>;
  apiClient: PercaApiClient;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps {
  children: ReactNode;
  /** Optional fetch implementation override (useful for tests). */
  fetch?: typeof globalThis.fetch;
  /** Optional pre-hydrated session (skips initial fetch unless `skipInitialFetch` is false). */
  initialSession?: SessionContextResponse | null;
  /** Optional pre-hydrated zero-membership verified account (for tests). */
  initialVerifiedAccount?: SessionUserSummary | null;
  /** Skip automatic `GET /api/session` on mount (defaults to `true` when `initialSession !== undefined`). */
  skipInitialFetch?: boolean;
}

interface BetterAuthSignInLikeResponse {
  user?: {
    id?: unknown;
    email?: unknown;
    name?: unknown;
  };
}

interface BetterAuthGetSessionLikeResponse {
  user?: {
    id?: unknown;
    email?: unknown;
    name?: unknown;
  } | null;
  session?: unknown;
}

function parseUserSummary(raw: unknown): SessionUserSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const candidate = raw as { id?: unknown; email?: unknown; name?: unknown };
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.email !== "string" ||
    candidate.id.trim().length === 0 ||
    candidate.email.trim().length === 0
  ) {
    return null;
  }
  return {
    id: candidate.id,
    email: candidate.email,
    name: typeof candidate.name === "string" ? candidate.name : candidate.email,
  };
}

function resolveBoundWorkspaceId(
  session: SessionContextResponse | null,
): string | null {
  if (!session || session.requiresWorkspaceSelection) {
    return null;
  }
  return session.activeWorkspaceId;
}

export function AuthProvider({
  children,
  fetch: customFetch,
  initialSession,
  initialVerifiedAccount,
  skipInitialFetch,
}: AuthProviderProps) {
  const queryClient = useQueryClient();

  const [session, setSession] = useState<SessionContextResponse | null>(
    initialSession ?? null,
  );
  const [verifiedAccount, setVerifiedAccount] =
    useState<SessionUserSummary | null>(initialVerifiedAccount ?? null);
  const [noActiveWorkspace, setNoActiveWorkspace] = useState<boolean>(
    Boolean(initialVerifiedAccount && !initialSession),
  );
  const shouldSkipInit =
    skipInitialFetch ??
    (initialSession !== undefined || initialVerifiedAccount !== undefined);
  const [isLoading, setIsLoading] = useState<boolean>(!shouldSkipInit);
  const [isSigningOut, setIsSigningOut] = useState<boolean>(false);
  const [unconfirmedSignOut, setUnconfirmedSignOut] = useState<boolean>(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [sessionGeneration, setSessionGeneration] = useState<number>(1);
  const [error, setError] = useState<ApiError | Error | null>(null);

  const initialBoundWorkspaceId = resolveBoundWorkspaceId(
    initialSession ?? null,
  );

  // Synchronously mirrored ref so `apiClient` snapshots the exact latest server-bound
  // workspace at invocation time without re-creating the proxy on every render.
  const activeWorkspaceIdRef = useRef<string | null>(initialBoundWorkspaceId);

  // Tracks the last committed (userId, workspaceId) so any identity/workspace
  // change via `refreshSession` triggers full cache cancellation & purge (P0.5).
  const committedIdentityRef = useRef<{
    userId: string | null;
    workspaceId: string | null;
  }>({
    userId: initialSession?.user.id ?? null,
    workspaceId: initialBoundWorkspaceId,
  });

  // Monotonic sequence & logout barrier so out-of-order responses or concurrent
  // workspace switches can NEVER resurrect a signed-out session (P0.6).
  const requestSeqRef = useRef<number>(0);
  const logoutEpochRef = useRef<number>(0);
  const isSigningOutRef = useRef<boolean>(false);

  const bumpSessionGeneration = useCallback(() => {
    setSessionGeneration((prev) => prev + 1);
  }, []);

  /**
   * Authoritatively binds storage, context `apiClient`, and global `apiClient`
   * strictly to the server-selected workspace (P0.4). Never prefers a stale
   * `sessionStorage` value over `nextSession.activeWorkspaceId`, and clears all
   * bindings when `requiresWorkspaceSelection === true` or `nextSession === null`.
   */
  const applyWorkspaceBinding = useCallback(
    (nextSession: SessionContextResponse | null) => {
      const boundWorkspaceId = resolveBoundWorkspaceId(nextSession);
      writeStoredWorkspaceId(boundWorkspaceId);
      activeWorkspaceIdRef.current = boundWorkspaceId;
      setActiveWorkspaceId(boundWorkspaceId);
    },
    [],
  );

  useEffect(() => {
    if (initialSession !== undefined) {
      applyWorkspaceBinding(initialSession);
      committedIdentityRef.current = {
        userId: initialSession?.user.id ?? null,
        workspaceId: resolveBoundWorkspaceId(initialSession),
      };
    }
  }, [initialSession, applyWorkspaceBinding]);

  const purgeCacheIfIdentityChanged = useCallback(
    async (
      nextUserId: string | null,
      nextWorkspaceId: string | null,
    ): Promise<boolean> => {
      const prev = committedIdentityRef.current;
      if (prev.userId === nextUserId && prev.workspaceId === nextWorkspaceId) {
        return false;
      }
      await queryClient.cancelQueries();
      queryClient.clear();
      // P1-Sec.1: Always purge module-level Treg handoff stores & bump epoch on any identity/workspace transition
      clearAllPersistedTregRuns();
      committedIdentityRef.current = {
        userId: nextUserId,
        workspaceId: nextWorkspaceId,
      };
      bumpSessionGeneration();
      return true;
    },
    [queryClient, bumpSessionGeneration],
  );

  const fetchBetterAuthVerifiedAccount =
    useCallback(async (): Promise<SessionUserSummary | null> => {
      try {
        const res = await apiFetchJson<BetterAuthGetSessionLikeResponse | null>(
          "/api/auth/get-session",
          {
            method: "GET",
            workspaceId: null,
            fetch: customFetch,
          },
        );
        return parseUserSummary(res?.user);
      } catch {
        return null;
      }
    }, [customFetch]);

  const fetchSessionWithFallback = useCallback(
    async (
      requestedWorkspaceId: string | null,
    ): Promise<SessionContextResponse> => {
      try {
        return await apiFetchJson<SessionContextResponse>("/api/session", {
          method: "GET",
          workspaceId: requestedWorkspaceId,
          fetch: customFetch,
        });
      } catch (err) {
        // P0.2: Never mutate sessionStorage here before sequence/epoch checks.
        // Leave all storage mutations strictly to the guarded `applyWorkspaceBinding` commit.
        if (
          requestedWorkspaceId !== null &&
          err instanceof ApiError &&
          (err.status === 403 || err.status === 400) &&
          (err.code === "WORKSPACE_FORBIDDEN" ||
            err.code === "FORBIDDEN" ||
            err.code === "INVALID_WORKSPACE_HEADER")
        ) {
          return apiFetchJson<SessionContextResponse>("/api/session", {
            method: "GET",
            workspaceId: null,
            fetch: customFetch,
          });
        }
        throw err;
      }
    },
    [customFetch],
  );

  const refreshSession = useCallback(
    async (
      overrideWorkspaceId?: string | null,
    ): Promise<SessionContextResponse | null> => {
      // P0.6: Never start a session refresh while logout is in flight.
      if (isSigningOutRef.current) {
        return null;
      }

      const seq = ++requestSeqRef.current;
      const startLogoutEpoch = logoutEpochRef.current;
      setIsLoading(true);
      setError(null);

      // P0.4: sessionStorage is ONLY consulted to choose the request header
      // when no explicit override was passed.
      const requestedWorkspaceId =
        overrideWorkspaceId !== undefined
          ? overrideWorkspaceId
          : readStoredWorkspaceId();

      try {
        const nextSession = await fetchSessionWithFallback(
          requestedWorkspaceId ?? null,
        );
        if (
          seq !== requestSeqRef.current ||
          startLogoutEpoch !== logoutEpochRef.current ||
          isSigningOutRef.current
        ) {
          return null;
        }

        const nextBoundWorkspaceId = resolveBoundWorkspaceId(nextSession);

        // P0.5: Cancel & clear cached data whenever user or bound workspace
        // changed (including same-workspace account swap in another tab).
        await purgeCacheIfIdentityChanged(
          nextSession.user.id,
          nextBoundWorkspaceId,
        );

        if (
          seq !== requestSeqRef.current ||
          startLogoutEpoch !== logoutEpochRef.current ||
          isSigningOutRef.current
        ) {
          return null;
        }

        applyWorkspaceBinding(nextSession);
        setSession(nextSession);
        setVerifiedAccount(null);
        setNoActiveWorkspace(false);
        setUnconfirmedSignOut(false);
        setSignOutError(null);
        setError(null);
        setIsLoading(false);
        return nextSession;
      } catch (err) {
        if (
          seq !== requestSeqRef.current ||
          startLogoutEpoch !== logoutEpochRef.current ||
          isSigningOutRef.current
        ) {
          return null;
        }

        // P0.5: Always purge cached workspace data on lost or invalid session.
        await purgeCacheIfIdentityChanged(null, null);

        if (
          seq !== requestSeqRef.current ||
          startLogoutEpoch !== logoutEpochRef.current ||
          isSigningOutRef.current
        ) {
          return null;
        }

        applyWorkspaceBinding(null);
        setSession(null);

        if (err instanceof ApiError && err.status === 401) {
          setVerifiedAccount(null);
          setNoActiveWorkspace(false);
          setError(null);
          setIsLoading(false);
          return null;
        }

        // P0.9: Valid Better Auth user with zero active workspace memberships.
        // Keep `isAuthenticated = false` so protected routes remain closed,
        // while exposing `verifiedAccount` for invite acceptance.
        if (
          err instanceof ApiError &&
          err.status === 403 &&
          err.code === "NO_ACTIVE_WORKSPACE"
        ) {
          const accountUser = await fetchBetterAuthVerifiedAccount();
          if (
            seq !== requestSeqRef.current ||
            startLogoutEpoch !== logoutEpochRef.current ||
            isSigningOutRef.current
          ) {
            return null;
          }
          setVerifiedAccount(accountUser);
          setNoActiveWorkspace(true);
          setError(err);
          setIsLoading(false);
          return null;
        }

        const normalizedError =
          err instanceof Error ? err : new Error("Failed to load session.");
        setVerifiedAccount(null);
        setNoActiveWorkspace(false);
        setError(normalizedError);
        setIsLoading(false);
        return null;
      }
    },
    [
      fetchSessionWithFallback,
      fetchBetterAuthVerifiedAccount,
      purgeCacheIfIdentityChanged,
      applyWorkspaceBinding,
    ],
  );

  useEffect(() => {
    if (shouldSkipInit) {
      return;
    }
    void refreshSession();
  }, [shouldSkipInit, refreshSession]);

  const signIn = useCallback(
    async (
      email: string,
      password: string,
    ): Promise<SessionContextResponse | null> => {
      if (isSigningOutRef.current) {
        throw new ApiError(
          409,
          "SIGN_OUT_IN_PROGRESS",
          "Cannot sign in while sign-out is in progress.",
        );
      }

      const seq = ++requestSeqRef.current;
      const startLogoutEpoch = logoutEpochRef.current;
      setError(null);

      // Cancel any in-flight queries and clear stale cache from a prior account.
      await queryClient.cancelQueries();
      queryClient.clear();
      committedIdentityRef.current = { userId: null, workspaceId: null };
      applyWorkspaceBinding(null);
      bumpSessionGeneration();

      let signInResponse: BetterAuthSignInLikeResponse;
      try {
        signInResponse = await apiFetchJson<BetterAuthSignInLikeResponse>(
          "/api/auth/sign-in/email",
          {
            method: "POST",
            workspaceId: null,
            json: {
              email: email.trim(),
              password,
            },
            fetch: customFetch,
          },
        );
      } catch (err) {
        // P0.4: Settle `isLoading = false` on sign-in failure if this call
        // superseded an initial bootstrap refresh so RequireAuth never hangs.
        if (
          seq === requestSeqRef.current &&
          startLogoutEpoch === logoutEpochRef.current &&
          !isSigningOutRef.current
        ) {
          setSession(null);
          setVerifiedAccount(null);
          setNoActiveWorkspace(false);
          setIsLoading(false);
        }
        throw err;
      }

      if (
        seq !== requestSeqRef.current ||
        startLogoutEpoch !== logoutEpochRef.current ||
        isSigningOutRef.current
      ) {
        return null;
      }

      try {
        const nextSession = await apiFetchJson<SessionContextResponse>(
          "/api/session",
          {
            method: "GET",
            workspaceId: null,
            fetch: customFetch,
          },
        );

        if (
          seq !== requestSeqRef.current ||
          startLogoutEpoch !== logoutEpochRef.current ||
          isSigningOutRef.current
        ) {
          return null;
        }

        const nextBoundWorkspaceId = resolveBoundWorkspaceId(nextSession);
        await queryClient.cancelQueries();
        queryClient.clear();
        committedIdentityRef.current = {
          userId: nextSession.user.id,
          workspaceId: nextBoundWorkspaceId,
        };
        applyWorkspaceBinding(nextSession);
        setSession(nextSession);
        setVerifiedAccount(null);
        setNoActiveWorkspace(false);
        setUnconfirmedSignOut(false);
        setSignOutError(null);
        setError(null);
        setIsLoading(false);
        bumpSessionGeneration();

        return nextSession;
      } catch (err) {
        if (
          seq !== requestSeqRef.current ||
          startLogoutEpoch !== logoutEpochRef.current ||
          isSigningOutRef.current
        ) {
          return null;
        }

        // P0.9: Authenticated Better Auth account with zero active memberships.
        // Do NOT fail login for an invite flow, and do NOT mark `isAuthenticated`.
        if (
          err instanceof ApiError &&
          err.status === 403 &&
          err.code === "NO_ACTIVE_WORKSPACE"
        ) {
          const fromSignIn = parseUserSummary(signInResponse?.user);
          const accountUser =
            fromSignIn ?? (await fetchBetterAuthVerifiedAccount());
          if (
            seq !== requestSeqRef.current ||
            startLogoutEpoch !== logoutEpochRef.current ||
            isSigningOutRef.current
          ) {
            return null;
          }
          applyWorkspaceBinding(null);
          setSession(null);
          setVerifiedAccount(
            accountUser ?? {
              id: "pending",
              email: email.trim(),
              name: email.trim(),
            },
          );
          setNoActiveWorkspace(true);
          setUnconfirmedSignOut(false);
          setSignOutError(null);
          setError(null);
          setIsLoading(false);
          bumpSessionGeneration();
          return null;
        }

        // P0.4: Settle `isLoading = false` on all current sign-in failure paths.
        setSession(null);
        setVerifiedAccount(null);
        setNoActiveWorkspace(false);
        setIsLoading(false);
        throw err;
      }
    },
    [
      customFetch,
      queryClient,
      applyWorkspaceBinding,
      bumpSessionGeneration,
      fetchBetterAuthVerifiedAccount,
    ],
  );

  const signOut = useCallback(async (): Promise<SignOutResult> => {
    // P0.6: Lock out all concurrent session-changing operations immediately
    // and advance both request sequence and logout epoch so no in-flight
    // switchWorkspace/refreshSession can ever resurrect the signed-out session.
    isSigningOutRef.current = true;
    setIsSigningOut(true);
    logoutEpochRef.current += 1;
    requestSeqRef.current += 1;

    // CRITICAL (§8, P1-Sec.1): Cancel in-flight queries, purge module-level Treg handoff
    // stores & advance Treg session epoch immediately — even if BenchmarkWorkspace unmounted!
    clearAllPersistedTregRuns();
    await queryClient.cancelQueries();
    queryClient.clear();
    committedIdentityRef.current = { userId: null, workspaceId: null };
    applyWorkspaceBinding(null);
    setSession(null);
    setVerifiedAccount(null);
    setNoActiveWorkspace(false);
    setError(null);
    setIsLoading(false);
    bumpSessionGeneration();

    let confirmed = false;
    let failureMessage: string | undefined;

    try {
      await apiFetchJson<unknown>("/api/auth/sign-out", {
        method: "POST",
        workspaceId: null,
        json: {},
        fetch: customFetch,
      });
      confirmed = true;
    } catch (err) {
      // A 401 confirms no active server session remains; network/5xx/other errors
      // leave server revocation unconfirmed and must be surfaced with retry (P1-Sec.2).
      if (err instanceof ApiError && err.status === 401) {
        confirmed = true;
      } else {
        confirmed = false;
        failureMessage =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : "Could not reach the server to revoke your session cookie.";
      }
    } finally {
      clearAllPersistedTregRuns();
      await queryClient.cancelQueries();
      queryClient.clear();
      committedIdentityRef.current = { userId: null, workspaceId: null };
      applyWorkspaceBinding(null);
      setSession(null);
      setVerifiedAccount(null);
      setNoActiveWorkspace(false);
      setUnconfirmedSignOut(!confirmed);
      setSignOutError(confirmed ? null : (failureMessage ?? null));
      bumpSessionGeneration();
      isSigningOutRef.current = false;
      setIsSigningOut(false);
    }

    return confirmed
      ? { confirmed: true }
      : { confirmed: false, error: failureMessage };
  }, [customFetch, queryClient, applyWorkspaceBinding, bumpSessionGeneration]);

  const switchWorkspace = useCallback(
    async (nextWorkspaceId: string): Promise<SessionContextResponse> => {
      // P0.6: Refuse workspace switches while sign-out is in flight.
      if (isSigningOutRef.current) {
        throw new ApiError(
          409,
          "SIGN_OUT_IN_PROGRESS",
          "Cannot switch workspaces while sign-out is in progress.",
        );
      }

      const targetId = nextWorkspaceId.trim();
      if (!targetId) {
        throw new ApiError(
          400,
          "INVALID_WORKSPACE_ID",
          "Workspace ID must be non-empty.",
        );
      }

      const seq = ++requestSeqRef.current;
      const startLogoutEpoch = logoutEpochRef.current;

      // CRITICAL (§8): Cancel in-flight queries FIRST and purge the cache so
      // zero cached rows from the previous workspace can leak or repopulate.
      await queryClient.cancelQueries();
      queryClient.clear();
      bumpSessionGeneration();

      const nextSession = await apiFetchJson<SessionContextResponse>(
        "/api/session",
        {
          method: "GET",
          workspaceId: targetId,
          fetch: customFetch,
        },
      );

      // P0.6: If logout started (or another newer transition superseded us)
      // while `/api/session` was in flight, strictly discard the response so
      // the signed-out user/workspace can NEVER be restored.
      if (
        seq !== requestSeqRef.current ||
        startLogoutEpoch !== logoutEpochRef.current ||
        isSigningOutRef.current
      ) {
        throw new ApiError(
          409,
          "SESSION_TRANSITION_SUPERSEDED",
          "Workspace switch was superseded by a newer session transition.",
        );
      }

      const nextBoundWorkspaceId = resolveBoundWorkspaceId(nextSession);

      // Second cancel + clear guarantees zero late-resolving queries remain.
      await queryClient.cancelQueries();
      queryClient.clear();

      committedIdentityRef.current = {
        userId: nextSession.user.id,
        workspaceId: nextBoundWorkspaceId,
      };
      applyWorkspaceBinding(nextSession);
      setSession(nextSession);
      setVerifiedAccount(null);
      setNoActiveWorkspace(false);
      setUnconfirmedSignOut(false);
      setSignOutError(null);
      setError(null);
      setIsLoading(false);
      bumpSessionGeneration();

      return nextSession;
    },
    [customFetch, queryClient, applyWorkspaceBinding, bumpSessionGeneration],
  );

  const apiClient = useMemo(
    () =>
      createApiClient(() => activeWorkspaceIdRef.current, {
        fetch: customFetch,
      }),
    [customFetch],
  );

  const requiresWorkspaceSelection = Boolean(
    session?.requiresWorkspaceSelection,
  );
  // P0.4: Bound workspace & role are strictly null while selection is required.
  const activeWorkspaceId = resolveBoundWorkspaceId(session);
  const role =
    session && !session.requiresWorkspaceSelection ? session.role : null;
  const memberships = session?.memberships ?? [];
  const user = session?.user ?? null;
  // P0.9: Protected routes require an active workspace session (`session !== null`),
  // never a zero-membership `verifiedAccount`.
  const isAuthenticated = session !== null;

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      verifiedAccount,
      noActiveWorkspace,
      activeWorkspaceId,
      role,
      memberships,
      requiresWorkspaceSelection,
      isAuthenticated,
      isLoading,
      isSigningOut,
      unconfirmedSignOut,
      signOutError,
      sessionGeneration,
      error,
      signIn,
      signOut,
      retrySignOut: signOut,
      switchWorkspace,
      refreshSession,
      apiClient,
    }),
    [
      user,
      verifiedAccount,
      noActiveWorkspace,
      activeWorkspaceId,
      role,
      memberships,
      requiresWorkspaceSelection,
      isAuthenticated,
      isLoading,
      isSigningOut,
      unconfirmedSignOut,
      signOutError,
      sessionGeneration,
      error,
      signIn,
      signOut,
      switchWorkspace,
      refreshSession,
      apiClient,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an <AuthProvider>.");
  }
  return ctx;
}
