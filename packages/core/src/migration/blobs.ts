import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildMediaObjectKey } from "../media/media-cache-service.js";
import type { StorageProvider } from "../ports/index.js";
import { assertSafeStorageObjectKey } from "../services/captures-service.js";
import { validateStorageObjectKey } from "../storage/types.js";
import { isPathInsideDir } from "../vault/key-provider.js";
import type { NormalizedSqliteDataset } from "./lineage.js";
import {
  type MigrationBlobManifest,
  type MigrationBlobManifestEntry,
  MigrationError,
} from "./types.js";

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const STREAM_CHUNK_BYTES = 64 * 1024;

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === code,
  );
}

function validateRelativeSourcePath(
  rawRelPath: string,
  label: string,
): string[] {
  if (
    typeof rawRelPath !== "string" ||
    rawRelPath.length === 0 ||
    rawRelPath.length > 1024
  ) {
    throw new MigrationError(
      "BLOB_SECURITY_ERROR",
      `${label} has an empty or oversized relative file path.`,
      { label, rawRelPath },
    );
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character rejection
  if (/[\u0000-\u001f\u007f]/.test(rawRelPath)) {
    throw new MigrationError(
      "BLOB_SECURITY_ERROR",
      `${label} contains illegal control or null characters.`,
      { label },
    );
  }
  if (
    rawRelPath.includes("\\") ||
    rawRelPath.startsWith("/") ||
    rawRelPath.endsWith("/") ||
    path.isAbsolute(rawRelPath) ||
    /^[A-Za-z]:/.test(rawRelPath)
  ) {
    throw new MigrationError(
      "BLOB_SECURITY_ERROR",
      `${label} must be a relative POSIX path without backslashes or leading/trailing slashes.`,
      { label, rawRelPath },
    );
  }
  const segments = rawRelPath.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new MigrationError(
        "BLOB_SECURITY_ERROR",
        `${label} contains disallowed path traversal segment "${seg}".`,
        { label, rawRelPath },
      );
    }
  }
  return segments;
}

export interface VerifiedSourceFileMeta {
  canonicalPath: string;
  sizeBytes: number;
  sha256: string;
  dev: number;
  ino: number;
}

export interface VerifiedSourceFile extends VerifiedSourceFileMeta {
  bytes: Buffer;
}

/**
 * Walks `<sourceDataDir>/<subRoot>/<relPath>` strictly using `lstatSync`
 * (rejecting symlinks at `sourceDataDir`, `subRoot`, every intermediate segment,
 * and the leaf file) and verifies `realpathSync` containment.
 */
