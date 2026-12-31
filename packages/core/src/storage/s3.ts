import { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  buildUnsatisfiableRangeResult,
  parseSingleByteRange,
} from "./range.js";
import {
  createAbortError,
  StorageConfigError,
  type StorageGetOptions,
  type StorageHeadResult,
  type StorageProvider,
  type StoragePutInput,
  StorageRangeError,
  type StorageReadResult,
  validateStorageObjectKey,
} from "./types.js";

export interface S3ClientLike {
  send(
    command: unknown,
    options?: { abortSignal?: AbortSignal },
  ): Promise<unknown>;
}

export interface S3StorageConfig {
  /** S3 bucket name (Infomaniak native Ceph S3 or Cloudflare R2). */
  bucket: string;
  /**
   * Explicit S3-compatible endpoint URL (e.g. Infomaniak native Ceph RGW or
   * Cloudflare R2 `https://<account>.r2.cloudflarestorage.com`).
   * NEVER hardcoded to legacy `s3.pub1.infomaniak.cloud`.
   */
  endpoint: string;
  /** Region string (default `"auto"` for R2 / Ceph portability). */
  region?: string;
  /**
   * Path-style addressing toggle (`true` recommended for Infomaniak Ceph S3 / MinIO;
   * configurable to `false` for virtual-hosted style / R2).
   */
  forcePathStyle?: boolean;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
  };
  /** Optional key prefix prepended inside the bucket (without leading slash). */
  keyPrefix?: string;
  /** Optional injected S3 client for deterministic `$0.00` offline tests. */
  client?: S3ClientLike;
}

export interface SanitizedS3Config {
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;
  readonly forcePathStyle: boolean;
  readonly keyPrefix: string;
}

function normalizeKeyPrefix(rawPrefix?: string): string {
  if (!rawPrefix) return "";
  const trimmed = rawPrefix.trim().replace(/^\/+|\/+$/g, "");
  if (!trimmed) return "";
  validateStorageObjectKey(trimmed);
  return `${trimmed}/`;
}

function validateEndpointUrl(rawEndpoint: string): string {
  const trimmed = String(rawEndpoint || "").trim();
  if (!trimmed) {
    throw new StorageConfigError(
      "S3StorageProvider requires an explicit S3_ENDPOINT URL (e.g. Infomaniak native Ceph S3 or Cloudflare R2).",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new StorageConfigError(
      `Invalid S3_ENDPOINT URL "${trimmed}". Must be a valid http(s):// URL.`,
    );
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new StorageConfigError(
      `Unsupported S3_ENDPOINT protocol "${parsed.protocol}".`,
    );
  }
  return parsed.href.replace(/\/+$/, "");
}

/**
 * Builds an `S3StorageConfig` strictly from environment variables (`S3_BUCKET`,
 * `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
 * `S3_FORCE_PATH_STYLE`, `S3_KEY_PREFIX`). Never hardcodes legacy endpoints.
 */
export function createS3StorageConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): S3StorageConfig {
  const bucket = env.S3_BUCKET?.trim();
  if (!bucket) {
    throw new StorageConfigError(
      "Missing required environment variable S3_BUCKET.",
    );
  }
  const endpoint = validateEndpointUrl(env.S3_ENDPOINT ?? "");
  const region = env.S3_REGION?.trim() || "auto";
  const forcePathStyleRaw = env.S3_FORCE_PATH_STYLE?.trim().toLowerCase();
  const forcePathStyle =
    forcePathStyleRaw === undefined
      ? true
      : forcePathStyleRaw === "true" || forcePathStyleRaw === "1";

  const accessKeyId = env.S3_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim();
  const credentials =
    accessKeyId && secretAccessKey
      ? { accessKeyId, secretAccessKey }
      : undefined;

  return {
    bucket,
    endpoint,
    region,
    forcePathStyle,
    credentials,
    keyPrefix: env.S3_KEY_PREFIX?.trim() || undefined,
  };
}

