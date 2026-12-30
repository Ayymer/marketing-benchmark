import crypto from "node:crypto";
import type { VaultKeyVersion } from "../shared/workspace-dto.js";

export const VAULT_KEY_VERSION_LEGACY = 0 as const;
export const VAULT_KEY_VERSION_V1 = 1 as const;
export type { VaultKeyVersion };

export interface EncryptedBlob {
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
}

export type VaultErrorCode =
  | "INVALID_SECRET"
  | "DECRYPTION_FAILED"
  | "UNSUPPORTED_KEY_VERSION"
  | "SECRET_NOT_FOUND";

export class VaultError extends Error {
  public readonly code: VaultErrorCode;
  public readonly httpStatus: number;

  constructor(code: VaultErrorCode, message: string, httpStatus = 400) {
    super(message);
    this.name = "VaultError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/**
 * Legacy SQLite v0 AAD format (preserved strictly for read-only migration
 * compatibility and explicit rotation to `key_version = 1`).
 */
export function buildLegacyV0Aad(secretKey: string, provider: string): string {
  return `marketing-benchmark:v0:${secretKey}:${provider}`;
}

/**
 * v2 workspace-scoped AAD encoded as an unambiguous canonical JSON tuple
 * binding version, `workspaceId`, `secretKey` (connectorId), and `provider`.
 * Delimiter-collision-proof (e.g. `("a:b","c","d")` vs `("a","b:c","d")`
 * produce distinct byte sequences); copying ciphertext across workspaces or
 * connector keys fails AES-256-GCM authentication immediately.
 */
export function buildWorkspaceV1Aad(
  workspaceId: string,
  secretKey: string,
  provider: string,
): string {
  return JSON.stringify(["perca:v1", workspaceId, secretKey, provider]);
}

export function buildVaultAad(params: {
  keyVersion: number;
  workspaceId: string;
  secretKey: string;
  provider: string;
}): string {
  if (params.keyVersion === VAULT_KEY_VERSION_V1) {
    return buildWorkspaceV1Aad(
      params.workspaceId,
      params.secretKey,
      params.provider,
    );
  }
  if (params.keyVersion === VAULT_KEY_VERSION_LEGACY) {
    return buildLegacyV0Aad(params.secretKey, params.provider);
  }
  throw new VaultError(
    "UNSUPPORTED_KEY_VERSION",
    `Unsupported vault key version (${String(params.keyVersion)}).`,
    500,
  );
}

export function encryptSecret(
  plaintext: string,
  masterKey: Buffer,
  aadContext: string,
): EncryptedBlob {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
    throw new VaultError(
      "DECRYPTION_FAILED",
      "AES-256-GCM requires a 32-byte master key.",
      500,
    );
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
  cipher.setAAD(Buffer.from(aadContext, "utf8"));
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertextB64: encrypted.toString("base64"),
    ivB64: iv.toString("base64"),
    authTagB64: authTag.toString("base64"),
  };
}

export function decryptSecret(
  blob: EncryptedBlob,
  masterKey: Buffer,
  aadContext: string,
): string {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) {
    throw new VaultError(
      "DECRYPTION_FAILED",
      "AES-256-GCM requires a 32-byte master key.",
      500,
    );
  }
  try {
    const iv = Buffer.from(blob.ivB64, "base64");
    const authTag = Buffer.from(blob.authTagB64, "base64");
    const ciphertext = Buffer.from(blob.ciphertextB64, "base64");
    if (iv.length !== 12 || authTag.length !== 16) {
      throw new Error("Invalid IV or authTag length");
    }

    const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, iv);
    decipher.setAAD(Buffer.from(aadContext, "utf8"));
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } catch {
    // Never propagate raw crypto details or secret material in errors
    throw new VaultError(
      "DECRYPTION_FAILED",
      "Failed to decrypt connector secret: authentication tag or workspace AAD verification failed.",
      500,
    );
  }
}

export function computeSecretFingerprint(plaintext: string): string {
  return crypto.createHash("sha256").update(plaintext, "utf8").digest("hex");
}

export function computeHintLast4(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length < 6) return "****";
  return trimmed.slice(-4);
}
