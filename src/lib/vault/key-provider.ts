import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveDataDir } from "@/db";

export type VaultErrorCode =
  | "VAULT_KEY_MISSING"
  | "VAULT_KEY_INVALID"
  | "VAULT_KEY_IN_DATA_DIR"
  | "VAULT_KEY_SYMLINK"
  | "VAULT_KEY_INSECURE_PERMISSIONS";

export class VaultUnavailableError extends Error {
  public readonly code: VaultErrorCode;

  constructor(code: VaultErrorCode, message: string) {
    super(message);
    this.name = "VaultUnavailableError";
    this.code = code;
  }
}

export interface MasterKeyResolution {
  key: Buffer;
  source: "env:BENCHMARK_VAULT_KEY" | "file";
  filePath?: string;
  permissionWarning?: string;
}

export function getDefaultExternalKeyPath(): string {
  return path.join(os.homedir(), ".config", "marketing-benchmark", "vault.key");
}

/**
 * Canonicalizes a path via `fs.realpathSync`, safely walking up to the deepest
 * existing ancestor if the target or parent directories do not yet exist.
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
export function isPathInsideDir(candidatePath: string, dirPath: string): boolean {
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

export function parseMasterKeyMaterial(raw: string): Buffer {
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
    "Vault master key must be a 32-byte key encoded as 64 hex characters or 44-character base64 (generate with `openssl rand -hex 32`)."
  );
}

/**
 * Resolves the 32-byte AES-256-GCM master key following OWASP key separation:
 * 1. BENCHMARK_VAULT_KEY env var
 * 2. External key file strictly outside DATA_DIR (canonicalized via realpathSync,
 *    rejecting symlinks, non-regular files, paths inside DATA_DIR, and permissive POSIX modes).
 * Fails closed on any violation.
 */
export function resolveVaultMasterKey(
  options: {
    env?: Record<string, string | undefined>;
    dataDir?: string;
    defaultKeyFile?: string;
  } = {}
): MasterKeyResolution {
  const env = options.env || process.env;
  const rawDataDir = path.resolve(options.dataDir || resolveDataDir());
  const canonicalDataDir = canonicalizePathSafe(rawDataDir);

  // 1. Environment variable (standard for Coolify / production)
  const envVal = env.BENCHMARK_VAULT_KEY;
  if (envVal && envVal.trim().length > 0) {
    return {
      key: parseMasterKeyMaterial(envVal),
      source: "env:BENCHMARK_VAULT_KEY",
    };
  }

  // 2. External key file outside DATA_DIR
  const configuredFile = env.BENCHMARK_VAULT_KEY_FILE?.trim();
  const keyFile = configuredFile
    ? path.resolve(configuredFile)
    : path.resolve(options.defaultKeyFile || getDefaultExternalKeyPath());

  // Lexical AND canonical containment checks before touching the file
  const canonicalKeyFile = canonicalizePathSafe(keyFile);
  if (
    isPathInsideDir(keyFile, rawDataDir) ||
    isPathInsideDir(canonicalKeyFile, canonicalDataDir) ||
    isPathInsideDir(canonicalKeyFile, rawDataDir)
  ) {
    throw new VaultUnavailableError(
      "VAULT_KEY_IN_DATA_DIR",
      `Refusing to load vault key from "${keyFile}" because it resolves inside DATA_DIR ("${rawDataDir}"). Store the master key strictly outside DATA_DIR and backups.`
    );
  }

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(keyFile);
  } catch {
    throw new VaultUnavailableError(
      "VAULT_KEY_MISSING",
      `Vault master key is not configured. Set BENCHMARK_VAULT_KEY (e.g. \`export BENCHMARK_VAULT_KEY=$(openssl rand -hex 32)\`) or create "${keyFile}" with mode 0600. Free Layer 1 benchmark runs continue to work without a vault key.`
    );
  }

  // Reject symlinked key files outright (prevents symlink escape / TOCTOU into DATA_DIR)
  if (lstat.isSymbolicLink()) {
    let targetInsideDataDir = false;
    try {
      const realTarget = fs.realpathSync(keyFile);
      targetInsideDataDir = isPathInsideDir(realTarget, canonicalDataDir);
    } catch {
      targetInsideDataDir = false;
    }
    throw new VaultUnavailableError(
      targetInsideDataDir ? "VAULT_KEY_IN_DATA_DIR" : "VAULT_KEY_SYMLINK",
      targetInsideDataDir
        ? `Refusing to load vault key from symlink "${keyFile}" because it resolves inside DATA_DIR ("${rawDataDir}").`
        : `Refusing to load vault key from symlink "${keyFile}". Use a direct regular file with mode 0600 outside DATA_DIR.`
    );
  }

  if (!lstat.isFile()) {
    throw new VaultUnavailableError(
      "VAULT_KEY_INVALID",
      `Vault key path "${keyFile}" is not a regular file.`
    );
  }

  // Re-verify realpath after lstat (catches symlinked parent directories resolving inside DATA_DIR)
  const realKeyFile = fs.realpathSync(keyFile);
  if (isPathInsideDir(realKeyFile, canonicalDataDir)) {
    throw new VaultUnavailableError(
      "VAULT_KEY_IN_DATA_DIR",
      `Refusing to load vault key from "${keyFile}" because its canonical path "${realKeyFile}" is inside DATA_DIR ("${canonicalDataDir}").`
    );
  }

  // Fail closed on overly permissive POSIX permissions (group/world readable/writable/executable)
  if (process.platform !== "win32") {
    const mode = lstat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new VaultUnavailableError(
        "VAULT_KEY_INSECURE_PERMISSIONS",
        `Refusing to load vault key from "${keyFile}" because file permissions 0${mode.toString(8)} are too permissive (group/world access allowed). Tighten permissions with: chmod 600 "${keyFile}".`
      );
    }
  }

  const raw = fs.readFileSync(realKeyFile, "utf8");
  return {
    key: parseMasterKeyMaterial(raw),
    source: "file",
    filePath: realKeyFile,
  };
}