function getS3ErrorMeta(err: unknown): { name: string; statusCode: number } {
  if (!err || typeof err !== "object") {
    return { name: "", statusCode: 0 };
  }
  const rec = err as {
    name?: unknown;
    Code?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const name = String(rec.name ?? rec.Code ?? rec.code ?? "");
  const statusCode =
    typeof rec.$metadata?.httpStatusCode === "number"
      ? rec.$metadata.httpStatusCode
      : 0;
  return { name, statusCode };
}

function isS3NotFoundError(err: unknown): boolean {
  const { name, statusCode } = getS3ErrorMeta(err);
  return (
    statusCode === 404 ||
    name === "NotFound" ||
    name === "NoSuchKey" ||
    name === "404"
  );
}

function isS3InvalidRangeError(err: unknown): boolean {
  const { name, statusCode } = getS3ErrorMeta(err);
  return statusCode === 416 || name === "InvalidRange";
}

function parseContentRangeTotalSize(
  contentRange: string | undefined,
  fallback: number,
): number {
  if (!contentRange) return fallback;
  const m = /\/(\d+)$/.exec(contentRange.trim());
  if (!m?.[1]) return fallback;
  const parsed = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function extractWebStream(body: unknown): {
  stream: ReadableStream<Uint8Array>;
  destroyUnderlying: () => void;
} {
  if (body instanceof ReadableStream) {
    return {
      stream: body as ReadableStream<Uint8Array>,
      destroyUnderlying: () => undefined,
    };
  }

  if (
    body &&
    typeof body === "object" &&
    "transformToWebStream" in body &&
    typeof (body as { transformToWebStream: unknown }).transformToWebStream ===
      "function"
  ) {
    const webStream = (
      body as { transformToWebStream: () => ReadableStream<Uint8Array> }
    ).transformToWebStream();
    return {
      stream: webStream,
      destroyUnderlying: () => {
        if (
          "destroy" in body &&
          typeof (body as { destroy: unknown }).destroy === "function"
        ) {
          (body as { destroy: () => void }).destroy();
        }
      },
    };
  }

  if (body instanceof Readable) {
    const webStream = Readable.toWeb(
      body,
    ) as unknown as ReadableStream<Uint8Array>;
    return {
      stream: webStream,
      destroyUnderlying: () => {
        body.destroy();
      },
    };
  }

  if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (bytes.byteLength > 0) {
          controller.enqueue(bytes);
        }
        controller.close();
      },
    });
    return {
      stream: webStream,
      destroyUnderlying: () => undefined,
    };
  }

  return {
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    }),
    destroyUnderlying: () => undefined,
  };
}

/**
 * S3-compatible `StorageProvider` portable across Infomaniak native Ceph S3
 * (`S3_ENDPOINT`, configurable `forcePathStyle`) and Cloudflare R2.
 * Supports dependency injection via `config.client` for `$0.00` offline tests.
 */
export class S3StorageProvider implements StorageProvider {
  public readonly config: SanitizedS3Config;
  private readonly client: S3ClientLike;

  constructor(config: S3StorageConfig) {
    const bucket = String(config.bucket || "").trim();
    if (!bucket) {
      throw new StorageConfigError(
        "S3StorageProvider requires a non-empty bucket.",
      );
    }
    const endpoint = validateEndpointUrl(config.endpoint);
    const region = config.region?.trim() || "auto";
    const forcePathStyle = config.forcePathStyle ?? true;
    const keyPrefix = normalizeKeyPrefix(config.keyPrefix);

    this.config = Object.freeze({
      bucket,
      endpoint,
      region,
      forcePathStyle,
      keyPrefix,
    });

    this.client =
      config.client ??
      new S3Client({
        region,
        endpoint,
        forcePathStyle,
        ...(config.credentials ? { credentials: config.credentials } : {}),
      });
  }

  private toBucketKey(key: string): string {
    validateStorageObjectKey(key);
    return `${this.config.keyPrefix}${key}`;
  }

