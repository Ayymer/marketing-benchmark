import crypto from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { workspaces } from "../db/schema/tenancy.js";
import { connectorSecrets } from "../db/schema/vault-paid.js";
import {
  assertWorkspaceId,
  formatIso,
  formatNullableIso,
} from "../services/workspace-scope.js";
import {
  buildVaultAad,
  buildWorkspaceV1Aad,
  computeHintLast4,
  computeSecretFingerprint,
  decryptSecret,
  encryptSecret,
  VAULT_KEY_VERSION_LEGACY,
  VAULT_KEY_VERSION_V1,
  VaultError,
  type VaultKeyVersion,
} from "./crypto.js";
import {
  resolveVaultMasterKey,
  type VaultKeyProviderOptions,
  VaultUnavailableError,
} from "./key-provider.js";

export const TREG_SECRET_KEY = "treg_api_token";
export const TREG_PROVIDER = "treg";

export interface VaultSecretSummary {
  id: string;
  workspaceId: string;
  secretKey: string;
  provider: string;
  keyVersion: VaultKeyVersion;
  configured: boolean;
  hintLast4: string;
  fingerprintPrefix: string;
  lastVerifiedAt: string | null;
  updatedAt: string;
}

export interface VaultStatusResponse {
  workspaceId: string;
  vaultReady: boolean;
  keySource: string | null;
  keyError: string | null;
  keyErrorCode: string | null;
  setupInstructions: string;
  secrets: VaultSecretSummary[];
}

export interface DecryptedConnectorSecret {
  id: string;
  workspaceId: string;
  secretKey: string;
  provider: string;
  keyVersion: VaultKeyVersion;
  plaintext: string;
  fingerprintSha256: string;
  hintLast4: string;
  lastVerifiedAt: string | null;
  updatedAt: string;
}

export interface RotateSecretResult {
  rotated: boolean;
  previousKeyVersion: VaultKeyVersion;
  summary: VaultSecretSummary;
}

export interface RotateWorkspaceSecretsResult {
  rotatedCount: number;
  skippedCount: number;
  summaries: VaultSecretSummary[];
}

function toKeyVersion(raw: number): VaultKeyVersion {
  if (raw === VAULT_KEY_VERSION_V1) return VAULT_KEY_VERSION_V1;
  if (raw === VAULT_KEY_VERSION_LEGACY) return VAULT_KEY_VERSION_LEGACY;
  throw new VaultError(
    "UNSUPPORTED_KEY_VERSION",
    `Unsupported vault key version (${String(raw)}).`,
    500,
  );
}

function toSecretSummary(
  row: typeof connectorSecrets.$inferSelect,
): VaultSecretSummary {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    secretKey: row.secretKey,
    provider: row.provider,
    keyVersion: toKeyVersion(row.keyVersion),
    configured: true,
    hintLast4: row.hintLast4,
    fingerprintPrefix: row.fingerprintSha256.slice(0, 12),
    lastVerifiedAt: formatNullableIso(row.lastVerifiedAt),
    updatedAt: formatIso(row.updatedAt),
  };
}

function validateIdentifier(value: string, label: string): string {
  const trimmed = String(value ?? "").trim();
  if (!trimmed || trimmed.length > 120) {
    throw new VaultError(
      "INVALID_SECRET",
      `${label} must be a non-empty string (max 120 chars).`,
      400,
    );
  }
  return trimmed;
}

/**
 * Acquires a `FOR UPDATE` row lock on the parent `workspaces` row so concurrent
 * connector secret upserts/deletes and KEK/version rotations serialize cleanly
 * with zero mixed-KEK rows.
 */
async function lockWorkspaceForVaultMutation(
  tx: AppDbOrTx,
  workspaceId: string,
): Promise<void> {
  const [ws] = await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("update")
    .limit(1);

  if (!ws) {
    throw new VaultError(
      "SECRET_NOT_FOUND",
      `Workspace "${workspaceId}" does not exist.`,
      404,
    );
  }
}

/**
 * Returns safe workspace-scoped vault status and secret metadata.
 * NEVER returns plaintext tokens, ciphertext, IVs, auth tags, wrapped DEKs, or KEKs.
 */
