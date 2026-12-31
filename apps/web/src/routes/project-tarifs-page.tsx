import {
  type BrandInput,
  type ClientPoolEstimateRecord,
  type DatagouvSyncResult,
  type FeeScheduleRecord,
  formatCurrencyEur,
  formatShortDate,
  type ProjectMonetizationReport,
} from "@perca/core/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Building2,
  CheckCircle2,
  Landmark,
  Lock,
  RefreshCw,
  Users,
} from "lucide-react";
import * as React from "react";
import { useAuth } from "../auth/auth-context";
import {
  NotraButton,
  NotraEmpty,
  NotraFramedTable,
  NotraSkeleton,
  NotraSpinner,
  NotraStatusBadge,
} from "../components/notra/primitives";
import { useOptionalProjectWorkspace } from "../components/workspace/project-workspace-context";
import { apiFetchJson } from "../lib/api-client";
import { useAppFetch } from "../lib/fetch-context";
import { queryKeys } from "../lib/query-keys";

interface TarifsListResponse {
  schedules: FeeScheduleRecord[];
}

interface ClientPoolResponse {
  estimate: ClientPoolEstimateRecord | null;
}

const PERSONA_LABELS: Record<
  keyof ClientPoolEstimateRecord["personaMix"],
  string
> = {
  everyday_digital_pct: "Everyday Digital",
  frequent_traveler_pct: "Frequent Traveler",
  investor_affluent_pct: "Investor / Affluent",
  occasional_edge_pct: "Occasional / Edge",
};

function formatFeeCell(val: number | null | undefined, suffix = "€"): string {
  if (val === null || val === undefined) return "—";
  if (suffix === "%") return `${val.toFixed(2)}%`;
  return formatCurrencyEur(val);
}

export interface ProjectTarifsPageProps {
  projectId?: string;
  workspaceId?: string | null;
  brands?: BrandInput[];
  canWrite?: boolean;
  fetch?: typeof globalThis.fetch;
}

