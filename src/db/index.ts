import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import * as schema from "./schema";

export type AppDb = BetterSQLite3Database<typeof schema>;

export function resolveDataDir(): string {
  return path.resolve(process.env.DATA_DIR || "./data");
}

export function resolveDbPath(): string {
  return path.join(resolveDataDir(), "benchmark.db");
}

export const AXA_BANQUE_ENTRY_URL = "https://www.axa.fr/compte-bancaire.html";
export const DEFAULT_STALE_RUN_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY NOT NULL,
  folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT 'FR',
  preset_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_brands (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  overrides_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_project_brands_project_id ON project_brands(project_id);

CREATE TABLE IF NOT EXISTS runs (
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
CREATE INDEX IF NOT EXISTS idx_runs_project_id ON runs(project_id);

CREATE TABLE IF NOT EXISTS observations (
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
CREATE INDEX IF NOT EXISTS idx_observations_run_id ON observations(run_id);
CREATE INDEX IF NOT EXISTS idx_observations_brand_cap ON observations(brand_id, capability);

CREATE TABLE IF NOT EXISTS collector_cache (
  cache_key TEXT PRIMARY KEY NOT NULL,
  capability TEXT NOT NULL,
  provider TEXT NOT NULL,
  domain TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_collector_cache_expires ON collector_cache(expires_at);

CREATE TABLE IF NOT EXISTS connector_secrets (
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

CREATE TABLE IF NOT EXISTS approval_tokens (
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
CREATE INDEX IF NOT EXISTS idx_approval_tokens_project ON approval_tokens(project_id);

CREATE TABLE IF NOT EXISTS paid_operations (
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
CREATE INDEX IF NOT EXISTS idx_paid_operations_status ON paid_operations(status);
`;

const V05_WORKSPACE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS brand_profiles (
  brand_id TEXT PRIMARY KEY NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
  target_audience TEXT NOT NULL DEFAULT '',
  value_proposition TEXT NOT NULL DEFAULT '',
  tone_of_voice TEXT NOT NULL DEFAULT '',
  visual_guidelines TEXT NOT NULL DEFAULT '',
  editorial_notes TEXT NOT NULL DEFAULT '',
  locked_fields_json TEXT NOT NULL DEFAULT '[]',
  draft_sources_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS offers (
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
CREATE INDEX IF NOT EXISTS idx_offers_brand_id ON offers(brand_id);

CREATE TABLE IF NOT EXISTS price_chart_items (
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
CREATE INDEX IF NOT EXISTS idx_price_chart_project_id ON price_chart_items(project_id);
CREATE INDEX IF NOT EXISTS idx_price_chart_brand_id ON price_chart_items(brand_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_price_chart_unique_cell
  ON price_chart_items(project_id, brand_id, metric_key);

CREATE TABLE IF NOT EXISTS campaigns (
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
CREATE INDEX IF NOT EXISTS idx_campaigns_brand_id ON campaigns(brand_id);

CREATE TABLE IF NOT EXISTS offer_campaigns (
  offer_id TEXT NOT NULL REFERENCES offers(id) ON DELETE CASCADE,
  campaign_id TEXT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  PRIMARY KEY (offer_id, campaign_id)
);
CREATE INDEX IF NOT EXISTS idx_offer_campaigns_campaign_id ON offer_campaigns(campaign_id);

CREATE TABLE IF NOT EXISTS manual_captures (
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
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_manual_captures_project_id ON manual_captures(project_id);
CREATE INDEX IF NOT EXISTS idx_manual_captures_brand_section ON manual_captures(brand_id, section);
`;

interface SqliteMigration {
  version: number;
  name: string;
  requiresForeignKeysOff?: boolean;
  verifySchemaShape?: (sqlite: Database.Database) => boolean;
  up: (sqlite: Database.Database) => void;
}

function getTableColumns(sqlite: Database.Database, table: string): Set<string> {
  const cols = sqlite
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

function hasTable(sqlite: Database.Database, tableName: string): boolean {
  const row = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  return Boolean(row);
}

interface TableIndexSpec {
  name: string;
  unique: boolean;
  partial: boolean;
  columns: string[];
}

interface TableFkSpec {
  from: string;
  table: string;
  to: string;
  onDelete: string;
}

function getTableIndexes(
  sqlite: Database.Database,
  tableName: string
): TableIndexSpec[] {
  const list = sqlite
    .prepare(`PRAGMA index_list(${tableName})`)
    .all() as Array<{ name: string; unique: number; partial?: number }>;
  return list.map((idx) => {
    const escaped = idx.name.replace(/'/g, "''");
    const info = sqlite
      .prepare(`PRAGMA index_info('${escaped}')`)
      .all() as Array<{ seqno: number; name: string | null }>;
    const columns = info
      .sort((a, b) => a.seqno - b.seqno)
      .map((c) => c.name || "")
      .filter(Boolean);
    return {
      name: idx.name,
      unique: idx.unique === 1,
      partial: idx.partial === 1,
      columns,
    };
  });
}

function getTableForeignKeys(
  sqlite: Database.Database,
  tableName: string
): TableFkSpec[] {
  const rows = sqlite
    .prepare(`PRAGMA foreign_key_list(${tableName})`)
    .all() as Array<{
    from: string;
    table: string;
    to: string | null;
    on_delete: string;
  }>;
  return rows.map((r) => ({
    from: r.from,
    table: r.table,
    to: String(r.to || ""),
    onDelete: String(r.on_delete || "").toUpperCase(),
  }));
}

function hasIndexMatching(
  indexes: TableIndexSpec[],
  expected: { name: string; unique: boolean; columns: readonly string[] }
): boolean {
  return indexes.some(
    (idx) =>
      idx.name === expected.name &&
      idx.unique === expected.unique &&
      idx.partial === false &&
      idx.columns.length === expected.columns.length &&
      idx.columns.every((col, i) => col === expected.columns[i])
  );
}

function findIncompatibleNamedIndex(
  indexes: TableIndexSpec[],
  expected: { name: string; unique: boolean; columns: readonly string[] }
): TableIndexSpec | undefined {
  const named = indexes.find((idx) => idx.name === expected.name);
  if (!named) return undefined;
  if (hasIndexMatching([named], expected)) return undefined;
  return named;
}

function hasForeignKeyMatching(
  fks: TableFkSpec[],
  expected: { from: string; table: string; to: string; onDelete: string }
): boolean {
  return fks.some(
    (fk) =>
      fk.from === expected.from &&
      fk.table === expected.table &&
      fk.to === expected.to &&
      fk.onDelete === expected.onDelete.toUpperCase()
  );
}

const F1A_MIGRATION_NAME = "008_f1a_multichannel_media_cache";
const B4_LEGACY_MIGRATION_NAME = "008_b4_tarifs_client_pool";
const B4_MIGRATION_NAME = "009_b4_tarifs_client_pool";

const F1A_CAMPAIGN_COLUMNS = [
  "channel",
  "country",
  "format",
  "theme",
  "target_segment",
  "provenance",
  "confidence_score",
  "source_citations_json",
] as const;

const F1A_TABLE_SPECS: Record<
  string,
  {
    columns: readonly string[];
    indexes: ReadonlyArray<{ name: string; unique: boolean; columns: readonly string[] }>;
  }
> = {
  cached_media_assets: {
    columns: [
      "id",
      "content_sha256",
      "source_url",
      "local_rel_path",
      "mime_type",
      "media_kind",
      "width",
      "height",
      "duration_sec",
      "size_bytes",
      "resolution_cap",
      "status",
      "created_at",
    ],
    indexes: [
      { name: "idx_cached_media_assets_sha256", unique: false, columns: ["content_sha256"] },
      { name: "idx_cached_media_assets_source_url", unique: false, columns: ["source_url"] },
    ],
  },
  workspace_media_settings: {
    columns: [
      "id",
      "channel_video_policies_json",
      "max_cache_mb",
      "updated_at",
    ],
    indexes: [],
  },
};

const F1A_CAMPAIGN_INDEXES: ReadonlyArray<{
  name: string;
  unique: boolean;
  columns: readonly string[];
}> = [
  { name: "idx_campaigns_channel", unique: false, columns: ["channel"] },
  { name: "idx_campaigns_theme", unique: false, columns: ["theme"] },
  { name: "idx_campaigns_status", unique: false, columns: ["status"] },
];

const B4_TABLE_SPECS: Record<
  string,
  {
    columns: readonly string[];
    fks: ReadonlyArray<{ from: string; table: string; to: string; onDelete: string }>;
    indexes: ReadonlyArray<{ name: string; unique: boolean; columns: readonly string[] }>;
  }
> = {
  fee_schedules: {
    columns: [
      "id",
      "project_id",
      "brand_id",
      "bank_name",
      "offer_name",
      "is_market_benchmark",
      "effective_date",
      "source_type",
      "source_pdf_url",
      "source_pdf_sha256",
      "human_locked",
      "citations_json",
      "monthly_subscription_eur",
      "annual_account_fee_eur",
      "annual_card_fee_eur",
      "inactivity_fee_month_eur",
      "free_eur_atm_unlimited",
      "free_eur_atm_count_month",
      "free_eur_atm_amount_month_eur",
      "paid_atm_fee_eur",
      "paid_atm_fee_pct",
      "fx_payment_pct",
      "fx_payment_fixed_eur",
      "fx_withdrawal_pct",
      "fx_withdrawal_fixed_eur",
      "intervention_commission_eur",
      "sepa_reject_fee_eur",
      "overdraft_rate_taeg_pct",
      "linked_offer_id",
      "front_door_hook",
      "revenue_levers_json",
      "monetization_note",
      "created_at",
      "updated_at",
    ],
    fks: [
      { from: "project_id", table: "projects", to: "id", onDelete: "CASCADE" },
      { from: "brand_id", table: "project_brands", to: "id", onDelete: "CASCADE" },
      { from: "linked_offer_id", table: "offers", to: "id", onDelete: "SET NULL" },
    ],
    indexes: [
      { name: "idx_fee_schedules_project_id", unique: false, columns: ["project_id"] },
      { name: "idx_fee_schedules_project_brand", unique: false, columns: ["project_id", "brand_id"] },
      { name: "idx_fee_schedules_project_benchmark", unique: false, columns: ["project_id", "is_market_benchmark"] },
    ],
  },
  tarif_pdf_watches: {
    columns: [
      "id",
      "project_id",
      "brand_id",
      "label",
      "pdf_url",
      "etag",
      "last_modified",
      "last_sha256",
      "last_byte_length",
      "last_checked_at",
      "last_changed_at",
      "status",
      "last_error",
      "created_at",
      "updated_at",
    ],
    fks: [
      { from: "project_id", table: "projects", to: "id", onDelete: "CASCADE" },
      { from: "brand_id", table: "project_brands", to: "id", onDelete: "CASCADE" },
    ],
    indexes: [
      { name: "idx_tarif_pdf_watches_project_brand", unique: false, columns: ["project_id", "brand_id"] },
      { name: "idx_tarif_pdf_watches_unique_url", unique: true, columns: ["project_id", "brand_id", "pdf_url"] },
    ],
  },
  fee_schedule_snapshots: {
    columns: [
      "id",
      "fee_schedule_id",
      "project_id",
      "brand_id",
      "captured_at",
      "source_type",
      "source_pdf_sha256",
      "fees_json",
    ],
    fks: [
      { from: "fee_schedule_id", table: "fee_schedules", to: "id", onDelete: "CASCADE" },
      { from: "project_id", table: "projects", to: "id", onDelete: "CASCADE" },
      { from: "brand_id", table: "project_brands", to: "id", onDelete: "CASCADE" },
    ],
    indexes: [
      { name: "idx_fee_schedule_snapshots_schedule_captured", unique: false, columns: ["fee_schedule_id", "captured_at"] },
      { name: "idx_fee_schedule_snapshots_project", unique: false, columns: ["project_id"] },
    ],
  },
  client_pool_estimates: {
    columns: [
      "id",
      "project_id",
      "brand_id",
      "confidence",
      "acquisition_demographics_json",
      "geo_distribution_json",
      "segment_signals_json",
      "persona_mix_json",
      "human_locked",
      "citations_json",
      "computed_at",
      "updated_at",
    ],
    fks: [
      { from: "project_id", table: "projects", to: "id", onDelete: "CASCADE" },
      { from: "brand_id", table: "project_brands", to: "id", onDelete: "CASCADE" },
    ],
    indexes: [
      { name: "idx_client_pool_estimates_project", unique: false, columns: ["project_id"] },
      { name: "idx_client_pool_estimates_unique_brand", unique: true, columns: ["project_id", "brand_id"] },
    ],
  },
};

type SchemaInspectionStatus = "complete" | "absent" | "repairable" | "corrupted";

interface SchemaInspectionResult {
  status: SchemaInspectionStatus;
  reasons: string[];
}

function inspectF1aSchema(sqlite: Database.Database): SchemaInspectionResult {
  const corruptedReasons: string[] = [];
  const repairableReasons: string[] = [];
  let anyPresent = false;

  const campCols = getTableColumns(sqlite, "campaigns");
  const presentCampCols = F1A_CAMPAIGN_COLUMNS.filter((c) => campCols.has(c));
  const missingCampCols = F1A_CAMPAIGN_COLUMNS.filter((c) => !campCols.has(c));
  if (presentCampCols.length > 0) anyPresent = true;
  if (missingCampCols.length > 0) {
    repairableReasons.push(`campaigns missing columns: ${missingCampCols.join(", ")}`);
  }

  const campIndexes = getTableIndexes(sqlite, "campaigns");
  for (const idx of F1A_CAMPAIGN_INDEXES) {
    const incompatible = findIncompatibleNamedIndex(campIndexes, idx);
    if (incompatible) {
      corruptedReasons.push(
        `campaigns has incompatible index ${idx.name} (partial=${incompatible.partial}, unique=${incompatible.unique}, cols=${incompatible.columns.join(",")})`
      );
      anyPresent = true;
    } else if (!hasIndexMatching(campIndexes, idx)) {
      repairableReasons.push(`campaigns missing index ${idx.name}`);
    } else {
      anyPresent = true;
    }
  }

  for (const [tableName, spec] of Object.entries(F1A_TABLE_SPECS)) {
    if (!hasTable(sqlite, tableName)) {
      repairableReasons.push(`missing table ${tableName}`);
      continue;
    }
    anyPresent = true;
    const cols = getTableColumns(sqlite, tableName);
    const missingCols = spec.columns.filter((c) => !cols.has(c));
    if (missingCols.length > 0) {
      corruptedReasons.push(
        `table ${tableName} is incompatible (missing columns: ${missingCols.join(", ")})`
      );
      continue;
    }
    const idxs = getTableIndexes(sqlite, tableName);
    for (const idx of spec.indexes) {
      const incompatible = findIncompatibleNamedIndex(idxs, idx);
      if (incompatible) {
        corruptedReasons.push(
          `table ${tableName} has incompatible index ${idx.name} (partial=${incompatible.partial}, unique=${incompatible.unique}, cols=${incompatible.columns.join(",")})`
        );
      } else if (!hasIndexMatching(idxs, idx)) {
        repairableReasons.push(`table ${tableName} missing index ${idx.name}`);
      }
    }
  }

  if (corruptedReasons.length > 0) {
    return { status: "corrupted", reasons: corruptedReasons };
  }
  if (!anyPresent) {
    return { status: "absent", reasons: repairableReasons };
  }
  if (repairableReasons.length > 0) {
    return { status: "repairable", reasons: repairableReasons };
  }
  return { status: "complete", reasons: [] };
}

function inspectB4Schema(sqlite: Database.Database): SchemaInspectionResult {
  const corruptedReasons: string[] = [];
  const repairableReasons: string[] = [];
  let anyPresent = false;

  for (const [tableName, spec] of Object.entries(B4_TABLE_SPECS)) {
    if (!hasTable(sqlite, tableName)) {
      repairableReasons.push(`missing table ${tableName}`);
      continue;
    }
    anyPresent = true;

    const cols = getTableColumns(sqlite, tableName);
    const missingCols = spec.columns.filter((c) => !cols.has(c));
    if (missingCols.length > 0) {
      corruptedReasons.push(
        `table ${tableName} is incompatible (missing columns: ${missingCols.join(", ")})`
      );
    }

    const fks = getTableForeignKeys(sqlite, tableName);
    for (const fk of spec.fks) {
      if (!hasForeignKeyMatching(fks, fk)) {
        corruptedReasons.push(
          `table ${tableName} missing foreign key ${fk.from} -> ${fk.table}(${fk.to}) (ON DELETE ${fk.onDelete})`
        );
      }
    }

    const idxs = getTableIndexes(sqlite, tableName);
    for (const idx of spec.indexes) {
      const incompatible = findIncompatibleNamedIndex(idxs, idx);
      if (incompatible) {
        corruptedReasons.push(
          `table ${tableName} has incompatible index ${idx.name} (partial=${incompatible.partial}, unique=${incompatible.unique}, cols=${incompatible.columns.join(",")})`
        );
      } else if (!hasIndexMatching(idxs, idx)) {
        repairableReasons.push(
          `table ${tableName} missing ${idx.unique ? "unique " : ""}index ${idx.name} (${idx.columns.join(", ")})`
        );
      }
    }
  }

  if (corruptedReasons.length > 0) {
    return { status: "corrupted", reasons: corruptedReasons };
  }
  if (!anyPresent) {
    return { status: "absent", reasons: repairableReasons };
  }
  if (repairableReasons.length > 0) {
    return { status: "repairable", reasons: repairableReasons };
  }
  return { status: "complete", reasons: [] };
}

function hasF1aSchemaShape(sqlite: Database.Database): boolean {
  return inspectF1aSchema(sqlite).status === "complete";
}

function hasB4SchemaShape(sqlite: Database.Database): boolean {
  return inspectB4Schema(sqlite).status === "complete";
}

const MIGRATIONS: SqliteMigration[] = [
  {
    version: 1,
    name: "001_projects_folder_id_fk",
    requiresForeignKeysOff: true,
    up(sqlite) {
      const cols = getTableColumns(sqlite, "projects");
      if (!cols.has("folder_id")) {
        sqlite.exec(
          "ALTER TABLE projects ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL"
        );
      } else {
        const fks = sqlite
          .prepare("PRAGMA foreign_key_list(projects)")
          .all() as Array<{ table: string; from: string; on_delete: string }>;
        const hasValidFolderFk = fks.some(
          (fk) =>
            fk.from === "folder_id" &&
            fk.table === "folders" &&
            fk.on_delete.toUpperCase() === "SET NULL"
        );
        if (!hasValidFolderFk) {
          // Safely rebuild `projects` to attach ON DELETE SET NULL FK while preserving all rows
          sqlite.exec(`
            CREATE TABLE projects_v041_migrated (
              id TEXT PRIMARY KEY NOT NULL,
              folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
              name TEXT NOT NULL,
              description TEXT NOT NULL DEFAULT '',
              country TEXT NOT NULL DEFAULT 'FR',
              preset_id TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            INSERT INTO projects_v041_migrated (id, folder_id, name, description, country, preset_id, created_at, updated_at)
            SELECT
              p.id,
              CASE
                WHEN p.folder_id IS NOT NULL AND EXISTS (SELECT 1 FROM folders f WHERE f.id = p.folder_id)
                THEN p.folder_id
                ELSE NULL
              END,
              p.name,
              p.description,
              p.country,
              p.preset_id,
              p.created_at,
              p.updated_at
            FROM projects p;
            DROP TABLE projects;
            ALTER TABLE projects_v041_migrated RENAME TO projects;
          `);
        }
      }
      sqlite.exec("CREATE INDEX IF NOT EXISTS idx_projects_folder_id ON projects(folder_id)");
    },
  },
  {
    version: 2,
    name: "002_legacy_preset_axa_entry_url",
    up(sqlite) {
      // Scoped strictly to legacy FR Retail Banking Demo preset rows for AXA Banque.
      // Never rewrites custom axa.fr projects or malformed overrides_json.
      const axaRows = sqlite
        .prepare(
          `SELECT pb.id, pb.overrides_json
           FROM project_brands pb
           INNER JOIN projects p ON p.id = pb.project_id
           WHERE p.preset_id = 'fr-retail-banking-demo'
             AND lower(pb.domain) = 'axa.fr'
             AND pb.name = 'AXA Banque'`
        )
        .all() as Array<{ id: string; overrides_json: string }>;

      const updateStmt = sqlite.prepare(
        "UPDATE project_brands SET overrides_json = ? WHERE id = ?"
      );

      for (const row of axaRows) {
        let parsed: Record<string, unknown>;
        try {
          const candidate = JSON.parse(row.overrides_json || "{}");
          if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
            continue;
          }
          parsed = candidate as Record<string, unknown>;
        } catch {
          // Never overwrite malformed override JSON
          continue;
        }
        if (parsed.entryUrl === undefined) {
          parsed.entryUrl = AXA_BANQUE_ENTRY_URL;
          updateStmt.run(JSON.stringify(parsed), row.id);
        }
      }
    },
  },
  {
    version: 3,
    name: "003_v041_hardening_columns_and_paid_ops",
    up(sqlite) {
      const tokenCols = getTableColumns(sqlite, "approval_tokens");
      if (!tokenCols.has("unit_price_micro")) {
        sqlite.exec(
          "ALTER TABLE approval_tokens ADD COLUMN unit_price_micro INTEGER NOT NULL DEFAULT 0"
        );
      }
      if (!tokenCols.has("uncached_targets_json")) {
        sqlite.exec(
          "ALTER TABLE approval_tokens ADD COLUMN uncached_targets_json TEXT NOT NULL DEFAULT '[]'"
        );
      }

      const runCols = getTableColumns(sqlite, "runs");
      if (!runCols.has("updated_at")) {
        sqlite.exec("ALTER TABLE runs ADD COLUMN updated_at TEXT");
      }
      if (!runCols.has("dispatched_at")) {
        sqlite.exec("ALTER TABLE runs ADD COLUMN dispatched_at TEXT");
      }

      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS paid_operations (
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
        CREATE INDEX IF NOT EXISTS idx_paid_operations_status ON paid_operations(status);
      `);
    },
  },
  {
    version: 4,
    name: "004_v05_core_marketing_workspace",
    up(sqlite) {
      sqlite.exec(V05_WORKSPACE_TABLES_SQL);
    },
  },
  {
    version: 5,
    name: "005_v06_branding_redesign",
    up(sqlite) {
      const profileCols = getTableColumns(sqlite, "brand_profiles");
      if (!profileCols.has("reasons_to_believe_json")) {
        sqlite.exec(
          "ALTER TABLE brand_profiles ADD COLUMN reasons_to_believe_json TEXT NOT NULL DEFAULT '[]'"
        );
      }
      if (!profileCols.has("showcase_items_json")) {
        sqlite.exec(
          "ALTER TABLE brand_profiles ADD COLUMN showcase_items_json TEXT NOT NULL DEFAULT '[]'"
        );
      }

      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS brand_search_snippets (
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
        CREATE INDEX IF NOT EXISTS idx_brand_search_snippets_project_id
          ON brand_search_snippets(project_id);
        CREATE INDEX IF NOT EXISTS idx_brand_search_snippets_brand_id
          ON brand_search_snippets(brand_id);

        CREATE TABLE IF NOT EXISTS branding_drafts (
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
        CREATE INDEX IF NOT EXISTS idx_branding_drafts_project_id
          ON branding_drafts(project_id);
        CREATE INDEX IF NOT EXISTS idx_branding_drafts_brand_status
          ON branding_drafts(brand_id, status);
      `);
    },
  },
  {
    version: 6,
    name: "006_b2_libraries",
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS external_comms_items (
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
        CREATE INDEX IF NOT EXISTS idx_external_comms_project_id
          ON external_comms_items(project_id);
        CREATE INDEX IF NOT EXISTS idx_external_comms_brand_id
          ON external_comms_items(brand_id);
        CREATE INDEX IF NOT EXISTS idx_external_comms_brand_status
          ON external_comms_items(brand_id, status);

        CREATE TABLE IF NOT EXISTS security_incidents_items (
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
        CREATE INDEX IF NOT EXISTS idx_security_incidents_project_id
          ON security_incidents_items(project_id);
        CREATE INDEX IF NOT EXISTS idx_security_incidents_brand_id
          ON security_incidents_items(brand_id);
        CREATE INDEX IF NOT EXISTS idx_security_incidents_brand_status
          ON security_incidents_items(brand_id, status);
      `);
    },
  },
  {
    version: 7,
    name: "007_b5_flows_swipe_boards",
    up(sqlite) {
      const captureCols = getTableColumns(sqlite, "manual_captures");
      if (!captureCols.has("flow_id")) {
        sqlite.exec("ALTER TABLE manual_captures ADD COLUMN flow_id TEXT");
      }
      if (!captureCols.has("flow_name")) {
        sqlite.exec("ALTER TABLE manual_captures ADD COLUMN flow_name TEXT");
      }
      if (!captureCols.has("flow_category")) {
        sqlite.exec("ALTER TABLE manual_captures ADD COLUMN flow_category TEXT");
      }
      if (!captureCols.has("step_order")) {
        sqlite.exec("ALTER TABLE manual_captures ADD COLUMN step_order INTEGER");
      }
      if (!captureCols.has("step_caption")) {
        sqlite.exec("ALTER TABLE manual_captures ADD COLUMN step_caption TEXT");
      }

      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_manual_captures_flow_steps
          ON manual_captures(project_id, brand_id, flow_id, step_order);

        CREATE TABLE IF NOT EXISTS swipe_boards (
          id TEXT PRIMARY KEY NOT NULL,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_swipe_boards_project_updated
          ON swipe_boards(project_id, updated_at);

        CREATE TABLE IF NOT EXISTS swipe_board_items (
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
        CREATE INDEX IF NOT EXISTS idx_swipe_board_items_board_position
          ON swipe_board_items(board_id, position);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_swipe_board_items_unique_pin
          ON swipe_board_items(board_id, brand_id, item_type, ref_id);
      `);
    },
  },
  {
    version: 8,
    name: F1A_MIGRATION_NAME,
    verifySchemaShape: hasF1aSchemaShape,
    up(sqlite) {
      const campaignCols = getTableColumns(sqlite, "campaigns");
      if (!campaignCols.has("channel")) {
        sqlite.exec(
          "ALTER TABLE campaigns ADD COLUMN channel TEXT NOT NULL DEFAULT 'meta'"
        );
      }
      if (!campaignCols.has("country")) {
        sqlite.exec(
          "ALTER TABLE campaigns ADD COLUMN country TEXT NOT NULL DEFAULT 'FR'"
        );
      }
      if (!campaignCols.has("format")) {
        sqlite.exec(
          "ALTER TABLE campaigns ADD COLUMN format TEXT NOT NULL DEFAULT 'image'"
        );
      }
      if (!campaignCols.has("theme")) {
        sqlite.exec(
          "ALTER TABLE campaigns ADD COLUMN theme TEXT NOT NULL DEFAULT 'other'"
        );
      }
      if (!campaignCols.has("target_segment")) {
        sqlite.exec(
          "ALTER TABLE campaigns ADD COLUMN target_segment TEXT NOT NULL DEFAULT 'general_brand'"
        );
      }
      if (!campaignCols.has("provenance")) {
        sqlite.exec(
          "ALTER TABLE campaigns ADD COLUMN provenance TEXT NOT NULL DEFAULT 'observed'"
        );
      }
      if (!campaignCols.has("confidence_score")) {
        sqlite.exec("ALTER TABLE campaigns ADD COLUMN confidence_score INTEGER");
      }
      if (!campaignCols.has("source_citations_json")) {
        sqlite.exec(
          "ALTER TABLE campaigns ADD COLUMN source_citations_json TEXT NOT NULL DEFAULT '[]'"
        );
      }

      sqlite.exec(`
        CREATE INDEX IF NOT EXISTS idx_campaigns_channel ON campaigns(channel);
        CREATE INDEX IF NOT EXISTS idx_campaigns_theme ON campaigns(theme);
        CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status);

        CREATE TABLE IF NOT EXISTS cached_media_assets (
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
        CREATE INDEX IF NOT EXISTS idx_cached_media_assets_sha256
          ON cached_media_assets(content_sha256);
        CREATE INDEX IF NOT EXISTS idx_cached_media_assets_source_url
          ON cached_media_assets(source_url);

        CREATE TABLE IF NOT EXISTS workspace_media_settings (
          id TEXT PRIMARY KEY NOT NULL,
          channel_video_policies_json TEXT NOT NULL DEFAULT '{"meta":true,"tiktok":true,"linkedin":true,"google_youtube":false,"tv_cinema":false}',
          max_cache_mb INTEGER NOT NULL DEFAULT 2048,
          updated_at TEXT NOT NULL
        );
      `);

      const defaultPolicies = JSON.stringify({
        meta: true,
        tiktok: true,
        linkedin: true,
        google_youtube: false,
        tv_cinema: false,
      });
      sqlite
        .prepare(
          `INSERT OR IGNORE INTO workspace_media_settings
           (id, channel_video_policies_json, max_cache_mb, updated_at)
           VALUES ('default', ?, 2048, ?)`
        )
        .run(defaultPolicies, new Date().toISOString());
    },
  },
  {
    version: 9,
    name: B4_MIGRATION_NAME,
    verifySchemaShape: hasB4SchemaShape,
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS fee_schedules (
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
        CREATE INDEX IF NOT EXISTS idx_fee_schedules_project_id
          ON fee_schedules(project_id);
        CREATE INDEX IF NOT EXISTS idx_fee_schedules_project_brand
          ON fee_schedules(project_id, brand_id);
        CREATE INDEX IF NOT EXISTS idx_fee_schedules_project_benchmark
          ON fee_schedules(project_id, is_market_benchmark);

        CREATE TABLE IF NOT EXISTS tarif_pdf_watches (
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
        CREATE INDEX IF NOT EXISTS idx_tarif_pdf_watches_project_brand
          ON tarif_pdf_watches(project_id, brand_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_tarif_pdf_watches_unique_url
          ON tarif_pdf_watches(project_id, brand_id, pdf_url);

        CREATE TABLE IF NOT EXISTS fee_schedule_snapshots (
          id TEXT PRIMARY KEY NOT NULL,
          fee_schedule_id TEXT NOT NULL REFERENCES fee_schedules(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          brand_id TEXT REFERENCES project_brands(id) ON DELETE CASCADE,
          captured_at TEXT NOT NULL,
          source_type TEXT NOT NULL,
          source_pdf_sha256 TEXT,
          fees_json TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_fee_schedule_snapshots_schedule_captured
          ON fee_schedule_snapshots(fee_schedule_id, captured_at);
        CREATE INDEX IF NOT EXISTS idx_fee_schedule_snapshots_project
          ON fee_schedule_snapshots(project_id);

        CREATE TABLE IF NOT EXISTS client_pool_estimates (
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
        CREATE INDEX IF NOT EXISTS idx_client_pool_estimates_project
          ON client_pool_estimates(project_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_client_pool_estimates_unique_brand
          ON client_pool_estimates(project_id, brand_id);
      `);
    },
  },
];

/**
 * Runs versioned, transactional one-time SQLite migrations recorded in `schema_migrations`.
 * Preserves all existing rows in `data/benchmark.db`, reconciles historical F1A/B4
 * version #8 lineage conflicts atomically by migration name + full structural schema inspection
 * (columns, unique indexes, and foreign keys), rejects corrupted schemas or ambiguous ledger
 * collisions explicitly, and never re-runs already-satisfied migrations.
 */
export function runVersionedMigrations(sqlite: Database.Database): void {
  const readLedger = () =>
    sqlite
      .prepare(
        "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC"
      )
      .all() as Array<{ version: number; name: string; applied_at: string }>;

  let appliedRows = readLedger();
  const v8Row = appliedRows.find((r) => r.version === 8);
  const v9Row = appliedRows.find((r) => r.version === 9);

  // Reject ambiguous/unknown ledger entries at versions 8 or 9 instead of silently renaming them.
  if (
    v8Row &&
    v8Row.name !== F1A_MIGRATION_NAME &&
    v8Row.name !== B4_LEGACY_MIGRATION_NAME
  ) {
    throw new Error(
      `Migration lineage conflict at version 8: unexpected migration "${v8Row.name}". Expected "${F1A_MIGRATION_NAME}" or legacy "${B4_LEGACY_MIGRATION_NAME}".`
    );
  }
  if (v9Row && v9Row.name !== B4_MIGRATION_NAME) {
    throw new Error(
      `Migration lineage conflict at version 9: unexpected migration "${v9Row.name}". Expected "${B4_MIGRATION_NAME}".`
    );
  }
  if (v8Row?.name === B4_LEGACY_MIGRATION_NAME && v9Row) {
    throw new Error(
      `Ambiguous migration ledger: both legacy version 8 ("${v8Row.name}") and version 9 ("${v9Row.name}") are recorded.`
    );
  }

  // Validate existing F1A/B4 physical schemas eagerly so corrupted tables are never silently accepted.
  const preF1a = inspectF1aSchema(sqlite);
  if (preF1a.status === "corrupted") {
    throw new Error(
      `Incompatible F1A schema detected: ${preF1a.reasons.join("; ")}`
    );
  }
  const preB4 = inspectB4Schema(sqlite);
  if (preB4.status === "corrupted") {
    throw new Error(
      `Incompatible B4 schema detected: ${preB4.reasons.join("; ")}`
    );
  }

  // Atomic lineage reconciliation for B4-only v8 DBs:
  // Remap B4 (v8 -> v9), repair any missing B4 indexes, AND apply/record F1A (#8)
  // inside a SINGLE SQLite transaction so a failure in F1A rolls back the remap cleanly.
  if (v8Row?.name === B4_LEGACY_MIGRATION_NAME) {
    if (preB4.status === "absent") {
      throw new Error(
        `Migration ledger records "${B4_LEGACY_MIGRATION_NAME}" at version 8, but no B4 tables exist.`
      );
    }
    const f1aMigration = MIGRATIONS.find((m) => m.version === 8)!;
    const b4Migration = MIGRATIONS.find((m) => m.version === 9)!;

    const atomicRemapAndF1aTx = sqlite.transaction(() => {
      if (preB4.status === "repairable") {
        b4Migration.up(sqlite);
      }
      const verifiedB4 = inspectB4Schema(sqlite);
      if (verifiedB4.status !== "complete") {
        throw new Error(
          `B4 schema verification failed during v8->v9 remap: ${verifiedB4.reasons.join("; ")}`
        );
      }

      sqlite
        .prepare(
          "UPDATE schema_migrations SET version = 9, name = ? WHERE version = 8"
        )
        .run(B4_MIGRATION_NAME);

      f1aMigration.up(sqlite);
      const verifiedF1a = inspectF1aSchema(sqlite);
      if (verifiedF1a.status !== "complete") {
        throw new Error(
          `F1A schema verification failed during atomic upgrade: ${verifiedF1a.reasons.join("; ")}`
        );
      }

      sqlite
        .prepare(
          "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
        )
        .run(f1aMigration.version, f1aMigration.name, new Date().toISOString());
    });

    atomicRemapAndF1aTx();
    appliedRows = readLedger();
  }

  const appliedByVersion = new Map(appliedRows.map((r) => [r.version, r]));
  const appliedByName = new Map(appliedRows.map((r) => [r.name, r]));

  const recordStmt = sqlite.prepare(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
  );

  for (const migration of MIGRATIONS) {
    const existingByVersion = appliedByVersion.get(migration.version);
    const existingByName = appliedByName.get(migration.name);

    if (existingByVersion) {
      // Version row already exists: for F1A (#8) and B4 (#9), inspect full structural shape
      // (columns, unique indexes, foreign keys). Safely repair missing indexes/columns if repairable;
      // throw explicitly on incompatible/corrupted schemas.
      if (migration.version === 8 || migration.version === 9) {
        const inspect =
          migration.version === 8 ? inspectF1aSchema : inspectB4Schema;
        const result = inspect(sqlite);
        if (result.status === "corrupted") {
          throw new Error(
            `Incompatible schema for migration ${migration.name}: ${result.reasons.join("; ")}`
          );
        }
        if (result.status === "repairable" || result.status === "absent") {
          if (migration.requiresForeignKeysOff) {
            sqlite.pragma("foreign_keys = OFF");
          }
          try {
            const repairTx = sqlite.transaction(() => {
              migration.up(sqlite);
              const post = inspect(sqlite);
              if (post.status !== "complete") {
                throw new Error(
                  `Schema repair failed for migration ${migration.name}: ${post.reasons.join("; ")}`
                );
              }
            });
            repairTx();
          } finally {
            if (migration.requiresForeignKeysOff) {
              sqlite.pragma("foreign_keys = ON");
            }
          }
        }
      }
      continue;
    }

    if (existingByName && existingByName.version !== migration.version) {
      throw new Error(
        `Migration lineage conflict: "${migration.name}" is already recorded under version ${existingByName.version} instead of ${migration.version}.`
      );
    }

    if (migration.requiresForeignKeysOff) {
      sqlite.pragma("foreign_keys = OFF");
    }
    try {
      const applyTx = sqlite.transaction(() => {
        migration.up(sqlite);
        if (migration.version === 8 || migration.version === 9) {
          const inspect =
            migration.version === 8 ? inspectF1aSchema : inspectB4Schema;
          const post = inspect(sqlite);
          if (post.status !== "complete") {
            throw new Error(
              `Post-migration verification failed for ${migration.name}: ${post.reasons.join("; ")}`
            );
          }
        }
        recordStmt.run(migration.version, migration.name, new Date().toISOString());
      });
      applyTx();
    } finally {
      if (migration.requiresForeignKeysOff) {
        sqlite.pragma("foreign_keys = ON");
      }
    }
  }
}

/**
 * Reconciles stale/orphaned `queued` or `running` runs and expired `in_flight` paid operations.
 * - Stale free Layer 1 runs recover cleanly as `failed`.
 * - Stale/interrupted paid Layer 2 runs that were dispatched BEFORE interruption ALWAYS
 *   reconcile as `cost_status = 'uncertain'` and `actual_cost_usd = NULL` (NEVER `not_charged`,
 *   ZERO auto-retry).
 */
export function reconcileStaleRuns(
  sqlite: Database.Database,
  options: { staleThresholdMs?: number; nowMs?: number } = {}
): { reconciledRuns: number; reconciledPaidOps: number } {
  const staleThresholdMs = options.staleThresholdMs ?? DEFAULT_STALE_RUN_TIMEOUT_MS;
  const nowMs = options.nowMs ?? Date.now();
  const cutoffIso = new Date(nowMs - staleThresholdMs).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  let reconciledRuns = 0;
  let reconciledPaidOps = 0;

  const tx = sqlite.transaction(() => {
    // 1. Reconcile orphaned queued/running runs whose last heartbeat (updated_at or started_at) is stale
    const staleRuns = sqlite
      .prepare(
        `SELECT id, layer_scope, quoted_cost_usd, dispatched_at, cost_status, progress_json,
                COALESCE(updated_at, started_at) AS last_activity
         FROM runs
         WHERE status IN ('queued', 'running')
           AND COALESCE(updated_at, started_at) <= ?`
      )
      .all(cutoffIso) as Array<{
      id: string;
      layer_scope: string;
      quoted_cost_usd: number;
      dispatched_at: string | null;
      cost_status: string;
      progress_json: string;
      last_activity: string;
    }>;

    const findLinkedPaidOps = sqlite.prepare(
      `SELECT COUNT(*) AS cnt
       FROM paid_operations
       WHERE run_id = ? AND status IN ('in_flight', 'uncertain', 'completed')`
    );

    const updateRunStmt = sqlite.prepare(
      `UPDATE runs
       SET status = 'failed',
           cost_status = ?,
           actual_cost_usd = ?,
           progress_json = ?,
           updated_at = ?,
           completed_at = ?
       WHERE id = ? AND status IN ('queued', 'running')`
    );

    const markRunOpsUncertain = sqlite.prepare(
      `UPDATE paid_operations
       SET status = 'uncertain', updated_at = ?
       WHERE run_id = ? AND status = 'in_flight'`
    );

    for (const run of staleRuns) {
      let progress: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(run.progress_json || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          progress = parsed as Record<string, unknown>;
        }
      } catch {
        progress = {};
      }

      if (run.layer_scope === "layer2_treg") {
        const linkedCount =
          (findLinkedPaidOps.get(run.id) as { cnt: number } | undefined)?.cnt ?? 0;
        const wasDispatched =
          Boolean(run.dispatched_at) ||
          run.cost_status === "uncertain" ||
          linkedCount > 0;

        const nextCostStatus = wasDispatched
          ? "uncertain"
          : run.quoted_cost_usd === 0
            ? "free"
            : "not_charged";
        const nextActualCost = wasDispatched ? null : 0;

        progress.currentStep = wasDispatched
          ? "Interrupted after paid dispatch — reconciled as uncertain (zero auto-retry)"
          : "Interrupted before dispatch — reconciled as failed";

        const info = updateRunStmt.run(
          nextCostStatus,
          nextActualCost,
          JSON.stringify(progress),
          nowIso,
          nowIso,
          run.id
        );
        if (info.changes > 0) reconciledRuns++;
        const opInfo = markRunOpsUncertain.run(nowIso, run.id);
        reconciledPaidOps += opInfo.changes;
      } else {
        progress.currentStep =
          "Reconciled stale/orphaned background run (marked failed)";
        const info = updateRunStmt.run(
          "free",
          0,
          JSON.stringify(progress),
          nowIso,
          nowIso,
          run.id
        );
        if (info.changes > 0) reconciledRuns++;
      }
    }

    // 2. Also mark any standalone expired in_flight paid_operations as uncertain
    const expiredOpsInfo = sqlite
      .prepare(
        `UPDATE paid_operations
         SET status = 'uncertain', updated_at = ?
         WHERE status = 'in_flight' AND expires_at <= ?`
      )
      .run(nowIso, nowIso);
    reconciledPaidOps += expiredOpsInfo.changes;
  });

  tx();
  return { reconciledRuns, reconciledPaidOps };
}

/**
 * Helper to reconcile stale runs using a Drizzle AppDb instance (resolving its underlying
 * better-sqlite3 client cleanly across both singleton and test DBs).
 */
export function reconcileStaleRunsForDb(
  db: AppDb,
  options: { staleThresholdMs?: number; nowMs?: number } = {}
): { reconciledRuns: number; reconciledPaidOps: number } {
  const sqlite = getSqliteFromAppDb(db);
  if (!sqlite) return { reconciledRuns: 0, reconciledPaidOps: 0 };
  return reconcileStaleRuns(sqlite, options);
}

/**
 * Extracts the underlying better-sqlite3 Database handle from a Drizzle AppDb instance.
 */
export function getSqliteFromAppDb(db: AppDb): Database.Database | null {
  const candidate = (db as unknown as { $client?: Database.Database }).$client;
  if (candidate && typeof candidate.prepare === "function") {
    return candidate;
  }
  return null;
}

export function initDatabase(dbPath: string): { sqlite: Database.Database; db: AppDb } {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.exec(SCHEMA_SQL);
  sqlite.exec(V05_WORKSPACE_TABLES_SQL);
  runVersionedMigrations(sqlite);
  reconcileStaleRuns(sqlite);
  const db = drizzle(sqlite, { schema });
  return { sqlite, db };
}

interface DbSingleton {
  path: string;
  sqlite: Database.Database;
  db: AppDb;
}

const globalForDb = globalThis as unknown as {
  __benchmarkDb?: DbSingleton;
};

export function getDb(): AppDb {
  const targetPath = resolveDbPath();
  if (!globalForDb.__benchmarkDb || globalForDb.__benchmarkDb.path !== targetPath) {
    if (globalForDb.__benchmarkDb) {
      try {
        globalForDb.__benchmarkDb.sqlite.close();
      } catch {
        // ignore
      }
    }
    const { sqlite, db } = initDatabase(targetPath);
    globalForDb.__benchmarkDb = { path: targetPath, sqlite, db };
  }
  return globalForDb.__benchmarkDb.db;
}

export function getRawSqlite(): Database.Database {
  getDb();
  return globalForDb.__benchmarkDb!.sqlite;
}

export function closeDbForTests(): void {
  if (globalForDb.__benchmarkDb) {
    try {
      globalForDb.__benchmarkDb.sqlite.close();
    } catch {
      // ignore
    }
    globalForDb.__benchmarkDb = undefined;
  }
}
