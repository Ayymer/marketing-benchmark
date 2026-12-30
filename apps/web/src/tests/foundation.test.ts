import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALLOWLISTED_TREG_ENDPOINTS,
  BRAND_CATEGORY_TABS,
  BRAND_PROFILE_FIELDS,
  capabilityToBrandTab,
  DEV_MODE_STORAGE_KEY,
  FLOW_CATEGORIES,
  filterProductVaultCaptures,
  formatCurrencyEur,
  formatRelativeTime,
  formatShortDate,
  formatUrlForDisplay,
  formatUsd,
  getCapabilityDisplay,
  getStatusDisplay,
  type Layer1RunDetailResponse,
  type ManualCaptureRecord,
  type PaidRunDetailResponse,
  PERCA_PRODUCT_NAME,
  PERCHE_PERSONA_NAME,
  PRODUCT_VAULT_SLOTS,
  type ProjectDetailResponse,
  type RunDetailResponse,
  type SessionContextResponse,
  safeJsonParse,
} from "@perca/core/shared";
import type { InferResponseType } from "hono/client";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  ApiError,
  apiFetchJson,
  createApiClient,
  getActiveWorkspaceId,
  setActiveWorkspaceId,
  WORKSPACE_ID_HEADER,
} from "../lib/api-client";
import { cn } from "../lib/cn";
import { resolveManualChunk } from "../lib/manual-chunks";
import { queryKeys } from "../lib/query-keys";

const FORBIDDEN_NODE_BUILTINS_RE =
  /\b(?:node:(?:fs|crypto|path|net|dns|child_process|stream|url|os|http|https|tls|zlib|worker_threads)|better-sqlite3|pg-boss|drizzle-orm|createDecipheriv|createCipheriv)\b/;

