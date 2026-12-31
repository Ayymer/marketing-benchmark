import path from "node:path";
import {
  type StorageGetOptions,
  type StorageHeadResult,
  type StorageProvider,
  type StoragePutInput,
  StorageRangeError,
  type StorageReadResult,
} from "../ports/index.js";

export {
  type StorageGetOptions,
  type StorageHeadResult,
  type StorageProvider,
  type StoragePutInput,
  StorageRangeError,
  type StorageReadResult,
};

export type StorageSecurityErrorCode = "PATH_TRAVERSAL" | "INVALID_KEY";

export class StorageSecurityError extends Error {
  public readonly code: StorageSecurityErrorCode;
  public readonly httpStatus = 400 as const;

  constructor(code: StorageSecurityErrorCode, message: string) {
    super(message);
    this.name = "StorageSecurityError";
    this.code = code;
  }
}

export class StorageConfigError extends Error {
  public readonly code = "STORAGE_CONFIG_INVALID" as const;
  public readonly httpStatus = 500 as const;

  constructor(message: string) {
    super(message);
    this.name = "StorageConfigError";
  }
}

export const INTERNAL_META_DIR_NAME = ".perca-meta";
export const INTERNAL_TMP_PREFIX = ".perca-tmp-";

/**
 * Strictly validates a normalized POSIX-style storage object key.
 * Rejects empty keys, null bytes, control chars, backslashes, absolute paths,
 * drive prefixes, `.` / `..` traversal segments, duplicate slashes, and
 * reserved internal metadata/temp directory names.
 */
export function validateStorageObjectKey(rawKey: string): string[] {
  if (
    typeof rawKey !== "string" ||
    rawKey.length === 0 ||
    rawKey.length > 1024
  ) {
    throw new StorageSecurityError(
      "INVALID_KEY",
      "Storage object key must be a non-empty string (max 1024 chars).",
    );
  }

  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character rejection
  if (/[\u0000-\u001f\u007f]/.test(rawKey)) {
    throw new StorageSecurityError(
      "PATH_TRAVERSAL",
      "Storage object key contains illegal control or null characters.",
    );
  }

  if (
    rawKey.includes("\\") ||
    rawKey.startsWith("/") ||
    rawKey.endsWith("/") ||
    path.isAbsolute(rawKey) ||
    /^[A-Za-z]:/.test(rawKey)
  ) {
    throw new StorageSecurityError(
      "PATH_TRAVERSAL",
      "Storage object key must be a relative POSIX key without backslashes or leading/trailing slashes.",
    );
  }

  const segments = rawKey.split("/");
  for (const segment of segments) {
    if (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment === INTERNAL_META_DIR_NAME ||
      segment.startsWith(INTERNAL_TMP_PREFIX)
    ) {
      throw new StorageSecurityError(
        "PATH_TRAVERSAL",
        `Storage object key contains disallowed segment "${segment}".`,
      );
    }
  }

  return segments;
}

export function createAbortError(message = "Storage operation aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}
