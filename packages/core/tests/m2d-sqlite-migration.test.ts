import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AppDb,
  approvalTokens,
  brandingDrafts,
  buildLegacyV0Aad,
  cachedMediaAssets,
  campaigns,
  clientPoolEstimates,
  computeHintLast4,
  computeSecretFingerprint,
  connectorSecrets,
  createAppDb,
  createLocalStorageProvider,
  createSqliteOnlineBackupSnapshot,
  encryptSecret,
  feeScheduleSnapshots,
  feeSchedules,
  folders,
  formatRunbookMarkdown,
  inspectSqlitePreFlight,
  MIGRATED_DOMAIN_TABLES,
  MigrationError,
  manualCaptures,
  migrateSqliteToPostgres,
  observations,
  offerCampaigns,
  offers,
  PERCA_MIGRATIONS_DIR,
  POINT_OF_NO_RETURN_RUNBOOK,
  paidOperationAttempts,
  paidOperations,
  probeStage2PublicationMarker,
  projects,
  readDecryptedConnectorSecret,
  rotateConnectorSecretToV1,
  runMigrationCli,
  type StorageProvider,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
  VAULT_KEY_VERSION_LEGACY,
  VAULT_KEY_VERSION_V1,
  verifyMigratedWorkspace,
  workspaceMediaSettings,
  workspaces,
} from "../src/index.js";
import {
  createPgTestHarness,
  type PgTestHarness,
} from "../src/testing/pg-harness.js";

const TEST_KEK_HEX = "ab".repeat(32);
const TEST_KEK_BUF = Buffer.from(TEST_KEK_HEX, "hex");
const WRONG_KEK_BUF = Buffer.from("cd".repeat(32), "hex");

const V7_SQLITE_DDL = `
CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
CREATE TABLE folders (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'FR',
  preset_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE project_brands (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  overrides_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE runs (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  status TEXT NOT NULL,
  layer_scope TEXT NOT NULL,
  inputs_snapshot_json TEXT NOT NULL,
  quoted_cost_usd REAL NOT NULL DEFAULT 0,
  actual_cost_usd REAL,
  cost_status TEXT NOT NULL DEFAULT 'free',
  progress_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT NOT NULL,
  updated_at TEXT,
  dispatched_at TEXT,
  completed_at TEXT
);
CREATE TABLE observations (
  id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  capability TEXT NOT NULL,
  provider TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  schema_version TEXT NOT NULL,
  status TEXT NOT NULL,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  cached INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  typed_value_json TEXT NOT NULL DEFAULT '{}',
  warnings_json TEXT NOT NULL DEFAULT '[]',
  links_json TEXT NOT NULL DEFAULT '[]',
  error_json TEXT,
  fetched_at TEXT NOT NULL
);
CREATE TABLE collector_cache (
  cache_key TEXT PRIMARY KEY NOT NULL,
  capability TEXT NOT NULL,
  provider TEXT NOT NULL,
  domain TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE connector_secrets (
  secret_key TEXT PRIMARY KEY NOT NULL,
  provider TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  iv_b64 TEXT NOT NULL,
  auth_tag_b64 TEXT NOT NULL,
  fingerprint_sha256 TEXT NOT NULL,
  hint_last4 TEXT NOT NULL,
  last_verified_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE approval_tokens (
  token_id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL,
  inputs_hash TEXT NOT NULL,
  credential_fingerprint TEXT NOT NULL,
  quoted_total_usd REAL NOT NULL,
  unit_price_micro INTEGER NOT NULL DEFAULT 0,
  uncached_targets_json TEXT NOT NULL DEFAULT '[]',
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE TABLE paid_operations (
  operation_key TEXT PRIMARY KEY NOT NULL,
  endpoint TEXT NOT NULL,
  meta_page_id TEXT NOT NULL,
  country TEXT NOT NULL,
  run_id TEXT,
  approval_token_id TEXT,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE brand_profiles (
  brand_id TEXT PRIMARY KEY NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  target_audience TEXT NOT NULL DEFAULT '',
  value_proposition TEXT NOT NULL DEFAULT '',
  tone_of_voice TEXT NOT NULL DEFAULT '',
  visual_guidelines TEXT NOT NULL DEFAULT '',
  editorial_notes TEXT NOT NULL DEFAULT '',
  locked_fields_json TEXT NOT NULL DEFAULT '[]',
  draft_sources_json TEXT NOT NULL DEFAULT '[]',
  reasons_to_believe_json TEXT NOT NULL DEFAULT '[]',
  showcase_items_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);
CREATE TABLE brand_search_snippets (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  engine TEXT NOT NULL DEFAULT 'Google',
  query TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'fr-FR',
  captured_date TEXT NOT NULL,
  publisher TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  snippet TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE branding_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  source_agent TEXT NOT NULL DEFAULT '',
  base_snapshot_fingerprint TEXT NOT NULL,
  proposed_fields_json TEXT NOT NULL DEFAULT '{}',
  citations_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  reviewed_at TEXT
);
CREATE TABLE offers (
  id TEXT PRIMARY KEY NOT NULL,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  price_summary TEXT NOT NULL DEFAULT '',
  conditions TEXT NOT NULL DEFAULT '',
  welcome_bonus TEXT NOT NULL DEFAULT '',
  target_insight TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  locked_fields_json TEXT NOT NULL DEFAULT '[]',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE price_chart_items (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  metric_key TEXT NOT NULL,
  metric_label TEXT NOT NULL,
  value_text TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE campaigns (
  id TEXT PRIMARY KEY NOT NULL,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  objective TEXT NOT NULL DEFAULT '',
  target_audience TEXT NOT NULL DEFAULT '',
  key_message TEXT NOT NULL DEFAULT '',
  cta_text TEXT NOT NULL DEFAULT '',
  landing_url TEXT,
  start_date TEXT,
  end_date TEXT,
  estimated_reach TEXT,
  source_type TEXT NOT NULL DEFAULT 'manual',
  ads_json TEXT NOT NULL DEFAULT '[]',
  locked_fields_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE offer_campaigns (
  offer_id TEXT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  PRIMARY KEY (offer_id, campaign_id)
);
CREATE TABLE manual_captures (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  section TEXT NOT NULL,
  slot_key TEXT NOT NULL,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL,
  stored_rel_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  flow_id TEXT,
  flow_name TEXT,
  flow_category TEXT,
  step_order INTEGER,
  step_caption TEXT
);
CREATE TABLE external_comms_items (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  summary TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  published_at TEXT,
  sentiment TEXT NOT NULL DEFAULT 'neutral',
  status TEXT NOT NULL DEFAULT 'draft',
  human_locked INTEGER NOT NULL DEFAULT 0,
  citations_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT 'human',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE security_incidents_items (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'other',
  severity TEXT NOT NULL DEFAULT 'medium',
  summary TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  occurred_at TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  human_locked INTEGER NOT NULL DEFAULT 0,
  citations_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT 'human',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE swipe_boards (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE swipe_board_items (
  id TEXT PRIMARY KEY NOT NULL,
  board_id TEXT NOT NULL REFERENCES swipe_boards(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  thumbnail_url TEXT,
  source_url TEXT,
  tags_json TEXT NOT NULL DEFAULT '[]',
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
`;

const F1A_UPGRADE_DDL = `
ALTER TABLE campaigns ADD COLUMN channel TEXT NOT NULL DEFAULT 'meta';
ALTER TABLE campaigns ADD COLUMN country TEXT NOT NULL DEFAULT 'FR';
ALTER TABLE campaigns ADD COLUMN format TEXT NOT NULL DEFAULT 'image';
ALTER TABLE campaigns ADD COLUMN theme TEXT NOT NULL DEFAULT 'other';
ALTER TABLE campaigns ADD COLUMN target_segment TEXT NOT NULL DEFAULT 'general_brand';
ALTER TABLE campaigns ADD COLUMN provenance TEXT NOT NULL DEFAULT 'observed';
ALTER TABLE campaigns ADD COLUMN confidence_score INTEGER;
ALTER TABLE campaigns ADD COLUMN source_citations_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE cached_media_assets (
  id TEXT PRIMARY KEY NOT NULL,
  content_sha256 TEXT NOT NULL,
  source_url TEXT NOT NULL,
  local_rel_path TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  media_kind TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_sec REAL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  resolution_cap TEXT,
  status TEXT NOT NULL DEFAULT 'cached',
  created_at TEXT NOT NULL
);
CREATE TABLE workspace_media_settings (
  id TEXT PRIMARY KEY NOT NULL,
  channel_video_policies_json TEXT NOT NULL DEFAULT '{"meta":true,"tiktok":true,"linkedin":true,"google_youtube":false,"tv_cinema":false}',
  max_cache_mb INTEGER NOT NULL DEFAULT 2048,
  updated_at TEXT NOT NULL
);
`;

