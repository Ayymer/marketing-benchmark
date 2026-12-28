/**
 * Core collector result statuses and normalization helpers.
 * Strictly sector-agnostic: no industry-specific fields belong here.
 */

export const COLLECTOR_STATUS = Object.freeze({
  OK: "ok",
  PARTIAL: "partial",
  LINK_ONLY: "link_only",
  BLOCKED: "blocked",
  UNAVAILABLE: "unavailable",
  ERROR: "error",
});

export function normalizeDomain(input) {
  const cleaned = String(input || "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split("/")[0]
    .split("?")[0]
    .split("#")[0];

  if (!cleaned || !cleaned.includes(".")) {
    throw new Error(`Invalid domain: "${input}"`);
  }
  return cleaned;
}

export function deriveBrandName(domain) {
  const apex = domain.split(".")[0] || domain;
  return apex.charAt(0).toUpperCase() + apex.slice(1);
}

export function normalizeBrandInput(entry) {
  if (typeof entry === "string") {
    const domain = normalizeDomain(entry);
    return {
      domain,
      name: deriveBrandName(domain),
      aliases: [],
      hintedOfferPaths: [],
    };
  }
  const domain = normalizeDomain(entry.domain);
  return {
    domain,
    name: entry.name?.trim() || deriveBrandName(domain),
    aliases: Array.isArray(entry.aliases) ? entry.aliases.filter(Boolean) : [],
    hintedOfferPaths: Array.isArray(entry.hintedOfferPaths)
      ? entry.hintedOfferPaths.filter(Boolean)
      : [],
  };
}

export function makeCollectorResult({
  collectorId,
  layer = 1,
  status,
  latencyMs,
  summary,
  data = {},
  warnings = [],
  links = [],
  error = null,
}) {
  return {
    collectorId,
    layer,
    status,
    fetchedAt: new Date().toISOString(),
    latencyMs: Math.round(latencyMs),
    summary,
    data,
    warnings,
    links,
    error,
  };
}
