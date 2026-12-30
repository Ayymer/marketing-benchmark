# Marketing Benchmark

A local-first, open-data **competitor marketing intelligence workspace**, **BYOK connector hub**, and **portable MCP server** built with Next.js, TypeScript, and SQLite.

Start immediately with free public EU/French open data (company registries, app stores, DNS/MarTech discovery, public homepage/offer checks, EU DSA Ad Library links), optionally plug in pay-per-call BYOK connectors (such as [Treg](https://treg.to) for Meta Ad Library + free daily EU DSA reach/demographics), and let any MCP-compatible AI agent read evidence and propose cited, human-lockable drafts.

## Key Capabilities

- **Zero-Friction Open-Data Layer (Free by default):**
  - French company registry (`recherche-entreprises.api.gouv.fr`) with operating-entity scoring & manual SIREN pin
  - Apple iTunes Search API (live ratings, review counts, app versions)
  - DNS/Email/MarTech stack detection (SPF/DKIM with Cloudflare DoH fallback + public HTML/tags)
  - Custom brand `entryUrl` support for multi-business-line domains (SSRF-validated)
  - Public EU DSA Ad Library deep links (Meta, Google, TikTok)
- **BYOK Pay-per-Call Connector Hub (Encrypted Vault):**
  - In-app AES-256-GCM encrypted SQLite vault (master key kept outside `DATA_DIR`)
  - Live cost quotes, single-use approvals, and caching for [Treg](https://treg.to) (`scrapecreators.v1-facebook-adlibrary-company-ads`, 1-click free Meta Page ID finder, and `$0.00` daily EU DSA reach + demographics enrichment)
- **Structured Brand Workspace:**
  - **Folders > Saved Projects > Brands** navigation tree with **Marketer Mode** (clean editorial UI) and **Dev Mode** toggle
  - **Editorial Branding Dossier:** Brand promise, tone, target audience, visual showcase gallery, linked search snippets, and human-locked fields
  - **Campaign Insights:** Deduplicated creative cards, tracker-free campaign naming, brand-level `adTopicFilter` (include/exclude keywords), longevity/aggressiveness signals, and EU DSA reach estimates
  - **Offers & Pricing:** Structured offer catalog, cross-brand Price Chart, and two-way links to Campaign Folders
  - **Product & UX Manual Capture Vault:** Local file uploads (`20 MB` cap, allowlisted MIME types) for logged-in flows, fee PDFs, and CRM emails
  - **Curated Libraries:** `External Comms` and `Security & Incidents` tables designed for periodic human or agent-assisted research without brittle scrapers
- **Platform-Agnostic Agent API & Portable Stdio MCP Server:**
  - Secret-free `/api/agent/**` endpoints with strict outbound credential redaction, citation enforcement, and atomic `human_locked` protection
  - Standalone zero-lock-in stdio MCP server (`mcp/server.mjs`) compatible with Claude Desktop, Codex, Cursor, OpenBot, or any MCP client — see [`docs/mcp-server.md`](./docs/mcp-server.md)

## Quick Start

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Local data is stored in `./data/benchmark.db` (git-ignored) and the auto-generated local vault key is stored outside `DATA_DIR`.

### Run the Portable MCP Server

```bash
node mcp/server.mjs
```

See [`docs/mcp-server.md`](./docs/mcp-server.md) for client configuration (`BENCHMARK_API_URL`, loopback defaults, and available tools: `list_projects`, `get_brand_context`, `list_library_items`, `submit_cited_draft`).

### Checks & Tests

```bash
npm run typecheck
npm test
npm run build
```

## Security & Privacy Defaults

- **Local-first:** SQLite database, uploads, and encrypted vault keys are excluded via `.gitignore` and never committed.
- **SSRF protection:** Socket-level DNS pinning blocks loopback, RFC1918, link-local/metadata, and CGNAT/Tailscale ranges on all outbound web fetches.
- **Human locks:** Any field or library item locked by a human cannot be overwritten by automated runs or agent drafts.
- **No silent spend:** Paid BYOK calls require live catalog quoting and explicit single-use approval.

## Tech Stack

- **Framework:** Next.js 15 (App Router) + React 19 + TypeScript + Tailwind CSS v4
- **Database:** SQLite (`better-sqlite3`) + Drizzle ORM + versioned migrations
- **Testing:** Vitest

## License

[MIT](./LICENSE) © 2026 Aymeric Fremont
