import type {
  Layer1RunDetailResponse,
  ObservationRecord,
  PaidRunDetailResponse,
  RunSummary,
} from "@perca/core/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type UseRunEventsOptions, useRunEvents } from "../hooks";
import { WORKSPACE_ID_HEADER } from "../lib/api-client";
import { queryKeys } from "../lib/query-keys";

interface ControlledSseStream {
  response: Response;
  pushEvent: (event: string, data: unknown, id?: string) => void;
  pushRaw: (raw: string) => void;
  close: () => void;
  error: (err: Error) => void;
  isCancelled: () => boolean;
}

function createControlledSseStream(
  signal?: AbortSignal | null,
): ControlledSseStream {
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cancelled = false;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (signal) {
        if (signal.aborted) {
          cancelled = true;
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        } else {
          signal.addEventListener(
            "abort",
            () => {
              cancelled = true;
              if (!closed) {
                closed = true;
                try {
                  controller.close();
                } catch {
                  // ignore
                }
              }
            },
            { once: true },
          );
        }
      }
    },
    cancel() {
      cancelled = true;
      closed = true;
    },
  });

  const response = new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
    },
  });

  return {
    response,
    pushEvent(event, data, id) {
      if (closed || !controllerRef) return;
      const lines: string[] = [];
      if (id !== undefined) {
        lines.push(`id: ${id}`);
      }
      lines.push(`event: ${event}`);
      const serialized = typeof data === "string" ? data : JSON.stringify(data);
      lines.push(`data: ${serialized}`);
      controllerRef.enqueue(encoder.encode(`${lines.join("\n")}\n\n`));
    },
    pushRaw(raw) {
      if (closed || !controllerRef) return;
      controllerRef.enqueue(encoder.encode(raw));
    },
    close() {
      if (closed || !controllerRef) return;
      closed = true;
      controllerRef.close();
    },
    error(err) {
      if (closed || !controllerRef) return;
      closed = true;
      controllerRef.error(err);
    },
    isCancelled() {
      return cancelled || Boolean(signal?.aborted);
    },
  };
}

function makeLayer1Run(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "run_1",
    projectId: "proj_1",
    status: "running",
    layerScope: "layer1",
    quotedCostUsd: 0,
    actualCostUsd: 0,
    costStatus: "free",
    progress: {
      totalTasks: 5,
      completedTasks: 1,
      currentBrand: "BoursoBank",
      currentStep: "homepage_messaging",
    },
    inputsSnapshot: {
      projectId: "proj_1",
      projectName: "FR Retail Banking",
      country: "FR",
      capturedAt: "2026-05-01T10:00:00.000Z",
      brands: [],
    },
    revision: 1,
    startedAt: "2026-05-01T10:00:00.000Z",
    updatedAt: "2026-05-01T10:00:01.000Z",
    dispatchedAt: null,
    completedAt: null,
    ...overrides,
  };
}

function makePaidResult(
  overrides: Partial<PaidRunDetailResponse["result"]> = {},
): PaidRunDetailResponse["result"] {
  return {
    runId: "run_paid_1",
    workspaceId: "ws_alpha",
    projectId: "proj_1",
    endpoint: "virloai.meta-ads.library.advertiser",
    channel: "meta",
    status: "completed",
    quotedCostUsd: 0.05,
    actualCostUsd: null,
    costStatus: "uncertain",
    results: [
      {
        brandId: "brand_bourso",
        brandName: "BoursoBank",
        status: "ok",
        cached: false,
        costUsd: 0.025,
        costStatus: "confirmed",
        costSource: "provider_header",
        activeAdCount: 42,
        adsReturned: 42,
        truncated: false,
        error: null,
        attemptStatus: "completed",
      },
      {
        brandId: "brand_revolut",
        brandName: "Revolut",
        status: "partial",
        cached: false,
        costUsd: 0,
        costStatus: "uncertain",
        costSource: "none",
        activeAdCount: null,
        adsReturned: 0,
        truncated: false,
        error: "Provider timeout after dispatch",
        attemptStatus: "uncertain",
      },
    ],
    ...overrides,
  };
}

function makeObservation(id: string): ObservationRecord {
  return {
    id,
    projectId: "proj_1",
    runId: "run_1",
    brandId: "brand_1",
    capability: "homepage_messaging",
    provider: "direct_public_html",
    endpoint: "https://boursobank.com",
    schemaVersion: "1.0.0",
    status: "ok",
    latencyMs: 120,
    cached: false,
    costUsd: 0,
    evidence: {},
    typedValue: { title: "BoursoBank" },
    warnings: [],
    links: [],
    error: null,
    fetchedAt: "2026-05-01T10:00:01.000Z",
  };
}

