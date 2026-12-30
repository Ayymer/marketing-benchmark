import crypto from "node:crypto";
import path from "node:path";
import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import type { AppDbOrTx } from "../db/client.js";
import { isPgUniqueViolation } from "../db/errors.js";
import { toCanonicalUtcMsIso } from "../db/jsonb.js";
import {
  approvalTokens,
  brandingDrafts,
  brandProfiles,
  brandSearchSnippets,
  cachedMediaAssets,
  campaigns,
  clientPoolEstimates,
  collectorCache,
  connectorSecrets,
  externalCommsItems,
  feeScheduleSnapshots,
  feeSchedules,
  folders,
  manualCaptures,
  observations,
  offerCampaigns,
  offers,
  paidOperationAttempts,
  paidOperations,
  priceChartItems,
  projectBrands,
  projects,
  runs,
  securityIncidentsItems,
  swipeBoardItems,
  swipeBoards,
  tarifPdfWatches,
  workspaceMediaSettings,
  workspaces,
} from "../db/schema/index.js";
import {
  MIGRATION_MANIFEST_CACHE_KEY_PREFIX,
  MIGRATION_PUB_CACHE_KEY_PREFIX,
} from "../paid/canonical.js";
import { assertWorkspaceId } from "../services/workspace-scope.js";
import {
  buildLegacyV0Aad,
  computeSecretFingerprint,
  decryptSecret,
} from "../vault/crypto.js";
import {
  resolveVaultMasterKey,
  type VaultKeyProviderOptions,
} from "../vault/key-provider.js";
import {
  readDecryptedConnectorSecret,
  rotateWorkspaceSecretsToV1,
} from "../vault/store.js";
import {
  cleanupStagedBlobs,
  planMigrationBlobs,
  uploadAndVerifyStagedBlobs,
  verifyStorageBlobSha256,
} from "./blobs.js";
import {
  createEmptyTableCountMap,
  extractAndNormalizeSqliteDataset,
  type NormalizedSqliteDataset,
} from "./lineage.js";
import {
  buildSourceMigrationManifest,
  computeTargetWorkspaceManifestParity,
} from "./manifest.js";
import { withSqliteOnlineBackupSnapshot } from "./sqlite-snapshot.js";
import {
  MIGRATED_DOMAIN_TABLES,
  type MigratedDomainTableName,
  type MigrateSqliteToPostgresOptions,
  MigrationError,
  type MigrationResult,
  type SourceMigrationManifest,
  type TableCountMap,
  type VerificationReport,
  type VerifyMigratedWorkspaceOptions,
} from "./types.js";

const INSERT_BATCH_SIZE = 250;
const GLOBAL_ID_CHECK_BATCH_SIZE = 500;
const INTERNAL_MARKER_EXPIRES_AT = new Date("9999-12-31T23:59:59.000Z");

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

/**
 * Queries domain row counts for `workspaceId` in Postgres.
 * Excludes internal migration markers (`migration_pub:*`, `migration_manifest:*`)
 * from `collector_cache` domain counts unless `includeInternalMarkers` is true
 * (used by cleanliness checks so a previously migrated workspace is detected as
 * non-empty even if its legacy `collector_cache` was empty).
 */
async function queryWorkspaceTableCounts(
  db: AppDbOrTx,
  workspaceId: string,
  options: { includeInternalMarkers?: boolean } = {},
): Promise<TableCountMap> {
  const counts = createEmptyTableCountMap();

  const countSingle = async (
    query: Promise<Array<{ value: number }>>,
  ): Promise<number> => {
    const rows = await query;
    return Number(rows[0]?.value ?? 0);
  };

  counts.folders = await countSingle(
    db
      .select({ value: count() })
      .from(folders)
      .where(eq(folders.workspaceId, workspaceId)),
  );

  const wsProjects = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.workspaceId, workspaceId));
  const projectIds = wsProjects.map((p) => p.id);
  counts.projects = projectIds.length;

  counts.collector_cache = await countSingle(
    db
      .select({ value: count() })
      .from(collectorCache)
      .where(
        options.includeInternalMarkers
          ? eq(collectorCache.workspaceId, workspaceId)
          : and(
              eq(collectorCache.workspaceId, workspaceId),
              sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_PUB_CACHE_KEY_PREFIX})`,
              sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_MANIFEST_CACHE_KEY_PREFIX})`,
            ),
      ),
  );
  counts.connector_secrets = await countSingle(
    db
      .select({ value: count() })
      .from(connectorSecrets)
      .where(eq(connectorSecrets.workspaceId, workspaceId)),
  );
  counts.approval_tokens = await countSingle(
    db
      .select({ value: count() })
      .from(approvalTokens)
      .where(eq(approvalTokens.workspaceId, workspaceId)),
  );
  counts.paid_operation_attempts = await countSingle(
    db
      .select({ value: count() })
      .from(paidOperationAttempts)
      .where(eq(paidOperationAttempts.workspaceId, workspaceId)),
  );
  counts.paid_operations = await countSingle(
    db
      .select({ value: count() })
      .from(paidOperations)
      .where(eq(paidOperations.workspaceId, workspaceId)),
  );
  counts.workspace_media_settings = await countSingle(
    db
      .select({ value: count() })
      .from(workspaceMediaSettings)
      .where(eq(workspaceMediaSettings.workspaceId, workspaceId)),
  );
  counts.cached_media_assets = await countSingle(
    db
      .select({ value: count() })
      .from(cachedMediaAssets)
      .where(eq(cachedMediaAssets.workspaceId, workspaceId)),
  );

  if (projectIds.length === 0) {
    return counts;
  }

  const wsBrands = await db
    .select({ id: projectBrands.id })
    .from(projectBrands)
    .where(inArray(projectBrands.projectId, projectIds));
  const brandIds = wsBrands.map((b) => b.id);
  counts.project_brands = brandIds.length;

  counts.runs = await countSingle(
    db
      .select({ value: count() })
      .from(runs)
      .where(inArray(runs.projectId, projectIds)),
  );
  counts.observations = await countSingle(
    db
      .select({ value: count() })
      .from(observations)
      .where(inArray(observations.projectId, projectIds)),
  );
  counts.brand_search_snippets = await countSingle(
    db
      .select({ value: count() })
      .from(brandSearchSnippets)
      .where(inArray(brandSearchSnippets.projectId, projectIds)),
  );
  counts.branding_drafts = await countSingle(
    db
      .select({ value: count() })
      .from(brandingDrafts)
      .where(inArray(brandingDrafts.projectId, projectIds)),
  );
  counts.offers = await countSingle(
    db
      .select({ value: count() })
      .from(offers)
      .where(inArray(offers.projectId, projectIds)),
  );
  counts.price_chart_items = await countSingle(
    db
      .select({ value: count() })
      .from(priceChartItems)
      .where(inArray(priceChartItems.projectId, projectIds)),
  );
  counts.campaigns = await countSingle(
    db
      .select({ value: count() })
      .from(campaigns)
      .where(inArray(campaigns.projectId, projectIds)),
  );
  counts.manual_captures = await countSingle(
    db
      .select({ value: count() })
      .from(manualCaptures)
      .where(inArray(manualCaptures.projectId, projectIds)),
  );
  counts.external_comms_items = await countSingle(
    db
      .select({ value: count() })
      .from(externalCommsItems)
      .where(inArray(externalCommsItems.projectId, projectIds)),
  );
  counts.security_incidents_items = await countSingle(
    db
      .select({ value: count() })
      .from(securityIncidentsItems)
      .where(inArray(securityIncidentsItems.projectId, projectIds)),
  );
  counts.swipe_boards = await countSingle(
    db
      .select({ value: count() })
      .from(swipeBoards)
      .where(inArray(swipeBoards.projectId, projectIds)),
  );
  counts.swipe_board_items = await countSingle(
    db
      .select({ value: count() })
      .from(swipeBoardItems)
      .where(inArray(swipeBoardItems.projectId, projectIds)),
  );
  counts.fee_schedules = await countSingle(
    db
      .select({ value: count() })
      .from(feeSchedules)
      .where(inArray(feeSchedules.projectId, projectIds)),
  );
  counts.tarif_pdf_watches = await countSingle(
    db
      .select({ value: count() })
      .from(tarifPdfWatches)
      .where(inArray(tarifPdfWatches.projectId, projectIds)),
  );
  counts.fee_schedule_snapshots = await countSingle(
    db
      .select({ value: count() })
      .from(feeScheduleSnapshots)
      .where(inArray(feeScheduleSnapshots.projectId, projectIds)),
  );
  counts.client_pool_estimates = await countSingle(
    db
      .select({ value: count() })
      .from(clientPoolEstimates)
      .where(inArray(clientPoolEstimates.projectId, projectIds)),
  );

  if (brandIds.length > 0) {
    counts.brand_profiles = await countSingle(
      db
        .select({ value: count() })
        .from(brandProfiles)
        .where(inArray(brandProfiles.brandId, brandIds)),
    );
    counts.offer_campaigns = await countSingle(
      db
        .select({ value: count() })
        .from(offerCampaigns)
        .where(inArray(offerCampaigns.brandId, brandIds)),
    );
  }

  return counts;
}

