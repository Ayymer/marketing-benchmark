import type {
  CreateWorkspaceInviteResponse,
  IssueAgentApiKeyResponse,
  MediaSettingsWithStats,
  SessionContextResponse,
  VaultStatusResponse,
} from "@perca/core/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_WORKSPACE_STORAGE_KEY,
  AuthProvider,
  buildLoginRedirectUrl,
  RequireAuth,
  sanitizeRedirectTarget,
  useAuth,
} from "../auth";
import {
  getActiveWorkspaceId,
  setActiveWorkspaceId,
  WORKSPACE_ID_HEADER,
} from "../lib/api-client";
import { queryKeys } from "../lib/query-keys";
import { InvitePage } from "../routes/invite-page";
import {
  canShowDevPrefill,
  DEV_OWNER_EMAIL,
  DEV_OWNER_PASSWORD,
  LoginPage,
} from "../routes/login-page";
import { SettingsApiKeysPage } from "../routes/settings-api-keys-page";
import {
  buildClientInviteUrl,
  SettingsInvitesPage,
} from "../routes/settings-invites-page";
import { SettingsLayout } from "../routes/settings-layout";
import { SettingsMediaPage } from "../routes/settings-media-page";
import { SettingsVaultPage } from "../routes/settings-vault-page";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeSession(
  overrides: Partial<SessionContextResponse> = {},
): SessionContextResponse {
  return {
    user: {
      id: "usr_owner",
      email: "owner@perca.local",
      name: "Perca Owner",
    },
    activeWorkspaceId: "ws_alpha",
    role: "owner",
    memberships: [
      { workspaceId: "ws_alpha", workspaceName: "Alpha", role: "owner" },
    ],
    requiresWorkspaceSelection: false,
    ...overrides,
  };
}

function makeMediaResponse(
  workspaceId: string,
  maxCacheMb: number,
  tiktokEnabled: boolean,
): MediaSettingsWithStats {
  return {
    settings: {
      workspaceId,
      channelVideoPolicies: {
        meta: true,
        google_youtube: false,
        tiktok: tiktokEnabled,
        linkedin: false,
      },
      maxCacheMb,
      reservedBytes: 0,
      updatedAt: "2026-05-01T10:00:00.000Z",
    },
    stats: {
      totalAssets: 12,
      cachedAssets: 10,
      failedAssets: 1,
      skippedAssets: 1,
      uniqueFiles: 9,
      totalBytes: 104_857_600,
      reservedBytes: 0,
      totalMb: 100,
      maxCacheMb,
      usagePct: Number(((100 / maxCacheMb) * 100).toFixed(1)),
      byKind: { image: 6, thumbnail: 2, video: 2 },
    },
  };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
}

function serializeAllQueryCaches(queryClient: QueryClient): string {
  const queries = queryClient
    .getQueryCache()
    .getAll()
    .map((q) => ({
      key: q.queryKey,
      data: q.state.data,
      error: q.state.error,
    }));
  const mutations = queryClient
    .getMutationCache()
    .getAll()
    .map((m) => ({
      variables: m.state.variables,
      data: m.state.data,
      error: m.state.error,
    }));
  return JSON.stringify({ queries, mutations });
}

function renderWithProviders(
  ui: ReactNode,
  opts: {
    queryClient?: QueryClient;
    fetch?: typeof globalThis.fetch;
    initialSession?: SessionContextResponse | null;
    skipInitialFetch?: boolean;
  } = {},
) {
  const queryClient = opts.queryClient ?? createTestQueryClient();
  const result = render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider
        fetch={opts.fetch}
        initialSession={opts.initialSession}
        skipInitialFetch={opts.skipInitialFetch}
      >
        {ui}
      </AuthProvider>
    </QueryClientProvider>,
  );
  return { ...result, queryClient };
}

function SessionBootstrapProbe() {
  const auth = useAuth();
  return (
    <div>
      <span data-testid="loading">{String(auth.isLoading)}</span>
      <span data-testid="requires-select">
        {String(auth.requiresWorkspaceSelection)}
      </span>
      <span data-testid="active-ws">{auth.activeWorkspaceId ?? "null"}</span>
      <span data-testid="role">{auth.role ?? "null"}</span>
      <span data-testid="count">{auth.memberships.length}</span>
    </div>
  );
}

function AuthControlsProbe({
  onAuth,
}: {
  onAuth: (auth: ReturnType<typeof useAuth>) => void;
}) {
  const auth = useAuth();
  onAuth(auth);
  return (
    <div>
      <span data-testid="active-ws">{auth.activeWorkspaceId ?? "none"}</span>
      <span data-testid="role">{auth.role ?? "none"}</span>
      <span data-testid="is-auth">{String(auth.isAuthenticated)}</span>
      <span data-testid="signing-out">{String(auth.isSigningOut)}</span>
    </div>
  );
}

