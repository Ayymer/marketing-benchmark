import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import {
  createExternalCommsItem,
  createProject,
  createRun,
  saveBrandProfile,
  updateRunProgress,
  upsertObservation,
} from "@perca/core";
import { type AppDb, createAppDb, PERCA_MIGRATIONS_DIR } from "@perca/core/db";
import { cachedMediaAssets } from "@perca/core/db/schema";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { eq } from "drizzle-orm";
import type pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApp } from "../src/app.js";
import { seedOwner } from "../src/cli/seed-owner.js";
import {
  createMcpRouter,
  isMcpAcceptHeaderAcceptable,
  PERCHE_SERVER_INFO,
} from "../src/mcp/index.js";
import {
  assertRunEventsChannel,
  createRunEventsRouter,
  parseRunEventNotification,
  RunEventsHub,
} from "../src/sse/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_SCRIPT_PATH = path.resolve(
  __dirname,
  "../../../mcp/server.mjs",
);

const TEST_APP_BASE_URL = "https://perca.example.ch";
const WORKSPACE_A_ID = "ws-m4b-alpha";
const WORKSPACE_B_ID = "ws-m4b-beta";

interface ParsedSseFrame {
  id: string | null;
  event: string | null;
  data: unknown;
  rawData: string;
  comment: string | null;
}

class SseStreamReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private readonly queue: ParsedSseFrame[] = [];
  private ended = false;

  constructor(response: Response) {
    if (!response.body) {
      throw new Error("SSE response has no body stream.");
    }
    this.reader = response.body.getReader();
  }

  public async nextFrame(timeoutMs = 5_000): Promise<ParsedSseFrame | null> {
    if (this.queue.length > 0) {
      return this.queue.shift() ?? null;
    }
    if (this.ended) {
      return null;
    }

    const deadline = Date.now() + timeoutMs;
    while (this.queue.length === 0 && !this.ended) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for SSE frame.`,
        );
      }
      const chunk = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          const timer = setTimeout(
            () =>
              reject(
                new Error(
                  `Timed out after ${timeoutMs}ms waiting for SSE read.`,
                ),
              ),
            remaining,
          );
          timer.unref?.();
        }),
      ]);

      if (chunk.done) {
        this.ended = true;
        this.flushBuffer(true);
        break;
      }

      this.buffer += this.decoder.decode(chunk.value, { stream: true });
      this.flushBuffer(false);
    }

    return this.queue.shift() ?? null;
  }

  public async nextEvent(timeoutMs = 5_000): Promise<ParsedSseFrame | null> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out after ${timeoutMs}ms waiting for SSE event.`,
        );
      }
      const frame = await this.nextFrame(remaining);
      if (frame === null) return null;
      if (frame.event !== null) return frame;
    }
  }

  public async drainAll(timeoutMs = 5_000): Promise<ParsedSseFrame[]> {
    const frames: ParsedSseFrame[] = [];
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(50, deadline - Date.now());
      const frame = await this.nextFrame(remaining);
      if (frame === null) break;
      frames.push(frame);
    }
    return frames;
  }

  public async cancel(): Promise<void> {
    this.ended = true;
    await this.reader.cancel().catch(() => undefined);
  }

  private flushBuffer(isFinal: boolean): void {
    const normalized = this.buffer.replace(/\r\n/g, "\n");
    const parts = normalized.split("\n\n");
    this.buffer = isFinal ? "" : (parts.pop() ?? "");

    for (const block of parts) {
      const trimmed = block.trim();
      if (!trimmed) continue;

      let id: string | null = null;
      let event: string | null = null;
      let comment: string | null = null;
      const dataLines: string[] = [];

      for (const line of block.split("\n")) {
        if (line.startsWith(":")) {
          comment = line.slice(1).trim();
        } else if (line.startsWith("id:")) {
          id = line.slice(3).trim();
        } else if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trimStart());
        }
      }

      const rawData = dataLines.join("\n");
      let data: unknown = rawData;
      if (rawData) {
        try {
          data = JSON.parse(rawData);
        } catch {
          data = rawData;
        }
      }

      this.queue.push({ id, event, data, rawData, comment });
    }
  }
}

function extractCookieHeader(res: Response): string {
  const rawCookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [];
  const pairs = rawCookies
    .map((header) => header.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair));
  if (pairs.length > 0) {
    return pairs.join("; ");
  }
  const fallback = res.headers.get("set-cookie");
  return fallback ? (fallback.split(";")[0]?.trim() ?? "") : "";
}

