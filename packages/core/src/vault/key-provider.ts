import fs from "node:fs";
import path from "node:path";

export type VaultKeyErrorCode =
  | "VAULT_KEY_MISSING"
  | "VAULT_KEY_INVALID"
  | "VAULT_KEY_IN_DATA_DIR"
  | "VAULT_KEY_SYMLINK"
  | "VAULT_KEY_INSECURE_PERMISSIONS";

export class VaultUnavailableError extends Error {
  public readonly code: VaultKeyErrorCode;
  public readonly httpStatus: number;

  constructor(code: VaultKeyErrorCode, message: string, httpStatus = 503) {
    super(message);
    this.name = "VaultUnavailableError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export type MasterKeySource =
  | "config:masterKey"
  | "env:PERCA_VAULT_KEY"
  | "env:BENCHMARK_VAULT_KEY"
  | "file";

export interface MasterKeyResolution {
  key: Buffer;
  source: MasterKeySource;
  filePath?: string;
}

export interface VaultKeyProviderOptions {
  /** Direct injected KEK (32-byte Buffer or 64-hex / 44-base64 string). */
  masterKey?: Buffer | string;
  /** Environment map; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /**
   * Effective DATA_DIR root used to enforce OWASP key separation when an
   * explicit external key file (`PERCA_VAULT_KEY_FILE` / `BENCHMARK_VAULT_KEY_FILE`)
   * is configured. Always falls back to `env.DATA_DIR ?? path.resolve("./data")`.
   */
  dataDir?: string;
}

const MAX_KEY_FILE_BYTES = 4096;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === code,
  );
}

/**
 * Canonicalizes a path via `fs.realpathSync`, walking up to the deepest
 * existing ancestor if the target does not yet exist.
 */
export function canonicalizePathSafe(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return trailingSegments.length > 0
        ? path.join(realAncestor, ...trailingSegments.reverse())
        : realAncestor;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Segment-aware containment check (immune to `..foo` prefix edge cases).
 */
export function isPathInsideDir(
  candidatePath: string,
  dirPath: string,
): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedDir = path.resolve(dirPath);
  if (resolvedCandidate === resolvedDir) return true;
  const rel = path.relative(resolvedDir, resolvedCandidate);
  if (!rel) return true;
  if (path.isAbsolute(rel)) return false;
  if (rel === "..") return false;
  if (rel.startsWith(`..${path.sep}`)) return false;
  return true;
}

function isAllowedDarwinSystemSymlink(
  candidatePath: string,
  realTarget: string,
): boolean {
  if (process.platform !== "darwin") return false;
  return (
    (candidatePath === "/var" && realTarget === "/private/var") ||
    (candidatePath === "/tmp" && realTarget === "/private/tmp") ||
    (candidatePath === "/etc" && realTarget === "/private/etc")
  );
}

/**
 * Walks every parent directory component of `keyFile` and fails closed if any
 * parent directory is a symlink (excluding macOS OS-level `/var`, `/tmp`, `/etc`
 * links to `/private/*`) or resolves inside `DATA_DIR`.
 */
function verifyParentDirectoryComponents(
  keyFile: string,
  rawDataDir: string,
  canonicalDataDir: string,
): void {
  const keyDir = path.dirname(keyFile);
  const parsed = path.parse(keyDir);
  const relativeFromRoot = keyDir.slice(parsed.root.length);
  const segments = relativeFromRoot.split(path.sep).filter(Boolean);

  let cursor = parsed.root;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT")) {
        throw new VaultUnavailableError(
          "VAULT_KEY_MISSING",
          "Configured vault key file does not exist or cannot be accessed. Set PERCA_VAULT_KEY or provide an accessible 0600 key file outside DATA_DIR.",
        );
      }
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "Unable to verify vault key parent directory containment.",
      );
    }

    if (stat.isSymbolicLink()) {
      let realTarget: string | null = null;
      try {
        realTarget = fs.realpathSync(cursor);
      } catch {
        realTarget = null;
      }

      if (realTarget && isAllowedDarwinSystemSymlink(cursor, realTarget)) {
        continue;
      }

      const pointsIntoDataDir = Boolean(
        realTarget &&
          (isPathInsideDir(realTarget, canonicalDataDir) ||
            isPathInsideDir(realTarget, rawDataDir)),
      );
      throw new VaultUnavailableError(
        pointsIntoDataDir ? "VAULT_KEY_IN_DATA_DIR" : "VAULT_KEY_SYMLINK",
        pointsIntoDataDir
          ? "Refusing to load vault key through a symlinked parent directory resolving inside DATA_DIR."
          : "Refusing to load vault key through a symlinked parent directory. Store the key file inside a non-symlinked directory outside DATA_DIR.",
      );
    }

    if (!stat.isDirectory()) {
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "Vault key parent path component is not a directory.",
      );
    }
  }
}

