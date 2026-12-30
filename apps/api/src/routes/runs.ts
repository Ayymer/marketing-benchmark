import {
  createRun,
  getRunDetail,
  reconcileStaleRuns,
  updateRunProgress,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { getPaidRunDetail } from "@perca/core/paid";
import { Hono } from "hono";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError } from "../http/errors.js";

export interface Layer1RunEnqueueInput {
  workspaceId: string;
  projectId: string;
  runId: string;
}

export interface Layer1SyncOutcome {
  status?: "completed" | "failed";
}

export interface RunsRouteDeps {
  getDb?: () => AppDb;
  notifyChannel?: string;
  enqueueLayer1Run?: (
    input: Layer1RunEnqueueInput,
  ) => Promise<string> | Promise<void>;
  runLayer1Sync?: (
    input: Layer1RunEnqueueInput,
  ) => Promise<Layer1SyncOutcome> | Promise<void>;
}

export function createRunsRouter(deps: RunsRouteDeps = {}) {
  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  return new Hono<AppEnv>()
    .post(
      "/projects/:id/runs",
      requireCapability("runs:layer1_trigger"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const waitSync = c.req.query("sync") === "1";

        if (waitSync && !deps.runLayer1Sync) {
          throw new HttpError(
            503,
            "LAYER1_SYNC_UNAVAILABLE",
            "Synchronous Layer 1 runner is not configured.",
          );
        }

        const created = await createRun(db, principal.workspaceId, projectId, {
          layerScope: "layer1",
          status: "queued",
          quotedCostUsd: 0,
          actualCostUsd: 0,
          costStatus: "free",
        });

        if (!created) {
          throw new HttpError(404, "NOT_FOUND", "Project not found.");
        }

        if (waitSync && deps.runLayer1Sync) {
          let syncOutcome: Layer1SyncOutcome | undefined;
          let syncThrew = false;

          try {
            const raw = await deps.runLayer1Sync({
              workspaceId: principal.workspaceId,
              projectId,
              runId: created.id,
            });
            syncOutcome = raw ?? undefined;
          } catch {
            syncThrew = true;
          }

          const current = await getRunDetail(
            db,
            principal.workspaceId,
            created.id,
          );
          let finalStatus = current?.run.status ?? "failed";

          if (syncThrew) {
            if (finalStatus !== "failed") {
              await updateRunProgress(
                db,
                principal.workspaceId,
                projectId,
                created.id,
                {
                  status: "failed",
                  completedAt: new Date(),
                },
                { notifyChannel: deps.notifyChannel },
              ).catch(() => undefined);
            }
            finalStatus = "failed";
          } else if (
            (finalStatus === "queued" || finalStatus === "running") &&
            (syncOutcome?.status === "completed" ||
              syncOutcome?.status === "failed")
          ) {
            await updateRunProgress(
              db,
              principal.workspaceId,
              projectId,
              created.id,
              {
                status: syncOutcome.status,
                completedAt: new Date(),
              },
              { notifyChannel: deps.notifyChannel },
            );
            finalStatus = syncOutcome.status;
          }

          return c.json(
            { runId: created.id, status: finalStatus },
            finalStatus === "completed" ? 201 : 500,
          );
        }

        if (deps.enqueueLayer1Run) {
          try {
            await deps.enqueueLayer1Run({
              workspaceId: principal.workspaceId,
              projectId,
              runId: created.id,
            });
          } catch (err) {
            await updateRunProgress(
              db,
              principal.workspaceId,
              projectId,
              created.id,
              {
                status: "failed",
                completedAt: new Date(),
              },
              { notifyChannel: deps.notifyChannel },
            ).catch(() => undefined);
            throw new HttpError(
              503,
              "ENQUEUE_FAILED",
              err instanceof Error
                ? err.message
                : "Failed to enqueue Layer 1 run.",
            );
          }
        }

        return c.json({ runId: created.id, status: "queued" as const }, 202);
      },
    )
    .get("/runs/:id", requireCapability("workspace:read"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const runId = c.req.param("id");

      await reconcileStaleRuns(db, principal.workspaceId, {
        notifyChannel: deps.notifyChannel,
      });

      const detail = await getRunDetail(db, principal.workspaceId, runId);
      if (!detail) {
        throw new HttpError(404, "NOT_FOUND", "Run not found.");
      }

      if (detail.run.layerScope === "layer2_treg") {
        const paidDetail = await getPaidRunDetail(
          db,
          principal.workspaceId,
          runId,
        );
        if (!paidDetail) {
          throw new HttpError(404, "NOT_FOUND", "Run not found.");
        }
        return c.json(paidDetail, 200);
      }

      return c.json(
        {
          run: detail.run,
          observations: detail.observations,
        },
        200,
      );
    });
}
