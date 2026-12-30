#!/usr/bin/env node
/**
 * Marketing Benchmark — Portable Local MCP Server (stdio JSON-RPC 2.0)
 *
 * Zero external dependencies. Talks strictly to the local Marketing Benchmark
 * HTTP API configured by BENCHMARK_API_URL (default: http://localhost:3000).
 *
 * Exposed tools:
 *  - list_projects
 *  - get_brand_context
 *  - list_library_items
 *  - submit_cited_draft
 */

import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export const SERVER_INFO = {
  name: "marketing-benchmark-mcp",
  version: "1.0.0",
};

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

export const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
export const DEFAULT_API_URL = "http://localhost:3000";

export const MCP_TOOLS = [
  {
    name: "list_projects",
    description:
      "List all Marketing Benchmark projects and their brands (public metadata only; zero secrets or vault tokens).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_brand_context",
    description:
      "Fetch a read-only structured evidence bundle for a brand across Branding (including snapshotFingerprint and evidenceIndex), Offers, Multi-Channel Campaigns summary, External Comms, Security/Incidents, Tarifs, and Client Pool. Strictly zero secrets.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Project ID from list_projects.",
        },
        brandId: {
          type: "string",
          description: "Brand ID from list_projects.",
        },
      },
      required: ["projectId", "brandId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_library_items",
    description:
      "List curated External Comms or Security & Incidents library items for a brand with optional status, category, sentiment, or severity filters.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Project ID.",
        },
        brandId: {
          type: "string",
          description: "Brand ID.",
        },
        library: {
          type: "string",
          enum: ["external_comms", "security_incidents"],
          description: "Target curated library.",
        },
        status: {
          type: "string",
          enum: ["draft", "published", "archived"],
          description: "Optional status filter.",
        },
        category: {
          type: "string",
          description:
            "Optional category filter (external_comms: press|comparison_site|sponsored|partnership|social|other; security_incidents: outage|regulator_sanction|data_breach|crisis_press|complaint_spike|trust_posture|other).",
        },
        sentiment: {
          type: "string",
          enum: ["positive", "neutral", "negative"],
          description: "Optional sentiment filter (external_comms only).",
        },
        severity: {
          type: "string",
          enum: ["low", "medium", "high", "critical"],
          description: "Optional severity filter (security_incidents only).",
        },
      },
      required: ["projectId", "brandId", "library"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_cited_draft",
    description:
      "Submit a cited reviewable draft for a brand targeting external_comms, security_incidents, offer, branding, brand_activation, tarif, or client_pool. Mandatory citations are enforced and human-locked items/fields can never be overwritten.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Project ID.",
        },
        brandId: {
          type: "string",
          description: "Brand ID.",
        },
        target: {
          type: "string",
          enum: [
            "external_comms",
            "security_incidents",
            "offer",
            "branding",
            "brand_activation",
            "tarif",
            "client_pool",
          ],
          description: "Workspace domain to create or update a draft in.",
        },
        sourceAgent: {
          type: "string",
          description: "Optional identifier of the calling agent/client.",
        },
        itemId: {
          type: "string",
          description:
            "Optional existing item ID for updating an unlocked external_comms or security_incidents draft.",
        },
        offerId: {
          type: "string",
          description:
            "Optional existing draft offer ID for updating unlocked fields.",
        },
        campaignId: {
          type: "string",
          description:
            "Optional existing unlocked draft campaign ID for updating a brand_activation draft.",
        },
        scheduleId: {
          type: "string",
          description:
            "Optional existing fee schedule ID for updating an unlocked tarif draft.",
        },
        payload: {
          type: "object",
          description:
            "Target-specific draft fields (e.g. title/category/summary/sentiment for external_comms; title/category/severity/summary for security_incidents; title/priceSummary/conditions for offer; baseSnapshotFingerprint/proposedProfile for branding; name/channel/confidenceScore/keyMessage for brand_activation; offerName/CCSF fees/frontDoorHook/baseSnapshotFingerprint for tarif; confidence/personaMix/segmentSignals/baseSnapshotFingerprint for client_pool).",
        },
        citations: {
          type: "array",
          minItems: 1,
          description:
            "Mandatory source citations backing the draft (each with label and http/https url; branding citations also require field and evidenceRef).",
          items: {
            type: "object",
          },
        },
      },
      required: ["projectId", "brandId", "target", "payload", "citations"],
      additionalProperties: false,
    },
  },
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isLoopbackHost(hostname) {
  const normalized = String(hostname || "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function resolveApiKey(options = {}) {
  if (options.apiKey !== undefined) {
    return typeof options.apiKey === "string" ? options.apiKey.trim() : "";
  }
  const env = options.env ?? process.env;
  return (env.PERCA_API_KEY?.trim() || env.BENCHMARK_API_KEY?.trim() || "");
}

export function normalizeApiBaseUrl(rawUrl, options = {}) {
  const candidate = String(rawUrl || DEFAULT_API_URL).trim() || DEFAULT_API_URL;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid BENCHMARK_API_URL: "${candidate}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `BENCHMARK_API_URL must use http:// or https:// (got ${parsed.protocol})`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("BENCHMARK_API_URL must not contain embedded credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "BENCHMARK_API_URL must not contain query strings or URL fragments.",
    );
  }
  const isLoopback = isLoopbackHost(parsed.hostname);
  const apiKey = resolveApiKey(options);
  if (!isLoopback && apiKey && parsed.protocol !== "https:") {
    throw new Error(
      `Refusing to send API key over plaintext ${parsed.protocol}// to non-loopback host "${parsed.hostname}". Use https:// when PERCA_API_KEY or BENCHMARK_API_KEY is configured for a remote origin.`,
    );
  }
  const allowRemote =
    options.allowRemote !== undefined
      ? Boolean(options.allowRemote)
      : process.env.BENCHMARK_ALLOW_REMOTE === "1";
  if (!allowRemote && !isLoopback) {
    throw new Error(
      `BENCHMARK_API_URL host "${parsed.hostname}" is not a loopback address. Set BENCHMARK_ALLOW_REMOTE=1 to explicitly allow remote origins.`,
    );
  }
  return parsed.href.replace(/\/+$/, "");
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id === undefined ? null : id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function requireNonEmptyString(args, field) {
  const val = args && typeof args[field] === "string" ? args[field].trim() : "";
  if (!val) {
    const err = new Error(`Missing required string argument "${field}".`);
    err.jsonRpcCode = -32602;
    throw err;
  }
  return val;
}

