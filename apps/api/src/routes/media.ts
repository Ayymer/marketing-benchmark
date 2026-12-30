import type { SafeFetchPort } from "@perca/core";
import type { AppDb } from "@perca/core/db";
import {
  cacheRemoteMediaAsset,
  getMediaSettingsWithStats,
  MAX_MAX_CACHE_MB,
  MEDIA_KINDS,
  MediaCacheError,
  type MediaCacheRuntimeDeps,
  type MediaKind,
  MIN_MAX_CACHE_MB,
  readCachedMediaAsset,
  selectPreferredVideoStream,
  updateWorkspaceMediaSettings,
} from "@perca/core/media";
import {
  type StorageProvider,
  StorageRangeError,
  type StorageReadResult,
  StorageSecurityError,
} from "@perca/core/storage";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireCapability, requireOwner } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface EnqueueMediaCacheInput {
  workspaceId: string;
  sourceUrl: string;
  mediaKind: MediaKind;
  declaredWidth: number | null;
  declaredHeight: number | null;
  declaredDurationSec: number | null;
}

export interface MediaRouteDeps {
  getDb?: () => AppDb;
  storage?: StorageProvider;
  mediaCache?: MediaCacheRuntimeDeps;
  safeFetch?: SafeFetchPort;
  enqueueMediaCache?: (
    input: EnqueueMediaCacheInput,
  ) => Promise<{ jobId: string } | string>;
}

const cacheMediaSchema = z
  .object({
    url: z.string().trim().min(1).max(2000).optional(),
    mediaKind: z.enum(MEDIA_KINDS).default("image"),
    videoHdUrl: z.string().trim().max(2000).nullable().optional(),
    videoSdUrl: z.string().trim().max(2000).nullable().optional(),
    videoUrl: z.string().trim().max(2000).nullable().optional(),
    declaredWidth: z
      .number()
      .int()
      .positive()
      .max(20_000)
      .nullable()
      .optional(),
    declaredHeight: z
      .number()
      .int()
      .positive()
      .max(20_000)
      .nullable()
      .optional(),
    declaredDurationSec: z
      .number()
      .positive()
      .max(86_400)
      .nullable()
      .optional(),
  })
  .refine(
    (data) =>
      Boolean(data.url || data.videoHdUrl || data.videoSdUrl || data.videoUrl),
    {
      message:
        "Provide either `url` or at least one video stream URL (`videoHdUrl`, `videoSdUrl`, `videoUrl`).",
    },
  );

const patchMediaSettingsSchema = z.object({
  channelVideoPolicies: z.record(z.string(), z.boolean()).optional(),
  maxCacheMb: z
    .number()
    .int()
    .min(MIN_MAX_CACHE_MB)
    .max(MAX_MAX_CACHE_MB)
    .optional(),
});