async function inspectTargetWorkspaceState(
  db: AppDbOrTx,
  workspaceId: string,
): Promise<{
  workspaceExists: boolean;
  nonEmptyTables: Array<{ table: MigratedDomainTableName; count: number }>;
  existingCounts: TableCountMap;
}> {
  const existingWs = await db
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);

  const workspaceExists = existingWs.length > 0;
  if (!workspaceExists) {
    return {
      workspaceExists: false,
      nonEmptyTables: [],
      existingCounts: createEmptyTableCountMap(),
    };
  }

  const existingCounts = await queryWorkspaceTableCounts(db, workspaceId, {
    includeInternalMarkers: true,
  });
  const nonEmptyTables = MIGRATED_DOMAIN_TABLES.filter(
    (t) => existingCounts[t] > 0,
  ).map((t) => ({ table: t, count: existingCounts[t] }));

  return {
    workspaceExists: true,
    nonEmptyTables,
    existingCounts,
  };
}

/**
 * P1.2: Checks ALL incoming global primary keys AND workspace slug collisions
 * across ALL workspaces in Postgres during preflight (both `--dry-run` AND
 * before Stage 1 live uploads).
 */
async function assertNoGlobalIdOrSlugCollisions(
  db: AppDbOrTx,
  dataset: NormalizedSqliteDataset,
  workspaceId: string,
  workspaceSlug: string,
): Promise<void> {
  // 1. Check workspace slug collision against any OTHER workspace
  const collidingSlug = await db
    .select({ id: workspaces.id, slug: workspaces.slug })
    .from(workspaces)
    .where(
      and(eq(workspaces.slug, workspaceSlug), ne(workspaces.id, workspaceId)),
    )
    .limit(1);
  if (collidingSlug.length > 0 && collidingSlug[0]) {
    throw new MigrationError(
      "CONFLICT_ERROR",
      `Workspace slug "${workspaceSlug}" is already owned by another workspace ("${collidingSlug[0].id}").`,
      { workspaceSlug, existingWorkspaceId: collidingSlug[0].id },
    );
  }

  // 2. Check all single-column global PK tables across ALL workspaces
  const checks: Array<{
    tableName: MigratedDomainTableName;
    ids: string[];
    // biome-ignore lint/suspicious/noExplicitAny: generic table/column reference
    table: any;
    // biome-ignore lint/suspicious/noExplicitAny: generic table/column reference
    pkCol: any;
  }> = [
    {
      tableName: "folders",
      ids: dataset.folders.map((r) => r.id),
      table: folders,
      pkCol: folders.id,
    },
    {
      tableName: "projects",
      ids: dataset.projects.map((r) => r.id),
      table: projects,
      pkCol: projects.id,
    },
    {
      tableName: "project_brands",
      ids: dataset.projectBrands.map((r) => r.id),
      table: projectBrands,
      pkCol: projectBrands.id,
    },
    {
      tableName: "runs",
      ids: dataset.runs.map((r) => r.id),
      table: runs,
      pkCol: runs.id,
    },
    {
      tableName: "observations",
      ids: dataset.observations.map((r) => r.id),
      table: observations,
      pkCol: observations.id,
    },
    {
      tableName: "connector_secrets",
      ids: dataset.connectorSecrets.map((r) => r.id),
      table: connectorSecrets,
      pkCol: connectorSecrets.id,
    },
    {
      tableName: "approval_tokens",
      ids: dataset.approvalTokens.map((r) => r.tokenId),
      table: approvalTokens,
      pkCol: approvalTokens.tokenId,
    },
    {
      tableName: "paid_operation_attempts",
      ids: dataset.paidOperationAttempts.map((r) => r.id),
      table: paidOperationAttempts,
      pkCol: paidOperationAttempts.id,
    },
    {
      tableName: "brand_profiles",
      ids: dataset.brandProfiles.map((r) => r.brandId),
      table: brandProfiles,
      pkCol: brandProfiles.brandId,
    },
    {
      tableName: "brand_search_snippets",
      ids: dataset.brandSearchSnippets.map((r) => r.id),
      table: brandSearchSnippets,
      pkCol: brandSearchSnippets.id,
    },
    {
      tableName: "branding_drafts",
      ids: dataset.brandingDrafts.map((r) => r.id),
      table: brandingDrafts,
      pkCol: brandingDrafts.id,
    },
    {
      tableName: "offers",
      ids: dataset.offers.map((r) => r.id),
      table: offers,
      pkCol: offers.id,
    },
    {
      tableName: "price_chart_items",
      ids: dataset.priceChartItems.map((r) => r.id),
      table: priceChartItems,
      pkCol: priceChartItems.id,
    },
    {
      tableName: "campaigns",
      ids: dataset.campaigns.map((r) => r.id),
      table: campaigns,
      pkCol: campaigns.id,
    },
    {
      tableName: "manual_captures",
      ids: dataset.manualCaptures.map((r) => r.row.id),
      table: manualCaptures,
      pkCol: manualCaptures.id,
    },
    {
      tableName: "external_comms_items",
      ids: dataset.externalCommsItems.map((r) => r.id),
      table: externalCommsItems,
      pkCol: externalCommsItems.id,
    },
    {
      tableName: "security_incidents_items",
      ids: dataset.securityIncidentsItems.map((r) => r.id),
      table: securityIncidentsItems,
      pkCol: securityIncidentsItems.id,
    },
    {
      tableName: "swipe_boards",
      ids: dataset.swipeBoards.map((r) => r.id),
      table: swipeBoards,
      pkCol: swipeBoards.id,
    },
    {
      tableName: "swipe_board_items",
      ids: dataset.swipeBoardItems.map((r) => r.id),
      table: swipeBoardItems,
      pkCol: swipeBoardItems.id,
    },
    {
      tableName: "cached_media_assets",
      ids: dataset.cachedMediaAssets.map((r) => r.row.id),
      table: cachedMediaAssets,
      pkCol: cachedMediaAssets.id,
    },
    {
      tableName: "fee_schedules",
      ids: dataset.feeSchedules.map((r) => r.id),
      table: feeSchedules,
      pkCol: feeSchedules.id,
    },
    {
      tableName: "tarif_pdf_watches",
      ids: dataset.tarifPdfWatches.map((r) => r.id),
      table: tarifPdfWatches,
      pkCol: tarifPdfWatches.id,
    },
    {
      tableName: "fee_schedule_snapshots",
      ids: dataset.feeScheduleSnapshots.map((r) => r.row.id),
      table: feeScheduleSnapshots,
      pkCol: feeScheduleSnapshots.id,
    },
    {
      tableName: "client_pool_estimates",
      ids: dataset.clientPoolEstimates.map((r) => r.id),
      table: clientPoolEstimates,
      pkCol: clientPoolEstimates.id,
    },
  ];

  const collisions: Array<{ table: MigratedDomainTableName; ids: string[] }> =
    [];

  for (const check of checks) {
    if (check.ids.length === 0) continue;
    const matched: string[] = [];
    for (const batch of chunkArray(check.ids, GLOBAL_ID_CHECK_BATCH_SIZE)) {
      const rows = (await db
        .select({ id: check.pkCol })
        .from(check.table)
        .where(inArray(check.pkCol, batch))) as Array<{ id: string }>;
      for (const row of rows) {
        matched.push(String(row.id));
      }
    }
    if (matched.length > 0) {
      collisions.push({
        table: check.tableName,
        ids: matched.slice(0, 10),
      });
    }
  }

  if (collisions.length > 0) {
    throw new MigrationError(
      "CONFLICT_ERROR",
      `Global primary key collision detected across existing Postgres workspaces: ${collisions.map((c) => `${c.table}[${c.ids.join(",")}]`).join(", ")}.`,
      { collisions },
    );
  }
}

