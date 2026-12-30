import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb, resolveDataDir, type AppDb } from "@/db";
import { cachedMediaAssets, workspaceMediaSettings } from "@/db/schema";
import { APP_USER_AGENT, type PinnedRequestTransport } from "../net/safe-fetch";
import {
  createPinnedLookup,
  SsrfBlockedError,
  validatePublicUrl,
  type DnsLookupFn,
  type ResolvedAddress,
} from "../net/ssrf";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import { safeJsonParse } from "../utils";
import {
  CAMPAIGN_CHANNELS,
  normalizeCampaignChannel,
  type CampaignChannel,
} from "../workspace/campaign-taxonomy";
import {
  ALLOWED_IMAGE_MIME_EXT,
  ALLOWED_VIDEO_MIME_EXT,
  DEFAULT_CHANNEL_VIDEO_POLICIES,
  DEFAULT_MAX_CACHE_MB,
  DEFAULT_MAX_IMAGE_BYTES,
  DEFAULT_MAX_VIDEO_BYTES,
  MAX_MAX_CACHE_MB,
  MEDIA_ASSET_STATUSES,
  MEDIA_KINDS,
  MediaCacheError,
  MIN_MAX_CACHE_MB,
  type CachedMediaAssetRecord,
  type MediaAssetStatus,
  type MediaCacheUsageStats,
  type MediaKind,
  type MediaSettingsWithStats,
  type SelectedVideoStream,
  type UpdateMediaSettingsInput,
  type VideoStreamCandidates,
  type WorkspaceMediaSettingsRecord,
} from "./media-cache-types";

export interface VideoProbeMetadata {
  width: number | null;
  height: number | null;
  durationSec: number | null;
}

export type VideoProbeFn = (filePath: string) => VideoProbeMetadata | null;
export type VideoScaleTo720pFn = (
  inputPath: string,
  outputPath: string
) => boolean;

export interface MediaCacheDeps {
  db?: AppDb;
  dataDir?: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  transport?: PinnedRequestTransport;
  timeoutMs?: number;
  maxImageBytes?: number;
  maxVideoBytes?: number;
  /** Optional override for cache cap in bytes (useful for deterministic unit tests). */
  maxCacheBytesOverride?: number;
  probeVideo?: VideoProbeFn;
  scaleVideoTo720p?: VideoScaleTo720pFn;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "cookie",
  "x-treg-token",
  "x-api-key",
  "proxy-authorization",
]);

function stripSensitiveHeaders(
  headers: Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_HEADER_KEYS.has(k.toLowerCase())) {
      out[k] = v;
    }
  }
  return out;
}

function isNodeErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return Boolean(err && typeof err === "object" && "code" in err);
}

function normalizeMimeType(raw: string): string {
  return String(raw || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
}

export function resolveMediaCacheRoot(dataDir?: string): string {
  const base = path.resolve(dataDir || resolveDataDir());
  return path.join(base, "media-cache");
}

export function buildMediaLocalUrl(assetId: string): string {
  return `/api/media/${encodeURIComponent(assetId)}`;
}

function hydrateAssetRow(
  row: typeof cachedMediaAssets.$inferSelect
): CachedMediaAssetRecord {
  const mediaKind: MediaKind = (MEDIA_KINDS as readonly string[]).includes(
    row.mediaKind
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
    createdAt: row.createdAt,
  };
}

/**
 * Walks `${DATA_DIR}/media-cache` and every segment of `localRelPath` using `lstatSync`
 * (never following symlinks). Rejects traversal segments (`..`, `.`), backslashes,
 * absolute paths, symlinks at root or any segment, and non-regular files.
 */
export function verifyContainedMediaPath(
  localRelPath: string,
  options: { dataDir?: string; allowMissing?: boolean } = {}
): { exists: boolean; filePath: string | null } {
  const rel = String(localRelPath || "");
  const segments = rel.split("/");
  if (
    !rel ||
    rel.includes("\0") ||
    rel.includes("\\") ||
    path.isAbsolute(rel) ||
    segments.some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Rejected invalid or unsafe media cache storage path.",
      400
    );
  }

  const cacheRoot = resolveMediaCacheRoot(options.dataDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(cacheRoot);
  } catch (err) {
    if (isNodeErrnoException(err) && err.code === "ENOENT") {
      if (options.allowMissing) {
        return { exists: false, filePath: null };
      }
      throw new MediaCacheError(
        "NOT_FOUND",
        "Media cache directory does not exist.",
        404
      );
    }
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Unable to inspect media cache root directory.",
      500
    );
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Media cache root directory cannot be a symlink or non-directory.",
      400
    );
  }

  let cacheRootReal: string;
  try {
    cacheRootReal = fs.realpathSync(cacheRoot);
  } catch {
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Unable to resolve media cache root directory.",
      500
    );
  }

  let current = cacheRootReal;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    if (!current.startsWith(cacheRootReal + path.sep)) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Media cache path escapes media-cache root directory.",
        400
      );
    }

    let segStat: fs.Stats;
    try {
      segStat = fs.lstatSync(current);
    } catch (err) {
      if (isNodeErrnoException(err) && err.code === "ENOENT") {
        if (options.allowMissing) {
          return { exists: false, filePath: null };
        }
        throw new MediaCacheError(
          "NOT_FOUND",
          "Cached media file is missing on disk.",
          404
        );
      }
      if (isNodeErrnoException(err) && err.code === "ENOTDIR") {
        throw new MediaCacheError(
          "PATH_TRAVERSAL",
          "Invalid media cache path segment.",
          400
        );
      }
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Unable to inspect cached media file on disk.",
        500
      );
    }

    if (segStat.isSymbolicLink()) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Rejected symlink in media cache path.",
        400
      );
    }

    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !segStat.isDirectory()) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Expected directory segment in media cache path.",
        400
      );
    }
    if (isLeaf && !segStat.isFile()) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Cached media target must be a regular file.",
        400
      );
    }
  }

  let targetReal: string;
  try {
    targetReal = fs.realpathSync(current);
  } catch {
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Unable to resolve cached media file path.",
      500
    );
  }

  if (
    targetReal !== current ||
    !targetReal.startsWith(cacheRootReal + path.sep)
  ) {
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Resolved media cache path escapes media-cache root directory.",
      400
    );
  }

  return { exists: true, filePath: current };
}

