export const PERCA_PRODUCT_NAME = "Perca" as const;
export const PERCHE_PERSONA_NAME = "Perche" as const;

export interface HealthResponse {
  ok: true;
  service: "perca-api";
}

export * from "./branding-signals.js";
export * from "./campaign-insights.js";
export * from "./campaign-taxonomy.js";
export * from "./diff.js";
export * from "./feed-types.js";
export * from "./libraries-types.js";
export * from "./swipe-boards-types.js";
export * from "./tarifs-types.js";
export * from "./types.js";
export * from "./ui-labels.js";
export * from "./url-sanitize.js";
export * from "./workspace-dto.js";