function resolveContainedLeafPath(
  sourceDataDir: string,
  subRoot: "uploads" | "media-cache",
  relPath: string,
  label: string,
): string {
  const segments = validateRelativeSourcePath(relPath, label);

  const resolvedDataDir = path.resolve(sourceDataDir);
  let dataDirLstat: fs.Stats;
  try {
    dataDirLstat = fs.lstatSync(resolvedDataDir);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      throw new MigrationError(
        "BLOB_MISSING_ERROR",
        `Source data directory does not exist: "${resolvedDataDir}" (required for ${label}).`,
        { sourceDataDir: resolvedDataDir, label },
        { cause: err },
      );
    }
    throw new MigrationError(
      "BLOB_SECURITY_ERROR",
      `Unable to inspect source data directory "${resolvedDataDir}".`,
      { sourceDataDir: resolvedDataDir, label },
      { cause: err },
    );
  }

  if (dataDirLstat.isSymbolicLink() || !dataDirLstat.isDirectory()) {
    throw new MigrationError(
      "BLOB_SECURITY_ERROR",
      `Source data directory "${resolvedDataDir}" must be a real directory (symlinks rejected).`,
      { sourceDataDir: resolvedDataDir, label },
    );
  }

  const canonicalDataDir = fs.realpathSync(resolvedDataDir);
  const walkSegments = [subRoot, ...segments];
  let cursor = canonicalDataDir;

  for (let i = 0; i < walkSegments.length; i += 1) {
    const seg = walkSegments[i];
    if (seg === undefined) continue;
    const isLeaf = i === walkSegments.length - 1;
    cursor = path.join(cursor, seg);

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) {
        throw new MigrationError(
          "BLOB_MISSING_ERROR",
          `Required source blob missing on disk for ${label}: "${subRoot}/${relPath}".`,
          { label, subRoot, relPath, missingPath: cursor },
          { cause: err },
        );
      }
      throw new MigrationError(
        "BLOB_SECURITY_ERROR",
        `Unable to inspect path segment for ${label}: "${seg}".`,
        { label, subRoot, relPath },
        { cause: err },
      );
    }

    if (stat.isSymbolicLink()) {
      throw new MigrationError(
        "BLOB_SECURITY_ERROR",
        `Symlink escape rejected for ${label} at "${subRoot}/${walkSegments.slice(1, i + 1).join("/") || ""}".`,
        { label, subRoot, relPath, symlinkPath: cursor },
      );
    }

    if (isLeaf) {
      if (!stat.isFile()) {
        throw new MigrationError(
          "BLOB_SECURITY_ERROR",
          `Source blob for ${label} is not a regular file: "${subRoot}/${relPath}".`,
          { label, subRoot, relPath },
        );
      }
    } else if (!stat.isDirectory()) {
      throw new MigrationError(
        "BLOB_SECURITY_ERROR",
        `Source blob parent segment for ${label} is not a directory: "${seg}".`,
        { label, subRoot, relPath },
      );
    }
  }

  const canonicalSubRoot = fs.realpathSync(
    path.join(canonicalDataDir, subRoot),
  );
  const canonicalLeaf = fs.realpathSync(cursor);
  if (
    !isPathInsideDir(canonicalLeaf, canonicalSubRoot) ||
    !isPathInsideDir(canonicalLeaf, canonicalDataDir)
  ) {
    throw new MigrationError(
      "BLOB_SECURITY_ERROR",
      `Source blob escapes sourceDataDir containment for ${label}: "${subRoot}/${relPath}".`,
      { label, subRoot, relPath },
    );
  }

  return canonicalLeaf;
}

/**
 * Validates containment and stream-hashes a source file using a bounded 64 KiB
 * buffer via an `O_NOFOLLOW` file descriptor — never buffering the whole file
 * in memory (P1.5). Returns canonical path, `(dev, ino)`, size, and SHA-256.
 */
