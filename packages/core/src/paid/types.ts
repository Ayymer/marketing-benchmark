import type PgBoss from "pg-boss";
import type { SafeFetchOptions } from "../net/safe-fetch.js";
import type { SafeFetchPort } from "../ports/index.js";
import type { CampaignChannel } from "../shared/campaign-taxonomy.js";
import type { ObservationRecord } from "../shared/types.js";
import type { VaultKeyProviderOptions } from "../vault/key-provider.js";
import {
  ALLOWLISTED_TREG_ENDPOINTS,
  type AllowlistedTregEndpoint,
  isAllowlistedTregEndpoint,
  TREG_ALLOWED_ORIGIN,
} from "./endpoints.js";

export const TREG_PAID_QUEUE_NAME = "treg.execute-paid" as const;
export const TREG_INPUTS_HASH_VERSION_V2 = 2 as const;
export const DEFAULT_APPROVAL_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_PAID_ATTEMPT_LEASE_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_TREG_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_PAID_JOB_EXPIRE_SECONDS = 300;
export const TREG_CALL_MAX_BYTES = 1_500_000;
export const MAX_SAMPLE_ADS = 100;
export const MAX_COMPLETE_AD_IDS = 5_000;

export type PaidAttemptStatus =
  "reserved" | "dispatching" | "completed" | "uncertain" | "failed_not_charged";

export type PaidOperationStatus =
  "in_flight" | "completed" | "uncertain" | "failed_not_charged";

export type RunCostStatus = "free" | "confirmed" | "uncertain" | "not_charged";

export type PaidErrorCode =
  | "ENDPOINT_NOT_ALLOWLISTED"
  | "PRICE_UNKNOWN"
  | "PRICE_CHANGED"
  | "TOKEN_NOT_CONFIGURED"
  | "APPROVAL_INVALID"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_CONSUMED"
  | "APPROVAL_VERSION_UNSUPPORTED"
  | "CREDENTIAL_CHANGED"
  | "DUPLICATE_IN_FLIGHT"
  | "UNCERTAIN_PENDING_RECONCILIATION"
  | "MISSING_META_PAGE_ID"
  | "PROJECT_NOT_FOUND"
  | "ENQUEUE_FAILED"
  | "ATTEMPT_NOT_FOUND"
  | "INVALID_RESOLUTION_STATE"
  | "FORBIDDEN"
  | "INVALID_TREG_PAYLOAD";

export class TregPolicyError extends Error {
  public readonly code: PaidErrorCode;
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: PaidErrorCode,
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TregPolicyError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export const PaidExecutionError = TregPolicyError;

export class InvalidTregPayloadError extends Error {
  public readonly code = "INVALID_TREG_PAYLOAD" as const;

  constructor(message: string) {
    super(message);
    this.name = "InvalidTregPayloadError";
  }
}

export function assertAllowlistedTregEndpoint(
  endpoint: string,
): asserts endpoint is AllowlistedTregEndpoint {
  if (!isAllowlistedTregEndpoint(endpoint)) {
    throw new TregPolicyError(
      "ENDPOINT_NOT_ALLOWLISTED",
      `Endpoint "${endpoint}" is not allowlisted. Permitted endpoints: ${ALLOWLISTED_TREG_ENDPOINTS.join(", ")}.`,
      403,
    );
  }
}

export function assertTregOriginUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.origin !== TREG_ALLOWED_ORIGIN || parsed.protocol !== "https:") {
    throw new TregPolicyError(
      "ENDPOINT_NOT_ALLOWLISTED",
      `Refusing Treg request to non-allowlisted origin "${parsed.origin}". Only "${TREG_ALLOWED_ORIGIN}" is permitted.`,
      403,
    );
  }
  return parsed;
}

export function usdToMicro(usd: number): number {
  return Math.round(usd * 1_000_000);
}

export function microToUsd(micro: number): number {
  return Number((micro / 1_000_000).toFixed(6));
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd === 0) return "$0.00";
  const fixed6 = usd.toFixed(6);
  const trimmed = fixed6.replace(/0+$/, "");
  const decimals = trimmed.split(".")[1] ?? "";
  if (decimals.length < 2) {
    return `$${usd.toFixed(2)}`;
  }
  return `$${trimmed}`;
}

export interface TregPriceQuote {
  endpoint: string;
  unitPriceUsd: number;
  unitPriceMicro?: number;
  pricingModel: "fixed_per_call";
  sourceUrl: string;
  verifiedAt: string;
}

export type TregPriceFetcher = (
  endpoint: string,
) => Promise<TregPriceQuote | null>;

export interface NormalizedTregTarget {
  brandId: string;
  brandName: string;
  domain: string;
  metaPageId: string;
  targetIdentifier: string;
  channel: CampaignChannel;
  country: string;
  cacheKey: string;
}