/**
 * Parses a 32-byte master KEK from 64 hex chars, 44-char base64, or a 32-byte Buffer.
 * Never includes the raw input in thrown error messages.
 */
export function parseMasterKeyMaterial(raw: string | Buffer): Buffer {
  if (Buffer.isBuffer(raw)) {
    if (raw.length === 32) {
      return Buffer.from(raw);
    }
    throw new VaultUnavailableError(
      "VAULT_KEY_INVALID",
      "Vault master key buffer must be exactly 32 bytes.",
    );
  }
  if (typeof raw !== "string") {
    throw new VaultUnavailableError(
      "VAULT_KEY_INVALID",
      "Vault master key must be a 32-byte key encoded as 64 hex characters or 44-character base64.",
    );
  }
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  const b64 = Buffer.from(trimmed, "base64");
  if (
    b64.length === 32 &&
    b64.toString("base64").replace(/=+$/, "") === trimmed.replace(/=+$/, "")
  ) {
    return b64;
  }
  throw new VaultUnavailableError(
    "VAULT_KEY_INVALID",
    "Vault master key must be a 32-byte key encoded as 64 hex characters or 44-character base64 (generate with `openssl rand -hex 32`).",
  );
}

/**
 * Resolves the 32-byte AES-256-GCM master KEK strictly following OWASP key separation:
 * 1. Explicit injected `options.masterKey`
 * 2. `PERCA_VAULT_KEY` environment variable (primary v2 env var)
 * 3. `BENCHMARK_VAULT_KEY` environment variable (Rev 2.1 migration compatibility)
 * 4. Explicit `PERCA_VAULT_KEY_FILE` / `BENCHMARK_VAULT_KEY_FILE` strictly outside
 *    effective `DATA_DIR` (`options.dataDir ?? env.DATA_DIR ?? path.resolve("./data")`):
 *    validates every parent directory component, opens with `O_RDONLY | O_NOFOLLOW`,
 *    verifies regular file + `0600`/`0400` permissions + inode identity on the open FD,
 *    and reads directly from that FD.
 *
 * Fails closed with `VaultUnavailableError` (never leaking raw paths or key bytes).
 */
