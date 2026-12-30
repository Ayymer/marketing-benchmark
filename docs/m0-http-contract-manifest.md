# Slice M0 — Complete HTTP Contract Manifest (57 Route Files / 99 HTTP Handlers)

> **Baseline:** Unified pre-v2 Next.js App Router API surface after reconciling **F1A** (migration `#8` `008_f1a_multichannel_media_cache`) and **B4** (migration `#9` `009_b4_tarifs_client_pool`) on `feat/m0-reconcile-f1a-b4`.
> **Purpose:** Authoritative 1:1 HTTP contract baseline for v2 Hono API parity (`M3b`). Every route file under `src/app/api/**/route.ts` and every exported HTTP handler has been programmatically enumerated and verified directly from source.

---

## 1. Programmatically Verified Inventory Summary

| Metric | Count |
| --- | ---: |
| Route files (`src/app/api/**/route.ts`) | **57** |
| Exported HTTP method handlers | **99** |
| `GET` handlers | **39** |
| `POST` handlers | **27** |
| `DELETE` handlers | **17** |
| `PATCH` handlers | **15** |
| `PUT` handlers | **1** |

Verification command (run from repo root):
```bash
node -e '
const fs = require("node:fs"), path = require("node:path");
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(d, e.name);
  return e.isDirectory() ? walk(p) : e.name === "route.ts" ? [p] : [];
});
const files = walk("src/app/api").sort();
const re = /export\s+async\s+function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;
const handlers = files.flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(re)].map((m) => m[1]));
console.log({ files: files.length, handlers: handlers.length });
'
# => { files: 57, handlers: 99 }
```

---

## 2. Critical Non-Obvious Parity Invariants

Downstream v2 Hono handlers MUST preserve these exact status codes, envelopes, and semantics:

1. **Treg Paid Execution (`POST /api/projects/[id]/enrich/treg/execute`):**
   - Success returns **`200 { result }`** (wrapped inside `{ result }`, not a bare object); provider `401`/`403` auth errors are captured inside `result` rather than as top-level HTTP `401`.
   - Error statuses: `400` (invalid payload / execution error), `403` (non-allowlisted endpoint), `409` (consumed/expired/duplicate/price-changed), `422` / `502` (`PRICE_UNKNOWN` during live pricing verification), or `503` (`VaultUnavailableError`) with `{ error, code }`.
2. **Swipe-Board Duplicate Pin (`POST /api/projects/[id]/swipe-boards/[boardId]/items`):**
   - New pin returns **`201 { item, deduplicated: false }`**.
   - Duplicate pin on `(boardId, brandId, itemType, refId)` returns **`200 { item, deduplicated: true }`** — **NOT `409`**.
3. **Media Cache Ingestion (`POST /api/media/cache`):**
   - Returns **`201`** on fresh cache or **`200`** when `deduplicated === true`.
   - Exact response envelope: **`{ asset, localUrl, deduplicated, reusedByUrl }`** (where `localUrl === asset.localUrl`).
   - Error statuses: `400` (invalid schema / missing URL / error) or `MediaCacheError.httpStatus` (`{ error, code }`).
4. **Cached Media Streaming (`GET /api/media/[assetId]`):**
   - Supports HTTP byte-range streaming: **`200`** (full asset), **`206`** (`Content-Range: bytes <start>-<end>/<totalSize>`), **`400`** (`PATH_TRAVERSAL`), **`416`** (`Content-Range: bytes */<totalSize>`, empty body), **`404`** (`{ error }`), **`500`** (`{ error }`).
   - Always includes `Accept-Ranges: bytes` and `X-Content-Type-Options: nosniff`.
5. **Layer 1 Run Trigger (`POST /api/projects/[id]/runs`):**
   - Default async mode returns **`202 { runId, status: "queued" }`**.
   - `?sync=1` executes synchronously and returns **`201 { runId, status: "completed" }`** (or **`500 { runId, status }`** on run failure).
6. **Brand Settings `PATCH` (`PATCH /api/projects/[id]/brands/[brandId]`):**
   - Preserves and normalizes all F1A multi-channel advertiser overrides (**`googleAdvertiserDomain`**, **`tiktokAdvertiserQuery`**, **`linkedinAdvertiserName`**) alongside `entryUrl`, `legalEntityId`, `offerUrls`, `appleAppId`, `googlePlayId`, `metaPageId`, and `adTopicFilter`.
   - Returns **`200 { brand }`**; SSRF rejection returns **`400 { error, code: "SSRF_BLOCKED" }`**.
