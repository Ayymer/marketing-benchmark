import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, gt, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { readJsonb } from "../db/jsonb.js";
import {
  cachedMediaAssets,
  DEFAULT_CHANNEL_VIDEO_POLICIES,
  workspaceMediaSettings,
} from "../db/schema/media-libraries.js";
import { collectorCache } from "../db/schema/projects.js";
import {
  type DnsLookupFn,
  type PinnedRequestTransport,
  safeFetch,
} from "../net/index.js";
import type {
  CachedMediaLookupEntry,
  MediaCachePort,
  SafeFetchPort,
  StorageProvider,
  StorageReadResult,
} from "../ports/index.js";
import { assertWorkspaceId, formatIso } from "../services/workspace-scope.js";
import type { CampaignAdCard } from "../shared/campaign-insights.js";
import {
  CAMPAIGN_CHANNELS,
  type CampaignChannel,
  normalizeCampaignChannel,
} from "../shared/campaign-taxonomy.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import {
  createFfmpegRunner,
  type FfmpegRunner,
  FfmpegRunnerError,
  type VideoProbeMetadata,
  withTempMediaDir,
} from "./ffmpeg-runner.js";
import {
  ALLOWED_IMAGE_MIME_EXT,
  ALLOWED_VIDEO_MIME_EXT,
  type CachedMediaAssetRecord,
  DEFAULT_MAX_CACHE_MB,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_VIDEO_BYTES,
  MAX_MAX_CACHE_MB,
  MEDIA_ASSET_STATUSES,
  MEDIA_KINDS,
  type MediaAssetStatus,
  MediaCacheError,
  type MediaCacheUsageStats,
  type MediaKind,
  type MediaSettingsWithStats,
  MIN_MAX_CACHE_MB,
  type SelectedVideoStream,
  type UpdateMediaSettingsInput,
  type VideoStreamCandidates,
  type WorkspaceMediaSettingsRecord,
} from "./types.js";

export type VideoProbeFn = (
  filePath: string,
  options?: { signal?: AbortSignal },
) => Promise<VideoProbeMetadata | null> | VideoProbeMetadata | null;

export type VideoScaleTo720pFn = (
  inputPath: string,
  outputPath: string,
  options?: { maxOutputBytes?: number; signal?: AbortSignal },
) => Promise<boolean> | boolean;

export interface VideoMediaWorkerDelegateInput {
  workspaceId: string;
  sourceUrl: string;
  mediaKind: "video";
  declaredWidth: number | null;
  declaredHeight: number | null;
  declaredDurationSec: number | null;
  throwOnError?: boolean;
  signal?: AbortSignal;
}

export type VideoMediaWorkerDelegate = (
  input: VideoMediaWorkerDelegateInput,
) => Promise<CacheRemoteMediaResult>;

export interface MediaCacheRuntimeDeps {
  storage: StorageProvider;
  /** Optional custom `SafeFetchPort`; defaults to unified DNS-pinned `safeFetch`. */
  safeFetch?: SafeFetchPort;
  /** Optional DNS lookup & pinned socket transport for offline tests (never unpinned fetch). */
  dnsLookup?: DnsLookupFn;
  transport?: PinnedRequestTransport;
  timeoutMs?: number;
  maxRedirects?: number;
  maxImageBytes?: number;
  maxVideoBytes?: number;
  /** Optional byte-level quota override (deterministic tests without allocating MBs). */
  maxCacheBytesOverride?: number;
  /** Optional explicit `ffmpeg` runner; defaults to process-wide maxConcurrent=1 runner. */
  ffmpegRunner?: FfmpegRunner;
  probeVideo?: VideoProbeFn;
  scaleVideoTo720p?: VideoScaleTo720pFn;
  /**
   * Optional worker delegate for `mediaKind === "video"` caching/transcoding.
   * Used by the 512 MiB HTTP API container to offload all `ffprobe`/`ffmpeg`
   * work onto the dedicated worker (`media.cache` queue) while preserving the
   * synchronous HTTP response contract (P0.4).
   */
  cacheVideoViaWorker?: VideoMediaWorkerDelegate;
  /**
   * When true, refuses to download or invoke `ffprobe`/`ffmpeg` in-process for
   * `mediaKind === "video"` if `cacheVideoViaWorker` is absent.
   */
  disallowInProcessVideo?: boolean;
  signal?: AbortSignal;
  /**
   * Optional test-only hooks invoked strictly at phase boundaries to test
   * concurrency, generation-key isolation, and ambiguous-commit compensation.
   */
  hooks?: {
    afterReserveBeforeUpload?: () => Promise<void> | void;
    beforeCommitTx?: () => Promise<void> | void;
    afterCommitSimulateLostAck?: () => Promise<void> | void;
    /** Optional wrapper around TX #2 execution (e.g. simulate client disconnect while TX #2 is still in flight). */
    wrapCommitTx?: <T>(runTx2: () => Promise<T>) => Promise<T>;
  };
}

const MEDIA_RESERVATION_KEY_PREFIX = "media_res:";
const MEDIA_RESERVATION_CAPABILITY = "media_reservation";
const MEDIA_RESERVATION_PROVIDER = "media_cache";
const MEDIA_RESERVATION_DOMAIN = "internal";
const MEDIA_RESERVATION_TTL_MS = 60 * 60 * 1000;

/**
 * Tracks active in-process reservation markers (`cacheKey -> bytes`) per workspace
 * so even an explicit `{ resetInFlightReservations: true }` reconciliation preserves
 * live in-flight reservations belonging to this worker process while pruning stale
 * crashed-worker markers.
 */
const activeInProcessReservations = new Map<string, Map<string, number>>();

function trackInProcessReservation(
  workspaceId: string,
  reservationCacheKey: string,
  bytes: number,
): void {
  let wsMap = activeInProcessReservations.get(workspaceId);
  if (!wsMap) {
    wsMap = new Map<string, number>();
    activeInProcessReservations.set(workspaceId, wsMap);
  }
  wsMap.set(reservationCacheKey, bytes);
}

function untrackInProcessReservation(
  workspaceId: string,
  reservationCacheKey: string,
): void {
  const wsMap = activeInProcessReservations.get(workspaceId);
  if (!wsMap) return;
  wsMap.delete(reservationCacheKey);
  if (wsMap.size === 0) {
    activeInProcessReservations.delete(workspaceId);
  }
}

function getActiveInProcessReservationSnapshot(workspaceId: string): {
  keys: string[];
  totalBytes: number;
} {
  const wsMap = activeInProcessReservations.get(workspaceId);
  if (!wsMap || wsMap.size === 0) {
    return { keys: [], totalBytes: 0 };
  }
  let totalBytes = 0;
  const keys: string[] = [];
  for (const [k, bytes] of wsMap.entries()) {
    keys.push(k);
    totalBytes += bytes;
  }
  return { keys, totalBytes };
}

function normalizeMimeType(raw: string | null | undefined): string {
  return (
    String(raw || "")
      .split(";")[0]
      ?.trim()
      .toLowerCase() ?? ""
  );
}

export function buildMediaLocalUrl(assetId: string): string {
  return `/api/media/${encodeURIComponent(assetId)}`;
}

/**
 * Generates an immutable generation-specific object key for every physical blob
 * upload (`media/<workspaceId>/<shard>/<sha256>-<genUuid>.<ext>`), ensuring a
 * delayed orphan deletion or failed-upload compensation for an earlier upload can
 * NEVER delete a concurrently uploaded active blob with the same SHA-256.
 */
export function buildMediaObjectKey(
  workspaceId: string,
  contentSha256: string,
  ext: string,
  generationId: string = crypto.randomUUID(),
): string {
  const wsId = assertWorkspaceId(workspaceId);
  const shard = contentSha256.slice(0, 2);
  return `media/${wsId}/${shard}/${contentSha256}-${generationId}.${ext}`;
}

