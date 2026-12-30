# Perca — v2 Stack Migration Plan (Option B, Plan Revision v2.1)

> **Status:** Plan Revision **v2.1** — Closing all Astra 6.3 (`high`) Rev 1 & Rev 2 P0 blockers, P1 revisions, verified counts, Section 9 decisions, **Perca / Perche** branding, and refined `M0`..`M6b` slice plan.  
> **Product Identity:** **Perca** (*European perch — predator in the pond*) — packages `@perca/core`, `@perca/api`, `@perca/web`; PAT prefix `prc_pat_`; Docker image `perca`.  
> **In-App Agent & MCP Persona:** **Perche** (default MCP server persona `perca-perche` / cited research agent inside Perca).  
> **Scope:** Plan Only (`docs/v2-stack-migration-plan.md` inside `feat/v2-stack-migration`). Zero source/config/git edits.  
> **Migration:** Next.js 15 + SQLite (`better-sqlite3`) → **Vite 6 + React 19 + TanStack Router + TanStack Query v5 + TanStack Table v8 + Hono (Node 22 + pnpm) + Postgres 16 + Drizzle + `pg-boss@10.4.2` + Better Auth + S3/Ceph/R2 Storage + Biome + Streamable HTTP MCP**

---

## 0. Verified Ground-Truth Baseline Inventory

Audited directly against `main` (`0dbd375`), sibling worktree **F1A** (`feat-f1a-multichannel-m-fd00683a204dad57`, read-only), sibling worktree **B4** (`feat-b4-tarifs-monetiza-81fd1f747ab03ed8`, read-only), and the live local database (`/Users/ayymer/.t3/projects/marketing-benchmark/data/benchmark.db`, read-only):

