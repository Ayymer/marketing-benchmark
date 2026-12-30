/**
 * Pure TypeScript browser-safe DTOs shared between `@perca/api`, `@perca/core`,
 * and `@perca/web`.
 *
 * INVARIANT: ZERO Node built-in imports (`node:*`, `fs`, `crypto`, `path`,
 * `pg`, `vault`, etc.) are permitted here or in any transitive import.
 */

import type {
  DeduplicatedAdCreative,
  FreePromoThemeReport,
  ReasonToBelieveItem,
  SearchEngineType,
  VisualShowcaseItem,
} from "./branding-signals.js";
import type { CampaignChannel } from "./campaign-taxonomy.js";
import type { HomepageMessagingDiff } from "./diff.js";
import type { AgentScope } from "./libraries-types.js";
import type {
  BrandInput,
  ObservationRecord,
  ObservationStatus,
  RunInputsSnapshot,
  RunProgress,
} from "./types.js";

export type { ObservationRecord };

/* =========================================================================
 * Session & Workspace Tenancy DTOs
 * ========================================================================= */

export const WORKSPACE_ROLES = ["owner", "editor", "viewer"] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export interface SessionUserSummary {
  id: string;
  email: string;
  name: string;
}

export interface SessionWorkspaceMembership {
  workspaceId: string;
  workspaceName: string;
  role: WorkspaceRole;
}

export interface SessionContextResponse {
  user: SessionUserSummary;
  activeWorkspaceId: string;
  role: WorkspaceRole;
  memberships: SessionWorkspaceMembership[];
  requiresWorkspaceSelection: boolean;
}

export interface ApiErrorBody {
  error: string;
  code: string;
  details?: Record<string, unknown>;
}

/* =========================================================================
 * Folders, Projects, Runs, Matrix, Trends & Presets DTOs
 * ========================================================================= */

export interface PresetBrandDefinition {
  domain: string;
  name: string;
  aliases?: string[];
  entryUrl?: string;
  hintedOfferPaths?: string[];
}

export interface PresetDefinition {
  id: string;
  label: string;
  description: string;
  country: string;
  brands: PresetBrandDefinition[];
}

export interface FolderSummary {
  id: string;
  workspaceId: string;
  name: string;
  position: number;
  createdAt: string;
}

export interface ProjectBrandNavItem {
  id: string;
  domain: string;
  name: string;
  position: number;
  entryUrl: string | null;
}