export interface DeduplicatedTregOperation {
  operationKey: string;
  metaPageId: string;
  targetIdentifier: string;
  channel: CampaignChannel;
  country: string;
  brands: NormalizedTregTarget[];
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
  inputsHashVersion: typeof TREG_INPUTS_HASH_VERSION_V2;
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

export interface ReservedAttemptSummary {
  attemptId: string;
  operationKey: string;
  metaPageId: string;
  targetIdentifier: string;
  country: string;
  channel: CampaignChannel;
  ownerGenerationToken: string;
  idempotencyKey: string;
  unitPriceMicro: number;
  credentialFingerprint: string;
  leaseExpiresAt: string;
  brands: NormalizedTregTarget[];
}

export interface TregPaidJobPayload {
  workspaceId: string;
  projectId: string;
  runId: string;
  approvalTokenId: string;
  endpoint: AllowlistedTregEndpoint;
  channel: CampaignChannel;
  quotedTotalUsd: number;
  unitPriceMicro: number;
  credentialFingerprint: string;
  cachedOperations: DeduplicatedTregOperation[];
  attempts: ReservedAttemptSummary[];
}

export interface EnqueuedPaidRunResult {
  runId: string;
  jobId: string;
  status: "queued";
  workspaceId: string;
  projectId: string;
  approvalTokenId: string;
  endpoint: AllowlistedTregEndpoint;
  channel: CampaignChannel;
  quotedCostUsd: number;
  costStatus: RunCostStatus;
  attempts: ReservedAttemptSummary[];
  jobPayload: TregPaidJobPayload;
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

export interface PaidAttemptExecutionOutcome {
  attemptId: string;
  operationKey: string;
  outcome:
    | "completed"
    | "cached_pre_dispatch"
    | "aborted_pre_dispatch"
    | "skipped_guard_failed"
    | "failed_not_charged"
    | "uncertain";
  /** True whenever this worker lost authority/lease/job-state; callers MUST immediately stop processing further targets (P0.2). */
  stopExecution: boolean;
  httpDispatched: boolean;
  costStatus: RunCostStatus;
  costUsd: number;
  costSource: "provider_header" | "estimated_from_quote" | "cache" | "none";
  reason?: string;
  brandResults: PaidBrandExecutionResult[];
}

export type ExecutePaidAttemptResult = PaidAttemptExecutionOutcome;

export interface TregPaidTransportRequest {
  url: string;
  method: "GET";
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
}

export interface TregPaidTransportResponse {
  ok: boolean;
  status: number;
  headers: Record<string, string>;
  text: string;
  latencyMs: number;
  truncated: boolean;
  isBinary: boolean;
  error?: string;
}

export interface TregPaidTransport {
  callTreg(
    request: TregPaidTransportRequest,
  ): Promise<TregPaidTransportResponse>;
}

/**
 * Minimal typed subset of `pg-boss@10.4.2` required for transactional enqueue,
 * atomic queued-job cancellation, and pre-dispatch job state inspection.
 * Satisfied directly by real `PgBoss` instances.
 */
export interface PaidBossProducer {
  createQueue?(name: string, options?: PgBoss.Queue): Promise<void>;
  send(
    name: string,
    data: object,
    options: PgBoss.SendOptions,
  ): Promise<string | null>;
  cancel(
    name: string,
    id: string,
    options?: PgBoss.ConnectionOptions,
  ): Promise<void>;
  getJobById?<T>(
    name: string,
    id: string,
    options?: PgBoss.ConnectionOptions & { includeArchive: boolean },
  ): Promise<PgBoss.JobWithMetadata<T> | null>;
}

export interface PaidExecutionHooks {
  /** Invoked inside enqueue tx right before `boss.send(...)`. */
  beforeBossSend?: (ctx: {
    runId: string;
    approvalTokenId: string;
    operationKeys: string[];
  }) => Promise<void> | void;
  /** Invoked inside enqueue tx AFTER `boss.send(..., { db: txAdapter })` inserts the job, BEFORE `COMMIT`. */
  afterBossSendBeforeCommit?: (ctx: {
    runId: string;
    jobId: string;
    approvalTokenId: string;
    operationKeys: string[];
  }) => Promise<void> | void;
  /** Invoked inside worker `dispatching` tx right after acquiring `FOR UPDATE` locks (before updating/committing `dispatching`). */
  afterLockInDispatch?: (ctx: {
    attemptId: string;
    operationKey: string;
    runId: string;
  }) => Promise<void> | void;
  /** Invoked AFTER `dispatching` (`dispatched_at IS NOT NULL`) commits, BEFORE HTTP call. */
  afterDispatchCommitBeforeHttp?: (ctx: {
    attemptId: string;
    operationKey: string;
    runId: string;
    leaseExpiresAt: Date;
  }) => Promise<void> | void;
  /** Invoked AFTER external HTTP call returns, BEFORE post-success DB commit. */
  afterHttpBeforePostCommit?: (ctx: {
    attemptId: string;
    operationKey: string;
    runId: string;
    response: TregPaidTransportResponse;
  }) => Promise<void> | void;
  /** Invoked inside reconciler tx right after acquiring `FOR UPDATE` locks. */
  afterLockInReconcile?: (ctx: {
    attemptId: string;
    operationKey: string;
    runId: string | null;
  }) => Promise<void> | void;
}

export interface PaidServiceBaseDeps {
  vaultOptions?: VaultKeyProviderOptions;
  priceFetcher?: TregPriceFetcher;
  safeFetch?: SafeFetchPort;
  fetchOptions?: SafeFetchOptions;
  now?: () => Date;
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

export interface ReconcileStalePaidAttemptsResult {
  inspectedCount: number;
  cancelledPreDispatchCount: number;
  markedUncertainCount: number;
  noopCount: number;
  recoveredOrphanRunsCount: number;
  recoveredOrphanRunIds: string[];
  results: ReconcilePaidAttemptResult[];
}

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

export interface ResolveUncertainPaidAttemptInput {
  attemptId: string;
  resolution: OwnerUncertainResolution;
  /**
   * Required explicit non-negative safe integer micro-USD billed amount when
   * `resolution === "confirmed_charged"`. Must be omitted or `0` when
   * `resolution === "confirmed_not_charged"`.
   */
  confirmedCostMicro?: number;
  resolvedByUserId: string;
  actorRole: "owner" | "editor" | "viewer" | string;
  auditNote: string;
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

export interface PaidRunDetailResponse {
  run: {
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
  };
  observations: ObservationRecord[];
  result: PaidRunExecutionResult;
}
