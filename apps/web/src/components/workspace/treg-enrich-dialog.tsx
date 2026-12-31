import { Dialog } from "@base-ui/react/dialog";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  type AllowlistedTregEndpoint,
  type BrandInput,
  formatUsd,
  getStatusDisplay,
  type PaidBrandExecutionResult,
  type PaidRunDetailResponse,
  type PaidRunExecutionResult,
  type ReconcilePaidAttemptResult,
  type ResolveUncertainPaidAttemptResult,
  type RunCostStatus,
  type RunDetailResponse,
  SCRAPECREATORS_TREG_ENDPOINT,
  type TregExecuteResponse,
  type TregQuoteResponse,
  type TregQuoteResult,
  type TregReconcileResponse,
} from "@perca/core/shared";
import { type QueryClient, QueryClientContext } from "@tanstack/react-query";
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Coins,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import * as React from "react";
import {
  type RunEventsConnectionState,
  type RunEventsTerminalEvent,
  useRunEvents,
} from "../../hooks/use-run-events";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../lib/api-client";
import { queryKeys } from "../../lib/query-keys";
import {
  NotraButton,
  NotraProgress,
  NotraSpinner,
  NotraStatusBadge,
} from "../notra/primitives";
import {
  buildTregSessionScopeKey,
  clearAllPersistedTregRuns,
  getTregSessionEpoch,
  inFlightTregExecutesByScope,
  notifyTregExecuteScope,
  persistedTregRunsByScope,
  subscribeTregExecuteScope,
} from "./treg-session-store";

export { clearAllPersistedTregRuns };

export interface TregImportBannerSummary {
  tone: "success" | "partial" | "error";
  title: string;
  okCount: number;
  failedCount: number;
  missingCount: number;
  uncertainCount: number;
  totalCount: number;
  coverageUnverified: boolean;
}

function isBrandUncertain(r: PaidBrandExecutionResult): boolean {
  return r.costStatus === "uncertain" || r.attemptStatus === "uncertain";
}

function hasAnyUncertainOutcome(result: PaidRunExecutionResult): boolean {
  return (
    result.costStatus === "uncertain" || result.results.some(isBrandUncertain)
  );
}

/**
 * P0.6: Parses a strict non-negative USD decimal string (up to 6 fractional digits)
 * into an exact safe integer number of microdollars (`>= 0`), or `null` if invalid.
 */
export function parseUsdToMicro(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(trimmed)) {
    return null;
  }
  const [intStr = "0", fracStr = ""] = trimmed.split(".");
  const paddedFrac = fracStr.padEnd(6, "0");
  const intVal = Number(intStr);
  const fracVal = Number(paddedFrac);
  if (!Number.isSafeInteger(intVal) || !Number.isSafeInteger(fracVal)) {
    return null;
  }
  const micro = intVal * 1_000_000 + fracVal;
  if (!Number.isSafeInteger(micro) || micro < 0) {
    return null;
  }
  return micro;
}

/**
 * P0.8 / Round 2 P0.4: Derives an honest completion banner strictly from
 * per-brand execution statuses, billing statuses, overall run status (`failed`),
 * AND approved target coverage.
 *
 * When `expectedBrandIds === null` (e.g. resumed strictly by bare `activeRunId`
 * after a reload without approved target list), target coverage is treated as
 * UNVERIFIED so a partial run can NEVER display green "Import Complete".
 */
export function summarizeTregImportOutcome(
  execResult: Pick<PaidRunExecutionResult, "results" | "costStatus"> & {
    status?: PaidRunExecutionResult["status"];
  },
  expectedBrandIds?: readonly string[] | null,
): TregImportBannerSummary {
  const results = Array.isArray(execResult.results) ? execResult.results : [];
  const returnedBrandIds = new Set(results.map((r) => r.brandId));
  const coverageUnverified = expectedBrandIds === null;
  const uniqueExpected =
    Array.isArray(expectedBrandIds) && expectedBrandIds.length > 0
      ? [...new Set(expectedBrandIds.filter(Boolean))]
      : [];
  const missingCount = uniqueExpected.filter(
    (id) => !returnedBrandIds.has(id),
  ).length;
  const totalCount = results.length + missingCount;
  const okCount = results.filter((r) => r.status === "ok").length;
  const failedCount = results.length - okCount;
  const uncertainCount = results.filter(isBrandUncertain).length;
  const hasUncertain =
    execResult.costStatus === "uncertain" || uncertainCount > 0;
  const runFailed = execResult.status === "failed";

  if (totalCount === 0 || okCount === 0) {
    return {
      tone: "error",
      title: hasUncertain
        ? "Import Incomplete — Billing Pending Check"
        : execResult.costStatus === "not_charged"
          ? "Import Failed — Not Charged ($0.00)"
          : "Import Failed",
      okCount,
      failedCount,
      missingCount,
      uncertainCount,
      totalCount,
      coverageUnverified,
    };
  }

  if (
    failedCount > 0 ||
    missingCount > 0 ||
    hasUncertain ||
    runFailed ||
    coverageUnverified
  ) {
    if (hasUncertain) {
      return {
        tone: "partial",
        title: `Import Incomplete — Billing Pending Check (${okCount}/${totalCount} succeeded)`,
        okCount,
        failedCount,
        missingCount,
        uncertainCount,
        totalCount,
        coverageUnverified,
      };
    }
    if (missingCount > 0) {
      return {
        tone: "partial",
        title: `Import Incomplete (${okCount}/${totalCount} succeeded · ${missingCount} missing outcome)`,
        okCount,
        failedCount,
        missingCount,
        uncertainCount,
        totalCount,
        coverageUnverified,
      };
    }
    if (runFailed && failedCount === 0) {
      return {
        tone: "partial",
        title: `Import Run Failed (${okCount}/${totalCount} succeeded)`,
        okCount,
        failedCount,
        missingCount,
        uncertainCount,
        totalCount,
        coverageUnverified,
      };
    }
    if (failedCount > 0) {
      return {
        tone: "partial",
        title: `Import Partially Completed (${okCount}/${totalCount} succeeded)`,
        okCount,
        failedCount,
        missingCount,
        uncertainCount,
        totalCount,
        coverageUnverified,
      };
    }
    return {
      tone: "partial",
      title: `Import Finished — Target Coverage Unverified (${okCount} recorded)`,
      okCount,
      failedCount,
      missingCount,
      uncertainCount,
      totalCount,
      coverageUnverified: true,
    };
  }

  return {
    tone: "success",
    title: "Import Complete",
    okCount,
    failedCount,
    missingCount,
    uncertainCount,
    totalCount,
    coverageUnverified: false,
  };
}

function isPaidRunDetailResponse(
  detail: RunDetailResponse | undefined,
): detail is PaidRunDetailResponse {
  return Boolean(detail && "result" in detail && detail.result);
}

function isTerminalRunStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed";
}

function isResolveResult(
  res: ReconcilePaidAttemptResult | ResolveUncertainPaidAttemptResult,
): res is ResolveUncertainPaidAttemptResult {
  return "resolution" in res && typeof res.resolution === "string";
}

/**
 * Round 2 P0.3: Strict identity verification for GET, cache, and SSE run payloads
 * so Project A's run ID carried into Project B within the same workspace can NEVER
 * display A's billing in B or persist under B's scope key!
 */
interface ExpectedRunIdentity {
  workspaceId: string;
  projectId: string;
  runId: string;
}

function isMatchingPaidRunResult(
  result: PaidRunExecutionResult | null | undefined,
  expected: ExpectedRunIdentity,
): result is PaidRunExecutionResult {
  if (!result) return false;
  return (
    result.runId === expected.runId &&
    result.projectId === expected.projectId &&
    result.workspaceId.trim() === expected.workspaceId
  );
}

function isMatchingPaidRunDetail(
  detail: RunDetailResponse | null | undefined,
  expected: ExpectedRunIdentity,
): detail is PaidRunDetailResponse {
  if (!detail) return false;
  if (detail.run.id !== expected.runId) return false;
  if (detail.run.layerScope !== "layer2_treg") return false;
  if (detail.run.projectId !== expected.projectId) return false;
  if (!isPaidRunDetailResponse(detail)) return false;
  return isMatchingPaidRunResult(detail.result, expected);
}

function isMismatchedRunDetail(
  detail: RunDetailResponse | null | undefined,
  expected: ExpectedRunIdentity,
): boolean {
  if (!detail?.run) return false;
  if (detail.run.id !== expected.runId) return true;
  if (detail.run.layerScope !== "layer2_treg") return true;
  if (detail.run.projectId !== expected.projectId) return true;
  if (isPaidRunDetailResponse(detail)) {
    if (
      detail.result.projectId !== expected.projectId ||
      detail.result.workspaceId.trim() !== expected.workspaceId ||
      detail.result.runId !== expected.runId
    ) {
      return true;
    }
  }
  return false;
}

function getDetailRevision(
  detail: RunDetailResponse | null | undefined,
): number | null {
  const rev = detail?.run?.revision;
  return typeof rev === "number" && Number.isFinite(rev) ? rev : null;
}

function isDetailTerminal(
  detail: RunDetailResponse | null | undefined,
): boolean {
  if (!detail?.run) return false;
  if (isTerminalRunStatus(detail.run.status)) return true;
  if (
    isPaidRunDetailResponse(detail) &&
    isTerminalRunStatus(detail.result.status)
  ) {
    return true;
  }
  return false;
}

type MonotonicCacheUpsertResult =
  | { status: "applied"; detail: PaidRunDetailResponse }
  | { status: "kept_newer_paid_cache"; detail: PaidRunDetailResponse }
  | { status: "skipped_stale_vs_non_paid_cache" };

/**
 * Monotonic revision + terminal-status guard before writing any fetched run
 * detail into `QueryClient`. If `QueryClient` already holds a strictly newer
 * revision (or same revision with terminal precedence, or same-revision resolved
 * outcome over uncertain), DO NOT overwrite `QueryClient`; return the winning
 * cached detail so UI and persisted state stay monotonically consistent!
 */
function upsertMonotonicPaidRunDetail(
  queryClient: QueryClient | undefined,
  workspaceId: string,
  runId: string,
  expected: ExpectedRunIdentity,
  fetched: PaidRunDetailResponse,
): MonotonicCacheUpsertResult {
  if (!queryClient) {
    return { status: "applied", detail: fetched };
  }
  const runKey = queryKeys.runs.detail(workspaceId, runId);
  const cached = queryClient.getQueryData<RunDetailResponse>(runKey);

  if (cached && !isMismatchedRunDetail(cached, expected)) {
    const cachedRev = getDetailRevision(cached);
    const fetchedRev = getDetailRevision(fetched);
    const cachedIsPaid = isMatchingPaidRunDetail(cached, expected);
    const cachedRunTerminal = isTerminalRunStatus(cached.run.status);
    const fetchedRunTerminal = isTerminalRunStatus(fetched.run.status);
    const cachedHasTerminalResult =
      cachedIsPaid && isTerminalRunStatus(cached.result.status);
    const fetchedHasTerminalResult = isTerminalRunStatus(fetched.result.status);

    const cachedWinsByRev =
      cachedRev !== null && fetchedRev !== null && cachedRev > fetchedRev;
    const cachedWinsByTerminal =
      (cachedRev === null || fetchedRev === null || cachedRev === fetchedRev) &&
      ((cachedHasTerminalResult && !fetchedHasTerminalResult) ||
        (!cachedIsPaid && cachedRunTerminal && !fetchedRunTerminal));
    const cachedWinsByResolution =
      cachedHasTerminalResult &&
      fetchedHasTerminalResult &&
      cachedRev !== null &&
      fetchedRev !== null &&
      cachedRev === fetchedRev &&
      !hasAnyUncertainOutcome(cached.result) &&
      hasAnyUncertainOutcome(fetched.result);

    if (cachedWinsByRev || cachedWinsByTerminal || cachedWinsByResolution) {
      if (cachedIsPaid) {
        return { status: "kept_newer_paid_cache", detail: cached };
      }
      return { status: "skipped_stale_vs_non_paid_cache" };
    }
  }

  queryClient.setQueryData<PaidRunDetailResponse>(runKey, fetched);
  return { status: "applied", detail: fetched };
}