async function callBenchmarkApi(apiBaseUrl, fetchImpl, routePath, options = {}) {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? 30_000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";

  try {
    const res = await fetchImpl(`${apiBaseUrl}${routePath}`, {
      method: options.method || "GET",
      redirect: "error",
      headers: {
        accept: "application/json",
        ...(options.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
        ...(apiKey
          ? { authorization: `Bearer ${apiKey}` }
          : { "x-benchmark-actor": "agent" }),
      },
      ...(options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
      signal: controller.signal,
    });

    const rawText = await res.text();
    let parsedBody = null;
    if (rawText) {
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        parsedBody = { raw: rawText };
      }
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        body: parsedBody || { error: `HTTP ${res.status}` },
      };
    }

    return {
      ok: true,
      status: res.status,
      body: parsedBody ?? {},
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to reach local Benchmark API";
    return {
      ok: false,
      status: 0,
      body: {
        error: `Could not reach Marketing Benchmark API at ${apiBaseUrl}: ${message}`,
        code: "UPSTREAM_UNREACHABLE",
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export function createMcpHandler(options = {}) {
  const apiKey = resolveApiKey(options);
  const apiBaseUrl = normalizeApiBaseUrl(
    options.apiUrl ?? process.env.BENCHMARK_API_URL ?? DEFAULT_API_URL,
    { allowRemote: options.allowRemote, apiKey },
  );
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function executeTool(name, rawArgs) {
    const args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? rawArgs
        : {};

    if (name === "list_projects") {
      return callBenchmarkApi(apiBaseUrl, fetchImpl, "/api/agent/projects", {
        apiKey,
      });
    }

    if (name === "get_brand_context") {
      const projectId = requireNonEmptyString(args, "projectId");
      const brandId = requireNonEmptyString(args, "brandId");
      return callBenchmarkApi(
        apiBaseUrl,
        fetchImpl,
        `/api/agent/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/context`,
        { apiKey },
      );
    }

    if (name === "list_library_items") {
      const projectId = requireNonEmptyString(args, "projectId");
      const brandId = requireNonEmptyString(args, "brandId");
      const library = requireNonEmptyString(args, "library");

      if (library !== "external_comms" && library !== "security_incidents") {
        const err = new Error(
          'Argument "library" must be "external_comms" or "security_incidents".',
        );
        err.jsonRpcCode = -32602;
        throw err;
      }

      const params = new URLSearchParams();
      if (typeof args.status === "string" && args.status.trim()) {
        params.set("status", args.status.trim());
      }
      if (typeof args.category === "string" && args.category.trim()) {
        params.set("category", args.category.trim());
      }
      if (
        library === "external_comms" &&
        typeof args.sentiment === "string" &&
        args.sentiment.trim()
      ) {
        params.set("sentiment", args.sentiment.trim());
      }
      if (
        library === "security_incidents" &&
        typeof args.severity === "string" &&
        args.severity.trim()
      ) {
        params.set("severity", args.severity.trim());
      }
      const query = params.toString();
      const routePath = `/api/agent/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/libraries/${encodeURIComponent(library)}${query ? `?${query}` : ""}`;
      return callBenchmarkApi(apiBaseUrl, fetchImpl, routePath, { apiKey });
    }

    if (name === "submit_cited_draft") {
      const projectId = requireNonEmptyString(args, "projectId");
      const brandId = requireNonEmptyString(args, "brandId");
      const target = requireNonEmptyString(args, "target");
      if (
        ![
          "external_comms",
          "security_incidents",
          "offer",
          "branding",
          "brand_activation",
          "tarif",
          "client_pool",
        ].includes(target)
      ) {
        const err = new Error(
          'Argument "target" must be one of: external_comms, security_incidents, offer, branding, brand_activation, tarif, client_pool.'
        );
        err.jsonRpcCode = -32602;
        throw err;
      }
      if (
        !args.payload ||
        typeof args.payload !== "object" ||
        Array.isArray(args.payload)
      ) {
        const err = new Error('Missing required object argument "payload".');
        err.jsonRpcCode = -32602;
        throw err;
      }

      const body = {
        target,
        ...(typeof args.sourceAgent === "string" && args.sourceAgent.trim()
          ? { sourceAgent: args.sourceAgent.trim() }
          : { sourceAgent: "mcp-client" }),
        ...(typeof args.itemId === "string" && args.itemId.trim()
          ? { itemId: args.itemId.trim() }
          : {}),
        ...(typeof args.offerId === "string" && args.offerId.trim()
          ? { offerId: args.offerId.trim() }
          : {}),
        ...(typeof args.campaignId === "string" && args.campaignId.trim()
          ? { campaignId: args.campaignId.trim() }
          : {}),
        ...(typeof args.scheduleId === "string" && args.scheduleId.trim()
          ? { scheduleId: args.scheduleId.trim() }
          : {}),
        payload: args.payload,
        citations: Array.isArray(args.citations) ? args.citations : [],
      };

      return callBenchmarkApi(
        apiBaseUrl,
        fetchImpl,
        `/api/agent/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brandId)}/drafts`,
        { method: "POST", body, apiKey },
      );
    }

    const err = new Error(`Unknown tool: "${name}"`);
    err.jsonRpcCode = -32602;
    throw err;
  }

  async function handleMessage(message) {
    if (!isPlainObject(message)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    const id = hasId ? message.id : undefined;

    if (hasId) {
      const validId =
        id === null ||
        typeof id === "string" ||
        (typeof id === "number" && Number.isFinite(id));
      if (!validId) {
        return jsonRpcError(
          null,
          -32600,
          "Invalid Request: id must be a string, finite number, or null."
        );
      }
    }

    const { jsonrpc, method, params } = message;
    if (jsonrpc !== "2.0" || typeof method !== "string" || !method) {
      return jsonRpcError(hasId ? id : null, -32600, "Invalid Request");
    }

    // Notifications (no `id` property) MUST NOT receive a JSON-RPC response
    const isNotification = !hasId;

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      if (!isNotification) {
        return jsonRpcError(
          id,
          -32600,
          `Invalid Request: "${method}" is a notification and must not include an id.`
        );
      }
      return null;
    }

    if (method === "initialize") {
      if (params !== undefined) {
        if (!isPlainObject(params)) {
          if (isNotification) return null;
          return jsonRpcError(id, -32602, "Invalid params: initialize params must be an object.");
        }
        if (
          params.protocolVersion !== undefined &&
          (typeof params.protocolVersion !== "string" || !params.protocolVersion.trim())
        ) {
          if (isNotification) return null;
          return jsonRpcError(
            id,
            -32602,
            "Invalid params: protocolVersion must be a non-empty string."
          );
        }
        if (params.capabilities !== undefined && !isPlainObject(params.capabilities)) {
          if (isNotification) return null;
          return jsonRpcError(
            id,
            -32602,
            "Invalid params: capabilities must be an object."
          );
        }
        if (params.clientInfo !== undefined && !isPlainObject(params.clientInfo)) {
          if (isNotification) return null;
          return jsonRpcError(
            id,
            -32602,
            "Invalid params: clientInfo must be an object."
          );
        }
      }

      const requested =
        isPlainObject(params) && typeof params.protocolVersion === "string"
          ? params.protocolVersion.trim()
          : DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      if (isNotification) return null;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === "ping") {
      if (isNotification) return null;
      return jsonRpcResult(id, {});
    }

    if (method === "tools/list") {
      if (isNotification) return null;
      return jsonRpcResult(id, { tools: MCP_TOOLS });
    }

    if (method === "tools/call") {
      if (isNotification) return null;
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
        return jsonRpcError(id, -32602, "Invalid params: missing tool name.");
      }
      if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
        return jsonRpcError(id, -32602, "Invalid params: tool arguments must be an object.");
      }

      try {
        const apiRes = await executeTool(params.name, params.arguments);
        if (!apiRes.ok) {
          return jsonRpcResult(id, {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    status: apiRes.status,
                    ...apiRes.body,
                  },
                  null,
                  2
                ),
              },
            ],
            isError: true,
          });
        }

        return jsonRpcResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify(apiRes.body, null, 2),
            },
          ],
          structuredContent: apiRes.body,
          isError: false,
        });
      } catch (err) {
        const code =
          err && typeof err === "object" && "jsonRpcCode" in err
            ? err.jsonRpcCode
            : -32603;
        const msg = err instanceof Error ? err.message : "Tool execution failed";
        return jsonRpcError(id, code, msg);
      }
    }

    if (isNotification) {
      return null;
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return {
    apiBaseUrl,
    handleMessage,
  };
}

export function startStdioServer(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const handler = createMcpHandler(options);

  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
  });

  // Serialize message handling so responses remain ordered cleanly
  let chain = Promise.resolve();

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    chain = chain.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        output.write(
          `${JSON.stringify(jsonRpcError(null, -32700, "Parse error"))}\n`
        );
        return;
      }

      const response = await handler.handleMessage(parsed);
      if (response !== null) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    });
  });

  return { rl, handler };
}

const isMain =
  typeof process.argv[1] === "string" &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    startStdioServer();
  } catch (err) {
    process.stderr.write(
      `[marketing-benchmark-mcp] Failed to start: ${err instanceof Error ? err.message : String(err)}\n`
    );
    process.exit(1);
  }
}