/* =========================================================================
 * Workspace Media Settings & Cache Usage Stats
 * ========================================================================= */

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

export async function getWorkspaceMediaSettings(
  deps: Pick<MediaCacheDeps, "db"> = {}
): Promise<WorkspaceMediaSettingsRecord> {
  const db = deps.db || getDb();
  const rows = await db
    .select()
    .from(workspaceMediaSettings)
    .where(eq(workspaceMediaSettings.id, "default"))
    .limit(1);

  if (rows[0]) {
    const parsedPolicies = safeJsonParse<Record<string, boolean>>(
      rows[0].channelVideoPoliciesJson,
      DEFAULT_CHANNEL_VIDEO_POLICIES
    );
    return {
      id: rows[0].id,
      channelVideoPolicies: normalizeChannelPolicies(parsedPolicies),
      maxCacheMb: rows[0].maxCacheMb,
      updatedAt: rows[0].updatedAt,
    };
  }

  const now = new Date().toISOString();
  await db
    .insert(workspaceMediaSettings)
    .values({
      id: "default",
      channelVideoPoliciesJson: JSON.stringify(DEFAULT_CHANNEL_VIDEO_POLICIES),
      maxCacheMb: DEFAULT_MAX_CACHE_MB,
      updatedAt: now,
    })
    .onConflictDoNothing();

  return {
    id: "default",
    channelVideoPolicies: { ...DEFAULT_CHANNEL_VIDEO_POLICIES },
    maxCacheMb: DEFAULT_MAX_CACHE_MB,
    updatedAt: now,
  };
}

export async function computeMediaCacheStats(
  deps: Pick<MediaCacheDeps, "db"> = {},
  settingsOverride?: WorkspaceMediaSettingsRecord
): Promise<MediaCacheUsageStats> {
  const db = deps.db || getDb();
  const settings = settingsOverride || (await getWorkspaceMediaSettings({ db }));
  const rows = await db.select().from(cachedMediaAssets);

  let cachedAssets = 0;
  let failedAssets = 0;
  let skippedAssets = 0;
  const byKind = { image: 0, thumbnail: 0, video: 0 };
  const uniqueFileSizes = new Map<string, number>();

  for (const row of rows) {
    if (row.status === "cached") {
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
    maxBytes > 0 ? Number(Math.min(100, (totalBytes / maxBytes) * 100).toFixed(2)) : 0;

  return {
    totalAssets: rows.length,
    cachedAssets,
    failedAssets,
    skippedAssets,
    uniqueFiles: uniqueFileSizes.size,
    totalBytes,
    totalMb,
    maxCacheMb: settings.maxCacheMb,
    usagePct,
    byKind,
  };
}

export async function getMediaSettingsWithStats(
  deps: Pick<MediaCacheDeps, "db"> = {}
): Promise<MediaSettingsWithStats> {
  const settings = await getWorkspaceMediaSettings(deps);
  const stats = await computeMediaCacheStats(deps, settings);
  return { settings, stats };
}

export async function updateWorkspaceMediaSettings(
  patch: UpdateMediaSettingsInput,
  deps: Pick<MediaCacheDeps, "db"> = {}
): Promise<MediaSettingsWithStats> {
  const db = deps.db || getDb();
  const current = await getWorkspaceMediaSettings({ db });

  const nextPolicies = { ...current.channelVideoPolicies };
  if (patch.channelVideoPolicies !== undefined) {
    if (
      !patch.channelVideoPolicies ||
      typeof patch.channelVideoPolicies !== "object" ||
      Array.isArray(patch.channelVideoPolicies)
    ) {
      throw new MediaCacheError(
        "INVALID_SETTINGS",
        "channelVideoPolicies must be an object mapping channel names to booleans.",
        400
      );
    }
    const allowedChannels = new Set<string>(CAMPAIGN_CHANNELS);
    for (const [k, v] of Object.entries(patch.channelVideoPolicies)) {
      const cleanKey = k.trim().toLowerCase();
      if (!allowedChannels.has(cleanKey)) {
        throw new MediaCacheError(
          "INVALID_SETTINGS",
          `Unknown channel "${k}" in channelVideoPolicies.`,
          400
        );
      }
      if (typeof v !== "boolean") {
        throw new MediaCacheError(
          "INVALID_SETTINGS",
          `Video policy toggle for channel "${k}" must be a boolean.`,
          400
        );
      }
      nextPolicies[cleanKey] = v;
    }
  }

  let nextMaxCacheMb = current.maxCacheMb;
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
        400
      );
    }
    nextMaxCacheMb = patch.maxCacheMb;
  }

  const now = new Date().toISOString();
  await db
    .insert(workspaceMediaSettings)
    .values({
      id: "default",
      channelVideoPoliciesJson: JSON.stringify(nextPolicies),
      maxCacheMb: nextMaxCacheMb,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: workspaceMediaSettings.id,
      set: {
        channelVideoPoliciesJson: JSON.stringify(nextPolicies),
        maxCacheMb: nextMaxCacheMb,
        updatedAt: now,
      },
    });

  const updated: WorkspaceMediaSettingsRecord = {
    id: "default",
    channelVideoPolicies: nextPolicies,
    maxCacheMb: nextMaxCacheMb,
    updatedAt: now,
  };
  const stats = await computeMediaCacheStats({ db }, updated);
  return { settings: updated, stats };
}

