import {
  type BrandInput,
  formatCurrencyEur,
  getStatusDisplay,
  type ObservationRecord,
} from "@perca/core/shared";
import { Code2, ExternalLink, FolderKanban } from "lucide-react";
import * as React from "react";
import {
  NotraButton,
  NotraSeparator,
  NotraStatusBadge,
} from "../../notra/primitives";
import { asCommsMarTech, asCompanyIdentity } from "./adapters";
import { SafeExternalLink } from "./shared";

export interface BrandCompanyTabProps {
  brand: BrandInput;
  companyObs?: ObservationRecord;
  trustObs?: ObservationRecord;
  observations: ObservationRecord[];
  devMode: boolean;
  /** Default-deny: must be explicitly `true` (owner/editor) to expose settings edit triggers. */
  canWrite?: boolean;
  onOpenSettings: () => void;
}

export function BrandCompanyTab({
  brand,
  companyObs,
  trustObs,
  observations,
  devMode,
  canWrite = false,
  onOpenSettings,
}: BrandCompanyTabProps) {
  const [expandedJson, setExpandedJson] = React.useState<
    Record<string, boolean>
  >({});

  // Reset expanded evidence state when switching brands.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional reset on brand switch
  React.useEffect(() => {
    setExpandedJson({});
  }, [brand.id]);

  const companyVal = asCompanyIdentity(companyObs);
  const trustVal = asCommsMarTech(trustObs);

  return (
    <div className="space-y-5">
      <div className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Operating Company Profile
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Public legal entity, headquarters, parent group, and disclosed
              financial context.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {companyObs && (
              <NotraStatusBadge
                status={
                  getStatusDisplay(companyObs.status, devMode).badgeStatus
                }
                label={getStatusDisplay(companyObs.status, devMode).label}
              />
            )}
            {canWrite && (
              <NotraButton
                variant="secondary"
                size="sm"
                onClick={onOpenSettings}
              >
                Pin Legal ID
              </NotraButton>
            )}
          </div>
        </div>

        {!companyObs ? (
          <p className="text-xs text-muted-foreground">
            Refresh data to look up public company records for {brand.name}.
          </p>
        ) : companyObs.status === "unavailable" ? (
          <div className="rounded-lg border border-border bg-muted/30 p-4 text-xs text-muted-foreground">
            Public company registry lookup is currently available for French
            markets (FR). You can still pin a Legal Entity ID in Brand Settings.
          </div>
        ) : !companyVal.match ? (
          <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50/70 p-4 text-xs text-amber-950">
            <p className="font-medium">
              No confident operating entity matched automatically
            </p>
            <p className="text-amber-900/90">
              {companyObs.warnings[0] ||
                `If ${brand.name} operates under a parent bank or holding company, add its 9-digit Legal Entity ID in Brand Settings.`}
            </p>
            {canWrite && (
              <NotraButton
                size="sm"
                variant="secondary"
                onClick={onOpenSettings}
              >
                Open Brand Settings
              </NotraButton>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {companyVal.parentEntityNote && (
              <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-3.5 py-2.5 text-xs text-amber-950">
                <strong className="font-semibold">Parent Group:</strong>{" "}
                {companyVal.parentEntityNote}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3">
              <div className="space-y-1 rounded-xl border border-border bg-background p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Legal Operating Entity
                </div>
                <div className="text-sm font-semibold text-foreground">
                  {companyVal.match.fullName ||
                    companyVal.match.legalName ||
                    "—"}
                </div>
                <div className="text-[11px] text-emerald-700">
                  {companyVal.match.active ? "Active entity" : "Inactive"}
                  {companyVal.matchConfidence !== "none"
                    ? ` · ${companyVal.matchConfidence} match`
                    : ""}
                </div>
              </div>

              <div className="space-y-1 rounded-xl border border-border bg-background p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Headquarters
                </div>
                <div className="text-sm font-semibold text-foreground">
                  {[companyVal.match.hqCity, companyVal.match.hqPostalCode]
                    .filter(Boolean)
                    .join(" ") || "Not listed"}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {companyVal.match.openEstablishments != null
                    ? `${companyVal.match.openEstablishments} active locations`
                    : "Location count unavailable"}
                </div>
              </div>

              <div className="space-y-1 rounded-xl border border-border bg-background p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Company Size &amp; History
                </div>
                <div className="text-sm font-semibold text-foreground">
                  {companyVal.match.category || "Unclassified"}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {companyVal.match.createdAt
                    ? `Founded ${companyVal.match.createdAt}`
                    : "Incorporation date unavailable"}
                </div>
              </div>

              <div className="space-y-1 rounded-xl border border-border bg-background p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Latest Disclosed Revenue
                </div>
                <div className="text-sm font-semibold tabular-nums text-foreground">
                  {formatCurrencyEur(companyVal.match.latestRevenueEur)}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {companyVal.match.latestFinanceYear
                    ? `FY ${companyVal.match.latestFinanceYear}`
                    : "Not disclosed in open registry"}
                </div>
              </div>

              <div className="space-y-1 rounded-xl border border-border bg-background p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  Latest Disclosed Net Income
                </div>
                <div className="text-sm font-semibold tabular-nums text-foreground">
                  {formatCurrencyEur(companyVal.match.latestNetIncomeEur)}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {companyVal.match.latestFinanceYear
                    ? `FY ${companyVal.match.latestFinanceYear}`
                    : "Not disclosed in open registry"}
                </div>
              </div>

              <div className="space-y-1 rounded-xl border border-border bg-background p-3.5">
                <div className="text-[11px] text-muted-foreground">
                  {devMode
                    ? "SIREN / SIRET & NAF Code"
                    : "Registration & Activity"}
                </div>
                <div className="font-mono text-sm font-semibold text-foreground">
                  {companyVal.match.siren || "—"}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {companyVal.match.siretSiege
                    ? `SIRET ${companyVal.match.siretSiege} · `
                    : ""}
                  Activity: {companyVal.match.nafCode || "n/a"}
                </div>
              </div>
            </div>

            {companyObs.links.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {companyObs.links.map((l) => (
                  <SafeExternalLink
                    key={`${l.label}-${l.url}`}
                    href={l.url}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                  >
                    {l.label} <ExternalLink className="size-3" />
                  </SafeExternalLink>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Dev Mode ONLY: Raw DNS / MarTech Details & Raw JSON Evidence */}
      {devMode && (
        <div className="space-y-4">
          <NotraSeparator />
          {trustObs && (
            <div className="space-y-4 rounded-xl border border-indigo-200/80 bg-indigo-50/25 p-5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-indigo-950">
                  <Code2 className="size-4 text-indigo-700" />
                  Dev Mode · DNS, DoH &amp; Pre-Consent MarTech Diagnostics
                </div>
                {trustVal.dns.dohFallbackUsed && (
                  <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 font-mono text-[10px] text-sky-800">
                    Cloudflare DoH fallback used
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 text-xs md:grid-cols-2">
                <div className="space-y-1.5 rounded-lg border border-border bg-card p-3">
                  <div className="font-semibold text-foreground">
                    Email DNS &amp; ESPs
                  </div>
                  <div className="space-y-1 font-mono text-[11px] text-muted-foreground">
                    <div>
                      SPF: {trustVal.dns.spfPresent ? "present" : "absent"}
                    </div>
                    <div>DMARC: {trustVal.dns.dmarcPolicy || "none"}</div>
                    <div>
                      DKIM selectors:{" "}
                      {trustVal.dns.dkimCommonSelectorsFound.join(", ") ||
                        "none"}
                    </div>
                    <div>
                      ESP providers:{" "}
                      {trustVal.dns.spfProviders.join(", ") || "none"}
                    </div>
                    <div>
                      MX: {trustVal.dns.mxHosts.slice(0, 3).join(", ") || "—"}
                    </div>
                    <div>
                      NS: {trustVal.dns.nsHosts.slice(0, 3).join(", ") || "—"}
                    </div>
                  </div>
                </div>

                <div className="space-y-1.5 rounded-lg border border-border bg-card p-3">
                  <div className="font-semibold text-foreground">
                    Infra &amp; MarTech Hints
                  </div>
                  <div className="space-y-1 text-[11px] text-muted-foreground">
                    <div>
                      Infra: {trustVal.infraHints.join(", ") || "None detected"}
                    </div>
                    <div>
                      MarTech ({trustVal.martechDetected.length}):{" "}
                      {trustVal.martechDetected
                        .map((m) => `${m.name} (${m.category})`)
                        .join(", ") || "None"}
                    </div>
                    <div>
                      robots.txt: HTTP {trustVal.robotsTxt.status} · Sitemap:{" "}
                      {trustVal.sitemap.reachable
                        ? `${trustVal.sitemap.type} (${trustVal.sitemap.entryCount} entries)`
                        : `HTTP ${trustVal.sitemap.status}`}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Raw JSON Evidence Explorer */}
          <div className="space-y-3 rounded-xl border border-border bg-card p-5">
            <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
              <FolderKanban className="size-4 text-indigo-700" />
              Dev Mode · Raw Observation JSON Evidence ({observations.length})
            </div>
            <div className="space-y-2">
              {observations.map((obs) => {
                const isOpen = Boolean(expandedJson[obs.id]);
                return (
                  <div
                    key={obs.id}
                    className="space-y-2 rounded-lg border border-border bg-background p-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-foreground">
                          {obs.capability}
                        </span>
                        <NotraStatusBadge status={obs.status} />
                        <span className="text-muted-foreground">
                          {obs.provider}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedJson((prev) => ({
                            ...prev,
                            [obs.id]: !prev[obs.id],
                          }))
                        }
                        className="inline-flex cursor-pointer items-center gap-1 text-indigo-700 hover:underline"
                      >
                        <Code2 className="size-3" />
                        {isOpen ? "Hide JSON" : "Inspect JSON"}
                      </button>
                    </div>
                    {isOpen && (
                      <pre className="max-h-72 overflow-auto rounded-lg bg-slate-950 p-3 font-mono text-[11px] text-slate-100">
                        {JSON.stringify(
                          {
                            provider: obs.provider,
                            endpoint: obs.endpoint,
                            status: obs.status,
                            latencyMs: obs.latencyMs,
                            cached: obs.cached,
                            costUsd: obs.costUsd,
                            evidence: obs.evidence,
                            typedValue: obs.typedValue,
                            warnings: obs.warnings,
                            error: obs.error,
                          },
                          null,
                          2,
                        )}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
