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
    sourceType: text("source_type").notNull().default("manual"), // manual | treg_meta_ads | treg_google_ads | treg_tiktok_ads | treg_linkedin_ads | agent_activation | hybrid
    channel: text("channel").notNull().default("meta"), // meta | google_youtube | tiktok | linkedin | tv_cinema | ooh_print | sponsoring | events | partnerships | press
    country: text("country").notNull().default("FR"),
    format: text("format").notNull().default("image"), // video | image | carousel | activation_event | print_ooh
    theme: text("theme").notNull().default("other"), // premium_metal | everyday_banking | travel | savings_investing | credit_mortgage | youth | brand_sponsoring | other
    targetSegment: text("target_segment").notNull().default("general_brand"), // premium_affluent | mass_market | youth_student | travelers | pro_sme | general_brand
    provenance: text("provenance").notNull().default("observed"), // observed | inferred
    confidenceScore: integer("confidence_score"),
    sourceCitationsJson: text("source_citations_json").notNull().default("[]"),
    adsJson: text("ads_json").notNull().default("[]"),
    lockedFieldsJson: text("locked_fields_json").notNull().default("[]"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_campaigns_brand_id").on(table.brandId),
    index("idx_campaigns_channel").on(table.channel),
    index("idx_campaigns_theme").on(table.theme),
    index("idx_campaigns_status").on(table.status),
  ]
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

/* =========================================================================
 * F1A Pond-Style Permanent Local Media Cache & Workspace Media Settings
 * ========================================================================= */

export const cachedMediaAssets = sqliteTable(
  "cached_media_assets",
  {
    id: text("id").primaryKey(),
    contentSha256: text("content_sha256").notNull(),
    sourceUrl: text("source_url").notNull(),
    localRelPath: text("local_rel_path").notNull(),
    mimeType: text("mime_type").notNull(),
    mediaKind: text("media_kind").notNull(), // image | thumbnail | video
    width: integer("width"),
    height: integer("height"),
    durationSec: real("duration_sec"),
    sizeBytes: integer("size_bytes").notNull().default(0),
    resolutionCap: text("resolution_cap"), // e.g. 720p | original | null
    status: text("status").notNull().default("cached"), // cached | failed | skipped
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    index("idx_cached_media_assets_sha256").on(table.contentSha256),
    index("idx_cached_media_assets_source_url").on(table.sourceUrl),
  ]
);

export const workspaceMediaSettings = sqliteTable("workspace_media_settings", {
  id: text("id").primaryKey(), // singleton 'default'
  channelVideoPoliciesJson: text("channel_video_policies_json")
    .notNull()
    .default(
      '{"meta":true,"tiktok":true,"linkedin":true,"google_youtube":false,"tv_cinema":false}'
    ),
  maxCacheMb: integer("max_cache_mb").notNull().default(2048),
  updatedAt: text("updated_at").notNull(),
});

/* =========================================================================
 * B4 French Tarifs, Brochure PDF Watcher & Client Pool Monetization Tables
 * ========================================================================= */