export async function getVaultStatus(
  db: AppDbOrTx,
  workspaceId: string,
  options: VaultKeyProviderOptions = {},
): Promise<VaultStatusResponse> {
  const wsId = assertWorkspaceId(workspaceId);
  let vaultReady = false;
  let keySource: string | null = null;
  let keyError: string | null = null;
  let keyErrorCode: string | null = null;

  try {
    const resolved = resolveVaultMasterKey(options);
    vaultReady = true;
    keySource = resolved.source;
  } catch (err) {
    vaultReady = false;
    if (err instanceof VaultUnavailableError) {
      keyError = err.message;
      keyErrorCode = err.code;
    } else {
      keyError = "Vault master key unavailable.";
      keyErrorCode = "VAULT_KEY_INVALID";
    }
  }

  const rows = await db
    .select()
    .from(connectorSecrets)
    .where(eq(connectorSecrets.workspaceId, wsId))
    .orderBy(asc(connectorSecrets.secretKey));

  return {
    workspaceId: wsId,
    vaultReady,
    keySource,
    keyError,
    keyErrorCode,
    setupInstructions:
      "Set PERCA_VAULT_KEY=$(openssl rand -hex 32) in your server environment. Never store the vault key inside DATA_DIR or Postgres.",
    secrets: rows.map(toSecretSummary),
  };
}

/**
 * Encrypts and upserts a connector secret in Postgres scoped to `workspaceId`
 * using `key_version = 1` (workspace-bound canonical tuple AES-256-GCM AAD).
 * Serializes against concurrent rotations via `workspaces FOR UPDATE`.
 * Fails closed when the master KEK is missing or invalid.
 * Returns safe metadata only (NEVER plaintext).
 */
export async function saveConnectorSecret(
  db: AppDbOrTx,
  workspaceId: string,
  params: { secretKey: string; provider: string; token: string },
  options: VaultKeyProviderOptions = {},
): Promise<VaultSecretSummary> {
  const wsId = assertWorkspaceId(workspaceId);
  const secretKey = validateIdentifier(params.secretKey, "secretKey");
  const provider = validateIdentifier(params.provider, "provider");
  const trimmedToken = String(params.token ?? "").trim();
  if (trimmedToken.length < 8) {
    throw new VaultError(
      "INVALID_SECRET",
      "Connector secret token must be at least 8 characters.",
      400,
    );
  }

  const fingerprintSha256 = computeSecretFingerprint(trimmedToken);
  const hintLast4 = computeHintLast4(trimmedToken);
  const id = crypto.randomUUID();

  return db.transaction(async (tx) => {
    // P1.1: Lock parent workspace BEFORE resolving KEK & encrypting so a writer
    // waiting behind a KEK rotation always encrypts with the post-rotation KEK!
    await lockWorkspaceForVaultMutation(tx, wsId);

    const { key } = resolveVaultMasterKey(options);
    const aad = buildWorkspaceV1Aad(wsId, secretKey, provider);
    const encrypted = encryptSecret(trimmedToken, key, aad);
    const now = new Date();

    const [saved] = await tx
      .insert(connectorSecrets)
      .values({
        id,
        workspaceId: wsId,
        secretKey,
        provider,
        keyVersion: VAULT_KEY_VERSION_V1,
        wrappedDekB64: null,
        ciphertextB64: encrypted.ciphertextB64,
        ivB64: encrypted.ivB64,
        authTagB64: encrypted.authTagB64,
        fingerprintSha256,
        hintLast4,
        lastVerifiedAt: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [connectorSecrets.workspaceId, connectorSecrets.secretKey],
        set: {
          provider,
          keyVersion: VAULT_KEY_VERSION_V1,
          wrappedDekB64: null,
          ciphertextB64: encrypted.ciphertextB64,
          ivB64: encrypted.ivB64,
          authTagB64: encrypted.authTagB64,
          fingerprintSha256,
          hintLast4,
          lastVerifiedAt: null,
          updatedAt: now,
        },
      })
      .returning();

    if (!saved) {
      throw new VaultError(
        "DECRYPTION_FAILED",
        "Failed to persist connector secret.",
        500,
      );
    }

    return toSecretSummary(saved);
  });
}

export const upsertConnectorSecret = saveConnectorSecret;

/**
 * Server-only helper to decrypt a workspace-scoped connector secret.
 * Supports both `key_version = 1` (workspace-scoped canonical tuple AAD) and
 * backwards-compatible `key_version = 0` (legacy SQLite AAD) rows.
 * Fails closed when the KEK is missing/invalid or AAD authentication fails.
 * NEVER expose the returned plaintext in HTTP responses, errors, or logs.
 */