export function isChannelVideoAutoDownloadEnabled(
  channel: CampaignChannel | string,
  settings: Pick<WorkspaceMediaSettingsRecord, "channelVideoPolicies">
): boolean {
  const norm = normalizeCampaignChannel(channel, "meta");
  if (norm in settings.channelVideoPolicies) {
    return Boolean(settings.channelVideoPolicies[norm]);
  }
  return Boolean(DEFAULT_CHANNEL_VIDEO_POLICIES[norm]);
}

/* =========================================================================
 * 720p Stream Selection & Optional ffmpeg Downscale (Graceful Fallback)
 * ========================================================================= */

export function selectPreferredVideoStream(
  candidates: VideoStreamCandidates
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

  // Prefer native <=720p HD stream; if declared HD >720p and SD is available, prefer SD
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
      estimatedHeight: declaredHeight && declaredHeight <= 720 ? declaredHeight : 720,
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

const ALLOWED_VIDEO_CONTAINERS = new Set([
  "mp4",
  "mov",
  "webm",
  "matroska",
  "m4v",
  "3gp",
  "3g2",
]);

function defaultProbeVideo(filePath: string): VideoProbeMetadata | null {
  try {
    const out = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height,duration:format=format_name",
        "-of",
        "json",
        filePath,
      ],
      { timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] }
    ).toString("utf8");
    const parsed = JSON.parse(out) as {
      streams?: Array<{ width?: unknown; height?: unknown; duration?: unknown }>;
      format?: { format_name?: unknown };
    };
    if (typeof parsed.format?.format_name === "string") {
      const containerNames = parsed.format.format_name
        .toLowerCase()
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (
        containerNames.length > 0 &&
        !containerNames.some((name) => ALLOWED_VIDEO_CONTAINERS.has(name))
      ) {
        return null;
      }
    }
    const stream = parsed.streams?.[0];
    if (!stream) return null;
    const width =
      typeof stream.width === "number" && Number.isFinite(stream.width)
        ? Math.round(stream.width)
        : null;
    const height =
      typeof stream.height === "number" && Number.isFinite(stream.height)
        ? Math.round(stream.height)
        : null;
    const durationNum = Number(stream.duration);
    const durationSec =
      Number.isFinite(durationNum) && durationNum > 0
        ? Number(durationNum.toFixed(2))
        : null;
    return { width, height, durationSec };
  } catch {
    // ffprobe not installed or unreadable stream — never hard-fail
    return null;
  }
}

function defaultScaleVideoTo720p(
  inputPath: string,
  outputPath: string,
  maxOutputBytes: number = DEFAULT_MAX_VIDEO_BYTES
): boolean {
  try {
    execFileSync(
      "ffmpeg",
      [
        "-y",
        "-protocol_whitelist",
        "file",
        "-i",
        inputPath,
        "-vf",
        "scale=-2:720",
        "-c:v",
        "libx264",
        "-preset",
        "fast",
        "-crf",
        "23",
        "-c:a",
        "copy",
        "-movflags",
        "+faststart",
        "-fs",
        String(Math.max(1, Math.trunc(maxOutputBytes))),
        outputPath,
      ],
      { timeout: 60_000, stdio: ["ignore", "ignore", "ignore"] }
    );
    if (!fs.existsSync(outputPath)) return false;
    const stat = fs.lstatSync(outputPath);
    return !stat.isSymbolicLink() && stat.isFile() && stat.size > 0 && stat.size <= maxOutputBytes;
  } catch {
    // ffmpeg not installed or failed — gracefully keep original stream
    return false;
  }
}

/* =========================================================================
 * SSRF-Guarded DNS-Pinned Binary Media Download
 * ========================================================================= */

interface BinaryHopResponse {
  status: number;
  headers: Record<string, string>;
  buffer: Buffer;
}

function executePinnedBinaryRequest(params: {
  parsedUrl: URL;
  hostname: string;
  resolvedAddresses: ResolvedAddress[];
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  transport?: PinnedRequestTransport;
}): Promise<BinaryHopResponse> {
  const {
    parsedUrl,
    hostname,
    resolvedAddresses,
    headers,
    timeoutMs,
    maxBytes,
    transport,
  } = params;

  const isHttps = parsedUrl.protocol === "https:";
  const requestFn = isHttps
    ? transport?.httpsRequest || https.request
    : transport?.httpRequest || http.request;
  const pinnedLookup = createPinnedLookup(hostname, resolvedAddresses);

  return new Promise<BinaryHopResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const reqOptions: https.RequestOptions = {
      protocol: parsedUrl.protocol,
      hostname,
      port: parsedUrl.port || (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: "GET",
      headers: {
        ...headers,
        host: parsedUrl.host,
      },
      agent: false,
      lookup: pinnedLookup,
      ...(isHttps ? { servername: hostname } : {}),
    };

    const req = requestFn(reqOptions, (res) => {
      const status = res.statusCode || 0;
      const headersObj: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        headersObj[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
      }

      if (REDIRECT_STATUSES.has(status)) {
        res.resume();
        res.destroy();
        finish(() =>
          resolve({ status, headers: headersObj, buffer: Buffer.alloc(0) })
        );
        return;
      }

      const declaredLen = Number(headersObj["content-length"] || 0);
      if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
        res.resume();
        res.destroy();
        req.destroy();
        finish(() =>
          reject(
            new MediaCacheError(
              "MEDIA_TOO_LARGE",
              `Remote media exceeds maximum size limit of ${maxBytes} bytes (Content-Length: ${declaredLen}).`,
              413
            )
          )
        );
        return;
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          res.destroy();
          req.destroy();
          finish(() =>
            reject(
              new MediaCacheError(
                "MEDIA_TOO_LARGE",
                `Remote media stream exceeded maximum size limit of ${maxBytes} bytes.`,
                413
              )
            )
          );
          return;
        }
        chunks.push(buf);
      });

      res.on("end", () => {
        finish(() =>
          resolve({
            status,
            headers: headersObj,
            buffer: Buffer.concat(chunks),
          })
        );
      });

      res.on("error", (err) => {
        finish(() => reject(err));
      });
    });

    const timer = setTimeout(() => {
      const err = new Error(`Media download timed out after ${timeoutMs}ms`);
      err.name = "TimeoutError";
      req.destroy(err);
      finish(() => reject(err));
    }, timeoutMs);

    req.on("error", (err) => {
      finish(() => reject(err));
    });
    req.end();
  });
}