function hydrateAssetRow(
  row: typeof cachedMediaAssets.$inferSelect,
): CachedMediaAssetRecord {
  const mediaKind: MediaKind = (MEDIA_KINDS as readonly string[]).includes(
    row.mediaKind,
  )
    ? (row.mediaKind as MediaKind)
    : "image";
  const status: MediaAssetStatus = (
    MEDIA_ASSET_STATUSES as readonly string[]
  ).includes(row.status)
    ? (row.status as MediaAssetStatus)
    : "cached";
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    contentSha256: row.contentSha256,
    sourceUrl: row.sourceUrl,
    localRelPath: row.localRelPath,
    localUrl: buildMediaLocalUrl(row.id),
    mimeType: row.mimeType,
    mediaKind,
    width: row.width ?? null,
    height: row.height ?? null,
    durationSec: row.durationSec ?? null,
    sizeBytes: row.sizeBytes,
    resolutionCap: row.resolutionCap ?? null,
    status,
    refCount: row.refCount,
    createdAt: formatIso(row.createdAt),
  };
}

function normalizeChannelPolicies(raw: unknown): Record<string, boolean> {
  const merged: Record<string, boolean> = { ...DEFAULT_CHANNEL_VIDEO_POLICIES };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const allowedChannels = new Set<string>(CAMPAIGN_CHANNELS);
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const cleanKey = k.trim().toLowerCase();
      if (allowedChannels.has(cleanKey) && typeof v === "boolean") {
        merged[cleanKey] = v;
      }
    }
  }
  return merged;
}

function validateAllowedMediaMime(mimeType: string, kind: MediaKind): string {
  const allowed =
    kind === "video" ? ALLOWED_VIDEO_MIME_EXT : ALLOWED_IMAGE_MIME_EXT;
  const ext = allowed[mimeType];
  if (!ext) {
    throw new MediaCacheError(
      "UNSUPPORTED_MIME",
      `Unsupported ${kind} MIME type "${mimeType || "unknown"}". Allowed: ${Object.keys(allowed).join(", ")}.`,
      415,
    );
  }
  return ext;
}

async function ensureAndLockWorkspaceSettings(
  tx: AppDbOrTx,
  workspaceId: string,
): Promise<typeof workspaceMediaSettings.$inferSelect> {
  const now = new Date();
  await tx
    .insert(workspaceMediaSettings)
    .values({
      workspaceId,
      channelVideoPoliciesJson: { ...DEFAULT_CHANNEL_VIDEO_POLICIES },
      maxCacheMb: DEFAULT_MAX_CACHE_MB,
      reservedBytes: 0,
      updatedAt: now,
    })
    .onConflictDoNothing();

  const [locked] = await tx
    .select()
    .from(workspaceMediaSettings)
    .where(eq(workspaceMediaSettings.workspaceId, workspaceId))
    .for("update")
    .limit(1);

  if (!locked) {
    throw new MediaCacheError(
      "NOT_FOUND",
      `Workspace "${workspaceId}" media settings could not be locked.`,
      404,
    );
  }
  return locked;
}

/**
 * Computes exact committed unique physical storage bytes for active (`status = 'cached'`,
 * `ref_count > 0`) media assets in a workspace. Must be called inside a transaction
 * holding `workspace_media_settings FOR UPDATE` for race-free quota decisions.
 */
async function queryCommittedUniqueBytes(
  tx: AppDbOrTx,
  workspaceId: string,
): Promise<number> {
  const result = await tx.execute<{ total_bytes: string | number }>(sql`
    SELECT COALESCE(SUM(sub.size_bytes), 0)::bigint AS total_bytes
    FROM (
      SELECT DISTINCT ON (${cachedMediaAssets.localRelPath})
        ${cachedMediaAssets.sizeBytes} AS size_bytes
      FROM ${cachedMediaAssets}
      WHERE ${cachedMediaAssets.workspaceId} = ${workspaceId}
        AND ${cachedMediaAssets.status} = 'cached'
        AND ${cachedMediaAssets.refCount} > 0
        AND ${cachedMediaAssets.localRelPath} <> ''
      ORDER BY ${cachedMediaAssets.localRelPath}, ${cachedMediaAssets.createdAt} DESC
    ) sub
  `);
  const raw = result.rows[0]?.total_bytes ?? 0;
  return Math.max(0, Number(raw));
}

/* =========================================================================
 * Workspace Media Settings, Stats & Quota Reconciliation
 * ========================================================================= */

export async function getWorkspaceMediaSettings(
  db: AppDbOrTx,
  workspaceId: string,
): Promise<WorkspaceMediaSettingsRecord> {
  const wsId = assertWorkspaceId(workspaceId);
  const rows = await db
    .select()
    .from(workspaceMediaSettings)
    .where(eq(workspaceMediaSettings.workspaceId, wsId))
    .limit(1);

  if (rows[0]) {
    const parsedPolicies = readJsonb<Record<string, boolean>>(
      rows[0].channelVideoPoliciesJson,
      DEFAULT_CHANNEL_VIDEO_POLICIES,
    );
    return {
      workspaceId: rows[0].workspaceId,
      channelVideoPolicies: normalizeChannelPolicies(parsedPolicies),
      maxCacheMb: rows[0].maxCacheMb,
      reservedBytes: rows[0].reservedBytes,
      updatedAt: formatIso(rows[0].updatedAt),
    };
  }

  const now = new Date();
  await db
    .insert(workspaceMediaSettings)
    .values({
      workspaceId: wsId,
      channelVideoPoliciesJson: { ...DEFAULT_CHANNEL_VIDEO_POLICIES },
      maxCacheMb: DEFAULT_MAX_CACHE_MB,
      reservedBytes: 0,
      updatedAt: now,
    })
    .onConflictDoNothing();

  const [created] = await db
    .select()
    .from(workspaceMediaSettings)
    .where(eq(workspaceMediaSettings.workspaceId, wsId))
    .limit(1);

  if (created) {
    return {
      workspaceId: created.workspaceId,
      channelVideoPolicies: normalizeChannelPolicies(
        readJsonb<Record<string, boolean>>(
          created.channelVideoPoliciesJson,
          DEFAULT_CHANNEL_VIDEO_POLICIES,
        ),
      ),
      maxCacheMb: created.maxCacheMb,
      reservedBytes: created.reservedBytes,
      updatedAt: formatIso(created.updatedAt),
    };
  }

  return {
    workspaceId: wsId,
    channelVideoPolicies: { ...DEFAULT_CHANNEL_VIDEO_POLICIES },
    maxCacheMb: DEFAULT_MAX_CACHE_MB,
    reservedBytes: 0,
    updatedAt: formatIso(now),
  };
}

export async function computeMediaCacheStats(
  db: AppDbOrTx,
  workspaceId: string,
  settingsOverride?: WorkspaceMediaSettingsRecord,
): Promise<MediaCacheUsageStats> {
  const wsId = assertWorkspaceId(workspaceId);
  const settings =
    settingsOverride ?? (await getWorkspaceMediaSettings(db, wsId));

  const rows = await db
    .select()
    .from(cachedMediaAssets)
    .where(eq(cachedMediaAssets.workspaceId, wsId));

  let cachedAssets = 0;
  let failedAssets = 0;
  let skippedAssets = 0;
  const byKind = { image: 0, thumbnail: 0, video: 0 };
  const uniqueFileSizes = new Map<string, number>();

  for (const row of rows) {
    if (row.status === "cached" && row.refCount > 0) {
      cachedAssets++;
      if (row.localRelPath && !uniqueFileSizes.has(row.localRelPath)) {
        uniqueFileSizes.set(row.localRelPath, Math.max(0, row.sizeBytes || 0));
      }
      if (row.mediaKind === "video") byKind.video++;
      else if (row.mediaKind === "thumbnail") byKind.thumbnail++;
      else byKind.image++;
    } else if (row.status === "failed") {
      failedAssets++;
    } else if (row.status === "skipped") {
      skippedAssets++;
    }
  }

  let totalBytes = 0;
  for (const sz of uniqueFileSizes.values()) {
    totalBytes += sz;
  }
  const totalMb = Number((totalBytes / (1024 * 1024)).toFixed(2));
  const maxBytes = settings.maxCacheMb * 1024 * 1024;
  const usagePct =
    maxBytes > 0
      ? Number(Math.min(100, (totalBytes / maxBytes) * 100).toFixed(2))
      : 0;

  return {
    totalAssets: rows.length,
    cachedAssets,
    failedAssets,
    skippedAssets,
    uniqueFiles: uniqueFileSizes.size,
    totalBytes,
    reservedBytes: settings.reservedBytes,
    totalMb,
    maxCacheMb: settings.maxCacheMb,
    usagePct,
    byKind,
  };
}

