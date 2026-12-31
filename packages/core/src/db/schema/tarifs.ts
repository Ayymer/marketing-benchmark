import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { projectBrands, projects } from "./projects.js";
import { offers } from "./workspace.js";

export const feeSchedules = pgTable(
  "fee_schedules",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id"),
    bankName: text("bank_name").notNull(),
    offerName: text("offer_name").notNull(),
    isMarketBenchmark: boolean("is_market_benchmark").notNull().default(false),
    syncKey: text("sync_key"),
    effectiveDate: text("effective_date"),
    sourceType: text("source_type").notNull().default("manual"), // datagouv_csv | dit_pdf | tarifs_gouv | agent_mcp | manual
    sourcePdfUrl: text("source_pdf_url"),
    sourcePdfSha256: text("source_pdf_sha256"),
    humanLocked: boolean("human_locked").notNull().default(false),
    createdBy: text("created_by").notNull().default("human"), // human | agent
    citationsJson: jsonb("citations_json")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    // Standardized CCSF / DIT fee columns
    monthlySubscriptionEur: doublePrecision("monthly_subscription_eur"),
    annualAccountFeeEur: doublePrecision("annual_account_fee_eur"),
    annualCardFeeEur: doublePrecision("annual_card_fee_eur"),
    inactivityFeeMonthEur: doublePrecision("inactivity_fee_month_eur"),
    // Preserved nullable boolean: true | false | null (unknown)
    freeEurAtmUnlimited: boolean("free_eur_atm_unlimited"),
    freeEurAtmCountMonth: integer("free_eur_atm_count_month"),
    freeEurAtmAmountMonthEur: doublePrecision("free_eur_atm_amount_month_eur"),
    paidAtmFeeEur: doublePrecision("paid_atm_fee_eur"),
    paidAtmFeePct: doublePrecision("paid_atm_fee_pct"),
    fxPaymentPct: doublePrecision("fx_payment_pct"),
    fxPaymentFixedEur: doublePrecision("fx_payment_fixed_eur"),
    fxWithdrawalPct: doublePrecision("fx_withdrawal_pct"),
    fxWithdrawalFixedEur: doublePrecision("fx_withdrawal_fixed_eur"),
    interventionCommissionEur: doublePrecision("intervention_commission_eur"),
    sepaRejectFeeEur: doublePrecision("sepa_reject_fee_eur"),
    overdraftRateTaegPct: doublePrecision("overdraft_rate_taeg_pct"),
    // Monetization overlay
    linkedOfferId: text("linked_offer_id"),
    frontDoorHook: text("front_door_hook").notNull().default(""),
    revenueLeversJson: jsonb("revenue_levers_json")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    monetizationNote: text("monetization_note").notNull().default(""),
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    unique("uq_fee_schedules_project_id").on(table.projectId, table.id),
    check(
      "chk_fee_schedules_benchmark_or_brand",
      sql`${table.isMarketBenchmark} = true OR ${table.brandId} IS NOT NULL`,
    ),
    foreignKey({
      name: "fk_fee_schedules_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    // Postgres 15+ column-specific `ON DELETE SET NULL ("linked_offer_id")` is enforced in 0000_v2_baseline.sql
    // so deleting an offer nulls only linked_offer_id while preserving project_id NOT NULL.
    foreignKey({
      name: "fk_fee_schedules_project_linked_offer",
      columns: [table.projectId, table.linkedOfferId],
      foreignColumns: [offers.projectId, offers.id],
    }).onDelete("set null"),
    index("idx_fee_schedules_project_id").on(table.projectId),
    index("idx_fee_schedules_project_brand").on(table.projectId, table.brandId),
    index("idx_fee_schedules_project_benchmark").on(
      table.projectId,
      table.isMarketBenchmark,
    ),
    uniqueIndex("idx_fee_schedules_project_sync_key")
      .on(table.projectId, table.syncKey)
      .where(sql`${table.syncKey} IS NOT NULL`),
  ],
);

export const tarifPdfWatches = pgTable(
  "tarif_pdf_watches",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    label: text("label").notNull(),
    pdfUrl: text("pdf_url").notNull(),
    etag: text("etag"),
    lastModified: text("last_modified"),
    lastSha256: text("last_sha256"),
    lastByteLength: bigint("last_byte_length", { mode: "number" }),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    lastChangedAt: timestamp("last_changed_at", { withTimezone: true }),
    status: text("status").notNull().default("active"), // active | changed | unchanged | error
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_tarif_pdf_watches_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_tarif_pdf_watches_project_brand").on(
      table.projectId,
      table.brandId,
    ),
    uniqueIndex("idx_tarif_pdf_watches_unique_url").on(
      table.projectId,
      table.brandId,
      table.pdfUrl,
    ),
  ],
);

export const feeScheduleSnapshots = pgTable(
  "fee_schedule_snapshots",
  {
    id: text("id").primaryKey(),
    seq: bigint("seq", { mode: "number" })
      .generatedAlwaysAsIdentity()
      .notNull(),
    feeScheduleId: text("fee_schedule_id").notNull(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id"),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
    sourceType: text("source_type").notNull(),
    sourcePdfSha256: text("source_pdf_sha256"),
    feesJson: jsonb("fees_json").$type<Record<string, unknown>>().notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_fee_schedule_snapshots_project_schedule",
      columns: [table.projectId, table.feeScheduleId],
      foreignColumns: [feeSchedules.projectId, feeSchedules.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_fee_schedule_snapshots_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_fee_schedule_snapshots_schedule_captured_seq").on(
      table.feeScheduleId,
      table.capturedAt,
      table.seq,
    ),
    index("idx_fee_schedule_snapshots_project").on(table.projectId),
  ],
);

export const clientPoolEstimates = pgTable(
  "client_pool_estimates",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    confidence: text("confidence").notNull().default("low"), // low | medium | high
    acquisitionDemographicsJson: jsonb("acquisition_demographics_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    geoDistributionJson: jsonb("geo_distribution_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    segmentSignalsJson: jsonb("segment_signals_json")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    personaMixJson: jsonb("persona_mix_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    humanLocked: boolean("human_locked").notNull().default(false),
    createdBy: text("created_by").notNull().default("human"), // human | agent
    citationsJson: jsonb("citations_json")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    revision: integer("revision").notNull().default(0),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_client_pool_estimates_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_client_pool_estimates_project").on(table.projectId),
    uniqueIndex("idx_client_pool_estimates_unique_brand").on(
      table.projectId,
      table.brandId,
    ),
  ],
);