async function readBinaryWebResponseWithLimit(
  res: Response,
  maxBytes: number
): Promise<Buffer> {
  const declaredLen = Number(res.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    if (res.body && typeof res.body.cancel === "function") {
      await res.body.cancel().catch(() => {});
    }
    throw new MediaCacheError(
      "MEDIA_TOO_LARGE",
      `Remote media exceeds maximum size limit of ${maxBytes} bytes (Content-Length: ${declaredLen}).`,
      413
    );
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new MediaCacheError(
            "MEDIA_TOO_LARGE",
            `Remote media stream exceeded maximum size limit of ${maxBytes} bytes.`,
            413
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(
      chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))
    );
  }

  const raw = Buffer.from(await res.arrayBuffer());
  if (raw.byteLength > maxBytes) {
    throw new MediaCacheError(
      "MEDIA_TOO_LARGE",
      `Remote media exceeds maximum size limit of ${maxBytes} bytes.`,
      413
    );
  }
  return raw;
}

export async function safeFetchBinaryMedia(
  url: string,
  options: {
    expectedKind: MediaKind;
    maxBytes: number;
    timeoutMs?: number;
    maxRedirects?: number;
    fetchImpl?: typeof fetch;
    dnsLookup?: DnsLookupFn;
    transport?: PinnedRequestTransport;
  }
): Promise<{ buffer: Buffer; mimeType: string; ext: string; finalUrl: string }> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const maxRedirects = options.maxRedirects ?? 3;
  const safeInitial = sanitizeHttpUrl(url);
  if (!safeInitial) {
    throw new MediaCacheError(
      "INVALID_URL",
      "Media source URL must be a valid http:// or https:// address without embedded credentials.",
      400
    );
  }

  let currentUrl = safeInitial;
  let activeHeaders: Record<string, string> = {
    "user-agent": APP_USER_AGENT,
    accept:
      options.expectedKind === "video"
        ? "video/mp4,video/webm,video/quicktime,*/*;q=0.5"
        : "image/avif,image/webp,image/png,image/jpeg,image/gif,*/*;q=0.5",
  };

  for (let hop = 0; hop <= maxRedirects; hop++) {
    let validated;
    try {
      validated = await validatePublicUrl(currentUrl, options.dnsLookup);
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        throw new MediaCacheError("SSRF_BLOCKED", err.message, 403);
      }
      throw new MediaCacheError(
        "SSRF_BLOCKED",
        err instanceof Error ? err.message : "Blocked unsafe media URL.",
        403
      );
    }

    let status: number;
    let headersObj: Record<string, string>;
    let buffer: Buffer;

    if (options.fetchImpl) {
      const res = await options.fetchImpl(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: activeHeaders,
      });
      status = res.status;
      headersObj = {};
      for (const [k, v] of res.headers.entries()) {
        headersObj[k.toLowerCase()] = v;
      }
      if (REDIRECT_STATUSES.has(status)) {
        if (res.body && typeof res.body.cancel === "function") {
          await res.body.cancel().catch(() => {});
        }
        buffer = Buffer.alloc(0);
      } else if (status >= 200 && status < 300) {
        // Validate MIME allowlist BEFORE reading the full body when header is present
        const headerMime = normalizeMimeType(headersObj["content-type"] || "");
        validateAllowedMediaMime(headerMime, options.expectedKind);
        buffer = await readBinaryWebResponseWithLimit(res, options.maxBytes);
      } else {
        if (res.body && typeof res.body.cancel === "function") {
          await res.body.cancel().catch(() => {});
        }
        buffer = Buffer.alloc(0);
      }
    } else {
      const hopRes = await executePinnedBinaryRequest({
        parsedUrl: validated.parsedUrl,
        hostname: validated.hostname,
        resolvedAddresses: validated.resolvedAddresses,
        headers: activeHeaders,
        timeoutMs,
        maxBytes: options.maxBytes,
        transport: options.transport,
      });
      status = hopRes.status;
      headersObj = hopRes.headers;
      buffer = hopRes.buffer;
    }

    if (REDIRECT_STATUSES.has(status) && headersObj["location"]) {
      if (hop >= maxRedirects) {
        throw new MediaCacheError(
          "FETCH_FAILED",
          `Media download exceeded maximum redirect hops (${maxRedirects}).`,
          502
        );
      }
      const nextUrlObj = new URL(headersObj["location"], currentUrl);
      if (nextUrlObj.origin !== validated.parsedUrl.origin) {
        activeHeaders = stripSensitiveHeaders(activeHeaders);
      }
      currentUrl = nextUrlObj.href;
      continue;
    }

    if (status < 200 || status >= 300) {
      throw new MediaCacheError(
        "FETCH_FAILED",
        `Media download failed with HTTP ${status}.`,
        502
      );
    }

    const mimeType = normalizeMimeType(headersObj["content-type"] || "");
    const ext = validateAllowedMediaMime(mimeType, options.expectedKind);
    if (buffer.byteLength === 0) {
      throw new MediaCacheError(
        "FETCH_FAILED",
        "Downloaded media response was empty.",
        502
      );
    }

    return { buffer, mimeType, ext, finalUrl: currentUrl };
  }

  throw new MediaCacheError(
    "FETCH_FAILED",
    `Media download exceeded maximum redirect hops (${maxRedirects}).`,
    502
  );
}