export async function readDecryptedConnectorSecret(
  db: AppDbOrTx,
  workspaceId: string,
  secretKey: string,
  options: VaultKeyProviderOptions = {},
): Promise<DecryptedConnectorSecret | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const cleanKey = validateIdentifier(secretKey, "secretKey");

  const { key } = resolveVaultMasterKey(options);

  const rows = await db
    .select()
    .from(connectorSecrets)
    .where(
      and(
        eq(connectorSecrets.workspaceId, wsId),
        eq(connectorSecrets.secretKey, cleanKey),
      ),
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  const keyVersion = toKeyVersion(row.keyVersion);
  const aad = buildVaultAad({
    keyVersion,
    workspaceId: row.workspaceId,
    secretKey: row.secretKey,
    provider: row.provider,
  });

  const plaintext = decryptSecret(
    {
      ciphertextB64: row.ciphertextB64,
      ivB64: row.ivB64,
      authTagB64: row.authTagB64,
    },
    key,
    aad,
  );

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    secretKey: row.secretKey,
    provider: row.provider,
    keyVersion,
    plaintext,
    fingerprintSha256: row.fingerprintSha256,
    hintLast4: row.hintLast4,
    lastVerifiedAt: formatNullableIso(row.lastVerifiedAt),
    updatedAt: formatIso(row.updatedAt),
  };
}

/**
 * Explicitly re-encrypts a connector secret (migrated `key_version = 0` row or
 * v1 row during KEK rotation) to `key_version = 1` with workspace-scoped canonical
 * tuple AAD and a fresh random 12-byte IV, serialized under `workspaces FOR UPDATE`.
 */
export async function rotateConnectorSecretToV1(
  db: AppDb,
  workspaceId: string,
  secretKey: string,
  options: VaultKeyProviderOptions & {
    /** Optional target KEK options when rotating to a new master key. */
    targetKeyOptions?: VaultKeyProviderOptions;
    /** Force re-encryption even if the row is already at `key_version = 1`. */
    force?: boolean;
  } = {},
): Promise<RotateSecretResult> {
  const wsId = assertWorkspaceId(workspaceId);
  const cleanKey = validateIdentifier(secretKey, "secretKey");

  const sourceResolved = resolveVaultMasterKey(options);
  const targetResolved = options.targetKeyOptions
    ? resolveVaultMasterKey(options.targetKeyOptions)
    : sourceResolved;

  return db.transaction(async (tx) => {
    await lockWorkspaceForVaultMutation(tx, wsId);

    const rows = await tx
      .select()
      .from(connectorSecrets)
      .where(
        and(
          eq(connectorSecrets.workspaceId, wsId),
          eq(connectorSecrets.secretKey, cleanKey),
        ),
      )
      .for("update")
      .limit(1);

    const row = rows[0];
    if (!row) {
      throw new VaultError(
        "SECRET_NOT_FOUND",
        `Connector secret "${cleanKey}" was not found in workspace.`,
        404,
      );
    }

    const previousKeyVersion = toKeyVersion(row.keyVersion);
    const keyChanged = !sourceResolved.key.equals(targetResolved.key);
    if (
      previousKeyVersion === VAULT_KEY_VERSION_V1 &&
      !options.force &&
      !keyChanged
    ) {
      return {
        rotated: false,
        previousKeyVersion,
        summary: toSecretSummary(row),
      };
    }

    const sourceAad = buildVaultAad({
      keyVersion: previousKeyVersion,
      workspaceId: row.workspaceId,
      secretKey: row.secretKey,
      provider: row.provider,
    });
    const plaintext = decryptSecret(
      {
        ciphertextB64: row.ciphertextB64,
        ivB64: row.ivB64,
        authTagB64: row.authTagB64,
      },
      sourceResolved.key,
      sourceAad,
    );

    const targetAad = buildWorkspaceV1Aad(
      row.workspaceId,
      row.secretKey,
      row.provider,
    );
    const reencrypted = encryptSecret(plaintext, targetResolved.key, targetAad);
    const now = new Date();

    const [updated] = await tx
      .update(connectorSecrets)
      .set({
        keyVersion: VAULT_KEY_VERSION_V1,
        wrappedDekB64: null,
        ciphertextB64: reencrypted.ciphertextB64,
        ivB64: reencrypted.ivB64,
        authTagB64: reencrypted.authTagB64,
        updatedAt: now,
      })
      .where(
        and(
          eq(connectorSecrets.id, row.id),
          eq(connectorSecrets.workspaceId, wsId),
        ),
      )
      .returning();

    if (!updated) {
      throw new VaultError(
        "SECRET_NOT_FOUND",
        `Connector secret "${cleanKey}" was not found during rotation.`,
        404,
      );
    }

    return {
      rotated: true,
      previousKeyVersion,
      summary: toSecretSummary(updated),
    };
  });
}

