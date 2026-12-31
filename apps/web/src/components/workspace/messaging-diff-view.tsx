import {
  formatRelativeTime,
  getStatusDisplay,
  type HomepageMessagingDiff,
  type SetDiff,
  sanitizeHttpUrl,
} from "@perca/core/shared";
import {
  ArrowRight,
  ExternalLink,
  GitCompare,
  ShieldAlert,
} from "lucide-react";
import { NotraEmpty, NotraStatusBadge } from "../notra/primitives";

function DiffListBlock({
  title,
  diff,
}: {
  title: string;
  diff: SetDiff | null;
}) {
  if (!diff) return null;
  const hasAny =
    diff.added.length > 0 ||
    diff.removed.length > 0 ||
    diff.unchanged.length > 0;
  if (!hasAny) return null;

  return (
    <div className="space-y-1.5">
      <h5 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
        {title}
      </h5>
      <div className="space-y-1">
        {diff.added.map((item) => (
          <div
            key={`add-${item}`}
            className="rounded-md border border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5 text-xs text-emerald-950"
          >
            <span className="mr-1.5 font-mono font-semibold text-emerald-700">
              +
            </span>
            {item}
          </div>
        ))}
        {diff.removed.map((item) => (
          <div
            key={`rem-${item}`}
            className="rounded-md border border-rose-200 bg-rose-50/70 px-2.5 py-1.5 text-xs text-rose-950 line-through decoration-rose-400"
          >
            <span className="mr-1.5 inline-block font-mono font-semibold text-rose-700 no-underline">
              −
            </span>
            {item}
          </div>
        ))}
        {diff.added.length === 0 &&
          diff.removed.length === 0 &&
          diff.unchanged.slice(0, 3).map((item) => (
            <div
              key={`same-${item}`}
              className="rounded-md border border-border/70 bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground"
            >
              {item}
            </div>
          ))}
      </div>
    </div>
  );
}

export interface BrandMessagingDiffCardProps {
  diff: HomepageMessagingDiff;
  devMode?: boolean;
  onOpenBrand?: (brandId: string) => void;
}

