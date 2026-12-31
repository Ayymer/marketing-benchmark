/// <reference types="vite/client" />
import {
  type CreateWorkspaceInviteResponse,
  formatShortDate,
  INVITE_ROLES,
  type InviteRole,
  type WorkspaceInviteSummary,
} from "@perca/core/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  Check,
  Copy,
  Loader2,
  MailPlus,
  ShieldAlert,
  Trash2,
  X,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useAuth } from "../auth/auth-context";
import { ApiError, apiFetchJson } from "../lib/api-client";
import { cn } from "../lib/cn";
import { queryKeys } from "../lib/query-keys";

const MIN_TTL_HOURS = 1;
const MAX_TTL_HOURS = 72;
const DEFAULT_TTL_HOURS = 72;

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

function normalizeHttpOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Builds the shareable SPA invitation URL against a configured public frontend
 * origin (`VITE_PUBLIC_APP_ORIGIN`) or the current browser SPA origin
 * (`window.location.origin`), NEVER preferring the API server's split-port
 * origin (e.g. `http://127.0.0.1:3001`) which has no `/invite` route (P0.8).
 */
export function buildClientInviteUrl(
  token: string,
  options: {
    publicAppOrigin?: string | null;
    windowOrigin?: string | null;
  } = {},
): { relativePath: string; fullUrl: string } {
  const relativePath = `/invite/${encodeURIComponent(token)}`;
  const configuredOrigin = normalizeHttpOrigin(
    options.publicAppOrigin !== undefined
      ? options.publicAppOrigin
      : (import.meta.env.VITE_PUBLIC_APP_ORIGIN as string | undefined),
  );
  const browserOrigin = normalizeHttpOrigin(
    options.windowOrigin !== undefined
      ? options.windowOrigin
      : typeof window !== "undefined"
        ? window.location.origin
        : null,
  );
  const resolvedOrigin = configuredOrigin ?? browserOrigin;
  return {
    relativePath,
    fullUrl: resolvedOrigin ? `${resolvedOrigin}${relativePath}` : relativePath,
  };
}

export interface SettingsInvitesPageProps {
  /** Optional fetch override (useful for tests). */
  fetch?: typeof globalThis.fetch;
  /** Optional configured public frontend origin override (defaults to `VITE_PUBLIC_APP_ORIGIN` or `window.location.origin`). */
  publicAppOrigin?: string | null;
}

