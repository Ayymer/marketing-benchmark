CREATE TABLE "cached_media_assets" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"content_sha256" text NOT NULL,
	"source_url" text NOT NULL,
	"local_rel_path" text NOT NULL,
	"mime_type" text NOT NULL,
	"media_kind" text NOT NULL,
	"width" integer,
	"height" integer,
	"duration_sec" double precision,
	"size_bytes" bigint DEFAULT 0 NOT NULL,
	"resolution_cap" text,
	"status" text DEFAULT 'cached' NOT NULL,
	"ref_count" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chk_cached_media_assets_ref_count" CHECK ("cached_media_assets"."ref_count" >= 0),
	CONSTRAINT "chk_cached_media_assets_size_bytes" CHECK ("cached_media_assets"."size_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "external_comms_items" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"title" text NOT NULL,
	"category" text DEFAULT 'other' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"source_url" text,
	"published_at" text,
	"sentiment" text DEFAULT 'neutral' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"human_locked" boolean DEFAULT false NOT NULL,
	"citations_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text DEFAULT 'human' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "manual_captures" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"section" text NOT NULL,
	"slot_key" text NOT NULL,
	"title" text NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"file_name" text NOT NULL,
	"stored_rel_path" text NOT NULL,
	"content_sha256" text,
	"mime_type" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"flow_id" text,
	"flow_name" text,
	"flow_category" text,
	"step_order" integer,
	"step_caption" text
);
--> statement-breakpoint
CREATE TABLE "security_incidents_items" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"title" text NOT NULL,
	"category" text DEFAULT 'other' NOT NULL,
	"severity" text DEFAULT 'medium' NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"source_url" text,
	"occurred_at" text,
	"status" text DEFAULT 'draft' NOT NULL,
	"human_locked" boolean DEFAULT false NOT NULL,
	"citations_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" text DEFAULT 'human' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "swipe_board_items" (
	"id" text PRIMARY KEY NOT NULL,
	"board_id" text NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"item_type" text NOT NULL,
	"ref_id" text NOT NULL,
	"title" text NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"thumbnail_url" text,
	"source_url" text,
	"tags_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "swipe_boards" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_swipe_boards_project_id" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "workspace_media_settings" (
	"workspace_id" text PRIMARY KEY NOT NULL,
	"channel_video_policies_json" jsonb DEFAULT '{"meta":true,"tiktok":true,"linkedin":true,"google_youtube":false,"tv_cinema":false}'::jsonb NOT NULL,
	"max_cache_mb" integer DEFAULT 2048 NOT NULL,
	"reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "chk_workspace_media_settings_max_cache_mb" CHECK ("workspace_media_settings"."max_cache_mb" >= 0),
	CONSTRAINT "chk_workspace_media_settings_reserved_bytes" CHECK ("workspace_media_settings"."reserved_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "collector_cache" (
	"workspace_id" text NOT NULL,
	"cache_key" text NOT NULL,
	"capability" text NOT NULL,
	"provider" text NOT NULL,
	"domain" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pk_collector_cache" PRIMARY KEY("workspace_id","cache_key")
);
--> statement-breakpoint
CREATE TABLE "folders" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_folders_workspace_id" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "observations" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"capability" text NOT NULL,
	"provider" text NOT NULL,
	"endpoint" text NOT NULL,
	"schema_version" text NOT NULL,
	"status" text NOT NULL,
	"latency_ms" integer DEFAULT 0 NOT NULL,
	"cached" boolean DEFAULT false NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"evidence_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"typed_value_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"warnings_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"links_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error_json" jsonb,
	"fetched_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_observations_task_key" UNIQUE("run_id","brand_id","capability","provider","endpoint")
);
--> statement-breakpoint
CREATE TABLE "project_brands" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"domain" text NOT NULL,
	"name" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"aliases_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"overrides_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "uq_project_brands_project_id" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"folder_id" text,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"country" text DEFAULT 'FR' NOT NULL,
	"preset_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_projects_workspace_id" UNIQUE("workspace_id","id")
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"status" text NOT NULL,
	"layer_scope" text NOT NULL,
	"inputs_snapshot_json" jsonb NOT NULL,
	"quoted_cost_usd" double precision DEFAULT 0 NOT NULL,
	"actual_cost_usd" double precision,
	"cost_status" text DEFAULT 'free' NOT NULL,
	"progress_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone,
	"dispatched_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "uq_runs_project_id" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "client_pool_estimates" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"confidence" text DEFAULT 'low' NOT NULL,
	"acquisition_demographics_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"geo_distribution_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"segment_signals_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"persona_mix_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"human_locked" boolean DEFAULT false NOT NULL,
	"created_by" text DEFAULT 'human' NOT NULL,
	"citations_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"computed_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fee_schedule_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "fee_schedule_snapshots_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"fee_schedule_id" text NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text,
	"captured_at" timestamp with time zone NOT NULL,
	"source_type" text NOT NULL,
	"source_pdf_sha256" text,
	"fees_json" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fee_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text,
	"bank_name" text NOT NULL,
	"offer_name" text NOT NULL,
	"is_market_benchmark" boolean DEFAULT false NOT NULL,
	"sync_key" text,
	"effective_date" text,
	"source_type" text DEFAULT 'manual' NOT NULL,
	"source_pdf_url" text,
	"source_pdf_sha256" text,
	"human_locked" boolean DEFAULT false NOT NULL,
	"created_by" text DEFAULT 'human' NOT NULL,
	"citations_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"monthly_subscription_eur" double precision,
	"annual_account_fee_eur" double precision,
	"annual_card_fee_eur" double precision,
	"inactivity_fee_month_eur" double precision,
	"free_eur_atm_unlimited" boolean,
	"free_eur_atm_count_month" integer,
	"free_eur_atm_amount_month_eur" double precision,
	"paid_atm_fee_eur" double precision,
	"paid_atm_fee_pct" double precision,
	"fx_payment_pct" double precision,
	"fx_payment_fixed_eur" double precision,
	"fx_withdrawal_pct" double precision,
	"fx_withdrawal_fixed_eur" double precision,
	"intervention_commission_eur" double precision,
	"sepa_reject_fee_eur" double precision,
	"overdraft_rate_taeg_pct" double precision,
	"linked_offer_id" text,
	"front_door_hook" text DEFAULT '' NOT NULL,
	"revenue_levers_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"monetization_note" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_fee_schedules_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "chk_fee_schedules_benchmark_or_brand" CHECK ("fee_schedules"."is_market_benchmark" = true OR "fee_schedules"."brand_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "tarif_pdf_watches" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"label" text NOT NULL,
	"pdf_url" text NOT NULL,
	"etag" text,
	"last_modified" text,
	"last_sha256" text,
	"last_byte_length" bigint,
	"last_checked_at" timestamp with time zone,
	"last_changed_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_api_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash_sha256" text NOT NULL,
	"scopes_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_agent_api_keys_prefix" CHECK (starts_with("agent_api_keys"."key_prefix", 'prc_pat_'))
);
--> statement-breakpoint
CREATE TABLE "auth_account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scope" text,
	"password" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_auth_account_provider_account" UNIQUE("provider_id","account_id")
);
--> statement-breakpoint
CREATE TABLE "auth_session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workspace_invites" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text NOT NULL,
	"token_hash_sha256" text NOT NULL,
	"invited_by_user_id" text,
	"expires_at" timestamp with time zone NOT NULL,
	"accepted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_workspace_invites_role" CHECK ("workspace_invites"."role" IN ('owner', 'editor', 'viewer'))
);
--> statement-breakpoint
CREATE TABLE "workspace_members" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_workspace_members_workspace_user" UNIQUE("workspace_id","user_id"),
	CONSTRAINT "chk_workspace_members_role" CHECK ("workspace_members"."role" IN ('owner', 'editor', 'viewer')),
	CONSTRAINT "chk_workspace_members_status" CHECK ("workspace_members"."status" IN ('active', 'suspended', 'removed'))
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "approval_tokens" (
	"token_id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"project_id" text NOT NULL,
	"endpoint" text NOT NULL,
	"inputs_hash" text NOT NULL,
	"inputs_hash_version" integer DEFAULT 2 NOT NULL,
	"credential_fingerprint" text NOT NULL,
	"quoted_total_usd" double precision NOT NULL,
	"unit_price_micro" bigint DEFAULT 0 NOT NULL,
	"uncached_targets_json" text DEFAULT '[]' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_approval_tokens_inputs_hash_version" CHECK ("approval_tokens"."inputs_hash_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "connector_secrets" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"secret_key" text NOT NULL,
	"provider" text NOT NULL,
	"key_version" integer DEFAULT 1 NOT NULL,
	"wrapped_dek_b64" text,
	"ciphertext_b64" text NOT NULL,
	"iv_b64" text NOT NULL,
	"auth_tag_b64" text NOT NULL,
	"fingerprint_sha256" text NOT NULL,
	"hint_last4" text NOT NULL,
	"last_verified_at" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_connector_secrets_workspace_key" UNIQUE("workspace_id","secret_key"),
	CONSTRAINT "chk_connector_secrets_key_version" CHECK ("connector_secrets"."key_version" IN (0, 1))
);
--> statement-breakpoint
CREATE TABLE "paid_operation_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"workspace_id" text NOT NULL,
	"operation_key" text NOT NULL,
	"approval_token_id" text NOT NULL,
	"project_id" text,
	"run_id" text,
	"pg_boss_job_id" text,
	"owner_generation_token" uuid NOT NULL,
	"status" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"unit_price_micro" bigint DEFAULT 0 NOT NULL,
	"credential_fingerprint" text NOT NULL,
	"reserved_at" timestamp with time zone NOT NULL,
	"dispatched_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"resolution_audit_json" jsonb,
	CONSTRAINT "uq_paid_op_attempts_ws_key_id" UNIQUE("workspace_id","operation_key","id"),
	CONSTRAINT "uq_paid_op_attempts_token_key" UNIQUE("approval_token_id","operation_key"),
	CONSTRAINT "chk_paid_op_attempts_run_requires_project" CHECK ("paid_operation_attempts"."run_id" IS NULL OR "paid_operation_attempts"."project_id" IS NOT NULL),
	CONSTRAINT "chk_paid_op_attempts_status" CHECK ("paid_operation_attempts"."status" IN ('reserved', 'dispatching', 'completed', 'uncertain', 'failed_not_charged'))
);
--> statement-breakpoint
CREATE TABLE "paid_operations" (
	"workspace_id" text NOT NULL,
	"operation_key" text NOT NULL,
	"endpoint" text NOT NULL,
	"meta_page_id" text NOT NULL,
	"country" text NOT NULL,
	"project_id" text,
	"run_id" text,
	"approval_token_id" text,
	"last_attempt_id" text,
	"idempotency_key" text NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"resolution_audit_json" jsonb,
	CONSTRAINT "pk_paid_operations" PRIMARY KEY("workspace_id","operation_key"),
	CONSTRAINT "chk_paid_operations_run_requires_project" CHECK ("paid_operations"."run_id" IS NULL OR "paid_operations"."project_id" IS NOT NULL),
	CONSTRAINT "chk_paid_operations_status" CHECK ("paid_operations"."status" IN ('in_flight', 'completed', 'uncertain', 'failed_not_charged'))
);
--> statement-breakpoint
CREATE TABLE "brand_profiles" (
	"brand_id" text PRIMARY KEY NOT NULL,
	"target_audience" text DEFAULT '' NOT NULL,
	"value_proposition" text DEFAULT '' NOT NULL,
	"tone_of_voice" text DEFAULT '' NOT NULL,
	"visual_guidelines" text DEFAULT '' NOT NULL,
	"editorial_notes" text DEFAULT '' NOT NULL,
	"locked_fields_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"draft_sources_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reasons_to_believe_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"showcase_items_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "brand_search_snippets" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"engine" text DEFAULT 'Google' NOT NULL,
	"query" text NOT NULL,
	"locale" text DEFAULT 'fr-FR' NOT NULL,
	"captured_date" text NOT NULL,
	"publisher" text DEFAULT '' NOT NULL,
	"url" text NOT NULL,
	"snippet" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "branding_drafts" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"source_agent" text DEFAULT '' NOT NULL,
	"base_snapshot_fingerprint" text NOT NULL,
	"proposed_fields_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"citations_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"reviewed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "campaigns" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"objective" text DEFAULT '' NOT NULL,
	"target_audience" text DEFAULT '' NOT NULL,
	"key_message" text DEFAULT '' NOT NULL,
	"cta_text" text DEFAULT '' NOT NULL,
	"landing_url" text,
	"start_date" text,
	"end_date" text,
	"estimated_reach" text,
	"source_type" text DEFAULT 'manual' NOT NULL,
	"channel" text DEFAULT 'meta' NOT NULL,
	"country" text DEFAULT 'FR' NOT NULL,
	"format" text DEFAULT 'image' NOT NULL,
	"theme" text DEFAULT 'other' NOT NULL,
	"target_segment" text DEFAULT 'general_brand' NOT NULL,
	"provenance" text DEFAULT 'observed' NOT NULL,
	"confidence_score" integer,
	"source_citations_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ads_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"locked_fields_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_campaigns_brand_id" UNIQUE("brand_id","id")
);
--> statement-breakpoint
CREATE TABLE "offer_campaigns" (
	"brand_id" text NOT NULL,
	"offer_id" text NOT NULL,
	"campaign_id" text NOT NULL,
	CONSTRAINT "pk_offer_campaigns" PRIMARY KEY("offer_id","campaign_id")
);
--> statement-breakpoint
CREATE TABLE "offers" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"title" text NOT NULL,
	"category" text DEFAULT '' NOT NULL,
	"price_summary" text DEFAULT '' NOT NULL,
	"conditions" text DEFAULT '' NOT NULL,
	"welcome_bonus" text DEFAULT '' NOT NULL,
	"target_insight" text DEFAULT '' NOT NULL,
	"source_url" text,
	"status" text DEFAULT 'active' NOT NULL,
	"locked_fields_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_offers_project_id" UNIQUE("project_id","id"),
	CONSTRAINT "uq_offers_brand_id" UNIQUE("brand_id","id")
);
--> statement-breakpoint
CREATE TABLE "price_chart_items" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"brand_id" text NOT NULL,
	"metric_key" text NOT NULL,
	"metric_label" text NOT NULL,
	"value_text" text DEFAULT '' NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"source_url" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cached_media_assets" ADD CONSTRAINT "cached_media_assets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "external_comms_items" ADD CONSTRAINT "fk_external_comms_items_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "manual_captures" ADD CONSTRAINT "fk_manual_captures_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "security_incidents_items" ADD CONSTRAINT "fk_security_incidents_items_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "swipe_board_items" ADD CONSTRAINT "fk_swipe_board_items_project_board" FOREIGN KEY ("project_id","board_id") REFERENCES "swipe_boards"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "swipe_board_items" ADD CONSTRAINT "fk_swipe_board_items_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "swipe_boards" ADD CONSTRAINT "swipe_boards_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_media_settings" ADD CONSTRAINT "workspace_media_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "collector_cache" ADD CONSTRAINT "collector_cache_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "folders" ADD CONSTRAINT "folders_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observations" ADD CONSTRAINT "fk_observations_project_run" FOREIGN KEY ("project_id","run_id") REFERENCES "runs"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "observations" ADD CONSTRAINT "fk_observations_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_brands" ADD CONSTRAINT "project_brands_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "fk_projects_workspace_folder" FOREIGN KEY ("workspace_id","folder_id") REFERENCES "folders"("workspace_id","id") ON DELETE SET NULL ("folder_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_pool_estimates" ADD CONSTRAINT "fk_client_pool_estimates_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_schedule_snapshots" ADD CONSTRAINT "fk_fee_schedule_snapshots_project_schedule" FOREIGN KEY ("project_id","fee_schedule_id") REFERENCES "fee_schedules"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_schedule_snapshots" ADD CONSTRAINT "fk_fee_schedule_snapshots_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_schedules" ADD CONSTRAINT "fee_schedules_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_schedules" ADD CONSTRAINT "fk_fee_schedules_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fee_schedules" ADD CONSTRAINT "fk_fee_schedules_project_linked_offer" FOREIGN KEY ("project_id","linked_offer_id") REFERENCES "offers"("project_id","id") ON DELETE SET NULL ("linked_offer_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tarif_pdf_watches" ADD CONSTRAINT "fk_tarif_pdf_watches_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD CONSTRAINT "agent_api_keys_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_api_keys" ADD CONSTRAINT "agent_api_keys_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_account" ADD CONSTRAINT "auth_account_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_session" ADD CONSTRAINT "auth_session_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_invites" ADD CONSTRAINT "workspace_invites_invited_by_user_id_auth_user_id_fk" FOREIGN KEY ("invited_by_user_id") REFERENCES "auth_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_members" ADD CONSTRAINT "workspace_members_user_id_auth_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "auth_user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_tokens" ADD CONSTRAINT "fk_approval_tokens_workspace_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "projects"("workspace_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connector_secrets" ADD CONSTRAINT "connector_secrets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paid_operation_attempts" ADD CONSTRAINT "paid_operation_attempts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paid_operation_attempts" ADD CONSTRAINT "fk_paid_op_attempts_workspace_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "projects"("workspace_id","id") ON DELETE SET NULL ("project_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paid_operation_attempts" ADD CONSTRAINT "fk_paid_op_attempts_project_run" FOREIGN KEY ("project_id","run_id") REFERENCES "runs"("project_id","id") ON DELETE SET NULL ("run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paid_operations" ADD CONSTRAINT "paid_operations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paid_operations" ADD CONSTRAINT "fk_paid_operations_workspace_project" FOREIGN KEY ("workspace_id","project_id") REFERENCES "projects"("workspace_id","id") ON DELETE SET NULL ("project_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paid_operations" ADD CONSTRAINT "fk_paid_operations_project_run" FOREIGN KEY ("project_id","run_id") REFERENCES "runs"("project_id","id") ON DELETE SET NULL ("run_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paid_operations" ADD CONSTRAINT "fk_paid_operations_last_attempt" FOREIGN KEY ("workspace_id","operation_key","last_attempt_id") REFERENCES "paid_operation_attempts"("workspace_id","operation_key","id") ON DELETE SET NULL ("last_attempt_id") ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_profiles" ADD CONSTRAINT "brand_profiles_brand_id_project_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "project_brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "brand_search_snippets" ADD CONSTRAINT "fk_brand_search_snippets_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "branding_drafts" ADD CONSTRAINT "fk_branding_drafts_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "campaigns" ADD CONSTRAINT "fk_campaigns_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_campaigns" ADD CONSTRAINT "fk_offer_campaigns_brand_offer" FOREIGN KEY ("brand_id","offer_id") REFERENCES "offers"("brand_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offer_campaigns" ADD CONSTRAINT "fk_offer_campaigns_brand_campaign" FOREIGN KEY ("brand_id","campaign_id") REFERENCES "campaigns"("brand_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "offers" ADD CONSTRAINT "fk_offers_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_chart_items" ADD CONSTRAINT "fk_price_chart_items_project_brand" FOREIGN KEY ("project_id","brand_id") REFERENCES "project_brands"("project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_cached_media_assets_ws_sha256" ON "cached_media_assets" USING btree ("workspace_id","content_sha256");--> statement-breakpoint
CREATE INDEX "idx_cached_media_assets_ws_source_url" ON "cached_media_assets" USING btree ("workspace_id","source_url");--> statement-breakpoint
CREATE INDEX "idx_cached_media_assets_ws_rel_path" ON "cached_media_assets" USING btree ("workspace_id","local_rel_path");--> statement-breakpoint
CREATE INDEX "idx_cached_media_assets_ws_status_created" ON "cached_media_assets" USING btree ("workspace_id","status","created_at");--> statement-breakpoint
CREATE INDEX "idx_external_comms_project_id" ON "external_comms_items" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_external_comms_brand_id" ON "external_comms_items" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "idx_external_comms_brand_status" ON "external_comms_items" USING btree ("brand_id","status");--> statement-breakpoint
CREATE INDEX "idx_manual_captures_project_id" ON "manual_captures" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_manual_captures_brand_section" ON "manual_captures" USING btree ("brand_id","section");--> statement-breakpoint
CREATE INDEX "idx_manual_captures_flow_steps" ON "manual_captures" USING btree ("project_id","brand_id","flow_id","step_order");--> statement-breakpoint
CREATE INDEX "idx_security_incidents_project_id" ON "security_incidents_items" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_security_incidents_brand_id" ON "security_incidents_items" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "idx_security_incidents_brand_status" ON "security_incidents_items" USING btree ("brand_id","status");--> statement-breakpoint
CREATE INDEX "idx_swipe_board_items_project_id" ON "swipe_board_items" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_swipe_board_items_board_position" ON "swipe_board_items" USING btree ("board_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_swipe_board_items_unique_pin" ON "swipe_board_items" USING btree ("board_id","brand_id","item_type","ref_id");--> statement-breakpoint
CREATE INDEX "idx_swipe_boards_project_updated" ON "swipe_boards" USING btree ("project_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_collector_cache_workspace_expires" ON "collector_cache" USING btree ("workspace_id","expires_at");--> statement-breakpoint
CREATE INDEX "idx_folders_workspace_position" ON "folders" USING btree ("workspace_id","position");--> statement-breakpoint
CREATE INDEX "idx_observations_project_id" ON "observations" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_observations_run_id" ON "observations" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "idx_observations_brand_cap" ON "observations" USING btree ("brand_id","capability");--> statement-breakpoint
CREATE INDEX "idx_project_brands_project_id" ON "project_brands" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_projects_folder_id" ON "projects" USING btree ("folder_id");--> statement-breakpoint
CREATE INDEX "idx_projects_workspace_updated" ON "projects" USING btree ("workspace_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_runs_project_id" ON "runs" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_runs_status" ON "runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_client_pool_estimates_project" ON "client_pool_estimates" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_client_pool_estimates_unique_brand" ON "client_pool_estimates" USING btree ("project_id","brand_id");--> statement-breakpoint
CREATE INDEX "idx_fee_schedule_snapshots_schedule_captured_seq" ON "fee_schedule_snapshots" USING btree ("fee_schedule_id","captured_at","seq");--> statement-breakpoint
CREATE INDEX "idx_fee_schedule_snapshots_project" ON "fee_schedule_snapshots" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_fee_schedules_project_id" ON "fee_schedules" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_fee_schedules_project_brand" ON "fee_schedules" USING btree ("project_id","brand_id");--> statement-breakpoint
CREATE INDEX "idx_fee_schedules_project_benchmark" ON "fee_schedules" USING btree ("project_id","is_market_benchmark");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_fee_schedules_project_sync_key" ON "fee_schedules" USING btree ("project_id","sync_key") WHERE "fee_schedules"."sync_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_tarif_pdf_watches_project_brand" ON "tarif_pdf_watches" USING btree ("project_id","brand_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_tarif_pdf_watches_unique_url" ON "tarif_pdf_watches" USING btree ("project_id","brand_id","pdf_url");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_agent_api_keys_hash" ON "agent_api_keys" USING btree ("key_hash_sha256");--> statement-breakpoint
CREATE INDEX "idx_agent_api_keys_workspace_id" ON "agent_api_keys" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "idx_agent_api_keys_user_id" ON "agent_api_keys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_auth_account_user_id" ON "auth_account" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_auth_session_token" ON "auth_session" USING btree ("token");--> statement-breakpoint
CREATE INDEX "idx_auth_session_user_id" ON "auth_session" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_auth_user_email" ON "auth_user" USING btree ("email");--> statement-breakpoint
CREATE INDEX "idx_auth_verification_identifier" ON "auth_verification" USING btree ("identifier");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workspace_invites_token_hash" ON "workspace_invites" USING btree ("token_hash_sha256");--> statement-breakpoint
CREATE INDEX "idx_workspace_invites_workspace_email" ON "workspace_invites" USING btree ("workspace_id","email");--> statement-breakpoint
CREATE INDEX "idx_workspace_members_user_id" ON "workspace_members" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workspaces_slug" ON "workspaces" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "idx_approval_tokens_workspace_project" ON "approval_tokens" USING btree ("workspace_id","project_id");--> statement-breakpoint
CREATE INDEX "idx_approval_tokens_expires_at" ON "approval_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_connector_secrets_workspace_id" ON "connector_secrets" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "idx_paid_op_attempts_ws_key_status" ON "paid_operation_attempts" USING btree ("workspace_id","operation_key","status");--> statement-breakpoint
CREATE INDEX "idx_paid_op_attempts_run_id" ON "paid_operation_attempts" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "idx_paid_op_attempts_lease" ON "paid_operation_attempts" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE INDEX "idx_paid_operations_workspace_status" ON "paid_operations" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "idx_paid_operations_run_id" ON "paid_operations" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "idx_brand_search_snippets_project_id" ON "brand_search_snippets" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_brand_search_snippets_brand_id" ON "brand_search_snippets" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "idx_branding_drafts_project_id" ON "branding_drafts" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_branding_drafts_brand_status" ON "branding_drafts" USING btree ("brand_id","status");--> statement-breakpoint
CREATE INDEX "idx_campaigns_project_id" ON "campaigns" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_campaigns_brand_id" ON "campaigns" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "idx_campaigns_channel" ON "campaigns" USING btree ("channel");--> statement-breakpoint
CREATE INDEX "idx_campaigns_theme" ON "campaigns" USING btree ("theme");--> statement-breakpoint
CREATE INDEX "idx_campaigns_status" ON "campaigns" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_offer_campaigns_campaign_id" ON "offer_campaigns" USING btree ("campaign_id");--> statement-breakpoint
CREATE INDEX "idx_offer_campaigns_brand_id" ON "offer_campaigns" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "idx_offers_project_id" ON "offers" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_offers_brand_id" ON "offers" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "idx_price_chart_project_id" ON "price_chart_items" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_price_chart_brand_id" ON "price_chart_items" USING btree ("brand_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_price_chart_unique_cell" ON "price_chart_items" USING btree ("project_id","brand_id","metric_key");--> statement-breakpoint
CREATE OR REPLACE FUNCTION "clear_paid_refs_on_project_delete"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
	EXECUTE format(
		'UPDATE %I."paid_operations" SET "run_id" = NULL, "project_id" = NULL WHERE "workspace_id" = $1 AND "project_id" = $2',
		TG_TABLE_SCHEMA
	) USING OLD."workspace_id", OLD."id";
	EXECUTE format(
		'UPDATE %I."paid_operation_attempts" SET "run_id" = NULL, "project_id" = NULL WHERE "workspace_id" = $1 AND "project_id" = $2',
		TG_TABLE_SCHEMA
	) USING OLD."workspace_id", OLD."id";
	RETURN OLD;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "trg_projects_clear_paid_refs_before_delete"
BEFORE DELETE ON "projects"
FOR EACH ROW
EXECUTE FUNCTION "clear_paid_refs_on_project_delete"();
