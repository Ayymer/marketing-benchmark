import { PERCA_PRODUCT_NAME } from "@perca/core/shared";
import { Navigate, useRouter } from "@tanstack/react-router";
import {
  AlertTriangle,
  Building2,
  Loader2,
  LogOut,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { cn } from "../lib/cn";
import { useAuth } from "./auth-context";

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character rejection for redirect safety
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_BACKSLASH_RE = /%5c/i;
const SAFE_BASE_ORIGIN = "https://perca.invalid";

/**
 * Strictly validates an in-app post-login redirect target.
 * Rejects protocol-relative URLs (`//evil.com`), absolute URLs (`https://...`),
 * script schemes (`javascript:...`), backslashes (`\/...`, `/\...`, `%5c`),
 * and ASCII control characters — allowing only single-leading-slash relative
 * app paths such as `/projects/...` or `/settings/...`, defaulting to `"/"`.
 */
export function sanitizeRedirectTarget(raw: string | null | undefined): string {
  if (typeof raw !== "string") {
    return "/";
  }
  if (CONTROL_CHARS_RE.test(raw)) {
    return "/";
  }
  if (raw.includes("\\") || ENCODED_BACKSLASH_RE.test(raw)) {
    return "/";
  }

  const trimmed = raw.trim();
  if (
    !trimmed?.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\")
  ) {
    return "/";
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, SAFE_BASE_ORIGIN);
  } catch {
    return "/";
  }

  if (
    parsed.origin !== SAFE_BASE_ORIGIN ||
    parsed.protocol !== "https:" ||
    parsed.hostname !== "perca.invalid" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return "/";
  }

  if (
    !parsed.pathname.startsWith("/") ||
    parsed.pathname.startsWith("//") ||
    parsed.pathname.includes("\\")
  ) {
    return "/";
  }

  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

export function buildLoginRedirectUrl(
  rawCurrentPath: string | null | undefined,
  loginPath = "/login",
): string {
  const safeTarget = sanitizeRedirectTarget(rawCurrentPath);
  if (
    safeTarget === "/" ||
    safeTarget === loginPath ||
    safeTarget.startsWith(`${loginPath}?`)
  ) {
    return loginPath;
  }
  return `${loginPath}?redirect=${encodeURIComponent(safeTarget)}`;
}

function getBrowserCurrentPath(): string {
  if (typeof window === "undefined") {
    return "/";
  }
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

export interface RequireAuthProps {
  children: ReactNode;
  /** Login route path (defaults to `"/login"`). */
  loginPath?: string;
  /** Optional current path override (defaults to `window.location` path+search+hash). */
  currentPath?: string;
  /** Optional redirect callback (overrides TanStack Router `<Navigate>`). */
  onRedirect?: (loginUrl: string) => void;
  /** Optional custom loading fallback while `/api/session` resolves. */
  fallback?: ReactNode;
}

export function RequireAuth({
  children,
  loginPath = "/login",
  currentPath,
  onRedirect,
  fallback,
}: RequireAuthProps) {
  const {
    user,
    memberships,
    requiresWorkspaceSelection,
    isAuthenticated,
    isLoading,
    isSigningOut,
    unconfirmedSignOut,
    signOutError,
    switchWorkspace,
    signOut,
    retrySignOut,
  } = useAuth();
  const router = useRouter({ warn: false });
  const [selectingWorkspaceId, setSelectingWorkspaceId] = useState<
    string | null
  >(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);

  const resolvedCurrentPath =
    currentPath ?? router?.state?.location?.href ?? getBrowserCurrentPath();
  const safeTarget = sanitizeRedirectTarget(resolvedCurrentPath);
  const needsRedirectParam =
    safeTarget !== "/" &&
    safeTarget !== loginPath &&
    !safeTarget.startsWith(`${loginPath}?`);
  const loginUrl = buildLoginRedirectUrl(resolvedCurrentPath, loginPath);

  useEffect(() => {
    if (
      !isLoading &&
      !isSigningOut &&
      !unconfirmedSignOut &&
      !isAuthenticated &&
      onRedirect
    ) {
      onRedirect(loginUrl);
    }
  }, [
    isLoading,
    isSigningOut,
    unconfirmedSignOut,
    isAuthenticated,
    onRedirect,
    loginUrl,
  ]);

  if (isLoading || isSigningOut) {
    if (fallback && isLoading) {
      return <>{fallback}</>;
    }
    return (
      <div
        className="flex min-h-screen items-center justify-center bg-background px-4 text-foreground"
        data-testid="auth-loading"
      >
        <div className="flex items-center gap-3 rounded-xl border border-border bg-card px-5 py-4 shadow-xs">
          <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
          <span className="text-sm text-muted-foreground">
            {isSigningOut ? "Signing out..." : "Verifying session..."}
          </span>
        </div>
      </div>
    );
  }

  // P1-Sec.2: If sign-out failed to reach the server, surface the unconfirmed
  // logout warning with an explicit retry button instead of redirecting silently.
  if (unconfirmedSignOut && !isAuthenticated) {
    return (
      <div
        className="flex min-h-screen items-center justify-center bg-background px-4 text-foreground"
        data-testid="unconfirmed-signout-gate"
      >
        <div
          role="alert"
          className="w-full max-w-md space-y-4 rounded-xl border border-destructive/40 bg-card p-6 shadow-xs"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
            <div>
              <h1 className="text-base font-semibold text-foreground">
                Sign-out not confirmed by server
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                Local data has been cleared, but the server did not confirm
                revocation of your session cookie. Reloading may sign this
                browser back in until sign-out succeeds.
              </p>
              {signOutError ? (
                <p className="mt-1.5 text-xs text-destructive">
                  {signOutError}
                </p>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void retrySignOut()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <RotateCcw className="h-4 w-4" />
            Retry sign out
          </button>
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    if (onRedirect) {
      return null;
    }
    if (router) {
      return (
        <Navigate
          to={loginPath as never}
          search={(needsRedirectParam ? { redirect: safeTarget } : {}) as never}
          replace
        />
      );
    }
    return (
      <div
        className="flex min-h-screen items-center justify-center bg-background px-4 text-foreground"
        data-testid="auth-redirect-fallback"
      >
        <div className="w-full max-w-sm rounded-xl border border-border bg-card p-6 text-center shadow-xs">
          <p className="text-sm text-muted-foreground">
            Authentication required.
          </p>
          <a
            href={loginUrl}
            className="mt-4 inline-flex items-center justify-center rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            Continue to Sign In
          </a>
        </div>
      </div>
    );
  }

  if (requiresWorkspaceSelection && memberships.length > 1) {
    const busy = selectingWorkspaceId !== null || isSigningOut;

    const handleSelect = async (workspaceId: string) => {
      if (busy) return;
      setSelectingWorkspaceId(workspaceId);
      setSelectionError(null);
      try {
        await switchWorkspace(workspaceId);
      } catch (err) {
        setSelectionError(
          err instanceof Error
            ? err.message
            : "Failed to select workspace. Please try again.",
        );
      } finally {
        setSelectingWorkspaceId(null);
      }
    };

    return (
      <div
        className="flex min-h-screen items-center justify-center bg-background px-4 py-12 text-foreground"
        data-testid="workspace-selector-gate"
      >
        <div className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-xs">
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {PERCA_PRODUCT_NAME}
              </p>
              <h1 className="mt-1 text-xl font-semibold tracking-tight text-foreground">
                Select a workspace
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                Signed in as{" "}
                <span className="font-medium text-foreground">
                  {user?.email}
                </span>
                . Choose an active workspace to continue.
              </p>
            </div>
            <button
              type="button"
              disabled={isSigningOut}
              onClick={() => void signOut()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary px-2.5 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign out
            </button>
          </div>

          {selectionError ? (
            <div
              role="alert"
              className="mt-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {selectionError}
            </div>
          ) : null}

          <div className="mt-5 space-y-2.5">
            {memberships.map((membership) => {
              const isSelectingThis =
                selectingWorkspaceId === membership.workspaceId;
              return (
                <button
                  key={membership.workspaceId}
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSelect(membership.workspaceId)}
                  className={cn(
                    "flex w-full items-center justify-between rounded-lg border border-border bg-background px-4 py-3 text-left transition-colors hover:border-primary/40 hover:bg-muted/60 disabled:cursor-not-allowed disabled:opacity-60",
                  )}
                >
                  <div className="flex items-center gap-3">
                    <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-border bg-card text-foreground">
                      {isSelectingThis ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Building2 className="h-4 w-4" />
                      )}
                    </div>
                    <div>
                      <div className="text-sm font-medium text-foreground">
                        {membership.workspaceName}
                      </div>
                      <div className="font-mono text-xs text-muted-foreground">
                        {membership.workspaceId}
                      </div>
                    </div>
                  </div>
                  <span className="inline-flex items-center gap-1 rounded-full border border-border bg-card px-2.5 py-0.5 text-xs font-medium capitalize text-muted-foreground">
                    <ShieldCheck className="h-3 w-3" />
                    {membership.role}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
