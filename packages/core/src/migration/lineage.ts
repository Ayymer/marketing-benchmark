import crypto from "node:crypto";
import type Database from "better-sqlite3";
import { toCanonicalUtcMsIso } from "../db/jsonb.js";
import {
  type approvalTokens,
  type brandingDrafts,
  type brandProfiles,
  type brandSearchSnippets,
  type cachedMediaAssets,
  type campaigns,
  type clientPoolEstimates,
  type collectorCache,
  type connectorSecrets,
  DEFAULT_CHANNEL_VIDEO_POLICIES,
  type externalCommsItems,
  type feeScheduleSnapshots,
  type feeSchedules,
  type folders,
  type manualCaptures,
  type observations,
  type offerCampaigns,
  type offers,
  type paidOperationAttempts,
  type paidOperations,
  type priceChartItems,
  type projectBrands,
  type projects,
  type runs,
  type securityIncidentsItems,
  type swipeBoardItems,
  type swipeBoards,
  type tarifPdfWatches,
  type workspaceMediaSettings,
} from "../db/schema/index.js";
import { assertWorkspaceId } from "../services/workspace-scope.js";
import { VAULT_KEY_VERSION_LEGACY } from "../vault/crypto.js";
import {
  MIGRATED_DOMAIN_TABLES,
  MigrationError,
  type SqliteLineageReport,
  type SqliteSchemaLineage,
  type TableCountMap,
} from "./types.js";

export const CORE_V7_REQUIRED_TABLES = [
  "folders",
  "projects",
  "project_brands",
  "runs",
  "observations",
  "collector_cache",
  "connector_secrets",
  "approval_tokens",
  "paid_operations",
  "brand_profiles",
  "brand_search_snippets",
  "branding_drafts",
  "offers",
  "price_chart_items",
  "campaigns",
  "offer_campaigns",
  "manual_captures",
  "external_comms_items",
  "security_incidents_items",
  "swipe_boards",
  "swipe_board_items",
] as const;

export const F1A_OPTIONAL_TABLES = [
  "cached_media_assets",
  "workspace_media_settings",
] as const;

export const B4_OPTIONAL_TABLES = [
  "fee_schedules",
  "tarif_pdf_watches",
  "fee_schedule_snapshots",
  "client_pool_estimates",
] as const;

export const F1A_CAMPAIGN_COLUMNS = [
  "channel",
  "country",
  "format",
  "theme",
  "target_segment",
  "provenance",
  "confidence_score",
  "source_citations_json",
] as const;

const F1A_MIGRATION_NAME = "008_f1a_multichannel_media_cache";
const B4_LEGACY_MIGRATION_NAME = "008_b4_tarifs_client_pool";
const B4_MIGRATION_NAME = "009_b4_tarifs_client_pool";

const REQUIRED_COLUMNS_BY_TABLE: Record<string, readonly string[]> = {
  folders: ["id", "name", "position", "created_at"],
  projects: [
    "id",
    "folder_id",
    "name",
    "description",
    "country",
    "preset_id",
    "created_at",
    "updated_at",
  ],
  project_brands: [
    "id",
    "project_id",
    "domain",
    "name",
    "position",
    "aliases_json",
    "overrides_json",
  ],
  runs: [
    "id",
    "project_id",
    "status",
    "layer_scope",
    "inputs_snapshot_json",
    "quoted_cost_usd",
    "actual_cost_usd",
    "cost_status",
    "progress_json",
    "started_at",
    "updated_at",
    "dispatched_at",
    "completed_at",
  ],
  observations: [
    "id",
    "run_id",
    "brand_id",
    "capability",
    "provider",
    "endpoint",
    "schema_version",
    "status",
    "latency_ms",
    "cached",
    "cost_usd",
    "evidence_json",
    "typed_value_json",
    "warnings_json",
    "links_json",
    "error_json",
    "fetched_at",
  ],
  collector_cache: [
    "cache_key",
    "capability",
    "provider",
    "domain",
    "payload_json",
    "fetched_at",
    "expires_at",
  ],
  connector_secrets: [
    "secret_key",
    "provider",
    "ciphertext_b64",
    "iv_b64",
    "auth_tag_b64",
    "fingerprint_sha256",
    "hint_last4",
    "last_verified_at",
    "updated_at",
  ],
  approval_tokens: [
    "token_id",
    "project_id",
    "endpoint",
    "inputs_hash",
    "credential_fingerprint",
    "quoted_total_usd",
    "unit_price_micro",
    "uncached_targets_json",
    "expires_at",
    "consumed_at",
  ],
  paid_operations: [
    "operation_key",
    "endpoint",
    "meta_page_id",
    "country",
    "run_id",
    "approval_token_id",
    "idempotency_key",
    "status",
    "started_at",
    "updated_at",
    "expires_at",
  ],
  brand_profiles: [
    "brand_id",
    "target_audience",
    "value_proposition",
    "tone_of_voice",
    "visual_guidelines",
    "editorial_notes",
    "locked_fields_json",
    "draft_sources_json",
    "reasons_to_believe_json",
    "showcase_items_json",
    "updated_at",
  ],
  brand_search_snippets: [
    "id",
    "project_id",
    "brand_id",
    "engine",
    "query",
    "locale",
    "captured_date",
    "publisher",
    "url",
    "snippet",
    "created_at",
    "updated_at",
  ],
  branding_drafts: [
    "id",
    "project_id",
    "brand_id",
    "status",
    "source_agent",
    "base_snapshot_fingerprint",
    "proposed_fields_json",
    "citations_json",
    "notes",
    "created_at",
    "reviewed_at",
  ],
  offers: [
    "id",
    "brand_id",
    "title",
    "category",
    "price_summary",
    "conditions",
    "welcome_bonus",
    "target_insight",
    "source_url",
    "status",
    "locked_fields_json",
    "position",
    "created_at",
    "updated_at",
  ],
  price_chart_items: [
    "id",
    "project_id",
    "brand_id",
    "metric_key",
    "metric_label",
    "value_text",
    "notes",
    "source_url",
    "updated_at",
  ],
  campaigns: [
    "id",
    "brand_id",
    "name",
    "status",
    "objective",
    "target_audience",
    "key_message",
    "cta_text",
    "landing_url",
    "start_date",
    "end_date",
    "estimated_reach",
    "source_type",
    "ads_json",
    "locked_fields_json",
    "created_at",
    "updated_at",
  ],
  offer_campaigns: ["offer_id", "campaign_id"],
  manual_captures: [
    "id",
    "project_id",
    "brand_id",
    "section",
    "slot_key",
    "title",
    "notes",
    "file_name",
    "stored_rel_path",
    "mime_type",
    "size_bytes",
    "created_at",
    "flow_id",
    "flow_name",
    "flow_category",
    "step_order",
    "step_caption",
  ],
  external_comms_items: [
    "id",
    "project_id",
    "brand_id",
    "title",
    "category",
    "summary",
    "source_url",
    "published_at",
    "sentiment",
    "status",
    "human_locked",
    "citations_json",
    "created_by",
    "created_at",
    "updated_at",
  ],
  security_incidents_items: [
    "id",
    "project_id",
    "brand_id",
    "title",
    "category",
    "severity",
    "summary",
    "source_url",
    "occurred_at",
    "status",
    "human_locked",
    "citations_json",
    "created_by",
    "created_at",
    "updated_at",
  ],
  swipe_boards: [
    "id",
    "project_id",
    "name",
    "description",
    "created_at",
    "updated_at",
  ],
  swipe_board_items: [
    "id",
    "board_id",
    "project_id",
    "brand_id",
    "item_type",
    "ref_id",
    "title",
    "notes",
    "thumbnail_url",
    "source_url",
    "tags_json",
    "position",
    "created_at",
  ],
  cached_media_assets: [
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
  workspace_media_settings: [
    "id",
    "channel_video_policies_json",
    "max_cache_mb",
    "updated_at",
  ],
  fee_schedules: [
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
  tarif_pdf_watches: [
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
  fee_schedule_snapshots: [
    "id",
    "fee_schedule_id",
    "project_id",
    "brand_id",
    "captured_at",
    "source_type",
    "source_pdf_sha256",
    "fees_json",
  ],
  client_pool_estimates: [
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
};

const SQLITE_SPACE_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;
const STRICT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deterministicUuid(seed: string): string {
  const hex = crypto.createHash("sha256").update(seed, "utf8").digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

function getSqliteTableNames(sqlite: Database.Database): Set<string> {
  const rows = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function getSqliteTableColumns(
  sqlite: Database.Database,
  tableName: string,
): Set<string> {
  if (!/^[a-z0-9_]+$/i.test(tableName)) {
    throw new MigrationError(
      "LINEAGE_ERROR",
      `Refusing PRAGMA table_info on invalid table name "${tableName}".`,
    );
  }
  const rows = sqlite
    .prepare(`PRAGMA table_info("${tableName}")`)
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function assertTableColumnsPresent(
  sqlite: Database.Database,
  tableName: string,
): void {
  const required = REQUIRED_COLUMNS_BY_TABLE[tableName];
  if (!required) return;
  const actual = getSqliteTableColumns(sqlite, tableName);
  const missing = required.filter((col) => !actual.has(col));
  if (missing.length > 0) {
    throw new MigrationError(
      "LINEAGE_ERROR",
      `Table "${tableName}" is missing required columns for its lineage: ${missing.join(", ")}.`,
      { tableName, missingColumns: missing },
    );
  }
}

/**
 * Inspects `sqlite_master`, `PRAGMA table_info(...)`, and `schema_migrations`
 * strictly read-only, reconciling the migration ledger against the complete
 * required table & column sets for each documented lineage (`v7`, `v8_f1a`,
 * `v8_b4`, `m0_v9_plus`). Rejects partial or contradictory schemas fail-closed
 * with `LINEAGE_ERROR` (P0.6).
 */
export function inspectSqliteLineage(
  sqlite: Database.Database,
): SqliteLineageReport {
  const presentTableSet = getSqliteTableNames(sqlite);
  const presentTables = [...presentTableSet].sort();

  const missingCoreTables = CORE_V7_REQUIRED_TABLES.filter(
    (t) => !presentTableSet.has(t),
  );
  if (missingCoreTables.length > 0) {
    throw new MigrationError(
      "LINEAGE_ERROR",
      `Source SQLite snapshot is missing required core v7 tables: ${missingCoreTables.join(", ")}.`,
      { missingCoreTables, presentTables },
    );
  }

  for (const coreTable of CORE_V7_REQUIRED_TABLES) {
    assertTableColumnsPresent(sqlite, coreTable);
  }

  let recordedMigrations: Array<{
    version: number;
    name: string;
    appliedAt: string;
  }> = [];
  if (presentTableSet.has("schema_migrations")) {
    const rawMigs = sqlite
      .prepare(
        "SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC",
      )
      .all() as Array<{ version: number; name: string; applied_at: string }>;
    recordedMigrations = rawMigs.map((m) => ({
      version: Number(m.version),
      name: String(m.name),
      appliedAt: String(m.applied_at),
    }));
  }

  const highestMigrationVersion =
    recordedMigrations.length > 0
      ? Math.max(...recordedMigrations.map((m) => m.version))
      : null;

  const presentF1aTables = F1A_OPTIONAL_TABLES.filter((t) =>
    presentTableSet.has(t),
  );
  const missingF1aTables = F1A_OPTIONAL_TABLES.filter(
    (t) => !presentTableSet.has(t),
  );
  const presentB4Tables = B4_OPTIONAL_TABLES.filter((t) =>
    presentTableSet.has(t),
  );
  const missingB4Tables = B4_OPTIONAL_TABLES.filter(
    (t) => !presentTableSet.has(t),
  );

  const campaignCols = getSqliteTableColumns(sqlite, "campaigns");
  const presentF1aCampaignCols = F1A_CAMPAIGN_COLUMNS.filter((c) =>
    campaignCols.has(c),
  );
  const missingF1aCampaignColumns = F1A_CAMPAIGN_COLUMNS.filter(
    (c) => !campaignCols.has(c),
  );

  // Reject partial F1A or partial B4 physical schemas (never silently downgrade!)
  const hasAnyF1a =
    presentF1aTables.length > 0 || presentF1aCampaignCols.length > 0;
  const hasAllF1a =
    missingF1aTables.length === 0 && missingF1aCampaignColumns.length === 0;
  if (hasAnyF1a && !hasAllF1a) {
    throw new MigrationError(
      "LINEAGE_ERROR",
      `Partial/corrupted F1A schema detected: missing tables=[${missingF1aTables.join(", ")}], missing campaigns columns=[${missingF1aCampaignColumns.join(", ")}].`,
      { missingF1aTables, missingF1aCampaignColumns },
    );
  }

  const hasAnyB4 = presentB4Tables.length > 0;
  const hasAllB4 = missingB4Tables.length === 0;
  if (hasAnyB4 && !hasAllB4) {
    throw new MigrationError(
      "LINEAGE_ERROR",
      `Partial/corrupted B4 schema detected: missing tables=[${missingB4Tables.join(", ")}].`,
      { missingB4Tables, presentB4Tables },
    );
  }

  for (const t of presentF1aTables) {
    assertTableColumnsPresent(sqlite, t);
  }
  for (const t of presentB4Tables) {
    assertTableColumnsPresent(sqlite, t);
  }

  let lineage: SqliteSchemaLineage;
  if (hasAllF1a && hasAllB4) {
    lineage = "m0_v9_plus";
  } else if (hasAllF1a && !hasAllB4) {
    lineage = "v8_f1a";
  } else if (!hasAllF1a && hasAllB4) {
    lineage = "v8_b4";
  } else {
    lineage = "v7";
  }

  // Reconcile schema_migrations ledger against physical schema (P0.6)
  if (recordedMigrations.length > 0) {
    const migNames = new Set(recordedMigrations.map((m) => m.name));
    const v8Entry = recordedMigrations.find((m) => m.version === 8);
    const v9Entry = recordedMigrations.find((m) => m.version === 9);

    if (
      v8Entry &&
      v8Entry.name !== F1A_MIGRATION_NAME &&
      v8Entry.name !== B4_LEGACY_MIGRATION_NAME
    ) {
      throw new MigrationError(
        "LINEAGE_ERROR",
        `Unexpected migration ledger entry at version 8: "${v8Entry.name}".`,
        { v8Entry },
      );
    }
    if (v9Entry && v9Entry.name !== B4_MIGRATION_NAME) {
      throw new MigrationError(
        "LINEAGE_ERROR",
        `Unexpected migration ledger entry at version 9: "${v9Entry.name}".`,
        { v9Entry },
      );
    }
    if (v8Entry?.name === B4_LEGACY_MIGRATION_NAME && v9Entry) {
      throw new MigrationError(
        "LINEAGE_ERROR",
        `Contradictory migration ledger: both legacy v8 "${v8Entry.name}" and v9 "${v9Entry.name}" recorded.`,
        { recordedMigrations },
      );
    }

    const ledgerClaimsF1a =
      migNames.has(F1A_MIGRATION_NAME) ||
      (highestMigrationVersion !== null && highestMigrationVersion >= 9);
    const ledgerClaimsB4 =
      migNames.has(B4_MIGRATION_NAME) ||
      migNames.has(B4_LEGACY_MIGRATION_NAME) ||
      (highestMigrationVersion !== null && highestMigrationVersion >= 9);

    if (ledgerClaimsF1a && !hasAllF1a) {
      throw new MigrationError(
        "LINEAGE_ERROR",
        `Contradictory schema: schema_migrations ledger claims F1A (highest v${String(highestMigrationVersion)}), but F1A tables/columns are missing.`,
        { recordedMigrations, missingF1aTables, missingF1aCampaignColumns },
      );
    }
    if (ledgerClaimsB4 && !hasAllB4) {
      throw new MigrationError(
        "LINEAGE_ERROR",
        `Contradictory schema: schema_migrations ledger claims B4 (highest v${String(highestMigrationVersion)}), but B4 tables are missing.`,
        { recordedMigrations, missingB4Tables },
      );
    }
    if (!ledgerClaimsF1a && hasAllF1a) {
      throw new MigrationError(
        "LINEAGE_ERROR",
        `Contradictory schema: F1A tables/columns exist physically, but schema_migrations ledger (highest v${String(highestMigrationVersion)}) does not record ${F1A_MIGRATION_NAME}.`,
        { recordedMigrations, lineage },
      );
    }
    if (!ledgerClaimsB4 && hasAllB4) {
      throw new MigrationError(
        "LINEAGE_ERROR",
        `Contradictory schema: B4 tables exist physically, but schema_migrations ledger (highest v${String(highestMigrationVersion)}) does not record B4 migration.`,
        { recordedMigrations, lineage },
      );
    }
  }

  const missingOptionalTables = [...missingF1aTables, ...missingB4Tables];
  const warnings: string[] = [];
  if (missingOptionalTables.length > 0) {
    warnings.push(
      `Detected ${lineage} lineage; optional tables absent in source SQLite: ${missingOptionalTables.join(", ")}.`,
    );
  }
  if (missingF1aCampaignColumns.length > 0) {
    warnings.push(
      `campaigns table is missing F1A columns (${missingF1aCampaignColumns.join(", ")}); defaults will be backfilled per Rev 2.1 §5.2.`,
    );
  }

  let hasMediaSettingsRows = false;
  if (presentTableSet.has("workspace_media_settings")) {
    const row = sqlite
      .prepare("SELECT COUNT(*) AS cnt FROM workspace_media_settings")
      .get() as { cnt: number } | undefined;
    hasMediaSettingsRows = Number(row?.cnt ?? 0) > 0;
  }

  const willSeedDefaultMediaSettings = !hasMediaSettingsRows;
  if (willSeedDefaultMediaSettings) {
    warnings.push(
      "workspace_media_settings is absent or empty; default workspace_media_settings row will be seeded for target workspace.",
    );
  }

  return {
    lineage,
    highestMigrationVersion,
    recordedMigrations,
    presentTables,
    missingOptionalTables,
    missingF1aCampaignColumns,
    hasLegacyPaidOperationAttempts: presentTableSet.has(
      "paid_operation_attempts",
    ),
    willSeedDefaultMediaSettings,
    warnings,
  };
}

export function normalizeTimestampToDate(
  raw: unknown,
  fieldLabel: string,
): Date {
  if (raw instanceof Date) {
    return new Date(toCanonicalUtcMsIso(raw));
  }
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return new Date(toCanonicalUtcMsIso(raw));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new MigrationError(
        "DATA_INTEGRITY_ERROR",
        `Empty timestamp string encountered for ${fieldLabel}.`,
      );
    }
    const candidate = SQLITE_SPACE_TIMESTAMP_RE.test(trimmed)
      ? `${trimmed.replace(" ", "T")}Z`
      : trimmed;
    try {
      return new Date(toCanonicalUtcMsIso(candidate));
    } catch (err) {
      throw new MigrationError(
        "DATA_INTEGRITY_ERROR",
        `Invalid timestamp "${trimmed}" encountered for ${fieldLabel}.`,
        { fieldLabel, rawValue: trimmed },
        { cause: err },
      );
    }
  }
  throw new MigrationError(
    "DATA_INTEGRITY_ERROR",
    `Missing or non-timestamp value encountered for ${fieldLabel}.`,
    { fieldLabel, rawValue: raw },
  );
}

export function normalizeNullableTimestampToDate(
  raw: unknown,
  fieldLabel: string,
): Date | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && raw.trim().length === 0) return null;
  return normalizeTimestampToDate(raw, fieldLabel);
}

export function normalizeSqliteBoolean(
  raw: unknown,
  defaultValue: boolean,
  fieldLabel: string,
): boolean {
  if (raw === null || raw === undefined) return defaultValue;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") {
    if (raw === 0) return false;
    if (raw === 1) return true;
  }
  if (typeof raw === "string") {
    const lowered = raw.trim().toLowerCase();
    if (lowered === "0" || lowered === "false") return false;
    if (lowered === "1" || lowered === "true") return true;
  }
  throw new MigrationError(
    "DATA_INTEGRITY_ERROR",
    `Invalid SQLite boolean value "${String(raw)}" for ${fieldLabel}.`,
    { fieldLabel, rawValue: raw },
  );
}

/**
 * Preserves B4 tri-state nullable boolean (`0 -> false`, `1 -> true`, `NULL -> null`).
 */
export function normalizeNullableSqliteBoolean(
  raw: unknown,
  fieldLabel: string,
): boolean | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && raw.trim().length === 0) return null;
  return normalizeSqliteBoolean(raw, false, fieldLabel);
}

