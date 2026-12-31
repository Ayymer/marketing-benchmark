import { PERCA_PRODUCT_NAME } from "@perca/core/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
  AlertCircle,
  CheckCircle2,
  Loader2,
  LogIn,
  UserPlus,
} from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { useAuth } from "../auth/auth-context";
import { ApiError, apiFetchJson } from "../lib/api-client";
import { cn } from "../lib/cn";

export interface AcceptInviteResponse {
  user: {
    id: string;
    name: string;
    email: string;
  };
  membership: {
    id: string;
    workspaceId: string;
    userId: string;
    role: "owner" | "editor" | "viewer";
    status: "active";
  };
  invite: {
    id: string;
    workspaceId: string;
    acceptedAt: string;
  };
}

function extractTokenFromPath(pathname: string | undefined): string {
  const source =
    pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const match = /^\/invite\/([^/?#]+)/.exec(source);
  if (!match?.[1]) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export interface InvitePageProps {
  /** Invitation token (defaults to `/invite/$token` route param or browser pathname). */
  token?: string;
  /** Optional callback invoked when invite acceptance + sign-in completes. */
  onSuccess?: (targetPath: string) => void;
  /** Optional callback invoked when navigating to `/login`. */
  onNavigateLogin?: (loginUrl: string) => void;
  /** Optional fetch override (for tests). */
  fetch?: typeof globalThis.fetch;
}

export function InvitePage({
  token: explicitToken,
  onSuccess,
  onNavigateLogin,
  fetch: customFetch,
}: InvitePageProps = {}) {
  const { user, verifiedAccount, isAuthenticated, signIn, switchWorkspace } =
    useAuth();
  const queryClient = useQueryClient();
  const router = useRouter({ warn: false });

  // P0.9: Support both active-workspace signed-in users AND verified Better Auth
  // accounts with zero active memberships (`403 NO_ACTIVE_WORKSPACE`) so existing
  // users can accept invitations cleanly and then bootstrap the newly joined workspace.
  const signedInAccount = user ?? verifiedAccount;
  const hasSignedInAccount = Boolean(isAuthenticated || verifiedAccount);

  const resolvedToken = (
    explicitToken ?? extractTokenFromPath(router?.state?.location?.pathname)
  ).trim();

  const [email, setEmail] = useState(signedInAccount?.email ?? "");
  const [name, setName] = useState(signedInAccount?.name ?? "");
  const [password, setPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [existingAccountFallback, setExistingAccountFallback] = useState(false);
  const [acceptedSignInFallback, setAcceptedSignInFallback] = useState(false);

  useEffect(() => {
    if (hasSignedInAccount && signedInAccount) {
      setEmail((prev) => prev || signedInAccount.email);
      setName((prev) => prev || signedInAccount.name);
    }
  }, [hasSignedInAccount, signedInAccount]);

  const inviteReturnPath = resolvedToken
    ? `/invite/${encodeURIComponent(resolvedToken)}`
    : "/";
  const signInWithReturnUrl = `/login?redirect=${encodeURIComponent(inviteReturnPath)}`;

  const navigateTo = (target: string, isLoginLink = false) => {
    if (isLoginLink && onNavigateLogin) {
      onNavigateLogin(target);
      return;
    }
    if (!isLoginLink && onSuccess) {
      onSuccess(target);
      return;
    }
    if (router) {
      void router.navigate({ href: target, replace: true });
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErrorMessage(null);
    setExistingAccountFallback(false);
    setAcceptedSignInFallback(false);

    if (!resolvedToken) {
      setErrorMessage("Invitation token is missing or invalid.");
      return;
    }

    const cleanEmail = email.trim();
    const cleanName = name.trim();

    if (!cleanEmail) {
      setErrorMessage("Enter the email address that received this invitation.");
      return;
    }

    if (!hasSignedInAccount) {
      if (!cleanName) {
        setErrorMessage("Enter your name to create your account.");
        return;
      }
      if (password.length < 8) {
        setErrorMessage("Password must be at least 8 characters long.");
        return;
      }
    }

    setSubmitting(true);

    try {
      const payload = hasSignedInAccount
        ? { token: resolvedToken, email: cleanEmail }
        : {
            token: resolvedToken,
            email: cleanEmail,
            name: cleanName,
            password,
          };

      const accepted = await apiFetchJson<AcceptInviteResponse>(
        "/api/auth/accept-invite",
        {
          method: "POST",
          workspaceId: null,
          json: payload,
          fetch: customFetch,
        },
      );

      if (hasSignedInAccount) {
        // Already-registered user (with 0 or more prior workspaces) joined the
        // invited workspace: clear cache and bootstrap the newly joined workspace.
        await queryClient.cancelQueries();
        queryClient.clear();
        await switchWorkspace(accepted.membership.workspaceId);
        navigateTo("/");
        return;
      }

      // New user: automatically sign in via Better Auth, clear query cache, and redirect to `/`.
      try {
        await signIn(cleanEmail, password);
        await queryClient.cancelQueries();
        queryClient.clear();
        navigateTo("/");
      } catch {
        setAcceptedSignInFallback(true);
      }
    } catch (err) {
      if (
        err instanceof ApiError &&
        err.code === "ACCOUNT_EXISTS_SIGN_IN_REQUIRED"
      ) {
        setExistingAccountFallback(true);
        setErrorMessage(err.message);
      } else if (err instanceof ApiError) {
        setErrorMessage(err.message);
      } else if (err instanceof Error) {
        setErrorMessage(err.message);
      } else {
        setErrorMessage("Failed to accept invitation. Please try again.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4 py-12 text-foreground">
      <div className="w-full max-w-md rounded-xl border border-border bg-card p-8 shadow-xs">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <UserPlus className="h-4 w-4" />
          </div>
          <div>
            <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
              {PERCA_PRODUCT_NAME}
            </p>
            <h1 className="text-lg font-semibold tracking-tight text-foreground">
              Accept workspace invitation
            </h1>
          </div>
        </div>

        <p className="mt-3 text-sm text-muted-foreground">
          {hasSignedInAccount
            ? `Signed in as ${signedInAccount?.email}. Confirm below to join this workspace.`
            : "Create your account credentials to accept this single-use workspace invitation."}
        </p>

        {!resolvedToken ? (
          <div
            role="alert"
            className="mt-5 flex items-start gap-2.5 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              No invitation token was found in this link. Ask your workspace
              owner for a fresh invitation URL.
            </span>
          </div>
        ) : null}

        {acceptedSignInFallback ? (
          <div
            role="status"
            className="mt-5 space-y-3 rounded-lg border border-badge-success/30 bg-badge-success/10 px-4 py-3 text-sm text-foreground"
          >
            <div className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-badge-success" />
              <span>
                Your invitation has been accepted and your account is ready.
                Please sign in with your new credentials to continue.
              </span>
            </div>
            <button
              type="button"
              onClick={() => navigateTo("/login", true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-medium text-primary-foreground hover:opacity-90"
            >
              <LogIn className="h-3.5 w-3.5" />
              Go to Sign In
            </button>
          </div>
        ) : null}

        {errorMessage ? (
          <div
            role="alert"
            className="mt-5 space-y-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          >
            <div className="flex items-start gap-2.5">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
            {existingAccountFallback ? (
              <button
                type="button"
                onClick={() => navigateTo(signInWithReturnUrl, true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
              >
                <LogIn className="h-3.5 w-3.5" />
                Sign in to accept invitation
              </button>
            ) : null}
          </div>
        ) : null}

        {!acceptedSignInFallback ? (
          <form onSubmit={handleSubmit} className="mt-6 space-y-4" noValidate>
            <div className="space-y-1.5">
              <label
                htmlFor="invite-email"
                className="block text-xs font-medium text-foreground"
              >
                Invited email
              </label>
              <input
                id="invite-email"
                name="email"
                type="email"
                autoComplete="email"
                required
                readOnly={hasSignedInAccount}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="teammate@company.com"
                className={cn(
                  "w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none",
                  hasSignedInAccount && "cursor-not-allowed bg-muted/60",
                )}
              />
            </div>

            {!hasSignedInAccount ? (
              <>
                <div className="space-y-1.5">
                  <label
                    htmlFor="invite-name"
                    className="block text-xs font-medium text-foreground"
                  >
                    Full name
                  </label>
                  <input
                    id="invite-name"
                    name="name"
                    type="text"
                    autoComplete="name"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Alex Martin"
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                  />
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="invite-password"
                    className="block text-xs font-medium text-foreground"
                  >
                    Password
                  </label>
                  <input
                    id="invite-password"
                    name="password"
                    type="password"
                    autoComplete="new-password"
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="At least 8 characters"
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
                  />
                </div>
              </>
            ) : null}

            <button
              type="submit"
              disabled={submitting || !resolvedToken}
              className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {submitting ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  Accepting invitation...
                </>
              ) : (
                <>
                  <UserPlus className="h-4 w-4" />
                  {hasSignedInAccount
                    ? "Join workspace"
                    : "Create account & join workspace"}
                </>
              )}
            </button>
          </form>
        ) : null}

        {!hasSignedInAccount ? (
          <div className="mt-5 border-t border-border pt-4 text-center">
            <button
              type="button"
              onClick={() => navigateTo(signInWithReturnUrl, true)}
              className="text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              Already have an account? Sign in
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
