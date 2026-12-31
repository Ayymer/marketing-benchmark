# Perca (Marketing Benchmark v2)

A self-hostable, open-data **competitor marketing intelligence workspace**, **BYOK connector hub**, and **portable MCP server (Perche)** built with Vite 6, React 19, TanStack Router/Query, Hono, Postgres 16, Drizzle ORM, and `pg-boss`.

Start immediately with free public EU/French open data (company registries, app stores, DNS/MarTech discovery, public homepage/offer checks, EU DSA Ad Library links), optionally plug in pay-per-call BYOK connectors (such as [Treg](https://treg.to) for Meta Ad Library + free daily EU DSA reach/demographics), and let any MCP-compatible AI agent read evidence and propose cited, human-lockable drafts.

## Key Capabilities

- **Zero-Friction Open-Data Layer (Free by default):**
  - French company registry (`recherche-entreprises.api.gouv.fr`) with operating-entity scoring & manual SIREN pin
  - Apple iTunes Search API (live ratings, review counts, app versions)
  - DNS/Email/MarTech stack detection (SPF/DKIM with Cloudflare DoH fallback + public HTML/tags)
  - Custom brand `entryUrl` support for multi-business-line domains (SSRF-validated)
  - Public EU DSA Ad Library deep links (Meta, Google, TikTok, LinkedIn)
- **BYOK Pay-per-Call Connector Hub (Encrypted Vault):**
  - Workspace-scoped AES-256-GCM encrypted Postgres vault (external KEK via `PERCA_VAULT_KEY` or `PERCA_VAULT_KEY_FILE`)
  - Live cost quotes, single-use approvals, durable `paid_operation_attempts` state machine (zero double charges), and caching for [Treg](https://treg.to)
- **Structured Brand Workspace:**
  - **Folders > Saved Projects > Brands** navigation tree with Better Auth sessions, invite-only onboarding, and RBAC (`owner`, `editor`, `viewer`)
  - **Editorial Branding Dossier:** Brand promise, tone, target audience, visual showcase gallery, linked search snippets, and atomic human-locked fields
  - **Campaign Insights & 720p Media Cache:** Multi-channel creative cards, tracker-free campaign naming, brand-level `adTopicFilter`, longevity/aggressiveness signals, EU DSA reach estimates, and background `ffmpeg` caching
  - **Offers, Tarifs & Pricing:** Structured offer catalog, cross-brand Price Chart, French retail banking fee schedules (`data.gouv` sync + PDF watch), client pool estimates, and two-way links to Campaign Folders
  - **Product & UX Manual Capture Vault & Swipe Boards:** Authenticated file uploads (`20 MB` cap, allowlisted MIME types) backed by local filesystem or S3/Ceph/R2 storage
  - **Curated Libraries:** `External Comms` and `Security & Incidents` tables designed for periodic human or agent-assisted research
- **Platform-Agnostic Agent API & MCP Server (Perche):**
  - Secret-free `/api/agent/**` endpoints and stateless Streamable HTTP `/mcp` authenticated via workspace-scoped PATs (`prc_pat_...`) with strict outbound credential redaction, citation enforcement, and atomic `human_locked` protection
  - Standalone zero-lock-in stdio MCP bridge ([`mcp/server.mjs`](./mcp/server.mjs)) compatible with Claude Desktop, Codex, Cursor, OpenBot, or any MCP client — see [`docs/mcp-server.md`](./docs/mcp-server.md)

## Quick Start (Local Dev)

```bash
pnpm install
pnpm db:up
pnpm v2:db:migrate
export NODE_ENV=development   # loopback-only local dev fallbacks; production requires explicit secrets
pnpm --filter @perca/api run seed:owner
pnpm dev
```

- `NODE_ENV=development` enables loopback-only dev fallbacks (`BETTER_AUTH_SECRET`, Vite CORS origin `http://localhost:5173`, and the default local dev owner password). Production and non-loopback databases always require explicit `BETTER_AUTH_SECRET` and `PERCA_OWNER_PASSWORD`.
- `pnpm dev` builds `@perca/core` and starts all three local processes in parallel: API server (`http://localhost:3001`, `pnpm dev:api`), background worker (`pg-boss` + `ffmpeg`, `pnpm dev:worker`), and Vite SPA (`http://localhost:5173`, `pnpm dev:web`, proxying `/api` and `/mcp`).
- Open `http://localhost:5173` and sign in with the seeded local dev owner account: `owner@perca.local` / `perca-dev-owner-password` (override via `PERCA_OWNER_EMAIL` / `PERCA_OWNER_PASSWORD`).
- For single-command portable Docker deployment and SQLite cutover, see [`docs/deployment-runbook.md`](./docs/deployment-runbook.md).

### Run the Portable Stdio MCP Bridge

```bash
BENCHMARK_API_URL=http://localhost:3001 node mcp/server.mjs
```

See [`docs/mcp-server.md`](./docs/mcp-server.md) for client configuration and PAT authentication.

### Checks & Tests

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm test
```

## Security & Privacy Defaults

- **Auth & tenancy isolation:** Better Auth sessions + workspace-scoped PATs (`prc_pat_...`); `ALLOW_PUBLIC_SIGNUP=false` by default; no spoofable actor headers.
- **SSRF protection:** Socket-level DNS pinning blocks loopback, RFC1918, link-local/metadata, and CGNAT/Tailscale ranges on all outbound web fetches.
- **Human locks:** Any field or library item locked by a human cannot be overwritten by automated runs or agent drafts.
- **No silent spend:** Paid BYOK calls require live catalog quoting, explicit single-use approval, and `retryLimit: 0` durable attempt reservation.

## Tech Stack

- **Monorepo:** `pnpm` workspaces (`@perca/core`, `@perca/api`, `@perca/web`) + Biome + TypeScript 5.8
- **Frontend:** Vite 6 + React 19 + TanStack Router + TanStack Query v5 + Tailwind CSS v4 + Base UI
- **Backend & Queue:** Hono (Node 22) + Better Auth + `pg-boss@10.4.2` + Postgres 16 + Drizzle ORM
- **Testing:** Vitest (isolated per-suite Postgres 16 schemas)

## License

[MIT](./LICENSE) © 2026 Aymeric Fremont