7. **Unified Agent Hub Drafts (`POST /api/agent/projects/[id]/brands/[brandId]/drafts`):**
   - Discriminated union supporting all **7** targets: `external_comms`, `security_incidents`, `offer`, `branding`, `brand_activation`, `tarif`, `client_pool`.
   - Returns **`201`** when `result.action === "created"` and **`200`** when `result.action === "updated"`; all outputs and errors pass through `sanitizeAgentOutput()`.
8. **Brochure PDF Watcher (`POST /api/projects/[id]/brands/[brandId]/tarifs/watch-pdf`):**
   - Returns **`201`** when `result.outcome === "initial"` and **`200`** on subsequent checks (`"changed"` | `"unchanged"`).
9. **Multi-Format Export (`GET /api/projects/[id]/export`):**
   - Supports `format=json` (default), `md`, `csv`, `battlecard-md`, and `brand-dossier-md` (requires `brandId`, else `400`). Scrubs active vault secrets before returning `Content-Disposition: attachment` payloads.

---

## 3. Complete 57-File / 99-Handler Contract Table

| # | Method | Route Path | Source File | Status Codes | Key Response Shape & Contract Notes |
| ---: | --- | --- | --- | --- | --- |
| 1 | `GET` | `/api/agent/projects` | `src/app/api/agent/projects/route.ts` | `200`, `500` | `200`: sanitized `{ schemaVersion, generatedAt, projects }` (`Cache-Control: no-store`); `500`: `{ error }` |
| 2 | `GET` | `/api/agent/projects/[id]/brands/[brandId]/context` | `src/app/api/agent/projects/[id]/brands/[brandId]/context/route.ts` | `200`, `404`, `500` | `200`: sanitized `AgentBrandContextBundle` (`project`, `brand`, `branding`, `offers`, `campaignsSummary` incl. channel/format/theme/segment/provenance, `externalComms`, `securityIncidents`, `tarifs`, `clientPool`, `Cache-Control: no-store`); `404`/`500`: `{ error }` |
| 3 | `POST` | `/api/agent/projects/[id]/brands/[brandId]/drafts` | `src/app/api/agent/projects/[id]/brands/[brandId]/drafts/route.ts` | `200`, `201`, `400`, `404`, `409` | `201` (`created`) / `200` (`updated`): sanitized `{ target, action, draft, citations? }` across all 7 targets (`external_comms`, `security_incidents`, `offer`, `branding`, `brand_activation`, `tarif`, `client_pool`); `400`/`404`/`409`: `{ error, code?, details? }` |
| 4 | `GET` | `/api/captures/[captureId]/file` | `src/app/api/captures/[captureId]/file/route.ts` | `200`, `400`, `403`, `404`, `500` | `200`: binary capture stream (`Content-Type`, `Content-Length`, `Content-Disposition` w/ `?inline=1`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`); errors: `{ error, code? }` |
| 5 | `DELETE` | `/api/captures/[captureId]/file` | `src/app/api/captures/[captureId]/file/route.ts` | `200`, `404` | `200`: `{ deleted: true }`; `404`: `{ error }` |
| 6 | `GET` | `/api/folders` | `src/app/api/folders/route.ts` | `200` | `200`: `{ folders }` |
| 7 | `POST` | `/api/folders` | `src/app/api/folders/route.ts` | `201`, `400` | `201`: `{ folder }`; `400`: `{ error }` |
| 8 | `PATCH` | `/api/folders/[id]` | `src/app/api/folders/[id]/route.ts` | `200`, `400`, `404` | `200`: `{ folder }`; `400`/`404`: `{ error }` |
| 9 | `DELETE` | `/api/folders/[id]` | `src/app/api/folders/[id]/route.ts` | `200`, `404` | `200`: `{ deleted: true, id }`; `404`: `{ error }` |
| 10 | `GET` | `/api/media/[assetId]` | `src/app/api/media/[assetId]/route.ts` | `200`, `206`, `400`, `404`, `416`, `500` | `200`/`206`: binary media stream (`Accept-Ranges: bytes`, `Content-Range` on `206`, `X-Content-Type-Options: nosniff`); `416`: empty body + `Content-Range: bytes */<total>`; `400`/`404`/`500`: `{ error, code? }` |
| 11 | `POST` | `/api/media/cache` | `src/app/api/media/cache/route.ts` | `200`, `201`, `400`, `403`, `413`, `415`, `502` | `201` (new) / `200` (`deduplicated: true`): `{ asset, localUrl, deduplicated, reusedByUrl }`; errors: `{ error, code?, details? }` |
| 12 | `GET` | `/api/presets` | `src/app/api/presets/route.ts` | `200` | `200`: `{ presets }` |
| 13 | `GET` | `/api/projects` | `src/app/api/projects/route.ts` | `200` | `200`: `{ projects }` |
| 14 | `POST` | `/api/projects` | `src/app/api/projects/route.ts` | `201`, `400`, `404` | `201`: `{ id, brands }` (supports `presetId` or 1–6 custom `brands`); `400`/`404`: `{ error, code?, details? }` |
| 15 | `GET` | `/api/projects/[id]` | `src/app/api/projects/[id]/route.ts` | `200`, `404` | `200`: `ProjectDetail` (`project`, `brands`, `runs`, `activeRunId`, `beforeRunId`, `afterRunId`, `matrix`, `messagingDiffs`, `brandTrends`); `404`: `{ error }` |
| 16 | `PATCH` | `/api/projects/[id]` | `src/app/api/projects/[id]/route.ts` | `200`, `400`, `404` | `200`: `{ updated: true, id }`; `400`/`404`: `{ error }` |
| 17 | `DELETE` | `/api/projects/[id]` | `src/app/api/projects/[id]/route.ts` | `200`, `404` | `200`: `{ deleted: true, id }`; `404`: `{ error }` |
| 18 | `PATCH` | `/api/projects/[id]/brands/[brandId]` | `src/app/api/projects/[id]/brands/[brandId]/route.ts` | `200`, `400`, `404` | `200`: `{ brand }` (preserves `entryUrl`, `legalEntityId`, `offerUrls`, `appleAppId`, `googlePlayId`, `metaPageId`, `googleAdvertiserDomain`, `tiktokAdvertiserQuery`, `linkedinAdvertiserName`, `adTopicFilter`); `400`: `{ error, code?, details? }`; `404`: `{ error }` |
| 19 | `GET` | `/api/projects/[id]/brands/[brandId]/branding/drafts` | `src/app/api/projects/[id]/brands/[brandId]/branding/drafts/route.ts` | `200`, `404` | `200`: `{ drafts }`; `404`: `{ error }` |
| 20 | `POST` | `/api/projects/[id]/brands/[brandId]/branding/drafts` | `src/app/api/projects/[id]/brands/[brandId]/branding/drafts/route.ts` | `201`, `400`, `404`, `409` | `201`: `{ draft }`; `400`/`404`/`409`: `{ error, code?, details? }` |
| 21 | `POST` | `/api/projects/[id]/brands/[brandId]/branding/drafts/[draftId]/accept` | `src/app/api/projects/[id]/brands/[brandId]/branding/drafts/[draftId]/accept/route.ts` | `200`, `400`, `404`, `409` | `200`: `{ draft, profile, appliedFields, skippedLockedFields }`; `400`/`404`/`409`: `{ error, code?, details? }` |
| 22 | `POST` | `/api/projects/[id]/brands/[brandId]/branding/drafts/[draftId]/reject` | `src/app/api/projects/[id]/brands/[brandId]/branding/drafts/[draftId]/reject/route.ts` | `200`, `400`, `404`, `409` | `200`: `{ draft }`; `400`/`404`/`409`: `{ error, code?, details? }` |
| 23 | `GET` | `/api/projects/[id]/brands/[brandId]/branding/evidence` | `src/app/api/projects/[id]/brands/[brandId]/branding/evidence/route.ts` | `200`, `404` | `200`: `BrandEvidenceBundle` (`snapshotFingerprint`, `currentProfile`, `evidence`, `evidenceIndex`, `Cache-Control: no-store`); `404`: `{ error }` |
| 24 | `GET` | `/api/projects/[id]/brands/[brandId]/branding/search-snippets` | `src/app/api/projects/[id]/brands/[brandId]/branding/search-snippets/route.ts` | `200`, `404` | `200`: `{ snippets }`; `404`: `{ error }` |
| 25 | `POST` | `/api/projects/[id]/brands/[brandId]/branding/search-snippets` | `src/app/api/projects/[id]/brands/[brandId]/branding/search-snippets/route.ts` | `201`, `400`, `404` | `201`: `{ snippet }`; `400`/`404`: `{ error, code?, details? }` |
| 26 | `PATCH` | `/api/projects/[id]/brands/[brandId]/branding/search-snippets/[snippetId]` | `src/app/api/projects/[id]/brands/[brandId]/branding/search-snippets/[snippetId]/route.ts` | `200`, `400`, `404` | `200`: `{ snippet }`; `400`/`404`: `{ error, code?, details? }` |
| 27 | `DELETE` | `/api/projects/[id]/brands/[brandId]/branding/search-snippets/[snippetId]` | `src/app/api/projects/[id]/brands/[brandId]/branding/search-snippets/[snippetId]/route.ts` | `200`, `404` | `200`: `{ deleted: true }`; `404`: `{ error }` |
| 28 | `GET` | `/api/projects/[id]/brands/[brandId]/campaigns` | `src/app/api/projects/[id]/brands/[brandId]/campaigns/route.ts` | `200`, `404` | `200`: `{ campaigns }` (multi-channel campaign records w/ taxonomy + media cache fields); `404`: `{ error }` |
| 29 | `POST` | `/api/projects/[id]/brands/[brandId]/campaigns` | `src/app/api/projects/[id]/brands/[brandId]/campaigns/route.ts` | `200`, `201`, `400`, `404` | `action: "group_from_ads"` → `200` `GroupAdsResult` (`{ createdCount, updatedCount, totalAdsGrouped, hadImportedAds, campaigns }`); manual create → `201 { campaign }`; `400`/`404`: `{ error, details? }` |
| 30 | `PATCH` | `/api/projects/[id]/brands/[brandId]/campaigns/[campaignId]` | `src/app/api/projects/[id]/brands/[brandId]/campaigns/[campaignId]/route.ts` | `200`, `400`, `404` | `200`: `{ campaign }`; `400`/`404`: `{ error, details? }` |
| 31 | `DELETE` | `/api/projects/[id]/brands/[brandId]/campaigns/[campaignId]` | `src/app/api/projects/[id]/brands/[brandId]/campaigns/[campaignId]/route.ts` | `200`, `404` | `200`: `{ deleted: true }`; `404`: `{ error }` |
| 32 | `POST` | `/api/projects/[id]/brands/[brandId]/campaigns/[campaignId]/enrich-reach` | `src/app/api/projects/[id]/brands/[brandId]/campaigns/[campaignId]/enrich-reach/route.ts` | `200`, `400`, `404`, `503` | `200`: `EnrichCampaignEuReachResult` (Meta-only; rejects non-Meta channels w/ `400`); `404`: `{ error }`; `503`: `VaultUnavailableError` |
| 33 | `POST` | `/api/projects/[id]/brands/[brandId]/campaigns/discover-activations` | `src/app/api/projects/[id]/brands/[brandId]/campaigns/discover-activations/route.ts` | `200`, `201`, `400`, `404`, `409` | `201` (if any created) / `200` (updates only): sanitized `{ created, updated, skippedLocked }`; `400`/`404`/`409`: `{ error, code?, details? }` |
| 34 | `POST` | `/api/projects/[id]/brands/[brandId]/campaigns/enrich-reach-batch` | `src/app/api/projects/[id]/brands/[brandId]/campaigns/enrich-reach-batch/route.ts` | `200`, `400`, `404`, `503` | `200`: `EnrichBrandCampaignsEuReachBatchResult` (`costUsd: 0`, skips non-Meta campaigns with `skipped_non_meta` / `skippedNonMetaCount`); `400`/`404`/`503`: `{ error, code? }` |
| 35 | `GET` | `/api/projects/[id]/brands/[brandId]/captures` | `src/app/api/projects/[id]/brands/[brandId]/captures/route.ts` | `200`, `400`, `404` | `200`: `{ captures }` (supports optional `section`, `flowId`, `flowCategory` filters); `400`/`404`: `{ error, code? }` |
| 36 | `POST` | `/api/projects/[id]/brands/[brandId]/captures` | `src/app/api/projects/[id]/brands/[brandId]/captures/route.ts` | `201`, `400`, `404`, `413` | `201`: `{ capture }` (multipart upload, max 20 MB → `413 FILE_TOO_LARGE`); `400`/`404`: `{ error, code? }` |
| 37 | `DELETE` | `/api/projects/[id]/brands/[brandId]/captures` | `src/app/api/projects/[id]/brands/[brandId]/captures/route.ts` | `200`, `400`, `404`, `500` | `200`: `{ deleted: true }` (requires `?captureId=`); `400`/`404`/`500`: `{ error, code? }` |
| 38 | `GET` | `/api/projects/[id]/brands/[brandId]/captures/[captureId]` | `src/app/api/projects/[id]/brands/[brandId]/captures/[captureId]/route.ts` | `200`, `404` | `200`: `{ capture }`; `404`: `{ error }` |
| 39 | `PATCH` | `/api/projects/[id]/brands/[brandId]/captures/[captureId]` | `src/app/api/projects/[id]/brands/[brandId]/captures/[captureId]/route.ts` | `200`, `400`, `404` | `200`: `{ capture }` (updates capture / UX flow step metadata); `400`/`404`: `{ error, code?, details? }` |
| 40 | `DELETE` | `/api/projects/[id]/brands/[brandId]/captures/[captureId]` | `src/app/api/projects/[id]/brands/[brandId]/captures/[captureId]/route.ts` | `200`, `404`, `500` | `200`: `{ deleted: true }`; `404`/`500`: `{ error, code? }` |
| 41 | `GET` | `/api/projects/[id]/brands/[brandId]/client-pool` | `src/app/api/projects/[id]/brands/[brandId]/client-pool/route.ts` | `200`, `404` | `200`: sanitized `{ estimate }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 42 | `PATCH` | `/api/projects/[id]/brands/[brandId]/client-pool` | `src/app/api/projects/[id]/brands/[brandId]/client-pool/route.ts` | `200`, `400`, `404`, `409` | `200`: sanitized `{ estimate }`; `400`/`404`/`409` (`HUMAN_LOCKED`): `{ error, code?, details? }` |
| 43 | `POST` | `/api/projects/[id]/brands/[brandId]/client-pool/recompute` | `src/app/api/projects/[id]/brands/[brandId]/client-pool/recompute/route.ts` | `200`, `400`, `404` | `200`: sanitized `{ skipped, reason, estimate }` (`$0` deterministic recompute w/ channel-aware `(channel, adArchiveId)` dedup); `400`/`404`: `{ error, code?, details? }` |
| 44 | `GET` | `/api/projects/[id]/brands/[brandId]/external-comms` | `src/app/api/projects/[id]/brands/[brandId]/external-comms/route.ts` | `200`, `400`, `404` | `200`: sanitized `{ items }` (`Cache-Control: no-store`); `400`/`404`: `{ error, code?, details? }` |
| 45 | `POST` | `/api/projects/[id]/brands/[brandId]/external-comms` | `src/app/api/projects/[id]/brands/[brandId]/external-comms/route.ts` | `201`, `400`, `404`, `409` | `201`: `{ item }` (sanitized for agent actor); `400`/`404`/`409`: `{ error, code?, details? }` |
| 46 | `GET` | `/api/projects/[id]/brands/[brandId]/external-comms/[itemId]` | `src/app/api/projects/[id]/brands/[brandId]/external-comms/[itemId]/route.ts` | `200`, `404` | `200`: sanitized `{ item }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 47 | `PATCH` | `/api/projects/[id]/brands/[brandId]/external-comms/[itemId]` | `src/app/api/projects/[id]/brands/[brandId]/external-comms/[itemId]/route.ts` | `200`, `400`, `404`, `409` | `200`: `{ item }`; `400`/`404`/`409` (`HUMAN_LOCKED`): `{ error, code?, details? }` |
| 48 | `DELETE` | `/api/projects/[id]/brands/[brandId]/external-comms/[itemId]` | `src/app/api/projects/[id]/brands/[brandId]/external-comms/[itemId]/route.ts` | `200`, `400`, `404`, `409` | `200`: `{ deleted: true }`; `400`/`404`/`409`: `{ error, code?, details? }` |
| 49 | `GET` | `/api/projects/[id]/brands/[brandId]/offers` | `src/app/api/projects/[id]/brands/[brandId]/offers/route.ts` | `200`, `404` | `200`: `{ offers }`; `404`: `{ error }` |
| 50 | `POST` | `/api/projects/[id]/brands/[brandId]/offers` | `src/app/api/projects/[id]/brands/[brandId]/offers/route.ts` | `201`, `400`, `404` | `201`: `{ offer }`; `400`/`404`: `{ error, details? }` |
| 51 | `PATCH` | `/api/projects/[id]/brands/[brandId]/offers/[offerId]` | `src/app/api/projects/[id]/brands/[brandId]/offers/[offerId]/route.ts` | `200`, `400`, `404` | `200`: `{ offer }`; `400`/`404`: `{ error, details? }` |
| 52 | `DELETE` | `/api/projects/[id]/brands/[brandId]/offers/[offerId]` | `src/app/api/projects/[id]/brands/[brandId]/offers/[offerId]/route.ts` | `200`, `404` | `200`: `{ deleted: true }`; `404`: `{ error }` |
| 53 | `GET` | `/api/projects/[id]/brands/[brandId]/profile` | `src/app/api/projects/[id]/brands/[brandId]/profile/route.ts` | `200`, `404` | `200`: `{ profile }`; `404`: `{ error }` |
| 54 | `PATCH` | `/api/projects/[id]/brands/[brandId]/profile` | `src/app/api/projects/[id]/brands/[brandId]/profile/route.ts` | `200`, `400`, `404` | `200`: `{ profile }`; `400`/`404`: `{ error, details? }` |
| 55 | `POST` | `/api/projects/[id]/brands/[brandId]/profile` | `src/app/api/projects/[id]/brands/[brandId]/profile/route.ts` | `200`, `400`, `404`, `500` | `action: "draft_from_capture"` → `200` `{ profile, updatedFields, skippedLockedFields, sources }`; `400`/`404`/`500`: `{ error }` |
| 56 | `GET` | `/api/projects/[id]/brands/[brandId]/security-incidents` | `src/app/api/projects/[id]/brands/[brandId]/security-incidents/route.ts` | `200`, `400`, `404` | `200`: sanitized `{ items }` (`Cache-Control: no-store`); `400`/`404`: `{ error, code?, details? }` |
| 57 | `POST` | `/api/projects/[id]/brands/[brandId]/security-incidents` | `src/app/api/projects/[id]/brands/[brandId]/security-incidents/route.ts` | `201`, `400`, `404`, `409` | `201`: `{ item }` (sanitized for agent actor); `400`/`404`/`409`: `{ error, code?, details? }` |
| 58 | `GET` | `/api/projects/[id]/brands/[brandId]/security-incidents/[itemId]` | `src/app/api/projects/[id]/brands/[brandId]/security-incidents/[itemId]/route.ts` | `200`, `404` | `200`: sanitized `{ item }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 59 | `PATCH` | `/api/projects/[id]/brands/[brandId]/security-incidents/[itemId]` | `src/app/api/projects/[id]/brands/[brandId]/security-incidents/[itemId]/route.ts` | `200`, `400`, `404`, `409` | `200`: `{ item }`; `400`/`404`/`409` (`HUMAN_LOCKED`): `{ error, code?, details? }` |
| 60 | `DELETE` | `/api/projects/[id]/brands/[brandId]/security-incidents/[itemId]` | `src/app/api/projects/[id]/brands/[brandId]/security-incidents/[itemId]/route.ts` | `200`, `400`, `404`, `409` | `200`: `{ deleted: true }`; `400`/`404`/`409`: `{ error, code?, details? }` |
| 61 | `GET` | `/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf` | `src/app/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf/route.ts` | `200`, `404` | `200`: sanitized `{ watches }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 62 | `POST` | `/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf` | `src/app/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf/route.ts` | `200`, `201`, `400`, `404`, `413`, `422`, `502` | `201` (`outcome === "initial"`) / `200` (`changed` \| `unchanged`): sanitized `WatchTarifPdfResult`; `400`/`404`/`413`/`422`/`502`: `{ error, code?, details? }` |
| 63 | `DELETE` | `/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf` | `src/app/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf/route.ts` | `200`, `400`, `404` | `200`: `{ deleted: true, watchId }` (`watchId` via query or JSON body); `400`/`404`: `{ error, code? }` |
| 64 | `DELETE` | `/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf/[watchId]` | `src/app/api/projects/[id]/brands/[brandId]/tarifs/watch-pdf/[watchId]/route.ts` | `200`, `404` | `200`: `{ deleted: true, watchId }`; `404`: `{ error }` |
| 65 | `GET` | `/api/projects/[id]/campaigns` | `src/app/api/projects/[id]/campaigns/route.ts` | `200`, `400`, `404` | `200`: `{ projectId, totalCount, filters, portfolioSummary, campaigns }` (singular query params: `brandId`, `channel`, `theme`, `targetSegment`, `format`, `country`, `status`, `minDaysLive`, `sortBy`); `400`/`404`: `{ error }` |
| 66 | `GET` | `/api/projects/[id]/diff` | `src/app/api/projects/[id]/diff/route.ts` | `200`, `404` | `200`: `{ projectId, beforeRunId, afterRunId, messagingDiffs }`; `404`: `{ error }` |
| 67 | `POST` | `/api/projects/[id]/enrich/treg/execute` | `src/app/api/projects/[id]/enrich/treg/execute/route.ts` | `200`, `400`, `403`, `409`, `422`, `502`, `503` | `200`: **`{ result }`** (single-use approval token consumption + paid execution; provider auth failures captured inside `result`); `503`: `VaultUnavailableError`; `400`/`403`/`409`/`422`/`502`: `{ error, code?, details? }` |
| 68 | `POST` | `/api/projects/[id]/enrich/treg/quote` | `src/app/api/projects/[id]/enrich/treg/quote/route.ts` | `200`, `400`, `403`, `422`, `502`, `503` | `200`: `{ quote }` (live price quote + single-use approval token); `503`: `VaultUnavailableError`; `400`/`403`/`422`/`502`: `{ error, code?, details? }` |
| 69 | `GET` | `/api/projects/[id]/export` | `src/app/api/projects/[id]/export/route.ts` | `200`, `400`, `404` | `200`: attachment export (`format=json` \| `md` \| `csv` \| `battlecard-md` \| `brand-dossier-md` w/ `brandId`, `Cache-Control: no-store`, vault secrets scrubbed); `400`/`404`: `{ error }` |
| 70 | `GET` | `/api/projects/[id]/feed` | `src/app/api/projects/[id]/feed/route.ts` | `200`, `400`, `404` | `200`: cross-brand `ProjectFeedResponse` (`events`, `counts`, `Cache-Control: no-store`); `400`/`404`: `{ error, code? }` |
| 71 | `GET` | `/api/projects/[id]/flows` | `src/app/api/projects/[id]/flows/route.ts` | `200`, `400`, `404` | `200`: `ProjectFlowsResponse` (`flows`, `brands`, `Cache-Control: no-store`); `400`/`404`: `{ error, code? }` |
| 72 | `GET` | `/api/projects/[id]/price-chart` | `src/app/api/projects/[id]/price-chart/route.ts` | `200` | `200`: `{ items }` |
| 73 | `POST` | `/api/projects/[id]/price-chart` | `src/app/api/projects/[id]/price-chart/route.ts` | `200`, `400`, `404` | `200`: `{ items }` (batch) or `{ item }` (single upsert); `400`/`404`: `{ error, details? }` |
| 74 | `DELETE` | `/api/projects/[id]/price-chart` | `src/app/api/projects/[id]/price-chart/route.ts` | `200`, `400` | `200`: `{ deleted }` (`itemId` or `metricKey`); `400`: `{ error }` |
| 75 | `POST` | `/api/projects/[id]/runs` | `src/app/api/projects/[id]/runs/route.ts` | `201`, `202`, `400`, `404`, `500` | Default async: `202 { runId, status: "queued" }`; `?sync=1`: `201 { runId, status: "completed" }` or `500 { runId, status }`; `400`/`404`: `{ error }` |
| 76 | `GET` | `/api/projects/[id]/swipe-boards` | `src/app/api/projects/[id]/swipe-boards/route.ts` | `200`, `404` | `200`: `{ boards }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 77 | `POST` | `/api/projects/[id]/swipe-boards` | `src/app/api/projects/[id]/swipe-boards/route.ts` | `201`, `400`, `404` | `201`: `{ board }`; `400`/`404`: `{ error, code?, details? }` |
| 78 | `GET` | `/api/projects/[id]/swipe-boards/[boardId]` | `src/app/api/projects/[id]/swipe-boards/[boardId]/route.ts` | `200`, `404` | `200`: `{ board }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 79 | `PATCH` | `/api/projects/[id]/swipe-boards/[boardId]` | `src/app/api/projects/[id]/swipe-boards/[boardId]/route.ts` | `200`, `400`, `404` | `200`: `{ board }`; `400`/`404`: `{ error, code?, details? }` |
| 80 | `DELETE` | `/api/projects/[id]/swipe-boards/[boardId]` | `src/app/api/projects/[id]/swipe-boards/[boardId]/route.ts` | `200`, `404` | `200`: `{ deleted: true }`; `404`: `{ error }` |
| 81 | `GET` | `/api/projects/[id]/swipe-boards/[boardId]/items` | `src/app/api/projects/[id]/swipe-boards/[boardId]/items/route.ts` | `200`, `404` | `200`: `{ items }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 82 | `POST` | `/api/projects/[id]/swipe-boards/[boardId]/items` | `src/app/api/projects/[id]/swipe-boards/[boardId]/items/route.ts` | `200`, `201`, `400`, `404` | `201`: `{ item, deduplicated: false }` (new pin); **`200`: `{ item, deduplicated: true }`** (duplicate pin); `400`/`404`: `{ error, code?, details? }` |
| 83 | `GET` | `/api/projects/[id]/swipe-boards/[boardId]/items/[itemId]` | `src/app/api/projects/[id]/swipe-boards/[boardId]/items/[itemId]/route.ts` | `200`, `404` | `200`: `{ item }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 84 | `PATCH` | `/api/projects/[id]/swipe-boards/[boardId]/items/[itemId]` | `src/app/api/projects/[id]/swipe-boards/[boardId]/items/[itemId]/route.ts` | `200`, `400`, `404` | `200`: `{ item }`; `400`/`404`: `{ error, code?, details? }` |
| 85 | `DELETE` | `/api/projects/[id]/swipe-boards/[boardId]/items/[itemId]` | `src/app/api/projects/[id]/swipe-boards/[boardId]/items/[itemId]/route.ts` | `200`, `404` | `200`: `{ deleted: true }`; `404`: `{ error }` |
| 86 | `GET` | `/api/projects/[id]/tarifs` | `src/app/api/projects/[id]/tarifs/route.ts` | `200`, `400`, `404` | `200`: sanitized `{ schedules }` (`Cache-Control: no-store`, filters: `brandId`, `includeBenchmarks`, `sourceType`); `400`/`404`: `{ error, code?, details? }` |
| 87 | `POST` | `/api/projects/[id]/tarifs` | `src/app/api/projects/[id]/tarifs/route.ts` | `201`, `400`, `404` | `201`: sanitized `{ schedule }`; `400`/`404`: `{ error, code?, details? }` |
| 88 | `GET` | `/api/projects/[id]/tarifs/[scheduleId]` | `src/app/api/projects/[id]/tarifs/[scheduleId]/route.ts` | `200`, `404` | `200`: sanitized `{ schedule, snapshots }` (`Cache-Control: no-store`); `404`: `{ error }` |
| 89 | `PATCH` | `/api/projects/[id]/tarifs/[scheduleId]` | `src/app/api/projects/[id]/tarifs/[scheduleId]/route.ts` | `200`, `400`, `404`, `409` | `200`: sanitized `{ schedule }`; `400`/`404`/`409` (`HUMAN_LOCKED`): `{ error, code?, details? }` |
| 90 | `DELETE` | `/api/projects/[id]/tarifs/[scheduleId]` | `src/app/api/projects/[id]/tarifs/[scheduleId]/route.ts` | `200`, `400`, `404`, `409` | `200`: `{ deleted: true, scheduleId }`; `409` (`HUMAN_LOCKED` for agent actor); `400`/`404`: `{ error, code?, details? }` |
| 91 | `GET` | `/api/projects/[id]/tarifs/monetization` | `src/app/api/projects/[id]/tarifs/monetization/route.ts` | `200`, `404`, `500` | `200`: sanitized `ProjectMonetizationReport` (`Cache-Control: no-store`); `404`/`500`: `{ error }` |
| 92 | `POST` | `/api/projects/[id]/tarifs/sync-datagouv` | `src/app/api/projects/[id]/tarifs/sync-datagouv/route.ts` | `200`, `400`, `404`, `502` | `200`: sanitized `SyncDatagouvTarifsResult` (24h cached open French banking CSV + 4 traditional baselines); `400`/`404`/`502`: `{ error, code?, details? }` |
| 93 | `GET` | `/api/runs/[id]` | `src/app/api/runs/[id]/route.ts` | `200`, `404` | `200`: `{ run, observations }`; `404`: `{ error }` |
| 94 | `GET` | `/api/settings/media` | `src/app/api/settings/media/route.ts` | `200`, `500` | `200`: `{ settings, stats }`; `500`: `{ error }` |
| 95 | `PATCH` | `/api/settings/media` | `src/app/api/settings/media/route.ts` | `200`, `400` | `200`: `{ settings, stats }`; `400`: `{ error, code?, details? }` |
| 96 | `GET` | `/api/settings/vault` | `src/app/api/settings/vault/route.ts` | `200` | `200`: `VaultStatusResponse` (metadata only; zero plaintext/ciphertext) |
| 97 | `PUT` | `/api/settings/vault` | `src/app/api/settings/vault/route.ts` | `200`, `400`, `503` | `200`: `{ secret }` (safe `VaultSecretSummary`); `400`: `{ error, details? }`; `503`: `VaultUnavailableError` |
| 98 | `DELETE` | `/api/settings/vault` | `src/app/api/settings/vault/route.ts` | `200` | `200`: `{ deleted, secretKey }` |
| 99 | `GET` | `/api/treg/find-page-id` | `src/app/api/treg/find-page-id/route.ts` | `200`, `400`, `502`, `503` | `200`: `{ query, cached, candidates, ... }` (`?q=` 2–120 chars); `400`: `{ error }`; `502`/`503`: `{ error, code? }` |