export function BrandMessagingDiffCard({
  diff,
  devMode = false,
  onOpenBrand,
}: BrandMessagingDiffCardProps) {
  const sourceUrl = sanitizeHttpUrl(
    diff.afterMeta.finalUrl || diff.afterMeta.sourceUrl,
  );
  const statusDisplay = getStatusDisplay(diff.comparisonStatus, devMode);
  const beforeStatusDisplay = getStatusDisplay(
    diff.beforeStatus || "empty",
    devMode,
  );
  const afterStatusDisplay = getStatusDisplay(
    diff.afterStatus || "empty",
    devMode,
  );

  const friendlySummary =
    diff.comparisonStatus === "incomparable" && !devMode
      ? "One of the snapshots could not be accessed publicly, so changes were not assumed."
      : diff.summary;

  return (
    <div className="space-y-3.5 rounded-xl border border-border bg-card p-4 shadow-2xs">
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            {onOpenBrand ? (
              <button
                type="button"
                onClick={() => onOpenBrand(diff.brandId)}
                className="cursor-pointer text-sm font-semibold text-foreground hover:underline"
              >
                {diff.brandName}
              </button>
            ) : (
              <h4 className="text-sm font-semibold text-foreground">
                {diff.brandName}
              </h4>
            )}
            <span className="text-xs text-muted-foreground">{diff.domain}</span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {friendlySummary}
          </p>
        </div>
        <NotraStatusBadge
          status={statusDisplay.badgeStatus}
          label={statusDisplay.label}
        />
      </div>

      <div className="flex flex-wrap items-center gap-3 border-y border-border/60 py-2 text-[11px] text-muted-foreground">
        <span>
          Previous: {formatRelativeTime(diff.beforeMeta.capturedAt)} (
          {beforeStatusDisplay.label})
        </span>
        <span>→</span>
        <span>
          Latest: {formatRelativeTime(diff.afterMeta.capturedAt)} (
          {afterStatusDisplay.label})
        </span>
        {sourceUrl && (
          <a
            href={sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="ml-auto inline-flex items-center gap-1 font-medium text-foreground hover:underline"
          >
            View page <ExternalLink className="size-3" />
          </a>
        )}
      </div>

      {diff.comparisonStatus === "incomparable" ? (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50/80 p-3 text-xs text-amber-900">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-700" />
          <div>
            <p className="font-medium">Comparison skipped</p>
            <p className="mt-0.5 text-amber-800/90">
              {devMode
                ? diff.incomparableReason
                : "This website was unavailable during one of the snapshots. We never mark missing data as removed offers or messaging."}
            </p>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          {diff.title?.changed && (
            <div className="space-y-1">
              <h5 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Page Title
              </h5>
              <div className="rounded-md border border-rose-200 bg-rose-50/60 px-2.5 py-1 text-xs text-rose-900 line-through">
                {diff.title.before || "(empty)"}
              </div>
              <div className="rounded-md border border-emerald-200 bg-emerald-50/60 px-2.5 py-1 text-xs text-emerald-900">
                {diff.title.after || "(empty)"}
              </div>
            </div>
          )}

          {diff.metaDescription?.changed && (
            <div className="space-y-1">
              <h5 className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Search Summary
              </h5>
              <div className="rounded-md border border-rose-200 bg-rose-50/60 px-2.5 py-1 text-xs text-rose-900 line-through">
                {diff.metaDescription.before || "(empty)"}
              </div>
              <div className="rounded-md border border-emerald-200 bg-emerald-50/60 px-2.5 py-1 text-xs text-emerald-900">
                {diff.metaDescription.after || "(empty)"}
              </div>
            </div>
          )}

          <DiffListBlock title="Main Headlines" diff={diff.h1Claims} />
          <DiffListBlock title="Supporting Claims" diff={diff.h2Claims} />
          <DiffListBlock title="Calls to Action" diff={diff.topCtas} />
          <DiffListBlock
            title="Promotions & Bonuses"
            diff={diff.promoSnippets}
          />
        </div>
      )}
    </div>
  );
}

export interface MessagingDiffViewProps {
  diffs: HomepageMessagingDiff[];
  beforeRunId: string | null;
  afterRunId: string | null;
  layer1RunCount: number;
  onRunSecond: () => void;
  isRunning: boolean;
  devMode?: boolean;
  canWrite?: boolean;
  onOpenBrand?: (brandId: string) => void;
}

export function MessagingDiffView({
  diffs,
  beforeRunId,
  afterRunId,
  layer1RunCount,
  onRunSecond,
  isRunning,
  devMode = false,
  canWrite = true,
  onOpenBrand,
}: MessagingDiffViewProps) {
  if (layer1RunCount < 2 || diffs.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card">
        <NotraEmpty
          icon={<GitCompare className="size-5 text-primary" />}
          title="Capture a second snapshot to track messaging changes"
          description="Once you have at least two refreshes, you'll see a side-by-side timeline of added or updated headlines, calls to action, and promotional offers with source links."
          actions={
            canWrite ? (
              <button
                type="button"
                onClick={onRunSecond}
                disabled={isRunning}
                className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-primary px-4 py-2 text-xs font-medium text-primary-foreground shadow-xs hover:bg-primary/90 disabled:opacity-50"
              >
                Refresh Data
              </button>
            ) : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-3">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <GitCompare className="size-4 text-foreground" />
          {devMode ? (
            <>
              <span>Comparing baseline</span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                {beforeRunId?.slice(0, 8)}
              </code>
              <ArrowRight className="size-3.5" />
              <span>current</span>
              <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                {afterRunId?.slice(0, 8)}
              </code>
            </>
          ) : (
            <span>
              Comparing previous capture against latest website messaging
            </span>
          )}
        </div>
        <span className="text-[11px] text-muted-foreground">
          {devMode
            ? "Equivalent-only diff policy · Blocked/error runs never imply removals"
            : "Only verified public snapshots are compared"}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {diffs.map((diff) => (
          <BrandMessagingDiffCard
            key={diff.brandId}
            diff={diff}
            devMode={devMode}
            onOpenBrand={onOpenBrand}
          />
        ))}
      </div>
    </div>
  );
}