describe("M5a-2 — Auth Context, Routing, Login/Invite & Settings Pages", () => {
  afterEach(() => {
    cleanup();
    if (typeof window.sessionStorage?.clear === "function") {
      window.sessionStorage.clear();
    }
    if (typeof window.localStorage?.clear === "function") {
      window.localStorage.clear();
    }
    setActiveWorkspaceId(null);
    vi.restoreAllMocks();
  });

  describe("1. Open-Redirect Protection (sanitizeRedirectTarget)", () => {
    it("allows valid single-leading-slash in-app paths and preserves query/hash", () => {
      expect(sanitizeRedirectTarget("/")).toBe("/");
      expect(sanitizeRedirectTarget("/projects/proj_1/overview")).toBe(
        "/projects/proj_1/overview",
      );
      expect(
        sanitizeRedirectTarget(
          "/projects/proj_1/brands/b1/branding?highlightOffer=o1#top",
        ),
      ).toBe("/projects/proj_1/brands/b1/branding?highlightOffer=o1#top");
      expect(sanitizeRedirectTarget("/settings/vault")).toBe("/settings/vault");
    });

    it("strictly rejects protocol-relative, external, javascript, backslash, and control-char redirects", () => {
      const maliciousTargets = [
        "//evil.com",
        "//evil.com/projects",
        "///evil.com",
        "https://evil.com",
        "http://evil.com/login",
        "javascript:alert(1)",
        "JAVASCRIPT:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "\\/evil.com",
        "/\\evil.com",
        "\\\\evil.com",
        "/%5cevil.com",
        "/projects/1\r\nSet-Cookie:evil=1",
        "/projects/1\u0000",
        "\t/projects/1",
        "evil.com/path",
        "",
        "   ",
        null,
        undefined,
      ];

      for (const candidate of maliciousTargets) {
        expect(sanitizeRedirectTarget(candidate)).toBe("/");
      }

      expect(buildLoginRedirectUrl("//evil.com")).toBe("/login");
      expect(buildLoginRedirectUrl("/projects/proj_1?tab=tarifs")).toBe(
        "/login?redirect=%2Fprojects%2Fproj_1%3Ftab%3Dtarifs",
      );
    });
  });

  describe("2. AuthProvider Bootstrap, Workspace Binding & Cache Isolation (P0.4, P0.5, P0.6, P1-Sec.2)", () => {
    it("bootstraps multi-workspace users, leaves workspace unbound while selection is required, and recovers from stale stored ID", async () => {
      window.sessionStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "ws_revoked");
      const seenWorkspaceHeaders: Array<string | null> = [];

      const mockFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
        const headers = new Headers(init?.headers);
        const wsHeader = headers.get(WORKSPACE_ID_HEADER);
        seenWorkspaceHeaders.push(wsHeader);

        if (wsHeader === "ws_revoked") {
          return jsonResponse(
            {
              error: "Not a member of requested workspace.",
              code: "WORKSPACE_FORBIDDEN",
            },
            403,
          );
        }

        return jsonResponse(
          makeSession({
            activeWorkspaceId: "ws_alpha",
            memberships: [
              {
                workspaceId: "ws_alpha",
                workspaceName: "Alpha",
                role: "owner",
              },
              {
                workspaceId: "ws_beta",
                workspaceName: "Beta",
                role: "viewer",
              },
            ],
            requiresWorkspaceSelection: true,
          }),
          200,
        );
      });

      renderWithProviders(<SessionBootstrapProbe />, {
        fetch: mockFetch,
        skipInitialFetch: false,
      });

      await waitFor(() => {
        expect(screen.getByTestId("loading").textContent).toBe("false");
      });

      expect(seenWorkspaceHeaders).toEqual(["ws_revoked", null]);
      expect(screen.getByTestId("requires-select").textContent).toBe("true");
      // P0.4: No bound workspace or role while workspace selection is required
      expect(screen.getByTestId("active-ws").textContent).toBe("null");
      expect(screen.getByTestId("role").textContent).toBe("null");
      expect(getActiveWorkspaceId()).toBeNull();
      expect(
        window.sessionStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY),
      ).toBeNull();
    });

    it("P0.4: binds UI, role, storage, context apiClient, and global apiClient to the server-selected workspace on refreshSession('ws_beta') even when 'ws_alpha' is stored", async () => {
      window.sessionStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "ws_alpha");
      let lastClientWorkspaceHeader: string | null = null;

      const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.endsWith("/api/session")) {
          const requested = headers.get(WORKSPACE_ID_HEADER);
          if (requested === "ws_beta") {
            return jsonResponse(
              makeSession({
                activeWorkspaceId: "ws_beta",
                role: "viewer",
                memberships: [
                  {
                    workspaceId: "ws_alpha",
                    workspaceName: "Alpha",
                    role: "owner",
                  },
                  {
                    workspaceId: "ws_beta",
                    workspaceName: "Beta",
                    role: "viewer",
                  },
                ],
                requiresWorkspaceSelection: false,
              }),
              200,
            );
          }
          return jsonResponse(makeSession(), 200);
        }
        lastClientWorkspaceHeader = headers.get(WORKSPACE_ID_HEADER);
        return jsonResponse({ projects: [] }, 200);
      });

      let authApi!: ReturnType<typeof useAuth>;
      renderWithProviders(
        <AuthControlsProbe
          onAuth={(api) => {
            authApi = api;
          }}
        />,
        {
          fetch: mockFetch,
          initialSession: makeSession({
            activeWorkspaceId: "ws_alpha",
            role: "owner",
            memberships: [
              {
                workspaceId: "ws_alpha",
                workspaceName: "Alpha",
                role: "owner",
              },
              { workspaceId: "ws_beta", workspaceName: "Beta", role: "viewer" },
            ],
          }),
        },
      );

      await act(async () => {
        await authApi.refreshSession("ws_beta");
      });

      expect(screen.getByTestId("active-ws").textContent).toBe("ws_beta");
      expect(screen.getByTestId("role").textContent).toBe("viewer");
      expect(window.sessionStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)).toBe(
        "ws_beta",
      );
      expect(getActiveWorkspaceId()).toBe("ws_beta");

      // Subsequent write/read through context apiClient MUST target ws_beta (NEVER stored ws_alpha!)
      await authApi.apiClient.api.projects.$get();
      expect(lastClientWorkspaceHeader).toBe("ws_beta");
    });

    it("Round 2 P0.2: superseded refresh with stale workspace A returning WORKSPACE_FORBIDDEN does NOT erase winning workspace B from sessionStorage", async () => {
      window.sessionStorage.setItem(ACTIVE_WORKSPACE_STORAGE_KEY, "ws_stale_a");

      let resolveStaleA!: (res: Response) => void;
      const mockFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
        const headers = new Headers(init?.headers);
        const ws = headers.get(WORKSPACE_ID_HEADER);
        if (ws === "ws_stale_a") {
          return new Promise<Response>((resolve) => {
            resolveStaleA = resolve;
          });
        }
        if (ws === "ws_beta") {
          return jsonResponse(
            makeSession({
              activeWorkspaceId: "ws_beta",
              role: "owner",
              memberships: [
                {
                  workspaceId: "ws_beta",
                  workspaceName: "Beta",
                  role: "owner",
                },
              ],
            }),
            200,
          );
        }
        return jsonResponse(
          makeSession({
            activeWorkspaceId: "ws_beta",
            role: "owner",
            memberships: [
              {
                workspaceId: "ws_beta",
                workspaceName: "Beta",
                role: "owner",
              },
            ],
          }),
          200,
        );
      });

      let authApi!: ReturnType<typeof useAuth>;
      renderWithProviders(
        <AuthControlsProbe
          onAuth={(api) => {
            authApi = api;
          }}
        />,
        { fetch: mockFetch, skipInitialFetch: false },
      );

      await waitFor(() => {
        expect(resolveStaleA).toBeTypeOf("function");
      });

      // Winning refreshSession("ws_beta") finishes first and persists ws_beta
      await act(async () => {
        await authApi.refreshSession("ws_beta");
      });
      expect(window.sessionStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)).toBe(
        "ws_beta",
      );

      // Now the superseded stale-A refresh receives 403 WORKSPACE_FORBIDDEN
      await act(async () => {
        resolveStaleA(
          jsonResponse(
            { error: "Workspace forbidden", code: "WORKSPACE_FORBIDDEN" },
            403,
          ),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // Winning ws_beta MUST still be preserved in sessionStorage and clients!
      expect(window.sessionStorage.getItem(ACTIVE_WORKSPACE_STORAGE_KEY)).toBe(
        "ws_beta",
      );
      expect(getActiveWorkspaceId()).toBe("ws_beta");
      expect(screen.getByTestId("active-ws").textContent).toBe("ws_beta");
    });

    it("Round 2 P0.4: gates LoginPage during bootstrap and settles isLoading=false if direct signIn fails during bootstrap", async () => {
      let resolveBootstrap!: (res: Response) => void;
      const mockFetch: typeof globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url === "/api/session") {
          return new Promise<Response>((resolve) => {
            resolveBootstrap = resolve;
          });
        }
        if (url === "/api/auth/sign-in/email") {
          return jsonResponse(
            { error: "Invalid credentials", code: "INVALID_CREDENTIALS" },
            401,
          );
        }
        return jsonResponse({}, 404);
      });

      let authApi!: ReturnType<typeof useAuth>;
      const onRedirect = vi.fn();
      const queryClient = createTestQueryClient();

      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <AuthProvider fetch={mockFetch} skipInitialFetch={false}>
            <AuthControlsProbe
              onAuth={(api) => {
                authApi = api;
              }}
            />
            <LoginPage />
          </AuthProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(resolveBootstrap).toBeTypeOf("function");
      });

      // Login submit button MUST be disabled while initial bootstrap is loading
      expect(
        screen.getByRole("button", { name: /Checking session/i }),
      ).toBeDisabled();

      // Even if signIn() is called directly during bootstrap and fails with 401,
      // isLoading MUST settle to false so RequireAuth does not stay stuck!
      await act(async () => {
        await expect(
          authApi.signIn("wrong@perca.local", "wrong-pass"),
        ).rejects.toThrow("Invalid credentials");
      });

      rerender(
        <QueryClientProvider client={queryClient}>
          <AuthProvider fetch={mockFetch} skipInitialFetch={false}>
            <RequireAuth currentPath="/projects/1" onRedirect={onRedirect}>
              <div>Protected</div>
            </RequireAuth>
          </AuthProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(onRedirect).toHaveBeenCalledWith(
          "/login?redirect=%2Fprojects%2F1",
        );
      });
      expect(screen.queryByTestId("auth-loading")).not.toBeInTheDocument();
    });

    it("P0.5: cancels and purges cached data when refreshSession swaps user in the same workspace or loses session on 401", async () => {
      const queryClient = createTestQueryClient();
      const cancelSpy = vi.spyOn(queryClient, "cancelQueries");
      const clearSpy = vi.spyOn(queryClient, "clear");

      queryClient.setQueryData(queryKeys.projects.list("ws_alpha"), [
        { id: "proj_from_user_1" },
      ]);

      let serverMode: "user2_same_ws" | "unauth_401" = "user2_same_ws";
      const mockFetch: typeof globalThis.fetch = vi.fn(async () => {
        if (serverMode === "user2_same_ws") {
          return jsonResponse(
            makeSession({
              user: {
                id: "usr_other",
                email: "other@perca.local",
                name: "Other User",
              },
              activeWorkspaceId: "ws_alpha",
              role: "viewer",
            }),
            200,
          );
        }
        return jsonResponse(
          { error: "Session expired", code: "UNAUTHENTICATED" },
          401,
        );
      });

      let authApi!: ReturnType<typeof useAuth>;
      renderWithProviders(
        <AuthControlsProbe
          onAuth={(api) => {
            authApi = api;
          }}
        />,
        {
          queryClient,
          fetch: mockFetch,
          initialSession: makeSession({
            user: {
              id: "usr_owner",
              email: "owner@perca.local",
              name: "Perca Owner",
            },
            activeWorkspaceId: "ws_alpha",
          }),
        },
      );

      // Account swap in another tab (same workspace ws_alpha!) MUST purge cache
      await act(async () => {
        await authApi.refreshSession();
      });
      expect(cancelSpy).toHaveBeenCalled();
      expect(clearSpy).toHaveBeenCalled();
      expect(
        queryClient.getQueryData(queryKeys.projects.list("ws_alpha")),
      ).toBeUndefined();

      // Seed new user's data, then lose session with 401 -> MUST purge cache
      queryClient.setQueryData(queryKeys.projects.list("ws_alpha"), [
        { id: "proj_from_user_2" },
      ]);
      serverMode = "unauth_401";

      await act(async () => {
        await authApi.refreshSession();
      });
      expect(
        queryClient.getQueryData(queryKeys.projects.list("ws_alpha")),
      ).toBeUndefined();
      expect(screen.getByTestId("is-auth").textContent).toBe("false");
    });

    it("P0.6: serializes logout against workspace switches so a pending switch can never resurrect a signed-out session", async () => {
      let resolveSwitch!: (res: Response) => void;
      let resolveSignOut!: (res: Response) => void;

      const mockFetch: typeof globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url === "/api/session") {
          return new Promise<Response>((resolve) => {
            resolveSwitch = resolve;
          });
        }
        if (url === "/api/auth/sign-out") {
          return new Promise<Response>((resolve) => {
            resolveSignOut = resolve;
          });
        }
        return jsonResponse({}, 200);
      });

      let authApi!: ReturnType<typeof useAuth>;
      renderWithProviders(
        <AuthControlsProbe
          onAuth={(api) => {
            authApi = api;
          }}
        />,
        {
          fetch: mockFetch,
          initialSession: makeSession({
            activeWorkspaceId: "ws_alpha",
            memberships: [
              {
                workspaceId: "ws_alpha",
                workspaceName: "Alpha",
                role: "owner",
              },
              { workspaceId: "ws_beta", workspaceName: "Beta", role: "editor" },
            ],
          }),
        },
      );

      // 1. Start a workspace switch that hangs in flight
      let switchError: unknown = null;
      const pendingSwitch = authApi
        .switchWorkspace("ws_beta")
        .catch((err: unknown) => {
          switchError = err;
        });

      await waitFor(() => {
        expect(resolveSwitch).toBeTypeOf("function");
      });

      // 2. Start signOut while switch is still in flight
      let signOutPromise!: ReturnType<typeof authApi.signOut>;
      act(() => {
        signOutPromise = authApi.signOut();
      });

      await waitFor(() => {
        expect(resolveSignOut).toBeTypeOf("function");
        expect(screen.getByTestId("signing-out").textContent).toBe("true");
      });

      // 3. Attempting a NEW switchWorkspace while logout is pending MUST fail closed
      await expect(authApi.switchWorkspace("ws_beta")).rejects.toThrow(
        /sign-out is in progress/i,
      );

      // 4. Complete sign-out FIRST, then resolve the old in-flight switch response
      await act(async () => {
        resolveSignOut(jsonResponse({ success: true }, 200));
        await signOutPromise;
      });

      await act(async () => {
        resolveSwitch(
          jsonResponse(
            makeSession({ activeWorkspaceId: "ws_beta", role: "editor" }),
            200,
          ),
        );
        await pendingSwitch;
      });

      // Signed-out session MUST NOT be resurrected!
      expect(switchError).toBeInstanceOf(Error);
      expect(screen.getByTestId("is-auth").textContent).toBe("false");
      expect(screen.getByTestId("active-ws").textContent).toBe("none");
      expect(getActiveWorkspaceId()).toBeNull();
    });

    it("P1-Sec.2: surfaces unconfirmed logout with retry instead of treating failed sign-out POST as success", async () => {
      let shouldFailSignOut = true;
      const mockFetch: typeof globalThis.fetch = vi.fn(async (input) => {
        if (String(input) === "/api/auth/sign-out") {
          if (shouldFailSignOut) {
            throw new Error("Network offline");
          }
          return jsonResponse({ success: true }, 200);
        }
        return jsonResponse(makeSession(), 200);
      });

      const onNavigate = vi.fn();
      const queryClient = createTestQueryClient();
      queryClient.setQueryData(queryKeys.projects.list("ws_alpha"), [
        { id: "secret_proj" },
      ]);

      renderWithProviders(
        <SettingsLayout activeTab="media" onNavigate={onNavigate}>
          <div>Body</div>
        </SettingsLayout>,
        {
          queryClient,
          fetch: mockFetch,
          initialSession: makeSession(),
        },
      );

      fireEvent.click(screen.getByRole("button", { name: /^Sign out$/i }));

      await waitFor(() => {
        expect(
          screen.getByTestId("unconfirmed-signout-alert"),
        ).toBeInTheDocument();
      });

      // Local cache MUST still be cleared, but we MUST NOT silently navigate to /login
      expect(
        queryClient.getQueryData(queryKeys.projects.list("ws_alpha")),
      ).toBeUndefined();
      expect(onNavigate).not.toHaveBeenCalledWith("/login");

      // Retry sign-out once server is reachable -> confirms & navigates to /login
      shouldFailSignOut = false;
      fireEvent.click(screen.getByRole("button", { name: /Retry sign out/i }));

      await waitFor(() => {
        expect(onNavigate).toHaveBeenCalledWith("/login");
      });
    });
  });

  describe("3. RequireAuth & Existing-Account Zero-Membership Invite Flow (P0.9)", () => {
    it("redirects unauthenticated users with safe redirect target and renders workspace selector gate", async () => {
      const onRedirect = vi.fn();

      renderWithProviders(
        <RequireAuth
          currentPath="/projects/proj_1/overview?runId=r2"
          onRedirect={onRedirect}
        >
          <div>Protected Content</div>
        </RequireAuth>,
        { initialSession: null },
      );

      await waitFor(() => {
        expect(onRedirect).toHaveBeenCalledWith(
          "/login?redirect=%2Fprojects%2Fproj_1%2Foverview%3FrunId%3Dr2",
        );
      });
      expect(screen.queryByText("Protected Content")).not.toBeInTheDocument();
    });

    it("P0.9: allows verified Better Auth user with 403 NO_ACTIVE_WORKSPACE to complete login -> invite acceptance -> workspace bootstrap without opening protected routes early", async () => {
      let membershipCreated = false;
      const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url === "/api/auth/sign-in/email") {
          return jsonResponse(
            {
              user: {
                id: "usr_existing",
                email: "existing@bank.fr",
                name: "Existing User",
              },
            },
            200,
          );
        }
        if (url === "/api/session") {
          if (!membershipCreated) {
            return jsonResponse(
              {
                error: "No active workspace membership found for this account.",
                code: "NO_ACTIVE_WORKSPACE",
              },
              403,
            );
          }
          const headers = new Headers(init?.headers);
          expect(headers.get(WORKSPACE_ID_HEADER)).toBe("ws_joined");
          return jsonResponse(
            makeSession({
              user: {
                id: "usr_existing",
                email: "existing@bank.fr",
                name: "Existing User",
              },
              activeWorkspaceId: "ws_joined",
              role: "editor",
              memberships: [
                {
                  workspaceId: "ws_joined",
                  workspaceName: "Joined Workspace",
                  role: "editor",
                },
              ],
            }),
            200,
          );
        }
        if (url === "/api/auth/accept-invite") {
          membershipCreated = true;
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          expect(body).toEqual({
            token: "prc_inv_zero_member",
            email: "existing@bank.fr",
          });
          return jsonResponse(
            {
              user: {
                id: "usr_existing",
                name: "Existing User",
                email: "existing@bank.fr",
              },
              membership: {
                id: "mem_joined",
                workspaceId: "ws_joined",
                userId: "usr_existing",
                role: "editor",
                status: "active",
              },
              invite: {
                id: "inv_joined",
                workspaceId: "ws_joined",
                acceptedAt: "2026-05-01T10:00:00.000Z",
              },
            },
            201,
          );
        }
        return jsonResponse({ error: "unexpected" }, 500);
      });

      const onLoginSuccess = vi.fn();
      const onInviteSuccess = vi.fn();
      const onProtectedRedirect = vi.fn();
      const queryClient = createTestQueryClient();

      // Step 1: Login with ?redirect=/invite/prc_inv_zero_member while account has 0 workspaces
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <AuthProvider fetch={mockFetch} initialSession={null}>
            <LoginPage
              redirectTo="/invite/prc_inv_zero_member"
              onSuccess={onLoginSuccess}
            />
          </AuthProvider>
        </QueryClientProvider>,
      );

      fireEvent.change(screen.getByLabelText("Email"), {
        target: { value: "existing@bank.fr" },
      });
      fireEvent.change(screen.getByLabelText("Password"), {
        target: { value: "ValidPassword123!" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Sign in$/i }));

      await waitFor(() => {
        expect(onLoginSuccess).toHaveBeenCalledWith(
          "/invite/prc_inv_zero_member",
        );
      });

      // Step 2: Protected routes MUST still remain closed before invite is accepted!
      rerender(
        <QueryClientProvider client={queryClient}>
          <AuthProvider fetch={mockFetch} initialSession={null}>
            <RequireAuth
              currentPath="/projects/proj_1"
              onRedirect={onProtectedRedirect}
            >
              <div>Secret Workspace Route</div>
            </RequireAuth>
            <InvitePage
              token="prc_inv_zero_member"
              onSuccess={onInviteSuccess}
              fetch={mockFetch}
            />
          </AuthProvider>
        </QueryClientProvider>,
      );

      expect(
        screen.queryByText("Secret Workspace Route"),
      ).not.toBeInTheDocument();
      expect(screen.getByLabelText("Invited email")).toHaveValue(
        "existing@bank.fr",
      );

      // Step 3: Accept invite while authenticated -> bootstraps newly joined workspace -> opens protected routes
      fireEvent.click(screen.getByRole("button", { name: /Join workspace/i }));

      await waitFor(() => {
        expect(onInviteSuccess).toHaveBeenCalledWith("/");
        expect(screen.getByText("Secret Workspace Route")).toBeInTheDocument();
      });
    });
  });

  describe("4. LoginPage Dev-Prefill Gating & InvitePage New-User Flow", () => {
    it("strictly gates dev prefill helper to DEV + localhost/127.0.0.1 and never bypasses auth", async () => {
      expect(canShowDevPrefill(true, "localhost")).toBe(true);
      expect(canShowDevPrefill(true, "127.0.0.1")).toBe(true);
      expect(canShowDevPrefill(false, "localhost")).toBe(false);
      expect(canShowDevPrefill(true, "perca.example.ch")).toBe(false);

      const requests: string[] = [];
      const mockFetch: typeof globalThis.fetch = vi.fn(async (input) => {
        requests.push(String(input));
        if (String(input) === "/api/auth/sign-in/email") {
          return jsonResponse({ user: { id: "usr_owner" } }, 200);
        }
        return jsonResponse(makeSession(), 200);
      });

      const onSuccess = vi.fn();
      renderWithProviders(
        <LoginPage
          redirectTo="//evil.com/steal"
          onSuccess={onSuccess}
          isDevOverride={true}
          hostnameOverride="localhost"
        />,
        { fetch: mockFetch, initialSession: null },
      );

      fireEvent.click(
        screen.getByRole("button", {
          name: /Prefill local dev owner credentials/i,
        }),
      );
      expect(screen.getByLabelText("Email")).toHaveValue(DEV_OWNER_EMAIL);
      expect(screen.getByLabelText("Password")).toHaveValue(DEV_OWNER_PASSWORD);
      expect(requests).toHaveLength(0);

      fireEvent.click(screen.getByRole("button", { name: /^Sign in$/i }));
      await waitFor(() => {
        expect(onSuccess).toHaveBeenCalledWith("/");
      });
    });

    it("accepts new-user invite, auto-signs in, clears cache, and redirects to /", async () => {
      const queryClient = createTestQueryClient();
      const clearSpy = vi.spyOn(queryClient, "clear");

      const mockFetch: typeof globalThis.fetch = vi.fn(async (input) => {
        const url = String(input);
        if (url === "/api/auth/accept-invite") {
          return jsonResponse(
            {
              user: { id: "usr_new", name: "Alice", email: "alice@bank.fr" },
              membership: {
                id: "mem_1",
                workspaceId: "ws_alpha",
                userId: "usr_new",
                role: "editor",
                status: "active",
              },
              invite: {
                id: "inv_1",
                workspaceId: "ws_alpha",
                acceptedAt: "2026-05-01T10:00:00.000Z",
              },
            },
            201,
          );
        }
        if (url === "/api/auth/sign-in/email") {
          return jsonResponse({ user: { id: "usr_new" } }, 200);
        }
        return jsonResponse(makeSession({ role: "editor" }), 200);
      });

      const onSuccess = vi.fn();
      renderWithProviders(
        <InvitePage
          token="prc_inv_new123"
          onSuccess={onSuccess}
          fetch={mockFetch}
        />,
        { queryClient, fetch: mockFetch, initialSession: null },
      );

      fireEvent.change(screen.getByLabelText("Invited email"), {
        target: { value: "alice@bank.fr" },
      });
      fireEvent.change(screen.getByLabelText("Full name"), {
        target: { value: "Alice" },
      });
      fireEvent.change(screen.getByLabelText("Password"), {
        target: { value: "StrongPass123!" },
      });
      fireEvent.click(
        screen.getByRole("button", {
          name: /Create account & join workspace/i,
        }),
      );

      await waitFor(() => {
        expect(onSuccess).toHaveBeenCalledWith("/");
      });
      expect(clearSpy).toHaveBeenCalled();
    });
  });

  describe("5. Settings Pages — Cross-Workspace Mutation Isolation, Vault Serialization, Split-Port Invites, Zero Secret Persistence & Clipboard Fallback (P0.3, P0.7, P0.8, P1-Sec.1, P1-Sec.3)", () => {
    it("P0.3: discards in-flight Media PATCH, PAT POST, and Invite POST completions after switching workspaces or signing out", async () => {
      const queryClient = createTestQueryClient();
      let resolveMediaPatchA!: (res: Response) => void;
      let resolvePatPostA!: (res: Response) => void;
      let resolveInvitePostA!: (res: Response) => void;

      const leakedPatToken = "prc_pat_from_workspace_alpha_secret";
      const leakedInviteToken = "prc_inv_from_workspace_alpha_secret";

      const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const headers = new Headers(init?.headers);
        const ws = headers.get(WORKSPACE_ID_HEADER);

        if (url === "/api/session") {
          return jsonResponse(
            makeSession({
              activeWorkspaceId: ws ?? "ws_beta",
              role: "owner",
              memberships: [
                {
                  workspaceId: "ws_alpha",
                  workspaceName: "Alpha",
                  role: "owner",
                },
                {
                  workspaceId: "ws_beta",
                  workspaceName: "Beta",
                  role: "owner",
                },
              ],
            }),
            200,
          );
        }
        if (url === "/api/auth/sign-out") {
          return jsonResponse({ success: true }, 200);
        }
        if (url === "/api/settings/media" && method === "GET") {
          return jsonResponse(
            makeMediaResponse(
              ws ?? "ws_alpha",
              ws === "ws_beta" ? 1024 : 2048,
              false,
            ),
            200,
          );
        }
        if (url === "/api/settings/media" && method === "PATCH") {
          return new Promise<Response>((resolve) => {
            resolveMediaPatchA = resolve;
          });
        }
        if (url === "/api/settings/api-keys" && method === "GET") {
          return jsonResponse({ apiKeys: [] }, 200);
        }
        if (url === "/api/settings/api-keys" && method === "POST") {
          return new Promise<Response>((resolve) => {
            resolvePatPostA = resolve;
          });
        }
        if (url === "/api/settings/invites" && method === "GET") {
          return jsonResponse({ invites: [] }, 200);
        }
        if (url === "/api/settings/invites" && method === "POST") {
          return new Promise<Response>((resolve) => {
            resolveInvitePostA = resolve;
          });
        }
        return jsonResponse({}, 200);
      });

      let authApi!: ReturnType<typeof useAuth>;
      renderWithProviders(
        <>
          <AuthControlsProbe
            onAuth={(api) => {
              authApi = api;
            }}
          />
          <SettingsMediaPage fetch={mockFetch} />
          <SettingsApiKeysPage fetch={mockFetch} />
          <SettingsInvitesPage fetch={mockFetch} />
        </>,
        {
          queryClient,
          fetch: mockFetch,
          initialSession: makeSession({
            activeWorkspaceId: "ws_alpha",
            role: "owner",
            memberships: [
              {
                workspaceId: "ws_alpha",
                workspaceName: "Alpha",
                role: "owner",
              },
              { workspaceId: "ws_beta", workspaceName: "Beta", role: "owner" },
            ],
          }),
        },
      );

      await waitFor(() => {
        expect(screen.getByLabelText(/Maximum cache quota/i)).toHaveValue(2048);
      });

      // Start all 3 mutations in workspace A
      fireEvent.change(screen.getByLabelText(/Maximum cache quota/i), {
        target: { value: "9999" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: /Save media settings/i }),
      );

      fireEvent.change(screen.getByLabelText(/Token name/i), {
        target: { value: "Alpha PAT" },
      });
      fireEvent.click(screen.getByLabelText(/agent:draft/i));
      fireEvent.click(screen.getByLabelText(/agent:write_unlocked_tarif/i));
      fireEvent.change(screen.getByLabelText(/Expires in \(days\)/i), {
        target: { value: "14" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Create API key/i }));

      fireEvent.change(screen.getByLabelText(/Email address/i), {
        target: { value: "alpha@bank.fr" },
      });
      fireEvent.change(screen.getByLabelText(/^Role$/i), {
        target: { value: "viewer" },
      });
      fireEvent.change(screen.getByLabelText(/TTL \(hours/i), {
        target: { value: "12" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: /Create invitation/i }),
      );

      await waitFor(() => {
        expect(resolveMediaPatchA).toBeTypeOf("function");
        expect(resolvePatPostA).toBeTypeOf("function");
        expect(resolveInvitePostA).toBeTypeOf("function");
      });

      // Switch to workspace B BEFORE workspace A's mutations resolve
      await act(async () => {
        await authApi.switchWorkspace("ws_beta");
      });

      await waitFor(() => {
        expect(screen.getByLabelText(/Maximum cache quota/i)).toHaveValue(1024);
      });

      // Resolve all 3 stale mutations from workspace A now that user is in workspace B
      await act(async () => {
        resolveMediaPatchA(
          jsonResponse(makeMediaResponse("ws_alpha", 9999, true), 200),
        );
        resolvePatPostA(
          jsonResponse(
            {
              apiKey: {
                id: "pat_a",
                workspaceId: "ws_alpha",
                userId: "usr_owner",
                name: "Alpha PAT",
                keyPrefix: "prc_pat_from_wor",
                scopes: ["agent:read"],
                expiresAt: null,
                revokedAt: null,
                lastUsedAt: null,
                createdAt: "2026-05-01T10:00:00.000Z",
              },
              token: leakedPatToken,
            },
            201,
          ),
        );
        resolveInvitePostA(
          jsonResponse(
            {
              invite: {
                id: "inv_a",
                workspaceId: "ws_alpha",
                email: "alpha@bank.fr",
                role: "editor",
                invitedByUserId: "usr_owner",
                expiresAt: "2026-05-03T10:00:00.000Z",
                acceptedAt: null,
                revokedAt: null,
                createdAt: "2026-05-01T10:00:00.000Z",
                status: "pending",
              },
              token: leakedInviteToken,
              inviteUrl: `http://127.0.0.1:3001/invite/${leakedInviteToken}`,
            },
            201,
          ),
        );
      });

      // Workspace B MUST remain completely unpolluted AND Round 2 P1-Sec.2:
      // draft form fields in API Keys and Invites MUST reset to safe defaults!
      expect(screen.getByLabelText(/Maximum cache quota/i)).toHaveValue(1024);
      expect(screen.getByLabelText(/Token name/i)).toHaveValue("");
      expect(screen.getByLabelText(/Expires in \(days\)/i)).toHaveValue(90);
      expect(screen.getByLabelText(/agent:read/i)).toBeChecked();
      expect(screen.getByLabelText(/agent:draft/i)).not.toBeChecked();
      expect(
        screen.getByLabelText(/agent:write_unlocked_tarif/i),
      ).not.toBeChecked();
      expect(screen.getByLabelText(/Email address/i)).toHaveValue("");
      expect(screen.getByLabelText(/^Role$/i)).toHaveValue("editor");
      expect(screen.getByLabelText(/TTL \(hours/i)).toHaveValue(72);
      expect(
        queryClient.getQueryData<MediaSettingsWithStats>(
          queryKeys.settings.media("ws_beta"),
        )?.settings.maxCacheMb,
      ).toBe(1024);
      expect(
        queryClient.getQueryData(queryKeys.settings.media("ws_alpha")),
      ).toBeUndefined();
      expect(
        screen.queryByTestId("one-time-pat-banner"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("created-invite-banner"),
      ).not.toBeInTheDocument();

      // Also verify logout discards an in-flight media PATCH and does NOT recreate cleared cache key
      fireEvent.change(screen.getByLabelText(/Maximum cache quota/i), {
        target: { value: "5555" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: /Save media settings/i }),
      );
      await act(async () => {
        await authApi.signOut();
      });
      await act(async () => {
        resolveMediaPatchA(
          jsonResponse(makeMediaResponse("ws_beta", 5555, true), 200),
        );
      });
      expect(
        queryClient.getQueryData(queryKeys.settings.media("ws_beta")),
      ).toBeUndefined();
    });

    it("P0.7 + P1-Sec.1: serializes Vault PUT and DELETE (disabling both while either is pending) and keeps plaintext out of both QueryCache and MutationCache", async () => {
      const plaintextSecret = "treg_live_super_secret_9876";
      let resolveDelete!: (res: Response) => void;
      const methodsSeen: string[] = [];

      const ownerFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
        const method = init?.method ?? "GET";
        methodsSeen.push(method);
        if (method === "GET") {
          const payload: VaultStatusResponse = {
            workspaceId: "ws_alpha",
            vaultReady: true,
            keySource: "PERCA_VAULT_KEY",
            keyError: null,
            keyErrorCode: null,
            setupInstructions: "Set PERCA_VAULT_KEY",
            secrets: [
              {
                id: "sec_1",
                workspaceId: "ws_alpha",
                secretKey: "treg_api_token",
                provider: "treg",
                keyVersion: 1,
                configured: true,
                hintLast4: "9876",
                fingerprintPrefix: "abcdef123456",
                lastVerifiedAt: null,
                updatedAt: "2026-05-01T10:00:00.000Z",
              },
            ],
          };
          return jsonResponse(payload, 200);
        }
        if (method === "DELETE") {
          return new Promise<Response>((resolve) => {
            resolveDelete = resolve;
          });
        }
        if (method === "PUT") {
          return jsonResponse(
            {
              error: "Simulated save error",
              code: "VAULT_ERROR",
            },
            500,
          );
        }
        return jsonResponse({}, 200);
      });

      const { queryClient } = renderWithProviders(
        <SettingsVaultPage fetch={ownerFetch} />,
        { initialSession: makeSession({ role: "owner" }) },
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("vault-configured-badge"),
        ).toBeInTheDocument();
      });

      // Enter replacement token, then trigger slow DELETE
      const tokenInput = screen.getByLabelText(/Replace Treg API token/i);
      fireEvent.change(tokenInput, { target: { value: plaintextSecret } });
      fireEvent.click(screen.getByRole("button", { name: /Remove secret/i }));

      await waitFor(() => {
        expect(resolveDelete).toBeTypeOf("function");
      });

      // P0.7: BOTH Save/Update button, token input, AND Remove button MUST be disabled while DELETE is in flight
      expect(
        screen.getByRole("button", { name: /Update secret/i }),
      ).toBeDisabled();
      expect(
        screen.getByRole("button", { name: /Remove secret/i }),
      ).toBeDisabled();
      expect(tokenInput).toBeDisabled();

      // Even submitting form directly cannot fire an overlapping PUT while DELETE is in flight
      fireEvent.submit(tokenInput.closest("form") as HTMLFormElement);
      expect(methodsSeen.filter((m) => m === "PUT")).toHaveLength(0);

      await act(async () => {
        resolveDelete(
          jsonResponse({ deleted: true, secretKey: "treg_api_token" }, 200),
        );
      });

      await waitFor(() => {
        expect(
          screen.getByRole("button", { name: /Update secret/i }),
        ).not.toBeDisabled();
      });

      // Trigger a failing PUT and verify plaintext secret NEVER enters QueryCache OR MutationCache (P1-Sec.1)
      fireEvent.change(screen.getByLabelText(/Replace Treg API token/i), {
        target: { value: plaintextSecret },
      });
      fireEvent.click(screen.getByRole("button", { name: /Update secret/i }));
      await waitFor(() => {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Simulated save error",
        );
      });

      expect(serializeAllQueryCaches(queryClient)).not.toContain(
        plaintextSecret,
      );
    });

    it("P0.8 + P1-Sec.1 + P1-Sec.3: builds invite URL against SPA origin (not API port 3001), enforces truthful clipboard copy fallback, and keeps PAT/invite secrets out of both QueryCache and MutationCache", async () => {
      // P0.8: Default split-port helper check (API on :3001, SPA on :5173)
      expect(
        buildClientInviteUrl("prc_inv_split", {
          windowOrigin: "http://localhost:5173",
          publicAppOrigin: null,
        }).fullUrl,
      ).toBe("http://localhost:5173/invite/prc_inv_split");
      expect(
        buildClientInviteUrl("prc_inv_split", {
          windowOrigin: "http://localhost:5173",
          publicAppOrigin: "https://app.perca.example.ch/",
        }).fullUrl,
      ).toBe("https://app.perca.example.ch/invite/prc_inv_split");

      const issuedPat = "prc_pat_ephemeral_only_secret_777";
      const issuedInviteToken = "prc_inv_ephemeral_only_secret_888";

      const ownerFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/settings/api-keys" && method === "GET") {
          return jsonResponse({ apiKeys: [] }, 200);
        }
        if (url === "/api/settings/api-keys" && method === "POST") {
          const res: IssueAgentApiKeyResponse = {
            apiKey: {
              id: "pat_1",
              workspaceId: "ws_alpha",
              userId: "usr_owner",
              name: "Perche Agent",
              keyPrefix: "prc_pat_ephemera",
              scopes: ["agent:read"],
              expiresAt: null,
              revokedAt: null,
              lastUsedAt: null,
              createdAt: "2026-05-01T10:00:00.000Z",
            },
            token: issuedPat,
          };
          return jsonResponse(res, 201);
        }
        if (url === "/api/settings/invites" && method === "GET") {
          return jsonResponse({ invites: [] }, 200);
        }
        if (url === "/api/settings/invites" && method === "POST") {
          // API returns its own split-port 127.0.0.1:3001 URL by default
          const res: CreateWorkspaceInviteResponse = {
            invite: {
              id: "inv_1",
              workspaceId: "ws_alpha",
              email: "split@bank.fr",
              role: "viewer",
              invitedByUserId: "usr_owner",
              expiresAt: "2026-05-03T10:00:00.000Z",
              acceptedAt: null,
              revokedAt: null,
              createdAt: "2026-05-01T10:00:00.000Z",
              status: "pending",
            },
            token: issuedInviteToken,
            inviteUrl: `http://127.0.0.1:3001/invite/${issuedInviteToken}`,
          };
          return jsonResponse(res, 201);
        }
        return jsonResponse({}, 200);
      });

      // Remove navigator.clipboard to test P1-Sec.3 unavailable clipboard fallback
      const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
        navigator,
        "clipboard",
      );
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });

      try {
        const { queryClient } = renderWithProviders(
          <>
            <SettingsApiKeysPage fetch={ownerFetch} />
            <SettingsInvitesPage fetch={ownerFetch} />
          </>,
          { initialSession: makeSession({ role: "owner" }) },
        );

        await waitFor(() => {
          expect(screen.getByText(/No API keys issued/i)).toBeInTheDocument();
        });

        fireEvent.change(screen.getByLabelText(/Token name/i), {
          target: { value: "Perche Agent" },
        });
        fireEvent.click(
          screen.getByRole("button", { name: /Create API key/i }),
        );

        fireEvent.change(screen.getByLabelText(/Email address/i), {
          target: { value: "split@bank.fr" },
        });
        fireEvent.click(
          screen.getByRole("button", { name: /Create invitation/i }),
        );

        await waitFor(() => {
          expect(screen.getByTestId("one-time-pat-value")).toHaveTextContent(
            issuedPat,
          );
          expect(screen.getByTestId("created-invite-link")).toHaveTextContent(
            `${window.location.origin}/invite/${issuedInviteToken}`,
          );
        });

        // P0.8: Must NOT show API's split-port 127.0.0.1:3001 URL
        expect(
          screen.getByTestId("created-invite-link").textContent,
        ).not.toContain("127.0.0.1:3001");

        // P1-Sec.3: Clicking Copy without clipboard MUST NOT claim "Copied" and MUST show manual fallback
        fireEvent.click(screen.getByRole("button", { name: /Copy token/i }));
        fireEvent.click(
          screen.getByRole("button", { name: /Copy invite link/i }),
        );

        await waitFor(() => {
          expect(
            screen.getByTestId("pat-manual-copy-fallback"),
          ).toBeInTheDocument();
          expect(
            screen.getByTestId("invite-manual-copy-fallback"),
          ).toBeInTheDocument();
        });
        expect(screen.queryByText(/^Copied$/)).not.toBeInTheDocument();

        // Now provide a working clipboard and verify "Copied" only appears after writeText succeeds
        const writeText = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText },
        });

        fireEvent.click(screen.getByRole("button", { name: /Copy token/i }));
        await waitFor(() => {
          expect(writeText).toHaveBeenCalledWith(issuedPat);
          expect(screen.getByText(/^Copied$/)).toBeInTheDocument();
        });

        // Dismiss both banners
        fireEvent.click(
          screen.getByRole("button", { name: /Dismiss one-time token/i }),
        );
        fireEvent.click(
          screen.getByRole("button", { name: /Dismiss invitation link/i }),
        );

        // P1-Sec.1: Neither QueryCache nor MutationCache nor storage contains raw PAT or invite token
        const allCaches = serializeAllQueryCaches(queryClient);
        expect(allCaches).not.toContain(issuedPat);
        expect(allCaches).not.toContain(issuedInviteToken);
      } finally {
        if (originalClipboardDescriptor) {
          Object.defineProperty(
            navigator,
            "clipboard",
            originalClipboardDescriptor,
          );
        } else {
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: undefined,
          });
        }
      }
    });

    it("enforces owner-only gating on Vault, API Keys, Invites and read-only view on Media for viewers", async () => {
      const blockedFetch = vi.fn();
      const mediaFetch: typeof globalThis.fetch = vi.fn(async () =>
        jsonResponse(makeMediaResponse("ws_alpha", 2048, false), 200),
      );

      renderWithProviders(
        <>
          <SettingsVaultPage fetch={blockedFetch} />
          <SettingsApiKeysPage fetch={blockedFetch} />
          <SettingsInvitesPage fetch={blockedFetch} />
          <SettingsMediaPage fetch={mediaFetch} />
        </>,
        { initialSession: makeSession({ role: "viewer" }) },
      );

      expect(screen.getByTestId("vault-owner-only-notice")).toBeInTheDocument();
      expect(
        screen.getByTestId("api-keys-owner-only-notice"),
      ).toBeInTheDocument();
      expect(
        screen.getByTestId("invites-owner-only-notice"),
      ).toBeInTheDocument();
      expect(blockedFetch).not.toHaveBeenCalled();

      await waitFor(() => {
        expect(screen.getByLabelText(/Maximum cache quota/i)).toBeDisabled();
      });
      expect(screen.getByTestId("media-readonly-badge")).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /Save media settings/i }),
      ).not.toBeInTheDocument();
    });

    it("Round 2 P0.3: background media settings GET started before PATCH cannot overwrite saved cache/form policies", async () => {
      const queryClient = createTestQueryClient();
      let getCount = 0;
      let resolveStaleRefetch!: (res: Response) => void;
      let resolvePatch!: (res: Response) => void;

      const ownerFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") {
          getCount += 1;
          if (getCount === 1) {
            return jsonResponse(
              makeMediaResponse("ws_alpha", 2048, false),
              200,
            );
          }
          // Deferred background refetch that resolves with OLD values (2048, tiktok=false)
          return new Promise<Response>((resolve) => {
            resolveStaleRefetch = resolve;
          });
        }
        if (method === "PATCH") {
          return new Promise<Response>((resolve) => {
            resolvePatch = resolve;
          });
        }
        return jsonResponse({}, 200);
      });

      renderWithProviders(<SettingsMediaPage fetch={ownerFetch} />, {
        queryClient,
        initialSession: makeSession({ role: "owner" }),
      });

      await waitFor(() => {
        expect(screen.getByLabelText(/Maximum cache quota/i)).toHaveValue(2048);
      });

      // Start a background refetch of the same workspace's media query
      const bgRefetchPromise = queryClient
        .refetchQueries({
          queryKey: queryKeys.settings.media("ws_alpha"),
          exact: true,
        })
        .catch(() => undefined);

      await waitFor(() => {
        expect(resolveStaleRefetch).toBeTypeOf("function");
      });

      // Owner edits and saves PATCH while background refetch is in flight
      fireEvent.change(screen.getByLabelText(/Maximum cache quota/i), {
        target: { value: "4096" },
      });
      fireEvent.click(screen.getByLabelText(/Cache videos for TikTok/i));
      fireEvent.click(
        screen.getByRole("button", { name: /Save media settings/i }),
      );

      await waitFor(() => {
        expect(resolvePatch).toBeTypeOf("function");
      });

      // Resolve BOTH the stale GET (old 2048/false) and the PATCH (new 4096/true)
      // in the same turn!
      await act(async () => {
        resolveStaleRefetch(
          jsonResponse(makeMediaResponse("ws_alpha", 2048, false), 200),
        );
        resolvePatch(
          jsonResponse(makeMediaResponse("ws_alpha", 4096, true), 200),
        );
        await bgRefetchPromise;
      });

      await waitFor(() => {
        expect(screen.getByRole("status")).toHaveTextContent(
          "Media cache settings updated.",
        );
      });

      // Saved PATCH values (4096, tiktok=true) MUST win in both cache and form!
      expect(screen.getByLabelText(/Maximum cache quota/i)).toHaveValue(4096);
      expect(screen.getByLabelText(/Cache videos for TikTok/i)).toBeChecked();
      expect(
        queryClient.getQueryData<MediaSettingsWithStats>(
          queryKeys.settings.media("ws_alpha"),
        )?.settings.maxCacheMb,
      ).toBe(4096);
    });

    it("Round 4 P0.2: stale unmounted PATCH resolving despite abort does NOT cancel a remounted or swapped-account GET for the same workspace key", async () => {
      const queryClient = createTestQueryClient();
      let getCount = 0;
      let resolveOldPatch!: (res: Response) => void;
      let resolveRemountGet!: (res: Response) => void;

      const customFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") {
          getCount += 1;
          if (getCount === 1) {
            return jsonResponse(
              makeMediaResponse("ws_alpha", 2048, false),
              200,
            );
          }
          return new Promise<Response>((resolve) => {
            resolveRemountGet = resolve;
          });
        }
        if (method === "PATCH") {
          // Deliberately ignore abort signal to test late resolution despite abort!
          return new Promise<Response>((resolve) => {
            resolveOldPatch = resolve;
          });
        }
        return jsonResponse({}, 200);
      });

      // 1. Mount first SettingsMediaPage and start a deferred PATCH
      const firstRender = render(
        <QueryClientProvider client={queryClient}>
          <AuthProvider
            fetch={customFetch}
            initialSession={makeSession({
              user: {
                id: "usr_owner_1",
                email: "owner1@perca.local",
                name: "Owner 1",
              },
              activeWorkspaceId: "ws_alpha",
              role: "owner",
            })}
          >
            <SettingsMediaPage fetch={customFetch} />
          </AuthProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByLabelText(/Maximum cache quota/i)).toHaveValue(2048);
      });

      fireEvent.change(screen.getByLabelText(/Maximum cache quota/i), {
        target: { value: "9999" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: /Save media settings/i }),
      );

      await waitFor(() => {
        expect(resolveOldPatch).toBeTypeOf("function");
      });

      // 2. Unmount first page, clear cache (simulating remount or account swap),
      // and mount a fresh SettingsMediaPage for the SAME workspace key
      firstRender.unmount();
      queryClient.clear();

      render(
        <QueryClientProvider client={queryClient}>
          <AuthProvider
            fetch={customFetch}
            initialSession={makeSession({
              user: {
                id: "usr_owner_2",
                email: "owner2@perca.local",
                name: "Owner 2",
              },
              activeWorkspaceId: "ws_alpha",
              role: "owner",
            })}
          >
            <SettingsMediaPage fetch={customFetch} />
          </AuthProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(resolveRemountGet).toBeTypeOf("function");
      });

      // 3. Resolve the OLD unmounted PATCH while the NEW GET is in flight
      await act(async () => {
        resolveOldPatch(
          jsonResponse(makeMediaResponse("ws_alpha", 9999, true), 200),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // The fresh media query MUST still be actively fetching (NOT cancelled to idle/undefined!)
      expect(
        queryClient.getQueryState(queryKeys.settings.media("ws_alpha"))
          ?.fetchStatus,
      ).toBe("fetching");

      // 4. Resolve the new GET -> page MUST render form cleanly with fresh data (3072)
      await act(async () => {
        resolveRemountGet(
          jsonResponse(makeMediaResponse("ws_alpha", 3072, false), 200),
        );
      });

      await waitFor(() => {
        expect(screen.getByLabelText(/Maximum cache quota/i)).toHaveValue(3072);
      });
      expect(
        queryClient.getQueryData<MediaSettingsWithStats>(
          queryKeys.settings.media("ws_alpha"),
        )?.settings.maxCacheMb,
      ).toBe(3072);
    });

    it("Round 2 P1-Sec.1: deferred clipboard writeText(A) resolving after dismissing A and creating B NEVER marks B as Copied", async () => {
      let patSeq = 0;
      let invSeq = 0;

      const ownerFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/settings/api-keys" && method === "GET") {
          return jsonResponse({ apiKeys: [] }, 200);
        }
        if (url === "/api/settings/api-keys" && method === "POST") {
          patSeq += 1;
          const token = `prc_pat_secret_attempt_${patSeq}`;
          return jsonResponse(
            {
              apiKey: {
                id: `pat_${patSeq}`,
                workspaceId: "ws_alpha",
                userId: "usr_owner",
                name: `PAT ${patSeq}`,
                keyPrefix: `prc_pat_secret_${patSeq}`,
                scopes: ["agent:read"],
                expiresAt: null,
                revokedAt: null,
                lastUsedAt: null,
                createdAt: "2026-05-01T10:00:00.000Z",
              },
              token,
            },
            201,
          );
        }
        if (url === "/api/settings/invites" && method === "GET") {
          return jsonResponse({ invites: [] }, 200);
        }
        if (url === "/api/settings/invites" && method === "POST") {
          invSeq += 1;
          const token = `prc_inv_secret_attempt_${invSeq}`;
          return jsonResponse(
            {
              invite: {
                id: `inv_${invSeq}`,
                workspaceId: "ws_alpha",
                email: `user${invSeq}@bank.fr`,
                role: "editor",
                invitedByUserId: "usr_owner",
                expiresAt: "2026-05-03T10:00:00.000Z",
                acceptedAt: null,
                revokedAt: null,
                createdAt: "2026-05-01T10:00:00.000Z",
                status: "pending",
              },
              token,
              inviteUrl: `http://127.0.0.1:3001/invite/${token}`,
            },
            201,
          );
        }
        return jsonResponse({}, 200);
      });

      const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
        navigator,
        "clipboard",
      );
      const pendingClipboardResolvers: Array<() => void> = [];
      const writeText = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            pendingClipboardResolvers.push(resolve);
          }),
      );
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      try {
        renderWithProviders(
          <>
            <SettingsApiKeysPage fetch={ownerFetch} />
            <SettingsInvitesPage fetch={ownerFetch} />
          </>,
          { initialSession: makeSession({ role: "owner" }) },
        );

        await waitFor(() => {
          expect(screen.getByText(/No API keys issued/i)).toBeInTheDocument();
        });

        // 1. Create PAT A and Invite A
        fireEvent.change(screen.getByLabelText(/Token name/i), {
          target: { value: "PAT 1" },
        });
        fireEvent.click(
          screen.getByRole("button", { name: /Create API key/i }),
        );
        fireEvent.change(screen.getByLabelText(/Email address/i), {
          target: { value: "user1@bank.fr" },
        });
        fireEvent.click(
          screen.getByRole("button", { name: /Create invitation/i }),
        );

        await waitFor(() => {
          expect(screen.getByTestId("one-time-pat-value")).toHaveTextContent(
            "prc_pat_secret_attempt_1",
          );
          expect(screen.getByTestId("created-invite-link")).toHaveTextContent(
            "prc_inv_secret_attempt_1",
          );
        });

        // 2. Start copying PAT A & Invite A (deferred writeText promises stay pending)
        fireEvent.click(screen.getByRole("button", { name: /Copy token/i }));
        fireEvent.click(
          screen.getByRole("button", { name: /Copy invite link/i }),
        );
        expect(pendingClipboardResolvers).toHaveLength(2);

        // 3. Dismiss A and create PAT B & Invite B BEFORE A's clipboard promises resolve
        fireEvent.click(
          screen.getByRole("button", { name: /Dismiss one-time token/i }),
        );
        fireEvent.click(
          screen.getByRole("button", { name: /Dismiss invitation link/i }),
        );

        fireEvent.change(screen.getByLabelText(/Token name/i), {
          target: { value: "PAT 2" },
        });
        fireEvent.click(
          screen.getByRole("button", { name: /Create API key/i }),
        );
        fireEvent.change(screen.getByLabelText(/Email address/i), {
          target: { value: "user2@bank.fr" },
        });
        fireEvent.click(
          screen.getByRole("button", { name: /Create invitation/i }),
        );

        await waitFor(() => {
          expect(screen.getByTestId("one-time-pat-value")).toHaveTextContent(
            "prc_pat_secret_attempt_2",
          );
          expect(screen.getByTestId("created-invite-link")).toHaveTextContent(
            "prc_inv_secret_attempt_2",
          );
        });

        // 4. Now resolve A's stale clipboard promises!
        await act(async () => {
          pendingClipboardResolvers[0]?.();
          pendingClipboardResolvers[1]?.();
          await Promise.resolve();
          await Promise.resolve();
        });

        // Secret B and Invite B MUST NOT be falsely marked "Copied"!
        expect(screen.queryByText(/^Copied$/)).not.toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: /Copy token/i }),
        ).toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: /Copy invite link/i }),
        ).toBeInTheDocument();
      } finally {
        if (originalClipboardDescriptor) {
          Object.defineProperty(
            navigator,
            "clipboard",
            originalClipboardDescriptor,
          );
        } else {
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: undefined,
          });
        }
      }
    });
  });
});