/**
 * P1.3: Early vault preflight executed BEFORE Stage 1 blob upload AND during
 * `--dry-run`. Validates KEK presence and verifies every extracted legacy
 * `key_version = 0` secret decrypts cleanly with matching SHA-256 fingerprint
 * (zero plaintext logged or returned).
 */
function validateLegacyVaultPreflight(
  dataset: NormalizedSqliteDataset,
  vaultOptions: VaultKeyProviderOptions,
): void {
  let masterKey: Buffer;
  try {
    masterKey = resolveVaultMasterKey(vaultOptions).key;
  } catch (err) {
    throw new MigrationError(
      "VERIFICATION_FAILED",
      `Early vault preflight failed: ${err instanceof Error ? err.message : "Vault master key unavailable."}`,
      undefined,
      { cause: err },
    );
  }

  for (const secret of dataset.connectorSecrets) {
    try {
      const aad = buildLegacyV0Aad(secret.secretKey, secret.provider);
      const plaintext = decryptSecret(
        {
          ciphertextB64: secret.ciphertextB64,
          ivB64: secret.ivB64,
          authTagB64: secret.authTagB64,
        },
        masterKey,
        aad,
      );
      const actualFp = computeSecretFingerprint(plaintext);
      if (actualFp !== secret.fingerprintSha256) {
        throw new MigrationError(
          "VERIFICATION_FAILED",
          `Early vault preflight failed: decrypted SHA-256 fingerprint mismatch for connector secret "${secret.secretKey}".`,
          { secretKey: secret.secretKey },
        );
      }
    } catch (err) {
      if (err instanceof MigrationError) {
        throw err;
      }
      throw new MigrationError(
        "VERIFICATION_FAILED",
        `Early vault preflight failed for connector secret "${secret.secretKey}": KEK or legacy v0 AAD decryption failed.`,
        { secretKey: secret.secretKey },
        { cause: err },
      );
    }
  }
}

/**
 * P0.3 + P0.4: Verifies migrated Postgres workspace AND StorageProvider objects
 * strictly against the **Source Migration Manifest** (never validating target
 * metadata against itself!):
 * - Per-table exact row count parity
 * - Full canonical logical manifest digest parity across all 28 tables
 * - Streamed SHA-256 + byte-size verification via `StorageProvider.get()` for
 *   every capture and active cached media blob against the source manifest SHA-256
 * - Legacy v0 (or rotated v1) vault secret decryption + fingerprint match
 * - Unconsumed pre-migration approval tokens expired + `inputs_hash_version = 1` + verbatim text
 * - `fee_schedule_snapshots.seq` order parity vs legacy `rowid ASC`
 * - Honest `tempSnapshotCleanedUp` check
 */
