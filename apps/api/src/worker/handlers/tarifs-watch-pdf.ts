import { type SafeFetchPort, watchTarifPdf } from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { safeFetch as defaultSafeFetch } from "@perca/core/net";
import type PgBoss from "pg-boss";
import {
  sanitizeWorkerError,
  type TarifWatchPdfJobPayload,
} from "../queues.js";

export interface TarifsWatchPdfHandlerDeps {
  db: AppDb;
  safeFetch?: SafeFetchPort;
}

export interface TarifsWatchPdfHandlerContext {
  job: PgBoss.JobWithMetadata<TarifWatchPdfJobPayload>;
  signal: AbortSignal;
}

function validateTarifWatchPdfPayload(raw: unknown): TarifWatchPdfJobPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid tarifs.watch-pdf job payload: expected object.");
  }
  const obj = raw as Record<string, unknown>;
  const workspaceId =
    typeof obj.workspaceId === "string" ? obj.workspaceId.trim() : "";
  const projectId =
    typeof obj.projectId === "string" ? obj.projectId.trim() : "";
  const brandId = typeof obj.brandId === "string" ? obj.brandId.trim() : "";

  if (!workspaceId || !projectId || !brandId) {
    throw new Error(
      "Invalid tarifs.watch-pdf job payload: workspaceId, projectId, and brandId are required.",
    );
  }

  return {
    workspaceId,
    projectId,
    brandId,
    ...(typeof obj.watchId === "string" && obj.watchId.trim()
      ? { watchId: obj.watchId.trim() }
      : {}),
    ...(typeof obj.pdfUrl === "string" && obj.pdfUrl.trim()
      ? { pdfUrl: obj.pdfUrl.trim() }
      : {}),
    ...(typeof obj.label === "string" && obj.label.trim()
      ? { label: obj.label.trim() }
      : {}),
    ...(typeof obj.force === "boolean" ? { force: obj.force } : {}),
  };
}

export function createTarifsWatchPdfHandler(deps: TarifsWatchPdfHandlerDeps) {
  const safeFetch: SafeFetchPort = deps.safeFetch ?? defaultSafeFetch;

  return async function handleTarifsWatchPdfJob({
    job,
    signal,
  }: TarifsWatchPdfHandlerContext) {
    try {
      const payload = validateTarifWatchPdfPayload(job.data);
      const result = await watchTarifPdf(
        deps.db,
        payload.workspaceId,
        payload.projectId,
        payload.brandId,
        {
          watchId: payload.watchId,
          pdfUrl: payload.pdfUrl,
          label: payload.label,
          force: payload.force,
        },
        {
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
