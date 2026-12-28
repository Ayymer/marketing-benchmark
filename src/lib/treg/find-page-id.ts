import { safeFetch, type SafeFetchOptions } from "../net/safe-fetch";
import { redactDeep, redactSecretValue } from "../vault/crypto";
import {
  readDecryptedConnectorSecret,
  TREG_SECRET_KEY,
  type VaultOptions,
} from "../vault/store";
import {
  assertTregOriginUrl,
  TREG_ALLOWED_ORIGIN,
  TregPolicyError,
} from "./pricing";

export const TREG_FIND_PAGE_ID_ENDPOINT =
  "scrapecreators.v1-facebook-adlibrary-search-companies:free";

export interface MetaPageCandidate {
  pageId: string;
  name: string;
  category: string | null;
  likes: number | null;
  verification: string | null;
  isBlueVerified: boolean;
  igUsername: string | null;
  igFollowers: number | null;
}

export interface FindMetaPageIdResult {
  query: string;
  endpoint: string;
  candidates: MetaPageCandidate[];
  tregCallId: string | null;
}

/**
 * Parses and ranks Treg `scrapecreators.v1-facebook-adlibrary-search-companies:free` results.
 * - Deep-redacts immediately after `JSON.parse`.
 * - Filters out `page_is_deleted === true` and entries without valid numeric `page_id`.
 * - Ranks `verification === "BLUE_VERIFIED"` first, then highest `likes` desc, then `ig_followers` desc.
 */
export function parseAndRankMetaPageSearchResults(
  rawBody: string,
  secretToRedact?: string | null
): MetaPageCandidate[] {
  const cleanBody = redactSecretValue(rawBody, secretToRedact);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleanBody);
  } catch {
    throw new Error("Treg returned invalid JSON for Meta Page search.");
  }

  parsed = redactDeep(parsed, secretToRedact);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Treg returned unexpected non-object response for Meta Page search.");
  }

  const root = parsed as Record<string, unknown>;
  const nestedOutput =
    root.output && typeof root.output === "object" && !Array.isArray(root.output)
      ? (root.output as Record<string, unknown>)
      : null;

  let rawList: unknown[] | null = null;
  if (Array.isArray(root.searchResults)) rawList = root.searchResults;
  else if (nestedOutput && Array.isArray(nestedOutput.searchResults)) {
    rawList = nestedOutput.searchResults;
  } else if (Array.isArray(root.results)) {
    rawList = root.results;
  }

  if (!rawList) {
    return [];
  }

  const deduped = new Map<string, MetaPageCandidate>();

  for (const item of rawList) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;

    // Exclude deleted Facebook pages
    if (row.page_is_deleted === true) continue;

    const rawPageId =
      typeof row.page_id === "string" || typeof row.page_id === "number"
        ? String(row.page_id).trim()
        : "";
    if (!/^\d{4,25}$/.test(rawPageId)) continue;

    const name =
      typeof row.name === "string" && row.name.trim()
        ? row.name.trim().slice(0, 140)
        : `Page ${rawPageId}`;
    const category =
      typeof row.category === "string" && row.category.trim()
        ? row.category.trim().slice(0, 100)
        : null;
    const likes =
      typeof row.likes === "number" && Number.isFinite(row.likes)
        ? Math.max(0, Math.round(row.likes))
        : null;
    const verification =
      typeof row.verification === "string" && row.verification.trim()
        ? row.verification.trim()
        : null;
    const isBlueVerified = verification === "BLUE_VERIFIED";
    const igUsername =
      typeof row.ig_username === "string" && row.ig_username.trim()
        ? row.ig_username.trim().slice(0, 80)
        : null;
    const igFollowers =
      typeof row.ig_followers === "number" && Number.isFinite(row.ig_followers)
        ? Math.max(0, Math.round(row.ig_followers))
        : null;

    if (!deduped.has(rawPageId)) {
      deduped.set(rawPageId, {
        pageId: rawPageId,
        name,
        category,
        likes,
        verification,
        isBlueVerified,
        igUsername,
        igFollowers,
      });
    }
  }

  const candidates = [...deduped.values()];
  candidates.sort((a, b) => {
    if (a.isBlueVerified !== b.isBlueVerified) {
      return a.isBlueVerified ? -1 : 1;
    }
    const likesDiff = (b.likes ?? -1) - (a.likes ?? -1);
    if (likesDiff !== 0) return likesDiff;
    const igDiff = (b.igFollowers ?? -1) - (a.igFollowers ?? -1);
    if (igDiff !== 0) return igDiff;
    return a.name.localeCompare(b.name);
  });

  return candidates.slice(0, 12);
}

/**
 * Calls the verified free daily Treg endpoint to look up Meta Ad Library Page IDs.
 * Enforces `X-Treg-Token`, `maxRedirects: 0`, and `allowedOrigins: ["https://treg.to"]`.
 * Fails closed cleanly if Vault master key is missing/locked or token is unconfigured.
 */
export async function searchMetaPageIdsViaTreg(
  query: string,
  deps: VaultOptions & { fetchOptions?: SafeFetchOptions } = {}
): Promise<FindMetaPageIdResult> {
  const trimmedQuery = String(query || "").trim();
  if (!trimmedQuery || trimmedQuery.length < 2) {
    throw new Error("Please enter at least 2 characters to search for a Meta Page ID.");
  }

  const secret = await readDecryptedConnectorSecret(TREG_SECRET_KEY, deps);
  if (!secret) {
    throw new TregPolicyError(
      "TOKEN_NOT_CONFIGURED",
      "No Treg API token is saved in Settings Vault. Connect your Treg token in Settings to use free Page ID lookup.",
      400
    );
  }

  const params = new URLSearchParams({ query: trimmedQuery });
  const url = `${TREG_ALLOWED_ORIGIN}/call/${TREG_FIND_PAGE_ID_ENDPOINT}?${params.toString()}`;
  assertTregOriginUrl(url);

  const res = await safeFetch(url, {
    method: "GET",
    timeoutMs: 12000,
    maxBytes: 400_000,
    headers: {
      accept: "application/json",
      "X-Treg-Token": secret.plaintext,
    },
    ...(deps.fetchOptions || {}),
    // Non-overridable security invariants
    maxRedirects: 0,
    allowedOrigins: [TREG_ALLOWED_ORIGIN],
  });

  if (res.error) {
    throw new Error(
      `Page ID lookup failed: ${redactSecretValue(res.error, secret.plaintext)}`
    );
  }

  if (res.status === 401 || res.status === 403) {
    throw new TregPolicyError(
      "TOKEN_NOT_CONFIGURED",
      `Treg rejected credentials (HTTP ${res.status}). Check your Treg token in Settings.`,
      res.status
    );
  }

  if (!res.ok) {
    throw new Error(
      `Treg free Page ID search returned HTTP ${res.status}. Try again later or paste a Meta Ad Library URL directly.`
    );
  }

  if (res.truncated || res.isBinary) {
    throw new Error("Treg Page ID search returned an unexpected or truncated response.");
  }

  const candidates = parseAndRankMetaPageSearchResults(res.text, secret.plaintext);
  const rawCallId = res.headers["x-treg-call-id"] || null;

  return {
    query: trimmedQuery,
    endpoint: TREG_FIND_PAGE_ID_ENDPOINT,
    candidates,
    tregCallId: rawCallId ? redactSecretValue(rawCallId, secret.plaintext) : null,
  };
}
