import crypto from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AppDb,
  createAppDb,
  createLocalStorageProvider,
  createS3StorageConfigFromEnv,
  createS3StorageProvider,
  deleteManualCapture,
  PERCA_MIGRATIONS_DIR,
  parseSingleByteRange,
  readManualCaptureFile,
  type S3ClientLike,
  StorageConfigError,
  StorageRangeError,
  StorageSecurityError,
  saveManualCapture,
} from "../src/index.js";
import {
  createPgTestHarness,
  type PgTestHarness,
} from "../src/testing/pg-harness.js";
import {
  must,
  seedBenchmarkProject,
  seedWorkspaces,
  WS_ALPHA,
} from "./helpers/m2a-fixtures.js";

async function readStreamToBuffer(
  stream: ReadableStream<Uint8Array>,
): Promise<Buffer> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)),
  );
}

/**
 * Deterministic in-memory mock S3 client (`$0.00` spend) capturing exact AWS SDK
 * commands (`PutObjectCommand`, `HeadObjectCommand`, `GetObjectCommand`,
 * `DeleteObjectCommand`) and enforcing `abortSignal`.
 */
function createMockS3Client() {
  const store = new Map<
    string,
    { body: Buffer; contentType: string; etag: string }
  >();
  const commands: Array<{ name: string; input: Record<string, unknown> }> = [];
  let abortedCount = 0;

  const client: S3ClientLike = {
    async send(command: unknown, options?: { abortSignal?: AbortSignal }) {
      if (options?.abortSignal?.aborted) {
        abortedCount++;
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }

      if (command instanceof PutObjectCommand) {
        const input = command.input;
        commands.push({
          name: "PutObjectCommand",
          input: { ...input } as Record<string, unknown>,
        });
        const key = `${input.Bucket}/${input.Key}`;
        const buf = Buffer.from(input.Body as Uint8Array);
        const etag = `"${crypto.createHash("md5").update(buf).digest("hex")}"`;
        store.set(key, {
          body: buf,
          contentType: input.ContentType ?? "application/octet-stream",
          etag,
        });
        return { ETag: etag };
      }

      if (command instanceof HeadObjectCommand) {
        const input = command.input;
        commands.push({
          name: "HeadObjectCommand",
          input: { ...input } as Record<string, unknown>,
        });
        const obj = store.get(`${input.Bucket}/${input.Key}`);
        if (!obj) {
          const err = Object.assign(new Error("NotFound"), {
            name: "NotFound",
            $metadata: { httpStatusCode: 404 },
          });
          throw err;
        }
        return {
          ContentLength: obj.body.byteLength,
          ContentType: obj.contentType,
          ETag: obj.etag,
        };
      }

      if (command instanceof GetObjectCommand) {
        const input = command.input;
        commands.push({
          name: "GetObjectCommand",
          input: { ...input } as Record<string, unknown>,
        });
        const obj = store.get(`${input.Bucket}/${input.Key}`);
        if (!obj) {
          const err = Object.assign(new Error("NoSuchKey"), {
            name: "NoSuchKey",
            $metadata: { httpStatusCode: 404 },
          });
          throw err;
        }

        let slice = obj.body;
        let contentRange: string | undefined;
        if (input.Range) {
          const m = /^bytes=(\d+)-(\d+)$/.exec(input.Range);
          if (!m?.[1] || !m[2]) {
            const err = Object.assign(new Error("InvalidRange"), {
              name: "InvalidRange",
              $metadata: { httpStatusCode: 416 },
            });
            throw err;
          }
          const start = Number.parseInt(m[1], 10);
          const end = Number.parseInt(m[2], 10);
          if (start >= obj.body.byteLength || end < start) {
            const err = Object.assign(new Error("InvalidRange"), {
              name: "InvalidRange",
              $metadata: { httpStatusCode: 416 },
            });
            throw err;
          }
          const clampedEnd = Math.min(end, obj.body.byteLength - 1);
          slice = obj.body.subarray(start, clampedEnd + 1);
          contentRange = `bytes ${start}-${clampedEnd}/${obj.body.byteLength}`;
        }

        // Stream in 4-byte chunks so mid-stream cancellation is observable
        let offset = 0;
        const webStream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (options?.abortSignal?.aborted) {
              abortedCount++;
              controller.error(
                Object.assign(new Error("Aborted"), { name: "AbortError" }),
              );
              return;
            }
            if (offset >= slice.byteLength) {
              controller.close();
              return;
            }
            const next = slice.subarray(offset, offset + 4);
            offset += next.byteLength;
            controller.enqueue(new Uint8Array(next));
          },
        });

        return {
          Body: {
            transformToWebStream: () => webStream,
          },
          ContentLength: slice.byteLength,
          ContentType: obj.contentType,
          ContentRange: contentRange,
          ETag: obj.etag,
        };
      }

      if (command instanceof DeleteObjectCommand) {
        const input = command.input;
        commands.push({
          name: "DeleteObjectCommand",
          input: { ...input } as Record<string, unknown>,
        });
        store.delete(`${input.Bucket}/${input.Key}`);
        return {};
      }

      throw new Error(`Unsupported mock S3 command: ${String(command)}`);
    },
  };

  return {
    client,
    store,
    commands,
    getAbortedCount: () => abortedCount,
  };
}