export async function getMediaSettingsWithStats(
  db: AppDbOrTx,
  workspaceId: string,
): Promise<MediaSettingsWithStats> {
  const settings = await getWorkspaceMediaSettings(db, workspaceId);
  const stats = await computeMediaCacheStats(db, workspaceId, settings);
  return { settings, stats };
}

export async function updateWorkspaceMediaSettings(
  db: AppDb,
  workspaceId: string,
  patch: UpdateMediaSettingsInput,
): Promise<MediaSettingsWithStats> {
  const wsId = assertWorkspaceId(workspaceId);

  const updated = await db.transaction(async (tx) => {
    const locked = await ensureAndLockWorkspaceSettings(tx, wsId);
    const currentPolicies = normalizeChannelPolicies(
      readJsonb<Record<string, boolean>>(
        locked.channelVideoPoliciesJson,
        DEFAULT_CHANNEL_VIDEO_POLICIES,
      ),
    );
    const nextPolicies = { ...currentPolicies };

    if (patch.channelVideoPolicies !== undefined) {
      if (
        !patch.channelVideoPolicies ||
        typeof patch.channelVideoPolicies !== "object" ||
        Array.isArray(patch.channelVideoPolicies)
      ) {
        throw new MediaCacheError(
          "INVALID_SETTINGS",
          "channelVideoPolicies must be an object mapping channel names to booleans.",
          400,
        );
      }
      const allowedChannels = new Set<string>(CAMPAIGN_CHANNELS);
      for (const [k, v] of Object.entries(patch.channelVideoPolicies)) {
        const cleanKey = k.trim().toLowerCase();
        if (!allowedChannels.has(cleanKey)) {
          throw new MediaCacheError(
            "INVALID_SETTINGS",
            `Unknown channel "${k}" in channelVideoPolicies.`,
            400,
          );
        }
        if (typeof v !== "boolean") {
          throw new MediaCacheError(
            "INVALID_SETTINGS",
            `Video policy toggle for channel "${k}" must be a boolean.`,
            400,
          );
        }
        nextPolicies[cleanKey] = v;
      }
    }

    let nextMaxCacheMb = locked.maxCacheMb;
    if (patch.maxCacheMb !== undefined) {
      if (
        typeof patch.maxCacheMb !== "number" ||
        !Number.isInteger(patch.maxCacheMb) ||
        patch.maxCacheMb < MIN_MAX_CACHE_MB ||
        patch.maxCacheMb > MAX_MAX_CACHE_MB
      ) {
        throw new MediaCacheError(
          "INVALID_SETTINGS",
          `maxCacheMb must be an integer between ${MIN_MAX_CACHE_MB} and ${MAX_MAX_CACHE_MB}.`,
          400,
        );
      }
      nextMaxCacheMb = patch.maxCacheMb;
    }

    const now = new Date();
    const [row] = await tx
      .update(workspaceMediaSettings)
      .set({
        channelVideoPoliciesJson: nextPolicies,
        maxCacheMb: nextMaxCacheMb,
        updatedAt: now,
      })
      .where(eq(workspaceMediaSettings.workspaceId, wsId))
      .returning();

    return {
      workspaceId: wsId,
      channelVideoPolicies: nextPolicies,
      maxCacheMb: row?.maxCacheMb ?? nextMaxCacheMb,
      reservedBytes: row?.reservedBytes ?? locked.reservedBytes,
      updatedAt: formatIso(row?.updatedAt ?? now),
    } satisfies WorkspaceMediaSettingsRecord;
  });

  const stats = await computeMediaCacheStats(db, wsId, updated);
  return { settings: updated, stats };
}

export interface ReconcileWorkspaceMediaQuotaOptions {
  /**
   * Defaults to `false`: recomputes committed `usedBytes` from active
   * `cached_media_assets` WITHOUT wiping live `reserved_bytes`.
   * Set `true` ONLY during exclusive startup/recovery when no external uploads
   * are active (still preserves any live in-process reservations tracked by
   * this worker).
   */
  resetInFlightReservations?: boolean;
}

export interface ReconciledWorkspaceMediaQuota {
  workspaceId: string;
  previousReservedBytes: number;
  reservedBytes: number;
  usedBytes: number;
  maxCacheMb: number;
}

/**
 * Transactionally reconciles workspace media quota under `workspace_media_settings
 * FOR UPDATE`: recomputes live committed `usedBytes` from active `cached_media_assets`.
 * Preserves live `reserved_bytes` by default (`resetInFlightReservations: false`);
 * only resets stale reservations when explicitly requested via
 * `{ resetInFlightReservations: true }`, while still preserving any active
 * in-process reservations tracked in this worker.
 */
export async function reconcileWorkspaceMediaQuota(
  db: AppDb,
  workspaceId: string,
  options: ReconcileWorkspaceMediaQuotaOptions = {},
): Promise<ReconciledWorkspaceMediaQuota> {
  const wsId = assertWorkspaceId(workspaceId);
  const resetInFlight = Boolean(options.resetInFlightReservations);

  return db.transaction(async (tx) => {
    const locked = await ensureAndLockWorkspaceSettings(tx, wsId);
    const usedBytes = await queryCommittedUniqueBytes(tx, wsId);

    const { keys: activeKeys, totalBytes: activeLocalBytes } =
      getActiveInProcessReservationSnapshot(wsId);
    const nextReservedBytes = resetInFlight
      ? activeLocalBytes
      : locked.reservedBytes;

    if (resetInFlight) {
      // Prune stale/orphaned reservation markers (preserving any live in-process markers)
      const markerFilter = [
        eq(collectorCache.workspaceId, wsId),
        eq(collectorCache.capability, MEDIA_RESERVATION_CAPABILITY),
        eq(collectorCache.provider, MEDIA_RESERVATION_PROVIDER),
      ];
      if (activeKeys.length > 0) {
        markerFilter.push(notInArray(collectorCache.cacheKey, activeKeys));
      }
      await tx.delete(collectorCache).where(and(...markerFilter));
    }

    if (nextReservedBytes !== locked.reservedBytes) {
      await tx
        .update(workspaceMediaSettings)
        .set({
          reservedBytes: nextReservedBytes,
          updatedAt: new Date(),
        })
        .where(eq(workspaceMediaSettings.workspaceId, wsId));
    }

    return {
      workspaceId: wsId,
      previousReservedBytes: locked.reservedBytes,
      reservedBytes: nextReservedBytes,
      usedBytes,
      maxCacheMb: locked.maxCacheMb,
    };
  });
}

export function isChannelVideoAutoDownloadEnabled(
  channel: CampaignChannel | string,
  settings: Pick<WorkspaceMediaSettingsRecord, "channelVideoPolicies">,
): boolean {
  const norm = normalizeCampaignChannel(channel, "meta");
  if (norm in settings.channelVideoPolicies) {
    return Boolean(settings.channelVideoPolicies[norm]);
  }
  return Boolean(DEFAULT_CHANNEL_VIDEO_POLICIES[norm]);
}

/* =========================================================================
 * 720p Stream Selection
 * ========================================================================= */

