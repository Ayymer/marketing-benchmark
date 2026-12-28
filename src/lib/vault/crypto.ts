import crypto from "node:crypto";

export interface EncryptedBlob {
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
}

export function encryptSecret(
  plaintext: string,
  masterKey: Buffer,
  aadContext: string
): EncryptedBlob {
  if (masterKey.length !== 32) {
    throw new Error("AES-256-GCM requires a 32-byte master key.");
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
  aadContext: string
): string {
  if (masterKey.length !== 32) {
    throw new Error("AES-256-GCM requires a 32-byte master key.");
  }
  const iv = Buffer.from(blob.ivB64, "base64");
  const authTag = Buffer.from(blob.authTagB64, "base64");
  const ciphertext = Buffer.from(blob.ciphertextB64, "base64");

  const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, iv);
  decipher.setAAD(Buffer.from(aadContext, "utf8"));
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

export function computeSecretFingerprint(plaintext: string): string {
  return crypto.createHash("sha256").update(plaintext, "utf8").digest("hex");
}

export function computeHintLast4(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (trimmed.length < 6) return "****";
  return trimmed.slice(-4);
}

const SAFE_TREG_IDENTIFIERS = new Set([
  "treg_meta_ads",
  "treg_api_token",
  "treg_page_search",
]);

/**
 * Scrubs explicit secret material (raw, URL-encoded, Base64-encoded) AND common
 * header/token patterns from any text string. Always run BEFORE truncation.
 */
export function redactSecretValue(
  text: string,
  secret?: string | null | Array<string | null | undefined>
): string {
  if (!text) return text;
  let out = String(text);

  const secrets = Array.isArray(secret) ? secret : [secret];
  for (const s of secrets) {
    if (!s || s.length < 4) continue;
    const variants = new Set<string>([
      s,
      encodeURIComponent(s),
      Buffer.from(s, "utf8").toString("base64"),
    ]);
    for (const v of variants) {
      if (v.length >= 4 && out.includes(v)) {
        out = out.split(v).join("[REDACTED]");
      }
    }
  }

  // Generic defense-in-depth scrubbing of token headers / realistic Treg token shapes
  // while preserving legitimate snake_case provider/key identifiers like "treg_meta_ads".
  out = out.replace(/(x-treg-token\s*[:=]\s*)([^\s"',;}\]]+)/gi, "$1[REDACTED]");
  out = out.replace(/(authorization\s*[:=]\s*bearer\s+)([^\s"',;}\]]+)/gi, "$1[REDACTED]");
  out = out.replace(/\btreg_[A-Za-z0-9_\-.]{10,}\b/g, (match) => {
    if (SAFE_TREG_IDENTIFIERS.has(match)) return match;
    const suffix = match.slice("treg_".length);
    const hasTokenPrefix = /^(?:live|test|sk|tok|key|secret)_/i.test(suffix);
    const hasEntropyMix =
      /[0-9]/.test(suffix) || (/[A-Z]/.test(suffix) && /[a-z]/.test(suffix));
    const isLongToken = suffix.length >= 20;
    if (hasTokenPrefix || hasEntropyMix || isLongToken) {
      return "[REDACTED]";
    }
    return match;
  });

  return out;
}

/**
 * Redacts all secret material FIRST on the full input, and ONLY THEN truncates,
 * guaranteeing that no partial prefix/suffix of a secret crossing a truncation boundary can leak.
 */
export function redactAndTruncate(
  text: string,
  maxLen: number,
  secret?: string | null | Array<string | null | undefined>
): string {
  const redacted = redactSecretValue(text, secret);
  if (redacted.length <= maxLen) return redacted;
  return redacted.slice(0, maxLen);
}

/**
 * Recursively redacts secret material across all string values in an object/array tree.
 */
export function redactDeep<T>(
  value: T,
  secret?: string | null | Array<string | null | undefined>
): T {
  if (typeof value === "string") {
    return redactSecretValue(value, secret) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, secret)) as unknown as T;
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v, secret);
    }
    return out as T;
  }
  return value;
}
