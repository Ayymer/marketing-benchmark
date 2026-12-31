import {
  getRunDetail,
  type ObservationRecord,
  type RunSummary,
  sanitizeAgentOutput,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { getPaidRunDetail, type PaidRunDetailResponse } from "@perca/core/paid";
import { Hono } from "hono";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError } from "../http/errors.js";
import type { RunEventNotification, RunEventsHub } from "./hub.js";

export const DEFAULT_SSE_KEEPALIVE_INTERVAL_MS = 15_000;
export const DEFAULT_SSE_FALLBACK_POLL_INTERVAL_MS = 30_000;

export interface RunEventsSnapshotPayload {
  run: RunSummary | PaidRunDetailResponse["run"];
  observations: ObservationRecord[];
  revision: number;
  result?: PaidRunDetailResponse["result"];
}

export interface RunEventsRouteDeps {
  hub?: RunEventsHub;
  getHub?: () => RunEventsHub;
  getDb?: () => AppDb;
  /** Interval for `: keepalive\n\n` heartbeat frames. Defaults to `15_000` ms. */
  keepaliveIntervalMs?: number;
  /** Interval for periodic DB terminal/missed-event fallback poll. Defaults to `30_000` ms. */
  fallbackPollIntervalMs?: number;
  /**
   * Optional test-only hook invoked strictly AFTER `hub.subscribe(runId)` and
   * BEFORE the initial DB snapshot query (verifies race-window buffering).
   */
  beforeInitialSnapshot?: (runId: string) => Promise<void> | void;
  /**
   * Optional test-only hook invoked strictly AFTER the initial DB snapshot
   * query resolves and BEFORE `run.snapshot` is flushed (verifies buffered
   * notifications arriving mid-snapshot are drained cleanly).
   */
  afterInitialSnapshot?: (
    runId: string,
    snapshot: RunEventsSnapshotPayload,
  ) => Promise<void> | void;
}

const NON_NEGATIVE_INT_RE = /^\d+$/;

