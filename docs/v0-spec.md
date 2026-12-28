# Competitor Marketing Benchmark — v0 Specification (v0.3 · Build-Ready)

**Status:** Final v0.3 build spec (incorporates live spike, Grill-Me decisions, and independent architectural review on 2026-12-28)
**Evidence artifacts:** [fr-retail-banking.json](../spike/results/fr-retail-banking.json), [example-com.json](../spike/results/example-com.json)
**Spike runner:** [run-spike.mjs](../spike/run-spike.mjs)

---

## 1. Product Goal & Core Invariants

Build a **sector-agnostic competitor marketing benchmark workspace** that proves two things cleanly before expanding to more connectors and pillars:
1. **Real weekly free value (Layer 1):** Saved benchmark projects with pinned identities and reliable run-over-run tracking of **changed homepage claims, CTAs, and promos** (with before/after evidence and source links), supported by fast open-data context (FR company registry, DNS/MarTech, Apple App Store, offer reachability, and EU DSA deep links).
2. **Real metered BYOK enrichment (Layer 2 via Treg):** An encrypted in-app Settings Vault + one strictly allowlisted, cost-guarded **Treg** endpoint (`virloai.meta-ads.library.advertiser` by pinned Meta Page ID) proving end-to-end token security, upfront approval, caching, and capability-based rendering before adding connector #2.

### Non-Negotiable Invariants
1. **Sector-agnostic core:** Any user can benchmark **2–6 competitor domains** in any industry. The public French retail banking benchmark (`boursobank.com`, `fortuneo.fr`, `hellobank.fr`, `revolut.com`) ships strictly as a standalone demo preset JSON ([fr-retail-banking.json](../spike/presets/fr-retail-banking.json)), never hardcoded into core schemas, collectors, or UI.
2. **Immutable capability-based observations:** Every observation records `(brand, capability, provider, endpoint, schema_version, fetched_at, evidence, status, typed_value)`. UI and diffs operate on **capabilities**, never hardcoded collector IDs, so adding a second provider requires zero UI or schema changes.
3. **Honest diffs only:** Compare only equivalent successful observations. A `403` WAF block, changed pin, timeout, or truncated ad page **never** implies a removal or price/ad drop.
4. **Key separation & safe secrets (OWASP):** Encrypt saved tokens at rest (AES-256-GCM in SQLite), keep the master key **strictly outside `DATA_DIR` and backups**, fail closed on vault operations if the master key is missing (while keeping free Layer 1 runs fully usable), and never expose plaintext tokens in browser responses, logs, or exports.
5. **Safe outbound networking (SSRF):** Validate resolved public IP addresses on every outbound HTTP fetch and every redirect hop before connecting. Block loopback, RFC1918 private ranges, link-local/metadata (`169.254.0.0/16`), IPv6 ULA (`fc00::/7`), and CGNAT/Tailscale (`100.64.0.0/10`). Never bypass WAFs, JS challenges, CAPTCHAs, or login walls.
6. **Honest coverage framing:** Reachable offer URLs do not prove price changes, and EU DSA deep links do not supply ad counts. Broad multi-pillar coverage is an aspiration unlocked only after v0 proves weekly reuse and BYOK reliability.

---

## 2. Verified Live-Source Matrix

### Layer 1 Open-Data Collectors (Zero-Key, Free)