export function inspectContainedSourceFile(
  sourceDataDir: string,
  subRoot: "uploads" | "media-cache",
  relPath: string,
  label: string,
): VerifiedSourceFileMeta {
  const canonicalLeaf = resolveContainedLeafPath(
    sourceDataDir,
    subRoot,
    relPath,
    label,
  );

  let fd: number;
  try {
    fd = fs.openSync(canonicalLeaf, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if (isErrnoCode(err, "ELOOP")) {
      throw new MigrationError(
        "BLOB_SECURITY_ERROR",
        `Symlink detected while opening source blob for ${label}.`,
        { label, subRoot, relPath },
        { cause: err },
      );
    }
    throw new MigrationError(
      "BLOB_MISSING_ERROR",
      `Failed to open source blob for ${label}: ${err instanceof Error ? err.message : String(err)}`,
      { label, subRoot, relPath },
      { cause: err },
    );
  }

  try {
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new MigrationError(
        "BLOB_SECURITY_ERROR",
        `Opened file descriptor for ${label} is not a regular file.`,
        { label, subRoot, relPath },
      );
    }
    const hash = crypto.createHash("sha256");
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let sizeBytes = 0;
    while (true) {
      const read = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (read <= 0) break;
      hash.update(chunk.subarray(0, read));
      sizeBytes += read;
    }
    return {
      canonicalPath: canonicalLeaf,
      sizeBytes,
      sha256: hash.digest("hex"),
      dev: fstat.dev,
      ino: fstat.ino,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Re-opens a previously verified source file with `O_NOFOLLOW`, asserts its
 * `(dev, ino)` identity and SHA-256 have not changed since planning (preventing
 * TOCTOU swap between planning and upload), and reads a single file buffer for
 * upload (P1.5 — one file at a time).
 */
function readVerifiedSourceFileForUpload(
  expected: VerifiedSourceFileMeta,
  label: string,
): Buffer {
  let fd: number;
  try {
    fd = fs.openSync(
      expected.canonicalPath,
      fs.constants.O_RDONLY | O_NOFOLLOW,
    );
  } catch (err) {
    if (isErrnoCode(err, "ELOOP")) {
      throw new MigrationError(
        "BLOB_SECURITY_ERROR",
        `Symlink swap detected while reading ${label} for upload.`,
        { label, path: expected.canonicalPath },
        { cause: err },
      );
    }
    throw new MigrationError(
      "BLOB_MISSING_ERROR",
      `Source file disappeared before upload for ${label}.`,
      { label, path: expected.canonicalPath },
      { cause: err },
    );
  }

  try {
    const fstat = fs.fstatSync(fd);
    if (
      !fstat.isFile() ||
      fstat.dev !== expected.dev ||
      fstat.ino !== expected.ino
    ) {
      throw new MigrationError(
        "BLOB_SECURITY_ERROR",
        `Source file identity (dev/ino) changed between validation and upload for ${label}.`,
        { label, path: expected.canonicalPath },
      );
    }
    const bytes = fs.readFileSync(fd);
    const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
    if (
      bytes.byteLength !== expected.sizeBytes ||
      actualSha !== expected.sha256
    ) {
      throw new MigrationError(
        "BLOB_VERIFICATION_ERROR",
        `Source file content mutated during staging for ${label} (expected sha256=${expected.sha256}, actual=${actualSha}).`,
        { label, path: expected.canonicalPath },
      );
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Convenience helper kept exported for compatibility: validates containment,
 * reads file via `O_NOFOLLOW`, and verifies `(dev, ino)` + SHA-256.
 */
export function resolveAndReadContainedSourceFile(
  sourceDataDir: string,
  subRoot: "uploads" | "media-cache",
  relPath: string,
  label: string,
): VerifiedSourceFile {
  const meta = inspectContainedSourceFile(
    sourceDataDir,
    subRoot,
    relPath,
    label,
  );
  const bytes = readVerifiedSourceFileForUpload(meta, label);
  return { ...meta, bytes };
}

function extractSafeExtension(relPath: string, mimeType: string): string {
  const base = path.posix.basename(relPath.replace(/\\/g, "/"));
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const candidate = base
      .slice(dotIdx + 1)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    if (candidate.length >= 1 && candidate.length <= 10) {
      return candidate;
    }
  }
  const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (normalizedMime) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "video/mp4":
      return "mp4";
    case "video/webm":
      return "webm";
    case "application/pdf":
      return "pdf";
    default:
      return "bin";
  }
}

/**
 * Builds an immutable generation-specific capture object key
 * (`captures/<ws>/<projectId>/<brandId>/<stem>-<genUuid>.<ext>`) so concurrent
 * migrations NEVER collide on the same capture key and losing-run compensation
 * can NEVER delete a winning migration's capture blob (P0.2).
 */
export function buildGenerationCaptureObjectKey(params: {
  workspaceId: string;
  projectId: string;
  brandId: string;
  sourceRelPath: string;
  mimeType: string;
  captureId: string;
  generationId?: string;
}): string {
  const generationId = params.generationId ?? crypto.randomUUID();
  const ext = extractSafeExtension(params.sourceRelPath, params.mimeType);
  const base = path.posix.basename(params.sourceRelPath.replace(/\\/g, "/"));
  const dotIdx = base.lastIndexOf(".");
  const rawStem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const cleanStem =
    rawStem
      .replace(/[^A-Za-z0-9._-]/g, "_")
      .replace(/^\.+/, "")
      .slice(0, 80) || params.captureId.replace(/[^A-Za-z0-9_-]/g, "_");
  const leaf = `${cleanStem}-${generationId}.${ext}`;
  const key = `captures/${params.workspaceId}/${params.projectId}/${params.brandId}/${leaf}`;
  validateStorageObjectKey(key);
  assertSafeStorageObjectKey(key, {
    workspaceId: params.workspaceId,
    projectId: params.projectId,
    brandId: params.brandId,
  });
  return key;
}

export interface StreamedBlobVerifyResult {
  ok: boolean;
  reason?:
    | "missing"
    | "unexpected_status"
    | "size_mismatch"
    | "sha256_mismatch";
  actualSizeBytes?: number;
  actualSha256?: string;
}

/**
 * Streams an object back from `StorageProvider.get(key)` through a SHA-256
 * hasher (bounded memory, zero full-file buffering) and verifies BOTH exact
 * byte length AND exact SHA-256 content digest (P0.3).
 */
export async function verifyStorageBlobSha256(
  storage: StorageProvider,
  key: string,
  expectedSha256: string,
  expectedSizeBytes: number,
): Promise<StreamedBlobVerifyResult> {
  const res = await storage.get(key);
  if (!res) {
    return { ok: false, reason: "missing" };
  }
  if (res.status !== 200) {
    return { ok: false, reason: "unexpected_status" };
  }

  const reader = res.stream.getReader();
  const hash = crypto.createHash("sha256");
  let actualSizeBytes = 0;
  let completedNormally = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        hash.update(value);
        actualSizeBytes += value.byteLength;
      }
    }
    completedNormally = true;
  } finally {
    reader.releaseLock();
    if (!completedNormally) {
      await res.cancel().catch(() => undefined);
    }
  }

  const actualSha256 = hash.digest("hex");
  if (actualSizeBytes !== expectedSizeBytes) {
    return {
      ok: false,
      reason: "size_mismatch",
      actualSizeBytes,
      actualSha256,
    };
  }
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      reason: "sha256_mismatch",
      actualSizeBytes,
      actualSha256,
    };
  }

  return { ok: true, actualSizeBytes, actualSha256 };
}

