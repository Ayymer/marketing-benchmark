import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  buildUnsatisfiableRangeResult,
  parseSingleByteRange,
} from "./range.js";
import {
  createAbortError,
  INTERNAL_META_DIR_NAME,
  INTERNAL_TMP_PREFIX,
  type StorageGetOptions,
  type StorageHeadResult,
  type StorageProvider,
  type StoragePutInput,
  type StorageReadResult,
  StorageSecurityError,
  validateStorageObjectKey,
} from "./types.js";

const DEFAULT_CHUNK_SIZE = 64 * 1024;
const WRITE_SLICE_BYTES = 64 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const EXT_CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

interface SidecarMetadata {
  contentType: string;
  etag: string;
  sizeBytes: number;
}

function isErrno(err: unknown, code: string): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === code,
  );
}

function inferContentTypeFromKey(key: string): string {
  const ext = path.posix.extname(key).toLowerCase();
  return EXT_CONTENT_TYPES[ext] ?? "application/octet-stream";
}

function assertInsideRoot(candidatePath: string, rootReal: string): void {
  if (
    candidatePath !== rootReal &&
    !candidatePath.startsWith(rootReal + path.sep)
  ) {
    throw new StorageSecurityError(
      "PATH_TRAVERSAL",
      "Resolved storage path escapes configured root directory.",
    );
  }
}

export interface LocalStorageProviderOptions {
  rootDir: string;
  chunkSizeBytes?: number;
}

/**
 * Local filesystem `StorageProvider` implementing:
 * - Strict pre-write, pre-read & pre-delete path containment for BOTH objects
 *   and `.perca-meta` sidecar files (rejects `..`, null bytes, absolute paths,
 *   symlinks at root/parent/meta/leaf, and realpath escapes)
 * - Concurrent directory creation (`EEXIST`) safety
 * - Atomic temp-file-then-rename writes (`O_CREAT | O_EXCL | O_NOFOLLOW`) with
 *   mid-write `AbortSignal` handling and sidecar rollback on failure
 * - Descriptor-pinned (`O_NOFOLLOW` + `fstat`) streaming `200`/`206` range reads
 *   with clean `AbortSignal` and `cancel()` teardown (safe with locked readers)
 * - Idempotent `delete`
 */
export class LocalStorageProvider implements StorageProvider {
  public readonly rootDir: string;
  private readonly chunkSizeBytes: number;

  constructor(options: LocalStorageProviderOptions) {
    if (!options.rootDir || !String(options.rootDir).trim()) {
      throw new StorageSecurityError(
        "INVALID_KEY",
        "LocalStorageProvider requires a non-empty rootDir.",
      );
    }
    this.rootDir = path.resolve(options.rootDir);
    this.chunkSizeBytes = Math.max(
      1024,
      Math.trunc(options.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE),
    );
  }

  private async ensureVerifiedRoot(
    createIfMissing: boolean,
  ): Promise<string | null> {
    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(this.rootDir);
    } catch (err) {
      if (isErrno(err, "ENOENT")) {
        if (!createIfMissing) return null;
        try {
          await fsp.mkdir(this.rootDir, { recursive: true });
        } catch (mkdirErr) {
          if (!isErrno(mkdirErr, "EEXIST")) throw mkdirErr;
        }
        stat = await fsp.lstat(this.rootDir);
      } else {
        throw err;
      }
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new StorageSecurityError(
        "PATH_TRAVERSAL",
        "Storage root directory cannot be a symlink or non-directory.",
      );
    }