export function parseLastEventId(
  rawHeader: string | undefined | null,
): number | null {
  if (typeof rawHeader !== "string") return null;
  const trimmed = rawHeader.trim();
  if (!NON_NEGATIVE_INT_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed;
}

function isTerminalRunStatus(status: string): boolean {
  return status === "completed" || status === "failed";
}

function terminalEventName(status: string): "run.completed" | "run.failed" {
  return status === "completed" ? "run.completed" : "run.failed";
}

function formatSseEvent(
  eventName: string,
  id: number | string | null,
  payload: unknown,
): string {
  const sanitized = sanitizeAgentOutput(payload);
  const lines: string[] = [];
  if (id !== null && id !== undefined) {
    lines.push(`id: ${String(id)}`);
  }
  lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(sanitized)}`);
  return `${lines.join("\n")}\n\n`;
}

async function loadAuthorizedRunSnapshot(
  db: AppDb,
  workspaceId: string,
  runId: string,
): Promise<RunEventsSnapshotPayload | null> {
  const detail = await getRunDetail(db, workspaceId, runId);
  if (!detail) {
    return null;
  }

  if (detail.run.layerScope === "layer2_treg") {
    const paidDetail = await getPaidRunDetail(db, workspaceId, runId);
    if (!paidDetail) {
      return null;
    }
    return {
      run: paidDetail.run,
      observations: paidDetail.observations,
      revision: paidDetail.run.revision,
      result: paidDetail.result,
    };
  }

  return {
    run: detail.run,
    observations: detail.observations,
    revision: detail.run.revision,
  };
}

/**
 * Chained Hono router implementing the race-free SSE `LISTEN/NOTIFY` protocol
 * on `GET /api/runs/:id/events` (Rev 2.1 §6.3).
 */
export function createRunEventsRouter(deps: RunEventsRouteDeps = {}) {
  const keepaliveIntervalMs = Math.max(
    10,
    deps.keepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_INTERVAL_MS,
  );
  const fallbackPollIntervalMs = Math.max(
    10,
    deps.fallbackPollIntervalMs ?? DEFAULT_SSE_FALLBACK_POLL_INTERVAL_MS,
  );

  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  const resolveHub = (): RunEventsHub => {
    const hub = deps.hub ?? deps.getHub?.();
    if (!hub) {
      throw new HttpError(
        503,
        "SSE_UNAVAILABLE",
        "Run event stream hub is not configured.",
      );
    }
    return hub;
  };

  return new Hono<AppEnv>().get(
    "/api/runs/:id/events",
    requireCapability("workspace:read"),
    async (c) => {
      const principal = requirePrincipal(c);
      if (principal.kind !== "human") {
        throw new HttpError(
          403,
          "PAT_ROUTE_FORBIDDEN",
          "Personal access tokens cannot subscribe to human SSE run streams.",
        );
      }

      const db = resolveDb(c);
      const hub = resolveHub();
      const workspaceId = principal.workspaceId;
      const runId = c.req.param("id");
      const lastEventId = parseLastEventId(c.req.header("last-event-id"));
      const abortSignal = c.req.raw.signal;

      // Step 1: Ensure dedicated Postgres LISTEN session is active BEFORE subscribing.
      try {
        await hub.ensureListening();
      } catch (err) {
        const safeErr = sanitizeAgentOutput({
          message:
            err instanceof Error
              ? err.message
              : "Run event stream is unavailable.",
        });
        throw new HttpError(503, "SSE_UNAVAILABLE", safeErr.message);
      }

      // Mutable stream coordination state shared across subscription & ReadableStream.
      let closed = false;
      let hubClosed = false;
      let snapshotEmitted = false;
      let lastSentRevision = -1;
      let bufferedMaxRevision: number | null = null;
      let bufferedForceRefresh = false;

      let refreshInFlight = false;
      let refreshDirty = false;
      let highestPendingRevision: number | null = null;
      let forceResnapshot = false;

      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
      let fallbackPollTimer: ReturnType<typeof setInterval> | null = null;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null =
        null;

      const encoder = new TextEncoder();

      // Step 2: Register in-memory subscriber listener BEFORE querying the DB snapshot
      // so any notification emitted during the snapshot read is buffered, never lost.
      let scheduleRefreshImpl: ((force: boolean) => void) | null = null;
      let closeStreamImpl: (() => void) | null = null;

      const unsubscribe = hub.subscribe(runId, {
        onNotification: (event: RunEventNotification) => {
          if (closed) return;
          if (!snapshotEmitted) {
            bufferedMaxRevision =
              bufferedMaxRevision === null
                ? event.revision
                : Math.max(bufferedMaxRevision, event.revision);
            return;
          }
          // Discard stale revisions without touching Postgres.
          if (event.revision <= lastSentRevision) {
            return;
          }
          highestPendingRevision =
            highestPendingRevision === null
              ? event.revision
              : Math.max(highestPendingRevision, event.revision);
          scheduleRefreshImpl?.(false);
        },
        onReconnect: () => {
          if (closed) return;
          if (!snapshotEmitted) {
            bufferedForceRefresh = true;
            return;
          }
          scheduleRefreshImpl?.(true);
        },
        onClose: () => {
          hubClosed = true;
          closeStreamImpl?.();
        },
      });

      // Step 3: Read authorized DB snapshot (must belong to caller's workspace).
      let initialSnapshot: RunEventsSnapshotPayload | null;
      try {
        if (deps.beforeInitialSnapshot) {
          await deps.beforeInitialSnapshot(runId);
        }
        initialSnapshot = await loadAuthorizedRunSnapshot(
          db,
          workspaceId,
          runId,
        );
      } catch (err) {
        closed = true;
        unsubscribe();
        throw err;
      }

      if (!initialSnapshot) {
        closed = true;
        unsubscribe();
        throw new HttpError(404, "NOT_FOUND", "Run not found.");
      }

      if (deps.afterInitialSnapshot) {
        try {
          await deps.afterInitialSnapshot(runId, initialSnapshot);
        } catch (err) {
          closed = true;
          unsubscribe();
          throw err;
        }
      }

      const cleanup = () => {
        if (closed) return;
        closed = true;
        unsubscribe();
        if (keepaliveTimer !== null) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = null;
        }
        if (fallbackPollTimer !== null) {
          clearInterval(fallbackPollTimer);
          fallbackPollTimer = null;
        }
        abortSignal.removeEventListener("abort", onAbort);
        bufferedMaxRevision = null;
        highestPendingRevision = null;
        refreshDirty = false;
        forceResnapshot = false;
        scheduleRefreshImpl = null;
        closeStreamImpl = null;
      };

      const closeStream = () => {
        const ctrl = streamController;
        streamController = null;
        cleanup();
        if (ctrl) {
          try {
            ctrl.close();
          } catch {
            // Stream already closed or errored by client disconnect.
          }
        }
      };

      closeStreamImpl = closeStream;

      const sendRaw = (frame: string): boolean => {
        if (closed || !streamController) return false;
        try {
          streamController.enqueue(encoder.encode(frame));
          return true;
        } catch {
          closeStream();
          return false;
        }
      };

      const onAbort = () => {
        closeStream();
      };

      if (abortSignal.aborted || hubClosed) {
        cleanup();
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
          },
        });
      }

      const drainRefreshes = async (): Promise<void> => {
        refreshInFlight = true;
        try {
          while (!closed) {
            const shouldForce = forceResnapshot;
            const pendingRev = highestPendingRevision;

            refreshDirty = false;
            forceResnapshot = false;
            highestPendingRevision = null;

            if (
              !shouldForce &&
              (pendingRev === null || pendingRev <= lastSentRevision)
            ) {
              if (!refreshDirty) break;
              continue;
            }

            const latest = await loadAuthorizedRunSnapshot(
              db,
              workspaceId,
              runId,
            );
            if (closed) break;

            if (!latest) {
              sendRaw(
                formatSseEvent("run.failed", lastSentRevision, {
                  error: "Run not found.",
                  code: "NOT_FOUND",
                }),
              );
              closeStream();
              break;
            }

            if (latest.revision > lastSentRevision) {
              lastSentRevision = latest.revision;
              if (isTerminalRunStatus(latest.run.status)) {
                sendRaw(
                  formatSseEvent(
                    terminalEventName(latest.run.status),
                    latest.revision,
                    latest,
                  ),
                );
                closeStream();
                break;
              }
              sendRaw(formatSseEvent("run.progress", latest.revision, latest));
            } else if (isTerminalRunStatus(latest.run.status)) {
              sendRaw(
                formatSseEvent(
                  terminalEventName(latest.run.status),
                  latest.revision,
                  latest,
                ),
              );
              closeStream();
              break;
            }

            const moreWorkPending =
              refreshDirty ||
              forceResnapshot ||
              (highestPendingRevision !== null &&
                highestPendingRevision > lastSentRevision);
            if (!moreWorkPending) {
              break;
            }
          }
        } catch (err) {
          if (!closed) {
            sendRaw(
              formatSseEvent("run.error", lastSentRevision, {
                error:
                  err instanceof Error
                    ? err.message
                    : "Failed to refresh run state.",
                code: "SSE_REFRESH_ERROR",
              }),
            );
          }
        } finally {
          refreshInFlight = false;
          if (
            !closed &&
            (refreshDirty ||
              forceResnapshot ||
              (highestPendingRevision !== null &&
                highestPendingRevision > lastSentRevision))
          ) {
            scheduleRefresh(forceResnapshot);
          }
        }
      };

      const scheduleRefresh = (force: boolean) => {
        if (closed) return;
        if (force) {
          forceResnapshot = true;
        }
        if (refreshInFlight) {
          refreshDirty = true;
          return;
        }
        void drainRefreshes();
      };

      scheduleRefreshImpl = scheduleRefresh;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
          abortSignal.addEventListener("abort", onAbort, { once: true });

          if (abortSignal.aborted || hubClosed) {
            closeStream();
            return;
          }

          // Step 4: Emit initial `run.snapshot` (skipping redundant snapshot on
          // reconnect if client already holds this exact revision or newer).
          const snapshotRev = initialSnapshot.revision;
          if (lastEventId === null || snapshotRev > lastEventId) {
            if (
              !sendRaw(
                formatSseEvent("run.snapshot", snapshotRev, initialSnapshot),
              )
            ) {
              return;
            }
          }
          lastSentRevision = snapshotRev;

          // If already terminal, emit terminal event and close immediately.
          if (isTerminalRunStatus(initialSnapshot.run.status)) {
            sendRaw(
              formatSseEvent(
                terminalEventName(initialSnapshot.run.status),
                snapshotRev,
                initialSnapshot,
              ),
            );
            closeStream();
            return;
          }

          snapshotEmitted = true;

          // Step 5: Drain any notifications or reconnect signals buffered during initial snapshot.
          if (
            bufferedMaxRevision !== null &&
            bufferedMaxRevision > lastSentRevision
          ) {
            highestPendingRevision = bufferedMaxRevision;
          }
          if (
            bufferedForceRefresh ||
            (highestPendingRevision !== null &&
              highestPendingRevision > lastSentRevision)
          ) {
            const shouldForce = bufferedForceRefresh;
            bufferedForceRefresh = false;
            bufferedMaxRevision = null;
            scheduleRefresh(shouldForce);
          } else {
            bufferedMaxRevision = null;
          }

          // Step 6: Start keepalive heartbeat & periodic DB terminal check fallback.
          keepaliveTimer = setInterval(() => {
            if (!closed) {
              sendRaw(": keepalive\n\n");
            }
          }, keepaliveIntervalMs);
          keepaliveTimer.unref?.();

          fallbackPollTimer = setInterval(() => {
            if (!closed) {
              scheduleRefresh(true);
            }
          }, fallbackPollIntervalMs);
          fallbackPollTimer.unref?.();
        },
        cancel() {
          streamController = null;
          cleanup();
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    },
  );
}

export type RunEventsRouterType = ReturnType<typeof createRunEventsRouter>;
