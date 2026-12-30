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

const AGENT_EXTRA_SENSITIVE_QUERY_PARAM_RE =
  /^(?:sig|key|auth|jwt|credential|saskey|se|sp|sv)$/i;

// Rev 2.1 §5.3 + M2b P1.9: redacts camelCase + snake_case vault, storage, hash, signed URL, and secret keys
const SENSITIVE_OBJECT_KEY_RE =
  /^(?:plaintext|masterkey|master_key|ciphertext|ciphertextb64|ciphertext_b64|ivb64|iv_b64|authtagb64|auth_tag_b64|fingerprintsha256|fingerprint_sha256|storedrelpath|stored_rel_path|localrelpath|local_rel_path|storagekey|storage_key|storagebucket|storage_bucket|dekkeyid|dek_key_id|wrappeddekb64|wrapped_dek_b64|signedurl|signed_url|presignedurl|presigned_url|keyhash|key_hash|keyhashsha256|key_hash_sha256|tokenhash|token_hash|tokenhashsha256|token_hash_sha256|vault_?master_?key|perca_?vault_?key|benchmark_?vault_?key|better_?auth_?secret|s3_?secret_?access_?key|aws_?secret_?access_?key|database_?url|treg_?api_?token|api_?key|apikey|access_?token|refresh_?token|client_?secret|private_?key|authorization|x-treg-token|x-api-key|cookie|set-cookie)$/i;

const FBCDN_PRECEDING_URL_RE =
  /https:\/\/[a-z0-9.-]+\.fbcdn\.net\/[^\s"'<>]*$/i;

const HTTP_URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>}\]]+/gi;