describe("M5a-1 — @perca/web Foundation", () => {
  afterEach(() => {
    setActiveWorkspaceId(null);
    vi.restoreAllMocks();
  });

  describe("1. Workspace-Scoped TanStack Query Keys", () => {
    it("prefixes every workspace-scoped query key with ['ws', workspaceId, ...] and isolates workspaces", () => {
      expect(queryKeys.session).toEqual(["session"]);

      const wsAKeys: ReadonlyArray<readonly unknown[]> = [
        queryKeys.workspaceRoot("ws_a"),
        queryKeys.presets("ws_a"),
        queryKeys.folders("ws_a"),
        queryKeys.projects.all("ws_a"),
        queryKeys.projects.list("ws_a"),
        queryKeys.projects.detail("ws_a", "proj_1", {
          runId: "run_2",
          compareRunId: "run_1",
        }),
        queryKeys.projects.diff("ws_a", "proj_1", {
          before: "run_1",
          after: "run_2",
        }),
        queryKeys.projects.priceChart("ws_a", "proj_1", "brand_1"),
        queryKeys.projects.feed("ws_a", "proj_1", { category: "messaging" }),
        queryKeys.projects.flows("ws_a", "proj_1", {
          flowCategory: "onboarding",
        }),
        queryKeys.projects.campaigns("ws_a", "proj_1", { channel: "meta" }),
        queryKeys.projects.tarifs("ws_a", "proj_1"),
        queryKeys.projects.swipeBoards("ws_a", "proj_1"),
        queryKeys.projects.swipeBoardDetail("ws_a", "proj_1", "board_1"),
        queryKeys.runs.all("ws_a"),
        queryKeys.runs.detail("ws_a", "run_2"),
        queryKeys.brand.all("ws_a", "proj_1", "brand_1"),
        queryKeys.brand.profile("ws_a", "proj_1", "brand_1"),
        queryKeys.brand.brandingEvidence("ws_a", "proj_1", "brand_1"),
        queryKeys.brand.brandingDrafts("ws_a", "proj_1", "brand_1"),
        queryKeys.brand.searchSnippets("ws_a", "proj_1", "brand_1"),
        queryKeys.brand.offers("ws_a", "proj_1", "brand_1"),
        queryKeys.brand.campaigns("ws_a", "proj_1", "brand_1"),
        queryKeys.brand.captures("ws_a", "proj_1", "brand_1", {
          section: "product_ux",
        }),
        queryKeys.brand.externalComms("ws_a", "proj_1", "brand_1"),
        queryKeys.brand.securityIncidents("ws_a", "proj_1", "brand_1"),
        queryKeys.settings.all("ws_a"),
        queryKeys.settings.vault("ws_a"),
        queryKeys.settings.media("ws_a"),
        queryKeys.settings.apiKeys("ws_a"),
        queryKeys.settings.invites("ws_a"),
      ];

      for (const key of wsAKeys) {
        expect(key[0]).toBe("ws");
        expect(key[1]).toBe("ws_a");
      }

      // Identical resource IDs across two workspaces MUST produce distinct keys
      expect(queryKeys.projects.detail("ws_a", "proj_1")).not.toEqual(
        queryKeys.projects.detail("ws_b", "proj_1"),
      );
      expect(queryKeys.runs.detail("ws_a", "run_1")).not.toEqual(
        queryKeys.runs.detail("ws_b", "run_1"),
      );
      expect(queryKeys.brand.offers("ws_a", "proj_1", "brand_1")).not.toEqual(
        queryKeys.brand.offers("ws_b", "proj_1", "brand_1"),
      );
      expect(queryKeys.settings.vault("ws_a")).not.toEqual(
        queryKeys.settings.vault("ws_b"),
      );

      // Default null normalization for optional query options
      expect(queryKeys.projects.detail("ws_a", "proj_1")).toEqual([
        "ws",
        "ws_a",
        "projects",
        "proj_1",
        "detail",
        { runId: null, compareRunId: null },
      ]);
    });
  });

  describe("2. Typed hc<AppType> apiClient & apiFetchJson Invariants", () => {
    it("preserves compile-time hc<AppType> typing and enforces credentials, X-Workspace-Id, and zero Authorization header at runtime", async () => {
      const capturedCalls: Array<{
        url: string;
        init: RequestInit | undefined;
      }> = [];

      const mockFetch: typeof globalThis.fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          capturedCalls.push({ url, init });

          const payload: SessionContextResponse = {
            user: {
              id: "usr_1",
              email: "owner@perca.test",
              name: "Owner",
            },
            activeWorkspaceId: "ws_alpha",
            role: "owner",
            memberships: [
              {
                workspaceId: "ws_alpha",
                workspaceName: "Alpha",
                role: "owner",
              },
            ],
            requiresWorkspaceSelection: false,
          };
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );

      let currentWorkspace: string | null = "ws_alpha";
      const client = createApiClient(() => currentWorkspace, {
        baseUrl: "http://localhost:5173",
        fetch: mockFetch,
      });

      // Compile-time checks proving full @perca/api/app AppType inference
      // and exact DTO assignability for GET /api/projects/:id (P0.2) and
      // both GET /api/runs/:id 200 variants (P0.3)
      expectTypeOf(client.api.health.$get).toBeFunction();
      expectTypeOf(client.api.session.$get).toBeFunction();
      expectTypeOf(client.api.folders.$get).toBeFunction();
      expectTypeOf(client.api.projects.$get).toBeFunction();
      expectTypeOf(client.api.projects[":id"].$get).toBeFunction();
      expectTypeOf(client.api.runs[":id"].$get).toBeFunction();
      expectTypeOf(client.api.settings.vault.$get).toBeFunction();
      expectTypeOf(client.api.settings.media.$get).toBeFunction();
      expectTypeOf(client.api.settings["api-keys"].$get).toBeFunction();
      expectTypeOf(client.api.settings.invites.$get).toBeFunction();

      type ProjectDetail200 = InferResponseType<
        (typeof client.api.projects)[":id"]["$get"],
        200
      >;
      type RunDetail200 = InferResponseType<
        (typeof client.api.runs)[":id"]["$get"],
        200
      >;
      expectTypeOf<ProjectDetail200>().toExtend<ProjectDetailResponse>();
      expectTypeOf<RunDetail200>().toExtend<RunDetailResponse>();
      expectTypeOf<Layer1RunDetailResponse>().toExtend<RunDetailResponse>();
      expectTypeOf<PaidRunDetailResponse>().toExtend<RunDetailResponse>();

      // Call with active workspace and verify Authorization is stripped even if passed
      const res1 = await client.api.session.$get(
        {},
        {
          headers: {
            Authorization: "Bearer prc_pat_should_never_be_sent",
          },
          init: {
            credentials: "omit",
          },
        },
      );
      expect(res1.status).toBe(200);
      const body1 = await res1.json();
      expect(body1.activeWorkspaceId).toBe("ws_alpha");

      expect(capturedCalls).toHaveLength(1);
      const firstInit = capturedCalls[0]?.init;
      expect(firstInit?.credentials).toBe("include");
      const firstHeaders = new Headers(firstInit?.headers);
      expect(firstHeaders.get(WORKSPACE_ID_HEADER)).toBe("ws_alpha");
      expect(firstHeaders.get("authorization")).toBeNull();

      // Call when workspace is null: X-Workspace-Id must be omitted
      currentWorkspace = null;
      await client.api.session.$get();
      expect(capturedCalls).toHaveLength(2);
      const secondInit = capturedCalls[1]?.init;
      expect(secondInit?.credentials).toBe("include");
      const secondHeaders = new Headers(secondInit?.headers);
      expect(secondHeaders.get(WORKSPACE_ID_HEADER)).toBeNull();
      expect(secondHeaders.get("authorization")).toBeNull();
    });

    it("wraps per-call hc fetch overrides (including fetch: undefined) so transport invariants cannot be bypassed (P0.4)", async () => {
      const defaultCalls: Array<{ url: string; init?: RequestInit }> = [];
      const perCallCalls: Array<{ url: string; init?: RequestInit }> = [];

      const okJson = () =>
        new Response(
          JSON.stringify({
            user: { id: "u1", email: "o@p.test", name: "Owner" },
            activeWorkspaceId: "ws_alpha",
            role: "owner",
            memberships: [
              {
                workspaceId: "ws_alpha",
                workspaceName: "Alpha",
                role: "owner",
              },
            ],
            requiresWorkspaceSelection: false,
          } satisfies SessionContextResponse),
          { status: 200, headers: { "content-type": "application/json" } },
        );

      const defaultMockFetch: typeof globalThis.fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          defaultCalls.push({ url: String(input), init });
          return okJson();
        },
      );
      const perCallMockFetch: typeof globalThis.fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          perCallCalls.push({ url: String(input), init });
          return okJson();
        },
      );

      const client = createApiClient(() => "ws_alpha", {
        baseUrl: "http://localhost:5173",
        fetch: defaultMockFetch,
      });

      // 1. Per-call custom fetch MUST still receive wrapped credentials/headers
      const resCustom = await client.api.session.$get(
        {},
        {
          fetch: perCallMockFetch,
          headers: {
            Authorization: "Bearer prc_pat_must_never_leak",
          },
          init: {
            credentials: "omit",
          },
        },
      );
      expect(resCustom.status).toBe(200);
      expect(perCallCalls).toHaveLength(1);
      expect(defaultCalls).toHaveLength(0);
      const perCallInit = perCallCalls[0]?.init;
      expect(perCallInit?.credentials).toBe("include");
      const perCallHeaders = new Headers(perCallInit?.headers);
      expect(perCallHeaders.get(WORKSPACE_ID_HEADER)).toBe("ws_alpha");
      expect(perCallHeaders.get("authorization")).toBeNull();

      // 2. Per-call `{ fetch: undefined }` MUST NOT fall back to raw globalThis.fetch
      const resUndefined = await client.api.session.$get(
        {},
        {
          fetch: undefined,
          headers: {
            Authorization: "Bearer prc_pat_must_never_leak",
          },
          init: {
            credentials: "omit",
          },
        },
      );
      expect(resUndefined.status).toBe(200);
      expect(defaultCalls).toHaveLength(1);
      const fallbackInit = defaultCalls[0]?.init;
      expect(fallbackInit?.credentials).toBe("include");
      const fallbackHeaders = new Headers(fallbackInit?.headers);
      expect(fallbackHeaders.get(WORKSPACE_ID_HEADER)).toBe("ws_alpha");
      expect(fallbackHeaders.get("authorization")).toBeNull();
    });

    it("rejects conflicting raw X-Workspace-Id headers and treats explicit workspaceId (including null) as authoritative (P1-Sec.1)", async () => {
      setActiveWorkspaceId("ws_a");
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const mockFetch: typeof globalThis.fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          calls.push({ url: String(input), init });
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );

      // 1. Explicit workspaceId="ws_a" with stale raw header "ws_b" MUST reject before sending
      await expect(
        apiFetchJson("/api/projects", {
          workspaceId: "ws_a",
          headers: { "X-Workspace-Id": "ws_b" },
          fetch: mockFetch,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ApiError);
        const apiErr = err as ApiError;
        expect(apiErr.status).toBe(400);
        expect(apiErr.code).toBe("CONFLICTING_WORKSPACE_HEADER");
        return true;
      });
      expect(calls).toHaveLength(0);

      // 2. Explicit workspaceId=null (bootstrap) with stale raw header "ws_b" MUST reject
      await expect(
        apiFetchJson("/api/session", {
          workspaceId: null,
          headers: { "X-Workspace-Id": "ws_b" },
          fetch: mockFetch,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).code).toBe("CONFLICTING_WORKSPACE_HEADER");
        return true;
      });
      expect(calls).toHaveLength(0);

      // 3. Global active workspace "ws_a" with conflicting raw header "ws_b" MUST reject
      await expect(
        apiFetchJson("/api/projects", {
          headers: { "X-Workspace-Id": "ws_b" },
          fetch: mockFetch,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).code).toBe("CONFLICTING_WORKSPACE_HEADER");
        return true;
      });
      expect(calls).toHaveLength(0);

      // 4. Scoped hc<AppType> client ("ws_a") with conflicting raw header "ws_b" MUST reject
      const scopedClient = createApiClient(() => "ws_a", {
        baseUrl: "http://localhost:5173",
        fetch: mockFetch,
      });
      await expect(
        scopedClient.api.projects.$get(
          {},
          { headers: { "X-Workspace-Id": "ws_b" } },
        ),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ApiError);
        expect((err as ApiError).code).toBe("CONFLICTING_WORKSPACE_HEADER");
        return true;
      });
      expect(calls).toHaveLength(0);

      // 5. Explicit workspaceId=null cleanly omits X-Workspace-Id for bootstrap even when activeWorkspaceId="ws_a"
      await apiFetchJson("/api/session", {
        workspaceId: null,
        fetch: mockFetch,
      });
      expect(calls).toHaveLength(1);
      expect(
        new Headers(calls[0]?.init?.headers).get(WORKSPACE_ID_HEADER),
      ).toBeNull();

      // 6. Explicit workspaceId="ws_b" cleanly overrides activeWorkspaceId="ws_a" when no conflicting header is present
      await apiFetchJson("/api/projects", {
        workspaceId: "ws_b",
        fetch: mockFetch,
      });
      expect(calls).toHaveLength(2);
      expect(
        new Headers(calls[1]?.init?.headers).get(WORKSPACE_ID_HEADER),
      ).toBe("ws_b");

      // 7. Matching explicit workspaceId="ws_a" and header "ws_a" succeeds cleanly
      await apiFetchJson("/api/projects", {
        workspaceId: "ws_a",
        headers: { "X-Workspace-Id": "ws_a" },
        fetch: mockFetch,
      });
      expect(calls).toHaveLength(3);
      expect(
        new Headers(calls[2]?.init?.headers).get(WORKSPACE_ID_HEADER),
      ).toBe("ws_a");
    });

    it("snapshots workspace synchronously at RPC invocation so a mid-flight workspace switch during async headers cannot redirect mutations (Round 2 P0.1)", async () => {
      let currentWorkspace: string | null = "ws_a";
      const defaultCalls: Array<{ url: string; init?: RequestInit }> = [];
      const perCallCalls: Array<{ url: string; init?: RequestInit }> = [];

      const okFolderResponse = () =>
        new Response(
          JSON.stringify({
            folder: {
              id: "fld_1",
              workspaceId: "ws_a",
              name: "for A",
              position: 0,
              createdAt: "2026-01-01T00:00:00.000Z",
            },
          }),
          { status: 201, headers: { "content-type": "application/json" } },
        );

      const defaultMockFetch: typeof globalThis.fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          defaultCalls.push({ url: String(input), init });
          return okFolderResponse();
        },
      );
      const perCallMockFetch: typeof globalThis.fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          perCallCalls.push({ url: String(input), init });
          return okFolderResponse();
        },
      );

      const client = createApiClient(() => currentWorkspace, {
        baseUrl: "http://localhost:5173",
        fetch: defaultMockFetch,
      });

      // 1. Default fetch path: start mutation in ws_a with pending async headers,
      // immediately switch workspace to ws_b, then resolve headers and await.
      let releaseDefaultHeaders!: () => void;
      const defaultHeadersGate = new Promise<void>((resolve) => {
        releaseDefaultHeaders = resolve;
      });
      const pendingDefault = client.api.folders.$post(
        { json: { name: "for A (default)" } },
        {
          headers: async () => {
            await defaultHeadersGate;
            return {};
          },
        },
      );
      currentWorkspace = "ws_b";
      releaseDefaultHeaders();
      const defaultRes = await pendingDefault;
      expect(defaultRes.status).toBe(201);
      expect(defaultCalls).toHaveLength(1);
      expect(
        new Headers(defaultCalls[0]?.init?.headers).get(WORKSPACE_ID_HEADER),
      ).toBe("ws_a");
      expect(defaultCalls[0]?.init?.credentials).toBe("include");

      // 2. Per-call fetch override path: start mutation in ws_a with pending async headers,
      // immediately switch workspace to ws_b, then resolve headers and await.
      currentWorkspace = "ws_a";
      let releasePerCallHeaders!: () => void;
      const perCallHeadersGate = new Promise<void>((resolve) => {
        releasePerCallHeaders = resolve;
      });
      const pendingPerCall = client.api.folders.$post(
        { json: { name: "for A (per-call)" } },
        {
          fetch: perCallMockFetch,
          headers: async () => {
            await perCallHeadersGate;
            return { Authorization: "Bearer prc_pat_must_never_leak" };
          },
          init: { credentials: "omit" },
        },
      );
      currentWorkspace = "ws_b";
      releasePerCallHeaders();
      const perCallRes = await pendingPerCall;
      expect(perCallRes.status).toBe(201);
      expect(perCallCalls).toHaveLength(1);
      const perCallHeaders = new Headers(perCallCalls[0]?.init?.headers);
      expect(perCallHeaders.get(WORKSPACE_ID_HEADER)).toBe("ws_a");
      expect(perCallHeaders.get("authorization")).toBeNull();
      expect(perCallCalls[0]?.init?.credentials).toBe("include");

      // 3. Bootstrap null snapshot stays null even if workspace becomes ws_b mid-flight
      currentWorkspace = null;
      let releaseBootstrapHeaders!: () => void;
      const bootstrapGate = new Promise<void>((resolve) => {
        releaseBootstrapHeaders = resolve;
      });
      const pendingBootstrap = client.api.session.$get(
        {},
        {
          headers: async () => {
            await bootstrapGate;
            return {};
          },
        },
      );
      currentWorkspace = "ws_b";
      releaseBootstrapHeaders();
      await pendingBootstrap;
      expect(defaultCalls).toHaveLength(2);
      expect(
        new Headers(defaultCalls[1]?.init?.headers).get(WORKSPACE_ID_HEADER),
      ).toBeNull();
    });

    it("apiFetchJson enforces cookie + workspace header + zero Authorization, preserves FormData, and throws typed ApiError", async () => {
      setActiveWorkspaceId("ws_active_1");
      expect(getActiveWorkspaceId()).toBe("ws_active_1");

      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const mockFetch: typeof globalThis.fetch = vi.fn(
        async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input.toString();
          calls.push({ url, init });

          if (url.includes("/fail-conflict")) {
            return new Response(
              JSON.stringify({
                error: "Revision mismatch",
                code: "REVISION_CONFLICT",
                details: { expected: 2, actual: 3 },
              }),
              {
                status: 409,
                headers: { "content-type": "application/json" },
              },
            );
          }

          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      );

      // JSON request
      const ok = await apiFetchJson<{ ok: boolean }>(
        "/api/auth/sign-in/email",
        {
          method: "POST",
          json: { email: "a@b.test", password: "secret" },
          headers: { authorization: "Bearer forbidden_token" },
          fetch: mockFetch,
        },
      );
      expect(ok).toEqual({ ok: true });
      const jsonHeaders = new Headers(calls[0]?.init?.headers);
      expect(calls[0]?.init?.credentials).toBe("include");
      expect(jsonHeaders.get("content-type")).toBe("application/json");
      expect(jsonHeaders.get(WORKSPACE_ID_HEADER)).toBe("ws_active_1");
      expect(jsonHeaders.get("authorization")).toBeNull();

      // FormData multipart request must NOT have manual Content-Type
      const formData = new FormData();
      formData.append("title", "Onboarding step 1");
      await apiFetchJson<{ ok: boolean }>(
        "/api/projects/p1/brands/b1/captures",
        {
          method: "POST",
          body: formData,
          headers: { "content-type": "application/json" },
          fetch: mockFetch,
        },
      );
      const formHeaders = new Headers(calls[1]?.init?.headers);
      expect(formHeaders.get("content-type")).toBeNull();
      expect(formHeaders.get(WORKSPACE_ID_HEADER)).toBe("ws_active_1");
      expect(calls[1]?.init?.credentials).toBe("include");

      // Error handling -> typed ApiError
      await expect(
        apiFetchJson("/api/fail-conflict", { fetch: mockFetch }),
      ).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(ApiError);
        const apiErr = err as ApiError;
        expect(apiErr.status).toBe(409);
        expect(apiErr.code).toBe("REVISION_CONFLICT");
        expect(apiErr.message).toBe("Revision mismatch");
        expect(apiErr.details).toEqual({ expected: 2, actual: 3 });
        return true;
      });
    });
  });

  describe("3. Browser-Safe @perca/core/shared, cn(), and Manual Chunks", () => {
    it("exports browser-safe UI labels, formatters, Product Vault slots, and DTO constants", () => {
      expect(PERCA_PRODUCT_NAME).toBe("Perca");
      expect(PERCHE_PERSONA_NAME).toBe("Perche");
      expect(DEV_MODE_STORAGE_KEY).toBe("marketing_benchmark_dev_mode");
      expect(BRAND_CATEGORY_TABS.map((t) => t.id)).toContain("branding");
      expect(BRAND_PROFILE_FIELDS).toContain("valueProposition");
      expect(FLOW_CATEGORIES).toContain("onboarding");
      expect(ALLOWLISTED_TREG_ENDPOINTS.length).toBeGreaterThanOrEqual(6);
      expect(PRODUCT_VAULT_SLOTS.length).toBe(5);

      expect(capabilityToBrandTab("homepage_messaging")).toBe("branding");
      expect(capabilityToBrandTab("paid_ads")).toBe("campaigns");
      expect(getStatusDisplay("ok", false)).toEqual({
        label: "Available",
        badgeStatus: "ok",
      });
      expect(getStatusDisplay("link_only", true)).toEqual({
        label: "link only",
        badgeStatus: "link_only",
      });
      expect(getCapabilityDisplay("paid_ads", false).title).toBe("Ad Library");
      expect(getCapabilityDisplay("paid_ads", true).devHint).toContain("Treg");

      expect(formatCurrencyEur(1_500_000)).toBe("€1.5M");
      expect(formatCurrencyEur(null)).toBe("Not disclosed");
      expect(formatUsd(0)).toBe("$0.00");
      expect(formatUsd(0.00188)).toBe("$0.00188");
      expect(formatUsd(null)).toBe("n/a");
      expect(formatShortDate(null)).toBe("—");
      expect(formatRelativeTime(null)).toBe("—");
      expect(formatUrlForDisplay("https://www.boursobank.com/tarifs")).toBe(
        "boursobank.com/tarifs",
      );
      expect(safeJsonParse('{"a":1}', { a: 0 })).toEqual({ a: 1 });
      expect(safeJsonParse("not-json", { a: 0 })).toEqual({ a: 0 });

      const sampleCaptures: ManualCaptureRecord[] = [
        {
          id: "cap_1",
          projectId: "p1",
          brandId: "b1",
          section: "product_ux",
          slotKey: "logged_in_app_ui",
          title: "App home",
          notes: "",
          fileName: "home.png",
          storedRelPath: "cap_1.png",
          contentSha256: "abc",
          mimeType: "image/png",
          sizeBytes: 100,
          createdAt: "2026-01-01T00:00:00.000Z",
          fileUrl: "/api/captures/cap_1/file",
          flowId: null,
          flowName: null,
          flowCategory: null,
          stepOrder: null,
          stepCaption: null,
        },
        {
          id: "cap_2",
          projectId: "p1",
          brandId: "b1",
          section: "branding",
          slotKey: "brand_visual",
          title: "Brand banner",
          notes: "",
          fileName: "banner.png",
          storedRelPath: "cap_2.png",
          contentSha256: "def",
          mimeType: "image/png",
          sizeBytes: 100,
          createdAt: "2026-01-01T00:00:00.000Z",
          fileUrl: "/api/captures/cap_2/file",
          flowId: null,
          flowName: null,
          flowCategory: null,
          stepOrder: null,
          stepCaption: null,
        },
      ];
      const filtered = filterProductVaultCaptures(sampleCaptures);
      expect(filtered.map((c) => c.id)).toEqual(["cap_1"]);

      expect(cn("px-2 py-1 text-sm", "px-4")).toBe("py-1 text-sm px-4");
    });

    it("routes branding, offers, and campaigns modules to isolated Rollup manualChunks", () => {
      expect(
        resolveManualChunk(
          "/apps/web/src/components/brand-tabs/branding-tab.tsx",
        ),
      ).toBe("chunk-branding");
      expect(
        resolveManualChunk(
          "/apps/web/src/components/brand-tabs/branding-evidence-panel.tsx",
        ),
      ).toBe("chunk-branding");
      expect(
        resolveManualChunk(
          "/apps/web/src/components/brand-tabs/branding-search-snippets.tsx",
        ),
      ).toBe("chunk-branding");
      expect(
        resolveManualChunk(
          "/apps/web/src/components/brand-tabs/offers-tab.tsx",
        ),
      ).toBe("chunk-offers");
      expect(
        resolveManualChunk(
          "/apps/web/src/components/brand-tabs/campaigns-tab.tsx",
        ),
      ).toBe("chunk-campaigns");
      expect(
        resolveManualChunk(
          "/apps/web/src/components/campaigns/campaign-card.tsx",
        ),
      ).toBe("chunk-campaigns");
      expect(
        resolveManualChunk(
          "/apps/web/src/components/campaigns/campaign-insights-bar.tsx",
        ),
      ).toBe("chunk-campaigns");
      expect(
        resolveManualChunk(
          "/apps/web/src/components/campaigns/campaign-variants-drawer.tsx",
        ),
      ).toBe("chunk-campaigns");
      expect(
        resolveManualChunk("/apps/web/src/lib/api-client.ts"),
      ).toBeUndefined();
    });
  });

  describe("4. Client Production Bundle Hygiene (Zero Node Built-Ins)", () => {
    it("verifies @perca/web dist assets and @perca/core/shared dist contain zero Node built-ins or server modules", () => {
      const testDir = path.dirname(fileURLToPath(import.meta.url));
      const webRoot = path.resolve(testDir, "../..");
      const distAssetsDir = path.join(webRoot, "dist", "assets");

      if (!fs.existsSync(distAssetsDir)) {
        execFileSync("pnpm", ["run", "build"], {
          cwd: webRoot,
          stdio: "pipe",
        });
      }

      const jsFiles = fs
        .readdirSync(distAssetsDir)
        .filter((f) => f.endsWith(".js"));
      expect(jsFiles.length).toBeGreaterThan(0);

      for (const file of jsFiles) {
        const content = fs.readFileSync(path.join(distAssetsDir, file), "utf8");
        expect(content).not.toMatch(FORBIDDEN_NODE_BUILTINS_RE);
      }

      // Also verify every compiled file in @perca/core/dist/shared is strictly browser-safe
      const sharedDistDir = path.resolve(
        webRoot,
        "../../packages/core/dist/shared",
      );
      expect(fs.existsSync(sharedDistDir)).toBe(true);
      const sharedJsFiles = fs
        .readdirSync(sharedDistDir)
        .filter((f) => f.endsWith(".js"));
      expect(sharedJsFiles.length).toBeGreaterThan(0);

      for (const file of sharedJsFiles) {
        const content = fs.readFileSync(path.join(sharedDistDir, file), "utf8");
        expect(content).not.toMatch(FORBIDDEN_NODE_BUILTINS_RE);
      }
    }, 30_000);
  });
});