let activeTestQueryClient: QueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

function TestQueryWrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={activeTestQueryClient}>
      {children}
    </QueryClientProvider>
  );
}

function useWrapperFor(queryClient: QueryClient) {
  activeTestQueryClient = queryClient;
  return TestQueryWrapper;
}

describe("M5a-2 — Race-Free SSE useRunEvents Hook", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("P0.1: sends credentials=include, X-Workspace-Id, zero Authorization, and Last-Event-ID on initial connect & reconnect against multi-membership middleware contract", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const recordedRequests: Array<{
      url: string;
      credentials: RequestCredentials | undefined;
      workspaceHeader: string | null;
      acceptHeader: string | null;
      authHeader: string | null;
      lastEventId: string | null;
    }> = [];
    const streams: ControlledSseStream[] = [];
    const activeMemberships = new Set(["ws_alpha", "ws_beta"]);

    // Mirrors apps/api/src/auth/middleware.ts:505-516 multi-membership contract:
    // rejects missing X-Workspace-Id with 400 WORKSPACE_SELECTION_REQUIRED.
    const middlewareContractFetch: typeof globalThis.fetch = vi.fn(
      async (input, init) => {
        const headers = new Headers(init?.headers);
        const wsHeader = headers.get(WORKSPACE_ID_HEADER);
        recordedRequests.push({
          url: String(input),
          credentials: init?.credentials,
          workspaceHeader: wsHeader,
          acceptHeader: headers.get("accept"),
          authHeader: headers.get("authorization"),
          lastEventId: headers.get("last-event-id"),
        });

        if (!wsHeader) {
          return new Response(
            JSON.stringify({
              error:
                "Multiple active workspaces found. Specify the X-Workspace-Id header.",
              code: "WORKSPACE_SELECTION_REQUIRED",
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (!activeMemberships.has(wsHeader)) {
          return new Response(
            JSON.stringify({
              error: "Workspace forbidden.",
              code: "WORKSPACE_FORBIDDEN",
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        }

        const controlled = createControlledSseStream(init?.signal);
        streams.push(controlled);
        return controlled.response;
      },
    );

    const onTerminal = vi.fn();

    const { result } = renderHook(
      () =>
        useRunEvents({
          workspaceId: "ws_beta",
          runId: "run_multi_1",
          projectId: "proj_1",
          enabled: true,
          reconnectDelayMs: 10,
          onTerminal,
          fetch: middlewareContractFetch,
        }),
      { wrapper: useWrapperFor(queryClient) },
    );

    await waitFor(() => {
      expect(streams).toHaveLength(1);
      expect(result.current.connectionState).toBe("open");
    });

    expect(recordedRequests[0]).toEqual({
      url: "/api/runs/run_multi_1/events",
      credentials: "include",
      workspaceHeader: "ws_beta",
      acceptHeader: "text/event-stream",
      authHeader: null,
      lastEventId: null,
    });

    // Deliver revision 2 snapshot then abruptly close stream to trigger reconnect
    act(() => {
      streams[0]?.pushEvent(
        "run.snapshot",
        {
          run: makeLayer1Run({ id: "run_multi_1", revision: 2 }),
          observations: [makeObservation("obs_1")],
          revision: 2,
        },
        "2",
      );
      streams[0]?.close();
    });

    // Reconnect MUST send X-Workspace-Id AND Last-Event-ID: 2
    await waitFor(() => {
      expect(streams).toHaveLength(2);
      expect(result.current.connectionState).toBe("open");
    });

    expect(recordedRequests[1]).toEqual({
      url: "/api/runs/run_multi_1/events",
      credentials: "include",
      workspaceHeader: "ws_beta",
      acceptHeader: "text/event-stream",
      authHeader: null,
      lastEventId: "2",
    });

    // Finish cleanly on reconnect stream
    act(() => {
      streams[1]?.pushEvent(
        "run.completed",
        {
          run: makeLayer1Run({
            id: "run_multi_1",
            status: "completed",
            revision: 3,
          }),
          observations: [makeObservation("obs_1")],
          revision: 3,
        },
        "3",
      );
    });

    await waitFor(() => {
      expect(result.current.connectionState).toBe("closed");
    });
    expect(streams[1]?.isCancelled()).toBe(true);
    expect(onTerminal).toHaveBeenCalledTimes(1);
  });

  it("P0.2: prevents delayed lower-revision SSE snapshot from clobbering cached rev 5 AND prevents in-flight GET rev 4 from overwriting terminal rev 5 paid result", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const runKey = queryKeys.runs.detail("ws_alpha", "run_paid_1");
    const paidResultRev5 = makePaidResult({ status: "completed" });

    // --- Delivery Order 1: Cache ALREADY holds revision 5 (from another subscriber or GET) ---
    queryClient.setQueryData<PaidRunDetailResponse>(runKey, {
      run: {
        id: "run_paid_1",
        projectId: "proj_1",
        status: "running",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.05,
        actualCostUsd: null,
        costStatus: "uncertain",
        revision: 5,
        startedAt: "2026-05-01T10:00:00.000Z",
        updatedAt: "2026-05-01T10:00:05.000Z",
        dispatchedAt: "2026-05-01T10:00:01.000Z",
        completedAt: null,
        progress: { totalTasks: 2, completedTasks: 1 },
        inputsSnapshot: {},
      },
      observations: [makeObservation("obs_rev5")],
      result: { ...paidResultRev5, status: "running" },
    });

    let stream!: ControlledSseStream;
    const mockFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      stream = createControlledSseStream(init?.signal);
      return stream.response;
    });

    const { result } = renderHook(
      () =>
        useRunEvents({
          workspaceId: "ws_alpha",
          runId: "run_paid_1",
          projectId: "proj_1",
          fetch: mockFetch,
        }),
      { wrapper: useWrapperFor(queryClient) },
    );

    await waitFor(() => {
      expect(result.current.connectionState).toBe("open");
    });

    // Delayed revision 4 snapshot arrives over SSE -> MUST NOT overwrite cached rev 5!
    act(() => {
      stream.pushEvent(
        "run.snapshot",
        {
          run: {
            id: "run_paid_1",
            projectId: "proj_1",
            status: "running",
            layerScope: "layer2_treg",
            quotedCostUsd: 0.05,
            actualCostUsd: null,
            costStatus: "uncertain",
            revision: 4,
            startedAt: "2026-05-01T10:00:00.000Z",
            updatedAt: "2026-05-01T10:00:04.000Z",
            dispatchedAt: "2026-05-01T10:00:01.000Z",
            completedAt: null,
            progress: { totalTasks: 2, completedTasks: 0 },
            inputsSnapshot: {},
          },
          observations: [],
          result: { ...paidResultRev5, status: "running", results: [] },
          revision: 4,
        },
        "4",
      );
    });

    await waitFor(() => {
      expect(result.current.lastRevision).toBe(5);
    });

    const afterDelayedRev4 =
      queryClient.getQueryData<PaidRunDetailResponse>(runKey);
    expect(afterDelayedRev4?.run.revision).toBe(5);
    expect(afterDelayedRev4?.observations).toHaveLength(1);
    expect(afterDelayedRev4?.result.results).toHaveLength(2);

    // --- Delivery Order 2 (Round 2 P0.1): Same-turn race where deferred GET resolves
    // with rev 4 AND terminal SSE rev 6 frame is enqueued in the EXACT same turn ---
    let resolveStaleGet!: (value: PaidRunDetailResponse) => void;
    const staleGetPromise = queryClient
      .fetchQuery<PaidRunDetailResponse>({
        queryKey: runKey,
        queryFn: () =>
          new Promise<PaidRunDetailResponse>((resolve) => {
            resolveStaleGet = resolve;
          }),
      })
      .catch(() => undefined);

    // Resolve the deferred GET (retryer settles immediately, Query.fetch setData pending)
    // AND enqueue the terminal SSE frame in the EXACT same turn!
    act(() => {
      resolveStaleGet({
        run: {
          id: "run_paid_1",
          projectId: "proj_1",
          status: "running",
          layerScope: "layer2_treg",
          quotedCostUsd: 0.05,
          actualCostUsd: null,
          costStatus: "uncertain",
          revision: 4,
          startedAt: "2026-05-01T10:00:00.000Z",
          updatedAt: "2026-05-01T10:00:04.000Z",
          dispatchedAt: "2026-05-01T10:00:01.000Z",
          completedAt: null,
          progress: { totalTasks: 2, completedTasks: 0 },
          inputsSnapshot: {},
        },
        observations: [],
        result: { ...paidResultRev5, status: "running", results: [] },
      });

      stream.pushEvent(
        "run.completed",
        {
          run: {
            id: "run_paid_1",
            projectId: "proj_1",
            status: "completed",
            layerScope: "layer2_treg",
            quotedCostUsd: 0.05,
            actualCostUsd: null,
            costStatus: "uncertain",
            revision: 6,
            startedAt: "2026-05-01T10:00:00.000Z",
            updatedAt: "2026-05-01T10:00:06.000Z",
            dispatchedAt: "2026-05-01T10:00:01.000Z",
            completedAt: "2026-05-01T10:00:06.000Z",
            progress: { totalTasks: 2, completedTasks: 2 },
            inputsSnapshot: {},
          },
          observations: [makeObservation("obs_rev6")],
          result: paidResultRev5,
          revision: 6,
        },
        "6",
      );
    });

    await waitFor(() => {
      expect(result.current.connectionState).toBe("closed");
    });
    await staleGetPromise;
    // Allow any residual microtasks to flush and prove rev 4 NEVER overwrites rev 6
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const finalCached = queryClient.getQueryData<PaidRunDetailResponse>(runKey);
    expect(finalCached?.run.status).toBe("completed");
    expect(finalCached?.run.revision).toBe(6);
    expect(finalCached?.result.results).toHaveLength(2);
    expect(finalCached?.result.results[0]?.costStatus).toBe("confirmed");
    expect(finalCached?.result.results[1]?.costStatus).toBe("uncertain");
    expect(finalCached?.result.results[1]?.status).toBe("partial");
  });

  it("streams snapshot -> progress -> ignores stale revisions -> closes on run.completed & invalidates project detail", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const defaultProjectKey = queryKeys.projects.detail("ws_alpha", "proj_1");
    const runScopedProjectKey = queryKeys.projects.detail(
      "ws_alpha",
      "proj_1",
      { runId: "run_1" },
    );
    queryClient.setQueryData(defaultProjectKey, { version: 1 });
    queryClient.setQueryData(runScopedProjectKey, { version: 1 });

    let stream!: ControlledSseStream;
    const mockFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      stream = createControlledSseStream(init?.signal);
      return stream.response;
    });

    const onTerminal = vi.fn();

    const { result } = renderHook(
      () =>
        useRunEvents({
          workspaceId: "ws_alpha",
          runId: "run_1",
          projectId: "proj_1",
          enabled: true,
          onTerminal,
          fetch: mockFetch,
        }),
      { wrapper: useWrapperFor(queryClient) },
    );

    await waitFor(() => {
      expect(result.current.connectionState).toBe("open");
    });

    act(() => {
      stream.pushEvent(
        "run.snapshot",
        {
          run: makeLayer1Run({
            revision: 2,
            progress: { totalTasks: 5, completedTasks: 1 },
          }),
          observations: [makeObservation("obs_1")],
          revision: 2,
        },
        "2",
      );
      // Stale rev 1 and duplicate rev 2 MUST be ignored
      stream.pushEvent(
        "run.progress",
        {
          run: makeLayer1Run({
            revision: 1,
            progress: { totalTasks: 5, completedTasks: 0 },
          }),
          observations: [],
          revision: 1,
        },
        "1",
      );
      stream.pushEvent(
        "run.progress",
        {
          run: makeLayer1Run({
            revision: 2,
            progress: { totalTasks: 5, completedTasks: 99 },
          }),
          observations: [],
          revision: 2,
        },
        "2",
      );
      // Forward progress rev 3
      stream.pushEvent(
        "run.progress",
        {
          run: makeLayer1Run({
            revision: 3,
            progress: { totalTasks: 5, completedTasks: 3 },
          }),
          observations: [makeObservation("obs_1"), makeObservation("obs_2")],
          revision: 3,
        },
        "3",
      );
      // Terminal rev 4
      stream.pushEvent(
        "run.completed",
        {
          run: makeLayer1Run({
            status: "completed",
            revision: 4,
            completedAt: "2026-05-01T10:00:10.000Z",
            progress: { totalTasks: 5, completedTasks: 5 },
          }),
          observations: [makeObservation("obs_1"), makeObservation("obs_2")],
          revision: 4,
        },
        "4",
      );
    });

    await waitFor(() => {
      expect(result.current.connectionState).toBe("closed");
    });

    expect(stream.isCancelled()).toBe(true);
    expect(result.current.lastRevision).toBe(4);
    expect(
      queryClient.getQueryData<Layer1RunDetailResponse>(
        queryKeys.runs.detail("ws_alpha", "run_1"),
      )?.observations,
    ).toHaveLength(2);
    expect(onTerminal).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState(defaultProjectKey)?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(runScopedProjectKey)?.isInvalidated).toBe(
      true,
    );
  });

  it("closes immediately on already-terminal same-revision snapshot + terminal event, handles run.error/run.failed, and aborts cleanly on workspace switch & unmount", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onTerminal = vi.fn();
    const streams: ControlledSseStream[] = [];

    const mockFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      const s = createControlledSseStream(init?.signal);
      streams.push(s);
      return s.response;
    });

    const { result, rerender, unmount } = renderHook(
      (props: UseRunEventsOptions) => useRunEvents(props),
      {
        initialProps: {
          workspaceId: "ws_alpha",
          runId: "run_done",
          projectId: "proj_1",
          onTerminal,
          fetch: mockFetch,
        },
        wrapper: useWrapperFor(queryClient),
      },
    );

    await waitFor(() => {
      expect(streams).toHaveLength(1);
    });

    // Already-terminal run: snapshot rev 5 + completed rev 5
    act(() => {
      streams[0]?.pushEvent(
        "run.snapshot",
        {
          run: makeLayer1Run({
            id: "run_done",
            status: "completed",
            revision: 5,
          }),
          observations: [],
          revision: 5,
        },
        "5",
      );
      streams[0]?.pushEvent(
        "run.completed",
        {
          run: makeLayer1Run({
            id: "run_done",
            status: "completed",
            revision: 5,
          }),
          observations: [],
          revision: 5,
        },
        "5",
      );
    });

    await waitFor(() => {
      expect(result.current.connectionState).toBe("closed");
    });
    expect(streams[0]?.isCancelled()).toBe(true);
    expect(onTerminal).toHaveBeenCalledTimes(1);

    // Switch to workspace A shared run -> then switch to workspace B (same runId!)
    rerender({
      workspaceId: "ws_alpha",
      runId: "run_shared",
      projectId: "proj_1",
      onTerminal,
      fetch: mockFetch,
    });

    await waitFor(() => {
      expect(streams).toHaveLength(2);
    });

    act(() => {
      streams[1]?.pushRaw("event: run.progress\ndata: {bad-json\n\n");
      streams[1]?.pushEvent("run.error", {
        error: "Temporary refresh hiccup",
        code: "SSE_REFRESH_ERROR",
      });
    });

    await waitFor(() => {
      expect(result.current.connectionState).toBe("error");
      expect(result.current.lastError).toBe("Temporary refresh hiccup");
    });

    // Switch workspace -> aborts ws_alpha stream immediately; ws_beta rev 1 accepted
    rerender({
      workspaceId: "ws_beta",
      runId: "run_shared",
      projectId: "proj_1",
      onTerminal,
      fetch: mockFetch,
    });

    await waitFor(() => {
      expect(streams).toHaveLength(3);
    });
    expect(streams[1]?.isCancelled()).toBe(true);

    act(() => {
      streams[2]?.pushEvent(
        "run.snapshot",
        {
          run: makeLayer1Run({ id: "run_shared", revision: 1 }),
          observations: [makeObservation("obs_beta")],
          revision: 1,
        },
        "1",
      );
    });

    await waitFor(() => {
      expect(result.current.lastRevision).toBe(1);
    });
    expect(
      queryClient.getQueryData<Layer1RunDetailResponse>(
        queryKeys.runs.detail("ws_beta", "run_shared"),
      )?.observations[0]?.id,
    ).toBe("obs_beta");

    // Unmount aborts ws_beta stream cleanly
    unmount();
    expect(streams[2]?.isCancelled()).toBe(true);
  });

  it("Round 4 P0.1: restores highest pre-settlement detail when a stale GET settles alongside a stale snapshot or progress frame", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const runKey = queryKeys.runs.detail("ws_alpha", "run_paid_r4");
    const paidResult = makePaidResult({
      runId: "run_paid_r4",
      status: "completed",
    });

    // Scenario A: Seed cache at revision 5, resolve deferred GET at revision 4
    // AND enqueue delayed snapshot at revision 4 in the EXACT same turn.
    queryClient.setQueryData<PaidRunDetailResponse>(runKey, {
      run: {
        id: "run_paid_r4",
        projectId: "proj_1",
        status: "running",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.05,
        actualCostUsd: null,
        costStatus: "uncertain",
        revision: 5,
        startedAt: "2026-05-01T10:00:00.000Z",
        updatedAt: "2026-05-01T10:00:05.000Z",
        dispatchedAt: "2026-05-01T10:00:01.000Z",
        completedAt: null,
        progress: { totalTasks: 2, completedTasks: 1 },
        inputsSnapshot: {},
      },
      observations: [makeObservation("obs_rev5")],
      result: { ...paidResult, status: "running" },
    });

    let stream!: ControlledSseStream;
    const mockFetch: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      stream = createControlledSseStream(init?.signal);
      return stream.response;
    });

    const { result } = renderHook(
      () =>
        useRunEvents({
          workspaceId: "ws_alpha",
          runId: "run_paid_r4",
          projectId: "proj_1",
          fetch: mockFetch,
        }),
      { wrapper: useWrapperFor(queryClient) },
    );

    await waitFor(() => {
      expect(result.current.connectionState).toBe("open");
    });

    let resolveGetRev4!: (value: PaidRunDetailResponse) => void;
    const getRev4Promise = queryClient
      .fetchQuery<PaidRunDetailResponse>({
        queryKey: runKey,
        queryFn: () =>
          new Promise<PaidRunDetailResponse>((resolve) => {
            resolveGetRev4 = resolve;
          }),
      })
      .catch(() => undefined);

    act(() => {
      resolveGetRev4({
        run: {
          id: "run_paid_r4",
          projectId: "proj_1",
          status: "running",
          layerScope: "layer2_treg",
          quotedCostUsd: 0.05,
          actualCostUsd: null,
          costStatus: "uncertain",
          revision: 4,
          startedAt: "2026-05-01T10:00:00.000Z",
          updatedAt: "2026-05-01T10:00:04.000Z",
          dispatchedAt: "2026-05-01T10:00:01.000Z",
          completedAt: null,
          progress: { totalTasks: 2, completedTasks: 0 },
          inputsSnapshot: {},
        },
        observations: [],
        result: { ...paidResult, status: "running", results: [] },
      });
      stream.pushEvent(
        "run.snapshot",
        {
          run: {
            id: "run_paid_r4",
            projectId: "proj_1",
            status: "running",
            layerScope: "layer2_treg",
            quotedCostUsd: 0.05,
            actualCostUsd: null,
            costStatus: "uncertain",
            revision: 4,
            startedAt: "2026-05-01T10:00:00.000Z",
            updatedAt: "2026-05-01T10:00:04.000Z",
            dispatchedAt: "2026-05-01T10:00:01.000Z",
            completedAt: null,
            progress: { totalTasks: 2, completedTasks: 0 },
            inputsSnapshot: {},
          },
          observations: [],
          result: { ...paidResult, status: "running", results: [] },
          revision: 4,
        },
        "4",
      );
    });

    await getRev4Promise;
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Cache MUST stay at revision 5 (restored after rev 4 GET settled), matching cursor 5!
    const afterScenarioA =
      queryClient.getQueryData<PaidRunDetailResponse>(runKey);
    expect(afterScenarioA?.run.revision).toBe(5);
    expect(afterScenarioA?.observations).toHaveLength(1);
    expect(afterScenarioA?.result.results).toHaveLength(2);
    expect(result.current.lastRevision).toBe(5);

    // Scenario B: Start a GET that will settle at running rev 5, write completed rev 6
    // to cache while that GET is in flight, then settle the GET alongside SSE progress rev 5.
    let resolveGetRev5!: (value: PaidRunDetailResponse) => void;
    const getRev5Promise = queryClient
      .fetchQuery<PaidRunDetailResponse>({
        queryKey: runKey,
        queryFn: () =>
          new Promise<PaidRunDetailResponse>((resolve) => {
            resolveGetRev5 = resolve;
          }),
      })
      .catch(() => undefined);

    // Another subscriber/update writes completed revision 6 during the in-flight GET
    queryClient.setQueryData<PaidRunDetailResponse>(runKey, {
      run: {
        id: "run_paid_r4",
        projectId: "proj_1",
        status: "completed",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.05,
        actualCostUsd: null,
        costStatus: "uncertain",
        revision: 6,
        startedAt: "2026-05-01T10:00:00.000Z",
        updatedAt: "2026-05-01T10:00:06.000Z",
        dispatchedAt: "2026-05-01T10:00:01.000Z",
        completedAt: "2026-05-01T10:00:06.000Z",
        progress: { totalTasks: 2, completedTasks: 2 },
        inputsSnapshot: {},
      },
      observations: [makeObservation("obs_rev6")],
      result: paidResult,
    });

    act(() => {
      resolveGetRev5({
        run: {
          id: "run_paid_r4",
          projectId: "proj_1",
          status: "running",
          layerScope: "layer2_treg",
          quotedCostUsd: 0.05,
          actualCostUsd: null,
          costStatus: "uncertain",
          revision: 5,
          startedAt: "2026-05-01T10:00:00.000Z",
          updatedAt: "2026-05-01T10:00:05.000Z",
          dispatchedAt: "2026-05-01T10:00:01.000Z",
          completedAt: null,
          progress: { totalTasks: 2, completedTasks: 1 },
          inputsSnapshot: {},
        },
        observations: [makeObservation("obs_rev5")],
        result: { ...paidResult, status: "running" },
      });
      stream.pushEvent(
        "run.progress",
        {
          run: {
            id: "run_paid_r4",
            projectId: "proj_1",
            status: "running",
            layerScope: "layer2_treg",
            quotedCostUsd: 0.05,
            actualCostUsd: null,
            costStatus: "uncertain",
            revision: 5,
            startedAt: "2026-05-01T10:00:00.000Z",
            updatedAt: "2026-05-01T10:00:05.000Z",
            dispatchedAt: "2026-05-01T10:00:01.000Z",
            completedAt: null,
            progress: { totalTasks: 2, completedTasks: 1 },
            inputsSnapshot: {},
          },
          observations: [makeObservation("obs_rev5")],
          result: { ...paidResult, status: "running" },
          revision: 5,
        },
        "5",
      );
    });

    await getRev5Promise;
    await waitFor(() => {
      expect(result.current.lastRevision).toBe(6);
    });

    const afterScenarioB =
      queryClient.getQueryData<PaidRunDetailResponse>(runKey);
    expect(afterScenarioB?.run.status).toBe("completed");
    expect(afterScenarioB?.run.revision).toBe(6);
    expect(afterScenarioB?.observations[0]?.id).toBe("obs_rev6");
    expect(afterScenarioB?.result.results).toHaveLength(2);
  });

  it("QueryCache monotonic guard: Test A (zero-frame disconnect after stale GET rev 4 keeps cache & reconnect Last-Event-ID at 5) and Test B (external completed rev 6 between frames closes SSE & resists stale GET rev 5 + progress 5)", async () => {
    // --- Test A: zero-frame disconnect after stale GET rev 4 ---
    const queryClientA = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runKeyA = queryKeys.runs.detail("ws_alpha", "run_zero_frame");
    queryClientA.setQueryData<Layer1RunDetailResponse>(runKeyA, {
      run: makeLayer1Run({
        id: "run_zero_frame",
        status: "running",
        revision: 5,
      }),
      observations: [makeObservation("obs_rev5")],
    });

    const streamsA: ControlledSseStream[] = [];
    const lastEventIdsA: Array<string | null> = [];
    const fetchA: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      const headers = new Headers(init?.headers);
      lastEventIdsA.push(headers.get("last-event-id"));
      const s = createControlledSseStream(init?.signal);
      streamsA.push(s);
      return s.response;
    });

    const { result: resultA, unmount: unmountA } = renderHook(
      () =>
        useRunEvents({
          workspaceId: "ws_alpha",
          runId: "run_zero_frame",
          projectId: "proj_1",
          reconnectDelayMs: 10,
          fetch: fetchA,
        }),
      { wrapper: useWrapperFor(queryClientA) },
    );

    await waitFor(() => {
      expect(streamsA).toHaveLength(1);
      expect(resultA.current.connectionState).toBe("open");
    });

    // Resolve a deferred stale GET at rev 4, then close stream WITHOUT emitting any frame
    let resolveStaleGetA!: (value: Layer1RunDetailResponse) => void;
    const staleGetPromiseA = queryClientA
      .fetchQuery<Layer1RunDetailResponse>({
        queryKey: runKeyA,
        queryFn: () =>
          new Promise<Layer1RunDetailResponse>((resolve) => {
            resolveStaleGetA = resolve;
          }),
      })
      .catch(() => undefined);

    act(() => {
      resolveStaleGetA({
        run: makeLayer1Run({
          id: "run_zero_frame",
          status: "running",
          revision: 4,
        }),
        observations: [],
      });
      streamsA[0]?.close();
    });

    await staleGetPromiseA;
    await waitFor(() => {
      expect(streamsA).toHaveLength(2);
      expect(resultA.current.connectionState).toBe("open");
    });

    // Cache MUST still be at rev 5 (never rolled back to 4) AND reconnect sent Last-Event-ID: 5
    const cachedA = queryClientA.getQueryData<Layer1RunDetailResponse>(runKeyA);
    expect(cachedA?.run.revision).toBe(5);
    expect(cachedA?.observations[0]?.id).toBe("obs_rev5");
    expect(lastEventIdsA).toEqual(["5", "5"]);
    unmountA();

    // --- Test B: external completed rev 6 between frames while deferred GET rev 5 settles ---
    const queryClientB = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const runKeyB = queryKeys.runs.detail("ws_alpha", "run_ext_terminal");
    const projectKeyB = queryKeys.projects.detail("ws_alpha", "proj_1");
    queryClientB.setQueryData(projectKeyB, { version: 1 });
    const paidResultB = makePaidResult({
      runId: "run_ext_terminal",
      status: "completed",
    });

    queryClientB.setQueryData<PaidRunDetailResponse>(runKeyB, {
      run: {
        id: "run_ext_terminal",
        projectId: "proj_1",
        status: "running",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.05,
        actualCostUsd: null,
        costStatus: "uncertain",
        revision: 5,
        startedAt: "2026-05-01T10:00:00.000Z",
        updatedAt: "2026-05-01T10:00:05.000Z",
        dispatchedAt: "2026-05-01T10:00:01.000Z",
        completedAt: null,
        progress: { totalTasks: 2, completedTasks: 1 },
        inputsSnapshot: {},
      },
      observations: [makeObservation("obs_rev5")],
      result: { ...paidResultB, status: "running" },
    });

    const streamsB: ControlledSseStream[] = [];
    const fetchB: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      const s = createControlledSseStream(init?.signal);
      streamsB.push(s);
      return s.response;
    });
    const onTerminalB = vi.fn();

    const { result: resultB, unmount: unmountB } = renderHook(
      () =>
        useRunEvents({
          workspaceId: "ws_alpha",
          runId: "run_ext_terminal",
          projectId: "proj_1",
          reconnectDelayMs: 10,
          onTerminal: onTerminalB,
          fetch: fetchB,
        }),
      { wrapper: useWrapperFor(queryClientB) },
    );

    await waitFor(() => {
      expect(streamsB).toHaveLength(1);
      expect(resultB.current.connectionState).toBe("open");
    });

    // Start deferred GET before external completed rev 6 is written
    let resolveStaleGetB!: (value: PaidRunDetailResponse) => void;
    const staleGetPromiseB = queryClientB
      .fetchQuery<PaidRunDetailResponse>({
        queryKey: runKeyB,
        queryFn: () =>
          new Promise<PaidRunDetailResponse>((resolve) => {
            resolveStaleGetB = resolve;
          }),
      })
      .catch(() => undefined);

    // External setQueryData writes completed rev 6 with full Layer 2 paid results
    act(() => {
      queryClientB.setQueryData<PaidRunDetailResponse>(runKeyB, {
        run: {
          id: "run_ext_terminal",
          projectId: "proj_1",
          status: "completed",
          layerScope: "layer2_treg",
          quotedCostUsd: 0.05,
          actualCostUsd: null,
          costStatus: "uncertain",
          revision: 6,
          startedAt: "2026-05-01T10:00:00.000Z",
          updatedAt: "2026-05-01T10:00:06.000Z",
          dispatchedAt: "2026-05-01T10:00:01.000Z",
          completedAt: "2026-05-01T10:00:06.000Z",
          progress: { totalTasks: 2, completedTasks: 2 },
          inputsSnapshot: {},
        },
        observations: [makeObservation("obs_rev6")],
        result: paidResultB,
      });
    });

    // Stream MUST close immediately and not reconnect once terminal rev 6 is observed
    await waitFor(() => {
      expect(resultB.current.connectionState).toBe("closed");
      expect(resultB.current.lastRevision).toBe(6);
    });
    expect(streamsB[0]?.isCancelled()).toBe(true);
    expect(onTerminalB).toHaveBeenCalledTimes(1);
    expect(queryClientB.getQueryState(projectKeyB)?.isInvalidated).toBe(true);

    // Now resolve the stale GET at running rev 5 and attempt delivering progress 5
    await act(async () => {
      resolveStaleGetB({
        run: {
          id: "run_ext_terminal",
          projectId: "proj_1",
          status: "running",
          layerScope: "layer2_treg",
          quotedCostUsd: 0.05,
          actualCostUsd: null,
          costStatus: "uncertain",
          revision: 5,
          startedAt: "2026-05-01T10:00:00.000Z",
          updatedAt: "2026-05-01T10:00:05.000Z",
          dispatchedAt: "2026-05-01T10:00:01.000Z",
          completedAt: null,
          progress: { totalTasks: 2, completedTasks: 1 },
          inputsSnapshot: {},
        },
        observations: [makeObservation("obs_rev5")],
        result: { ...paidResultB, status: "running", results: [] },
      });
      await staleGetPromiseB;
      streamsB[0]?.pushEvent(
        "run.progress",
        {
          run: makeLayer1Run({
            id: "run_ext_terminal",
            status: "running",
            revision: 5,
          }),
          observations: [],
          revision: 5,
        },
        "5",
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // Cache AND cursor MUST remain at completed rev 6 with full paid results intact, and zero reconnects!
    const cachedB = queryClientB.getQueryData<PaidRunDetailResponse>(runKeyB);
    expect(cachedB?.run.status).toBe("completed");
    expect(cachedB?.run.revision).toBe(6);
    expect(cachedB?.observations[0]?.id).toBe("obs_rev6");
    expect(cachedB?.result.results).toHaveLength(2);
    expect(cachedB?.result.results[0]?.costStatus).toBe("confirmed");
    expect(cachedB?.result.results[1]?.costStatus).toBe("uncertain");
    expect(resultB.current.lastRevision).toBe(6);
    expect(streamsB).toHaveLength(1);
    unmountB();
  });
});
