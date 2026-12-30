import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { isPathInsideDir } from "../vault/key-provider.js";
import {
  MigrationError,
  type SqlitePreFlightReport,
  type SqliteSnapshotHandle,
} from "./types.js";

export const WRITE_FREEZE_GUIDANCE: readonly string[] = [
  "Stop the legacy Next.js server and any background collectors before final cutover so zero active writers touch the SQLite database.",
  "Confirm the write freeze explicitly via --require-write-freeze --confirm-write-freeze during final production cutover.",
  "Disable v2 pg-boss workers during Stage 1/Stage 2 publication so no concurrent Postgres writes occur before verification passes.",
  "Always acquire the migration source via SQLite's Online Backup API (never raw .db/.wal/.shm file copies) and open the snapshot strictly readonly: true.",
  "Optionally archive the verified pre-cutover Online Backup snapshot via --keep-snapshot-at <non-existing-path> as read-only forensic reference; once Postgres accepts its first production write, follow forward-recovery only (Rev 2.1 §5.2).",
];

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === code,
  );
}

function computeFileSha256(filePath: string): {
  sha256: string;
  sizeBytes: number;
  dev: number;
  ino: number;
} {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  let sizeBytes = 0;
  try {
    const stat = fs.fstatSync(fd);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
      sizeBytes += read;
    }
    return {
      sha256: hash.digest("hex"),
      sizeBytes,
      dev: stat.dev,
      ino: stat.ino,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Strict stat helper: returns `null` ONLY on `ENOENT` and fails closed on
 * permission (`EACCES`/`EPERM`) or filesystem errors (P1.1).
 */
function strictStatOrNull(filePath: string, label: string): fs.Stats | null {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      return null;
    }
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      `Unable to inspect ${label} at "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      { filePath, label },
      { cause: err },
    );
  }
}

/**
 * Validates that a snapshot destination path has NO leading/trailing whitespace
 * (preventing `better-sqlite3` `.trim()` redirection to an existing file — P0.5),
 * no control characters, does NOT already exist (rejecting files, symlinks,
 * hard-link aliases, directories, and WAL/SHM sidecars), and has a real
 * non-symlinked parent directory.
 */
export function validateSafeNewSnapshotDestination(
  snapshotPath: string,
  canonicalSourceDbPath?: string,
): string {
  if (typeof snapshotPath !== "string" || snapshotPath.length === 0) {
    throw new MigrationError(
      "INVALID_OPTIONS",
      "snapshotPath must be a valid non-empty filesystem path.",
    );
  }
  if (snapshotPath !== snapshotPath.trim()) {
    throw new MigrationError(
      "INVALID_OPTIONS",
      "snapshotPath must not have leading or trailing whitespace.",
      { snapshotPath },
    );
  }
  if (snapshotPath === ":memory:") {
    throw new MigrationError(
      "INVALID_OPTIONS",
      "snapshotPath must be a filesystem path, not ':memory:'.",
    );
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character rejection
  if (/[\u0000-\u001f\u007f]/.test(snapshotPath)) {
    throw new MigrationError(
      "INVALID_OPTIONS",
      "snapshotPath contains illegal control or null characters.",
    );
  }

  const resolvedSnapshot = path.resolve(snapshotPath);
  const leafName = path.basename(resolvedSnapshot);
  if (
    !leafName ||
    leafName === "." ||
    leafName === ".." ||
    leafName !== leafName.trim()
  ) {
    throw new MigrationError(
      "INVALID_OPTIONS",
      `Invalid snapshot filename in path "${snapshotPath}".`,
    );
  }

  const snapshotParent = path.dirname(resolvedSnapshot);
  fs.mkdirSync(snapshotParent, { recursive: true });
  const parentLstat = fs.lstatSync(snapshotParent);
  if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) {
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      `Snapshot parent directory "${snapshotParent}" must be a real directory (symlinks rejected).`,
      { snapshotParent },
    );
  }

  const canonicalParent = fs.realpathSync(snapshotParent);
  const canonicalSnapshot = path.join(canonicalParent, leafName);
  if (!isPathInsideDir(canonicalSnapshot, canonicalParent)) {
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      `Snapshot path "${snapshotPath}" escapes its parent directory.`,
      { snapshotPath },
    );
  }

  if (
    canonicalSourceDbPath &&
    canonicalSnapshot === path.resolve(canonicalSourceDbPath)
  ) {
    throw new MigrationError(
      "INVALID_OPTIONS",
      "snapshotPath must not resolve to the same file as sourceDbPath.",
    );
  }

  for (const candidate of [
    canonicalSnapshot,
    `${canonicalSnapshot}-wal`,
    `${canonicalSnapshot}-shm`,
  ]) {
    const existing = strictStatOrNull(candidate, "snapshot destination");
    if (existing !== null) {
      throw new MigrationError(
        "SNAPSHOT_ERROR",
        `Refusing to overwrite existing snapshot destination "${candidate}" (isSymlink=${String(existing.isSymbolicLink())}, isDirectory=${String(existing.isDirectory())}). Provide a fresh non-existing destination path.`,
        { destinationPath: candidate },
      );
    }
  }

  return canonicalSnapshot;
}

/**
 * Atomically publishes a verified internal snapshot file to a fresh non-existing
 * destination using `fs.linkSync` (kernel `EEXIST` if destination races into
 * existence — never overwrites!), falling back to `fs.copyFileSync(..., COPYFILE_EXCL)`
 * ONLY on cross-device `EXDEV` (P0.5).
 */
function publishSnapshotAtomically(
  internalSnapshotPath: string,
  safeDestPath: string,
): void {
  try {
    fs.linkSync(internalSnapshotPath, safeDestPath);
    return;
  } catch (err) {
    if (isErrnoCode(err, "EEXIST")) {
      throw new MigrationError(
        "SNAPSHOT_ERROR",
        `Refusing to overwrite existing snapshot destination "${safeDestPath}" (atomic link failed with EEXIST).`,
        { destinationPath: safeDestPath },
        { cause: err },
      );
    }
    if (!isErrnoCode(err, "EXDEV")) {
      throw new MigrationError(
        "SNAPSHOT_ERROR",
        `Failed to publish snapshot atomically to "${safeDestPath}": ${err instanceof Error ? err.message : String(err)}`,
        { destinationPath: safeDestPath },
        { cause: err },
      );
    }
  }

  // Cross-filesystem fallback: COPYFILE_EXCL enforces atomic O_CREAT|O_EXCL!
  try {
    fs.copyFileSync(
      internalSnapshotPath,
      safeDestPath,
      fs.constants.COPYFILE_EXCL,
    );
  } catch (err) {
    if (isErrnoCode(err, "EEXIST")) {
      throw new MigrationError(
        "SNAPSHOT_ERROR",
        `Refusing to overwrite existing snapshot destination "${safeDestPath}" (atomic copy failed with EEXIST).`,
        { destinationPath: safeDestPath },
        { cause: err },
      );
    }
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      `Failed to copy snapshot atomically to "${safeDestPath}": ${err instanceof Error ? err.message : String(err)}`,
      { destinationPath: safeDestPath },
      { cause: err },
    );
  }
}

/**
 * Inspects a source SQLite database file strictly read-only to report file
 * fingerprint, WAL/SHM presence, active-writer indicators, and Rev 2.1 §5.2
 * write-freeze guidance without modifying the source file.
 */
export function inspectSqlitePreFlight(
  sourceDbPath: string,
  options: { confirmWriteFreeze?: boolean } = {},
): SqlitePreFlightReport {
  if (!sourceDbPath || sourceDbPath === ":memory:") {
    throw new MigrationError(
      "INVALID_OPTIONS",
      "sourceDbPath must point to an existing SQLite database file on disk.",
    );
  }

  const resolved = path.resolve(sourceDbPath);
  const lstat = strictStatOrNull(resolved, "source SQLite database");
  if (!lstat) {
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      `Source SQLite database does not exist: "${resolved}".`,
      { sourceDbPath: resolved },
    );
  }

  const canonical = fs.realpathSync(resolved);
  const stat = fs.statSync(canonical);
  if (!stat.isFile()) {
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      `Source SQLite path is not a regular file: "${resolved}".`,
      { sourceDbPath: resolved, isSymlink: lstat.isSymbolicLink() },
    );
  }

  const { sha256: sourceSha256, sizeBytes: sourceBytes } =
    computeFileSha256(canonical);

  const walStat = strictStatOrNull(`${canonical}-wal`, "SQLite WAL sidecar");
  const shmStat = strictStatOrNull(`${canonical}-shm`, "SQLite SHM sidecar");
  const walFilePresent = Boolean(walStat?.isFile());
  const walFileBytes = walStat?.isFile() ? walStat.size : 0;
  const shmFilePresent = Boolean(shmStat?.isFile());

  let journalMode = "unknown";
  let roDb: Database.Database | null = null;
  try {
    roDb = new Database(canonical, { readonly: true, fileMustExist: true });
    const row = roDb.pragma("journal_mode", { simple: true });
    if (typeof row === "string" && row.trim().length > 0) {
      journalMode = row.trim().toLowerCase();
    }
  } catch (err) {
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      `Unable to open source SQLite database in readonly mode: ${err instanceof Error ? err.message : String(err)}`,
      { sourceDbPath: canonical },
      { cause: err },
    );
  } finally {
    if (roDb) {
      try {
        roDb.close();
      } catch {
        // ignore close error
      }
    }
  }

  const writeFreezeConfirmed = Boolean(options.confirmWriteFreeze);
  const activeWriterDetected = shmFilePresent || walFileBytes > 0;
  const warnings: string[] = [];

  if (walFilePresent && walFileBytes > 0) {
    warnings.push(
      writeFreezeConfirmed
        ? `Non-empty SQLite WAL sidecar detected (${walFileBytes} bytes in ${path.basename(canonical)}-wal) with explicit write-freeze confirmation; Online Backup API will capture all committed WAL frames atomically without mutating the source DB.`
        : `Uncheckpointed SQLite WAL detected (${walFileBytes} bytes in ${path.basename(canonical)}-wal). Online Backup API will capture all committed WAL frames atomically without mutating the source DB; stop active writers and confirm --confirm-write-freeze before final production cutover.`,
    );
  }
  if (shmFilePresent && !writeFreezeConfirmed) {
    warnings.push(
      `WAL shared-memory index detected (${path.basename(canonical)}-shm). Confirm legacy writers are frozen before production cutover.`,
    );
  }

  return {
    sourceDbPath: resolved,
    canonicalSourceDbPath: canonical,
    sourceBytes,
    sourceSha256,
    journalMode,
    walFilePresent,
    walFileBytes,
    shmFilePresent,
    activeWriterDetected,
    writeFreezeConfirmed,
    writeFreezeGuidance: [...WRITE_FREEZE_GUIDANCE],
    warnings,
  };
}

export interface CreateSqliteSnapshotOptions {
  /**
   * When true, enforce controlled write-freeze preflight: requires explicit
   * `confirmWriteFreeze: true` acknowledging legacy writers are stopped (P1.1).
   */
  requireWriteFreeze?: boolean;
  /**
   * Explicit operator confirmation that legacy writers have been stopped.
   */
  confirmWriteFreeze?: boolean;
}

function createOwnedTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "perca-sqlite-snap-"));
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // best-effort on non-POSIX filesystems
  }
  return dir;
}

function cleanupOwnedSnapshotFiles(
  snapshotPath: string,
  ownedTempDir: string | null,
): { cleanedUp: boolean; errors: string[] } {
  const errors: string[] = [];
  const candidates = [
    snapshotPath,
    `${snapshotPath}-wal`,
    `${snapshotPath}-shm`,
  ];

  for (const file of candidates) {
    try {
      fs.rmSync(file, { force: true });
    } catch (err) {
      errors.push(
        `Failed to remove "${file}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // P0.5: NEVER recursively delete a caller-supplied directory — ONLY an internally-created mkdtempSync dir!
  if (ownedTempDir) {
    try {
      fs.rmSync(ownedTempDir, { recursive: true, force: true });
    } catch (err) {
      errors.push(
        `Failed to remove owned temp dir "${ownedTempDir}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const snapshotStillExists = fs.existsSync(snapshotPath);
  const ownedDirStillExists = ownedTempDir
    ? fs.existsSync(ownedTempDir)
    : false;
  if (snapshotStillExists) {
    errors.push(`Snapshot file still exists after cleanup: "${snapshotPath}".`);
  }
  if (ownedDirStillExists) {
    errors.push(
      `Owned temp directory still exists after cleanup: "${ownedTempDir}".`,
    );
  }

  return {
    cleanedUp:
      errors.length === 0 && !snapshotStillExists && !ownedDirStillExists,
    errors,
  };
}

/**
 * Runs SQLite Online Backup API into a brand-new unique file inside an
 * internally owned `0700` `mkdtempSync` directory and verifies
 * `PRAGMA integrity_check === "ok"` strictly readonly (P0.5).
 */
async function createVerifiedInternalSnapshot(
  sourceDbPath: string,
  options: CreateSqliteSnapshotOptions = {},
): Promise<{
  internalSnapshotPath: string;
  ownedTempDir: string;
  snapshotBytes: number;
  integrityCheck: string;
  preflight: SqlitePreFlightReport;
}> {
  const preflight = inspectSqlitePreFlight(sourceDbPath, {
    confirmWriteFreeze: options.confirmWriteFreeze,
  });

  if (options.requireWriteFreeze && !options.confirmWriteFreeze) {
    const reason = preflight.activeWriterDetected
      ? `active SQLite WAL/SHM sidecars are present (walBytes=${preflight.walFileBytes}, shmPresent=${String(preflight.shmFilePresent)})`
      : "explicit --confirm-write-freeze acknowledgement was not provided";
    throw new MigrationError(
      "ACTIVE_WRITER_DETECTED",
      `Refusing cutover under --require-write-freeze because ${reason}. Freeze legacy writers and pass --confirm-write-freeze.`,
      {
        sourceDbPath: preflight.canonicalSourceDbPath,
        walFileBytes: preflight.walFileBytes,
        shmFilePresent: preflight.shmFilePresent,
        writeFreezeGuidance: preflight.writeFreezeGuidance,
      },
    );
  }

  const ownedTempDir = createOwnedTempDir();
  const internalSnapshotPath = path.join(
    ownedTempDir,
    `snapshot-${crypto.randomUUID()}.sqlite`,
  );
  const sourceStat = fs.statSync(preflight.canonicalSourceDbPath);

  let sourceHandle: Database.Database | null = null;
  try {
    sourceHandle = new Database(preflight.canonicalSourceDbPath, {
      readonly: true,
      fileMustExist: true,
    });
    await sourceHandle.backup(internalSnapshotPath);
  } catch (err) {
    cleanupOwnedSnapshotFiles(internalSnapshotPath, ownedTempDir);
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      `SQLite Online Backup API snapshot failed: ${err instanceof Error ? err.message : String(err)}`,
      {
        sourceDbPath: preflight.canonicalSourceDbPath,
        snapshotPath: internalSnapshotPath,
      },
      { cause: err },
    );
  } finally {
    if (sourceHandle) {
      try {
        sourceHandle.close();
      } catch {
        // ignore close error
      }
    }
  }

  const createdLstat = fs.lstatSync(internalSnapshotPath);
  if (
    createdLstat.isSymbolicLink() ||
    !createdLstat.isFile() ||
    (createdLstat.dev === sourceStat.dev && createdLstat.ino === sourceStat.ino)
  ) {
    cleanupOwnedSnapshotFiles(internalSnapshotPath, ownedTempDir);
    throw new MigrationError(
      "SNAPSHOT_ERROR",
      "Created snapshot failed distinct regular-file verification.",
      { snapshotPath: internalSnapshotPath },
    );
  }

  let verifyHandle: Database.Database | null = null;
  let integrityCheck = "";
  try {
    verifyHandle = new Database(internalSnapshotPath, {
      readonly: true,
      fileMustExist: true,
    });
    const rows = verifyHandle.pragma("integrity_check") as Array<{
      integrity_check?: string;
    }>;
    const messages = rows
      .map((r) => String(r.integrity_check ?? "").trim())
      .filter(Boolean);
    integrityCheck = messages.join("; ");
    if (messages.length !== 1 || messages[0] !== "ok") {
      throw new MigrationError(
        "INTEGRITY_ERROR",
        `SQLite snapshot failed PRAGMA integrity_check: ${integrityCheck || "empty result"}`,
        { snapshotPath: internalSnapshotPath, messages },
      );
    }
  } catch (err) {
    cleanupOwnedSnapshotFiles(internalSnapshotPath, ownedTempDir);
    if (err instanceof MigrationError) {
      throw err;
    }
    throw new MigrationError(
      "INTEGRITY_ERROR",
      `Unable to verify SQLite snapshot integrity: ${err instanceof Error ? err.message : String(err)}`,
      { snapshotPath: internalSnapshotPath },
      { cause: err },
    );
  } finally {
    if (verifyHandle) {
      try {
        verifyHandle.close();
      } catch {
        // ignore
      }
    }
  }

  return {
    internalSnapshotPath,
    ownedTempDir,
    snapshotBytes: createdLstat.size,
    integrityCheck,
    preflight,
  };
}

/**
 * Creates a self-consistent, WAL-merged SQLite snapshot at a fresh non-existing
 * `snapshotPath` using SQLite's Online Backup API into an internal `0700` temp
 * directory followed by atomic `fs.linkSync` (or `COPYFILE_EXCL` across devices)
 * publication — eliminating check-then-backup overwrite races and rejecting
 * whitespace-padded destinations (P0.5).
 *
 * `cleanup()` deletes ONLY the published snapshot file(s) and NEVER deletes any
 * caller-supplied parent directory.
 */
export async function createSqliteOnlineBackupSnapshot(
  sourceDbPath: string,
  snapshotPath: string,
  options: CreateSqliteSnapshotOptions = {},
): Promise<SqliteSnapshotHandle> {
  // Validate destination up-front (rejects whitespace-trimmed collisions, existing files, symlinks)
  const preflightCheck = inspectSqlitePreFlight(sourceDbPath, {
    confirmWriteFreeze: options.confirmWriteFreeze,
  });
  const safeDest = validateSafeNewSnapshotDestination(
    snapshotPath,
    preflightCheck.canonicalSourceDbPath,
  );

  const internal = await createVerifiedInternalSnapshot(sourceDbPath, options);
  try {
    publishSnapshotAtomically(internal.internalSnapshotPath, safeDest);
  } finally {
    cleanupOwnedSnapshotFiles(
      internal.internalSnapshotPath,
      internal.ownedTempDir,
    );
  }

  return {
    snapshotPath: safeDest,
    ownedTempDir: null,
    sourceBytes: internal.preflight.sourceBytes,
    snapshotBytes: internal.snapshotBytes,
    sourceSha256: internal.preflight.sourceSha256,
    integrityCheck: internal.integrityCheck,
    preflight: internal.preflight,
    cleanup: () => cleanupOwnedSnapshotFiles(safeDest, null),
  };
}

/**
 * Atomically publishes a verified internal snapshot to a caller-requested
 * forensic archive path (`--keep-snapshot-at`), rejecting whitespace-padded or
 * pre-existing destinations (P0.5).
 */
export function archiveVerifiedSnapshot(
  verifiedSnapshotPath: string,
  destinationPath: string,
  canonicalSourceDbPath: string,
): string {
  const safeDest = validateSafeNewSnapshotDestination(
    destinationPath,
    canonicalSourceDbPath,
  );
  publishSnapshotAtomically(verifiedSnapshotPath, safeDest);
  return safeDest;
}

/**
 * Opens an already-verified SQLite snapshot strictly `readonly: true` for
 * migration reads.
 */
export function openReadonlySqliteSnapshot(
  snapshotPath: string,
): Database.Database {
  return new Database(snapshotPath, {
    readonly: true,
    fileMustExist: true,
  });
}

/**
 * Acquires an isolated Online Backup snapshot inside an internally-owned `0700`
 * `mkdtempSync` directory, opens it strictly `readonly: true`, runs `fn`,
 * optionally archives a forensic copy atomically via `linkSync`/`COPYFILE_EXCL`,
 * closes the readonly handle, and deletes ONLY the owned temp snapshot & dir in
 * `finally` — returning an honest `tempSnapshotCleanedUp` boolean & surfacing
 * any cleanup error (P0.5).
 */
export async function withSqliteOnlineBackupSnapshot<T>(
  sourceDbPath: string,
  fn: (context: {
    sqlite: Database.Database;
    snapshot: SqliteSnapshotHandle;
  }) => Promise<T>,
  options: {
    requireWriteFreeze?: boolean;
    confirmWriteFreeze?: boolean;
    keepSnapshotAt?: string;
  } = {},
): Promise<{
  result: T;
  snapshotPath: string;
  archivedSnapshotPath: string | null;
  tempSnapshotCleanedUp: boolean;
  cleanupErrors: string[];
}> {
  // Validate forensic archive destination up-front before running snapshot work
  if (options.keepSnapshotAt !== undefined) {
    validateSafeNewSnapshotDestination(options.keepSnapshotAt, sourceDbPath);
  }

  const internal = await createVerifiedInternalSnapshot(sourceDbPath, {
    requireWriteFreeze: options.requireWriteFreeze,
    confirmWriteFreeze: options.confirmWriteFreeze,
  });

  const snapshotHandle: SqliteSnapshotHandle = {
    snapshotPath: internal.internalSnapshotPath,
    ownedTempDir: internal.ownedTempDir,
    sourceBytes: internal.preflight.sourceBytes,
    snapshotBytes: internal.snapshotBytes,
    sourceSha256: internal.preflight.sourceSha256,
    integrityCheck: internal.integrityCheck,
    preflight: internal.preflight,
    cleanup: () =>
      cleanupOwnedSnapshotFiles(
        internal.internalSnapshotPath,
        internal.ownedTempDir,
      ),
  };

  let sqlite: Database.Database | null = null;
  let archivedSnapshotPath: string | null = null;
  let tempSnapshotCleanedUp = false;
  let cleanupErrors: string[] = [];
  let cleaned = false;

  try {
    if (options.keepSnapshotAt !== undefined) {
      archivedSnapshotPath = archiveVerifiedSnapshot(
        internal.internalSnapshotPath,
        options.keepSnapshotAt,
        internal.preflight.canonicalSourceDbPath,
      );
    }

    sqlite = openReadonlySqliteSnapshot(internal.internalSnapshotPath);
    const result = await fn({ sqlite, snapshot: snapshotHandle });

    sqlite.close();
    sqlite = null;

    const cleanupOutcome = snapshotHandle.cleanup();
    cleaned = true;
    tempSnapshotCleanedUp = cleanupOutcome.cleanedUp;
    cleanupErrors = cleanupOutcome.errors;

    return {
      result,
      snapshotPath: internal.internalSnapshotPath,
      archivedSnapshotPath,
      tempSnapshotCleanedUp,
      cleanupErrors,
    };
  } finally {
    if (sqlite) {
      try {
        sqlite.close();
      } catch {
        // ignore close error on abort path
      }
    }
    if (!cleaned) {
      const cleanupOutcome = snapshotHandle.cleanup();
      tempSnapshotCleanedUp = cleanupOutcome.cleanedUp;
      cleanupErrors = cleanupOutcome.errors;
    }
  }
}