| Capability | Provider / Source | v0 Status | Observed Caveats & Required Guardrails |
|---|---|---|---|
| `homepage_messaging` | Direct public HTML fetch (`cheerio`) | **Works Free (primary weekly signal)** | Extracts hero H1/H2 claims, meta description, top CTA labels, promo/bonus keyword snippets, plus source URL and capture timestamp for before/after diffs. Degrades honestly to `blocked` on WAF `403` (`revolut.com`). |
| `company_identity` | `recherche-entreprises.api.gouv.fr` | **Works Free (context)** | 4/4 live (~250 ms). Requires operating-entity scoring + manual **Pin SIREN** override (`Fortuneo` raw search ranked works council/SCI first) + parent-entity label (`Hello bank!` -> `BNP PARIBAS`). FR-only (`unavailable` for non-FR). |
| `mobile_app` | Apple iTunes Search / Lookup API | **Works Free (context)** | 4/4 live (~200 ms). Requires `sellerUrl` domain match or exact-word + rating guard to prevent false positives (`example.com`). |
| `comms_martech` | DNS (SPF/DMARC/MX/NS/DKIM) + HTML tags | **Works Free (context)** | Must include **Cloudflare DoH fallback** (`cloudflare-dns.com/dns-query`) when local UDP DNS returns `EREFUSED` (`revolut.com` TXT). Ignore RFC 7505 null DKIM (`p=`). Pre-consent HTML hints only. |
| `offers_pricing` | Discovered / Pinned Offer URLs | **Partial Free (context)** | Reachability + content-type + static price token presence only. Does **not** prove price changes on JS/PDF pages (`fortuneo.fr`) or WAF-blocked domains (`revolut.com`). |
| `paid_ads_dsa` (Layer 1) | Meta, Google, TikTok EU DSA URLs | **`link_only`** | All 3 platforms block zero-key extraction (Meta `403` JS gate, Google/TikTok SPA shells). Layer 1 provides verified deep links only. |

### Layer 2 First Live BYOK Proof-Point: Treg (`https://treg.to`)

- **Strict v0 scope:** **One allowlisted, manually triggered endpoint** — Meta Ad Library advertiser lookup by pinned Meta Page ID (single page, e.g. `virloai.meta-ads.library.advertiser`). No generic catalog browser in v0.
- **Verified auth contract:** Send header **`X-Treg-Token: <token>`** to `POST https://treg.to/call/{endpoint_id}`. **Never** send `Authorization: Bearer` to `/call/`.
- **Metered cost & idempotency rules:**
  1. Look up the fresh fixed per-call price from Treg's public catalog metadata at runtime (`GET https://treg.to/catalog/meta-ads` / endpoint metadata; observed candidate ~$0.01/call, must verify live).
  2. Quote `uncached_calls × fresh_fixed_rate`. **Reject immediately** if price is unknown or changed since quote.
  3. Bind a **single-use approval token** to `(normalized_inputs, credential_fingerprint, quoted_total_usd, expires_at)`.
  4. Deduplicate double-clicks / concurrent identical requests (`Idempotency-Key` + local in-flight lock).
  5. Record `actual_cost_usd` or mark `cost_status: "uncertain"` on ambiguous network errors/timeouts. **Never auto-retry ambiguous paid timeouts.**
  6. Cache successful Treg responses for `24h` in SQLite (distinct from Treg `Idempotency-Key` replay).

---

## 3. Data Model & SQLite Storage (`DATA_DIR/benchmark.db`)

- `projects` (`id`, `folder_id` nullable for future Folders, `name`, `description`, `country`, `preset_id`, `created_at`, `updated_at`)
- `project_brands` (`id`, `project_id`, `domain`, `name`, `position`, `aliases_json`, `overrides_json` — `legalEntityId`, `offerUrls`, `appleAppId`, `googlePlayId`, `metaPageId`)
- `runs` (`id`, `project_id`, `status`, `layer_scope`, `inputs_snapshot_json` immutable, `quoted_cost_usd`, `actual_cost_usd`, `cost_status`, `started_at`, `completed_at`)
- `observations` (`id`, `run_id`, `brand_id`, `capability`, `provider`, `endpoint`, `schema_version`, `status`, `latency_ms`, `cached`, `cost_usd`, `evidence_json`, `typed_value_json`, `warnings_json`, `links_json`, `error_json`, `fetched_at`)
- `collector_cache` (`cache_key`, `capability`, `provider`, `domain`, `payload_json`, `fetched_at`, `expires_at`)
- `connector_secrets` (`secret_key` PK, `provider`, `ciphertext_b64`, `iv_b64`, `auth_tag_b64`, `fingerprint_sha256`, `hint_last4`, `last_verified_at`, `updated_at`)
- `approval_tokens` (`token_id` PK, `project_id`, `endpoint`, `inputs_hash`, `credential_fingerprint`, `quoted_total_usd`, `expires_at`, `consumed_at`)

