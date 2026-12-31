#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createAppDb } from "../db/client.js";
import { createPgPool } from "../db/pool.js";
import type { StorageProvider } from "../ports/index.js";
import {
  redactSecretValue,
  sanitizeAgentOutput,
  sanitizeOutboundString,
} from "../services/agent-sanitizer.js";
import {
  createLocalStorageProvider,
  createS3StorageConfigFromEnv,
  createS3StorageProvider,
} from "../storage/index.js";
import type { VaultKeyProviderOptions } from "../vault/key-provider.js";
import { rotateWorkspaceSecretsToV1 } from "../vault/store.js";
import { migrateSqliteToPostgres } from "./migrator.js";
import { formatRunbookMarkdown } from "./runbook.js";
import {
  MIGRATED_DOMAIN_TABLES,
  MigrationError,
  type MigrationResult,
} from "./types.js";

export interface MigrationCliArgs {
  help: boolean;
  runbook: boolean;
  sourceDbPath?: string;
  sourceDataDir?: string;
  databaseUrl?: string;
  storageDir?: string;
  workspaceId: string;
  workspaceSlug?: string;
  workspaceName?: string;
  dryRun: boolean;
  resumeVerified: boolean;
  requireWriteFreeze: boolean;
  confirmWriteFreeze: boolean;
  keepSnapshotAt?: string;
  verifyVault: boolean;
  reencryptVault: boolean;
  reencryptVaultOnly: boolean;
  json: boolean;
}

export const MIGRATION_CLI_USAGE = `Usage: pnpm v2:migrate:sqlite --source-db <path> [options]

Safe SQLite -> Postgres 16 Migration Engine (Online Backup API, Two-Phase Staged Blobs)

Recommended Environment Variables (prefer env vars over secret CLI flags):
  DATABASE_URL               Target Postgres 16 connection string
  PERCA_VAULT_KEY            32-byte KEK (64-hex or 44-base64) for vault verification/rotation
  S3_ENDPOINT / S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY (when using S3 storage)

Options:
  --source-db <path>         Path to source SQLite database file (never mutated)
  --source-data-dir <path>   Legacy DATA_DIR containing uploads/ & media-cache/
                             (defaults to dirname(--source-db))
  --database-url <url>       Target Postgres 16 connection string (prefer DATABASE_URL env)
  --storage-dir <path>       Target LocalStorageProvider root directory
                             (if omitted, uses S3StorageProvider from S3_* env vars)
  --workspace-id <id>        Target workspace ID (default: "default")
  --workspace-slug <slug>    Target workspace slug (default: workspace-id)
  --workspace-name <name>    Target workspace display name
  --dry-run                  Rehearsal mode: Online Backup snapshot + lineage +
                             conflict check + early vault check + blob SHA-256 audit,
                             0 DB/blob writes
  --resume-verified          Idempotent resume: if target workspace is already populated,
                             verify 100% logical row digest & streamed blob SHA-256 parity
                             against the source manifest (0 writes on match; fail-closed on drift)
  --require-write-freeze     Enforce Rev 2.1 §5.2 controlled write-freeze preflight
  --confirm-write-freeze     Explicit operator confirmation that legacy SQLite writers are stopped
  --keep-snapshot-at <path>  Archive verified Online Backup snapshot to a fresh non-existing path
  --verify-vault             Verify legacy key_version=0 secret decryption via PERCA_VAULT_KEY
                             before Stage 1 AND post-commit (zero plaintext output)
  --reencrypt-vault          Rotate migrated key_version=0 secrets to key_version=1
                             after publication (implies --verify-vault)
  --reencrypt-vault-only     Rotate existing key_version=0 secrets to key_version=1 on an
                             already-migrated workspace (requires DATABASE_URL & PERCA_VAULT_KEY)
  --json                     Print structured JSON report to stdout
  --runbook                  Print the Rev 2.1 §5.2 Point-of-No-Return & Forward-Recovery Runbook
  -h, --help                 Show this help message
`;

/**
 * Redacts Postgres credentials, vault keys, PATs, and explicit secret values
 * from ALL CLI diagnostic messages before emitting to stdout/stderr (P1.4).
 */
export function sanitizeCliText(
  text: string,
  env?: Record<string, string | undefined>,
  explicitSecrets: ReadonlyArray<string | undefined> = [],
): string {
  const secretList: Array<string | undefined> = [
    ...explicitSecrets,
    env?.DATABASE_URL,
    env?.PERCA_VAULT_KEY,
    env?.BENCHMARK_VAULT_KEY,
    env?.S3_SECRET_ACCESS_KEY,
    env?.AWS_SECRET_ACCESS_KEY,
  ];
  return sanitizeOutboundString(redactSecretValue(text, secretList));
}

