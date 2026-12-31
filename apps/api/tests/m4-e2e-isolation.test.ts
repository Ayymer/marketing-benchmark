import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import {
  type CollectorSafeFetchFn,
  createInMemoryStorageProvider,
  createRun,
  getRunDetail,
  type SafeFetchPort,
  type SafeFetchResult,
  type UrlValidatorPort,
} from "@perca/core";
import { type AppDb, createAppDb, PERCA_MIGRATIONS_DIR } from "@perca/core/db";
import { cachedMediaAssets, runs } from "@perca/core/db/schema";
import {
  PERCHE_MCP_TOOLS as CORE_PERCHE_MCP_TOOLS,
  executePercheMcpTool as coreExecutePercheMcpTool,
} from "@perca/core/mcp";
import { SsrfBlockedError } from "@perca/core/net";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { eq } from "drizzle-orm";
import { hc } from "hono/client";
import type PgBoss from "pg-boss";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
} from "vitest";
import { type AppType, createApp } from "../src/app.js";
import { seedOwner } from "../src/cli/seed-owner.js";
import {
  DEFAULT_MCP_BODY_LIMIT_BYTES,
  PERCHE_SERVER_INFO,
} from "../src/mcp/index.js";
import {
  PERCHE_MCP_TOOLS as API_PERCHE_MCP_TOOLS,
  executePercheMcpTool as apiExecutePercheMcpTool,
} from "../src/mcp/tools.js";
import { RunEventsHub } from "../src/sse/index.js";
import {
  createApiProducerBoss,
  createWorkerRuntime,
  enqueueReconcileStaleJob,
  QUEUE_LAYER1_RUN,
  QUEUE_MEDIA_CACHE,
  QUEUE_RUNS_RECONCILE_STALE,
  resolveJobTimeoutMs,
  WORKER_QUEUE_SPECS,
  type WorkerRuntime,
} from "../src/worker/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER_SCRIPT_PATH = path.resolve(
  __dirname,
  "../../../mcp/server.mjs",
);

const WORKSPACE_A_ID = "ws-m4-e2e-alpha";
const WORKSPACE_B_ID = "ws-m4-e2e-beta";
const TEST_APP_BASE_URL = "https://perca-e2e.example.ch";

// Minimal valid 1x1 PNG binary for offline media.cache tests
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);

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

  public async nextFrame(timeoutMs = 15_000): Promise<ParsedSseFrame | null> {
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

  public async drainEvents(timeoutMs = 15_000): Promise<ParsedSseFrame[]> {
    const events: ParsedSseFrame[] = [];
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = Math.max(50, deadline - Date.now());
      const frame = await this.nextFrame(remaining);
      if (frame === null) break;
      if (frame.event !== null) {
        events.push(frame);
      }
    }
    return events;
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

function mustDefine<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined.`);
  }
  return value;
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
  name: string,
): Promise<string> {
  const res = await app.request("/api/settings/api-keys", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: ownerCookie },
    body: JSON.stringify({ name, scopes }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { token: string };
  return body.token;
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 12_000,
  pollMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Condition was not satisfied within ${timeoutMs}ms.`);
}

async function waitForBossJobState(
  boss: PgBoss,
  queueName: string,
  jobId: string,
  states: ReadonlyArray<PgBoss.JobWithMetadata["state"]>,
  timeoutMs = 12_000,
): Promise<PgBoss.JobWithMetadata<unknown>> {
  let lastJob: PgBoss.JobWithMetadata<unknown> | null = null;
  await waitForCondition(async () => {
    lastJob = await boss.getJobById(queueName, jobId, { includeArchive: true });
    return lastJob !== null && states.includes(lastJob.state);
  }, timeoutMs);
  if (!lastJob) {
    throw new Error(`Job ${queueName}/${jobId} not found.`);
  }
  return lastJob;
}