function parseStrictJsonRaw(raw: unknown, fieldLabel: string): unknown {
  if (typeof raw !== "string") {
    throw new MigrationError(
      "DATA_INTEGRITY_ERROR",
      `Expected JSON text string for ${fieldLabel}, got ${typeof raw}.`,
      { fieldLabel },
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new MigrationError(
      "DATA_INTEGRITY_ERROR",
      `Empty JSON text encountered for ${fieldLabel}.`,
      { fieldLabel },
    );
  }
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    throw new MigrationError(
      "DATA_INTEGRITY_ERROR",
      `Malformed JSON in ${fieldLabel}: ${err instanceof Error ? err.message : String(err)}`,
      { fieldLabel },
      { cause: err },
    );
  }
}

function parseStrictJsonArray<T = unknown>(
  raw: unknown,
  fieldLabel: string,
  options: {
    allowAbsent?: boolean;
    itemCheck?: (item: unknown) => boolean;
  } = {},
): T[] {
  if (options.allowAbsent && (raw === undefined || raw === null)) {
    return [];
  }
  const parsed = parseStrictJsonRaw(raw, fieldLabel);
  if (!Array.isArray(parsed)) {
    throw new MigrationError(
      "DATA_INTEGRITY_ERROR",
      `Invalid JSON shape for ${fieldLabel}: expected JSON array, got ${parsed === null ? "null" : typeof parsed}.`,
      { fieldLabel },
    );
  }
  if (options.itemCheck) {
    for (let i = 0; i < parsed.length; i += 1) {
      if (!options.itemCheck(parsed[i])) {
        throw new MigrationError(
          "DATA_INTEGRITY_ERROR",
          `Invalid element type at ${fieldLabel}[${i}].`,
          { fieldLabel, index: i },
        );
      }
    }
  }
  return parsed as T[];
}

function parseStrictStringArray(raw: unknown, fieldLabel: string): string[] {
  return parseStrictJsonArray<string>(raw, fieldLabel, {
    itemCheck: (item) => typeof item === "string",
  });
}

function parseStrictJsonObject(
  raw: unknown,
  fieldLabel: string,
): Record<string, unknown> {
  const parsed = parseStrictJsonRaw(raw, fieldLabel);
  if (!isPlainRecord(parsed)) {
    throw new MigrationError(
      "DATA_INTEGRITY_ERROR",
      `Invalid JSON shape for ${fieldLabel}: expected JSON object, got ${Array.isArray(parsed) ? "array" : parsed === null ? "null" : typeof parsed}.`,
      { fieldLabel },
    );
  }
  return parsed;
}

function parseStrictBooleanMap(
  raw: unknown,
  fieldLabel: string,
): Record<string, boolean> {
  const obj = parseStrictJsonObject(raw, fieldLabel);
  const out: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== "boolean") {
      throw new MigrationError(
        "DATA_INTEGRITY_ERROR",
        `Invalid boolean map entry at ${fieldLabel}.${k}: expected boolean, got ${typeof v}.`,
        { fieldLabel, key: k },
      );
    }
    out[k] = v;
  }
  return out;
}