async function verifyDatasetAgainstTarget(params: {
  dataset: NormalizedSqliteDataset;
  sourceManifest: SourceMigrationManifest;
  db: AppDbOrTx;
  storage: VerifyMigratedWorkspaceOptions["storage"];
  vaultOptions?: VerifyMigratedWorkspaceOptions["vaultOptions"];
  tempSnapshotCleanedUp: boolean;
}): Promise<VerificationReport> {
  const {
    dataset,
    sourceManifest,
    db,
    storage,
    vaultOptions,
    tempSnapshotCleanedUp,
  } = params;
  const workspaceId = dataset.workspaceId;
  const errors: string[] = [];

  // 1. Exact per-table row count parity (excluding internal migration markers)
  const targetCounts = await queryWorkspaceTableCounts(db, workspaceId);
  const countMismatches: VerificationReport["countMismatches"] = [];
  for (const table of MIGRATED_DOMAIN_TABLES) {
    const expected = dataset.counts[table];
    const actual = targetCounts[table];
    if (expected !== actual) {
      countMismatches.push({ table, expected, actual });
      errors.push(
        `Row count mismatch on "${table}": expected ${expected}, actual ${actual}.`,
      );
    }
  }

  // 2. Deterministic canonical logical manifest digest parity across all 28 tables (P0.4)
  const manifestParity = await computeTargetWorkspaceManifestParity({
    db,
    workspaceId,
    expectedManifest: sourceManifest,
    sourceSecrets: dataset.connectorSecrets,
    vaultOptions,
  });
  if (!manifestParity.overallMatch) {
    for (const drift of manifestParity.driftedTables) {
      errors.push(
        `Manifest digest drift on "${drift.table}": expected count=${drift.expectedCount} digest=${drift.expectedDigest.slice(0, 12)}, actual count=${drift.actualCount} digest=${drift.actualDigest.slice(0, 12)}.`,
      );
    }
    if (manifestParity.driftedTables.length === 0) {
      errors.push(
        `Overall manifest digest mismatch: expected ${manifestParity.expectedOverallDigest.slice(0, 12)}, actual ${manifestParity.actualOverallDigest.slice(0, 12)}.`,
      );
    }
  }

  // 3. Streamed SHA-256 + byte-size blob verification against SOURCE manifest (P0.3)
  const expectedCaptureBlobById = new Map<
    string,
    { sha256: string; sizeBytes: number }
  >();
  const expectedMediaBlobById = new Map<
    string,
    { sha256: string; sizeBytes: number }
  >();
  for (const entry of sourceManifest.blobs) {
    for (const recId of entry.recordIds) {
      if (entry.kind === "manual_capture") {
        expectedCaptureBlobById.set(recId, {
          sha256: entry.contentSha256,
          sizeBytes: entry.sizeBytes,
        });
      } else {
        expectedMediaBlobById.set(recId, {
          sha256: entry.contentSha256,
          sizeBytes: entry.sizeBytes,
        });
      }
    }
  }

  const wsProjects = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.workspaceId, workspaceId));
  const projectIds = wsProjects.map((p) => p.id);

  const pgCaptures =
    projectIds.length > 0
      ? await db
          .select({
            id: manualCaptures.id,
            projectId: manualCaptures.projectId,
            brandId: manualCaptures.brandId,
            storedRelPath: manualCaptures.storedRelPath,
            sizeBytes: manualCaptures.sizeBytes,
            contentSha256: manualCaptures.contentSha256,
          })
          .from(manualCaptures)
          .where(inArray(manualCaptures.projectId, projectIds))
      : [];

  const pgMedia = await db
    .select({
      id: cachedMediaAssets.id,
      status: cachedMediaAssets.status,
      localRelPath: cachedMediaAssets.localRelPath,
      contentSha256: cachedMediaAssets.contentSha256,
      sizeBytes: cachedMediaAssets.sizeBytes,
    })
    .from(cachedMediaAssets)
    .where(eq(cachedMediaAssets.workspaceId, workspaceId));

  const keysToVerify = new Map<
    string,
    { expectedSha256: string; expectedBytes: number }
  >();

  for (const cap of pgCaptures) {
    const expectedSource = expectedCaptureBlobById.get(cap.id);
    if (!expectedSource) {
      errors.push(
        `manual_captures(${cap.id}) has no matching source manifest blob entry.`,
      );
      continue;
    }
    if (cap.contentSha256 !== expectedSource.sha256) {
      errors.push(
        `manual_captures(${cap.id}) DB content_sha256 (${cap.contentSha256 ?? "null"}) does not match source manifest (${expectedSource.sha256}).`,
      );
    }
    const expectedPrefix = `captures/${workspaceId}/${cap.projectId}/${cap.brandId}/`;
    if (!cap.storedRelPath.startsWith(expectedPrefix)) {
      errors.push(
        `manual_captures(${cap.id}) stored_rel_path "${cap.storedRelPath}" is not scoped to "${expectedPrefix}".`,
      );
    }
    keysToVerify.set(cap.storedRelPath, {
      expectedSha256: expectedSource.sha256,
      expectedBytes: expectedSource.sizeBytes,
    });
  }

  for (const asset of pgMedia) {
    if (asset.status === "failed" || asset.status === "skipped") {
      if (asset.localRelPath !== "") {
        errors.push(
          `cached_media_assets(${asset.id}) with status="${asset.status}" should have empty local_rel_path.`,
        );
      }
      continue;
    }
    const expectedSource = expectedMediaBlobById.get(asset.id);
    if (!expectedSource) {
      errors.push(
        `cached_media_assets(${asset.id}) has no matching source manifest blob entry.`,
      );
      continue;
    }
    if (asset.contentSha256 !== expectedSource.sha256) {
      errors.push(
        `cached_media_assets(${asset.id}) DB content_sha256 (${asset.contentSha256}) does not match source manifest (${expectedSource.sha256}).`,
      );
    }
    if (!asset.localRelPath.startsWith(`media/${workspaceId}/`)) {
      errors.push(
        `cached_media_assets(${asset.id}) local_rel_path "${asset.localRelPath}" is not scoped to workspace "${workspaceId}".`,
      );
    }
    keysToVerify.set(asset.localRelPath, {
      expectedSha256: expectedSource.sha256,
      expectedBytes: expectedSource.sizeBytes,
    });
  }

  const missingKeys: string[] = [];
  const sizeMismatchKeys: Array<{
    key: string;
    expectedBytes: number;
    actualBytes: number;
  }> = [];
  const sha256MismatchKeys: Array<{
    key: string;
    expectedSha256: string;
    actualSha256: string;
  }> = [];

  for (const [key, expected] of keysToVerify.entries()) {
    const check = await verifyStorageBlobSha256(
      storage,
      key,
      expected.expectedSha256,
      expected.expectedBytes,
    );
    if (!check.ok) {
      if (check.reason === "missing" || check.reason === "unexpected_status") {
        missingKeys.push(key);
        errors.push(`Migrated blob missing in StorageProvider: "${key}".`);
      } else if (check.reason === "size_mismatch") {
        sizeMismatchKeys.push({
          key,
          expectedBytes: expected.expectedBytes,
          actualBytes: check.actualSizeBytes ?? -1,
        });
        errors.push(
          `Migrated blob size mismatch for "${key}": expected ${expected.expectedBytes}, actual ${check.actualSizeBytes ?? -1}.`,
        );
      } else if (check.reason === "sha256_mismatch") {
        sha256MismatchKeys.push({
          key,
          expectedSha256: expected.expectedSha256,
          actualSha256: check.actualSha256 ?? "",
        });
        errors.push(
          `Migrated blob SHA-256 mismatch for "${key}": expected ${expected.expectedSha256}, actual ${check.actualSha256 ?? ""}.`,
        );
      }
    }
  }

  // 4. Vault legacy key_version = 0 (or rotated v1) decryption verification when KEK provided
  const pgSecrets = await db
    .select({
      secretKey: connectorSecrets.secretKey,
      keyVersion: connectorSecrets.keyVersion,
      fingerprintSha256: connectorSecrets.fingerprintSha256,
    })
    .from(connectorSecrets)
    .where(eq(connectorSecrets.workspaceId, workspaceId))
    .orderBy(asc(connectorSecrets.secretKey));

  const keyVersions: Record<string, number> = {};
  for (const s of pgSecrets) {
    keyVersions[s.secretKey] = s.keyVersion;
  }

  const vaultFailures: Array<{ secretKey: string; reason: string }> = [];
  let verifiedSecrets = 0;
  const vaultChecked = Boolean(vaultOptions);

  if (vaultOptions) {
    for (const s of pgSecrets) {
      try {
        const decrypted = await readDecryptedConnectorSecret(
          db,
          workspaceId,
          s.secretKey,
          vaultOptions,
        );
        if (!decrypted) {
          vaultFailures.push({
            secretKey: s.secretKey,
            reason: "Secret not found during read-back.",
          });
          errors.push(`Vault read-back missing secret "${s.secretKey}".`);
          continue;
        }
        const actualFp = computeSecretFingerprint(decrypted.plaintext);
        if (actualFp !== s.fingerprintSha256) {
          vaultFailures.push({
            secretKey: s.secretKey,
            reason: "Decrypted plaintext fingerprint mismatch.",
          });
          errors.push(
            `Vault secret "${s.secretKey}" decrypted plaintext SHA-256 does not match fingerprint_sha256.`,
          );
          continue;
        }
        verifiedSecrets += 1;
      } catch (err) {
        const reason =
          err instanceof Error ? err.message : "Decryption failed.";
        vaultFailures.push({ secretKey: s.secretKey, reason });
        errors.push(
          `Vault secret "${s.secretKey}" failed decryption: ${reason}`,
        );
      }
    }
  }

  // 5. Approval tokens: inputs_hash_version = 1, unconsumed expired, verbatim text uncached_targets_json
  const pgTokens = await db
    .select()
    .from(approvalTokens)
    .where(eq(approvalTokens.workspaceId, workspaceId));
  const pgTokensById = new Map(pgTokens.map((t) => [t.tokenId, t]));

  let unconsumedCount = 0;
  let allUnconsumedExpired = true;
  let allInputsHashVersionV1 = true;
  let exactUncachedTargetsTextMatch = true;
  const mismatchedTokenIds: string[] = [];
  const verifyNow = new Date();

  for (const expectedToken of dataset.approvalTokens) {
    const actual = pgTokensById.get(expectedToken.tokenId);
    if (!actual) {
      mismatchedTokenIds.push(expectedToken.tokenId);
      errors.push(
        `Migrated approval_tokens(${expectedToken.tokenId}) missing in Postgres.`,
      );
      continue;
    }
    if (actual.inputsHashVersion !== 1) {
      allInputsHashVersionV1 = false;
      mismatchedTokenIds.push(expectedToken.tokenId);
      errors.push(
        `approval_tokens(${expectedToken.tokenId}) expected inputs_hash_version=1, got ${actual.inputsHashVersion}.`,
      );
    }
    if (actual.uncachedTargetsJson !== expectedToken.uncachedTargetsJson) {
      exactUncachedTargetsTextMatch = false;
      mismatchedTokenIds.push(expectedToken.tokenId);
      errors.push(
        `approval_tokens(${expectedToken.tokenId}) uncached_targets_json text drifted from SQLite source.`,
      );
    }
    if (actual.consumedAt === null) {
      unconsumedCount += 1;
      if (actual.expiresAt.getTime() > verifyNow.getTime()) {
        allUnconsumedExpired = false;
        mismatchedTokenIds.push(expectedToken.tokenId);
        errors.push(
          `Unconsumed pre-migration approval_tokens(${expectedToken.tokenId}) was not expired at cutover.`,
        );
      }
    }
  }

  // 6. fee_schedule_snapshots.seq ordering strictly matches legacy rowid ASC per fee_schedule_id
  const expectedOrderBySchedule = new Map<string, string[]>();
  for (const snap of dataset.feeScheduleSnapshots) {
    const sid = snap.row.feeScheduleId;
    let list = expectedOrderBySchedule.get(sid);
    if (!list) {
      list = [];
      expectedOrderBySchedule.set(sid, list);
    }
    list.push(snap.row.id);
  }

  const pgSnapshots =
    projectIds.length > 0
      ? await db
          .select({
            id: feeScheduleSnapshots.id,
            feeScheduleId: feeScheduleSnapshots.feeScheduleId,
            seq: feeScheduleSnapshots.seq,
          })
          .from(feeScheduleSnapshots)
          .where(inArray(feeScheduleSnapshots.projectId, projectIds))
          .orderBy(asc(feeScheduleSnapshots.seq))
      : [];

  const actualOrderBySchedule = new Map<string, string[]>();
  for (const snap of pgSnapshots) {
    let list = actualOrderBySchedule.get(snap.feeScheduleId);
    if (!list) {
      list = [];
      actualOrderBySchedule.set(snap.feeScheduleId, list);
    }
    list.push(snap.id);
  }

  const mismatchedScheduleIds: string[] = [];
  for (const [scheduleId, expectedIds] of expectedOrderBySchedule.entries()) {
    const actualIds = actualOrderBySchedule.get(scheduleId) ?? [];
    const matches =
      expectedIds.length === actualIds.length &&
      expectedIds.every((id, idx) => actualIds[idx] === id);
    if (!matches) {
      mismatchedScheduleIds.push(scheduleId);
      errors.push(
        `fee_schedule_snapshots seq order mismatch for fee_schedule_id="${scheduleId}": expected [${expectedIds.join(", ")}], got [${actualIds.join(", ")}].`,
      );
    }
  }

  if (!tempSnapshotCleanedUp) {
    errors.push(
      "Temporary SQLite Online Backup snapshot file was not cleaned up.",
    );
  }

  return {
    ok: errors.length === 0,
    workspaceId,
    verifiedAt: toCanonicalUtcMsIso(new Date()),
    lineage: dataset.lineage.lineage,
    sourceCounts: dataset.counts,
    targetCounts,
    countMismatches,
    manifestParity,
    blobs: {
      checkedCount: keysToVerify.size,
      missingKeys,
      sizeMismatchKeys,
      sha256MismatchKeys,
    },
    vault: {
      checked: vaultChecked,
      secretCount: pgSecrets.length,
      verifiedCount: verifiedSecrets,
      keyVersions,
      failures: vaultFailures,
    },
    approvalTokens: {
      totalTokens: dataset.approvalTokens.length,
      unconsumedCount,
      allUnconsumedExpired,
      allInputsHashVersionV1,
      exactUncachedTargetsTextMatch,
      mismatchedTokenIds: [...new Set(mismatchedTokenIds)],
    },
    feeScheduleSnapshotOrder: {
      scheduleCount: expectedOrderBySchedule.size,
      snapshotCount: dataset.feeScheduleSnapshots.length,
      allOrderedByLegacyRowid: mismatchedScheduleIds.length === 0,
      mismatchedScheduleIds,
    },
    tempSnapshotCleanedUp,
    errors,
  };
}

