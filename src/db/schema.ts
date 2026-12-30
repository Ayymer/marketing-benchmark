import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  uniqueIndex,
  primaryKey,
} from "drizzle-orm/sqlite-core";

export const schemaMigrations = sqliteTable("schema_migrations", {
  version: integer("version").primaryKey(),
  name: text("name").notNull(),
  appliedAt: text("applied_at").notNull(),
});

export const folders = sqliteTable("folders", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  position: integer("position").notNull().default(0),
  createdAt: text("created_at").notNull(),
});

export const projects = sqliteTable(
  "projects",
  {
    id: text("id").primaryKey(),
    folderId: text("folder_id").references(() => folders.id, {
      onDelete: "set null",
    }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    country: text("country").notNull().default("FR"),
    presetId: text("preset_id"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("idx_projects_folder_id").on(table.folderId)]
);

export const projectBrands = sqliteTable(
  "project_brands",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    domain: text("domain").notNull(),
    name: text("name").notNull(),
    position: integer("position").notNull().default(0),
    aliasesJson: text("aliases_json").notNull().default("[]"),
    overridesJson: text("overrides_json").notNull().default("{}"),
  },
  (table) => [index("idx_project_brands_project_id").on(table.projectId)]
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status").notNull(), // queued | running | completed | failed
    layerScope: text("layer_scope").notNull(), // layer1 | layer2_treg
    inputsSnapshotJson: text("inputs_snapshot_json").notNull(),
    quotedCostUsd: real("quoted_cost_usd").notNull().default(0),
    actualCostUsd: real("actual_cost_usd"),
    costStatus: text("cost_status").notNull().default("free"), // free | confirmed | uncertain | not_charged
    progressJson: text("progress_json").notNull().default("{}"),
    startedAt: text("started_at").notNull(),
    updatedAt: text("updated_at"),
    dispatchedAt: text("dispatched_at"),
    completedAt: text("completed_at"),
  },
  (table) => [index("idx_runs_project_id").on(table.projectId)]
);

export const observations = sqliteTable(
  "observations",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    capability: text("capability").notNull(),
    provider: text("provider").notNull(),
    endpoint: text("endpoint").notNull(),
    schemaVersion: text("schema_version").notNull(),
    status: text("status").notNull(), // ok | partial | link_only | blocked | unavailable | error
    latencyMs: integer("latency_ms").notNull().default(0),
    cached: integer("cached", { mode: "boolean" }).notNull().default(false),
    costUsd: real("cost_usd").notNull().default(0),
    evidenceJson: text("evidence_json").notNull().default("{}"),
    typedValueJson: text("typed_value_json").notNull().default("{}"),
    warningsJson: text("warnings_json").notNull().default("[]"),
    linksJson: text("links_json").notNull().default("[]"),
    errorJson: text("error_json"),
    fetchedAt: text("fetched_at").notNull(),
  },
  (table) => [
    index("idx_observations_run_id").on(table.runId),
    index("idx_observations_brand_cap").on(table.brandId, table.capability),
  ]
);

