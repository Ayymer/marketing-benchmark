import { redactSecretValue, type SafeFetchPort } from "@perca/core";
import { type AppDb, assertPgIdentifier } from "@perca/core/db";
import { paidOperationAttempts, projects } from "@perca/core/db/schema";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  consumeApprovalAndEnqueuePaidRun,
  executePaidRunJob,
  getPaidRunDetail,
  InvalidTregPayloadError,
  type PaidBossProducer,
  quotePaidTregEnrichment,
  reconcilePaidAttempt,
  resolveUncertainPaidAttempt,
  TREG_PAID_QUEUE_NAME,
  type TregPaidJobPayload,
  type TregPaidTransport,
  TregPolicyError,
  type TregPriceFetcher,
} from "@perca/core/paid";
import {
  VaultError,
  type VaultKeyProviderOptions,
  VaultUnavailableError,
} from "@perca/core/vault";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type pg from "pg";
import { z } from "zod";
import { requireCapability, requireOwner } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";
import { searchMetaPageIdsViaTreg } from "../treg/find-page-id.js";

type BossWithCompletion = PaidBossProducer & {
  complete?: (name: string, id: string) => Promise<void>;
  fail?: (name: string, id: string, data?: object) => Promise<void>;
};

const PG_BOSS_JOB_SCHEMA_RE = /\bFROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\.job\b/i;
const DEFAULT_SYNC_WAIT_TIMEOUT_MS = 30_000;
const SYNC_POLL_INTERVAL_MS = 50;

type SyncClaimOutcome =
  { kind: "claimed"; manageCompletion: boolean } | { kind: "wait_for_worker" };

/**
 * Atomically claims a single `pg-boss` job by exact `(name, id)` via a guarded
 * `created -> active` transition. NEVER uses generic `boss.fetch(...)`, so
 * pre-existing queued jobs from the same or other workspaces are never touched
 * or stranded. If a background worker already claimed or completed this job,
 * returns `wait_for_worker` so the caller polls `getPaidRunDetail` instead of
 * double-executing or returning a spurious 409 after approval consumption.
 */
async function claimPaidJobById(
  pool: pg.Pool,
  boss: PaidBossProducer,
  jobId: string,
  explicitPgBossSchema?: string,
): Promise<SyncClaimOutcome> {
  // Prefer an explicit validated pg-boss schema before falling back to SQL discovery.
  if (explicitPgBossSchema !== undefined) {
    const validatedSchema = assertPgIdentifier(
      explicitPgBossSchema,
      "pg-boss schema",
    );
    const updated = await pool.query<{ id: string }>(
      `UPDATE "${validatedSchema}".job
       SET state = 'active',
           started_on = now(),
           retry_count = CASE WHEN started_on IS NOT NULL THEN retry_count + 1 ELSE retry_count END
       WHERE name = $1
         AND id = $2::uuid
         AND state = 'created'
       RETURNING id`,
      [TREG_PAID_QUEUE_NAME, jobId],
    );

    if ((updated.rowCount ?? 0) === 1) {
      return { kind: "claimed", manageCompletion: true };
    }

    // Worker or reconciler already moved this exact job out of `created`.
    return { kind: "wait_for_worker" };
  }

  if (typeof boss.getJobById !== "function") {
    return { kind: "wait_for_worker" };
  }

  let detectedSchema: string | null = null;
  let inspectedJob: { state?: string } | null = null;

  inspectedJob = await boss.getJobById<TregPaidJobPayload>(
    TREG_PAID_QUEUE_NAME,
    jobId,
    {
      includeArchive: false,
      db: {
        async executeSql(text: string, values?: unknown[]) {
          if (detectedSchema === null) {
            const match = PG_BOSS_JOB_SCHEMA_RE.exec(text);
            if (match?.[1]) {
              detectedSchema = assertPgIdentifier(match[1], "pg-boss schema");
            }
          }
          const result = await pool.query(text, values);
          return { rows: result.rows };
        },
      },
    },
  );

  // Real SQL-backed PgBoss path: attempt an atomic guarded transition strictly
  // targeting `(name, id)` in state `created`.
  if (detectedSchema !== null) {
    if (inspectedJob?.state !== "created") {
      // Worker or reconciler already moved this exact job out of `created`.
      return { kind: "wait_for_worker" };
    }

    const updated = await pool.query<{ id: string }>(
      `UPDATE "${detectedSchema}".job
       SET state = 'active',
           started_on = now(),
           retry_count = CASE WHEN started_on IS NOT NULL THEN retry_count + 1 ELSE retry_count END
       WHERE name = $1
         AND id = $2::uuid
         AND state = 'created'
       RETURNING id`,
      [TREG_PAID_QUEUE_NAME, jobId],
    );

    if ((updated.rowCount ?? 0) === 1) {
      return { kind: "claimed", manageCompletion: true };
    }

    // Lost the race on this exact job to a worker or reconciler.
    return { kind: "wait_for_worker" };
  }

  // Non-SQL mock PaidBossProducer path (e.g. unit tests returning an active job directly).
  if (inspectedJob?.state === "active") {
    return { kind: "claimed", manageCompletion: false };
  }

  return { kind: "wait_for_worker" };
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForPaidRunCompletion(
  db: AppDb,
  workspaceId: string,
  runId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_SYNC_WAIT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;

  let latest = await getPaidRunDetail(db, workspaceId, runId);
  while (
    latest &&
    latest.run.status !== "completed" &&
    latest.run.status !== "failed" &&
    !options.signal?.aborted &&
    Date.now() < deadline
  ) {
    await sleepWithAbort(
      Math.min(SYNC_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())),
      options.signal,
    );
    latest = await getPaidRunDetail(db, workspaceId, runId);
  }
  return latest;
}

