import type { AppDb } from "../db/client.js";
import type { StorageProvider } from "../ports/index.js";
import type { VaultKeyProviderOptions } from "../vault/key-provider.js";

export type MigrationErrorCode =
  | "INVALID_OPTIONS"
  | "SNAPSHOT_ERROR"
  | "ACTIVE_WRITER_DETECTED"
  | "INTEGRITY_ERROR"
  | "LINEAGE_ERROR"
  | "DATA_INTEGRITY_ERROR"
  | "CONFLICT_ERROR"
  | "BLOB_SECURITY_ERROR"
  | "BLOB_MISSING_ERROR"
  | "BLOB_VERIFICATION_ERROR"
  | "STAGE2_FAILED"
  | "STAGE2_AMBIGUOUS"
  | "VERIFICATION_FAILED";

export class MigrationError extends Error {
  public readonly code: MigrationErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: MigrationErrorCode,
    message: string,
    details?: Record<string, unknown>,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "MigrationError";
    this.code = code;
    this.details = details;
  }
}

export type SqliteSchemaLineage = "v7" | "v8_f1a" | "v8_b4" | "m0_v9_plus";

export const MIGRATED_DOMAIN_TABLES = [
  "folders",
  "projects",
  "project_brands",
  "runs",
  "observations",
  "collector_cache",
  "connector_secrets",
  "approval_tokens",
  "paid_operation_attempts",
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
  "workspace_media_settings",
  "cached_media_assets",
  "fee_schedules",
  "tarif_pdf_watches",
  "fee_schedule_snapshots",
  "client_pool_estimates",
] as const;

export type MigratedDomainTableName = (typeof MIGRATED_DOMAIN_TABLES)[number];

export type TableCountMap = Record<MigratedDomainTableName, number>;

export interface SqlitePreFlightReport {
  sourceDbPath: string;
  canonicalSourceDbPath: string;
  sourceBytes: number;
  sourceSha256: string;
  journalMode: string;
  walFilePresent: boolean;
  walFileBytes: number;
  shmFilePresent: boolean;
  activeWriterDetected: boolean;
  writeFreezeConfirmed: boolean;
  writeFreezeGuidance: string[];
  warnings: string[];
}

export interface SqliteSnapshotHandle {
  snapshotPath: string;
  ownedTempDir: string | null;
  sourceBytes: number;
  snapshotBytes: number;
  sourceSha256: string;
  integrityCheck: string;
  preflight: SqlitePreFlightReport;
  cleanup: () => { cleanedUp: boolean; errors: string[] };
}

export interface SqliteLineageReport {
  lineage: SqliteSchemaLineage;
  highestMigrationVersion: number | null;
  recordedMigrations: Array<{
    version: number;
    name: string;
    appliedAt: string;
  }>;
  presentTables: string[];
  missingOptionalTables: string[];
  missingF1aCampaignColumns: string[];
  hasLegacyPaidOperationAttempts: boolean;
  willSeedDefaultMediaSettings: boolean;
  warnings: string[];
}

export interface MigrationBlobManifestEntry {
  kind: "manual_capture" | "cached_media_asset";
  sourceTable: "manual_captures" | "cached_media_assets";
  recordIds: string[];
  sourceRelPath: string;
  canonicalSourcePath: string;
  storageKey: string;
  contentType: string;
  contentSha256: string;
  sizeBytes: number;
  uploaded: boolean;
  verified: boolean;
  aliasCount: number;
}

export interface MigrationBlobManifest {
  workspaceId: string;
  sourceDataDir: string;
  dryRun: boolean;
  uniqueBlobCount: number;
  totalBytes: number;
  captureBlobCount: number;
  mediaBlobCount: number;
  mediaAliasRowCount: number;
  mediaSkippedOrFailedCount: number;
  entries: MigrationBlobManifestEntry[];
}

export interface SourceTableManifestEntry {
  rowCount: number;
  primaryKeys: string[];
  tableDigest: string;
}

