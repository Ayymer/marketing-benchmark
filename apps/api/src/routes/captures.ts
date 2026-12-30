import {
  CaptureSecurityError,
  deleteManualCapture,
  FLOW_CATEGORIES,
  getBrandManualCapture,
  listBrandManualCaptures,
  MAX_CAPTURE_BYTES,
  readManualCaptureFile,
  saveManualCapture,
  updateManualCapture,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import {
  type StorageProvider,
  type StorageReadResult,
  StorageSecurityError,
} from "@perca/core/storage";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError, jsonError } from "../http/errors.js";

/** Multipart HTTP envelope limit (25 MB) enforced separately from 20 MB MAX_CAPTURE_BYTES file limit. */
export const MAX_CAPTURE_MULTIPART_ENVELOPE_BYTES = 25 * 1024 * 1024;

export interface CapturesRouteDeps {
  getDb?: () => AppDb;
  storage?: StorageProvider;
}

const updateCaptureSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  notes: z.string().max(1000).optional(),
  section: z.string().trim().min(1).max(40).optional(),
  slotKey: z.string().trim().min(1).max(64).optional(),
  flowId: z.string().max(80).nullable().optional(),
  flowName: z.string().max(160).nullable().optional(),
  flowCategory: z.enum(FLOW_CATEGORIES).nullable().optional(),
  stepOrder: z.number().int().min(0).max(10_000).nullable().optional(),
  stepCaption: z.string().max(500).nullable().optional(),
});

function toStatus(status: number): ContentfulStatusCode {
  if (status >= 400 && status <= 599) {
    return status as ContentfulStatusCode;
  }
  return 500;
}