| Dimension | `main` (`0dbd375`) | F1A (uncommitted) | B4 (uncommitted) | Unified Pre-v2 Baseline |
| --- | --- | --- | --- | --- |
| SQLite migrations | `1..7` | + `#8` (`008_f1a_multichannel_media_cache`) | + `#8` (`008_b4_tarifs_client_pool`) — **CONFLICT** | `1..9` (F1A = `#8`, B4 = `#9`) |
| Domain tables | 21 domain (+ `schema_migrations`) | +2 (`cached_media_assets`, `workspace_media_settings`) + 8 cols on `campaigns` | +4 (`fee_schedules`, `tarif_pdf_watches`, `fee_schedule_snapshots`, `client_pool_estimates`) | **27 domain tables** (+ `workspaces`, Better Auth, `workspace_members`, `workspace_invites`, `api_keys`, `paid_operation_attempts` in v2) |
| API route files / HTTP handlers | **44 files / 79 handlers** | +5 files / +6 handlers | +8 files / +14 handlers | **57 route files / 99 HTTP handlers** |
| Frontend components (`src/components/**`) | **29 files / 12,820 LOC** (plus 3 `src/app/` shell files: `page.tsx`, `layout.tsx`, `globals.css`) | 0 UI files | 0 UI files | **29 component files / 12,820 LOC**; `@base-ui/react` used in **5 files / 6 imports** (`Progress` + `Separator` in `primitives.tsx` + `Dialog` in `treg-enrich-dialog`, `settings-vault-dialog`, `new-project-dialog`, `brand-dossier-drawer`) |
| Automated tests | 14 Vitest files (`14,444` LOC) | +1 file (`1,550` LOC) | +1 file (`1,511` LOC) | **16 Vitest suites (`17,505` LOC)**; **8** test files touch raw `better-sqlite3`/`PRAGMA`/`sqlite_master` directly |
| Live `data/benchmark.db` (schema v7) | `1` project (`fr-retail-banking-demo`), `5` brands (BoursoBank, Fortuneo, Hello bank!, Revolut, AXA Banque), `6` runs, `91` observations, `37` campaigns, `30` price_chart_items, `28` collector_cache, `6` paid_operations, `4` approval_tokens, `1` connector_secret, `1` brand_profile | 6 tables absent in v7 live DB (`cached_media_assets`, `workspace_media_settings` + B4's 4 tables) | — | Migrated via SQLite Online Backup API + staged manifest verification with `$0.00` live spend |

---

## 1. Executive Architecture & Hosting Topology (Locked Section 9 Decisions)

### 1.1 Why Node 22 Container + Postgres 16 (Cloudflare Workers-Only Disqualified)

Cloudflare Workers-only deployment is disqualified by three non-negotiable runtime requirements:
1. **Socket-level DNS pinning (`net.LookupFunction` on `node:http`/`node:https`)**: `safe-fetch.ts` pins outbound TCP sockets to pre-validated public IPs while preserving TLS SNI (`servername`) and `Host` headers against DNS rebinding.
2. **Native `ffmpeg` / `ffprobe` transcoding**: F1A 720p video caching requires bounded async subprocess execution (`scale=-2:720`, `libx264`).
3. **Persistent `pg-boss` worker loops & `LISTEN/NOTIFY` SSE sessions**: Requires long-lived session-preserving Postgres connections.

### 1.2 Locked Stage 1 Hosting Topology: Infomaniak Same-Origin (Primary) + Cloud Run / Neon / R2 Portable Alternative

```mermaid
flowchart LR
  User["Browser (Perca Vite 6 SPA)"]
  Agent["Local stdio or Remote Streamable HTTP MCP Client (Perche)"]

  subgraph Host["Infomaniak Container Host (Same Origin: https://perca.example.ch)"]
    Proxy["Reverse Proxy / TLS (X-Accel-Buffering: off on /api/runs/*/events)"]
    API["Container 1: perca-api (Hono Node 22 HTTP + SSE + Better Auth + /mcp + static SPA dist)"]
    Worker["Container 2: perca-worker (pg-boss 10.4.2 + ffmpeg [max 1 transcode] + collectors, mem/cpu capped)"]
  end

  subgraph Data["Managed Stateful Services (Infomaniak Swiss Datacenter)"]
    PG["Infomaniak Managed Postgres 16 (Direct session-preserving endpoint for LISTEN/NOTIFY)"]
    Obj["Infomaniak Native Ceph Object Storage (S3 API) — swappable to Cloudflare R2 via env"]
  end

  User -->|"Same-origin HTTPS + HttpOnly Cookies + SSE"| Proxy
  Agent -->|"HTTPS /mcp or /api/agent/** (Bearer prc_pat_...)"| Proxy
  Proxy --> API
  API --> PG
  API -->|"Authenticated Range streaming"| Obj
  Worker -->|"pg-boss poll + compact pg_notify"| PG
  Worker -->|"PUT captures & 720p media"| Obj
```

**Locked Stage 1 Decisions (Resolving Section 9 Q3, Q4, Q5, Q6):**
- **Primary Stage 1 Target — Infomaniak Same-Origin (Defer Cloudflare Pages to Stage 2):** Serve the built `apps/web/dist` static bundle and `/api/**` + `/mcp` behind the same Infomaniak origin. Eliminates cross-origin cookie/CORS complexity and Cloudflare's 100s idle SSE timeout during Stage 1 Private Online.
- **Zero-Code-Change `M6a` Alternative — Google Cloud Run (`europe-west9` Paris) + Neon Postgres + Cloudflare R2:** Because Perca ships as a single stateless Docker image (`perca`, 2 entrypoints) talking to standard Postgres 16 + S3 API, `M6a` can deploy identically onto **Cloud Run (`europe-west9` Paris)** (API service with min-instances=1 or fast cold start + dedicated always-on worker service/container for `pg-boss` & `ffmpeg`), **Neon Postgres** using its **direct (unpooled) session-preserving endpoint** for `LISTEN/NOTIFY` and `pg-boss`, and **Cloudflare R2** (`$0` egress) via `S3StorageProvider` — zero application code changes, with `metadata.google.internal` + `169.254.0.0/16` blocked in `ssrf.ts`.
- **Split `api` + `worker` Containers (Single `perca` Docker Image, 2 Entrypoints):** Run `api` and `worker` as separate containers with explicit `mem_limit` / `cpus` caps and **strictly 1 concurrent `ffmpeg` transcode** inside `worker` so video scaling can never OOM-kill live HTTP/SSE requests.
- **Object Storage:** Use **Infomaniak Native Ceph Object Storage** (`S3StorageProvider` via `@aws-sdk/client-s3` configured with Infomaniak's native Ceph RGW endpoint via `S3_ENDPOINT` — **do not hardcode legacy `s3.pub1.infomaniak.cloud`**). Switching between Infomaniak Ceph and Cloudflare R2 is a 3-env-var change.
- **Authenticated API Media Streaming First:** Stream `GET /api/media/:assetId` and `GET /api/captures/:captureId/file` through `apps/api` behind Better Auth session checks (zero public bucket exposure, zero 60-second signed-URL `<video>` seek expiry bugs).
- **Direct / Session-Preserving Postgres Endpoint:** `LISTEN/NOTIFY` and `pg-boss` advisory locks require a direct Postgres 16 endpoint (never transaction-mode PgBouncer for listener/worker).
- **Explicit Postgres Connection Pool Budget (per deployment):**
  - `apps/api` Drizzle `pg.Pool`: `max: 10` (also handles transactional `boss.send(..., { db: txAdapter })` on the active Drizzle transaction client — `0` extra connections for transactional enqueues)
  - `apps/api` `pg-boss` producer-only `pg.Pool` (for non-transactional `boss.send` / `boss.cancel` / queue health): `max: 2` (`new PgBoss({ connectionString, max: 2, supervise: false, schedule: false })`)
  - `apps/api` dedicated SSE `LISTEN` `pg.Client`: `1` (single multiplexed session per API instance, NOT 1 per tab)
  - `apps/api` Better Auth: shares the API `pg.Pool` (`0` extra)
  - `apps/worker` Drizzle `pg.Pool`: `max: 8`
  - `apps/worker` `pg-boss` dedicated internal `pg.Pool`: `max: 6` (`new PgBoss({ connectionString, max: 6 })`)
  - **Total Stage 1 budget:** **`27` connections** (comfortably below Infomaniak Managed PG & Neon direct-connection limits, leaving headroom for migrations & admin inspection).

### 1.3 Local Developer Loop (`docker-compose.yml`)

- `docker compose up -d`: starts `postgres:16-alpine` (with `pg_trgm` + `unaccent` available; dev DB `perca_dev` + test DB `perca_test`) and optional `minio` (`--profile s3`).
- **Seeded Better Auth Sessions in Local Dev (No Auth Bypass):** Local dev runs the **exact same Better Auth session middleware** as production (`pnpm --filter @perca/api seed:owner` seeds a deterministic local dev owner account; optional `pnpm dev:login` / prefilled dev login button on `NODE_ENV=development` localhost — **no `AUTH_MODE=local-dev` middleware bypass** that masks auth regressions!).
- `pnpm dev`: runs `apps/api` (`:3001`), `apps/api` worker process, and `apps/web` (`vite` on `:5173` proxying `/api` and `/mcp` to `:3001`).

---

## 2. Branch & Worktree Reconciliation Strategy (Slice `M0`)

### 2.1 Exact Conflicts & Hidden Couplings Audited Across `main`, F1A, and B4

Both F1A and B4 are uncommitted on `0dbd375` and both claim SQLite migration **`#8`**. They overlap on **7 files**:
1. `src/db/index.ts` (duplicate `version: 8`)
2. `src/db/schema.ts`
3. `src/lib/workspace/agent-hub-service.ts`
4. `src/lib/workspace/libraries-types.ts`
5. `src/app/api/agent/projects/[id]/brands/[brandId]/drafts/route.ts`
6. `mcp/server.mjs`
7. `tests/v05-workspace.test.ts`

### 2.2 Mandatory `M0` Fixes Before Touching Postgres

1. **Merge Order & Lineage-Safe Migration Detection:**
   - Commit F1A → merge to `main` (keeps SQLite migration `#8` `008_f1a_multichannel_media_cache`).
   - Commit B4 → merge `main` into B4 → renumber B4 migration to **`#9` `009_b4_tarifs_client_pool`**.
   - Update `runVersionedMigrations` in `src/db/index.ts` to detect already-applied migrations by **migration name AND schema shape** (checking table/column presence, not `version` integer alone) so any local DB that tested B4 as `#8` upgrades cleanly without skipping F1A or failing.
   - Update migration assertions in `tests/v05-workspace.test.ts`, `tests/b4-tarifs-monetization.test.ts`, AND **`tests/f1a-multichannel-media-cache.test.ts` (lines 171 & 227)** to expect the unified `1..9` lineage.
2. **Fix Brand `PATCH` Stripping F1A Advertiser Overrides (`src/app/api/projects/[id]/brands/[brandId]/route.ts:15`):**
   - Extend `overridesSchema` to preserve F1A's multi-channel advertiser override fields (Google advertiser/domain, TikTok query/handle, LinkedIn company/query, etc.) so saving brand settings never silently strips them.
3. **Channel-Aware Creative Identity (`(channel, adArchiveId)`):**
   - Key stored ad cards and enrichment lookups by composite **`channel + adArchiveId`** (not raw `adArchiveId` alone) so Meta EU reach enrichment (`treg/ad-details.ts`) and B4 `client-pool-service.ts` demographic aggregation never collide across Meta, Google, TikTok, and LinkedIn creatives.
4. **Unify Agent/MCP Draft Targets & Context:**
   - Unify `submit_cited_draft` enum across `libraries-types.ts`, `agent-hub-service.ts`, `drafts/route.ts`, and `mcp/server.mjs` to all 7 targets: `external_comms | security_incidents | offer | branding | brand_activation | tarif | client_pool` (supporting `itemId`, `offerId`, `campaignId`, `scheduleId`).
   - Unify `getBrandContext()` to return Branding + Offers + Multi-Channel Campaigns + External Comms + Security/Incidents + Tarifs + Client Pool.
5. **Generate 99-Handler Contract Manifest (`docs/api-contract-manifest.json` or test snapshot):**
   - Record all **57 route files / 99 HTTP handlers**, exact methods, paths, success status codes (including `200 { deduplicated: true }` on swipe-board duplicate pins and `{ result }` on Treg execute), and error codes before `M1` starts, so `M3b` proves 100% contract parity.
6. **Rebase `feat/v2-stack-migration` onto unified `main`** once all 16 Vitest suites (`17,505` LOC) pass on SQLite.

---

## 3. Target Monorepo Structure & Dependency Spec

### 3.1 Workspace Layout (`pnpm-workspace.yaml`)

```yaml
packages:
  - "packages/*"
  - "apps/*"
```

- **`packages/core` (`@perca/core`):**
  - `src/db/{schema.ts,index.ts,errors.ts,jsonb.ts}` — Postgres 16 Drizzle schema (all 27 domain tables + tenancy/auth/audit/paid-attempt tables), typed JSONB readers, `isPgUniqueViolation(err)` (`23505`), `reconcileStaleRuns`.
  - `drizzle/0000_v2_baseline.sql` — Single clean Drizzle-Kit baseline migration.
  - `presets/fr-retail-banking.json` — Loaded via `import.meta.url` (zero `process.cwd()` lookups).
  - `src/storage/{types.ts,range.ts,local-fs.ts,s3.ts,index.ts}` — `StorageProvider` with typed `416` unsatisfiable-range variant, stream cancellation, single-range RFC 9110 parser, pre-write local path containment, and `@aws-sdk/client-s3` driver.
  - `src/net/{ssrf.ts,safe-fetch.ts,url-sanitize.ts}` — Unified DNS-pinned text + binary HTTP engine (with binary `maxBytes` hard rejection + `304`/`204` support + Docker/Tailscale/metadata blocks).
  - `src/vault/{crypto.ts,key-provider.ts,store.ts}` — Workspace-scoped AES-256-GCM vault (`key_version = 0` legacy AAD + `key_version = 1` workspace-bound AAD + nullable `wrapped_dek_b64`).
  - `src/treg/**` — Quoting, atomic approval+run+enqueue, durable `paid_operation_attempts` state machine, multi-channel endpoints.
  - `src/media/**` — 720p media cache wired to `StorageProvider`, unified `safeFetch`, transactional quota/refcount coordination, and bounded async cancellable `ffmpeg`/`ffprobe` (`AbortSignal`).
  - `src/collectors/**`, `src/diff/**`, `src/projects/**`, `src/workspace/**`, `src/mcp/tools.ts` (exposing **Perche** MCP persona & shared tools).
  - `src/shared/**` — **Browser-safe** pure TS types/labels/validators (zero Node `fs`/`crypto`/`pg`/vault imports) imported safely by `apps/web`.
- **`apps/api` (`@perca/api`):**
  - `src/index.ts` (HTTP entrypoint), `src/app.ts` (Hono app + `AppType`), `src/auth/{index.ts,middleware.ts,rbac.ts,pat.ts,invites.ts}`.
  - `src/routes/**` (modular Hono routers covering all 99 legacy handlers + `/api/health`, `/api/auth/*`, `/api/settings/api-keys`, `/api/settings/invites`, `/api/runs/:id/events`, `/api/agent/projects/:id/brands/:brandId/libraries/:library`).
  - `src/sse/run-events.ts` (race-free Postgres `LISTEN/NOTIFY` SSE streamer).
  - `src/mcp/streamable-http.ts` (stateless Streamable HTTP `/mcp` serving **Perche**).
  - `src/worker/{index.ts,queues.ts,handlers/*}` (`pg-boss@10.4.2` worker entrypoint with graceful `SIGTERM` drain).
- **`apps/web` (`@perca/web`):**
  - Vite 6 + React 19 + TanStack Router + TanStack Query v5 + Tailwind v4 (`@tailwindcss/vite`) + `@base-ui/react` (`^1.0.0` stable) + Notra OKLCH tokens.
- **`mcp/server.mjs`:** Backward-compatible zero-dep stdio bridge for **Perche** (requires HTTPS when remote + PAT-bearing; routes `list_library_items` through the new authenticated agent library endpoint).
- **`scripts/migrate-sqlite-to-pg.ts`:** Online Backup API SQLite → Postgres + S3/local blob migration CLI with staging manifest verification.

### 3.2 Pinned Dependencies & Tooling
- **Runtime/PM:** Node `>=22.14.0`, `pnpm@10.x`.
- **DB/Queue:** `pg@^8.14`, `drizzle-orm@^0.43`, `drizzle-kit@^0.31`, **`pg-boss@10.4.2`** (**exact pin**, shared `pg` driver).
- **API/Auth/Storage:** `hono@^4.7`, `@hono/node-server@^1.14`, `@hono/zod-validator`, `zod@^3.24`, `better-auth@^1.2`, `@aws-sdk/client-s3@^3.780`.
- **Frontend:** `vite@^6.3`, `react@^19.1`, `@tanstack/react-router`, `@tanstack/react-query@^5.75`, `tailwindcss@^4.1`, `@tailwindcss/vite@^4.1`, `@base-ui/react@^1.0.0` (stable), `lucide-react@^0.511`. (Note: `@tanstack/react-table` added after baseline UI parity passes in `M5b`.)
- **Lint/Format/Test:** `@biomejs/biome`, `typescript@^5.8`, `vitest@^3.1`, `tsx`.
- **Docker:** Multi-stage image **`perca`** (`node:22-bookworm-slim` + `ffmpeg` + `ca-certificates`, non-root `node` user `uid 1000`), running either `node apps/api/dist/index.js` (`api`) or `node apps/api/dist/worker/index.js` (`worker`).

---

## 4. Postgres Schema, Complete 27-Table Ownership Matrix & Portability Audit

### 4.1 Complete 27-Table Ownership & Foreign-Key Matrix (Resolving P0.3)

**Mandatory Multi-Tenant Rules:**
- Every table belongs to a workspace either directly (`workspace_id NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE`) or transitively through an explicit, non-nullable FK chain (or composite `(workspace_id, ...)` FK).
- **Only index `workspace_id` on tables that carry `workspace_id`.**
- **No implicit `'default'` in production writes:** Application code MUST pass `workspaceId` explicitly from verified auth context (`c.get("auth").workspaceId`). Column defaults are omitted on production inserts (`'default'` exists solely as the migration/bootstrap workspace seed).
- **Composite Ownership FKs:** Prevent cross-workspace or cross-project resource substitution at the database layer as well as service layer.

| # | Table | Tenancy Ownership Path | Key Constraints & Fixes (P0.3) |
| --- | --- | --- | --- |
| 1 | `folders` | Direct `workspace_id` | FK `workspace_id -> workspaces(id) CASCADE`; unique `(workspace_id, id)` for composite refs; index `(workspace_id, position)` |
| 2 | `projects` | Direct `workspace_id` | FK `workspace_id -> workspaces(id) CASCADE`; composite FK `(workspace_id, folder_id) -> folders(workspace_id, id)` with Postgres 15+ column-specific **`ON DELETE SET NULL (folder_id)`** (so `workspace_id` remains `NOT NULL` on folder delete!); unique `(workspace_id, id)`; index `(workspace_id, updated_at)` |
| 3 | `project_brands` | Via `project_id` | FK `project_id -> projects(id) CASCADE`; unique `(project_id, id)` so child tables enforce same-project brand ownership |
| 4 | `runs` | Via `project_id -> projects` | FK `project_id -> projects(id) CASCADE`; **unique `(project_id, id)`** (supports `observations` composite FK); adds **`revision: integer NOT NULL DEFAULT 0`** (monotonic SSE revision counter) |
| 5 | `observations` | **Via `(project_id, run_id)` + `(project_id, brand_id)` (FIXED)** | Adds **`project_id NOT NULL`**; **composite FKs `(project_id, run_id) -> runs(project_id, id) CASCADE` AND `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`**; **unique `(run_id, brand_id, capability, provider, endpoint)`** for retry-safe Layer 1 idempotent upsert |
| 6 | `collector_cache` | **Direct `workspace_id` (FIXED)** | **PK `(workspace_id, cache_key)`** — prevents cross-workspace cache leakage/poisoning while keeping per-workspace cache hits fast; index `(workspace_id, expires_at)` |
| 7 | `connector_secrets` | Direct `workspace_id` | PK `id`; unique `(workspace_id, secret_key)`; `key_version` (`0` legacy / `1` workspace-bound AAD); nullable `wrapped_dek_b64` |
| 8 | `approval_tokens` | Direct `workspace_id` + `project_id` | FK `(workspace_id, project_id) -> projects(workspace_id, id) CASCADE`; `uncached_targets_json` stays **canonical `text`**; `inputs_hash_version: integer NOT NULL DEFAULT 2` (see §5.2); `unit_price_micro` is `bigint({ mode: "number" })` |
| 9 | `paid_operations` | **Direct `workspace_id` (FIXED)** | **PK `(workspace_id, operation_key)`**; `project_id` & `run_id` nullable with `ON DELETE SET NULL` (audit retention survives project/run deletion!); **`last_attempt_id` constrained via composite FK `(workspace_id, operation_key, last_attempt_id) -> paid_operation_attempts(workspace_id, operation_key, id)`** (matches exact workspace & operation!) |
| 9b | `paid_operation_attempts` *(new v2 audit/lock table)* | **Direct `workspace_id` (P0.1)** | PK `id`; **UNIQUE `(workspace_id, operation_key, id)`** (target for `paid_operations.last_attempt_id` FK); **UNIQUE `(approval_token_id, operation_key)`**; `workspace_id NOT NULL`, `project_id` (`SET NULL`), `run_id` (`SET NULL`), `pg_boss_job_id` (nullable text), `owner_generation_token` (UUID), `status` (`reserved \| dispatching \| completed \| uncertain \| failed_not_charged`), `reserved_at`, `dispatched_at`, `completed_at`, `lease_expires_at`, `idempotency_key`, `unit_price_micro`, `credential_fingerprint` — **never cascade-deleted on project/run delete** for permanent billing audit! |
| 10 | `brand_profiles` | Via `brand_id -> project_brands` | PK `brand_id`; adds **`revision: integer NOT NULL DEFAULT 0`** for atomic optimistic-lock / human-lock enforcement |
| 11 | `brand_search_snippets` | Via `(project_id, brand_id)` | Composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE` |
| 12 | `branding_drafts` | Via `(project_id, brand_id)` | Composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE` |
| 13 | `offers` | Via `(project_id, brand_id)` | Adds `project_id NOT NULL`; composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; **unique `(project_id, id)`** (supports `fee_schedules` composite FK) AND unique `(brand_id, id)` (supports `offer_campaigns` composite FK); adds **`revision: integer NOT NULL DEFAULT 0`** |
| 14 | `price_chart_items` | Via `(project_id, brand_id)` | Composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; unique `(project_id, brand_id, metric_key)` for atomic `ON CONFLICT DO UPDATE` |
| 15 | `campaigns` | Via `(project_id, brand_id)` | Adds `project_id NOT NULL`; composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; unique `(brand_id, id)`; adds **`revision: integer NOT NULL DEFAULT 0`** |
| 16 | `offer_campaigns` | **Composite `brand_id` ownership (FIXED)** | Adds `brand_id NOT NULL`; PK `(offer_id, campaign_id)`; **composite FKs `(brand_id, offer_id) -> offers(brand_id, id) CASCADE` AND `(brand_id, campaign_id) -> campaigns(brand_id, id) CASCADE`** — mathematically impossible to link offers & campaigns across brands/projects/workspaces! |
| 17 | `manual_captures` | Via `(project_id, brand_id)` | Composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; adds `content_sha256` |
| 18 | `external_comms_items` | Via `(project_id, brand_id)` | Composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; `human_locked` native `boolean`; adds **`revision: integer NOT NULL DEFAULT 0`** |
| 19 | `security_incidents_items` | Via `(project_id, brand_id)` | Composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; `human_locked` native `boolean`; adds **`revision: integer NOT NULL DEFAULT 0`** |
| 20 | `swipe_boards` | Via `project_id -> projects` | FK `project_id -> projects(id) CASCADE`; unique `(project_id, id)` |
| 21 | `swipe_board_items` | Via `(project_id, board_id)` + `(project_id, brand_id)` | Composite FKs `(project_id, board_id) -> swipe_boards(project_id, id) CASCADE` AND `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; unique `(board_id, brand_id, item_type, ref_id)` |
| 22 | `cached_media_assets` *(F1A)* | Direct `workspace_id` | FK `workspace_id -> workspaces(id) CASCADE`; index `(workspace_id, content_sha256)`, `(workspace_id, source_url)` |
| 23 | `workspace_media_settings` *(F1A)* | Direct `workspace_id` (PK) | PK `workspace_id -> workspaces(id) CASCADE` (replaces singleton `'default'` id) |
| 24 | `fee_schedules` *(B4)* | **Via `project_id` + nullable `(project_id, brand_id)` + `(project_id, linked_offer_id)` (FIXED)** | FK `project_id -> projects(id) CASCADE`; **unique `(project_id, id)`** (target for `fee_schedule_snapshots`); **B4 benchmark policy (`tarifs-service.ts:712`):** `CHECK (is_market_benchmark = true OR brand_id IS NOT NULL)` + nullable composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE` (explicitly preserves B4 benchmark schedules carrying a project-owned `brand_id` during migration & runtime while requiring non-benchmark rows to bind a project brand!); **`linked_offer_id` constrained via composite FK `(project_id, linked_offer_id) -> offers(project_id, id)`** (backed by `offers` `UNIQUE (project_id, id)` + `ON DELETE SET NULL (linked_offer_id)`); adds `sync_key` (unique partial index `(project_id, sync_key) WHERE sync_key IS NOT NULL`); preserves nullable `boolean` `free_eur_atm_unlimited`; adds **`revision: integer NOT NULL DEFAULT 0`** |
| 25 | `tarif_pdf_watches` *(B4)* | Via `(project_id, brand_id)` | Composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; unique `(project_id, brand_id, pdf_url)` |
| 26 | `fee_schedule_snapshots` *(B4)* | **Via `(project_id, fee_schedule_id)` (FIXED)** | **Composite FK `(project_id, fee_schedule_id) -> fee_schedules(project_id, id) CASCADE`** + nullable composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; adds **`seq: bigint GENERATED ALWAYS AS IDENTITY`** (replaces SQLite `rowid ASC` in `tarifs-service.ts:1097`, backfilled in source `rowid` order during migration!) |
| 27 | `client_pool_estimates` *(B4)* | Via `(project_id, brand_id)` | Composite FK `(project_id, brand_id) -> project_brands(project_id, id) CASCADE`; unique `(project_id, brand_id)`; adds **`revision: integer NOT NULL DEFAULT 0`** |

**Supporting v2 Auth & Tenancy Tables:** `workspaces`, `auth_user`, `auth_session`, `auth_account`, `auth_verification`, `workspace_members` (`workspace_id`, `user_id`, `role`, `status`), `workspace_invites` (`id`, `workspace_id`, `email`, `role`, `token_hash_sha256`, `invited_by_user_id`, `expires_at`, `accepted_at`, `revoked_at`), `api_keys` (`id`, `workspace_id`, `user_id`, `name`, `key_prefix`, `key_hash_sha256`, `scopes_json`, `expires_at`, `revoked_at`, `last_used_at`, `created_at`).

### 4.2 Exhaustive SQLite → Postgres Portability & Query Fixes

| Category | Exact Audited Files & Lines | Postgres Replacement |
| --- | --- | --- |
| Raw `better-sqlite3` & sync `PRAGMA`/`exec` | `src/db/index.ts`, `src/db/schema.ts`, `src/lib/treg/connector.ts` + **8** test files (`b2-libraries-mcp`, `b4-tarifs-monetization`, `b5-flows-swipe-boards`, `f1a-multichannel-media-cache`, `feat-branding-redesign`, `v04-workspace`, `v041-hardening`, `v05-workspace`) | `pg.Pool` + Drizzle `pg-core` + `drizzle-kit` SQL migrations + isolated-schema Postgres Vitest harness |
| Sync `db.transaction` (`.get`/`.all`/`.run`) | `src/lib/projects/service.ts` (`deleteFolder`), `src/lib/workspace/campaigns-service.ts` (L422, L1487), `src/lib/workspace/offers-service.ts` (L268), `src/lib/workspace/swipe-boards-service.ts` (L635, L828, L907) | Convert all 7 to `await db.transaction(async (tx) => { await tx... })` removing `.get()`/`.all()`/`.run()` |
| SQLite `rowid` ordering | B4 `src/lib/workspace/tarifs-service.ts:1097` (`sql\`rowid ASC\``) | Order by `asc(feeScheduleSnapshots.capturedAt), asc(feeScheduleSnapshots.seq)` using `GENERATED ALWAYS AS IDENTITY` `seq` column |
| SQLite unique error matching | `src/lib/workspace/swipe-boards-service.ts:542`, `src/lib/treg/connector.ts:366` | Shared `isPgUniqueViolation(err)` checking Postgres SQLSTATE **`23505`** on `err.code` & `err.cause?.code` |
| `safeJsonParse` & string JSON predicates on JSONB | All services reading `*_json`; F1A `"[]"` guard on **`campaigns.lockedFieldsJson`** (`campaigns-service.ts:3075`); offer-lock string comparisons | Replace `safeJsonParse` on JSONB columns with a typed `readJsonb<T>(val, fallback)` helper (never `JSON.parse` an already-parsed object!); convert F1A `eq(campaigns.lockedFieldsJson, "[]")` guard to `sql\`jsonb_array_length(${campaigns.lockedFieldsJson}) = 0\`` + `revision` conditional write, and offer-lock comparisons to JSONB `@>` / `?` predicates |
| Select-then-insert races | `src/lib/workspace/offers-service.ts:483` (`price_chart_items`), B4 `tarifs-service.ts:2033` (data.gouv sync) | Atomic `INSERT ... ON CONFLICT (project_id, brand_id, metric_key) DO UPDATE` for price chart; DB-enforced unique `(project_id, sync_key)` upsert (respecting `human_locked = false`) for data.gouv sync |
| Timestamps & Fingerprints | `branding-evidence-service.ts`, `diff/engine.ts`, `approval_tokens.uncached_targets_json`, `fee_schedules` | Keep `approval_tokens.uncached_targets_json` as **canonical `text`** (never `jsonb`). Store timestamps as `timestamptz` with a single `formatCanonicalIsoUtc(ts)` normalizer (UTC `YYYY-MM-DDTHH:mm:ss.sssZ`, millisecond precision) + deterministic sorted-key canonical JSON serializer before hashing `baseSnapshotFingerprint` / `inputsHash` — preventing Postgres `+00:00` or microsecond formatting drift |
| Nullable booleans | B4 `fee_schedules.free_eur_atm_unlimited` | Preserve `boolean("free_eur_atm_unlimited")` (nullable `boolean | null`, never coerced to `false`) |
| `process.cwd()` presets | `src/lib/projects/service.ts:135` | Load `packages/core/presets/fr-retail-banking.json` via `new URL("../../presets/fr-retail-banking.json", import.meta.url)` |
| FTS `tsvector` immutability | Postgres `GENERATED ALWAYS AS (...) STORED` rejects non-`IMMUTABLE` `unaccent()` | Defer advanced FTS tuning past baseline parity; for baseline `tsvector`, use immutable `to_tsvector('french', ...)` or an immutable `unaccent_immutable(text)` wrapper function + `BEFORE INSERT OR UPDATE` trigger (never call bare `unaccent()` inside a generated column expression!) |

---

## 5. P0 Deep-Dive Architectures

### 5.1 P0.1 — Paid Execution Double-Charge Prevention & State Machine

Zero silent paid Treg spend and **zero double charges** are guaranteed across process crashes, worker restarts, network timeouts, and concurrent approvals:

```mermaid
stateDiagram-v2
  [*] --> Reserved: API Tx (consume approval_token + create run + enqueue pg-boss retryLimit:0 + insert attempt=reserved)
  Reserved --> FailedNotCharged: Pre-dispatch validation/cache/crash before HTTP
  Reserved --> Dispatching: Worker guarded UPDATE (status=dispatching, dispatched_at=NOW, check owner_generation_token + active run)
  Dispatching --> Completed: Provider HTTP 2xx -> Atomic Tx (cache + observations + attempt=completed + paid_op=completed + run accounting)
  Dispatching --> FailedNotCharged: Provider explicit non-billing error (e.g. 401/403/400 confirmed not billed)
  Dispatching --> Uncertain: Timeout / 5xx / network drop / worker crash / lease expiry
  Uncertain --> [*]: BLOCKED from auto-reclaim (manual reconciliation required)
```

1. **Single Atomic Enqueue Transaction (API):**
   Inside **one Postgres transaction** (`POST /api/projects/:id/enrich/treg/execute`):
   - Re-verify live approval contract (`consumed_at IS NULL`, `expires_at > NOW()`, `inputs_hash` matching `inputs_hash_version`, `credential_fingerprint`, `unit_price_micro`, canonical `uncached_targets_json`).
   - Atomically update `approval_tokens SET consumed_at = NOW()`.
   - Insert immutable `runs` row (`status = 'queued'`, `layer_scope = 'layer2_treg'`, `dispatched_at = NULL`, `quoted_cost_usd`).
   - Lock/insert `paid_operations` (`SELECT ... FOR UPDATE`) for each `(workspace_id, operation_key)` — rejecting with `409 DUPLICATE_IN_FLIGHT` if an active `reserved`/`dispatching` lease exists OR `409 UNCERTAIN_PENDING_RECONCILIATION` if an unresolved **`uncertain`** operation exists.
   - Insert one `paid_operation_attempts` row per uncached target with **unique `(approval_token_id, operation_key)`**, `status = 'reserved'`, `reserved_at = NOW()`, `dispatched_at = NULL`, `lease_expires_at = NOW() + interval '5 minutes'`, `owner_generation_token = uuid()`, and set `paid_operations.last_attempt_id = attempt.id`.
   - Enqueue `treg.execute-paid` into `pg-boss@10.4.2` **inside the same Postgres transaction** passing `db` in the **3rd options argument**:
     `const jobId = await boss.send("treg.execute-paid", payload, { retryLimit: 0, expireInSeconds: 300, db: txAdapter });`
     where `txAdapter` wraps the **exact transaction-bound `pg` client** (`executeSql(text, values) => txClient.query(text, values)`). **If `jobId === null`, throw and abort the entire transaction** so approval consumption, attempt reservation, and job enqueue are strictly all-or-nothing. Persist `pg_boss_job_id = jobId` on the reserved attempt rows.
2. **Worker Pre-Dispatch Gate & Serialized Guarded `dispatching` Commit:**
   - Before touching external HTTP for each target, the worker:
     1. Re-verifies workspace `collector_cache` (if freshly cached, records cached observation at `$0` and marks attempt `failed_not_charged` / skipped).
     2. Re-verifies active run (`status IN ('queued', 'running')`), vault credential fingerprint matches `approval_tokens.credential_fingerprint`, target is in approved `uncached_targets_json`, and authorized `unit_price_micro` matches.
     3. Serializes against the **same locked rows as reconciliation** (`SELECT ... FROM paid_operations ... FOR UPDATE`, `paid_operation_attempts ... FOR UPDATE`, `runs ... FOR UPDATE`) and commits a **guarded transition**:
        - Requires `paid_operations.last_attempt_id = $attemptId`, `attempt.status = 'reserved'`, `attempt.owner_generation_token = $gen`, `attempt.lease_expires_at > NOW()`, and `runs.status IN ('queued', 'running')`.
        - Sets `attempt.status = 'dispatching'`, `attempt.dispatched_at = NOW()`, `attempt.lease_expires_at = NOW() + interval '5 minutes'`, `runs.dispatched_at = COALESCE(runs.dispatched_at, NOW())`, and `paid_operations.status = 'in_flight'`.
     4. **Only AFTER this DB commit succeeds** does the worker issue the outbound Treg HTTP request (carrying `Idempotency-Key: attempt.idempotencyKey`).
3. **Post-Dispatch Persistence, Billing Header Preservation & Anti-Reclaim Invariant:**
   - Every subsequent write checks `owner_generation_token = $gen`, `paid_operations.last_attempt_id = $attemptId`, and active run state.
   - **Billing Header Invariant Preserved (`v041-hardening.test.ts:989`):** An HTTP `200` provider response **without** a valid confirmed billing header MUST still mark `runs.cost_status = 'uncertain'`, `runs.actual_cost_usd = NULL`, and preserve uncertain billing semantics (never silently treating an unverified HTTP `200` as confirmed zero/exact cost!).
   - On provider HTTP `200` with verified billing header, persist `collector_cache` upsert + `observations` insert + `paid_operation_attempts.status = 'completed'` + `paid_operations.status = 'completed'` + `runs` cost accounting inside **one atomic transaction**.
   - **Never auto-reclaim `uncertain` or ambiguously dispatched operations:** `acquirePaidOperationReservation` explicitly refuses (`409 UNCERTAIN_PENDING_RECONCILIATION`) any `(workspace_id, operation_key)` whose latest status is `uncertain` until an `owner` explicitly reconciles it via `POST /api/projects/:id/enrich/treg/reconcile`.
4. **Updated Stale-Run Reconciler State Machine (Serialized with Dispatch):**
   - Acquires `FOR UPDATE` locks on `runs`, `paid_operations`, and `paid_operation_attempts` in deterministic lock order (`runs` → `paid_operations` → `paid_operation_attempts`).
   - If `dispatched_at IS NULL` AND zero attempts reached `dispatching`/`uncertain`/`completed`: **atomically cancels/invalidates the queued `pg-boss` job** (`boss.cancel("treg.execute-paid", jobId, { db: txAdapter })`) AND transitions `runs.status = 'failed'`, `cost_status = 'not_charged'`, `actual_cost_usd = 0`, and `attempt.status = 'failed_not_charged'` — guaranteeing a late worker pickup can NEVER dispatch HTTP after reconciliation!
   - If `dispatched_at IS NOT NULL` OR any attempt is `dispatching`/`uncertain`: transitions `runs.status = 'failed'`, `cost_status = 'uncertain'`, `actual_cost_usd = NULL`, and `dispatching` attempts + `paid_operations` to `uncertain`.
   - Partial multi-target runs (e.g., Target A `completed`, Target B `uncertain`) → Target A's cache & observation are preserved, `runs.cost_status = 'uncertain'`, `actual_cost_usd = NULL`.
5. **Mandatory Crash-Injection Acceptance Gate (`M2c`):**
   Automated test matrix injecting faults at **all 10 points** and asserting **exact mocked HTTP call counts**:
   1. Crash before enqueue tx commit (or simulated `boss.send` returning `null`) → `0` HTTP calls, token unconsumed, tx rolled back.
   2. Crash after enqueue tx commit, before worker pickup → reconciler atomically cancels queued job + marks `failed` / `not_charged` → late worker pickup makes **`0` HTTP calls**.
   3. Crash after `reserved`, before `dispatching` commit → `0` HTTP calls, reconciles `failed` / `not_charged`.
   4. Crash immediately pre-dispatch (validation/fingerprint/lease expiry drift) → `0` HTTP calls, `failed` / `not_charged`.
   5. **Crash between committing `dispatching` and issuing HTTP** → **`0` actual HTTP calls**, **0 retries**, conservatively reconciles `uncertain` / `actual_cost_usd = null`.
   6. Crash post-dispatch (during HTTP wait) → `1` HTTP call, **0 retries**, reconciles `uncertain` / `actual_cost_usd = null`.
   7. Crash post-provider HTTP `200` before DB commit (plus HTTP `200` missing billing header check per `v041-hardening.test.ts:989`) → `1` HTTP call, **0 retries**, reconciles `uncertain`, blocks re-charge.
   8. Two distinct valid approvals racing for the same `(workspace_id, operation_key)` → exactly `1` HTTP call total, second rejected `409 DUPLICATE_IN_FLIGHT`.
   9. Stale worker lease expiry while original worker is hung → `owner_generation_token` / `last_attempt_id` guard prevents stale worker from mutating state; operation stays `uncertain` (no auto-reclaim).
   10. Partial multi-target run (target 1 succeeds, target 2 times out) → `2` HTTP calls total, target 1 cached & preserved, target 2 `uncertain`, run `uncertain` / `actual_cost_usd = null`.

### 5.2 P0.2 — Safe SQLite → Postgres Migration & Rollback (`scripts/migrate-sqlite-to-pg.ts`)

1. **Snapshot Acquisition (Never Copy `.db`/`.wal`/`.shm` Manually):**
   - For final cutover: enforce a **controlled write freeze** (stop legacy Next.js server & ensure zero active writers) and disable v2 `pg-boss` workers during import.
   - Use SQLite's **Online Backup API** (`sourceDb.backup(snapshotPath)` in `better-sqlite3`, creating a single self-consistent, WAL-merged snapshot file `benchmark.db.pre-v2-<timestamp>.sqlite`), then open that snapshot strictly `{ readonly: true }`.
2. **Explicit Schema v7 Live DB Lineage Handling:**
   - Detect source `schema_migrations` version (`7`, `8`, or `9`) and actual table existence via `sqlite_master`.
   - For the current v7 live DB, gracefully skip the 6 absent F1A/B4 tables (`cached_media_assets`, `workspace_media_settings`, `fee_schedules`, `tarif_pdf_watches`, `fee_schedule_snapshots`, `client_pool_estimates`), seed the default `workspace_media_settings` row for `workspace_id = 'default'`, and backfill F1A default columns on migrated `campaigns` rows (`channel = 'meta'`, `country = 'FR'`, `format = 'image'`, `theme = 'other'`, `target_segment = 'general_brand'`, `provenance = 'observed'`, `source_citations_json = '[]'`).
   - Backfill `fee_schedule_snapshots.seq` in exact source `ORDER BY rowid ASC` order when migrating v9 DBs.
   - Compute `content_sha256` from disk for every migrated `manual_captures` row.
   - For `cached_media_assets`: rows with `status IN ('failed', 'skipped')` have **no physical blob** (skip blob upload cleanly); multiple rows sharing one `content_sha256` / `local_rel_path` deduplicate into a single physical object upload while preserving all DB alias rows.
3. **Two-Phase Staged Import & Manifest Verification (Zero Blind `ON CONFLICT DO NOTHING`):**
   - **Phase 1 (Manifest & Blob Staging):** Generate a deterministic JSON manifest (`table row counts`, `primary keys`, `canonical row digests`, `physical blob paths + SHA-256 + byte lengths`). Stage-upload all physical blobs to `StorageProvider` (`local-fs` or S3/Ceph/R2) and verify `head(key).sizeBytes` + checksum match for every object **before** opening the Postgres DB transaction.
   - **Phase 2 (Atomic DB Publication):** Inside a single Postgres transaction:
     - Check target tables: if any conflicting PK exists, compare canonical row digest — **abort and fail closed** on any non-identical conflict (remove blind `ON CONFLICT DO NOTHING`; allow `--resume-verified` only when every existing row matches the manifest digest byte-for-byte, or explicit `--reset-target` on empty/staging DBs).
     - Insert all tables in topological FK order (including `connector_secrets` with `key_version = 0` legacy AAD, plus optional `--reencrypt-vault` flag to upgrade to `key_version = 1` workspace-bound AAD when `BENCHMARK_VAULT_KEY` is provided).
   - **Phase 3 (Post-Import Audit):** Verify exact row counts per table, FK integrity, JSONB validity, `connector_secrets` decrypt + SHA-256 fingerprint match (if key provided, zero plaintext output), and object existence for every migrated capture/cached media row.
   - **Approval Hash Compatibility Across Cutover:** Version the approval input hashing algorithm (`approval_tokens.inputs_hash_version`: `1` = legacy SQLite serialization, `2` = v2 deterministic sorted-key UTC-ms canonical JSON) AND **explicitly expire all unconsumed pre-migration `approval_tokens`** (`SET expires_at = LEAST(expires_at, $cutoverIso) WHERE consumed_at IS NULL`) during cutover so no pre-migration token can silently mismatch or execute against a changed hash format (users simply re-quote at `$0.00`).
4. **Point-of-No-Return Cutover & Forward-Recovery Policy (No Naive SQLite Rollback After Writes):**
   - **Pre-Cutover (Zero Postgres User Writes):** Instant rollback — keep legacy Next.js pointed at the untouched SQLite DB.
   - **Point of No Return:** The moment v2 reverse-proxy goes live and accepts its first production write in Postgres.
   - **Post-Cutover Policy = Forward Recovery Only:** Once Postgres accepts user writes, **do not roll back to SQLite** (true bidirectional SQLite rollback after writes/deletes/blob uploads would require a full tombstone + blob change journal; timestamp-filtered `updated_at > cutover` exports miss hard deletes and mutating joins). Instead, mitigate post-cutover defects via **forward fixes** (`perca` container image rollback to previous v2 build + automated `pg_dump` / Infomaniak PITR snapshots before every schema change). Keep the pre-cutover SQLite Online Backup snapshot archived strictly as a read-only forensic/re-migration reference.

### 5.3 P0.4 — Authorization Model, RBAC Matrix, MCP Parity & Sanitizer Expansion

1. **Verified-Credential-Only Actor Derivation (Strip Spoofable Client Headers/Bodies):**
   - Remove all `x-benchmark-actor` header and `body.actor` trust in legacy handlers (`external-comms`, `security-incidents`, `tarifs`, `client-pool`, etc.).
   - Actor identity (`"human"` vs `"agent"`), `userId`, `workspaceId`, and `role`/`scopes` are derived **exclusively** by Hono auth middleware from a verified Better Auth session OR a verified `api_keys` PAT.
   - **Reject Ambiguous Auth:** Requests presenting **both** a Better Auth session cookie and a `Bearer prc_pat_...` header are rejected with **`400 AMBIGUOUS_AUTH`** (fail closed).
   - **Live Checks on Every Request:** Verify active `workspace_members` membership (`status = 'active'`), PAT `revoked_at IS NULL`, `expires_at IS NULL OR expires_at > NOW()`, and required scope/role.
   - **Close Indirect PAT Media-Ingestion Bypass (`agent-hub-service.ts:810` → `campaigns-service.ts:524`):** Agent activation submissions (`target = "brand_activation"`) MUST pass `{ autoCacheMedia: false }` so PAT `agent:draft` callers cannot indirectly trigger outbound SSRF downloads, `ffmpeg` transcoding, or object storage writes. Media caching requires an explicit authenticated `owner`/`editor` trigger (`POST /api/media/cache`).
   - **Explicit B4 `agent:draft` Scope Resolution (`agent-hub-service.ts:933`):** B4 `tarif` and `client_pool` submissions currently mutate unlocked rows (`human_locked = false`) directly rather than queuing in a separate drafts table. In v2, these unlocked direct mutations are **explicitly scope-gated behind an opt-in PAT scope `agent:write_unlocked_tarif`** (NOT granted by default `agent:draft`!) AND strictly enforce mandatory citations, `human_locked = false`, atomic `revision`/`updatedAt` freshness check, and `created_by = 'agent'` audit tagging (while `external_comms`, `security_incidents`, `offer`, `branding`, and `brand_activation` remain pure reviewable drafts under `agent:draft`).
2. **Explicit RBAC & PAT Permission Matrix:**

| Capability / Route Group | `owner` | `editor` | `viewer` | PAT `agent:read` | PAT `agent:draft` | PAT `agent:write_unlocked_tarif` |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| Read projects, brands, runs, matrix, diff, feed, flows, exports | Yes | Yes | Yes | `/api/agent/**` & `/mcp` only | `/api/agent/**` & `/mcp` only | `/api/agent/**` & `/mcp` only |
| Read curated libraries (`external_comms`, `security_incidents`) | Yes | Yes | Yes | Via `/api/agent/.../libraries/:lib` & `/mcp` | Via `/api/agent/.../libraries/:lib` & `/mcp` | Via `/api/agent/.../libraries/:lib` & `/mcp` |
| Create/edit projects, folders, offers, campaigns, branding, captures, swipe boards, tarifs | Yes | Yes | No (`403`) | No (`403`) | No (`403`) | No (`403`) |
| Submit reviewable cited drafts (`external_comms`, `security_incidents`, `offer`, `branding`, `brand_activation` with `autoCacheMedia: false`) | Yes | Yes | No (`403`) | No (`403`) | **Yes** | No (`403`) |
| Mutate unlocked B4 `tarif` / `client_pool` rows (mandatory citations, `human_locked = false`, atomic revision guard) | Yes | Yes | No (`403`) | No (`403`) | No (`403`) | **Yes** (explicit opt-in scope) |
| Accept/reject drafts & toggle `human_locked` / `lockedFields` | Yes | Yes | No (`403`) | No (`403`) | No (`403`) | No (`403`) |
| Trigger free Layer 1 runs (`POST .../runs`) | Yes | Yes | No (`403`) | No (`403`) | No (`403`) | No (`403`) |
| Trigger media URL ingestion (`POST /api/media/cache`) & `tarifs/sync-datagouv` & PDF watch | Yes | Yes | No (`403`) | No (`403`) | No (`403`) | No (`403`) |
| Update workspace media settings (`PATCH /api/settings/media`) | Yes | No (`403`) | No (`403`) | No (`403`) | No (`403`) | No (`403`) |
| Credential-backed Treg calls (`find-page-id`, `treg/quote`, **`treg/execute`**, `enrich-reach*`, `treg/reconcile`) | **Yes** | No (`403`) | No (`403`) | No (`403`) | No (`403`) | No (`403`) |
| Vault read/write/delete (`/api/settings/vault`) | **Yes** | No (`403`) | No (`403`) | No (`403`) | No (`403`) | No (`403`) |
| Workspace invitations & member management (`/api/settings/invites`) | **Yes** | No (`403`) | No (`403`) | No (`403`) | No (`403`) | No (`403`) |
| Issue/revoke Agent PATs (`/api/settings/api-keys`) | **Yes** | No (`403`) | No (`403`) | No (`403`) | No (`403`) | No (`403`) |

3. **Invite-Only Registration Lifecycle:**
   - Public self-registration disabled (`ALLOW_PUBLIC_SIGNUP=false`).
   - Owner creates invite (`POST /api/settings/invites` with `email`, `role: 'editor' | 'viewer'`, TTL 72h). Only `sha256(inviteToken)` is persisted in `workspace_invites`.
   - Acceptance (`POST /api/auth/accept-invite`) validates unrevoked/unexpired token, verifies email match, creates Better Auth user + `workspace_members` row, and atomically marks `accepted_at = NOW()` (single-use) inside one transaction.
4. **Fix `mcp/server.mjs` `list_library_items` Parity & Remote HTTPS Guard:**
   - Add **`GET /api/agent/projects/:id/brands/:brandId/libraries/:library`** (`library ∈ external_comms | security_incidents`) behind PAT `agent:read` + `sanitizeAgentOutput()`, sharing the exact same tool handler as Streamable HTTP `/mcp` (**Perche**) so `mcp/server.mjs` never calls human-only routes.
   - In `mcp/server.mjs`: if `BENCHMARK_API_KEY` (or `PERCA_API_KEY`) is set AND `BENCHMARK_API_URL` is non-loopback, **require `https://`** (refuse plaintext `http://` PAT transmission!).
5. **Expanded Outbound Sanitizer (`packages/core/src/workspace/agent-sanitizer.ts`):**
   - Extend `SENSITIVE_OBJECT_KEY_RE` to redact **`localRelPath`**, **`local_rel_path`**, **`stored_rel_path`**, **`wrappedDekB64`**, **`wrapped_dek_b64`**, **`ciphertext_b64`**, **`iv_b64`**, **`auth_tag_b64`**, **`fingerprint_sha256`**, **`key_hash_sha256`**, **`token_hash_sha256`**, **`signedUrl`**, **`signed_url`**, **`presignedUrl`**.
   - Extend regex scrubbing to redact `prc_pat_[A-Za-z0-9_-]{16,}`, `BETTER_AUTH_SECRET`, `S3_SECRET_ACCESS_KEY`, `AWS_SECRET_ACCESS_KEY`, `DATABASE_URL` credentials (`postgres(?:ql)?://[^@]+@`), and S3/R2 signed query params (`X-Amz-Signature`, `X-Amz-Credential`, `X-Amz-Security-Token`).
   - Enforce `sanitizeAgentOutput()` uniformly across `/api/agent/**`, `/mcp` (both `content[].text` and `structuredContent`), Zod validation error responses, worker failure messages written to DB/SSE, and structured error logs.

### 5.4 P0.5 — Real Atomic Human-Lock & Concurrency Protection (All 5 Audited Races Fixed)

All 5 TOCTOU races audited by Astra are eliminated using monotonic `revision` columns, short atomic transactions, and strict separation of external I/O from DB transactions:

1. **Branding Draft Accept & Reject + Profile Update (`branding-evidence-service.ts:1293, 1457`):**
   - **Always lock the parent `project_brands` row `FOR UPDATE`** first (so serialization holds even when `brand_profiles` row does not exist yet!).
   - Inside **one short Postgres transaction**: re-read draft (`status = 'pending'`), recompute `snapshotFingerprint`, verify `lockedFields`, perform conditional `brand_profiles` insert/update (`WHERE brand_id = $id AND revision = $rev`), and atomically mark `branding_drafts SET status = 'accepted', reviewed_at = NOW() WHERE id = $draftId AND status = 'pending' RETURNING id` (throwing `409 DRAFT_ALREADY_REVIEWED` if `0` rows returned).
   - Guard draft **rejection** (`branding-evidence-service.ts:1457`) identically inside a transaction locking `project_brands` + **`UPDATE branding_drafts SET status = 'rejected', reviewed_at = NOW() WHERE id = $draftId AND status = 'pending' RETURNING id`** (throwing `409 DRAFT_ALREADY_REVIEWED` if `0` rows returned) so concurrent accept vs. reject can never both succeed.
2. **F1A Campaign Sync & Media Caching (`campaigns-service.ts:2319 / 2401`):**
   - **Strictly separate external HTTP/media caching from DB writes:** Run all `cacheCampaignAdsMedia` downloads/transcodes *outside* any DB transaction. Then inside a short transaction per campaign, lock the `campaigns` row (`FOR UPDATE`), re-read `locked_fields_json` and `source_type`, recompute allowed field merges against the live locked set, and update with `revision = revision + 1`.
3. **Meta EU Reach Enrichment (`treg/ad-details.ts:910`):**
   - Perform external Treg HTTP fetch *outside* DB transaction, then inside a short transaction lock `campaigns` (`FOR UPDATE`), re-read `locked_fields_json`, and update `estimated_reach` ONLY if `"estimatedReach"` is still unlocked (preserving ad-level metrics while respecting concurrent human locks).
4. **B4 Agent Tarif Drafts (`agent-hub-service.ts:920`) & Fee Schedule Mutations (`tarifs-service.ts:783`):**
   - Lock target `fee_schedules` row `FOR UPDATE`, verify `human_locked = false` AND `updated_at`/`revision` match inside the same transaction, and perform guarded `UPDATE ... WHERE id = $id AND human_locked = false AND revision = $rev RETURNING *` (plus snapshot insert in the same tx). Apply the identical pattern to `client_pool_estimates`.
5. **Swipe-Board Reorders (`swipe-boards-service.ts`):**
   - Lock the parent `swipe_boards` row (`SELECT id FROM swipe_boards WHERE id = $boardId FOR UPDATE`) at the start of every add/reorder/delete transaction so concurrent position rewrites serialize cleanly without duplicate/gapped positions.
6. **Mandatory Two-Connection Concurrency Test Gate (`M2a`):**
   - Open two independent `pg` clients against the same isolated test schema to prove zero lost human locks on branding draft accept, campaign sync, reach enrich, tarif draft update, client-pool recompute, and swipe-board concurrent reorders.

---

## 6. API, `pg-boss@10.4.2` Worker, SSE & Streamable HTTP MCP Contracts

### 6.1 Exact HTTP Contract Preservation (All 57 Legacy Files / 99 Handlers)

All 57 legacy Next.js route files (`99` HTTP handlers) map into 17 Hono modules under `apps/api/src/routes/` preserving 1:1 paths and payload contracts:
- `POST /api/projects/:id/enrich/treg/execute`: preserves `{ result }` envelope (`202` queued `{ result: { runId, status: "queued", quotedCostUsd, costStatus, results: [] } }` by default, or full `{ result: { runId, status, costStatus, actualCostUsd, results } }` when `?sync=1`). **Terminal Result Retrieval Contract:** `GET /api/runs/:id` returns `{ run, observations, result }` (including per-brand `result.results` summary reconstructed deterministically from `observations` + `paid_operation_attempts` for Layer 2 runs) so `treg-enrich-dialog.tsx` renders exact confirmed/uncertain/partial per-brand outcomes after SSE completion!
- `POST /api/projects/:id/swipe-boards/:boardId/items`: preserves **`200 { item, deduplicated: true }`** on duplicate pin (and `201 { item, deduplicated: false }` on insert) — **NOT `409`**.
- `POST /api/media/cache`: preserves synchronous `{ asset, cached, ... }` by default (`?async=1` opts into `202 { jobId, status: "queued" }` via `pg-boss` for bulk background caching so existing F1A callers/tests stay 100% compatible).
- Multipart upload limit: enforce `20 MB` on capture file bytes (`MAX_CAPTURE_BYTES`) separately from the `25 MB` Hono `bodyLimit` multipart envelope.
- Authenticated media headers: `GET /api/media/:assetId` uses **`Cache-Control: private, max-age=300, must-revalidate`** + `ETag` (NOT `immutable` 1-year headers on authenticated endpoints).

### 6.2 `pg-boss@10.4.2` Queue Architecture (Exact API & Retry Safety)

- **Exact `pg-boss@10.4.2` Worker Concurrency API:** Neither `teamSize` nor `localConcurrency` exists in `pg-boss@10.4.2` `WorkOptions`. Register N explicit `boss.work(queue, { batchSize: 1 }, handler)` workers (where `N = 1` for `treg.execute-paid`, `media.cache`, `tarifs.sync-datagouv`, `runs.reconcile-stale`; `N = 2` for `layer1.run` and `tarifs.watch-pdf`), paired with explicit in-handler `p-limit(3)` for `layer1.run` brand fan-out.
- **Timeout Cancellation via `AbortSignal`:** Wrap every handler with an `AbortController` tied to `expireInSeconds - 10s` and pass `signal` into `safeFetch` and `ffmpeg` subprocesses so timed-out jobs actually abort I/O/subprocesses instead of leaking background work after `Promise.race`!
- **Billing Retention:** Permanent paid-operation audit lives in our `paid_operation_attempts` + `paid_operations` tables (NOT `pg-boss` `deleteAfterSeconds`). Never rely on `pg-boss` `singletonKey` for permanent billing uniqueness (use our DB `UNIQUE (approval_token_id, operation_key)` + `paid_operations` lease).

| Queue | Worker Concurrency | `retryLimit` | `expireInSeconds` | Retry & Idempotency Contract |
| --- | :---: | :---: | :---: | --- |
| `layer1.run` | `2` workers (inner `p-limit(3)` per brand) | `2` (exponential backoff) | `600` | **Retry-safe BEFORE retries enabled:** deterministic observation key `(run_id, brand_id, capability, provider, endpoint)` upsert; throws retryable DB/network errors; monotonic progress counter computed from `COUNT(DISTINCT ...)` in DB (never resets backwards on retry) |
| **`treg.execute-paid`** | `1` serialized worker | **`0` (HARD ZERO)** | `300` | Single-tx enqueue with approval consumption; guarded `dispatching` commit before HTTP; `AbortSignal` propagation; zero auto-retry; crash-reconciles to `uncertain` |
| `media.cache` | **`1` worker (max 1 `ffmpeg` transcode)** | `3` (backoff) | `300` | Async cancellable `ffmpeg`/`ffprobe` subprocess; transactional quota/refcount reservation; SHA-256 content dedupe |
| `tarifs.watch-pdf` | `2` workers | `2` | `120` | Conditional `ETag`/`If-Modified-Since` (`304`) + SHA-256 diff via unified `safeFetch({ allowBinary: true })`; respects `human_locked` |
| `tarifs.sync-datagouv` | `1` worker | `2` | `180` | DB-enforced unique `(project_id, sync_key)` upsert skipping `human_locked` |
| `runs.reconcile-stale` | `1` worker (`*/5 * * * *`) | `0` | `60` | Reconciles orphaned Layer 1 (`failed`) and Layer 2 (`not_charged` if `dispatched_at IS NULL`, else `uncertain` / `actual_cost_usd = null`) |

### 6.3 Race-Free SSE `LISTEN/NOTIFY` Protocol (`GET /api/runs/:id/events`)

Ordered strictly to eliminate missed updates between initial snapshot and subscription:
1. Verify Better Auth session + `workspaceId` ownership of `runId`.
2. Ensure the API instance's **dedicated session-preserving `pg.Client`** has already committed `LISTEN "<namespace>_run_events"` (namespaced per test suite in Vitest!).
3. **Register** the in-memory subscriber listener for `runId` (buffering incoming notifications) **BEFORE** querying the DB.
4. Read the authorized DB snapshot (`{ run, observations, revision }`) and emit `event: run.snapshot` with `id: String(revision)`. If already terminal (`completed` | `failed`), emit terminal event and close immediately.
5. Worker commits DB update incrementing `runs.revision = runs.revision + 1` and emits a **compact `<8 KB` notification**: `SELECT pg_notify($channel, json_build_object('runId', $id, 'revision', $rev, 'status', $status)::text)`.
6. On notification, subscriber **coalesces** bursts, discards any `revision <= lastSentRevision`, fetches latest compact run/progress state if needed, and emits `event: run.progress` (or `run.completed` / `run.failed`, then closes stream).
7. Emit `: keepalive\n\n` every `15s` + `30s` periodic DB terminal check fallback in case a `NOTIFY` was lost across a Postgres reconnect (re-subscribes `LISTEN` + re-snapshots automatically on listener reconnect).
8. Client `useRunEvents` closes `EventSource` immediately upon receiving `run.completed` / `run.failed` and merges updates preserving the exact `{ run, observations }` TanStack Query shape.

### 6.4 Stateless Streamable HTTP MCP (`/mcp` — Perche Persona)

- **Start Stateless:** Implement `/mcp` cleanly as stateless Streamable HTTP (`POST /mcp` JSON-RPC 2.0, `serverInfo: { name: "perca-perche", version: "2.0.0" }`) first:
  - Validate `MCP-Protocol-Version` (`2025-06-18`, `2025-03-26`, `2024-11-05`), `Content-Type: application/json`, strict `Origin` header check (reject mismatched browser origins with `403`), and **MCP spec `Accept` header handling**: accept `application/json`, `text/event-stream`, or combined `application/json, text/event-stream` (returning `Content-Type: application/json` for stateless JSON-RPC responses and `406 Not Acceptable` only when neither media type is accepted).
  - Return **`202 Accepted`** (empty body) for valid JSON-RPC notifications (`notifications/initialized`, `notifications/cancelled`).
  - Return **`405 Method Not Allowed`** (with `Allow: POST`) on `GET /mcp` and `DELETE /mcp` until stateful server-initiated SSE sessions are genuinely needed.
  - Require `Authorization: Bearer prc_pat_...` (verified scopes `agent:read`, `agent:draft`, and opt-in `agent:write_unlocked_tarif`), route directly to `packages/core/src/mcp/tools.ts`, and wrap every result and error in `sanitizeAgentOutput()`.

---

## 7. `StorageProvider`, Async `ffmpeg`, Unified `safeFetch` & Postgres Test Harness

### 7.1 `StorageProvider` Contract & Async Media Pipeline

```ts
export type StorageReadResult =
  | {
      status: 200 | 206;
      stream: ReadableStream<Uint8Array>;
      contentLength: number;
      totalSize: number;
      contentType: string;
      etag?: string;
      range?: { start: number; end: number };
      cancel: () => Promise<void>;
    }
  | {
      status: 416;
      totalSize: number;
      contentRange: `bytes */${number}`;
    };
```

- **Shared RFC 9110 Single-Range Parser (`packages/core/src/storage/range.ts`):** Used identically by `LocalFsStorageProvider` and `S3StorageProvider`; rejects multi-range requests cleanly (falls back to `200` or returns `416` on unsatisfiable bounds).
- **Pre-Write Local Path Containment:** Validate target key & walk parent directories with `lstatSync`/`realpathSync` *before* writing temp files or final objects (no post-hoc check).
- **Transactional Quota & Refcount Coordination:** Acquire a workspace lock row (`SELECT * FROM workspace_media_settings WHERE workspace_id = $ws FOR UPDATE`) when reserving cache quota and committing/evicting `cached_media_assets` so concurrent downloads cannot overshoot `max_cache_mb` or delete a blob still referenced by an alias row.
- **Async Cancellable `ffmpeg` / `ffprobe`:** Replace synchronous `execFileSync` in `media-cache-service.ts:612` with `child_process.spawn` wired to `AbortSignal` (killing child process group on timeout/SIGTERM) with explicit `maxBuffer` and temp-file cleanup in `finally`.
- **Unified `safeFetch` (`packages/core/src/net/safe-fetch.ts`):** Merge F1A's binary downloader and B4's `allowBinary` into one DNS-pinned engine enforcing:
  - Hard binary `maxBytes` rejection (both declared `Content-Length` and streamed byte count, returning structured `MEDIA_TOO_LARGE` / `413` error without buffering excess bytes).
  - Proper `204` / `304 Not Modified` handling (preserving `ETag`/`Last-Modified` for PDF watchers).
  - Extended SSRF blocks: `172.16.0.0/12`, `100.64.0.0/10`, `169.254.0.0/16`, `fc00::/7` (including Tailscale `fd7a:115c:a1e0::/48`), `64:ff9b::/96`, `64:ff9b:1::/48`, `::ffff:0:0/96`, `::ffff:0:0:0/96`, and hostnames `host.docker.internal`, `gateway.docker.internal`, `metadata.google.internal`, `metadata.goog`, `*.internal`, `*.local`, `*.localhost`.

### 7.2 Isolated-Schema Postgres 16 Test Harness (`tests/helpers/pg-test-db.ts`)

Addresses every Postgres isolation subtlety:
1. **Shared Extensions Schema:** Global Vitest setup (`globalSetup`) installs `CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;` and `CREATE EXTENSION IF NOT EXISTS unaccent SCHEMA public;` **once** in `public` before suites run.
2. **Per-Suite Schema Isolation Everywhere:** Each suite generates a **hyphen-free** hex identifier (`const suiteHex = crypto.randomUUID().replace(/-/g, "")`), creates `CREATE SCHEMA "test_${suiteHex}"`, and passes `options: "-c search_path=test_${suiteHex},public"` to **every** connection pool/client created for that suite: Drizzle app pool, migration runner, `pg-boss` (**`schema: "pgboss_${suiteHex}"`** — strictly hyphen-free per `pg-boss` identifier rules!), and SSE `LISTEN` client!
3. **Isolated Drizzle Journal & `NOTIFY` Channel:** Configure Drizzle migrator with `migrationsSchema: "test_${suiteHex}"` and namespace SSE `NOTIFY` channels as `run_events_${suiteHex}` so parallel Vitest suites never cross-talk.
4. **Fast Per-Test Reset:** Provide `resetTestTables(db)` (`TRUNCATE ... RESTART IDENTITY CASCADE` + re-seed default workspace) to preserve existing per-test clean-slate semantics without recreating schemas on every `it()`.
5. **Deterministic Teardown:** `afterAll` explicitly stops `pg-boss` workers, closes SSE `LISTEN` client, drains all `pg.Pool` instances, and only then runs `DROP SCHEMA "test_${suiteHex}" CASCADE; DROP SCHEMA IF EXISTS "pgboss_${suiteHex}" CASCADE;`.

---

## 8. Frontend Parity Plan (`apps/web`)

- **Browser-Safe Shared Package:** Extract all pure TS DTOs, label helpers, URL formatters, and Zod schemas into `@perca/core/shared` so `apps/web` never accidentally pulls Node/PG/Vault code into Vite bundles.
- **TanStack Router URL Tree:** `/login`, `/invite/$token`, `/projects/$projectId/{overview,price-chart,changes,campaigns,tarifs,flows,swipe-boards}`, `/projects/$projectId/brands/$brandId/$tab` (`?highlightCampaign=&highlightOffer=`), `/settings/{vault,media,api-keys,invites}`.
- **Workspace-Scoped TanStack Query Keys:** Prefix every query key with `workspaceId` (e.g., `["ws", workspaceId, "projects", projectId, "detail", { runId, compareRunId }]`) and call `queryClient.clear()` on logout or workspace switch so zero cross-account cached data can ever flash.
- **Preserve `{ run, observations }` SSE Merge Shape:** `useRunEvents` updates `queryKeys.runs.detail(ws, runId)` preserving `{ run, observations, result }` and invalidates `projects.detail` on terminal state.
- **Base UI Stable (`^1.0.0`) Audit Across All 5 Consumer Files / 6 Imports:**
  - `primitives.tsx` (`Progress`, `Separator` — 2 imports)
  - **`treg-enrich-dialog.tsx`**, **`settings-vault-dialog.tsx`**, **`new-project-dialog.tsx`**, **`brand-dossier-drawer.tsx`** (4 files importing `@base-ui/react/dialog`: `Dialog.Root`, `Portal`, `Backdrop`, `Popup`, `Title`, `Description`, `Close` — verify focus trap, escape close, and portal styling on `1.0.0` stable).
- **Lazy Splitting:** Split `branding-tab.tsx` (`1,500` LOC), `offers-tab.tsx` (`1,025` LOC), `campaigns-tab.tsx` (`861` LOC), and modal dialogs into lazy chunks.
- **Scope Discipline:** Defer FTS tuning, TanStack Table redesign, and net-new F1B/F1C screens until **100% baseline UI parity** (including mocked paid Treg execute + `uncertain` / partial-run error UI states) passes in `M5b`.

---

## 9. Refined Sequential Implementation Slices (`M0`..`M6b`)

Each slice fits **one T3 Code thread** + **one independent Astra 6.3 (`high`) review** with `$0.00` live paid spend.

| Slice | Focus & Exact Deliverables | Primary Verification Gate (`$0.00` spend) | Rollback Path |
| --- | --- | --- | --- |
| **`M0`** | **SQLite Reconciliation:** Commit/merge F1A (`#8`) + B4 (`#9`) onto `main`; lineage-aware migration check (name + shape); fix F1A assertions (`f1a-multichannel-media-cache.test.ts:171,227`); fix `brands/[brandId]/route.ts:15` advertiser overrides; add channel-aware `(channel, adArchiveId)` creative identity; generate 99-handler contract manifest; rebase `feat/v2-stack-migration`. | All 16 Vitest suites (`17,505` LOC) + `tsc --noEmit` green on SQLite; manifest lists all 57 files / 99 handlers. | Git revert on `main` (sibling worktrees intact). |
| **`M1a`** | **Monorepo & Test Harness:** `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `biome.json`, `tsconfig.base.json`, `docker-compose.yml` (Postgres 16), GitHub Actions CI skeleton, `tests/helpers/pg-test-db.ts` (shared extensions, per-suite `search_path`, isolated Drizzle journal + `pg-boss` schema + namespaced `NOTIFY`, clean teardown). | `pnpm lint && pnpm typecheck`; parallel Vitest schema isolation & teardown smoke test green on Postgres 16. | Delete workspace scaffold; legacy app untouched. |
| **`M1b`** | **Postgres Schema & Baseline Migration:** `packages/core/src/db/{schema.ts,index.ts,errors.ts,jsonb.ts}` with full 27-table ownership matrix (§4.1), composite FKs (`offer_campaigns`, `fee_schedules`), `paid_operation_attempts`, `fee_schedule_snapshots.seq`, `revision` columns, `workspaces` + auth/invite/PAT tables, `0000_v2_baseline.sql`, `packages/core/presets/`. | Migration idempotency; FK cascade + composite ownership rejection tests; PG `23505` unique checks; `import.meta.url` preset load. | Drop `packages/core`; legacy `src/` untouched. |
| **`M2a`** | **Async Domain Services & Concurrency Fixes:** Port all domain/workspace services to async Postgres (`db.transaction(async tx)`), replace `rowid ASC` with `seq`, convert `price_chart_items` & `data.gouv` sync to atomic upserts, typed `readJsonb` + JSONB predicates, fix all 5 TOCTOU human-lock/reorder races (§5.4). | All ported domain suites green + **mandatory two-connection concurrency test gate** proving zero lost locks on branding/campaigns/reach/tarifs/client-pool/swipe-boards. | Legacy SQLite services untouched in root `src/`. |
| **`M2b`** | **Vault, SSRF, `StorageProvider` & Async `ffmpeg`:** Versioned Vault (`key_version = 0` legacy AAD + `key_version = 1` workspace AAD + `wrapped_dek_b64`), unified `safeFetch` (binary size cap + `304`/`204` + extended Docker/Tailscale/metadata SSRF blocks), `StorageProvider` (`local-fs` pre-write containment + `s3` Ceph/R2 + typed `416` + single-range parser), transactional media quota/refcount, async cancellable `ffmpeg`. | `StorageProvider` contract suite (`200`/`206`/`416`/cancel) on `local-fs` & mocked S3; extended SSRF matrix (`172.17.0.1`, `100.64.0.1`, `fd7a:115c:a1e0::1`, `host.docker.internal`, `169.254.169.254`); `key_version = 0` decrypt test; async `ffmpeg` cancellation test. | Additive inside `packages/core`. |
| **`M2c`** | **Paid Execution State Machine:** Atomic single-tx token consumption + run creation + `paid_operation_attempts` reservation + `pg-boss@10.4.2` enqueue (`db: txAdapter` in 3rd arg, abort on `null` jobId); serialized `FOR UPDATE` dispatch & reconciliation; HTTP `200`-without-billing-header `uncertain` preservation (`v041-hardening.test.ts:989`); anti-reclaim for `uncertain`; atomic queued-job cancel on pre-dispatch reconcile. | **Mandatory 10-point crash-injection test gate** (§5.1.5) asserting exact mocked HTTP call counts (including crash between `dispatching` commit and HTTP = `0` calls / `uncertain`, post-enqueue reconcile cancels queued job = `0` calls, `0` retries on post-dispatch crashes, `1` call on racing approvals). | Additive inside `packages/core/src/treg`. |
| **`M2d`** | **SQLite → Postgres Migration CLI:** `scripts/migrate-sqlite-to-pg.ts` using Online Backup API snapshot, explicit v7/v8/v9 lineage handling, `manual_captures` SHA-256 backfill, failed/skipped & multi-alias media handling, B4 benchmark `brand_id` preservation, `inputs_hash_version` + expire unconsumed legacy approvals, staged blob upload + manifest verification before atomic DB commit, conflict fail-closed, optional `--reencrypt-vault`, forward-recovery runbook. | End-to-end migration test against a backup copy of live `data/benchmark.db` (v7) + synthetic v9 DB with captures/media/tarifs; verifies exact row counts, vault decrypt, blob checksums, conflict abort, expired legacy approvals, and idempotent `--resume-verified`. | Source SQLite is never modified (read-only snapshot). |
| **`M3a`** | **Auth, RBAC & Policy/HTTP Isolation:** Better Auth (`drizzleAdapter`, seeded local sessions, `ALLOW_PUBLIC_SIGNUP=false`, single-use `workspace_invites`), PAT (`prc_pat_...` in `api_keys`) verification, ambiguous PAT+session rejection (`400`), verified-credential-only actor derivation, RBAC matrix (§5.3.2 including opt-in `agent:write_unlocked_tarif` & `autoCacheMedia: false` on agent activations), `apps/api/src/cli/seed-owner.ts`. | Full RBAC policy & HTTP unit/integration isolation tests across all 6 roles/scopes (reads, writes, nested ID substitution, `collector_cache`, exports, direct media/capture access, indirect PAT media bypass blocked). *(End-to-end job & SSE isolation verified in `M4b`.)* | Additive inside `apps/api`. |
| **`M3b`** | **Hono API (All 99 Handlers) & Expanded Sanitizer:** All 17 Hono route modules matching the `M0` 99-handler contract manifest (`{ result }` + `GET /api/runs/:id` terminal `result.results`, `200 { deduplicated: true }`, `20 MB` file vs `25 MB` multipart, `private, max-age=300` media headers, new `/api/agent/.../libraries/:library`), `AppType` RPC export, expanded `sanitizeAgentOutput()` across responses/errors/logs. | All ported HTTP suites via `app.request()` matching the 99-handler manifest + expanded sanitizer leakage suite (`localRelPath`, snake_case vault keys, `prc_pat_`, signed URLs, `DATABASE_URL`). | Legacy Next.js API runs independently until `M6b`. |
| **`M4a`** | **`pg-boss@10.4.2` Worker & Graceful Shutdown:** Separate worker entrypoint, explicit connection pool budget (API producer `max: 2`, worker `max: 6`), explicit `boss.work` registrations (no `teamSize`/`localConcurrency`), `AbortSignal` handler timeout cancellation, retry-safe `layer1.run`, `media.cache` (1 concurrent transcode), `tarifs.watch-pdf`, `tarifs.sync-datagouv`, `runs.reconcile-stale` cron, hard `retryLimit: 0` `treg.execute-paid`, `SIGTERM` drain. | End-to-end `pg-boss@10.4.2` integration suite on Postgres 16 (hyphen-free `pgboss_<hex>` schema): Layer 1 retry idempotency (monotonic progress, zero duplicate observations), `treg.execute-paid` zero-retry crash test, `AbortSignal` cancellation, graceful shutdown. | Toggle inline execution fallback; `M3b` HTTP API intact. |
| **`M4b`** | **Race-Free SSE, Stateless Streamable HTTP `/mcp` (Perche) & E2E Isolation:** Dedicated `LISTEN` client, register-before-snapshot ordering, compact `<8 KB` `(runId, revision)` payloads, stale-revision discard, reconnect resnapshot + terminal fallback; stateless `/mcp` (`perca-perche`, `Accept` `application/json` & `text/event-stream`, `202` notifications, `405` GET/DELETE, `Origin` + protocol-version + `prc_pat_` validation); update `mcp/server.mjs` (HTTPS required for remote PAT + agent library endpoint). | SSE race/reconnect/coalescing tests; Streamable HTTP `/mcp` protocol + `Accept` + auth + origin + sanitizer suite; `mcp/server.mjs` stdio suite against Hono API; **full end-to-end cross-workspace job + SSE isolation gate**. | `GET /api/runs/:id` JSON fallback + `/api/agent/**` remain live. |
| **`M5a`** | **Vite SPA Shell, Router & Auth UI:** `apps/web` (`@perca/web`) scaffold (Vite 6, React 19, `@tailwindcss/vite`, Notra OKLCH tokens, `@perca/core/shared`), TanStack Router URL tree, workspace-scoped TanStack Query keys + logout cache clear, `apiClient`, `/login`, `/invite/$token`, `/settings/{api-keys,invites,media}`, `useRunEvents` SSE hook preserving `{ run, observations, result }`. | `pnpm --filter @perca/web build` clean; login/invite/logout cache-clear & deep-link routing smoke tests; zero Node imports in client bundle. | Legacy Next.js UI runs on `:3000` until `M6b`. |
| **`M5b`** | **Full Domain Tabs, 4 Base UI Dialogs & Mocked Browser Parity:** Migrate all 29 workspace components, upgrade `@base-ui/react` to `^1.0.0` stable across all 5 consumer files / 6 imports (`primitives.tsx` + 4 Dialog consumers: `treg-enrich`, `settings-vault`, `new-project`, `brand-dossier`), lazy-split `branding`/`offers`/`campaigns` tabs, full parity verification including mocked paid Treg execute + `uncertain`/partial UI states. | Bundle chunk verification (`chunk-branding`, `chunk-offers`, `chunk-campaigns`); automated + manual parity checklist across all 8 tabs, 4 Base UI dialogs, SSE live bar, captures, exports, and mocked Treg confirmed/uncertain/partial states. | Legacy Next.js UI still untouched. |
| **`M6a`** | **Production Docker / Infomaniak (or Cloud Run + Neon + R2) Cutover:** Multi-stage `perca` `Dockerfile` (Node 22 + `ffmpeg`, non-root), `docker-compose.prod.yml` (split `api` + `worker` with mem/cpu caps, same-origin reverse proxy with `X-Accel-Buffering: off`), Infomaniak Ceph S3 wiring (plus documented zero-code-change Cloud Run `europe-west9` + Neon direct endpoint + Cloudflare R2 deployment manifest), `docs/deployment-runbook.md`, controlled write-freeze cutover of live `benchmark.db` via `M2d` CLI + forward-recovery runbook. | Clean `docker build -t perca .` + `docker compose up` healthcheck; `ffmpeg` verified in container; full staging cutover rehearsal on backup of live `benchmark.db` with all 5 French banks verified live. | Pre-cutover: point back to SQLite; Post-cutover: **forward recovery** (v2 container rollback + `pg_dump`/PITR; no naive SQLite rollback after writes). |
| **`M6b`** | **Legacy Retirement:** Tag `pre-v2-nextjs-final`, delete legacy `src/`, `next.config.ts`, `postcss.config.mjs`, root `drizzle.config.ts`, `package-lock.json`, remove `next`/`@tailwindcss/postcss` (keeping `better-sqlite3` isolated to `scripts/migrate-sqlite-to-pg.ts` or removing after cutover sign-off). | Full `pnpm lint && pnpm typecheck && pnpm test && pnpm build` green on clean checkout; grep confirms zero `next/server` or `process.cwd()` preset refs. | Restore from `pre-v2-nextjs-final` tag. |