export function parseMigrationCliArgs(
  argv: readonly string[],
): MigrationCliArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      help: { type: "boolean", short: "h", default: false },
      runbook: { type: "boolean", default: false },
      "source-db": { type: "string" },
      "source-data-dir": { type: "string" },
      "database-url": { type: "string" },
      "storage-dir": { type: "string" },
      "workspace-id": { type: "string", default: "default" },
      "workspace-slug": { type: "string" },
      "workspace-name": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "resume-verified": { type: "boolean", default: false },
      "require-write-freeze": { type: "boolean", default: false },
      "confirm-write-freeze": { type: "boolean", default: false },
      "keep-snapshot-at": { type: "string" },
      "verify-vault": { type: "boolean", default: false },
      "reencrypt-vault": { type: "boolean", default: false },
      "reencrypt-vault-only": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  const parsed: MigrationCliArgs = {
    help: Boolean(values.help),
    runbook: Boolean(values.runbook),
    sourceDbPath: values["source-db"],
    sourceDataDir: values["source-data-dir"],
    databaseUrl: values["database-url"],
    storageDir: values["storage-dir"],
    workspaceId: values["workspace-id"] ?? "default",
    workspaceSlug: values["workspace-slug"],
    workspaceName: values["workspace-name"],
    dryRun: Boolean(values["dry-run"]),
    resumeVerified: Boolean(values["resume-verified"]),
    requireWriteFreeze: Boolean(values["require-write-freeze"]),
    confirmWriteFreeze: Boolean(values["confirm-write-freeze"]),
    keepSnapshotAt: values["keep-snapshot-at"],
    verifyVault:
      Boolean(values["verify-vault"]) || Boolean(values["reencrypt-vault"]),
    reencryptVault: Boolean(values["reencrypt-vault"]),
    reencryptVaultOnly: Boolean(values["reencrypt-vault-only"]),
    json: Boolean(values.json),
  };

  // P0.2: Reject mutually incompatible flag combinations BEFORE opening any DB pool or touching vault!
  if (parsed.reencryptVaultOnly) {
    const forbidden: string[] = [];
    if (parsed.dryRun) forbidden.push("--dry-run");
    if (parsed.resumeVerified) forbidden.push("--resume-verified");
    if (parsed.sourceDbPath) forbidden.push("--source-db");
    if (parsed.keepSnapshotAt) forbidden.push("--keep-snapshot-at");
    if (parsed.requireWriteFreeze) forbidden.push("--require-write-freeze");
    if (parsed.confirmWriteFreeze) forbidden.push("--confirm-write-freeze");
    if (forbidden.length > 0) {
      throw new Error(
        `Incompatible flags: --reencrypt-vault-only cannot be combined with ${forbidden.join(", ")}.`,
      );
    }
  }

  if (parsed.dryRun && parsed.reencryptVault) {
    throw new Error(
      "Incompatible flags: --dry-run cannot be combined with --reencrypt-vault.",
    );
  }

  if (parsed.dryRun && parsed.keepSnapshotAt) {
    throw new Error(
      "Incompatible flags: --dry-run cannot be combined with --keep-snapshot-at.",
    );
  }

  return parsed;
}

