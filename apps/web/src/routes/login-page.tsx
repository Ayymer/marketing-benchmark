/// <reference types="vite/client" />
import { PERCA_PRODUCT_NAME } from "@perca/core/shared";
import { useRouter } from "@tanstack/react-router";
import {
  AlertCircle,
  AlertTriangle,
  KeyRound,
  Loader2,
  LogIn,
  RotateCcw,
  Sparkles,
} from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useAuth } from "../auth/auth-context";
import { sanitizeRedirectTarget } from "../auth/require-auth";
import { ApiError } from "../lib/api-client";
import { cn } from "../lib/cn";

export const DEV_OWNER_EMAIL = "owner@perca.local";
export const DEV_OWNER_PASSWORD = "perca-dev-owner-password";

/**
 * Strictly gates the local dev prefill convenience button to development builds
 * running on loopback hostnames (`localhost` or `127.0.0.1`).
 * Never bypasses Better Auth — only prefills the email/password form inputs.
 */
export function canShowDevPrefill(isDev: boolean, hostname: string): boolean {
  if (!isDev) return false;
  const normalized = hostname.trim().toLowerCase();
  return normalized === "localhost" || normalized === "127.0.0.1";
}

function readRedirectParam(searchStr: string | undefined): string | null {
  const source =
    searchStr !== undefined
      ? searchStr
      : typeof window !== "undefined"
        ? window.location.search
        : "";
  if (!source) return null;
  try {
    return new URLSearchParams(source).get("redirect");
  } catch {
    return null;
  }
}

function resolvePostLoginTarget(
  rawRedirect: string | null | undefined,
): string {
  const sanitized = sanitizeRedirectTarget(rawRedirect);
  if (sanitized === "/login" || sanitized.startsWith("/login?")) {
    return "/";
  }
  return sanitized;
}

function isInvitePath(path: string): boolean {
  return path.startsWith("/invite/") && path.length > "/invite/".length;
}

export interface LoginPageProps {
  /** Optional redirect target override (defaults to `?redirect=` query param). */
  redirectTo?: string | null;
  /** Optional callback invoked after sign-in succeeds with the sanitized target path. */
  onSuccess?: (targetPath: string) => void;
  /** Optional hostname override for testing dev-prefill gating. */
  hostnameOverride?: string;
  /** Optional dev-mode flag override for testing dev-prefill gating. */
  isDevOverride?: boolean;
}