function parseStrictNullableJsonObject(
  raw: unknown,
  fieldLabel: string,
): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && raw.trim().length === 0) return null;
  return parseStrictJsonObject(raw, fieldLabel);
}

function asNullableString(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  return String(raw);
}

function asNullableNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function asNullableInt(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const num = Number(raw);
  return Number.isFinite(num) ? Math.trunc(num) : null;
}

export interface NormalizedCaptureRow {
  row: typeof manualCaptures.$inferInsert;
  sourceStoredRelPath: string;
  legacyContentSha256: string | null;
}

export interface NormalizedCachedMediaRow {
  row: typeof cachedMediaAssets.$inferInsert;
  sourceLocalRelPath: string;
  requiresBlob: boolean;
}

export interface NormalizedFeeScheduleSnapshotRow {
  legacyRowid: number;
  row: typeof feeScheduleSnapshots.$inferInsert;
}

export interface NormalizedSqliteDataset {
  workspaceId: string;
  cutoverAt: Date;
  lineage: SqliteLineageReport;
  warnings: string[];
  expiredUnconsumedApprovalTokens: number;
  synthesizedPaidOperationAttempts: number;
  folders: Array<typeof folders.$inferInsert>;
  projects: Array<typeof projects.$inferInsert>;
  projectBrands: Array<typeof projectBrands.$inferInsert>;
  runs: Array<typeof runs.$inferInsert>;
  observations: Array<typeof observations.$inferInsert>;
  collectorCache: Array<typeof collectorCache.$inferInsert>;
  connectorSecrets: Array<typeof connectorSecrets.$inferInsert>;
  approvalTokens: Array<typeof approvalTokens.$inferInsert>;
  paidOperationAttempts: Array<typeof paidOperationAttempts.$inferInsert>;
  paidOperations: Array<typeof paidOperations.$inferInsert>;
  brandProfiles: Array<typeof brandProfiles.$inferInsert>;
  brandSearchSnippets: Array<typeof brandSearchSnippets.$inferInsert>;
  brandingDrafts: Array<typeof brandingDrafts.$inferInsert>;
  offers: Array<typeof offers.$inferInsert>;
  priceChartItems: Array<typeof priceChartItems.$inferInsert>;
  campaigns: Array<typeof campaigns.$inferInsert>;
  offerCampaigns: Array<typeof offerCampaigns.$inferInsert>;
  manualCaptures: NormalizedCaptureRow[];
  externalCommsItems: Array<typeof externalCommsItems.$inferInsert>;
  securityIncidentsItems: Array<typeof securityIncidentsItems.$inferInsert>;
  swipeBoards: Array<typeof swipeBoards.$inferInsert>;
  swipeBoardItems: Array<typeof swipeBoardItems.$inferInsert>;
  workspaceMediaSettings: Array<typeof workspaceMediaSettings.$inferInsert>;
  cachedMediaAssets: NormalizedCachedMediaRow[];
  feeSchedules: Array<typeof feeSchedules.$inferInsert>;
  tarifPdfWatches: Array<typeof tarifPdfWatches.$inferInsert>;
  feeScheduleSnapshots: NormalizedFeeScheduleSnapshotRow[];
  clientPoolEstimates: Array<typeof clientPoolEstimates.$inferInsert>;
  counts: TableCountMap;
}

export function createEmptyTableCountMap(): TableCountMap {
  const map = {} as TableCountMap;
  for (const table of MIGRATED_DOMAIN_TABLES) {
    map[table] = 0;
  }
  return map;
}

const VALID_PAID_OP_STATUSES = new Set([
  "in_flight",
  "completed",
  "uncertain",
  "failed_not_charged",
]);

const VALID_ATTEMPT_STATUSES = new Set([
  "reserved",
  "dispatching",
  "completed",
  "uncertain",
  "failed_not_charged",
]);

function mapPaidOpStatusToAttemptStatus(
  opStatus: string,
): "dispatching" | "completed" | "uncertain" | "failed_not_charged" {
  switch (opStatus) {
    case "in_flight":
      return "dispatching";
    case "completed":
      return "completed";
    case "uncertain":
      return "uncertain";
    case "failed_not_charged":
      return "failed_not_charged";
    default:
      throw new MigrationError(
        "DATA_INTEGRITY_ERROR",
        `Unsupported paid_operations.status value "${opStatus}".`,
      );
  }
}

/**
 * Validates strict compatibility between a `paid_operations` row status and its
 * referenced `paid_operation_attempts` row (P0.7). Prevents M2c reconciliation
 * from downgrading a migrated `uncertain` operation to `failed_not_charged`.
 */
function assertPaidOpAttemptCompatibility(params: {
  operationKey: string;
  opStatus: string;
  attempt: typeof paidOperationAttempts.$inferInsert;
}): void {
  const { operationKey, opStatus, attempt } = params;

  if (attempt.operationKey !== operationKey) {
    throw new MigrationError(
      "DATA_INTEGRITY_ERROR",
      `paid_operations(${operationKey}).last_attempt_id="${attempt.id}" belongs to different operation_key="${attempt.operationKey}".`,
      {
        operationKey,
        attemptId: attempt.id,
        attemptOpKey: attempt.operationKey,
      },
    );
  }

  if (opStatus === "uncertain") {
    const validForUncertain =
      attempt.status === "uncertain" ||
      (attempt.status === "dispatching" && attempt.dispatchedAt !== null);
    if (!validForUncertain) {
      throw new MigrationError(
        "DATA_INTEGRITY_ERROR",
        `Incompatible paid attempt pairing for uncertain paid_operations(${operationKey}): attempt(${attempt.id}) has status="${attempt.status}", dispatchedAt=${String(attempt.dispatchedAt)}.`,
        { operationKey, attemptId: attempt.id, attemptStatus: attempt.status },
      );
    }
    return;
  }

  if (opStatus === "in_flight") {
    if (attempt.status !== "reserved" && attempt.status !== "dispatching") {
      throw new MigrationError(
        "DATA_INTEGRITY_ERROR",
        `Incompatible paid attempt pairing for in_flight paid_operations(${operationKey}): attempt(${attempt.id}) has status="${attempt.status}".`,
        { operationKey, attemptId: attempt.id, attemptStatus: attempt.status },
      );
    }
    return;
  }

  if (opStatus === "completed" && attempt.status !== "completed") {
    throw new MigrationError(
      "DATA_INTEGRITY_ERROR",
      `Incompatible paid attempt pairing for completed paid_operations(${operationKey}): attempt(${attempt.id}) has status="${attempt.status}".`,
      { operationKey, attemptId: attempt.id, attemptStatus: attempt.status },
    );
  }

  if (
    opStatus === "failed_not_charged" &&
    attempt.status !== "failed_not_charged"
  ) {
    throw new MigrationError(
      "DATA_INTEGRITY_ERROR",
      `Incompatible paid attempt pairing for failed_not_charged paid_operations(${operationKey}): attempt(${attempt.id}) has status="${attempt.status}".`,
      { operationKey, attemptId: attempt.id, attemptStatus: attempt.status },
    );
  }
}

/**
 * Extracts and normalizes all domain tables from a readonly SQLite snapshot
 * into strict Postgres 16 insert payloads, enforcing:
 * - Strict lineage/ledger reconciliation (P0.6)
 * - Fail-closed JSON parsing & shape checks (P0.6)
 * - Composite FK ownership & referential integrity
 * - Strict paid attempt UUID, ownership & state compatibility validation (P0.7)
 * - Accurate historical billing on synthesized attempts (P0.8 — never fabricating
 *   confirmed charges from quoted `approval_tokens.unit_price_micro`)
 * - Legacy vault `key_version = 0` preservation
 * - Expired unconsumed v1 `approval_tokens` with verbatim `text` `uncached_targets_json`
 * - Tri-state B4 booleans & `rowid ASC` snapshot ordering
 * - Conservative preservation of legacy `branding_drafts.base_snapshot_fingerprint` (P1.7)
 */
