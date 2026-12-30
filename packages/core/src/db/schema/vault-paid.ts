import { sql } from "drizzle-orm";
import {
  bigint,
  check,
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
  uuid,
} from "drizzle-orm/pg-core";
import { projects, runs } from "./projects.js";
import { workspaces } from "./tenancy.js";

export const connectorSecrets = pgTable(
  "connector_secrets",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    secretKey: text("secret_key").notNull(),
    provider: text("provider").notNull(),
    keyVersion: integer("key_version").notNull().default(1), // 0 = legacy AAD, 1 = workspace-bound AAD
    wrappedDekB64: text("wrapped_dek_b64"),
    ciphertextB64: text("ciphertext_b64").notNull(),
    ivB64: text("iv_b64").notNull(),
    authTagB64: text("auth_tag_b64").notNull(),
    fingerprintSha256: text("fingerprint_sha256").notNull(),
    hintLast4: text("hint_last4").notNull(),
    lastVerifiedAt: timestamp("last_verified_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    unique("uq_connector_secrets_workspace_key").on(
      table.workspaceId,
      table.secretKey,
    ),
    index("idx_connector_secrets_workspace_id").on(table.workspaceId),
    check(
      "chk_connector_secrets_key_version",
      sql`${table.keyVersion} IN (0, 1)`,
    ),
  ],
);

export const approvalTokens = pgTable(
  "approval_tokens",
  {
    tokenId: text("token_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    projectId: text("project_id").notNull(),
    endpoint: text("endpoint").notNull(),
    inputsHash: text("inputs_hash").notNull(),
    inputsHashVersion: integer("inputs_hash_version").notNull().default(2),
    credentialFingerprint: text("credential_fingerprint").notNull(),
    quotedTotalUsd: doublePrecision("quoted_total_usd").notNull(),
    unitPriceMicro: bigint("unit_price_micro", { mode: "number" })
      .notNull()
      .default(0),
    // STRICTLY text (never jsonb) to preserve canonical byte-for-byte JSON key order for hash verification.
    uncachedTargetsJson: text("uncached_targets_json").notNull().default("[]"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "fk_approval_tokens_workspace_project",
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("cascade"),
    index("idx_approval_tokens_workspace_project").on(
      table.workspaceId,
      table.projectId,
    ),
    index("idx_approval_tokens_expires_at").on(table.expiresAt),
    check(
      "chk_approval_tokens_inputs_hash_version",
      sql`${table.inputsHashVersion} >= 1`,
    ),
  ],
);

export const paidOperationAttempts = pgTable(
  "paid_operation_attempts",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    operationKey: text("operation_key").notNull(),
    approvalTokenId: text("approval_token_id").notNull(),
    projectId: text("project_id"),
    runId: text("run_id"),
    pgBossJobId: text("pg_boss_job_id"),
    ownerGenerationToken: uuid("owner_generation_token").notNull(),
    status: text("status").notNull(), // reserved | dispatching | completed | uncertain | failed_not_charged
    idempotencyKey: text("idempotency_key").notNull(),
    unitPriceMicro: bigint("unit_price_micro", { mode: "number" })
      .notNull()
      .default(0),
    credentialFingerprint: text("credential_fingerprint").notNull(),
    reservedAt: timestamp("reserved_at", { withTimezone: true }).notNull(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
    }).notNull(),
    resolutionAuditJson: jsonb("resolution_audit_json").$type<Record<
      string,
      unknown
    > | null>(),
  },
  (table) => [
    unique("uq_paid_op_attempts_ws_key_id").on(
      table.workspaceId,
      table.operationKey,
      table.id,
    ),
    unique("uq_paid_op_attempts_token_key").on(
      table.approvalTokenId,
      table.operationKey,
    ),
    // Postgres 15+ column-specific `ON DELETE SET NULL ("project_id")` in 0000_v2_baseline.sql
    // preserves audit retention when a project is deleted while keeping workspace_id NOT NULL.
    foreignKey({
      name: "fk_paid_op_attempts_workspace_project",
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("set null"),
    // Postgres 15+ column-specific `ON DELETE SET NULL ("run_id")` in 0000_v2_baseline.sql
    // enforces run belongs to project_id and preserves project_id if only run is deleted.
    foreignKey({
      name: "fk_paid_op_attempts_project_run",
      columns: [table.projectId, table.runId],
      foreignColumns: [runs.projectId, runs.id],
    }).onDelete("set null"),
    index("idx_paid_op_attempts_ws_key_status").on(
      table.workspaceId,
      table.operationKey,
      table.status,
    ),
    index("idx_paid_op_attempts_run_id").on(table.runId),
    index("idx_paid_op_attempts_lease").on(table.status, table.leaseExpiresAt),
    check(
      "chk_paid_op_attempts_run_requires_project",
      sql`${table.runId} IS NULL OR ${table.projectId} IS NOT NULL`,
    ),
    check(
      "chk_paid_op_attempts_status",
      sql`${table.status} IN ('reserved', 'dispatching', 'completed', 'uncertain', 'failed_not_charged')`,
    ),
  ],
);

export const paidOperations = pgTable(
  "paid_operations",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    operationKey: text("operation_key").notNull(),
    endpoint: text("endpoint").notNull(),
    metaPageId: text("meta_page_id").notNull(),
    country: text("country").notNull(),
    projectId: text("project_id"),
    runId: text("run_id"),
    approvalTokenId: text("approval_token_id"),
    lastAttemptId: text("last_attempt_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull(), // in_flight | completed | uncertain | failed_not_charged
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    resolutionAuditJson: jsonb("resolution_audit_json").$type<Record<
      string,
      unknown
    > | null>(),
  },
  (table) => [
    primaryKey({
      name: "pk_paid_operations",
      columns: [table.workspaceId, table.operationKey],
    }),
    // Postgres 15+ column-specific `ON DELETE SET NULL ("project_id")` in 0000_v2_baseline.sql
    foreignKey({
      name: "fk_paid_operations_workspace_project",
      columns: [table.workspaceId, table.projectId],
      foreignColumns: [projects.workspaceId, projects.id],
    }).onDelete("set null"),
    // Postgres 15+ column-specific `ON DELETE SET NULL ("run_id")` in 0000_v2_baseline.sql
    foreignKey({
      name: "fk_paid_operations_project_run",
      columns: [table.projectId, table.runId],
      foreignColumns: [runs.projectId, runs.id],
    }).onDelete("set null"),
    // Postgres 15+ column-specific `ON DELETE SET NULL ("last_attempt_id")` in 0000_v2_baseline.sql
    foreignKey({
      name: "fk_paid_operations_last_attempt",
      columns: [table.workspaceId, table.operationKey, table.lastAttemptId],
      foreignColumns: [
        paidOperationAttempts.workspaceId,
        paidOperationAttempts.operationKey,
        paidOperationAttempts.id,
      ],
    }).onDelete("set null"),
    index("idx_paid_operations_workspace_status").on(
      table.workspaceId,
      table.status,
    ),
    index("idx_paid_operations_run_id").on(table.runId),
    check(
      "chk_paid_operations_run_requires_project",
      sql`${table.runId} IS NULL OR ${table.projectId} IS NOT NULL`,
    ),
    check(
      "chk_paid_operations_status",
      sql`${table.status} IN ('in_flight', 'completed', 'uncertain', 'failed_not_charged')`,
    ),
  ],
);