export function formatMigrationReportText(result: MigrationResult): string {
  const modeLabel =
    result.dryRun && result.resumedVerified
      ? "DRY-RUN RESUMED-VERIFIED (0 WRITES)"
      : result.dryRun
        ? "DRY-RUN REHEARSAL"
        : result.resumedVerified
          ? "RESUMED-VERIFIED (IDEMPOTENT)"
          : result.lostAckRecovered
            ? "LIVE CUTOVER (LOST-ACK RECOVERED)"
            : "LIVE CUTOVER";
  const lines: string[] = [
    `=== Perca SQLite -> Postgres 16 Migration (${modeLabel}) ===`,
    `Run ID:           ${result.migrationRunId}`,
    `Workspace:        ${result.workspaceId}`,
    `Cutover UTC:      ${result.cutoverAt}`,
    `Source SQLite:    ${result.preflight.canonicalSourceDbPath} (${result.preflight.sourceBytes} bytes, sha256=${result.preflight.sourceSha256.slice(0, 16)}...)`,
    `Lineage:          ${result.lineage.lineage} (highest migration: ${result.lineage.highestMigrationVersion ?? "none"})`,
    `Manifest Digest:  ${result.sourceManifest.overallDigest.slice(0, 24)}...`,
    `Active WAL/SHM:   ${result.preflight.activeWriterDetected ? `yes (walBytes=${result.preflight.walFileBytes}, shm=${String(result.preflight.shmFilePresent)}, freezeConfirmed=${String(result.preflight.writeFreezeConfirmed)})` : "no"}`,
    `Temp Snapshot:    cleanedUp=${String(result.tempSnapshotCleanedUp)}${result.archivedSnapshotPath ? `, archivedAt=${result.archivedSnapshotPath}` : ""}`,
    `Blobs:            unique=${result.blobManifest.uniqueBlobCount}, totalBytes=${result.blobManifest.totalBytes}, captures=${result.blobManifest.captureBlobCount}, media=${result.blobManifest.mediaBlobCount} (aliases=${result.blobManifest.mediaAliasRowCount}, failedOrSkipped=${result.blobManifest.mediaSkippedOrFailedCount})`,
    `Approvals:        unconsumedExpired=${result.expiredUnconsumedApprovalTokens}`,
    `Paid Attempts:    synthesized=${result.synthesizedPaidOperationAttempts}`,
    `Vault Re-encrypt: rotatedToV1=${result.reencryptedSecretCount}`,
    "",
    "Table Counts:",
  ];

  for (const table of MIGRATED_DOMAIN_TABLES) {
    const planned = result.plannedCounts[table];
    const committed = result.committedCounts?.[table];
    if (planned > 0 || (committed !== undefined && committed > 0)) {
      lines.push(
        `  - ${table}: planned=${planned}${committed !== undefined ? `, committed=${committed}` : ""}`,
      );
    }
  }

  if (result.verification) {
    lines.push(
      "",
      `Post-Migration Verification: ${result.verification.ok ? "PASS" : "FAIL"}`,
      `  - Manifest digest parity:   ${String(result.verification.manifestParity.overallMatch)} (driftedTables=${result.verification.manifestParity.driftedTables.length})`,
      `  - Blobs checked (SHA-256):  ${result.verification.blobs.checkedCount} (missing=${result.verification.blobs.missingKeys.length}, sizeMismatches=${result.verification.blobs.sizeMismatchKeys.length}, sha256Mismatches=${result.verification.blobs.sha256MismatchKeys.length})`,
      `  - Vault checked:            ${String(result.verification.vault.checked)} (${result.verification.vault.verifiedCount}/${result.verification.vault.secretCount} verified)`,
      `  - Approval tokens valid:    v1=${String(result.verification.approvalTokens.allInputsHashVersionV1)}, unconsumedExpired=${String(result.verification.approvalTokens.allUnconsumedExpired)}, verbatimText=${String(result.verification.approvalTokens.exactUncachedTargetsTextMatch)}`,
      `  - Snapshot seq parity:      ${String(result.verification.feeScheduleSnapshotOrder.allOrderedByLegacyRowid)} (${result.verification.feeScheduleSnapshotOrder.snapshotCount} snapshots)`,
    );
  }

  if (result.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of result.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }

  return lines.join("\n");
}

export interface RunMigrationCliDeps {
  env?: Record<string, string | undefined>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  storageOverride?: StorageProvider;
  vaultOptionsOverride?: VaultKeyProviderOptions;
}

