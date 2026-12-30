import { redactDeep } from "../vault/crypto";

const SENSITIVE_OBJECT_KEY_RE =
  /^(?:ciphertextb64|ivb64|authtagb64|fingerprintsha256|storedrelpath|vault_?master_?key|benchmark_?vault_?key|treg_?api_?token|api_?key|apikey|access_?token|refresh_?token|client_?secret|private_?key|authorization|x-treg-token|x-api-key|cookie|set-cookie)$/i;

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
 */
export function sanitizeAgentOutput<T>(value: T): T {
  const afterVaultRedact = redactDeep(value);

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