async function signIn(
  app: ReturnType<typeof createApp>,
  email: string,
  password: string,
): Promise<string> {
  const res = await app.request("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  const cookie = extractCookieHeader(res);
  expect(cookie).toContain("better-auth.session_token=");
  return cookie;
}

async function issuePat(
  app: ReturnType<typeof createApp>,
  ownerCookie: string,
  scopes: string[],
  name = `pat-${scopes.join("-")}`,
): Promise<string> {
  const res = await app.request("/api/settings/api-keys", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: ownerCookie,
    },
    body: JSON.stringify({ name, scopes }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 15,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Condition was not satisfied within ${timeoutMs}ms.`);
}

function mustDefine<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return value;
}

async function emitPgNotify(
  pool: pg.Pool,
  channel: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await pool.query("SELECT pg_notify($1, $2)", [
    channel,
    JSON.stringify(payload),
  ]);
}

describe("Slice M4b-1 — Race-Free SSE LISTEN/NOTIFY Hub, Streamable HTTP /mcp (Perche) & mcp/server.mjs", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let channel: string;
  const activeHubs = new Set<RunEventsHub>();

  let app: ReturnType<typeof createApp>;
  let mainHub: RunEventsHub;
  let beforeInitialSnapshotHook:
    | ((runId: string) => Promise<void> | void)
    | undefined;
  let afterInitialSnapshotHook:
    | ((runId: string) => Promise<void> | void)
    | undefined;
  let keepaliveIntervalMs = 15_000;
  let fallbackPollIntervalMs = 30_000;

  let ownerACookie: string;
  let ownerBCookie: string;
  let patARead: string;
  let patADraft: string;
  let patATarif: string;
  let patAAll: string;
  let patBAll: string;

  let projectAId: string;
  let brandAId: string;
  let projectBId: string;
  let safeFetchMock: ReturnType<typeof vi.fn>;

  function trackHub(hub: RunEventsHub): RunEventsHub {
    activeHubs.add(hub);
    return hub;
  }

  function buildAppWithHub(
    hub: RunEventsHub,
    opts: {
      keepaliveMs?: number;
      fallbackPollMs?: number;
      beforeSnapshot?: (runId: string) => Promise<void> | void;
      afterSnapshot?: (runId: string) => Promise<void> | void;
    } = {},
  ) {
    return createApp({
      db,
      pool: harness.pool,
      databaseUrl: harness.connectionString,
      appBaseUrl: TEST_APP_BASE_URL,
      baseURL: TEST_APP_BASE_URL,
      authSecret: "m4b-test-auth-secret-minimum-32-chars-ok",
      safeFetch: safeFetchMock as never,
      registerRoutes(baseApp, resolvedDeps) {
        baseApp.route(
          "/",
          createRunEventsRouter({
            hub,
            getDb: resolvedDeps.getDb,
            keepaliveIntervalMs: opts.keepaliveMs ?? keepaliveIntervalMs,
            fallbackPollIntervalMs:
              opts.fallbackPollMs ?? fallbackPollIntervalMs,
            beforeInitialSnapshot: (runId) =>
              (opts.beforeSnapshot ?? beforeInitialSnapshotHook)?.(runId),
            afterInitialSnapshot: (runId) =>
              (opts.afterSnapshot ?? afterInitialSnapshotHook)?.(runId),
          }),
        );
        baseApp.route(
          "/",
          createMcpRouter({
            getDb: resolvedDeps.getDb,
            appBaseUrl: resolvedDeps.appBaseUrl,
          }),
        );
      },
    });
  }

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
    channel = harness.channel("run_events");
  }, 30_000);

  afterEach(async () => {
    beforeInitialSnapshotHook = undefined;
    afterInitialSnapshotHook = undefined;
    keepaliveIntervalMs = 15_000;
    fallbackPollIntervalMs = 30_000;

    for (const hub of [...activeHubs]) {
      await hub.close();
      activeHubs.delete(hub);
    }
  });

  afterAll(async () => {
    for (const hub of [...activeHubs]) {
      await hub.close();
      activeHubs.delete(hub);
    }
    await harness.teardown();
  }, 30_000);

  beforeEach(async () => {
    await harness.resetTables();
    safeFetchMock = vi
      .fn()
      .mockRejectedValue(
        new Error("safeFetch should never be invoked by agent drafts"),
      );

    mainHub = trackHub(
      new RunEventsHub({
        channel,
        connectClient: () => harness.createListenClient(),
        reconnectBaseDelayMs: 30,
        reconnectMaxDelayMs: 120,
      }),
    );

    app = buildAppWithHub(mainHub);

    await seedOwner(db, {
      email: "owner-a@perca.test",
      password: "PasswordA12345!",
      name: "Owner Alpha",
      workspaceId: WORKSPACE_A_ID,
      workspaceSlug: WORKSPACE_A_ID,
      workspaceName: "Alpha Workspace",
    });
    await seedOwner(db, {
      email: "owner-b@perca.test",
      password: "PasswordB12345!",
      name: "Owner Beta",
      workspaceId: WORKSPACE_B_ID,
      workspaceSlug: WORKSPACE_B_ID,
      workspaceName: "Beta Workspace",
    });

    ownerACookie = await signIn(app, "owner-a@perca.test", "PasswordA12345!");
    ownerBCookie = await signIn(app, "owner-b@perca.test", "PasswordB12345!");

    patARead = await issuePat(app, ownerACookie, ["agent:read"], "a-read");
    patADraft = await issuePat(app, ownerACookie, ["agent:draft"], "a-draft");
    patATarif = await issuePat(
      app,
      ownerACookie,
      ["agent:write_unlocked_tarif"],
      "a-tarif",
    );
    patAAll = await issuePat(
      app,
      ownerACookie,
      ["agent:read", "agent:draft", "agent:write_unlocked_tarif"],
      "a-all",
    );
    patBAll = await issuePat(
      app,
      ownerBCookie,
      ["agent:read", "agent:draft", "agent:write_unlocked_tarif"],
      "b-all",
    );

    const projectA = await createProject(db, WORKSPACE_A_ID, {
      name: "Alpha Retail Banking",
      country: "FR",
      brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
    });
    projectAId = projectA.id;
    brandAId = projectA.brands[0]?.id ?? "";

    const projectB = await createProject(db, WORKSPACE_B_ID, {
      name: "Beta Insurance Benchmark",
      country: "FR",
      brands: [{ name: "Fortuneo", domain: "fortuneo.fr" }],
    });
    projectBId = projectB.id;
  });

  // =========================================================================
  // 1. Race-Free SSE LISTEN/NOTIFY Hub & Router
  // =========================================================================

  describe("1. Race-Free SSE LISTEN/NOTIFY Hub & GET /api/runs/:id/events", () => {
    it("validates channel identifiers, parses compact <8 KB notifications safely, and closes idempotently", async () => {
      expect(assertRunEventsChannel("perca_run_events")).toBe(
        "perca_run_events",
      );
      expect(assertRunEventsChannel(channel)).toBe(channel);
      expect(() => assertRunEventsChannel("bad-channel; DROP TABLE")).toThrow();
      expect(() => assertRunEventsChannel("1starts_with_digit")).toThrow();
      expect(() => assertRunEventsChannel("a".repeat(64))).toThrow();

      expect(
        parseRunEventNotification(
          JSON.stringify({ runId: "run-1", revision: 3, status: "running" }),
        ),
      ).toEqual({ runId: "run-1", revision: 3, status: "running" });

      // Malformed & oversized payloads return null without throwing
      expect(parseRunEventNotification("not-json{")).toBeNull();
      expect(parseRunEventNotification("[]")).toBeNull();
      expect(
        parseRunEventNotification(
          JSON.stringify({ runId: "", revision: 1, status: "running" }),
        ),
      ).toBeNull();
      expect(
        parseRunEventNotification(
          JSON.stringify({ runId: "run-1", revision: -1, status: "running" }),
        ),
      ).toBeNull();
      expect(
        parseRunEventNotification(
          JSON.stringify({
            runId: "run-1",
            revision: 1,
            status: "x".repeat(8_200),
          }),
        ),
      ).toBeNull();

      await mainHub.ensureListening();
      expect(mainHub.isListening).toBe(true);
      await mainHub.close();
      await mainHub.close(); // idempotent
      expect(mainHub.isClosed).toBe(true);
      expect(mainHub.isListening).toBe(false);
    });

    it("enforces human Better Auth session (401 unauth, 403 PAT), 404 cross-workspace isolation, and zero cross-workspace event leakage", async () => {
      const runA = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "running",
        }),
        "runA",
      );
      const runB = mustDefine(
        await createRun(db, WORKSPACE_B_ID, projectBId, {
          layerScope: "layer1",
          status: "running",
        }),
        "runB",
      );

      // Unauthenticated -> 401
      const unauthRes = await app.request(`/api/runs/${runA.id}/events`);
      expect(unauthRes.status).toBe(401);

      // PAT rejected -> 403
      const patRes = await app.request(`/api/runs/${runA.id}/events`, {
        headers: { authorization: `Bearer ${patAAll}` },
      });
      expect(patRes.status).toBe(403);

      // Workspace B owner requesting Workspace A's runId -> 404 (never leaks existence)
      const crossWsRes = await app.request(`/api/runs/${runA.id}/events`, {
        headers: { cookie: ownerBCookie },
      });
      expect(crossWsRes.status).toBe(404);
      expect(mainHub.getSubscriberCount(runA.id)).toBe(0);

      // Subscribe Workspace B to runB and ensure Workspace A notifications NEVER leak into Workspace B stream
      const abortB = new AbortController();
      const resB = await app.request(`/api/runs/${runB.id}/events`, {
        headers: { cookie: ownerBCookie },
        signal: abortB.signal,
      });
      expect(resB.status).toBe(200);
      expect(resB.headers.get("content-type")).toBe(
        "text/event-stream; charset=utf-8",
      );
      expect(resB.headers.get("cache-control")).toBe("no-cache, no-transform");
      expect(resB.headers.get("connection")).toBe("keep-alive");
      expect(resB.headers.get("x-accel-buffering")).toBe("no");

      const readerB = new SseStreamReader(resB);
      const snapB = mustDefine(await readerB.nextEvent(), "snapB");
      expect(snapB.event).toBe("run.snapshot");
      expect((snapB.data as { run: { id: string } }).run.id).toBe(runB.id);

      // Emit progress on Workspace A's runA, then complete runB
      const updatedA = mustDefine(
        await updateRunProgress(db, WORKSPACE_A_ID, projectAId, runA.id, {
          status: "running",
          progress: { totalTasks: 4, completedTasks: 2 },
        }),
        "updatedA",
      );
      await emitPgNotify(harness.pool, channel, {
        runId: runA.id,
        revision: updatedA.revision,
        status: updatedA.status,
      });

      const completedB = mustDefine(
        await updateRunProgress(db, WORKSPACE_B_ID, projectBId, runB.id, {
          status: "completed",
          completedAt: new Date(),
        }),
        "completedB",
      );
      await emitPgNotify(harness.pool, channel, {
        runId: runB.id,
        revision: completedB.revision,
        status: completedB.status,
      });

      const nextB = mustDefine(await readerB.nextEvent(), "nextB");
      expect(nextB.event).toBe("run.completed");
      expect((nextB.data as { run: { id: string } }).run.id).toBe(runB.id);
      expect(await readerB.nextFrame(1_000)).toBeNull();
      expect(mainHub.getSubscriberCount(runB.id)).toBe(0);
    });

    it("buffers notifications firing in the race window between subscribe and snapshot flush without losing updates", async () => {
      const run = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "running",
          progress: { totalTasks: 5, completedTasks: 1 },
        }),
        "run",
      );

      // Inject DB write + pg_notify right AFTER initial snapshot read returns rev 0
      // and BEFORE `run.snapshot` is flushed to the stream.
      afterInitialSnapshotHook = async (hookRunId) => {
        expect(hookRunId).toBe(run.id);
        expect(mainHub.getSubscriberCount(run.id)).toBe(1);
        const updated = mustDefine(
          await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
            status: "running",
            progress: { totalTasks: 5, completedTasks: 3 },
          }),
          "updated",
        );
        await emitPgNotify(harness.pool, channel, {
          runId: run.id,
          revision: updated.revision,
          status: updated.status,
        });
        // Give Postgres NOTIFY a brief moment to arrive into the hub buffer before stream start
        await new Promise((r) => setTimeout(r, 40));
      };

      const abort = new AbortController();
      const res = await app.request(`/api/runs/${run.id}/events`, {
        headers: { cookie: ownerACookie },
        signal: abort.signal,
      });
      expect(res.status).toBe(200);

      const reader = new SseStreamReader(res);
      try {
        const snap = mustDefine(await reader.nextEvent(), "snap");
        expect(snap.event).toBe("run.snapshot");
        expect(snap.id).toBe("0");

        // Buffered rev 1 notification MUST drain immediately after snapshot
        const progress = mustDefine(await reader.nextEvent(), "progress");
        expect(progress.event).toBe("run.progress");
        expect(progress.id).toBe("1");
        expect(
          (progress.data as { run: { progress: { completedTasks: number } } })
            .run.progress.completedTasks,
        ).toBe(3);
      } finally {
        abort.abort();
        await reader.cancel();
      }
    });

    it("discards stale revisions (<= lastSentRevision) and coalesces burst notifications into minimal DB refreshes", async () => {
      const run = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "running",
        }),
        "run",
      );

      // Advance run to rev 2 before connecting
      await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
        progress: { totalTasks: 20, completedTasks: 1 },
      });
      await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
        progress: { totalTasks: 20, completedTasks: 2 },
      });

      const abort = new AbortController();
      const res = await app.request(`/api/runs/${run.id}/events`, {
        headers: { cookie: ownerACookie },
        signal: abort.signal,
      });
      const reader = new SseStreamReader(res);

      try {
        const snap = mustDefine(await reader.nextEvent(), "snap");
        expect(snap.event).toBe("run.snapshot");
        expect(snap.id).toBe("2");

        // Emit stale revisions (0, 1, 2) -> must be discarded completely
        for (const staleRev of [0, 1, 2]) {
          await emitPgNotify(harness.pool, channel, {
            runId: run.id,
            revision: staleRev,
            status: "running",
          });
        }

        // Fire a burst of 10 rapid revisions (3..12)
        let latestRev = 2;
        for (let i = 3; i <= 12; i += 1) {
          const updated = mustDefine(
            await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
              status: i === 12 ? "completed" : "running",
              progress: { totalTasks: 20, completedTasks: i },
              ...(i === 12 ? { completedAt: new Date() } : {}),
            }),
            "updated",
          );
          latestRev = updated.revision;
        }
        // Emit all 10 notifications back-to-back in one tight burst
        await Promise.all(
          Array.from({ length: 10 }, (_, idx) =>
            emitPgNotify(harness.pool, channel, {
              runId: run.id,
              revision: 3 + idx,
              status: idx === 9 ? "completed" : "running",
            }),
          ),
        );

        const remaining = await reader.drainAll(5_000);
        const events = remaining.filter((f) => f.event !== null);
        expect(events.length).toBeGreaterThanOrEqual(1);
        // Burst coalescing ensures far fewer events than the 10 notifications fired
        expect(events.length).toBeLessThanOrEqual(4);

        // Strictly monotonically increasing revisions > 2 (no stale rev <= 2 ever emitted)
        let prevRev = 2;
        for (const ev of events) {
          const rev = Number(ev.id);
          expect(rev).toBeGreaterThan(prevRev);
          prevRev = rev;
        }

        const lastEvent = events[events.length - 1];
        expect(lastEvent?.event).toBe("run.completed");
        expect(lastEvent?.id).toBe(String(latestRev));
      } finally {
        abort.abort();
        await reader.cancel();
      }
    });

    it("supports Last-Event-ID reconnect catching up missed revisions and skipping duplicate snapshot", async () => {
      const run = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "running",
        }),
        "run",
      );
      await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
        progress: { totalTasks: 5, completedTasks: 1 },
      });
      await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
        progress: { totalTasks: 5, completedTasks: 2 },
      });
      const rev3 = mustDefine(
        await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
          progress: { totalTasks: 5, completedTasks: 3 },
        }),
        "rev3",
      );
      expect(rev3.revision).toBe(3);

      // Case 1: Reconnect with Last-Event-ID: 1 while DB is at rev 3 -> receives catch-up snapshot id=3
      const abort1 = new AbortController();
      const res1 = await app.request(`/api/runs/${run.id}/events`, {
        headers: { cookie: ownerACookie, "Last-Event-ID": "1" },
        signal: abort1.signal,
      });
      const reader1 = new SseStreamReader(res1);
      try {
        const snap1 = await reader1.nextEvent();
        expect(snap1?.event).toBe("run.snapshot");
        expect(snap1?.id).toBe("3");
      } finally {
        abort1.abort();
        await reader1.cancel();
      }

      // Case 2: Reconnect with Last-Event-ID: 3 while DB is still at rev 3 -> skips duplicate snapshot,
      // waits and delivers rev 4 on live notification
      const abort2 = new AbortController();
      const res2 = await app.request(`/api/runs/${run.id}/events`, {
        headers: { cookie: ownerACookie, "Last-Event-ID": "3" },
        signal: abort2.signal,
      });
      const reader2 = new SseStreamReader(res2);
      try {
        await waitForCondition(() => mainHub.getSubscriberCount(run.id) === 1);
        const rev4 = mustDefine(
          await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
            status: "completed",
            progress: { totalTasks: 5, completedTasks: 5 },
            completedAt: new Date(),
          }),
          "rev4",
        );
        await emitPgNotify(harness.pool, channel, {
          runId: run.id,
          revision: rev4.revision,
          status: rev4.status,
        });

        const next = await reader2.nextEvent();
        expect(next?.event).toBe("run.completed");
        expect(next?.id).toBe("4");
      } finally {
        abort2.abort();
        await reader2.cancel();
      }
    });

    it("emits : keepalive heartbeats, runs periodic DB terminal fallback without NOTIFY, and immediately closes already-terminal Layer 1 & Layer 2 runs", async () => {
      // 1. Keepalive + periodic DB fallback without pg_notify
      const runningRun = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "running",
        }),
        "runningRun",
      );

      const fastApp = buildAppWithHub(mainHub, {
        keepaliveMs: 35,
        fallbackPollMs: 90,
      });

      const res = await fastApp.request(`/api/runs/${runningRun.id}/events`, {
        headers: { cookie: ownerACookie },
      });
      const reader = new SseStreamReader(res);
      const snap = await reader.nextEvent();
      expect(snap?.event).toBe("run.snapshot");

      // Wait for at least one `: keepalive` comment frame
      const keepaliveFrame = await reader.nextFrame(2_000);
      expect(keepaliveFrame?.comment).toBe("keepalive");

      // Complete run in DB WITHOUT firing pg_notify -> fallback poll detects terminal state & closes
      await updateRunProgress(db, WORKSPACE_A_ID, projectAId, runningRun.id, {
        status: "completed",
        completedAt: new Date(),
      });
      const terminalEv = await reader.nextEvent(2_000);
      expect(terminalEv?.event).toBe("run.completed");
      expect(await reader.nextFrame(1_000)).toBeNull();
      expect(mainHub.getSubscriberCount(runningRun.id)).toBe(0);

      // 2. Already-terminal Layer 1 run closes immediately
      const doneL1 = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "completed",
          completedAt: new Date(),
        }),
        "doneL1",
      );
      const doneL1Res = await app.request(`/api/runs/${doneL1.id}/events`, {
        headers: { cookie: ownerACookie },
      });
      const doneL1Frames = await new SseStreamReader(doneL1Res).drainAll(2_000);
      expect(doneL1Frames.map((f) => f.event)).toEqual([
        "run.snapshot",
        "run.completed",
      ]);
      expect(mainHub.getSubscriberCount(doneL1.id)).toBe(0);

      // 3. Already-terminal Layer 2 (`layer2_treg`) failed run includes `result` and closes immediately
      const failedL2 = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer2_treg",
          status: "failed",
          costStatus: "uncertain",
          quotedCostUsd: 0.02,
          actualCostUsd: null,
          completedAt: new Date(),
        }),
        "failedL2",
      );
      const failedL2Res = await app.request(`/api/runs/${failedL2.id}/events`, {
        headers: { cookie: ownerACookie },
      });
      const failedL2Frames = await new SseStreamReader(failedL2Res).drainAll(
        2_000,
      );
      expect(failedL2Frames.map((f) => f.event)).toEqual([
        "run.snapshot",
        "run.failed",
      ]);
      const failedPayload = failedL2Frames[1]?.data as {
        run: { status: string; layerScope: string };
        result?: { runId: string; status: string; results: unknown[] };
      };
      expect(failedPayload.run.layerScope).toBe("layer2_treg");
      expect(failedPayload.result?.runId).toBe(failedL2.id);
      expect(failedPayload.result?.status).toBe("failed");
      expect(Array.isArray(failedPayload.result?.results)).toBe(true);
    });

    it("recovers from Postgres LISTEN connection loss with automatic re-LISTEN and authoritative DB resnapshot", async () => {
      let currentBackendPid: number | null = null;
      let connectCount = 0;

      const reconnectHub = trackHub(
        new RunEventsHub({
          channel,
          reconnectBaseDelayMs: 30,
          reconnectMaxDelayMs: 100,
          connectClient: async () => {
            const client = await harness.createListenClient();
            const pidRes = await client.query<{ pid: number }>(
              "SELECT pg_backend_pid() AS pid",
            );
            currentBackendPid = pidRes.rows[0]?.pid ?? null;
            connectCount += 1;
            return client;
          },
        }),
      );

      const reconnectApp = buildAppWithHub(reconnectHub, {
        keepaliveMs: 15_000,
        fallbackPollMs: 30_000, // Long fallback so delivery MUST come from reconnect resnapshot
      });

      const run = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "running",
        }),
        "run",
      );

      const res = await reconnectApp.request(`/api/runs/${run.id}/events`, {
        headers: { cookie: ownerACookie },
      });
      const reader = new SseStreamReader(res);
      const snap = await reader.nextEvent();
      expect(snap?.event).toBe("run.snapshot");
      expect(connectCount).toBe(1);
      expect(currentBackendPid).not.toBeNull();

      // Terminate the dedicated LISTEN backend in Postgres to simulate real connection loss,
      // and update run to completed WITHOUT emitting pg_notify!
      const killedPid = currentBackendPid;
      await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
        status: "completed",
        progress: { totalTasks: 1, completedTasks: 1 },
        completedAt: new Date(),
      });
      await harness.pool.query("SELECT pg_terminate_backend($1)", [killedPid]);

      // Hub must reconnect, re-LISTEN, trigger onReconnect -> SSE performs DB resnapshot & emits run.completed!
      const completedEv = await reader.nextEvent(5_000);
      expect(completedEv?.event).toBe("run.completed");
      expect(connectCount).toBeGreaterThanOrEqual(2);
      expect(await reader.nextFrame(1_000)).toBeNull();
      expect(reconnectHub.getSubscriberCount(run.id)).toBe(0);
    });

    it("P1-Sec.1(a): resumes automatic reconnect and resnapshot after a failed ensureListening() during backoff", async () => {
      let currentBackendPid: number | null = null;
      let dbDown = false;
      let connectSuccessCount = 0;

      const failoverHub = trackHub(
        new RunEventsHub({
          channel,
          reconnectBaseDelayMs: 60,
          reconnectMaxDelayMs: 120,
          connectClient: async () => {
            if (dbDown) {
              throw new Error("Simulated Postgres failover outage");
            }
            const client = await harness.createListenClient();
            const pidRes = await client.query<{ pid: number }>(
              "SELECT pg_backend_pid() AS pid",
            );
            currentBackendPid = pidRes.rows[0]?.pid ?? null;
            connectSuccessCount += 1;
            return client;
          },
        }),
      );

      const failoverApp = buildAppWithHub(failoverHub, {
        keepaliveMs: 15_000,
        fallbackPollMs: 30_000, // Long fallback so delivery MUST come from hub auto-reconnect
      });

      const run = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "running",
        }),
        "run",
      );

      const res = await failoverApp.request(`/api/runs/${run.id}/events`, {
        headers: { cookie: ownerACookie },
      });
      expect(res.status).toBe(200);
      const reader = new SseStreamReader(res);
      const snap = await reader.nextEvent();
      expect(snap?.event).toBe("run.snapshot");
      expect(connectSuccessCount).toBe(1);
      expect(currentBackendPid).not.toBeNull();

      // Simulate DB outage: mark connectClient failing and terminate active LISTEN backend
      dbDown = true;
      await harness.pool.query("SELECT pg_terminate_backend($1)", [
        currentBackendPid,
      ]);
      await waitForCondition(() => !failoverHub.isListening);

      // While hub is in backoff, an incoming SSE request calls ensureListening() and fails with 503
      const failedSseRes = await failoverApp.request(
        `/api/runs/${run.id}/events`,
        {
          headers: { cookie: ownerACookie },
        },
      );
      expect(failedSseRes.status).toBe(503);
      expect(failoverHub.isListening).toBe(false);

      // Update run to completed while DB is still down (no NOTIFY delivered), then restore DB.
      // Do NOT call ensureListening() again — the hub MUST reconnect by itself and resnapshot!
      await updateRunProgress(db, WORKSPACE_A_ID, projectAId, run.id, {
        status: "completed",
        progress: { totalTasks: 1, completedTasks: 1 },
        completedAt: new Date(),
      });
      dbDown = false;

      const completedEv = await reader.nextEvent(5_000);
      expect(completedEv?.event).toBe("run.completed");
      expect(failoverHub.isListening).toBe(true);
      expect(connectSuccessCount).toBeGreaterThanOrEqual(2);
      expect(await reader.nextFrame(1_000)).toBeNull();
      expect(failoverHub.getSubscriberCount(run.id)).toBe(0);
    });

    it("P1-Sec.1(b): fails ensureListening() closed if client drops mid-LISTEN even when LISTEN resolves, and auto-recovers via reconnect", async () => {
      let attempt = 0;

      const midListenDropHub = trackHub(
        new RunEventsHub({
          channel,
          reconnectBaseDelayMs: 30,
          reconnectMaxDelayMs: 80,
          connectClient: async () => {
            attempt += 1;
            const client = await harness.createListenClient();
            if (attempt === 1) {
              const origQuery = client.query.bind(client);
              client.query = (async (...args: unknown[]) => {
                const sql = typeof args[0] === "string" ? args[0] : "";
                if (sql.startsWith("LISTEN ")) {
                  // Simulate 'end' firing mid-LISTEN before the query promise resolves
                  client.emit("end");
                  return { rows: [], rowCount: 0 } as never;
                }
                return origQuery(...(args as Parameters<typeof origQuery>));
              }) as typeof client.query;
            }
            return client;
          },
        }),
      );

      // ensureListening() MUST fail closed (never resolve with listening === false)
      await expect(midListenDropHub.ensureListening()).rejects.toThrow(
        /lost before LISTEN completed/i,
      );
      expect(midListenDropHub.isListening).toBe(false);

      // Hub must have automatically scheduled a reconnect and recover without another caller
      await waitForCondition(() => midListenDropHub.isListening, 5_000);
      expect(attempt).toBeGreaterThanOrEqual(2);
    });

    it("cleans up subscriber listeners immediately on client abort and sanitizes secrets in SSE payloads", async () => {
      const run = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "running",
        }),
        "run",
      );

      const leakedPat = "prc_pat_AbCdEfGhIjKlMnOpQrStUvWx1234";
      const leakedDbUrl =
        "postgresql://perca_admin:SuperSecretPgPass@db.internal:5432/perca";

      await upsertObservation(db, WORKSPACE_A_ID, projectAId, {
        runId: run.id,
        brandId: brandAId,
        capability: "homepage_messaging",
        provider: "direct_public_html",
        endpoint: "GET https://boursobank.com/",
        schemaVersion: "1.0.0",
        status: "ok",
        typedValue: {
          title: `BoursoBank debug ${leakedPat} ${leakedDbUrl}`,
          localRelPath: "/var/data/secret/file.png",
        },
        evidence: {
          signedUrl: "https://storage.example.ch/obj?X-Amz-Signature=deadbeef",
        },
      });

      const abort = new AbortController();
      const res = await app.request(`/api/runs/${run.id}/events`, {
        headers: { cookie: ownerACookie },
        signal: abort.signal,
      });
      const reader = new SseStreamReader(res);

      const snap = await reader.nextEvent();
      expect(snap?.event).toBe("run.snapshot");
      expect(snap?.rawData).not.toContain(leakedPat);
      expect(snap?.rawData).not.toContain("SuperSecretPgPass");
      expect(snap?.rawData).not.toContain("/var/data/secret/file.png");
      expect(snap?.rawData).not.toContain("deadbeef");
      expect(snap?.rawData).toContain("[REDACTED]");

      expect(mainHub.getSubscriberCount(run.id)).toBe(1);

      abort.abort();
      await reader.cancel();
      await waitForCondition(() => mainHub.getSubscriberCount(run.id) === 0);
      expect(mainHub.getSubscriberCount()).toBe(0);
    });
  });

  // =========================================================================
  // 2. Stateless Streamable HTTP /mcp (Perche Persona)
  // =========================================================================

  describe("2. Stateless Streamable HTTP /mcp (Perche Persona)", () => {
    async function postMcp(
      token: string | null,
      body: unknown,
      headers: Record<string, string> = {},
    ): Promise<Response> {
      const mergedHeaders: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      };
      if (token !== null && !("authorization" in mergedHeaders)) {
        mergedHeaders.authorization = `Bearer ${token}`;
      }
      return app.request("/mcp", {
        method: "POST",
        headers: mergedHeaders,
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
    }

    it("enforces HTTP methods (405 + Allow: POST), auth (401/403/400), Origin (403), Content-Type (415), MCP-Protocol-Version (400), Accept matrix (406), and 202 empty-body notifications", async () => {
      // GET & DELETE -> 405 + Allow: POST
      for (const method of ["GET", "DELETE"] as const) {
        const res = await app.request("/mcp", {
          method,
          headers: { authorization: `Bearer ${patAAll}` },
        });
        expect(res.status).toBe(405);
        expect(res.headers.get("allow")).toBe("POST");
      }

      // Unauthenticated POST -> 401
      const unauthRes = await postMcp(null, {
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
      });
      expect(unauthRes.status).toBe(401);

      // Human Better Auth session cookie on /mcp -> 403 (PAT required)
      const humanRes = await postMcp(
        null,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { cookie: ownerACookie },
      );
      expect(humanRes.status).toBe(403);

      // Ambiguous session cookie + PAT -> 400 AMBIGUOUS_AUTH
      const ambigRes = await postMcp(
        patAAll,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { cookie: ownerACookie },
      );
      expect(ambigRes.status).toBe(400);
      expect(((await ambigRes.json()) as { code: string }).code).toBe(
        "AMBIGUOUS_AUTH",
      );

      // Strict Origin check
      const badOriginRes = await postMcp(
        patAAll,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { origin: "https://evil.example.com" },
      );
      expect(badOriginRes.status).toBe(403);

      const nullOriginRes = await postMcp(
        patAAll,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { origin: "null" },
      );
      expect(nullOriginRes.status).toBe(403);

      const goodOriginRes = await postMcp(
        patAAll,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { origin: TEST_APP_BASE_URL },
      );
      expect(goodOriginRes.status).toBe(200);

      // Content-Type check
      const badCtRes = await postMcp(
        patAAll,
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        { "content-type": "text/plain" },
      );
      expect(badCtRes.status).toBe(415);

      const charsetCtRes = await postMcp(
        patAAll,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { "content-type": "application/json; charset=utf-8" },
      );
      expect(charsetCtRes.status).toBe(200);

      // MCP-Protocol-Version validation
      for (const supported of ["2025-06-18", "2025-03-26", "2024-11-05"]) {
        const okVerRes = await postMcp(
          patAAll,
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { "mcp-protocol-version": supported },
        );
        expect(okVerRes.status).toBe(200);
      }
      const badVerRes = await postMcp(
        patAAll,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { "mcp-protocol-version": "1999-01-01" },
      );
      expect(badVerRes.status).toBe(400);

      // Accept header matrix (§6.4)
      expect(isMcpAcceptHeaderAcceptable("application/json")).toBe(true);
      expect(isMcpAcceptHeaderAcceptable("text/event-stream")).toBe(true);
      expect(
        isMcpAcceptHeaderAcceptable("application/json, text/event-stream"),
      ).toBe(true);
      expect(isMcpAcceptHeaderAcceptable("*/*")).toBe(true);
      expect(isMcpAcceptHeaderAcceptable("application/*")).toBe(true);
      expect(isMcpAcceptHeaderAcceptable("text/plain")).toBe(false);
      expect(
        isMcpAcceptHeaderAcceptable(
          "application/json;q=0, text/event-stream;q=0",
        ),
      ).toBe(false);

      for (const accept of [
        "application/json",
        "text/event-stream",
        "application/json, text/event-stream",
        "*/*",
        "application/*",
      ]) {
        const res = await postMcp(
          patAAll,
          { jsonrpc: "2.0", id: 1, method: "ping" },
          { accept },
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("application/json");
      }

      const notAcceptableRes = await postMcp(
        patAAll,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { accept: "text/plain" },
      );
      expect(notAcceptableRes.status).toBe(406);

      // 202 Accepted empty body for JSON-RPC 2.0 notifications
      for (const method of [
        "notifications/initialized",
        "notifications/cancelled",
      ]) {
        const notifRes = await postMcp(patAAll, { jsonrpc: "2.0", method });
        expect(notifRes.status).toBe(202);
        expect(await notifRes.text()).toBe("");
      }
    });

    it("executes initialize (perca-perche), tools/list, and tools/call across all 4 tools, all 7 draft targets, PAT scopes, and brand_activation autoCacheMedia:false", async () => {
      // Seed homepage observation so branding draft has a valid citable evidenceRef
      const seedRun = mustDefine(
        await createRun(db, WORKSPACE_A_ID, projectAId, {
          layerScope: "layer1",
          status: "completed",
          completedAt: new Date(),
        }),
        "seedRun",
      );
      const obs = mustDefine(
        await upsertObservation(db, WORKSPACE_A_ID, projectAId, {
          runId: seedRun.id,
          brandId: brandAId,
          capability: "homepage_messaging",
          provider: "direct_public_html",
          endpoint: "GET https://boursobank.com/",
          schemaVersion: "1.0.0",
          status: "ok",
          evidence: {
            sourceUrl: "https://www.boursobank.com/",
            finalUrl: "https://www.boursobank.com/",
          },
          typedValue: {
            sourceUrl: "https://www.boursobank.com/",
            finalUrl: "https://www.boursobank.com/",
            title: "BoursoBank",
            h1Claims: ["La banque moins chère"],
            contentHash: "hash-m4b-hp",
          },
        }),
        "obs",
      );

      // 1. initialize -> perca-perche
      const initRes = await postMcp(patARead, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test-client", version: "1.0.0" },
        },
      });
      expect(initRes.status).toBe(200);
      const initBody = (await initRes.json()) as {
        result: {
          protocolVersion: string;
          serverInfo: { name: string; version: string };
          capabilities: { tools: { listChanged: boolean } };
        };
      };
      expect(initBody.result.protocolVersion).toBe("2025-06-18");
      expect(initBody.result.serverInfo).toEqual(PERCHE_SERVER_INFO);
      expect(initBody.result.capabilities.tools.listChanged).toBe(false);

      // 2. tools/list -> exact 4 tools
      const listRes = await postMcp(patARead, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      const listBody = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listBody.result.tools.map((t) => t.name)).toEqual([
        "list_projects",
        "get_brand_context",
        "list_library_items",
        "submit_cited_draft",
      ]);

      // 3. list_projects (agent:read)
      const projRes = await postMcp(patARead, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      });
      const projBody = (await projRes.json()) as {
        result: {
          isError: boolean;
          structuredContent: { projects: Array<{ id: string }> };
          content: Array<{ text: string }>;
        };
      };
      expect(projBody.result.isError).toBe(false);
      expect(projBody.result.structuredContent.projects).toHaveLength(1);
      expect(projBody.result.structuredContent.projects[0]?.id).toBe(
        projectAId,
      );

      // 4. get_brand_context (agent:read)
      const ctxRes = await postMcp(patARead, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "get_brand_context",
          arguments: { projectId: projectAId, brandId: brandAId },
        },
      });
      const ctxBody = (await ctxRes.json()) as {
        result: {
          isError: boolean;
          structuredContent: {
            brand: { domain: string };
            branding: { snapshotFingerprint: string };
          };
        };
      };
      expect(ctxBody.result.isError).toBe(false);
      expect(ctxBody.result.structuredContent.brand.domain).toBe(
        "boursobank.com",
      );

      // 5. agent:read CANNOT submit drafts
      const readDeniedRes = await postMcp(patARead, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "external_comms",
            payload: { title: "Blocked under read scope", category: "press" },
            citations: [
              { label: "Les Echos", url: "https://www.lesechos.fr/read-deny" },
            ],
          },
        },
      });
      const readDeniedBody = (await readDeniedRes.json()) as {
        result: { isError: boolean; structuredContent: { code: string } };
      };
      expect(readDeniedBody.result.isError).toBe(true);
      expect(readDeniedBody.result.structuredContent.code).toBe(
        "FORBIDDEN_SCOPE",
      );

      // 6. submit_cited_draft — all 5 standard draft targets under `agent:draft`
      // 6a. external_comms
      const extRes = await postMcp(patADraft, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "external_comms",
            actor: "human", // Must be ignored — actor derived from PAT!
            payload: {
              title: "BoursoBank Press Milestone",
              category: "press",
              sentiment: "positive",
              summary: "7M customers reached.",
            },
            citations: [
              { label: "Les Echos", url: "https://www.lesechos.fr/m4b-press" },
            ],
          },
        },
      });
      const extBody = (await extRes.json()) as {
        result: {
          isError: boolean;
          structuredContent: {
            target: string;
            action: string;
            draft: { createdBy: string; status: string };
          };
        };
      };
      expect(extBody.result.isError).toBe(false);
      expect(extBody.result.structuredContent.draft.createdBy).toBe("agent");
      expect(extBody.result.structuredContent.draft.status).toBe("draft");

      // 6b. security_incidents
      const secRes = await postMcp(patADraft, {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "security_incidents",
            payload: {
              title: "Brief App Login Latency",
              category: "outage",
              severity: "medium",
              summary: "Resolved in 20 minutes.",
            },
            citations: [
              {
                label: "Status Page",
                url: "https://status.boursobank.com/incident-1",
              },
            ],
          },
        },
      });
      expect(
        ((await secRes.json()) as { result: { isError: boolean } }).result
          .isError,
      ).toBe(false);

      // Verify list_library_items returns both libraries via MCP
      const listExtRes = await postMcp(patARead, {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "list_library_items",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            library: "external_comms",
            status: "draft",
          },
        },
      });
      const listExtBody = (await listExtRes.json()) as {
        result: {
          isError: boolean;
          structuredContent: { items: Array<{ title: string }> };
        };
      };
      expect(listExtBody.result.isError).toBe(false);
      expect(listExtBody.result.structuredContent.items).toHaveLength(1);
      expect(listExtBody.result.structuredContent.items[0]?.title).toBe(
        "BoursoBank Press Milestone",
      );

      const listSecRes = await postMcp(patARead, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "list_library_items",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            library: "security_incidents",
            severity: "medium",
          },
        },
      });
      const listSecBody = (await listSecRes.json()) as {
        result: {
          isError: boolean;
          structuredContent: { items: Array<{ title: string }> };
        };
      };
      expect(listSecBody.result.isError).toBe(false);
      expect(listSecBody.result.structuredContent.items).toHaveLength(1);

      // 6c. offer
      const offerRes = await postMcp(patADraft, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "offer",
            payload: {
              title: "Welcome Bonus 150 EUR",
              priceSummary: "0 EUR/month",
            },
            citations: [
              {
                label: "Offer Page",
                url: "https://www.boursobank.com/banque/compte-bancaire",
              },
            ],
          },
        },
      });
      expect(
        ((await offerRes.json()) as { result: { isError: boolean } }).result
          .isError,
      ).toBe(false);

      // 6d. branding (fetch fresh snapshotFingerprint first)
      const freshCtxRes = await postMcp(patARead, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "get_brand_context",
          arguments: { projectId: projectAId, brandId: brandAId },
        },
      });
      const freshFp = (
        (await freshCtxRes.json()) as {
          result: {
            structuredContent: { branding: { snapshotFingerprint: string } };
          };
        }
      ).result.structuredContent.branding.snapshotFingerprint;

      const brandingRes = await postMcp(patADraft, {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "branding",
            payload: {
              baseSnapshotFingerprint: freshFp,
              proposedProfile: {
                toneOfVoice: "Direct, transparent digital-first tone.",
              },
            },
            citations: [
              {
                field: "toneOfVoice",
                evidenceRef: `homepage:${obs.observation.id}`,
                label: "Homepage",
                url: "https://www.boursobank.com/",
              },
            ],
          },
        },
      });
      expect(
        ((await brandingRes.json()) as { result: { isError: boolean } }).result
          .isError,
      ).toBe(false);

      // 6e. brand_activation — MUST enforce autoCacheMedia: false (0 cached media & 0 safeFetch calls)
      const activationRes = await postMcp(patADraft, {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "brand_activation",
            payload: {
              name: "Spring TV Spot",
              channel: "tv_cinema",
              confidenceScore: 85,
              keyMessage: "Zero hidden banking fees",
              imageUrls: ["https://cdn.boursobank.com/creative-hero.jpg"],
              videoUrl: "https://cdn.boursobank.com/spot.mp4",
            },
            citations: [
              {
                label: "CB News",
                url: "https://www.cbnews.fr/boursobank-tv-campaign",
              },
            ],
          },
        },
      });
      const activationBody = (await activationRes.json()) as {
        result: { isError: boolean; structuredContent: { target: string } };
      };
      expect(activationBody.result.isError).toBe(false);
      expect(activationBody.result.structuredContent.target).toBe(
        "brand_activation",
      );
      expect(safeFetchMock).not.toHaveBeenCalled();
      const mediaRows = await db
        .select()
        .from(cachedMediaAssets)
        .where(eq(cachedMediaAssets.workspaceId, WORKSPACE_A_ID));
      expect(mediaRows).toHaveLength(0);

      // 7. `tarif` & `client_pool` — rejected under `agent:draft`, allowed under opt-in `agent:write_unlocked_tarif`
      const tarifDeniedRes = await postMcp(patADraft, {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "tarif",
            payload: { offerName: "Ultim 2026", annualCardFeeEur: 0 },
            citations: [
              {
                label: "Brochure Tarifaire",
                url: "https://www.boursobank.com/tarifs.pdf",
              },
            ],
          },
        },
      });
      const tarifDeniedBody = (await tarifDeniedRes.json()) as {
        result: { isError: boolean; structuredContent: { code: string } };
      };
      expect(tarifDeniedBody.result.isError).toBe(true);
      expect(tarifDeniedBody.result.structuredContent.code).toBe(
        "FORBIDDEN_SCOPE",
      );

      const tarifOkRes = await postMcp(patATarif, {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "tarif",
            payload: {
              offerName: "Ultim 2026",
              annualCardFeeEur: 0,
              monthlySubscriptionEur: 0,
            },
            citations: [
              {
                label: "Brochure Tarifaire",
                url: "https://www.boursobank.com/tarifs.pdf",
              },
            ],
          },
        },
      });
      expect(
        ((await tarifOkRes.json()) as { result: { isError: boolean } }).result
          .isError,
      ).toBe(false);

      const poolDeniedRes = await postMcp(patADraft, {
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "client_pool",
            payload: {
              confidence: "medium",
              personaMix: {
                everyday_digital_pct: 60,
                frequent_traveler_pct: 40,
              },
            },
            citations: [
              {
                label: "Annual Report",
                url: "https://www.boursobank.com/rapport-annuel",
              },
            ],
          },
        },
      });
      const poolDeniedBody = (await poolDeniedRes.json()) as {
        result: { isError: boolean; structuredContent: { code: string } };
      };
      expect(poolDeniedBody.result.isError).toBe(true);
      expect(poolDeniedBody.result.structuredContent.code).toBe(
        "FORBIDDEN_SCOPE",
      );

      const poolOkRes = await postMcp(patATarif, {
        jsonrpc: "2.0",
        id: 17,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "client_pool",
            payload: {
              confidence: "medium",
              personaMix: {
                everyday_digital_pct: 60,
                frequent_traveler_pct: 40,
              },
            },
            citations: [
              {
                label: "Annual Report",
                url: "https://www.boursobank.com/rapport-annuel",
              },
            ],
          },
        },
      });
      expect(
        ((await poolOkRes.json()) as { result: { isError: boolean } }).result
          .isError,
      ).toBe(false);
    });

    it("enforces cross-workspace isolation and expanded sanitizeAgentOutput() across content[].text, structuredContent, and errors", async () => {
      // Seed sensitive secrets in Workspace A brand profile & locked external comms item
      const secretPat = "prc_pat_LeakSecretToken9876543210abcd";
      const secretOpenAi = "sk-proj-LeakedOpenAiKey0123456789abcdef";
      const secretDbUrl =
        "postgres://admin:UltraSecretDbPass@pg.internal:5432/perca";
      const secretSignedUrl =
        "https://ceph.infomaniak.ch/bucket/key.mp4?X-Amz-Signature=abcdef1234567890&X-Amz-Credential=AKIASECRET";
      const secretAuthEnv = "BETTER_AUTH_SECRET=super_secret_auth_value_99999";

      await saveBrandProfile(db, WORKSPACE_A_ID, projectAId, brandAId, {
        editorialNotes: [
          secretPat,
          secretOpenAi,
          secretDbUrl,
          secretSignedUrl,
          secretAuthEnv,
        ].join(" | "),
        autoLockEditedFields: false,
      });

      const lockedItem = mustDefine(
        await createExternalCommsItem(
          db,
          WORKSPACE_A_ID,
          projectAId,
          brandAId,
          {
            title: "Human Locked Press Item",
            category: "press",
            summary: `Contains ${secretPat} and ${secretDbUrl}`,
            status: "published",
            humanLocked: true,
          },
          { actor: "human" },
        ),
        "lockedItem",
      );

      // 1. Cross-workspace isolation: Workspace B PAT cannot see or mutate Workspace A
      const wsBProjectsRes = await postMcp(patBAll, {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_projects", arguments: {} },
      });
      const wsBProjects = (
        (await wsBProjectsRes.json()) as {
          result: { structuredContent: { projects: Array<{ id: string }> } };
        }
      ).result.structuredContent.projects;
      expect(wsBProjects.map((p) => p.id)).toEqual([projectBId]);

      const wsBCrossCtxRes = await postMcp(patBAll, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "get_brand_context",
          arguments: { projectId: projectAId, brandId: brandAId },
        },
      });
      const wsBCrossCtx = (await wsBCrossCtxRes.json()) as {
        result: { isError: boolean; structuredContent: { status: number } };
      };
      expect(wsBCrossCtx.result.isError).toBe(true);
      expect(wsBCrossCtx.result.structuredContent.status).toBe(404);

      const wsBCrossDraftRes = await postMcp(patBAll, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "external_comms",
            payload: { title: "Cross-tenant attack" },
            citations: [{ label: "Src", url: "https://example.com/a" }],
          },
        },
      });
      expect(
        (
          (await wsBCrossDraftRes.json()) as {
            result: { structuredContent: { status: number } };
          }
        ).result.structuredContent.status,
      ).toBe(404);

      // 2. Sanitizer verification on content[].text & structuredContent
      const ctxRes = await postMcp(patAAll, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "get_brand_context",
          arguments: { projectId: projectAId, brandId: brandAId },
        },
      });
      const ctxBody = (await ctxRes.json()) as {
        result: {
          content: Array<{ text: string }>;
          structuredContent: unknown;
        };
      };
      const textOut = ctxBody.result.content[0]?.text ?? "";
      const structuredOut = JSON.stringify(ctxBody.result.structuredContent);

      for (const forbidden of [
        secretPat,
        secretOpenAi,
        "UltraSecretDbPass",
        "abcdef1234567890",
        "AKIASECRET",
        "super_secret_auth_value_99999",
      ]) {
        expect(textOut).not.toContain(forbidden);
        expect(structuredOut).not.toContain(forbidden);
      }
      expect(textOut).toContain("[REDACTED]");
      expect(structuredOut).toContain("[REDACTED]");

      // 3. Sanitizer verification on tool errors (human-locked 409 + echoing sensitive input)
      const errRes = await postMcp(patAAll, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: projectAId,
            brandId: brandAId,
            target: "external_comms",
            itemId: lockedItem.id,
            payload: { title: `Try overwrite ${secretPat}` },
            citations: [
              {
                label: `Leak ${secretPat} /Users/alice/private/key.pem`,
                url: "javascript:alert(1)",
              },
            ],
          },
        },
      });
      const errRaw = await errRes.text();
      expect(errRaw).not.toContain(secretPat);
      expect(errRaw).not.toContain("/Users/alice/private/key.pem");
      const errJson = JSON.parse(errRaw) as {
        result: { isError: boolean; content: Array<{ text: string }> };
      };
      expect(errJson.result.isError).toBe(true);
    });
  });

  // =========================================================================
  // 3. mcp/server.mjs Stdio Bridge Against Live Local Hono Server + HTTPS Guard
  // =========================================================================

  describe("3. mcp/server.mjs Stdio Parity Against Live Hono Server & Remote HTTPS Guard", () => {
    it("routes list_projects, get_brand_context, submit_cited_draft, and list_library_items (/api/agent/.../libraries/:library) with PERCA_API_KEY and zero x-benchmark-actor header", async () => {
      const observedRequests: Array<{
        method: string;
        pathname: string;
        hasAuthBearer: boolean;
        hasSpoofableActor: boolean;
      }> = [];

      const liveServer = serve({
        fetch: async (request) => {
          const parsedUrl = new URL(request.url);
          observedRequests.push({
            method: request.method,
            pathname: parsedUrl.pathname,
            hasAuthBearer: Boolean(
              request.headers.get("authorization")?.startsWith("Bearer "),
            ),
            hasSpoofableActor: request.headers.has("x-benchmark-actor"),
          });
          return app.fetch(request);
        },
        port: 0,
        hostname: "127.0.0.1",
      });

      await new Promise<void>((resolve) => {
        if (liveServer.listening) {
          resolve();
          return;
        }
        liveServer.once("listening", () => resolve());
      });

      const addr = liveServer.address() as AddressInfo;
      const apiUrl = `http://127.0.0.1:${addr.port}`;

      const child = spawn(process.execPath, [MCP_SERVER_SCRIPT_PATH], {
        env: {
          ...process.env,
          BENCHMARK_API_URL: apiUrl,
          PERCA_API_KEY: patAAll,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });

      const rl = readline.createInterface({ input: child.stdout });
      const waiters: Array<(line: string) => void> = [];
      const buffered: string[] = [];
      rl.on("line", (line) => {
        const w = waiters.shift();
        if (w) w(line);
        else buffered.push(line);
      });

      const nextMsg = (): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Timed out waiting for stdio MCP response")),
            5_000,
          );
          const finish = (line: string) => {
            clearTimeout(timer);
            resolve(JSON.parse(line) as Record<string, unknown>);
          };
          if (buffered.length > 0) {
            finish(buffered.shift() ?? "");
          } else {
            waiters.push(finish);
          }
        });

      const send = (msg: Record<string, unknown>) => {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
      };

      try {
        // 1. initialize (keeps legacy name marketing-benchmark-mcp)
        send({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {} },
        });
        const initRes = await nextMsg();
        expect(
          (initRes.result as { serverInfo: { name: string } }).serverInfo.name,
        ).toBe("marketing-benchmark-mcp");

        // 2. list_projects
        send({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "list_projects", arguments: {} },
        });
        const projRes = await nextMsg();
        const projResult = projRes.result as {
          isError: boolean;
          structuredContent: { projects: Array<{ id: string }> };
        };
        expect(projResult.isError).toBe(false);
        expect(projResult.structuredContent.projects[0]?.id).toBe(projectAId);

        // 3. get_brand_context
        send({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "get_brand_context",
            arguments: { projectId: projectAId, brandId: brandAId },
          },
        });
        const ctxRes = await nextMsg();
        const ctxResult = ctxRes.result as {
          isError: boolean;
          structuredContent: { brand: { domain: string } };
        };
        expect(ctxResult.isError).toBe(false);
        expect(ctxResult.structuredContent.brand.domain).toBe("boursobank.com");

        // 4. submit_cited_draft
        send({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "submit_cited_draft",
            arguments: {
              projectId: projectAId,
              brandId: brandAId,
              target: "external_comms",
              payload: {
                title: "Stdio Hono Draft",
                category: "press",
                sentiment: "positive",
              },
              citations: [
                { label: "Press", url: "https://www.lesechos.fr/stdio-hono" },
              ],
            },
          },
        });
        const draftRes = await nextMsg();
        expect((draftRes.result as { isError: boolean }).isError).toBe(false);

        // 5. list_library_items -> MUST hit /api/agent/.../libraries/external_comms
        send({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "list_library_items",
            arguments: {
              projectId: projectAId,
              brandId: brandAId,
              library: "external_comms",
              status: "draft",
            },
          },
        });
        const libRes = await nextMsg();
        const libResult = libRes.result as {
          isError: boolean;
          structuredContent: {
            library: string;
            items: Array<{ title: string }>;
          };
        };
        expect(libResult.isError).toBe(false);
        expect(libResult.structuredContent.library).toBe("external_comms");
        expect(libResult.structuredContent.items).toHaveLength(1);
        expect(libResult.structuredContent.items[0]?.title).toBe(
          "Stdio Hono Draft",
        );

        // Assert every request used Bearer auth, NEVER sent x-benchmark-actor,
        // and NEVER called human-only /api/projects/... routes!
        expect(observedRequests.length).toBe(4);
        for (const req of observedRequests) {
          expect(req.hasAuthBearer).toBe(true);
          expect(req.hasSpoofableActor).toBe(false);
          expect(req.pathname.startsWith("/api/agent/")).toBe(true);
        }
        expect(
          observedRequests.some(
            (r) =>
              r.pathname ===
              `/api/agent/projects/${projectAId}/brands/${brandAId}/libraries/external_comms`,
          ),
        ).toBe(true);
      } finally {
        rl.close();
        child.stdin.end();
        child.kill();
        await new Promise<void>((resolve) => liveServer.close(() => resolve()));
      }
    });

    it("refuses plaintext http:// for non-loopback origins when PERCA_API_KEY or BENCHMARK_API_KEY is set, while permitting https:// remote and http:// loopback", async () => {
      const runStartup = (envOverrides: Record<string, string>) =>
        new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
          delete cleanEnv.PERCA_API_KEY;
          delete cleanEnv.BENCHMARK_API_KEY;
          delete cleanEnv.BENCHMARK_API_URL;
          delete cleanEnv.BENCHMARK_ALLOW_REMOTE;

          const proc = spawn(process.execPath, [MCP_SERVER_SCRIPT_PATH], {
            env: { ...cleanEnv, ...envOverrides },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stderr = "";
          proc.stderr.on("data", (d) => {
            stderr += d.toString("utf8");
          });
          proc.on("exit", (code) => resolve({ code, stderr }));
        });

      const percaHttpRemote = await runStartup({
        BENCHMARK_API_URL: "http://remote.example.com",
        BENCHMARK_ALLOW_REMOTE: "1",
        PERCA_API_KEY: "prc_pat_TestRemoteHttpsGuard12345678",
      });
      expect(percaHttpRemote.code).toBe(1);
      expect(percaHttpRemote.stderr).toContain("https://");

      const legacyKeyHttpRemote = await runStartup({
        BENCHMARK_API_URL: "http://remote.example.com",
        BENCHMARK_ALLOW_REMOTE: "1",
        BENCHMARK_API_KEY: "prc_pat_TestLegacyRemoteGuard12345678",
      });
      expect(legacyKeyHttpRemote.code).toBe(1);
      expect(legacyKeyHttpRemote.stderr).toContain("https://");

      // Programmatic check via imported normalizeApiBaseUrl
      const mcpUrl = pathToFileURL(MCP_SERVER_SCRIPT_PATH).href;
      const mcpMod = (await import(mcpUrl)) as {
        normalizeApiBaseUrl: (
          url: string,
          opts?: { allowRemote?: boolean; apiKey?: string },
        ) => string;
      };

      expect(() =>
        mcpMod.normalizeApiBaseUrl("http://remote.example.com", {
          allowRemote: true,
          apiKey: "prc_pat_SecretKey1234567890",
        }),
      ).toThrow(/https:\/\//);

      expect(
        mcpMod.normalizeApiBaseUrl("https://remote.example.com", {
          allowRemote: true,
          apiKey: "prc_pat_SecretKey1234567890",
        }),
      ).toBe("https://remote.example.com");

      expect(
        mcpMod.normalizeApiBaseUrl("http://127.0.0.1:3001", {
          allowRemote: false,
          apiKey: "prc_pat_SecretKey1234567890",
        }),
      ).toBe("http://127.0.0.1:3001");
    });
  });
});