    return fsp.realpath(this.rootDir);
  }

  /**
   * Ensures a single directory segment directly inside `parentReal` exists (when
   * `createIfMissing` is true), handling concurrent `EEXIST` safely and proving
   * zero symlink escapes via `lstat` + `realpath`.
   */
  private async verifyOrCreateDirSegment(
    parentReal: string,
    segment: string,
    rootReal: string,
    createIfMissing: boolean,
    mode?: number,
  ): Promise<string | null> {
    const candidate = path.join(parentReal, segment);
    assertInsideRoot(candidate, rootReal);

    let stat: fs.Stats;
    try {
      stat = await fsp.lstat(candidate);
    } catch (err) {
      if (isErrno(err, "ENOENT")) {
        if (!createIfMissing) {
          return null;
        }
        try {
          await fsp.mkdir(candidate, mode !== undefined ? { mode } : undefined);
        } catch (mkdirErr) {
          // Concurrent creator won the mkdir race — re-verify via lstat below!
          if (!isErrno(mkdirErr, "EEXIST")) throw mkdirErr;
        }
        stat = await fsp.lstat(candidate);
      } else if (isErrno(err, "ENOTDIR")) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Expected directory segment in storage path.",
        );
      } else {
        throw err;
      }
    }

    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new StorageSecurityError(
        "PATH_TRAVERSAL",
        "Rejected symlink or non-directory segment in storage path.",
      );
    }

    const segReal = await fsp.realpath(candidate);
    if (segReal !== candidate) {
      throw new StorageSecurityError(
        "PATH_TRAVERSAL",
        "Resolved storage directory escapes root containment.",
      );
    }
    assertInsideRoot(segReal, rootReal);
    return segReal;
  }

  /**
   * Walks every segment of `key` strictly inside `rootReal` without following symlinks.
   */
  private async resolveContainedPath(
    segments: string[],
    options: { createParentDirs: boolean; requireLeafExists: boolean },
  ): Promise<{
    rootReal: string;
    parentReal: string;
    filePath: string;
    exists: boolean;
  } | null> {
    const rootReal = await this.ensureVerifiedRoot(options.createParentDirs);
    if (!rootReal) return null;

    let current = rootReal;
    const parentCount = segments.length - 1;

    for (let i = 0; i < parentCount; i++) {
      const seg = segments[i];
      if (!seg) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Empty path segment in storage key.",
        );
      }
      const verified = await this.verifyOrCreateDirSegment(
        current,
        seg,
        rootReal,
        options.createParentDirs,
      );
      if (!verified) return null;
      current = verified;
    }

    const leafName = segments[segments.length - 1];
    if (!leafName) {
      throw new StorageSecurityError(
        "PATH_TRAVERSAL",
        "Missing leaf segment in storage key.",
      );
    }
    const leafPath = path.join(current, leafName);
    assertInsideRoot(leafPath, rootReal);

    try {
      const leafStat = await fsp.lstat(leafPath);
      if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Rejected symlink or non-regular file at storage object path.",
        );
      }
      const leafReal = await fsp.realpath(leafPath);
      if (leafReal !== leafPath) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Resolved storage object path escapes root containment.",
        );
      }
      assertInsideRoot(leafReal, rootReal);
      return {
        rootReal,
        parentReal: current,
        filePath: leafPath,
        exists: true,
      };
    } catch (err) {
      if (err instanceof StorageSecurityError) throw err;
      if (isErrno(err, "ENOENT")) {
        if (options.requireLeafExists) return null;
        return {
          rootReal,
          parentReal: current,
          filePath: leafPath,
          exists: false,
        };
      }
      throw err;
    }
  }

  /**
   * Applies full symlink-free `lstat` + `realpath` containment to `.perca-meta`
   * and the target sidecar metadata file across reads, writes, and deletes.
   */
  private async resolveContainedMetaPath(
    rootReal: string,
    key: string,
    options: { createDir: boolean; requireLeafExists: boolean },
  ): Promise<{
    metaDirReal: string;
    metaPath: string;
    exists: boolean;
  } | null> {
    const metaDirReal = await this.verifyOrCreateDirSegment(
      rootReal,
      INTERNAL_META_DIR_NAME,
      rootReal,
      options.createDir,
      0o700,
    );
    if (!metaDirReal) return null;

    const hash = crypto.createHash("sha256").update(key, "utf8").digest("hex");
    const metaPath = path.join(metaDirReal, `${hash}.json`);
    assertInsideRoot(metaPath, rootReal);

    try {
      const st = await fsp.lstat(metaPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Rejected symlink or non-regular file in storage metadata directory.",
        );
      }
      const metaReal = await fsp.realpath(metaPath);
      if (metaReal !== metaPath) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Resolved storage metadata path escapes root containment.",
        );
      }
      assertInsideRoot(metaReal, rootReal);
      return { metaDirReal, metaPath, exists: true };
    } catch (err) {
      if (err instanceof StorageSecurityError) throw err;
      if (isErrno(err, "ENOENT")) {
        if (options.requireLeafExists) return null;
        return { metaDirReal, metaPath, exists: false };
      }
      throw err;
    }
  }

  private async writeSidecarMeta(
    rootReal: string,
    key: string,
    meta: SidecarMetadata,
    signal?: AbortSignal,
  ): Promise<void> {
    const resolvedMeta = await this.resolveContainedMetaPath(rootReal, key, {
      createDir: true,
      requireLeafExists: false,
    });
    if (!resolvedMeta) {
      throw new StorageSecurityError(
        "PATH_TRAVERSAL",
        "Unable to resolve contained storage metadata path.",
      );
    }

    const tmpPath = path.join(
      resolvedMeta.metaDirReal,
      `${INTERNAL_TMP_PREFIX}${crypto.randomUUID()}.json`,
    );
    const payload = Buffer.from(JSON.stringify(meta), "utf8");
    await this.writeAtomicFile(
      tmpPath,
      resolvedMeta.metaPath,
      payload,
      rootReal,
      signal,
    );
  }

  private async readSidecarMeta(
    rootReal: string,
    key: string,
  ): Promise<SidecarMetadata | null> {
    const resolvedMeta = await this.resolveContainedMetaPath(rootReal, key, {
      createDir: false,
      requireLeafExists: true,
    });
    if (!resolvedMeta) return null;

    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(
        resolvedMeta.metaPath,
        fs.constants.O_RDONLY | O_NOFOLLOW,
      );
    } catch (err) {
      if (isErrno(err, "ENOENT")) return null;
      if (isErrno(err, "ELOOP")) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Storage metadata sidecar cannot be a symbolic link.",
        );
      }
      throw err;
    }

    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Storage metadata sidecar must be a regular file.",
        );
      }
      const raw = await handle.readFile("utf8");
      const parsed = JSON.parse(raw) as Partial<SidecarMetadata>;
      if (
        typeof parsed.contentType === "string" &&
        typeof parsed.etag === "string"
      ) {
        return {
          contentType: parsed.contentType,
          etag: parsed.etag,
          sizeBytes:
            typeof parsed.sizeBytes === "number" ? parsed.sizeBytes : 0,
        };
      }
      return null;
    } catch (err) {
      if (err instanceof StorageSecurityError) throw err;
      return null;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  private async deleteSidecarMeta(
    rootReal: string,
    key: string,
  ): Promise<void> {
    const resolvedMeta = await this.resolveContainedMetaPath(rootReal, key, {
      createDir: false,
      requireLeafExists: false,
    });
    if (!resolvedMeta?.exists) return;

    try {
      await fsp.unlink(resolvedMeta.metaPath);
    } catch (err) {
      if (!isErrno(err, "ENOENT")) throw err;
    }
  }

  private async writeAtomicFile(
    tmpPath: string,
    destPath: string,
    data: Uint8Array,
    rootReal: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw createAbortError("Storage write aborted before file open");
    }

    let handle: fsp.FileHandle | null = null;
    let renamed = false;
    try {
      handle = await fsp.open(
        tmpPath,
        fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          O_NOFOLLOW,
        0o600,
      );
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Temporary storage file is not a regular file.",
        );
      }

      let offset = 0;
      while (offset < data.byteLength) {
        if (signal?.aborted) {
          throw createAbortError("Storage write aborted mid-write");
        }
        const sliceLen = Math.min(WRITE_SLICE_BYTES, data.byteLength - offset);
        const { bytesWritten } = await handle.write(data, offset, sliceLen);
        if (bytesWritten <= 0) {
          throw new Error("Short write while writing storage object.");
        }
        offset += bytesWritten;
      }

      if (signal?.aborted) {
        throw createAbortError("Storage write aborted before commit");
      }

      await handle.close();
      handle = null;

      // Re-verify parent & destination containment immediately before atomic rename
      const parentDir = path.dirname(destPath);
      const parentStat = await fsp.lstat(parentDir);
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Storage parent directory became invalid before commit.",
        );
      }
      const parentReal = await fsp.realpath(parentDir);
      assertInsideRoot(parentReal, rootReal);

      try {
        const destStat = await fsp.lstat(destPath);
        if (destStat.isSymbolicLink() || !destStat.isFile()) {
          throw new StorageSecurityError(
            "PATH_TRAVERSAL",
            "Refusing to overwrite symlink or non-regular file.",
          );
        }
      } catch (err) {
        if (err instanceof StorageSecurityError) throw err;
        if (!isErrno(err, "ENOENT")) throw err;
      }

      const tmpReal = await fsp.realpath(tmpPath);
      assertInsideRoot(tmpReal, rootReal);

      if (signal?.aborted) {
        throw createAbortError("Storage write aborted before rename");
      }

      await fsp.rename(tmpPath, destPath);
      renamed = true;
    } finally {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
      if (!renamed) {
        await fsp.unlink(tmpPath).catch(() => undefined);
      }
    }
  }

  async put(
    input: StoragePutInput,
  ): Promise<{ sizeBytes: number; etag?: string }> {
    if (input.signal?.aborted) {
      throw createAbortError();
    }
    const segments = validateStorageObjectKey(input.key);
    const resolved = await this.resolveContainedPath(segments, {
      createParentDirs: true,
      requireLeafExists: false,
    });
    if (!resolved) {
      throw new StorageSecurityError(
        "PATH_TRAVERSAL",
        "Unable to resolve contained storage path for write.",
      );
    }

    // Pre-verify `.perca-meta` containment BEFORE publishing data file!
    await this.resolveContainedMetaPath(resolved.rootReal, input.key, {
      createDir: true,
      requireLeafExists: false,
    });

    if (input.signal?.aborted) {
      throw createAbortError();
    }

    const bytes =
      input.body instanceof Uint8Array
        ? input.body
        : new Uint8Array(input.body);
    const tmpPath = path.join(
      resolved.parentReal,
      `${INTERNAL_TMP_PREFIX}${crypto.randomUUID()}`,
    );

    const sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    const etag = `"${sha256}"`;
    const contentType = input.contentType || inferContentTypeFromKey(input.key);

    await this.writeAtomicFile(
      tmpPath,
      resolved.filePath,
      bytes,
      resolved.rootReal,
      input.signal,
    );

    try {
      await this.writeSidecarMeta(
        resolved.rootReal,
        input.key,
        {
          contentType,
          etag,
          sizeBytes: bytes.byteLength,
        },
        input.signal,
      );
    } catch (metaErr) {
      // Roll back newly published data file if sidecar commit failed (prevents orphan)
      if (!resolved.exists) {
        await fsp.unlink(resolved.filePath).catch(() => undefined);
      }
      throw metaErr;
    }

    return { sizeBytes: bytes.byteLength, etag };
  }

  async head(
    key: string,
    options?: StorageGetOptions,
  ): Promise<StorageHeadResult | null> {
    if (options?.signal?.aborted) {
      throw createAbortError();
    }
    const segments = validateStorageObjectKey(key);
    const resolved = await this.resolveContainedPath(segments, {
      createParentDirs: false,
      requireLeafExists: true,
    });
    if (!resolved) return null;

    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(
        resolved.filePath,
        fs.constants.O_RDONLY | O_NOFOLLOW,
      );
    } catch (err) {
      if (isErrno(err, "ENOENT")) return null;
      if (isErrno(err, "ELOOP")) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Storage object target cannot be a symbolic link.",
        );
      }
      throw err;
    }

    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Storage object target must be a regular file.",
        );
      }
      const meta = await this.readSidecarMeta(resolved.rootReal, key);
      return {
        sizeBytes: stat.size,
        contentType: meta?.contentType ?? inferContentTypeFromKey(key),
        etag: meta?.etag,
      };
    } finally {
      await handle.close().catch(() => undefined);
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

    const segments = validateStorageObjectKey(key);
    const resolved = await this.resolveContainedPath(segments, {
      createParentDirs: false,
      requireLeafExists: true,
    });
    if (!resolved) return null;

    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(
        resolved.filePath,
        fs.constants.O_RDONLY | O_NOFOLLOW,
      );
    } catch (err) {
      if (isErrno(err, "ENOENT")) return null;
      if (isErrno(err, "ELOOP")) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Storage object target cannot be a symbolic link.",
        );
      }
      throw err;
    }

    let transferHandleToStream = false;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new StorageSecurityError(
          "PATH_TRAVERSAL",
          "Storage object target must be a regular file.",
        );
      }

      const totalSize = stat.size;
      const meta = await this.readSidecarMeta(resolved.rootReal, key);
      const contentType = meta?.contentType ?? inferContentTypeFromKey(key);
      const etag = meta?.etag;

      const parsedRange = parseSingleByteRange(rangeHeader, totalSize);
      if (!parsedRange.ok) {
        return buildUnsatisfiableRangeResult(parsedRange.error);
      }

      if (options?.signal?.aborted) {
        throw createAbortError();
      }

      if (totalSize === 0) {
        const emptyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        return {
          status: 200,
          stream: emptyStream,
          contentLength: 0,
          totalSize: 0,
          contentType,
          etag,
          cancel: async () => {
            if (!emptyStream.locked) {
              await emptyStream.cancel().catch(() => undefined);
            }
          },
        };
      }

      const range = parsedRange.range;
      const start = range ? range.start : 0;
      const end = range ? range.end : totalSize - 1;
      const contentLength = end - start + 1;
      const chunkSize = this.chunkSizeBytes;
      const signal = options?.signal;

      let position = start;
      let closed = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | null =
        null;

      const closeHandleOnce = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        await handle.close().catch(() => undefined);
      };

      const onAbort = () => {
        const err = createAbortError("Storage read stream aborted");
        void closeHandleOnce();
        try {
          streamController?.error(err);
        } catch {
          // stream already closed/errored
        }
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      transferHandleToStream = true;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
        async pull(controller) {
          if (closed) {
            return;
          }
          if (signal?.aborted) {
            await closeHandleOnce();
            controller.error(createAbortError("Storage read stream aborted"));
            return;
          }

          const remaining = end - position + 1;
          if (remaining <= 0) {
            await closeHandleOnce();
            controller.close();
            return;
          }

          const toRead = Math.min(chunkSize, remaining);
          const buf = Buffer.allocUnsafe(toRead);
          try {
            const { bytesRead } = await handle.read(buf, 0, toRead, position);
            if (closed || signal?.aborted) {
              await closeHandleOnce();
              if (signal?.aborted) {
                controller.error(
                  createAbortError("Storage read stream aborted"),
                );
              }
              return;
            }
            if (bytesRead <= 0) {
              await closeHandleOnce();
              controller.close();
              return;
            }
            position += bytesRead;
            controller.enqueue(
              new Uint8Array(buf.buffer, buf.byteOffset, bytesRead),
            );
            if (position > end) {
              await closeHandleOnce();
              controller.close();
            }
          } catch (err) {
            await closeHandleOnce();
            controller.error(err);
          }
        },
        async cancel() {
          await closeHandleOnce();
        },
      });

      const cancel = async () => {
        await closeHandleOnce();
        if (!stream.locked) {
          await stream.cancel().catch(() => undefined);
        } else {
          try {
            streamController?.error(
              createAbortError("Storage read stream cancelled"),
            );
          } catch {
            // stream already errored/closed
          }
        }
      };

      if (range) {
        return {
          status: 206,
          stream,
          contentLength,
          totalSize,
          contentType,
          etag,
          range,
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
    } finally {
      if (!transferHandleToStream) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  async delete(key: string): Promise<boolean> {
    const segments = validateStorageObjectKey(key);
    const resolved = await this.resolveContainedPath(segments, {
      createParentDirs: false,
      requireLeafExists: false,
    });
    if (!resolved) return false;

    // Verify `.perca-meta` containment BEFORE unlinking anything!
    await this.deleteSidecarMeta(resolved.rootReal, key);

    if (!resolved.exists) {
      return false;
    }

    // Re-verify parent containment right before unlink
    const parentStat = await fsp.lstat(resolved.parentReal);
    if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
      throw new StorageSecurityError(
        "PATH_TRAVERSAL",
        "Storage parent directory failed containment check before delete.",
      );
    }

    let deleted = false;
    try {
      await fsp.unlink(resolved.filePath);
      deleted = true;
    } catch (err) {
      if (!isErrno(err, "ENOENT")) throw err;
    }

    return deleted;
  }
}

export function createLocalStorageProvider(
  options: LocalStorageProviderOptions,
): LocalStorageProvider {
  return new LocalStorageProvider(options);
}