function validateAllowedMediaMime(mimeType: string, kind: MediaKind): string {
  const allowed =
    kind === "video" ? ALLOWED_VIDEO_MIME_EXT : ALLOWED_IMAGE_MIME_EXT;
  const ext = allowed[mimeType];
  if (!ext) {
    throw new MediaCacheError(
      "UNSUPPORTED_MIME",
      `Unsupported ${kind} MIME type "${mimeType || "unknown"}". Allowed: ${Object.keys(allowed).join(", ")}.`,
      415
    );
  }
  return ext;
}

/* =========================================================================
 * Core Cache Operations (SHA-256 Dedup, Cap Enforcement, 720p Policy)
 * ========================================================================= */

export interface CacheRemoteMediaParams {
  sourceUrl: string;
  mediaKind: MediaKind;
  declaredWidth?: number | null;
  declaredHeight?: number | null;
  declaredDurationSec?: number | null;
  /** If true, throws MediaCacheError instead of recording failed/skipped row and returning it. */
  throwOnError?: boolean;
}

export interface CacheRemoteMediaResult {
  asset: CachedMediaAssetRecord;
  deduplicated: boolean;
  reusedByUrl: boolean;
}

export async function cacheRemoteMediaAsset(
  params: CacheRemoteMediaParams,
  deps: MediaCacheDeps = {}
): Promise<CacheRemoteMediaResult> {
  const db = deps.db || getDb();
  const safeUrl = sanitizeHttpUrl(params.sourceUrl);
  if (!safeUrl) {
    throw new MediaCacheError(
      "INVALID_URL",
      "Media sourceUrl must be a valid http:// or https:// URL without embedded credentials.",
      400
    );
  }

  // 1. Fast path: already cached for this exact sourceUrl and file exists safely on disk
  const existingByUrl = await db
    .select()
    .from(cachedMediaAssets)
    .where(
      and(
        eq(cachedMediaAssets.sourceUrl, safeUrl),
        eq(cachedMediaAssets.status, "cached")
      )
    )
    .orderBy(desc(cachedMediaAssets.createdAt))
    .limit(1);

  if (existingByUrl[0]) {
    try {
      const check = verifyContainedMediaPath(existingByUrl[0].localRelPath, {
        dataDir: deps.dataDir,
        allowMissing: true,
      });
      if (check.exists) {
        return {
          asset: hydrateAssetRow(existingByUrl[0]),
          deduplicated: true,
          reusedByUrl: true,
        };
      }
    } catch {
      // Fall through to re-fetch if previously cached path was corrupted
    }
  }

  const maxBytes =
    params.mediaKind === "video"
      ? (deps.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES)
      : (deps.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES);

  const now = new Date().toISOString();

  let downloaded: {
    buffer: Buffer;
    mimeType: string;
    ext: string;
    finalUrl: string;
  };
  try {
    downloaded = await safeFetchBinaryMedia(safeUrl, {
      expectedKind: params.mediaKind,
      maxBytes,
      timeoutMs: deps.timeoutMs,
      fetchImpl: deps.fetchImpl,
      dnsLookup: deps.dnsLookup,
      transport: deps.transport,
    });
  } catch (err) {
    if (params.throwOnError) {
      if (err instanceof MediaCacheError) throw err;
      throw new MediaCacheError(
        "FETCH_FAILED",
        err instanceof Error ? err.message : "Failed to fetch remote media.",
        502
      );
    }

    const failedId = crypto.randomUUID();
    const failedRow: typeof cachedMediaAssets.$inferInsert = {
      id: failedId,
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
      createdAt: now,
    };
    await db.insert(cachedMediaAssets).values(failedRow);
    return {
      asset: hydrateAssetRow(failedRow as typeof cachedMediaAssets.$inferSelect),
      deduplicated: false,
      reusedByUrl: false,
    };
  }

  let finalBuffer = downloaded.buffer;
  let width = params.declaredWidth ?? null;
  let height = params.declaredHeight ?? null;
  let durationSec = params.declaredDurationSec ?? null;
  let resolutionCap: string | null =
    params.mediaKind === "video"
      ? height !== null && height <= 720
        ? "720p"
        : "original"
      : null;

  // Optional 720p video inspection & ffmpeg scale-to-720p (never hard-fails if ffmpeg/ffprobe absent)
  if (params.mediaKind === "video") {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-media-720p-"));
    try {
      const tmpIn = path.join(tmpDir, `in.${downloaded.ext}`);
      fs.writeFileSync(tmpIn, finalBuffer);

      const probeFn = deps.probeVideo ?? defaultProbeVideo;
      const probed = probeFn(tmpIn);
      if (probed) {
        if (probed.width !== null) width = probed.width;
        if (probed.height !== null) height = probed.height;
        if (probed.durationSec !== null) durationSec = probed.durationSec;
      }

      if (height !== null && height <= 720) {
        resolutionCap = "720p";
      } else if (height !== null && height > 720) {
        const tmpOut = path.join(tmpDir, `out_720p.${downloaded.ext}`);
        const scaleFn =
          deps.scaleVideoTo720p ??
          ((inPath: string, outPath: string) =>
            defaultScaleVideoTo720p(inPath, outPath, maxBytes));
        const scaled = scaleFn(tmpIn, tmpOut);
        if (scaled && fs.existsSync(tmpOut)) {
          // Enforce output file size cap and non-symlink check on disk BEFORE reading into memory
          const outStat = fs.lstatSync(tmpOut);
          if (
            !outStat.isSymbolicLink() &&
            outStat.isFile() &&
            outStat.size > 0 &&
            outStat.size <= maxBytes
          ) {
            const scaledBuf = fs.readFileSync(tmpOut);
            if (scaledBuf.byteLength > 0 && scaledBuf.byteLength <= maxBytes) {
              finalBuffer = scaledBuf;
              height = 720;
              resolutionCap = "720p";
            }
          }
        }
      }
    } catch {
      // Never hard-fail video caching if optional probe/transcode fails
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const contentSha256 = crypto
    .createHash("sha256")
    .update(finalBuffer)
    .digest("hex");

  // 2. SHA-256 content deduplication: if identical content already stored safely on disk, reuse file!
  const existingBySha = await db
    .select()
    .from(cachedMediaAssets)
    .where(
      and(
        eq(cachedMediaAssets.contentSha256, contentSha256),
        eq(cachedMediaAssets.status, "cached")
      )
    )
    .limit(1);

  if (existingBySha[0]) {
    try {
      const check = verifyContainedMediaPath(existingBySha[0].localRelPath, {
        dataDir: deps.dataDir,
        allowMissing: true,
      });
      if (check.exists) {
        // Record a lightweight alias row for this sourceUrl pointing to the deduped local file
        const aliasId = crypto.randomUUID();
        const aliasRow: typeof cachedMediaAssets.$inferInsert = {
          id: aliasId,
          contentSha256,
          sourceUrl: safeUrl,
          localRelPath: existingBySha[0].localRelPath,
          mimeType: existingBySha[0].mimeType,
          mediaKind: params.mediaKind,
          width: width ?? existingBySha[0].width ?? null,
          height: height ?? existingBySha[0].height ?? null,
          durationSec: durationSec ?? existingBySha[0].durationSec ?? null,
          sizeBytes: existingBySha[0].sizeBytes,
          resolutionCap: resolutionCap ?? existingBySha[0].resolutionCap ?? null,
          status: "cached",
          createdAt: now,
        };
        await db.insert(cachedMediaAssets).values(aliasRow);
        return {
          asset: hydrateAssetRow(aliasRow as typeof cachedMediaAssets.$inferSelect),
          deduplicated: true,
          reusedByUrl: false,
        };
      }
    } catch {
      // Fall through to write fresh file
    }
  }

  // 3. Enforce workspace cache cap BEFORE writing new file to disk
  const { settings, stats } = await getMediaSettingsWithStats({ db });
  const maxCacheBytes =
    deps.maxCacheBytesOverride ?? settings.maxCacheMb * 1024 * 1024;
  if (stats.totalBytes + finalBuffer.byteLength > maxCacheBytes) {
    const skippedId = crypto.randomUUID();
    const skippedRow: typeof cachedMediaAssets.$inferInsert = {
      id: skippedId,
      contentSha256,
      sourceUrl: safeUrl,
      localRelPath: "",
      mimeType: downloaded.mimeType,
      mediaKind: params.mediaKind,
      width,
      height,
      durationSec,
      sizeBytes: finalBuffer.byteLength,
      resolutionCap,
      status: "skipped",
      createdAt: now,
    };
    await db.insert(cachedMediaAssets).values(skippedRow);

    if (params.throwOnError) {
      throw new MediaCacheError(
        "CACHE_CAP_EXCEEDED",
        `Local media cache cap (${settings.maxCacheMb} MB) would be exceeded by this asset (${finalBuffer.byteLength} bytes). Increase maxCacheMb in /api/settings/media or prune cache.`,
        413
      );
    }

    return {
      asset: hydrateAssetRow(skippedRow as typeof cachedMediaAssets.$inferSelect),
      deduplicated: false,
      reusedByUrl: false,
    };
  }

  // 4. Write safely inside `${DATA_DIR}/media-cache/<prefix>/<sha256>.<ext>`
  const shard = contentSha256.slice(0, 2);
  const fileName = `${contentSha256}.${downloaded.ext}`;
  const localRelPath = `${shard}/${fileName}`;

  const cacheRoot = resolveMediaCacheRoot(deps.dataDir);
  fs.mkdirSync(cacheRoot, { recursive: true });
  const rootStat = fs.lstatSync(cacheRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Media cache root cannot be a symlink or non-directory.",
      400
    );
  }
  const cacheRootReal = fs.realpathSync(cacheRoot);

  const shardDir = path.join(cacheRootReal, shard);
  fs.mkdirSync(shardDir, { recursive: true });
  const shardStat = fs.lstatSync(shardDir);
  if (shardStat.isSymbolicLink() || !shardStat.isDirectory()) {
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Media cache shard directory cannot be a symlink.",
      400
    );
  }
  const shardDirReal = fs.realpathSync(shardDir);
  if (!shardDirReal.startsWith(cacheRootReal + path.sep)) {
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Media cache target escapes media-cache root.",
      400
    );
  }

  const destPath = path.join(shardDirReal, fileName);

  // Pre-write check: never follow or overwrite a pre-existing symlink or non-regular file
  try {
    const preStat = fs.lstatSync(destPath);
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Refusing to write over symlink or non-regular file in media cache.",
        400
      );
    }
  } catch (err) {
    if (err instanceof MediaCacheError) throw err;
    if (!isNodeErrnoException(err) || err.code !== "ENOENT") {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Unable to inspect media cache destination path.",
        400
      );
    }
  }

  // Write via O_CREAT | O_EXCL | O_NOFOLLOW temp file and commit via atomic linkSync
  // so destination symlinks can never be followed even under concurrent races.
  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  const tmpFileName = `.tmp-${crypto.randomUUID()}.${downloaded.ext}`;
  const tmpPath = path.join(shardDirReal, tmpFileName);
  let wroteNewDest = false;
  let fd: number | null = null;
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag,
      0o600
    );
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Temporary media cache target is not a regular file.",
        400
      );
    }
    let offset = 0;
    while (offset < finalBuffer.byteLength) {
      const written = fs.writeSync(
        fd,
        finalBuffer,
        offset,
        finalBuffer.byteLength - offset
      );
      if (written <= 0) {
        throw new Error("Short write while persisting cached media asset.");
      }
      offset += written;
    }
    fs.closeSync(fd);
    fd = null;

    const tmpStat = fs.lstatSync(tmpPath);
    if (tmpStat.isSymbolicLink() || !tmpStat.isFile()) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Temporary media cache file failed symlink verification.",
        400
      );
    }
    const tmpReal = fs.realpathSync(tmpPath);
    if (!tmpReal.startsWith(cacheRootReal + path.sep)) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Temporary media cache file escaped media-cache root.",
        400
      );
    }

    try {
      fs.linkSync(tmpPath, destPath);
      wroteNewDest = true;
    } catch (linkErr) {
      if (isNodeErrnoException(linkErr) && linkErr.code === "EEXIST") {
        // Destination already exists: verify strictly that it is a contained non-symlink regular file
        const existingStat = fs.lstatSync(destPath);
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw new MediaCacheError(
            "PATH_TRAVERSAL",
            "Refusing to commit media cache over symlink or non-regular file.",
            400
          );
        }
        const existingReal = fs.realpathSync(destPath);
        if (
          existingReal !== destPath ||
          !existingReal.startsWith(cacheRootReal + path.sep)
        ) {
          throw new MediaCacheError(
            "PATH_TRAVERSAL",
            "Existing media cache file escapes media-cache root.",
            400
          );
        }
      } else {
        throw linkErr;
      }
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }

  // Double-check strict no-symlink containment after commit
  verifyContainedMediaPath(localRelPath, {
    dataDir: deps.dataDir,
    allowMissing: false,
  });

  const assetId = crypto.randomUUID();
  const insertedRow: typeof cachedMediaAssets.$inferInsert = {
    id: assetId,
    contentSha256,
    sourceUrl: safeUrl,
    localRelPath,
    mimeType: downloaded.mimeType,
    mediaKind: params.mediaKind,
    width,
    height,
    durationSec,
    sizeBytes: finalBuffer.byteLength,
    resolutionCap,
    status: "cached",
    createdAt: now,
  };

  try {
    await db.insert(cachedMediaAssets).values(insertedRow);
  } catch (err) {
    if (wroteNewDest) {
      try {
        fs.unlinkSync(destPath);
      } catch {
        // ignore
      }
    }
    throw err;
  }

  return {
    asset: hydrateAssetRow(insertedRow as typeof cachedMediaAssets.$inferSelect),
    deduplicated: false,
    reusedByUrl: false,
  };
}