function isDraftStillReconcilable(
  draft: ReconcileDraftState | null,
  result: PaidRunExecutionResult | null | undefined,
): boolean {
  if (!draft || !result) return false;
  return result.results.some(
    (item) =>
      item.brandId === draft.brandId &&
      (item.attemptId?.trim() ?? "") === draft.attemptId &&
      item.costStatus === "uncertain",
  );
}

function resolveConcreteWorkspaceId(
  workspaceId: string | null | undefined,
): string | null {
  if (workspaceId !== undefined) {
    const trimmed = workspaceId?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }
  return getActiveWorkspaceId()?.trim() || null;
}

export function resetPersistedTregRunsForTest(): void {
  clearAllPersistedTregRuns();
}

function computeProgressPercent(
  detail: RunDetailResponse | undefined,
  fallbackStatus: string,
): { percent: number; label: string; detailText: string } {
  const progress = detail?.run?.progress as
    | {
        totalTasks?: number;
        completedTasks?: number;
        currentBrand?: string;
        currentStep?: string;
      }
    | undefined;
  const total =
    typeof progress?.totalTasks === "number" && progress.totalTasks > 0
      ? progress.totalTasks
      : 0;
  const completed =
    typeof progress?.completedTasks === "number" && progress.completedTasks >= 0
      ? progress.completedTasks
      : 0;
  const status = detail?.run?.status || fallbackStatus;

  if (total > 0) {
    const pct = Math.min(100, Math.round((completed / total) * 100));
    const label = progress?.currentBrand
      ? `Processing ${progress.currentBrand}`
      : progress?.currentStep || "Running Treg enrichment";
    return {
      percent: status === "queued" ? Math.max(5, pct) : Math.max(15, pct),
      label,
      detailText: `${completed}/${total} brands`,
    };
  }

  return {
    percent: status === "running" ? 45 : 15,
    label:
      status === "running"
        ? "Executing metered Treg lookups..."
        : "Queued for worker execution...",
    detailText: status,
  };
}

interface TregRunEventSubscriberProps {
  workspaceId: string;
  runId: string;
  projectId: string;
  fetch?: typeof globalThis.fetch;
  onStateChange: (
    connectionState: RunEventsConnectionState,
    lastError: string | null,
    cachedDetail: RunDetailResponse | undefined,
  ) => void;
  onTerminal: (event: RunEventsTerminalEvent) => void;
}

/**
 * Isolated SSE subscriber mounted ONLY while a queued/running 202 paid run is
 * active inside a `QueryClientProvider`.
 */
function TregRunEventSubscriber({
  workspaceId,
  runId,
  projectId,
  fetch: customFetch,
  onStateChange,
  onTerminal,
}: TregRunEventSubscriberProps) {
  const queryClient = React.useContext(QueryClientContext);
  const { connectionState, lastError } = useRunEvents({
    workspaceId,
    runId,
    projectId,
    enabled: true,
    onTerminal,
    fetch: customFetch,
  });

  const onStateChangeRef = React.useRef(onStateChange);
  onStateChangeRef.current = onStateChange;

  React.useEffect(() => {
    if (!queryClient) return;
    const runKey = queryKeys.runs.detail(workspaceId, runId);
    const emit = () => {
      const cached = queryClient.getQueryData<RunDetailResponse>(runKey);
      onStateChangeRef.current(connectionState, lastError, cached);
    };
    emit();

    const unsub = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      if (
        key.length === runKey.length &&
        key.every((part: unknown, idx: number) => part === runKey[idx])
      ) {
        emit();
      }
    });
    return unsub;
  }, [queryClient, workspaceId, runId, connectionState, lastError]);

  return null;
}

type ReconcileChoice =
  "confirmed_charged" | "confirmed_not_charged" | "still_uncertain";

interface ReconcileDraftState {
  brandId: string;
  attemptId: string;
  operationKey?: string;
  choice: ReconcileChoice;
  auditNote: string;
  confirmedCostUsd: string;
  confirmedCheckbox: boolean;
}

export interface TregEnrichDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId?: string | null;
  projectId: string;
  brands: BrandInput[];
  defaultBrandId?: string | null;
  /** P0.4: Optional parent-managed run ID to resume without re-approving paid execution. */
  activeRunId?: string | null;
  /** Round 2 P0.4: Optional approved brand IDs persisted by parent alongside `activeRunId`. */
  activeRunApprovedBrandIds?: readonly string[] | null;
  /** P0.4: Called when a 202 queued run is enqueued so the parent can track/hand off `runId` and `approvedBrandIds`. */
  onRunQueued?: (run: {
    runId: string;
    workspaceId: string;
    projectId: string;
    approvedBrandIds: string[];
    result: PaidRunExecutionResult;
  }) => void;
  /** P0.4: Called when a finished non-uncertain run is explicitly cleared/dismissed (or mismatched). */
  onRunCleared?: (runId: string) => void;
  /** Default-deny: must be explicitly `true` (owner) to quote, execute, or reconcile paid Treg calls. */
  isOwner?: boolean;
  /** Optional authenticated user ID binding client handoff records to the active owner session (P1-Sec.2). */
  userId?: string | null;
  /** Optional monotonic auth session generation binding client handoff records to session lifetime (P1-Sec.2). */
  sessionGeneration?: number | null;
  vaultReady: boolean;
  tregConfigured: boolean;
  devMode?: boolean;
  onOpenSettings: () => void;
  onCompleted?: () => Promise<void> | void;
  /** Optional fetch override for tests. */
  fetch?: typeof globalThis.fetch;
}