function createOfflineSafeFetch(
  delayMs = 15,
): SafeFetchPort & CollectorSafeFetchFn {
  return async (url, options): Promise<SafeFetchResult> => {
    if (options?.signal?.aborted) {
      return {
        ok: false,
        status: 0,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: null,
        headers: {},
        byteLength: 0,
        truncated: false,
        text: "",
        isBinary: false,
        wafSignals: [],
        latencyMs: 1,
        ssrfBlocked: false,
        errorCode: "ABORTED" as const,
        error: "Request aborted",
      };
    }

    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }

    if (url.endsWith(".png")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "image/png",
        headers: { "content-type": "image/png" },
        byteLength: TINY_PNG.byteLength,
        truncated: false,
        text: "",
        buffer: TINY_PNG,
        isBinary: true,
        wafSignals: [],
        latencyMs: 2,
        ssrfBlocked: false,
      };
    }

    if (url.includes("recherche-entreprises.api.gouv.fr")) {
      const isBeta = url.toLowerCase().includes("betabank");
      const name = isBeta ? "BETABANK SA" : "ALPHABANK SA";
      const siren = isBeta ? "598765432" : "512345678";
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/json",
        headers: { "content-type": "application/json" },
        byteLength: 120,
        truncated: false,
        text: JSON.stringify({
          total_results: 1,
          results: [
            {
              siren,
              nom_complet: name,
              nom_raison_sociale: name,
              etat_administratif: "A",
              nature_juridique: "5599",
              categorie_entreprise: "GE",
            },
          ],
        }),
        isBinary: false,
        wafSignals: [],
        latencyMs: 2,
        ssrfBlocked: false,
      };
    }

    if (url.includes("itunes.apple.com")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/json",
        headers: { "content-type": "application/json" },
        byteLength: 64,
        truncated: false,
        text: JSON.stringify({ resultCount: 0, results: [] }),
        isBinary: false,
        wafSignals: [],
        latencyMs: 2,
        ssrfBlocked: false,
      };
    }

    const brandLabel = url.toLowerCase().includes("betabank")
      ? "BetaBank"
      : "AlphaBank";
    const html = `<!doctype html>
<html>
<head><title>${brandLabel} — Banque en ligne 0 €</title></head>
<body>
  <h1>${brandLabel} — Compte bancaire moderne</h1>
  <a class="cta" href="/tarifs">Voir nos tarifs ${brandLabel}</a>
</body>
</html>`;

    return {
      ok: true,
      status: 200,
      finalUrl: url,
      redirected: false,
      redirectChain: [],
      contentType: "text/html; charset=utf-8",
      headers: { "content-type": "text/html; charset=utf-8" },
      byteLength: Buffer.byteLength(html, "utf8"),
      truncated: false,
      text: html,
      isBinary: false,
      wafSignals: [],
      latencyMs: 2,
      ssrfBlocked: false,
    };
  };
}

const OFFLINE_DNS = {
  async resolveTxt() {
    return [["v=spf1 include:_spf.google.com -all"]];
  },
  async resolveMx() {
    return [{ exchange: "mx.offline-bank.example", priority: 10 }];
  },
  async resolveNs() {
    return ["ns1.cloudflare.com"];
  },
  async resolveCname() {
    throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
  },
};

function makeOfflineUrlValidator(): UrlValidatorPort {
  return {
    async validatePublicUrl(rawUrl: string) {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new SsrfBlockedError(rawUrl, "Unsupported protocol");
      }
      if (parsed.username || parsed.password) {
        throw new SsrfBlockedError(rawUrl, "Embedded credentials forbidden");
      }
      const host = parsed.hostname.toLowerCase();
      if (
        host === "localhost" ||
        host === "127.0.0.1" ||
        host === "::1" ||
        host.startsWith("169.254.") ||
        host.startsWith("10.") ||
        host.startsWith("192.168.") ||
        host.endsWith(".internal")
      ) {
        throw new SsrfBlockedError(rawUrl, `Private host blocked: ${host}`);
      }
      return { href: parsed.href };
    },
  };
}