export function extractAndNormalizeSqliteDataset(
  sqlite: Database.Database,
  options: {
    workspaceId: string;
    cutoverAt?: Date;
  },
): NormalizedSqliteDataset {
  const workspaceId = assertWorkspaceId(options.workspaceId);
  const cutoverAt = options.cutoverAt
    ? new Date(toCanonicalUtcMsIso(options.cutoverAt))
    : new Date(toCanonicalUtcMsIso(new Date()));
  const lineage = inspectSqliteLineage(sqlite);
  const presentTables = new Set(lineage.presentTables);
  const warnings: string[] = [...lineage.warnings];
  const f1aCampaignColsAbsent = lineage.missingF1aCampaignColumns.length > 0;

  const selectAll = (table: string): Array<Record<string, unknown>> => {
    if (!presentTables.has(table)) return [];
    return sqlite.prepare(`SELECT * FROM "${table}"`).all() as Array<
      Record<string, unknown>
    >;
  };

  // 1. folders
  const folderIds = new Set<string>();
  const normalizedFolders: Array<typeof folders.$inferInsert> = selectAll(
    "folders",
  ).map((r) => {
    const id = String(r.id);
    if (folderIds.has(id)) {
      throw new MigrationError(
        "CONFLICT_ERROR",
        `Duplicate folders.id "${id}" in source SQLite.`,
      );
    }
    folderIds.add(id);
    return {
      id,
      workspaceId,
      name: String(r.name),
      position: Number(r.position ?? 0),
      createdAt: normalizeTimestampToDate(
        r.created_at,
        `folders(${id}).created_at`,
      ),
    };
  });

  // 2. projects
  const projectIds = new Set<string>();
  const normalizedProjects: Array<typeof projects.$inferInsert> = selectAll(
    "projects",
  ).map((r) => {
    const id = String(r.id);
    const folderId = asNullableString(r.folder_id);
    if (folderId !== null && !folderIds.has(folderId)) {
      throw new MigrationError(
        "CONFLICT_ERROR",
        `Orphan projects(${id}).folder_id "${folderId}" does not reference any migrated folder.`,
      );
    }
    projectIds.add(id);
    return {
      id,
      workspaceId,
      folderId,
      name: String(r.name),
      description: String(r.description ?? ""),
      country: String(r.country ?? "FR"),
      presetId: asNullableString(r.preset_id),
      createdAt: normalizeTimestampToDate(
        r.created_at,
        `projects(${id}).created_at`,
      ),
      updatedAt: normalizeTimestampToDate(
        r.updated_at,
        `projects(${id}).updated_at`,
      ),
    };
  });

  // 3. project_brands
  const brandProjectMap = new Map<string, string>();
  const brandMetaPageIdMap = new Map<string, string>();
  const normalizedBrands: Array<typeof projectBrands.$inferInsert> = selectAll(
    "project_brands",
  ).map((r) => {
    const id = String(r.id);
    const projectId = String(r.project_id);
    if (!projectIds.has(projectId)) {
      throw new MigrationError(
        "CONFLICT_ERROR",
        `Orphan project_brands(${id}).project_id "${projectId}" does not exist in projects.`,
      );
    }
    brandProjectMap.set(id, projectId);
    const overridesJson = parseStrictJsonObject(
      r.overrides_json,
      `project_brands(${id}).overrides_json`,
    );
    if (
      typeof overridesJson.metaPageId === "string" &&
      overridesJson.metaPageId.trim().length > 0
    ) {
      brandMetaPageIdMap.set(id, overridesJson.metaPageId.trim());
    }
    return {
      id,
      projectId,
      domain: String(r.domain),
      name: String(r.name),
      position: Number(r.position ?? 0),
      aliasesJson: parseStrictStringArray(
        r.aliases_json,
        `project_brands(${id}).aliases_json`,
      ),
      overridesJson,
    };
  });

  // 4. runs
  const runProjectMap = new Map<string, string>();
  const normalizedRuns: Array<typeof runs.$inferInsert> = selectAll("runs").map(
    (r) => {
      const id = String(r.id);
      const projectId = String(r.project_id);
      if (!projectIds.has(projectId)) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan runs(${id}).project_id "${projectId}" does not exist in projects.`,
        );
      }
      runProjectMap.set(id, projectId);
      return {
        id,
        projectId,
        status: String(r.status),
        layerScope: String(r.layer_scope),
        inputsSnapshotJson: parseStrictJsonObject(
          r.inputs_snapshot_json,
          `runs(${id}).inputs_snapshot_json`,
        ),
        quotedCostUsd: Number(r.quoted_cost_usd ?? 0),
        actualCostUsd: asNullableNumber(r.actual_cost_usd),
        costStatus: String(r.cost_status ?? "free"),
        progressJson: parseStrictJsonObject(
          r.progress_json,
          `runs(${id}).progress_json`,
        ),
        revision: Number(r.revision ?? 0),
        startedAt: normalizeTimestampToDate(
          r.started_at,
          `runs(${id}).started_at`,
        ),
        updatedAt: normalizeNullableTimestampToDate(
          r.updated_at,
          `runs(${id}).updated_at`,
        ),
        dispatchedAt: normalizeNullableTimestampToDate(
          r.dispatched_at,
          `runs(${id}).dispatched_at`,
        ),
        completedAt: normalizeNullableTimestampToDate(
          r.completed_at,
          `runs(${id}).completed_at`,
        ),
      };
    },
  );

  // 5. observations (derive project_id from runs & verify brand belongs to same project)
  const seenObservationTaskKeys = new Set<string>();
  const observationsByRunId = new Map<
    string,
    Array<typeof observations.$inferInsert>
  >();
  const normalizedObservations: Array<typeof observations.$inferInsert> =
    selectAll("observations").map((r) => {
      const id = String(r.id);
      const runId = String(r.run_id);
      const brandId = String(r.brand_id);
      const runProjectId = runProjectMap.get(runId);
      if (!runProjectId) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan observations(${id}).run_id "${runId}" does not exist in runs.`,
        );
      }
      const brandProjectId = brandProjectMap.get(brandId);
      if (!brandProjectId) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan observations(${id}).brand_id "${brandId}" does not exist in project_brands.`,
        );
      }
      if (brandProjectId !== runProjectId) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Cross-project mismatch on observations(${id}): run belongs to "${runProjectId}", brand belongs to "${brandProjectId}".`,
        );
      }
      const capability = String(r.capability);
      const provider = String(r.provider);
      const endpoint = String(r.endpoint);
      const taskKey = JSON.stringify([
        runId,
        brandId,
        capability,
        provider,
        endpoint,
      ]);
      if (seenObservationTaskKeys.has(taskKey)) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Duplicate observation task key (${runId}, ${brandId}, ${capability}, ${provider}, ${endpoint}) violates Postgres uq_observations_task_key.`,
        );
      }
      seenObservationTaskKeys.add(taskKey);

      const obsRow: typeof observations.$inferInsert = {
        id,
        projectId: runProjectId,
        runId,
        brandId,
        capability,
        provider,
        endpoint,
        schemaVersion: String(r.schema_version),
        status: String(r.status),
        latencyMs: Number(r.latency_ms ?? 0),
        cached: normalizeSqliteBoolean(
          r.cached,
          false,
          `observations(${id}).cached`,
        ),
        costUsd: Number(r.cost_usd ?? 0),
        evidenceJson: parseStrictJsonObject(
          r.evidence_json,
          `observations(${id}).evidence_json`,
        ),
        typedValueJson: parseStrictJsonObject(
          r.typed_value_json,
          `observations(${id}).typed_value_json`,
        ),
        warningsJson: parseStrictStringArray(
          r.warnings_json,
          `observations(${id}).warnings_json`,
        ),
        linksJson: parseStrictJsonArray(
          r.links_json,
          `observations(${id}).links_json`,
        ),
        errorJson: parseStrictNullableJsonObject(
          r.error_json,
          `observations(${id}).error_json`,
        ),
        fetchedAt: normalizeTimestampToDate(
          r.fetched_at,
          `observations(${id}).fetched_at`,
        ),
      };
      const runObs = observationsByRunId.get(runId) ?? [];
      runObs.push(obsRow);
      observationsByRunId.set(runId, runObs);
      return obsRow;
    });

  // 6. collector_cache
  const normalizedCollectorCache: Array<typeof collectorCache.$inferInsert> =
    selectAll("collector_cache").map((r) => {
      const cacheKey = String(r.cache_key);
      return {
        workspaceId,
        cacheKey,
        capability: String(r.capability),
        provider: String(r.provider),
        domain: String(r.domain),
        payloadJson: parseStrictJsonObject(
          r.payload_json,
          `collector_cache(${cacheKey}).payload_json`,
        ),
        fetchedAt: normalizeTimestampToDate(
          r.fetched_at,
          `collector_cache(${cacheKey}).fetched_at`,
        ),
        expiresAt: normalizeTimestampToDate(
          r.expires_at,
          `collector_cache(${cacheKey}).expires_at`,
        ),
      };
    });

  // 7. connector_secrets (preserve legacy key_version = 0 AAD)
  const normalizedConnectorSecrets: Array<
    typeof connectorSecrets.$inferInsert
  > = selectAll("connector_secrets").map((r) => {
    const secretKey = String(r.secret_key);
    const id =
      typeof r.id === "string" && r.id.trim().length > 0
        ? r.id.trim()
        : deterministicUuid(`perca:mig:secret:${workspaceId}:${secretKey}`);
    return {
      id,
      workspaceId,
      secretKey,
      provider: String(r.provider),
      keyVersion: VAULT_KEY_VERSION_LEGACY,
      wrappedDekB64: null,
      ciphertextB64: String(r.ciphertext_b64),
      ivB64: String(r.iv_b64),
      authTagB64: String(r.auth_tag_b64),
      fingerprintSha256: String(r.fingerprint_sha256),
      hintLast4: String(r.hint_last4),
      lastVerifiedAt: normalizeNullableTimestampToDate(
        r.last_verified_at,
        `connector_secrets(${secretKey}).last_verified_at`,
      ),
      updatedAt: normalizeTimestampToDate(
        r.updated_at,
        `connector_secrets(${secretKey}).updated_at`,
      ),
    };
  });

  // 8. approval_tokens (inputs_hash_version = 1, verbatim text uncached_targets_json, expire all unconsumed)
  let expiredUnconsumedApprovalTokens = 0;
  const approvalTokenMetaMap = new Map<
    string,
    {
      projectId: string;
      unitPriceMicro: number;
      credentialFingerprint: string;
    }
  >();
  const normalizedApprovalTokens: Array<typeof approvalTokens.$inferInsert> =
    selectAll("approval_tokens").map((r) => {
      const tokenId = String(r.token_id);
      const projectId = String(r.project_id);
      if (!projectIds.has(projectId)) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan approval_tokens(${tokenId}).project_id "${projectId}" does not exist in projects.`,
        );
      }
      const originalExpiresAt = normalizeTimestampToDate(
        r.expires_at,
        `approval_tokens(${tokenId}).expires_at`,
      );
      const consumedAt = normalizeNullableTimestampToDate(
        r.consumed_at,
        `approval_tokens(${tokenId}).consumed_at`,
      );

      let effectiveExpiresAt = originalExpiresAt;
      if (consumedAt === null) {
        if (originalExpiresAt.getTime() > cutoverAt.getTime()) {
          effectiveExpiresAt = new Date(cutoverAt.getTime());
        }
        expiredUnconsumedApprovalTokens += 1;
      }

      const unitPriceMicro = Math.trunc(Number(r.unit_price_micro ?? 0));
      const credentialFingerprint = String(r.credential_fingerprint);
      approvalTokenMetaMap.set(tokenId, {
        projectId,
        unitPriceMicro,
        credentialFingerprint,
      });

      const createdAt =
        r.created_at !== undefined && r.created_at !== null
          ? normalizeTimestampToDate(
              r.created_at,
              `approval_tokens(${tokenId}).created_at`,
            )
          : (consumedAt ?? originalExpiresAt);

      // Verbatim text — NEVER JSON.parse/re-stringify into jsonb!
      const uncachedTargetsJson =
        r.uncached_targets_json === null ||
        r.uncached_targets_json === undefined
          ? "[]"
          : String(r.uncached_targets_json);

      return {
        tokenId,
        workspaceId,
        projectId,
        endpoint: String(r.endpoint),
        inputsHash: String(r.inputs_hash),
        inputsHashVersion: 1,
        credentialFingerprint,
        quotedTotalUsd: Number(r.quoted_total_usd),
        unitPriceMicro,
        uncachedTargetsJson,
        expiresAt: effectiveExpiresAt,
        consumedAt,
        createdAt,
      };
    });

  // 9 & 9b. paid_operation_attempts + paid_operations (P0.7 strict ownership/UUID/state + P0.8 accurate historical billing)
  const normalizedPaidAttempts: Array<
    typeof paidOperationAttempts.$inferInsert
  > = [];
  const existingAttemptById = new Map<
    string,
    typeof paidOperationAttempts.$inferInsert
  >();
  const existingAttemptIdsByOpKey = new Map<string, string[]>();

  if (presentTables.has("paid_operation_attempts")) {
    for (const r of selectAll("paid_operation_attempts")) {
      const id = String(r.id);
      const operationKey = String(r.operation_key);
      const status = String(r.status);
      if (!VALID_ATTEMPT_STATUSES.has(status)) {
        throw new MigrationError(
          "DATA_INTEGRITY_ERROR",
          `Invalid paid_operation_attempts(${id}).status "${status}".`,
        );
      }

      // P0.7: Strict UUID validation on existing owner_generation_token (never silently fabricate!)
      const rawOwnerGen =
        typeof r.owner_generation_token === "string"
          ? r.owner_generation_token.trim()
          : "";
      if (!STRICT_UUID_RE.test(rawOwnerGen)) {
        throw new MigrationError(
          "DATA_INTEGRITY_ERROR",
          `paid_operation_attempts(${id}) has missing or invalid UUID owner_generation_token "${rawOwnerGen}".`,
          { attemptId: id, operationKey },
        );
      }

      const dispatchedAt = normalizeNullableTimestampToDate(
        r.dispatched_at,
        `paid_operation_attempts(${id}).dispatched_at`,
      );
      if (status === "reserved" && dispatchedAt !== null) {
        throw new MigrationError(
          "DATA_INTEGRITY_ERROR",
          `paid_operation_attempts(${id}) has status="reserved" but non-null dispatched_at.`,
          { attemptId: id, operationKey },
        );
      }
      if (status === "dispatching" && dispatchedAt === null) {
        throw new MigrationError(
          "DATA_INTEGRITY_ERROR",
          `paid_operation_attempts(${id}) has status="dispatching" but null dispatched_at.`,
          { attemptId: id, operationKey },
        );
      }

      const rawRunId = asNullableString(r.run_id);
      const rawProjectId = asNullableString(r.project_id);
      let resolvedRunId: string | null = null;
      let resolvedProjectId: string | null = null;
      const runProjectIdForAttempt =
        rawRunId !== null ? runProjectMap.get(rawRunId) : undefined;
      if (rawRunId !== null && runProjectIdForAttempt !== undefined) {
        resolvedRunId = rawRunId;
        resolvedProjectId = runProjectIdForAttempt;
      } else if (rawProjectId !== null && projectIds.has(rawProjectId)) {
        resolvedProjectId = rawProjectId;
      }

      const attemptRow: typeof paidOperationAttempts.$inferInsert = {
        id,
        workspaceId,
        operationKey,
        approvalTokenId: String(r.approval_token_id),
        projectId: resolvedProjectId,
        runId: resolvedRunId,
        pgBossJobId: asNullableString(r.pg_boss_job_id),
        ownerGenerationToken: rawOwnerGen,
        status,
        idempotencyKey: String(r.idempotency_key),
        unitPriceMicro: Math.trunc(Number(r.unit_price_micro ?? 0)),
        credentialFingerprint: String(
          r.credential_fingerprint ?? "legacy-unknown",
        ),
        reservedAt: normalizeTimestampToDate(
          r.reserved_at,
          `paid_operation_attempts(${id}).reserved_at`,
        ),
        dispatchedAt,
        completedAt: normalizeNullableTimestampToDate(
          r.completed_at,
          `paid_operation_attempts(${id}).completed_at`,
        ),
        leaseExpiresAt: normalizeTimestampToDate(
          r.lease_expires_at,
          `paid_operation_attempts(${id}).lease_expires_at`,
        ),
        resolutionAuditJson: parseStrictNullableJsonObject(
          r.resolution_audit_json,
          `paid_operation_attempts(${id}).resolution_audit_json`,
        ),
      };

      existingAttemptById.set(id, attemptRow);
      const opAttempts = existingAttemptIdsByOpKey.get(operationKey) ?? [];
      opAttempts.push(id);
      existingAttemptIdsByOpKey.set(operationKey, opAttempts);
      normalizedPaidAttempts.push(attemptRow);
    }
  }

  const rawPaidOps = selectAll("paid_operations");
  // Track how many paid_operations share `(runId, endpoint, metaPageId)` to ensure strict 1:1 attribution
  const runEndpointPageOpCount = new Map<string, number>();
  for (const r of rawPaidOps) {
    const rawRunId = asNullableString(r.run_id);
    if (rawRunId) {
      const key = `${rawRunId}::${String(r.endpoint)}::${String(r.meta_page_id).trim()}`;
      runEndpointPageOpCount.set(
        key,
        (runEndpointPageOpCount.get(key) ?? 0) + 1,
      );
    }
  }

  let synthesizedPaidOperationAttempts = 0;
  const normalizedPaidOperations: Array<typeof paidOperations.$inferInsert> =
    rawPaidOps.map((r) => {
      const operationKey = String(r.operation_key);
      const status = String(r.status);
      if (!VALID_PAID_OP_STATUSES.has(status)) {
        throw new MigrationError(
          "DATA_INTEGRITY_ERROR",
          `Invalid paid_operations(${operationKey}).status "${status}".`,
        );
      }

      const rawRunId = asNullableString(r.run_id);
      const rawProjectId = asNullableString(r.project_id);
      const approvalTokenId = asNullableString(r.approval_token_id);

      let resolvedRunId: string | null = null;
      let resolvedProjectId: string | null = null;
      let orphanedLegacyRunId: string | null = null;

      if (rawRunId !== null) {
        const runProject = runProjectMap.get(rawRunId);
        if (runProject) {
          resolvedRunId = rawRunId;
          resolvedProjectId = runProject;
        } else {
          orphanedLegacyRunId = rawRunId;
          warnings.push(
            `paid_operations(${operationKey}) referenced deleted run_id "${rawRunId}"; preserved audit row with project_id=NULL, run_id=NULL.`,
          );
        }
      } else if (rawProjectId !== null && projectIds.has(rawProjectId)) {
        resolvedProjectId = rawProjectId;
      }

      const startedAt = normalizeTimestampToDate(
        r.started_at,
        `paid_operations(${operationKey}).started_at`,
      );
      const updatedAt = normalizeTimestampToDate(
        r.updated_at,
        `paid_operations(${operationKey}).updated_at`,
      );
      const expiresAt = normalizeTimestampToDate(
        r.expires_at,
        `paid_operations(${operationKey}).expires_at`,
      );

      const baseAudit = parseStrictNullableJsonObject(
        r.resolution_audit_json,
        `paid_operations(${operationKey}).resolution_audit_json`,
      );
      const resolutionAuditJson: Record<string, unknown> = {
        ...(baseAudit ?? {}),
        migratedFromSqlite: true,
        ...(orphanedLegacyRunId ? { orphanedLegacyRunId } : {}),
      };

      const rawLastAttemptId = asNullableString(r.last_attempt_id);
      const existingOpAttemptIds =
        existingAttemptIdsByOpKey.get(operationKey) ?? [];
      let lastAttemptId: string;

      if (rawLastAttemptId !== null) {
        // P0.7: Strict ownership & compatibility validation (never silently clear or fall back!)
        const linkedAttempt = existingAttemptById.get(rawLastAttemptId);
        if (!linkedAttempt) {
          throw new MigrationError(
            "DATA_INTEGRITY_ERROR",
            `paid_operations(${operationKey}).last_attempt_id="${rawLastAttemptId}" does not exist in paid_operation_attempts.`,
            { operationKey, lastAttemptId: rawLastAttemptId },
          );
        }
        assertPaidOpAttemptCompatibility({
          operationKey,
          opStatus: status,
          attempt: linkedAttempt,
        });
        lastAttemptId = linkedAttempt.id;
      } else if (existingOpAttemptIds.length > 0) {
        // P0.7: Do NOT perform an unordered fallback pick when attempts exist without last_attempt_id!
        throw new MigrationError(
          "DATA_INTEGRITY_ERROR",
          `paid_operations(${operationKey}) has null last_attempt_id despite ${existingOpAttemptIds.length} existing paid_operation_attempts rows; refusing unordered fallback pick.`,
          { operationKey, candidateAttemptIds: existingOpAttemptIds },
        );
      } else {
        // Legacy SQLite had no paid_operation_attempts table -> synthesize cleanly with P0.8 accurate historical billing!
        const synthesizedId = `mig-attempt-${crypto
          .createHash("sha256")
          .update(`${workspaceId}:${operationKey}`)
          .digest("hex")
          .slice(0, 24)}`;
        const tokenMeta = approvalTokenId
          ? approvalTokenMetaMap.get(approvalTokenId)
          : undefined;
        const attemptStatus = mapPaidOpStatusToAttemptStatus(status);

        let actualCostMicro: number | null = null;
        let billingEvidenceSource:
          | "observation_provider_header"
          | "not_charged"
          | "unknown" = "unknown";

        if (attemptStatus === "failed_not_charged") {
          actualCostMicro = 0;
          billingEvidenceSource = "not_charged";
        } else if (attemptStatus === "completed" && resolvedRunId) {
          // P0.3 / P0.8: Correlate confirmed billing ONLY via exact matching legacy
          // observations carrying `costSource = "provider_header"` (legacy
          // `src/lib/treg/connector.ts:2357`). NEVER infer from `runs.actual_cost_usd`
          // or quoted `approval_tokens.unit_price_micro` because legacy `paid_operations`
          // rows were overwritten on reuse!
          const endpointStr = String(r.endpoint);
          const idempotencyKeyStr = String(r.idempotency_key);
          const metaPageIdStr = String(r.meta_page_id).trim();
          const countryUpper = String(r.country).trim().toUpperCase();

          const providerHeaderObs = (
            observationsByRunId.get(resolvedRunId) ?? []
          ).filter((o) => {
            if (o.endpoint !== endpointStr || o.cached) return false;
            const ev = (o.evidenceJson ?? {}) as Record<string, unknown>;
            const tv = (o.typedValueJson ?? {}) as Record<string, unknown>;
            const costSource =
              ev.costSource ??
              ev.cost_source ??
              tv.costSource ??
              tv.cost_source;
            const costStatus =
              ev.costStatus ??
              ev.cost_status ??
              tv.costStatus ??
              tv.cost_status;
            return (
              costSource === "provider_header" &&
              (costStatus === undefined || costStatus === "confirmed")
            );
          });

          // Priority 1: exact operationKey match
          let matched = providerHeaderObs.filter((o) => {
            const ev = (o.evidenceJson ?? {}) as Record<string, unknown>;
            return (
              ev.operationKey === operationKey ||
              ev.operation_key === operationKey
            );
          });

          // Priority 2: exact idempotencyKey match
          if (matched.length === 0 && idempotencyKeyStr.length > 0) {
            matched = providerHeaderObs.filter((o) => {
              const ev = (o.evidenceJson ?? {}) as Record<string, unknown>;
              return (
                ev.idempotencyKey === idempotencyKeyStr ||
                ev.idempotency_key === idempotencyKeyStr
              );
            });
          }

          // Priority 3: unambiguous 1:1 `(runId, brandId/metaPageId, endpoint)` match
          if (matched.length === 0 && metaPageIdStr.length > 0) {
            const pageCount =
              runEndpointPageOpCount.get(
                `${resolvedRunId}::${endpointStr}::${metaPageIdStr}`,
              ) ?? 0;
            if (pageCount === 1) {
              matched = providerHeaderObs.filter((o) => {
                const ev = (o.evidenceJson ?? {}) as Record<string, unknown>;
                const tv = (o.typedValueJson ?? {}) as Record<string, unknown>;
                const obsPageId = String(
                  tv.metaPageId ??
                    ev.metaPageId ??
                    ev.meta_page_id ??
                    brandMetaPageIdMap.get(o.brandId) ??
                    "",
                ).trim();
                if (obsPageId !== metaPageIdStr) return false;
                const obsCountry = tv.country ?? ev.country;
                if (
                  typeof obsCountry === "string" &&
                  obsCountry.trim().length > 0 &&
                  obsCountry.trim().toUpperCase() !== countryUpper
                ) {
                  return false;
                }
                return true;
              });
            }
          }

          if (matched.length > 0) {
            const parseStrictCostMicroHeader = (
              raw: unknown,
            ): number | null => {
              if (typeof raw === "number") {
                return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
              }
              if (typeof raw === "string") {
                const trimmed = raw.trim();
                if (!/^\d+$/.test(trimmed)) return null;
                const parsed = Number(trimmed);
                return Number.isSafeInteger(parsed) && parsed >= 0
                  ? parsed
                  : null;
              }
              return null;
            };

            const inspected = matched.map((o) => {
              const ev = (o.evidenceJson ?? {}) as Record<string, unknown>;
              const rawHeader = ev.costMicroHeader ?? ev.cost_micro_header;
              const hasRawHeader =
                rawHeader !== undefined &&
                rawHeader !== null &&
                String(rawHeader).trim().length > 0;
              const parsedHeader = hasRawHeader
                ? parseStrictCostMicroHeader(rawHeader)
                : null;
              const deduplicated =
                ev.deduplicatedAcrossBrands === true ||
                ev.deduplicated_across_brands === true;
              return {
                obs: o,
                hasRawHeader,
                parsedHeader,
                deduplicated,
              };
            });

            const anyMalformedHeader = inspected.some(
              (item) => item.hasRawHeader && item.parsedHeader === null,
            );
            const anyDedup = inspected.some((item) => item.deduplicated);
            const allHaveValidHeader = inspected.every(
              (item) => item.parsedHeader !== null,
            );
            const uniqueHeaders = new Set(
              inspected
                .map((item) => item.parsedHeader)
                .filter((v): v is number => v !== null),
            );

            if (
              !anyMalformedHeader &&
              allHaveValidHeader &&
              uniqueHeaders.size === 1
            ) {
              // All correlated provider_header observations agree on a single exact microdollar header
              const [agreedMicro] = uniqueHeaders;
              if (agreedMicro !== undefined) {
                actualCostMicro = agreedMicro;
                billingEvidenceSource = "observation_provider_header";
              }
            } else if (
              anyMalformedHeader ||
              uniqueHeaders.size > 1 ||
              anyDedup
            ) {
              // Malformed/inconsistent header OR deduplicated alias without consistent costMicroHeader:
              // preserve unknown billing (actualCostMicro = null, NEVER fabricate $0!)
              actualCostMicro = null;
              billingEvidenceSource = "unknown";
            } else if (
              matched.length === 1 &&
              matched[0] !== undefined &&
              typeof matched[0].costUsd === "number" &&
              Number.isFinite(matched[0].costUsd) &&
              matched[0].costUsd >= 0
            ) {
              // Unambiguous non-deduplicated single observation fallback to costUsd
              actualCostMicro = Math.round(matched[0].costUsd * 1_000_000);
              billingEvidenceSource = "observation_provider_header";
            }
          }
        }

        const attemptAudit: Record<string, unknown> = {
          ...resolutionAuditJson,
          synthesizedAttempt: true,
          actualCostMicro,
          billingEvidenceSource,
          quotedUnitPriceMicro: tokenMeta?.unitPriceMicro ?? null,
        };

        normalizedPaidAttempts.push({
          id: synthesizedId,
          workspaceId,
          operationKey,
          approvalTokenId: approvalTokenId ?? `legacy-migrated:${operationKey}`,
          projectId: resolvedProjectId,
          runId: resolvedRunId,
          pgBossJobId: null,
          ownerGenerationToken: deterministicUuid(
            `perca:mig:attempt-gen:${workspaceId}:${operationKey}`,
          ),
          status: attemptStatus,
          idempotencyKey: String(r.idempotency_key),
          // Only populate confirmed unitPriceMicro when backed by confirmed billing evidence;
          // otherwise leave 0 alongside `resolutionAuditJson.actualCostMicro = null` so M2c
          // never fabricates a confirmed charge from an inferred quote (P0.8).
          unitPriceMicro: actualCostMicro ?? 0,
          credentialFingerprint:
            tokenMeta?.credentialFingerprint ?? "legacy-unknown",
          reservedAt: startedAt,
          dispatchedAt:
            attemptStatus === "failed_not_charged" ? null : startedAt,
          completedAt: attemptStatus === "completed" ? updatedAt : null,
          leaseExpiresAt: expiresAt,
          resolutionAuditJson: attemptAudit,
        });
        lastAttemptId = synthesizedId;
        synthesizedPaidOperationAttempts += 1;
      }

      return {
        workspaceId,
        operationKey,
        endpoint: String(r.endpoint),
        metaPageId: String(r.meta_page_id),
        country: String(r.country),
        projectId: resolvedProjectId,
        runId: resolvedRunId,
        approvalTokenId,
        lastAttemptId,
        idempotencyKey: String(r.idempotency_key),
        status,
        startedAt,
        updatedAt,
        expiresAt,
        resolutionAuditJson,
      };
    });

  // 10. brand_profiles
  const normalizedBrandProfiles: Array<typeof brandProfiles.$inferInsert> =
    selectAll("brand_profiles").map((r) => {
      const brandId = String(r.brand_id);
      if (!brandProjectMap.has(brandId)) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan brand_profiles(${brandId}).brand_id does not exist in project_brands.`,
        );
      }
      return {
        brandId,
        targetAudience: String(r.target_audience ?? ""),
        valueProposition: String(r.value_proposition ?? ""),
        toneOfVoice: String(r.tone_of_voice ?? ""),
        visualGuidelines: String(r.visual_guidelines ?? ""),
        editorialNotes: String(r.editorial_notes ?? ""),
        lockedFieldsJson: parseStrictStringArray(
          r.locked_fields_json,
          `brand_profiles(${brandId}).locked_fields_json`,
        ),
        draftSourcesJson: parseStrictJsonArray(
          r.draft_sources_json,
          `brand_profiles(${brandId}).draft_sources_json`,
        ),
        reasonsToBelieveJson: parseStrictJsonArray(
          r.reasons_to_believe_json,
          `brand_profiles(${brandId}).reasons_to_believe_json`,
        ),
        showcaseItemsJson: parseStrictJsonArray(
          r.showcase_items_json,
          `brand_profiles(${brandId}).showcase_items_json`,
        ),
        revision: Number(r.revision ?? 0),
        updatedAt: normalizeTimestampToDate(
          r.updated_at,
          `brand_profiles(${brandId}).updated_at`,
        ),
      };
    });

  const assertProjectBrandPair = (
    table: string,
    rowId: string,
    projectId: string,
    brandId: string,
  ): void => {
    const ownerProject = brandProjectMap.get(brandId);
    if (!ownerProject) {
      throw new MigrationError(
        "CONFLICT_ERROR",
        `Orphan ${table}(${rowId}).brand_id "${brandId}" does not exist in project_brands.`,
      );
    }
    if (ownerProject !== projectId) {
      throw new MigrationError(
        "CONFLICT_ERROR",
        `Cross-project mismatch on ${table}(${rowId}): row project_id="${projectId}", brand belongs to "${ownerProject}".`,
      );
    }
  };

  // 11. brand_search_snippets
  const normalizedSnippets: Array<typeof brandSearchSnippets.$inferInsert> =
    selectAll("brand_search_snippets").map((r) => {
      const id = String(r.id);
      const projectId = String(r.project_id);
      const brandId = String(r.brand_id);
      assertProjectBrandPair("brand_search_snippets", id, projectId, brandId);
      return {
        id,
        projectId,
        brandId,
        engine: String(r.engine ?? "Google"),
        query: String(r.query),
        locale: String(r.locale ?? "fr-FR"),
        capturedDate: String(r.captured_date),
        publisher: String(r.publisher ?? ""),
        url: String(r.url),
        snippet: String(r.snippet),
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `brand_search_snippets(${id}).created_at`,
        ),
        updatedAt: normalizeTimestampToDate(
          r.updated_at,
          `brand_search_snippets(${id}).updated_at`,
        ),
      };
    });

  // 12. branding_drafts
  // P1.7: Intentionally preserve legacy `base_snapshot_fingerprint` verbatim on
  // migrated pending drafts (never silently re-sign against v2 canonical JSON).
  // Any pending legacy draft therefore triggers conservative staleness review
  // under v2 before applying mutations to `brand_profiles`.
  const normalizedBrandingDrafts: Array<typeof brandingDrafts.$inferInsert> =
    selectAll("branding_drafts").map((r) => {
      const id = String(r.id);
      const projectId = String(r.project_id);
      const brandId = String(r.brand_id);
      assertProjectBrandPair("branding_drafts", id, projectId, brandId);
      return {
        id,
        projectId,
        brandId,
        status: String(r.status ?? "pending"),
        sourceAgent: String(r.source_agent ?? ""),
        baseSnapshotFingerprint: String(r.base_snapshot_fingerprint),
        proposedFieldsJson: parseStrictJsonObject(
          r.proposed_fields_json,
          `branding_drafts(${id}).proposed_fields_json`,
        ),
        citationsJson: parseStrictJsonArray(
          r.citations_json,
          `branding_drafts(${id}).citations_json`,
        ),
        notes: String(r.notes ?? ""),
        revision: Number(r.revision ?? 0),
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `branding_drafts(${id}).created_at`,
        ),
        reviewedAt: normalizeNullableTimestampToDate(
          r.reviewed_at,
          `branding_drafts(${id}).reviewed_at`,
        ),
      };
    });

  // 13. offers (derive project_id from project_brands)
  const offerBrandMap = new Map<string, string>();
  const offerProjectMap = new Map<string, string>();
  const normalizedOffers: Array<typeof offers.$inferInsert> = selectAll(
    "offers",
  ).map((r) => {
    const id = String(r.id);
    const brandId = String(r.brand_id);
    const projectId = brandProjectMap.get(brandId);
    if (!projectId) {
      throw new MigrationError(
        "CONFLICT_ERROR",
        `Orphan offers(${id}).brand_id "${brandId}" does not exist in project_brands.`,
      );
    }
    offerBrandMap.set(id, brandId);
    offerProjectMap.set(id, projectId);
    return {
      id,
      projectId,
      brandId,
      title: String(r.title),
      category: String(r.category ?? ""),
      priceSummary: String(r.price_summary ?? ""),
      conditions: String(r.conditions ?? ""),
      welcomeBonus: String(r.welcome_bonus ?? ""),
      targetInsight: String(r.target_insight ?? ""),
      sourceUrl: asNullableString(r.source_url),
      status: String(r.status ?? "active"),
      lockedFieldsJson: parseStrictStringArray(
        r.locked_fields_json,
        `offers(${id}).locked_fields_json`,
      ),
      position: Number(r.position ?? 0),
      revision: Number(r.revision ?? 0),
      createdAt: normalizeTimestampToDate(
        r.created_at,
        `offers(${id}).created_at`,
      ),
      updatedAt: normalizeTimestampToDate(
        r.updated_at,
        `offers(${id}).updated_at`,
      ),
    };
  });

  // 14. price_chart_items
  const normalizedPriceChartItems: Array<typeof priceChartItems.$inferInsert> =
    selectAll("price_chart_items").map((r) => {
      const id = String(r.id);
      const projectId = String(r.project_id);
      const brandId = String(r.brand_id);
      assertProjectBrandPair("price_chart_items", id, projectId, brandId);
      return {
        id,
        projectId,
        brandId,
        metricKey: String(r.metric_key),
        metricLabel: String(r.metric_label),
        valueText: String(r.value_text ?? ""),
        notes: String(r.notes ?? ""),
        sourceUrl: asNullableString(r.source_url),
        updatedAt: normalizeTimestampToDate(
          r.updated_at,
          `price_chart_items(${id}).updated_at`,
        ),
      };
    });

  // 15. campaigns (derive project_id from project_brands; backfill F1A defaults ONLY when absent in v7/v8_b4 lineage)
  const campaignBrandMap = new Map<string, string>();
  const normalizedCampaigns: Array<typeof campaigns.$inferInsert> = selectAll(
    "campaigns",
  ).map((r) => {
    const id = String(r.id);
    const brandId = String(r.brand_id);
    const projectId = brandProjectMap.get(brandId);
    if (!projectId) {
      throw new MigrationError(
        "CONFLICT_ERROR",
        `Orphan campaigns(${id}).brand_id "${brandId}" does not exist in project_brands.`,
      );
    }
    campaignBrandMap.set(id, brandId);
    return {
      id,
      projectId,
      brandId,
      name: String(r.name),
      status: String(r.status ?? "active"),
      objective: String(r.objective ?? ""),
      targetAudience: String(r.target_audience ?? ""),
      keyMessage: String(r.key_message ?? ""),
      ctaText: String(r.cta_text ?? ""),
      landingUrl: asNullableString(r.landing_url),
      startDate: asNullableString(r.start_date),
      endDate: asNullableString(r.end_date),
      estimatedReach: asNullableString(r.estimated_reach),
      sourceType: String(r.source_type ?? "manual"),
      channel: f1aCampaignColsAbsent ? "meta" : String(r.channel),
      country: f1aCampaignColsAbsent ? "FR" : String(r.country),
      format: f1aCampaignColsAbsent ? "image" : String(r.format),
      theme: f1aCampaignColsAbsent ? "other" : String(r.theme),
      targetSegment: f1aCampaignColsAbsent
        ? "general_brand"
        : String(r.target_segment),
      provenance: f1aCampaignColsAbsent ? "observed" : String(r.provenance),
      confidenceScore: f1aCampaignColsAbsent
        ? null
        : asNullableInt(r.confidence_score),
      sourceCitationsJson: f1aCampaignColsAbsent
        ? []
        : parseStrictJsonArray(
            r.source_citations_json,
            `campaigns(${id}).source_citations_json`,
          ),
      adsJson: parseStrictJsonArray(r.ads_json, `campaigns(${id}).ads_json`),
      lockedFieldsJson: parseStrictStringArray(
        r.locked_fields_json,
        `campaigns(${id}).locked_fields_json`,
      ),
      revision: Number(r.revision ?? 0),
      createdAt: normalizeTimestampToDate(
        r.created_at,
        `campaigns(${id}).created_at`,
      ),
      updatedAt: normalizeTimestampToDate(
        r.updated_at,
        `campaigns(${id}).updated_at`,
      ),
    };
  });

  // 16. offer_campaigns (enforce same-brand composite FK)
  const normalizedOfferCampaigns: Array<typeof offerCampaigns.$inferInsert> =
    selectAll("offer_campaigns").map((r) => {
      const offerId = String(r.offer_id);
      const campaignId = String(r.campaign_id);
      const offerBrand = offerBrandMap.get(offerId);
      if (!offerBrand) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan offer_campaigns.offer_id "${offerId}" does not exist in offers.`,
        );
      }
      const campaignBrand = campaignBrandMap.get(campaignId);
      if (!campaignBrand) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan offer_campaigns.campaign_id "${campaignId}" does not exist in campaigns.`,
        );
      }
      if (offerBrand !== campaignBrand) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Cross-brand offer_campaigns link rejected: offer "${offerId}" (brand "${offerBrand}") vs campaign "${campaignId}" (brand "${campaignBrand}").`,
        );
      }
      return {
        brandId: offerBrand,
        offerId,
        campaignId,
      };
    });

  // 17. manual_captures (contentSha256 & workspace-scoped generation key populated in Stage 1)
  const normalizedManualCaptures: NormalizedCaptureRow[] = selectAll(
    "manual_captures",
  ).map((r) => {
    const id = String(r.id);
    const projectId = String(r.project_id);
    const brandId = String(r.brand_id);
    assertProjectBrandPair("manual_captures", id, projectId, brandId);
    const sourceStoredRelPath = String(r.stored_rel_path);
    const legacySha =
      typeof r.content_sha256 === "string" && r.content_sha256.trim().length > 0
        ? r.content_sha256.trim().toLowerCase()
        : null;
    return {
      sourceStoredRelPath,
      legacyContentSha256: legacySha,
      row: {
        id,
        projectId,
        brandId,
        section: String(r.section),
        slotKey: String(r.slot_key),
        title: String(r.title),
        notes: String(r.notes ?? ""),
        fileName: String(r.file_name),
        storedRelPath: sourceStoredRelPath,
        contentSha256: legacySha,
        mimeType: String(r.mime_type),
        sizeBytes: Math.trunc(Number(r.size_bytes ?? 0)),
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `manual_captures(${id}).created_at`,
        ),
        flowId: asNullableString(r.flow_id),
        flowName: asNullableString(r.flow_name),
        flowCategory: asNullableString(r.flow_category),
        stepOrder: asNullableInt(r.step_order),
        stepCaption: asNullableString(r.step_caption),
      },
    };
  });

  // 18. external_comms_items
  const normalizedExternalComms: Array<typeof externalCommsItems.$inferInsert> =
    selectAll("external_comms_items").map((r) => {
      const id = String(r.id);
      const projectId = String(r.project_id);
      const brandId = String(r.brand_id);
      assertProjectBrandPair("external_comms_items", id, projectId, brandId);
      return {
        id,
        projectId,
        brandId,
        title: String(r.title),
        category: String(r.category ?? "other"),
        summary: String(r.summary ?? ""),
        sourceUrl: asNullableString(r.source_url),
        publishedAt: asNullableString(r.published_at),
        sentiment: String(r.sentiment ?? "neutral"),
        status: String(r.status ?? "draft"),
        humanLocked: normalizeSqliteBoolean(
          r.human_locked,
          false,
          `external_comms_items(${id}).human_locked`,
        ),
        citationsJson: parseStrictJsonArray(
          r.citations_json,
          `external_comms_items(${id}).citations_json`,
        ),
        createdBy: String(r.created_by ?? "human"),
        revision: Number(r.revision ?? 0),
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `external_comms_items(${id}).created_at`,
        ),
        updatedAt: normalizeTimestampToDate(
          r.updated_at,
          `external_comms_items(${id}).updated_at`,
        ),
      };
    });

  // 19. security_incidents_items
  const normalizedSecurityIncidents: Array<
    typeof securityIncidentsItems.$inferInsert
  > = selectAll("security_incidents_items").map((r) => {
    const id = String(r.id);
    const projectId = String(r.project_id);
    const brandId = String(r.brand_id);
    assertProjectBrandPair("security_incidents_items", id, projectId, brandId);
    return {
      id,
      projectId,
      brandId,
      title: String(r.title),
      category: String(r.category ?? "other"),
      severity: String(r.severity ?? "medium"),
      summary: String(r.summary ?? ""),
      sourceUrl: asNullableString(r.source_url),
      occurredAt: asNullableString(r.occurred_at),
      status: String(r.status ?? "draft"),
      humanLocked: normalizeSqliteBoolean(
        r.human_locked,
        false,
        `security_incidents_items(${id}).human_locked`,
      ),
      citationsJson: parseStrictJsonArray(
        r.citations_json,
        `security_incidents_items(${id}).citations_json`,
      ),
      createdBy: String(r.created_by ?? "human"),
      revision: Number(r.revision ?? 0),
      createdAt: normalizeTimestampToDate(
        r.created_at,
        `security_incidents_items(${id}).created_at`,
      ),
      updatedAt: normalizeTimestampToDate(
        r.updated_at,
        `security_incidents_items(${id}).updated_at`,
      ),
    };
  });

  // 20. swipe_boards
  const boardProjectMap = new Map<string, string>();
  const normalizedSwipeBoards: Array<typeof swipeBoards.$inferInsert> =
    selectAll("swipe_boards").map((r) => {
      const id = String(r.id);
      const projectId = String(r.project_id);
      if (!projectIds.has(projectId)) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan swipe_boards(${id}).project_id "${projectId}" does not exist in projects.`,
        );
      }
      boardProjectMap.set(id, projectId);
      return {
        id,
        projectId,
        name: String(r.name),
        description: String(r.description ?? ""),
        revision: Number(r.revision ?? 0),
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `swipe_boards(${id}).created_at`,
        ),
        updatedAt: normalizeTimestampToDate(
          r.updated_at,
          `swipe_boards(${id}).updated_at`,
        ),
      };
    });

  // 21. swipe_board_items
  const normalizedSwipeBoardItems: Array<typeof swipeBoardItems.$inferInsert> =
    selectAll("swipe_board_items").map((r) => {
      const id = String(r.id);
      const boardId = String(r.board_id);
      const projectId = String(r.project_id);
      const brandId = String(r.brand_id);
      const boardProject = boardProjectMap.get(boardId);
      if (!boardProject) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan swipe_board_items(${id}).board_id "${boardId}" does not exist in swipe_boards.`,
        );
      }
      if (boardProject !== projectId) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Cross-project mismatch on swipe_board_items(${id}): board belongs to "${boardProject}", item says "${projectId}".`,
        );
      }
      assertProjectBrandPair("swipe_board_items", id, projectId, brandId);
      return {
        id,
        boardId,
        projectId,
        brandId,
        itemType: String(r.item_type),
        refId: String(r.ref_id),
        title: String(r.title),
        notes: String(r.notes ?? ""),
        thumbnailUrl: asNullableString(r.thumbnail_url),
        sourceUrl: asNullableString(r.source_url),
        tagsJson: parseStrictStringArray(
          r.tags_json,
          `swipe_board_items(${id}).tags_json`,
        ),
        position: Number(r.position ?? 0),
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `swipe_board_items(${id}).created_at`,
        ),
      };
    });

  // 22. workspace_media_settings (seed default if absent in v7/v8_b4 lineage or empty)
  const rawMediaSettings = selectAll("workspace_media_settings");
  const normalizedMediaSettings: Array<
    typeof workspaceMediaSettings.$inferInsert
  > = [];
  if (rawMediaSettings.length > 0) {
    const selected =
      rawMediaSettings.find((r) => String(r.id) === "default") ??
      rawMediaSettings[0];
    if (!selected) {
      throw new MigrationError(
        "LINEAGE_ERROR",
        "Unable to read workspace_media_settings row.",
      );
    }
    if (rawMediaSettings.length > 1) {
      warnings.push(
        `workspace_media_settings had ${rawMediaSettings.length} rows in source SQLite; migrating singleton row "${String(selected.id)}".`,
      );
    }
    normalizedMediaSettings.push({
      workspaceId,
      channelVideoPoliciesJson: parseStrictBooleanMap(
        selected.channel_video_policies_json,
        "workspace_media_settings.channel_video_policies_json",
      ),
      maxCacheMb: Math.max(
        0,
        Math.trunc(Number(selected.max_cache_mb ?? 2048)),
      ),
      reservedBytes: 0,
      updatedAt: normalizeTimestampToDate(
        selected.updated_at,
        "workspace_media_settings.updated_at",
      ),
    });
  } else {
    normalizedMediaSettings.push({
      workspaceId,
      channelVideoPoliciesJson: { ...DEFAULT_CHANNEL_VIDEO_POLICIES },
      maxCacheMb: 2048,
      reservedBytes: 0,
      updatedAt: cutoverAt,
    });
  }

  // 23. cached_media_assets (failed/skipped need no blob; cached deduplicated across aliases in Stage 1)
  const normalizedCachedMedia: NormalizedCachedMediaRow[] = selectAll(
    "cached_media_assets",
  ).map((r) => {
    const id = String(r.id);
    const status = String(r.status ?? "cached");
    const requiresBlob = status !== "failed" && status !== "skipped";
    const sourceLocalRelPath = String(r.local_rel_path ?? "");
    return {
      sourceLocalRelPath,
      requiresBlob,
      row: {
        id,
        workspaceId,
        contentSha256: String(r.content_sha256 ?? ""),
        sourceUrl: String(r.source_url),
        localRelPath: requiresBlob ? sourceLocalRelPath : "",
        mimeType: String(r.mime_type ?? "application/octet-stream"),
        mediaKind: String(r.media_kind ?? "image"),
        width: asNullableInt(r.width),
        height: asNullableInt(r.height),
        durationSec: asNullableNumber(r.duration_sec),
        sizeBytes: requiresBlob
          ? Math.max(0, Math.trunc(Number(r.size_bytes ?? 0)))
          : 0,
        resolutionCap: asNullableString(r.resolution_cap),
        status,
        refCount: requiresBlob ? 1 : 0,
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `cached_media_assets(${id}).created_at`,
        ),
      },
    };
  });

  // 24. fee_schedules (preserve benchmark schedules carrying project-owned brand_id & tri-state free_eur_atm_unlimited)
  const scheduleProjectMap = new Map<string, string>();
  const normalizedFeeSchedules: Array<typeof feeSchedules.$inferInsert> =
    selectAll("fee_schedules").map((r) => {
      const id = String(r.id);
      const projectId = String(r.project_id);
      if (!projectIds.has(projectId)) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan fee_schedules(${id}).project_id "${projectId}" does not exist in projects.`,
        );
      }
      const brandId = asNullableString(r.brand_id);
      if (brandId !== null) {
        assertProjectBrandPair("fee_schedules", id, projectId, brandId);
      }
      const isMarketBenchmark = normalizeSqliteBoolean(
        r.is_market_benchmark,
        false,
        `fee_schedules(${id}).is_market_benchmark`,
      );
      if (!isMarketBenchmark && brandId === null) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `fee_schedules(${id}) violates chk_fee_schedules_benchmark_or_brand (is_market_benchmark=false AND brand_id IS NULL).`,
        );
      }
      const linkedOfferId = asNullableString(r.linked_offer_id);
      if (linkedOfferId !== null) {
        const offerProject = offerProjectMap.get(linkedOfferId);
        if (!offerProject) {
          throw new MigrationError(
            "CONFLICT_ERROR",
            `Orphan fee_schedules(${id}).linked_offer_id "${linkedOfferId}" does not exist in offers.`,
          );
        }
        if (offerProject !== projectId) {
          throw new MigrationError(
            "CONFLICT_ERROR",
            `Cross-project mismatch on fee_schedules(${id}).linked_offer_id "${linkedOfferId}".`,
          );
        }
      }
      scheduleProjectMap.set(id, projectId);

      return {
        id,
        projectId,
        brandId,
        bankName: String(r.bank_name),
        offerName: String(r.offer_name),
        isMarketBenchmark,
        syncKey: asNullableString(r.sync_key),
        effectiveDate: asNullableString(r.effective_date),
        sourceType: String(r.source_type ?? "manual"),
        sourcePdfUrl: asNullableString(r.source_pdf_url),
        sourcePdfSha256: asNullableString(r.source_pdf_sha256),
        humanLocked: normalizeSqliteBoolean(
          r.human_locked,
          false,
          `fee_schedules(${id}).human_locked`,
        ),
        createdBy: String(r.created_by ?? "human"),
        citationsJson: parseStrictJsonArray(
          r.citations_json,
          `fee_schedules(${id}).citations_json`,
        ),
        monthlySubscriptionEur: asNullableNumber(r.monthly_subscription_eur),
        annualAccountFeeEur: asNullableNumber(r.annual_account_fee_eur),
        annualCardFeeEur: asNullableNumber(r.annual_card_fee_eur),
        inactivityFeeMonthEur: asNullableNumber(r.inactivity_fee_month_eur),
        freeEurAtmUnlimited: normalizeNullableSqliteBoolean(
          r.free_eur_atm_unlimited,
          `fee_schedules(${id}).free_eur_atm_unlimited`,
        ),
        freeEurAtmCountMonth: asNullableInt(r.free_eur_atm_count_month),
        freeEurAtmAmountMonthEur: asNullableNumber(
          r.free_eur_atm_amount_month_eur,
        ),
        paidAtmFeeEur: asNullableNumber(r.paid_atm_fee_eur),
        paidAtmFeePct: asNullableNumber(r.paid_atm_fee_pct),
        fxPaymentPct: asNullableNumber(r.fx_payment_pct),
        fxPaymentFixedEur: asNullableNumber(r.fx_payment_fixed_eur),
        fxWithdrawalPct: asNullableNumber(r.fx_withdrawal_pct),
        fxWithdrawalFixedEur: asNullableNumber(r.fx_withdrawal_fixed_eur),
        interventionCommissionEur: asNullableNumber(
          r.intervention_commission_eur,
        ),
        sepaRejectFeeEur: asNullableNumber(r.sepa_reject_fee_eur),
        overdraftRateTaegPct: asNullableNumber(r.overdraft_rate_taeg_pct),
        linkedOfferId,
        frontDoorHook: String(r.front_door_hook ?? ""),
        revenueLeversJson: parseStrictJsonArray(
          r.revenue_levers_json,
          `fee_schedules(${id}).revenue_levers_json`,
        ),
        monetizationNote: String(r.monetization_note ?? ""),
        revision: Number(r.revision ?? 0),
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `fee_schedules(${id}).created_at`,
        ),
        updatedAt: normalizeTimestampToDate(
          r.updated_at,
          `fee_schedules(${id}).updated_at`,
        ),
      };
    });

  // 25. tarif_pdf_watches
  const normalizedTarifPdfWatches: Array<typeof tarifPdfWatches.$inferInsert> =
    selectAll("tarif_pdf_watches").map((r) => {
      const id = String(r.id);
      const projectId = String(r.project_id);
      const brandId = String(r.brand_id);
      assertProjectBrandPair("tarif_pdf_watches", id, projectId, brandId);
      return {
        id,
        projectId,
        brandId,
        label: String(r.label),
        pdfUrl: String(r.pdf_url),
        etag: asNullableString(r.etag),
        lastModified: asNullableString(r.last_modified),
        lastSha256: asNullableString(r.last_sha256),
        lastByteLength: asNullableInt(r.last_byte_length),
        lastCheckedAt: normalizeNullableTimestampToDate(
          r.last_checked_at,
          `tarif_pdf_watches(${id}).last_checked_at`,
        ),
        lastChangedAt: normalizeNullableTimestampToDate(
          r.last_changed_at,
          `tarif_pdf_watches(${id}).last_changed_at`,
        ),
        status: String(r.status ?? "active"),
        lastError: asNullableString(r.last_error),
        createdAt: normalizeTimestampToDate(
          r.created_at,
          `tarif_pdf_watches(${id}).created_at`,
        ),
        updatedAt: normalizeTimestampToDate(
          r.updated_at,
          `tarif_pdf_watches(${id}).updated_at`,
        ),
      };
    });

  // 26. fee_schedule_snapshots (MUST preserve exact SQLite `rowid ASC` order -> Postgres `seq` identity!)
  const rawSnapshots = presentTables.has("fee_schedule_snapshots")
    ? (sqlite
        .prepare(
          'SELECT rowid AS "_legacy_rowid", * FROM "fee_schedule_snapshots" ORDER BY rowid ASC',
        )
        .all() as Array<Record<string, unknown>>)
    : [];

  const normalizedFeeScheduleSnapshots: NormalizedFeeScheduleSnapshotRow[] =
    rawSnapshots.map((r) => {
      const id = String(r.id);
      const legacyRowid = Number(r._legacy_rowid);
      const feeScheduleId = String(r.fee_schedule_id);
      const projectId = String(r.project_id);
      const scheduleProject = scheduleProjectMap.get(feeScheduleId);
      if (!scheduleProject) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Orphan fee_schedule_snapshots(${id}).fee_schedule_id "${feeScheduleId}" does not exist in fee_schedules.`,
        );
      }
      if (scheduleProject !== projectId) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Cross-project mismatch on fee_schedule_snapshots(${id}): schedule belongs to "${scheduleProject}", snapshot says "${projectId}".`,
        );
      }
      const brandId = asNullableString(r.brand_id);
      if (brandId !== null) {
        assertProjectBrandPair(
          "fee_schedule_snapshots",
          id,
          projectId,
          brandId,
        );
      }
      return {
        legacyRowid,
        row: {
          id,
          feeScheduleId,
          projectId,
          brandId,
          capturedAt: normalizeTimestampToDate(
            r.captured_at,
            `fee_schedule_snapshots(${id}).captured_at`,
          ),
          sourceType: String(r.source_type),
          sourcePdfSha256: asNullableString(r.source_pdf_sha256),
          feesJson: parseStrictJsonObject(
            r.fees_json,
            `fee_schedule_snapshots(${id}).fees_json`,
          ),
        },
      };
    });

  // 27. client_pool_estimates
  const normalizedClientPoolEstimates: Array<
    typeof clientPoolEstimates.$inferInsert
  > = selectAll("client_pool_estimates").map((r) => {
    const id = String(r.id);
    const projectId = String(r.project_id);
    const brandId = String(r.brand_id);
    assertProjectBrandPair("client_pool_estimates", id, projectId, brandId);
    return {
      id,
      projectId,
      brandId,
      confidence: String(r.confidence ?? "low"),
      acquisitionDemographicsJson: parseStrictJsonObject(
        r.acquisition_demographics_json,
        `client_pool_estimates(${id}).acquisition_demographics_json`,
      ),
      geoDistributionJson: parseStrictJsonObject(
        r.geo_distribution_json,
        `client_pool_estimates(${id}).geo_distribution_json`,
      ),
      segmentSignalsJson: parseStrictJsonArray(
        r.segment_signals_json,
        `client_pool_estimates(${id}).segment_signals_json`,
      ),
      personaMixJson: parseStrictJsonObject(
        r.persona_mix_json,
        `client_pool_estimates(${id}).persona_mix_json`,
      ),
      humanLocked: normalizeSqliteBoolean(
        r.human_locked,
        false,
        `client_pool_estimates(${id}).human_locked`,
      ),
      createdBy: String(r.created_by ?? "human"),
      citationsJson: parseStrictJsonArray(
        r.citations_json,
        `client_pool_estimates(${id}).citations_json`,
      ),
      revision: Number(r.revision ?? 0),
      computedAt: normalizeTimestampToDate(
        r.computed_at,
        `client_pool_estimates(${id}).computed_at`,
      ),
      updatedAt: normalizeTimestampToDate(
        r.updated_at,
        `client_pool_estimates(${id}).updated_at`,
      ),
    };
  });

  const counts: TableCountMap = {
    folders: normalizedFolders.length,
    projects: normalizedProjects.length,
    project_brands: normalizedBrands.length,
    runs: normalizedRuns.length,
    observations: normalizedObservations.length,
    collector_cache: normalizedCollectorCache.length,
    connector_secrets: normalizedConnectorSecrets.length,
    approval_tokens: normalizedApprovalTokens.length,
    paid_operation_attempts: normalizedPaidAttempts.length,
    paid_operations: normalizedPaidOperations.length,
    brand_profiles: normalizedBrandProfiles.length,
    brand_search_snippets: normalizedSnippets.length,
    branding_drafts: normalizedBrandingDrafts.length,
    offers: normalizedOffers.length,
    price_chart_items: normalizedPriceChartItems.length,
    campaigns: normalizedCampaigns.length,
    offer_campaigns: normalizedOfferCampaigns.length,
    manual_captures: normalizedManualCaptures.length,
    external_comms_items: normalizedExternalComms.length,
    security_incidents_items: normalizedSecurityIncidents.length,
    swipe_boards: normalizedSwipeBoards.length,
    swipe_board_items: normalizedSwipeBoardItems.length,
    workspace_media_settings: normalizedMediaSettings.length,
    cached_media_assets: normalizedCachedMedia.length,
    fee_schedules: normalizedFeeSchedules.length,
    tarif_pdf_watches: normalizedTarifPdfWatches.length,
    fee_schedule_snapshots: normalizedFeeScheduleSnapshots.length,
    client_pool_estimates: normalizedClientPoolEstimates.length,
  };

  return {
    workspaceId,
    cutoverAt,
    lineage,
    warnings,
    expiredUnconsumedApprovalTokens,
    synthesizedPaidOperationAttempts,
    folders: normalizedFolders,
    projects: normalizedProjects,
    projectBrands: normalizedBrands,
    runs: normalizedRuns,
    observations: normalizedObservations,
    collectorCache: normalizedCollectorCache,
    connectorSecrets: normalizedConnectorSecrets,
    approvalTokens: normalizedApprovalTokens,
    paidOperationAttempts: normalizedPaidAttempts,
    paidOperations: normalizedPaidOperations,
    brandProfiles: normalizedBrandProfiles,
    brandSearchSnippets: normalizedSnippets,
    brandingDrafts: normalizedBrandingDrafts,
    offers: normalizedOffers,
    priceChartItems: normalizedPriceChartItems,
    campaigns: normalizedCampaigns,
    offerCampaigns: normalizedOfferCampaigns,
    manualCaptures: normalizedManualCaptures,
    externalCommsItems: normalizedExternalComms,
    securityIncidentsItems: normalizedSecurityIncidents,
    swipeBoards: normalizedSwipeBoards,
    swipeBoardItems: normalizedSwipeBoardItems,
    workspaceMediaSettings: normalizedMediaSettings,
    cachedMediaAssets: normalizedCachedMedia,
    feeSchedules: normalizedFeeSchedules,
    tarifPdfWatches: normalizedTarifPdfWatches,
    feeScheduleSnapshots: normalizedFeeScheduleSnapshots,
    clientPoolEstimates: normalizedClientPoolEstimates,
    counts,
  };
}