export interface SourceBlobDigestEntry {
  kind: "manual_capture" | "cached_media_asset";
  recordIds: string[];
  sourceRelPath: string;
  contentSha256: string;
  sizeBytes: number;
}

export interface SourceMigrationManifest {
  manifestVersion: 1;
  workspaceId: string;
  lineage: SqliteSchemaLineage;
  sourceDbSha256: string;
  willSeedDefaultMediaSettings: boolean;
  overallDigest: string;
  tables: Record<MigratedDomainTableName, SourceTableManifestEntry>;
  blobs: SourceBlobDigestEntry[];
}

export interface VaultVerificationCheck {
  checked: boolean;
  secretCount: number;
  verifiedCount: number;
  keyVersions: Record<string, number>;
  failures: Array<{ secretKey: string; reason: string }>;
}

export interface ApprovalTokenVerificationCheck {
  totalTokens: number;
  unconsumedCount: number;
  allUnconsumedExpired: boolean;
  allInputsHashVersionV1: boolean;
  exactUncachedTargetsTextMatch: boolean;
  mismatchedTokenIds: string[];
}

export interface SnapshotOrderVerificationCheck {
  scheduleCount: number;
  snapshotCount: number;
  allOrderedByLegacyRowid: boolean;
  mismatchedScheduleIds: string[];
}

export interface BlobVerificationCheck {
  checkedCount: number;
  missingKeys: string[];
  sizeMismatchKeys: Array<{
    key: string;
    expectedBytes: number;
    actualBytes: number;
  }>;
  sha256MismatchKeys: Array<{
    key: string;
    expectedSha256: string;
    actualSha256: string;
  }>;
}

export interface ManifestParityCheck {
  checked: boolean;
  expectedOverallDigest: string;
  actualOverallDigest: string;
  overallMatch: boolean;
  driftedTables: Array<{
    table: MigratedDomainTableName;
    expectedDigest: string;
    actualDigest: string;
    expectedCount: number;
    actualCount: number;
  }>;
}

export interface VerificationReport {
  ok: boolean;
  workspaceId: string;
  verifiedAt: string;
  lineage: SqliteSchemaLineage;
  sourceCounts: TableCountMap;
  targetCounts: TableCountMap;
  countMismatches: Array<{
    table: MigratedDomainTableName;
    expected: number;
    actual: number;
  }>;
  manifestParity: ManifestParityCheck;
  blobs: BlobVerificationCheck;
  vault: VaultVerificationCheck;
  approvalTokens: ApprovalTokenVerificationCheck;
  feeScheduleSnapshotOrder: SnapshotOrderVerificationCheck;
  tempSnapshotCleanedUp: boolean;
  errors: string[];
}

export interface MigrationHooks {
  /**
   * Test/rehearsal hook invoked after Stage 1 blob upload & streamed SHA-256
   * verification completes and before Stage 2 opens the Postgres publication tx.
   */
  afterStage1BeforeStage2?: (
    manifest: MigrationBlobManifest,
  ) => Promise<void> | void;
  /**
   * Test/rehearsal hook invoked inside the Stage 2 Postgres transaction after all
   * rows are inserted and before the transaction commits.
   */
  beforeStage2Commit?: (context: {
    workspaceId: string;
    migrationRunId: string;
    insertedCounts: TableCountMap;
    uploadedKeys: string[];
  }) => Promise<void> | void;
  /**
   * Test/rehearsal hook invoked strictly AFTER the Stage 2 Postgres transaction
   * commits to simulate a lost-ACK network drop between Postgres and the client.
   */
  afterStage2CommitSimulateLostAck?: (context: {
    workspaceId: string;
    migrationRunId: string;
    uploadedKeys: string[];
  }) => Promise<void> | void;
}

