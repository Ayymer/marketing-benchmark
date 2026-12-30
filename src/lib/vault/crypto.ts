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
  "treg_meta_ads_free",
  "treg_google_ads",
  "treg_tiktok_ads",
  "treg_linkedin_ads",
  "treg_api_token",
  "treg_page_search",
]);

export const SENSITIVE_QUERY_PARAM_RE =
  /^(?:access[_-]?token|api[_-]?key|apikey|token|secret|client[_-]?secret|refresh[_-]?token|password|passwd|auth[_-]?token|id[_-]?token|session[_-]?token|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|x-goog-security-token|awsaccesskeyid|googleaccessid|signature|sig|private[_-]?key|sas[_-]?token|saskey)$/i;

const FBCDN_PRECEDING_URL_RE =
  /https:\/\/[a-z0-9.-]+\.fbcdn\.net\/[^\s"'<>]*$/i;

/**
 * Scrubs ONLY explicit secret material (raw, URL-encoded, Base64-encoded).
 * Safe to run as a final pass on assembled Markdown tables without risking
 * generic header regexes consuming table `|` delimiters.
 */
export function redactExplicitSecretsOnly(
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
  return out;
}

function decodeQueryParamKey(rawKey: string): string {
  try {
    const decoded = Array.from(new URLSearchParams(`${rawKey}=1`).keys())[0];
    if (decoded !== undefined) return decoded;
  } catch {
    // fall through
  }
  try {
    return decodeURIComponent(rawKey);
  } catch {
    return rawKey;
  }
}

/**
 * Scrubs explicit secret material (raw, URL-encoded, Base64-encoded) AND common
 * header/token patterns from any text string. Always run BEFORE truncation.
 * Strictly idempotent across repeated invocations.
 */
export function redactSecretValue(
  text: string,
  secret?: string | null | Array<string | null | undefined>
): string {
  if (!text) return text;
  let out = redactExplicitSecretsOnly(String(text), secret);

  // Generic defense-in-depth scrubbing of token headers / realistic Treg token shapes
  // while preserving legitimate snake_case provider/key identifiers like "treg_meta_ads".
  // 1a. Double-quoted JSON / header / key=value secret fields (e.g. "X-Treg-Token":"...", X-Treg-Token="...", Cookie="...")
  out = out.replace(
    /("?(?:x-treg-token|x-api-key|(?:proxy-)?authorization|(?:set-)?cookie|benchmark_vault_key|vault_master_key|treg_api_token|openai_api_key|anthropic_api_key|gemini_api_key|client_secret|access_token|refresh_token|api_key)"?\s*[:=]\s*")([^"]*)(")/gi,
    "$1[REDACTED]$3"
  );
  // 1b. Single-quoted header / key=value secret fields (e.g. X-Treg-Token: 'SYNTH', X-Treg-Token='SYNTH', Cookie: 'sid=1')
  out = out.replace(
    /('?(?:x-treg-token|x-api-key|(?:proxy-)?authorization|(?:set-)?cookie|benchmark_vault_key|vault_master_key|treg_api_token|openai_api_key|anthropic_api_key|gemini_api_key|client_secret|access_token|refresh_token|api_key)'?\s*[:=]\s*')([^']*)(')/gi,
    "$1[REDACTED]$3"
  );
  // 2. Unquoted header / env-var style tokens (idempotent against [REDACTED])
  out = out.replace(
    /(x-treg-token\s*[:=]\s*)(?:\[REDACTED\]|[^\s"',;}\]]+)/gi,
    "$1[REDACTED]"
  );
  out = out.replace(
    /(x-api-key\s*[:=]\s*)(?:\[REDACTED\]|[^\s"',;}\]]+)/gi,
    "$1[REDACTED]"
  );
  out = out.replace(
    /((?:proxy-)?authorization\s*[:=]\s*(?:bearer|basic)\s+)(?:"[^"]*"|'[^']*'|\[REDACTED\]|[^\s"',;}\]]+)/gi,
    "$1[REDACTED]"
  );
  // Full Cookie / Set-Cookie header values (including quoted values like Cookie: sid="SYNTH"; other=1)
  out = out.replace(
    /(\b(?:set-)?cookie\s*:\s*)(?!["'])(?:[^\r\n"}\\]|\\.|(?<==)"(?:[^"\\\r\n]|\\.)*")+/gi,
    "$1[REDACTED]"
  );
  out = out.replace(
    /(\b(?:BENCHMARK_VAULT_KEY|VAULT_MASTER_KEY|TREG_API_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|CLIENT_SECRET|ACCESS_TOKEN|REFRESH_TOKEN|API_KEY)\s*[:=]\s*)(?:\[REDACTED\]|[^\s"',;}\]]+)/gi,
    "$1[REDACTED]"
  );
  // 3. Standalone Basic <base64> credentials (including short creds like Basic YTpi -> "a:b")
  out = out.replace(
    /\b(Basic\s+)(\[REDACTED\]|[A-Za-z0-9+/]{4,}={0,2})(?=[\s"',;}\]|)]|$)/g,
    (match, prefix, b64) => {
      if (b64 === "[REDACTED]") return match;
      try {
        const decoded = Buffer.from(b64, "base64").toString("utf8");
        const reEncoded = Buffer.from(decoded, "utf8").toString("base64");
        if (
          decoded.includes(":") &&
          !/[\u0000-\u0008\u000e-\u001f\ufffd]/.test(decoded) &&
          (reEncoded === b64 ||
            reEncoded.replace(/=+$/, "") === b64.replace(/=+$/, ""))
        ) {
          return `${prefix}[REDACTED]`;
        }
      } catch {
        // ignore invalid base64
      }
      return match;
    }
  );
  // 4. Embedded URL userinfo (https://user:pass@host or https://token@host)
  out = out.replace(/(https?:\/\/)([^/\s@"'<>]+@)/gi, "$1[REDACTED]@");
  // 5. Sensitive URL query parameters (inspecting URLSearchParams-decoded keys so %61ccess_token=... is caught; idempotent)
  out = out.replace(
    /([?&])([^=&#\s"'<>}\]]+)=((?:\[REDACTED\]|[^&#\s"'<>}\]]+))/gi,
    (match, sep: string, rawKey: string, rawVal: string, offset: number, fullStr: string) => {
      const decodedKey = decodeQueryParamKey(rawKey).trim();
      if (SENSITIVE_QUERY_PARAM_RE.test(decodedKey)) {
        // Preserve public Facebook CDN image thumbnail URLs (`scontent*.fbcdn.net/...?sig=...`)
        // during raw ad payload ingestion while redacting `sig` on all other URLs & error strings.
        if (decodedKey.toLowerCase() === "sig") {
          const preceding = fullStr.slice(Math.max(0, offset - 256), offset);
          const trailing = fullStr.slice(offset, Math.min(fullStr.length, offset + 256));
          if (
            FBCDN_PRECEDING_URL_RE.test(preceding) &&
            !/[?&](?:sv|se|sp|sr|saskey|x-amz-signature)=/i.test(`${preceding}${trailing}`)
          ) {
            return `${sep}${rawKey}=${rawVal}`;
          }
        }
        return `${sep}${rawKey}=[REDACTED]`;
      }
      return `${sep}${rawKey}=${rawVal}`;
    }
  );
  // 6. Realistic Treg token shapes (preserving safe identifiers like treg_meta_ads)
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