export function TregEnrichDialog({
  open,
  onOpenChange,
  workspaceId,
  projectId,
  brands,
  defaultBrandId,
  activeRunId: externalActiveRunId,
  activeRunApprovedBrandIds,
  onRunQueued,
  onRunCleared,
  isOwner = false,
  userId,
  sessionGeneration,
  vaultReady,
  tregConfigured,
  devMode = false,
  onOpenSettings,
  onCompleted,
  fetch: customFetch,
}: TregEnrichDialogProps) {
  const queryClient = React.useContext(QueryClientContext);
  const resolvedWorkspaceId = resolveConcreteWorkspaceId(workspaceId);
  const hasExplicitIdentity =
    userId !== undefined || sessionGeneration !== undefined;
  const sessionIdentityKey = hasExplicitIdentity
    ? `${userId?.trim() || "__anon__"}::${typeof sessionGeneration === "number" && Number.isSafeInteger(sessionGeneration) ? sessionGeneration : 0}`
    : "__default__";
  const runScopeKey = resolvedWorkspaceId
    ? buildTregSessionScopeKey(
        sessionIdentityKey,
        resolvedWorkspaceId,
        projectId,
      )
    : null;

  const pinnedBrands = React.useMemo(
    () => brands.filter((b) => Boolean(b.overrides.metaPageId?.trim())),
    [brands],
  );

  const [selectedIds, setSelectedIds] = React.useState<string[]>([]);
  const [selectedEndpoint, setSelectedEndpoint] =
    React.useState<AllowlistedTregEndpoint>(SCRAPECREATORS_TREG_ENDPOINT);
  const [quote, setQuote] = React.useState<TregQuoteResult | null>(null);
  // `null` explicitly represents unknown/unverified approved target coverage (Round 2 P0.4).
  const [approvedBrandIds, setApprovedBrandIds] = React.useState<
    string[] | null
  >([]);
  const [execResult, setExecResult] =
    React.useState<PaidRunExecutionResult | null>(null);
  const [activeRun, setActiveRun] = React.useState<{
    runId: string;
    initialResult: PaidRunExecutionResult;
    /** Round 4 P0.1: Only verified runs may be persisted to `persistedTregRunsByScope` on close. */
    verified: boolean;
  } | null>(null);
  const [submittingExecute, setSubmittingExecute] = React.useState<boolean>(
    () => Boolean(runScopeKey && inFlightTregExecutesByScope.has(runScopeKey)),
  );
  const [liveRunDetail, setLiveRunDetail] = React.useState<
    RunDetailResponse | undefined
  >(undefined);
  const [sseState, setSseState] =
    React.useState<RunEventsConnectionState>("idle");
  const [sseError, setSseError] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [revalidating, setRevalidating] = React.useState(false);

  // Reconcile state (owner-only explicit confirmation for `uncertain` attempts)
  const [reconcileDraft, setReconcileDraft] =
    React.useState<ReconcileDraftState | null>(null);
  const [reconcilingBrandId, setReconcilingBrandId] = React.useState<
    string | null
  >(null);
  const [reconcileNotice, setReconcileNotice] = React.useState<
    Record<string, string>
  >({});

  const normalizedExternalActiveRunId = externalActiveRunId?.trim() || "";
  const normalizedExternalApprovedIds =
    Array.isArray(activeRunApprovedBrandIds) &&
    activeRunApprovedBrandIds.length > 0
      ? activeRunApprovedBrandIds
      : null;
  const externalApprovedIdsValueKey = normalizedExternalApprovedIds
    ? normalizedExternalApprovedIds.join("\u0000")
    : "__none__";

  const requestGenRef = React.useRef(0);
  const isMountedRef = React.useRef(true);
  const inFlightRef = React.useRef(false);
  const abortControllerRef = React.useRef<AbortController | null>(null);
  // Round 4 P0.2: Decouple once-only onCompleted firing from authoritative terminal result updates!
  const completedCallbackFiredRunIdRef = React.useRef<string | null>(null);
  const appliedRunRevisionRef = React.useRef<{
    runId: string;
    revision: number | null;
    hasUncertain: boolean;
  } | null>(null);
  const activeRunRef = React.useRef(activeRun);
  activeRunRef.current = activeRun;
  const execResultRef = React.useRef(execResult);
  execResultRef.current = execResult;
  const pinnedBrandsRef = React.useRef(pinnedBrands);
  pinnedBrandsRef.current = pinnedBrands;
  const externalApprovedIdsRef = React.useRef<readonly string[] | null>(
    normalizedExternalApprovedIds,
  );
  externalApprovedIdsRef.current = normalizedExternalApprovedIds;
  const approvedBrandIdsRef = React.useRef<string[] | null>(approvedBrandIds);
  approvedBrandIdsRef.current = approvedBrandIds;
  const onCompletedRef = React.useRef(onCompleted);
  onCompletedRef.current = onCompleted;
  const onRunQueuedRef = React.useRef(onRunQueued);
  onRunQueuedRef.current = onRunQueued;
  const onRunClearedRef = React.useRef(onRunCleared);
  onRunClearedRef.current = onRunCleared;

  const rejectMismatchedResumedRun = React.useCallback(
    (
      badRunId: string,
      capturedGen: number,
      reason = "Ignored mismatched run ID that does not belong to this project.",
    ) => {
      if (runScopeKey) {
        const existing = persistedTregRunsByScope.get(runScopeKey);
        if (existing?.runId === badRunId) {
          persistedTregRunsByScope.delete(runScopeKey);
        }
      }
      onRunClearedRef.current?.(badRunId);
      if (!isMountedRef.current || requestGenRef.current !== capturedGen) {
        return;
      }
      completedCallbackFiredRunIdRef.current = null;
      appliedRunRevisionRef.current = null;
      setActiveRun(null);
      setExecResult(null);
      setLiveRunDetail(undefined);
      setSseState("idle");
      setSseError(null);
      setLoading(false);
      setRevalidating(false);
      inFlightRef.current = false;
      setError(reason);
    },
    [runScopeKey],
  );

  /**
   * Round 4 P0.2: Applies a matching terminal result to displayed UI state AND
   * `persistedTregRunsByScope` independently of the once-only `onCompleted`
   * callback guard, so a delayed authoritative GET showing another owner's
   * resolution ALWAYS supersedes a preseeded uncertain cache entry!
   */
  const finalizeRunResult = React.useCallback(
    async (
      finalResult: PaidRunExecutionResult,
      capturedGen: number,
      targetWorkspaceId: string,
      targetProjectId: string,
      incomingRevision: number | null = null,
    ): Promise<void> => {
      // Round 2 P0.3: Strict workspace + project identity check before persisting or displaying!
      if (
        finalResult.workspaceId.trim() !== targetWorkspaceId ||
        finalResult.projectId !== targetProjectId
      ) {
        rejectMismatchedResumedRun(finalResult.runId, capturedGen);
        return;
      }

      // Never regress to a strictly older revision or from resolved back to uncertain at the same revision.
      const stillUncertain = hasAnyUncertainOutcome(finalResult);
      const prevApplied = appliedRunRevisionRef.current;
      if (prevApplied && prevApplied.runId === finalResult.runId) {
        if (
          incomingRevision !== null &&
          prevApplied.revision !== null &&
          incomingRevision < prevApplied.revision
        ) {
          return;
        }
        if (
          incomingRevision !== null &&
          prevApplied.revision !== null &&
          incomingRevision === prevApplied.revision &&
          !prevApplied.hasUncertain &&
          stillUncertain
        ) {
          return;
        }
      }
      appliedRunRevisionRef.current = {
        runId: finalResult.runId,
        revision:
          incomingRevision !== null
            ? incomingRevision
            : prevApplied?.runId === finalResult.runId
              ? prevApplied.revision
              : null,
        hasUncertain: stillUncertain,
      };

      const targetScopeKey = buildTregSessionScopeKey(
        sessionIdentityKey,
        targetWorkspaceId,
        targetProjectId,
      );
      if (stillUncertain) {
        // Keep unresolved uncertain outcomes resumable on reopen (P0.4).
        persistedTregRunsByScope.set(targetScopeKey, {
          runId: finalResult.runId,
          workspaceId: targetWorkspaceId,
          projectId: targetProjectId,
          initialResult: finalResult,
          approvedBrandIds: approvedBrandIdsRef.current,
          terminalResult: finalResult,
        });
      } else {
        persistedTregRunsByScope.delete(targetScopeKey);
        if (isMountedRef.current && requestGenRef.current === capturedGen) {
          execResultRef.current = finalResult;
        }
        onRunClearedRef.current?.(finalResult.runId);
      }

      if (!isMountedRef.current || requestGenRef.current !== capturedGen) {
        return;
      }
      execResultRef.current = finalResult;
      setActiveRun(null);
      setExecResult(finalResult);
      setReconcileDraft((prev) =>
        isDraftStillReconcilable(prev, finalResult) ? prev : null,
      );
      setError(null);
      setLoading(false);
      setRevalidating(false);
      inFlightRef.current = false;

      if (completedCallbackFiredRunIdRef.current !== finalResult.runId) {
        completedCallbackFiredRunIdRef.current = finalResult.runId;
        await onCompletedRef.current?.();
      }
    },
    [rejectMismatchedResumedRun, sessionIdentityKey],
  );

  /**
   * P0.5 + Round 2 P0.3 + Round 4 P0.2: Unified terminal finalizer with strict
   * workspace/project/layerScope verification. Always applies fresh matching
   * terminal details while keeping `onCompleted` strictly once-only per runId.
   */
  const resolveAndFinalizeTerminalRun = React.useCallback(
    async (
      targetRunId: string,
      targetWorkspaceId: string,
      candidateDetail?: RunDetailResponse | null,
      candidateResult?: PaidRunExecutionResult | null,
      candidateRevision?: number | null,
    ): Promise<void> => {
      const expected: ExpectedRunIdentity = {
        workspaceId: targetWorkspaceId,
        projectId,
        runId: targetRunId,
      };
      const capturedGen = requestGenRef.current;

      if (candidateDetail && isMismatchedRunDetail(candidateDetail, expected)) {
        rejectMismatchedResumedRun(targetRunId, capturedGen);
        return;
      }
      if (
        candidateResult &&
        !isMatchingPaidRunResult(candidateResult, expected)
      ) {
        rejectMismatchedResumedRun(targetRunId, capturedGen);
        return;
      }

      const cachedDetail = queryClient?.getQueryData<RunDetailResponse>(
        queryKeys.runs.detail(targetWorkspaceId, targetRunId),
      );
      const candidateRev =
        typeof candidateRevision === "number" &&
        Number.isFinite(candidateRevision)
          ? candidateRevision
          : (getDetailRevision(candidateDetail) ??
            (isMatchingPaidRunDetail(cachedDetail, expected)
              ? getDetailRevision(cachedDetail)
              : null));

      // 1. Prefer explicit matching terminal result when present.
      if (
        candidateResult &&
        isMatchingPaidRunResult(candidateResult, expected) &&
        isTerminalRunStatus(candidateResult.status)
      ) {
        await finalizeRunResult(
          candidateResult,
          capturedGen,
          targetWorkspaceId,
          projectId,
          candidateRev,
        );
        return;
      }

      // 2. Check candidateDetail or TanStack Query cache for a matching terminal PaidRunDetailResponse.
      const detailToInspect = candidateDetail ?? cachedDetail;
      if (detailToInspect && isMismatchedRunDetail(detailToInspect, expected)) {
        rejectMismatchedResumedRun(targetRunId, capturedGen);
        return;
      }
      if (
        isMatchingPaidRunDetail(detailToInspect, expected) &&
        isTerminalRunStatus(detailToInspect.result.status)
      ) {
        await finalizeRunResult(
          detailToInspect.result,
          capturedGen,
          targetWorkspaceId,
          projectId,
          getDetailRevision(detailToInspect),
        );
        return;
      }

      // Avoid issuing redundant fallback GETs if we already finalized this runId from a fallback GET.
      if (completedCallbackFiredRunIdRef.current === targetRunId) {
        return;
      }

      // 3. Fallback: fetch authoritative GET /api/runs/:id and verify identity strictly!
      const controller = new AbortController();
      abortControllerRef.current?.abort();
      abortControllerRef.current = controller;
      try {
        const detail = await apiFetchJson<RunDetailResponse>(
          `/api/runs/${encodeURIComponent(targetRunId)}`,
          {
            method: "GET",
            workspaceId: targetWorkspaceId,
            signal: controller.signal,
            fetch: customFetch,
          },
        );
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          requestGenRef.current !== capturedGen
        ) {
          return;
        }
        if (!isMatchingPaidRunDetail(detail, expected)) {
          rejectMismatchedResumedRun(targetRunId, capturedGen);
          return;
        }
        const upsert = upsertMonotonicPaidRunDetail(
          queryClient,
          targetWorkspaceId,
          targetRunId,
          expected,
          detail,
        );
        if (upsert.status === "skipped_stale_vs_non_paid_cache") {
          return;
        }
        const winningDetail = upsert.detail;
        await finalizeRunResult(
          winningDetail.result,
          capturedGen,
          targetWorkspaceId,
          projectId,
          getDetailRevision(winningDetail),
        );
      } catch (err) {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          requestGenRef.current !== capturedGen
        ) {
          return;
        }
        // Round 4 P0.1: Treat 404/403 as a rejected resume (cross-workspace or deleted run).
        if (
          err instanceof ApiError &&
          (err.status === 404 || err.status === 403)
        ) {
          rejectMismatchedResumedRun(
            targetRunId,
            capturedGen,
            "Ignored run ID that was not found in this workspace.",
          );
          return;
        }
        setActiveRun(null);
        setLoading(false);
        inFlightRef.current = false;
        setError(
          err instanceof ApiError || err instanceof Error
            ? err.message
            : "Run completed, but failed to load detailed outcomes.",
        );
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    },
    [
      customFetch,
      finalizeRunResult,
      projectId,
      queryClient,
      rejectMismatchedResumedRun,
    ],
  );

  const fetchAndHydrateResumedRun = React.useCallback(
    async (
      targetRunId: string,
      targetWorkspaceId: string,
      capturedGen: number,
      mode: "active" | "revalidate_terminal",
    ): Promise<void> => {
      const expected: ExpectedRunIdentity = {
        workspaceId: targetWorkspaceId,
        projectId,
        runId: targetRunId,
      };
      const controller = new AbortController();
      abortControllerRef.current?.abort();
      abortControllerRef.current = controller;

      if (mode === "revalidate_terminal") {
        setRevalidating(true);
      }

      try {
        const detail = await apiFetchJson<RunDetailResponse>(
          `/api/runs/${encodeURIComponent(targetRunId)}`,
          {
            method: "GET",
            workspaceId: targetWorkspaceId,
            signal: controller.signal,
            fetch: customFetch,
          },
        );
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          requestGenRef.current !== capturedGen
        ) {
          return;
        }

        // Round 2 P0.3: Reject cross-project or non-paid runs immediately!
        if (!isMatchingPaidRunDetail(detail, expected)) {
          rejectMismatchedResumedRun(targetRunId, capturedGen);
          return;
        }

        const upsert = upsertMonotonicPaidRunDetail(
          queryClient,
          targetWorkspaceId,
          targetRunId,
          expected,
          detail,
        );
        if (upsert.status === "skipped_stale_vs_non_paid_cache") {
          return;
        }
        const winningDetail = upsert.detail;
        setLiveRunDetail(winningDetail);

        // Mark activeRun as verified now that authoritative GET matched (ws, project, layer2_treg).
        setActiveRun((prev) =>
          prev && prev.runId === targetRunId
            ? { ...prev, initialResult: winningDetail.result, verified: true }
            : prev,
        );

        if (mode === "revalidate_terminal") {
          // Round 2 P0.2: Replace stale persisted uncertain result with authoritative server state!
          const nextScopeKey = buildTregSessionScopeKey(
            sessionIdentityKey,
            targetWorkspaceId,
            projectId,
          );
          const nextStillUncertain = hasAnyUncertainOutcome(
            winningDetail.result,
          );
          const winningRev = getDetailRevision(winningDetail);
          const prevApplied = appliedRunRevisionRef.current;
          if (
            prevApplied &&
            prevApplied.runId === winningDetail.result.runId &&
            winningRev !== null &&
            prevApplied.revision !== null &&
            winningRev < prevApplied.revision
          ) {
            return;
          }
          execResultRef.current = winningDetail.result;
          setExecResult(winningDetail.result);
          setReconcileDraft((prev) =>
            isDraftStillReconcilable(prev, winningDetail.result) ? prev : null,
          );
          appliedRunRevisionRef.current = {
            runId: winningDetail.result.runId,
            revision: winningRev,
            hasUncertain: nextStillUncertain,
          };
          if (nextStillUncertain) {
            persistedTregRunsByScope.set(nextScopeKey, {
              runId: winningDetail.result.runId,
              workspaceId: targetWorkspaceId,
              projectId,
              initialResult: winningDetail.result,
              approvedBrandIds: approvedBrandIdsRef.current,
              terminalResult: winningDetail.result,
            });
          } else {
            persistedTregRunsByScope.delete(nextScopeKey);
            onRunClearedRef.current?.(winningDetail.result.runId);
          }
          return;
        }

        if (isDetailTerminal(winningDetail)) {
          // Round 4 P0.2: Always apply authoritative terminal detail (supersedes any
          // preseeded uncertain cache entry while keeping onCompleted once-only!).
          await finalizeRunResult(
            winningDetail.result,
            capturedGen,
            targetWorkspaceId,
            projectId,
            getDetailRevision(winningDetail),
          );
        }
      } catch (err) {
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          requestGenRef.current !== capturedGen
        ) {
          return;
        }
        // Round 4 P0.1: Treat 404/403 (e.g. external runId belonging to another workspace)
        // as a rejected resume, clearing any matching record and notifying parent!
        if (
          err instanceof ApiError &&
          (err.status === 404 || err.status === 403)
        ) {
          rejectMismatchedResumedRun(
            targetRunId,
            capturedGen,
            "Ignored run ID that was not found in this workspace.",
          );
          return;
        }
        // Ignore transient network/5xx errors; SSE or displayed persisted state remains intact.
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        if (isMountedRef.current && requestGenRef.current === capturedGen) {
          setRevalidating(false);
        }
      }
    },
    [
      customFetch,
      finalizeRunResult,
      projectId,
      queryClient,
      rejectMismatchedResumedRun,
      sessionIdentityKey,
    ],
  );

  const fetchAndHydrateResumedRunRef = React.useRef(fetchAndHydrateResumedRun);
  fetchAndHydrateResumedRunRef.current = fetchAndHydrateResumedRun;

  // Round 4 P0.3: Stable primitive-only reset/resume initializer! Does NOT depend on
  // unstable array references (`activeRunApprovedBrandIds`, `pinnedBrands`) so parent
  // rerenders with fresh inline arrays NEVER abort requests, clear reconcileDraft, or
  // re-trigger onCompleted!
  const resetLocalViewState = React.useCallback(
    (shouldResumePersisted: boolean) => {
      const nextBrands = pinnedBrandsRef.current;
      const nextDefaultBrandId = defaultBrandId;
      const nextExternalApprovedIds = externalApprovedIdsRef.current;

      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestGenRef.current += 1;
      const capturedGen = requestGenRef.current;
      inFlightRef.current = false;
      completedCallbackFiredRunIdRef.current = null;
      appliedRunRevisionRef.current = null;

      if (
        nextDefaultBrandId &&
        nextBrands.some((b) => b.id === nextDefaultBrandId)
      ) {
        setSelectedIds([nextDefaultBrandId]);
      } else {
        setSelectedIds(nextBrands.map((b) => b.id));
      }
      setSelectedEndpoint(SCRAPECREATORS_TREG_ENDPOINT);
      setQuote(null);
      setLiveRunDetail(undefined);
      setSseState("idle");
      setSseError(null);
      setLoading(false);
      setRevalidating(false);
      setError(null);
      setReconcileDraft(null);
      setReconcilingBrandId(null);
      setReconcileNotice({});

      const activeExecute = runScopeKey
        ? inFlightTregExecutesByScope.get(runScopeKey)
        : undefined;
      setSubmittingExecute(Boolean(activeExecute));

      if (!shouldResumePersisted || !isOwner || !resolvedWorkspaceId) {
        setActiveRun(null);
        setExecResult(null);
        setApprovedBrandIds([]);
        return;
      }

      // Round 2 P0.1: If an execute POST is still in flight for this exact scope,
      // show the pending handoff view while awaiting its 202/200 response!
      if (activeExecute) {
        setActiveRun(null);
        setExecResult(null);
        setApprovedBrandIds(activeExecute.approvedBrandIds);
        return;
      }

      const rawPersisted = runScopeKey
        ? persistedTregRunsByScope.get(runScopeKey)
        : undefined;
      // Round 2 P0.3: Only trust persisted record if workspaceId & projectId match strictly.
      const persisted =
        rawPersisted &&
        rawPersisted.workspaceId === resolvedWorkspaceId &&
        rawPersisted.projectId === projectId
          ? rawPersisted
          : undefined;

      const resumeRunId =
        normalizedExternalActiveRunId || persisted?.runId || "";

      if (resumeRunId) {
        const persistedMatches = Boolean(
          persisted && persisted.runId === resumeRunId,
        );
        // Round 2 P0.4: Restore approvedBrandIds from parent prop OR persisted record;
        // if neither is available (e.g. page reload with bare activeRunId), mark null (unverified)!
        const restoredApprovedIds: string[] | null = nextExternalApprovedIds
          ? [...nextExternalApprovedIds]
          : persistedMatches && persisted
            ? persisted.approvedBrandIds
            : null;

        setApprovedBrandIds(restoredApprovedIds);
        approvedBrandIdsRef.current = restoredApprovedIds;

        if (persistedMatches && persisted?.terminalResult) {
          setActiveRun(null);
          setExecResult(persisted.terminalResult);
          if (hasAnyUncertainOutcome(persisted.terminalResult)) {
            void fetchAndHydrateResumedRunRef.current(
              resumeRunId,
              resolvedWorkspaceId,
              capturedGen,
              "revalidate_terminal",
            );
          }
          return;
        }

        const initialResult: PaidRunExecutionResult =
          persistedMatches && persisted
            ? persisted.initialResult
            : {
                runId: resumeRunId,
                workspaceId: resolvedWorkspaceId,
                projectId,
                endpoint: SCRAPECREATORS_TREG_ENDPOINT,
                channel: "meta",
                status: "running",
                quotedCostUsd: 0,
                actualCostUsd: null,
                costStatus: "not_charged",
                results: [],
              };

        setExecResult(null);
        // Round 4 P0.1: Mark verified=true ONLY if already backed by our verified
        // persisted record; bare externalActiveRunId starts unverified until GET/SSE confirms it!
        setActiveRun({
          runId: resumeRunId,
          initialResult,
          verified: persistedMatches,
        });
        setSseState("connecting");
        void fetchAndHydrateResumedRunRef.current(
          resumeRunId,
          resolvedWorkspaceId,
          capturedGen,
          "active",
        );
        return;
      }

      setActiveRun(null);
      setExecResult(null);
      setApprovedBrandIds([]);
    },
    [
      defaultBrandId,
      isOwner,
      normalizedExternalActiveRunId,
      projectId,
      resolvedWorkspaceId,
      runScopeKey,
    ],
  );

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestGenRef.current += 1;
    };
  }, []);

  const prevInitRef = React.useRef<{
    open: boolean;
    runScopeKey: string | null;
    isOwner: boolean;
    defaultBrandId: string | null | undefined;
    externalActiveRunId: string;
  } | null>(null);

  // Re-initialize view ONLY on concrete open/scope/defaultBrand/externalActiveRunId transitions.
  // P0.7: When the dialog is ALREADY open in the same scope and parent clears `activeRunId`
  // (e.g. after `revalidate_terminal` or `409` reconciliation resolved an uncertain run and
  // invoked `onRunCleared`), preserve the displayed `execResult` & `reconcileNotice` until dismissal!
  React.useEffect(() => {
    const prev = prevInitRef.current;
    prevInitRef.current = {
      open,
      runScopeKey,
      isOwner,
      defaultBrandId,
      externalActiveRunId: normalizedExternalActiveRunId,
    };

    // P0.7 / Round 2 P0.4: When the dialog is ALREADY open in the same scope and
    // is currently displaying the resolved outcome for `prev.externalActiveRunId`,
    // preserve that displayed outcome (and any 409 reconcile notice) until dismissal —
    // even if parent cleared `activeRunId` to `""` OR rotated to a second uncertain run ID!
    if (
      prev?.open &&
      open &&
      prev.runScopeKey === runScopeKey &&
      prev.isOwner === isOwner &&
      prev.defaultBrandId === defaultBrandId &&
      prev.externalActiveRunId !== normalizedExternalActiveRunId &&
      prev.externalActiveRunId !== "" &&
      (execResultRef.current?.runId === prev.externalActiveRunId ||
        (normalizedExternalActiveRunId === "" &&
          activeRunRef.current?.runId === prev.externalActiveRunId))
    ) {
      return;
    }

    resetLocalViewState(open);
  }, [
    open,
    runScopeKey,
    isOwner,
    defaultBrandId,
    normalizedExternalActiveRunId,
    resetLocalViewState,
  ]);

  // Round 4 P0.3: Value-based sync of `activeRunApprovedBrandIds` without resetting
  // requests, reconciliation drafts, or completion guards!
  React.useEffect(() => {
    if (
      !open ||
      externalApprovedIdsValueKey === "__none__" ||
      !externalApprovedIdsRef.current
    ) {
      return;
    }
    const nextIds = [...externalApprovedIdsRef.current];
    const current = approvedBrandIdsRef.current;
    const sameValues =
      Array.isArray(current) &&
      current.length === nextIds.length &&
      current.every((id, idx) => id === nextIds[idx]);
    if (!sameValues) {
      setApprovedBrandIds(nextIds);
      approvedBrandIdsRef.current = nextIds;
    }
  }, [open, externalApprovedIdsValueKey]);

  // Keep open uncertain terminal views synchronized with any newer matching
  // QueryClient cache entry (e.g., updated via SSE/cache from another view),
  // invalidating per-(brandId, attemptId) reconcile drafts immediately!
  const execResultRunId = execResult?.runId ?? null;
  const execResultHasUncertain = Boolean(
    execResult && hasAnyUncertainOutcome(execResult),
  );
  React.useEffect(() => {
    if (
      !open ||
      !isOwner ||
      !queryClient ||
      !resolvedWorkspaceId ||
      !execResultRunId ||
      !execResultHasUncertain
    ) {
      return;
    }
    const runKey = queryKeys.runs.detail(resolvedWorkspaceId, execResultRunId);
    const expected: ExpectedRunIdentity = {
      workspaceId: resolvedWorkspaceId,
      projectId,
      runId: execResultRunId,
    };
    const syncFromCache = () => {
      if (!isMountedRef.current) return;
      const cached = queryClient.getQueryData<RunDetailResponse>(runKey);
      if (
        !isMatchingPaidRunDetail(cached, expected) ||
        !isDetailTerminal(cached)
      ) {
        return;
      }
      if (cached.result === execResultRef.current) return;
      const cachedRev = getDetailRevision(cached);
      const prevApplied = appliedRunRevisionRef.current;
      if (
        prevApplied &&
        prevApplied.runId === cached.result.runId &&
        cachedRev !== null &&
        prevApplied.revision !== null &&
        cachedRev < prevApplied.revision
      ) {
        return;
      }
      void finalizeRunResult(
        cached.result,
        requestGenRef.current,
        resolvedWorkspaceId,
        projectId,
        cachedRev,
      );
    };

    const unsub = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey;
      if (
        key.length === runKey.length &&
        key.every((part: unknown, idx: number) => part === runKey[idx])
      ) {
        syncFromCache();
      }
    });
    return unsub;
  }, [
    open,
    isOwner,
    queryClient,
    resolvedWorkspaceId,
    projectId,
    execResultRunId,
    execResultHasUncertain,
    finalizeRunResult,
  ]);

  // Round 2 P0.1: Subscribe to in-flight execute settlement for this scope so a
  // reopened dialog automatically transitions into the persisted 202/200 run once
  // the backgrounded POST /execute settles!
  React.useEffect(() => {
    if (!runScopeKey || !open || !isOwner) return;
    return subscribeTregExecuteScope(runScopeKey, () => {
      if (!isMountedRef.current) return;
      const stillInFlight = inFlightTregExecutesByScope.has(runScopeKey);
      setSubmittingExecute(stillInFlight);
      if (!stillInFlight) {
        const persisted = persistedTregRunsByScope.get(runScopeKey);
        if (
          persisted &&
          persisted.workspaceId === resolvedWorkspaceId &&
          persisted.projectId === projectId
        ) {
          setApprovedBrandIds(persisted.approvedBrandIds);
          approvedBrandIdsRef.current = persisted.approvedBrandIds;
          if (persisted.terminalResult) {
            setActiveRun(null);
            setExecResult(persisted.terminalResult);
            setReconcileDraft((prev) =>
              isDraftStillReconcilable(prev, persisted.terminalResult)
                ? prev
                : null,
            );
          } else {
            setExecResult(null);
            setActiveRun({
              runId: persisted.runId,
              initialResult: persisted.initialResult,
              verified: true,
            });
            setSseState("connecting");
          }
        }
      }
    });
  }, [runScopeKey, open, isOwner, resolvedWorkspaceId, projectId]);

  function handleDialogOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      // Round 4 P0.1: NEVER persist an unverified external runId on dismissal!
      if (activeRun?.verified && runScopeKey && resolvedWorkspaceId) {
        persistedTregRunsByScope.set(runScopeKey, {
          runId: activeRun.runId,
          workspaceId: resolvedWorkspaceId,
          projectId,
          initialResult: activeRun.initialResult,
          approvedBrandIds: approvedBrandIdsRef.current,
          terminalResult: null,
        });
      } else if (
        execResult &&
        runScopeKey &&
        !hasAnyUncertainOutcome(execResult)
      ) {
        persistedTregRunsByScope.delete(runScopeKey);
        onRunClearedRef.current?.(execResult.runId);
      }
      resetLocalViewState(false);
    }
    onOpenChange(nextOpen);
  }

  function handleDismissFinishedResult() {
    if (execResult) {
      if (runScopeKey && !hasAnyUncertainOutcome(execResult)) {
        persistedTregRunsByScope.delete(runScopeKey);
        onRunClearedRef.current?.(execResult.runId);
      }
    }
    handleDialogOpenChange(false);
  }

  function toggleBrand(id: string) {
    setQuote(null);
    setError(null);
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }

  async function handleRequestQuote() {
    if (
      !isOwner ||
      !resolvedWorkspaceId ||
      inFlightRef.current ||
      selectedIds.length === 0
    ) {
      return;
    }

    const capturedGen = requestGenRef.current + 1;
    requestGenRef.current = capturedGen;
    const capturedWorkspaceId = resolvedWorkspaceId;
    const capturedProjectId = projectId;

    const controller = new AbortController();
    abortControllerRef.current?.abort();
    abortControllerRef.current = controller;
    inFlightRef.current = true;
    setLoading(true);
    setError(null);
    setQuote(null);

    try {
      const data = await apiFetchJson<TregQuoteResponse>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/enrich/treg/quote`,
        {
          method: "POST",
          workspaceId: capturedWorkspaceId,
          json: {
            brandIds: selectedIds,
            endpoint: selectedEndpoint,
          },
          signal: controller.signal,
          fetch: customFetch,
        },
      );

      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }

      setQuote(data.quote);
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }
      setError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to check cost estimate",
      );
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (isMountedRef.current && requestGenRef.current === capturedGen) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  }

  const handleRunTerminal = React.useCallback(
    async (event: RunEventsTerminalEvent) => {
      const eventRev =
        typeof event.revision === "number" && Number.isFinite(event.revision)
          ? event.revision
          : typeof event.payload?.run?.revision === "number" &&
              Number.isFinite(event.payload.run.revision)
            ? event.payload.run.revision
            : null;
      await resolveAndFinalizeTerminalRun(
        event.runId,
        event.workspaceId,
        null,
        event.payload?.result ?? null,
        eventRev,
      );
    },
    [resolveAndFinalizeTerminalRun],
  );

  const handleSseStateChange = React.useCallback(
    (
      nextState: RunEventsConnectionState,
      nextErr: string | null,
      detail: RunDetailResponse | undefined,
    ) => {
      setSseState(nextState);
      setSseError(nextErr);

      const currentActive = activeRunRef.current;
      if (!currentActive) return;
      const targetWs =
        resolvedWorkspaceId ||
        currentActive.initialResult.workspaceId?.trim() ||
        "";
      if (!targetWs) return;

      const expected: ExpectedRunIdentity = {
        workspaceId: targetWs,
        projectId,
        runId: currentActive.runId,
      };

      // Round 2 P0.3: Reject mismatched cached/SSE detail immediately!
      if (detail && isMismatchedRunDetail(detail, expected)) {
        rejectMismatchedResumedRun(currentActive.runId, requestGenRef.current);
        return;
      }

      if (detail) {
        setLiveRunDetail(detail);
      }

      // P0.5: Finalize terminal run.snapshot + EOF or already-terminal cached entry exactly once.
      const detailMatchesRun = Boolean(
        detail &&
          detail.run.id === currentActive.runId &&
          detail.run.layerScope === "layer2_treg" &&
          detail.run.projectId === projectId,
      );
      if (detailMatchesRun && !currentActive.verified) {
        setActiveRun((prev) =>
          prev && prev.runId === currentActive.runId && !prev.verified
            ? { ...prev, verified: true }
            : prev,
        );
      }
      const detailIsTerminal =
        detailMatchesRun &&
        (isTerminalRunStatus(detail?.run?.status) ||
          (isMatchingPaidRunDetail(detail, expected) &&
            isTerminalRunStatus(detail.result.status)));

      if (detailIsTerminal || nextState === "closed") {
        void resolveAndFinalizeTerminalRun(
          currentActive.runId,
          targetWs,
          detailMatchesRun ? detail : null,
          isMatchingPaidRunDetail(detail, expected) ? detail.result : null,
        );
      }
    },
    [
      projectId,
      rejectMismatchedResumedRun,
      resolvedWorkspaceId,
      resolveAndFinalizeTerminalRun,
    ],
  );

  /**
   * Round 2 P0.1: Once `POST /enrich/treg/execute` is dispatched, it is NEVER
   * aborted by dialog Escape/Close so the server-assigned `runId` is ALWAYS
   * persisted into `persistedTregRunsByScope` and handed off to `onRunQueued`!
   */
  async function handleApproveAndExecute() {
    if (!isOwner || !resolvedWorkspaceId || !quote || inFlightRef.current) {
      return;
    }
    const targetScopeKey = buildTregSessionScopeKey(
      sessionIdentityKey,
      resolvedWorkspaceId,
      projectId,
    );
    if (inFlightTregExecutesByScope.has(targetScopeKey)) {
      return;
    }

    const capturedSessionEpoch = getTregSessionEpoch();
    const capturedGen = requestGenRef.current + 1;
    requestGenRef.current = capturedGen;
    const capturedWorkspaceId = resolvedWorkspaceId;
    const capturedProjectId = projectId;
    const expectedIds =
      quote.targets.length > 0
        ? quote.targets.map((t) => t.brandId)
        : [...selectedIds];

    inFlightRef.current = true;
    completedCallbackFiredRunIdRef.current = null;
    appliedRunRevisionRef.current = null;
    setLoading(true);
    setSubmittingExecute(true);
    setError(null);
    setApprovedBrandIds(expectedIds);
    approvedBrandIdsRef.current = expectedIds;

    let resolveExecuteLock!: () => void;
    const lockPromise = new Promise<void>((res) => {
      resolveExecuteLock = res;
    });
    inFlightTregExecutesByScope.set(targetScopeKey, {
      workspaceId: capturedWorkspaceId,
      projectId: capturedProjectId,
      approvedBrandIds: expectedIds,
      promise: lockPromise,
    });
    notifyTregExecuteScope(targetScopeKey);

    try {
      // Intentionally NO dialog-close AbortSignal (Round 2 P0.1): server may have
      // already consumed the approval token and enqueued the paid job!
      const data = await apiFetchJson<TregExecuteResponse>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/enrich/treg/execute`,
        {
          method: "POST",
          workspaceId: capturedWorkspaceId,
          json: {
            approvalTokenId: quote.approvalTokenId,
            brandIds: selectedIds,
            endpoint: quote.endpoint,
          },
          fetch: customFetch,
        },
      );

      // P1-Sec.2: If the authenticated session was cleared/swapped while POST /execute
      // was in flight, never repopulate client handoff maps or fire callbacks into the new session!
      if (getTregSessionEpoch() !== capturedSessionEpoch) {
        return;
      }

      const result = data.result;
      const expectedIdentity: ExpectedRunIdentity = {
        workspaceId: capturedWorkspaceId,
        projectId: capturedProjectId,
        runId: result.runId,
      };
      if (!isMatchingPaidRunResult(result, expectedIdentity)) {
        if (isMountedRef.current && requestGenRef.current === capturedGen) {
          setError(
            "Server returned a run belonging to a different project or workspace.",
          );
          setLoading(false);
          inFlightRef.current = false;
        }
        return;
      }

      if (result.status === "queued" || result.status === "running") {
        // ALWAYS persist scoped runId AND notify parent — even if dialog was dismissed mid-flight!
        persistedTregRunsByScope.set(targetScopeKey, {
          runId: result.runId,
          workspaceId: capturedWorkspaceId,
          projectId: capturedProjectId,
          initialResult: result,
          approvedBrandIds: expectedIds,
          terminalResult: null,
        });
        onRunQueuedRef.current?.({
          runId: result.runId,
          workspaceId: capturedWorkspaceId,
          projectId: capturedProjectId,
          approvedBrandIds: expectedIds,
          result,
        });

        if (isMountedRef.current && requestGenRef.current === capturedGen) {
          setActiveRun({
            runId: result.runId,
            initialResult: result,
            verified: true,
          });
          setSseState("connecting");
          setSseError(null);
          setLoading(false);
          inFlightRef.current = false;
        }
        return;
      }

      // Immediate 200 terminal result: always persist if uncertain even if dialog closed mid-flight!
      if (hasAnyUncertainOutcome(result)) {
        persistedTregRunsByScope.set(targetScopeKey, {
          runId: result.runId,
          workspaceId: capturedWorkspaceId,
          projectId: capturedProjectId,
          initialResult: result,
          approvedBrandIds: expectedIds,
          terminalResult: result,
        });
      }
      if (isMountedRef.current && requestGenRef.current === capturedGen) {
        await finalizeRunResult(
          result,
          capturedGen,
          capturedWorkspaceId,
          capturedProjectId,
        );
      } else {
        await Promise.resolve(onCompletedRef.current?.()).catch(
          () => undefined,
        );
      }
    } catch (err) {
      if (isMountedRef.current && requestGenRef.current === capturedGen) {
        setError(
          err instanceof ApiError || err instanceof Error
            ? err.message
            : "Import failed",
        );
        setLoading(false);
        inFlightRef.current = false;
      }
    } finally {
      inFlightTregExecutesByScope.delete(targetScopeKey);
      resolveExecuteLock();
      notifyTregExecuteScope(targetScopeKey);
      if (isMountedRef.current && requestGenRef.current === capturedGen) {
        setSubmittingExecute(false);
      }
    }
  }

  function openReconcileForm(brandResult: PaidBrandExecutionResult) {
    if (!isOwner) return;
    if (brandResult.costStatus !== "uncertain") return;
    // P0.6: Strictly require a real attemptId (never fall back to operationKey).
    const attemptId = brandResult.attemptId?.trim() ?? "";
    if (!attemptId) return;
    setError(null);
    setReconcileDraft({
      brandId: brandResult.brandId,
      attemptId,
      operationKey: brandResult.operationKey,
      choice: "confirmed_not_charged",
      auditNote: "",
      confirmedCostUsd:
        brandResult.costUsd > 0 ? String(brandResult.costUsd) : "",
      confirmedCheckbox: false,
    });
  }

  async function handleConfirmReconcile(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const latestExecResult = execResultRef.current;
    if (
      !isOwner ||
      !resolvedWorkspaceId ||
      !reconcileDraft ||
      inFlightRef.current ||
      !latestExecResult
    ) {
      return;
    }
    if (!isDraftStillReconcilable(reconcileDraft, latestExecResult)) {
      setReconcileDraft(null);
      setError(
        "This attempt is no longer uncertain in the latest run state and does not need reconciliation.",
      );
      return;
    }
    if (!reconcileDraft.confirmedCheckbox) {
      setError(
        "Please confirm you verified this billing status before submitting.",
      );
      return;
    }

    const requiresNote = reconcileDraft.choice !== "still_uncertain";
    const trimmedNote = reconcileDraft.auditNote.trim();
    if (requiresNote && trimmedNote.length === 0) {
      setError(
        "An audit note is required to record an owner billing resolution.",
      );
      return;
    }

    // P0.6: confirmed_charged REQUIRES an explicit non-negative safe integer confirmedCostMicro!
    let confirmedCostMicro: number | undefined;
    if (reconcileDraft.choice === "confirmed_charged") {
      const parsedMicro = parseUsdToMicro(reconcileDraft.confirmedCostUsd);
      if (parsedMicro === null) {
        setError(
          "Enter an explicit non-negative USD cost (up to 6 decimals, e.g. 0.00188 or 0) for confirmed_charged.",
        );
        return;
      }
      confirmedCostMicro = parsedMicro;
    }

    const capturedGen = requestGenRef.current + 1;
    requestGenRef.current = capturedGen;
    const capturedWorkspaceId = resolvedWorkspaceId;
    const capturedProjectId = projectId;
    const capturedRunId = latestExecResult.runId;
    const targetScopeKey = buildTregSessionScopeKey(
      sessionIdentityKey,
      capturedWorkspaceId,
      capturedProjectId,
    );
    const expectedIdentity: ExpectedRunIdentity = {
      workspaceId: capturedWorkspaceId,
      projectId: capturedProjectId,
      runId: capturedRunId,
    };
    const targetDraft = reconcileDraft;

    const controller = new AbortController();
    abortControllerRef.current?.abort();
    abortControllerRef.current = controller;
    inFlightRef.current = true;
    setReconcilingBrandId(targetDraft.brandId);
    setError(null);

    try {
      const bodyPayload: Record<string, unknown> =
        targetDraft.choice === "still_uncertain"
          ? {
              attemptId: targetDraft.attemptId,
              force: true,
            }
          : {
              attemptId: targetDraft.attemptId,
              resolution: targetDraft.choice,
              auditNote: trimmedNote,
              ...(confirmedCostMicro !== undefined
                ? { confirmedCostMicro }
                : {}),
            };

      const data = await apiFetchJson<TregReconcileResponse>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/enrich/treg/reconcile`,
        {
          method: "POST",
          workspaceId: capturedWorkspaceId,
          json: bodyPayload,
          signal: controller.signal,
          fetch: customFetch,
        },
      );

      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }

      const reconcileResult = data.result;
      let noticeText =
        "Still uncertain — anti-reclaim protection remains active.";
      if (isResolveResult(reconcileResult)) {
        if (reconcileResult.resolution === "confirmed_charged") {
          noticeText = `Reconciled as confirmed charged (${formatUsd(reconcileResult.resolvedCostUsd)}).`;
        } else if (reconcileResult.resolution === "confirmed_not_charged") {
          noticeText =
            "Reconciled as confirmed not charged ($0.00) — anti-reclaim lock cleared.";
        }
      } else if (reconcileResult.newStatus === "failed_not_charged") {
        noticeText =
          "Reconciled as not charged ($0.00) — queued operation cancelled before dispatch.";
      } else if (reconcileResult.newStatus === "completed") {
        noticeText = "Reconciled as confirmed charged.";
      }

      // P0.7 + Round 2 P0.2: Refresh authoritative scoped run detail & QueryCache,
      // and strictly check cancellation/generation AFTER the inner catch before ANY
      // state, persisted map, or callback mutation!
      let refreshedDetail: PaidRunDetailResponse | null = null;
      try {
        const fetched = await apiFetchJson<RunDetailResponse>(
          `/api/runs/${encodeURIComponent(capturedRunId)}`,
          {
            method: "GET",
            workspaceId: capturedWorkspaceId,
            signal: controller.signal,
            fetch: customFetch,
          },
        );
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          requestGenRef.current !== capturedGen
        ) {
          return;
        }
        if (isMatchingPaidRunDetail(fetched, expectedIdentity)) {
          const upsert = upsertMonotonicPaidRunDetail(
            queryClient,
            capturedWorkspaceId,
            capturedRunId,
            expectedIdentity,
            fetched,
          );
          if (upsert.status !== "skipped_stale_vs_non_paid_cache") {
            refreshedDetail = upsert.detail;
          }
        }
      } catch {
        // Check abort/generation immediately after catch (Round 2 P0.2)!
        if (
          !isMountedRef.current ||
          controller.signal.aborted ||
          requestGenRef.current !== capturedGen
        ) {
          return;
        }
      }

      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }

      let nextExecResult: PaidRunExecutionResult;
      if (refreshedDetail) {
        nextExecResult = refreshedDetail.result;
      } else {
        const matchesTargetAttempt = (item: PaidBrandExecutionResult) =>
          item.attemptId === targetDraft.attemptId ||
          Boolean(
            targetDraft.operationKey &&
              item.operationKey === targetDraft.operationKey,
          );

        let nextBrandCostStatus: RunCostStatus = "uncertain";
        let nextAttemptStatus: PaidBrandExecutionResult["attemptStatus"] =
          "uncertain";
        let authoritativeCostUsd: number | null = null;

        if (isResolveResult(reconcileResult)) {
          if (reconcileResult.resolution === "confirmed_charged") {
            nextBrandCostStatus = "confirmed";
            nextAttemptStatus = "completed";
            authoritativeCostUsd = reconcileResult.resolvedCostUsd;
          } else if (reconcileResult.resolution === "confirmed_not_charged") {
            nextBrandCostStatus = "not_charged";
            nextAttemptStatus = "failed_not_charged";
            authoritativeCostUsd = 0;
          }
        } else if (reconcileResult.newStatus === "failed_not_charged") {
          nextBrandCostStatus = "not_charged";
          nextAttemptStatus = "failed_not_charged";
          authoritativeCostUsd = 0;
        } else if (reconcileResult.newStatus === "completed") {
          nextBrandCostStatus = "confirmed";
          nextAttemptStatus = "completed";
          authoritativeCostUsd = null;
        }

        let attributedOnce = false;
        const updatedResults = latestExecResult.results.map((item) => {
          if (!matchesTargetAttempt(item)) return item;
          let updatedCost = item.costUsd;
          if (authoritativeCostUsd !== null) {
            if (!attributedOnce) {
              attributedOnce = true;
              updatedCost = authoritativeCostUsd;
            } else {
              updatedCost = 0;
            }
          }
          return {
            ...item,
            costStatus: nextBrandCostStatus,
            attemptStatus: nextAttemptStatus,
            costUsd: updatedCost,
            resolutionAudit: isResolveResult(reconcileResult)
              ? reconcileResult.auditRecord
              : item.resolutionAudit,
          };
        });

        const anyUncertain = updatedResults.some(isBrandUncertain);
        const anyConfirmed = updatedResults.some(
          (item) => item.costStatus === "confirmed",
        );
        const missingAuthoritativeAmount =
          !isResolveResult(reconcileResult) &&
          reconcileResult.newStatus === "completed";
        const nextRunCostStatus: RunCostStatus = anyUncertain
          ? "uncertain"
          : anyConfirmed
            ? "confirmed"
            : "not_charged";
        const nextActualCostUsd =
          anyUncertain || missingAuthoritativeAmount
            ? null
            : updatedResults.reduce(
                (acc, item) => acc + (item.costUsd || 0),
                0,
              );

        nextExecResult = {
          ...latestExecResult,
          costStatus: nextRunCostStatus,
          actualCostUsd: nextActualCostUsd,
          results: updatedResults,
        };
      }

      const nextStillUncertain = hasAnyUncertainOutcome(nextExecResult);
      execResultRef.current = nextExecResult;
      setExecResult(nextExecResult);
      appliedRunRevisionRef.current = {
        runId: nextExecResult.runId,
        revision:
          refreshedDetail && typeof refreshedDetail.run.revision === "number"
            ? refreshedDetail.run.revision
            : appliedRunRevisionRef.current?.runId === nextExecResult.runId
              ? appliedRunRevisionRef.current.revision
              : null,
        hasUncertain: nextStillUncertain,
      };
      if (nextStillUncertain) {
        persistedTregRunsByScope.set(targetScopeKey, {
          runId: nextExecResult.runId,
          workspaceId: capturedWorkspaceId,
          projectId: capturedProjectId,
          initialResult: nextExecResult,
          approvedBrandIds: approvedBrandIdsRef.current,
          terminalResult: nextExecResult,
        });
      } else {
        persistedTregRunsByScope.delete(targetScopeKey);
        onRunClearedRef.current?.(nextExecResult.runId);
      }

      setReconcileNotice((prev) => {
        const next = { ...prev };
        for (const item of nextExecResult.results) {
          if (
            item.brandId === targetDraft.brandId ||
            item.attemptId === targetDraft.attemptId ||
            (targetDraft.operationKey &&
              item.operationKey === targetDraft.operationKey)
          ) {
            next[item.brandId] = noticeText;
          }
        }
        return next;
      });
      setReconcileDraft(null);
      await onCompletedRef.current?.();
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }

      // Round 2 P0.2: On HTTP 409 conflict (e.g. another owner already resolved
      // this attempt), immediately revalidate authoritative GET /api/runs/:id!
      if (err instanceof ApiError && err.status === 409) {
        try {
          const fresh = await apiFetchJson<RunDetailResponse>(
            `/api/runs/${encodeURIComponent(capturedRunId)}`,
            {
              method: "GET",
              workspaceId: capturedWorkspaceId,
              signal: controller.signal,
              fetch: customFetch,
            },
          );
          if (
            !isMountedRef.current ||
            controller.signal.aborted ||
            requestGenRef.current !== capturedGen
          ) {
            return;
          }
          if (isMatchingPaidRunDetail(fresh, expectedIdentity)) {
            const upsert = upsertMonotonicPaidRunDetail(
              queryClient,
              capturedWorkspaceId,
              capturedRunId,
              expectedIdentity,
              fresh,
            );
            if (upsert.status === "skipped_stale_vs_non_paid_cache") {
              return;
            }
            const winningFresh = upsert.detail;
            const freshStillUncertain = hasAnyUncertainOutcome(
              winningFresh.result,
            );
            execResultRef.current = winningFresh.result;
            setExecResult(winningFresh.result);
            appliedRunRevisionRef.current = {
              runId: winningFresh.result.runId,
              revision: getDetailRevision(winningFresh),
              hasUncertain: freshStillUncertain,
            };
            if (freshStillUncertain) {
              persistedTregRunsByScope.set(targetScopeKey, {
                runId: winningFresh.result.runId,
                workspaceId: capturedWorkspaceId,
                projectId: capturedProjectId,
                initialResult: winningFresh.result,
                approvedBrandIds: approvedBrandIdsRef.current,
                terminalResult: winningFresh.result,
              });
            } else {
              persistedTregRunsByScope.delete(targetScopeKey);
              onRunClearedRef.current?.(winningFresh.result.runId);
            }
            setReconcileDraft((prev) =>
              isDraftStillReconcilable(prev, winningFresh.result) ? prev : null,
            );
            setReconcileNotice((prev) => ({
              ...prev,
              [targetDraft.brandId]:
                "Reconciliation status was already updated — refreshed latest billing outcome.",
            }));
            setError(null);
            await onCompletedRef.current?.();
            return;
          }
        } catch {
          if (
            !isMountedRef.current ||
            controller.signal.aborted ||
            requestGenRef.current !== capturedGen
          ) {
            return;
          }
        }
      }

      setError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to reconcile uncertain paid attempt",
      );
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (isMountedRef.current && requestGenRef.current === capturedGen) {
        inFlightRef.current = false;
        setReconcilingBrandId(null);
      }
    }
  }

  const effectiveWorkspaceIdForSse =
    resolvedWorkspaceId || activeRun?.initialResult.workspaceId?.trim() || "";

  // P0.8: Compute missing approved brands so incomplete runs surface every missing target.
  const missingApprovedBrands = React.useMemo(() => {
    if (
      !execResult ||
      !Array.isArray(approvedBrandIds) ||
      approvedBrandIds.length === 0
    ) {
      return [];
    }
    const returnedIds = new Set(execResult.results.map((r) => r.brandId));
    return approvedBrandIds
      .filter((id) => !returnedIds.has(id))
      .map((id) => {
        const matched = brands.find((b) => b.id === id);
        return {
          brandId: id,
          brandName: matched?.name || id,
        };
      });
  }, [execResult, approvedBrandIds, brands]);

  return (
    <Dialog.Root open={open} onOpenChange={handleDialogOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/35 backdrop-blur-[1px]" />
        <Dialog.Popup className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-full max-w-lg -translate-x-1/2 -translate-y-1/2 space-y-4 overflow-y-auto rounded-2xl border border-border bg-card p-5 shadow-2xl">
          {open &&
            isOwner &&
            activeRun &&
            queryClient &&
            effectiveWorkspaceIdForSse && (
              <TregRunEventSubscriber
                workspaceId={effectiveWorkspaceIdForSse}
                runId={activeRun.runId}
                projectId={projectId}
                fetch={customFetch}
                onStateChange={handleSseStateChange}
                onTerminal={(ev) => {
                  void handleRunTerminal(ev);
                }}
              />
            )}

          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex size-9 items-center justify-center rounded-lg border border-indigo-200 bg-indigo-50">
                <Coins className="size-4 text-indigo-700" />
              </div>
              <div>
                <Dialog.Title className="text-sm font-semibold text-foreground">
                  {devMode
                    ? "Layer 2 Metered Enrichment — Treg Meta Ads"
                    : "Import Meta Ad Library"}
                </Dialog.Title>
                <Dialog.Description
                  className={`text-xs text-muted-foreground ${devMode ? "font-mono" : ""}`}
                >
                  {devMode
                    ? `${selectedEndpoint} (single page)`
                    : "Fetch active Meta ads sorted by impressions with upfront cost approval"}
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close
              type="button"
              aria-label="Close Treg enrichment dialog"
              className="cursor-pointer rounded-lg p-1.5 text-muted-foreground hover:bg-muted"
            >
              <X className="size-4" />
            </Dialog.Close>
          </div>

          {!isOwner ? (
            <div
              data-testid="treg-owner-only-notice"
              className="space-y-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-950"
            >
              <div className="flex items-start gap-2">
                <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700" />
                <div>
                  <p className="font-semibold">Owner access required</p>
                  <p className="mt-0.5 text-amber-900/90">
                    Only workspace owners can quote, approve, execute, or
                    reconcile metered Treg Ad Library enrichments.
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => handleDialogOpenChange(false)}
                >
                  Close
                </NotraButton>
              </div>
            </div>
          ) : submittingExecute && !activeRun && !execResult ? (
            /* Round 2 P0.1: Show pending handoff if reopened while POST /execute is still settling! */
            <div
              data-testid="treg-execute-submitting"
              className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 text-xs"
            >
              <div className="flex items-center gap-2 font-semibold text-indigo-950">
                <NotraSpinner tone="primary" />
                Submitting approved paid import...
              </div>
              <p className="text-[11px] text-muted-foreground">
                Waiting for the server to confirm the queued run ID. Closing
                this dialog will preserve the handoff automatically.
              </p>
              <div className="flex justify-end">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => handleDialogOpenChange(false)}
                >
                  Run in Background
                </NotraButton>
              </div>
            </div>
          ) : activeRun ? (
            (() => {
              const progressInfo = computeProgressPercent(
                liveRunDetail,
                activeRun.initialResult.status,
              );
              const currentStatus =
                liveRunDetail?.run?.status || activeRun.initialResult.status;
              const statusDisplay = getStatusDisplay(currentStatus, devMode);
              const liveResults = isPaidRunDetailResponse(liveRunDetail)
                ? liveRunDetail.result.results
                : [];

              return (
                <div
                  data-testid="treg-queued-progress"
                  className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-2 font-semibold text-indigo-950">
                      <NotraSpinner tone="primary" />
                      Metered Treg Import In Progress
                    </span>
                    <NotraStatusBadge
                      status={statusDisplay.badgeStatus}
                      label={statusDisplay.label}
                    />
                  </div>

                  <NotraProgress
                    value={progressInfo.percent}
                    label={progressInfo.label}
                    detail={progressInfo.detailText}
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                    <span>
                      Quoted cap:{" "}
                      <strong className="font-mono text-foreground">
                        {formatUsd(activeRun.initialResult.quotedCostUsd)}
                      </strong>
                    </span>
                    <span>
                      Live stream:{" "}
                      <strong className="capitalize text-foreground">
                        {sseState}
                      </strong>
                    </span>
                  </div>

                  {liveResults.length > 0 && (
                    <div className="space-y-1">
                      {liveResults.map((r) => (
                        <div
                          key={r.brandId}
                          className="flex items-center justify-between rounded-md border border-border bg-card px-2.5 py-1.5 text-[11px]"
                        >
                          <span className="font-medium text-foreground">
                            {r.brandName}
                          </span>
                          <NotraStatusBadge
                            status={
                              getStatusDisplay(r.costStatus, devMode)
                                .badgeStatus
                            }
                            label={
                              getStatusDisplay(r.costStatus, devMode).label
                            }
                          />
                        </div>
                      ))}
                    </div>
                  )}

                  {sseError && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-700" />
                      <span>
                        Live stream reconnecting ({sseError}). Your run
                        continues safely on the worker with zero duplicate
                        billing retries.
                      </span>
                    </div>
                  )}

                  <div className="flex justify-end">
                    <NotraButton
                      type="button"
                      variant="secondary"
                      onClick={() => handleDialogOpenChange(false)}
                    >
                      Run in Background
                    </NotraButton>
                  </div>
                </div>
              );
            })()
          ) : execResult ? (
            (() => {
              const banner = summarizeTregImportOutcome(
                execResult,
                approvedBrandIds,
              );
              const bannerClasses =
                banner.tone === "success"
                  ? "border-emerald-200 bg-emerald-50/70 text-emerald-900"
                  : banner.tone === "partial"
                    ? "border-amber-200 bg-amber-50/80 text-amber-950"
                    : "border-rose-200 bg-rose-50/80 text-rose-950";
              const runCostDisplay = getStatusDisplay(
                execResult.costStatus,
                devMode,
              );

              const confirmChargedCostValid =
                reconcileDraft?.choice !== "confirmed_charged" ||
                parseUsdToMicro(reconcileDraft.confirmedCostUsd) !== null;

              return (
                <div className="space-y-3" data-testid="treg-terminal-outcomes">
                  <div
                    className={`space-y-1.5 rounded-xl border p-3.5 text-xs ${bannerClasses}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-semibold">
                        {banner.tone === "success" ? (
                          <CheckCircle2 className="size-4 text-emerald-700" />
                        ) : banner.tone === "partial" ? (
                          <AlertTriangle className="size-4 text-amber-700" />
                        ) : (
                          <AlertCircle className="size-4 text-rose-700" />
                        )}
                        {banner.title}
                      </span>
                      <NotraStatusBadge
                        status={runCostDisplay.badgeStatus}
                        label={runCostDisplay.label}
                      />
                    </div>
                    <p className="opacity-90">
                      Quoted: {formatUsd(execResult.quotedCostUsd)} · Actual:{" "}
                      {execResult.actualCostUsd === null
                        ? "Pending billing confirmation (verify in Treg before retrying)"
                        : formatUsd(execResult.actualCostUsd)}
                    </p>
                    {revalidating && (
                      <p className="inline-flex items-center gap-1.5 text-[11px] opacity-90">
                        <NotraSpinner className="size-3" />
                        Refreshing latest reconciliation state...
                      </p>
                    )}
                    {banner.coverageUnverified && (
                      <p className="text-[11px] font-medium">
                        Resumed from run ID without original target list —
                        verify every intended brand below before assuming full
                        coverage.
                      </p>
                    )}
                    {execResult.costStatus === "uncertain" && (
                      <p className="text-[11px] font-medium">
                        Billing status is pending confirmation. Automatic
                        retries are blocked to prevent double charges — use the
                        owner Reconcile action below once verified in Treg.
                      </p>
                    )}
                  </div>

                  <div className="space-y-2">
                    {execResult.results.map((r) => {
                      const statusDisplay = getStatusDisplay(r.status, devMode);
                      const costDisplay = getStatusDisplay(
                        r.costStatus,
                        devMode,
                      );
                      const uncertain = isBrandUncertain(r);
                      const rowAttemptId = r.attemptId?.trim() ?? "";
                      const hasValidAttemptId = rowAttemptId.length > 0;
                      const canReconcile =
                        isOwner &&
                        r.costStatus === "uncertain" &&
                        hasValidAttemptId;
                      const isReconcilingThis = Boolean(
                        reconcileDraft &&
                          r.costStatus === "uncertain" &&
                          hasValidAttemptId &&
                          reconcileDraft.brandId === r.brandId &&
                          reconcileDraft.attemptId === rowAttemptId,
                      );
                      const notice = reconcileNotice[r.brandId];

                      return (
                        <div
                          key={r.brandId}
                          data-testid={`treg-outcome-${r.brandId}`}
                          className="space-y-2 rounded-lg border border-border px-3 py-2.5 text-xs"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">
                                  {r.brandName}
                                </span>
                                <NotraStatusBadge
                                  status={statusDisplay.badgeStatus}
                                  label={statusDisplay.label}
                                />
                                <NotraStatusBadge
                                  status={costDisplay.badgeStatus}
                                  label={
                                    r.costStatus === "uncertain"
                                      ? "Billing pending check"
                                      : costDisplay.label
                                  }
                                />
                              </div>
                              <p className="text-[11px] text-muted-foreground">
                                {r.error
                                  ? r.error
                                  : `${r.activeAdCount ?? r.adsReturned} ads${r.truncated ? " (first page)" : ""}`}
                              </p>
                              {uncertain && (
                                <p className="text-[11px] font-medium text-amber-800">
                                  {hasValidAttemptId
                                    ? "Pending billing confirmation — verify in Treg before reconciling."
                                    : "Pending billing confirmation — attempt ID unavailable for inline reconciliation."}
                                </p>
                              )}
                              {notice && (
                                <p
                                  role="status"
                                  className="text-[11px] font-medium text-emerald-700"
                                >
                                  {notice}
                                </p>
                              )}
                            </div>

                            <div className="flex shrink-0 flex-col items-end gap-1.5">
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {r.cached
                                  ? "$0.00 cached"
                                  : r.costStatus === "uncertain"
                                    ? "Pending"
                                    : r.costStatus === "not_charged"
                                      ? "$0.00"
                                      : formatUsd(r.costUsd)}
                              </span>
                              {canReconcile && !isReconcilingThis && (
                                <NotraButton
                                  type="button"
                                  size="sm"
                                  variant="secondary"
                                  disabled={reconcilingBrandId !== null}
                                  onClick={() => openReconcileForm(r)}
                                >
                                  <RefreshCw className="size-3" />
                                  Reconcile
                                </NotraButton>
                              )}
                            </div>
                          </div>

                          {isReconcilingThis && reconcileDraft && (
                            <form
                              onSubmit={(e) => void handleConfirmReconcile(e)}
                              className="space-y-2.5 rounded-lg border border-amber-200 bg-amber-50/50 p-3"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[11px] font-semibold text-amber-950">
                                  Owner Billing Reconciliation
                                </span>
                                <span className="font-mono text-[10px] text-muted-foreground">
                                  {reconcileDraft.attemptId}
                                </span>
                              </div>

                              <label className="block space-y-1">
                                <span className="text-[11px] font-medium text-foreground">
                                  Verified Billing Outcome
                                </span>
                                <select
                                  aria-label="Reconciliation outcome"
                                  value={reconcileDraft.choice}
                                  onChange={(e) =>
                                    setReconcileDraft((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            choice: e.target
                                              .value as ReconcileChoice,
                                          }
                                        : prev,
                                    )
                                  }
                                  className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs"
                                >
                                  <option value="confirmed_not_charged">
                                    Confirmed Not Charged ($0.00 — clear lock)
                                  </option>
                                  <option value="confirmed_charged">
                                    Confirmed Charged (record exact cost)
                                  </option>
                                  <option value="still_uncertain">
                                    Still Uncertain (re-check stale lease only)
                                  </option>
                                </select>
                              </label>

                              {reconcileDraft.choice ===
                                "confirmed_charged" && (
                                <label className="block space-y-1">
                                  <span className="text-[11px] font-medium text-foreground">
                                    Confirmed Cost (USD, required)
                                  </span>
                                  <input
                                    type="number"
                                    step="0.000001"
                                    min="0"
                                    required
                                    value={reconcileDraft.confirmedCostUsd}
                                    onChange={(e) =>
                                      setReconcileDraft((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              confirmedCostUsd: e.target.value,
                                            }
                                          : prev,
                                      )
                                    }
                                    placeholder="e.g. 0.00188"
                                    className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 font-mono text-xs"
                                  />
                                </label>
                              )}

                              {reconcileDraft.choice !== "still_uncertain" && (
                                <label className="block space-y-1">
                                  <span className="text-[11px] font-medium text-foreground">
                                    Audit Note (required)
                                  </span>
                                  <input
                                    value={reconcileDraft.auditNote}
                                    onChange={(e) =>
                                      setReconcileDraft((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              auditNote: e.target.value,
                                            }
                                          : prev,
                                      )
                                    }
                                    placeholder="e.g. Verified in Treg dashboard — no charge posted"
                                    className="w-full rounded-lg border border-input bg-card px-2.5 py-1.5 text-xs"
                                  />
                                </label>
                              )}

                              <label className="flex cursor-pointer items-start gap-2 text-[11px] text-amber-950">
                                <input
                                  type="checkbox"
                                  checked={reconcileDraft.confirmedCheckbox}
                                  onChange={(e) =>
                                    setReconcileDraft((prev) =>
                                      prev
                                        ? {
                                            ...prev,
                                            confirmedCheckbox: e.target.checked,
                                          }
                                        : prev,
                                    )
                                  }
                                  className="mt-0.5 rounded border-input"
                                />
                                <span>
                                  I explicitly confirm I have verified this
                                  operation&apos;s billing status in Treg.
                                </span>
                              </label>

                              <div className="flex justify-end gap-2">
                                <NotraButton
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={reconcilingBrandId !== null}
                                  onClick={() => setReconcileDraft(null)}
                                >
                                  Cancel
                                </NotraButton>
                                <NotraButton
                                  type="submit"
                                  size="sm"
                                  variant="primary"
                                  disabled={
                                    reconcilingBrandId !== null ||
                                    !reconcileDraft.confirmedCheckbox ||
                                    !confirmChargedCostValid
                                  }
                                >
                                  {reconcilingBrandId === r.brandId ? (
                                    <NotraSpinner className="size-3" />
                                  ) : null}
                                  Confirm Reconcile
                                </NotraButton>
                              </div>
                            </form>
                          )}
                        </div>
                      );
                    })}

                    {/* P0.8: Explicitly surface approved targets missing from run detail results */}
                    {missingApprovedBrands.map((missing) => (
                      <div
                        key={`missing-${missing.brandId}`}
                        data-testid={`treg-missing-${missing.brandId}`}
                        className="flex items-start justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/50 px-3 py-2.5 text-xs"
                      >
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              {missing.brandName}
                            </span>
                            <NotraStatusBadge
                              status="partial"
                              label="Missing outcome"
                            />
                          </div>
                          <p className="text-[11px] text-amber-900">
                            Approved target did not return a recorded outcome
                            (e.g. cached entry expired in queue). Re-quote to
                            import this brand.
                          </p>
                        </div>
                      </div>
                    ))}
                  </div>

                  {error && (
                    <div
                      role="alert"
                      className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
                    >
                      <AlertCircle className="mt-0.5 size-4 shrink-0" />
                      <span>{error}</span>
                    </div>
                  )}

                  <div className="flex justify-end">
                    <NotraButton
                      type="button"
                      variant="primary"
                      onClick={handleDismissFinishedResult}
                    >
                      Done
                    </NotraButton>
                  </div>
                </div>
              );
            })()
          ) : !vaultReady || !tregConfigured ? (
            <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-950">
              <p className="font-medium">
                {!vaultReady
                  ? devMode
                    ? "Vault master key is not configured (fail-closed)."
                    : "Encryption setup is required before connecting an Ad Library key."
                  : "Connect your Meta Ad Library key in Settings first."}
              </p>
              <p className="text-amber-800">
                {devMode
                  ? "Configure your separated master key and save your Treg token in Settings Vault to run metered Meta Ad Library lookups."
                  : "Once connected in Settings, you can review the exact cost before importing active Meta ads."}
              </p>
              <NotraButton
                type="button"
                variant="primary"
                onClick={() => {
                  handleDialogOpenChange(false);
                  onOpenSettings();
                }}
              >
                Open Settings
              </NotraButton>
            </div>
          ) : pinnedBrands.length === 0 ? (
            <div className="space-y-1.5 rounded-xl border border-border bg-muted/40 p-4 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">
                No brands have a Meta Page ID saved yet
              </p>
              <p>
                Open any brand from the sidebar, click{" "}
                <span className="font-medium text-foreground">
                  Brand Settings
                </span>
                , and add its Meta Page ID to enable Ad Library imports.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="space-y-2">
                <p className="text-xs font-medium text-foreground">
                  Select brands to import active ads for:
                </p>
                <div className="space-y-1.5">
                  {pinnedBrands.map((b) => (
                    <label
                      key={b.id}
                      className="flex cursor-pointer items-center justify-between rounded-lg border border-border px-3 py-2 text-xs hover:bg-muted/40"
                    >
                      <span className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={selectedIds.includes(b.id)}
                          disabled={loading}
                          onChange={() => toggleBrand(b.id)}
                          className="rounded border-input"
                        />
                        <span className="font-medium">{b.name}</span>
                        <span className="text-[11px] text-muted-foreground">
                          {b.domain}
                        </span>
                      </span>
                      <span className="font-mono text-[11px] text-indigo-700">
                        Page {b.overrides.metaPageId}
                      </span>
                    </label>
                  ))}
                </div>
              </div>

              {devMode ? (
                <div className="space-y-1.5">
                  <label className="block space-y-1">
                    <span className="block text-[11px] font-medium text-foreground">
                      Treg Provider Endpoint
                    </span>
                    <select
                      value={selectedEndpoint}
                      disabled={loading}
                      onChange={(e) => {
                        setQuote(null);
                        setSelectedEndpoint(
                          e.target.value as AllowlistedTregEndpoint,
                        );
                      }}
                      className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
                    >
                      <option value={SCRAPECREATORS_TREG_ENDPOINT}>
                        scrapecreators.v1-facebook-adlibrary-company-ads
                        (~$0.00188/call · default)
                      </option>
                      <option value={ALLOWLISTED_TREG_ENDPOINT}>
                        virloai.meta-ads.library.advertiser (~$0.01/call ·
                        fallback)
                      </option>
                    </select>
                  </label>
                </div>
              ) : (
                <div className="flex items-center justify-between rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-[11px] text-muted-foreground">
                  <span>
                    Source:{" "}
                    <strong className="text-foreground">
                      {selectedEndpoint === SCRAPECREATORS_TREG_ENDPOINT
                        ? "ScrapeCreators (Rich creatives & impression order)"
                        : "Virlo Meta Ads (Fallback)"}
                    </strong>
                  </span>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      setQuote(null);
                      setSelectedEndpoint((prev) =>
                        prev === SCRAPECREATORS_TREG_ENDPOINT
                          ? ALLOWLISTED_TREG_ENDPOINT
                          : SCRAPECREATORS_TREG_ENDPOINT,
                      );
                    }}
                    className="cursor-pointer font-medium text-indigo-700 hover:underline"
                  >
                    {selectedEndpoint === SCRAPECREATORS_TREG_ENDPOINT
                      ? "Use fallback"
                      : "Use default"}
                  </button>
                </div>
              )}

              {quote && (
                <div
                  data-testid="treg-quote-summary"
                  className="space-y-2.5 rounded-xl border border-indigo-200 bg-indigo-50/60 p-4 text-xs"
                >
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-950">
                      <ShieldCheck className="size-4 text-indigo-700" />
                      Confirmed Cost Estimate
                    </span>
                    <span className="font-mono font-semibold text-indigo-950">
                      Total: {formatUsd(quote.quotedTotalUsd)}
                    </span>
                  </div>
                  <div className="grid grid-cols-3 gap-2 text-[11px] text-indigo-900">
                    <div>Rate: {formatUsd(quote.unitPriceUsd)}/brand</div>
                    <div>Billable calls: {quote.uncachedCalls}</div>
                    <div>Cached calls: {quote.cachedCalls} ($0)</div>
                  </div>

                  {quote.targets.length > 0 && (
                    <div className="space-y-1 rounded-lg border border-indigo-200/70 bg-white/80 p-2.5">
                      {quote.targets.map((target) => (
                        <div
                          key={target.brandId}
                          className="flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span className="truncate font-medium text-foreground">
                            {target.brandName}
                          </span>
                          <span className="shrink-0 font-mono text-indigo-950">
                            {target.cached
                              ? "$0.00 (cached)"
                              : target.deduplicatedTarget
                                ? "$0.00 (deduped)"
                                : formatUsd(target.estimatedCostUsd)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="space-y-0.5 rounded-md border border-indigo-200/70 bg-white/70 px-2.5 py-1.5 font-mono text-[10px] text-indigo-950">
                    <div>Approval Token: {quote.approvalTokenId}</div>
                    {devMode && <div>Endpoint: {quote.endpoint}</div>}
                    <div>Expires: {quote.expiresAt}</div>
                  </div>
                </div>
              )}

              {error && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
                >
                  <AlertCircle className="mt-0.5 size-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2">
                <NotraButton
                  type="button"
                  variant="secondary"
                  onClick={() => handleDialogOpenChange(false)}
                  disabled={loading}
                >
                  Cancel ($0)
                </NotraButton>
                {!quote ? (
                  <NotraButton
                    type="button"
                    variant="primary"
                    onClick={() => void handleRequestQuote()}
                    disabled={
                      loading ||
                      selectedIds.length === 0 ||
                      !resolvedWorkspaceId
                    }
                  >
                    {loading && <NotraSpinner />}
                    Check Cost Estimate
                  </NotraButton>
                ) : (
                  <NotraButton
                    type="button"
                    variant="accent"
                    onClick={() => void handleApproveAndExecute()}
                    disabled={loading || !resolvedWorkspaceId}
                  >
                    {loading && <NotraSpinner />}
                    Approve &amp; Import ({formatUsd(quote.quotedTotalUsd)})
                  </NotraButton>
                )}
              </div>
            </div>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
