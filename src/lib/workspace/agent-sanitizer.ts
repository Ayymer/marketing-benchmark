import { redactDeep, SENSITIVE_QUERY_PARAM_RE } from "../vault/crypto";

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:ciphertextb64|ivb64|authtagb64|fingerprintsha256|storedrelpath|stored_rel_path|localrelpath|local_rel_path|wrappeddekb64|wrapped_dek_b64|signedurl|signed_url|presignedurl|presigned_url|key_hash_sha256|token_hash_sha256|vault_?master_?key|benchmark_?vault_?key|treg_?api_?token|api_?key|apikey|access_?token|refresh_?token|client_?secret|private_?key|authorization|x-treg-token|x-api-key|cookie|set-cookie)$/i;

const AGENT_EXTRA_SENSITIVE_QUERY_PARAM_RE =
  /^(?:sig|key|auth|jwt|credential|saskey|se|sp|sv)$/i;

// Allow parentheses inside URLs (e.g. `tarifs(2026).pdf?sig=secret`); unmatched
// trailing `)` and punctuation are trimmed balanced-paren-aware below.
const HTTP_URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>}\]]+/gi;

function isAgentSensitiveQueryKey(decodedKey: string): boolean {
  return (
    SENSITIVE_QUERY_PARAM_RE.test(decodedKey) ||
    AGENT_EXTRA_SENSITIVE_QUERY_PARAM_RE.test(decodedKey)
  );
}

function decodeQueryKeyForSanitize(rawKey: string): string {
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
 * Strips credential-bearing and signed-storage query parameters (e.g. X-Amz-Signature,
 * X-Amz-Credential, X-Amz-Security-Token, X-Goog-Signature, Signature, AWSAccessKeyId,
 * sig, key, token, access_token, etc.) and embedded userinfo from an HTTP(S) URL.
 * Returns the original string untouched when no credentials or sensitive query params exist.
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
        const decodedKey = decodeQueryKeyForSanitize(rawKey).trim();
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
    // Trim trailing sentence punctuation AND only unmatched trailing `)` so filenames
    // containing balanced parentheses like `tarifs(2026).pdf?sig=secret` remain intact.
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
 * Scrubs remaining provider API key shapes and labeled vault keys from text
 * after `redactDeep` has scrubbed headers, Basic/Bearer auth, cookies, URL
 * credentials, query-param tokens, and Treg token shapes.
 */
export function sanitizeOutboundString(text: string): string {
  if (!text) return text;
  let out = String(text);

  // Common third-party API key prefixes
  out = out.replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]");
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED]");
  out = out.replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, "[REDACTED]");
  out = out.replace(/\bmb_pat_[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]");

  // Labeled hex/base64 vault or master keys (e.g., "vault key: deadbeef..." or "master_key = ...")
  out = out.replace(
    /(\b(?:vault|master|encryption)[ _-]*(?:key|secret)\b\s*[:=]\s*["']?)([A-Za-z0-9+/=_-]{16,})/gi,
    "$1[REDACTED]"
  );

  // Standalone Bearer tokens even without an Authorization: header prefix
  out = out.replace(/\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})\b/gi, "$1[REDACTED]");

  return out;
}

/**
 * Single shared outbound credential sanitizer applied across ALL agent-accessible
 * responses (GET/POST `/api/agent/**`, error payloads, and library GET/agent responses).
 * Strips signed storage & credential query parameters from all URLs before redacting
 * remaining secret shapes.
 */
export function sanitizeAgentOutput<T>(value: T): T {
  const stripUrlsFirst = (node: unknown): unknown => {
    if (typeof node === "string") {
      return stripSensitiveUrlCredentialsInText(node);
    }
    if (Array.isArray(node)) {
      return node.map(stripUrlsFirst);
    }
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (SENSITIVE_OBJECT_KEY_RE.test(key)) {
          out[key] = "[REDACTED]";
        } else {
          out[key] = stripUrlsFirst(val);
        }
      }
      return out;
    }
    return node;
  };

  const afterUrlStrip = stripUrlsFirst(value);
  const afterVaultRedact = redactDeep(afterUrlStrip);

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      return sanitizeOutboundString(node);
    }
    if (Array.isArray(node)) {
      return node.map(walk);
    }
    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
        if (SENSITIVE_OBJECT_KEY_RE.test(key)) {
          out[key] = "[REDACTED]";
        } else {
          out[key] = walk(val);
        }
      }
      return out;
    }
    return node;
  };

  return walk(afterVaultRedact) as T;
}