export async function runMigrationCli(
  argv: readonly string[],
  deps: RunMigrationCliDeps = {},
): Promise<{ exitCode: number; result?: MigrationResult }> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((text: string) => console.log(text));
  const stderr = deps.stderr ?? ((text: string) => console.error(text));

  let parsed: MigrationCliArgs;
  try {
    parsed = parseMigrationCliArgs(argv);
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    stderr(
      `${sanitizeCliText(`Invalid CLI arguments: ${rawMsg}`, env)}\n\n${MIGRATION_CLI_USAGE}`,
    );
    return { exitCode: 2 };
  }

  const explicitSecrets = [parsed.databaseUrl];

  if (parsed.help) {
    stdout(MIGRATION_CLI_USAGE);
    return { exitCode: 0 };
  }

  if (parsed.runbook) {
    stdout(formatRunbookMarkdown());
    return { exitCode: 0 };
  }

  const databaseUrl = parsed.databaseUrl ?? env.DATABASE_URL;
  if (!databaseUrl) {
    stderr(
      "Missing target Postgres connection string: set DATABASE_URL env var (recommended) or pass --database-url <url>.",
    );
    return { exitCode: 2 };
  }

  // P1.6: Executable standalone `--reencrypt-vault-only` runbook step
  if (parsed.reencryptVaultOnly) {
    const vaultOptions: VaultKeyProviderOptions = deps.vaultOptionsOverride ?? {
      env,
      dataDir: parsed.sourceDataDir,
    };
    const pool = createPgPool({ connectionString: databaseUrl, max: 4 });
    try {
      const db = createAppDb(pool);
      const rotation = await rotateWorkspaceSecretsToV1(
        db,
        parsed.workspaceId,
        vaultOptions,
      );
      if (parsed.json) {
        stdout(
          JSON.stringify(
            {
              ok: true,
              mode: "reencrypt_vault_only",
              workspaceId: parsed.workspaceId,
              rotatedCount: rotation.rotatedCount,
              skippedCount: rotation.skippedCount,
              summaries: rotation.summaries,
            },
            null,
            2,
          ),
        );
      } else {
        stdout(
          `Rotated ${rotation.rotatedCount} vault secret(s) to key_version=1 in workspace "${parsed.workspaceId}" (${rotation.skippedCount} already at v1).`,
        );
      }
      return { exitCode: 0 };
    } catch (err) {
      const safeErr = sanitizeCliText(
        err instanceof Error ? err.message : String(err),
        env,
        explicitSecrets,
      );
      stderr(`Vault re-encryption failed: ${safeErr}`);
      return { exitCode: 1 };
    } finally {
      await pool.end();
    }
  }

  if (!parsed.sourceDbPath) {
    stderr(
      `Missing required --source-db <path> argument.\n\n${MIGRATION_CLI_USAGE}`,
    );
    return { exitCode: 2 };
  }

  let storage: StorageProvider;
  if (deps.storageOverride) {
    storage = deps.storageOverride;
  } else if (parsed.storageDir) {
    storage = createLocalStorageProvider({
      rootDir: path.resolve(parsed.storageDir),
    });
  } else {
    try {
      const s3Config = createS3StorageConfigFromEnv(env);
      storage = createS3StorageProvider(s3Config);
    } catch (err) {
      const safeErr = sanitizeCliText(
        err instanceof Error ? err.message : String(err),
        env,
        explicitSecrets,
      );
      stderr(
        `Unable to configure StorageProvider (pass --storage-dir <path> or set S3_* env vars): ${safeErr}`,
      );
      return { exitCode: 2 };
    }
  }

  const vaultOptions: VaultKeyProviderOptions | undefined =
    deps.vaultOptionsOverride ??
    (parsed.verifyVault
      ? {
          env,
          dataDir:
            parsed.sourceDataDir ??
            path.dirname(path.resolve(parsed.sourceDbPath)),
        }
      : undefined);

  const pool = createPgPool({ connectionString: databaseUrl, max: 4 });
  try {
    const db = createAppDb(pool);
    const result = await migrateSqliteToPostgres({
      sourceDbPath: parsed.sourceDbPath,
      sourceDataDir: parsed.sourceDataDir,
      db,
      storage,
      workspaceId: parsed.workspaceId,
      workspaceSlug: parsed.workspaceSlug,
      workspaceName: parsed.workspaceName,
      dryRun: parsed.dryRun,
      resumeVerified: parsed.resumeVerified,
      requireWriteFreeze: parsed.requireWriteFreeze,
      confirmWriteFreeze: parsed.confirmWriteFreeze,
      keepSnapshotAt: parsed.keepSnapshotAt,
      vaultOptions,
      reencryptVault: parsed.reencryptVault,
    });

    if (parsed.json) {
      stdout(JSON.stringify(result, null, 2));
    } else {
      stdout(formatMigrationReportText(result));
    }
    return { exitCode: 0, result };
  } catch (err) {
    if (err instanceof MigrationError) {
      const safeMsg = sanitizeCliText(err.message, env, explicitSecrets);
      if (parsed.json) {
        stdout(
          JSON.stringify(
            {
              ok: false,
              code: err.code,
              message: safeMsg,
              details: err.details ? sanitizeAgentOutput(err.details) : null,
            },
            null,
            2,
          ),
        );
      } else {
        stderr(`[${err.code}] ${safeMsg}`);
      }
      return { exitCode: 1 };
    }
    const safeErr = sanitizeCliText(
      err instanceof Error ? err.message : String(err),
      env,
      explicitSecrets,
    );
    stderr(`Migration failed: ${safeErr}`);
    return { exitCode: 1 };
  } finally {
    await pool.end();
  }
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runMigrationCli(process.argv.slice(2)).then(
    ({ exitCode }) => {
      process.exitCode = exitCode;
    },
    (err) => {
      console.error(
        sanitizeCliText(
          err instanceof Error ? err.message : String(err),
          process.env,
        ),
      );
      process.exitCode = 1;
    },
  );
}