export interface MigrateSqliteToPostgresOptions {
  /** Absolute or relative path to the legacy SQLite database file (NEVER mutated). */
  sourceDbPath: string;
  /**
   * Legacy DATA_DIR containing `uploads/` and `media-cache/`.
   * Defaults to `path.dirname(sourceDbPath)`.
   */
  sourceDataDir?: string;
  /** Target Postgres Drizzle AppDb instance. */
  db: AppDb;
  /** Target StorageProvider (LocalStorageProvider or S3StorageProvider). */
  storage: StorageProvider;
  /** Target workspace ID (e.g. "default"). */
  workspaceId: string;
  /** Optional slug when creating the target workspace if missing. */
  workspaceSlug?: string;
  /** Optional display name when creating the target workspace if missing. */
  workspaceName?: string;
  /** Create the target `workspaces` row inside Stage 2 if it does not yet exist. Default: true. */
  createWorkspaceIfMissing?: boolean;
  /**
   * Dry-run rehearsal mode: creates Online Backup snapshot, detects lineage, checks
   * Postgres conflicts (including global PK & slug collisions), validates early vault KEK,
   * streams & hashes all source blobs, and produces a full structured report WITHOUT
   * writing to Postgres or uploading blobs.
   */
  dryRun?: boolean;
  /**
   * Idempotent `--resume-verified` mode (Rev 2.1 §5.2): if target workspace is already
   * populated, verify every table's canonical logical digest & every target blob's
   * streamed SHA-256 against the deterministic source manifest. Succeeds with 0 writes
   * ONLY if 100% identical; fails closed on any drift.
   */
  resumeVerified?: boolean;
  /**
   * Enforce Rev 2.1 §5.2 controlled write-freeze before cutover. When true, also
   * requires explicit `confirmWriteFreeze: true` acknowledging legacy writers are stopped.
   */
  requireWriteFreeze?: boolean;
  /**
   * Explicit operator confirmation that legacy SQLite writers have been stopped
   * prior to production cutover (paired with `requireWriteFreeze: true`).
   */
  confirmWriteFreeze?: boolean;
  /**
   * Optional non-existing filesystem path where a forensic copy of the verified
   * SQLite Online Backup snapshot will be archived before temp cleanup.
   */
  keepSnapshotAt?: string;
  /**
   * Explicit cutover timestamp used to expire all unconsumed pre-migration
   * `approval_tokens`. Defaults to migration start time.
   */
  cutoverAt?: Date;
  /**
   * Optional vault KEK options. Validated early before Stage 1 blob upload (and
   * during dry-run) AND verified post-commit against Postgres rows.
   */
  vaultOptions?: VaultKeyProviderOptions;
  /**
   * Optional flag to rotate migrated `key_version = 0` secrets to `key_version = 1`
   * immediately after migration (requires `vaultOptions`). Default: false (preserves
   * `key_version = 0` per M2d default).
   */
  reencryptVault?: boolean;
  /** Run independent read-back verification after Stage 2 commit. Default: true. */
  verifyAfterCommit?: boolean;
  /** Optional lifecycle hooks for deterministic failure-injection tests. */
  hooks?: MigrationHooks;
}

export interface MigrationResult {
  migrationRunId: string;
  dryRun: boolean;
  resumedVerified: boolean;
  lostAckRecovered: boolean;
  workspaceId: string;
  cutoverAt: string;
  preflight: SqlitePreFlightReport;
  lineage: SqliteLineageReport;
  sourceManifest: SourceMigrationManifest;
  plannedCounts: TableCountMap;
  committedCounts: TableCountMap | null;
  blobManifest: MigrationBlobManifest;
  verification: VerificationReport | null;
  archivedSnapshotPath: string | null;
  tempSnapshotPath: string;
  tempSnapshotCleanedUp: boolean;
  expiredUnconsumedApprovalTokens: number;
  synthesizedPaidOperationAttempts: number;
  reencryptedSecretCount: number;
  warnings: string[];
}

export interface VerifyMigratedWorkspaceOptions {
  sourceDbPath: string;
  sourceDataDir?: string;
  db: AppDb;
  storage: StorageProvider;
  workspaceId: string;
  cutoverAt?: Date;
  vaultOptions?: VaultKeyProviderOptions;
  /** Optional pre-computed source manifest; if omitted, computed from sourceDbPath + sourceDataDir. */
  sourceManifest?: SourceMigrationManifest;
}