export function selectPreferredVideoStream(
  candidates: VideoStreamCandidates,
): SelectedVideoStream | null {
  const hd = sanitizeHttpUrl(candidates.videoHdUrl);
  const sd = sanitizeHttpUrl(candidates.videoSdUrl);
  const fallback = sanitizeHttpUrl(candidates.videoUrl);
  const declaredHeight =
    typeof candidates.videoHeight === "number" &&
    Number.isFinite(candidates.videoHeight) &&
    candidates.videoHeight > 0
      ? Math.round(candidates.videoHeight)
      : null;

  if (hd && (declaredHeight === null || declaredHeight <= 720)) {
    return {
      url: hd,
      sourceVariant: "hd",
      estimatedHeight: declaredHeight,
    };
  }
  if (sd) {
    return {
      url: sd,
      sourceVariant: "sd",
      estimatedHeight:
        declaredHeight && declaredHeight <= 720 ? declaredHeight : 720,
    };
  }
  if (hd) {
    return {
      url: hd,
      sourceVariant: "hd",
      estimatedHeight: declaredHeight,
    };
  }
  if (fallback) {
    return {
      url: fallback,
      sourceVariant: "default",
      estimatedHeight: declaredHeight,
    };
  }
  return null;
}

/* =========================================================================
 * Core Transactional Cache Pipeline (External I/O Strictly Outside DB Tx!)
 * ========================================================================= */

export interface CacheRemoteMediaParams {
  sourceUrl: string;
  mediaKind: MediaKind;
  declaredWidth?: number | null;
  declaredHeight?: number | null;
  declaredDurationSec?: number | null;
  /** If true, throws MediaCacheError instead of returning failed/skipped record. */
  throwOnError?: boolean;
}

export interface CacheRemoteMediaResult {
  asset: CachedMediaAssetRecord;
  deduplicated: boolean;
  reusedByUrl: boolean;
}