export interface ProjectRecord {
  id: string;
  workspaceId: string;
  folderId: string | null;
  name: string;
  description: string;
  country: string;
  presetId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectSummary {
  id: string;
  workspaceId: string;
  folderId: string | null;
  name: string;
  description: string;
  country: string;
  presetId: string | null;
  brandCount: number;
  brands: ProjectBrandNavItem[];
  runCount: number;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BrandTrendPoint {
  runId: string;
  startedAt: string;
  appRating: number | null;
  appRatingCount: number | null;
  appVersion: string | null;
  messagingStatus: ObservationStatus | null;
  messagingSourceUrl: string | null;
  messagingProvider: string | null;
  messagingSchemaVersion: string | null;
  h1Count: number;
  ctaCount: number;
  promoCount: number;
  contentHash: string | null;
  reachableOffers: number;
}

export interface RunSummary {
  id: string;
  projectId: string;
  status: string;
  layerScope: string;
  quotedCostUsd: number;
  actualCostUsd: number | null;
  costStatus: string;
  progress: RunProgress;
  inputsSnapshot: RunInputsSnapshot;
  revision: number;
  startedAt: string;
  updatedAt: string | null;
  dispatchedAt: string | null;
  completedAt: string | null;
}

export interface CapabilityMatrixCell {
  brandId: string;
  capability: string;
  observations: ObservationRecord[];
  primaryStatus: ObservationStatus | "empty";
  providers: string[];
  totalCostUsd: number;
}

export interface CapabilityMatrix {
  capabilities: string[];
  brands: BrandInput[];
  cells: Record<string, Record<string, CapabilityMatrixCell>>;
}

export interface ProjectDetailResponse {
  project: ProjectRecord;
  brands: BrandInput[];
  runs: RunSummary[];
  activeRunId: string | null;
  beforeRunId: string | null;
  afterRunId: string | null;
  matrix: CapabilityMatrix;
  messagingDiffs: HomepageMessagingDiff[];
  brandTrends: Record<string, BrandTrendPoint[]>;
}

export interface Layer1RunDetailResponse {
  run: RunSummary;
  observations: ObservationRecord[];
}

export interface PaidRunSummary {
  id: string;
  projectId: string;
  status: string;
  layerScope: string;
  quotedCostUsd: number;
  actualCostUsd: number | null;
  costStatus: RunCostStatus;
  revision: number;
  startedAt: string;
  updatedAt: string | null;
  dispatchedAt: string | null;
  completedAt: string | null;
  progress: Record<string, unknown>;
  inputsSnapshot: Record<string, unknown>;
}

export interface PaidRunDetailResponse {
  run: PaidRunSummary;
  observations: ObservationRecord[];
  result: PaidRunExecutionResult;
}

export type RunDetailResponse = Layer1RunDetailResponse | PaidRunDetailResponse;

/* =========================================================================
 * Branding Profile, Evidence Bundle & Draft Proposal DTOs
 * ========================================================================= */

export type BrandProfileField =
  | "targetAudience"
  | "valueProposition"
  | "toneOfVoice"
  | "visualGuidelines"
  | "editorialNotes";

export const BRAND_PROFILE_FIELDS: BrandProfileField[] = [
  "targetAudience",
  "valueProposition",
  "toneOfVoice",
  "visualGuidelines",
  "editorialNotes",
];

export interface BrandDraftSource {
  field: BrandProfileField;
  label: string;
  url: string;
  capturedAt: string;
  evidenceRef?: string;
  inferred?: boolean;
}

export interface BrandProfileRecord {
  brandId: string;
  targetAudience: string;
  valueProposition: string;
  toneOfVoice: string;
  visualGuidelines: string;
  editorialNotes: string;
  lockedFields: BrandProfileField[];
  draftSources: BrandDraftSource[];
  reasonsToBelieve: ReasonToBelieveItem[];
  showcaseItems: VisualShowcaseItem[];
  revision: number;
  updatedAt: string | null;
}

export interface DraftFromCaptureResult {
  profile: BrandProfileRecord;
  updatedFields: BrandProfileField[];
  skippedLockedFields: BrandProfileField[];
  sourcesUsed: BrandDraftSource[];
  hadCaptures: boolean;
}

export interface SearchSnippetRecord {
  id: string;
  projectId: string;
  brandId: string;
  engine: SearchEngineType;
  query: string;
  locale: string;
  capturedDate: string;
  publisher: string;
  url: string;
  snippet: string;
  createdAt: string;
  updatedAt: string;
}

export interface SearchSnippetInput {
  engine: SearchEngineType;
  query: string;
  locale?: string;
  capturedDate?: string;
  publisher?: string;
  url: string;
  snippet: string;
}

export interface EvidenceIndexEntry {
  ref: string;
  kind: "homepage" | "ad" | "offer" | "capture" | "search_snippet";
  label: string;
  url: string | null;
  capturedAt: string;
}

export interface BrandEvidenceBundle {
  schemaVersion: "1.0.0";
  exportedAt: string;
  snapshotFingerprint: string;
  brand: {
    id: string;
    projectId: string;
    name: string;
    domain: string;
    country: string;
    effectiveStartUrl: string;
  };
  currentProfile: BrandProfileRecord;
  evidenceTimestamps: {
    homepageCapturedAt: string | null;
    adsCapturedAt: string | null;
    latestOfferUpdatedAt: string | null;
    latestCaptureCreatedAt: string | null;
    latestSearchSnippetUpdatedAt: string | null;
    profileUpdatedAt: string | null;
  };
  evidence: {
    homepageMessaging: {
      observationId: string;
      status: string;
      fetchedAt: string;
      sourceUrl: string | null;
      finalUrl: string | null;
      title: string | null;
      metaDescription: string | null;
      h1Claims: string[];
      filteredH2Claims: string[];
      promoSnippets: string[];
      contentHash: string | null;
    } | null;
    activeAds: {
      observationId: string;
      status: string;
      fetchedAt: string;
      activeAdCount: number | null;
      rawAdsReturned: number;
      uniqueCreativeCount: number;
      truncated: boolean;
      creatives: DeduplicatedAdCreative[];
    } | null;
    offers: Array<{
      id: string;
      title: string;
      category: string;
      priceSummary: string;
      conditions: string;
      welcomeBonus: string;
      targetInsight: string;
      sourceUrl: string | null;
      status: string;
      updatedAt: string;
    }>;
    manualCaptures: Array<{
      id: string;
      section: string;
      slotKey: string;
      title: string;
      notes: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      createdAt: string;
      fileUrl: string;
    }>;
    searchSnippets: SearchSnippetRecord[];
    promoThemePilot: FreePromoThemeReport;
  };
  evidenceIndex: EvidenceIndexEntry[];
}

export type BrandingDraftCitationField =
  BrandProfileField | "reasonsToBelieve" | "showcaseItems";

export interface BrandingDraftCitation {
  field: BrandingDraftCitationField;
  evidenceRef: string;
  label: string;
  url: string;
  quote?: string;
  capturedAt?: string;
  inferred?: boolean;
}

export interface BrandingDraftProposedPayload {
  profileFields?: Partial<Record<BrandProfileField, string>>;
  reasonsToBelieve?: ReasonToBelieveItem[];
  showcaseItems?: VisualShowcaseItem[];
}

export interface BrandingDraftInput {
  baseSnapshotFingerprint: string;
  sourceAgent?: string;
  notes?: string;
  proposedProfile?: Partial<Record<BrandProfileField, string>>;
  proposedReasonsToBelieve?: Array<{
    claim: string;
    sourceLabel: string;
    sourceUrl: string;
    evidenceRef: string;
    capturedAt?: string;
    inferred?: boolean;
  }>;
  proposedShowcaseItems?: Array<{
    kind: "homepage_hero" | "ad_creative" | "brand_visual";
    title: string;
    imageUrl?: string | null;
    signaturePhrase: string;
    visualCue: string;
    takeaway: string;
    sourceLabel: string;
    sourceUrl: string;
    evidenceRef: string;
    capturedAt?: string;
    inferred?: boolean;
  }>;
  citations: BrandingDraftCitation[];
}

export interface BrandingDraftRecord {
  id: string;
  projectId: string;
  brandId: string;
  status: "pending" | "accepted" | "rejected";
  sourceAgent: string;
  baseSnapshotFingerprint: string;
  proposed: BrandingDraftProposedPayload;
  citations: BrandingDraftCitation[];
  notes: string;
  revision: number;
  createdAt: string;
  reviewedAt: string | null;
  isStale?: boolean;
  conflictingLockedFields?: BrandProfileField[];
}

/* =========================================================================
 * Offers, Price Chart & Manual Captures / UX Flows DTOs
 * ========================================================================= */

export interface LinkedCampaignBadge {
  id: string;
  name: string;
  status: string;
}

export interface OfferRecord {
  id: string;
  projectId: string;
  brandId: string;
  title: string;
  category: string;
  priceSummary: string;
  conditions: string;
  welcomeBonus: string;
  targetInsight: string;
  sourceUrl: string | null;
  status: "active" | "draft" | "archived";
  lockedFields: string[];
  position: number;
  linkedCampaigns: LinkedCampaignBadge[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface PriceChartItemRecord {
  id: string;
  projectId: string;
  brandId: string;
  metricKey: string;
  metricLabel: string;
  valueText: string;
  notes: string;
  sourceUrl: string | null;
  updatedAt: string;
}

export type CaptureSection =
  "product_ux" | "offers_pricing" | "branding" | "campaigns" | "custom";

export const FLOW_CATEGORIES = [
  "onboarding",
  "card",
  "savings",
  "app_home",
  "kyc",
  "support",
  "other",
] as const;

export type FlowCategory = (typeof FLOW_CATEGORIES)[number];

export interface ManualCaptureRecord {
  id: string;
  projectId: string;
  brandId: string;
  section: string;
  slotKey: string;
  title: string;
  notes: string;
  fileName: string;
  storedRelPath: string;
  contentSha256: string | null;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  fileUrl: string;
  flowId: string | null;
  flowName: string | null;
  flowCategory: FlowCategory | null;
  stepOrder: number | null;
  stepCaption: string | null;
}

export interface UxFlowStep {
  captureId: string;
  stepOrder: number | null;
  stepCaption: string | null;
  title: string;
  notes: string;
  section: string;
  slotKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  fileUrl: string;
  createdAt: string;
}

export interface UxFlowSequence {
  flowId: string;
  flowName: string;
  flowCategory: FlowCategory;
  projectId: string;
  brandId: string;
  brandName: string;
  brandDomain: string;
  brandPosition: number;
  stepCount: number;
  updatedAt: string;
  steps: UxFlowStep[];
}

export interface ProjectFlowsResult {
  projectId: string;
  filters: {
    brandId: string | null;
    flowCategory: FlowCategory | null;
  };
  totalFlows: number;
  totalSteps: number;
  flows: UxFlowSequence[];
}

/* =========================================================================
 * Vault, Media Settings, API Keys & Workspace Invites DTOs
 * ========================================================================= */

export type VaultKeyVersion = 0 | 1;

export interface VaultSecretSummary {
  id: string;
  workspaceId: string;
  secretKey: string;
  provider: string;
  keyVersion: VaultKeyVersion;
  configured: boolean;
  hintLast4: string;
  fingerprintPrefix: string;
  lastVerifiedAt: string | null;
  updatedAt: string;
}

export interface VaultStatusResponse {
  workspaceId: string;
  vaultReady: boolean;
  keySource: string | null;
  keyError: string | null;
  keyErrorCode: string | null;
  setupInstructions: string;
  secrets: VaultSecretSummary[];
}

export const MEDIA_KINDS = ["image", "thumbnail", "video"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export const MEDIA_ASSET_STATUSES = ["cached", "failed", "skipped"] as const;
export type MediaAssetStatus = (typeof MEDIA_ASSET_STATUSES)[number];

export interface CachedMediaAssetRecord {
  id: string;
  workspaceId: string;
  contentSha256: string;
  sourceUrl: string;
  localRelPath: string;
  localUrl: string;
  mimeType: string;
  mediaKind: MediaKind;
  width: number | null;
  height: number | null;
  durationSec: number | null;
  sizeBytes: number;
  resolutionCap: string | null;
  status: MediaAssetStatus;
  refCount: number;
  createdAt: string;
}

export interface WorkspaceMediaSettingsRecord {
  workspaceId: string;
  channelVideoPolicies: Record<string, boolean>;
  maxCacheMb: number;
  reservedBytes: number;
  updatedAt: string;
}

export interface MediaCacheUsageStats {
  totalAssets: number;
  cachedAssets: number;
  failedAssets: number;
  skippedAssets: number;
  uniqueFiles: number;
  totalBytes: number;
  reservedBytes: number;
  totalMb: number;
  maxCacheMb: number;
  usagePct: number;
  byKind: {
    image: number;
    thumbnail: number;
    video: number;
  };
}

export interface MediaSettingsWithStats {
  settings: WorkspaceMediaSettingsRecord;
  stats: MediaCacheUsageStats;
}

export type MediaSettingsResponse = MediaSettingsWithStats;

export interface AgentApiKeySummary {
  id: string;
  workspaceId: string;
  userId: string;
  name: string;
  keyPrefix: string;
  scopes: AgentScope[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface IssueAgentApiKeyResponse {
  apiKey: AgentApiKeySummary;
  token: string;
}

export const INVITE_ROLES = ["editor", "viewer"] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];
export type InviteStatus = "pending" | "accepted" | "revoked" | "expired";

export interface WorkspaceInviteSummary {
  id: string;
  workspaceId: string;
  email: string;
  role: WorkspaceRole;
  invitedByUserId: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: InviteStatus;
}

export interface CreateWorkspaceInviteResponse {
  invite: WorkspaceInviteSummary;
  token: string;
  inviteUrl: string;
}

/* =========================================================================
 * Treg Paid Execution, Quote, Reconcile & Find Page ID DTOs
 * ========================================================================= */

export const ALLOWLISTED_TREG_ENDPOINT = "virloai.meta-ads.library.advertiser";
export const SCRAPECREATORS_TREG_ENDPOINT =
  "scrapecreators.v1-facebook-adlibrary-company-ads";
export const SCRAPECREATORS_GOOGLE_ADS_ENDPOINT =
  "scrapecreators.v1-google-company-ads";
export const SCRAPECREATORS_TIKTOK_ADS_ENDPOINT =
  "scrapecreators.v1-tiktok-ad-library-search";
export const ANYAPI_LINKEDIN_ADS_ENDPOINT = "anyapi.linkedin.ads_search";
export const HARVESTAPI_LINKEDIN_ADS_ENDPOINT =
  "harvestapi.linkedin.ads.search";

export const ALLOWLISTED_TREG_ENDPOINTS = [
  ALLOWLISTED_TREG_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
  SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
  SCRAPECREATORS_TIKTOK_ADS_ENDPOINT,
  ANYAPI_LINKEDIN_ADS_ENDPOINT,
  HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
] as const;

export type AllowlistedTregEndpoint =
  (typeof ALLOWLISTED_TREG_ENDPOINTS)[number];

export type PaidAttemptStatus =
  "reserved" | "dispatching" | "completed" | "uncertain" | "failed_not_charged";

export type PaidOperationStatus =
  "in_flight" | "completed" | "uncertain" | "failed_not_charged";

export type RunCostStatus = "free" | "confirmed" | "uncertain" | "not_charged";

export type OwnerUncertainResolution =
  "confirmed_charged" | "confirmed_not_charged";

export interface PaidResolutionAuditRecord {
  resolution: OwnerUncertainResolution;
  confirmedCostMicro: number;
  resolvedCostUsd: number;
  resolvedByUserId: string;
  actorRole: "owner";
  auditNote: string;
  resolvedAt: string;
}

export interface TregQuoteTargetBreakdown {
  brandId: string;
  brandName: string;
  domain: string;
  metaPageId: string;
  targetIdentifier: string;
  cached: boolean;
  deduplicatedTarget?: boolean;
  estimatedCostUsd: number;
}

export interface TregQuoteResult {
  approvalTokenId: string;
  workspaceId: string;
  projectId: string;
  endpoint: AllowlistedTregEndpoint;
  channel: CampaignChannel;
  inputsHash: string;
  inputsHashVersion: 2;
  credentialFingerprint: string;
  uncachedTargetsJson: string;
  unitPriceUsd: number;
  unitPriceMicro: number;
  cachedCalls: number;
  uncachedCalls: number;
  quotedTotalUsd: number;
  expiresAt: string;
  priceSourceUrl: string;
  targets: TregQuoteTargetBreakdown[];
}

export interface TregQuoteResponse {
  quote: TregQuoteResult;
}

export interface PaidBrandExecutionResult {
  brandId: string;
  brandName: string;
  status: string;
  cached: boolean;
  costUsd: number;
  costStatus: RunCostStatus;
  costSource: "provider_header" | "estimated_from_quote" | "cache" | "none";
  activeAdCount: number | null;
  adsReturned: number;
  truncated: boolean;
  error: string | null;
  operationKey?: string;
  attemptId?: string;
  attemptStatus?: PaidAttemptStatus;
  resolutionAudit?: PaidResolutionAuditRecord | null;
}

export interface PaidRunExecutionResult {
  runId: string;
  workspaceId: string;
  projectId: string;
  endpoint: AllowlistedTregEndpoint;
  channel: CampaignChannel;
  status: "queued" | "running" | "completed" | "failed";
  quotedCostUsd: number;
  actualCostUsd: number | null;
  costStatus: RunCostStatus;
  results: PaidBrandExecutionResult[];
}

export type TregRunOutcomeSummary = PaidRunExecutionResult;

export interface TregExecuteResponse {
  result: TregRunOutcomeSummary;
}

export interface ReconcilePaidAttemptResult {
  attemptId: string;
  workspaceId: string;
  operationKey: string;
  runId: string | null;
  previousStatus: PaidAttemptStatus;
  newStatus: PaidAttemptStatus;
  action:
    | "cancelled_pre_dispatch"
    | "marked_uncertain"
    | "noop_already_terminal"
    | "noop_not_stale";
  pgBossJobCancelled: boolean;
  cancelledSiblingAttemptIds: string[];
  runUpdated: boolean;
}

export interface ResolveUncertainPaidAttemptResult {
  attemptId: string;
  workspaceId: string;
  operationKey: string;
  previousStatus: "uncertain";
  newStatus: "completed" | "failed_not_charged";
  resolution: OwnerUncertainResolution;
  confirmedCostMicro: number;
  resolvedCostUsd: number;
  resolvedByUserId: string;
  auditNote: string;
  resolvedAt: string;
  auditRecord: PaidResolutionAuditRecord;
  antiReclaimCleared: boolean;
  runUpdated: boolean;
}

export interface TregReconcileResponse {
  result: ReconcilePaidAttemptResult | ResolveUncertainPaidAttemptResult;
}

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

export interface FindPageIdResponse {
  query: string;
  endpoint: string;
  candidates: MetaPageCandidate[];
  tregCallId: string | null;
}