export const collectorCache = sqliteTable(
  "collector_cache",
  {
    cacheKey: text("cache_key").primaryKey(),
    capability: text("capability").notNull(),
    provider: text("provider").notNull(),
    domain: text("domain").notNull(),
    payloadJson: text("payload_json").notNull(),
    fetchedAt: text("fetched_at").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (table) => [index("idx_collector_cache_expires").on(table.expiresAt)]
);

export const connectorSecrets = sqliteTable("connector_secrets", {
  secretKey: text("secret_key").primaryKey(),
  provider: text("provider").notNull(),
  ciphertextB64: text("ciphertext_b64").notNull(),
  ivB64: text("iv_b64").notNull(),
  authTagB64: text("auth_tag_b64").notNull(),
  fingerprintSha256: text("fingerprint_sha256").notNull(),
  hintLast4: text("hint_last4").notNull(),
  lastVerifiedAt: text("last_verified_at"),
  updatedAt: text("updated_at").notNull(),
});

export const approvalTokens = sqliteTable(
  "approval_tokens",
  {
    tokenId: text("token_id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    inputsHash: text("inputs_hash").notNull(),
    credentialFingerprint: text("credential_fingerprint").notNull(),
    quotedTotalUsd: real("quoted_total_usd").notNull(),
    unitPriceMicro: integer("unit_price_micro").notNull().default(0),
    uncachedTargetsJson: text("uncached_targets_json").notNull().default("[]"),
    expiresAt: text("expires_at").notNull(),
    consumedAt: text("consumed_at"),
  },
  (table) => [index("idx_approval_tokens_project").on(table.projectId)]
);

export const paidOperations = sqliteTable(
  "paid_operations",
  {
    operationKey: text("operation_key").primaryKey(),
    endpoint: text("endpoint").notNull(),
    metaPageId: text("meta_page_id").notNull(),
    country: text("country").notNull(),
    runId: text("run_id"),
    approvalTokenId: text("approval_token_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(), // in_flight | completed | uncertain | failed_not_charged
    startedAt: text("started_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (table) => [index("idx_paid_operations_status").on(table.status)]
);

/* =========================================================================
 * v0.5 Core Marketing Workspace Tables
 * ========================================================================= */

export const brandProfiles = sqliteTable("brand_profiles", {
  brandId: text("brand_id")
    .primaryKey()
    .references(() => projectBrands.id, { onDelete: "cascade" }),
  targetAudience: text("target_audience").notNull().default(""),
  valueProposition: text("value_proposition").notNull().default(""),
  toneOfVoice: text("tone_of_voice").notNull().default(""),
  visualGuidelines: text("visual_guidelines").notNull().default(""),
  editorialNotes: text("editorial_notes").notNull().default(""),
  lockedFieldsJson: text("locked_fields_json").notNull().default("[]"),
  draftSourcesJson: text("draft_sources_json").notNull().default("[]"),
  reasonsToBelieveJson: text("reasons_to_believe_json").notNull().default("[]"),
  showcaseItemsJson: text("showcase_items_json").notNull().default("[]"),
  updatedAt: text("updated_at").notNull(),
});

export const brandSearchSnippets = sqliteTable(
  "brand_search_snippets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    engine: text("engine").notNull().default("Google"), // Google | Kagi | Bing | Other
    query: text("query").notNull(),
    locale: text("locale").notNull().default("fr-FR"),
    capturedDate: text("captured_date").notNull(),
    publisher: text("publisher").notNull().default(""),
    url: text("url").notNull(),
    snippet: text("snippet").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_brand_search_snippets_project_id").on(table.projectId),
    index("idx_brand_search_snippets_brand_id").on(table.brandId),
  ]
);

export const brandingDrafts = sqliteTable(
  "branding_drafts",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("pending"), // pending | accepted | rejected
    sourceAgent: text("source_agent").notNull().default(""),
    baseSnapshotFingerprint: text("base_snapshot_fingerprint").notNull(),
    proposedFieldsJson: text("proposed_fields_json").notNull().default("{}"),
    citationsJson: text("citations_json").notNull().default("[]"),
    notes: text("notes").notNull().default(""),
    createdAt: text("created_at").notNull(),
    reviewedAt: text("reviewed_at"),
  },
  (table) => [
    index("idx_branding_drafts_project_id").on(table.projectId),
    index("idx_branding_drafts_brand_status").on(table.brandId, table.status),
  ]
);

export const offers = sqliteTable(
  "offers",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    category: text("category").notNull().default(""),
    priceSummary: text("price_summary").notNull().default(""),
    conditions: text("conditions").notNull().default(""),
    welcomeBonus: text("welcome_bonus").notNull().default(""),
    targetInsight: text("target_insight").notNull().default(""),
    sourceUrl: text("source_url"),
    status: text("status").notNull().default("active"), // active | draft | archived
    lockedFieldsJson: text("locked_fields_json").notNull().default("[]"),
    position: integer("position").notNull().default(0),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("idx_offers_brand_id").on(table.brandId)]
);

export const priceChartItems = sqliteTable(
  "price_chart_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    metricKey: text("metric_key").notNull(),
    metricLabel: text("metric_label").notNull(),
    valueText: text("value_text").notNull().default(""),
    notes: text("notes").notNull().default(""),
    sourceUrl: text("source_url"),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_price_chart_project_id").on(table.projectId),
    index("idx_price_chart_brand_id").on(table.brandId),
    uniqueIndex("idx_price_chart_unique_cell").on(
      table.projectId,
      table.brandId,
      table.metricKey
    ),
  ]
);

export const campaigns = sqliteTable(
  "campaigns",
  {
    id: text("id").primaryKey(),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    status: text("status").notNull().default("active"), // active | draft | paused | ended
    objective: text("objective").notNull().default(""),
    targetAudience: text("target_audience").notNull().default(""),
    keyMessage: text("key_message").notNull().default(""),
    ctaText: text("cta_text").notNull().default(""),
    landingUrl: text("landing_url"),
    startDate: text("start_date"),
    endDate: text("end_date"),
    estimatedReach: text("estimated_reach"),
    sourceType: text("source_type").notNull().default("manual"), // manual | treg_meta_ads | hybrid
    adsJson: text("ads_json").notNull().default("[]"),
    lockedFieldsJson: text("locked_fields_json").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("idx_campaigns_brand_id").on(table.brandId)]
);

export const offerCampaigns = sqliteTable(
  "offer_campaigns",
  {
    offerId: text("offer_id")
      .notNull()
      .references(() => offers.id, { onDelete: "cascade" }),
    campaignId: text("campaign_id")
      .notNull()
      .references(() => campaigns.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.offerId, table.campaignId] }),
    index("idx_offer_campaigns_campaign_id").on(table.campaignId),
  ]
);