/**
 * Atomically rotates all `key_version = 0` (or all rows during KEK rotation /
 * `force: true`) connector secrets in a workspace to `key_version = 1`.
 * Locks parent `workspaces` row `FOR UPDATE` so concurrent saves cannot interleave
 * and create mixed-KEK rows.
 */
export async function rotateWorkspaceSecretsToV1(
  db: AppDb,
  workspaceId: string,
  options: VaultKeyProviderOptions & {
    targetKeyOptions?: VaultKeyProviderOptions;
    force?: boolean;
    /** Optional test hook invoked after locking `workspaces FOR UPDATE`. */
    afterLockHook?: () => Promise<void> | void;
  } = {},
): Promise<RotateWorkspaceSecretsResult> {
  const wsId = assertWorkspaceId(workspaceId);
  const sourceResolved = resolveVaultMasterKey(options);
  const targetResolved = options.targetKeyOptions
    ? resolveVaultMasterKey(options.targetKeyOptions)
    : sourceResolved;
  const keyChanged = !sourceResolved.key.equals(targetResolved.key);

  return db.transaction(async (tx) => {
    await lockWorkspaceForVaultMutation(tx, wsId);
    await options.afterLockHook?.();

    const rows = await tx
      .select()
      .from(connectorSecrets)
      .where(eq(connectorSecrets.workspaceId, wsId))
      .orderBy(asc(connectorSecrets.secretKey))
      .for("update");

    let rotatedCount = 0;
    let skippedCount = 0;
    const summaries: VaultSecretSummary[] = [];

    for (const row of rows) {
      const prevVersion = toKeyVersion(row.keyVersion);
      if (
        prevVersion === VAULT_KEY_VERSION_V1 &&
        !options.force &&
        !keyChanged
      ) {
        skippedCount++;
        summaries.push(toSecretSummary(row));
        continue;
      }

      const sourceAad = buildVaultAad({
        keyVersion: prevVersion,
        workspaceId: row.workspaceId,
        secretKey: row.secretKey,
        provider: row.provider,
      });
      const plaintext = decryptSecret(
        {
          ciphertextB64: row.ciphertextB64,
          ivB64: row.ivB64,
          authTagB64: row.authTagB64,
        },
        sourceResolved.key,
        sourceAad,
      );

      const targetAad = buildWorkspaceV1Aad(
        row.workspaceId,
        row.secretKey,
        row.provider,
      );
      const reencrypted = encryptSecret(
        plaintext,
        targetResolved.key,
        targetAad,
      );
      const now = new Date();

      const [updated] = await tx
        .update(connectorSecrets)
        .set({
          keyVersion: VAULT_KEY_VERSION_V1,
          wrappedDekB64: null,
          ciphertextB64: reencrypted.ciphertextB64,
          ivB64: reencrypted.ivB64,
          authTagB64: reencrypted.authTagB64,
          updatedAt: now,
        })
        .where(
          and(
            eq(connectorSecrets.id, row.id),
            eq(connectorSecrets.workspaceId, wsId),
          ),
        )
        .returning();

      if (updated) {
        rotatedCount++;
        summaries.push(toSecretSummary(updated));
      }
    }

    return {
      rotatedCount,
      skippedCount,
      summaries,
    };
  });
}

export const rotateWorkspaceKek = rotateWorkspaceSecretsToV1;

export async function removeConnectorSecret(
  db: AppDbOrTx,
  workspaceId: string,
  secretKey: string,
): Promise<{ removed: boolean }> {
  const wsId = assertWorkspaceId(workspaceId);
  const cleanKey = validateIdentifier(secretKey, "secretKey");

  return db.transaction(async (tx) => {
    await lockWorkspaceForVaultMutation(tx, wsId);

    const deleted = await tx
      .delete(connectorSecrets)
      .where(
        and(
          eq(connectorSecrets.workspaceId, wsId),
          eq(connectorSecrets.secretKey, cleanKey),
        ),
      )
      .returning({ id: connectorSecrets.id });

    return { removed: deleted.length > 0 };
  });
}

export const deleteConnectorSecret = removeConnectorSecret;

export async function markSecretVerified(
  db: AppDbOrTx,
  workspaceId: string,
  secretKey: string,
): Promise<{ updated: boolean }> {
  const wsId = assertWorkspaceId(workspaceId);
  const cleanKey = validateIdentifier(secretKey, "secretKey");

  const updated = await db
    .update(connectorSecrets)
    .set({ lastVerifiedAt: new Date() })
    .where(
      and(
        eq(connectorSecrets.workspaceId, wsId),
        eq(connectorSecrets.secretKey, cleanKey),
      ),
    )
    .returning({ id: connectorSecrets.id });

  return { updated: updated.length > 0 };
}