/* =========================================================================
 * Campaign Ad Media Auto-Caching (Pond-Style Per-Channel 720p Policy)
 * ========================================================================= */

export interface CacheableAdCardShape {
  imageUrls?: string[];
  videoPreviewUrl?: string | null;
  videoHdUrl?: string | null;
  videoSdUrl?: string | null;
  videoUrl?: string | null;
  videoHeight?: number | null;
  cachedImageAssetIds?: string[];
  cachedImageUrls?: string[];
  cachedThumbnailAssetId?: string | null;
  cachedThumbnailUrl?: string | null;
  cachedVideoAssetId?: string | null;
  cachedVideoUrl?: string | null;
}

export async function cacheCampaignAdsMedia<T extends CacheableAdCardShape>(
  params: {
    channel: CampaignChannel | string;
    ads: T[];
    forceVideoDownload?: boolean;
  },
  deps: MediaCacheDeps = {}
): Promise<{
  ads: Array<T & CacheableAdCardShape>;
  cachedImages: number;
  cachedThumbnails: number;
  cachedVideos: number;
  skippedVideosByPolicy: number;
}> {
  const db = deps.db || getDb();
  const settings = await getWorkspaceMediaSettings({ db });
  const allowAutoVideo =
    Boolean(params.forceVideoDownload) ||
    isChannelVideoAutoDownloadEnabled(params.channel, settings);

  let cachedImages = 0;
  let cachedThumbnails = 0;
  let cachedVideos = 0;
  let skippedVideosByPolicy = 0;

  const updatedAds: T[] = [];

  for (const ad of params.ads) {
    const nextAd: T = { ...ad };

    // 1. Always auto-cache all static images / carousel frames
    if (Array.isArray(ad.imageUrls) && ad.imageUrls.length > 0) {
      const ids: string[] = [];
      const urls: string[] = [];
      for (const imgUrl of ad.imageUrls) {
        try {
          const res = await cacheRemoteMediaAsset(
            { sourceUrl: imgUrl, mediaKind: "image", throwOnError: false },
            deps
          );
          if (res.asset.status === "cached") {
            ids.push(res.asset.id);
            urls.push(res.asset.localUrl);
            cachedImages++;
          }
        } catch {
          // Best-effort on campaign import/create
        }
      }
      if (ids.length > 0) {
        nextAd.cachedImageAssetIds = ids;
        nextAd.cachedImageUrls = urls;
      }
    }

    // 2. Always auto-cache video poster thumbnail
    if (ad.videoPreviewUrl) {
      try {
        const res = await cacheRemoteMediaAsset(
          {
            sourceUrl: ad.videoPreviewUrl,
            mediaKind: "thumbnail",
            throwOnError: false,
          },
          deps
        );
        if (res.asset.status === "cached") {
          nextAd.cachedThumbnailAssetId = res.asset.id;
          nextAd.cachedThumbnailUrl = res.asset.localUrl;
          cachedThumbnails++;
        }
      } catch {
        // Best-effort
      }
    }

    // 3. Enforce per-channel 720p video policy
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
            {
              sourceUrl: selectedVideo.url,
              mediaKind: "video",
              declaredHeight: selectedVideo.estimatedHeight,
              throwOnError: false,
            },
            deps
          );
          if (res.asset.status === "cached") {
            nextAd.cachedVideoAssetId = res.asset.id;
            nextAd.cachedVideoUrl = res.asset.localUrl;
            cachedVideos++;
          }
        } catch {
          // Best-effort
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
 * Batch-hydrates cached media asset references onto ad cards by matching `sourceUrl`
 * against `cached_media_assets` (status = 'cached'). Preserves existing references.
 */
export async function lookupCachedMediaByUrls(
  urls: string[],
  db: AppDb = getDb()
): Promise<Map<string, CachedMediaAssetRecord>> {
  const uniqueUrls = [
    ...new Set(
      urls
        .map((u) => sanitizeHttpUrl(u))
        .filter((u): u is string => Boolean(u))
    ),
  ];
  const map = new Map<string, CachedMediaAssetRecord>();
  if (uniqueUrls.length === 0) return map;

  // Query in chunks of 200 to stay well below SQLite variable limits
  for (let i = 0; i < uniqueUrls.length; i += 200) {
    const chunk = uniqueUrls.slice(i, i + 200);
    const rows = await db
      .select()
      .from(cachedMediaAssets)
      .where(
        and(
          inArray(cachedMediaAssets.sourceUrl, chunk),
          eq(cachedMediaAssets.status, "cached")
        )
      )
      .orderBy(desc(cachedMediaAssets.createdAt));

    for (const row of rows) {
      if (!map.has(row.sourceUrl)) {
        map.set(row.sourceUrl, hydrateAssetRow(row));
      }
    }
  }
  return map;
}

/* =========================================================================
 * Safe File Serving with HTTP Byte-Range Support (GET /api/media/[assetId])
 * ========================================================================= */

export interface ParsedByteRange {
  start: number;
  end: number;
}

/**
 * Parses a single HTTP `Range: bytes=...` header against a file of `totalSize` bytes.
 * Returns `null` when no header is supplied, `{ unsatisfiable: true }` on invalid/out-of-bounds
 * range, or `{ start, end }` inclusive byte bounds.
 */
export function parseHttpByteRange(
  rangeHeader: string | null | undefined,
  totalSize: number
): ParsedByteRange | { unsatisfiable: true } | null {
  if (!rangeHeader || !rangeHeader.trim()) return null;
  const trimmed = rangeHeader.trim();
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) {
    return { unsatisfiable: true };
  }
  if (totalSize <= 0) {
    return { unsatisfiable: true };
  }

  const startStr = match[1];
  const endStr = match[2];
  if (!startStr && !endStr) {
    return { unsatisfiable: true };
  }

  let start: number;
  let end: number;

  if (!startStr && endStr) {
    // Suffix range: bytes=-500 (last 500 bytes)
    const suffixLen = Number.parseInt(endStr, 10);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return { unsatisfiable: true };
    }
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(startStr, 10);
    end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return { unsatisfiable: true };
    }
    if (end >= totalSize) {
      end = totalSize - 1;
    }
  }

  return { start, end };
}