export interface PlannedBlobItem {
  entry: MigrationBlobManifestEntry;
  sourceMeta: VerifiedSourceFileMeta;
  label: string;
}

export interface PlannedMigrationBlobs {
  manifest: MigrationBlobManifest;
  items: PlannedBlobItem[];
  warnings: string[];
}

export interface StagedBlobsResult {
  manifest: MigrationBlobManifest;
  uploadedKeys: string[];
  warnings: string[];
}

/**
 * Deletes this run's exclusively owned generation-specific staged blobs from
 * `StorageProvider` when Stage 1 verification fails or Stage 2 is positively
 * confirmed rolled back.
 */
export async function cleanupStagedBlobs(
  storage: StorageProvider,
  uploadedKeys: readonly string[],
): Promise<{ deletedCount: number; failedKeys: string[] }> {
  let deletedCount = 0;
  const failedKeys: string[] = [];

  for (const key of uploadedKeys) {
    try {
      await storage.delete(key);
      deletedCount += 1;
    } catch {
      failedKeys.push(key);
    }
  }

  return { deletedCount, failedKeys };
}

/**
 * Pure planning & streaming SHA-256 audit of all source blobs (ZERO uploads,
 * ZERO full-file buffers held in memory — P1.5). Mutates `dataset.manualCaptures`
 * and `dataset.cachedMediaAssets` rows with verified `contentSha256`, `sizeBytes`,
 * and immutable generation-specific storage keys (P0.2).
 */
