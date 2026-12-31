import { createPgClient } from "@perca/core/db";
import type pg from "pg";

export const DEFAULT_RUN_EVENTS_CHANNEL = "perca_run_events" as const;

const RUN_EVENTS_CHANNEL_RE = /^[a-z_][a-z0-9_]{0,62}$/i;
const MAX_NOTIFICATION_BYTES = 8_000;

export interface RunEventNotification {
  runId: string;
  revision: number;
  status: string;
}

export type RunEventNotificationHandler = (event: RunEventNotification) => void;

export interface RunEventsSubscriber {
  onNotification: RunEventNotificationHandler;
  onReconnect?: () => void;
  onClose?: () => void;
}

export interface RunEventsHubOptions {
  /** Postgres connection string. Defaults to `process.env.DATABASE_URL`. */
  connectionString?: string;
  /** Optional Postgres `search_path` for isolated schemas (e.g. Vitest harness). */
  searchPath?: readonly string[];
  /**
   * Postgres `LISTEN` channel name.
   * Defaults to `process.env.RUN_EVENTS_CHANNEL ?? "perca_run_events"`.
   */
  channel?: string;
  /** Postgres `application_name` for observability. Defaults to `"perca_sse_listen"`. */
  applicationName?: string;
  /**
   * Optional factory returning a connected dedicated `pg.Client`.
   * Primarily used by tests (e.g. `harness.createListenClient()` or disconnect injection).
   */
  connectClient?: () => Promise<pg.Client>;
  /** Initial reconnect backoff delay in ms. Defaults to `250`. */
  reconnectBaseDelayMs?: number;
  /** Maximum reconnect backoff delay in ms. Defaults to `10_000`. */
  reconnectMaxDelayMs?: number;
  /** Optional non-throwing observer for connection/reconnect errors. */
  onError?: (err: unknown) => void;
}

export function assertRunEventsChannel(channel: string): string {
  if (typeof channel !== "string" || !RUN_EVENTS_CHANNEL_RE.test(channel)) {
    throw new Error(
      `Invalid Postgres LISTEN channel "${String(channel)}": must match ${RUN_EVENTS_CHANNEL_RE.source}.`,
    );
  }
  return channel;
}

export function resolveRunEventsChannel(override?: string): string {
  const raw =
    override ?? process.env.RUN_EVENTS_CHANNEL ?? DEFAULT_RUN_EVENTS_CHANNEL;
  return assertRunEventsChannel(raw.trim());
}

/**
 * Safely parses compact `<8 KB` JSON `pg_notify` payloads into a validated
 * `{ runId, revision, status }` structure. Never throws on malformed input.
 */
export function parseRunEventNotification(
  raw: string | undefined | null,
): RunEventNotification | null {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_NOTIFICATION_BYTES) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const runId = typeof record.runId === "string" ? record.runId.trim() : "";
  const revision = record.revision;
  const status = typeof record.status === "string" ? record.status.trim() : "";

  if (
    !runId ||
    typeof revision !== "number" ||
    !Number.isInteger(revision) ||
    revision < 0 ||
    !status
  ) {
    return null;
  }

  return { runId, revision, status };
}

interface InternalSubscriber {
  onNotification: RunEventNotificationHandler;
  onReconnect?: () => void;
  onClose?: () => void;
}

/**
 * Manages ONE dedicated session-preserving Postgres `pg.Client` running
 * `LISTEN "<channel>"` per API instance, multiplexing compact run-event
 * notifications to in-memory SSE subscribers with bounded reconnect backoff
 * and automatic post-reconnect resnapshot notification (Rev 2.1 §6.3).
 */
export class RunEventsHub {
  public readonly channel: string;

  private readonly connectionString: string;
  private readonly searchPath?: readonly string[];
  private readonly applicationName: string;
  private readonly connectClientFn?: () => Promise<pg.Client>;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private readonly onError?: (err: unknown) => void;

  private readonly subscribers = new Map<string, Set<InternalSubscriber>>();

  private client: pg.Client | null = null;
  private connectInFlight: Promise<void> | null = null;
  private closeInFlight: Promise<void> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private hasConnectedOnce = false;
  private listening = false;
  private closed = false;

