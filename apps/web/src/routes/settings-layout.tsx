import { PERCA_PRODUCT_NAME, type WorkspaceRole } from "@perca/core/shared";
import { Outlet, useRouter } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  Building2,
  HardDrive,
  KeyRound,
  Lock,
  LogOut,
  MailPlus,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { useAuth } from "../auth/auth-context";
import { cn } from "../lib/cn";

export type SettingsTabId = "vault" | "media" | "api-keys" | "invites";

export const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTabId;
  path: string;
  label: string;
  description: string;
  ownerOnly: boolean;
}> = [
  {
    id: "vault",
    path: "/settings/vault",
    label: "BYOK Vault",
    description: "Encrypted connector tokens",
    ownerOnly: true,
  },
  {
    id: "media",
    path: "/settings/media",
    label: "Media Cache",
    description: "Quota & channel video policies",
    ownerOnly: false,
  },
  {
    id: "api-keys",
    path: "/settings/api-keys",
    label: "API Keys",
    description: "Personal access tokens for Perche",
    ownerOnly: true,
  },
  {
    id: "invites",
    path: "/settings/invites",
    label: "Invites",
    description: "Workspace membership links",
    ownerOnly: true,
  },
];

function resolveActiveTab(pathname: string): SettingsTabId | null {
  if (pathname.startsWith("/settings/vault")) return "vault";
  if (pathname.startsWith("/settings/media")) return "media";
  if (pathname.startsWith("/settings/api-keys")) return "api-keys";
  if (pathname.startsWith("/settings/invites")) return "invites";
  return null;
}

function getRoleBadgeStyle(role: WorkspaceRole | null): string {
  switch (role) {
    case "owner":
      return "border-badge-info/30 bg-badge-info/10 text-badge-info";
    case "editor":
      return "border-badge-success/30 bg-badge-success/10 text-badge-success";
    case "viewer":
      return "border-badge-secondary/30 bg-badge-secondary/10 text-badge-secondary";
    default:
      return "border-border bg-secondary text-secondary-foreground";
  }
}

function TabIcon({ id }: { id: SettingsTabId }) {
  switch (id) {
    case "vault":
      return <Lock className="h-4 w-4" />;
    case "media":
      return <HardDrive className="h-4 w-4" />;
    case "api-keys":
      return <KeyRound className="h-4 w-4" />;
    case "invites":
      return <MailPlus className="h-4 w-4" />;
  }
}

export interface SettingsLayoutProps {
  /** Optional explicit active tab (auto-detected from router/location when omitted). */
  activeTab?: SettingsTabId;
  /** Optional navigation handler (defaults to TanStack Router navigation). */
  onNavigate?: (path: string) => void;
  /** Optional child content (defaults to `<Outlet />` when mounted as a router layout). */
  children?: ReactNode;
}

