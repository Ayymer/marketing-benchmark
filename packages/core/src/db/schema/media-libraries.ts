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
import { workspaces } from "./tenancy.js";

export const DEFAULT_CHANNEL_VIDEO_POLICIES: Record<string, boolean> = {
  meta: true,
  tiktok: true,
  linkedin: true,
  google_youtube: false,
  tv_cinema: false,
};

export const manualCaptures = pgTable(
  "manual_captures",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    section: text("section").notNull(),
    slotKey: text("slot_key").notNull(),
    title: text("title").notNull(),
    notes: text("notes").notNull().default(""),
    fileName: text("file_name").notNull(),
    storedRelPath: text("stored_rel_path").notNull(), // StorageProvider object key
    contentSha256: text("content_sha256"),
    mimeType: text("mime_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    flowId: text("flow_id"),
    flowName: text("flow_name"),
    flowCategory: text("flow_category"), // onboarding | card | savings | app_home | kyc | support | other
    stepOrder: integer("step_order"),
    stepCaption: text("step_caption"),
  },
  (table) => [
    foreignKey({
      name: "fk_manual_captures_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_manual_captures_project_id").on(table.projectId),
    index("idx_manual_captures_brand_section").on(table.brandId, table.section),
    index("idx_manual_captures_flow_steps").on(
      table.projectId,
      table.brandId,
      table.flowId,
      table.stepOrder,
    ),
  ],
);

export const externalCommsItems = pgTable(
  "external_comms_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull().default("other"), // press | comparison_site | sponsored | partnership | social | other
    summary: text("summary").notNull().default(""),
    sourceUrl: text("source_url"),
    publishedAt: text("published_at"),
    sentiment: text("sentiment").notNull().default("neutral"), // positive | neutral | negative
    status: text("status").notNull().default("draft"), // draft | published | archived
    humanLocked: boolean("human_locked").notNull().default(false),
    citationsJson: jsonb("citations_json")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    createdBy: text("created_by").notNull().default("human"), // human | agent
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_external_comms_items_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_external_comms_project_id").on(table.projectId),
    index("idx_external_comms_brand_id").on(table.brandId),
    index("idx_external_comms_brand_status").on(table.brandId, table.status),
  ],
);

export const securityIncidentsItems = pgTable(
  "security_incidents_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull().default("other"), // outage | regulator_sanction | data_breach | crisis_press | complaint_spike | trust_posture | other
    severity: text("severity").notNull().default("medium"), // low | medium | high | critical
    summary: text("summary").notNull().default(""),
    sourceUrl: text("source_url"),
    occurredAt: text("occurred_at"),
    status: text("status").notNull().default("draft"), // draft | published | archived
    humanLocked: boolean("human_locked").notNull().default(false),
    citationsJson: jsonb("citations_json")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    createdBy: text("created_by").notNull().default("human"), // human | agent
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_security_incidents_items_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_security_incidents_project_id").on(table.projectId),
    index("idx_security_incidents_brand_id").on(table.brandId),
    index("idx_security_incidents_brand_status").on(
      table.brandId,
      table.status,
    ),
  ],
);

export const swipeBoards = pgTable(
  "swipe_boards",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    unique("uq_swipe_boards_project_id").on(table.projectId, table.id),
    index("idx_swipe_boards_project_updated").on(
      table.projectId,
      table.updatedAt,
    ),
  ],
);

export const swipeBoardItems = pgTable(
  "swipe_board_items",
  {
    id: text("id").primaryKey(),
    boardId: text("board_id").notNull(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    itemType: text("item_type").notNull(), // ad | capture | campaign
    refId: text("ref_id").notNull(),
    title: text("title").notNull(),
    notes: text("notes").notNull().default(""),
    thumbnailUrl: text("thumbnail_url"),
    sourceUrl: text("source_url"),
    tagsJson: jsonb("tags_json").$type<string[]>().notNull().default([]),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_swipe_board_items_project_board",
      columns: [table.projectId, table.boardId],
      foreignColumns: [swipeBoards.projectId, swipeBoards.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_swipe_board_items_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_swipe_board_items_project_id").on(table.projectId),
    index("idx_swipe_board_items_board_position").on(
      table.boardId,
      table.position,
    ),
    uniqueIndex("idx_swipe_board_items_unique_pin").on(
      table.boardId,
      table.brandId,
      table.itemType,
      table.refId,
    ),
  ],
);

export const cachedMediaAssets = pgTable(
  "cached_media_assets",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    contentSha256: text("content_sha256").notNull(),
    sourceUrl: text("source_url").notNull(),
    localRelPath: text("local_rel_path").notNull(), // StorageProvider object key
    mimeType: text("mime_type").notNull(),
    mediaKind: text("media_kind").notNull(), // image | thumbnail | video
    width: integer("width"),
    height: integer("height"),
    durationSec: doublePrecision("duration_sec"),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    resolutionCap: text("resolution_cap"), // 720p | original | null
    status: text("status").notNull().default("cached"), // cached | failed | skipped
    refCount: integer("ref_count").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("idx_cached_media_assets_ws_sha256").on(
      table.workspaceId,
      table.contentSha256,
    ),
    index("idx_cached_media_assets_ws_source_url").on(
      table.workspaceId,
      table.sourceUrl,
    ),
    index("idx_cached_media_assets_ws_rel_path").on(
      table.workspaceId,
      table.localRelPath,
    ),
    index("idx_cached_media_assets_ws_status_created").on(
      table.workspaceId,
      table.status,
      table.createdAt,
    ),
    check("chk_cached_media_assets_ref_count", sql`${table.refCount} >= 0`),
    check("chk_cached_media_assets_size_bytes", sql`${table.sizeBytes} >= 0`),
  ],
);

export const workspaceMediaSettings = pgTable(
  "workspace_media_settings",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    channelVideoPoliciesJson: jsonb("channel_video_policies_json")
      .$type<Record<string, boolean>>()
      .notNull()
      .default(DEFAULT_CHANNEL_VIDEO_POLICIES),
    maxCacheMb: integer("max_cache_mb").notNull().default(2048),
    reservedBytes: bigint("reserved_bytes", { mode: "number" })
      .notNull()
      .default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      "chk_workspace_media_settings_max_cache_mb",
      sql`${table.maxCacheMb} >= 0`,
    ),
    check(
      "chk_workspace_media_settings_reserved_bytes",
      sql`${table.reservedBytes} >= 0`,
    ),
  ],
);