export async function cacheRemoteMediaAsset(
  db: AppDb,
  workspaceId: string,
  params: CacheRemoteMediaParams,
  deps: MediaCacheRuntimeDeps,
): Promise<CacheRemoteMediaResult> {
  const wsId = assertWorkspaceId(workspaceId);
  const safeUrl = sanitizeHttpUrl(params.sourceUrl);
  if (!safeUrl) {
    throw new MediaCacheError(
      "INVALID_URL",
      "Media sourceUrl must be a valid http:// or https:// URL without embedded credentials.",
      400,
    );
  }

  if (deps.signal?.aborted) {
    throw new MediaCacheError(
      "ABORTED",
      "Media caching aborted by caller.",
      499,
    );
  }

  // 1. Fast path (read-only DB lookup + StorageProvider.head OUTSIDE any DB tx)
  const existingByUrl = await db
    .select()
    .from(cachedMediaAssets)
    .where(
      and(
        eq(cachedMediaAssets.workspaceId, wsId),
        eq(cachedMediaAssets.sourceUrl, safeUrl),
        eq(cachedMediaAssets.status, "cached"),
        gt(cachedMediaAssets.refCount, 0),
      ),
    )
    .orderBy(desc(cachedMediaAssets.createdAt))
    .limit(1);

  if (existingByUrl[0]?.localRelPath) {
    const head = await deps.storage
      .head(existingByUrl[0].localRelPath, { signal: deps.signal })
      .catch(() => null);
    if (head) {
      return {
        asset: hydrateAssetRow(existingByUrl[0]),
        deduplicated: true,
        reusedByUrl: true,
      };
    }
  }

  // 1b. Offload all video downloads & ffprobe/ffmpeg transcoding to the worker
  // process whenever configured (keeps the 512 MiB HTTP API container strictly
  // free of ffmpeg/ffprobe while preserving the synchronous response contract).
  if (params.mediaKind === "video") {
    if (deps.cacheVideoViaWorker) {
      try {
        return await deps.cacheVideoViaWorker({
          workspaceId: wsId,
          sourceUrl: safeUrl,
          mediaKind: "video",
          declaredWidth: params.declaredWidth ?? null,
          declaredHeight: params.declaredHeight ?? null,
          declaredDurationSec: params.declaredDurationSec ?? null,
          throwOnError: params.throwOnError,
          signal: deps.signal,
        });
      } catch (err) {
        if (err instanceof MediaCacheError && err.code === "ABORTED") {
          throw err;
        }
        if (params.throwOnError) {
          throw err;
        }
        return {
          asset: {
            id: crypto.randomUUID(),
            workspaceId: wsId,
            contentSha256: "",
            sourceUrl: safeUrl,
            localRelPath: "",
            mimeType: "application/octet-stream",
            mediaKind: "video",
            width: params.declaredWidth ?? null,
            height: params.declaredHeight ?? null,
            durationSec: params.declaredDurationSec ?? null,
            sizeBytes: 0,
            resolutionCap: null,
            status: "failed",
            refCount: 0,
            createdAt: new Date().toISOString(),
            localUrl: "",
          },
          deduplicated: false,
          reusedByUrl: false,
        };
      }
    }

    if (deps.disallowInProcessVideo) {
      throw new MediaCacheError(
        "VIDEO_WORKER_REQUIRED",
        "Video caching and transcoding must run in the dedicated worker process.",
        503,
      );
    }
  }

  // 2. External HTTP download via unified DNS-pinned safeFetch (STRICTLY OUTSIDE DB tx)
  const maxBytes =
    params.mediaKind === "video"
      ? (deps.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES)
      : (deps.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES);

  const acceptHeader =
    params.mediaKind === "video"
      ? "video/mp4,video/webm,video/quicktime,*/*;q=0.5"
      : "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5";

  let downloaded: { buffer: Buffer; mimeType: string; ext: string };
  try {
    const fetchRes = deps.safeFetch
      ? await deps.safeFetch(safeUrl, {
          method: "GET",
          allowBinary: true,
          maxBytes,
          timeoutMs: deps.timeoutMs ?? 15_000,
          maxRedirects: deps.maxRedirects ?? 3,
          headers: { accept: acceptHeader },
          signal: deps.signal,
        })
      : await safeFetch(safeUrl, {
          method: "GET",
          allowBinary: true,
          rejectOnMaxBytes: true,
          maxBytes,
          timeoutMs: deps.timeoutMs ?? 15_000,
          maxRedirects: deps.maxRedirects ?? 3,
          headers: { accept: acceptHeader },
          signal: deps.signal,
          dnsLookup: deps.dnsLookup,
          transport: deps.transport,
        });

    if (deps.signal?.aborted) {
      throw new MediaCacheError(
        "ABORTED",
        "Media download aborted by caller.",
        499,
      );
    }
    if (fetchRes.ssrfBlocked) {
      throw new MediaCacheError(
        "SSRF_BLOCKED",
        fetchRes.error || "Media URL blocked by SSRF protection.",
        403,
      );
    }
    if (fetchRes.status === 413 || fetchRes.truncated) {
      throw new MediaCacheError(
        "MEDIA_TOO_LARGE",
        fetchRes.error ||
          `Remote media exceeds maximum size limit of ${maxBytes} bytes.`,
        413,
      );
    }
    if (!fetchRes.ok || fetchRes.status < 200 || fetchRes.status >= 300) {
      throw new MediaCacheError(
        "FETCH_FAILED",
        fetchRes.error || `Media download failed with HTTP ${fetchRes.status}.`,
        502,
      );
    }

    const mimeType = normalizeMimeType(
      fetchRes.contentType ?? fetchRes.headers["content-type"],
    );
    const ext = validateAllowedMediaMime(mimeType, params.mediaKind);
    const buffer =
      fetchRes.buffer ??
      (fetchRes.text ? Buffer.from(fetchRes.text, "utf8") : Buffer.alloc(0));

    if (buffer.byteLength === 0) {
      throw new MediaCacheError(
        "FETCH_FAILED",
        "Downloaded media response was empty.",
        502,
      );
    }
    if (buffer.byteLength > maxBytes) {
      throw new MediaCacheError(
        "MEDIA_TOO_LARGE",
        `Remote media exceeds maximum size limit of ${maxBytes} bytes.`,
        413,
      );
    }

    downloaded = { buffer, mimeType, ext };
  } catch (err) {
    if (err instanceof MediaCacheError && err.code === "ABORTED") {
      throw err;
    }
    if (params.throwOnError) {
      if (err instanceof MediaCacheError) throw err;
      throw new MediaCacheError(
        "FETCH_FAILED",
        err instanceof Error ? err.message : "Failed to fetch remote media.",
        502,
      );
    }

    const now = new Date();
    const failedId = crypto.randomUUID();
    const failedRow: typeof cachedMediaAssets.$inferInsert = {
      id: failedId,
      workspaceId: wsId,
      contentSha256: "",
      sourceUrl: safeUrl,
      localRelPath: "",
      mimeType: "application/octet-stream",
      mediaKind: params.mediaKind,
      width: params.declaredWidth ?? null,
      height: params.declaredHeight ?? null,
      durationSec: params.declaredDurationSec ?? null,
      sizeBytes: 0,
      resolutionCap: null,
      status: "failed",
      refCount: 0,
      createdAt: now,
    };
    const [inserted] = await db
      .insert(cachedMediaAssets)
      .values(failedRow)
      .returning();
    return {
      asset: hydrateAssetRow(
        inserted ?? (failedRow as typeof cachedMediaAssets.$inferSelect),
      ),
      deduplicated: false,
      reusedByUrl: false,
    };
  }

  // 3. Optional async cancellable 720p video transcode (STRICTLY OUTSIDE DB tx)
  // Always normalizes transcoded 720p outputs (incl. WebM inputs) to MP4/H.264/AAC!
  let finalBuffer = downloaded.buffer;
  let finalMimeType = downloaded.mimeType;
  let finalExt = downloaded.ext;
  let width = params.declaredWidth ?? null;
  let height = params.declaredHeight ?? null;
  let durationSec = params.declaredDurationSec ?? null;
  let resolutionCap: string | null =
    params.mediaKind === "video"
      ? height !== null && height <= 720
        ? "720p"
        : "original"
      : null;

  if (params.mediaKind === "video") {
    // Default runner shares the process-wide maxConcurrent=1 semaphore!
    const runner = deps.ffmpegRunner ?? createFfmpegRunner();
    await withTempMediaDir("perca-media-720p-", async (tmpDir) => {
      const tmpIn = path.join(tmpDir, `in.${downloaded.ext}`);
      await fsp.writeFile(tmpIn, finalBuffer);

      const probed = deps.probeVideo
        ? await deps.probeVideo(tmpIn, { signal: deps.signal })
        : await runner.probeVideo(tmpIn, { signal: deps.signal });

      if (probed) {
        if (probed.width !== null) width = probed.width;
        if (probed.height !== null) height = probed.height;
        if (probed.durationSec !== null) durationSec = probed.durationSec;
      }

      if (height !== null && height <= 720) {
        resolutionCap = "720p";
      } else if (height !== null && height > 720) {
        // Normalize scaled output to `.mp4` (H.264/AAC + faststart) so WebM/MOV/MP4 all work cleanly
        const tmpOut = path.join(tmpDir, "out_720p.mp4");
        const scaled = deps.scaleVideoTo720p
          ? await deps.scaleVideoTo720p(tmpIn, tmpOut, {
              maxOutputBytes: maxBytes,
              signal: deps.signal,
            })
          : await runner.scaleVideoTo720p(tmpIn, tmpOut, {
              maxOutputBytes: maxBytes,
              signal: deps.signal,
            });

        if (scaled) {
          try {
            const outStat = await fsp.lstat(tmpOut);
            if (
              !outStat.isSymbolicLink() &&
              outStat.isFile() &&
              outStat.size > 0 &&
              outStat.size <= maxBytes
            ) {
              const scaledBuf = await fsp.readFile(tmpOut);
              if (
                scaledBuf.byteLength > 0 &&
                scaledBuf.byteLength <= maxBytes
              ) {
                finalBuffer = scaledBuf;
                finalExt = "mp4";
                finalMimeType = "video/mp4";
                height = 720;
                resolutionCap = "720p";
              }
            }
          } catch {
            // Gracefully keep original stream
          }
        }
      }
    }).catch((err) => {
      if (
        (err instanceof FfmpegRunnerError && err.code === "ABORTED") ||
        (err instanceof Error && err.name === "AbortError") ||
        deps.signal?.aborted
      ) {
        throw new MediaCacheError(
          "ABORTED",
          "Video transcode aborted by caller.",
          499,
        );
      }
    });
  }

  const contentSha256 = crypto
    .createHash("sha256")
    .update(finalBuffer)
    .digest("hex");
  // Immutable per-upload generation key (P0.1): never collides across concurrent upload/delete cycles
  const uploadGenerationKey = buildMediaObjectKey(
    wsId,
    contentSha256,
    finalExt,
  );
  const byteLength = finalBuffer.byteLength;

  // 4. Short TX #1: Serialize on workspace_media_settings FOR UPDATE for SHA-256 dedup & quota reservation
  type Phase1Outcome =
    | { kind: "dedup"; result: CacheRemoteMediaResult }
    | { kind: "skipped"; asset: CachedMediaAssetRecord; maxCacheMb: number }
    | { kind: "reserved"; reservationCacheKey: string };

  const phase1 = await db.transaction<Phase1Outcome>(async (tx) => {
    const lockedSettings = await ensureAndLockWorkspaceSettings(tx, wsId);

    const existingBySha = await tx
      .select()
      .from(cachedMediaAssets)
      .where(
        and(
          eq(cachedMediaAssets.workspaceId, wsId),
          eq(cachedMediaAssets.contentSha256, contentSha256),
          eq(cachedMediaAssets.status, "cached"),
          gt(cachedMediaAssets.refCount, 0),
        ),
      )
      .orderBy(desc(cachedMediaAssets.createdAt))
      .limit(1);

    if (existingBySha[0]?.localRelPath) {
      const exactSameUrl = await tx
        .select()
        .from(cachedMediaAssets)
        .where(
          and(
            eq(cachedMediaAssets.workspaceId, wsId),
            eq(cachedMediaAssets.sourceUrl, safeUrl),
            eq(cachedMediaAssets.contentSha256, contentSha256),
            eq(cachedMediaAssets.status, "cached"),
            gt(cachedMediaAssets.refCount, 0),
          ),
        )
        .limit(1);

      if (exactSameUrl[0]) {
        return {
          kind: "dedup",
          result: {
            asset: hydrateAssetRow(exactSameUrl[0]),
            deduplicated: true,
            reusedByUrl: true,
          },
        };
      }

      const aliasId = crypto.randomUUID();
      const now = new Date();
      const [aliasInserted] = await tx
        .insert(cachedMediaAssets)
        .values({
          id: aliasId,
          workspaceId: wsId,
          contentSha256,
          sourceUrl: safeUrl,
          localRelPath: existingBySha[0].localRelPath,
          mimeType: existingBySha[0].mimeType,
          mediaKind: params.mediaKind,
          width: width ?? existingBySha[0].width ?? null,
          height: height ?? existingBySha[0].height ?? null,
          durationSec: durationSec ?? existingBySha[0].durationSec ?? null,
          sizeBytes: existingBySha[0].sizeBytes,
          resolutionCap:
            resolutionCap ?? existingBySha[0].resolutionCap ?? null,
          status: "cached",
          refCount: 1,
          createdAt: now,
        })
        .returning();

      if (!aliasInserted) {
        throw new MediaCacheError(
          "FETCH_FAILED",
          "Failed to insert deduplicated media alias row.",
          500,
        );
      }

      return {
        kind: "dedup",
        result: {
          asset: hydrateAssetRow(aliasInserted),
          deduplicated: true,
          reusedByUrl: false,
        },
      };
    }

    const committedBytes = await queryCommittedUniqueBytes(tx, wsId);
    const maxCacheBytes =
      deps.maxCacheBytesOverride ?? lockedSettings.maxCacheMb * 1024 * 1024;

    if (
      committedBytes + lockedSettings.reservedBytes + byteLength >
      maxCacheBytes
    ) {
      const skippedId = crypto.randomUUID();
      const now = new Date();
      const [skippedInserted] = await tx
        .insert(cachedMediaAssets)
        .values({
          id: skippedId,
          workspaceId: wsId,
          contentSha256,
          sourceUrl: safeUrl,
          localRelPath: "",
          mimeType: finalMimeType,
          mediaKind: params.mediaKind,
          width,
          height,
          durationSec,
          sizeBytes: byteLength,
          resolutionCap,
          status: "skipped",
          refCount: 0,
          createdAt: now,
        })
        .returning();

      if (!skippedInserted) {
        throw new MediaCacheError(
          "CACHE_CAP_EXCEEDED",
          "Failed to record skipped media asset.",
          500,
        );
      }

      return {
        kind: "skipped",
        asset: hydrateAssetRow(skippedInserted),
        maxCacheMb: lockedSettings.maxCacheMb,
      };
    }

    const reservationId = crypto.randomUUID();
    const reservationCacheKey = `${MEDIA_RESERVATION_KEY_PREFIX}${reservationId}`;
    const now = new Date();

    await tx
      .update(workspaceMediaSettings)
      .set({
        reservedBytes: lockedSettings.reservedBytes + byteLength,
        updatedAt: now,
      })
      .where(eq(workspaceMediaSettings.workspaceId, wsId));

    // Durable workspace-scoped reservation marker (consumed atomically in TX #2 or compensation TX)
    await tx.insert(collectorCache).values({
      workspaceId: wsId,
      cacheKey: reservationCacheKey,
      capability: MEDIA_RESERVATION_CAPABILITY,
      provider: MEDIA_RESERVATION_PROVIDER,
      domain: MEDIA_RESERVATION_DOMAIN,
      payloadJson: {
        reservationId,
        bytes: byteLength,
        uploadGenerationKey,
      },
      fetchedAt: now,
      expiresAt: new Date(now.getTime() + MEDIA_RESERVATION_TTL_MS),
    });

    return { kind: "reserved", reservationCacheKey };
  });

  if (phase1.kind === "dedup") {
    return phase1.result;
  }

  if (phase1.kind === "skipped") {
    if (params.throwOnError) {
      throw new MediaCacheError(
        "CACHE_CAP_EXCEEDED",
        `Workspace media cache cap (${phase1.maxCacheMb} MB) would be exceeded by this asset (${byteLength} bytes).`,
        413,
      );
    }
    return {
      asset: phase1.asset,
      deduplicated: false,
      reusedByUrl: false,
    };
  }

  const { reservationCacheKey } = phase1;
  trackInProcessReservation(wsId, reservationCacheKey, byteLength);
  let localReservationTracked = true;
  const untrackLocalReservationOnce = (): void => {
    if (!localReservationTracked) return;
    localReservationTracked = false;
    untrackInProcessReservation(wsId, reservationCacheKey);
  };

  // 5. Upload immutable generation blob to StorageProvider STRICTLY OUTSIDE any DB tx
  let uploadedGenerationBlob = false;
  try {
    await deps.hooks?.afterReserveBeforeUpload?.();

    await deps.storage.put({
      key: uploadGenerationKey,
      body: finalBuffer,
      contentType: finalMimeType,
      signal: deps.signal,
    });
    uploadedGenerationBlob = true;

    // 6. Short TX #2: Re-verify quota under lock, atomically consume durable reservation
    //    marker, and commit asset row (new-asset, dedup, or quota-exceeded)
    type Tx2Outcome =
      | {
          kind: "committed";
          result: CacheRemoteMediaResult;
          obsoleteUploadKey: string | null;
        }
      | {
          kind: "quota_exceeded";
          asset: CachedMediaAssetRecord;
          maxCacheMb: number;
          obsoleteUploadKey: string;
        };

    const runTx2 = (): Promise<Tx2Outcome> =>
      db.transaction<Tx2Outcome>(async (tx) => {
        const lockedSettings = await ensureAndLockWorkspaceSettings(tx, wsId);

        await deps.hooks?.beforeCommitTx?.();

        // Atomically consume our durable reservation marker inside TX #2 (covers ALL commit branches!)
        const consumedMarker = await tx
          .delete(collectorCache)
          .where(
            and(
              eq(collectorCache.workspaceId, wsId),
              eq(collectorCache.cacheKey, reservationCacheKey),
            ),
          )
          .returning({ cacheKey: collectorCache.cacheKey });

        if (consumedMarker.length > 0) {
          await tx
            .update(workspaceMediaSettings)
            .set({
              reservedBytes: sql`GREATEST(0, ${workspaceMediaSettings.reservedBytes} - ${byteLength})`,
              updatedAt: new Date(),
            })
            .where(eq(workspaceMediaSettings.workspaceId, wsId));
        }

        // Check if a concurrent uploader committed an identical SHA-256 while we uploaded
        const raceExisting = await tx
          .select()
          .from(cachedMediaAssets)
          .where(
            and(
              eq(cachedMediaAssets.workspaceId, wsId),
              eq(cachedMediaAssets.sourceUrl, safeUrl),
              eq(cachedMediaAssets.contentSha256, contentSha256),
              eq(cachedMediaAssets.status, "cached"),
              gt(cachedMediaAssets.refCount, 0),
            ),
          )
          .limit(1);

        if (raceExisting[0]) {
          return {
            kind: "committed",
            result: {
              asset: hydrateAssetRow(raceExisting[0]),
              deduplicated: true,
              reusedByUrl: true,
            },
            obsoleteUploadKey: uploadGenerationKey,
          };
        }

        const existingSameSha = await tx
          .select()
          .from(cachedMediaAssets)
          .where(
            and(
              eq(cachedMediaAssets.workspaceId, wsId),
              eq(cachedMediaAssets.contentSha256, contentSha256),
              eq(cachedMediaAssets.status, "cached"),
              gt(cachedMediaAssets.refCount, 0),
            ),
          )
          .limit(1);

        // P0.2: Always re-verify hard quota cap under `workspace_media_settings FOR UPDATE`
        // before committing any NEW physical blob (immune to drifted/reset reservations!)
        if (!existingSameSha[0]) {
          const committedBytes = await queryCommittedUniqueBytes(tx, wsId);
          const maxCacheBytes =
            deps.maxCacheBytesOverride ??
            lockedSettings.maxCacheMb * 1024 * 1024;
          if (committedBytes + byteLength > maxCacheBytes) {
            const skippedId = crypto.randomUUID();
            const now = new Date();
            const [skippedInserted] = await tx
              .insert(cachedMediaAssets)
              .values({
                id: skippedId,
                workspaceId: wsId,
                contentSha256,
                sourceUrl: safeUrl,
                localRelPath: "",
                mimeType: finalMimeType,
                mediaKind: params.mediaKind,
                width,
                height,
                durationSec,
                sizeBytes: byteLength,
                resolutionCap,
                status: "skipped",
                refCount: 0,
                createdAt: now,
              })
              .returning();

            if (!skippedInserted) {
              throw new MediaCacheError(
                "CACHE_CAP_EXCEEDED",
                "Failed to record quota-exceeded media asset.",
                500,
              );
            }

            return {
              kind: "quota_exceeded",
              asset: hydrateAssetRow(skippedInserted),
              maxCacheMb: lockedSettings.maxCacheMb,
              obsoleteUploadKey: uploadGenerationKey,
            };
          }
        }

        const chosenKey =
          existingSameSha[0]?.localRelPath ?? uploadGenerationKey;
        const now = new Date();
        const assetId = crypto.randomUUID();
        const [inserted] = await tx
          .insert(cachedMediaAssets)
          .values({
            id: assetId,
            workspaceId: wsId,
            contentSha256,
            sourceUrl: safeUrl,
            localRelPath: chosenKey,
            mimeType: existingSameSha[0]?.mimeType ?? finalMimeType,
            mediaKind: params.mediaKind,
            width,
            height,
            durationSec,
            sizeBytes: existingSameSha[0]?.sizeBytes ?? byteLength,
            resolutionCap,
            status: "cached",
            refCount: 1,
            createdAt: now,
          })
          .returning();

        if (!inserted) {
          throw new MediaCacheError(
            "FETCH_FAILED",
            "Failed to commit cached media asset.",
            500,
          );
        }

        return {
          kind: "committed",
          result: {
            asset: hydrateAssetRow(inserted),
            deduplicated: Boolean(existingSameSha[0]),
            reusedByUrl: false,
          },
          obsoleteUploadKey:
            chosenKey !== uploadGenerationKey ? uploadGenerationKey : null,
        };
      });

    const tx2 = deps.hooks?.wrapCommitTx
      ? await deps.hooks.wrapCommitTx(runTx2)
      : await runTx2();

    // Optional test hook to simulate a lost commit ACK right after TX #2 committed on Postgres
    await deps.hooks?.afterCommitSimulateLostAck?.();

    if (tx2.obsoleteUploadKey) {
      await deps.storage.delete(tx2.obsoleteUploadKey).catch(() => undefined);
    }

    if (tx2.kind === "quota_exceeded") {
      if (params.throwOnError) {
        throw new MediaCacheError(
          "CACHE_CAP_EXCEEDED",
          `Workspace media cache cap (${tx2.maxCacheMb} MB) would be exceeded by this asset (${byteLength} bytes).`,
          413,
        );
      }
      return {
        asset: tx2.asset,
        deduplicated: false,
        reusedByUrl: false,
      };
    }

    return tx2.result;
  } catch (err) {
    // Final P0: Locked durable reservation-marker compensation transaction.
    // Acquiring `workspace_media_settings FOR UPDATE` FIRST guarantees any still-in-flight
    // TX #2 has ALREADY committed or rolled back before we inspect marker or asset state!
    type CompAction =
      | "rolled_back_delete_upload"
      | "committed_keep_blob"
      | "committed_dedup_delete_unused_upload";

    let compAction: CompAction;
    try {
      compAction = await db.transaction<CompAction>(async (tx) => {
        await ensureAndLockWorkspaceSettings(tx, wsId);

        const consumedMarker = await tx
          .delete(collectorCache)
          .where(
            and(
              eq(collectorCache.workspaceId, wsId),
              eq(collectorCache.cacheKey, reservationCacheKey),
            ),
          )
          .returning({ cacheKey: collectorCache.cacheKey });

        if (consumedMarker.length > 0) {
          // Marker was STILL present -> TX #2 definitely rolled back (or never ran).
          // Safely decrement reserved_bytes ONCE; delete uploadGenerationKey post-commit.
          await tx
            .update(workspaceMediaSettings)
            .set({
              reservedBytes: sql`GREATEST(0, ${workspaceMediaSettings.reservedBytes} - ${byteLength})`,
              updatedAt: new Date(),
            })
            .where(eq(workspaceMediaSettings.workspaceId, wsId));
          return "rolled_back_delete_upload";
        }

        // Marker is ALREADY absent -> TX #2 definitely committed (new-asset, dedup, or quota-skip).
        // NEVER touch `reserved_bytes`! Check under the same lock whether our generation key is active.
        const activeRef = await tx
          .select({ id: cachedMediaAssets.id })
          .from(cachedMediaAssets)
          .where(
            and(
              eq(cachedMediaAssets.workspaceId, wsId),
              eq(cachedMediaAssets.localRelPath, uploadGenerationKey),
              eq(cachedMediaAssets.status, "cached"),
              gt(cachedMediaAssets.refCount, 0),
            ),
          )
          .limit(1);

        if (activeRef.length > 0) {
          return "committed_keep_blob";
        }

        return "committed_dedup_delete_unused_upload";
      });
    } catch {
      // Compensation TX failed (DB unreachable / outcome unknown): fail conservatively —
      // preserve blob and do NOT touch reservations!
      throw err;
    }

    if (
      uploadedGenerationBlob &&
      (compAction === "rolled_back_delete_upload" ||
        compAction === "committed_dedup_delete_unused_upload")
    ) {
      await deps.storage.delete(uploadGenerationKey).catch(() => undefined);
    }

    throw err;
  } finally {
    untrackLocalReservationOnce();
  }
}

