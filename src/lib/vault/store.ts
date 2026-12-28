import { eq } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import { connectorSecrets } from "@/db/schema";
import {
  computeHintLast4,
  computeSecretFingerprint,
  decryptSecret,
  encryptSecret,
} from "./crypto";
import {
  getDefaultExternalKeyPath,
  resolveVaultMasterKey,
  VaultUnavailableError,
} from "./key-provider";

export const TREG_SECRET_KEY = "treg_api_token";
export const TREG_PROVIDER = "treg";

export interface VaultSecretSummary {
  secretKey: string;
  provider: string;
  configured: boolean;
  hintLast4: string;
  fingerprintPrefix: string;
  lastVerifiedAt: string | null;
  updatedAt: string;
}

export interface VaultStatusResponse {
  vaultReady: boolean;
  keySource: string | null;
  keyError: string | null;
  keyErrorCode: string | null;
  permissionWarning: string | null;
  setupInstructions: string;
  secrets: VaultSecretSummary[];
}

export interface VaultOptions {
  db?: AppDb;
  env?: Record<string, string | undefined>;
  dataDir?: string;
  defaultKeyFile?: string;
}

function buildAad(secretKey: string, provider: string): string {
  return `marketing-benchmark:v0:${secretKey}:${provider}`;
}

/**
 * Returns safe vault status & stored secret metadata.
 * NEVER returns plaintext tokens, ciphertext, IVs, or auth tags.
 */
export async function getVaultStatus(options: VaultOptions = {}): Promise<VaultStatusResponse> {
  const db = options.db || getDb();
  let vaultReady = false;
  let keySource: string | null = null;
  let keyError: string | null = null;
  let keyErrorCode: string | null = null;
  let permissionWarning: string | null = null;

  try {
    const resolved = resolveVaultMasterKey({
      env: options.env,
      dataDir: options.dataDir,
      defaultKeyFile: options.defaultKeyFile,
    });
    vaultReady = true;
    keySource =
      resolved.source === "file"
        ? `external file (${resolved.filePath})`
        : resolved.source;
    permissionWarning = resolved.permissionWarning || null;
  } catch (err) {
    vaultReady = false;
    if (err instanceof VaultUnavailableError) {
      keyError = err.message;
      keyErrorCode = err.code;
    } else {
      keyError = err instanceof Error ? err.message : String(err);
      keyErrorCode = "VAULT_ERROR";
    }
  }

  const rows = await db.select().from(connectorSecrets);
  const secrets: VaultSecretSummary[] = rows.map((row) => ({
    secretKey: row.secretKey,
    provider: row.provider,
    configured: true,
    hintLast4: row.hintLast4,
    fingerprintPrefix: row.fingerprintSha256.slice(0, 12),
    lastVerifiedAt: row.lastVerifiedAt,
    updatedAt: row.updatedAt,
  }));

  const defaultPath = options.defaultKeyFile || getDefaultExternalKeyPath();

  return {
    vaultReady,
    keySource,
    keyError,
    keyErrorCode,
    permissionWarning,
    setupInstructions: `Set BENCHMARK_VAULT_KEY=$(openssl rand -hex 32) in your environment, OR save the 64-char hex key to ${defaultPath} (chmod 600). Never store the vault key inside ./data/.`,
    secrets,
  };
}

/**
 * Encrypts and saves or replaces a connector secret in SQLite.
 * Fails closed if no valid separated master key is configured.
 * Returns safe metadata only (NEVER plaintext).
 */
export async function saveConnectorSecret(
  params: { secretKey: string; provider: string; token: string },
  options: VaultOptions = {}
): Promise<VaultSecretSummary> {
  const db = options.db || getDb();
  const trimmed = params.token.trim();
  if (!trimmed || trimmed.length < 8) {
    throw new Error("Token is too short (must be at least 8 characters).");
  }

  // Fails closed with VaultUnavailableError if master key is missing/invalid/in DATA_DIR
  const { key } = resolveVaultMasterKey({
    env: options.env,
    dataDir: options.dataDir,
    defaultKeyFile: options.defaultKeyFile,
  });

  const aad = buildAad(params.secretKey, params.provider);
  const encrypted = encryptSecret(trimmed, key, aad);
  const fingerprintSha256 = computeSecretFingerprint(trimmed);
  const hintLast4 = computeHintLast4(trimmed);
  const now = new Date().toISOString();

  await db
    .insert(connectorSecrets)
    .values({
      secretKey: params.secretKey,
      provider: params.provider,
      ciphertextB64: encrypted.ciphertextB64,
      ivB64: encrypted.ivB64,
      authTagB64: encrypted.authTagB64,
      fingerprintSha256,
      hintLast4,
      lastVerifiedAt: null,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: connectorSecrets.secretKey,
      set: {
        provider: params.provider,
        ciphertextB64: encrypted.ciphertextB64,
        ivB64: encrypted.ivB64,
        authTagB64: encrypted.authTagB64,
        fingerprintSha256,
        hintLast4,
        lastVerifiedAt: null,
        updatedAt: now,
      },
    });

  return {
    secretKey: params.secretKey,
    provider: params.provider,
    configured: true,
    hintLast4,
    fingerprintPrefix: fingerprintSha256.slice(0, 12),
    lastVerifiedAt: null,
    updatedAt: now,
  };
}

export async function removeConnectorSecret(
  secretKey: string,
  options: VaultOptions = {}
): Promise<{ removed: boolean }> {
  const db = options.db || getDb();
  const existing = await db
    .select({ secretKey: connectorSecrets.secretKey })
    .from(connectorSecrets)
    .where(eq(connectorSecrets.secretKey, secretKey))
    .limit(1);

  if (existing.length === 0) {
    return { removed: false };
  }

  await db.delete(connectorSecrets).where(eq(connectorSecrets.secretKey, secretKey));
  return { removed: true };
}

/**
 * Server-only helper to decrypt a stored connector token for outbound provider calls.
 * Fails closed if the master key is missing or decryption fails.
 * NEVER return the output of this function to any HTTP response or log.
 */
export async function readDecryptedConnectorSecret(
  secretKey: string,
  options: VaultOptions = {}
): Promise<{
  plaintext: string;
  provider: string;
  fingerprintSha256: string;
  hintLast4: string;
} | null> {
  const db = options.db || getDb();
  const { key } = resolveVaultMasterKey({
    env: options.env,
    dataDir: options.dataDir,
    defaultKeyFile: options.defaultKeyFile,
  });

  const rows = await db
    .select()
    .from(connectorSecrets)
    .where(eq(connectorSecrets.secretKey, secretKey))
    .limit(1);
  const row = rows[0];
  if (!row) return null;

  const aad = buildAad(row.secretKey, row.provider);
  const plaintext = decryptSecret(
    {
      ciphertextB64: row.ciphertextB64,
      ivB64: row.ivB64,
      authTagB64: row.authTagB64,
    },
    key,
    aad
  );

  return {
    plaintext,
    provider: row.provider,
    fingerprintSha256: row.fingerprintSha256,
    hintLast4: row.hintLast4,
  };
}

export async function markSecretVerified(
  secretKey: string,
  options: VaultOptions = {}
): Promise<void> {
  const db = options.db || getDb();
  await db
    .update(connectorSecrets)
    .set({ lastVerifiedAt: new Date().toISOString() })
    .where(eq(connectorSecrets.secretKey, secretKey));
}
