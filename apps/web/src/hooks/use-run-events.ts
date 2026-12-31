import type {
  ObservationRecord,
  PaidRunDetailResponse,
  RunDetailResponse,
  RunSummary,
} from "@perca/core/shared";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { createBrowserApiFetch } from "../lib/api-client";
import { queryKeys } from "../lib/query-keys";

export type RunEventsConnectionState =
  "idle" | "connecting" | "open" | "closed" | "error";

export interface RunEventsStreamPayload {
  run?: RunSummary | PaidRunDetailResponse["run"];
  observations?: ObservationRecord[];
  revision?: number;
  result?: PaidRunDetailResponse["result"];
  error?: string;
  code?: string;
}

export interface RunEventsTerminalEvent {
  type: "run.completed" | "run.failed";
  workspaceId: string;
  runId: string;
  revision: number | null;
  payload: RunEventsStreamPayload | null;
}

export interface UseRunEventsOptions {
  workspaceId: string | null | undefined;
  runId: string | null | undefined;
  projectId?: string | null;
  enabled?: boolean;
  onTerminal?: (event: RunEventsTerminalEvent) => void;
  /** Optional fetch implementation override for unit/integration tests. */
  fetch?: typeof globalThis.fetch;
  /** Base reconnect delay in ms on transient disconnects (defaults to `1000`). */
  reconnectDelayMs?: number;
}

export interface UseRunEventsResult {
  connectionState: RunEventsConnectionState;
  lastRevision: number | null;
  lastError: string | null;
  /** True when the stream failed permanently (e.g. non-retryable 4xx such as 404/403) and stopped reconnecting. */
  isPermanentError: boolean;
}

interface ParsedSseFrame {
  event: string;
  data: string;
  id: string;
}

const DEFAULT_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 15_000;

function isTerminalStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed";
}

function parseSseJson(raw: unknown): RunEventsStreamPayload | null {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as RunEventsStreamPayload;
    }
    return null;
  } catch {
    return null;
  }
}