### Vault Master Key Separation (OWASP)
- Resolve 32-byte AES-256-GCM master key in this exact order:
  1. `BENCHMARK_VAULT_KEY` environment variable (standard path for Coolify / production).
  2. External local key file outside `DATA_DIR` (e.g. `BENCHMARK_VAULT_KEY_FILE` or `~/.config/marketing-benchmark/vault.key` mode `0600`).
- **Never** store the master key inside `DATA_DIR` (`./data/`).
- If no master key is configured, vault save/read/paid-Treg calls **fail closed** with a clear setup banner, while all free Layer 1 benchmark runs keep working cleanly.

---

## 4. Tech Stack & Build Order (Reordered per Review)

- **Framework:** Next.js (App Router) + TypeScript (`output: "standalone"` Coolify-ready).
- **Database:** SQLite (`DATA_DIR/benchmark.db`) via Drizzle ORM + `better-sqlite3` (`serverExternalPackages: ["better-sqlite3"]`).
- **UI:** Tailwind CSS + **Notra UI** (`@notra` shadcn registry, verifying license & Base UI/Tailwind compatibility first; clean fallback to standard shadcn/Radix for any incompatible component).
- **Progress updates:** Simple polling on `GET /api/runs/[id]` (defer SSE until actually needed).

### Reordered 4-Slice v0 Build Plan

| Slice | Scope | Required Verification |
|---|---|---|
| **Slice 1 — Core Engine, Immutable Store, SSRF Guard & Weekly Messaging Diff** | Next.js + SQLite schema (`projects`, `project_brands`, `runs`, `observations`, `collector_cache`), SSRF validator (all outbound fetches + redirects), Layer 1 collectors ported from `spike/` + DoH fallback + **Homepage Messaging** extraction (hero claims, CTAs, promos + evidence/source links), and strict equivalent-only diff engine. | Unit tests for SSRF blocking (`127.0.0.1`, `100.64.0.1`, `169.254.169.254`, redirect to private IP), DoH fallback, entity scorer, null-DKIM guard, iTunes false-positive guard, and diff engine (proving `403`/changed pin/truncated page never flags a removal). |
| **Slice 2 — Encrypted Vault (Separated Master Key) + Allowlisted Treg BYOK** | AES-256-GCM vault with external master key (fail-closed when missing, Layer 1 unaffected), Settings save/replace/remove UI & API (no plaintext return), single allowlisted Treg endpoint (`virloai.meta-ads.library.advertiser` by pinned Meta Page ID, `X-Treg-Token`), runtime price check, single-use approval token, double-click dedup, cost recording (`actual` / `uncertain`), zero auto-retry on ambiguous timeouts. | Automated tests covering: missing master key fail-closed, vault save/replace/remove, cancel before approval, cache hit (`$0`), invalid key handling, unknown/changed price rejection, double-click deduplication, and ambiguous timeout recorded as `uncertain` without retry. (Do NOT trigger live paid calls in automated tests.) |
| **Slice 3 — Capability-Based Matrix, Saved Projects & Brand Dossier UI** | Notra UI (`@notra`) check + Saved Projects sidebar, demo preset loader (`FR Retail Banking`), polling run progress, capability-based comparison matrix, weekly before/after Homepage Messaging diff view with source links, Brand Dossier drawer (raw evidence, Pin SIREN / Offer URL / Meta Page ID / App ID), and basic JSON/Markdown export. | Live local browser check: create project from FR banking preset, run twice and confirm before/after messaging view + honest `revolut.com` `blocked`/`partial` badges + clean `example.com` non-FR project; verify a second provider fixture renders in the same capability matrix with zero UI or schema changes. |
| **Slice 4 — Independent Read-Only Review & Weekly Reuse Gate** | Separate read-only review of actual built code, vault security, SSRF, and diff semantics; then user tests real weekly value + one separately approved live Treg enrichment before adding connector #2. | Pass verdict on actual diff + confirmed real user decision informed by a second weekly run. |

