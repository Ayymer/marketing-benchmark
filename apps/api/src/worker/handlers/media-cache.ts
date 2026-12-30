import type { AppDb } from "@perca/core/db";
import {
  AsyncSemaphore,
  cacheRemoteMediaAsset,
  MEDIA_KINDS,
  type MediaCacheRuntimeDeps,
  type MediaKind,
} from "@perca/core/media";
import type PgBoss from "pg-boss";
import { type MediaCacheJobPayload, sanitizeWorkerError } from "../queues.js";

export interface MediaCacheHandlerDeps {
  db: AppDb;
  mediaCache?: MediaCacheRuntimeDeps;
  /** Worker-wide concurrency-1 semaphore capping active `ffmpeg` transcodes at 1. */
  semaphore?: AsyncSemaphore;
}

export interface MediaCacheHandlerContext {
  job: PgBoss.JobWithMetadata<MediaCacheJobPayload>;
  signal: AbortSignal;
}

function validateMediaCachePayload(raw: unknown): MediaCacheJobPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid media.cache job payload: expected object.");
  }
  const obj = raw as Record<string, unknown>;
  const workspaceId =
    typeof obj.workspaceId === "string" ? obj.workspaceId.trim() : "";
  const sourceUrl =
    typeof obj.sourceUrl === "string" ? obj.sourceUrl.trim() : "";
  const mediaKind = obj.mediaKind as MediaKind;

  if (!workspaceId || !sourceUrl) {
    throw new Error(
      "Invalid media.cache job payload: workspaceId and sourceUrl are required.",
    );
  }
  if (!MEDIA_KINDS.includes(mediaKind)) {
    throw new Error(
      `Invalid media.cache job payload: unsupported mediaKind "${String(mediaKind)}".`,
    );
  }

  return {
    workspaceId,
    sourceUrl,
    mediaKind,
    declaredWidth:
      typeof obj.declaredWidth === "number" ? obj.declaredWidth : null,
    declaredHeight:
      typeof obj.declaredHeight === "number" ? obj.declaredHeight : null,
    declaredDurationSec:
      typeof obj.declaredDurationSec === "number"
        ? obj.declaredDurationSec
        : null,
  };
}

export function createMediaCacheHandler(deps: MediaCacheHandlerDeps) {
  const semaphore = deps.semaphore ?? new AsyncSemaphore(1);

  return async function handleMediaCacheJob({
    job,
    signal,
  }: MediaCacheHandlerContext) {
    if (!deps.mediaCache) {
      throw new Error(
        "media.cache worker handler requires configured MediaCacheRuntimeDeps.",
      );
    }

    const payload = validateMediaCachePayload(job.data);
    let release: (() => void) | null = null;
    try {
      release = await semaphore.acquire(signal);
      return await cacheRemoteMediaAsset(
        deps.db,
        payload.workspaceId,
        {
          sourceUrl: payload.sourceUrl,
          mediaKind: payload.mediaKind,
          declaredWidth: payload.declaredWidth ?? null,
          declaredHeight: payload.declaredHeight ?? null,
          declaredDurationSec: payload.declaredDurationSec ?? null,
          throwOnError: true,
        },
        {
          ...deps.mediaCache,
          signal,
        },
      );
    } catch (err) {
      throw sanitizeWorkerError(err);
    } finally {
      release?.();
    }
  };
}
