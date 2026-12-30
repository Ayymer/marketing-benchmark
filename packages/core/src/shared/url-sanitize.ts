/**
 * Strict URL allowlist sanitizer (safe for both server and browser bundles).
 * Allows ONLY http: and https: URLs without embedded credentials or control characters.
 * Rejects javascript:, data:, vbscript:, file:, blob:, and malformed URLs.
 */
export function sanitizeHttpUrl(
  rawUrl: string | null | undefined,
  baseUrl?: string,
): string | null {
  if (rawUrl === null || rawUrl === undefined) return null;
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return null;

  // Reject ASCII control chars / CR / LF / tab injection
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character rejection
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  if (!parsed.hostname) {
    return null;
  }

  return parsed.href;
}

/**
 * Escapes untrusted text for safe inclusion inside Markdown prose, list items,
 * headings, link labels, and GFM table cells.
 */
export function escapeMarkdownText(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  return String(raw)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/([\\`*[\]()#<>|!~])/g, "\\$1");
}

/**
 * Sanitizes text for inclusion inside a single-backtick Markdown inline code span.
 */
export function escapeMarkdownCode(raw: string | null | undefined): string {
  if (raw === null || raw === undefined) return "";
  return String(raw)
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/`/g, "'")
    .replace(/\|/g, "\\|")
    .trim();
}

/**
 * Sanitizes a URL to http/https (no credentials) and encodes characters that
 * could break out of a Markdown `[label](url)` link destination.
 */
export function escapeMarkdownUrl(
  rawUrl: string | null | undefined,
  baseUrl?: string,
): string | null {
  const safe = sanitizeHttpUrl(rawUrl, baseUrl);
  if (!safe) return null;
  return safe
    .replace(/\|/g, "%7C")
    .replace(/\(/g, "%28")
    .replace(/\)/g, "%29")
    .replace(/</g, "%3C")
    .replace(/>/g, "%3E")
    .replace(/\s/g, "%20");
}