  constructor(options: RunEventsHubOptions = {}) {
    this.channel = resolveRunEventsChannel(options.channel);
    this.connectionString = (
      options.connectionString ??
      process.env.DATABASE_URL ??
      ""
    ).trim();
    this.searchPath = options.searchPath;
    this.applicationName = options.applicationName ?? "perca_sse_listen";
    this.connectClientFn = options.connectClient;
    this.reconnectBaseDelayMs = Math.max(
      10,
      options.reconnectBaseDelayMs ?? 250,
    );
    this.reconnectMaxDelayMs = Math.max(
      this.reconnectBaseDelayMs,
      options.reconnectMaxDelayMs ?? 10_000,
    );
    this.onError = options.onError;
  }

  public get isListening(): boolean {
    return this.listening && !this.closed;
  }

  public get isClosed(): boolean {
    return this.closed;
  }

  public getSubscriberCount(runId?: string): number {
    if (runId !== undefined) {
      return this.subscribers.get(runId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.subscribers.values()) {
      total += set.size;
    }
    return total;
  }

  /**
   * Ensures the dedicated `pg.Client` is connected and has committed
   * `LISTEN "<channel>"` before callers register or snapshot.
   */
  public async ensureListening(): Promise<void> {
    if (this.closed) {
      throw new Error("RunEventsHub is closed.");
    }
    if (this.listening && this.client) {
      return;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectInFlight) {
      return this.connectInFlight;
    }
    return this.startConnect(false);
  }

  /**
   * Subscribes to notifications (and optional reconnect/close hooks) for a single `runId`.
   * Returns an idempotent unsubscribe function.
   */
  public subscribe(
    runId: string,
    handler: RunEventNotificationHandler | RunEventsSubscriber,
    onReconnect?: () => void,
    onClose?: () => void,
  ): () => void {
    const entry: InternalSubscriber =
      typeof handler === "function"
        ? { onNotification: handler, onReconnect, onClose }
        : {
            onNotification: handler.onNotification,
            onReconnect: handler.onReconnect ?? onReconnect,
            onClose: handler.onClose ?? onClose,
          };

    if (this.closed) {
      if (entry.onClose) {
        try {
          entry.onClose();
        } catch (err) {
          this.reportError(err);
        }
      }
      return () => {};
    }

    let bucket = this.subscribers.get(runId);
    if (!bucket) {
      bucket = new Set();
      this.subscribers.set(runId, bucket);
    }
    bucket.add(entry);

    let unsubscribed = false;
    return () => {
      if (unsubscribed) return;
      unsubscribed = true;
      const current = this.subscribers.get(runId);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) {
        this.subscribers.delete(runId);
      }
    };
  }

  /**
   * Idempotently closes the hub: cancels reconnect timers, notifies and clears
   * all subscribers so open SSE streams terminate cleanly, unsubscribes
   * `LISTEN`, and ends the dedicated `pg.Client`.
   */
  public async close(): Promise<void> {
    if (this.closeInFlight) {
      return this.closeInFlight;
    }
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.listening = false;

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const closingSubscribers: InternalSubscriber[] = [];
    for (const bucket of this.subscribers.values()) {
      for (const subscriber of bucket) {
        closingSubscribers.push(subscriber);
      }
    }
    this.subscribers.clear();

    for (const subscriber of closingSubscribers) {
      if (!subscriber.onClose) continue;
      try {
        subscriber.onClose();
      } catch (err) {
        this.reportError(err);
      }
    }

    this.closeInFlight = (async () => {
      const pendingConnect = this.connectInFlight;
      if (pendingConnect) {
        await pendingConnect.catch(() => undefined);
      }

      const activeClient = this.client;
      this.client = null;
      if (activeClient) {
        this.detachClientListeners(activeClient);
        await activeClient
          .query(`UNLISTEN "${this.channel}"`)
          .catch(() => undefined);
        await activeClient.end().catch(() => undefined);
      }
    })();

    return this.closeInFlight;
  }

  private detachClientListeners(client: pg.Client): void {
    client.removeAllListeners("notification");
    client.removeAllListeners("error");
    client.removeAllListeners("end");
    // Attach a no-op error listener so any late pg socket error emitted during
    // UNLISTEN/end() teardown can never throw an uncaught EventEmitter exception.
    client.on("error", () => {});
  }

  private async openDedicatedClient(): Promise<pg.Client> {
    if (this.connectClientFn) {
      return this.connectClientFn();
    }
    if (!this.connectionString) {
      throw new Error(
        "RunEventsHub requires a Postgres connectionString or DATABASE_URL.",
      );
    }
    const client = createPgClient({
      connectionString: this.connectionString,
      searchPath: this.searchPath,
      application_name: this.applicationName,
    });
    await client.connect();
    return client;
  }

