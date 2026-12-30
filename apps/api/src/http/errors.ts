import { zValidator } from "@hono/zod-validator";
import { AgentHubError, sanitizeAgentOutput } from "@perca/core";
import type { Context, ValidationTargets } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ZodTypeAny } from "zod";
import { ZodError } from "zod";

export interface ApiErrorBody {
  error: string;
  code: string;
  details?: Record<string, unknown>;
}

export class HttpError extends Error {
  public readonly status: ContentfulStatusCode;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  constructor(
    status: ContentfulStatusCode,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isAgentSurfacePath(pathname: string): boolean {
  const normalized = pathname.trim();
  return (
    normalized === "/api/agent" ||
    normalized.startsWith("/api/agent/") ||
    normalized === "/mcp" ||
    normalized.startsWith("/mcp/")
  );
}

const POSIX_LOCAL_PATH_RE =
  /(^|[\s"'(:=,])(\/(?:Users|home|var|tmp|etc|opt|srv|root|app|mnt|Volumes|private)\/[^\s"'<>)}\],;]+)/g;
const WINDOWS_LOCAL_PATH_RE = /(^|[\s"'(:=,])([A-Za-z]:\\[^\s"'<>)}\],;]+)/g;
const SHA256_HEX_RE = /\b[a-f0-9]{64}\b/gi;

function scrubLocalPathsAndHashes(input: unknown): unknown {
  if (typeof input === "string") {
    return input
      .replace(POSIX_LOCAL_PATH_RE, "$1[REDACTED_PATH]")
      .replace(WINDOWS_LOCAL_PATH_RE, "$1[REDACTED_PATH]")
      .replace(SHA256_HEX_RE, "[REDACTED_HASH]");
  }
  if (Array.isArray(input)) {
    return input.map((item) => scrubLocalPathsAndHashes(item));
  }
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k] = scrubLocalPathsAndHashes(v);
    }
    return out;
  }
  return input;
}

export function formatErrorBody(
  body: ApiErrorBody,
  pathname: string,
): ApiErrorBody {
  if (!isAgentSurfacePath(pathname)) {
    return body;
  }
  return scrubLocalPathsAndHashes(sanitizeAgentOutput(body)) as ApiErrorBody;
}

export function jsonError(
  c: Context,
  status: ContentfulStatusCode,
  code: string,
  message: string,
  details?: Record<string, unknown>,
) {
  const body = formatErrorBody(
    details ? { error: message, code, details } : { error: message, code },
    c.req.path,
  );
  return c.json(body, status);
}

function toContentfulStatus(status: number): ContentfulStatusCode {
  if (status >= 400 && status <= 599) {
    return status as ContentfulStatusCode;
  }
  return 500;
}

export function handleAppError(err: unknown, c: Context): Response {
  if (err instanceof HttpError) {
    return jsonError(c, err.status, err.code, err.message, err.details);
  }

  if (err instanceof AgentHubError) {
    return jsonError(
      c,
      toContentfulStatus(err.httpStatus),
      err.code,
      err.message,
      err.details,
    );
  }

  if (err instanceof ZodError) {
    return jsonError(c, 400, "VALIDATION_ERROR", "Request validation failed.", {
      issues: err.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
        code: issue.code,
      })),
    });
  }

  if (err instanceof HTTPException) {
    const status = toContentfulStatus(err.status);
    const message =
      status >= 500
        ? "Internal server error."
        : err.message || "Request failed.";
    return jsonError(
      c,
      status,
      status === 400
        ? "BAD_REQUEST"
        : status === 401
          ? "UNAUTHENTICATED"
          : status === 403
            ? "FORBIDDEN"
            : status === 404
              ? "NOT_FOUND"
              : "HTTP_ERROR",
      message,
    );
  }

  if (err instanceof SyntaxError) {
    return jsonError(c, 400, "INVALID_JSON", "Invalid JSON request body.");
  }

  return jsonError(c, 500, "INTERNAL_ERROR", "Internal server error.");
}

/**
 * Shared Zod request validator built on `@hono/zod-validator` that produces
 * standardized `{ error, code: "VALIDATION_ERROR", details }` JSON errors and
 * automatically sanitizes responses on `/api/agent/**` and `/mcp`.
 */
export function validateRequest<
  Target extends keyof ValidationTargets,
  Schema extends ZodTypeAny,
>(target: Target, schema: Schema) {
  return zValidator(target, schema, (result, c) => {
    if (!result.success) {
      return jsonError(
        c,
        400,
        "VALIDATION_ERROR",
        "Request validation failed.",
        {
          issues: result.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
            code: issue.code,
          })),
        },
      );
    }
    return undefined;
  });
}