export function SettingsInvitesPage({
  fetch: customFetch,
  publicAppOrigin,
}: SettingsInvitesPageProps = {}) {
  const { user, activeWorkspaceId, role, sessionGeneration } = useAuth();
  const queryClient = useQueryClient();
  const isOwner = role === "owner";

  const [email, setEmail] = useState("");
  const [inviteRole, setInviteRole] = useState<InviteRole>("editor");
  const [expiresInHours, setExpiresInHours] = useState<string>(
    String(DEFAULT_TTL_HOURS),
  );
  const [isCreating, setIsCreating] = useState(false);
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Ephemeral generated invite link banner scoped strictly to (userId, workspaceId, sessionGeneration).
  // NEVER persisted in storage, QueryClient query cache, or QueryClient mutation cache (P0.3, P1-Sec.1).
  const [createdInvite, setCreatedInvite] = useState<{
    inviteBannerId: number;
    ownerKey: string;
    email: string;
    role: string;
    relativePath: string;
    fullUrl: string;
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
  const inviteBannerSeqRef = useRef(0);
  const activeInviteBannerIdRef = useRef<number | null>(null);
  const copyAttemptRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      activeInviteBannerIdRef.current = null;
      copyAttemptRef.current += 1;
      for (const ctrl of activeAbortControllersRef.current) {
        ctrl.abort();
      }
      activeAbortControllersRef.current.clear();
    };
  }, []);

  // P0.3 + P1-Sec.1 + P1-Sec.2: Abort in-flight requests, invalidate pending
  // copy attempts, wipe ephemeral invite link, and reset draft fields to safe
  // defaults whenever user, workspace, or session changes.
  useEffect(() => {
    void user?.id;
    void activeWorkspaceId;
    void sessionGeneration;
    for (const ctrl of activeAbortControllersRef.current) {
      ctrl.abort();
    }
    activeAbortControllersRef.current.clear();
    activeInviteBannerIdRef.current = null;
    copyAttemptRef.current += 1;
    setIsCreating(false);
    setRevokingInviteId(null);
    setEmail("");
    setInviteRole("editor");
    setExpiresInHours(String(DEFAULT_TTL_HOURS));
    setCreatedInvite(null);
    setCopyStatus("idle");
    setErrorMessage(null);
  }, [user?.id, activeWorkspaceId, sessionGeneration]);

  const invitesQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.settings.invites(activeWorkspaceId)
      : ["ws", "__none__", "settings", "invites"],
    enabled: Boolean(isOwner && activeWorkspaceId),
    queryFn: () =>
      apiFetchJson<{ invites: WorkspaceInviteSummary[] }>(
        "/api/settings/invites",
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
        data-testid="invites-owner-only-notice"
      >
        <div className="flex items-start gap-3">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-badge-warning" />
          <div>
            <h2 className="text-base font-semibold text-foreground">
              Owner access required
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Only workspace owners can create or revoke workspace invitations.
            </p>
          </div>
        </div>
      </section>
    );
  }

  // P1-Sec.1 + P0.3 + P0.8: Execute invite creation directly (never via TanStack
  // useMutation, keeping raw invite tokens out of QueryClient.getMutationCache()),
  // bind to originating identity, and build URL against SPA/public frontend origin.
  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (isCreating || !activeWorkspaceId) return;

    const cleanEmail = email.trim();
    if (!cleanEmail?.includes("@")) {
      setErrorMessage("Enter a valid email address.");
      return;
    }

    const ttl = Number(expiresInHours);
    if (!Number.isInteger(ttl) || ttl < MIN_TTL_HOURS || ttl > MAX_TTL_HOURS) {
      setErrorMessage(
        `TTL must be an integer between ${MIN_TTL_HOURS} and ${MAX_TTL_HOURS} hours.`,
      );
      return;
    }

    const originIdentity: RequestIdentity = { ...latestIdentityRef.current };
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    setIsCreating(true);
    setErrorMessage(null);

    try {
      const created = await apiFetchJson<CreateWorkspaceInviteResponse>(
        "/api/settings/invites",
        {
          method: "POST",
          workspaceId: originIdentity.workspaceId,
          json: {
            email: cleanEmail,
            role: inviteRole,
            expiresInHours: ttl,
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

      const { relativePath, fullUrl } = buildClientInviteUrl(created.token, {
        publicAppOrigin,
      });

      const nextBannerId = ++inviteBannerSeqRef.current;
      activeInviteBannerIdRef.current = nextBannerId;
      copyAttemptRef.current += 1;

      setEmail("");
      setInviteRole("editor");
      setExpiresInHours(String(DEFAULT_TTL_HOURS));
      setErrorMessage(null);
      setCopyStatus("idle");
      setCreatedInvite({
        inviteBannerId: nextBannerId,
        ownerKey: buildOwnerKey(originIdentity),
        email: created.invite.email,
        role: created.invite.role,
        relativePath,
        fullUrl,
      });

      if (originIdentity.workspaceId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.settings.invites(originIdentity.workspaceId),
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
          : "Failed to create invitation.",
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

  const handleRevoke = async (inviteId: string) => {
    if (revokingInviteId !== null || !activeWorkspaceId) return;

    const originIdentity: RequestIdentity = { ...latestIdentityRef.current };
    const controller = new AbortController();
    activeAbortControllersRef.current.add(controller);
    setRevokingInviteId(inviteId);
    setErrorMessage(null);

    try {
      await apiFetchJson<{ invite: WorkspaceInviteSummary; revoked: boolean }>(
        `/api/settings/invites/${encodeURIComponent(inviteId)}`,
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
          queryKey: queryKeys.settings.invites(originIdentity.workspaceId),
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
          : "Failed to revoke invitation.",
      );
    } finally {
      activeAbortControllersRef.current.delete(controller);
      if (
        isMountedRef.current &&
        isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        setRevokingInviteId(null);
      }
    }
  };

  // P1-Sec.1 + P1-Sec.3: Bind copy completion strictly to the displayed invite
  // banner ID, copy attempt, and originating identity; require resolved writeText
  // before confirming "Copied" and show manual-copy fallback otherwise.
  const handleCopyLink = async () => {
    if (!visibleInvite) return;
    const targetBannerId = visibleInvite.inviteBannerId;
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
        activeInviteBannerIdRef.current === targetBannerId &&
        copyAttemptRef.current === attemptId
      ) {
        setCopyStatus("fallback");
      }
      return;
    }
    try {
      await navigator.clipboard.writeText(visibleInvite.fullUrl);
      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current) ||
        activeInviteBannerIdRef.current !== targetBannerId ||
        copyAttemptRef.current !== attemptId
      ) {
        return;
      }
      setCopyStatus("copied");
    } catch {
      if (
        !isMountedRef.current ||
        !isSameIdentity(originIdentity, latestIdentityRef.current) ||
        activeInviteBannerIdRef.current !== targetBannerId ||
        copyAttemptRef.current !== attemptId
      ) {
        return;
      }
      setCopyStatus("fallback");
    }
  };

  const visibleInvite =
    createdInvite && createdInvite.ownerKey === currentOwnerKey
      ? createdInvite
      : null;

  const invites = invitesQuery.data?.invites ?? [];

  return (
    <div className="space-y-6">
      {visibleInvite ? (
        <section
          role="status"
          data-testid="created-invite-banner"
          className="rounded-xl border border-badge-success/40 bg-badge-success/10 p-5 shadow-xs"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-foreground">
                Invitation link generated for {visibleInvite.email} (
                {visibleInvite.role})
              </h3>
              <p className="mt-1 text-xs text-muted-foreground">
                Share this single-use link directly with the recipient. It
                cannot be retrieved again once dismissed.
              </p>
            </div>
            <button
              type="button"
              aria-label="Dismiss invitation link"
              onClick={() => {
                activeInviteBannerIdRef.current = null;
                copyAttemptRef.current += 1;
                setCreatedInvite(null);
                setCopyStatus("idle");
              }}
              className="rounded-md p-1 text-muted-foreground hover:bg-card hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <code
              data-testid="created-invite-link"
              className="flex-1 overflow-x-auto rounded-lg border border-border bg-card px-3 py-2 font-mono text-xs text-foreground select-all"
            >
              {visibleInvite.fullUrl}
            </code>
            <button
              type="button"
              onClick={() => void handleCopyLink()}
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
                  Copy invite link
                </>
              )}
            </button>
          </div>

          {copyStatus === "fallback" ? (
            <p
              role="alert"
              data-testid="invite-manual-copy-fallback"
              className="mt-2 text-xs font-medium text-badge-warning"
            >
              Automatic clipboard copy is unavailable or denied. Select and copy
              the link manually above before dismissing.
            </p>
          ) : null}

          <p className="mt-1.5 font-mono text-[11px] text-muted-foreground">
            Path: {visibleInvite.relativePath}
          </p>
        </section>
      ) : null}

      <section className="rounded-xl border border-border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          Invite Team Member
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Generate a single-use invitation link (maximum TTL: {MAX_TTL_HOURS}{" "}
          hours). Public self-registration is disabled.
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
          onSubmit={(e) => void handleSubmit(e)}
          className="mt-5 space-y-4"
          noValidate
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
            <div className="space-y-1.5 sm:col-span-2">
              <label
                htmlFor="invite-create-email"
                className="block text-xs font-medium text-foreground"
              >
                Email address
              </label>
              <input
                id="invite-create-email"
                name="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="analyst@company.com"
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground focus:border-primary focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="invite-create-role"
                className="block text-xs font-medium text-foreground"
              >
                Role
              </label>
              <select
                id="invite-create-role"
                name="role"
                value={inviteRole}
                onChange={(e) => setInviteRole(e.target.value as InviteRole)}
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none"
              >
                {INVITE_ROLES.map((r) => (
                  <option key={r} value={r}>
                    {r.charAt(0).toUpperCase() + r.slice(1)}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="invite-create-ttl"
                className="block text-xs font-medium text-foreground"
              >
                TTL (hours, 1–72)
              </label>
              <input
                id="invite-create-ttl"
                name="expiresInHours"
                type="number"
                min={MIN_TTL_HOURS}
                max={MAX_TTL_HOURS}
                step={1}
                value={expiresInHours}
                onChange={(e) => setExpiresInHours(e.target.value)}
                className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={isCreating}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isCreating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                Creating invite...
              </>
            ) : (
              <>
                <MailPlus className="h-4 w-4" />
                Create invitation
              </>
            )}
          </button>
        </form>
      </section>

      <section className="rounded-xl border border-border bg-card p-6 shadow-xs">
        <div className="flex items-center gap-2">
          <MailPlus className="h-4 w-4 text-muted-foreground" />
          <h2 className="text-base font-semibold text-foreground">
            Workspace Invitations ({invites.length})
          </h2>
        </div>

        {invitesQuery.isLoading ? (
          <div className="mt-4 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading invitations...
          </div>
        ) : invitesQuery.isError ? (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          >
            {invitesQuery.error instanceof Error
              ? invitesQuery.error.message
              : "Failed to load invitations."}
          </div>
        ) : invites.length === 0 ? (
          <p className="mt-4 text-sm text-muted-foreground">
            No workspace invitations have been created yet.
          </p>
        ) : (
          <div className="mt-4 divide-y divide-border rounded-lg border border-border bg-background">
            {invites.map((invite) => {
              const isPending = invite.status === "pending";
              return (
                <div
                  key={invite.id}
                  className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {invite.email}
                      </span>
                      <span className="rounded-full border border-border bg-card px-2 py-0.5 text-[11px] font-medium capitalize text-muted-foreground">
                        {invite.role}
                      </span>
                      <span
                        className={cn(
                          "rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize",
                          invite.status === "pending"
                            ? "border-badge-info/30 bg-badge-info/10 text-badge-info"
                            : invite.status === "accepted"
                              ? "border-badge-success/30 bg-badge-success/10 text-badge-success"
                              : invite.status === "revoked"
                                ? "border-badge-destructive/30 bg-badge-destructive/10 text-badge-destructive"
                                : "border-badge-warning/30 bg-badge-warning/10 text-badge-warning",
                        )}
                      >
                        {invite.status}
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      Created {formatShortDate(invite.createdAt)} · Expires{" "}
                      {formatShortDate(invite.expiresAt)}
                      {invite.acceptedAt
                        ? ` · Accepted ${formatShortDate(invite.acceptedAt)}`
                        : ""}
                    </div>
                  </div>

                  {isPending ? (
                    <button
                      type="button"
                      disabled={revokingInviteId !== null}
                      onClick={() => void handleRevoke(invite.id)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-destructive/30 bg-card px-3 py-1.5 text-xs font-medium text-destructive hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Revoke
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
