import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AppDb,
  buildScaleTo720pArgs,
  cachedMediaAssets,
  cacheRemoteMediaAsset,
  collectorCache,
  computeMediaCacheStats,
  createAppDb,
  createBrandCampaign,
  createFfmpegRunner,
  createLocalStorageProvider,
  createMediaCachePort,
  FfmpegRunnerError,
  getWorkspaceMediaSettings,
  listBrandCampaigns,
  MediaCacheError,
  PERCA_MIGRATIONS_DIR,
  readCachedMediaAsset,
  reconcileWorkspaceMediaQuota,
  releaseCachedMediaAsset,
  retainCachedMediaAsset,
  type SafeFetchPort,
  updateWorkspaceMediaSettings,
  withTempMediaDir,
  workspaceMediaSettings,
} from "../src/index.js";
import {
  createPgTestHarness,
  type PgTestHarness,
} from "../src/testing/pg-harness.js";
import {
  makeBinaryFetchResponse,
  must,
  seedBenchmarkProject,
  seedWorkspaces,
  WS_ALPHA,
  WS_BETA,
  waitForPgLockWait,
} from "./helpers/m2a-fixtures.js";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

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

describe("M2b — Async Cancellable ffmpeg & Postgres MediaCachePort", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let tmpRoot: string;

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "perca-m2b-media-"));
  });

  beforeEach(async () => {
    await harness.resetTables();
    await seedWorkspaces(db);
  });

  afterAll(async () => {
    await harness.teardown();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("enforces ffmpeg runner concurrency cap of 1, AbortSignal/timeout SIGTERM->SIGKILL termination, and zero leaked temp dirs", async () => {
    const runner = createFfmpegRunner({
      maxConcurrent: 1,
      killGraceMs: 120,
    });
    expect(runner.maxConcurrent).toBe(1);

    // 1. Concurrency cap = 1 verified across 3 parallel child processes
    const lockFile = path.join(tmpRoot, "concurrency-log.txt");
    await fsp.writeFile(lockFile, "");

    const workerScript = `
      const fs = require("node:fs");
      const file = process.argv[1];
      const id = process.argv[2];
      fs.appendFileSync(file, "START:" + id + "\\n");
      setTimeout(() => {
        fs.appendFileSync(file, "END:" + id + "\\n");
        process.exit(0);
      }, 60);
    `;

    const runs = [1, 2, 3].map((id) =>
      runner.runProcess(process.execPath, [
        "-e",
        workerScript,
        lockFile,
        String(id),
      ]),
    );
    const results = await Promise.all(runs);
    expect(results.every((r) => r.exitCode === 0)).toBe(true);

    const events = (await fsp.readFile(lockFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean);
    let active = 0;
    let maxObserved = 0;
    for (const line of events) {
      if (line.startsWith("START:")) active++;
      if (line.startsWith("END:")) active--;
      if (active > maxObserved) maxObserved = active;
    }
    expect(maxObserved).toBe(1);
    expect(runner.activeCount).toBe(0);
    expect(runner.pendingCount).toBe(0);

    // 2. AbortSignal kills child process (even one trapping SIGTERM -> escalates to SIGKILL!)
    const pidFile = path.join(tmpRoot, "stubborn.pid");
    const stubbornScript = `
      const fs = require("node:fs");
      process.on("SIGTERM", () => { /* ignore SIGTERM to prove SIGKILL escalation */ });
      fs.writeFileSync(process.argv[1], String(process.pid));
      setInterval(() => {}, 1000);
    `;
    const ac = new AbortController();
    let capturedTempDir = "";

    const abortedPromise = withTempMediaDir("perca-abort-tmp-", async (dir) => {
      capturedTempDir = dir;
      await fsp.writeFile(path.join(dir, "in.mp4"), Buffer.from("fake-video"));
      return runner.runProcess(
        process.execPath,
        ["-e", stubbornScript, pidFile],
        { signal: ac.signal, timeoutMs: 10_000, killGraceMs: 120 },
      );
    });

    // Wait until child writes its PID
    for (let i = 0; i < 100; i++) {
      try {
        const txt = await fsp.readFile(pidFile, "utf8");
        if (txt.trim()) break;
      } catch {
        // wait
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    const stubbornPid = Number.parseInt(
      (await fsp.readFile(pidFile, "utf8")).trim(),
      10,
    );
    expect(Number.isInteger(stubbornPid)).toBe(true);
    expect(isPidAlive(stubbornPid)).toBe(true);

    ac.abort();
    await expect(abortedPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof FfmpegRunnerError && err.code === "ABORTED",
    );
    expect(isPidAlive(stubbornPid)).toBe(false);
    // Temp dir cleaned up in finally!
    await expect(fsp.stat(capturedTempDir)).rejects.toMatchObject({
      code: "ENOENT",
    });

    // 3. Hard timeout kills child process cleanly
    const timeoutPidFile = path.join(tmpRoot, "timeout.pid");
    const slowScript = `
      const fs = require("node:fs");
      fs.writeFileSync(process.argv[1], String(process.pid));
      setInterval(() => {}, 1000);
    `;
    await expect(
      runner.runProcess(process.execPath, ["-e", slowScript, timeoutPidFile], {
        timeoutMs: 100,
        killGraceMs: 100,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof FfmpegRunnerError && err.code === "TIMEOUT",
    );
    const timeoutPid = Number.parseInt(
      (await fsp.readFile(timeoutPidFile, "utf8")).trim(),
      10,
    );
    expect(isPidAlive(timeoutPid)).toBe(false);

    // 4. Queued waiter abort exits queue without leaking semaphore slot
    const holdAc = new AbortController();
    const holdPromise = runner.runProcess(
      process.execPath,
      ["-e", "setTimeout(() => process.exit(0), 250)"],
      { signal: holdAc.signal, timeoutMs: 5000 },
    );
    const waiterAc = new AbortController();
    const queuedPromise = runner.runProcess(
      process.execPath,
      ["-e", "process.exit(0)"],
      { signal: waiterAc.signal, timeoutMs: 5000 },
    );
    waiterAc.abort();
    await expect(queuedPromise).rejects.toMatchObject({ code: "ABORTED" });
    await holdPromise;
    expect(runner.activeCount).toBe(0);
    expect(runner.pendingCount).toBe(0);
  });

  it("enforces transactional quota under two concurrent Postgres connections (external upload outside DB tx) and cleans up orphans on commit failure", async () => {
    const storageRoot = path.join(tmpRoot, "quota-storage");
    const storage = createLocalStorageProvider({ rootDir: storageRoot });

    // Open two independent Postgres pools against the same isolated test schema
    const poolA = harness.createPool({
      max: 2,
      application_name: "m2b_media_conn_a",
    });
    const poolB = harness.createPool({
      max: 2,
      application_name: "m2b_media_conn_b",
    });
    const dbA = createAppDb(poolA);
    const dbB = createAppDb(poolB);

    const imgA = Buffer.alloc(700, 0x11);
    const imgB = Buffer.alloc(700, 0x22);
    const mockFetch: SafeFetchPort = async (url) => {
      if (url.includes("asset-a")) {
        return makeBinaryFetchResponse(imgA, { contentType: "image/png" });
      }
      return makeBinaryFetchResponse(imgB, { contentType: "image/png" });
    };

    // Coordinate Conn A to pause AFTER reserving 700 bytes in TX #1 and BEFORE uploading blob
    let signalAReserved!: () => void;
    const aReservedReady = new Promise<void>((resolve) => {
      signalAReserved = resolve;
    });
    let releaseAUpload!: () => void;
    const allowAUpload = new Promise<void>((resolve) => {
      releaseAUpload = resolve;
    });

    const promiseA = cacheRemoteMediaAsset(
      dbA,
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/asset-a.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        storage,
        safeFetch: mockFetch,
        maxCacheBytesOverride: 1000, // 700 fits, 700 + 700 = 1400 exceeds!
        hooks: {
          afterReserveBeforeUpload: async () => {
            signalAReserved();
            await allowAUpload;
          },
        },
      },
    );

    // Wait until Conn A has committed TX #1 reservation (`reserved_bytes === 700`)
    await aReservedReady;

    const midSettings = await getWorkspaceMediaSettings(dbB, WS_ALPHA);
    expect(midSettings.reservedBytes).toBe(700);

    // Now Conn B attempts to cache a 700-byte asset concurrently — MUST be rejected by quota!
    await expect(
      cacheRemoteMediaAsset(
        dbB,
        WS_ALPHA,
        {
          sourceUrl: "https://cdn.example.test/asset-b.png",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          storage,
          safeFetch: mockFetch,
          maxCacheBytesOverride: 1000,
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaCacheError && err.code === "CACHE_CAP_EXCEEDED",
    );

    // Let Conn A finish upload & TX #2 commit
    releaseAUpload();
    const resA = await promiseA;
    expect(resA.asset.status).toBe("cached");
    expect(resA.asset.sizeBytes).toBe(700);

    // Reservation released to 0; total committed bytes strictly <= 1000
    const afterSettings = await getWorkspaceMediaSettings(db, WS_ALPHA);
    expect(afterSettings.reservedBytes).toBe(0);
    const stats = await computeMediaCacheStats(db, WS_ALPHA);
    expect(stats.totalBytes).toBe(700);
    expect(stats.cachedAssets).toBe(1);
    expect(stats.skippedAssets).toBe(1);

    // Compensation cleanup: if DB TX #2 fails AFTER blob upload, blob is deleted & reservation returns to 0!
    const imgC = Buffer.alloc(200, 0x33);
    let capturedKey = "";
    const wrappedStorage = {
      ...storage,
      async put(input: Parameters<typeof storage.put>[0]) {
        capturedKey = input.key;
        return storage.put(input);
      },
      get: storage.get.bind(storage),
      head: storage.head.bind(storage),
      delete: storage.delete.bind(storage),
    };

    await expect(
      cacheRemoteMediaAsset(
        dbA,
        WS_ALPHA,
        {
          sourceUrl: "https://cdn.example.test/asset-c.png",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          storage: wrappedStorage,
          safeFetch: async () =>
            makeBinaryFetchResponse(imgC, { contentType: "image/png" }),
          maxCacheBytesOverride: 2000,
          hooks: {
            beforeCommitTx: () => {
              throw new Error("SIMULATED_DB_COMMIT_FAILURE");
            },
          },
        },
      ),
    ).rejects.toThrow("SIMULATED_DB_COMMIT_FAILURE");

    expect(capturedKey).toBeTruthy();
    expect(await storage.head(capturedKey)).toBeNull();
    const [settingsRow] = await db
      .select()
      .from(workspaceMediaSettings)
      .where(eq(workspaceMediaSettings.workspaceId, WS_ALPHA));
    expect(settingsRow?.reservedBytes).toBe(0);
  });

  it("handles SHA-256 deduplication, concurrent refcount decrements, safe post-commit orphan cleanup, and 206/416 reads", async () => {
    const storageRoot = path.join(tmpRoot, "refcount-storage");
    const storage = createLocalStorageProvider({ rootDir: storageRoot });
    const sharedBytes = Buffer.from("SHARED_CREATIVE_BINARY_BYTES_0123456789");

    const mockFetch: SafeFetchPort = async () =>
      makeBinaryFetchResponse(sharedBytes, { contentType: "image/jpeg" });

    // Cache first URL
    const first = await cacheRemoteMediaAsset(
      db,
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/ad-1.jpg",
        mediaKind: "image",
      },
      { storage, safeFetch: mockFetch },
    );
    expect(first.deduplicated).toBe(false);
    expect(first.asset.refCount).toBe(1);

    // Cache second distinct URL with identical content -> SHA-256 deduplicated alias!
    const second = await cacheRemoteMediaAsset(
      db,
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/ad-2-alias.jpg",
        mediaKind: "image",
      },
      { storage, safeFetch: mockFetch },
    );
    expect(second.deduplicated).toBe(true);
    expect(second.reusedByUrl).toBe(false);
    expect(second.asset.id).not.toBe(first.asset.id);
    expect(second.asset.localRelPath).toBe(first.asset.localRelPath);

    // Unique physical file size counted once
    const stats = await computeMediaCacheStats(db, WS_ALPHA);
    expect(stats.cachedAssets).toBe(2);
    expect(stats.uniqueFiles).toBe(1);
    expect(stats.totalBytes).toBe(sharedBytes.byteLength);

    // Authenticated read with 206 Range + workspace isolation
    const betaRead = await readCachedMediaAsset(
      db,
      WS_BETA,
      first.asset.id,
      storage,
    );
    expect(betaRead).toBeNull();

    const alphaRead206 = must(
      await readCachedMediaAsset(db, WS_ALPHA, first.asset.id, storage, {
        rangeHeader: "bytes=0-5",
      }),
    );
    expect(alphaRead206.storageResult.status).toBe(206);
    if (alphaRead206.storageResult.status === 206) {
      const buf = await readStreamToBuffer(alphaRead206.storageResult.stream);
      expect(buf.toString("utf8")).toBe("SHARED");
    }

    // Retain first asset to refCount = 2, then release concurrently from two Postgres pools
    const retained = must(
      await retainCachedMediaAsset(db, WS_ALPHA, first.asset.id),
    );
    expect(retained.refCount).toBe(2);

    const pool1 = harness.createPool({ max: 2, application_name: "m2b_rel_1" });
    const pool2 = harness.createPool({ max: 2, application_name: "m2b_rel_2" });
    const [rel1, rel2] = await Promise.all([
      releaseCachedMediaAsset(
        createAppDb(pool1),
        WS_ALPHA,
        first.asset.id,
        storage,
      ),
      releaseCachedMediaAsset(
        createAppDb(pool2),
        WS_ALPHA,
        first.asset.id,
        storage,
      ),
    ]);

    // Exactly one call decremented 2->1 and the other deleted row (1->0),
    // but physical blob MUST remain because alias `second` still references it!
    const deletedRowCount = [rel1, rel2].filter((r) => r.deletedRow).length;
    expect(deletedRowCount).toBe(1);
    expect(rel1.deletedBlob).toBe(false);
    expect(rel2.deletedBlob).toBe(false);
    expect(await storage.head(first.asset.localRelPath)).not.toBeNull();

    // Releasing the last remaining alias deletes the physical blob post-commit!
    const relAlias = await releaseCachedMediaAsset(
      db,
      WS_ALPHA,
      second.asset.id,
      storage,
    );
    expect(relAlias.deletedRow).toBe(true);
    expect(relAlias.deletedBlob).toBe(true);
    expect(await storage.head(first.asset.localRelPath)).toBeNull();

    const remainingRows = await db
      .select()
      .from(cachedMediaAssets)
      .where(eq(cachedMediaAssets.workspaceId, WS_ALPHA));
    expect(remainingRows).toHaveLength(0);
  });

  it("wires cleanly into M2a campaigns-service via createMediaCachePort (with 720p video policy & hydration)", async () => {
    const storageRoot = path.join(tmpRoot, "campaigns-media-root");
    const storage = createLocalStorageProvider({ rootDir: storageRoot });
    const { project, brandA } = await seedBenchmarkProject(db, WS_ALPHA);

    // Enable Meta video policy (default true), verify updateWorkspaceMediaSettings works
    const settingsRes = await updateWorkspaceMediaSettings(db, WS_ALPHA, {
      maxCacheMb: 512,
      channelVideoPolicies: { meta: true, google_youtube: false },
    });
    expect(settingsRes.settings.maxCacheMb).toBe(512);
    expect(settingsRes.settings.channelVideoPolicies.meta).toBe(true);
    expect(settingsRes.settings.channelVideoPolicies.google_youtube).toBe(
      false,
    );

    const imgBytes = Buffer.from("FAKE_PNG_BYTES_CAMPAIGN_CARD");
    const thumbBytes = Buffer.from("FAKE_THUMB_JPEG_BYTES");
    const videoBytes = Buffer.from("FAKE_MP4_1080P_INPUT_BYTES");
    const scaledBytes = Buffer.from("FAKE_MP4_720P_SCALED");

    let scaleCalled = 0;
    const mockFetch: SafeFetchPort = async (url) => {
      if (url.endsWith(".mp4")) {
        return makeBinaryFetchResponse(videoBytes, {
          contentType: "video/mp4",
        });
      }
      if (url.includes("thumb")) {
        return makeBinaryFetchResponse(thumbBytes, {
          contentType: "image/jpeg",
        });
      }
      return makeBinaryFetchResponse(imgBytes, { contentType: "image/png" });
    };

    const mediaCachePort = createMediaCachePort(db, {
      storage,
      safeFetch: mockFetch,
      probeVideo: async () => ({
        width: 1920,
        height: 1080,
        durationSec: 12.5,
      }),
      scaleVideoTo720p: async (_inPath, outPath) => {
        scaleCalled++;
        await fsp.writeFile(outPath, scaledBytes);
        return true;
      },
    });

    const created = must(
      await createBrandCampaign(
        db,
        WS_ALPHA,
        project.id,
        brandA.id,
        {
          name: "BoursoBank Metal Q4 Video",
          channel: "meta",
          format: "video",
          ads: [
            {
              adArchiveId: "meta-ad-001",
              headline: "BoursoBank Metal",
              body: "Zero FX fees worldwide",
              ctaText: "Ouvrir un compte",
              platforms: ["facebook", "instagram"],
              startDate: "2026-10-01",
              snapshotUrl:
                "https://www.facebook.com/ads/library/?id=meta-ad-001",
              imageUrls: ["https://cdn.example.test/metal-card.png"],
              videoPreviewUrl: "https://cdn.example.test/metal-thumb.jpg",
              videoHdUrl: "https://cdn.example.test/metal-1080p.mp4",
              videoHeight: 1080,
            },
          ],
        },
        { autoCacheMedia: true, mediaCache: mediaCachePort },
      ),
    );

    expect(scaleCalled).toBe(1);
    const ad = must(created.ads[0], "created.ads[0]");
    expect(ad.cachedImageAssetIds).toHaveLength(1);
    expect(ad.cachedImageUrls?.[0]).toMatch(/^\/api\/media\//);
    expect(ad.cachedThumbnailAssetId).toBeTruthy();
    expect(ad.cachedVideoAssetId).toBeTruthy();
    expect(ad.cachedVideoUrl).toMatch(/^\/api\/media\//);

    // Re-reading campaigns via M2a listBrandCampaigns hydrates cached URLs via lookupCachedMediaByUrls
    const listed = must(
      await listBrandCampaigns(db, WS_ALPHA, project.id, brandA.id, {
        mediaCache: mediaCachePort,
      }),
    );
    const fetched = must(listed.find((c) => c.id === created.id));
    expect(fetched.ads[0]?.cachedVideoAssetId).toBe(ad.cachedVideoAssetId);

    // Verify stored video blob on disk is the 720p scaled buffer
    const videoRead = must(
      await readCachedMediaAsset(
        db,
        WS_ALPHA,
        must(ad.cachedVideoAssetId),
        storage,
      ),
    );
    expect(videoRead.asset.height).toBe(720);
    expect(videoRead.asset.resolutionCap).toBe("720p");
    expect(videoRead.storageResult.status).toBe(200);
    if (videoRead.storageResult.status === 200) {
      const storedBuf = await readStreamToBuffer(
        videoRead.storageResult.stream,
      );
      expect(storedBuf.equals(scaledBytes)).toBe(true);
    }
  });

  it("P0.1: immutable generation keys prevent delayed orphan deletes and failed-upload compensation from deleting active blobs", async () => {
    const storageRoot = path.join(tmpRoot, "generation-race-root");
    const storage = createLocalStorageProvider({ rootDir: storageRoot });
    const sharedBytes = Buffer.from("IDENTICAL_CONTENT_GENERATION_TEST_BYTES");
    const mockFetch: SafeFetchPort = async () =>
      makeBinaryFetchResponse(sharedBytes, { contentType: "image/png" });

    // (a) Delayed post-commit orphan delete racing a concurrent re-upload of identical SHA-256
    const first = await cacheRemoteMediaAsset(
      db,
      WS_ALPHA,
      { sourceUrl: "https://cdn.example.test/gen-1.png", mediaKind: "image" },
      { storage, safeFetch: mockFetch },
    );

    let signalReadyToUpload!: () => void;
    const readyToUpload = new Promise<void>((resolve) => {
      signalReadyToUpload = resolve;
    });
    let releaseDelayedDelete!: () => void;
    const allowDelayedDelete = new Promise<void>((resolve) => {
      releaseDelayedDelete = resolve;
    });

    const delayedReleasePromise = releaseCachedMediaAsset(
      db,
      WS_ALPHA,
      first.asset.id,
      storage,
      {
        beforeOrphanDelete: async () => {
          signalReadyToUpload();
          await allowDelayedDelete;
        },
      },
    );

    // Wait until DB row 1 is deleted and committed, BEFORE storage.delete(gen1) executes!
    await readyToUpload;

    // Concurrent re-upload of identical bytes gets a BRAND-NEW immutable generation key!
    const second = await cacheRemoteMediaAsset(
      db,
      WS_ALPHA,
      { sourceUrl: "https://cdn.example.test/gen-2.png", mediaKind: "image" },
      { storage, safeFetch: mockFetch },
    );
    expect(second.asset.localRelPath).not.toBe(first.asset.localRelPath);

    // Now allow delayed orphan delete of gen1 to execute
    releaseDelayedDelete();
    const relRes = await delayedReleasePromise;
    expect(relRes.deletedBlob).toBe(true);
    expect(relRes.orphanKey).toBe(first.asset.localRelPath);

    // Old gen1 is deleted, while active gen2 blob is 100% intact and readable!
    expect(await storage.head(first.asset.localRelPath)).toBeNull();
    const activeRead = must(
      await readCachedMediaAsset(db, WS_ALPHA, second.asset.id, storage),
    );
    expect(activeRead.storageResult.status).toBe(200);
    if (activeRead.storageResult.status === 200) {
      const buf = await readStreamToBuffer(activeRead.storageResult.stream);
      expect(buf.equals(sharedBytes)).toBe(true);
    }

    // (b) Simultaneous uploads of identical SHA-256 where Upload B fails commit:
    // compensation deletes ONLY Upload B's generation key, leaving surviving Upload A intact!
    const freshBytes = Buffer.from("SIMULTANEOUS_UPLOAD_RACE_BYTES_9999");
    const mockFetch2: SafeFetchPort = async () =>
      makeBinaryFetchResponse(freshBytes, { contentType: "image/png" });

    let signalAReserved!: () => void;
    const aReserved = new Promise<void>((resolve) => {
      signalAReserved = resolve;
    });
    let signalBReserved!: () => void;
    const bReserved = new Promise<void>((resolve) => {
      signalBReserved = resolve;
    });
    let releaseBoth!: () => void;
    const allowBothUploads = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });

    const pool1 = harness.createPool({ max: 2, application_name: "m2b_gen_a" });
    const pool2 = harness.createPool({ max: 2, application_name: "m2b_gen_b" });

    const uploadA = cacheRemoteMediaAsset(
      createAppDb(pool1),
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/race-a.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        storage,
        safeFetch: mockFetch2,
        hooks: {
          afterReserveBeforeUpload: async () => {
            signalAReserved();
            await allowBothUploads;
          },
        },
      },
    );

    await aReserved;

    const uploadB = cacheRemoteMediaAsset(
      createAppDb(pool2),
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/race-b.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        storage,
        safeFetch: mockFetch2,
        hooks: {
          afterReserveBeforeUpload: async () => {
            signalBReserved();
            await allowBothUploads;
          },
          beforeCommitTx: () => {
            throw new Error("SIMULATED_CONCURRENT_COMMIT_FAILURE");
          },
        },
      },
    );

    await bReserved;
    releaseBoth();

    const [settledA, settledB] = await Promise.allSettled([uploadA, uploadB]);
    expect(settledA.status).toBe("fulfilled");
    expect(settledB.status).toBe("rejected");

    if (settledA.status === "fulfilled") {
      // Surviving Asset A's blob is completely intact & readable despite B's compensation cleanup!
      const survivingRead = must(
        await readCachedMediaAsset(
          db,
          WS_ALPHA,
          settledA.value.asset.id,
          storage,
        ),
      );
      expect(survivingRead.storageResult.status).toBe(200);
      if (survivingRead.storageResult.status === 200) {
        const buf = await readStreamToBuffer(
          survivingRead.storageResult.stream,
        );
        expect(buf.equals(freshBytes)).toBe(true);
      }
    }

    // Reservation returned cleanly to 0
    const settingsAfter = await getWorkspaceMediaSettings(db, WS_ALPHA);
    expect(settingsAfter.reservedBytes).toBe(0);
  });

  it("P0.6, P1.1 & P1.8: enforces worker-wide default ffmpeg cap of 1, reconciles stale quota reservations, and normalizes WebM 720p transcodes to MP4", async () => {
    // P0.6: Two independently constructed default runners share the process-wide semaphore (cap = 1)
    const runnerA = createFfmpegRunner({ killGraceMs: 120 });
    const runnerB = createFfmpegRunner({ killGraceMs: 120 });
    expect(runnerA.maxConcurrent).toBe(1);
    expect(runnerB.maxConcurrent).toBe(1);

    const logFile = path.join(tmpRoot, "worker-wide-concurrency.txt");
    await fsp.writeFile(logFile, "");
    const script = `
      const fs = require("node:fs");
      fs.appendFileSync(process.argv[1], "START:" + process.argv[2] + "\\n");
      setTimeout(() => {
        fs.appendFileSync(process.argv[1], "END:" + process.argv[2] + "\\n");
        process.exit(0);
      }, 60);
    `;

    await Promise.all([
      runnerA.runProcess(process.execPath, ["-e", script, logFile, "A1"]),
      runnerB.runProcess(process.execPath, ["-e", script, logFile, "B1"]),
      runnerA.runProcess(process.execPath, ["-e", script, logFile, "A2"]),
      runnerB.runProcess(process.execPath, ["-e", script, logFile, "B2"]),
    ]);

    const lines = (await fsp.readFile(logFile, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean);
    let active = 0;
    let peak = 0;
    for (const line of lines) {
      if (line.startsWith("START:")) active++;
      if (line.startsWith("END:")) active--;
      if (active > peak) peak = active;
    }
    expect(peak).toBe(1);

    // P1.8: buildScaleTo720pArgs selects AAC+H.264 for MP4 and VP9+Opus for WebM
    const mp4Args = buildScaleTo720pArgs("/tmp/in.webm", "/tmp/out_720p.mp4");
    expect(mp4Args).toContain("libx264");
    expect(mp4Args).toContain("aac");
    expect(mp4Args).not.toContain("copy");

    const webmArgs = buildScaleTo720pArgs("/tmp/in.webm", "/tmp/out_720p.webm");
    expect(webmArgs).toContain("libvpx-vp9");
    expect(webmArgs).toContain("libopus");

    // P1.8: WebM >720p input normalizes to `.mp4` key + `video/mp4` mimeType after scaling
    const storageRoot = path.join(tmpRoot, "webm-normalize-root");
    const storage = createLocalStorageProvider({ rootDir: storageRoot });
    let capturedOutPath = "";
    const webmRes = await cacheRemoteMediaAsset(
      db,
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/ad-1080p.webm",
        mediaKind: "video",
      },
      {
        storage,
        safeFetch: async () =>
          makeBinaryFetchResponse(Buffer.from("FAKE_WEBM_1080P"), {
            contentType: "video/webm",
          }),
        probeVideo: async () => ({
          width: 1920,
          height: 1080,
          durationSec: 8,
        }),
        scaleVideoTo720p: async (_inPath, outPath) => {
          capturedOutPath = outPath;
          await fsp.writeFile(outPath, Buffer.from("SCALED_MP4_720P_BYTES"));
          return true;
        },
      },
    );
    expect(capturedOutPath.endsWith(".mp4")).toBe(true);
    expect(webmRes.asset.mimeType).toBe("video/mp4");
    expect(webmRes.asset.localRelPath.endsWith(".mp4")).toBe(true);
    expect(webmRes.asset.resolutionCap).toBe("720p");

    // P1.1 & P0.2: default reconcileWorkspaceMediaQuota preserves live reserved_bytes,
    // while explicit `{ resetInFlightReservations: true }` resets stale reservations to 0
    await db
      .update(workspaceMediaSettings)
      .set({ reservedBytes: 99_999 })
      .where(eq(workspaceMediaSettings.workspaceId, WS_ALPHA));

    const safeReconcile = await reconcileWorkspaceMediaQuota(db, WS_ALPHA);
    expect(safeReconcile.previousReservedBytes).toBe(99_999);
    expect(safeReconcile.reservedBytes).toBe(99_999);
    expect(safeReconcile.usedBytes).toBe(
      Buffer.from("SCALED_MP4_720P_BYTES").byteLength,
    );

    const resetReconcile = await reconcileWorkspaceMediaQuota(db, WS_ALPHA, {
      resetInFlightReservations: true,
    });
    expect(resetReconcile.previousReservedBytes).toBe(99_999);
    expect(resetReconcile.reservedBytes).toBe(0);
    expect(resetReconcile.usedBytes).toBe(
      Buffer.from("SCALED_MP4_720P_BYTES").byteLength,
    );

    const postReconcileSettings = await getWorkspaceMediaSettings(db, WS_ALPHA);
    expect(postReconcileSettings.reservedBytes).toBe(0);
  });

  it("P0.1 & P0.2: preserves blob & quota on lost-ack commit and enforces TX #2 commit-lock quota recheck even with reconcile/drifted reservations", async () => {
    const storageRoot = path.join(tmpRoot, "ambiguous-commit-quota-root");
    const storage = createLocalStorageProvider({ rootDir: storageRoot });

    // P0.1: Lost-ACK commit simulation — TX #2 commits row, then throws before caller receives ACK.
    // Seed an unrelated in-flight reservation of 500 bytes to prove compensation NEVER double-releases!
    const committedBytes = Buffer.from("LOST_ACK_COMMITTED_PAYLOAD_BYTES_1234");
    await getWorkspaceMediaSettings(db, WS_ALPHA);
    await db
      .update(workspaceMediaSettings)
      .set({ reservedBytes: 500 })
      .where(eq(workspaceMediaSettings.workspaceId, WS_ALPHA));

    await expect(
      cacheRemoteMediaAsset(
        db,
        WS_ALPHA,
        {
          sourceUrl: "https://cdn.example.test/lost-ack.png",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          storage,
          safeFetch: async () =>
            makeBinaryFetchResponse(committedBytes, {
              contentType: "image/png",
            }),
          hooks: {
            afterCommitSimulateLostAck: () => {
              throw new Error("SIMULATED_LOST_COMMIT_ACK");
            },
          },
        },
      ),
    ).rejects.toThrow("SIMULATED_LOST_COMMIT_ACK");

    // Row WAS committed; blob MUST still exist and be readable; sibling 500-byte reservation untouched!
    const [committedRow] = await db
      .select()
      .from(cachedMediaAssets)
      .where(
        eq(
          cachedMediaAssets.sourceUrl,
          "https://cdn.example.test/lost-ack.png",
        ),
      );
    const row = must(committedRow, "committedRow");
    expect(await storage.head(row.localRelPath)).not.toBeNull();
    const readable = must(
      await readCachedMediaAsset(db, WS_ALPHA, row.id, storage),
    );
    expect(readable.storageResult.status).toBe(200);
    if (readable.storageResult.status === 200) {
      const buf = await readStreamToBuffer(readable.storageResult.stream);
      expect(buf.equals(committedBytes)).toBe(true);
    }
    const settingsAfterLostAck = await getWorkspaceMediaSettings(db, WS_ALPHA);
    expect(settingsAfterLostAck.reservedBytes).toBe(500);

    // Clean up lost-ack test state before running P0.2 quota recheck test
    await releaseCachedMediaAsset(db, WS_ALPHA, row.id, storage);
    await reconcileWorkspaceMediaQuota(db, WS_ALPHA, {
      resetInFlightReservations: true,
    });

    // P0.2: Two 700-byte uploads against a 1,000-byte cap with reconcile called between reservations
    // AND simulated reservation drift — committed used_bytes MUST stay <= 1000 (never 1400)!
    const img1 = Buffer.alloc(700, 0xaa);
    const img2 = Buffer.alloc(700, 0xbb);
    const mockFetch: SafeFetchPort = async (url) => {
      if (url.includes("cap-1")) {
        return makeBinaryFetchResponse(img1, { contentType: "image/png" });
      }
      return makeBinaryFetchResponse(img2, { contentType: "image/png" });
    };

    const pool1 = harness.createPool({ max: 2, application_name: "m2b_cap_1" });
    const pool2 = harness.createPool({ max: 2, application_name: "m2b_cap_2" });

    let signal1Reserved!: () => void;
    const oneReserved = new Promise<void>((resolve) => {
      signal1Reserved = resolve;
    });
    let release1Upload!: () => void;
    const allow1Upload = new Promise<void>((resolve) => {
      release1Upload = resolve;
    });

    const upload1 = cacheRemoteMediaAsset(
      createAppDb(pool1),
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/cap-1.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        storage,
        safeFetch: mockFetch,
        maxCacheBytesOverride: 1000,
        hooks: {
          afterReserveBeforeUpload: async () => {
            signal1Reserved();
            await allow1Upload;
          },
        },
      },
    );

    await oneReserved;

    // Default reconcile preserves the live 700-byte reservation!
    const midDefaultReconcile = await reconcileWorkspaceMediaQuota(
      db,
      WS_ALPHA,
    );
    expect(midDefaultReconcile.reservedBytes).toBe(700);

    // Even explicit resetInFlightReservations:true preserves live in-process reservation!
    const midExplicitReconcile = await reconcileWorkspaceMediaQuota(
      db,
      WS_ALPHA,
      { resetInFlightReservations: true },
    );
    expect(midExplicitReconcile.reservedBytes).toBe(700);

    // Now simulate an external worker/DBA wiping reserved_bytes to 0 so Upload 2 slips past TX #1!
    await db
      .update(workspaceMediaSettings)
      .set({ reservedBytes: 0 })
      .where(eq(workspaceMediaSettings.workspaceId, WS_ALPHA));

    let signal2Reserved!: () => void;
    const twoReserved = new Promise<void>((resolve) => {
      signal2Reserved = resolve;
    });
    let release2Commit!: () => void;
    const allow2Commit = new Promise<void>((resolve) => {
      release2Commit = resolve;
    });

    const upload2 = cacheRemoteMediaAsset(
      createAppDb(pool2),
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/cap-2.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        storage,
        safeFetch: mockFetch,
        maxCacheBytesOverride: 1000,
        hooks: {
          afterReserveBeforeUpload: async () => {
            signal2Reserved();
            await allow2Commit;
          },
        },
      },
    );

    await twoReserved;

    // Let Upload 1 commit its 700 bytes first
    release1Upload();
    const res1 = await upload1;
    expect(res1.asset.sizeBytes).toBe(700);

    // Now let Upload 2 enter TX #2 — commit-lock quota recheck MUST reject 700 + 700 > 1000!
    release2Commit();
    await expect(upload2).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MediaCacheError && err.code === "CACHE_CAP_EXCEEDED",
    );

    const finalStats = await computeMediaCacheStats(db, WS_ALPHA);
    expect(finalStats.totalBytes).toBe(700);
    expect(finalStats.totalBytes).toBeLessThanOrEqual(1000);
    expect(finalStats.cachedAssets).toBe(1);
    expect(finalStats.reservedBytes).toBe(0);
  });

  it("Final P0: locked durable reservation marker handles in-flight TX #2 commit AND lost-ACK dedup TX #2 commit without corrupting unrelated 500-byte reservation", async () => {
    const storageRoot = path.join(tmpRoot, "durable-marker-comp-root");
    const storage = createLocalStorageProvider({ rootDir: storageRoot });

    // Seed an unrelated 500-byte reservation that MUST remain exact 500 throughout both scenarios
    await getWorkspaceMediaSettings(db, WS_ALPHA);
    await db
      .update(workspaceMediaSettings)
      .set({ reservedBytes: 500 })
      .where(eq(workspaceMediaSettings.workspaceId, WS_ALPHA));

    // === Scenario 1: Pending/delayed TX #2 still holding `workspace_media_settings FOR UPDATE` ===
    const inFlightBytes = Buffer.alloc(120, 0x44);
    const poolInFlight = harness.createPool({
      max: 2,
      application_name: "m2b_inflight_tx2",
    });

    let signalTx2HoldsLock!: () => void;
    const tx2HoldsLock = new Promise<void>((resolve) => {
      signalTx2HoldsLock = resolve;
    });
    let releaseTx2Commit!: () => void;
    const allowTx2Commit = new Promise<void>((resolve) => {
      releaseTx2Commit = resolve;
    });
    let bgTx2Promise: Promise<unknown> | null = null;

    const scenario1Promise = cacheRemoteMediaAsset(
      createAppDb(poolInFlight),
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/inflight-commit.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        storage,
        safeFetch: async () =>
          makeBinaryFetchResponse(inFlightBytes, { contentType: "image/png" }),
        hooks: {
          beforeCommitTx: async () => {
            signalTx2HoldsLock();
            await allowTx2Commit;
          },
          wrapCommitTx: async (runTx2) => {
            bgTx2Promise = runTx2();
            await tx2HoldsLock;
            // Reject caller while TX #2 is STILL running & holding FOR UPDATE lock in Postgres!
            throw new Error("SIMULATED_CLIENT_DROP_WHILE_TX2_IN_FLIGHT");
          },
        },
      },
    );

    // Wait until compensation TX on connection 2 of poolInFlight is ACTUALLY blocked on
    // `workspace_media_settings FOR UPDATE` held by the still-in-flight TX #2!
    await waitForPgLockWait(harness.pool, "m2b_inflight_tx2");

    // Now allow the in-flight TX #2 to commit cleanly
    releaseTx2Commit();
    await expect(scenario1Promise).rejects.toThrow(
      "SIMULATED_CLIENT_DROP_WHILE_TX2_IN_FLIGHT",
    );
    await must(bgTx2Promise, "bgTx2Promise");

    // Verify blob preserved, readable, AND unrelated 500-byte reservation stays EXACTLY 500!
    const [inflightRow] = await db
      .select()
      .from(cachedMediaAssets)
      .where(
        eq(
          cachedMediaAssets.sourceUrl,
          "https://cdn.example.test/inflight-commit.png",
        ),
      );
    const savedInflight = must(inflightRow, "savedInflight");
    expect(await storage.head(savedInflight.localRelPath)).not.toBeNull();
    const readable1 = must(
      await readCachedMediaAsset(db, WS_ALPHA, savedInflight.id, storage),
    );
    expect(readable1.storageResult.status).toBe(200);
    if (readable1.storageResult.status === 200) {
      const buf = await readStreamToBuffer(readable1.storageResult.stream);
      expect(buf.equals(inFlightBytes)).toBe(true);
    }
    expect((await getWorkspaceMediaSettings(db, WS_ALPHA)).reservedBytes).toBe(
      500,
    );

    // === Scenario 2: Lost-ACK deduplicated TX #2 commit ===
    const dedupBytes = Buffer.alloc(100, 0x55);
    const uploadedKeys: string[] = [];
    const trackingStorage = {
      async put(input: Parameters<typeof storage.put>[0]) {
        uploadedKeys.push(input.key);
        return storage.put(input);
      },
      get: storage.get.bind(storage),
      head: storage.head.bind(storage),
      delete: storage.delete.bind(storage),
    };

    const poolDedupA = harness.createPool({
      max: 2,
      application_name: "m2b_dedup_a",
    });
    const poolDedupB = harness.createPool({
      max: 2,
      application_name: "m2b_dedup_b",
    });

    let signalARes!: () => void;
    const aResReady = new Promise<void>((resolve) => {
      signalARes = resolve;
    });
    let signalBRes!: () => void;
    const bResReady = new Promise<void>((resolve) => {
      signalBRes = resolve;
    });
    let allowACommit!: () => void;
    const aCanCommit = new Promise<void>((resolve) => {
      allowACommit = resolve;
    });
    let allowBCommit!: () => void;
    const bCanCommit = new Promise<void>((resolve) => {
      allowBCommit = resolve;
    });

    const uploadA = cacheRemoteMediaAsset(
      createAppDb(poolDedupA),
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/dedup-win-a.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        storage: trackingStorage,
        safeFetch: async () =>
          makeBinaryFetchResponse(dedupBytes, { contentType: "image/png" }),
        hooks: {
          afterReserveBeforeUpload: async () => {
            signalARes();
            await aCanCommit;
          },
        },
      },
    );

    await aResReady;

    const uploadB = cacheRemoteMediaAsset(
      createAppDb(poolDedupB),
      WS_ALPHA,
      {
        sourceUrl: "https://cdn.example.test/dedup-lost-ack-b.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        storage: trackingStorage,
        safeFetch: async () =>
          makeBinaryFetchResponse(dedupBytes, { contentType: "image/png" }),
        hooks: {
          afterReserveBeforeUpload: async () => {
            signalBRes();
            await bCanCommit;
          },
          afterCommitSimulateLostAck: () => {
            throw new Error("SIMULATED_DEDUP_LOST_ACK");
          },
        },
      },
    );

    await bResReady;
    // Both reserved 100 bytes on top of unrelated 500 -> 700 bytes reserved
    expect((await getWorkspaceMediaSettings(db, WS_ALPHA)).reservedBytes).toBe(
      700,
    );

    // Let Upload A commit first (wins genA)
    allowACommit();
    const resA = await uploadA;
    expect(resA.deduplicated).toBe(false);

    // Now let Upload B upload genB, deduplicate onto genA in TX #2, commit TX #2, and lose ACK!
    allowBCommit();
    await expect(uploadB).rejects.toThrow("SIMULATED_DEDUP_LOST_ACK");

    expect(uploadedKeys).toHaveLength(2);
    const winningKey = resA.asset.localRelPath;
    const duplicateKey = must(uploadedKeys.find((k) => k !== winningKey));

    // Winning blob preserved & readable; unused duplicate generation cleaned up!
    expect(await storage.head(winningKey)).not.toBeNull();
    expect(await storage.head(duplicateKey)).toBeNull();
    const readableWinner = must(
      await readCachedMediaAsset(db, WS_ALPHA, resA.asset.id, storage),
    );
    expect(readableWinner.storageResult.status).toBe(200);
    if (readableWinner.storageResult.status === 200) {
      const buf = await readStreamToBuffer(readableWinner.storageResult.stream);
      expect(buf.equals(dedupBytes)).toBe(true);
    }

    // CRITICAL: Unrelated 500-byte reservation MUST remain 500 (never double-decremented to 400!)
    expect((await getWorkspaceMediaSettings(db, WS_ALPHA)).reservedBytes).toBe(
      500,
    );

    // Zero leftover durable reservation markers in collector_cache
    const remainingMarkers = await db
      .select()
      .from(collectorCache)
      .where(
        and(
          eq(collectorCache.workspaceId, WS_ALPHA),
          eq(collectorCache.capability, "media_reservation"),
        ),
      );
    expect(remainingMarkers).toHaveLength(0);

    // Also verify stale orphaned reservation markers are cleaned up on explicit recovery reconcile
    const staleNow = new Date();
    await db.insert(collectorCache).values({
      workspaceId: WS_ALPHA,
      cacheKey: "media_res:stale-crashed-worker-1",
      capability: "media_reservation",
      provider: "media_cache",
      domain: "internal",
      payloadJson: { bytes: 500 },
      fetchedAt: staleNow,
      expiresAt: new Date(staleNow.getTime() + 60_000),
    });

    const recovered = await reconcileWorkspaceMediaQuota(db, WS_ALPHA, {
      resetInFlightReservations: true,
    });
    expect(recovered.reservedBytes).toBe(0);
    const markersAfterRecovery = await db
      .select()
      .from(collectorCache)
      .where(
        and(
          eq(collectorCache.workspaceId, WS_ALPHA),
          eq(collectorCache.capability, "media_reservation"),
        ),
      );
    expect(markersAfterRecovery).toHaveLength(0);
  });
});
