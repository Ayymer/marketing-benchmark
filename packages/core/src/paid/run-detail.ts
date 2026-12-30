import { and, asc, eq, inArray } from "drizzle-orm";
import type { AppDbOrTx } from "../db/client.js";
import { parseJsonText, readJsonb } from "../db/jsonb.js";
import {
  observations,
  projectBrands,
  projects,
  runs,
} from "../db/schema/projects.js";
import {
  approvalTokens,
  paidOperationAttempts,
  paidOperations,
} from "../db/schema/vault-paid.js";
import {
  assertWorkspaceId,
  formatIso,
  formatNullableIso,
} from "../services/workspace-scope.js";
import type {
  BrandOverrides,
  ObservationError,
  ObservationEvidence,
  ObservationLink,
  ObservationRecord,
  ObservationStatus,
  PaidAdsValue,
  RunInputsSnapshot,
} from "../shared/types.js";
import { makeTregCacheKey } from "./canonical.js";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  type AllowlistedTregEndpoint,
  getTregEndpointMeta,
  isAllowlistedTregEndpoint,
} from "./endpoints.js";
import {
  microToUsd,
  type PaidAttemptStatus,
  type PaidBrandExecutionResult,
  type PaidResolutionAuditRecord,
  type PaidRunDetailResponse,
  type RunCostStatus,
} from "./types.js";

function parseResolutionAudit(
  raw: Record<string, unknown> | null | undefined,
): PaidResolutionAuditRecord | null {
  if (!raw || typeof raw !== "object") return null;
  if (
    (raw.resolution === "confirmed_charged" ||
      raw.resolution === "confirmed_not_charged") &&
    typeof raw.resolvedByUserId === "string" &&
    typeof raw.auditNote === "string" &&
    typeof raw.resolvedAt === "string" &&
    typeof raw.confirmedCostMicro === "number" &&
    typeof raw.resolvedCostUsd === "number"
  ) {
    return {
      resolution: raw.resolution,
      confirmedCostMicro: raw.confirmedCostMicro,
      resolvedCostUsd: raw.resolvedCostUsd,
      resolvedByUserId: raw.resolvedByUserId,
      actorRole: "owner",
      auditNote: raw.auditNote,
      resolvedAt: raw.resolvedAt,
    };
  }
  return null;
}

function resolveSnapshotTargetIdentifier(
  brand: { domain: string; name: string; overrides: BrandOverrides },
  endpoint: AllowlistedTregEndpoint,
): string {
  const meta = getTregEndpointMeta(endpoint);
  if (meta.targetKind === "meta_page_id") {
    return brand.overrides.metaPageId?.trim() ?? "";
  }
  if (meta.targetKind === "domain") {
    return (
      brand.overrides.googleAdvertiserDomain?.trim() ||
      brand.domain ||
      ""
    )
      .toLowerCase()
      .replace(/^www\./, "");
  }
  if (meta.channel === "tiktok") {
    return (
      brand.overrides.tiktokAdvertiserQuery?.trim() ||
      brand.name.trim() ||
      brand.domain.trim()
    );
  }
  return (
    brand.overrides.linkedinAdvertiserName?.trim() ||
    brand.name.trim() ||
    brand.domain.trim()
  );
}

function attemptStatusToCostStatus(status: PaidAttemptStatus): RunCostStatus {
  switch (status) {
    case "completed":
      return "confirmed";
    case "uncertain":
    case "dispatching":
      return "uncertain";
    default:
      return "not_charged";
  }
}

/**
 * Deterministically reconstructs `{ run, observations, result }` (preserving
 * `result.results` per-brand compatibility for `GET /api/runs/:id` per Rev 2.1
 * §6.1) from `observations`, durable `paid_operation_attempts`, `paid_operations`,
 * and `approval_tokens.uncached_targets_json` — so crashed targets without
 * observations AND owner-resolved targets render accurately (P1.4).
 */