function toStatus(status: number): ContentfulStatusCode {
  if (status >= 400 && status <= 599) {
    return status as ContentfulStatusCode;
  }
  return 500;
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
          // ignore if already released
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

export function createMediaRouter(deps: MediaRouteDeps = {}) {
  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  const resolveStorage = (): StorageProvider => {
    const provider = deps.storage ?? deps.mediaCache?.storage;
    if (!provider) {
      throw new HttpError(
        503,
        "STORAGE_UNAVAILABLE",
        "Media storage provider is not configured.",
      );
    }
    return provider;
  };

  return new Hono<AppEnv>()
    .get("/media/:assetId", requireCapability("media:read"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const assetId = c.req.param("assetId");
      const rangeHeader = c.req.header("range") ?? null;
      const storage = resolveStorage();

      try {
        const result = await readCachedMediaAsset(
          db,
          principal.workspaceId,
          assetId,
          storage,
          {
            rangeHeader,
            signal: c.req.raw.signal,
          },
        );
        if (!result) {
          throw new HttpError(
            404,
            "NOT_FOUND",
            "Cached media asset not found.",
          );
        }

        if (result.storageResult.status === 416) {
          return new Response(null, {
            status: 416,
            headers: {
              "content-range": result.storageResult.contentRange,
              "accept-ranges": "bytes",
              "x-content-type-options": "nosniff",
            },
          });
        }

        const headers: Record<string, string> = {
          "content-type": result.asset.mimeType,
          "content-length": String(result.storageResult.contentLength),
          "accept-ranges": "bytes",
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=300, must-revalidate",
          etag:
            result.storageResult.etag ??
            `"sha256-${result.asset.contentSha256}"`,
        };

        if (result.storageResult.status === 206 && result.storageResult.range) {
          headers["content-range"] =
            `bytes ${result.storageResult.range.start}-${result.storageResult.range.end}/${result.storageResult.totalSize}`;
        }

        const bodyStream = createAbortSafeStream(
          result.storageResult,
          c.req.raw.signal,
        );
        return new Response(bodyStream, {
          status: result.storageResult.status,
          headers,
        });
      } catch (err) {
        if (err instanceof HttpError) throw err;
        if (err instanceof StorageRangeError) {
          return new Response(null, {
            status: 416,
            headers: {
              "content-range": err.contentRange,
              "accept-ranges": "bytes",
              "x-content-type-options": "nosniff",
            },
          });
        }
        if (err instanceof StorageSecurityError) {
          throw new HttpError(400, err.code, err.message);
        }
        if (err instanceof MediaCacheError) {
          throw new HttpError(toStatus(err.httpStatus), err.code, err.message);
        }
        throw new HttpError(
          500,
          "INTERNAL_ERROR",
          "Failed to read cached media asset.",
        );
      }
    })
    .post(
      "/media/cache",
      requireCapability("media:cache_and_sync"),
      validateRequest("json", cacheMediaSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const data = c.req.valid("json");
        const isAsync = c.req.query("async") === "1";

        let targetUrl = data.url || "";
        let estimatedHeight = data.declaredHeight ?? null;

        if (!targetUrl || data.mediaKind === "video") {
          const selected = selectPreferredVideoStream({
            videoHdUrl: data.videoHdUrl,
            videoSdUrl: data.videoSdUrl,
            videoUrl: data.videoUrl || data.url,
            videoHeight: data.declaredHeight ?? null,
          });
          if (selected) {
            targetUrl = selected.url;
            if (estimatedHeight === null) {
              estimatedHeight = selected.estimatedHeight;
            }
          }
        }

        if (!targetUrl) {
          throw new HttpError(
            400,
            "INVALID_URL",
            "No valid http:// or https:// media URL provided.",
          );
        }

        if (isAsync) {
          if (!deps.enqueueMediaCache) {
            throw new HttpError(
              503,
              "MEDIA_QUEUE_UNAVAILABLE",
              "Async media cache queue is not configured.",
            );
          }
          const enqueued = await deps.enqueueMediaCache({
            workspaceId: principal.workspaceId,
            sourceUrl: targetUrl,
            mediaKind: data.mediaKind,
            declaredWidth: data.declaredWidth ?? null,
            declaredHeight: estimatedHeight,
            declaredDurationSec: data.declaredDurationSec ?? null,
          });
          const jobId =
            typeof enqueued === "string" ? enqueued : enqueued.jobId;
          return c.json({ jobId, status: "queued" as const }, 202);
        }

        const storage = resolveStorage();
        const runtimeDeps: MediaCacheRuntimeDeps = {
          ...(deps.mediaCache ?? { storage }),
          storage: deps.mediaCache?.storage ?? storage,
          safeFetch: deps.mediaCache?.safeFetch ?? deps.safeFetch,
          signal: c.req.raw.signal,
        };

        try {
          const result = await cacheRemoteMediaAsset(
            db,
            principal.workspaceId,
            {
              sourceUrl: targetUrl,
              mediaKind: data.mediaKind,
              declaredWidth: data.declaredWidth ?? null,
              declaredHeight: estimatedHeight,
              declaredDurationSec: data.declaredDurationSec ?? null,
              throwOnError: true,
            },
            runtimeDeps,
          );

          return c.json(
            {
              asset: result.asset,
              localUrl: result.asset.localUrl,
              deduplicated: result.deduplicated,
              reusedByUrl: result.reusedByUrl,
            },
            result.deduplicated ? 200 : 201,
          );
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof MediaCacheError) {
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
            "MEDIA_CACHE_ERROR",
            err instanceof Error ? err.message : "Failed to cache media asset.",
          );
        }
      },
    )
    .get("/settings/media", requireCapability("workspace:read"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      try {
        const data = await getMediaSettingsWithStats(db, principal.workspaceId);
        return c.json(data, 200);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(
          500,
          "INTERNAL_ERROR",
          err instanceof Error ? err.message : "Failed to load media settings.",
        );
      }
    })
    .patch(
      "/settings/media",
      requireOwner(),
      requireCapability("settings:media_write"),
      validateRequest("json", patchMediaSettingsSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const body = c.req.valid("json");

        try {
          const updated = await updateWorkspaceMediaSettings(
            db,
            principal.workspaceId,
            body,
          );
          return c.json(updated, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof MediaCacheError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          throw new HttpError(
            400,
            "INVALID_SETTINGS",
            err instanceof Error
              ? err.message
              : "Failed to update media settings.",
          );
        }
      },
    );
}