export function LoginPage({
  redirectTo,
  onSuccess,
  hostnameOverride,
  isDevOverride,
}: LoginPageProps = {}) {
  const {
    signIn,
    retrySignOut,
    isAuthenticated,
    verifiedAccount,
    noActiveWorkspace,
    isLoading,
    isSigningOut,
    unconfirmedSignOut,
    signOutError,
    requiresWorkspaceSelection,
  } = useAuth();
  const router = useRouter({ warn: false });

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const rawRedirect =
    redirectTo !== undefined
      ? redirectTo
      : readRedirectParam(router?.state?.location?.searchStr);
  const safeTarget = resolvePostLoginTarget(rawRedirect);

  const hostname =
    hostnameOverride ??
    (typeof window !== "undefined" ? window.location.hostname : "");
  const isDev = isDevOverride ?? Boolean(import.meta.env.DEV);
  const showDevPrefill = canShowDevPrefill(isDev, hostname);

  useEffect(() => {
    if (isLoading || isSigningOut) return;

    if (isAuthenticated && !requiresWorkspaceSelection) {
      if (onSuccess) {
        onSuccess(safeTarget);
      } else if (router) {
        void router.navigate({ href: safeTarget, replace: true });
      }
      return;
    }

    // P0.9: Already-verified account with zero active memberships returning to
    // `/invite/$token` can proceed directly to invite acceptance without opening
    // any protected workspace route.
    if (noActiveWorkspace && verifiedAccount && isInvitePath(safeTarget)) {
      if (onSuccess) {
        onSuccess(safeTarget);
      } else if (router) {
        void router.navigate({ href: safeTarget, replace: true });
      }
    }
  }, [
    isLoading,
    isSigningOut,
    isAuthenticated,
    requiresWorkspaceSelection,
    noActiveWorkspace,
    verifiedAccount,
    onSuccess,
    router,
    safeTarget,
  ]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isLoading || submitting || isSigningOut) {
      return;
    }
    const cleanEmail = email.trim();
    if (!cleanEmail || !password) {
      setErrorMessage("Enter both your email address and password.");
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);

    try {
      const nextSession = await signIn(cleanEmail, password);

      // P0.9: Account authenticated with Better Auth, but has no active
      // workspace membership yet. Permit redirect ONLY to `/invite/$token`;
      // keep protected routes closed otherwise.
      if (!nextSession) {
        if (isInvitePath(safeTarget)) {
          if (onSuccess) {
            onSuccess(safeTarget);
          } else if (router) {
            void router.navigate({ href: safeTarget, replace: true });
          }
        } else {
          setErrorMessage(
            "Your account is signed in, but you do not have an active workspace membership yet. Open a workspace invitation link to join.",
          );
        }
        return;
      }

      if (onSuccess) {
        onSuccess(safeTarget);
      } else if (router) {
        void router.navigate({ href: safeTarget, replace: true });
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else if (err instanceof Error) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage("Unable to sign in. Please verify your credentials.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDevPrefill = () => {
    setEmail(DEV_OWNER_EMAIL);
    setPassword(DEV_OWNER_PASSWORD);
    setErrorMessage(null);
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4 py-12 text-foreground">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-8 shadow-xs">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <KeyRound className="h-4 w-4" />
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {PERCA_PRODUCT_NAME}
            </p>
            <h1 className="text-lg font-semibold tracking-tight text-foreground">
              Sign in to your workspace
            </h1>
          </div>
        </div>

        <p className="mt-3 text-sm text-muted-foreground">
          Invite-only access. Sign in with your Better Auth email and password.
        </p>

        {unconfirmedSignOut ? (
          <div
            role="alert"
            data-testid="unconfirmed-signout-banner"
            className="mt-5 space-y-2.5 rounded-lg border border-badge-warning/40 bg-badge-warning/10 px-3.5 py-3 text-sm text-foreground"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-badge-warning" />
              <div>
                <p className="font-medium">
                  Previous sign-out was not confirmed by the server
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Local data was cleared, but the session cookie may still be
                  valid on reload.
                  {signOutError ? ` (${signOutError})` : ""}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={isSigningOut}
              onClick={() => void retrySignOut()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-60"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Retry sign out
            </button>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="mt-5 flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMessage}</span>
          </div>
        ) : null}

        <form onSubmit={handleSubmit} className="mt-6 space-y-4" noValidate>
          <div className="space-y-1.5">
            <label
              htmlFor="login-email"
              className="block text-xs font-medium text-foreground"
            >
              Email
            </label>
            <input
              id="login-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="login-password"
              className="block text-xs font-medium text-foreground"
            >
              Password
            </label>
            <input
              id="login-password"
              name="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter your password"
              className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
            />
          </div>

          <button
            type="submit"
            disabled={submitting || isSigningOut || isLoading}
            className={cn(
              "inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60",
            )}
          >
            {submitting || isLoading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                {isLoading ? "Checking session..." : "Signing in..."}
              </>
            ) : (
              <>
                <LogIn className="h-4 w-4" />
                Sign in
              </>
            )}
          </button>
        </form>

        {showDevPrefill ? (
          <div className="mt-5 border-t border-border pt-4">
            <button
              type="button"
              onClick={handleDevPrefill}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-border bg-secondary px-3 py-2 text-xs font-medium text-secondary-foreground hover:bg-muted"
            >
              <Sparkles className="h-3.5 w-3.5" />
              Prefill local dev owner credentials
            </button>
            <p className="mt-1.5 text-center text-[11px] text-muted-foreground">
              Localhost dev helper only — still authenticates via Better Auth.
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
