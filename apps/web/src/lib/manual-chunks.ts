const BRANDING_CHUNK_RE =
  /\/(branding-tab|branding-evidence-panel|branding-search-snippets)(?:\.[a-z0-9]+)?$/i;
const OFFERS_CHUNK_RE = /\/offers-tab(?:\.[a-z0-9]+)?$/i;
const CAMPAIGNS_CHUNK_RE =
  /\/(campaigns-tab|campaign-card|campaign-insights-bar|campaign-variants-drawer)(?:\.[a-z0-9]+)?$/i;

export function resolveManualChunk(id: string): string | undefined {
  const normalized = id.replace(/\\/g, "/");
  if (BRANDING_CHUNK_RE.test(normalized)) {
    return "chunk-branding";
  }
  if (OFFERS_CHUNK_RE.test(normalized)) {
    return "chunk-offers";
  }
  if (CAMPAIGNS_CHUNK_RE.test(normalized)) {
    return "chunk-campaigns";
  }
  return undefined;
}