export function ProjectTarifsPage({
  projectId: explicitProjectId,
  workspaceId: explicitWorkspaceId,
  brands: explicitBrands,
  canWrite: explicitCanWrite,
  fetch: customFetch,
}: ProjectTarifsPageProps = {}) {
  const ctx = useOptionalProjectWorkspace();
  const auth = useAuth();
  const queryClient = useQueryClient();
  const appFetch = useAppFetch(customFetch ?? ctx?.fetch);

  const projectId = explicitProjectId ?? ctx?.projectId ?? "";
  const workspaceId =
    explicitWorkspaceId !== undefined
      ? explicitWorkspaceId
      : (ctx?.workspaceId ?? auth.activeWorkspaceId);
  const brands = explicitBrands ?? ctx?.detail?.brands ?? [];
  const canWrite =
    explicitCanWrite !== undefined
      ? explicitCanWrite
      : (ctx?.canWrite ?? (auth.role === "owner" || auth.role === "editor"));

  const [scopeFilter, setScopeFilter] = React.useState<
    "all" | "brands" | "benchmarks"
  >("all");
  const [selectedBrandId, setSelectedBrandId] = React.useState<string>(
    brands[0]?.id ?? "",
  );
  const [syncing, setSyncing] = React.useState(false);
  const [syncResult, setSyncResult] = React.useState<DatagouvSyncResult | null>(
    null,
  );
  const [syncError, setSyncError] = React.useState<string | null>(null);

  const scopeKey = `${workspaceId ?? "__unbound__"}::${projectId}`;
  const requestGenRef = React.useRef(0);
  const isMountedRef = React.useRef(true);
  const syncAbortRef = React.useRef<AbortController | null>(null);
  const latestScopeRef = React.useRef(scopeKey);
  latestScopeRef.current = scopeKey;

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      requestGenRef.current += 1;
      syncAbortRef.current?.abort();
      syncAbortRef.current = null;
    };
  }, []);

  // Reset transient state & abort in-flight sync on workspace/project change
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scope reset
  React.useEffect(() => {
    requestGenRef.current += 1;
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
    setSyncing(false);
    setSyncResult(null);
    setSyncError(null);
    setScopeFilter("all");
  }, [scopeKey]);

  React.useEffect(() => {
    if (brands.length === 0) {
      setSelectedBrandId("");
      return;
    }
    if (!brands.some((b) => b.id === selectedBrandId)) {
      setSelectedBrandId(brands[0]?.id ?? "");
    }
  }, [brands, selectedBrandId]);

  const tarifsQuery = useQuery({
    queryKey: workspaceId
      ? queryKeys.projects.tarifs(workspaceId, projectId)
      : ["ws", "__none__", "projects", projectId, "tarifs"],
    enabled: Boolean(workspaceId && projectId),
    queryFn: ({ signal }) =>
      apiFetchJson<TarifsListResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/tarifs`,
        {
          method: "GET",
          workspaceId,
          signal,
          fetch: appFetch,
        },
      ),
  });

  const monetizationQuery = useQuery({
    queryKey: workspaceId
      ? queryKeys.projects.tarifs(workspaceId, projectId, {
          view: "monetization",
        })
      : ["ws", "__none__", "projects", projectId, "tarifs", "monetization"],
    enabled: Boolean(workspaceId && projectId),
    queryFn: ({ signal }) =>
      apiFetchJson<ProjectMonetizationReport>(
        `/api/projects/${encodeURIComponent(projectId)}/tarifs/monetization`,
        {
          method: "GET",
          workspaceId,
          signal,
          fetch: appFetch,
        },
      ),
  });

  const clientPoolQuery = useQuery({
    queryKey: workspaceId
      ? queryKeys.projects.tarifs(workspaceId, projectId, {
          clientPoolBrandId: selectedBrandId || null,
        })
      : [
          "ws",
          "__none__",
          "projects",
          projectId,
          "tarifs",
          "client-pool",
          selectedBrandId,
        ],
    enabled: Boolean(workspaceId && projectId && selectedBrandId),
    queryFn: ({ signal }) =>
      apiFetchJson<ClientPoolResponse>(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(selectedBrandId)}/client-pool`,
        {
          method: "GET",
          workspaceId,
          signal,
          fetch: appFetch,
        },
      ),
  });

  const handleSyncDatagouv = async () => {
    if (!canWrite || syncing || !workspaceId || !projectId) return;

    syncAbortRef.current?.abort();
    const controller = new AbortController();
    syncAbortRef.current = controller;

    const capturedScope = scopeKey;
    const capturedWorkspaceId = workspaceId;
    const capturedProjectId = projectId;
    const gen = ++requestGenRef.current;

    setSyncing(true);
    setSyncError(null);
    setSyncResult(null);

    try {
      const result = await apiFetchJson<DatagouvSyncResult>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/tarifs/sync-datagouv`,
        {
          method: "POST",
          workspaceId: capturedWorkspaceId,
          json: {},
          signal: controller.signal,
          fetch: appFetch,
        },
      );
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestScopeRef.current !== capturedScope ||
        requestGenRef.current !== gen
      ) {
        return;
      }
      setSyncResult(result);
      await queryClient.invalidateQueries({
        queryKey: [
          "ws",
          capturedWorkspaceId,
          "projects",
          capturedProjectId,
          "tarifs",
        ],
      });
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        latestScopeRef.current !== capturedScope ||
        requestGenRef.current !== gen
      ) {
        return;
      }
      setSyncError(
        err instanceof Error
          ? err.message
          : "Failed to sync data.gouv banking tarifs.",
      );
    } finally {
      if (
        isMountedRef.current &&
        latestScopeRef.current === capturedScope &&
        requestGenRef.current === gen
      ) {
        setSyncing(false);
      }
    }
  };

  const schedules = tarifsQuery.data?.schedules ?? [];
  const filteredSchedules = React.useMemo(() => {
    if (scopeFilter === "brands") {
      return schedules.filter((s) => !s.isMarketBenchmark);
    }
    if (scopeFilter === "benchmarks") {
      return schedules.filter((s) => s.isMarketBenchmark);
    }
    return schedules;
  }, [schedules, scopeFilter]);

  const estimate = clientPoolQuery.data?.estimate ?? null;
  const monetization = monetizationQuery.data ?? null;

  return (
    <div className="space-y-6" data-testid="project-tarifs-page">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">
            French Banking Tarifs &amp; Client Pool
          </h3>
          <p className="text-xs text-muted-foreground">
            CCSF standardized fee schedules, traditional market benchmarks, and
            active acquisition client-pool estimates.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-border bg-card p-0.5 text-xs">
            {(
              [
                ["all", "All"],
                ["brands", "Competitors"],
                ["benchmarks", "Market Benchmarks"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setScopeFilter(key)}
                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  scopeFilter === key
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {canWrite && (
            <NotraButton
              variant="primary"
              disabled={syncing}
              onClick={() => void handleSyncDatagouv()}
            >
              {syncing ? <NotraSpinner /> : <RefreshCw className="size-3.5" />}
              {syncing ? "Syncing data.gouv..." : "Sync data.gouv Tarifs"}
            </NotraButton>
          )}
        </div>
      </div>

      {syncResult && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-4 py-3 text-xs text-emerald-900"
        >
          <CheckCircle2 className="size-4 shrink-0 text-emerald-700" />
          <span>
            Synced data.gouv tarifs: {syncResult.createdCount} created,{" "}
            {syncResult.updatedCount} updated, {syncResult.skippedLockedCount}{" "}
            human-locked preserved.
          </span>
        </div>
      )}

      {syncError && (
        <div
          role="alert"
          className="rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
        >
          {syncError}
        </div>
      )}

      {/* Fee Schedules Table */}
      <section className="space-y-2.5">
        <div className="flex items-center justify-between">
          <h4 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            <Landmark className="size-3.5" />
            Fee Schedules ({filteredSchedules.length})
          </h4>
          {monetizationQuery.isError ? (
            <span
              role="alert"
              data-testid="tarifs-monetization-error"
              className="inline-flex items-center gap-2 text-xs text-destructive"
            >
              <span>
                {monetizationQuery.error instanceof Error
                  ? monetizationQuery.error.message
                  : "Failed to load market baseline."}
              </span>
              <button
                type="button"
                onClick={() => void monetizationQuery.refetch()}
                className="cursor-pointer font-medium underline"
              >
                Retry
              </button>
            </span>
          ) : monetization?.traditionalBaseline.averageAnnualFixedTotalEur !=
            null ? (
            <span className="text-xs text-muted-foreground">
              Traditional FR Baseline Avg Fixed:{" "}
              <strong className="font-semibold text-foreground">
                {formatCurrencyEur(
                  monetization.traditionalBaseline.averageAnnualFixedTotalEur,
                )}
                /yr
              </strong>
            </span>
          ) : null}
        </div>

        {tarifsQuery.isLoading ? (
          <NotraSkeleton className="h-44 w-full" radius="xl" />
        ) : tarifsQuery.isError ? (
          <div
            role="alert"
            data-testid="tarifs-list-error"
            className="space-y-2 rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-xs text-destructive"
          >
            <p>
              {tarifsQuery.error instanceof Error
                ? tarifsQuery.error.message
                : "Failed to load fee schedules."}
            </p>
            <NotraButton
              variant="secondary"
              size="sm"
              onClick={() => void tarifsQuery.refetch()}
            >
              Retry
            </NotraButton>
          </div>
        ) : filteredSchedules.length === 0 ? (
          <div className="rounded-xl border border-border bg-card">
            <NotraEmpty
              icon={<Landmark className="size-5 text-primary" />}
              title="No fee schedules recorded"
              description="Sync the official CCSF data.gouv French banking tariff dataset or add brand fee schedules."
            />
          </div>
        ) : (
          <NotraFramedTable>
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-table-frame/70 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  <th className="px-4 py-3">Bank &amp; Offer</th>
                  <th className="px-3 py-3">Source / Lock</th>
                  <th className="px-3 py-3 text-right">Monthly Sub</th>
                  <th className="px-3 py-3 text-right">Annual Account</th>
                  <th className="px-3 py-3 text-right">Annual Card</th>
                  <th className="px-3 py-3 text-right">FX Payment</th>
                  <th className="px-3 py-3 text-right">Inactivity / mo</th>
                  <th className="px-3 py-3 text-right">Effective</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/70">
                {filteredSchedules.map((schedule) => (
                  <tr
                    key={schedule.id}
                    data-testid={`tarif-row-${schedule.id}`}
                    className="hover:bg-muted/30"
                  >
                    <td className="px-4 py-3">
                      <div className="font-medium text-foreground">
                        {schedule.bankName}
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {schedule.offerName}
                      </div>
                      {schedule.frontDoorHook && (
                        <div className="mt-0.5 text-[10px] text-indigo-700">
                          {schedule.frontDoorHook}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                          {schedule.sourceType}
                        </span>
                        {schedule.isMarketBenchmark && (
                          <span className="rounded border border-sky-200 bg-sky-50 px-1.5 py-0.5 text-[10px] font-medium text-sky-800">
                            Benchmark
                          </span>
                        )}
                        {schedule.humanLocked && (
                          <span
                            data-testid={`tarif-locked-badge-${schedule.id}`}
                            className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-900"
                          >
                            <Lock className="size-2.5" />
                            Human Locked
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatFeeCell(schedule.monthlySubscriptionEur)}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatFeeCell(schedule.annualAccountFeeEur)}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatFeeCell(schedule.annualCardFeeEur)}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatFeeCell(schedule.fxPaymentPct, "%")}
                    </td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatFeeCell(schedule.inactivityFeeMonthEur)}
                    </td>
                    <td className="px-3 py-3 text-right text-[11px] text-muted-foreground">
                      {schedule.effectiveDate
                        ? formatShortDate(schedule.effectiveDate)
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </NotraFramedTable>
        )}
      </section>

      {/* Client Pool View */}
      <section className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Users className="size-4 text-indigo-600" />
            <h4 className="text-sm font-semibold text-foreground">
              Client Pool &amp; Persona Mix
            </h4>
          </div>

          {brands.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {brands.map((brand) => (
                <button
                  key={brand.id}
                  type="button"
                  onClick={() => setSelectedBrandId(brand.id)}
                  className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                    selectedBrandId === brand.id
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-border bg-background text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {brand.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {!selectedBrandId ? (
          <p className="text-xs text-muted-foreground">
            Add brands to this project to inspect client pool estimates.
          </p>
        ) : clientPoolQuery.isLoading ? (
          <NotraSkeleton className="h-28 w-full" />
        ) : clientPoolQuery.isError ? (
          <div
            role="alert"
            data-testid="client-pool-error"
            className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
          >
            <p>
              {clientPoolQuery.error instanceof Error
                ? clientPoolQuery.error.message
                : "Failed to load client pool estimate."}
            </p>
            <NotraButton
              variant="secondary"
              size="sm"
              onClick={() => void clientPoolQuery.refetch()}
            >
              Retry
            </NotraButton>
          </div>
        ) : !estimate ? (
          <p className="text-xs text-muted-foreground">
            No client pool estimate recorded for this brand yet.
          </p>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <NotraStatusBadge
                status={
                  estimate.confidence === "high"
                    ? "ok"
                    : estimate.confidence === "medium"
                      ? "partial"
                      : "unavailable"
                }
                label={`Confidence: ${estimate.confidence}`}
              />
              {estimate.humanLocked && (
                <span
                  data-testid="client-pool-locked-badge"
                  className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-900"
                >
                  <Lock className="size-3" />
                  Human Locked
                </span>
              )}
              {estimate.geoDistribution.hqCity && (
                <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2.5 py-0.5 text-[11px] text-muted-foreground">
                  <Building2 className="size-3" />
                  HQ: {estimate.geoDistribution.hqCity}
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-lg border border-border/80 bg-background/60 p-3">
                <h5 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Persona Mix Weights
                </h5>
                <div className="space-y-2">
                  {(
                    Object.entries(PERSONA_LABELS) as Array<
                      [keyof ClientPoolEstimateRecord["personaMix"], string]
                    >
                  ).map(([key, label]) => {
                    const pct = Math.round(estimate.personaMix[key] ?? 0);
                    return (
                      <div key={key} className="space-y-1">
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-foreground">{label}</span>
                          <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                            {pct}%
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full rounded-full bg-indigo-600"
                            style={{
                              width: `${Math.min(100, Math.max(0, pct))}%`,
                            }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2 rounded-lg border border-border/80 bg-background/60 p-3">
                <h5 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {estimate.acquisitionDemographics.poolLabel}
                </h5>
                <dl className="grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <dt className="text-[11px] text-muted-foreground">
                      Observed EU Reach
                    </dt>
                    <dd className="font-semibold tabular-nums text-foreground">
                      {estimate.acquisitionDemographics.totalObservedEuReach.toLocaleString()}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-muted-foreground">
                      Top Age Group
                    </dt>
                    <dd className="font-semibold text-foreground">
                      {estimate.acquisitionDemographics.topAgeRange
                        ? `${estimate.acquisitionDemographics.topAgeRange} (${estimate.acquisitionDemographics.topAgePct ?? 0}%)`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-muted-foreground">
                      Gender Split
                    </dt>
                    <dd className="text-foreground">
                      {estimate.acquisitionDemographics.malePct != null &&
                      estimate.acquisitionDemographics.femalePct != null
                        ? `${estimate.acquisitionDemographics.malePct}% M / ${estimate.acquisitionDemographics.femalePct}% F`
                        : "—"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] text-muted-foreground">
                      Primary Market
                    </dt>
                    <dd className="text-foreground">
                      {estimate.geoDistribution.primaryCountry || "FR"}
                    </dd>
                  </div>
                </dl>
                {estimate.acquisitionDemographics.methodologyNote && (
                  <p className="text-[11px] text-muted-foreground">
                    {estimate.acquisitionDemographics.methodologyNote}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
