export interface CutoverRunbookPhase {
  id: string;
  title: string;
  reversibleToSqlite: boolean;
  steps: readonly string[];
}

export interface PointOfNoReturnRunbook {
  version: string;
  planReference: string;
  pointOfNoReturnDefinition: string;
  preCutoverRollbackPolicy: string;
  postCutoverForwardRecoveryPolicy: string;
  phases: readonly CutoverRunbookPhase[];
}

/**
 * Rev 2.1 §5.2 Point-of-No-Return & Forward-Recovery Runbook for cutting over
 * from legacy SQLite (`data/benchmark.db`) to Perca v2 Postgres 16 + StorageProvider.
 * All CLI examples prefer environment variables (`DATABASE_URL`, `PERCA_VAULT_KEY`)
 * instead of passing secrets on the command line (P1.4 + P1.6).
 */
export const POINT_OF_NO_RETURN_RUNBOOK: PointOfNoReturnRunbook = {
  version: "2.1",
  planReference: "docs/v2-stack-migration-plan.md §5.2",
  pointOfNoReturnDefinition:
    "The exact moment the v2 reverse proxy routes traffic to Perca v2 and Postgres 16 accepts its first production user/worker write.",
  preCutoverRollbackPolicy:
    "Before Postgres accepts its first production write, rollback is instantaneous: keep the legacy Next.js server pointed at the untouched SQLite database. The migration engine reads exclusively from an isolated SQLite Online Backup snapshot (readonly: true) and never mutates the source SQLite file.",
  postCutoverForwardRecoveryPolicy:
    "Once Postgres accepts production writes, DO NOT roll back to SQLite. True bidirectional SQLite rollback after writes/deletes/blob uploads cannot be reconstructed from updated_at filters alone without losing hard deletes and mutating joins. Recover strictly forward using v2 container image rollback, Postgres PITR / pre-cutover pg_dump snapshots, and targeted forward fixes. Archive the pre-cutover SQLite Online Backup snapshot strictly as a read-only forensic reference.",
  phases: [
    {
      id: "phase_1_rehearsal",
      title: "Phase 1 — Dry-Run Rehearsal (Zero Writes, $0.00 Live Spend)",
      reversibleToSqlite: true,
      steps: [
        "Export DATABASE_URL (and PERCA_VAULT_KEY if verifying vault secrets) in the shell environment rather than passing credentials as CLI flags.",
        "Ensure target Postgres 16 database has the v2 baseline schema applied (0000_v2_baseline.sql) and target workspace is empty.",
        "Run `pnpm v2:migrate:sqlite --source-db ./data/benchmark.db --source-data-dir ./data --storage-dir ./v2-storage --workspace-id default --dry-run --verify-vault --json`.",
        "Confirm lineage detection (`v7` or `m0_v9_plus`), deterministic source manifest digest, zero global PK/slug collisions, early vault KEK preflight pass, and streaming blob SHA-256 audit.",
      ],
    },
    {
      id: "phase_2_write_freeze",
      title: "Phase 2 — Controlled Write Freeze & Forensic Archive",
      reversibleToSqlite: true,
      steps: [
        "Stop the legacy Next.js server and any scheduled collectors so zero writers touch `data/benchmark.db`.",
        "Ensure v2 `pg-boss` workers remain stopped until cutover verification completes.",
        "Take a pre-cutover `pg_dump` / PITR checkpoint on the target Postgres 16 cluster and prepare a fresh non-existing archive destination path for `--keep-snapshot-at`.",
      ],
    },
    {
      id: "phase_3_two_phase_cutover",
      title: "Phase 3 — Two-Phase Staged Cutover & Independent Verification",
      reversibleToSqlite: true,
      steps: [
        "Run `pnpm v2:migrate:sqlite --source-db ./data/benchmark.db --source-data-dir ./data --storage-dir ./v2-storage --workspace-id default --require-write-freeze --confirm-write-freeze --keep-snapshot-at ./archives/benchmark.pre-v2.sqlite --verify-vault` (or configure S3_* env vars instead of `--storage-dir`).",
        "Stage 1 stream-hashes all source blobs under `sourceDataDir`, uploads unique capture & media objects under immutable generation-specific keys to `StorageProvider`, and stream-verifies every uploaded object's SHA-256 via `get()` strictly outside any DB transaction.",
        "Stage 2 publishes all 28 domain/attempt tables plus a durable publication marker (`migration_pub:<runId>`) and manifest (`migration_manifest:latest`) inside one fail-closed Postgres transaction (preserving blobs on lost-ACK commits, and deleting only this run's generation keys on confirmed rollback).",
        "For guaranteed zero-write recovery verification after a lost ACK (or to verify idempotency), run `pnpm v2:migrate:sqlite --source-db ./data/benchmark.db --source-data-dir ./data --storage-dir ./v2-storage --workspace-id default --dry-run --resume-verified --verify-vault --json` — omitting `--keep-snapshot-at` because the forensic archive already exists — and confirm `resumedVerified === true` and `verification.ok === true`. Because `--dry-run` is set, an empty target will NEVER fall through to live publication (`resumedVerified === false`, 0 writes).",
      ],
    },
    {
      id: "phase_4_point_of_no_return",
      title: "Phase 4 — Point of No Return & Forward Recovery Only",
      reversibleToSqlite: false,
      steps: [
        "Start Perca v2 `api` and `worker` containers and switch reverse-proxy traffic to v2.",
        "When ready to upgrade migrated legacy secrets from `key_version = 0` to workspace-bound `key_version = 1`, run `pnpm v2:migrate:sqlite --reencrypt-vault-only --workspace-id default` (using `DATABASE_URL` and `PERCA_VAULT_KEY` from the environment).",
        "Archive the `--keep-snapshot-at` pre-cutover SQLite Online Backup snapshot in read-only cold storage; treat any post-cutover issue strictly with forward recovery (v2 image rollback + Postgres PITR/pg_dump).",
      ],
    },
  ],
};

export function formatRunbookMarkdown(
  runbook: PointOfNoReturnRunbook = POINT_OF_NO_RETURN_RUNBOOK,
): string {
  const lines: string[] = [
    `# Perca SQLite -> Postgres 16 Cutover & Forward-Recovery Runbook (Rev ${runbook.version})`,
    "",
    `Reference: ${runbook.planReference}`,
    "",
    `## Point of No Return`,
    runbook.pointOfNoReturnDefinition,
    "",
    `## Pre-Cutover Rollback Policy`,
    runbook.preCutoverRollbackPolicy,
    "",
    `## Post-Cutover Forward-Recovery Policy`,
    runbook.postCutoverForwardRecoveryPolicy,
    "",
  ];

  for (const phase of runbook.phases) {
    lines.push(
      `## ${phase.title} (${phase.reversibleToSqlite ? "Reversible to SQLite" : "Forward-Recovery Only"})`,
    );
    phase.steps.forEach((step, idx) => {
      lines.push(`${idx + 1}. ${step}`);
    });
    lines.push("");
  }

  return lines.join("\n");
}