describe("M2b — StorageProvider (Range Parser, LocalStorageProvider, S3StorageProvider & M2a Captures)", () => {
  let tmpRoot: string;
  let harness: PgTestHarness;
  let db: AppDb;

  beforeAll(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "perca-m2b-storage-"));
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
  });

  beforeEach(async () => {
    await harness.resetTables();
    await seedWorkspaces(db);
  });

  afterAll(async () => {
    await harness.teardown();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("parses valid single byte ranges and rejects multi-range / invalid / OOB with typed StorageRangeError (416)", () => {
    expect(parseSingleByteRange(null, 100)).toEqual({ ok: true, range: null });
    expect(parseSingleByteRange("", 100)).toEqual({ ok: true, range: null });
    expect(parseSingleByteRange("bytes=0-9", 100)).toEqual({
      ok: true,
      range: { start: 0, end: 9 },
    });
    expect(parseSingleByteRange("bytes=90-", 100)).toEqual({
      ok: true,
      range: { start: 90, end: 99 },
    });
    expect(parseSingleByteRange("bytes=-15", 100)).toEqual({
      ok: true,
      range: { start: 85, end: 99 },
    });
    // End beyond EOF clamps to totalSize - 1
    expect(parseSingleByteRange("bytes=95-500", 100)).toEqual({
      ok: true,
      range: { start: 95, end: 99 },
    });
    // Suffix larger than file clamps start to 0
    expect(parseSingleByteRange("bytes=-500", 100)).toEqual({
      ok: true,
      range: { start: 0, end: 99 },
    });

    const invalidCases: Array<[string, number]> = [
      ["bytes=0-5, 10-15", 100], // multi-range rejected
      ["items=0-5", 100],
      ["bytes=-", 100],
      ["bytes=-0", 100],
      ["bytes=10-5", 100], // inverted
      ["bytes=100-110", 100], // start === totalSize
      ["bytes=200-", 100], // start > totalSize
      ["bytes=abc-10", 100],
      ["bytes=0-0", 0], // empty file
    ];

    for (const [header, total] of invalidCases) {
      const outcome = parseSingleByteRange(header, total);
      expect(outcome.ok, `Expected "${header}" (size ${total}) to fail`).toBe(
        false,
      );
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(StorageRangeError);
        expect(outcome.error.httpStatus).toBe(416);
        expect(outcome.error.code).toBe("RANGE_NOT_SATISFIABLE");
        expect(outcome.error.contentRange).toBe(`bytes */${total}`);
      }
    }
  });

  it("LocalStorageProvider enforces path containment, rejects symlink escapes, writes atomically, and streams 200/206/416 with abort", async () => {
    const storageRoot = path.join(tmpRoot, "local-root");
    const outsideDir = path.join(tmpRoot, "outside-secret");
    await fsp.mkdir(storageRoot, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, "secret.txt");
    await fsp.writeFile(outsideFile, "TOP_SECRET_OUTSIDE");

    const storage = createLocalStorageProvider({
      rootDir: storageRoot,
      chunkSizeBytes: 1024,
    });

    // Traversal & malformed keys rejected before any I/O
    const unsafeKeys = [
      "../outside-secret/secret.txt",
      "a/../../outside-secret/secret.txt",
      "/etc/passwd",
      "a\\b\\c.txt",
      "a//b.txt",
      "a/./b.txt",
      "a/b\0.txt",
      ".perca-meta/hijack.json",
      ".perca-tmp-123",
    ];
    for (const badKey of unsafeKeys) {
      await expect(
        storage.put({
          key: badKey,
          body: Buffer.from("x"),
          contentType: "text/plain",
        }),
      ).rejects.toBeInstanceOf(StorageSecurityError);
      await expect(storage.get(badKey)).rejects.toBeInstanceOf(
        StorageSecurityError,
      );
      await expect(storage.head(badKey)).rejects.toBeInstanceOf(
        StorageSecurityError,
      );
      await expect(storage.delete(badKey)).rejects.toBeInstanceOf(
        StorageSecurityError,
      );
    }

    // Symlink escape checks (file symlink, directory symlink, root symlink)
    await fsp.symlink(outsideFile, path.join(storageRoot, "evil-file.txt"));
    await expect(storage.get("evil-file.txt")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );
    await expect(
      storage.put({
        key: "evil-file.txt",
        body: Buffer.from("overwrite"),
        contentType: "text/plain",
      }),
    ).rejects.toBeInstanceOf(StorageSecurityError);
    // Outside file remains completely untouched!
    expect(await fsp.readFile(outsideFile, "utf8")).toBe("TOP_SECRET_OUTSIDE");

    await fsp.symlink(outsideDir, path.join(storageRoot, "evil-dir"));
    await expect(storage.get("evil-dir/secret.txt")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );
    await expect(
      storage.put({
        key: "evil-dir/injected.txt",
        body: Buffer.from("bad"),
        contentType: "text/plain",
      }),
    ).rejects.toBeInstanceOf(StorageSecurityError);

    const symlinkRoot = path.join(tmpRoot, "symlink-root");
    await fsp.symlink(outsideDir, symlinkRoot);
    const evilRootStorage = createLocalStorageProvider({
      rootDir: symlinkRoot,
    });
    await expect(evilRootStorage.get("secret.txt")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );

    // Atomic write + exact metadata preservation
    const payload = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ");
    const putRes = await storage.put({
      key: "media/ws-alpha/ab/sample.bin",
      body: payload,
      contentType: "application/octet-stream",
    });
    expect(putRes.sizeBytes).toBe(payload.byteLength);
    expect(putRes.etag).toBeTruthy();

    // No leftover temp files in directory
    const dirEntries = await fsp.readdir(
      path.join(storageRoot, "media/ws-alpha/ab"),
    );
    expect(dirEntries).toEqual(["sample.bin"]);

    const headRes = await storage.head("media/ws-alpha/ab/sample.bin");
    expect(headRes).toEqual({
      sizeBytes: payload.byteLength,
      contentType: "application/octet-stream",
      etag: putRes.etag,
    });

    // Full 200 read
    const read200 = must(await storage.get("media/ws-alpha/ab/sample.bin"));
    expect(read200.status).toBe(200);
    if (read200.status === 200) {
      const buf = await readStreamToBuffer(read200.stream);
      expect(buf.equals(payload)).toBe(true);
    }

    // 206 partial read (start-end, open-ended, suffix)
    const read206 = must(
      await storage.get("media/ws-alpha/ab/sample.bin", "bytes=10-15"),
    );
    expect(read206.status).toBe(206);
    if (read206.status === 206) {
      expect(read206.range).toEqual({ start: 10, end: 15 });
      expect(read206.contentLength).toBe(6);
      expect(read206.totalSize).toBe(payload.byteLength);
      const buf = await readStreamToBuffer(read206.stream);
      expect(buf.toString("utf8")).toBe("ABCDEF");
    }

    const readSuffix = must(
      await storage.get("media/ws-alpha/ab/sample.bin", "bytes=-4"),
    );
    expect(readSuffix.status).toBe(206);
    if (readSuffix.status === 206) {
      const buf = await readStreamToBuffer(readSuffix.stream);
      expect(buf.toString("utf8")).toBe("WXYZ");
    }

    // Typed 416 range error
    const read416 = must(
      await storage.get("media/ws-alpha/ab/sample.bin", "bytes=0-2, 4-6"),
    );
    expect(read416.status).toBe(416);
    if (read416.status === 416) {
      expect(read416.contentRange).toBe(`bytes */${payload.byteLength}`);
      expect(read416.error).toBeInstanceOf(StorageRangeError);
    }

    // AbortSignal cancels multi-chunk streaming read cleanly
    const bigPayload = Buffer.alloc(16 * 1024, 0x7a);
    await storage.put({
      key: "media/ws-alpha/cd/big.bin",
      body: bigPayload,
      contentType: "application/octet-stream",
    });
    const ac = new AbortController();
    const bigRead = must(
      await storage.get("media/ws-alpha/cd/big.bin", null, {
        signal: ac.signal,
      }),
    );
    expect(bigRead.status).toBe(200);
    if (bigRead.status === 200) {
      const reader = bigRead.stream.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      ac.abort();
      await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
      reader.releaseLock();
    }

    // Idempotent delete
    expect(await storage.delete("media/ws-alpha/ab/sample.bin")).toBe(true);
    expect(await storage.delete("media/ws-alpha/ab/sample.bin")).toBe(false);
    expect(await storage.head("media/ws-alpha/ab/sample.bin")).toBeNull();

    // P1.6: result.cancel() while a reader holds a lock resolves cleanly without TypeError
    const lockedRead = must(await storage.get("media/ws-alpha/cd/big.bin"));
    expect(lockedRead.status).toBe(200);
    if (lockedRead.status === 200) {
      const reader = lockedRead.stream.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      await expect(lockedRead.cancel()).resolves.toBeUndefined();
      await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
      reader.releaseLock();
    }
  });

  it("P0.5 & P1.7: rejects symlinked .perca-meta dir/files on read/write/delete, handles mid-write aborts & concurrent EEXIST mkdirs", async () => {
    const outsideDir = path.join(tmpRoot, "meta-outside");
    await fsp.mkdir(outsideDir, { recursive: true });
    const outsideMetaFile = path.join(outsideDir, "fake-meta.json");
    await fsp.writeFile(
      outsideMetaFile,
      JSON.stringify({ contentType: "text/plain", etag: '"x"', sizeBytes: 1 }),
    );

    // 1. Symlinked `.perca-meta` directory rejected on put, head, get, delete
    const metaSymRoot = path.join(tmpRoot, "meta-sym-root");
    await fsp.mkdir(metaSymRoot, { recursive: true });
    await fsp.symlink(outsideDir, path.join(metaSymRoot, ".perca-meta"));
    await fsp.writeFile(path.join(metaSymRoot, "obj.bin"), Buffer.from("abc"));

    const metaSymStorage = createLocalStorageProvider({ rootDir: metaSymRoot });
    await expect(
      metaSymStorage.put({
        key: "new.bin",
        body: Buffer.from("hello"),
        contentType: "application/octet-stream",
      }),
    ).rejects.toBeInstanceOf(StorageSecurityError);
    // Data file was NOT published because pre-flight meta check failed!
    await expect(
      fsp.stat(path.join(metaSymRoot, "new.bin")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(metaSymStorage.head("obj.bin")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );
    await expect(metaSymStorage.get("obj.bin")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );
    await expect(metaSymStorage.delete("obj.bin")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );

    // 2. Symlinked individual sidecar `.json` file inside `.perca-meta` rejected on read/write/delete
    const sidecarSymRoot = path.join(tmpRoot, "sidecar-sym-root");
    const sidecarStorage = createLocalStorageProvider({
      rootDir: sidecarSymRoot,
    });
    await sidecarStorage.put({
      key: "a/file.txt",
      body: Buffer.from("hello"),
      contentType: "text/plain",
    });
    const hash = crypto
      .createHash("sha256")
      .update("a/file.txt", "utf8")
      .digest("hex");
    const sidecarPath = path.join(
      sidecarSymRoot,
      ".perca-meta",
      `${hash}.json`,
    );
    await fsp.unlink(sidecarPath);
    await fsp.symlink(outsideMetaFile, sidecarPath);

    await expect(sidecarStorage.head("a/file.txt")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );
    await expect(sidecarStorage.get("a/file.txt")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );
    await expect(
      sidecarStorage.put({
        key: "a/file.txt",
        body: Buffer.from("updated"),
        contentType: "text/plain",
      }),
    ).rejects.toBeInstanceOf(StorageSecurityError);
    await expect(sidecarStorage.delete("a/file.txt")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );
    // Outside metadata file untouched
    expect(await fsp.readFile(outsideMetaFile, "utf8")).toContain("text/plain");

    // 3. P1.7: Pre-aborted put & concurrent directory creation (EEXIST) work cleanly
    const concurrentRoot = path.join(tmpRoot, "concurrent-mkdir-root");
    const concStorage = createLocalStorageProvider({ rootDir: concurrentRoot });
    const ac = new AbortController();
    ac.abort();
    await expect(
      concStorage.put({
        key: "aborted/dir/file.bin",
        body: Buffer.alloc(128 * 1024, 1),
        contentType: "application/octet-stream",
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(await concStorage.head("aborted/dir/file.bin")).toBeNull();

    // Parallel puts creating the exact same nested parent directory handle EEXIST cleanly
    await Promise.all(
      Array.from({ length: 8 }, (_, idx) =>
        concStorage.put({
          key: `shared/nested/dir/file-${idx}.txt`,
          body: Buffer.from(`payload-${idx}`),
          contentType: "text/plain",
        }),
      ),
    );
    for (let idx = 0; idx < 8; idx++) {
      const h = await concStorage.head(`shared/nested/dir/file-${idx}.txt`);
      expect(h?.sizeBytes).toBe(`payload-${idx}`.length);
    }
  });

  it("S3StorageProvider supports Infomaniak Ceph S3 & Cloudflare R2 env config, 200/206/416, abort, and idempotent delete", async () => {
    // Missing required S3_ENDPOINT or S3_BUCKET fails closed (never hardcodes legacy endpoint!)
    expect(() =>
      createS3StorageConfigFromEnv({ S3_BUCKET: "perca-media" }),
    ).toThrow(StorageConfigError);
    expect(() =>
      createS3StorageConfigFromEnv({
        S3_ENDPOINT: "https://s3.swiss-ceph.infomaniak.example",
      }),
    ).toThrow(StorageConfigError);

    // Infomaniak native Ceph S3 (path-style = true)
    const cephCfg = createS3StorageConfigFromEnv({
      S3_BUCKET: "perca-ch-prod",
      S3_ENDPOINT: "https://rgw.ceph.infomaniak.example",
      S3_REGION: "ch-gva-2",
      S3_FORCE_PATH_STYLE: "true",
      S3_ACCESS_KEY_ID: "ak-ceph",
      S3_SECRET_ACCESS_KEY: "sk-ceph",
    });
    expect(cephCfg.endpoint).toBe("https://rgw.ceph.infomaniak.example");
    expect(cephCfg.forcePathStyle).toBe(true);
    expect(cephCfg.region).toBe("ch-gva-2");

    // Cloudflare R2 (virtual-hosted / region=auto)
    const r2Cfg = createS3StorageConfigFromEnv({
      S3_BUCKET: "perca-r2-media",
      S3_ENDPOINT: "https://acct123.r2.cloudflarestorage.com",
      S3_FORCE_PATH_STYLE: "false",
      S3_KEY_PREFIX: "v2-prod",
    });
    expect(r2Cfg.endpoint).toBe("https://acct123.r2.cloudflarestorage.com");
    expect(r2Cfg.forcePathStyle).toBe(false);
    expect(r2Cfg.region).toBe("auto");

    const mockS3 = createMockS3Client();
    const s3 = createS3StorageProvider({
      ...r2Cfg,
      client: mockS3.client,
    });

    // Sanitized config never leaks secret credentials
    expect(JSON.stringify(s3.config)).not.toContain("sk-");

    // Rejects traversal keys identically to LocalStorageProvider
    await expect(s3.get("../escape")).rejects.toBeInstanceOf(
      StorageSecurityError,
    );

    const payload = Buffer.from("PERCA_S3_OBJECT_PAYLOAD_0123456789");
    const put = await s3.put({
      key: "media/ws-alpha/01/video.mp4",
      body: payload,
      contentType: "video/mp4",
    });
    expect(put.sizeBytes).toBe(payload.byteLength);
    expect(put.etag).toBeTruthy();

    const head = await s3.head("media/ws-alpha/01/video.mp4");
    expect(head?.sizeBytes).toBe(payload.byteLength);
    expect(head?.contentType).toBe("video/mp4");

    // 200 full read
    const full = must(await s3.get("media/ws-alpha/01/video.mp4"));
    expect(full.status).toBe(200);
    if (full.status === 200) {
      const buf = await readStreamToBuffer(full.stream);
      expect(buf.equals(payload)).toBe(true);
    }

    // 206 range read verifies exact Range header sent to S3
    const partial = must(
      await s3.get("media/ws-alpha/01/video.mp4", "bytes=6-14"),
    );
    expect(partial.status).toBe(206);
    if (partial.status === 206) {
      expect(partial.range).toEqual({ start: 6, end: 14 });
      expect(partial.totalSize).toBe(payload.byteLength);
      const buf = await readStreamToBuffer(partial.stream);
      expect(buf.toString("utf8")).toBe("S3_OBJECT");
    }
    const lastGetCmd = [...mockS3.commands]
      .reverse()
      .find((c) => c.name === "GetObjectCommand");
    expect(lastGetCmd?.input.Range).toBe("bytes=6-14");
    expect(lastGetCmd?.input.Key).toBe("v2-prod/media/ws-alpha/01/video.mp4");

    // Typed 416 rejected cleanly without firing GetObject
    const getCountBefore416 = mockS3.commands.filter(
      (c) => c.name === "GetObjectCommand",
    ).length;
    const range416 = must(
      await s3.get("media/ws-alpha/01/video.mp4", "bytes=999-1000"),
    );
    expect(range416.status).toBe(416);
    if (range416.status === 416) {
      expect(range416.error).toBeInstanceOf(StorageRangeError);
      expect(range416.contentRange).toBe(`bytes */${payload.byteLength}`);
    }
    const getCountAfter416 = mockS3.commands.filter(
      (c) => c.name === "GetObjectCommand",
    ).length;
    expect(getCountAfter416).toBe(getCountBefore416);

    // AbortSignal aborts S3 stream cleanly
    const ac = new AbortController();
    const abortable = must(
      await s3.get("media/ws-alpha/01/video.mp4", null, { signal: ac.signal }),
    );
    expect(abortable.status).toBe(200);
    if (abortable.status === 200) {
      const reader = abortable.stream.getReader();
      await reader.read();
      ac.abort();
      await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
      reader.releaseLock();
    }

    // P1.6: result.cancel() while reader holds a lock resolves cleanly (never cancels locked rawStream!)
    const lockedS3 = must(await s3.get("media/ws-alpha/01/video.mp4"));
    expect(lockedS3.status).toBe(200);
    if (lockedS3.status === 200) {
      const reader = lockedS3.stream.getReader();
      const firstChunk = await reader.read();
      expect(firstChunk.done).toBe(false);
      await expect(lockedS3.cancel()).resolves.toBeUndefined();
      await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
      reader.releaseLock();
    }

    // P1.6: AbortSignal is forwarded into HeadObjectCommand (both direct head() and ranged get())
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      s3.head("media/ws-alpha/01/video.mp4", { signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(
      s3.get("media/ws-alpha/01/video.mp4", "bytes=0-3", {
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    // Missing object returns null
    expect(await s3.get("media/ws-alpha/01/missing.mp4")).toBeNull();

    // Idempotent delete
    expect(await s3.delete("media/ws-alpha/01/video.mp4")).toBe(true);
    expect(await s3.delete("media/ws-alpha/01/video.mp4")).toBe(false);
  });

  it("integrates LocalStorageProvider end-to-end with M2a captures-service (200/206/416 & delete)", async () => {
    const captureStorageRoot = path.join(tmpRoot, "captures-root");
    const storage = createLocalStorageProvider({ rootDir: captureStorageRoot });
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);

    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    const saved = must(
      await saveManualCapture(
        db,
        WS_ALPHA,
        {
          projectId: project.id,
          brandId: brandA.id,
          section: "product_ux",
          slotKey: "app_home",
          title: "App Home Screenshot",
          fileName: "home.png",
          mimeType: "image/png",
          buffer: pngBytes,
        },
        storage,
      ),
    );

    const read206 = must(
      await readManualCaptureFile(db, WS_ALPHA, saved.id, storage, {
        preferInline: true,
        rangeHeader: "bytes=0-7",
      }),
    );
    expect(read206.storageResult.status).toBe(206);
    if (read206.storageResult.status === 206) {
      const slice = await readStreamToBuffer(read206.storageResult.stream);
      expect(slice.equals(pngBytes.subarray(0, 8))).toBe(true);
    }

    const read416 = must(
      await readManualCaptureFile(db, WS_ALPHA, saved.id, storage, {
        rangeHeader: "bytes=100-200",
      }),
    );
    expect(read416.storageResult.status).toBe(416);

    const deleted = await deleteManualCapture(db, WS_ALPHA, saved.id, storage);
    expect(deleted).toBe(true);
    expect(await storage.head(saved.storedRelPath)).toBeNull();
  });
});