export function planMigrationBlobs(
  dataset: NormalizedSqliteDataset,
  sourceDataDir: string,
  options: { dryRun: boolean },
): PlannedMigrationBlobs {
  const workspaceId = dataset.workspaceId;
  const warnings: string[] = [];
  const plannedItems: PlannedBlobItem[] = [];

  // 1. Validate & stream-hash manual_captures blobs
  let captureBlobCount = 0;
  for (const item of dataset.manualCaptures) {
    const label = `manual_captures(${item.row.id})`;
    const sourceMeta = inspectContainedSourceFile(
      sourceDataDir,
      "uploads",
      item.sourceStoredRelPath,
      label,
    );

    if (
      item.legacyContentSha256 &&
      item.legacyContentSha256 !== sourceMeta.sha256
    ) {
      throw new MigrationError(
        "BLOB_VERIFICATION_ERROR",
        `Checksum mismatch for ${label}: DB recorded ${item.legacyContentSha256} but disk file hashed to ${sourceMeta.sha256}.`,
        {
          captureId: item.row.id,
          expectedSha256: item.legacyContentSha256,
          actualSha256: sourceMeta.sha256,
        },
      );
    }

    if (item.row.sizeBytes !== sourceMeta.sizeBytes) {
      warnings.push(
        `${label} size_bytes updated from ${item.row.sizeBytes} to verified on-disk size ${sourceMeta.sizeBytes}.`,
      );
    }

    // P0.2: Immutable generation-specific capture key
    const storageKey = buildGenerationCaptureObjectKey({
      workspaceId,
      projectId: item.row.projectId,
      brandId: item.row.brandId,
      sourceRelPath: item.sourceStoredRelPath,
      mimeType: item.row.mimeType || "application/octet-stream",
      captureId: item.row.id,
    });

    item.row.storedRelPath = storageKey;
    item.row.contentSha256 = sourceMeta.sha256;
    item.row.sizeBytes = sourceMeta.sizeBytes;

    captureBlobCount += 1;
    plannedItems.push({
      label,
      sourceMeta,
      entry: {
        kind: "manual_capture",
        sourceTable: "manual_captures",
        recordIds: [item.row.id],
        sourceRelPath: item.sourceStoredRelPath,
        canonicalSourcePath: sourceMeta.canonicalPath,
        storageKey,
        contentType: item.row.mimeType || "application/octet-stream",
        contentSha256: sourceMeta.sha256,
        sizeBytes: sourceMeta.sizeBytes,
        uploaded: false,
        verified: false,
        aliasCount: 1,
      },
    });
  }

  // 2. Validate & stream-hash cached_media_assets (skipping failed/skipped, deduplicating multi-alias rows)
  let mediaSkippedOrFailedCount = 0;
  let mediaAliasRowCount = 0;
  const mediaGroupsByCanonicalPath = new Map<string, PlannedBlobItem>();

  for (const item of dataset.cachedMediaAssets) {
    if (!item.requiresBlob) {
      mediaSkippedOrFailedCount += 1;
      item.row.localRelPath = "";
      item.row.refCount = 0;
      item.row.sizeBytes = 0;
      continue;
    }

    const label = `cached_media_assets(${item.row.id})`;
    const sourceMeta = inspectContainedSourceFile(
      sourceDataDir,
      "media-cache",
      item.sourceLocalRelPath,
      label,
    );

    const legacySha = item.row.contentSha256.trim().toLowerCase();
    if (legacySha.length > 0 && legacySha !== sourceMeta.sha256) {
      throw new MigrationError(
        "BLOB_VERIFICATION_ERROR",
        `Checksum mismatch for ${label}: DB recorded ${legacySha} but disk file hashed to ${sourceMeta.sha256}.`,
        {
          assetId: item.row.id,
          expectedSha256: legacySha,
          actualSha256: sourceMeta.sha256,
        },
      );
    }

    const existingGroup = mediaGroupsByCanonicalPath.get(
      sourceMeta.canonicalPath,
    );
    if (existingGroup) {
      existingGroup.entry.recordIds.push(item.row.id);
      existingGroup.entry.aliasCount += 1;
      mediaAliasRowCount += 1;

      item.row.localRelPath = existingGroup.entry.storageKey;
      item.row.contentSha256 = sourceMeta.sha256;
      item.row.sizeBytes = sourceMeta.sizeBytes;
      item.row.refCount = 1;
      continue;
    }

    const ext = extractSafeExtension(
      item.sourceLocalRelPath,
      item.row.mimeType,
    );
    const generationId = crypto.randomUUID();
    const storageKey = buildMediaObjectKey(
      workspaceId,
      sourceMeta.sha256,
      ext,
      generationId,
    );
    validateStorageObjectKey(storageKey);

    item.row.localRelPath = storageKey;
    item.row.contentSha256 = sourceMeta.sha256;
    item.row.sizeBytes = sourceMeta.sizeBytes;
    item.row.refCount = 1;

    const planned: PlannedBlobItem = {
      label,
      sourceMeta,
      entry: {
        kind: "cached_media_asset",
        sourceTable: "cached_media_assets",
        recordIds: [item.row.id],
        sourceRelPath: item.sourceLocalRelPath,
        canonicalSourcePath: sourceMeta.canonicalPath,
        storageKey,
        contentType: item.row.mimeType || "application/octet-stream",
        contentSha256: sourceMeta.sha256,
        sizeBytes: sourceMeta.sizeBytes,
        uploaded: false,
        verified: false,
        aliasCount: 1,
      },
    };

    mediaGroupsByCanonicalPath.set(sourceMeta.canonicalPath, planned);
    plannedItems.push(planned);
  }

  const mediaBlobCount = mediaGroupsByCanonicalPath.size;
  const totalBytes = plannedItems.reduce(
    (sum, item) => sum + item.entry.sizeBytes,
    0,
  );

  return {
    manifest: {
      workspaceId,
      sourceDataDir: path.resolve(sourceDataDir),
      dryRun: options.dryRun,
      uniqueBlobCount: plannedItems.length,
      totalBytes,
      captureBlobCount,
      mediaBlobCount,
      mediaAliasRowCount,
      mediaSkippedOrFailedCount,
      entries: plannedItems.map((p) => p.entry),
    },
    items: plannedItems,
    warnings,
  };
}