async function mcpPost(
  app: ReturnType<typeof createApp>,
  patToken: string,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  return app.request("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${patToken}`,
      "content-type": "application/json",
      accept: "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  });
}

describe("Slice M4-2 — Integrated App + Worker + SSE + /mcp + Cross-Workspace Isolation Gate", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let channel: string;

  let workerRuntime: WorkerRuntime | null = null;
  let producerBoss: PgBoss | null = null;
  let runEventsHub: RunEventsHub | null = null;

  const extraHubs = new Set<RunEventsHub>();
  const extraServers = new Set<ReturnType<typeof serve>>();

  let app: ReturnType<typeof createApp>;
  let storage: ReturnType<typeof createInMemoryStorageProvider>;
  let ownerACookie: string;
  let ownerBCookie: string;
  let patAAll: string;
  let patBAll: string;
  let projectAId: string;
  let brandAId: string;
  let projectBId: string;
  let brandBId: string;

  beforeAll(async () => {
    harness = await createPgTestHarness({ poolMax: 12 });
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
    channel = harness.channel("run_events");
  }, 30_000);

  afterAll(async () => {
    await harness.teardown();
  }, 30_000);

  beforeEach(async () => {
    await harness.resetTables({ clearPgBoss: true });
    storage = createInMemoryStorageProvider();
    const safeFetch = createOfflineSafeFetch(15);

    workerRuntime = createWorkerRuntime({
      connectionString: harness.connectionString,
      searchPath: harness.searchPath,
      pgBossSchema: harness.pgBossSchema,
      pollingIntervalSeconds: 0.5,
      notifyChannel: channel,
      storage,
      safeFetch,
      dnsResolver: OFFLINE_DNS,
      layer1Concurrency: 1,
    });
    await workerRuntime.start();

    producerBoss = createApiProducerBoss({
      connectionString: harness.connectionString,
      schema: harness.pgBossSchema,
      migrate: false,
    });
    await producerBoss.start();

    runEventsHub = new RunEventsHub({
      channel,
      connectClient: () => harness.createListenClient(),
      reconnectBaseDelayMs: 30,
      reconnectMaxDelayMs: 120,
    });
    await runEventsHub.ensureListening();

    // Real createApp() wiring with ZERO registerRoutes hacks!
    app = createApp({
      db,
      pool: harness.pool,
      databaseUrl: harness.connectionString,
      boss: producerBoss,
      pgBossSchema: harness.pgBossSchema,
      runEventsHub,
      runEventsChannel: channel,
      appBaseUrl: TEST_APP_BASE_URL,
      baseURL: TEST_APP_BASE_URL,
      authSecret: "m4-2-e2e-isolation-auth-secret-0123456789",
      allowPublicSignup: false,
      storage,
      safeFetch,
      urlValidator: makeOfflineUrlValidator(),
    });

    await seedOwner(db, {
      email: "owner-a@m4e2e.test",
      password: "OwnerAlphaPassword123!",
      name: "Owner Alpha",
      workspaceId: WORKSPACE_A_ID,
      workspaceSlug: WORKSPACE_A_ID,
      workspaceName: "Alpha E2E Workspace",
    });
    await seedOwner(db, {
      email: "owner-b@m4e2e.test",
      password: "OwnerBetaPassword123!",
      name: "Owner Beta",
      workspaceId: WORKSPACE_B_ID,
      workspaceSlug: WORKSPACE_B_ID,
      workspaceName: "Beta E2E Workspace",
    });

    ownerACookie = await signIn(
      app,
      "owner-a@m4e2e.test",
      "OwnerAlphaPassword123!",
    );
    ownerBCookie = await signIn(
      app,
      "owner-b@m4e2e.test",
      "OwnerBetaPassword123!",
    );

    patAAll = await issuePat(
      app,
      ownerACookie,
      ["agent:read", "agent:draft", "agent:write_unlocked_tarif"],
      "ws-a-pat",
    );
    patBAll = await issuePat(
      app,
      ownerBCookie,
      ["agent:read", "agent:draft", "agent:write_unlocked_tarif"],
      "ws-b-pat",
    );

    const createARes = await app.request("/api/projects", {
      method: "POST",
      headers: { cookie: ownerACookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Alpha Banking Benchmark",
        country: "FR",
        brands: [
          {
            name: "AlphaBank",
            domain: "alphabank.example.com",
            entryUrl: "https://alphabank.example.com",
            isSubject: true,
          },
        ],
      }),
    });
    expect(createARes.status).toBe(201);
    const projA = (await createARes.json()) as {
      id: string;
      brands: Array<{ id: string }>;
    };
    projectAId = projA.id;
    brandAId = projA.brands[0]?.id ?? "";

    const createBRes = await app.request("/api/projects", {
      method: "POST",
      headers: { cookie: ownerBCookie, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Beta Banking Benchmark",
        country: "FR",
        brands: [
          {
            name: "BetaBank",
            domain: "betabank.example.com",
            entryUrl: "https://betabank.example.com",
            isSubject: true,
          },
        ],
      }),
    });
    expect(createBRes.status).toBe(201);
    const projB = (await createBRes.json()) as {
      id: string;
      brands: Array<{ id: string }>;
    };
    projectBId = projB.id;
    brandBId = projB.brands[0]?.id ?? "";
  });

  afterEach(async () => {
    for (const srv of [...extraServers]) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      extraServers.delete(srv);
    }
    for (const hub of [...extraHubs]) {
      await hub.close().catch(() => undefined);
      extraHubs.delete(hub);
    }
    if (runEventsHub) {
      await runEventsHub.close().catch(() => undefined);
      runEventsHub = null;
    }
    if (producerBoss) {
      await producerBoss
        .stop({ graceful: true, close: true })
        .catch(() => undefined);
      producerBoss = null;
    }
    if (workerRuntime) {
      await workerRuntime
        .stop({ graceful: true, timeoutMs: 3_000 })
        .catch(() => undefined);
      workerRuntime = null;
    }
  });

  // =========================================================================
  // 1. Live HTTP -> pg-boss Worker -> pg_notify -> SSE Stream E2E
  // =========================================================================
  it("streams live Layer 1 worker execution over default createApp() HTTP -> pg-boss -> pg_notify -> SSE and async media.cache", async () => {
    // 1. Trigger async Layer 1 run via default wired POST /api/projects/:id/runs
    const triggerRes = await app.request(`/api/projects/${projectAId}/runs`, {
      method: "POST",
      headers: { cookie: ownerACookie },
    });
    expect(triggerRes.status).toBe(202);
    const triggerBody = (await triggerRes.json()) as {
      runId: string;
      status: string;
    };
    expect(triggerBody.status).toBe("queued");
    expect(triggerBody.runId).toBeTruthy();

    // 2. Open SSE stream on default mounted GET /api/runs/:id/events
    const sseRes = await app.request(`/api/runs/${triggerBody.runId}/events`, {
      headers: { cookie: ownerACookie },
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toBe(
      "text/event-stream; charset=utf-8",
    );

    const reader = new SseStreamReader(sseRes);
    const events = await reader.drainEvents(15_000);

    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events[0]?.event).toBe("run.snapshot");

    const progressEvents = events.filter((e) => e.event === "run.progress");
    const terminalEvent = events[events.length - 1];
    expect(terminalEvent?.event).toBe("run.completed");

    // Verify strictly non-decreasing / increasing revisions across delivered frames
    let prevRev = -1;
    for (const ev of events) {
      const rev = Number(ev.id);
      expect(Number.isInteger(rev)).toBe(true);
      expect(rev).toBeGreaterThanOrEqual(prevRev);
      prevRev = rev;
    }

    // Verify live progress events arrived before terminal completion
    expect(progressEvents.length).toBeGreaterThanOrEqual(1);

    const terminalData = terminalEvent?.data as {
      run: {
        id: string;
        projectId: string;
        status: string;
        revision: number;
        progress: { totalTasks: number; completedTasks: number };
      };
      observations: Array<{ id: string; capability: string }>;
    };
    expect(terminalData.run.id).toBe(triggerBody.runId);
    expect(terminalData.run.projectId).toBe(projectAId);
    expect(terminalData.run.status).toBe("completed");
    expect(terminalData.run.revision).toBeGreaterThan(0);
    expect(terminalData.run.progress.completedTasks).toBe(6);
    expect(terminalData.observations).toHaveLength(6);

    // Subscriber cleaned up after terminal close
    expect(runEventsHub?.getSubscriberCount(triggerBody.runId)).toBe(0);

    // 3. Verify default enqueueMediaCache wiring via POST /api/media/cache?async=1
    const mediaAsyncRes = await app.request("/api/media/cache?async=1", {
      method: "POST",
      headers: { cookie: ownerACookie, "content-type": "application/json" },
      body: JSON.stringify({
        url: "https://cdn.alphabank.example.com/hero-banner.png",
        mediaKind: "image",
      }),
    });
    expect(mediaAsyncRes.status).toBe(202);
    const mediaAsyncBody = (await mediaAsyncRes.json()) as {
      jobId: string;
      status: string;
    };
    expect(mediaAsyncBody.status).toBe("queued");

    const mediaJob = await waitForBossJobState(
      mustDefine(workerRuntime, "workerRuntime").boss,
      QUEUE_MEDIA_CACHE,
      mediaAsyncBody.jobId,
      ["completed"],
    );
    expect(mediaJob.state).toBe("completed");

    const cachedRows = await db
      .select()
      .from(cachedMediaAssets)
      .where(eq(cachedMediaAssets.workspaceId, WORKSPACE_A_ID));
    expect(cachedRows).toHaveLength(1);
    expect(storage.objects.size).toBe(1);
  });

  // =========================================================================
  // 2. Full Cross-Workspace Job + SSE + /mcp Isolation Gate (§9)
  // =========================================================================
  it("enforces strict cross-workspace isolation across concurrent pg-boss jobs, shared RunEventsHub SSE streams, and default /mcp", async () => {
    // Trigger Workspace A and Workspace B Layer 1 runs concurrently
    const [triggerA, triggerB] = await Promise.all([
      app.request(`/api/projects/${projectAId}/runs`, {
        method: "POST",
        headers: { cookie: ownerACookie },
      }),
      app.request(`/api/projects/${projectBId}/runs`, {
        method: "POST",
        headers: { cookie: ownerBCookie },
      }),
    ]);
    expect(triggerA.status).toBe(202);
    expect(triggerB.status).toBe(202);
    const { runId: runAId } = (await triggerA.json()) as { runId: string };
    const { runId: runBId } = (await triggerB.json()) as { runId: string };
    expect(runAId).not.toBe(runBId);

    // Open concurrent SSE streams for both workspaces on the shared RunEventsHub
    const [sseARes, sseBRes] = await Promise.all([
      app.request(`/api/runs/${runAId}/events`, {
        headers: { cookie: ownerACookie },
      }),
      app.request(`/api/runs/${runBId}/events`, {
        headers: { cookie: ownerBCookie },
      }),
    ]);
    expect(sseARes.status).toBe(200);
    expect(sseBRes.status).toBe(200);

    // Cross-workspace HTTP isolation checks while both runs are active
    const [aReadsBEvents, aReadsBDetail, bReadsAEvents, bReadsADetail] =
      await Promise.all([
        app.request(`/api/runs/${runBId}/events`, {
          headers: { cookie: ownerACookie },
        }),
        app.request(`/api/runs/${runBId}`, {
          headers: { cookie: ownerACookie },
        }),
        app.request(`/api/runs/${runAId}/events`, {
          headers: { cookie: ownerBCookie },
        }),
        app.request(`/api/runs/${runAId}`, {
          headers: { cookie: ownerBCookie },
        }),
      ]);
    expect(aReadsBEvents.status).toBe(404);
    expect(aReadsBDetail.status).toBe(404);
    expect(bReadsAEvents.status).toBe(404);
    expect(bReadsADetail.status).toBe(404);

    // PAT cannot access human SSE stream -> 403
    const patSseRes = await app.request(`/api/runs/${runAId}/events`, {
      headers: { authorization: `Bearer ${patAAll}` },
    });
    expect(patSseRes.status).toBe(403);

    // Drain both SSE streams concurrently and assert ZERO cross-workspace event leakage
    const [eventsA, eventsB] = await Promise.all([
      new SseStreamReader(sseARes).drainEvents(15_000),
      new SseStreamReader(sseBRes).drainEvents(15_000),
    ]);

    expect(eventsA.at(-1)?.event).toBe("run.completed");
    expect(eventsB.at(-1)?.event).toBe("run.completed");

    for (const ev of eventsA) {
      const payload = ev.data as { run: { id: string; projectId: string } };
      expect(payload.run.id).toBe(runAId);
      expect(payload.run.projectId).toBe(projectAId);
      expect(ev.rawData).not.toContain(runBId);
      expect(ev.rawData).not.toContain(projectBId);
      expect(ev.rawData).not.toContain("BetaBank");
    }

    for (const ev of eventsB) {
      const payload = ev.data as { run: { id: string; projectId: string } };
      expect(payload.run.id).toBe(runBId);
      expect(payload.run.projectId).toBe(projectBId);
      expect(ev.rawData).not.toContain(runAId);
      expect(ev.rawData).not.toContain(projectAId);
      expect(ev.rawData).not.toContain("AlphaBank");
    }

    // Cross-workspace /mcp PAT isolation on default mounted POST /mcp
    const listProjectsARes = await mcpPost(app, patAAll, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_projects", arguments: {} },
    });
    expect(listProjectsARes.status).toBe(200);
    const listProjectsABody = (await listProjectsARes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { projects: Array<{ id: string; name: string }> };
      };
    };
    expect(listProjectsABody.result.isError).toBe(false);
    expect(
      listProjectsABody.result.structuredContent.projects.map((p) => p.id),
    ).toEqual([projectAId]);

    // Workspace A PAT cannot read Workspace B brand context
    const crossContextRes = await mcpPost(app, patAAll, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "get_brand_context",
        arguments: { projectId: projectBId, brandId: brandBId },
      },
    });
    expect(crossContextRes.status).toBe(200);
    const crossContextBody = (await crossContextRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { status: number; code: string };
      };
    };
    expect(crossContextBody.result.isError).toBe(true);
    expect(crossContextBody.result.structuredContent.status).toBe(404);
    expect(crossContextBody.result.structuredContent.code).toBe("NOT_FOUND");

    // Workspace A PAT cannot list Workspace B library items
    const crossLibRes = await mcpPost(app, patAAll, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "list_library_items",
        arguments: {
          projectId: projectBId,
          brandId: brandBId,
          library: "external_comms",
        },
      },
    });
    expect(crossLibRes.status).toBe(200);
    const crossLibBody = (await crossLibRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { status: number; code: string };
      };
    };
    expect(crossLibBody.result.isError).toBe(true);
    expect(crossLibBody.result.structuredContent.status).toBe(404);

    // Workspace A PAT cannot submit drafts into Workspace B
    const crossDraftRes = await mcpPost(app, patAAll, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "submit_cited_draft",
        arguments: {
          projectId: projectBId,
          brandId: brandBId,
          target: "external_comms",
          payload: {
            title: "Cross-tenant intrusion attempt",
            category: "press",
            summary: "Must be rejected with 404.",
          },
          citations: [
            { label: "Source", url: "https://betabank.example.com/news" },
          ],
        },
      },
    });
    expect(crossDraftRes.status).toBe(200);
    const crossDraftBody = (await crossDraftRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { status: number; code: string };
      };
    };
    expect(crossDraftBody.result.isError).toBe(true);
    expect(crossDraftBody.result.structuredContent.status).toBe(404);

    // Control: Workspace A PAT CAN submit draft in Workspace A, and Workspace B PAT cannot see it
    const ownDraftRes = await mcpPost(app, patAAll, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "submit_cited_draft",
        arguments: {
          projectId: projectAId,
          brandId: brandAId,
          target: "external_comms",
          payload: {
            title: "AlphaBank launches instant transfers",
            category: "press",
            summary: "Cited draft scoped strictly to Workspace A.",
          },
          citations: [
            { label: "Alpha News", url: "https://alphabank.example.com/news" },
          ],
        },
      },
    });
    expect(ownDraftRes.status).toBe(200);
    expect(
      ((await ownDraftRes.json()) as { result: { isError: boolean } }).result
        .isError,
    ).toBe(false);

    const wsBReadsWsALib = await mcpPost(app, patBAll, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "list_library_items",
        arguments: {
          projectId: projectAId,
          brandId: brandAId,
          library: "external_comms",
        },
      },
    });
    expect(wsBReadsWsALib.status).toBe(200);
    expect(
      (
        (await wsBReadsWsALib.json()) as {
          result: { isError: boolean; structuredContent: { status: number } };
        }
      ).result,
    ).toMatchObject({
      isError: true,
      structuredContent: { status: 404 },
    });
  });

  // =========================================================================
  // 3. @perca/core/mcp, AppType RPC, POST /mcp Body Limit, Live Stdio,
  //    Graceful Hub Shutdown & Wave-1 Hardening
  // =========================================================================
  it("verifies @perca/core/mcp sharing, AppType RPC routes, POST /mcp 413 limit, live mcp/server.mjs stdio, hub.close() SSE shutdown, and Wave-1 hardening", async () => {
    // 3a. Shared @perca/core/mcp tool catalog & dispatcher (zero duplication)
    expect(API_PERCHE_MCP_TOOLS).toBe(CORE_PERCHE_MCP_TOOLS);
    expect(apiExecutePercheMcpTool).toBe(coreExecutePercheMcpTool);
    expect(DEFAULT_MCP_BODY_LIMIT_BYTES).toBe(1024 * 1024);

    // 3b. Typed hc<AppType> includes default-mounted SSE + /mcp + M3 routes
    const rpc = hc<AppType>("http://localhost", {
      fetch: (input: string | URL | Request, init?: RequestInit) =>
        app.request(input, init),
    });
    expectTypeOf(rpc.api.runs[":id"].events.$get).toBeFunction();
    expectTypeOf(rpc.mcp.$post).toBeFunction();
    expectTypeOf(rpc.mcp.$get).toBeFunction();
    expectTypeOf(rpc.mcp.$delete).toBeFunction();
    expectTypeOf(rpc.health.$get).toBeFunction();
    expectTypeOf(rpc.api.projects.$get).toBeFunction();
    expectTypeOf(rpc.api.agent.projects.$get).toBeFunction();

    // Runtime check on GET /mcp via hc<AppType> -> 405 Allow: POST
    const mcpGetRes = await rpc.mcp.$get(
      {},
      { headers: { authorization: `Bearer ${patAAll}` } },
    );
    expect(mcpGetRes.status).toBe(405);
    expect(mcpGetRes.headers.get("allow")).toBe("POST");

    // 3c. POST /mcp body size limit (413 PAYLOAD_TOO_LARGE)
    const smallLimitApp = createApp({
      db,
      pool: harness.pool,
      databaseUrl: harness.connectionString,
      appBaseUrl: TEST_APP_BASE_URL,
      baseURL: TEST_APP_BASE_URL,
      authSecret: "m4-2-e2e-isolation-auth-secret-0123456789",
      mcpBodyLimitBytes: 256,
    });
    const oversizedPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "list_projects", arguments: { pad: "x".repeat(400) } },
    });

    // With explicit Content-Length
    const tooBigWithLen = await smallLimitApp.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${patAAll}`,
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(oversizedPayload, "utf8")),
      },
      body: oversizedPayload,
    });
    expect(tooBigWithLen.status).toBe(413);
    expect(((await tooBigWithLen.json()) as { code: string }).code).toBe(
      "PAYLOAD_TOO_LARGE",
    );

    // Without Content-Length (streamed body enforcement)
    const streamedReq = new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${patAAll}`,
        "content-type": "application/json",
      },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(oversizedPayload));
          controller.close();
        },
      }),
      duplex: "half",
    });
    const tooBigStreamed = await smallLimitApp.request(streamedReq);
    expect(tooBigStreamed.status).toBe(413);
    expect(((await tooBigStreamed.json()) as { code: string }).code).toBe(
      "PAYLOAD_TOO_LARGE",
    );

    // Default mounted /mcp initialize returns Perche serverInfo
    const initRes = await mcpPost(app, patAAll, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "m4-2-test", version: "1.0.0" },
      },
    });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as {
      result: { serverInfo: { name: string; version: string } };
    };
    expect(initBody.result.serverInfo).toEqual(PERCHE_SERVER_INFO);

    // 3d. Live stdio mcp/server.mjs against real mounted createApp() HTTP server
    //     + whitespace-only PERCA_API_KEY fallback to BENCHMARK_API_KEY
    const mcpMod = (await import(
      pathToFileURL(MCP_SERVER_SCRIPT_PATH).href
    )) as {
      resolveApiKey: (options?: {
        apiKey?: string;
        env?: Record<string, string | undefined>;
      }) => string;
    };
    expect(
      mcpMod.resolveApiKey({
        env: { PERCA_API_KEY: "   \t  ", BENCHMARK_API_KEY: patAAll },
      }),
    ).toBe(patAAll);

    const server = serve({
      fetch: app.fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    extraServers.add(server);
    await new Promise<void>((resolve) => {
      if (server.listening) {
        resolve();
      } else {
        server.once("listening", () => resolve());
      }
    });
    const addr = server.address() as AddressInfo;
    const liveBaseUrl = `http://127.0.0.1:${addr.port}`;

    const child = spawn(process.execPath, [MCP_SERVER_SCRIPT_PATH], {
      env: {
        ...process.env,
        BENCHMARK_API_URL: liveBaseUrl,
        PERCA_API_KEY: patAAll,
        BENCHMARK_API_KEY: "",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rl = readline.createInterface({ input: child.stdout });
    const responses: Record<string, unknown>[] = [];
    const pendingResolvers: Array<(msg: Record<string, unknown>) => void> = [];
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const nextResolver = pendingResolvers.shift();
      if (nextResolver) {
        nextResolver(parsed);
      } else {
        responses.push(parsed);
      }
    });

    const readNextStdioJson = (timeoutMs = 5_000) => {
      const queued = responses.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for stdio MCP response")),
          timeoutMs,
        );
        timer.unref?.();
        pendingResolvers.push((msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
    };

    try {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "initialize",
          params: { protocolVersion: "2025-06-18" },
        })}\n`,
      );
      const stdioInit = await readNextStdioJson();
      expect(
        (stdioInit.result as { protocolVersion: string }).protocolVersion,
      ).toBe("2025-06-18");

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: { name: "list_projects", arguments: {} },
        })}\n`,
      );
      const stdioProjects = await readNextStdioJson();
      const stdioResult = stdioProjects.result as {
        isError: boolean;
        structuredContent: { projects: Array<{ id: string }> };
      };
      expect(stdioResult.isError).toBe(false);
      expect(stdioResult.structuredContent.projects.map((p) => p.id)).toEqual([
        projectAId,
      ]);
    } finally {
      rl.close();
      child.stdin.end();
      child.kill("SIGTERM");
    }

    // 3e. Graceful RunEventsHub.close() closes open SSE stream cleanly &
    //     attaches no-op error listener so late pg socket errors never crash
    const capturedClients: Array<
      Awaited<ReturnType<PgTestHarness["createListenClient"]>>
    > = [];
    const shutdownHub = new RunEventsHub({
      channel: harness.channel("shutdown_sse"),
      connectClient: async () => {
        const client = await harness.createListenClient();
        capturedClients.push(client);
        return client;
      },
    });
    extraHubs.add(shutdownHub);
    await shutdownHub.ensureListening();

    const shutdownApp = createApp({
      db,
      pool: harness.pool,
      databaseUrl: harness.connectionString,
      runEventsHub: shutdownHub,
      runEventsChannel: shutdownHub.channel,
      appBaseUrl: TEST_APP_BASE_URL,
      baseURL: TEST_APP_BASE_URL,
      authSecret: "m4-2-e2e-isolation-auth-secret-0123456789",
    });

    const openRun = mustDefine(
      await createRun(db, WORKSPACE_A_ID, projectAId, {
        layerScope: "layer1",
        status: "running",
      }),
      "openRun",
    );

    const openSseRes = await shutdownApp.request(
      `/api/runs/${openRun.id}/events`,
      { headers: { cookie: ownerACookie } },
    );
    expect(openSseRes.status).toBe(200);
    const openReader = new SseStreamReader(openSseRes);
    const snap = await openReader.nextFrame(5_000);
    expect(snap?.event).toBe("run.snapshot");
    expect(shutdownHub.getSubscriberCount(openRun.id)).toBe(1);

    // Closing hub MUST close the open SSE stream cleanly and immediately
    await shutdownHub.close();
    expect(shutdownHub.getSubscriberCount()).toBe(0);
    const eof = await openReader.nextFrame(2_000);
    expect(eof).toBeNull();

    // Emitting a late pg socket error after teardown MUST NOT throw uncaught exception
    const tornDownClient = mustDefine(capturedClients[0], "capturedClient");
    expect(() =>
      tornDownClient.emit("error", new Error("Late socket reset after end()")),
    ).not.toThrow();

    // 3f. Wave-1 Worker Hardening checks:
    //  - Invalid notifyChannel fails fast before opening pools/DB writes
    expect(() =>
      createWorkerRuntime({
        connectionString: harness.connectionString,
        notifyChannel: "bad_channel; DROP TABLE runs",
      }),
    ).toThrow(/Invalid Postgres NOTIFY channel/i);

    //  - resolveJobTimeoutMs parses Postgres numeric string & clamps to spec ceiling
    expect(resolveJobTimeoutMs(QUEUE_LAYER1_RUN, "120", undefined)).toBe(
      110_000,
    );
    expect(resolveJobTimeoutMs(QUEUE_LAYER1_RUN, "99999", undefined)).toBe(
      (WORKER_QUEUE_SPECS[QUEUE_LAYER1_RUN].expireInSeconds - 10) * 1_000,
    );

    //  - runs.reconcile-stale ignores queue `force: true` & clamps sub-min thresholds
    const freshRun = mustDefine(
      await createRun(db, WORKSPACE_A_ID, projectAId, {
        layerScope: "layer1",
        status: "running",
      }),
      "freshRun",
    );
    const reconcileJobId = await enqueueReconcileStaleJob(
      mustDefine(producerBoss, "producerBoss"),
      {
        workspaceId: WORKSPACE_A_ID,
        staleLayer1ThresholdMs: 1,
        orphanPaidRunGraceMs: 1,
        force: true,
      },
    );
    const recJob = await waitForBossJobState(
      mustDefine(workerRuntime, "workerRuntime").boss,
      QUEUE_RUNS_RECONCILE_STALE,
      reconcileJobId,
      ["completed"],
    );
    expect(recJob.state).toBe("completed");
    const freshAfter = await getRunDetail(db, WORKSPACE_A_ID, freshRun.id);
    expect(freshAfter?.run.status).toBe("running");

    // Verify zero Drizzle drift: runs table row still intact
    const [rawRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, freshRun.id));
    expect(rawRun?.status).toBe("running");
  });
});