export function SettingsLayout({
  activeTab,
  onNavigate,
  children,
}: SettingsLayoutProps = {}) {
  const {
    user,
    activeWorkspaceId,
    role,
    memberships,
    isSigningOut,
    unconfirmedSignOut,
    signOutError,
    signOut,
    retrySignOut,
    switchWorkspace,
  } = useAuth();
  const router = useRouter({ warn: false });
  const [switchingWorkspace, setSwitchingWorkspace] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const currentPathname =
    router?.state?.location?.pathname ??
    (typeof window !== "undefined" ? window.location.pathname : "");
  const resolvedTab = activeTab ?? resolveActiveTab(currentPathname) ?? "vault";

  const navigate = (path: string) => {
    if (onNavigate) {
      onNavigate(path);
      return;
    }
    if (router) {
      void router.navigate({ href: path });
    }
  };

  const handleWorkspaceChange = async (nextWorkspaceId: string) => {
    if (
      !nextWorkspaceId ||
      nextWorkspaceId === activeWorkspaceId ||
      isSigningOut
    ) {
      return;
    }
    setSwitchingWorkspace(true);
    setActionError(null);
    try {
      await switchWorkspace(nextWorkspaceId);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : "Failed to switch workspace.",
      );
    } finally {
      setSwitchingWorkspace(false);
    }
  };

  const handleSignOut = async () => {
    setActionError(null);
    const outcome = await signOut();
    // P1-Sec.2: Only navigate to `/login` once server revocation is confirmed;
    // otherwise surface the unconfirmed sign-out alert with an explicit retry.
    if (outcome.confirmed) {
      navigate("/login");
    }
  };

  const handleRetrySignOut = async () => {
    setActionError(null);
    const outcome = await retrySignOut();
    if (outcome.confirmed) {
      navigate("/login");
    }
  };

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="border-b border-border bg-card">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-6 py-4">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => navigate("/")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Workspace
            </button>
            <div>
              <p className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                {PERCA_PRODUCT_NAME} Settings
              </p>
              <h1 className="text-base font-semibold tracking-tight text-foreground">
                Workspace Administration
              </h1>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {memberships.length > 1 ? (
              <label className="inline-flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-muted-foreground">
                <Building2 className="h-3.5 w-3.5 shrink-0" />
                <span className="sr-only">Active workspace</span>
                <select
                  aria-label="Active workspace"
                  value={activeWorkspaceId ?? ""}
                  disabled={switchingWorkspace || isSigningOut}
                  onChange={(e) => void handleWorkspaceChange(e.target.value)}
                  className="bg-transparent text-xs font-medium text-foreground focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {memberships.map((m) => (
                    <option key={m.workspaceId} value={m.workspaceId}>
                      {m.workspaceName} ({m.role})
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            {role ? (
              <span
                data-testid="settings-role-badge"
                className={cn(
                  "inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium capitalize",
                  getRoleBadgeStyle(role),
                )}
              >
                <ShieldCheck className="h-3 w-3" />
                {role}
              </span>
            ) : null}

            {user ? (
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {user.email}
              </span>
            ) : null}

            <button
              type="button"
              disabled={isSigningOut}
              onClick={() => void handleSignOut()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            >
              <LogOut className="h-3.5 w-3.5" />
              {isSigningOut ? "Signing out..." : "Sign out"}
            </button>
          </div>
        </div>

        <nav
          aria-label="Settings navigation"
          className="mx-auto flex max-w-5xl gap-1 overflow-x-auto px-6"
        >
          {SETTINGS_TABS.map((tab) => {
            const isActive = resolvedTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                aria-current={isActive ? "page" : undefined}
                onClick={() => navigate(tab.path)}
                className={cn(
                  "inline-flex items-center gap-2 border-b-2 px-3.5 py-2.5 text-sm font-medium whitespace-nowrap transition-colors",
                  isActive
                    ? "border-primary text-foreground"
                    : "border-transparent text-muted-foreground hover:border-border hover:text-foreground",
                )}
              >
                <TabIcon id={tab.id} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </nav>
      </header>

      <main className="mx-auto max-w-5xl px-6 py-8">
        {unconfirmedSignOut ? (
          <div
            role="alert"
            data-testid="unconfirmed-signout-alert"
            className="mb-6 flex flex-wrap items-start justify-between gap-3 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <p className="font-medium">
                  Sign-out was not confirmed by the server.
                </p>
                <p className="mt-0.5 text-xs">
                  Local data has been cleared, but the browser session cookie
                  may still be active on reload.
                  {signOutError ? ` (${signOutError})` : ""}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={isSigningOut}
              onClick={() => void handleRetrySignOut()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-60"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Retry sign out
            </button>
          </div>
        ) : null}

        {actionError ? (
          <div
            role="alert"
            className="mb-6 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive"
          >
            {actionError}
          </div>
        ) : null}
        {children !== undefined ? children : <Outlet />}
      </main>
    </div>
  );
}
