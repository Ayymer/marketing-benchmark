import type {
  CampaignChannel,
  CampaignFormat,
  CampaignProvenance,
  CampaignSourceType,
  CampaignTargetSegment,
  CampaignTheme,
} from "./campaign-taxonomy.js";

export const EXTERNAL_COMMS_CATEGORIES = [
  "press",
  "comparison_site",
  "sponsored",
  "partnership",
  "social",
  "other",
] as const;

export type ExternalCommsCategory = (typeof EXTERNAL_COMMS_CATEGORIES)[number];

export const EXTERNAL_COMMS_SENTIMENTS = [
  "positive",
  "neutral",
  "negative",
] as const;

export type ExternalCommsSentiment = (typeof EXTERNAL_COMMS_SENTIMENTS)[number];

export const SECURITY_INCIDENT_CATEGORIES = [
  "outage",
  "regulator_sanction",
  "data_breach",
  "crisis_press",
  "complaint_spike",
  "trust_posture",
  "other",
] as const;

export type SecurityIncidentCategory =
  (typeof SECURITY_INCIDENT_CATEGORIES)[number];

export const SECURITY_INCIDENT_SEVERITIES = [
  "low",
  "medium",
  "high",
  "critical",
] as const;

export type SecurityIncidentSeverity =
  (typeof SECURITY_INCIDENT_SEVERITIES)[number];

export const LIBRARY_ITEM_STATUSES = [
  "draft",
  "published",
  "archived",
] as const;

export type LibraryItemStatus = (typeof LIBRARY_ITEM_STATUSES)[number];

export const LIBRARY_ACTORS = ["human", "agent"] as const;

export type LibraryActor = (typeof LIBRARY_ACTORS)[number];

export interface LibraryCitation {
  label: string;
  url: string;
  quote?: string;
  capturedAt?: string;
  evidenceRef?: string;
}

export interface ExternalCommsItemRecord {
  id: string;
  projectId: string;
  brandId: string;
  title: string;
  category: ExternalCommsCategory;
  summary: string;
  sourceUrl: string | null;
  publishedAt: string | null;
  sentiment: ExternalCommsSentiment;
  status: LibraryItemStatus;
  humanLocked: boolean;
  citations: LibraryCitation[];
  createdBy: LibraryActor;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface SecurityIncidentItemRecord {
  id: string;
  projectId: string;
  brandId: string;
  title: string;
  category: SecurityIncidentCategory;
  severity: SecurityIncidentSeverity;
  summary: string;
  sourceUrl: string | null;
  occurredAt: string | null;
  status: LibraryItemStatus;
  humanLocked: boolean;
  citations: LibraryCitation[];
  createdBy: LibraryActor;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateExternalCommsInput {
  title: string;
  category?: ExternalCommsCategory;
  summary?: string;
  sourceUrl?: string | null;
  publishedAt?: string | null;
  sentiment?: ExternalCommsSentiment;
  status?: LibraryItemStatus;
  humanLocked?: boolean;
  citations?: LibraryCitation[];
  createdBy?: LibraryActor;
}

export interface UpdateExternalCommsInput {
  title?: string;
  category?: ExternalCommsCategory;
  summary?: string;
  sourceUrl?: string | null;
  publishedAt?: string | null;
  sentiment?: ExternalCommsSentiment;
  status?: LibraryItemStatus;
  humanLocked?: boolean;
  citations?: LibraryCitation[];
  expectedRevision?: number;
}

export interface ExternalCommsListFilters {
  status?: LibraryItemStatus;
  category?: ExternalCommsCategory;
  sentiment?: ExternalCommsSentiment;
}

export interface CreateSecurityIncidentInput {
  title: string;
  category?: SecurityIncidentCategory;
  severity?: SecurityIncidentSeverity;
  summary?: string;
  sourceUrl?: string | null;
  occurredAt?: string | null;
  status?: LibraryItemStatus;
  humanLocked?: boolean;
  citations?: LibraryCitation[];
  createdBy?: LibraryActor;
}

export interface UpdateSecurityIncidentInput {
  title?: string;
  category?: SecurityIncidentCategory;
  severity?: SecurityIncidentSeverity;
  summary?: string;
  sourceUrl?: string | null;
  occurredAt?: string | null;
  status?: LibraryItemStatus;
  humanLocked?: boolean;
  citations?: LibraryCitation[];
  expectedRevision?: number;
}

export interface SecurityIncidentListFilters {
  status?: LibraryItemStatus;
  category?: SecurityIncidentCategory;
  severity?: SecurityIncidentSeverity;
}

export const AGENT_DRAFT_TARGETS = [
  "external_comms",
  "security_incidents",
  "offer",
  "branding",
  "brand_activation",
  "tarif",
  "client_pool",
] as const;

export type AgentDraftTarget = (typeof AGENT_DRAFT_TARGETS)[number];

export const AGENT_SCOPES = [
  "agent:read",
  "agent:draft",
  "agent:write_unlocked_tarif",
] as const;

export type AgentScope = (typeof AGENT_SCOPES)[number];

export interface AgentProjectBrandSummary {
  id: string;
  name: string;
  domain: string;
  position: number;
  aliases: string[];
  effectiveStartUrl: string;
}

export interface AgentProjectSummary {
  id: string;
  name: string;
  description: string;
  country: string;
  presetId: string | null;
  createdAt: string;
  updatedAt: string;
  brands: AgentProjectBrandSummary[];
}

export interface AgentProjectsResponse {
  schemaVersion: "1.0.0";
  generatedAt: string;
  projects: AgentProjectSummary[];
}

export interface AgentCampaignSummaryItem {
  id: string;
  name: string;
  status: "active" | "draft" | "paused" | "ended";
  objective: string;
  targetAudience: string;
  keyMessage: string;
  ctaText: string;
  landingUrl: string | null;
  startDate: string | null;
  endDate: string | null;
  estimatedReach: string | null;
  sourceType: CampaignSourceType;
  channel: CampaignChannel;
  country: string;
  format: CampaignFormat;
  theme: CampaignTheme;
  targetSegment: CampaignTargetSegment;
  provenance: CampaignProvenance;
  confidenceScore: number | null;
  adCount: number;
  lockedFields: string[];
  linkedOffers: Array<{ id: string; title: string; status: string }>;
  revision: number;
  updatedAt: string;
}
