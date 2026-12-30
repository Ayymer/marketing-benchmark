# Portable Local MCP Server & Agent HTTP API

Marketing Benchmark exposes a platform-agnostic local **Agent HTTP API** (`/api/agent/*`) and a zero-dependency **stdio MCP JSON-RPC 2.0 server** ([mcp/server.mjs](../mcp/server.mjs)).

Any MCP-compatible client—**OpenBot**, **Claude Desktop**, **Codex**, **Cursor**, or a portable **Agent Skill**—can read structured brand evidence and submit cited drafts without vendor lock-in and without ever accessing connector secrets or overwriting human-locked items.

---

## 1. Prerequisites & Running Locally

1. Start the local Marketing Benchmark app (default `http://localhost:3000`):
   ```bash
   npm run dev
   ```
2. Launch the MCP server directly over stdio:
   ```bash
   BENCHMARK_API_URL=http://localhost:3000 node mcp/server.mjs
   ```
   Or via npm in **silent** mode:
   ```bash
   BENCHMARK_API_URL=http://localhost:3000 npm run --silent mcp
   ```

> **Important:** Always use `node mcp/server.mjs` or `npm run --silent mcp`—**never** plain `npm run mcp` inside an MCP client configuration. Plain `npm run` prints npm banner lines to `stdout`, which corrupts the newline-delimited JSON-RPC 2.0 stdio stream.

### Origin Containment (`BENCHMARK_API_URL`)

- Defaults to `http://localhost:3000`.
- Must be an `http://` or `https://` origin with **no embedded credentials, no query string, and no URL fragment**.
- Restricted to loopback hosts (`localhost`, `127.0.0.1`, `[::1]`) by default. To explicitly point at a remote instance, set `BENCHMARK_ALLOW_REMOTE=1`.
- All upstream MCP HTTP requests enforce `redirect: "error"` so 3xx redirects can never bounce requests off the configured origin.

---

## 2. Exposed MCP Tools

| Tool | Underlying HTTP Endpoint | Behavior & Guardrails |
| --- | --- | --- |
| `list_projects` | `GET /api/agent/projects` | Returns project & brand metadata only. Zero vault secrets or tokens. |
| `get_brand_context` | `GET /api/agent/projects/:id/brands/:brandId/context` | Returns read-only evidence across Branding (`snapshotFingerprint`, `evidenceIndex`, profile, homepage, active ads, captures, search snippets), Offers & Price Chart, Campaigns summary, External Comms, and Security/Incidents. Strictly sanitized. |
| `list_library_items` | `GET /api/projects/:id/brands/:brandId/external-comms` or `.../security-incidents` | Lists curated library items with optional `status`, `category`, `sentiment`, or `severity` filters (always outbound-sanitized and called with `x-benchmark-actor: agent`). |
| `submit_cited_draft` | `POST /api/agent/projects/:id/brands/:brandId/drafts` | Creates/updates a reviewable draft for `target`: `"external_comms" \| "security_incidents" \| "offer" \| "branding"`. Requires valid `http(s)` citations and rejects writes to human-locked or published/archived items (`409`). |

---

## 3. Client Configuration Examples

Replace `/ABSOLUTE/PATH/TO/marketing-benchmark` with your local checkout path.

### Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "marketing-benchmark": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/marketing-benchmark/mcp/server.mjs"],
      "env": {
        "BENCHMARK_API_URL": "http://localhost:3000"
      }
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "marketing-benchmark": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/marketing-benchmark/mcp/server.mjs"],
      "env": {
        "BENCHMARK_API_URL": "http://localhost:3000"
      }
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.marketing-benchmark]
command = "node"
args = ["/ABSOLUTE/PATH/TO/marketing-benchmark/mcp/server.mjs"]

[mcp_servers.marketing-benchmark.env]
BENCHMARK_API_URL = "http://localhost:3000"
```

### OpenBot or Portable Agent Skill

Any MCP-capable orchestrator (including OpenBot) attaches using the same stdio command:

```json
{
  "name": "marketing-benchmark",
  "transport": "stdio",
  "command": "node",
  "args": ["/ABSOLUTE/PATH/TO/marketing-benchmark/mcp/server.mjs"],
  "env": {
    "BENCHMARK_API_URL": "http://localhost:3000"
  }
}
```

Non-MCP Agent Skills (e.g., shell/HTTP skills) can call the identical HTTP endpoints directly without running the stdio wrapper:
- `GET $BENCHMARK_API_URL/api/agent/projects`
- `GET $BENCHMARK_API_URL/api/agent/projects/:projectId/brands/:brandId/context`
- `POST $BENCHMARK_API_URL/api/agent/projects/:projectId/brands/:brandId/drafts`

---

## 4. Trust Boundary & Safety Guarantees

- **Local Single-User Trust Model:** Unrestricted workspace CRUD routes under `/api/projects/**` trust the local single-user browser UI (for example, allowing the local human operator to publish, edit, or unlock items). Agent guardrails—mandatory citations, draft-only writes, immutable published/archived records, and atomic human-lock enforcement—are enforced across `/api/agent/**`, the MCP server, and requests carrying the `x-benchmark-actor: agent` / `actor: "agent"` / `createdBy: "agent"` markers.
- **Shared Outbound Credential Sanitizer:** Every `/api/agent/**` response (success and error payloads) and library GET response passes through one shared outbound sanitizer (`src/lib/workspace/agent-sanitizer.ts` + `src/lib/vault/crypto.ts`). It redacts quoted JSON headers (`"X-Treg-Token":"..."`), `Bearer` and `Basic <base64>` credentials, `Cookie:` headers, sensitive URL query params (`access_token`, `api_key`, `token`, `secret`), embedded URL userinfo (`https://user:pass@...`), and labeled vault/API keys, while never querying `connector_secrets`, `approval_tokens`, or `paid_operations`.
- **Atomic Human-Lock & Status Protection:** Agent updates and deletes execute with SQLite predicates (`WHERE ... AND human_locked = 0 AND status = 'draft'` for libraries; `WHERE ... AND status = 'draft' AND locked_fields_json = ?` for offers) and never write `human_locked`, returning `409` even under concurrent human locks or publication.
- **Strict Citations & Evidence URL Binding:** Whitespace-only citation labels are rejected; agent PATCH requests that modify library content require fresh citations; branding citations must match the URL of the referenced `evidenceRef`; legacy `javascript:` snippet URLs are stripped during hydration.

---

## 5. Future-Proofing for an Optional In-App BYOK AI Runner

The MCP server is intentionally a thin stdio adapter over `/api/agent/*` (and `src/lib/workspace/agent-hub-service.ts`). Because all context assembly, outbound credential sanitization, citation validation, and atomic human-lock checks live inside the app's service layer rather than in the MCP transport:

- A future optional **in-app BYOK (Bring Your Own Key) AI runner** can call the exact same `buildAgentBrandContext` and `submitAgentDraft` functions directly in-process using the same JSON schemas and safety guarantees.
- External MCP clients and any future built-in runner stay 100% consistent with zero duplicate business logic and zero lock-in to any single agent host.