export const manualCaptures = sqliteTable(
  "manual_captures",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    section: text("section").notNull(),
    slotKey: text("slot_key").notNull(),
    title: text("title").notNull(),
    notes: text("notes").notNull().default(""),
    fileName: text("file_name").notNull(),
    storedRelPath: text("stored_rel_path").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdAt: text("created_at").notNull(),
    flowId: text("flow_id"),
    flowName: text("flow_name"),
    flowCategory: text("flow_category"), // onboarding | card | savings | app_home | kyc | support | other
    stepOrder: integer("step_order"),
    stepCaption: text("step_caption"),
  },
  (table) => [
    index("idx_manual_captures_project_id").on(table.projectId),
    index("idx_manual_captures_brand_section").on(table.brandId, table.section),
    index("idx_manual_captures_flow_steps").on(
      table.projectId,
      table.brandId,
      table.flowId,
      table.stepOrder
    ),
  ]
);

/* =========================================================================
 * B2 Curated Libraries Tables (External Comms & Security / Incidents)
 * ========================================================================= */

export const externalCommsItems = sqliteTable(
  "external_comms_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    category: text("category").notNull().default("other"), // press | comparison_site | sponsored | partnership | social | other
    summary: text("summary").notNull().default(""),
    sourceUrl: text("source_url"),
    publishedAt: text("published_at"),
    sentiment: text("sentiment").notNull().default("neutral"), // positive | neutral | negative
    status: text("status").notNull().default("draft"), // draft | published | archived
    humanLocked: integer("human_locked", { mode: "boolean" })
      .notNull()
      .default(false),
    citationsJson: text("citations_json").notNull().default("[]"),
    createdBy: text("created_by").notNull().default("human"), // human | agent
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_external_comms_project_id").on(table.projectId),
    index("idx_external_comms_brand_id").on(table.brandId),
    index("idx_external_comms_brand_status").on(table.brandId, table.status),
  ]
);

export const securityIncidentsItems = sqliteTable(
  "security_incidents_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    category: text("category").notNull().default("other"), // outage | regulator_sanction | data_breach | crisis_press | complaint_spike | trust_posture | other
    severity: text("severity").notNull().default("medium"), // low | medium | high | critical
    summary: text("summary").notNull().default(""),
    sourceUrl: text("source_url"),
    occurredAt: text("occurred_at"),
    status: text("status").notNull().default("draft"), // draft | published | archived
    humanLocked: integer("human_locked", { mode: "boolean" })
      .notNull()
      .default(false),
    citationsJson: text("citations_json").notNull().default("[]"),
    createdBy: text("created_by").notNull().default("human"), // human | agent
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_security_incidents_project_id").on(table.projectId),
    index("idx_security_incidents_brand_id").on(table.brandId),
    index("idx_security_incidents_brand_status").on(table.brandId, table.status),
  ]
);

/* =========================================================================
 * B5 Foreplay-Lite Cross-Brand Swipe Boards Tables
 * ========================================================================= */

export const swipeBoards = sqliteTable(
  "swipe_boards",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_swipe_boards_project_updated").on(
      table.projectId,
      table.updatedAt
    ),
  ]
);

export const swipeBoardItems = sqliteTable(
  "swipe_board_items",
  {
    id: text("id").primaryKey(),
    boardId: text("board_id")
      .notNull()
      .references(() => swipeBoards.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    itemType: text("item_type").notNull(), // ad | capture | campaign
    refId: text("ref_id").notNull(),
    title: text("title").notNull(),
    notes: text("notes").notNull().default(""),
    thumbnailUrl: text("thumbnail_url"),
    sourceUrl: text("source_url"),
    tagsJson: text("tags_json").notNull().default("[]"),
    position: integer("position").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_swipe_board_items_board_position").on(
      table.boardId,
      table.position
    ),
    uniqueIndex("idx_swipe_board_items_unique_pin").on(
      table.boardId,
      table.brandId,
      table.itemType,
      table.refId
    ),
  ]
);