function extractRevision(
  payload: RunEventsStreamPayload | null,
  lastEventId?: string,
): number | null {
  if (
    typeof payload?.revision === "number" &&
    Number.isFinite(payload.revision)
  ) {
    return payload.revision;
  }
  if (
    typeof payload?.run?.revision === "number" &&
    Number.isFinite(payload.run.revision)
  ) {
    return payload.run.revision;
  }
  if (typeof lastEventId === "string" && /^\d+$/.test(lastEventId.trim())) {
    const parsed = Number(lastEventId.trim());
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  return null;
}

/**
 * Monotonically merges an incoming run detail SSE payload into the existing
 * TanStack Query cache entry, comparing against `previous.run.revision` so
 * a delayed lower-revision snapshot/progress event (from any subscriber or
 * reconnect) can NEVER overwrite a newer revision already cached (P0.2).
 */
export function mergeMonotonicRunDetail(
  previous: RunDetailResponse | undefined,
  payload: RunEventsStreamPayload,
  incomingRevision: number | null,
  isTerminalEvent: boolean,
): RunDetailResponse | undefined {
  if (!payload.run) {
    return previous;
  }

  const prevRevision =
    typeof previous?.run?.revision === "number" &&
    Number.isFinite(previous.run.revision)
      ? previous.run.revision
      : -1;
  const effectiveIncomingRev =
    incomingRevision ??
    (typeof payload.run.revision === "number" &&
    Number.isFinite(payload.run.revision)
      ? payload.run.revision
      : null);

  if (effectiveIncomingRev !== null && prevRevision >= 0) {
    // Strictly reject older revisions already superseded in the cache.
    if (effectiveIncomingRev < prevRevision) {
      return previous;
    }
    // At equal revision: never regress an already-terminal cached state to
    // non-terminal, and ignore duplicate non-terminal frames that add no result.
    if (effectiveIncomingRev === prevRevision) {
      const prevIsTerminal = isTerminalStatus(previous?.run?.status);
      const nextIsTerminal =
        isTerminalEvent || isTerminalStatus(payload.run.status);
      if (prevIsTerminal && !nextIsTerminal) {
        return previous;
      }
      if (!nextIsTerminal && payload.result === undefined) {
        return previous;
      }
    }
  }

  const nextObservations = Array.isArray(payload.observations)
    ? payload.observations
    : (previous?.observations ?? []);

  const nextResult =
    payload.result !== undefined
      ? payload.result
      : previous && "result" in previous
        ? previous.result
        : undefined;

  if (nextResult !== undefined) {
    return {
      run: payload.run as PaidRunDetailResponse["run"],
      observations: nextObservations,
      result: nextResult,
    };
  }

  return {
    run: payload.run as RunSummary,
    observations: nextObservations,
  };
}

/**
 * Incremental SSE frame parser handling `\r\n` and `\n` line endings,
 * multi-line `data:` blocks, comment keepalives (`: keepalive`), and arbitrary
 * chunk splits across `ReadableStream` reads.
 */
function parseSseFramesFromChunk(
  state: {
    lineBuffer: string;
    eventType: string;
    dataLines: string[];
    lastEventId: string;
  },
  chunkText: string,
  flushFinal: boolean,
): ParsedSseFrame[] {
  const frames: ParsedSseFrame[] = [];
  state.lineBuffer += chunkText;

  const dispatchCurrentFrame = () => {
    if (state.dataLines.length === 0) {
      state.eventType = "";
      return;
    }
    frames.push({
      event: state.eventType || "message",
      data: state.dataLines.join("\n"),
      id: state.lastEventId,
    });
    state.eventType = "";
    state.dataLines = [];
  };

  let newlineIdx = state.lineBuffer.indexOf("\n");
  while (newlineIdx !== -1) {
    let line = state.lineBuffer.slice(0, newlineIdx);
    state.lineBuffer = state.lineBuffer.slice(newlineIdx + 1);
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }

    if (line === "") {
      dispatchCurrentFrame();
    } else if (!line.startsWith(":")) {
      const colonIdx = line.indexOf(":");
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
      if (field === "event") {
        state.eventType = value;
      } else if (field === "data") {
        state.dataLines.push(value);
      } else if (field === "id" && !value.includes("\0")) {
        state.lastEventId = value;
      }
    }

    newlineIdx = state.lineBuffer.indexOf("\n");
  }

  if (flushFinal) {
    const trailing = state.lineBuffer.replace(/\r$/, "");
    state.lineBuffer = "";
    if (trailing && !trailing.startsWith(":")) {
      const colonIdx = trailing.indexOf(":");
      const field = colonIdx === -1 ? trailing : trailing.slice(0, colonIdx);
      let value = colonIdx === -1 ? "" : trailing.slice(colonIdx + 1);
      if (value.startsWith(" ")) {
        value = value.slice(1);
      }
      if (field === "event") {
        state.eventType = value;
      } else if (field === "data") {
        state.dataLines.push(value);
      } else if (field === "id" && !value.includes("\0")) {
        state.lastEventId = value;
      }
    }
    dispatchCurrentFrame();
  }

  return frames;
}

function isExactQueryKey(
  candidate: readonly unknown[],
  target: readonly unknown[],
): boolean {
  if (candidate.length !== target.length) return false;
  for (let i = 0; i < target.length; i += 1) {
    if (candidate[i] !== target[i]) return false;
  }
  return true;
}

function getRunRevision(detail: RunDetailResponse | undefined): number {
  return typeof detail?.run?.revision === "number" &&
    Number.isFinite(detail.run.revision)
    ? detail.run.revision
    : -1;
}

/**
 * Selects the strictly newer / more complete of two cached `RunDetailResponse`
 * snapshots so awaiting an older in-flight GET settlement can NEVER roll the
 * cache backward (Round 4 P0.1).
 */
function selectNewerRunDetail(
  a: RunDetailResponse | undefined,
  b: RunDetailResponse | undefined,
): RunDetailResponse | undefined {
  if (!a) return b;
  if (!b) return a;

  const revA = getRunRevision(a);
  const revB = getRunRevision(b);
  if (revA !== revB) {
    return revA > revB ? a : b;
  }

  const termA = isTerminalStatus(a.run.status);
  const termB = isTerminalStatus(b.run.status);
  if (termA !== termB) {
    return termA ? a : b;
  }

  const hasResultA = "result" in a && a.result !== undefined;
  const hasResultB = "result" in b && b.result !== undefined;
  if (hasResultA !== hasResultB) {
    return hasResultA ? a : b;
  }

  return a;
}

