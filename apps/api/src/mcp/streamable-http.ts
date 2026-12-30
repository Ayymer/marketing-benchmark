import { sanitizeAgentOutput } from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { toAgentAuthContext } from "../auth/rbac.js";
import { type AppEnv, getAppDb } from "../http/context.js";
import { formatErrorBody } from "../http/errors.js";
import { executePercheMcpTool, PERCHE_MCP_TOOLS } from "./tools.js";

export const PERCHE_SERVER_INFO = {
  name: "perca-perche",
  version: "2.0.0",
} as const;

export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export type McpSupportedProtocolVersion =
  (typeof MCP_SUPPORTED_PROTOCOL_VERSIONS)[number];

export const DEFAULT_MCP_PROTOCOL_VERSION: McpSupportedProtocolVersion =
  "2025-06-18";

export interface McpRouteDeps {
  getDb?: () => AppDb;
  /** Default allowed browser Origin derived from `appBaseUrl` when `allowedOrigins` is omitted. */
  appBaseUrl?: string;
  /** Explicit list of allowed browser Origins for the strict `Origin` header check. */
  allowedOrigins?: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSupportedProtocolVersion(
  value: string,
): value is McpSupportedProtocolVersion {
  return (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(value);
}

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "null") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin === trimmed ? parsed.origin : null;
  } catch {
    return null;
  }
}

function buildAllowedOrigins(deps: McpRouteDeps): Set<string> {
  const origins = new Set<string>();
  const sources =
    deps.allowedOrigins !== undefined
      ? deps.allowedOrigins
      : deps.appBaseUrl
        ? [deps.appBaseUrl]
        : [];
  for (const raw of sources) {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin config entries (fail closed).
    }
  }
  return origins;
}

/**
 * Evaluates an HTTP `Accept` header per MCP Streamable HTTP §6.4:
 * accepts `application/json`, `text/event-stream`, wildcard `* / *`,
 * `application/*`, `text/*`, or combined headers (ignoring `q=0` entries).
 * Returns `false` (causing `406 Not Acceptable`) ONLY when neither
 * `application/json` nor `text/event-stream` is accepted.
 */
export function isMcpAcceptHeaderAcceptable(
  acceptHeader: string | undefined | null,
): boolean {
  if (acceptHeader === undefined || acceptHeader === null) {
    return true;
  }
  const trimmed = acceptHeader.trim();
  if (!trimmed) {
    return true;
  }

  for (const rawEntry of trimmed.split(",")) {
    const entry = rawEntry.trim();
    if (!entry) continue;

    const [rawMediaType, ...rawParams] = entry.split(";");
    const mediaType = (rawMediaType ?? "").trim().toLowerCase();
    if (!mediaType) continue;

    let q = 1;
    let invalidQ = false;
    for (const rawParam of rawParams) {
      const eqIdx = rawParam.indexOf("=");
      if (eqIdx === -1) continue;
      const key = rawParam.slice(0, eqIdx).trim().toLowerCase();
      if (key !== "q") continue;
      const val = Number(rawParam.slice(eqIdx + 1).trim());
      if (!Number.isFinite(val) || val < 0 || val > 1) {
        invalidQ = true;
      } else {
        q = val;
      }
    }

    if (invalidQ || q <= 0) {
      continue;
    }

    if (
      mediaType === "application/json" ||
      mediaType === "text/event-stream" ||
      mediaType === "*/*" ||
      mediaType === "application/*" ||
      mediaType === "text/*"
    ) {
      return true;
    }
  }

  return false;
}

function isJsonContentType(
  contentTypeHeader: string | undefined | null,
): boolean {
  if (!contentTypeHeader) return false;
  const mediaType = (contentTypeHeader.split(";")[0] ?? "")
    .trim()
    .toLowerCase();
  return mediaType === "application/json";
}

function makeJsonRpcResult(id: string | number | null, result: unknown) {
  return {
    jsonrpc: "2.0" as const,
    id,
    result: sanitizeAgentOutput(result),
  };
}

function makeJsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
) {
  const safeError = formatErrorBody(
    {
      error: message,
      code: String(code),
      ...(data !== undefined ? { details: { data } } : {}),
    },
    "/mcp",
  );
  return {
    jsonrpc: "2.0" as const,
    id,
    error: {
      code,
      message: safeError.error,
      ...(safeError.details?.data !== undefined
        ? { data: safeError.details.data }
        : {}),
    },
  };
}

