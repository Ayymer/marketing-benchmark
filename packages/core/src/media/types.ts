import { DEFAULT_CHANNEL_VIDEO_POLICIES } from "../db/schema/media-libraries.js";
import type { CampaignChannel } from "../shared/campaign-taxonomy.js";

export { DEFAULT_CHANNEL_VIDEO_POLICIES };

export const MEDIA_KINDS = ["image", "thumbnail", "video"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const MEDIA_ASSET_STATUSES = ["cached", "failed", "skipped"] as const;
export type MediaAssetStatus = (typeof MEDIA_ASSET_STATUSES)[number];

export const DEFAULT_MAX_CACHE_MB = 2048;
export const MIN_MAX_CACHE_MB = 1;
export const MAX_MAX_CACHE_MB = 102_400; // 100 GB

export const DEFAULT_MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15 MB
export const DEFAULT_MAX_VIDEO_BYTES = 80 * 1024 * 1024; // 80 MB

export const ALLOWED_IMAGE_MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

export const ALLOWED_VIDEO_MIME_EXT: Record<string, string> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
};

export interface CachedMediaAssetRecord {
  id: string;
  workspaceId: string;
  contentSha256: string;
  sourceUrl: string;
  localRelPath: string;
  localUrl: string;
  mimeType: string;
  mediaKind: MediaKind;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  sizeBytes: number;
  resolutionCap: string | null;
  status: MediaAssetStatus;
  refCount: number;
  createdAt: string;
}

export interface WorkspaceMediaSettingsRecord {
  workspaceId: string;
  channelVideoPolicies: Record<string, boolean>;
  maxCacheMb: number;
  reservedBytes: number;
  updatedAt: string;
}

export interface MediaCacheUsageStats {
  totalAssets: number;
  cachedAssets: number;
  failedAssets: number;
  skippedAssets: number;
  uniqueFiles: number;
  totalBytes: number;
  reservedBytes: number;
  totalMb: number;
  maxCacheMb: number;
  usagePct: number;
  byKind: {
    image: number;
    thumbnail: number;
    video: number;
  };
}

export interface MediaSettingsWithStats {
  settings: WorkspaceMediaSettingsRecord;
  stats: MediaCacheUsageStats;
}

export type MediaCacheErrorCode =
  | "SSRF_BLOCKED"
  | "INVALID_URL"
  | "UNSUPPORTED_MIME"
  | "MEDIA_TOO_LARGE"
  | "CACHE_CAP_EXCEEDED"
  | "PATH_TRAVERSAL"
  | "FETCH_FAILED"
  | "INVALID_RANGE"
  | "INVALID_SETTINGS"
  | "NOT_FOUND"
  | "ABORTED";

export class MediaCacheError extends Error {
  public readonly code: MediaCacheErrorCode;
  public readonly httpStatus: number;

  constructor(code: MediaCacheErrorCode, message: string, httpStatus = 400) {
    super(message);
    this.name = "MediaCacheError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface VideoStreamCandidates {
  videoHdUrl?: string | null;
  videoSdUrl?: string | null;
  videoUrl?: string | null;
  videoHeight?: number | null;
}

export interface SelectedVideoStream {
  url: string;
  sourceVariant: "hd" | "sd" | "default";
  estimatedHeight: number | null;
}

export interface UpdateMediaSettingsInput {
  channelVideoPolicies?: Partial<Record<CampaignChannel | string, boolean>>;
  maxCacheMb?: number;
}