function readOptionalFormString(
  formData: FormData,
  key: string,
): string | undefined {
  const raw = formData.get(key);
  if (raw === null || raw === undefined || typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function createAbortSafeStream(
  storageResult: Extract<StorageReadResult, { status: 200 | 206 }>,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  const reader = storageResult.stream.getReader();
  let closed = false;

  const detach = () => {
    signal?.removeEventListener("abort", onAbort);
  };

  const cancelUpstream = () => {
    if (closed) return;
    closed = true;
    detach();
    void reader
      .cancel()
      .catch(() => undefined)
      .finally(() => {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
        void storageResult.cancel().catch(() => undefined);
      });
  };

  const onAbort = () => {
    cancelUpstream();
  };

  if (signal) {
    if (signal.aborted) {
      cancelUpstream();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (closed || signal?.aborted) {
        cancelUpstream();
        controller.close();
        return;
      }
      try {
        const { done, value } = await reader.read();
        if (done) {
          closed = true;
          detach();
          try {
            reader.releaseLock();
          } catch {
            // ignore
          }
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        cancelUpstream();
        controller.error(err);
      }
    },
    cancel() {
      cancelUpstream();
    },
  });
}

export function createCapturesRouter(deps: CapturesRouteDeps = {}) {
  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  const resolveStorage = (): StorageProvider => {
    if (!deps.storage) {
      throw new HttpError(
        503,
        "STORAGE_UNAVAILABLE",
        "Capture storage provider is not configured.",
      );
    }
    return deps.storage;
  };

  return new Hono<AppEnv>()
    .get(
      "/captures/:captureId/file",
      requireCapability("media:read"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const captureId = c.req.param("captureId");
        const preferInline = c.req.query("inline") === "1";
        const storage = resolveStorage();

        try {
          const result = await readManualCaptureFile(
            db,
            principal.workspaceId,
            captureId,
            storage,
            { preferInline },
          );
          if (!result) {
            throw new HttpError(404, "NOT_FOUND", "Capture not found.");
          }

          if (result.storageResult.status === 416) {
            return new Response(null, {
              status: 416,
              headers: {
                "content-range": result.storageResult.contentRange,
                "x-content-type-options": "nosniff",
              },
            });
          }

          const stream = createAbortSafeStream(
            result.storageResult,
            c.req.raw.signal,
          );

          return new Response(stream, {
            status: 200,
            headers: {
              "content-type": result.capture.mimeType,
              "content-length": String(result.storageResult.contentLength),
              "content-disposition": result.contentDisposition,
              "x-content-type-options": "nosniff",
              "cache-control": "private, no-store",
            },
          });
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof CaptureSecurityError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          if (err instanceof StorageSecurityError) {
            throw new HttpError(400, err.code, err.message);
          }
          throw new HttpError(
            500,
            "INTERNAL_ERROR",
            "Failed to read capture file.",
          );
        }
      },
    )
    .delete(
      "/captures/:captureId/file",
      requireCapability("workspace:write"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const captureId = c.req.param("captureId");
        const storage = resolveStorage();

        try {
          const deleted = await deleteManualCapture(
            db,
            principal.workspaceId,
            captureId,
            storage,
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "Capture not found.");
          }
          return c.json({ deleted: true }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof CaptureSecurityError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          throw new HttpError(
            500,
            "INTERNAL_ERROR",
            "Failed to delete capture file.",
          );
        }
      },
    )
    .get(
      "/projects/:id/brands/:brandId/captures",
      requireCapability("workspace:read"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const brandId = c.req.param("brandId");
        const section = c.req.query("section") || undefined;
        const flowId = c.req.query("flowId") || undefined;
        const flowCategory = c.req.query("flowCategory") || undefined;

        try {
          const captures = await listBrandManualCaptures(
            db,
            principal.workspaceId,
            projectId,
            brandId,
            { section, flowId, flowCategory },
          );
          if (captures === null) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json({ captures }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof CaptureSecurityError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          throw new HttpError(
            400,
            "BAD_REQUEST",
            err instanceof Error ? err.message : "Failed to list captures.",
          );
        }
      },
    )
    .post(
      "/projects/:id/brands/:brandId/captures",
      requireCapability("workspace:write"),
      bodyLimit({
        maxSize: MAX_CAPTURE_MULTIPART_ENVELOPE_BYTES,
        onError: (c) =>
          jsonError(
            c,
            413,
            "PAYLOAD_TOO_LARGE",
            "Multipart request exceeds the 25 MB maximum envelope size.",
          ),
      }),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const brandId = c.req.param("brandId");
        const storage = resolveStorage();

        try {
          const formData = await c.req.formData();
          const file = formData.get("file");
          if (!(file instanceof File)) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              "A file upload is required (`file` field).",
            );
          }

          if (file.size > MAX_CAPTURE_BYTES) {
            throw new HttpError(
              413,
              "FILE_TOO_LARGE",
              "File exceeds the 20 MB maximum size limit.",
            );
          }

          const section = String(formData.get("section") || "product_ux");
          const slotKey = String(formData.get("slotKey") || "custom_evidence");
          const title = String(formData.get("title") || "").trim();
          const notes = String(formData.get("notes") || "").trim();
          const flowId = readOptionalFormString(formData, "flowId");
          const flowName = readOptionalFormString(formData, "flowName");
          const flowCategory = readOptionalFormString(formData, "flowCategory");
          const stepOrder = readOptionalFormString(formData, "stepOrder");
          const stepCaption = readOptionalFormString(formData, "stepCaption");
          const buffer = Buffer.from(await file.arrayBuffer());

          if (buffer.byteLength > MAX_CAPTURE_BYTES) {
            throw new HttpError(
              413,
              "FILE_TOO_LARGE",
              "File exceeds the 20 MB maximum size limit.",
            );
          }

          const created = await saveManualCapture(
            db,
            principal.workspaceId,
            {
              projectId,
              brandId,
              section,
              slotKey,
              title: title || file.name,
              notes,
              flowId,
              flowName,
              flowCategory,
              stepOrder,
              stepCaption,
              fileName: file.name,
              mimeType: file.type,
              buffer,
            },
            storage,
          );

          if (!created) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json({ capture: created }, 201);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof CaptureSecurityError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          if (err instanceof StorageSecurityError) {
            throw new HttpError(400, err.code, err.message);
          }
          throw new HttpError(
            400,
            "BAD_REQUEST",
            err instanceof Error
              ? err.message
              : "Failed to upload manual capture.",
          );
        }
      },
    )
    .delete(
      "/projects/:id/brands/:brandId/captures",
      requireCapability("workspace:write"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const brandId = c.req.param("brandId");
        const captureId = c.req.query("captureId");

        if (!captureId) {
          throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "captureId query parameter is required.",
          );
        }

        const storage = resolveStorage();
        try {
          const deleted = await deleteManualCapture(
            db,
            principal.workspaceId,
            captureId,
            storage,
            { projectId, brandId },
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "Capture not found.");
          }
          return c.json({ deleted: true }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof CaptureSecurityError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          throw new HttpError(
            500,
            "INTERNAL_ERROR",
            "Failed to delete manual capture.",
          );
        }
      },
    )
    .get(
      "/projects/:id/brands/:brandId/captures/:captureId",
      requireCapability("workspace:read"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const brandId = c.req.param("brandId");
        const captureId = c.req.param("captureId");

        const capture = await getBrandManualCapture(
          db,
          principal.workspaceId,
          projectId,
          brandId,
          captureId,
        );
        if (!capture) {
          throw new HttpError(404, "NOT_FOUND", "Capture not found.");
        }
        return c.json({ capture }, 200);
      },
    )
    .patch(
      "/projects/:id/brands/:brandId/captures/:captureId",
      requireCapability("workspace:write"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const brandId = c.req.param("brandId");
        const captureId = c.req.param("captureId");

        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch {
          throw new HttpError(
            400,
            "INVALID_JSON",
            "Invalid JSON request body.",
          );
        }

        const parsed = updateCaptureSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "INVALID_FLOW_METADATA",
            "Invalid capture update payload.",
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
          const updated = await updateManualCapture(
            db,
            principal.workspaceId,
            projectId,
            brandId,
            captureId,
            parsed.data,
          );
          if (!updated) {
            throw new HttpError(404, "NOT_FOUND", "Capture not found.");
          }
          return c.json({ capture: updated }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof CaptureSecurityError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          throw new HttpError(
            400,
            "BAD_REQUEST",
            err instanceof Error ? err.message : "Failed to update capture.",
          );
        }
      },
    )
    .delete(
      "/projects/:id/brands/:brandId/captures/:captureId",
      requireCapability("workspace:write"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const projectId = c.req.param("id");
        const brandId = c.req.param("brandId");
        const captureId = c.req.param("captureId");
        const storage = resolveStorage();

        try {
          const deleted = await deleteManualCapture(
            db,
            principal.workspaceId,
            captureId,
            storage,
            { projectId, brandId },
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "Capture not found.");
          }
          return c.json({ deleted: true }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof CaptureSecurityError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          throw new HttpError(
            500,
            "INTERNAL_ERROR",
            "Failed to delete manual capture.",
          );
        }
      },
    );
}