/**
 * P0.1: Serializes behind any still-committing Stage 2 transaction by locking
 * `workspaces FOR UPDATE`, then checks whether the durable publication marker
 * `migration_pub:<migrationRunId>` exists in `collector_cache`:
 * - `"committed"` -> Stage 2 committed despite lost ACK (PRESERVE ALL BLOBS!)
 * - `"rolled_back"` -> Marker positively absent (SAFE to delete ONLY this run's keys)
 * - `"unreachable"` -> Verification query failed (FAIL CONSERVATIVELY: PRESERVE ALL BLOBS!)
 */
/**
 * Acquires a transaction-scoped Postgres advisory lock for `workspaceId` so
 * Stage 2 publication and `probeStage2PublicationMarker` serialize strictly
 * even when the target workspace is brand-new (where `SELECT ... FOR UPDATE` on
 * `workspaces` cannot see an uncommitted `INSERT INTO workspaces`) (P0.1).
 */
export async function acquireWorkspaceMigrationAdvisoryLock(
  tx: AppDbOrTx,
  workspaceId: string,
): Promise<void> {
  const lockKey = `perca_migration_ws:${workspaceId}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
  );
}

/**
 * P0.1: Serializes behind any still-committing Stage 2 transaction (including
 * for a brand-new workspace!) via `pg_advisory_xact_lock(hashtextextended($1, 0))`,
 * then checks whether durable publication marker `migration_pub:<migrationRunId>`
 * exists in `collector_cache`:
 * - `"committed"` -> Stage 2 committed despite lost ACK (PRESERVE ALL BLOBS!)
 * - `"rolled_back"` -> Marker positively absent (SAFE to delete ONLY this run's keys)
 * - `"unreachable"` -> Verification query failed (FAIL CONSERVATIVELY: PRESERVE ALL BLOBS!)
 */
export async function probeStage2PublicationMarker(
  db: MigrateSqliteToPostgresOptions["db"],
  workspaceId: string,
  migrationRunId: string,
): Promise<"committed" | "rolled_back" | "unreachable"> {
  const pubMarkerKey = `${MIGRATION_PUB_CACHE_KEY_PREFIX}${migrationRunId}`;
  try {
    return await db.transaction(async (tx) => {
      // Serialize behind any concurrent/in-flight Stage 2 commit even on a brand-new workspace
      await acquireWorkspaceMigrationAdvisoryLock(tx, workspaceId);

      const [ws] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .for("update")
        .limit(1);

      if (!ws) {
        return "rolled_back" as const;
      }

      const [marker] = await tx
        .select({ cacheKey: collectorCache.cacheKey })
        .from(collectorCache)
        .where(
          and(
            eq(collectorCache.workspaceId, workspaceId),
            eq(collectorCache.cacheKey, pubMarkerKey),
          ),
        )
        .limit(1);

      return marker ? ("committed" as const) : ("rolled_back" as const);
    });
  } catch {
    return "unreachable";
  }
}

/**
 * Executes the hardened two-phase safe SQLite -> Postgres 16 migration:
 * - Isolated Online Backup API snapshot (owned temp dir only, refuses overwriting destinations).
 * - Strict lineage/ledger reconciliation & fail-closed JSON/paid-attempt validation (P0.6–P0.8).
 * - Deterministic Source Migration Manifest & idempotent `--resume-verified` (P0.4).
 * - Global PK/slug conflict preflight + early vault KEK preflight before Stage 1 (P1.2–P1.3).
 * - Stage 1 (strictly outside Postgres tx): bounded streaming hash, immutable generation-specific
 *   capture & media keys (P0.2, P1.5), upload + streamed `StorageProvider.get()` SHA-256 verify (P0.3).
 * - Stage 2 (single Postgres tx): durable publication marker + manifest persistence, fail-closed
 *   publication in strict topological FK order, and lost-ACK-safe compensation (P0.1).
 */
export async function migrateSqliteToPostgres(
  options: MigrateSqliteToPostgresOptions,
): Promise<MigrationResult> {
  const workspaceId = assertWorkspaceId(options.workspaceId);
  const workspaceSlug = (options.workspaceSlug ?? workspaceId).trim();
  const workspaceName = (
    options.workspaceName ??
    (workspaceId === "default" ? "Default Workspace" : workspaceId)
  ).trim();
  const createWorkspaceIfMissing = options.createWorkspaceIfMissing ?? true;
  const dryRun = options.dryRun ?? false;
  const resumeVerified = options.resumeVerified ?? false;
  const verifyAfterCommit = options.verifyAfterCommit ?? true;
  const reencryptVault = options.reencryptVault ?? false;
  const sourceDataDir = path.resolve(
    options.sourceDataDir ?? path.dirname(path.resolve(options.sourceDbPath)),
  );
  const cutoverAt = options.cutoverAt
    ? new Date(toCanonicalUtcMsIso(options.cutoverAt))
    : new Date(toCanonicalUtcMsIso(new Date()));
  const migrationRunId = crypto.randomUUID();

  if (reencryptVault && !options.vaultOptions) {
    throw new MigrationError(
      "INVALID_OPTIONS",
      "reencryptVault=true requires vaultOptions (master KEK) to rotate legacy key_version=0 secrets to key_version=1.",
    );
  }

  const {
    result: inner,
    snapshotPath,
    archivedSnapshotPath,
    tempSnapshotCleanedUp,
    cleanupErrors,
  } = await withSqliteOnlineBackupSnapshot(
    options.sourceDbPath,
    async ({ sqlite, snapshot }) => {
      // 1. Strict lineage reconciliation + fail-closed dataset normalization (P0.6–P0.8)
      const dataset = extractAndNormalizeSqliteDataset(sqlite, {
        workspaceId,
        cutoverAt,
      });

      const warnings: string[] = [
        ...snapshot.preflight.warnings,
        ...dataset.warnings,
      ];

      // 2. P1.3: Early vault preflight BEFORE Stage 1 blob upload (and inside --dry-run!)
      if (options.vaultOptions) {
        validateLegacyVaultPreflight(dataset, options.vaultOptions);
      }

      // 3. Stage 1a: Stream-hash all source blobs (bounded memory, 0 uploads yet) + build deterministic Source Manifest (P0.4, P1.5)
      const blobPlan = planMigrationBlobs(dataset, sourceDataDir, { dryRun });
      warnings.push(...blobPlan.warnings);

      const sourceManifest = buildSourceMigrationManifest({
        dataset,
        blobManifest: blobPlan.manifest,
        sourceDbSha256: snapshot.sourceSha256,
      });

      // 4. Target Postgres state check & idempotent --resume-verified branch (P0.4 + P1.2)
      const targetState = await inspectTargetWorkspaceState(
        options.db,
        workspaceId,
      );

      if (!targetState.workspaceExists && !createWorkspaceIfMissing) {
        throw new MigrationError(
          "CONFLICT_ERROR",
          `Target workspace "${workspaceId}" does not exist and createWorkspaceIfMissing is false.`,
          { workspaceId },
        );
      }

      if (targetState.nonEmptyTables.length > 0) {
        if (!resumeVerified) {
          throw new MigrationError(
            "CONFLICT_ERROR",
            `Refusing fail-closed: target workspace "${workspaceId}" is not empty (${targetState.nonEmptyTables.map((n) => `${n.table}=${n.count}`).join(", ")}). Pass --resume-verified to verify idempotent parity against an identical prior import; blind ON CONFLICT DO NOTHING is prohibited.`,
            { workspaceId, nonEmptyTables: targetState.nonEmptyTables },
          );
        }

        // P1.2: Consult persisted `migration_manifest:latest` when present and verify overallDigest parity!
        const [persistedManifestRow] = await options.db
          .select({ payloadJson: collectorCache.payloadJson })
          .from(collectorCache)
          .where(
            and(
              eq(collectorCache.workspaceId, workspaceId),
              eq(
                collectorCache.cacheKey,
                `${MIGRATION_MANIFEST_CACHE_KEY_PREFIX}latest`,
              ),
            ),
          )
          .limit(1);

        if (persistedManifestRow) {
          const persistedPayload = persistedManifestRow.payloadJson as Record<
            string,
            unknown
          >;
          const persistedManifest = persistedPayload.manifest as
            | { overallDigest?: unknown }
            | undefined;
          const persistedDigest =
            typeof persistedManifest?.overallDigest === "string"
              ? persistedManifest.overallDigest
              : null;
          if (
            persistedDigest !== null &&
            persistedDigest !== sourceManifest.overallDigest
          ) {
            throw new MigrationError(
              "CONFLICT_ERROR",
              `--resume-verified failed closed: persisted migration_manifest:latest digest (${persistedDigest.slice(0, 12)}) does not match current source manifest digest (${sourceManifest.overallDigest.slice(0, 12)}).`,
              {
                workspaceId,
                persistedDigest,
                sourceDigest: sourceManifest.overallDigest,
              },
            );
          }
        }

        // P0.4: --resume-verified compares canonical logical digests + vault ciphertext/v1 equivalence + streamed blob SHA-256!
        const resumeReport = await verifyDatasetAgainstTarget({
          dataset,
          sourceManifest,
          db: options.db,
          storage: options.storage,
          vaultOptions: options.vaultOptions,
          tempSnapshotCleanedUp: true,
        });
        if (!resumeReport.ok) {
          throw new MigrationError(
            "CONFLICT_ERROR",
            `--resume-verified failed closed because existing target workspace "${workspaceId}" drifted from the source manifest: ${resumeReport.errors.join("; ")}`,
            { workspaceId, verification: resumeReport },
          );
        }

        // P1.2: Report the actual previously published storage keys from Postgres (not fresh planned UUIDs!)
        const wsProjectRows = await options.db
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.workspaceId, workspaceId));
        const wsProjectIds = wsProjectRows.map((p) => p.id);
        const publishedCaptures =
          wsProjectIds.length > 0
            ? await options.db
                .select({
                  id: manualCaptures.id,
                  storedRelPath: manualCaptures.storedRelPath,
                })
                .from(manualCaptures)
                .where(inArray(manualCaptures.projectId, wsProjectIds))
            : [];
        const publishedMedia = await options.db
          .select({
            id: cachedMediaAssets.id,
            localRelPath: cachedMediaAssets.localRelPath,
          })
          .from(cachedMediaAssets)
          .where(eq(cachedMediaAssets.workspaceId, workspaceId));

        const publishedCaptureKeyById = new Map(
          publishedCaptures.map((c) => [c.id, c.storedRelPath]),
        );
        const publishedMediaKeyById = new Map(
          publishedMedia.map((m) => [m.id, m.localRelPath]),
        );

        const resumedBlobManifest = {
          ...blobPlan.manifest,
          entries: blobPlan.manifest.entries.map((entry) => {
            const firstId = entry.recordIds[0];
            const publishedKey =
              firstId !== undefined
                ? entry.kind === "manual_capture"
                  ? publishedCaptureKeyById.get(firstId)
                  : publishedMediaKeyById.get(firstId)
                : undefined;
            return {
              ...entry,
              storageKey: publishedKey ?? entry.storageKey,
              uploaded: true,
              verified: true,
            };
          }),
        };

        return {
          preflight: snapshot.preflight,
          dataset,
          sourceManifest,
          blobManifest: resumedBlobManifest,
          committedCounts: resumeReport.targetCounts,
          resumedVerified: true,
          lostAckRecovered: false,
          reencryptedSecretCount: 0,
          warnings,
        };
      }

      // Target workspace is empty: check global PK & slug collisions across ALL workspaces (P1.2)
      await assertNoGlobalIdOrSlugCollisions(
        options.db,
        dataset,
        workspaceId,
        workspaceSlug,
      );

      if (dryRun) {
        return {
          preflight: snapshot.preflight,
          dataset,
          sourceManifest,
          blobManifest: blobPlan.manifest,
          committedCounts: null as TableCountMap | null,
          resumedVerified: false,
          lostAckRecovered: false,
          reencryptedSecretCount: 0,
          warnings,
        };
      }

      // 5. Stage 1b: Upload one blob at a time + streamed StorageProvider.get() SHA-256 verify (P0.2, P0.3, P1.5)
      const staged = await uploadAndVerifyStagedBlobs(
        blobPlan,
        options.storage,
      );

      if (options.hooks?.afterStage1BeforeStage2) {
        try {
          await options.hooks.afterStage1BeforeStage2(staged.manifest);
        } catch (err) {
          // Stage 2 has NOT started yet -> safe to delete this run's exclusively owned keys
          await cleanupStagedBlobs(options.storage, staged.uploadedKeys);
          throw err;
        }
      }

      // 6. Stage 2: Single-transaction fail-closed Postgres publication + durable publication marker (P0.1 + P0.4)
      const pubMarkerKey = `${MIGRATION_PUB_CACHE_KEY_PREFIX}${migrationRunId}`;
      const manifestMarkerKey = `${MIGRATION_MANIFEST_CACHE_KEY_PREFIX}latest`;

      let committedCounts: TableCountMap | null = null;
      let lostAckRecovered = false;

      try {
        committedCounts = await options.db.transaction(async (tx) => {
          // P0.1: Acquire transaction-scoped advisory lock BEFORE inserting/locking workspace
          // so lost-ACK recovery serializes strictly behind Stage 2 even for a brand-new workspace!
          await acquireWorkspaceMigrationAdvisoryLock(tx, workspaceId);

          const existingWs = await tx
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.id, workspaceId))
            .for("update")
            .limit(1);

          if (existingWs.length === 0) {
            if (!createWorkspaceIfMissing) {
              throw new MigrationError(
                "CONFLICT_ERROR",
                `Target workspace "${workspaceId}" does not exist.`,
                { workspaceId },
              );
            }
            await tx.insert(workspaces).values({
              id: workspaceId,
              slug: workspaceSlug,
              name: workspaceName,
              createdAt: cutoverAt,
              updatedAt: cutoverAt,
            });
          } else {
            const txState = await inspectTargetWorkspaceState(tx, workspaceId);
            if (txState.nonEmptyTables.length > 0) {
              throw new MigrationError(
                "CONFLICT_ERROR",
                `Refusing fail-closed inside Stage 2 tx: target workspace "${workspaceId}" became non-empty (${txState.nonEmptyTables.map((n) => `${n.table}=${n.count}`).join(", ")}).`,
                { workspaceId, nonEmptyTables: txState.nonEmptyTables },
              );
            }
          }

          const insertBatched = async <T extends Record<string, unknown>>(
            // biome-ignore lint/suspicious/noExplicitAny: Drizzle pgTable generic insert helper
            table: any,
            rows: readonly T[],
          ): Promise<void> => {
            if (rows.length === 0) return;
            for (const batch of chunkArray(rows, INSERT_BATCH_SIZE)) {
              await tx.insert(table).values(batch);
            }
          };

          // Strict topological FK insertion order (NEVER blind ON CONFLICT DO NOTHING!)
          await insertBatched(folders, dataset.folders);
          await insertBatched(projects, dataset.projects);
          await insertBatched(projectBrands, dataset.projectBrands);
          await insertBatched(runs, dataset.runs);
          await insertBatched(observations, dataset.observations);
          await insertBatched(collectorCache, dataset.collectorCache);
          await insertBatched(connectorSecrets, dataset.connectorSecrets);
          await insertBatched(approvalTokens, dataset.approvalTokens);
          await insertBatched(
            paidOperationAttempts,
            dataset.paidOperationAttempts,
          );
          await insertBatched(paidOperations, dataset.paidOperations);
          await insertBatched(brandProfiles, dataset.brandProfiles);
          await insertBatched(brandSearchSnippets, dataset.brandSearchSnippets);
          await insertBatched(brandingDrafts, dataset.brandingDrafts);
          await insertBatched(offers, dataset.offers);
          await insertBatched(priceChartItems, dataset.priceChartItems);
          await insertBatched(campaigns, dataset.campaigns);
          await insertBatched(offerCampaigns, dataset.offerCampaigns);
          await insertBatched(
            manualCaptures,
            dataset.manualCaptures.map((c) => c.row),
          );
          await insertBatched(externalCommsItems, dataset.externalCommsItems);
          await insertBatched(
            securityIncidentsItems,
            dataset.securityIncidentsItems,
          );
          await insertBatched(swipeBoards, dataset.swipeBoards);
          await insertBatched(swipeBoardItems, dataset.swipeBoardItems);
          await insertBatched(
            workspaceMediaSettings,
            dataset.workspaceMediaSettings,
          );
          await insertBatched(
            cachedMediaAssets,
            dataset.cachedMediaAssets.map((m) => m.row),
          );
          await insertBatched(feeSchedules, dataset.feeSchedules);
          await insertBatched(tarifPdfWatches, dataset.tarifPdfWatches);

          // fee_schedule_snapshots: insert strictly in legacy rowid ASC order so Postgres `seq` identity matches!
          if (dataset.feeScheduleSnapshots.length > 0) {
            const orderedSnapshots = [...dataset.feeScheduleSnapshots].sort(
              (a, b) => a.legacyRowid - b.legacyRowid,
            );
            for (const snap of orderedSnapshots) {
              await tx.insert(feeScheduleSnapshots).values(snap.row);
            }
          }

          await insertBatched(clientPoolEstimates, dataset.clientPoolEstimates);

          // P0.1 + P0.4: Persist durable publication marker & verified manifest inside the SAME tx!
          await tx.insert(collectorCache).values([
            {
              workspaceId,
              cacheKey: pubMarkerKey,
              capability: "migration_internal",
              provider: "migration",
              domain: "internal",
              payloadJson: {
                migrationRunId,
                overallDigest: sourceManifest.overallDigest,
                sourceDbSha256: sourceManifest.sourceDbSha256,
                cutoverAt: toCanonicalUtcMsIso(cutoverAt),
              },
              fetchedAt: cutoverAt,
              expiresAt: INTERNAL_MARKER_EXPIRES_AT,
            },
            {
              workspaceId,
              cacheKey: manifestMarkerKey,
              capability: "migration_internal",
              provider: "migration",
              domain: "internal",
              payloadJson: {
                migrationRunId,
                cutoverAt: toCanonicalUtcMsIso(cutoverAt),
                manifest: sourceManifest,
              },
              fetchedAt: cutoverAt,
              expiresAt: INTERNAL_MARKER_EXPIRES_AT,
            },
          ]);

          // Verify post-insert domain row counts per table BEFORE commit!
          const txCounts = await queryWorkspaceTableCounts(tx, workspaceId);
          const mismatches: Array<{
            table: MigratedDomainTableName;
            expected: number;
            actual: number;
          }> = [];
          for (const table of MIGRATED_DOMAIN_TABLES) {
            if (txCounts[table] !== dataset.counts[table]) {
              mismatches.push({
                table,
                expected: dataset.counts[table],
                actual: txCounts[table],
              });
            }
          }
          if (mismatches.length > 0) {
            throw new MigrationError(
              "STAGE2_FAILED",
              `Pre-commit row count verification failed: ${mismatches.map((m) => `${m.table}(expected=${m.expected},actual=${m.actual})`).join(", ")}.`,
              { mismatches },
            );
          }

          if (options.hooks?.beforeStage2Commit) {
            await options.hooks.beforeStage2Commit({
              workspaceId,
              migrationRunId,
              insertedCounts: txCounts,
              uploadedKeys: [...staged.uploadedKeys],
            });
          }

          return txCounts;
        });

        // Optional deterministic hook strictly AFTER real Postgres COMMIT to simulate lost ACK (P0.1)
        if (options.hooks?.afterStage2CommitSimulateLostAck) {
          await options.hooks.afterStage2CommitSimulateLostAck({
            workspaceId,
            migrationRunId,
            uploadedKeys: [...staged.uploadedKeys],
          });
        }
      } catch (err) {
        // P0.1: NEVER blindly delete staged blobs! Serialize behind Stage 2 via `workspaces FOR UPDATE`
        // and check whether durable publication marker `migration_pub:<migrationRunId>` committed.
        const markerState = await probeStage2PublicationMarker(
          options.db,
          workspaceId,
          migrationRunId,
        );

        if (markerState === "committed") {
          // Stage 2 actually committed despite client-side lost ACK -> PRESERVE ALL BLOBS!
          lostAckRecovered = true;
          committedCounts = await queryWorkspaceTableCounts(
            options.db,
            workspaceId,
          );
          warnings.push(
            `Stage 2 encountered a post-commit client error ("${err instanceof Error ? err.message : String(err)}"), but durable publication marker "${pubMarkerKey}" confirmed commit succeeded; all staged blobs were preserved.`,
          );
        } else if (markerState === "unreachable") {
          // Fail conservatively when DB state cannot be verified -> PRESERVE ALL BLOBS!
          throw new MigrationError(
            "STAGE2_AMBIGUOUS",
            `Stage 2 failed and durable publication marker "${pubMarkerKey}" could not be verified due to DB unreachability; all ${staged.uploadedKeys.length} staged blobs were preserved conservatively. Re-run with --resume-verified once Postgres connectivity is restored.`,
            {
              workspaceId,
              migrationRunId,
              preservedBlobCount: staged.uploadedKeys.length,
            },
            { cause: err },
          );
        } else {
          // Positively absent -> Stage 2 definitively rolled back! Delete ONLY this run's generation keys.
          const compensation = await cleanupStagedBlobs(
            options.storage,
            staged.uploadedKeys,
          );
          if (err instanceof MigrationError) {
            throw err;
          }
          if (isPgUniqueViolation(err)) {
            throw new MigrationError(
              "CONFLICT_ERROR",
              `Stage 2 Postgres publication aborted on unique conflict (rolled back cleanly; ${compensation.deletedCount} staged blobs removed).`,
              {
                workspaceId,
                compensatedBlobs: compensation.deletedCount,
                failedBlobCleanups: compensation.failedKeys,
              },
              { cause: err },
            );
          }
          throw new MigrationError(
            "STAGE2_FAILED",
            `Stage 2 Postgres publication failed and rolled back cleanly (${compensation.deletedCount} staged blobs removed): ${err instanceof Error ? err.message : String(err)}`,
            {
              workspaceId,
              compensatedBlobs: compensation.deletedCount,
              failedBlobCleanups: compensation.failedKeys,
            },
            { cause: err },
          );
        }
      }

      // Optional explicit rotation of migrated key_version=0 secrets to key_version=1
      let reencryptedSecretCount = 0;
      if (reencryptVault && options.vaultOptions) {
        const rotation = await rotateWorkspaceSecretsToV1(
          options.db,
          workspaceId,
          options.vaultOptions,
        );
        reencryptedSecretCount = rotation.rotatedCount;
      }

      return {
        preflight: snapshot.preflight,
        dataset,
        sourceManifest,
        blobManifest: staged.manifest,
        committedCounts,
        resumedVerified: false,
        lostAckRecovered,
        reencryptedSecretCount,
        warnings,
      };
    },
    {
      requireWriteFreeze: options.requireWriteFreeze,
      confirmWriteFreeze: options.confirmWriteFreeze,
      keepSnapshotAt: options.keepSnapshotAt,
    },
  );

  if (cleanupErrors.length > 0) {
    inner.warnings.push(...cleanupErrors);
  }

  let verification: VerificationReport | null = null;
  if ((!dryRun || inner.resumedVerified) && verifyAfterCommit) {
    verification = await verifyDatasetAgainstTarget({
      dataset: inner.dataset,
      sourceManifest: inner.sourceManifest,
      db: options.db,
      storage: options.storage,
      vaultOptions: options.vaultOptions,
      tempSnapshotCleanedUp,
    });
    if (!verification.ok) {
      throw new MigrationError(
        "VERIFICATION_FAILED",
        `Post-migration verification failed: ${verification.errors.join("; ")}`,
        { verification },
      );
    }
  }

  return {
    migrationRunId,
    dryRun,
    resumedVerified: inner.resumedVerified,
    lostAckRecovered: inner.lostAckRecovered,
    workspaceId,
    cutoverAt: toCanonicalUtcMsIso(cutoverAt),
    preflight: inner.preflight,
    lineage: inner.dataset.lineage,
    sourceManifest: inner.sourceManifest,
    plannedCounts: inner.dataset.counts,
    committedCounts: inner.committedCounts,
    blobManifest: inner.blobManifest,
    verification,
    archivedSnapshotPath,
    tempSnapshotPath: snapshotPath,
    tempSnapshotCleanedUp,
    expiredUnconsumedApprovalTokens:
      inner.dataset.expiredUnconsumedApprovalTokens,
    synthesizedPaidOperationAttempts:
      inner.dataset.synthesizedPaidOperationAttempts,
    reencryptedSecretCount: inner.reencryptedSecretCount,
    warnings: inner.warnings,
  };
}

/**
 * Independent read-back verifier that acquires a fresh readonly Online Backup
 * snapshot of `sourceDbPath`, builds the deterministic Source Migration Manifest
 * (with streaming SHA-256 from `sourceDataDir`, or uses an explicit supplied
 * `sourceManifest`), and verifies:
 * - Exact per-table row count parity & canonical logical digest parity across all 28 tables
 * - Streamed `StorageProvider.get()` SHA-256 + byte-size parity for every capture & media blob
 * - Legacy `key_version = 0` (or rotated `key_version = 1`) vault decryption when `vaultOptions` is supplied
 * - `fee_schedule_snapshots.seq` ordering vs legacy `rowid ASC`
 * - Expired pre-migration `approval_tokens` (`inputs_hash_version = 1`, verbatim `text`)
 * - Honest `tempSnapshotCleanedUp` status
 */
export async function verifyMigratedWorkspace(
  options: VerifyMigratedWorkspaceOptions,
): Promise<VerificationReport> {
  const workspaceId = assertWorkspaceId(options.workspaceId);
  const sourceDataDir = path.resolve(
    options.sourceDataDir ?? path.dirname(path.resolve(options.sourceDbPath)),
  );

  const {
    result: { dataset, sourceManifest },
    tempSnapshotCleanedUp,
  } = await withSqliteOnlineBackupSnapshot(
    options.sourceDbPath,
    async ({ sqlite, snapshot }) => {
      const ds = extractAndNormalizeSqliteDataset(sqlite, {
        workspaceId,
        cutoverAt: options.cutoverAt,
      });
      const plan = planMigrationBlobs(ds, sourceDataDir, { dryRun: true });
      const manifest =
        options.sourceManifest ??
        buildSourceMigrationManifest({
          dataset: ds,
          blobManifest: plan.manifest,
          sourceDbSha256: snapshot.sourceSha256,
        });
      return { dataset: ds, sourceManifest: manifest };
    },
  );

  return verifyDatasetAgainstTarget({
    dataset,
    sourceManifest,
    db: options.db,
    storage: options.storage,
    vaultOptions: options.vaultOptions,
    tempSnapshotCleanedUp,
  });
}
