function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function matchFallbackShape<T>(
  candidate: unknown,
  fallback: T,
  validate?: (candidate: unknown) => candidate is T,
): T {
  if (validate) {
    return validate(candidate) ? candidate : fallback;
  }

  if (Array.isArray(fallback)) {
    return Array.isArray(candidate) ? (candidate as T) : fallback;
  }

  if (isPlainRecord(fallback)) {
    return isPlainRecord(candidate) ? (candidate as T) : fallback;
  }

  if (typeof fallback === "string") {
    return typeof candidate === "string" ? (candidate as T) : fallback;
  }

  if (typeof fallback === "boolean") {
    return typeof candidate === "boolean" ? (candidate as T) : fallback;
  }

  if (typeof fallback === "number") {
    return typeof candidate === "number" && !Number.isNaN(candidate)
      ? (candidate as T)
      : fallback;
  }

  return candidate as T;
}

/**
 * Safely reads an already-decoded Postgres `jsonb` value returned by Drizzle/pg.
 * Does NOT call `JSON.parse()` on strings, so plain string JSONB values like
 * `"false"` or `"42"` are never coerced into booleans or numbers.
 */
export function readJsonb<T>(
  value: unknown,
  fallback: T,
  validate?: (candidate: unknown) => candidate is T,
): T {
  if (value === null || value === undefined) {
    return fallback;
  }
  return matchFallbackShape(value, fallback, validate);
}

/**
 * Explicitly parses a JSON-encoded text string (for canonical `text` columns like
 * `approval_tokens.uncached_targets_json` or SQLite migration inputs) without
 * throwing on malformed payloads.
 */
export function parseJsonText<T>(
  value: string | null | undefined,
  fallback: T,
  validate?: (candidate: unknown) => candidate is T,
): T {
  if (typeof value !== "string") {
    return fallback;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return fallback;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return fallback;
  }
  if (parsed === null || parsed === undefined) {
    return fallback;
  }
  return matchFallbackShape(parsed, fallback, validate);
}

/**
 * Formats a timestamp (`Date`, ISO string with any offset/microseconds, or epoch ms)
 * into canonical UTC millisecond ISO-8601 (`YYYY-MM-DDTHH:mm:ss.sssZ`), preventing
 * Postgres `+00:00` or microsecond formatting drift in hashes and API payloads.
 */
export function toCanonicalUtcMsIso(input: Date | string | number): string {
  const date = input instanceof Date ? input : new Date(input);
  const timeMs = date.getTime();
  if (Number.isNaN(timeMs)) {
    throw new RangeError(
      `Invalid timestamp passed to toCanonicalUtcMsIso: ${String(input)}`,
    );
  }
  return new Date(timeMs).toISOString();
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (value instanceof Date) {
    return toCanonicalUtcMsIso(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainRecord(value)) {
    // Use a null-prototype object so own "__proto__" keys are preserved as real
    // own data properties and never dropped or mutated on Object.prototype.
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministic sorted-key JSON serializer for v2 fingerprints and approval hashes.
 */
export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}