---

## 5. Planned Feature Backlog (Post-v0 Roadmap)

### v1 — Organization, Manual Capture & Connector Expansion (After v0 Proves Weekly Reuse & Treg BYOK)
- **Benchmark Folders / Workspaces:** Group multiple Benchmark Projects into folders (e.g., *Banking*, *E-commerce*, *Client Pitches*) using the `folder_id` hook already reserved on `projects`.
- **Manual Target Capture Vault ("Human-Captured Evidence"):** Dedicated section inside each target's Brand Dossier where the user can upload artifacts that agents/APIs cannot publicly fetch — with **premade placeholder cards prompting manual capture**, such as:
  - *Logged-in App UI & UX* (screenshots / screen recordings behind KYC or auth)
  - *Onboarding & Signup Flow* (step-by-step captures)
  - *Private Tariff / Fee Brochure PDF*
  - *Lifecycle / CRM Emails & Push Notifications*
  - *Custom Notes & Competitor Tear-Downs*
  Uploaded assets live in `${DATA_DIR}/uploads/<project_id>/<brand_id>/` and sit alongside automated observations in the target dossier.
- **Additional BYOK Connectors:** Dedicated adapters for **Meta Ad Library Graph API** (free verified token), **Pappers** (FR accounts & directors), **Apify**, **DataForSEO**, and **TikTok Commercial Content API**, plus Treg catalog browser once multi-endpoint usage is justified.
- **Exports & Ops:** Broad CSV/deck exports, SSE streaming if polling feels slow, scheduled weekly runs, and Coolify VPS deployment with access control.