/**
 * Uploads one blob at a time from a validated `PlannedMigrationBlobs` plan and
 * verifies EVERY uploaded object via streamed `StorageProvider.get()` SHA-256
 * + byte-size read-back (P0.3 + P1.5). Compensates by deleting this run's
 * newly uploaded generation keys on any upload or SHA-256 mismatch failure.
 */
export async function uploadAndVerifyStagedBlobs(
  plan: PlannedMigrationBlobs,
  storage: StorageProvider,
): Promise<StagedBlobsResult> {
  const uploadedKeys: string[] = [];

  if (!plan.manifest.dryRun && plan.items.length > 0) {
    try {
      for (const item of plan.items) {
        // Bounded memory: read & upload one verified file at a time (P1.5)
        const bytes = readVerifiedSourceFileForUpload(
          item.sourceMeta,
          item.label,
        );
        const putRes = await storage.put({
          key: item.entry.storageKey,
          body: bytes,
          contentType: item.entry.contentType,
        });
        uploadedKeys.push(item.entry.storageKey);
        item.entry.uploaded = true;

        if (putRes.sizeBytes !== item.entry.sizeBytes) {
          throw new MigrationError(
            "BLOB_VERIFICATION_ERROR",
            `StorageProvider.put returned mismatched sizeBytes for "${item.entry.storageKey}" (expected ${item.entry.sizeBytes}, got ${putRes.sizeBytes}).`,
            {
              key: item.entry.storageKey,
              expectedBytes: item.entry.sizeBytes,
              actualBytes: putRes.sizeBytes,
            },
          );
        }

        // P0.3: Stream-verify actual SHA-256 + byte length via StorageProvider.get() BEFORE Stage 2!
        const check = await verifyStorageBlobSha256(
          storage,
          item.entry.storageKey,
          item.entry.contentSha256,
          item.entry.sizeBytes,
        );
        if (!check.ok) {
          throw new MigrationError(
            "BLOB_VERIFICATION_ERROR",
            `Staged blob SHA-256 verification failed for "${item.entry.storageKey}" (reason=${check.reason ?? "unknown"}, expectedSha256=${item.entry.contentSha256}, actualSha256=${check.actualSha256 ?? "none"}, expectedBytes=${item.entry.sizeBytes}, actualBytes=${check.actualSizeBytes ?? "none"}).`,
            {
              key: item.entry.storageKey,
              reason: check.reason,
              expectedSha256: item.entry.contentSha256,
              actualSha256: check.actualSha256 ?? null,
              expectedBytes: item.entry.sizeBytes,
              actualBytes: check.actualSizeBytes ?? null,
            },
          );
        }
        item.entry.verified = true;
      }
    } catch (err) {
      await cleanupStagedBlobs(storage, uploadedKeys);
      if (err instanceof MigrationError) {
        throw err;
      }
      throw new MigrationError(
        "BLOB_VERIFICATION_ERROR",
        `Stage 1 blob upload or SHA-256 verification failed: ${err instanceof Error ? err.message : String(err)}`,
        { uploadedKeysCompensated: uploadedKeys.length },
        { cause: err },
      );
    }
  }

  return {
    manifest: plan.manifest,
    uploadedKeys,
    warnings: plan.warnings,
  };
}

/**
 * Combined Stage 1 helper: plans, stream-hashes, uploads (when !dryRun), and
 * stream-verifies SHA-256 for every required capture and media blob.
 */
export async function stageAndVerifyMigrationBlobs(
  dataset: NormalizedSqliteDataset,
  options: {
    sourceDataDir: string;
    storage: StorageProvider;
    dryRun: boolean;
  },
): Promise<StagedBlobsResult> {
  const plan = planMigrationBlobs(dataset, options.sourceDataDir, {
    dryRun: options.dryRun,
  });
  return uploadAndVerifyStagedBlobs(plan, options.storage);
}