export async function getPaidRunDetail(
  db: AppDbOrTx,
  workspaceId: string,
  runId: string,
): Promise<PaidRunDetailResponse | null> {
  const wsId = assertWorkspaceId(workspaceId);

  const [joined] = await db
    .select({
      run: runs,
      project: projects,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .where(and(eq(runs.id, runId), eq(projects.workspaceId, wsId)))
    .limit(1);

  if (!joined) return null;
  const { run } = joined;

  const obsRows = await db
    .select({
      obs: observations,
      brandName: projectBrands.name,
    })
    .from(observations)
    .innerJoin(projectBrands, eq(projectBrands.id, observations.brandId))
    .where(
      and(
        eq(observations.runId, run.id),
        eq(observations.projectId, run.projectId),
      ),
    )
    .orderBy(asc(projectBrands.position), asc(observations.fetchedAt));

  const attemptRows = await db
    .select()
    .from(paidOperationAttempts)
    .where(
      and(
        eq(paidOperationAttempts.workspaceId, wsId),
        eq(paidOperationAttempts.runId, run.id),
      ),
    )
    .orderBy(
      asc(paidOperationAttempts.reservedAt),
      asc(paidOperationAttempts.id),
    );

  const opKeys = [...new Set(attemptRows.map((a) => a.operationKey))];
  const paidOpRows =
    opKeys.length > 0
      ? await db
          .select()
          .from(paidOperations)
          .where(
            and(
              eq(paidOperations.workspaceId, wsId),
              inArray(paidOperations.operationKey, opKeys),
            ),
          )
      : [];
  const paidOpByKey = new Map(paidOpRows.map((op) => [op.operationKey, op]));

  const approvalTokenIds = [
    ...new Set(attemptRows.map((a) => a.approvalTokenId)),
  ];
  const tokenRows =
    approvalTokenIds.length > 0
      ? await db
          .select()
          .from(approvalTokens)
          .where(
            and(
              eq(approvalTokens.workspaceId, wsId),
              inArray(approvalTokens.tokenId, approvalTokenIds),
            ),
          )
      : [];
  const primaryToken = tokenRows[0];
  const approvedTargetKeys = primaryToken
    ? parseJsonText<string[]>(primaryToken.uncachedTargetsJson, [])
    : opKeys;

  const progress = readJsonb<Record<string, unknown>>(run.progressJson, {});
  const inputsSnapshot = readJsonb<Record<string, unknown>>(
    run.inputsSnapshotJson,
    {},
  );
  const typedSnapshot = inputsSnapshot as unknown as Partial<RunInputsSnapshot>;
  const snapshotBrands = Array.isArray(typedSnapshot.brands)
    ? typedSnapshot.brands
    : [];

  const rawEndpoint =
    primaryToken?.endpoint ??
    (typeof progress.endpoint === "string"
      ? progress.endpoint
      : (obsRows[0]?.obs.endpoint ?? ALLOWLISTED_TREG_ENDPOINT));
  const endpoint: AllowlistedTregEndpoint = isAllowlistedTregEndpoint(
    rawEndpoint,
  )
    ? rawEndpoint
    : ALLOWLISTED_TREG_ENDPOINT;
  const endpointMeta = getTregEndpointMeta(endpoint);
  const country = (
    typedSnapshot.country ?? joined.project.country
  ).toUpperCase();

  // Map snapshot brands -> operationKey so we can match attempts even when no observation was persisted
  const brandsByOpKey = new Map<
    string,
    Array<{ id: string; name: string; domain: string }>
  >();
  const opKeyByBrandId = new Map<string, string>();
  for (const sb of snapshotBrands) {
    const targetId = resolveSnapshotTargetIdentifier(
      {
        domain: sb.domain,
        name: sb.name,
        overrides: sb.overrides ?? {},
      },
      endpoint,
    );
    if (!targetId) continue;
    const opKey = makeTregCacheKey(endpoint, targetId, country);
    opKeyByBrandId.set(sb.id, opKey);
    const list = brandsByOpKey.get(opKey) ?? [];
    list.push({ id: sb.id, name: sb.name, domain: sb.domain });
    brandsByOpKey.set(opKey, list);
  }

  const attemptByOpKey = new Map(attemptRows.map((a) => [a.operationKey, a]));

  const hydratedObservations: ObservationRecord[] = obsRows.map(({ obs }) => ({
    id: obs.id,
    projectId: obs.projectId,
    runId: obs.runId,
    brandId: obs.brandId,
    capability: obs.capability,
    provider: obs.provider,
    endpoint: obs.endpoint,
    schemaVersion: obs.schemaVersion,
    status: obs.status as ObservationStatus,
    latencyMs: obs.latencyMs,
    cached: obs.cached,
    costUsd: obs.costUsd,
    evidence: readJsonb<ObservationEvidence>(obs.evidenceJson, {}),
    typedValue: readJsonb<Record<string, unknown>>(obs.typedValueJson, {}),
    warnings: readJsonb<string[]>(obs.warningsJson, []),
    links: readJsonb<ObservationLink[]>(obs.linksJson, []),
    error: obs.errorJson
      ? readJsonb<ObservationError | null>(obs.errorJson, null)
      : null,
    fetchedAt: formatIso(obs.fetchedAt),
  }));

  const coveredBrandIds = new Set<string>();
  const coveredOpKeys = new Set<string>();
  const attributedResolvedOpKeys = new Set<string>();
  const brandResults: PaidBrandExecutionResult[] = obsRows.map(
    ({ obs, brandName }) => {
      coveredBrandIds.add(obs.brandId);
      const opKey = opKeyByBrandId.get(obs.brandId);
      if (opKey) coveredOpKeys.add(opKey);
      const attempt = opKey ? attemptByOpKey.get(opKey) : undefined;
      const paidOp = opKey ? paidOpByKey.get(opKey) : undefined;
      const resolutionAudit = parseResolutionAudit(
        attempt?.resolutionAuditJson ??
          (attempt && paidOp?.lastAttemptId === attempt.id
            ? paidOp.resolutionAuditJson
            : null),
      );

      const typed = readJsonb<PaidAdsValue>(obs.typedValueJson, {
        mode: "advertiser_snapshot",
      });
      const errObj = obs.errorJson
        ? readJsonb<ObservationError | null>(obs.errorJson, null)
        : null;

      // Owner resolution overrides stale observation cost status/amount cleanly,
      // attributing an owner-confirmed charge ONCE per deduplicated operationKey (P1.1)!
      const effectiveCostStatus: RunCostStatus = resolutionAudit
        ? resolutionAudit.resolution === "confirmed_charged"
          ? "confirmed"
          : "not_charged"
        : (typed.costStatus ??
          (obs.cached ? "free" : (run.costStatus as RunCostStatus)));

      let effectiveCostUsd = obs.costUsd;
      if (resolutionAudit) {
        const dedupeKey = opKey ?? attempt?.id ?? obs.id;
        if (!attributedResolvedOpKeys.has(dedupeKey)) {
          attributedResolvedOpKeys.add(dedupeKey);
          effectiveCostUsd = resolutionAudit.resolvedCostUsd;
        } else {
          effectiveCostUsd = 0;
        }
      }

      return {
        brandId: obs.brandId,
        brandName,
        status: obs.status,
        cached: obs.cached,
        costUsd: effectiveCostUsd,
        costStatus: effectiveCostStatus,
        costSource: typed.costSource ?? (obs.cached ? "cache" : "none"),
        activeAdCount: typed.activeAdCount ?? null,
        adsReturned: typed.adsReturned ?? 0,
        truncated: Boolean(typed.truncated),
        error: errObj?.message ?? null,
        ...(opKey ? { operationKey: opKey } : {}),
        ...(attempt
          ? {
              attemptId: attempt.id,
              attemptStatus: attempt.status as PaidAttemptStatus,
              resolutionAudit,
            }
          : {}),
      };
    },
  );

  // Reconstruct targets for attempts / approved uncached keys that crashed BEFORE
  // writing an observation row (e.g. crash before HTTP or before post-HTTP commit) (P1.4)!
  const orderedKeysToInspect = [
    ...new Set([
      ...approvedTargetKeys,
      ...attemptRows.map((a) => a.operationKey),
    ]),
  ];

  for (const opKey of orderedKeysToInspect) {
    if (coveredOpKeys.has(opKey)) continue;
    const attempt = attemptByOpKey.get(opKey);
    if (!attempt) continue;

    const paidOp = paidOpByKey.get(opKey);
    // P1.2: Only fall back to paidOperation.resolutionAuditJson when it refers to THIS exact attempt!
    const resolutionAudit = parseResolutionAudit(
      attempt.resolutionAuditJson ??
        (paidOp?.lastAttemptId === attempt.id
          ? paidOp.resolutionAuditJson
          : null),
    );
    const attemptStatus = attempt.status as PaidAttemptStatus;
    const effectiveCostStatus: RunCostStatus = resolutionAudit
      ? resolutionAudit.resolution === "confirmed_charged"
        ? "confirmed"
        : "not_charged"
      : attemptStatusToCostStatus(attemptStatus);
    const effectiveCostUsd = resolutionAudit
      ? resolutionAudit.resolvedCostUsd
      : attemptStatus === "completed"
        ? microToUsd(attempt.unitPriceMicro)
        : 0;

    const matchedBrands = (brandsByOpKey.get(opKey) ?? []).filter(
      (b) => !coveredBrandIds.has(b.id),
    );
    const targetsToEmit =
      matchedBrands.length > 0
        ? matchedBrands
        : [
            {
              id: `op:${opKey.slice(0, 12)}`,
              name: paidOp?.metaPageId ?? opKey.slice(0, 12),
              domain: "",
            },
          ];

    for (let idx = 0; idx < targetsToEmit.length; idx += 1) {
      const target = targetsToEmit[idx];
      if (!target) continue;
      brandResults.push({
        brandId: target.id,
        brandName: target.name,
        status:
          attemptStatus === "completed"
            ? "ok"
            : attemptStatus === "reserved" || attemptStatus === "dispatching"
              ? attemptStatus
              : "error",
        cached: false,
        costUsd: idx === 0 ? effectiveCostUsd : 0,
        costStatus: effectiveCostStatus,
        costSource: resolutionAudit ? "provider_header" : "none",
        activeAdCount: null,
        adsReturned: 0,
        truncated: false,
        error:
          attemptStatus === "uncertain"
            ? "Interrupted paid attempt with no persisted observation; marked uncertain pending owner reconciliation."
            : attemptStatus === "failed_not_charged"
              ? resolutionAudit
                ? `Resolved as confirmed_not_charged (${resolutionAudit.auditNote}).`
                : "Cancelled or aborted before paid dispatch ($0.00 charged)."
              : attemptStatus === "completed" && resolutionAudit
                ? null
                : `Attempt currently ${attemptStatus}.`,
        operationKey: opKey,
        attemptId: attempt.id,
        attemptStatus,
        resolutionAudit,
      });
    }
  }

  return {
    run: {
      id: run.id,
      projectId: run.projectId,
      status: run.status,
      layerScope: run.layerScope,
      quotedCostUsd: run.quotedCostUsd,
      actualCostUsd: run.actualCostUsd,
      costStatus: run.costStatus as RunCostStatus,
      revision: run.revision,
      startedAt: formatIso(run.startedAt),
      updatedAt: formatNullableIso(run.updatedAt),
      dispatchedAt: formatNullableIso(run.dispatchedAt),
      completedAt: formatNullableIso(run.completedAt),
      progress,
      inputsSnapshot,
    },
    observations: hydratedObservations,
    result: {
      runId: run.id,
      workspaceId: wsId,
      projectId: run.projectId,
      endpoint,
      channel: endpointMeta.channel,
      status: run.status as "queued" | "running" | "completed" | "failed",
      quotedCostUsd: run.quotedCostUsd,
      actualCostUsd: run.actualCostUsd,
      costStatus: run.costStatus as RunCostStatus,
      results: brandResults,
    },
  };
}