  async put(
    input: StoragePutInput,
  ): Promise<{ sizeBytes: number; etag?: string }> {
    if (input.signal?.aborted) {
      throw createAbortError();
    }
    const bucketKey = this.toBucketKey(input.key);
    const bytes =
      input.body instanceof Uint8Array
        ? input.body
        : new Uint8Array(input.body);

    const res = (await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: bucketKey,
        Body: bytes,
        ContentType: input.contentType || "application/octet-stream",
        ContentLength: bytes.byteLength,
      }),
      input.signal ? { abortSignal: input.signal } : undefined,
    )) as { ETag?: string } | undefined;

    return {
      sizeBytes: bytes.byteLength,
      etag: res?.ETag,
    };
  }

  async head(
    key: string,
    options?: StorageGetOptions,
  ): Promise<StorageHeadResult | null> {
    if (options?.signal?.aborted) {
      throw createAbortError();
    }
    const bucketKey = this.toBucketKey(key);
    try {
      const res = (await this.client.send(
        new HeadObjectCommand({
          Bucket: this.config.bucket,
          Key: bucketKey,
        }),
        options?.signal ? { abortSignal: options.signal } : undefined,
      )) as
        | {
            ContentLength?: number;
            ContentType?: string;
            ETag?: string;
          }
        | undefined;

      return {
        sizeBytes: Math.max(0, Number(res?.ContentLength ?? 0)),
        contentType: res?.ContentType || "application/octet-stream",
        etag: res?.ETag,
      };
    } catch (err) {
      if (isS3NotFoundError(err)) return null;
      throw err;
    }
  }

  async get(
    key: string,
    rangeHeader?: string | null,
    options?: StorageGetOptions,
  ): Promise<StorageReadResult | null> {
    if (options?.signal?.aborted) {
      throw createAbortError();
    }
    const bucketKey = this.toBucketKey(key);
    const hasRangeHeader = Boolean(
      rangeHeader && rangeHeader.trim().length > 0,
    );

    let requestedRange: { start: number; end: number } | null = null;
    let knownTotalSize: number | null = null;

    if (hasRangeHeader) {
      // Forward AbortSignal into HeadObjectCommand as well
      const headRes = await this.head(key, { signal: options?.signal });
      if (!headRes) return null;
      knownTotalSize = headRes.sizeBytes;

      const parsed = parseSingleByteRange(rangeHeader, headRes.sizeBytes);
      if (!parsed.ok) {
        return buildUnsatisfiableRangeResult(parsed.error);
      }
      requestedRange = parsed.range;
    }

    if (options?.signal?.aborted) {
      throw createAbortError();
    }

    const abortController = new AbortController();
    const callerSignal = options?.signal;
    const onCallerAbort = () => {
      abortController.abort(createAbortError("S3 read aborted by caller"));
    };
    if (callerSignal) {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const cleanupCallerListeners = () => {
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    };

    try {
      const res = (await this.client.send(
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: bucketKey,
          ...(requestedRange
            ? { Range: `bytes=${requestedRange.start}-${requestedRange.end}` }
            : {}),
        }),
        { abortSignal: abortController.signal },
      )) as {
        Body?: unknown;
        ContentLength?: number;
        ContentType?: string;
        ContentRange?: string;
        ETag?: string;
      };

      const contentType = res.ContentType || "application/octet-stream";
      const etag = res.ETag;
      const contentLength = Math.max(
        0,
        Number(
          res.ContentLength ??
            (requestedRange
              ? requestedRange.end - requestedRange.start + 1
              : 0),
        ),
      );
      const totalSize = parseContentRangeTotalSize(
        res.ContentRange,
        knownTotalSize ?? contentLength,
      );

      const { stream: rawStream, destroyUnderlying } = extractWebStream(
        res.Body,
      );
      const reader = rawStream.getReader();

      let closed = false;
      let readerReleased = false;
      let wrappedController: ReadableStreamDefaultController<Uint8Array> | null =
        null;

      const releaseReaderOnce = () => {
        if (readerReleased) return;
        readerReleased = true;
        try {
          reader.releaseLock();
        } catch {
          // already released
        }
      };

      const closeSourceOnce = async (cancelUnderlying: boolean) => {
        if (closed) return;
        closed = true;
        cleanupCallerListeners();
        if (callerSignal) {
          callerSignal.removeEventListener("abort", onStreamAbort);
        }
        if (cancelUnderlying) {
          abortController.abort(createAbortError("S3 read stream cancelled"));
          // Always cancel through the lock-holding reader (never rawStream.cancel() while locked!)
          await reader.cancel().catch(() => undefined);
          destroyUnderlying();
        }
        releaseReaderOnce();
      };

      const onStreamAbort = () => {
        void closeSourceOnce(true);
        try {
          wrappedController?.error(
            createAbortError("S3 read stream aborted by caller"),
          );
        } catch {
          // already closed/errored
        }
      };

      if (callerSignal) {
        callerSignal.addEventListener("abort", onStreamAbort, { once: true });
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          wrappedController = controller;
        },
        async pull(controller) {
          if (closed) return;
          if (callerSignal?.aborted || abortController.signal.aborted) {
            await closeSourceOnce(true);
            controller.error(createAbortError("S3 read stream aborted"));
            return;
          }
          try {
            const { done, value } = await reader.read();
            if (done) {
              await closeSourceOnce(false);
              controller.close();
              return;
            }
            if (closed || callerSignal?.aborted) {
              await closeSourceOnce(true);
              return;
            }
            if (value) {
              controller.enqueue(value);
            }
          } catch (err) {
            await closeSourceOnce(true);
            controller.error(err);
          }
        },
        async cancel() {
          await closeSourceOnce(true);
        },
      });

      const cancel = async () => {
        await closeSourceOnce(true);
        if (!stream.locked) {
          await stream.cancel().catch(() => undefined);
        } else {
          try {
            wrappedController?.error(
              createAbortError("S3 read stream cancelled"),
            );
          } catch {
            // already closed/errored
          }
        }
      };

      if (requestedRange) {
        return {
          status: 206,
          stream,
          contentLength,
          totalSize,
          contentType,
          etag,
          range: requestedRange,
          cancel,
        };
      }

      return {
        status: 200,
        stream,
        contentLength,
        totalSize,
        contentType,
        etag,
        cancel,
      };
    } catch (err) {
      cleanupCallerListeners();
      if (isS3NotFoundError(err)) return null;
      if (isS3InvalidRangeError(err)) {
        return buildUnsatisfiableRangeResult(
          new StorageRangeError(knownTotalSize ?? 0),
        );
      }
      throw err;
    }
  }

  async delete(key: string): Promise<boolean> {
    const bucketKey = this.toBucketKey(key);
    const existing = await this.head(key);
    if (!existing) {
      return false;
    }
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.config.bucket,
        Key: bucketKey,
      }),
    );
    return true;
  }
}

export function createS3StorageProvider(
  config: S3StorageConfig,
): S3StorageProvider {
  return new S3StorageProvider(config);
}