const B4_UPGRADE_DDL = `
CREATE TABLE fee_schedules (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT REFERENCES project_brands(id) ON DELETE CASCADE,
  bank_name TEXT NOT NULL,
  offer_name TEXT NOT NULL,
  is_market_benchmark INTEGER NOT NULL DEFAULT 0,
  effective_date TEXT,
  source_type TEXT NOT NULL DEFAULT 'manual',
  source_pdf_url TEXT,
  source_pdf_sha256 TEXT,
  human_locked INTEGER NOT NULL DEFAULT 0,
  citations_json TEXT NOT NULL DEFAULT '[]',
  monthly_subscription_eur REAL,
  annual_account_fee_eur REAL,
  annual_card_fee_eur REAL,
  inactivity_fee_month_eur REAL,
  free_eur_atm_unlimited INTEGER,
  free_eur_atm_count_month INTEGER,
  free_eur_atm_amount_month_eur REAL,
  paid_atm_fee_eur REAL,
  paid_atm_fee_pct REAL,
  fx_payment_pct REAL,
  fx_payment_fixed_eur REAL,
  fx_withdrawal_pct REAL,
  fx_withdrawal_fixed_eur REAL,
  intervention_commission_eur REAL,
  sepa_reject_fee_eur REAL,
  overdraft_rate_taeg_pct REAL,
  linked_offer_id TEXT REFERENCES offers(id) ON DELETE SET NULL,
  front_door_hook TEXT NOT NULL DEFAULT '',
  revenue_levers_json TEXT NOT NULL DEFAULT '[]',
  monetization_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE tarif_pdf_watches (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  pdf_url TEXT NOT NULL,
  etag TEXT,
  last_modified TEXT,
  last_sha256 TEXT,
  last_byte_length INTEGER,
  last_checked_at TEXT,
  last_changed_at TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE fee_schedule_snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  fee_schedule_id TEXT NOT NULL REFERENCES fee_schedules(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT REFERENCES project_brands(id) ON DELETE CASCADE,
  captured_at TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_pdf_sha256 TEXT,
  fees_json TEXT NOT NULL
);
CREATE TABLE client_pool_estimates (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  confidence TEXT NOT NULL DEFAULT 'low',
  acquisition_demographics_json TEXT NOT NULL DEFAULT '{}',
  geo_distribution_json TEXT NOT NULL DEFAULT '{}',
  segment_signals_json TEXT NOT NULL DEFAULT '[]',
  persona_mix_json TEXT NOT NULL DEFAULT '{}',
  human_locked INTEGER NOT NULL DEFAULT 0,
  citations_json TEXT NOT NULL DEFAULT '[]',
  computed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

function requireFound<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new Error(`Expected ${label} to be defined in test assertion`);
  }
  return value;
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function writeBinaryFile(filePath: string, bytes: Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, bytes);
}

function seedCoreV7Rows(
  sqlite: Database.Database,
  dataDir: string,
  options: { legacySecretPlaintext?: string } = {},
): {
  captureBytes: Buffer;
  captureSha256: string;
  legacySecretPlaintext: string;
} {
  const now = "2026-06-15T12:00:00.000Z";
  const legacySecretPlaintext =
    options.legacySecretPlaintext ?? "treg_live_legacy_v0_secret_token_987654";

  sqlite
    .prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
    )
    .run(7, "007_b5_flows_swipe_boards", now);

  sqlite
    .prepare(
      "INSERT INTO folders (id, name, position, created_at) VALUES (?, ?, ?, ?)",
    )
    .run("folder-fr", "France Retail", 0, now);

  sqlite
    .prepare(
      "INSERT INTO projects (id, folder_id, name, description, country, preset_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "proj-fr-bank",
      "folder-fr",
      "FR Retail Banking",
      "Benchmarking French retail banks",
      "FR",
      "fr-retail-banking-demo",
      now,
      now,
    );

  sqlite
    .prepare(
      "INSERT INTO project_brands (id, project_id, domain, name, position, aliases_json, overrides_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "brand-bourso",
      "proj-fr-bank",
      "boursobank.com",
      "BoursoBank",
      0,
      '["Boursorama"]',
      '{"metaPageId":"12345"}',
    );
  sqlite
    .prepare(
      "INSERT INTO project_brands (id, project_id, domain, name, position, aliases_json, overrides_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "brand-fortuneo",
      "proj-fr-bank",
      "fortuneo.fr",
      "Fortuneo",
      1,
      "[]",
      "{}",
    );

  sqlite
    .prepare(
      `INSERT INTO runs (id, project_id, status, layer_scope, inputs_snapshot_json, quoted_cost_usd, actual_cost_usd, cost_status, progress_json, started_at, updated_at, dispatched_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "run-1",
      "proj-fr-bank",
      "completed",
      "layer2_treg",
      '{"endpoint":"meta_ads"}',
      0.05,
      0.05,
      "confirmed",
      '{"done":1,"total":1}',
      "2026-06-15 11:00:00",
      now,
      now,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO observations (id, run_id, brand_id, capability, provider, endpoint, schema_version, status, latency_ms, cached, cost_usd, evidence_json, typed_value_json, warnings_json, links_json, error_json, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "obs-1",
      "run-1",
      "brand-bourso",
      "paid_ads",
      "treg",
      "meta_ads",
      "1.0",
      "ok",
      142,
      0,
      0.05,
      '{"count":12,"costSource":"provider_header","costStatus":"confirmed","idempotencyKey":"idem-linked","metaPageId":"12345"}',
      '{"activeAds":12,"metaPageId":"12345","country":"FR"}',
      "[]",
      "[]",
      null,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO collector_cache (cache_key, capability, provider, domain, payload_json, fetched_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "cache-bourso-meta",
      "paid_ads",
      "treg",
      "boursobank.com",
      '{"ads":[]}',
      now,
      "2026-06-16T12:00:00.000Z",
    );

  // Legacy v0 AAD encrypted secret
  const legacyAad = buildLegacyV0Aad(TREG_SECRET_KEY, TREG_PROVIDER);
  const encrypted = encryptSecret(
    legacySecretPlaintext,
    TEST_KEK_BUF,
    legacyAad,
  );
  sqlite
    .prepare(
      `INSERT INTO connector_secrets (secret_key, provider, ciphertext_b64, iv_b64, auth_tag_b64, fingerprint_sha256, hint_last4, last_verified_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      TREG_SECRET_KEY,
      TREG_PROVIDER,
      encrypted.ciphertextB64,
      encrypted.ivB64,
      encrypted.authTagB64,
      computeSecretFingerprint(legacySecretPlaintext),
      computeHintLast4(legacySecretPlaintext),
      now,
      now,
    );

  // Unconsumed approval token with future expiry + intentionally unsorted canonical text
  sqlite
    .prepare(
      `INSERT INTO approval_tokens (token_id, project_id, endpoint, inputs_hash, credential_fingerprint, quoted_total_usd, unit_price_micro, uncached_targets_json, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "tok-unconsumed",
      "proj-fr-bank",
      "meta_ads",
      "legacy-hash-unconsumed",
      computeSecretFingerprint(legacySecretPlaintext),
      0.05,
      50000,
      '["op-z","op-a"]',
      "2099-01-01T00:00:00.000Z",
      null,
    );

  // Consumed approval token
  sqlite
    .prepare(
      `INSERT INTO approval_tokens (token_id, project_id, endpoint, inputs_hash, credential_fingerprint, quoted_total_usd, unit_price_micro, uncached_targets_json, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "tok-consumed",
      "proj-fr-bank",
      "meta_ads",
      "legacy-hash-consumed",
      computeSecretFingerprint(legacySecretPlaintext),
      0.05,
      50000,
      '["op-1"]',
      "2026-06-15T13:00:00.000Z",
      "2026-06-15T12:05:00.000Z",
    );

  // Paid operations:
  // 1) linked to run-1 with confirmed billing_header obs -> actualCostMicro = 50000
  // 2) audit-only with NULL run_id/project_id -> status=uncertain, actualCostMicro = null
  // 3) completed op referencing deleted run (with quoted token 75000 but NO confirmed billing evidence!) -> actualCostMicro = null (P0.8!)
  sqlite
    .prepare(
      `INSERT INTO approval_tokens (token_id, project_id, endpoint, inputs_hash, credential_fingerprint, quoted_total_usd, unit_price_micro, uncached_targets_json, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "tok-quoted-only",
      "proj-fr-bank",
      "meta_ads",
      "legacy-hash-quoted-only",
      computeSecretFingerprint(legacySecretPlaintext),
      0.075,
      75000,
      '["op-deleted-run"]',
      "2026-06-15T13:00:00.000Z",
      "2026-06-15T12:06:00.000Z",
    );

  sqlite
    .prepare(
      `INSERT INTO paid_operations (operation_key, endpoint, meta_page_id, country, run_id, approval_token_id, idempotency_key, status, started_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "op-linked",
      "meta_ads",
      "12345",
      "FR",
      "run-1",
      "tok-consumed",
      "idem-linked",
      "completed",
      now,
      now,
      "2026-06-15T12:10:00.000Z",
    );
  sqlite
    .prepare(
      `INSERT INTO paid_operations (operation_key, endpoint, meta_page_id, country, run_id, approval_token_id, idempotency_key, status, started_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "op-audit-null",
      "meta_ads",
      "99999",
      "FR",
      null,
      null,
      "idem-audit-null",
      "uncertain",
      now,
      now,
      "2026-06-15T12:10:00.000Z",
    );
  sqlite
    .prepare(
      `INSERT INTO paid_operations (operation_key, endpoint, meta_page_id, country, run_id, approval_token_id, idempotency_key, status, started_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "op-deleted-run",
      "meta_ads",
      "88888",
      "FR",
      "run-deleted-long-ago",
      "tok-quoted-only",
      "idem-deleted-run",
      "completed",
      now,
      now,
      "2026-06-15T12:10:00.000Z",
    );

  sqlite
    .prepare(
      `INSERT INTO brand_profiles (brand_id, target_audience, value_proposition, tone_of_voice, visual_guidelines, editorial_notes, locked_fields_json, draft_sources_json, reasons_to_believe_json, showcase_items_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "brand-bourso",
      "Digital-first retail clients",
      "Banque la moins chere",
      "Direct",
      "Pink/Navy",
      "Notes",
      '["valueProposition"]',
      "[]",
      '["16 ans de suite"]',
      "[]",
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO brand_search_snippets (id, project_id, brand_id, engine, query, locale, captured_date, publisher, url, snippet, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "snip-1",
      "proj-fr-bank",
      "brand-bourso",
      "Google",
      "BoursoBank tarifs",
      "fr-FR",
      "2026-06-15",
      "BoursoBank",
      "https://www.boursobank.com/tarifs",
      "Carte gratuite Ultim",
      now,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO branding_drafts (id, project_id, brand_id, status, source_agent, base_snapshot_fingerprint, proposed_fields_json, citations_json, notes, created_at, reviewed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "bdraft-1",
      "proj-fr-bank",
      "brand-bourso",
      "pending",
      "perche",
      "fp-legacy-v1-123",
      '{"toneOfVoice":"Confident"}',
      '[{"url":"https://www.boursobank.com"}]',
      "Draft note",
      now,
      null,
    );

  sqlite
    .prepare(
      `INSERT INTO offers (id, brand_id, title, category, price_summary, conditions, welcome_bonus, target_insight, source_url, status, locked_fields_json, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "offer-ultim",
      "brand-bourso",
      "BoursoBank Ultim",
      "everyday_banking",
      "0 EUR/mois",
      "1 paiement/mois",
      "150 EUR",
      "Mass affluent",
      "https://www.boursobank.com/ultim",
      "active",
      "[]",
      0,
      now,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO price_chart_items (id, project_id, brand_id, metric_key, metric_label, value_text, notes, source_url, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "pc-1",
      "proj-fr-bank",
      "brand-bourso",
      "card_fee",
      "Carte standard",
      "0 EUR",
      "",
      null,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO campaigns (id, brand_id, name, status, objective, target_audience, key_message, cta_text, landing_url, start_date, end_date, estimated_reach, source_type, ads_json, locked_fields_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "camp-1",
      "brand-bourso",
      "Pink Weekend",
      "active",
      "acquisition",
      "Young pros",
      "Jusqu'a 150 EUR offerts",
      "Ouvrir un compte",
      "https://www.boursobank.com/pink",
      "2026-06-01",
      "2026-06-30",
      "500k",
      "manual",
      "[]",
      "[]",
      now,
      now,
    );

  sqlite
    .prepare(
      "INSERT INTO offer_campaigns (offer_id, campaign_id) VALUES (?, ?)",
    )
    .run("offer-ultim", "camp-1");

  const captureBytes = Buffer.from(
    "89504e470d0a1a0a0000000d49484452-bourso-capture-png-payload",
    "utf8",
  );
  const captureSha256 = sha256Buffer(captureBytes);
  const captureRelPath = "proj-fr-bank/brand-bourso/cap-1.png";
  writeBinaryFile(path.join(dataDir, "uploads", captureRelPath), captureBytes);

  sqlite
    .prepare(
      `INSERT INTO manual_captures (id, project_id, brand_id, section, slot_key, title, notes, file_name, stored_rel_path, mime_type, size_bytes, created_at, flow_id, flow_name, flow_category, step_order, step_caption)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "cap-1",
      "proj-fr-bank",
      "brand-bourso",
      "product_ux",
      "onboarding_step_1",
      "Onboarding welcome screen",
      "Clean flow",
      "welcome.png",
      captureRelPath,
      "image/png",
      captureBytes.byteLength,
      now,
      "flow-onboarding",
      "Mobile Onboarding",
      "onboarding",
      1,
      "Step 1",
    );

  sqlite
    .prepare(
      `INSERT INTO external_comms_items (id, project_id, brand_id, title, category, summary, source_url, published_at, sentiment, status, human_locked, citations_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "comm-1",
      "proj-fr-bank",
      "brand-bourso",
      "BoursoBank passes 7M clients",
      "press",
      "Milestone press release",
      "https://example.com/press",
      "2026-06-10",
      "positive",
      "published",
      1,
      "[]",
      "human",
      now,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO security_incidents_items (id, project_id, brand_id, title, category, severity, summary, source_url, occurred_at, status, human_locked, citations_json, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "sec-1",
      "proj-fr-bank",
      "brand-bourso",
      "Brief app latency",
      "outage",
      "low",
      "Resolved in 15 min",
      null,
      "2026-05-01",
      "draft",
      0,
      "[]",
      "agent",
      now,
      now,
    );

  sqlite
    .prepare(
      `INSERT INTO swipe_boards (id, project_id, name, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("board-1", "proj-fr-bank", "Q2 Best Ads", "Top creatives", now, now);

  sqlite
    .prepare(
      `INSERT INTO swipe_board_items (id, board_id, project_id, brand_id, item_type, ref_id, title, notes, thumbnail_url, source_url, tags_json, position, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "sitem-1",
      "board-1",
      "proj-fr-bank",
      "brand-bourso",
      "capture",
      "cap-1",
      "Welcome screen",
      "Great hierarchy",
      null,
      null,
      '["onboarding","mobile"]',
      0,
      now,
    );

  return { captureBytes, captureSha256, legacySecretPlaintext };
}

function upgradeAndSeedF1aRows(
  sqlite: Database.Database,
  dataDir: string,
): { mediaBytes: Buffer; mediaSha256: string } {
  const now = "2026-06-15T12:30:00.000Z";
  sqlite.exec(F1A_UPGRADE_DDL);

  sqlite
    .prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
    )
    .run(8, "008_f1a_multichannel_media_cache", now);

  sqlite
    .prepare(
      "UPDATE campaigns SET channel = 'tiktok', theme = 'youth', confidence_score = 92 WHERE id = 'camp-1'",
    )
    .run();

  sqlite
    .prepare(
      `INSERT INTO workspace_media_settings (id, channel_video_policies_json, max_cache_mb, updated_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run(
      "default",
      '{"meta":true,"tiktok":true,"linkedin":false,"google_youtube":false,"tv_cinema":false}',
      4096,
      now,
    );

  const mediaBytes = Buffer.from(
    "shared-ad-creative-webp-binary-bytes-0123456789",
    "utf8",
  );
  const mediaSha256 = sha256Buffer(mediaBytes);
  const shard = mediaSha256.slice(0, 2);
  const mediaRelPath = `${shard}/${mediaSha256}.webp`;
  writeBinaryFile(path.join(dataDir, "media-cache", mediaRelPath), mediaBytes);

  const insertMedia = sqlite.prepare(
    `INSERT INTO cached_media_assets (id, content_sha256, source_url, local_rel_path, mime_type, media_kind, width, height, duration_sec, size_bytes, resolution_cap, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertMedia.run(
    "media-alias-1",
    mediaSha256,
    "https://cdn.example.com/ad-creative-v1.webp",
    mediaRelPath,
    "image/webp",
    "image",
    1080,
    1080,
    null,
    mediaBytes.byteLength,
    "original",
    "cached",
    now,
  );
  insertMedia.run(
    "media-alias-2",
    mediaSha256,
    "https://cdn.example.com/ad-creative-mirror.webp",
    mediaRelPath,
    "image/webp",
    "image",
    1080,
    1080,
    null,
    mediaBytes.byteLength,
    "original",
    "cached",
    now,
  );
  insertMedia.run(
    "media-failed-1",
    "",
    "https://cdn.example.com/404.mp4",
    "",
    "video/mp4",
    "video",
    null,
    null,
    null,
    0,
    null,
    "failed",
    now,
  );
  insertMedia.run(
    "media-skipped-1",
    "",
    "https://cdn.example.com/policy-disabled.mp4",
    "",
    "video/mp4",
    "video",
    null,
    null,
    null,
    0,
    null,
    "skipped",
    now,
  );

  return { mediaBytes, mediaSha256 };
}

function upgradeAndSeedB4Rows(
  sqlite: Database.Database,
  options: { migrationVersion?: number; migrationName?: string } = {},
): { expectedSnapshotOrder: string[] } {
  const now = "2026-06-15T12:30:00.000Z";
  sqlite.exec(B4_UPGRADE_DDL);

  sqlite
    .prepare(
      "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
    )
    .run(
      options.migrationVersion ?? 9,
      options.migrationName ?? "009_b4_tarifs_client_pool",
      now,
    );

  const insertSchedule = sqlite.prepare(
    `INSERT INTO fee_schedules (id, project_id, brand_id, bank_name, offer_name, is_market_benchmark, effective_date, source_type, human_locked, citations_json, monthly_subscription_eur, free_eur_atm_unlimited, linked_offer_id, front_door_hook, revenue_levers_json, monetization_note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertSchedule.run(
    "sched-bench-with-brand",
    "proj-fr-bank",
    "brand-bourso",
    "BoursoBank",
    "Metal Benchmark",
    1,
    "2026-06-01",
    "datagouv_csv",
    1,
    '[{"url":"https://www.data.gouv.fr"}]',
    9.9,
    1,
    null,
    "Zero FX",
    '["fx","subscription"]',
    "Benchmark carrying project-owned brand_id",
    now,
    now,
  );
  insertSchedule.run(
    "sched-brand-false",
    "proj-fr-bank",
    "brand-bourso",
    "BoursoBank",
    "Ultim",
    0,
    "2026-06-01",
    "dit_pdf",
    0,
    "[]",
    0,
    0,
    "offer-ultim",
    "Free card",
    '["inactivity_fee"]',
    "False ATM flag",
    now,
    now,
  );
  insertSchedule.run(
    "sched-bench-null",
    "proj-fr-bank",
    null,
    "Market Median",
    "Standard Retail",
    1,
    "2026-06-01",
    "tarifs_gouv",
    0,
    "[]",
    5.5,
    null,
    null,
    "",
    "[]",
    "Unknown ATM tri-state NULL",
    now,
    now,
  );

  sqlite
    .prepare(
      `INSERT INTO tarif_pdf_watches (id, project_id, brand_id, label, pdf_url, etag, last_modified, last_sha256, last_byte_length, last_checked_at, last_changed_at, status, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "watch-1",
      "proj-fr-bank",
      "brand-bourso",
      "Brochure 2026",
      "https://www.boursobank.com/tarifs.pdf",
      '"etag-1"',
      "Mon, 15 Jun 2026 10:00:00 GMT",
      "a".repeat(64),
      512000,
      now,
      now,
      "active",
      null,
      now,
      now,
    );

  const equalCapturedAt = "2026-06-15T12:30:00.000Z";
  const expectedSnapshotOrder = ["snap-z", "snap-a", "snap-m", "snap-b"];
  const insertSnap = sqlite.prepare(
    `INSERT INTO fee_schedule_snapshots (id, fee_schedule_id, project_id, brand_id, captured_at, source_type, source_pdf_sha256, fees_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  expectedSnapshotOrder.forEach((snapId, idx) => {
    insertSnap.run(
      snapId,
      "sched-bench-with-brand",
      "proj-fr-bank",
      "brand-bourso",
      equalCapturedAt,
      "dit_pdf",
      null,
      JSON.stringify({ step: idx + 1, monthlySubscriptionEur: 9.9 + idx }),
    );
  });

  sqlite
    .prepare(
      `INSERT INTO client_pool_estimates (id, project_id, brand_id, confidence, acquisition_demographics_json, geo_distribution_json, segment_signals_json, persona_mix_json, human_locked, citations_json, computed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "pool-1",
      "proj-fr-bank",
      "brand-bourso",
      "high",
      '{"age_25_34":0.42}',
      '{"FR":0.98}',
      '["digital_native"]',
      '{"mass_affluent":0.6}',
      1,
      "[]",
      now,
      now,
    );

  return { expectedSnapshotOrder };
}

function upgradeAndSeedV9Rows(
  sqlite: Database.Database,
  dataDir: string,
): {
  mediaBytes: Buffer;
  mediaSha256: string;
  expectedSnapshotOrder: string[];
} {
  const { mediaBytes, mediaSha256 } = upgradeAndSeedF1aRows(sqlite, dataDir);
  const { expectedSnapshotOrder } = upgradeAndSeedB4Rows(sqlite);
  return { mediaBytes, mediaSha256, expectedSnapshotOrder };
}

describe("M2d — Safe SQLite -> Postgres 16 Migration Engine (Hardened Rehearsal Suite)", () => {
  let harness: PgTestHarness;
  let db: AppDb;
  let tmpRoot: string;

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "perca-m2d-rehearsal-"));
  });

  beforeEach(async () => {
    await harness.resetTables();
  });

  afterAll(async () => {
    await harness.teardown();
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("1. Online Backup WAL Fidelity, Write-Freeze Confirmation & Snapshot Destination Safety (P0.5, P1.1, P1.6)", async () => {
    const caseDir = path.join(tmpRoot, "case-1-wal");
    const dataDir = path.join(caseDir, "data");
    const storageDir = path.join(caseDir, "storage");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "benchmark.db");

    const writer = new Database(dbPath);
    writer.pragma("journal_mode = WAL");
    writer.pragma("wal_autocheckpoint = 0");
    writer.pragma("foreign_keys = ON");
    writer.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(writer, dataDir);
    writer.pragma("wal_checkpoint(TRUNCATE)");

    const beforeStat = fs.statSync(dbPath);
    const beforeSha256 = sha256Buffer(fs.readFileSync(dbPath));

    // Write uncheckpointed WAL-only rows while writer remains open
    const walTs = "2026-06-15T14:00:00.000Z";
    writer
      .prepare(
        "INSERT INTO folders (id, name, position, created_at) VALUES (?, ?, ?, ?)",
      )
      .run("folder-wal-only", "WAL Uncheckpointed Folder", 1, walTs);
    writer
      .prepare(
        "INSERT INTO projects (id, folder_id, name, description, country, preset_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "proj-wal-only",
        "folder-wal-only",
        "Uncheckpointed WAL Project",
        "Must survive Online Backup API snapshot",
        "FR",
        null,
        walTs,
        walTs,
      );

    // P1.1: requireWriteFreeze WITHOUT confirmWriteFreeze rejects cleanly
    const preflight = inspectSqlitePreFlight(dbPath);
    expect(preflight.activeWriterDetected).toBe(true);
    expect(preflight.walFilePresent).toBe(true);
    expect(preflight.walFileBytes).toBeGreaterThan(0);

    const storage = createLocalStorageProvider({ rootDir: storageDir });
    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage,
        workspaceId: "ws-wal",
        requireWriteFreeze: true,
      }),
    ).rejects.toMatchObject({ code: "ACTIVE_WRITER_DETECTED" });

    // P0.5: Direct snapshot refuses existing file, trailing-whitespace alias ("existing.db   "), AND cleanup never deletes caller-supplied dir
    const callerDir = path.join(caseDir, "caller-owned-dir");
    fs.mkdirSync(callerDir, { recursive: true });
    const sentinelFile = path.join(callerDir, "sentinel.txt");
    fs.writeFileSync(sentinelFile, "DO_NOT_DELETE");
    await expect(
      createSqliteOnlineBackupSnapshot(dbPath, sentinelFile),
    ).rejects.toMatchObject({ code: "SNAPSHOT_ERROR" });

    // Trailing-whitespace destination must be rejected BEFORE better-sqlite3's internal .trim()!
    const existingDbFile = path.join(callerDir, "existing.db");
    fs.writeFileSync(existingDbFile, "ORIGINAL_EXISTING_DB_BYTES");
    await expect(
      createSqliteOnlineBackupSnapshot(dbPath, `${existingDbFile}   `),
    ).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    expect(fs.readFileSync(existingDbFile, "utf8")).toBe(
      "ORIGINAL_EXISTING_DB_BYTES",
    );

    const directSnapPath = path.join(callerDir, "direct-snap.sqlite");
    const directHandle = await createSqliteOnlineBackupSnapshot(
      dbPath,
      directSnapPath,
    );
    const directClean = directHandle.cleanup();
    expect(directClean.cleanedUp).toBe(true);
    expect(fs.existsSync(directSnapPath)).toBe(false);
    // Caller-owned directory and sibling sentinel file untouched!
    expect(fs.existsSync(callerDir)).toBe(true);
    expect(fs.readFileSync(sentinelFile, "utf8")).toBe("DO_NOT_DELETE");

    // P1.1 + P1.6: requireWriteFreeze + confirmWriteFreeze succeeds with non-empty WAL AND archives forensic copy
    const archivePath = path.join(caseDir, "archives", "pre-v2-archive.sqlite");
    const result = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-wal",
      requireWriteFreeze: true,
      confirmWriteFreeze: true,
      keepSnapshotAt: archivePath,
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });

    const afterStat = fs.statSync(dbPath);
    const afterSha256 = sha256Buffer(fs.readFileSync(dbPath));
    writer.close();

    // Source DB untouched; archive created; temp snapshot cleaned up
    expect(afterSha256).toBe(beforeSha256);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(result.archivedSnapshotPath).toBeTruthy();
    expect(fs.existsSync(archivePath)).toBe(true);
    expect(result.tempSnapshotCleanedUp).toBe(true);
    expect(fs.existsSync(result.tempSnapshotPath)).toBe(false);
    expect(fs.existsSync(path.dirname(result.tempSnapshotPath))).toBe(false);

    // Uncheckpointed WAL rows captured faithfully into Postgres 16
    const migratedFolders = await db
      .select()
      .from(folders)
      .where(eq(folders.workspaceId, "ws-wal"))
      .orderBy(asc(folders.position));
    expect(migratedFolders.map((f) => f.id)).toEqual([
      "folder-fr",
      "folder-wal-only",
    ]);

    const migratedProjects = await db
      .select()
      .from(projects)
      .where(eq(projects.workspaceId, "ws-wal"));
    expect(migratedProjects.map((p) => p.id).sort()).toEqual([
      "proj-fr-bank",
      "proj-wal-only",
    ]);
    expect(result.verification?.ok).toBe(true);
  });

  it("2. v7 Lineage End-to-End Migration: default media settings, generation capture key, legacy branding_drafts fingerprint (P1.7) & vault v0 -> v1 rotation", async () => {
    const caseDir = path.join(tmpRoot, "case-2-v7");
    const dataDir = path.join(caseDir, "data");
    const storageDir = path.join(caseDir, "storage");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "benchmark.db");

    const sqlite = new Database(dbPath);
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(V7_SQLITE_DDL);
    const { captureBytes, captureSha256, legacySecretPlaintext } =
      seedCoreV7Rows(sqlite, dataDir);
    sqlite.close();

    const storage = createLocalStorageProvider({ rootDir: storageDir });
    const result = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-v7",
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });

    expect(result.lineage.lineage).toBe("v7");
    expect(result.lineage.missingOptionalTables).toEqual([
      "cached_media_assets",
      "workspace_media_settings",
      "fee_schedules",
      "tarif_pdf_watches",
      "fee_schedule_snapshots",
      "client_pool_estimates",
    ]);
    expect(result.verification?.ok).toBe(true);

    // Default workspace_media_settings seeded
    const [mediaSettings] = await db
      .select()
      .from(workspaceMediaSettings)
      .where(eq(workspaceMediaSettings.workspaceId, "ws-v7"));
    expect(mediaSettings?.maxCacheMb).toBe(2048);

    // Campaigns backfilled with F1A defaults
    const [camp] = await db
      .select()
      .from(campaigns)
      .where(eq(campaigns.id, "camp-1"));
    expect(camp).toMatchObject({
      projectId: "proj-fr-bank",
      channel: "meta",
      country: "FR",
      format: "image",
      theme: "other",
      targetSegment: "general_brand",
      provenance: "observed",
      confidenceScore: null,
      sourceCitationsJson: [],
    });

    // P1.7: Pending branding_draft preserves legacy base_snapshot_fingerprint verbatim
    const [draft] = await db
      .select()
      .from(brandingDrafts)
      .where(eq(brandingDrafts.id, "bdraft-1"));
    expect(draft?.baseSnapshotFingerprint).toBe("fp-legacy-v1-123");

    // P0.2: manual_captures uses immutable generation-specific capture key + backfilled SHA-256
    const [cap] = await db
      .select()
      .from(manualCaptures)
      .where(eq(manualCaptures.id, "cap-1"));
    const resolvedCap = requireFound(cap, "cap-1");
    expect(resolvedCap.contentSha256).toBe(captureSha256);
    expect(resolvedCap.sizeBytes).toBe(captureBytes.byteLength);
    expect(resolvedCap.storedRelPath).toMatch(
      /^captures\/ws-v7\/proj-fr-bank\/brand-bourso\/cap-1-[0-9a-f-]+\.png$/,
    );

    // Legacy key_version = 0 secret decrypts via M2b vault AND rotates cleanly to key_version = 1
    const [secretRow] = await db
      .select()
      .from(connectorSecrets)
      .where(eq(connectorSecrets.workspaceId, "ws-v7"));
    expect(secretRow?.keyVersion).toBe(VAULT_KEY_VERSION_LEGACY);

    const decryptedV0 = await readDecryptedConnectorSecret(
      db,
      "ws-v7",
      TREG_SECRET_KEY,
      { masterKey: TEST_KEK_BUF },
    );
    expect(decryptedV0?.keyVersion).toBe(VAULT_KEY_VERSION_LEGACY);
    expect(decryptedV0?.plaintext).toBe(legacySecretPlaintext);

    const rotated = await rotateConnectorSecretToV1(
      db,
      "ws-v7",
      TREG_SECRET_KEY,
      { masterKey: TEST_KEK_BUF },
    );
    expect(rotated.rotated).toBe(true);
    expect(rotated.summary.keyVersion).toBe(VAULT_KEY_VERSION_V1);

    const decryptedV1 = await readDecryptedConnectorSecret(
      db,
      "ws-v7",
      TREG_SECRET_KEY,
      { masterKey: TEST_KEK_BUF },
    );
    expect(decryptedV1?.plaintext).toBe(legacySecretPlaintext);
  });

  it("3. M0 Unified v9+ Lineage End-to-End Migration: all 28 tables, multi-alias & failed/skipped media, B4 benchmark brand_id & tri-state bools, rowid->seq order, expired v1 approvals & P0.8 accurate historical billing", async () => {
    const caseDir = path.join(tmpRoot, "case-3-v9");
    const dataDir = path.join(caseDir, "data");
    const storageDir = path.join(caseDir, "storage");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "benchmark.db");

    const sqlite = new Database(dbPath);
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(sqlite, dataDir);
    // P0.3: Multi-op confirmed run ($0.10 total across 2 ops) where 1 paid_operations row was
    // overwritten/absent and the surviving op has NO matching provider_header observation ->
    // MUST NOT infer $0.10 (100000 micro) onto the surviving op!
    sqlite
      .prepare(
        `INSERT INTO runs (id, project_id, status, layer_scope, inputs_snapshot_json, quoted_cost_usd, actual_cost_usd, cost_status, progress_json, started_at, updated_at, dispatched_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "run-multi-overwritten",
        "proj-fr-bank",
        "completed",
        "layer2_treg",
        '{"endpoint":"meta_ads"}',
        0.1,
        0.1,
        "confirmed",
        '{"done":2,"total":2}',
        "2026-06-15T11:30:00.000Z",
        "2026-06-15T11:31:00.000Z",
        "2026-06-15T11:30:05.000Z",
        "2026-06-15T11:31:00.000Z",
      );
    sqlite
      .prepare(
        `INSERT INTO paid_operations (operation_key, endpoint, meta_page_id, country, run_id, approval_token_id, idempotency_key, status, started_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "op-surviving-multi-run",
        "meta_ads",
        "55555",
        "FR",
        "run-multi-overwritten",
        null,
        "idem-surviving-multi-run",
        "completed",
        "2026-06-15T11:30:00.000Z",
        "2026-06-15T11:31:00.000Z",
        "2026-06-15T11:40:00.000Z",
      );

    // Final P0: Deduplicated cross-brand alias billing fidelity (`deduplicatedAcrossBrands: true` + `cost_usd: 0`)
    // Case A: First brand deleted, surviving alias carries `costMicroHeader: "50000"` -> MUST recover 50000 (not 0)!
    // Case B: First brand deleted, surviving alias lacks `costMicroHeader` -> MUST preserve unknown (`null`, not 0)!
    sqlite
      .prepare(
        `INSERT INTO runs (id, project_id, status, layer_scope, inputs_snapshot_json, quoted_cost_usd, actual_cost_usd, cost_status, progress_json, started_at, updated_at, dispatched_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "run-dedup-alias",
        "proj-fr-bank",
        "completed",
        "layer2_treg",
        '{"endpoint":"meta_ads"}',
        0.05,
        0.05,
        "confirmed",
        '{"done":2,"total":2}',
        "2026-06-15T11:40:00.000Z",
        "2026-06-15T11:41:00.000Z",
        "2026-06-15T11:40:05.000Z",
        "2026-06-15T11:41:00.000Z",
      );
    sqlite
      .prepare(
        `INSERT INTO paid_operations (operation_key, endpoint, meta_page_id, country, run_id, approval_token_id, idempotency_key, status, started_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "op-dedup-with-header",
        "meta_ads",
        "77777",
        "FR",
        "run-dedup-alias",
        null,
        "idem-dedup-with-header",
        "completed",
        "2026-06-15T11:40:00.000Z",
        "2026-06-15T11:41:00.000Z",
        "2026-06-15T11:50:00.000Z",
      );
    sqlite
      .prepare(
        `INSERT INTO observations (id, run_id, brand_id, capability, provider, endpoint, schema_version, status, latency_ms, cached, cost_usd, evidence_json, typed_value_json, warnings_json, links_json, error_json, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "obs-dedup-with-header",
        "run-dedup-alias",
        "brand-bourso",
        "paid_ads",
        "treg",
        "meta_ads",
        "1.0",
        "ok",
        118,
        0,
        0,
        JSON.stringify({
          endpoint: "meta_ads",
          metaPageId: "77777",
          country: "FR",
          idempotencyKey: "idem-dedup-with-header",
          costSource: "provider_header",
          costStatus: "confirmed",
          costMicroHeader: "50000",
          deduplicatedAcrossBrands: true,
        }),
        '{"activeAds":42,"metaPageId":"77777","country":"FR"}',
        "[]",
        "[]",
        null,
        "2026-06-15T11:40:30.000Z",
      );
    sqlite
      .prepare(
        `INSERT INTO runs (id, project_id, status, layer_scope, inputs_snapshot_json, quoted_cost_usd, actual_cost_usd, cost_status, progress_json, started_at, updated_at, dispatched_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "run-dedup-alias-2",
        "proj-fr-bank",
        "completed",
        "layer2_treg",
        '{"endpoint":"meta_ads"}',
        0.05,
        0.05,
        "confirmed",
        '{"done":1,"total":1}',
        "2026-06-15T11:42:00.000Z",
        "2026-06-15T11:43:00.000Z",
        "2026-06-15T11:42:05.000Z",
        "2026-06-15T11:43:00.000Z",
      );
    sqlite
      .prepare(
        `INSERT INTO paid_operations (operation_key, endpoint, meta_page_id, country, run_id, approval_token_id, idempotency_key, status, started_at, updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "op-dedup-no-header",
        "meta_ads",
        "88888",
        "FR",
        "run-dedup-alias-2",
        null,
        "idem-dedup-no-header",
        "completed",
        "2026-06-15T11:42:00.000Z",
        "2026-06-15T11:43:00.000Z",
        "2026-06-15T11:50:00.000Z",
      );
    sqlite
      .prepare(
        `INSERT INTO observations (id, run_id, brand_id, capability, provider, endpoint, schema_version, status, latency_ms, cached, cost_usd, evidence_json, typed_value_json, warnings_json, links_json, error_json, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "obs-dedup-no-header",
        "run-dedup-alias-2",
        "brand-bourso",
        "paid_ads",
        "treg",
        "meta_ads",
        "1.0",
        "ok",
        134,
        0,
        0,
        JSON.stringify({
          endpoint: "meta_ads",
          metaPageId: "88888",
          country: "FR",
          idempotencyKey: "idem-dedup-no-header",
          costSource: "provider_header",
          costStatus: "confirmed",
          deduplicatedAcrossBrands: true,
        }),
        '{"activeAds":19,"metaPageId":"88888","country":"FR"}',
        "[]",
        "[]",
        null,
        "2026-06-15T11:40:45.000Z",
      );
    const { mediaBytes, mediaSha256, expectedSnapshotOrder } =
      upgradeAndSeedV9Rows(sqlite, dataDir);
    sqlite.close();

    const cutoverAt = new Date("2026-06-15T15:00:00.000Z");
    const storage = createLocalStorageProvider({ rootDir: storageDir });
    const result = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-v9",
      cutoverAt,
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });

    expect(result.lineage.lineage).toBe("m0_v9_plus");
    expect(result.verification?.ok).toBe(true);
    expect(result.verification?.manifestParity.overallMatch).toBe(true);

    for (const table of MIGRATED_DOMAIN_TABLES) {
      expect(result.committedCounts?.[table]).toBeGreaterThanOrEqual(1);
    }

    // Multi-alias & failed/skipped cached_media_assets
    const migratedMedia = await db
      .select()
      .from(cachedMediaAssets)
      .where(eq(cachedMediaAssets.workspaceId, "ws-v9"))
      .orderBy(asc(cachedMediaAssets.id));
    expect(migratedMedia).toHaveLength(4);
    const alias1 = requireFound(
      migratedMedia.find((m) => m.id === "media-alias-1"),
      "media-alias-1",
    );
    const alias2 = requireFound(
      migratedMedia.find((m) => m.id === "media-alias-2"),
      "media-alias-2",
    );
    expect(alias1.localRelPath).toBe(alias2.localRelPath);
    expect(alias1.localRelPath).toMatch(
      new RegExp(
        `^media/ws-v9/${mediaSha256.slice(0, 2)}/${mediaSha256}-[0-9a-f-]+\\.webp$`,
      ),
    );
    expect((await storage.head(alias1.localRelPath))?.sizeBytes).toBe(
      mediaBytes.byteLength,
    );

    // B4 fee_schedules: benchmark with project-owned brand_id & tri-state free_eur_atm_unlimited
    const schedules = await db
      .select()
      .from(feeSchedules)
      .where(eq(feeSchedules.projectId, "proj-fr-bank"));
    expect(
      schedules.find((s) => s.id === "sched-bench-with-brand"),
    ).toMatchObject({
      isMarketBenchmark: true,
      brandId: "brand-bourso",
      freeEurAtmUnlimited: true,
    });
    expect(
      schedules.find((s) => s.id === "sched-brand-false")?.freeEurAtmUnlimited,
    ).toBe(false);
    expect(
      schedules.find((s) => s.id === "sched-bench-null")?.freeEurAtmUnlimited,
    ).toBeNull();

    // Equal-timestamp fee_schedule_snapshots preserve exact legacy rowid ASC -> seq ASC order
    const snaps = await db
      .select()
      .from(feeScheduleSnapshots)
      .where(eq(feeScheduleSnapshots.feeScheduleId, "sched-bench-with-brand"))
      .orderBy(asc(feeScheduleSnapshots.seq));
    expect(snaps.map((s) => s.id)).toEqual(expectedSnapshotOrder);

    // Approval tokens: v1, verbatim text, unconsumed expired
    const tokens = await db
      .select()
      .from(approvalTokens)
      .where(eq(approvalTokens.workspaceId, "ws-v9"));
    const unconsumed = requireFound(
      tokens.find((t) => t.tokenId === "tok-unconsumed"),
      "tok-unconsumed",
    );
    expect(unconsumed.inputsHashVersion).toBe(1);
    expect(unconsumed.uncachedTargetsJson).toBe('["op-z","op-a"]');
    expect(unconsumed.expiresAt.getTime()).toBeLessThanOrEqual(
      cutoverAt.getTime(),
    );

    // P0.3 / P0.8: Accurate historical billing on synthesized paid_operation_attempts
    const attempts = await db
      .select()
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.workspaceId, "ws-v9"));
    const ops = await db
      .select()
      .from(paidOperations)
      .where(eq(paidOperations.workspaceId, "ws-v9"));
    expect(ops).toHaveLength(6);
    expect(attempts).toHaveLength(6);

    const linkedAttempt = requireFound(
      attempts.find((a) => a.operationKey === "op-linked"),
      "attempt-op-linked",
    );
    // Backed by confirmed legacy `provider_header` observation -> actualCostMicro = 50000
    expect(linkedAttempt.unitPriceMicro).toBe(50000);
    expect(linkedAttempt.resolutionAuditJson).toMatchObject({
      migratedFromSqlite: true,
      synthesizedAttempt: true,
      actualCostMicro: 50000,
      billingEvidenceSource: "observation_provider_header",
    });

    const deletedRunAttempt = requireFound(
      attempts.find((a) => a.operationKey === "op-deleted-run"),
      "attempt-op-deleted-run",
    );
    // Completed op had a 75000 quote on tok-quoted-only, but NO confirmed provider_header ->
    // MUST NOT fabricate 75000; actualCostMicro MUST be NULL!
    expect(deletedRunAttempt.unitPriceMicro).toBe(0);
    expect(deletedRunAttempt.resolutionAuditJson).toMatchObject({
      migratedFromSqlite: true,
      synthesizedAttempt: true,
      actualCostMicro: null,
      billingEvidenceSource: "unknown",
      quotedUnitPriceMicro: 75000,
    });

    // Surviving op on a confirmed multi-op run ($0.10) where sibling op was overwritten ->
    // MUST NOT assign the whole run total ($0.10 / 100000) to the single surviving op!
    const multiRunAttempt = requireFound(
      attempts.find((a) => a.operationKey === "op-surviving-multi-run"),
      "attempt-op-surviving-multi-run",
    );
    expect(multiRunAttempt.unitPriceMicro).toBe(0);
    expect(multiRunAttempt.resolutionAuditJson).toMatchObject({
      migratedFromSqlite: true,
      synthesizedAttempt: true,
      actualCostMicro: null,
      billingEvidenceSource: "unknown",
    });

    // Final P0: Surviving deduplicated alias WITH costMicroHeader: "50000" + cost_usd: 0 -> recovers 50000 (not 0)!
    const dedupWithHeaderAttempt = requireFound(
      attempts.find((a) => a.operationKey === "op-dedup-with-header"),
      "attempt-op-dedup-with-header",
    );
    expect(dedupWithHeaderAttempt.unitPriceMicro).toBe(50000);
    expect(dedupWithHeaderAttempt.resolutionAuditJson).toMatchObject({
      migratedFromSqlite: true,
      synthesizedAttempt: true,
      actualCostMicro: 50000,
      billingEvidenceSource: "observation_provider_header",
    });

    // Final P0: Surviving deduplicated alias WITHOUT costMicroHeader + cost_usd: 0 -> preserves unknown (null, NOT 0)!
    const dedupNoHeaderAttempt = requireFound(
      attempts.find((a) => a.operationKey === "op-dedup-no-header"),
      "attempt-op-dedup-no-header",
    );
    expect(dedupNoHeaderAttempt.unitPriceMicro).toBe(0);
    expect(dedupNoHeaderAttempt.resolutionAuditJson).toMatchObject({
      migratedFromSqlite: true,
      synthesizedAttempt: true,
      actualCostMicro: null,
      billingEvidenceSource: "unknown",
    });

    // Cross-check derived composite FK tables
    expect(
      (
        await db.select().from(observations).where(eq(observations.id, "obs-1"))
      )[0]?.projectId,
    ).toBe("proj-fr-bank");
    expect(
      (await db.select().from(offers).where(eq(offers.id, "offer-ultim")))[0]
        ?.projectId,
    ).toBe("proj-fr-bank");
    expect(
      (
        await db
          .select()
          .from(offerCampaigns)
          .where(eq(offerCampaigns.offerId, "offer-ultim"))
      )[0]?.brandId,
    ).toBe("brand-bourso");
    expect(
      (
        await db
          .select()
          .from(clientPoolEstimates)
          .where(eq(clientPoolEstimates.id, "pool-1"))
      )[0]?.humanLocked,
    ).toBe(true);

    // Independent read-back verifier passes 100% with streamed SHA-256 + manifest parity
    const standaloneReport = await verifyMigratedWorkspace({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-v9",
      cutoverAt,
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });
    expect(standaloneReport.ok).toBe(true);
    expect(standaloneReport.manifestParity.overallMatch).toBe(true);
    expect(standaloneReport.blobs.sha256MismatchKeys).toEqual([]);
    expect(standaloneReport.tempSnapshotCleanedUp).toBe(true);
  });

  it("4. Fail-Closed Conflict, Missing Blob, Symlink-Escape, Traversal & Stage 2 Rollback Compensation", async () => {
    const caseDir = path.join(tmpRoot, "case-4-fail-closed");
    const dataDir = path.join(caseDir, "data");
    const storageDir = path.join(caseDir, "storage");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "benchmark.db");

    const sqlite = new Database(dbPath);
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(sqlite, dataDir);
    upgradeAndSeedV9Rows(sqlite, dataDir);
    sqlite.close();

    // 4a. Non-empty target workspace rejected fail-closed
    await db.insert(workspaces).values({
      id: "ws-occupied",
      slug: "ws-occupied",
      name: "Occupied",
    });
    await db.insert(folders).values({
      id: "existing-folder",
      workspaceId: "ws-occupied",
      name: "Existing Folder",
      position: 0,
    });

    const storage4a = createLocalStorageProvider({
      rootDir: path.join(storageDir, "s4a"),
    });
    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage: storage4a,
        workspaceId: "ws-occupied",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ERROR" });
    expect(fs.existsSync(path.join(storageDir, "s4a", "captures"))).toBe(false);

    // 4b. Injected failure before Stage 2 commit rolls back Postgres AND deletes all staged blobs
    const storage4b = createLocalStorageProvider({
      rootDir: path.join(storageDir, "s4b"),
    });
    let stagedKeysObservedInTx: string[] = [];

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage: storage4b,
        workspaceId: "ws-rollback",
        hooks: {
          beforeStage2Commit: async ({ uploadedKeys }) => {
            stagedKeysObservedInTx = [...uploadedKeys];
            throw new Error("Simulated Postgres commit failure");
          },
        },
      }),
    ).rejects.toBeInstanceOf(MigrationError);

    expect(stagedKeysObservedInTx).toHaveLength(2);
    for (const key of stagedKeysObservedInTx) {
      expect(await storage4b.head(key)).toBeNull();
    }
    expect(
      await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, "ws-rollback")),
    ).toHaveLength(0);

    // 4c. Missing source blob rejected in Stage 1 BEFORE opening DB tx
    const missingDataDir = path.join(caseDir, "data-missing-blob");
    fs.cpSync(dataDir, missingDataDir, { recursive: true });
    fs.rmSync(
      path.join(missingDataDir, "uploads/proj-fr-bank/brand-bourso/cap-1.png"),
    );
    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: path.join(missingDataDir, "benchmark.db"),
        sourceDataDir: missingDataDir,
        db,
        storage: storage4b,
        workspaceId: "ws-missing-blob",
      }),
    ).rejects.toMatchObject({ code: "BLOB_MISSING_ERROR" });
    expect(
      await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, "ws-missing-blob")),
    ).toHaveLength(0);

    // 4d. Symlink-escape rejected in Stage 1 BEFORE opening DB tx
    const symlinkDataDir = path.join(caseDir, "data-symlink-escape");
    fs.cpSync(dataDir, symlinkDataDir, { recursive: true });
    const outsideSecretPath = path.join(caseDir, "outside-secret.txt");
    fs.writeFileSync(outsideSecretPath, "TOP_SECRET_OUTSIDE_DATA_DIR");
    const targetCapturePath = path.join(
      symlinkDataDir,
      "uploads/proj-fr-bank/brand-bourso/cap-1.png",
    );
    fs.rmSync(targetCapturePath);
    fs.symlinkSync(outsideSecretPath, targetCapturePath);

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: path.join(symlinkDataDir, "benchmark.db"),
        sourceDataDir: symlinkDataDir,
        db,
        storage: storage4b,
        workspaceId: "ws-symlink",
      }),
    ).rejects.toMatchObject({ code: "BLOB_SECURITY_ERROR" });

    // 4e. Path traversal (`../`) rejected in Stage 1 BEFORE opening DB tx
    const traversalDataDir = path.join(caseDir, "data-traversal");
    fs.cpSync(dataDir, traversalDataDir, { recursive: true });
    const travDb = new Database(path.join(traversalDataDir, "benchmark.db"));
    travDb
      .prepare(
        "UPDATE cached_media_assets SET local_rel_path = '../outside-secret.txt' WHERE id = 'media-alias-1'",
      )
      .run();
    travDb.close();

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: path.join(traversalDataDir, "benchmark.db"),
        sourceDataDir: traversalDataDir,
        db,
        storage: storage4b,
        workspaceId: "ws-traversal",
      }),
    ).rejects.toMatchObject({ code: "BLOB_SECURITY_ERROR" });
  });

  it("5. Dry-Run Rehearsal, Global ID/Slug Preflight (P1.2), Early Vault Preflight (P1.3), CLI Redaction (P1.4) & Executable Runbook Flags (P1.6)", async () => {
    const caseDir = path.join(tmpRoot, "case-5-dry-run");
    const dataDir = path.join(caseDir, "data");
    const storageDir = path.join(caseDir, "storage");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "benchmark.db");

    const sqlite = new Database(dbPath);
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(sqlite, dataDir);
    upgradeAndSeedV9Rows(sqlite, dataDir);
    sqlite.close();

    const storage = createLocalStorageProvider({ rootDir: storageDir });

    // 5a. Early vault preflight fails closed during --dry-run on wrong KEK (P1.3)
    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage,
        workspaceId: "ws-dry-bad-kek",
        dryRun: true,
        vaultOptions: { masterKey: WRONG_KEK_BUF },
      }),
    ).rejects.toMatchObject({ code: "VERIFICATION_FAILED" });
    expect(fs.existsSync(storageDir)).toBe(false);

    // 5b. Clean dry-run produces full deterministic manifest & 0 DB/blob writes
    const dryResult = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-dry-run",
      dryRun: true,
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });
    expect(dryResult.dryRun).toBe(true);
    expect(dryResult.committedCounts).toBeNull();
    expect(dryResult.sourceManifest.overallDigest).toHaveLength(64);
    expect(dryResult.blobManifest.uniqueBlobCount).toBe(2);
    expect(dryResult.tempSnapshotCleanedUp).toBe(true);
    expect(fs.existsSync(storageDir)).toBe(false);

    // 5c. P1.2: Global PK collision across another workspace caught inside --dry-run!
    await db.insert(workspaces).values({
      id: "ws-other",
      slug: "ws-other",
      name: "Other",
    });
    await db.insert(projects).values({
      id: "proj-fr-bank",
      workspaceId: "ws-other",
      name: "Colliding Project ID",
    });
    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage,
        workspaceId: "ws-fresh-target",
        dryRun: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ERROR" });

    // 5d. P1.4: CLI secret redaction on parseArgs error (DB URL password NEVER echoed!)
    const errOut: string[] = [];
    const secretUrl =
      "postgres://perca_admin:SuperSecretPass99!@db.example.internal:5432/perca_prod";
    const badCli = await runMigrationCli(["--source-db", dbPath, secretUrl], {
      env: { PERCA_VAULT_KEY: TEST_KEK_HEX },
      stdout: () => {},
      stderr: (t) => errOut.push(t),
    });
    expect(badCli.exitCode).toBe(2);
    const joinedErr = errOut.join("\n");
    expect(joinedErr).not.toContain("SuperSecretPass99!");
    expect(joinedErr).toContain("[REDACTED]");

    // 5e. CLI --runbook & --reencrypt-vault-only (P1.6)
    const runbookLines: string[] = [];
    const runbookCli = await runMigrationCli(["--runbook"], {
      stdout: (t) => runbookLines.push(t),
      stderr: () => {},
    });
    expect(runbookCli.exitCode).toBe(0);
    expect(runbookLines.join("\n")).toContain("--reencrypt-vault-only");
    expect(runbookLines.join("\n")).toContain("--keep-snapshot-at");
    expect(formatRunbookMarkdown()).toContain(
      POINT_OF_NO_RETURN_RUNBOOK.planReference,
    );

    // Reset tables, migrate via live run, then exercise CLI --reencrypt-vault-only
    await harness.resetTables();
    await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-cli-rotate",
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });

    const cliUrl = new URL(harness.connectionString);
    cliUrl.searchParams.set(
      "options",
      `-c search_path=${harness.suiteSchema},extensions,public`,
    );

    // P0.2: Reject `--dry-run --reencrypt-vault-only` BEFORE touching DB or rotating vault!
    const badComboErr: string[] = [];
    const badComboCli = await runMigrationCli(
      [
        "--dry-run",
        "--reencrypt-vault-only",
        "--workspace-id",
        "ws-cli-rotate",
      ],
      {
        env: {
          DATABASE_URL: cliUrl.toString(),
          PERCA_VAULT_KEY: TEST_KEK_HEX,
        },
        stdout: () => {},
        stderr: (t) => badComboErr.push(t),
      },
    );
    expect(badComboCli.exitCode).toBe(2);
    expect(badComboErr.join("\n")).toContain("Incompatible flags");
    const [unrotatedCheck] = await db
      .select()
      .from(connectorSecrets)
      .where(eq(connectorSecrets.workspaceId, "ws-cli-rotate"));
    expect(unrotatedCheck?.keyVersion).toBe(VAULT_KEY_VERSION_LEGACY);

    // Also reject `--reencrypt-vault-only --resume-verified`
    const badCombo2 = await runMigrationCli(
      ["--reencrypt-vault-only", "--resume-verified"],
      {
        env: { DATABASE_URL: cliUrl.toString(), PERCA_VAULT_KEY: TEST_KEK_HEX },
        stdout: () => {},
        stderr: () => {},
      },
    );
    expect(badCombo2.exitCode).toBe(2);

    const rotateOut: string[] = [];
    const rotateErr: string[] = [];
    const rotateCli = await runMigrationCli(
      ["--reencrypt-vault-only", "--workspace-id", "ws-cli-rotate", "--json"],
      {
        env: {
          DATABASE_URL: cliUrl.toString(),
          PERCA_VAULT_KEY: TEST_KEK_HEX,
        },
        stdout: (t) => rotateOut.push(t),
        stderr: (t) => rotateErr.push(t),
      },
    );
    expect(rotateErr).toEqual([]);
    expect(rotateCli.exitCode).toBe(0);
    const rotateJson = JSON.parse(rotateOut.join("\n")) as {
      ok: boolean;
      rotatedCount: number;
    };
    expect(rotateJson.ok).toBe(true);
    expect(rotateJson.rotatedCount).toBe(1);
    const [rotatedSecret] = await db
      .select()
      .from(connectorSecrets)
      .where(eq(connectorSecrets.workspaceId, "ws-cli-rotate"));
    expect(rotatedSecret?.keyVersion).toBe(VAULT_KEY_VERSION_V1);
  });

  it("6. P0.1 Lost-ACK Blob Preservation & P0.2 Concurrent Two-Migration Race", async () => {
    const caseDir = path.join(tmpRoot, "case-6-lost-ack-and-race");
    const dataDir = path.join(caseDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "benchmark.db");

    const sqlite = new Database(dbPath);
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(sqlite, dataDir);
    upgradeAndSeedV9Rows(sqlite, dataDir);
    sqlite.close();

    // 6a. P0.1: Lost-ACK after real Stage 2 COMMIT preserves ALL blobs via durable publication marker!
    const lostAckStorage = createLocalStorageProvider({
      rootDir: path.join(caseDir, "storage-lost-ack"),
    });
    const lostAckResult = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage: lostAckStorage,
      workspaceId: "ws-lost-ack",
      vaultOptions: { masterKey: TEST_KEK_BUF },
      hooks: {
        afterStage2CommitSimulateLostAck: async () => {
          throw new Error("ECONNRESET: simulated lost commit ACK");
        },
      },
    });

    expect(lostAckResult.lostAckRecovered).toBe(true);
    expect(lostAckResult.verification?.ok).toBe(true);
    expect(lostAckResult.verification?.blobs.missingKeys).toEqual([]);
    expect(lostAckResult.verification?.blobs.sha256MismatchKeys).toEqual([]);
    for (const entry of lostAckResult.blobManifest.entries) {
      expect(await lostAckStorage.head(entry.storageKey)).not.toBeNull();
    }

    // 6b. P0.2: Concurrent two-migration race -> losing compensation NEVER deletes winning captures or media!
    await harness.resetTables();
    const sharedStorage = createLocalStorageProvider({
      rootDir: path.join(caseDir, "storage-race"),
    });

    let arrivedCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const waitBothStaged = async () => {
      arrivedCount += 1;
      if (arrivedCount === 2) {
        releaseBarrier();
      }
      await barrier;
    };

    const [outcomeA, outcomeB] = await Promise.allSettled([
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage: sharedStorage,
        workspaceId: "ws-race",
        vaultOptions: { masterKey: TEST_KEK_BUF },
        hooks: { afterStage1BeforeStage2: waitBothStaged },
      }),
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage: sharedStorage,
        workspaceId: "ws-race",
        vaultOptions: { masterKey: TEST_KEK_BUF },
        hooks: { afterStage1BeforeStage2: waitBothStaged },
      }),
    ]);

    const fulfilled = [outcomeA, outcomeB].filter(
      (
        o,
      ): o is PromiseFulfilledResult<
        Awaited<ReturnType<typeof migrateSqliteToPostgres>>
      > => o.status === "fulfilled",
    );
    const rejected = [outcomeA, outcomeB].filter(
      (o): o is PromiseRejectedResult => o.status === "rejected",
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toMatchObject({ code: "CONFLICT_ERROR" });

    // Winning migration's captures AND media blobs survived losing migration's compensation untouched!
    const winnerVerify = await verifyMigratedWorkspace({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage: sharedStorage,
      workspaceId: "ws-race",
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });
    expect(winnerVerify.ok).toBe(true);
    expect(winnerVerify.blobs.checkedCount).toBe(2);
    expect(winnerVerify.blobs.missingKeys).toEqual([]);
    expect(winnerVerify.blobs.sha256MismatchKeys).toEqual([]);

    // 6c. P0.1: Two-connection brand-new workspace advisory-lock serialization!
    // Hold Stage 2 open (uncommitted INSERT INTO workspaces + migration_pub:<id>) while a
    // second connection runs probeStage2PublicationMarker, confirm via pg_blocking_pids()
    // that probe blocks on Stage 2's transaction-scoped advisory lock, then commit Stage 2
    // and assert probe sees "committed" (preserving all blobs!).
    await harness.resetTables();
    const advisoryStorage = createLocalStorageProvider({
      rootDir: path.join(caseDir, "storage-advisory"),
    });
    let stage2RunId = "";
    let notifyStage2Paused!: () => void;
    const stage2Paused = new Promise<void>((resolve) => {
      notifyStage2Paused = resolve;
    });
    let releaseStage2Commit!: () => void;
    const allowStage2Commit = new Promise<void>((resolve) => {
      releaseStage2Commit = resolve;
    });

    const stage2Promise = migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage: advisoryStorage,
      workspaceId: "ws-brand-new-advisory",
      vaultOptions: { masterKey: TEST_KEK_BUF },
      hooks: {
        beforeStage2Commit: async ({ migrationRunId }) => {
          stage2RunId = migrationRunId;
          notifyStage2Paused();
          await allowStage2Commit;
        },
      },
    });

    await stage2Paused;
    expect(stage2RunId.length).toBeGreaterThan(0);

    // Start recovery probe on brand-new (uncommitted!) workspace
    const probePromise = probeStage2PublicationMarker(
      db,
      "ws-brand-new-advisory",
      stage2RunId,
    );

    // Verify via pg_stat_activity + pg_blocking_pids() that probe is blocked on Stage 2's advisory lock
    let observedBlocking = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const res = await harness.pool.query<{
        pid: number;
        blockers: number[];
      }>(
        `SELECT pid, pg_blocking_pids(pid) AS blockers
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> pg_backend_pid()
           AND cardinality(pg_blocking_pids(pid)) > 0`,
      );
      if (res.rows.length > 0) {
        observedBlocking = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(observedBlocking).toBe(true);

    // Release Stage 2 to commit -> probe wakes up and MUST observe "committed"!
    releaseStage2Commit();
    const [stage2Res, probeState] = await Promise.all([
      stage2Promise,
      probePromise,
    ]);
    expect(stage2Res.verification?.ok).toBe(true);
    expect(probeState).toBe("committed");
    for (const entry of stage2Res.blobManifest.entries) {
      expect(await advisoryStorage.head(entry.storageKey)).not.toBeNull();
    }
  });

  it("7. P0.3 Same-Size Blob Corruption ('ab' -> 'xy') Rejected in Both Stage 1 & Independent Verification", async () => {
    const caseDir = path.join(tmpRoot, "case-7-corruption");
    const dataDir = path.join(caseDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "benchmark.db");

    const sqlite = new Database(dbPath);
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(sqlite, dataDir);
    sqlite.close();

    // 7a. Corrupting StorageProvider that silently swaps 2 bytes ('ab' -> 'xy') keeping identical byte length!
    const baseStorage = createLocalStorageProvider({
      rootDir: path.join(caseDir, "storage-corrupt-stage1"),
    });
    const corruptingStorage: StorageProvider = {
      async put(input) {
        const mutated = Buffer.from(input.body);
        if (mutated.byteLength >= 2) {
          mutated[0] = mutated[0] === 0x78 ? 0x79 : 0x78;
          mutated[1] = mutated[1] === 0x79 ? 0x78 : 0x79;
        }
        return baseStorage.put({ ...input, body: mutated });
      },
      get: (k, r, o) => baseStorage.get(k, r, o),
      head: (k, o) => baseStorage.head(k, o),
      delete: (k) => baseStorage.delete(k),
    };

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage: corruptingStorage,
        workspaceId: "ws-corrupt-stage1",
      }),
    ).rejects.toMatchObject({ code: "BLOB_VERIFICATION_ERROR" });

    // Zero Postgres writes because Stage 1 rejected same-size corruption before Stage 2!
    expect(
      await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, "ws-corrupt-stage1")),
    ).toHaveLength(0);

    // 7b. Post-migration same-size corruption on disk caught by verifyMigratedWorkspace!
    const cleanStorageDir = path.join(caseDir, "storage-post-corrupt");
    const cleanStorage = createLocalStorageProvider({
      rootDir: cleanStorageDir,
    });
    const migrated = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage: cleanStorage,
      workspaceId: "ws-post-corrupt",
    });
    expect(migrated.verification?.ok).toBe(true);

    // Flip 2 bytes in-place inside the stored capture file (exact same byte size!)
    const capKey = requireFound(
      migrated.blobManifest.entries[0]?.storageKey,
      "capture storageKey",
    );
    const storedFilePath = path.join(cleanStorageDir, capKey);
    const origBytes = fs.readFileSync(storedFilePath);
    const flippedBytes = Buffer.from(origBytes);
    flippedBytes[0] = flippedBytes[0] === 0x58 ? 0x59 : 0x58;
    flippedBytes[1] = flippedBytes[1] === 0x59 ? 0x58 : 0x59;
    fs.writeFileSync(storedFilePath, flippedBytes);

    const postVerify = await verifyMigratedWorkspace({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage: cleanStorage,
      workspaceId: "ws-post-corrupt",
    });
    expect(postVerify.ok).toBe(false);
    expect(postVerify.blobs.sizeMismatchKeys).toEqual([]);
    expect(postVerify.blobs.sha256MismatchKeys).toHaveLength(1);
    expect(postVerify.blobs.sha256MismatchKeys[0]?.key).toBe(capKey);
  });

  it("8. P0.4 Deterministic Source Manifest & Idempotent --resume-verified (Pass on Identical + Fail-Closed on Row or Blob Drift)", async () => {
    const caseDir = path.join(tmpRoot, "case-8-resume");
    const dataDir = path.join(caseDir, "data");
    const storageDir = path.join(caseDir, "storage");
    fs.mkdirSync(dataDir, { recursive: true });
    const dbPath = path.join(dataDir, "benchmark.db");

    const sqlite = new Database(dbPath);
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(sqlite, dataDir);
    upgradeAndSeedV9Rows(sqlite, dataDir);
    sqlite.close();

    const storage = createLocalStorageProvider({ rootDir: storageDir });
    const cliUrl = new URL(harness.connectionString);
    cliUrl.searchParams.set(
      "options",
      `-c search_path=${harness.suiteSchema},extensions,public`,
    );

    // Final P1: `--dry-run --resume-verified` on an EMPTY target performs 0 writes and returns resumedVerified: false!
    const emptyDryResumeOut: string[] = [];
    const emptyDryResumeErr: string[] = [];
    const emptyDryResumeCli = await runMigrationCli(
      [
        "--source-db",
        dbPath,
        "--source-data-dir",
        dataDir,
        "--storage-dir",
        storageDir,
        "--workspace-id",
        "ws-resume",
        "--dry-run",
        "--resume-verified",
        "--verify-vault",
        "--json",
      ],
      {
        env: {
          DATABASE_URL: cliUrl.toString(),
          PERCA_VAULT_KEY: TEST_KEK_HEX,
        },
        stdout: (t) => emptyDryResumeOut.push(t),
        stderr: (t) => emptyDryResumeErr.push(t),
      },
    );
    expect(emptyDryResumeErr).toEqual([]);
    expect(emptyDryResumeCli.exitCode).toBe(0);
    expect(emptyDryResumeCli.result?.dryRun).toBe(true);
    expect(emptyDryResumeCli.result?.resumedVerified).toBe(false);
    expect(emptyDryResumeCli.result?.committedCounts).toBeNull();
    expect(
      await db.select().from(workspaces).where(eq(workspaces.id, "ws-resume")),
    ).toHaveLength(0);
    expect(fs.existsSync(storageDir)).toBe(false);

    const first = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-resume",
      cutoverAt: new Date("2026-06-15T15:00:00.000Z"),
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });
    expect(first.resumedVerified).toBe(false);

    // Final P1: `--dry-run --resume-verified` on a PUBLISHED target returns resumedVerified: true + verification.ok: true with 0 writes!
    const populatedDryResumeOut: string[] = [];
    const populatedDryResumeErr: string[] = [];
    const populatedDryResumeCli = await runMigrationCli(
      [
        "--source-db",
        dbPath,
        "--source-data-dir",
        dataDir,
        "--storage-dir",
        storageDir,
        "--workspace-id",
        "ws-resume",
        "--dry-run",
        "--resume-verified",
        "--verify-vault",
        "--json",
      ],
      {
        env: {
          DATABASE_URL: cliUrl.toString(),
          PERCA_VAULT_KEY: TEST_KEK_HEX,
        },
        stdout: (t) => populatedDryResumeOut.push(t),
        stderr: (t) => populatedDryResumeErr.push(t),
      },
    );
    expect(populatedDryResumeErr).toEqual([]);
    expect(populatedDryResumeCli.exitCode).toBe(0);
    expect(populatedDryResumeCli.result?.dryRun).toBe(true);
    expect(populatedDryResumeCli.result?.resumedVerified).toBe(true);
    expect(populatedDryResumeCli.result?.verification?.ok).toBe(true);
    expect(
      populatedDryResumeCli.result?.verification?.tempSnapshotCleanedUp,
    ).toBe(true);
    expect(
      populatedDryResumeCli.result?.blobManifest.entries
        .map((e) => e.storageKey)
        .sort(),
    ).toEqual(first.blobManifest.entries.map((e) => e.storageKey).sort());

    // Re-running with resumeVerified: true at a LATER wall-clock time succeeds idempotently with 0 writes
    // AND reports the ACTUAL previously published storage keys from Postgres (P1.2)!
    const resumed = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-resume",
      cutoverAt: new Date("2026-06-16T09:00:00.000Z"),
      resumeVerified: true,
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });
    expect(resumed.resumedVerified).toBe(true);
    expect(resumed.sourceManifest.overallDigest).toBe(
      first.sourceManifest.overallDigest,
    );
    expect(resumed.verification?.ok).toBe(true);
    expect(resumed.verification?.manifestParity.overallMatch).toBe(true);
    expect(
      resumed.blobManifest.entries.map((e) => e.storageKey).sort(),
    ).toEqual(first.blobManifest.entries.map((e) => e.storageKey).sort());

    // P0.4: Corrupting unrotated v0 connector_secrets.ciphertext_b64 in Postgres MUST fail --resume-verified (even without KEK)!
    const [origSecret] = await db
      .select()
      .from(connectorSecrets)
      .where(eq(connectorSecrets.workspaceId, "ws-resume"));
    const savedCiphertext = requireFound(
      origSecret?.ciphertextB64,
      "orig ciphertextB64",
    );
    await db
      .update(connectorSecrets)
      .set({ ciphertextB64: "CORRUPTED_CIPHERTEXT_B64==" })
      .where(eq(connectorSecrets.workspaceId, "ws-resume"));

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage,
        workspaceId: "ws-resume",
        resumeVerified: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ERROR" });

    // Restore v0 ciphertext, rotate to v1 -> --resume-verified WITHOUT KEK fails closed, WITH KEK passes authenticated equivalence!
    await db
      .update(connectorSecrets)
      .set({ ciphertextB64: savedCiphertext })
      .where(eq(connectorSecrets.workspaceId, "ws-resume"));
    await rotateConnectorSecretToV1(db, "ws-resume", TREG_SECRET_KEY, {
      masterKey: TEST_KEK_BUF,
    });

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage,
        workspaceId: "ws-resume",
        resumeVerified: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ERROR" });

    const resumedRotated = await migrateSqliteToPostgres({
      sourceDbPath: dbPath,
      sourceDataDir: dataDir,
      db,
      storage,
      workspaceId: "ws-resume",
      resumeVerified: true,
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });
    expect(resumedRotated.resumedVerified).toBe(true);
    expect(resumedRotated.verification?.ok).toBe(true);

    // Row drift -> --resume-verified fails closed!
    await db
      .update(projects)
      .set({ description: "DRIFTED DESCRIPTION" })
      .where(eq(projects.id, "proj-fr-bank"));

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage,
        workspaceId: "ws-resume",
        resumeVerified: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ERROR" });

    // Restore row, then introduce same-size blob drift -> --resume-verified fails closed!
    await db
      .update(projects)
      .set({ description: "Benchmarking French retail banks" })
      .where(eq(projects.id, "proj-fr-bank"));

    const capKey = requireFound(
      first.blobManifest.entries.find((e) => e.kind === "manual_capture")
        ?.storageKey,
      "capture key",
    );
    const capDiskPath = path.join(storageDir, capKey);
    const bytes = fs.readFileSync(capDiskPath);
    bytes[0] = bytes[0] === 0x41 ? 0x42 : 0x41;
    fs.writeFileSync(capDiskPath, bytes);

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: dbPath,
        sourceDataDir: dataDir,
        db,
        storage,
        workspaceId: "ws-resume",
        resumeVerified: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT_ERROR" });
  });

  it("9. P0.6 Lineages (v8_f1a, v8_b4), Contradictory Schema, Malformed/Wrong-Shape JSON & P0.7 Incompatible Paid Attempts", async () => {
    const caseDir = path.join(tmpRoot, "case-9-lineage-and-integrity");

    // 9a. Valid v8_f1a lineage
    const f1aDataDir = path.join(caseDir, "v8-f1a");
    fs.mkdirSync(f1aDataDir, { recursive: true });
    const f1aDbPath = path.join(f1aDataDir, "benchmark.db");
    const f1aSqlite = new Database(f1aDbPath);
    f1aSqlite.pragma("foreign_keys = ON");
    f1aSqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(f1aSqlite, f1aDataDir);
    upgradeAndSeedF1aRows(f1aSqlite, f1aDataDir);
    f1aSqlite.close();

    const f1aStorage = createLocalStorageProvider({
      rootDir: path.join(caseDir, "storage-f1a"),
    });
    const f1aResult = await migrateSqliteToPostgres({
      sourceDbPath: f1aDbPath,
      sourceDataDir: f1aDataDir,
      db,
      storage: f1aStorage,
      workspaceId: "ws-v8-f1a",
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });
    expect(f1aResult.lineage.lineage).toBe("v8_f1a");
    expect(f1aResult.verification?.ok).toBe(true);
    expect(f1aResult.committedCounts?.cached_media_assets).toBe(4);
    expect(f1aResult.committedCounts?.fee_schedules).toBe(0);

    // 9b. Valid v8_b4 lineage
    await harness.resetTables();
    const b4DataDir = path.join(caseDir, "v8-b4");
    fs.mkdirSync(b4DataDir, { recursive: true });
    const b4DbPath = path.join(b4DataDir, "benchmark.db");
    const b4Sqlite = new Database(b4DbPath);
    b4Sqlite.pragma("foreign_keys = ON");
    b4Sqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(b4Sqlite, b4DataDir);
    upgradeAndSeedB4Rows(b4Sqlite, {
      migrationVersion: 8,
      migrationName: "008_b4_tarifs_client_pool",
    });
    b4Sqlite.close();

    const b4Storage = createLocalStorageProvider({
      rootDir: path.join(caseDir, "storage-b4"),
    });
    const b4Result = await migrateSqliteToPostgres({
      sourceDbPath: b4DbPath,
      sourceDataDir: b4DataDir,
      db,
      storage: b4Storage,
      workspaceId: "ws-v8-b4",
      vaultOptions: { masterKey: TEST_KEK_BUF },
    });
    expect(b4Result.lineage.lineage).toBe("v8_b4");
    expect(b4Result.verification?.ok).toBe(true);
    expect(b4Result.committedCounts?.fee_schedules).toBe(3);
    expect(b4Result.committedCounts?.fee_schedule_snapshots).toBe(4);
    expect(b4Result.committedCounts?.workspace_media_settings).toBe(1);

    // 9c. P0.6 Contradictory schema (ledger records v9 but fee_schedule_snapshots is dropped!)
    await harness.resetTables();
    const badSchemaDir = path.join(caseDir, "contradictory-v9");
    fs.mkdirSync(badSchemaDir, { recursive: true });
    const badSchemaPath = path.join(badSchemaDir, "benchmark.db");
    const badSchemaDb = new Database(badSchemaPath);
    badSchemaDb.pragma("foreign_keys = ON");
    badSchemaDb.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(badSchemaDb, badSchemaDir);
    upgradeAndSeedV9Rows(badSchemaDb, badSchemaDir);
    badSchemaDb.exec("DROP TABLE fee_schedule_snapshots");
    badSchemaDb.close();

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: badSchemaPath,
        sourceDataDir: badSchemaDir,
        db,
        storage: b4Storage,
        workspaceId: "ws-bad-schema",
      }),
    ).rejects.toMatchObject({ code: "LINEAGE_ERROR" });

    // 9d. P0.6 Wrong-shape JSON (`aliases_json: "{}"`) & malformed JSON rejected fail-closed BEFORE Stage 1!
    const badJsonDir = path.join(caseDir, "bad-json");
    fs.mkdirSync(badJsonDir, { recursive: true });
    const badJsonPath = path.join(badJsonDir, "benchmark.db");
    const badJsonDb = new Database(badJsonPath);
    badJsonDb.pragma("foreign_keys = ON");
    badJsonDb.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(badJsonDb, badJsonDir);
    badJsonDb
      .prepare(
        "UPDATE project_brands SET aliases_json = '{}' WHERE id = 'brand-bourso'",
      )
      .run();
    badJsonDb.close();

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: badJsonPath,
        sourceDataDir: badJsonDir,
        db,
        storage: b4Storage,
        workspaceId: "ws-bad-json-shape",
      }),
    ).rejects.toMatchObject({ code: "DATA_INTEGRITY_ERROR" });

    const malformedJsonDb = new Database(badJsonPath);
    malformedJsonDb
      .prepare(
        "UPDATE project_brands SET aliases_json = '[]' WHERE id = 'brand-bourso'",
      )
      .run();
    malformedJsonDb
      .prepare(
        "UPDATE campaigns SET locked_fields_json = '{not-valid-json' WHERE id = 'camp-1'",
      )
      .run();
    malformedJsonDb.close();

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: badJsonPath,
        sourceDataDir: badJsonDir,
        db,
        storage: b4Storage,
        workspaceId: "ws-malformed-json",
      }),
    ).rejects.toMatchObject({ code: "DATA_INTEGRITY_ERROR" });

    // 9e. P0.7 Incompatible paid_operation_attempts pairing rejected fail-closed!
    const badPaidDir = path.join(caseDir, "bad-paid-attempt");
    fs.mkdirSync(badPaidDir, { recursive: true });
    const badPaidPath = path.join(badPaidDir, "benchmark.db");
    const badPaidDb = new Database(badPaidPath);
    badPaidDb.pragma("foreign_keys = ON");
    badPaidDb.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(badPaidDb, badPaidDir);
    badPaidDb.exec(`
      ALTER TABLE paid_operations ADD COLUMN last_attempt_id TEXT;
      CREATE TABLE paid_operation_attempts (
        id TEXT PRIMARY KEY NOT NULL,
        operation_key TEXT NOT NULL,
        approval_token_id TEXT NOT NULL,
        project_id TEXT,
        run_id TEXT,
        pg_boss_job_id TEXT,
        owner_generation_token TEXT NOT NULL,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        unit_price_micro INTEGER NOT NULL DEFAULT 0,
        credential_fingerprint TEXT NOT NULL,
        reserved_at TEXT NOT NULL,
        dispatched_at TEXT,
        completed_at TEXT,
        lease_expires_at TEXT NOT NULL,
        resolution_audit_json TEXT
      );
    `);
    // Pair uncertain paid_operations('op-audit-null') with a 'reserved' (dispatched_at = NULL) attempt -> MUST FAIL CLOSED!
    badPaidDb
      .prepare(
        `INSERT INTO paid_operation_attempts (id, operation_key, approval_token_id, project_id, run_id, pg_boss_job_id, owner_generation_token, status, idempotency_key, unit_price_micro, credential_fingerprint, reserved_at, dispatched_at, completed_at, lease_expires_at, resolution_audit_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "att-bad-1",
        "op-audit-null",
        "tok-unconsumed",
        null,
        null,
        null,
        "11111111-1111-4111-8111-111111111111",
        "reserved",
        "idem-audit-null",
        0,
        "fp",
        "2026-06-15T12:00:00.000Z",
        null,
        null,
        "2026-06-15T12:10:00.000Z",
        null,
      );
    badPaidDb
      .prepare(
        "UPDATE paid_operations SET last_attempt_id = 'att-bad-1' WHERE operation_key = 'op-audit-null'",
      )
      .run();
    badPaidDb.close();

    await expect(
      migrateSqliteToPostgres({
        sourceDbPath: badPaidPath,
        sourceDataDir: badPaidDir,
        db,
        storage: b4Storage,
        workspaceId: "ws-bad-paid",
      }),
    ).rejects.toMatchObject({ code: "DATA_INTEGRITY_ERROR" });
  });

  it("M6a (P0.2): stages a cleanly closed WAL-mode SQLite DB with no -wal/-shm sidecars via Online Backup into writable scratch and reuses the frozen snapshot for live import + resume-verified check", async () => {
    const caseDir = path.join(tmpRoot, "case-m6a-wal-closed");
    const legacyDataDir = path.join(caseDir, "legacy-data");
    const stagingDir = path.join(caseDir, "staging");
    const storageDir = path.join(caseDir, "storage");
    fs.mkdirSync(legacyDataDir, { recursive: true });
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.mkdirSync(storageDir, { recursive: true });

    const sourceDbPath = path.join(legacyDataDir, "benchmark.db");
    const sqlite = new Database(sourceDbPath);
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec(V7_SQLITE_DDL);
    seedCoreV7Rows(sqlite, legacyDataDir);
    sqlite.close();

    // Cleanly closed WAL database MUST have removed -wal and -shm while remaining in WAL mode
    expect(fs.existsSync(`${sourceDbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${sourceDbPath}-shm`)).toBe(false);

    const sourceShaBefore = sha256Buffer(fs.readFileSync(sourceDbPath));

    // Stage frozen Online Backup snapshot into writable scratch (exact runbook procedure)
    const frozenSnapPath = path.join(stagingDir, "benchmark.frozen.sqlite");
    const stageSrc = new Database(sourceDbPath, {
      readonly: true,
      fileMustExist: true,
    });
    try {
      expect(stageSrc.pragma("journal_mode", { simple: true })).toBe("wal");
      await stageSrc.backup(frozenSnapPath);
    } finally {
      stageSrc.close();
    }

    // Source SQLite DB is untouched
    expect(sha256Buffer(fs.readFileSync(sourceDbPath))).toBe(sourceShaBefore);

    // Simulate read-only bind mount on legacy blob directory while keeping stagingDir writable
    fs.chmodSync(legacyDataDir, 0o555);
    const storage = createLocalStorageProvider({ rootDir: storageDir });
    try {
      // 1. Live import from frozen snapshot in writable staging + read-only legacy blob dir
      const liveResult = await migrateSqliteToPostgres({
        sourceDbPath: frozenSnapPath,
        sourceDataDir: legacyDataDir,
        db,
        storage,
        workspaceId: "ws-wal-closed",
        requireWriteFreeze: true,
        confirmWriteFreeze: true,
        vaultOptions: { masterKey: TEST_KEK_BUF },
      });
      expect(liveResult.dryRun).toBe(false);
      expect(liveResult.verification?.ok).toBe(true);
      expect(liveResult.verification?.manifestParity.overallMatch).toBe(true);

      // 2. Zero-write --dry-run --resume-verified against the EXACT SAME frozen snapshot
      const verifyResult = await migrateSqliteToPostgres({
        sourceDbPath: frozenSnapPath,
        sourceDataDir: legacyDataDir,
        db,
        storage,
        workspaceId: "ws-wal-closed",
        dryRun: true,
        resumeVerified: true,
        vaultOptions: { masterKey: TEST_KEK_BUF },
      });
      expect(verifyResult.resumedVerified).toBe(true);
      expect(verifyResult.verification?.ok).toBe(true);
    } finally {
      fs.chmodSync(legacyDataDir, 0o755);
    }
  });
});
