export interface MetaPageIdExtractionResult {
  pageId: string | null;
  extractedFromUrl: boolean;
  error?: string;
}

const NUMERIC_PAGE_ID_RE = /^\d{4,25}$/;

/**
 * Accepts either a raw numeric Meta Page ID or a full Meta Ad Library URL
 * containing `view_all_page_id=<digits>` and extracts the clean numeric Page ID.
 * Rejects malformed non-numeric values cleanly.
 */
export function extractMetaPageId(
  rawInput: string | null | undefined
): MetaPageIdExtractionResult {
  if (rawInput === null || rawInput === undefined) {
    return { pageId: null, extractedFromUrl: false };
  }
  const trimmed = String(rawInput).trim();
  if (!trimmed) {
    return { pageId: null, extractedFromUrl: false };
  }

  // Raw numeric Meta Page ID (allow spaces stripped if pasted with formatting)
  const digitsOnly = trimmed.replace(/\s+/g, "");
  if (NUMERIC_PAGE_ID_RE.test(digitsOnly)) {
    return { pageId: digitsOnly, extractedFromUrl: false };
  }

  // Check if input looks like a URL or query string with view_all_page_id=
  const looksLikeUrl =
    /^https?:\/\//i.test(trimmed) ||
    /facebook\.com\/ads\/library/i.test(trimmed) ||
    /view_all_page_id=/i.test(trimmed);

  if (looksLikeUrl) {
    try {
      const normalizedUrl = /^https?:\/\//i.test(trimmed)
        ? trimmed
        : trimmed.startsWith("?")
          ? `https://www.facebook.com/ads/library/${trimmed}`
          : trimmed.startsWith("view_all_page_id=")
            ? `https://www.facebook.com/ads/library/?${trimmed}`
            : `https://${trimmed}`;

      const parsed = new URL(normalizedUrl);
      const param = parsed.searchParams.get("view_all_page_id")?.trim() || "";
      if (NUMERIC_PAGE_ID_RE.test(param)) {
        return { pageId: param, extractedFromUrl: true };
      }
    } catch {
      // Fallback regex below
    }

    const fallbackMatch = trimmed.match(/(?:^|[?&])view_all_page_id=(\d{4,25})(?:&|#|$)/i);
    if (fallbackMatch && fallbackMatch[1]) {
      return { pageId: fallbackMatch[1], extractedFromUrl: true };
    }

    return {
      pageId: null,
      extractedFromUrl: false,
      error:
        "Could not extract a numeric view_all_page_id from that URL. Paste an advertiser's Meta Ad Library URL or numeric Page ID.",
    };
  }

  return {
    pageId: null,
    extractedFromUrl: false,
    error:
      "Meta Page ID must be numeric (e.g. 123456789012) or a Meta Ad Library URL containing view_all_page_id=.",
  };
}
