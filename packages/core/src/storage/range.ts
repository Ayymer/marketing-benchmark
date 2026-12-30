import { StorageRangeError, type StorageReadResult } from "./types.js";

export interface ParsedByteRange {
  start: number;
  end: number;
}

export type ParseByteRangeOutcome =
  | { ok: true; range: ParsedByteRange | null }
  | { ok: false; error: StorageRangeError };

/**
 * Parses an HTTP single-range `Range: bytes=...` header per RFC 9110 §14.1.2.
 * Supports:
 * - `bytes=start-end` (inclusive; clamps `end` to `totalSize - 1`)
 * - `bytes=start-` (to end of representation)
 * - `bytes=-suffix` (last `suffix` bytes)
 *
 * Rejects multi-range headers (`bytes=0-1, 2-3`), unknown units, malformed
 * bounds, `totalSize <= 0`, and out-of-bounds ranges cleanly with a typed
 * `StorageRangeError` (`416 Range Not Satisfiable`).
 */
export function parseSingleByteRange(
  rangeHeader: string | null | undefined,
  totalSize: number,
): ParseByteRangeOutcome {
  if (rangeHeader === null || rangeHeader === undefined) {
    return { ok: true, range: null };
  }
  const trimmed = rangeHeader.trim();
  if (!trimmed) {
    return { ok: true, range: null };
  }

  if (!Number.isSafeInteger(totalSize) || totalSize <= 0) {
    return {
      ok: false,
      error: new StorageRangeError(
        Math.max(0, Number.isFinite(totalSize) ? Math.trunc(totalSize) : 0),
        "Cannot satisfy byte range for empty object.",
      ),
    };
  }

  // Strictly single-range `bytes=<start>-<end>` (rejects commas / multi-range)
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      error: new StorageRangeError(
        totalSize,
        `Invalid or unsupported Range header "${trimmed}" (only single byte ranges are supported).`,
      ),
    };
  }

  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";
  if (rawStart === "" && rawEnd === "") {
    return {
      ok: false,
      error: new StorageRangeError(
        totalSize,
        `Malformed byte range "${trimmed}".`,
      ),
    };
  }

  let start: number;
  let end: number;

  if (rawStart === "" && rawEnd !== "") {
    // Suffix byte range: `bytes=-N`
    const suffixLen = Number.parseInt(rawEnd, 10);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return {
        ok: false,
        error: new StorageRangeError(
          totalSize,
          `Invalid suffix byte range "${trimmed}".`,
        ),
      };
    }
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number.parseInt(rawStart, 10);
    end = rawEnd === "" ? totalSize - 1 : Number.parseInt(rawEnd, 10);

    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start >= totalSize ||
      end < start
    ) {
      return {
        ok: false,
        error: new StorageRangeError(
          totalSize,
          `Byte range "${trimmed}" is out of bounds for size ${totalSize}.`,
        ),
      };
    }

    if (end >= totalSize) {
      end = totalSize - 1;
    }
  }

  return { ok: true, range: { start, end } };
}

export function parseSingleByteRangeOrThrow(
  rangeHeader: string | null | undefined,
  totalSize: number,
): ParsedByteRange | null {
  const outcome = parseSingleByteRange(rangeHeader, totalSize);
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.range;
}

export function buildUnsatisfiableRangeResult(
  error: StorageRangeError,
): Extract<StorageReadResult, { status: 416 }> {
  return {
    status: 416,
    totalSize: error.totalSize,
    contentRange: error.contentRange,
    error,
  };
}