export interface TregRouteDeps {
  getDb?: () => AppDb;
  getPool?: () => pg.Pool;
  vaultOptions?: VaultKeyProviderOptions;
  tregTransport?: TregPaidTransport;
  safeFetch?: SafeFetchPort;
  priceFetcher?: TregPriceFetcher;
  boss?: PaidBossProducer;
  /** Optional explicit pg-boss schema name (validated via `assertPgIdentifier`). */
  pgBossSchema?: string;
  /** Optional Postgres `NOTIFY` channel for compact run events. */
  notifyChannel?: string;
  now?: () => Date;
}

const quoteSchema = z.object({
  brandIds: z.array(z.string()).optional(),
  endpoint: z.string().default(ALLOWLISTED_TREG_ENDPOINT),
});

const executeSchema = z.object({
  approvalTokenId: z.string().trim().min(1),
  brandIds: z.array(z.string()).optional(),
  endpoint: z.string().default(ALLOWLISTED_TREG_ENDPOINT),
});

/**
 * Intentionally excludes `actorRole` and `resolvedByUserId`: both are ALWAYS
 * derived exclusively from the verified `owner` principal (never client input).
 */
const reconcileSchema = z.object({
  attemptId: z.string().trim().min(1),
  force: z.boolean().optional(),
  resolution: z.enum(["confirmed_charged", "confirmed_not_charged"]).optional(),
  confirmedCostMicro: z.number().int().min(0).optional(),
  auditNote: z.string().trim().min(1).max(500).optional(),
});

function toStatus(status: number): ContentfulStatusCode {
  if (status >= 400 && status <= 599) {
    return status as ContentfulStatusCode;
  }
  return 500;
}

function resolvePgPool(db: AppDb, getPool?: () => pg.Pool): pg.Pool {
  if (getPool) {
    return getPool();
  }
  const client = (db as unknown as { $client?: unknown }).$client;
  if (
    client &&
    typeof client === "object" &&
    typeof (client as pg.Pool).connect === "function"
  ) {
    return client as pg.Pool;
  }
  throw new HttpError(
    503,
    "DATABASE_POOL_UNAVAILABLE",
    "Postgres pool is required for durable paid execution.",
  );
}

function mapTregError(err: unknown, fallbackMessage: string): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof VaultUnavailableError) {
    return new HttpError(503, err.code, err.message);
  }
  if (err instanceof VaultError) {
    return new HttpError(toStatus(err.httpStatus), err.code, err.message);
  }
  if (err instanceof TregPolicyError) {
    return new HttpError(
      toStatus(err.httpStatus),
      err.code,
      err.message,
      err.details,
    );
  }
  if (err instanceof InvalidTregPayloadError) {
    return new HttpError(502, err.code, err.message);
  }
  const rawMessage = err instanceof Error ? err.message : fallbackMessage;
  return new HttpError(400, "TREG_ERROR", redactSecretValue(rawMessage));
}