/* =========================================================================
 * Transactional Refcount Management & Safe Post-Commit Orphan Blob Cleanup
 * ========================================================================= */

export async function retainCachedMediaAsset(
  db: AppDb,
  workspaceId: string,
  assetId: string,
): Promise<CachedMediaAssetRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  return db.transaction(async (tx) => {
    await ensureAndLockWorkspaceSettings(tx, wsId);

    const [row] = await tx
      .select()
      .from(cachedMediaAssets)
      .where(
        and(
          eq(cachedMediaAssets.id, assetId),
          eq(cachedMediaAssets.workspaceId, wsId),
          eq(cachedMediaAssets.status, "cached"),
        ),
      )
      .for("update")
      .limit(1);

    if (!row) return null;

    const [updated] = await tx
      .update(cachedMediaAssets)
      .set({ refCount: row.refCount + 1 })
      .where(
        and(
          eq(cachedMediaAssets.id, row.id),
          eq(cachedMediaAssets.workspaceId, wsId),
        ),
      )
      .returning();

    return updated ? hydrateAssetRow(updated) : null;
  });
}

export interface ReleaseCachedMediaResult {
  released: boolean;
  deletedRow: boolean;
  deletedBlob: boolean;
  remainingRefCount: number;
  orphanKey: string | null;
}