async function settleInFlightQuery(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
): Promise<void> {
  await queryClient.cancelQueries({ queryKey, exact: true });
  const existingQuery = queryClient
    .getQueryCache()
    .find({ queryKey, exact: true });
  if (existingQuery?.promise) {
    await existingQuery.promise.catch(() => undefined);
  }
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const ct = (res.headers.get("content-type") ?? "").toLowerCase();
    if (ct.includes("application/json")) {
      const body = (await res.json()) as { error?: unknown; message?: unknown };
      if (typeof body.error === "string" && body.error.trim().length > 0) {
        return body.error.trim();
      }
      if (typeof body.message === "string" && body.message.trim().length > 0) {
        return body.message.trim();
      }
    } else {
      const text = (await res.text()).trim();
      if (text) return text;
    }
  } catch {
    // ignore body read errors
  }
  return res.statusText || `SSE stream failed with status ${res.status}`;
}

/**
 * Race-free SSE subscription hook for `GET /api/runs/:id/events` (Rev 2.1 §6.3 & §8).
 *
 * Guarantees:
 * - Cookie-authenticated `fetch` SSE transport (`credentials: "include"`, zero
 *   `Authorization` header, zero query-param tokens) sending `X-Workspace-Id` on
 *   BOTH initial connection and reconnects alongside `Last-Event-ID` (P0.1).
 * - Monotonic revision ordering compared against BOTH the subscription cursor
 *   AND the cached `queryKeys.runs.detail(ws, runId)` revision, cancelling any
 *   in-flight detail GET before applying SSE updates so older fetches can NEVER
 *   clobber newer or terminal cached results (P0.2).
 * - Preserves `{ run, observations, result }` TanStack Query shape (including
 *   Layer 2 Treg `result.results` outcomes).
 * - Aborts the stream immediately on `run.completed` / `run.failed`, invokes
 *   `onTerminal`, and invalidates `projects.detail` for the bound workspace.
 * - Immediately aborts on unmount, `enabled === false`, or `workspaceId`/`runId`
 *   change so stale events can NEVER land in another workspace's query cache.
 */