export function resolveVaultMasterKey(
  options: VaultKeyProviderOptions = {},
): MasterKeyResolution {
  if (options.masterKey !== undefined) {
    return {
      key: parseMasterKeyMaterial(options.masterKey),
      source: "config:masterKey",
    };
  }

  const env = options.env ?? process.env;

  if (env.PERCA_VAULT_KEY !== undefined) {
    if (env.PERCA_VAULT_KEY.trim().length === 0) {
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "PERCA_VAULT_KEY is set but empty. Provide a 32-byte hex or base64 key.",
      );
    }
    return {
      key: parseMasterKeyMaterial(env.PERCA_VAULT_KEY),
      source: "env:PERCA_VAULT_KEY",
    };
  }

  if (env.BENCHMARK_VAULT_KEY !== undefined) {
    if (env.BENCHMARK_VAULT_KEY.trim().length === 0) {
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "BENCHMARK_VAULT_KEY is set but empty. Provide a 32-byte hex or base64 key.",
      );
    }
    return {
      key: parseMasterKeyMaterial(env.BENCHMARK_VAULT_KEY),
      source: "env:BENCHMARK_VAULT_KEY",
    };
  }

  const configuredFile =
    env.PERCA_VAULT_KEY_FILE?.trim() || env.BENCHMARK_VAULT_KEY_FILE?.trim();

  if (!configuredFile) {
    throw new VaultUnavailableError(
      "VAULT_KEY_MISSING",
      "Vault master key is not configured. Set PERCA_VAULT_KEY (e.g. `export PERCA_VAULT_KEY=$(openssl rand -hex 32)`). Free Layer 1 benchmark runs continue to work without a vault key.",
    );
  }

  // Mandatory effective DATA_DIR (containment check can NEVER be skipped)
  const rawDataDir = path.resolve(
    options.dataDir?.trim() || env.DATA_DIR?.trim() || path.resolve("./data"),
  );
  const canonicalDataDir = canonicalizePathSafe(rawDataDir);

  const keyFile = path.resolve(configuredFile);
  const canonicalKeyFile = canonicalizePathSafe(keyFile);

  if (
    isPathInsideDir(keyFile, rawDataDir) ||
    isPathInsideDir(canonicalKeyFile, canonicalDataDir) ||
    isPathInsideDir(canonicalKeyFile, rawDataDir)
  ) {
    throw new VaultUnavailableError(
      "VAULT_KEY_IN_DATA_DIR",
      "Refusing to load vault key from a path inside DATA_DIR. Store the master KEK in environment variables or strictly outside DATA_DIR.",
    );
  }

  // Verify every parent directory component (no symlinked parent dirs)
  verifyParentDirectoryComponents(keyFile, rawDataDir, canonicalDataDir);

  // Open target leaf atomically with O_RDONLY | O_NOFOLLOW (eliminates symlink TOCTOU)
  let fd: number;
  try {
    fd = fs.openSync(keyFile, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      throw new VaultUnavailableError(
        "VAULT_KEY_MISSING",
        "Configured vault key file does not exist or cannot be read. Set PERCA_VAULT_KEY or provide an accessible 0600 key file outside DATA_DIR.",
      );
    }
    if (isErrnoCode(err, "ELOOP")) {
      let targetInsideDataDir = false;
      try {
        const realTarget = fs.realpathSync(keyFile);
        targetInsideDataDir =
          isPathInsideDir(realTarget, canonicalDataDir) ||
          isPathInsideDir(realTarget, rawDataDir);
      } catch {
        targetInsideDataDir = false;
      }
      throw new VaultUnavailableError(
        targetInsideDataDir ? "VAULT_KEY_IN_DATA_DIR" : "VAULT_KEY_SYMLINK",
        targetInsideDataDir
          ? "Refusing to load vault key from symlink resolving inside DATA_DIR."
          : "Refusing to load vault key from a symbolic link. Use a direct regular file with mode 0600 outside DATA_DIR.",
      );
    }
    throw new VaultUnavailableError(
      "VAULT_KEY_INVALID",
      "Failed to safely open configured vault key file.",
    );
  }

  try {
    let fdStat: fs.Stats;
    try {
      fdStat = fs.fstatSync(fd);
    } catch {
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "Unable to inspect open vault key file descriptor.",
      );
    }

    if (!fdStat.isFile()) {
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "Configured vault key path is not a regular file.",
      );
    }

    if (process.platform !== "win32") {
      const mode = fdStat.mode & 0o777;
      if ((mode & 0o077) !== 0 || (mode & 0o111) !== 0) {
        throw new VaultUnavailableError(
          "VAULT_KEY_INSECURE_PERMISSIONS",
          `Refusing to load vault key file with insecure mode 0${mode.toString(8)}. Tighten permissions with chmod 600.`,
        );
      }
    }

    // Re-verify identity & canonical containment against the exact opened FD
    let postLstat: fs.Stats;
    let realKeyFile: string;
    try {
      postLstat = fs.lstatSync(keyFile);
      realKeyFile = fs.realpathSync(keyFile);
    } catch {
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "Failed to verify vault key file identity.",
      );
    }

    if (
      postLstat.isSymbolicLink() ||
      postLstat.dev !== fdStat.dev ||
      postLstat.ino !== fdStat.ino
    ) {
      throw new VaultUnavailableError(
        "VAULT_KEY_SYMLINK",
        "Vault key file changed identity or became a symbolic link during verification.",
      );
    }

    if (
      isPathInsideDir(realKeyFile, canonicalDataDir) ||
      isPathInsideDir(realKeyFile, rawDataDir)
    ) {
      throw new VaultUnavailableError(
        "VAULT_KEY_IN_DATA_DIR",
        "Refusing to load vault key whose canonical path resolves inside DATA_DIR.",
      );
    }

    if (fdStat.size <= 0 || fdStat.size > MAX_KEY_FILE_BYTES) {
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "Vault key file size is out of expected bounds.",
      );
    }

    let raw: string;
    try {
      const buf = Buffer.allocUnsafe(fdStat.size);
      let offset = 0;
      while (offset < buf.length) {
        const bytesRead = fs.readSync(
          fd,
          buf,
          offset,
          buf.length - offset,
          offset,
        );
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      raw = buf.subarray(0, offset).toString("utf8");
    } catch {
      throw new VaultUnavailableError(
        "VAULT_KEY_INVALID",
        "Failed to read configured vault key file.",
      );
    }

    return {
      key: parseMasterKeyMaterial(raw),
      source: "file",
      filePath: realKeyFile,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close failure
    }
  }
}
