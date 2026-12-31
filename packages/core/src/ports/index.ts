import type { CampaignAdCard } from "../shared/campaign-insights.js";
import type { CampaignChannel } from "../shared/campaign-taxonomy.js";

/* =========================================================================
 * StorageProvider Port (Rev 2.1 §7.1 — runtime implemented in M2b)
 * ========================================================================= */

export class StorageRangeError extends Error {
  public readonly code = "RANGE_NOT_SATISFIABLE" as const;
  public readonly httpStatus = 416 as const;
  public readonly totalSize: number;
  public readonly contentRange: `bytes */${number}`;

  constructor(totalSize: number, message?: string) {
    const safeTotal =
      Number.isFinite(totalSize) && totalSize >= 0 ? Math.trunc(totalSize) : 0;
    const contentRange: `bytes */${number}` = `bytes */${safeTotal}`;
    super(
      message ?? `Requested byte range is not satisfiable (${contentRange}).`,
    );
    this.name = "StorageRangeError";
    this.totalSize = safeTotal;
    this.contentRange = contentRange;
  }
}

export type StorageReadResult =
  | {
      status: 200 | 206;
      stream: ReadableStream<Uint8Array>;
      contentLength: number;
      totalSize: number;
      contentType: string;
      etag?: string;
      range?: { start: number; end: number };
      cancel: () => Promise<void>;
    }
  | {
      status: 416;
      totalSize: number;
      contentRange: `bytes */${number}`;
      error?: StorageRangeError;
    };

export interface StoragePutInput {
  key: string;
  body: Uint8Array | Buffer;
  contentType: string;
  signal?: AbortSignal;
}

export interface StorageGetOptions {
  signal?: AbortSignal;
}

export interface StorageHeadResult {
  sizeBytes: number;
  contentType: string;
  etag?: string;
}

export interface StorageProvider {
  put(input: StoragePutInput): Promise<{ sizeBytes: number; etag?: string }>;
  get(
    key: string,
    rangeHeader?: string | null,
    options?: StorageGetOptions,
  ): Promise<StorageReadResult | null>;
  head(
    key: string,
    options?: StorageGetOptions,
  ): Promise<StorageHeadResult | null>;
  delete(key: string): Promise<boolean>;
}

/**
 * Deterministic in-memory `StorageProvider` for unit/integration tests (`$0.00` I/O).
 */
export function createInMemoryStorageProvider(): StorageProvider & {
  readonly objects: Map<
    string,
    { body: Uint8Array; contentType: string; etag: string }
  >;
} {
  const objects = new Map<
    string,
    { body: Uint8Array; contentType: string; etag: string }
  >();

  return {
    objects,
    async put(input) {
      const copy = new Uint8Array(input.body);
      const etag = `"mem-${copy.byteLength}-${Date.now()}"`;
      objects.set(input.key, {
        body: copy,
        contentType: input.contentType,
        etag,
      });
      return { sizeBytes: copy.byteLength, etag };
    },
    async get(key, rangeHeader) {
      const stored = objects.get(key);
      if (!stored) return null;
      const totalSize = stored.body.byteLength;

      if (rangeHeader) {
        const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
        if (match) {
          const rawStart = match[1] ?? "";
          const rawEnd = match[2] ?? "";
          let start: number;
          let end: number;
          if (rawStart === "" && rawEnd !== "") {
            const suffix = Number.parseInt(rawEnd, 10);
            if (!Number.isFinite(suffix) || suffix <= 0) {
              return {
                status: 416,
                totalSize,
                contentRange: `bytes */${totalSize}`,
              };
            }
            start = Math.max(0, totalSize - suffix);
            end = totalSize - 1;
          } else {
            start = Number.parseInt(rawStart, 10);
            end =
              rawEnd === ""
                ? totalSize - 1
                : Math.min(totalSize - 1, Number.parseInt(rawEnd, 10));
          }
          if (
            !Number.isFinite(start) ||
            !Number.isFinite(end) ||
            start < 0 ||
            start >= totalSize ||
            end < start
          ) {
            return {
              status: 416,
              totalSize,
              contentRange: `bytes */${totalSize}`,
            };
          }
          const slice = stored.body.subarray(start, end + 1);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(slice);
              controller.close();
            },
          });
          return {
            status: 206,
            stream,
            contentLength: slice.byteLength,
            totalSize,
            contentType: stored.contentType,
            etag: stored.etag,
            range: { start, end },
            cancel: async () => {
              await stream.cancel().catch(() => undefined);
            },
          };
        }
      }

      const slice = stored.body;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
      });
      return {
        status: 200,
        stream,
        contentLength: totalSize,
        totalSize,
        contentType: stored.contentType,
        etag: stored.etag,
        cancel: async () => {
          await stream.cancel().catch(() => undefined);
        },
      };
    },
    async head(key) {
      const stored = objects.get(key);
      if (!stored) return null;
      return {
        sizeBytes: stored.body.byteLength,
        contentType: stored.contentType,
        etag: stored.etag,
      };
    },
    async delete(key) {
      return objects.delete(key);
    },
  };
}

/* =========================================================================
 * MediaCachePort (M2b runtime injected into CampaignsService)
 * ========================================================================= */

export interface CachedMediaLookupEntry {
  id: string;
  localUrl: string;
}

export interface MediaCachePort {
  cacheCampaignAdsMedia(input: {
    workspaceId: string;
    channel: CampaignChannel;
    ads: CampaignAdCard[];
  }): Promise<{ ads: CampaignAdCard[] }>;
  lookupCachedMediaByUrls(
    workspaceId: string,
    urls: string[],
  ): Promise<Map<string, CachedMediaLookupEntry>>;
}

/* =========================================================================
 * SafeFetchPort & UrlValidatorPort (M2b SSRF runtime injected into services)
 * ========================================================================= */

export interface SafeFetchRequestOptions {
  method?: "GET" | "HEAD" | "POST";
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowBinary?: boolean;
  signal?: AbortSignal;
}

export interface SafeFetchResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  contentType: string | null;
  text: string;
  buffer?: Buffer;
  byteLength: number;
  isBinary: boolean;
  truncated: boolean;
  ssrfBlocked?: boolean;
  error?: string;
}

export type SafeFetchPort = (
  url: string,
  options?: SafeFetchRequestOptions,
) => Promise<SafeFetchResponse>;

export interface UrlValidatorPort {
  validatePublicUrl(url: string): Promise<{ href: string }>;
}

/* =========================================================================
 * Shared Concurrency & Scope Errors
 * ========================================================================= */

export class RevisionConflictError extends Error {
  public readonly code = "REVISION_CONFLICT" as const;
  public readonly httpStatus = 409 as const;
  public readonly details?: Record<string, unknown>;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "RevisionConflictError";
    this.details = details;
  }
}

export class WorkspaceScopeError extends Error {
  public readonly code = "INVALID_WORKSPACE" as const;
  public readonly httpStatus = 400 as const;

  constructor(message: string) {
    super(message);
    this.name = "WorkspaceScopeError";
  }
}
