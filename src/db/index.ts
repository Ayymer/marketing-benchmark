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
  up: (sqlite: Database.Database) => void;
}

function getTableColumns(sqlite: Database.Database, table: string): Set<string> {
  const cols = sqlite
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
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
];

/**
 * Runs versioned, transactional one-time SQLite migrations recorded in `schema_migrations`.
 * Preserves all existing rows in `data/benchmark.db` and never re-runs applied migrations.
 */
export function runVersionedMigrations(sqlite: Database.Database): void {
  const appliedRows = sqlite
    .prepare("SELECT version FROM schema_migrations")
    .all() as Array<{ version: number }>;
  const applied = new Set(appliedRows.map((r) => r.version));

  const recordStmt = sqlite.prepare(
    "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
  );

  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;

    if (migration.requiresForeignKeysOff) {
      sqlite.pragma("foreign_keys = OFF");
    }
    try {
      const applyTx = sqlite.transaction(() => {
        migration.up(sqlite);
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