function isAgentSensitiveQueryKey(decodedKey: string): boolean {
  return (
    SENSITIVE_QUERY_PARAM_RE.test(decodedKey) ||
    AGENT_EXTRA_SENSITIVE_QUERY_PARAM_RE.test(decodedKey)
  );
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
 * Scrubs ONLY explicit secret material (raw, URL-encoded, Base64-encoded).
 * Safe to run as a final pass on assembled Markdown tables without risking
 * generic header regexes consuming table `|` delimiters.
 */
export function redactExplicitSecretsOnly(
  text: string,
  secret?: string | null | Array<string | null | undefined>,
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

/**
 * Scrubs explicit secret material AND common header/token/credential patterns
 * from any text string. Always run BEFORE truncation. Strictly idempotent.
 */
export function redactSecretValue(
  text: string,
  secret?: string | null | Array<string | null | undefined>,
): string {
  if (!text) return text;
  let out = redactExplicitSecretsOnly(String(text), secret);

  // 1a. Double-quoted JSON / header / key=value secret fields
  out = out.replace(
    /("?(?:x-treg-token|x-api-key|(?:proxy-)?authorization|(?:set-)?cookie|perca_vault_key|benchmark_vault_key|vault_master_key|better_auth_secret|s3_secret_access_key|aws_secret_access_key|database_url|treg_api_token|openai_api_key|anthropic_api_key|gemini_api_key|client_secret|access_token|refresh_token|api_key)"?\s*[:=]\s*")([^"]*)(")/gi,
    "$1[REDACTED]$3",
  );
  // 1b. Single-quoted header / key=value secret fields
  out = out.replace(
    /('?(?:x-treg-token|x-api-key|(?:proxy-)?authorization|(?:set-)?cookie|perca_vault_key|benchmark_vault_key|vault_master_key|better_auth_secret|s3_secret_access_key|aws_secret_access_key|database_url|treg_api_token|openai_api_key|anthropic_api_key|gemini_api_key|client_secret|access_token|refresh_token|api_key)'?\s*[:=]\s*')([^']*)(')/gi,
    "$1[REDACTED]$3",
  );
  // 2. Unquoted header / env-var style tokens (idempotent against [REDACTED])
  out = out.replace(
    /(x-treg-token\s*[:=]\s*)(?:\[REDACTED\]|[^\s"',;}\]]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /(x-api-key\s*[:=]\s*)(?:\[REDACTED\]|[^\s"',;}\]]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /((?:proxy-)?authorization\s*[:=]\s*(?:bearer|basic)\s+)(?:"[^"]*"|'[^']*'|\[REDACTED\]|[^\s"',;}\]]+)/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /(\b(?:set-)?cookie\s*:\s*)(?!["'])(?:[^\r\n"}\\]|\\.|(?<==)"(?:[^"\\\r\n]|\\.)*")+/gi,
    "$1[REDACTED]",
  );
  out = out.replace(
    /(\b(?:PERCA_VAULT_KEY|BENCHMARK_VAULT_KEY|VAULT_MASTER_KEY|BETTER_AUTH_SECRET|S3_SECRET_ACCESS_KEY|AWS_SECRET_ACCESS_KEY|DATABASE_URL|TREG_API_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|CLIENT_SECRET|ACCESS_TOKEN|REFRESH_TOKEN|API_KEY)\s*[:=]\s*)(?:\[REDACTED\]|[^\s"',;}\]]+)/gi,
    "$1[REDACTED]",
  );
  // 3. Standalone Basic <base64> credentials
  out = out.replace(
    /\b(Basic\s+)(\[REDACTED\]|[A-Za-z0-9+/]{4,}={0,2})(?=[\s"',;}\]|)]|$)/g,
    (match, prefix: string, b64: string) => {
      if (b64 === "[REDACTED]") return match;
      try {
        const decoded = Buffer.from(b64, "base64").toString("utf8");
        const reEncoded = Buffer.from(decoded, "utf8").toString("base64");
        if (
          decoded.includes(":") &&
          // biome-ignore lint/suspicious/noControlCharactersInRegex: reject binary non-text base64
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
    },
  );
  // 4. Embedded URL userinfo (http/https AND postgres/postgresql DATABASE_URL credentials)
  out = out.replace(/(https?:\/\/)([^/\s@"'<>]+@)/gi, "$1[REDACTED]@");
  out = out.replace(/(postgres(?:ql)?:\/\/)([^/\s@"'<>]+@)/gi, "$1[REDACTED]@");
  // 5. Sensitive URL query parameters
  out = out.replace(
    /([?&])([^=&#\s"'<>}\]]+)=((?:\[REDACTED\]|[^&#\s"'<>}\]]+))/gi,
    (
      _match,
      sep: string,
      rawKey: string,
      rawVal: string,
      offset: number,
      fullStr: string,
    ) => {
      const decodedKey = decodeQueryParamKey(rawKey).trim();
      if (SENSITIVE_QUERY_PARAM_RE.test(decodedKey)) {
        if (decodedKey.toLowerCase() === "sig") {
          const preceding = fullStr.slice(Math.max(0, offset - 256), offset);
          const trailing = fullStr.slice(
            offset,
            Math.min(fullStr.length, offset + 256),
          );
          if (
            FBCDN_PRECEDING_URL_RE.test(preceding) &&
            !/[?&](?:sv|se|sp|sr|saskey|x-amz-signature)=/i.test(
              `${preceding}${trailing}`,
            )
          ) {
            return `${sep}${rawKey}=${rawVal}`;
          }
        }
        return `${sep}${rawKey}=[REDACTED]`;
      }
      return `${sep}${rawKey}=${rawVal}`;
    },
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

export function redactAndTruncate(
  text: string,
  maxLen: number,
  secret?: string | null | Array<string | null | undefined>,
): string {
  const redacted = redactSecretValue(text, secret);
  if (redacted.length <= maxLen) return redacted;
  return redacted.slice(0, maxLen);
}

export function redactDeep<T>(
  value: T,
  secret?: string | null | Array<string | null | undefined>,
): T {
  const ancestors = new Set<object>();

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return redactSecretValue(node, secret);
    }
    if (node && typeof node === "object") {
      if (ancestors.has(node)) {
        return "[Circular]";
      }
      ancestors.add(node);
      try {
        if (Array.isArray(node)) {
          return node.map((item) => walk(item));
        }
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          const safeKey = redactSecretValue(k, secret);
          out[safeKey] = walk(v);
        }
        return out;
      } finally {
        ancestors.delete(node);
      }
    }
    return node;
  };

  return walk(value) as T;
}

/**
 * Strips credential-bearing and signed-storage query parameters and embedded
 * userinfo from an HTTP(S) URL.
 */
export function stripSensitiveParamsFromUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return trimmed;
    }
    const hasUserinfo = Boolean(parsed.username || parsed.password);
    let strippedAnyParam = false;
    const keptPairs: string[] = [];

    const rawSearch = parsed.search;
    if (rawSearch && rawSearch.length > 1) {
      for (const segment of rawSearch.slice(1).split("&")) {
        if (!segment) continue;
        const eqIdx = segment.indexOf("=");
        const rawKey = eqIdx === -1 ? segment : segment.slice(0, eqIdx);
        const decodedKey = decodeQueryParamKey(rawKey).trim();
        if (isAgentSensitiveQueryKey(decodedKey)) {
          strippedAnyParam = true;
          continue;
        }
        keptPairs.push(segment);
      }
    }

    if (!hasUserinfo && !strippedAnyParam) {
      return trimmed;
    }

    parsed.username = "";
    parsed.password = "";
    parsed.search = keptPairs.length > 0 ? `?${keptPairs.join("&")}` : "";
    return parsed.href;
  } catch {
    return trimmed;
  }
}

function stripSensitiveUrlCredentialsInText(text: string): string {
  if (!text || (!text.includes("http://") && !text.includes("https://"))) {
    return text;
  }
  return text.replace(HTTP_URL_IN_TEXT_RE, (match) => {
    let urlPart = match;
    let trailing = "";
    while (urlPart.length > 0) {
      const lastChar = urlPart.slice(-1);
      if (/[.,;:!?]/.test(lastChar)) {
        trailing = lastChar + trailing;
        urlPart = urlPart.slice(0, -1);
        continue;
      }
      if (lastChar === ")") {
        const openCount = (urlPart.match(/\(/g) || []).length;
        const closeCount = (urlPart.match(/\)/g) || []).length;
        if (closeCount > openCount) {
          trailing = lastChar + trailing;
          urlPart = urlPart.slice(0, -1);
          continue;
        }
      }
      break;
    }
    return `${stripSensitiveParamsFromUrl(urlPart)}${trailing}`;
  });
}

/**
 * Scrubs provider API key shapes, Perca PATs (`prc_pat_...`), legacy PATs
 * (`mb_pat_...`), DATABASE_URL credentials, and labeled vault/master secrets.
 */
export function sanitizeOutboundString(text: string): string {
  if (!text) return text;
  let out = String(text);

  // Perca & legacy PAT tokens (safe across trailing `-` and leading `_` boundaries)
  out = out.replace(
    /(?<![A-Za-z0-9])prc_pat_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
    "[REDACTED]",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])mb_pat_[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
    "[REDACTED]",
  );

  // Common third-party API key prefixes
  out = out.replace(
    /(?<![A-Za-z0-9])sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g,
    "[REDACTED]",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9])/g,
    "[REDACTED]",
  );
  out = out.replace(
    /(?<![A-Za-z0-9])AIza[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
    "[REDACTED]",
  );

  // Postgres connection URL credentials
  out = out.replace(/(postgres(?:ql)?:\/\/)([^/\s@"'<>]+@)/gi, "$1[REDACTED]@");

  // Labeled vault / master / auth / S3 secrets
  out = out.replace(
    /(\b(?:vault|master|encryption|better_auth|s3_secret_access|aws_secret_access)[ _-]*(?:key|secret)\b\s*[:=]\s*["']?)([A-Za-z0-9+/=_-]{16,})/gi,
    "$1[REDACTED]",
  );

  // Standalone Bearer tokens
  out = out.replace(
    /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})\b/gi,
    "$1[REDACTED]",
  );

  return out;
}

/**
 * Single shared outbound credential sanitizer applied across ALL agent-accessible
 * responses, evidence exports, feeds, errors, and logs (Rev 2.1 §5.3).
 *
 * Cycle-safe via ancestor stack (shared non-cyclic sibling refs serialize
 * cleanly; true circular edges serialize to `"[Circular]"`), and sanitizes
 * credential-shaped object keys as well as values.
 */
export function sanitizeAgentOutput<T>(value: T): T {
  const sanitizeString = (raw: string): string =>
    sanitizeOutboundString(
      redactSecretValue(stripSensitiveUrlCredentialsInText(raw)),
    );

  const ancestors = new Set<object>();

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return sanitizeString(node);
    }
    if (node && typeof node === "object") {
      if (ancestors.has(node)) {
        return "[Circular]";
      }
      ancestors.add(node);
      try {
        if (Array.isArray(node)) {
          return node.map((item) => walk(item));
        }
        const out: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(
          node as Record<string, unknown>,
        )) {
          const isSensitiveKeyName = SENSITIVE_OBJECT_KEY_RE.test(key);
          const safeKey = isSensitiveKeyName ? key : sanitizeString(key);
          if (isSensitiveKeyName) {
            out[safeKey] = "[REDACTED]";
          } else {
            out[safeKey] = walk(val);
          }
        }
        return out;
      } finally {
        ancestors.delete(node);
      }
    }
    return node;
  };

  return walk(value) as T;
}