export function createTregRouter(deps: TregRouteDeps = {}) {
  const validatedPgBossSchema =
    deps.pgBossSchema !== undefined
      ? assertPgIdentifier(deps.pgBossSchema, "pg-boss schema")
      : undefined;
  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  return new Hono<AppEnv>()
    .post(
      "/projects/:id/enrich/treg/quote",
      requireOwner(),
      requireCapability("treg:paid_and_credentialed"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");

        let rawBody: unknown = {};
        const bodyText = await c.req.text();
        if (bodyText.trim().length > 0) {
          try {
            rawBody = JSON.parse(bodyText);
          } catch {
            throw new HttpError(
              400,
              "INVALID_JSON",
              "Invalid JSON request body.",
            );
          }
        }

        const parsed = quoteSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "Invalid quote request.",
            {
              issues: parsed.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
                code: issue.code,
              })),
            },
          );
        }

        try {
          const quote = await quotePaidTregEnrichment(
            db,
            principal.workspaceId,
            {
              projectId,
              brandIds: parsed.data.brandIds,
              endpoint: parsed.data.endpoint,
            },
            {
              vaultOptions: deps.vaultOptions,
              priceFetcher: deps.priceFetcher,
              safeFetch: deps.safeFetch,
              now: deps.now,
            },
          );
          return c.json({ quote }, 200);
        } catch (err) {
          throw mapTregError(err, "Failed to quote Treg enrichment.");
        }
      },
    )
    .post(
      "/projects/:id/enrich/treg/execute",
      requireOwner(),
      requireCapability("treg:paid_and_credentialed"),
      validateRequest("json", executeSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const body = c.req.valid("json");
        const waitSync = c.req.query("sync") === "1";

        if (!deps.boss) {
          throw new HttpError(
            503,
            "PAID_QUEUE_UNAVAILABLE",
            "Paid execution queue producer is not configured.",
          );
        }

        const pool = resolvePgPool(db, deps.getPool);

        try {
          const enqueued = await consumeApprovalAndEnqueuePaidRun(
            pool,
            deps.boss,
            principal.workspaceId,
            {
              projectId,
              approvalTokenId: body.approvalTokenId,
              brandIds: body.brandIds,
              endpoint: body.endpoint,
            },
            {
              vaultOptions: deps.vaultOptions,
              priceFetcher: deps.priceFetcher,
              safeFetch: deps.safeFetch,
              now: deps.now,
            },
          );

          if (!waitSync) {
            return c.json(
              {
                result: {
                  runId: enqueued.runId,
                  workspaceId: enqueued.workspaceId,
                  projectId: enqueued.projectId,
                  endpoint: enqueued.endpoint,
                  channel: enqueued.channel,
                  status: "queued" as const,
                  quotedCostUsd: enqueued.quotedCostUsd,
                  actualCostUsd: null,
                  costStatus: enqueued.costStatus,
                  results: [],
                },
              },
              202,
            );
          }

          const syncBoss = deps.boss as BossWithCompletion;
          const claim = await claimPaidJobById(
            pool,
            deps.boss,
            enqueued.jobId,
            validatedPgBossSchema,
          );

          if (claim.kind === "wait_for_worker") {
            const detail = await waitForPaidRunCompletion(
              db,
              principal.workspaceId,
              enqueued.runId,
              { signal: c.req.raw.signal },
            );
            if (!detail) {
              throw new HttpError(404, "NOT_FOUND", "Paid run not found.");
            }
            const isTerminal =
              detail.run.status === "completed" ||
              detail.run.status === "failed";
            return c.json({ result: detail.result }, isTerminal ? 200 : 202);
          }

          try {
            const result = await executePaidRunJob(pool, enqueued.jobPayload, {
              boss: deps.boss,
              expectedJobId: enqueued.jobId,
              transport: deps.tregTransport,
              vaultOptions: deps.vaultOptions,
              priceFetcher: deps.priceFetcher,
              safeFetch: deps.safeFetch,
              now: deps.now,
              signal: c.req.raw.signal,
              notifyChannel: deps.notifyChannel,
            });
            if (
              claim.manageCompletion &&
              typeof syncBoss.complete === "function"
            ) {
              await syncBoss
                .complete(TREG_PAID_QUEUE_NAME, enqueued.jobId)
                .catch(() => undefined);
            }
            return c.json({ result }, 200);
          } catch (execErr) {
            if (claim.manageCompletion && typeof syncBoss.fail === "function") {
              await syncBoss
                .fail(TREG_PAID_QUEUE_NAME, enqueued.jobId)
                .catch(() => undefined);
            }
            throw execErr;
          }
        } catch (err) {
          throw mapTregError(err, "Failed to execute Treg enrichment.");
        }
      },
    )
    .post(
      "/projects/:id/enrich/treg/reconcile",
      requireOwner(),
      requireCapability("treg:paid_and_credentialed"),
      validateRequest("json", reconcileSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const body = c.req.valid("json");

        // Verify workspace -> project ownership before reconciling
        const [ownedProject] = await db
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.id, projectId),
              eq(projects.workspaceId, principal.workspaceId),
            ),
          )
          .limit(1);

        if (!ownedProject) {
          throw new HttpError(
            404,
            "PROJECT_NOT_FOUND",
            "Project not found in workspace.",
          );
        }

        // Verify the target attempt belongs to THIS workspace AND project
        const [scopedAttempt] = await db
          .select({ id: paidOperationAttempts.id })
          .from(paidOperationAttempts)
          .where(
            and(
              eq(paidOperationAttempts.id, body.attemptId),
              eq(paidOperationAttempts.workspaceId, principal.workspaceId),
              eq(paidOperationAttempts.projectId, projectId),
            ),
          )
          .limit(1);

        if (!scopedAttempt) {
          throw new HttpError(
            404,
            "ATTEMPT_NOT_FOUND",
            `Paid operation attempt "${body.attemptId}" was not found in this project.`,
          );
        }

        const pool = resolvePgPool(db, deps.getPool);

        try {
          if (body.resolution !== undefined) {
            if (!body.auditNote) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "Non-empty auditNote is required when resolving an uncertain paid attempt.",
              );
            }

            // Strictly derive actorRole ("owner") and resolvedByUserId from verified principal
            const result = await resolveUncertainPaidAttempt(
              pool,
              principal.workspaceId,
              {
                attemptId: body.attemptId,
                resolution: body.resolution,
                confirmedCostMicro: body.confirmedCostMicro,
                resolvedByUserId: principal.userId,
                actorRole: "owner",
                auditNote: body.auditNote,
              },
              { now: deps.now, notifyChannel: deps.notifyChannel },
            );
            return c.json({ result }, 200);
          }

          const result = await reconcilePaidAttempt(
            pool,
            deps.boss ?? null,
            principal.workspaceId,
            body.attemptId,
            {
              force: body.force,
              now: deps.now,
              notifyChannel: deps.notifyChannel,
            },
          );
          return c.json({ result }, 200);
        } catch (err) {
          throw mapTregError(err, "Failed to reconcile paid attempt.");
        }
      },
    )
    .get(
      "/treg/find-page-id",
      requireOwner(),
      requireCapability("treg:paid_and_credentialed"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const q = (c.req.query("q") || "").trim();

        if (q.length < 2 || q.length > 120) {
          throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "Query parameter `q` must be between 2 and 120 characters.",
          );
        }

        try {
          const result = await searchMetaPageIdsViaTreg(
            db,
            principal.workspaceId,
            q,
            {
              vaultOptions: deps.vaultOptions,
              tregTransport: deps.tregTransport,
              safeFetch: deps.safeFetch,
              signal: c.req.raw.signal,
            },
          );
          return c.json(result, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof VaultUnavailableError) {
            throw new HttpError(503, "VAULT_UNAVAILABLE", err.message);
          }
          if (err instanceof TregPolicyError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
              err.details,
            );
          }
          throw new HttpError(
            502,
            "BAD_GATEWAY",
            redactSecretValue(
              err instanceof Error
                ? err.message
                : "Failed to search Meta Page IDs.",
            ),
          );
        }
      },
    );
}