function jsonRpcResponse(
  payload: Record<string, unknown>,
  status: ContentfulStatusCode = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function mcpHttpError(
  status: ContentfulStatusCode,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  const body = formatErrorBody({ error: message, code }, "/mcp");
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

/**
 * Chained Hono router implementing stateless Streamable HTTP MCP (`/mcp`)
 * serving the **Perche** persona (`serverInfo: { name: "perca-perche", version: "2.0.0" }`)
 * per Rev 2.1 §6.4.
 */
export function createMcpRouter(deps: McpRouteDeps = {}) {
  const allowedOrigins = buildAllowedOrigins(deps);

  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  return new Hono<AppEnv>()
    .get("/mcp", () =>
      mcpHttpError(
        405,
        "METHOD_NOT_ALLOWED",
        "Method not allowed. Use POST /mcp for stateless Streamable HTTP JSON-RPC requests.",
        { Allow: "POST" },
      ),
    )
    .delete("/mcp", () =>
      mcpHttpError(
        405,
        "METHOD_NOT_ALLOWED",
        "Method not allowed. Use POST /mcp for stateless Streamable HTTP JSON-RPC requests.",
        { Allow: "POST" },
      ),
    )
    .post("/mcp", async (c) => {
      // 1. Require verified PAT (relying on app.ts ambiguousAuthGuard + authMiddleware on /mcp/*).
      const principal = c.get("principal");
      if (!principal) {
        return mcpHttpError(401, "UNAUTHENTICATED", "Authentication required.");
      }
      if (principal.kind !== "agent") {
        return mcpHttpError(
          403,
          "PAT_REQUIRED",
          "Streamable HTTP /mcp requires a verified Personal Access Token (Bearer prc_pat_...).",
        );
      }

      // 2. Strict Origin check: absent Origin allowed (CLI/MCP clients);
      // present Origin must strictly match configured allowedOrigins.
      const rawOrigin = c.req.header("origin");
      if (rawOrigin !== undefined) {
        const normalizedOrigin = normalizeOrigin(rawOrigin);
        if (!normalizedOrigin || !allowedOrigins.has(normalizedOrigin)) {
          return mcpHttpError(
            403,
            "FORBIDDEN_ORIGIN",
            "Request Origin is not allowed for /mcp.",
          );
        }
      }

      // 3. Validate Content-Type: application/json (allowing charset parameters).
      if (!isJsonContentType(c.req.header("content-type"))) {
        return mcpHttpError(
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Content-Type must be application/json.",
        );
      }

      // 4. Validate Accept header per MCP Streamable HTTP spec (§6.4).
      if (!isMcpAcceptHeaderAcceptable(c.req.header("accept"))) {
        return mcpHttpError(
          406,
          "NOT_ACCEPTABLE",
          "Accept header must allow application/json or text/event-stream.",
        );
      }

      // 5. Validate optional MCP-Protocol-Version header.
      const rawProtocolHeader = c.req.header("mcp-protocol-version");
      let responseProtocolHeader: string | undefined;
      if (rawProtocolHeader !== undefined) {
        const trimmedVersion = rawProtocolHeader.trim();
        if (!isSupportedProtocolVersion(trimmedVersion)) {
          return mcpHttpError(
            400,
            "UNSUPPORTED_PROTOCOL_VERSION",
            `Unsupported MCP-Protocol-Version. Supported versions: ${MCP_SUPPORTED_PROTOCOL_VERSIONS.join(", ")}.`,
          );
        }
        responseProtocolHeader = trimmedVersion;
      }

      // 6. Parse JSON-RPC 2.0 request body.
      let message: unknown;
      try {
        message = await c.req.json();
      } catch {
        return jsonRpcResponse(
          makeJsonRpcError(null, -32700, "Parse error"),
          400,
        );
      }

      if (!isPlainObject(message)) {
        return jsonRpcResponse(
          makeJsonRpcError(null, -32600, "Invalid Request"),
          400,
        );
      }

      const hasId = Object.hasOwn(message, "id");
      const rawId = hasId ? message.id : undefined;

      if (hasId) {
        const validId =
          rawId === null ||
          typeof rawId === "string" ||
          (typeof rawId === "number" && Number.isFinite(rawId));
        if (!validId) {
          return jsonRpcResponse(
            makeJsonRpcError(
              null,
              -32600,
              "Invalid Request: id must be a string, finite number, or null.",
            ),
            400,
          );
        }
      }

      const id = (hasId ? rawId : null) as string | number | null;
      const { jsonrpc, method, params } = message;

      if (jsonrpc !== "2.0" || typeof method !== "string" || !method.trim()) {
        return jsonRpcResponse(
          makeJsonRpcError(id, -32600, "Invalid Request"),
          400,
        );
      }

      const isNotification = !hasId;
      const extraHeaders: Record<string, string> = responseProtocolHeader
        ? { "MCP-Protocol-Version": responseProtocolHeader }
        : {};

      // 7. Notifications: return 202 Accepted with empty body (reject if id was supplied on known notifications).
      if (
        method === "notifications/initialized" ||
        method === "notifications/cancelled"
      ) {
        if (!isNotification) {
          return jsonRpcResponse(
            makeJsonRpcError(
              id,
              -32600,
              `Invalid Request: "${method}" is a notification and must not include an id.`,
            ),
            400,
            extraHeaders,
          );
        }
        return new Response(null, {
          status: 202,
          headers: {
            "Cache-Control": "no-store",
            ...extraHeaders,
          },
        });
      }

      if (isNotification) {
        return new Response(null, {
          status: 202,
          headers: {
            "Cache-Control": "no-store",
            ...extraHeaders,
          },
        });
      }

      // 8. Dispatch JSON-RPC 2.0 requests.
      if (method === "initialize") {
        if (params !== undefined) {
          if (!isPlainObject(params)) {
            return jsonRpcResponse(
              makeJsonRpcError(
                id,
                -32602,
                "Invalid params: initialize params must be an object.",
              ),
              200,
              extraHeaders,
            );
          }
          if (
            params.protocolVersion !== undefined &&
            (typeof params.protocolVersion !== "string" ||
              !params.protocolVersion.trim())
          ) {
            return jsonRpcResponse(
              makeJsonRpcError(
                id,
                -32602,
                "Invalid params: protocolVersion must be a non-empty string.",
              ),
              200,
              extraHeaders,
            );
          }
          if (
            params.capabilities !== undefined &&
            !isPlainObject(params.capabilities)
          ) {
            return jsonRpcResponse(
              makeJsonRpcError(
                id,
                -32602,
                "Invalid params: capabilities must be an object.",
              ),
              200,
              extraHeaders,
            );
          }
          if (
            params.clientInfo !== undefined &&
            !isPlainObject(params.clientInfo)
          ) {
            return jsonRpcResponse(
              makeJsonRpcError(
                id,
                -32602,
                "Invalid params: clientInfo must be an object.",
              ),
              200,
              extraHeaders,
            );
          }
        }

        const requestedVersion =
          isPlainObject(params) && typeof params.protocolVersion === "string"
            ? params.protocolVersion.trim()
            : DEFAULT_MCP_PROTOCOL_VERSION;
        const negotiatedVersion = isSupportedProtocolVersion(requestedVersion)
          ? requestedVersion
          : DEFAULT_MCP_PROTOCOL_VERSION;

        return jsonRpcResponse(
          makeJsonRpcResult(id, {
            protocolVersion: negotiatedVersion,
            capabilities: {
              tools: {
                listChanged: false,
              },
            },
            serverInfo: PERCHE_SERVER_INFO,
          }),
          200,
          { "MCP-Protocol-Version": negotiatedVersion },
        );
      }

      if (method === "ping") {
        return jsonRpcResponse(makeJsonRpcResult(id, {}), 200, extraHeaders);
      }

      if (method === "tools/list") {
        return jsonRpcResponse(
          makeJsonRpcResult(id, { tools: PERCHE_MCP_TOOLS }),
          200,
          extraHeaders,
        );
      }

      if (method === "tools/call") {
        if (
          !isPlainObject(params) ||
          typeof params.name !== "string" ||
          !params.name.trim()
        ) {
          return jsonRpcResponse(
            makeJsonRpcError(id, -32602, "Invalid params: missing tool name."),
            200,
            extraHeaders,
          );
        }
        if (
          params.arguments !== undefined &&
          !isPlainObject(params.arguments)
        ) {
          return jsonRpcResponse(
            makeJsonRpcError(
              id,
              -32602,
              "Invalid params: tool arguments must be an object.",
            ),
            200,
            extraHeaders,
          );
        }

        const db = resolveDb(c);
        const authCtx = toAgentAuthContext(principal);

        try {
          const outcome = await executePercheMcpTool(
            db,
            authCtx,
            params.name.trim(),
            params.arguments ?? {},
          );
          if (!outcome.ok && outcome.kind === "protocol") {
            return jsonRpcResponse(
              makeJsonRpcError(id, outcome.code, outcome.message, outcome.data),
              200,
              extraHeaders,
            );
          }
          return jsonRpcResponse(
            makeJsonRpcResult(id, outcome.result),
            200,
            extraHeaders,
          );
        } catch (err) {
          return jsonRpcResponse(
            makeJsonRpcError(
              id,
              -32603,
              err instanceof Error ? err.message : "Tool execution failed.",
            ),
            200,
            extraHeaders,
          );
        }
      }

      return jsonRpcResponse(
        makeJsonRpcError(id, -32601, `Method not found: ${method}`),
        200,
        extraHeaders,
      );
    });
}

export type McpRouterType = ReturnType<typeof createMcpRouter>;
