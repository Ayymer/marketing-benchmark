import { type SafeFetchPort, syncDatagouvTarifs } from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { safeFetch as defaultSafeFetch } from "@perca/core/net";
import type PgBoss from "pg-boss";
import {
  sanitizeWorkerError,
  type TarifSyncDatagouvJobPayload,
} from "../queues.js";

export interface TarifsSyncDatagouvHandlerDeps {
  db: AppDb;
  safeFetch?: SafeFetchPort;
}

export interface TarifsSyncDatagouvHandlerContext {
  job: PgBoss.JobWithMetadata<TarifSyncDatagouvJobPayload>;
  signal: AbortSignal;
}

function validateTarifSyncDatagouvPayload(
  raw: unknown,
): TarifSyncDatagouvJobPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      "Invalid tarifs.sync-datagouv job payload: expected object.",
    );
  }
  const obj = raw as Record<string, unknown>;
  const workspaceId =
    typeof obj.workspaceId === "string" ? obj.workspaceId.trim() : "";
  const projectId =
    typeof obj.projectId === "string" ? obj.projectId.trim() : "";

  if (!workspaceId || !projectId) {
    throw new Error(
      "Invalid tarifs.sync-datagouv job payload: workspaceId and projectId are required.",
    );
  }

  return {
    workspaceId,
    projectId,
    ...(typeof obj.force === "boolean" ? { force: obj.force } : {}),
    ...(typeof obj.sourceUrl === "string" && obj.sourceUrl.trim()
      ? { sourceUrl: obj.sourceUrl.trim() }
      : {}),
  };
}

export function createTarifsSyncDatagouvHandler(
  deps: TarifsSyncDatagouvHandlerDeps,
) {
  const safeFetch: SafeFetchPort = deps.safeFetch ?? defaultSafeFetch;

  return async function handleTarifsSyncDatagouvJob({
    job,
    signal,
  }: TarifsSyncDatagouvHandlerContext) {
    try {
      const payload = validateTarifSyncDatagouvPayload(job.data);
      const result = await syncDatagouvTarifs(
        deps.db,
        payload.workspaceId,
        payload.projectId,
        {
          force: payload.force,
          sourceUrl: payload.sourceUrl,
          safeFetch,
          fetchOptions: { signal },
        },
      );
      return result;
    } catch (err) {
      throw sanitizeWorkerError(err);
    }
  };
}