export interface ServedMediaResult {
  asset: CachedMediaAssetRecord;
  status: 200 | 206 | 416;
  buffer: Buffer;
  totalSize: number;
  start: number;
  end: number;
}

export async function readCachedMediaAsset(
  assetId: string,
  options: {
    rangeHeader?: string | null;
    db?: AppDb;
    dataDir?: string;
  } = {}
): Promise<ServedMediaResult | null> {
  const db = options.db || getDb();
  const rows = await db
    .select()
    .from(cachedMediaAssets)
    .where(eq(cachedMediaAssets.id, assetId))
    .limit(1);
  const row = rows[0];
  if (!row || row.status !== "cached") return null;

  const verified = verifyContainedMediaPath(row.localRelPath, {
    dataDir: options.dataDir,
    allowMissing: false,
  });
  const filePath = verified.filePath!;

  // Descriptor-based O_NOFOLLOW open + fstat eliminates TOCTOU symlink swaps on reads
  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag);
  } catch (err) {
    if (isNodeErrnoException(err) && err.code === "ELOOP") {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Cached media target cannot be a symbolic link.",
        400
      );
    }
    if (isNodeErrnoException(err) && err.code === "ENOENT") {
      throw new MediaCacheError(
        "NOT_FOUND",
        "Cached media file is missing on disk.",
        404
      );
    }
    throw new MediaCacheError(
      "PATH_TRAVERSAL",
      "Unable to open cached media file safely.",
      400
    );
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new MediaCacheError(
        "PATH_TRAVERSAL",
        "Cached media target must be a regular non-symlink file.",
        400
      );
    }

    const totalSize = stat.size;
    const asset = hydrateAssetRow(row);
    const parsedRange = parseHttpByteRange(options.rangeHeader, totalSize);

    if (parsedRange && "unsatisfiable" in parsedRange) {
      return {
        asset,
        status: 416,
        buffer: Buffer.alloc(0),
        totalSize,
        start: 0,
        end: 0,
      };
    }

    const start = parsedRange ? parsedRange.start : 0;
    const end = parsedRange ? parsedRange.end : Math.max(0, totalSize - 1);
    const length = totalSize === 0 ? 0 : end - start + 1;
    const buffer = Buffer.alloc(length);

    let offset = 0;
    while (offset < length) {
      const bytesRead = fs.readSync(fd, buffer, offset, length - offset, start + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }

    return {
      asset,
      status: parsedRange ? 206 : 200,
      buffer: offset === length ? buffer : buffer.subarray(0, offset),
      totalSize,
      start,
      end,
    };
  } finally {
    fs.closeSync(fd);
  }
}