  private startConnect(isReconnect: boolean): Promise<void> {
    let taskRef: Promise<void> | null = null;
    const task = (async () => {
      let candidate: pg.Client | null = null;
      let clientLost = false;
      try {
        const connected = await this.openDedicatedClient();
        candidate = connected;

        if (this.closed) {
          this.detachClientListeners(connected);
          await connected.end().catch(() => undefined);
          throw new Error("RunEventsHub is closed.");
        }

        // Attach notification & disconnect handlers before issuing LISTEN so
        // no event arriving immediately after LISTEN is dropped.
        const onNotification = (msg: pg.Notification) => {
          if (this.closed || this.client !== connected) return;
          if (msg.channel && msg.channel !== this.channel) return;
          const event = parseRunEventNotification(msg.payload);
          if (!event) return;
          this.dispatchNotification(event);
        };

        const onDisconnect = (err?: unknown) => {
          if (this.client !== connected) return;
          clientLost = true;
          this.handleClientDisconnect(connected, err);
        };

        connected.on("notification", onNotification);
        connected.on("error", onDisconnect);
        connected.on("end", () => onDisconnect(undefined));

        this.client = connected;
        await connected.query(`LISTEN "${this.channel}"`);

        if (this.closed) {
          this.detachClientListeners(connected);
          await connected
            .query(`UNLISTEN "${this.channel}"`)
            .catch(() => undefined);
          await connected.end().catch(() => undefined);
          if (this.client === connected) {
            this.client = null;
          }
          this.listening = false;
          throw new Error("RunEventsHub is closed.");
        }

        if (clientLost || this.client !== connected) {
          this.detachClientListeners(connected);
          await connected
            .query(`UNLISTEN "${this.channel}"`)
            .catch(() => undefined);
          await connected.end().catch(() => undefined);
          if (this.client === connected) {
            this.client = null;
          }
          this.listening = false;
          throw new Error(
            "Postgres LISTEN connection was lost before LISTEN completed.",
          );
        }

        const shouldNotifyReconnect = isReconnect || this.hasConnectedOnce;
        this.listening = true;
        this.hasConnectedOnce = true;
        this.reconnectAttempt = 0;

        if (this.connectInFlight === taskRef) {
          this.connectInFlight = null;
        }

        if (shouldNotifyReconnect) {
          this.dispatchReconnect();
        }
      } catch (err) {
        if (candidate) {
          this.detachClientListeners(candidate);
          if (this.client === candidate) {
            this.client = null;
          }
          await candidate.end().catch(() => undefined);
        }
        this.listening = false;
        if (!this.closed) {
          this.reportError(err);
        }
        throw err;
      } finally {
        if (this.connectInFlight === taskRef) {
          this.connectInFlight = null;
        }
        if (!this.closed && !this.listening) {
          this.scheduleReconnect();
        }
      }
    })();

    taskRef = task;
    this.connectInFlight = task;
    return task;
  }

  private handleClientDisconnect(
    disconnectedClient: pg.Client,
    err?: unknown,
  ): void {
    if (this.client !== disconnectedClient) {
      return;
    }

    this.client = null;
    this.listening = false;

    this.detachClientListeners(disconnectedClient);
    void disconnectedClient.end().catch(() => undefined);

    if (err !== undefined) {
      this.reportError(err);
    }

    if (this.closed) {
      return;
    }

    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer !== null || this.connectInFlight) {
      return;
    }

    const exponent = Math.min(this.reconnectAttempt, 16);
    const delayMs = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** exponent,
    );
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      void this.startConnect(true).catch(() => undefined);
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private dispatchNotification(event: RunEventNotification): void {
    const bucket = this.subscribers.get(event.runId);
    if (!bucket || bucket.size === 0) return;

    for (const subscriber of [...bucket]) {
      try {
        subscriber.onNotification(event);
      } catch (err) {
        this.reportError(err);
      }
    }
  }

  private dispatchReconnect(): void {
    const allSubscribers: InternalSubscriber[] = [];
    for (const bucket of this.subscribers.values()) {
      for (const subscriber of bucket) {
        allSubscribers.push(subscriber);
      }
    }
    for (const subscriber of allSubscribers) {
      if (!subscriber.onReconnect) continue;
      try {
        subscriber.onReconnect();
      } catch (err) {
        this.reportError(err);
      }
    }
  }

  private reportError(err: unknown): void {
    if (!this.onError) return;
    try {
      this.onError(err);
    } catch {
      // Never let error observer crash the hub.
    }
  }
}