export const feeSchedules = sqliteTable(
  "fee_schedules",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id").references(() => projectBrands.id, {
      onDelete: "cascade",
    }),
    bankName: text("bank_name").notNull(),
    offerName: text("offer_name").notNull(),
    isMarketBenchmark: integer("is_market_benchmark", { mode: "boolean" })
      .notNull()
      .default(false),
    effectiveDate: text("effective_date"),
    sourceType: text("source_type").notNull().default("manual"), // datagouv_csv | dit_pdf | tarifs_gouv | agent_mcp | manual
    sourcePdfUrl: text("source_pdf_url"),
    sourcePdfSha256: text("source_pdf_sha256"),
    humanLocked: integer("human_locked", { mode: "boolean" })
      .notNull()
      .default(false),
    citationsJson: text("citations_json").notNull().default("[]"),
    // Standardized CCSF / DIT fee columns
    monthlySubscriptionEur: real("monthly_subscription_eur"),
    annualAccountFeeEur: real("annual_account_fee_eur"),
    annualCardFeeEur: real("annual_card_fee_eur"),
    inactivityFeeMonthEur: real("inactivity_fee_month_eur"),
    freeEurAtmUnlimited: integer("free_eur_atm_unlimited", { mode: "boolean" }),
    freeEurAtmCountMonth: integer("free_eur_atm_count_month"),
    freeEurAtmAmountMonthEur: real("free_eur_atm_amount_month_eur"),
    paidAtmFeeEur: real("paid_atm_fee_eur"),
    paidAtmFeePct: real("paid_atm_fee_pct"),
    fxPaymentPct: real("fx_payment_pct"),
    fxPaymentFixedEur: real("fx_payment_fixed_eur"),
    fxWithdrawalPct: real("fx_withdrawal_pct"),
    fxWithdrawalFixedEur: real("fx_withdrawal_fixed_eur"),
    interventionCommissionEur: real("intervention_commission_eur"),
    sepaRejectFeeEur: real("sepa_reject_fee_eur"),
    overdraftRateTaegPct: real("overdraft_rate_taeg_pct"),
    // Monetization overlay
    linkedOfferId: text("linked_offer_id").references(() => offers.id, {
      onDelete: "set null",
    }),
    frontDoorHook: text("front_door_hook").notNull().default(""),
    revenueLeversJson: text("revenue_levers_json").notNull().default("[]"),
    monetizationNote: text("monetization_note").notNull().default(""),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_fee_schedules_project_id").on(table.projectId),
    index("idx_fee_schedules_project_brand").on(table.projectId, table.brandId),
    index("idx_fee_schedules_project_benchmark").on(
      table.projectId,
      table.isMarketBenchmark
    ),
  ]
);

export const tarifPdfWatches = sqliteTable(
  "tarif_pdf_watches",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    pdfUrl: text("pdf_url").notNull(),
    etag: text("etag"),
    lastModified: text("last_modified"),
    lastSha256: text("last_sha256"),
    lastByteLength: integer("last_byte_length"),
    lastCheckedAt: text("last_checked_at"),
    lastChangedAt: text("last_changed_at"),
    status: text("status").notNull().default("active"), // active | changed | unchanged | error
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_tarif_pdf_watches_project_brand").on(
      table.projectId,
      table.brandId
    ),
    uniqueIndex("idx_tarif_pdf_watches_unique_url").on(
      table.projectId,
      table.brandId,
      table.pdfUrl
    ),
  ]
);

export const feeScheduleSnapshots = sqliteTable(
  "fee_schedule_snapshots",
  {
    id: text("id").primaryKey(),
    feeScheduleId: text("fee_schedule_id")
      .notNull()
      .references(() => feeSchedules.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id").references(() => projectBrands.id, {
      onDelete: "cascade",
    }),
    capturedAt: text("captured_at").notNull(),
    sourceType: text("source_type").notNull(),
    sourcePdfSha256: text("source_pdf_sha256"),
    feesJson: text("fees_json").notNull(),
  },
  (table) => [
    index("idx_fee_schedule_snapshots_schedule_captured").on(
      table.feeScheduleId,
      table.capturedAt
    ),
    index("idx_fee_schedule_snapshots_project").on(table.projectId),
  ]
);

export const clientPoolEstimates = sqliteTable(
  "client_pool_estimates",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    brandId: text("brand_id")
      .notNull()
      .references(() => projectBrands.id, { onDelete: "cascade" }),
    confidence: text("confidence").notNull().default("low"), // low | medium | high
    acquisitionDemographicsJson: text("acquisition_demographics_json")
      .notNull()
      .default("{}"),
    geoDistributionJson: text("geo_distribution_json").notNull().default("{}"),
    segmentSignalsJson: text("segment_signals_json").notNull().default("[]"),
    personaMixJson: text("persona_mix_json").notNull().default("{}"),
    humanLocked: integer("human_locked", { mode: "boolean" })
      .notNull()
      .default(false),
    citationsJson: text("citations_json").notNull().default("[]"),
    computedAt: text("computed_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [
    index("idx_client_pool_estimates_project").on(table.projectId),
    uniqueIndex("idx_client_pool_estimates_unique_brand").on(
      table.projectId,
      table.brandId
    ),
  ]
);
