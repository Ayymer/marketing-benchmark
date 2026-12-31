import {
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { projectBrands } from "./projects.js";

export const brandProfiles = pgTable("brand_profiles", {
  brandId: text("brand_id")
    .primaryKey()
    .references(() => projectBrands.id, { onDelete: "cascade" }),
  targetAudience: text("target_audience").notNull().default(""),
  valueProposition: text("value_proposition").notNull().default(""),
  toneOfVoice: text("tone_of_voice").notNull().default(""),
  visualGuidelines: text("visual_guidelines").notNull().default(""),
  editorialNotes: text("editorial_notes").notNull().default(""),
  lockedFieldsJson: jsonb("locked_fields_json")
    .$type<string[]>()
    .notNull()
    .default([]),
  draftSourcesJson: jsonb("draft_sources_json")
    .$type<unknown[]>()
    .notNull()
    .default([]),
  reasonsToBelieveJson: jsonb("reasons_to_believe_json")
    .$type<unknown[]>()
    .notNull()
    .default([]),
  showcaseItemsJson: jsonb("showcase_items_json")
    .$type<unknown[]>()
    .notNull()
    .default([]),
  revision: integer("revision").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const brandSearchSnippets = pgTable(
  "brand_search_snippets",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    engine: text("engine").notNull().default("Google"), // Google | Kagi | Bing | Other
    query: text("query").notNull(),
    locale: text("locale").notNull().default("fr-FR"),
    capturedDate: text("captured_date").notNull(),
    publisher: text("publisher").notNull().default(""),
    url: text("url").notNull(),
    snippet: text("snippet").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_brand_search_snippets_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_brand_search_snippets_project_id").on(table.projectId),
    index("idx_brand_search_snippets_brand_id").on(table.brandId),
  ],
);

export const brandingDrafts = pgTable(
  "branding_drafts",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    status: text("status").notNull().default("pending"), // pending | accepted | rejected
    sourceAgent: text("source_agent").notNull().default(""),
    baseSnapshotFingerprint: text("base_snapshot_fingerprint").notNull(),
    proposedFieldsJson: jsonb("proposed_fields_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    citationsJson: jsonb("citations_json")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    notes: text("notes").notNull().default(""),
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "fk_branding_drafts_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_branding_drafts_project_id").on(table.projectId),
    index("idx_branding_drafts_brand_status").on(table.brandId, table.status),
  ],
);

export const offers = pgTable(
  "offers",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    title: text("title").notNull(),
    category: text("category").notNull().default(""),
    priceSummary: text("price_summary").notNull().default(""),
    conditions: text("conditions").notNull().default(""),
    welcomeBonus: text("welcome_bonus").notNull().default(""),
    targetInsight: text("target_insight").notNull().default(""),
    sourceUrl: text("source_url"),
    status: text("status").notNull().default("active"), // active | draft | archived
    lockedFieldsJson: jsonb("locked_fields_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    position: integer("position").notNull().default(0),
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_offers_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    unique("uq_offers_project_id").on(table.projectId, table.id),
    unique("uq_offers_brand_id").on(table.brandId, table.id),
    index("idx_offers_project_id").on(table.projectId),
    index("idx_offers_brand_id").on(table.brandId),
  ],
);

export const priceChartItems = pgTable(
  "price_chart_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
    metricKey: text("metric_key").notNull(),
    metricLabel: text("metric_label").notNull(),
    valueText: text("value_text").notNull().default(""),
    notes: text("notes").notNull().default(""),
    sourceUrl: text("source_url"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_price_chart_items_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    index("idx_price_chart_project_id").on(table.projectId),
    index("idx_price_chart_brand_id").on(table.brandId),
    uniqueIndex("idx_price_chart_unique_cell").on(
      table.projectId,
      table.brandId,
      table.metricKey,
    ),
  ],
);

export const campaigns = pgTable(
  "campaigns",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    brandId: text("brand_id").notNull(),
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
    sourceCitationsJson: jsonb("source_citations_json")
      .$type<unknown[]>()
      .notNull()
      .default([]),
    adsJson: jsonb("ads_json").$type<unknown[]>().notNull().default([]),
    lockedFieldsJson: jsonb("locked_fields_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    revision: integer("revision").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    foreignKey({
      name: "fk_campaigns_project_brand",
      columns: [table.projectId, table.brandId],
      foreignColumns: [projectBrands.projectId, projectBrands.id],
    }).onDelete("cascade"),
    unique("uq_campaigns_brand_id").on(table.brandId, table.id),
    index("idx_campaigns_project_id").on(table.projectId),
    index("idx_campaigns_brand_id").on(table.brandId),
    index("idx_campaigns_channel").on(table.channel),
    index("idx_campaigns_theme").on(table.theme),
    index("idx_campaigns_status").on(table.status),
  ],
);

export const offerCampaigns = pgTable(
  "offer_campaigns",
  {
    brandId: text("brand_id").notNull(),
    offerId: text("offer_id").notNull(),
    campaignId: text("campaign_id").notNull(),
  },
  (table) => [
    primaryKey({
      name: "pk_offer_campaigns",
      columns: [table.offerId, table.campaignId],
    }),
    foreignKey({
      name: "fk_offer_campaigns_brand_offer",
      columns: [table.brandId, table.offerId],
      foreignColumns: [offers.brandId, offers.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "fk_offer_campaigns_brand_campaign",
      columns: [table.brandId, table.campaignId],
      foreignColumns: [campaigns.brandId, campaigns.id],
    }).onDelete("cascade"),
    index("idx_offer_campaigns_campaign_id").on(table.campaignId),
    index("idx_offer_campaigns_brand_id").on(table.brandId),
  ],
);