export function useRunEvents(options: UseRunEventsOptions): UseRunEventsResult {
  const {
    workspaceId,
    runId,
    projectId,
    enabled = true,
    onTerminal,
    fetch: customFetch,
    reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
  } = options;

  const queryClient = useQueryClient();
  const onTerminalRef = useRef(onTerminal);
  onTerminalRef.current = onTerminal;

  const [connectionState, setConnectionState] =
    useState<RunEventsConnectionState>("idle");
  const [lastRevision, setLastRevision] = useState<number | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [isPermanentError, setIsPermanentError] = useState<boolean>(false);

  useEffect(() => {
    const cleanWorkspaceId = workspaceId?.trim() ?? "";
    const cleanRunId = runId?.trim() ?? "";

    if (!enabled || !cleanWorkspaceId || !cleanRunId) {
      setConnectionState("idle");
      setLastRevision(null);
      setLastError(null);
      setIsPermanentError(false);
      return;
    }

    // Per-subscription state isolated to `(cleanWorkspaceId, cleanRunId)`.
    let disposed = false;
    let streamClosed = false;
    let terminalHandled = false;
    let restoringCache = false;
    let lastAppliedRevision = -1;
    let lastEventIdHeader: string | null = null;
    let highestKnownDetail: RunDetailResponse | undefined;
    let attempt = 0;
    let activeAbortController: AbortController | null = null;
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    setConnectionState("connecting");
    setLastRevision(null);
    setLastError(null);
    setIsPermanentError(false);

    const url = `/api/runs/${encodeURIComponent(cleanRunId)}/events`;
    const runDetailKey = queryKeys.runs.detail(cleanWorkspaceId, cleanRunId);
    const wrappedFetch = createBrowserApiFetch(
      () => cleanWorkspaceId,
      customFetch,
      {
        hasWorkspaceOverride: true,
        workspaceOverride: cleanWorkspaceId,
      },
    );

    const abortActiveStream = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const reader = activeReader;
      activeReader = null;
      if (reader) {
        void reader.cancel().catch(() => undefined);
      }
      const ctrl = activeAbortController;
      activeAbortController = null;
      if (ctrl && !ctrl.signal.aborted) {
        ctrl.abort();
      }
    };

    const closeStreamOnly = () => {
      if (streamClosed) return;
      streamClosed = true;
      abortActiveStream();
    };

    const restoreHighestToCache = (target: RunDetailResponse) => {
      restoringCache = true;
      try {
        queryClient.setQueryData<RunDetailResponse | undefined>(
          runDetailKey,
          (current) => selectNewerRunDetail(target, current),
        );
      } finally {
        restoringCache = false;
      }
    };

    const syncCursorFromDetail = (detail: RunDetailResponse | undefined) => {
      const rev = getRunRevision(detail);
      if (rev >= 0) {
        if (rev > lastAppliedRevision) {
          lastAppliedRevision = rev;
          setLastRevision(rev);
        }
        lastEventIdHeader = String(rev);
      } else {
        lastEventIdHeader =
          lastAppliedRevision >= 0 ? String(lastAppliedRevision) : null;
      }
    };

    /**
     * Reconciles the TanStack Query cache with `highestKnownDetail` so that
     * `Last-Event-ID` is NEVER ahead of what is actually stored in cache and
     * any stale rollback is immediately repaired before reconnecting.
     */
    const reconcileCacheWithHighest = (): RunDetailResponse | undefined => {
      const current = queryClient.getQueryData<RunDetailResponse>(runDetailKey);
      const best = selectNewerRunDetail(highestKnownDetail, current);
      highestKnownDetail = best;

      if (best && best !== current) {
        restoreHighestToCache(best);
      }

      syncCursorFromDetail(best);
      return best;
    };

    const finalizeTerminal = (
      type: "run.completed" | "run.failed",
      revision: number | null,
      payload: RunEventsStreamPayload | null,
      errorText?: string,
    ) => {
      closeStreamOnly();
      setConnectionState("closed");

      if (type === "run.failed" && errorText) {
        setLastError(errorText);
      }

      if (terminalHandled) {
        return;
      }
      terminalHandled = true;

      const resolvedProjectId =
        projectId?.trim() ||
        payload?.run?.projectId?.trim() ||
        highestKnownDetail?.run?.projectId?.trim() ||
        null;
      if (resolvedProjectId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.projects
            .detail(cleanWorkspaceId, resolvedProjectId)
            .slice(0, 5),
        });
      }

      if (!payload?.run && !highestKnownDetail?.run) {
        void queryClient.invalidateQueries({ queryKey: runDetailKey });
      }

      onTerminalRef.current?.({
        type,
        workspaceId: cleanWorkspaceId,
        runId: cleanRunId,
        revision,
        payload,
      });
    };

    // Seed highestKnownDetail from any cache entry already present on mount.
    const initialCached =
      queryClient.getQueryData<RunDetailResponse>(runDetailKey);
    if (initialCached?.run) {
      highestKnownDetail = initialCached;
      syncCursorFromDetail(initialCached);
    }

    // Continuously enforce monotonic writes to `runDetailKey` via QueryCache.subscribe:
    // - Advances `highestKnownDetail` on newer external writes (e.g. completed rev 6
    //   written between SSE frames) and closes the stream if terminal.
    // - Immediately restores `highestKnownDetail` if a stale GET rolls the cache backward.
    // - Clears tracking cleanly on explicit query removal (`queryClient.clear()`).
    const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
      if (disposed || restoringCache) return;
      if (!isExactQueryKey(event.query.queryKey, runDetailKey)) return;

      if (event.type === "removed") {
        highestKnownDetail = undefined;
        lastAppliedRevision = -1;
        lastEventIdHeader = null;
        return;
      }

      if (event.type !== "updated") return;
      const incoming = event.query.state.data as RunDetailResponse | undefined;
      if (!incoming?.run) return;

      const best = selectNewerRunDetail(highestKnownDetail, incoming);
      if (best && best !== incoming) {
        // Cache was rolled backward by a stale GET or write -> restore immediately!
        restoreHighestToCache(best);
        syncCursorFromDetail(best);
        return;
      }

      if (best) {
        const wasAlreadyTerminal = isTerminalStatus(
          highestKnownDetail?.run?.status,
        );
        highestKnownDetail = best;
        syncCursorFromDetail(best);

        if (!wasAlreadyTerminal && isTerminalStatus(best.run.status)) {
          const rev = getRunRevision(best);
          const terminalType =
            best.run.status === "completed" ? "run.completed" : "run.failed";
          const terminalPayload: RunEventsStreamPayload = {
            run: best.run,
            observations: best.observations,
            revision: rev >= 0 ? rev : undefined,
            result: "result" in best ? best.result : undefined,
          };
          finalizeTerminal(
            terminalType,
            rev >= 0 ? rev : null,
            terminalPayload,
          );
        }
      }
    });

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      closeStreamOnly();
      unsubscribeCache();
    };

    const applyPayloadToCache = (
      payload: RunEventsStreamPayload,
      revision: number | null,
      isTerminalEvent: boolean,
    ) => {
      if (!payload.run) return;
      restoringCache = true;
      try {
        const merged = queryClient.setQueryData<RunDetailResponse | undefined>(
          runDetailKey,
          (prev) => {
            const baseline = selectNewerRunDetail(highestKnownDetail, prev);
            return mergeMonotonicRunDetail(
              baseline,
              payload,
              revision,
              isTerminalEvent,
            );
          },
        );
        highestKnownDetail = selectNewerRunDetail(highestKnownDetail, merged);
      } finally {
        restoringCache = false;
      }
    };

    const getCachedRevision = (): number => {
      const cached = queryClient.getQueryData<RunDetailResponse>(runDetailKey);
      return getRunRevision(selectNewerRunDetail(highestKnownDetail, cached));
    };

    /**
     * Captures the highest known pre-settlement cached detail, settles any
     * in-flight detail GET, and restores the highest detail if the settling
     * GET rolled the cache backward.
     */
    const settleAndReconcileCache = async (): Promise<boolean> => {
      const preSettlement =
        queryClient.getQueryData<RunDetailResponse>(runDetailKey);
      highestKnownDetail = selectNewerRunDetail(
        highestKnownDetail,
        preSettlement,
      );

      await settleInFlightQuery(queryClient, runDetailKey);
      if (disposed) return false;

      reconcileCacheWithHighest();
      return true;
    };

    const handleFrame = async (frame: ParsedSseFrame): Promise<boolean> => {
      if (disposed || streamClosed) return true;

      if (frame.event === "run.error") {
        const payload = parseSseJson(frame.data);
        const message =
          typeof payload?.error === "string" && payload.error.trim().length > 0
            ? payload.error
            : "Run stream reported an error.";
        setLastError(message);
        setConnectionState("error");
        return false;
      }

      if (frame.event === "run.snapshot" || frame.event === "run.progress") {
        const payload = parseSseJson(frame.data);
        if (!payload) return false;

        if (!(await settleAndReconcileCache())) {
          return true;
        }
        if (streamClosed) return true;

        const revision = extractRevision(payload, frame.id);
        const cachedRevision = getCachedRevision();
        const highWaterRevision = Math.max(lastAppliedRevision, cachedRevision);

        if (revision !== null && revision <= highWaterRevision) {
          if (highWaterRevision > lastAppliedRevision) {
            lastAppliedRevision = highWaterRevision;
            lastEventIdHeader = String(highWaterRevision);
            setLastRevision(highWaterRevision);
          }
          return false;
        }

        if (revision !== null) {
          lastAppliedRevision = revision;
          lastEventIdHeader = String(revision);
          setLastRevision(revision);
        }
        setConnectionState("open");
        applyPayloadToCache(payload, revision, false);
        return false;
      }

      if (frame.event === "run.completed" || frame.event === "run.failed") {
        const type = frame.event;
        const payload = parseSseJson(frame.data);

        if (!(await settleAndReconcileCache())) {
          return true;
        }

        const revision = extractRevision(payload, frame.id);
        const cachedRevision = getCachedRevision();
        const highWaterRevision = Math.max(lastAppliedRevision, cachedRevision);

        // Discard strictly older terminal frames; allow equal revision because
        // the server emits `run.snapshot` + terminal event at the same revision
        // when connecting to an already-terminal run (§6.3).
        if (revision !== null && revision < highWaterRevision) {
          return false;
        }

        if (revision !== null && revision >= lastAppliedRevision) {
          lastAppliedRevision = revision;
          lastEventIdHeader = String(revision);
          setLastRevision(revision);
        }

        if (payload?.run) {
          applyPayloadToCache(payload, revision, true);
        }

        finalizeTerminal(
          type,
          revision,
          payload,
          type === "run.failed" ? payload?.error : undefined,
        );
        return true;
      }

      return false;
    };

    const scheduleReconnect = (reasonMessage: string) => {
      if (disposed || streamClosed) return;

      // Reconcile cache before scheduling reconnect; never reconnect if already terminal.
      const reconciled = reconcileCacheWithHighest();
      if (isTerminalStatus(reconciled?.run?.status)) {
        closeStreamOnly();
        setConnectionState("closed");
        return;
      }

      setConnectionState("error");
      setLastError(reasonMessage);

      const delay = Math.min(
        MAX_RECONNECT_DELAY_MS,
        Math.max(0, reconnectDelayMs) * 2 ** Math.min(attempt, 4),
      );
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!disposed && !streamClosed) {
          void connect();
        }
      }, delay);
    };

    const connect = async (): Promise<void> => {
      if (disposed || streamClosed) return;

      // Reconcile cache against highestKnownDetail BEFORE reading Last-Event-ID
      // so Last-Event-ID is never ahead of what is actually in the cache.
      const reconciled = reconcileCacheWithHighest();
      if (isTerminalStatus(reconciled?.run?.status)) {
        closeStreamOnly();
        setConnectionState("closed");
        return;
      }

      const controller = new AbortController();
      activeAbortController = controller;
      setConnectionState("connecting");

      const headers = new Headers({
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
      });
      if (lastEventIdHeader !== null) {
        headers.set("Last-Event-ID", lastEventIdHeader);
      }

      let res: Response;
      try {
        res = await wrappedFetch(url, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
      } catch (err) {
        if (disposed || streamClosed || controller.signal.aborted) return;
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : "Live stream connection interrupted.";
        scheduleReconnect(message);
        return;
      }

      if (disposed || streamClosed || controller.signal.aborted) {
        return;
      }

      if (!res.ok) {
        const message = await readErrorMessage(res);
        if (disposed || streamClosed || controller.signal.aborted) return;

        // Non-retryable client/auth/selection/not-found errors fail closed.
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          closeStreamOnly();
          setIsPermanentError(true);
          setConnectionState("error");
          setLastError(message);
          return;
        }

        scheduleReconnect(message);
        return;
      }

      attempt = 0;
      setConnectionState("open");
      setLastError(null);

      if (!res.body) {
        scheduleReconnect("Live stream returned an empty body.");
        return;
      }

      const reader = res.body.getReader();
      activeReader = reader;
      const decoder = new TextDecoder("utf-8");
      const parserState = {
        lineBuffer: "",
        eventType: "",
        dataLines: [] as string[],
        lastEventId: lastEventIdHeader ?? "",
      };

      try {
        while (!disposed && !streamClosed && !controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (disposed || streamClosed || controller.signal.aborted) {
            break;
          }

          if (done) {
            const finalText = decoder.decode();
            const finalFrames = parseSseFramesFromChunk(
              parserState,
              finalText,
              true,
            );
            for (const frame of finalFrames) {
              if (await handleFrame(frame)) {
                return;
              }
            }
            break;
          }

          const chunkText = decoder.decode(value, { stream: true });
          const frames = parseSseFramesFromChunk(parserState, chunkText, false);
          for (const frame of frames) {
            if (await handleFrame(frame)) {
              return;
            }
          }
        }
      } catch (err) {
        if (disposed || streamClosed || controller.signal.aborted) {
          return;
        }
        const message =
          err instanceof Error && err.message.trim().length > 0
            ? err.message
            : "Live stream connection interrupted.";
        scheduleReconnect(message);
        return;
      } finally {
        if (activeReader === reader) {
          activeReader = null;
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore if already released
        }
      }

      // Stream ended without a terminal event: reconcile cache and reconnect
      // with X-Workspace-Id + matching Last-Event-ID.
      if (!disposed && !streamClosed && !controller.signal.aborted) {
        scheduleReconnect("Live stream disconnected. Reconnecting...");
      }
    };

    void connect();

    return () => {
      dispose();
    };
  }, [
    workspaceId,
    runId,
    projectId,
    enabled,
    queryClient,
    customFetch,
    reconnectDelayMs,
  ]);

  return {
    connectionState,
    lastRevision,
    lastError,
    isPermanentError,
  };
}
