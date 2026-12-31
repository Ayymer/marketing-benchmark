export const FEED_EVENT_CATEGORIES = [
  "messaging",
  "campaigns",
  "offers",
  "app",
  "external_comms",
  "security_incidents",
] as const;

export type FeedEventCategory = (typeof FEED_EVENT_CATEGORIES)[number];

export const FEED_FILTER_CATEGORIES = [
  "all",
  ...FEED_EVENT_CATEGORIES,
] as const;

export type FeedFilterCategory = (typeof FEED_FILTER_CATEGORIES)[number];

export type FeedEventType =
  | "messaging_diff"
  | "app_diff"
  | "offers_page_diff"
  | "offer_update"
  | "campaign_activity"
  | "campaign_reach_milestone"
  | "external_comms"
  | "security_incident";

export interface FeedEventLink {
  label: string;
  url: string;
}

export interface FeedEvent {
  id: string;
  projectId: string;
  brandId: string;
  brandName: string;
  brandDomain: string;
  category: FeedEventCategory;
  eventType: FeedEventType;
  timestamp: string;
  title: string;
  summary: string;
  sourceUrl: string | null;
  sourceLinks: FeedEventLink[];
  severity?: "low" | "medium" | "high" | "critical";
  sentiment?: "positive" | "neutral" | "negative";
  status?: string;
  badges: string[];
  metadata: Record<string, unknown>;
}

export interface ProjectFeedFilters {
  brandId?: string | null;
  category?: string | null;
  since?: string | null;
  limit?: number | string | null;
}

export interface ProjectFeedResponse {
  schemaVersion: "1.0.0";
  projectId: string;
  projectName: string;
  generatedAt: string;
  filters: {
    brandId: string | null;
    category: FeedFilterCategory;
    since: string | null;
    limit: number;
  };
  totalMatching: number;
  returnedCount: number;
  truncated: boolean;
  categoryCounts: Record<FeedEventCategory, number>;
  events: FeedEvent[];
}

export class FeedValidationError extends Error {
  public readonly code:
    | "INVALID_CATEGORY"
    | "INVALID_SINCE"
    | "INVALID_LIMIT"
    | "BRAND_NOT_FOUND";
  public readonly httpStatus: number;

  constructor(
    code: FeedValidationError["code"],
    message: string,
    httpStatus = 400,
  ) {
    super(message);
    this.name = "FeedValidationError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}