export interface ReleaseCachedMediaOptions {
  /** Optional test hook invoked strictly after DB commit and before orphan blob deletion. */
  beforeOrphanDelete?: (orphanKey: string) => Promise<void> | void;
}

/**
 * Atomically decrements an asset's `ref_count` inside a short `FOR UPDATE`
 * transaction serialized on `workspace_media_settings`. Deletes the DB row when
 * `ref_count` reaches `0`, and performs safe **post-commit** blob deletion via
 * `StorageProvider.delete()` ONLY for that obsolete generation key when zero
 * remaining active rows reference it.
 */
export async function releaseCachedMediaAsset(
  db: AppDb,
  workspaceId: string,
  assetId: string,
  storage: StorageProvider,
  options: ReleaseCachedMediaOptions = {},
): Promise<ReleaseCachedMediaResult> {
  const wsId = assertWorkspaceId(workspaceId);

  const txOutcome = await db.transaction(async (tx) => {
    await ensureAndLockWorkspaceSettings(tx, wsId);

    const [row] = await tx
      .select()
      .from(cachedMediaAssets)
      .where(
        and(
          eq(cachedMediaAssets.id, assetId),
          eq(cachedMediaAssets.workspaceId, wsId),
        ),
      )
      .for("update")
      .limit(1);

    if (!row) {
      return {
        released: false,
        deletedRow: false,
        remainingRefCount: 0,
        orphanKey: null as string | null,
      };
    }

    if (row.refCount > 1) {
      const nextRef = row.refCount - 1;
      await tx
        .update(cachedMediaAssets)
        .set({ refCount: nextRef })
        .where(
          and(
            eq(cachedMediaAssets.id, row.id),
            eq(cachedMediaAssets.workspaceId, wsId),
          ),
        );
      return {
        released: true,
        deletedRow: false,
        remainingRefCount: nextRef,
        orphanKey: null as string | null,
      };
    }

    await tx
      .delete(cachedMediaAssets)
      .where(
        and(
          eq(cachedMediaAssets.id, row.id),
          eq(cachedMediaAssets.workspaceId, wsId),
        ),
      );

    let orphanKey: string | null = null;
    if (row.localRelPath) {
      const remainingRefs = await tx
        .select({ id: cachedMediaAssets.id })
        .from(cachedMediaAssets)
        .where(
          and(
            eq(cachedMediaAssets.workspaceId, wsId),
            eq(cachedMediaAssets.localRelPath, row.localRelPath),
            eq(cachedMediaAssets.status, "cached"),
            gt(cachedMediaAssets.refCount, 0),
            ne(cachedMediaAssets.id, row.id),
          ),
        )
        .limit(1);

      if (remainingRefs.length === 0) {
        orphanKey = row.localRelPath;
      }
    }

    return {
      released: true,
      deletedRow: true,
      remainingRefCount: 0,
      orphanKey,
    };
  });

  // Post-commit orphan deletion strictly for the obsolete generation key
  let deletedBlob = false;
  if (txOutcome.orphanKey) {
    await options.beforeOrphanDelete?.(txOutcome.orphanKey);
    deletedBlob = await storage.delete(txOutcome.orphanKey);
  }

  return {
    released: txOutcome.released,
    deletedRow: txOutcome.deletedRow,
    deletedBlob,
    remainingRefCount: txOutcome.remainingRefCount,
    orphanKey: txOutcome.orphanKey,
  };
}