### v2 — Deep Intelligence Pillars
- AI cross-competitor positioning synthesis, Flow Vault auto-slicing + Mobbin links, Mystery Shopper alias inbox, and AEO/GEO brand visibility tracking (reusing Notra UI's AI Search/Chat cards).

---

## 6. v0.4 to v0.6 Product & UX Architecture (2026-12-28 · Locked)

### Core UX Principle: Marketer-First Surface + Optional Dev Mode
- **Default UI (Marketer View):** Hide all engineering jargon (`Layer 1`, `BYOK`, `Endpoint`, `Provider`, `incomparable`, `link_only`, `SIREN/NAF`, `DoH`, `observations`, `Master key`). Use plain labels (`Refresh Data`, `Ad Library`, `Company Info`, `Offers & Pricing`, `Website & Messaging`, `Unavailable`, `Settings`).
- **Dev Mode Toggle:** Global switch in the top header (persisted in `localStorage`) that reveals technical diagnostics on demand: provider names, endpoints, HTTP codes, latencies, DNS/MarTech raw hints, cache state, raw JSON evidence, and Treg quote/cost traces.

### Workspace Navigation & Information Architecture
- **Left Sidebar Tree (`Folders > Saved Projects > Brands`):**
  - Add a `folders` table (`id`, `name`, `position`, `created_at`) wired to the existing `projects.folder_id` column, with folder creation/assignment and an Uncategorized group.
  - Under each Saved Project, render its tracked **Brands** directly in the tree.
  - Clicking a **Project** opens the cross-brand **Project Overview** (clean side-by-side summary, What Changed feed, and trend placeholders/charts).
  - Clicking a **Brand** opens that brand's full-page **8-Category Brand Workspace** (replacing the cramped side drawer as the primary view).
- **Custom Entry URL per Brand:** Add optional `entryUrl` (e.g. `https://www.axa.fr/compte-bancaire.html`) to `BrandOverrides` so multi-brand domains (like `axa.fr` hosting AXA Banque under a subpath) scan the exact banking landing page for Website & Messaging instead of the parent corporate root. Validate `entryUrl` through the existing SSRF public-IP guard.

### 8-Category Brand Workspace Structure
1. **Overview & Trends:** Brand snapshot KPIs + multi-run evolution charts (rating trends, review volume, change timeline once 2+ runs exist).
2. **Branding:** Slow-moving brand profile (target audience, value proposition, tone of voice, visual/editorial guidelines, homepage hero claims). Hybrid model: auto-seeded from public captures + editable human-locked fields + optional on-demand AI draft with citations (v0.5).
3. **Campaigns:** Folder per marketing campaign (e.g. `Pink Weekend`, `Welcome Bonus`) grouping creatives, dates live, EU reach/targeting, hooks, and landing pages. Hybrid model: rule-based grouping + Treg Meta Ads import + manual folders + optional AI draft suggestions with human lock (v0.5).
4. **Offers & Pricing:** Public offers, welcome bonuses, fee brochures, tariff links, and reachability/price diffs.
5. **Product & UX Vault:** App Store / Play Store metadata and updates + **Manual Capture Vault** with premade placeholder cards prompting human upload for logged-in UI/UX screens, onboarding flows, private PDFs, and CRM emails (v0.5).
6. **External Communication & Mentions:** Third-party press, comparison sites (`MoneyVox`, `Selectra`, `Panorabanques`, etc.), creator mentions, and paid/sponsored/affiliate placement clues (disclosure keywords and tracking parameters) (v0.6).
7. **Security & Incidents:** Public trust & incident bundle: outage/status checks, regulatory sanctions (CNIL / ACPR / AMF public data), crisis press alerts, basic website/email trust posture, and customer complaint spikes (v0.6).
8. **Company Info:** Legal operating entity, financials, parent group, and hiring context (separated cleanly from marketing tabs; deep DNS/MarTech stays in Dev Mode).

### Collection Safety & Low-Profile Hygiene
- Keep direct fetches slow, polite, and cached (`24h` cache, per-domain rate limit, `ETag` / `If-Modified-Since` support, neutral non-identifying `User-Agent`).
- Prefer third-party public registries and gateways (`api.gouv.fr`, iTunes, Treg, open regulatory datasets) over direct hits to competitor sites.
- Never retry WAF `403` blocks in loops; degrade honestly to `Unavailable` and offer manual upload or official connector routes.

### Phased Delivery
- **v0.4 (Build Now):** Clean Marketer UI + **Dev Mode** toggle, `folders` DB table + **Folders > Projects > Brands** sidebar tree, full-page **8-Category Brand Workspace** mapping all existing live observations cleanly (with clear empty/planned placeholders for v0.5/v0.6 tabs), **custom `entryUrl` per brand** (wired into AXA Banque preset + SSRF validated), and preserved existing tests + Treg vault/cost invariants.
- **v0.5 (Next):** Editable Branding profile (human-lock fields), Campaign Folders (Treg Meta Ads import + manual creation), and Manual Capture Vault uploads with premade UI/UX placeholders + optional citation-backed AI draft hook.
- **v0.6 (After v0.5):** Multi-run Dataviz charts (satisfaction/rating trends + change feed), External Communication & Mentions collector, Security & Incidents collector, and polite `ETag`/rate-limit upgrades.

---

## 7. v0.5 Core Marketing Workspace & Practical Hardening (2026-12-28 · Locked)

### 0. Bundled Practical Fixes (From Astra 6.3 Re-Review)
1. **Preserve `"treg_meta_ads"` in JSON exports (`src/lib/vault/crypto.ts`):** Narrow generic token pattern so legitimate provider identifiers (`treg_meta_ads`, etc.) are never masked in exports.
2. **Deep-redact decoded Treg JSON before slicing (`src/lib/treg/connector.ts`):** Redact decoded objects immediately after `JSON.parse` before extracting/truncating fields, and reject malformed cached JSON rows cleanly instead of falling back to zero-ad snapshots.
3. **Disable keep-alive socket reuse on pinned requests (`src/lib/net/safe-fetch.ts`):** Pass `agent: false` on `executePinnedNodeRequest` so consecutive requests never reuse a stale keep-alive socket across changing DNS pins.
4. **Honest paid UI & export baseline (`treg-enrich-dialog.tsx`, `benchmark-workspace.tsx`):** Derive import completion banner from actual per-brand statuses (never green "Import Complete" when all failed), and forward `compareRunId` on JSON/Markdown export links.
5. **Null-safe adapters & domain sanitizer (`adapters.ts`, `types.ts`, `service.ts`):** Filter null/non-object entries in array adapters and reject credential-bearing URLs (`user:pass@host`) in brand domain inputs.

### 1. Versioned SQLite Migration (`version 2`) — Durable v0.5 Business Tables
- `brand_profiles` (`brand_id` PK FK CASCADE, `target_audience`, `value_proposition`, `tone_of_voice`, `visual_guidelines`, `editorial_notes`, `locked_fields_json`, `draft_sources_json`, `updated_at`).
- `offers` (`id` PK, `brand_id` FK CASCADE, `title`, `category`, `price_summary`, `conditions`, `welcome_bonus`, `target_insight`, `source_url`, `status`, `locked_fields_json`, `position`, `created_at`, `updated_at`).
- `price_chart_items` (`id` PK, `project_id` FK CASCADE, `brand_id` FK CASCADE, `metric_key`, `metric_label`, `value_text`, `notes`, `source_url`, `updated_at`).
- `campaigns` (`id` PK, `brand_id` FK CASCADE, `name`, `status`, `objective`, `target_audience`, `key_message`, `cta_text`, `landing_url`, `start_date`, `end_date`, `estimated_reach`, `source_type`, `ads_json`, `locked_fields_json`, `created_at`, `updated_at`).
- `offer_campaigns` (`offer_id` FK CASCADE, `campaign_id` FK CASCADE, PK `(offer_id, campaign_id)`): two-way link between Offers and Campaign Folders.
- `manual_captures` (`id` PK, `project_id` FK CASCADE, `brand_id` FK CASCADE, `section`, `slot_key`, `title`, `notes`, `file_name`, `stored_rel_path`, `mime_type`, `size_bytes`, `created_at`).

### 2. Core v0.5 Features
- **Offers & Pricing Catalog + Price Chart:** CRUD for structured brand offers (fees, conditions, welcome bonus, target-audience insight, source URL, and two-way linked Campaign badges), editable per-brand & cross-brand **Price Chart** (*grille tarifaire* with 1-click banking metric template + custom metrics for any sector), and Fee Brochure PDF upload slot.
- **Branding Profile (Human-Lock + Citation Draft):** Editable slow-moving profile (`target_audience`, `value_proposition`, `tone_of_voice`, `visual_guidelines`, `editorial_notes`) with per-field lock tracking so manual edits are never overwritten by future captures, plus an on-demand **Draft from Latest Capture** button citing exact captured source URLs.
- **Campaign Folders (Rule-First Grouping + Two-Way Offer Links):** Per-brand Campaign Folders with manual CRUD, **Group Imported Ads into Campaigns** deterministic rule-first grouping from saved Treg Meta Ads observations (grouping by landing URL / headline / promo keyword without overwriting human-locked fields), and two-way linking to Offers.
- **Meta Ad Library URL Paste + Free 1-Click "Find Page ID":** Accept either numeric Page ID or full Meta Ad Library URL (auto-extracting `view_all_page_id=`) in Brand Settings; add `GET /api/treg/find-page-id?q=<query>` backed by `GET https://treg.to/call/scrapecreators.v1-facebook-adlibrary-search-companies:free?query=<q>` (`X-Treg-Token`, `maxRedirects: 0`, `allowedOrigins: ["https://treg.to"]`), filtering out `page_is_deleted === true` and sorting `BLUE_VERIFIED` + `likes` desc.
- **Manual Capture Vault:** Real local file uploads in `${DATA_DIR}/uploads/<project_id>/<brand_id>/<uuid>.<ext>` (allowlisted MIME/ext: `png`, `jpg`, `jpeg`, `webp`, `pdf`, `mp4`, `webm`, `txt`, `md`; max `20 MB`; safe path containment via `realpath`; `Content-Disposition` / `X-Content-Type-Options: nosniff` on download) wired into premade prompt cards in **Product & UX Vault** and **Offers & Pricing**.
