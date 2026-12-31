export const PG_SQLSTATE = {
  NOT_NULL_VIOLATION: "23502",
  FOREIGN_KEY_VIOLATION: "23503",
  UNIQUE_VIOLATION: "23505",
  CHECK_VIOLATION: "23514",
  SERIALIZATION_FAILURE: "40001",
  DEADLOCK_DETECTED: "40P01",
} as const;

const PG_SQLSTATE_RE = /^[0-9A-Z]{5}$/;

interface PgErrorShape {
  code?: unknown;
  constraint?: unknown;
  cause?: unknown;
}

const MAX_ERROR_CAUSE_DEPTH = 6;

function findPgError(error: unknown): PgErrorShape | null {
  let current: unknown = error;
  const visited = new Set<unknown>();

  for (let depth = 0; depth < MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (!current || typeof current !== "object" || visited.has(current)) {
      return null;
    }
    visited.add(current);
    const candidate = current as PgErrorShape;
    if (
      typeof candidate.code === "string" &&
      PG_SQLSTATE_RE.test(candidate.code)
    ) {
      return candidate;
    }
    current = candidate.cause;
  }

  return null;
}

export function getPgErrorCode(error: unknown): string | null {
  const pgErr = findPgError(error);
  return typeof pgErr?.code === "string" ? pgErr.code : null;
}

export function getPgConstraintName(error: unknown): string | null {
  const pgErr = findPgError(error);
  return typeof pgErr?.constraint === "string" ? pgErr.constraint : null;
}

function matchesPgState(
  error: unknown,
  sqlstate: string,
  constraintName?: string,
): boolean {
  const pgErr = findPgError(error);
  if (!pgErr || pgErr.code !== sqlstate) {
    return false;
  }
  if (constraintName !== undefined) {
    return pgErr.constraint === constraintName;
  }
  return true;
}

export function isPgUniqueViolation(
  error: unknown,
  constraintName?: string,
): boolean {
  return matchesPgState(error, PG_SQLSTATE.UNIQUE_VIOLATION, constraintName);
}

export function isPgForeignKeyViolation(
  error: unknown,
  constraintName?: string,
): boolean {
  return matchesPgState(
    error,
    PG_SQLSTATE.FOREIGN_KEY_VIOLATION,
    constraintName,
  );
}

export function isPgCheckViolation(
  error: unknown,
  constraintName?: string,
): boolean {
  return matchesPgState(error, PG_SQLSTATE.CHECK_VIOLATION, constraintName);
}

export function isPgNotNullViolation(error: unknown): boolean {
  return matchesPgState(error, PG_SQLSTATE.NOT_NULL_VIOLATION);
}