/* =========================================================================
 * Authenticated Media Streaming Read (StorageProvider 200 / 206 / 416)
 * ========================================================================= */

export async function readCachedMediaAsset(
  db: AppDbOrTx,
  workspaceId: string,
  assetId: string,
  storage: StorageProvider,
  options: { rangeHeader?: string | null; signal?: AbortSignal } = {},
): Promise<{
  asset: CachedMediaAssetRecord;
  storageResult: StorageReadResult;
} | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const [row] = await db
    .select()
    .from(cachedMediaAssets)
    .where(
      and(
        eq(cachedMediaAssets.id, assetId),
        eq(cachedMediaAssets.workspaceId, wsId),
        eq(cachedMediaAssets.status, "cached"),
        gt(cachedMediaAssets.refCount, 0),
      ),
    )
    .limit(1);

  if (!row?.localRelPath) return null;

  const storageResult = await storage.get(
    row.localRelPath,
    options.rangeHeader,
    { signal: options.signal },
  );
  if (!storageResult) return null;

  return {
    asset: hydrateAssetRow(row),
    storageResult,
  };
}

/* =========================================================================
 * Campaign Ad Media Auto-Caching & MediaCachePort Adapter
 * ========================================================================= */

export async function lookupCachedMediaByUrls(
  db: AppDbOrTx,
  workspaceId: string,
  urls: string[],
): Promise<Map<string, CachedMediaLookupEntry>> {
  const wsId = assertWorkspaceId(workspaceId);
  const uniqueUrls = [
    ...new Set(
      urls
        .map((u) => sanitizeHttpUrl(u))
        .filter((u): u is string => Boolean(u)),
    ),
  ];

  const map = new Map<string, CachedMediaLookupEntry>();
  if (uniqueUrls.length === 0) return map;

  for (let i = 0; i < uniqueUrls.length; i += 200) {
    const chunk = uniqueUrls.slice(i, i + 200);
    const rows = await db
      .select({
        id: cachedMediaAssets.id,
        sourceUrl: cachedMediaAssets.sourceUrl,
      })
      .from(cachedMediaAssets)
      .where(
        and(
          eq(cachedMediaAssets.workspaceId, wsId),
          inArray(cachedMediaAssets.sourceUrl, chunk),
          eq(cachedMediaAssets.status, "cached"),
          gt(cachedMediaAssets.refCount, 0),
        ),
      )
      .orderBy(desc(cachedMediaAssets.createdAt));

    for (const row of rows) {
      if (!map.has(row.sourceUrl)) {
        map.set(row.sourceUrl, {
          id: row.id,
          localUrl: buildMediaLocalUrl(row.id),
        });
      }
    }
  }

  return map;
}

export async function cacheCampaignAdsMedia(
  db: AppDb,
  params: {
    workspaceId: string;
    channel: CampaignChannel | string;
    ads: CampaignAdCard[];
    forceVideoDownload?: boolean;
  },
  deps: MediaCacheRuntimeDeps,
): Promise<{
  ads: CampaignAdCard[];
  cachedImages: number;
  cachedThumbnails: number;
  cachedVideos: number;
  skippedVideosByPolicy: number;
}> {
  const wsId = assertWorkspaceId(params.workspaceId);
  const settings = await getWorkspaceMediaSettings(db, wsId);
  const allowAutoVideo =
    Boolean(params.forceVideoDownload) ||
    isChannelVideoAutoDownloadEnabled(params.channel, settings);

  let cachedImages = 0;
  let cachedThumbnails = 0;
  let cachedVideos = 0;
  let skippedVideosByPolicy = 0;

  const updatedAds: CampaignAdCard[] = [];

  for (const ad of params.ads) {
    const nextAd: CampaignAdCard = { ...ad };

    if (Array.isArray(ad.imageUrls) && ad.imageUrls.length > 0) {
      const ids: string[] = [];
      const urls: string[] = [];
      for (const imgUrl of ad.imageUrls) {
        try {
          const res = await cacheRemoteMediaAsset(
            db,
            wsId,
            { sourceUrl: imgUrl, mediaKind: "image", throwOnError: false },
            deps,
          );
          if (res.asset.status === "cached") {
            ids.push(res.asset.id);
            urls.push(res.asset.localUrl);
            cachedImages++;
          }
        } catch (err) {
          if (err instanceof MediaCacheError && err.code === "ABORTED") {
            throw err;
          }
        }
      }
      if (ids.length > 0) {
        nextAd.cachedImageAssetIds = ids;
        nextAd.cachedImageUrls = urls;
      }
    }

    if (ad.videoPreviewUrl) {
      try {
        const res = await cacheRemoteMediaAsset(
          db,
          wsId,
          {
            sourceUrl: ad.videoPreviewUrl,
            mediaKind: "thumbnail",
            throwOnError: false,
          },
          deps,
        );
        if (res.asset.status === "cached") {
          nextAd.cachedThumbnailAssetId = res.asset.id;
          nextAd.cachedThumbnailUrl = res.asset.localUrl;
          cachedThumbnails++;
        }
      } catch (err) {
        if (err instanceof MediaCacheError && err.code === "ABORTED") {
          throw err;
        }
      }
    }

    const selectedVideo = selectPreferredVideoStream({
      videoHdUrl: ad.videoHdUrl,
      videoSdUrl: ad.videoSdUrl,
      videoUrl: ad.videoUrl,
      videoHeight: ad.videoHeight,
    });

    if (selectedVideo) {
      if (allowAutoVideo) {
        try {
          const res = await cacheRemoteMediaAsset(
            db,
            wsId,
            {
              sourceUrl: selectedVideo.url,
              mediaKind: "video",
              declaredHeight: selectedVideo.estimatedHeight,
              throwOnError: false,
            },
            deps,
          );
          if (res.asset.status === "cached") {
            nextAd.cachedVideoAssetId = res.asset.id;
            nextAd.cachedVideoUrl = res.asset.localUrl;
            cachedVideos++;
          }
        } catch (err) {
          if (err instanceof MediaCacheError && err.code === "ABORTED") {
            throw err;
          }
        }
      } else {
        skippedVideosByPolicy++;
      }
    }

    updatedAds.push(nextAd);
  }

  return {
    ads: updatedAds,
    cachedImages,
    cachedThumbnails,
    cachedVideos,
    skippedVideosByPolicy,
  };
}

/**
 * Creates a Postgres-backed `MediaCachePort` compatible with `M2a`
 * `campaigns-service.ts` and `agent-hub-service.ts`.
 * Defaults to the process-wide `maxConcurrent = 1` ffmpeg runner so independent
 * ports in the same worker process cannot exceed 1 concurrent transcode.
 */
export function createMediaCachePort(
  db: AppDb,
  deps: MediaCacheRuntimeDeps,
): MediaCachePort {
  const sharedRunner = deps.ffmpegRunner ?? createFfmpegRunner();
  const runtimeDeps: MediaCacheRuntimeDeps = {
    ...deps,
    ffmpegRunner: sharedRunner,
  };

  return {
    async cacheCampaignAdsMedia(input) {
      const result = await cacheCampaignAdsMedia(
        db,
        {
          workspaceId: input.workspaceId,
          channel: input.channel,
          ads: input.ads,
        },
        runtimeDeps,
      );
      return { ads: result.ads };
    },
    lookupCachedMediaByUrls(workspaceId, urls) {
      return lookupCachedMediaByUrls(db, workspaceId, urls);
    },
  };
}
