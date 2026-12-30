import {
  boolean,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { workspaces } from "./tenancy.js";

export const folders = pgTable(
  "folders",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("uq_folders_workspace_id").on(table.workspaceId, table.id),
    index("idx_folders_workspace_position").on(
      table.workspaceId,
      table.position,
    ),
  ],
);

export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    folderId: text("folder_id"),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    country: text("country").notNull().default("FR"),
    presetId: text("preset_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    unique("uq_projects_workspace_id").on(table.workspaceId, table.id),
    // Postgres 15+ column-specific `ON DELETE SET NULL ("folder_id")` is enforced in 0000_v2_baseline.sql
    // so deleting a folder nulls only folder_id while keeping workspace_id NOT NULL.
    foreignKey({
      name: "fk_projects_workspace_folder",
      columns: [table.workspaceId, table.folderId],
      foreignColumns: [folders.workspaceId, folders.id],
    }).onDelete("set null"),
    index("idx_projects_folder_id").on(table.folderId),
    index("idx_projects_workspace_updated").on(
      table.workspaceId,
      table.updatedAt,
    ),
  ],
);

export const projectBrands = pgTable(
  "project_brands",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
    aliasesJson: jsonb("aliases_json").$type<string[]>().notNull().default([]),
    overridesJson: jsonb("overrides_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
  },
  (table) => [
    unique("uq_project_brands_project_id").on(table.projectId, table.id),
    index("idx_project_brands_project_id").on(table.projectId),
  ],
);

export const runs = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status").notNull(), // queued | running | completed | failed
    layerScope: text("layer_scope").notNull(), // layer1 | layer2_treg
    inputsSnapshotJson: jsonb("inputs_snapshot_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    quotedCostUsd: doublePrecision("quoted_cost_usd").notNull().default(0),
    actualCostUsd: doublePrecision("actual_cost_usd"),
    costStatus: text("cost_status").notNull().default("free"), // free | confirmed | uncertain | not_charged
    progressJson: jsonb("progress_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    revision: integer("revision").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => [
    unique("uq_runs_project_id").on(table.projectId, table.id),
    index("idx_runs_project_id").on(table.projectId),
    index("idx_runs_status").on(table.status),
  ],
);

export const observations = pgTable(
  "observations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    brandId: text("brand_id").notNull(),
    capability: text("capability").notNull(),
    provider: text("provider").notNull(),
    endpoint: text("endpoint").notNull(),
    schemaVersion: text("schema_version").notNull(),
    status: text("status").notNull(), // ok | partial | link_only | blocked | unavailable | error
    latencyMs: integer("latency_ms").notNull().default(0),
    cached: boolean("cached").notNull().default(false),
    costUsd: doublePrecision("cost_usd").notNull().default(0),
    evidenceJson: jsonb("evidence_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    typedValueJson: jsonb("typed_value_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    warningsJson: jsonb("warnings_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    linksJson: jsonb("links_json").$type<unknown[]>().notNull().default([]),
    errorJson: jsonb("error_json").$type<Record<string, unknown> | null>(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_observations_project_run",
      columns: [table.projectId, table.runId],
      foreignColumns: [runs.projectId, runs.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_observations_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    unique("uq_observations_task_key").on(
      table.runId,
      table.brandId,
      table.capability,
      table.provider,
      table.endpoint,
    ),
    index("idx_observations_project_id").on(table.projectId),
    index("idx_observations_run_id").on(table.runId),
    index("idx_observations_brand_cap").on(table.brandId, table.capability),
  ],
);

export const collectorCache = pgTable(
  "collector_cache",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    cacheKey: text("cache_key").notNull(),
    capability: text("capability").notNull(),
    provider: text("provider").notNull(),
    domain: text("domain").notNull(),
    payloadJson: jsonb("payload_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    primaryKey({
      name: "pk_collector_cache",
      columns: [table.workspaceId, table.cacheKey],
    }),
    index("idx_collector_cache_workspace_expires").on(
      table.workspaceId,
      table.expiresAt,
    ),
  ],
);
