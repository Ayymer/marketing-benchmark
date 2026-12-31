import {
  type BrandInput,
  type BrandTrendPoint,
  formatShortDate,
  hasEquivalentMessagingChange,
} from "@perca/core/shared";
import {
  ArrowDownRight,
  ArrowUpRight,
  Minus,
  RefreshCw,
  TrendingUp,
} from "lucide-react";
import { NotraButton } from "../notra/primitives";

function MiniSparkline({
  values,
  color = "#4f46e5",
}: {
  values: number[];
  color?: string;
}) {
  if (values.length < 2) return null;
  const w = 96;
  const h = 26;
  const pad = 3;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;

  const coords = values.map((v, i) => ({
    x: pad + (i / (values.length - 1)) * (w - pad * 2),
    y: h - pad - ((v - min) / span) * (h - pad * 2),
    isLast: i === values.length - 1,
    key: `${i}-${v}`,
  }));

  const pts = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`);

  return (
    <svg
      width={w}
      height={h}
      viewBox={`0 0 ${w} ${h}`}
      className="shrink-0 overflow-visible"
      aria-hidden="true"
    >
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts.join(" ")}
      />
      {coords.map((c) => (
        <circle
          key={c.key}
          cx={c.x}
          cy={c.y}
          r={c.isLast ? 2.5 : 1.75}
          fill={color}
        />
      ))}
    </svg>
  );
}

export interface ProjectTrendsPreviewProps {
  brands: BrandInput[];
  brandTrends: Record<string, BrandTrendPoint[]>;
  runCount: number;
  onSelectBrand: (brandId: string) => void;
  onRefresh: () => void;
  isRunning: boolean;
  canWrite?: boolean;
}

/**
 * Lightweight multi-run trend strip shown on the Project Overview when 2+ captures exist.
 */
export function ProjectTrendsPreview({
  brands,
  brandTrends,
  runCount,
  onSelectBrand,
  onRefresh,
  isRunning,
  canWrite = true,
}: ProjectTrendsPreviewProps) {
  if (runCount < 2) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border bg-card/60 px-4 py-3">
        <div className="flex items-center gap-2.5 text-xs text-muted-foreground">
          <TrendingUp className="size-4 shrink-0 text-indigo-600" />
          <span>
            <strong className="font-medium text-foreground">
              Multi-run trends:
            </strong>{" "}
            Refresh data a second time to track App Store rating movements,
            review volume, and messaging changes over time.
          </span>
        </div>
        {canWrite && (
          <NotraButton
            variant="secondary"
            size="sm"
            onClick={onRefresh}
            disabled={isRunning}
          >
            <RefreshCw className="size-3" />
            Refresh Data
          </NotraButton>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-2xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <TrendingUp className="size-4 text-indigo-600" />
          <h3 className="text-xs font-semibold text-foreground">
            Multi-Run Trend Preview
          </h3>
          <span className="text-[11px] text-muted-foreground">
            Across {runCount} snapshots
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        {brands.map((brand) => {
          const pts = brandTrends[brand.id] || [];
          const ratings = pts
            .map((p) => p.appRating)
            .filter((v): v is number => v !== null);
          const reviews = pts
            .map((p) => p.appRatingCount)
            .filter((v): v is number => v !== null);
          const latestRating = ratings[ratings.length - 1] ?? null;
          const firstRating = ratings[0] ?? null;
          const ratingDelta =
            latestRating !== null && firstRating !== null
              ? Number((latestRating - firstRating).toFixed(2))
              : null;

          const latestReviews = reviews[reviews.length - 1] ?? null;
          const firstReviews = reviews[0] ?? null;
          const reviewsDelta =
            latestReviews !== null && firstReviews !== null
              ? latestReviews - firstReviews
              : null;

          const messagingChanged = hasEquivalentMessagingChange(pts);

          return (
            <button
              key={brand.id}
              type="button"
              onClick={() => onSelectBrand(brand.id)}
              className="cursor-pointer space-y-2 rounded-lg border border-border bg-background/60 p-3 text-left transition-colors hover:border-primary/30 hover:bg-muted/50"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-xs font-semibold text-foreground">
                  {brand.name}
                </span>
                {messagingChanged && (
                  <span className="shrink-0 rounded-full border border-indigo-200 bg-indigo-50 px-1.5 py-0.2 text-[10px] font-medium text-indigo-700">
                    Copy changed
                  </span>
                )}
              </div>

              <div className="flex items-end justify-between gap-2">
                <div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {latestRating !== null
                      ? `${latestRating.toFixed(2)}★`
                      : "—"}
                  </div>
                  <div className="text-[10px] tabular-nums text-muted-foreground">
                    {latestReviews !== null
                      ? `${latestReviews.toLocaleString()} reviews`
                      : "No iOS rating"}
                  </div>
                </div>
                {reviews.length >= 2 ? (
                  <MiniSparkline values={reviews} />
                ) : ratings.length >= 2 ? (
                  <MiniSparkline values={ratings} />
                ) : null}
              </div>

              <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                {ratingDelta !== null && (
                  <span
                    className={`inline-flex items-center gap-0.5 font-medium ${
                      ratingDelta > 0
                        ? "text-emerald-700"
                        : ratingDelta < 0
                          ? "text-rose-700"
                          : "text-muted-foreground"
                    }`}
                  >
                    {ratingDelta > 0 ? (
                      <ArrowUpRight className="size-3" />
                    ) : ratingDelta < 0 ? (
                      <ArrowDownRight className="size-3" />
                    ) : (
                      <Minus className="size-3" />
                    )}
                    {ratingDelta === 0
                      ? "Rating steady"
                      : `${ratingDelta > 0 ? "+" : ""}${ratingDelta.toFixed(2)}★`}
                  </span>
                )}
                {reviewsDelta !== null && reviewsDelta !== 0 && (
                  <span className="tabular-nums text-emerald-700">
                    ({reviewsDelta > 0 ? "+" : ""}
                    {reviewsDelta.toLocaleString()})
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export interface BrandEvolutionChartProps {
  brandName: string;
  points: BrandTrendPoint[];
  onRefresh: () => void;
  isRunning: boolean;
  canWrite?: boolean;
}

/**
 * Brand-level Rating & Review Evolution Chart for Tab 1 (Overview & Trends).
 */
export function BrandEvolutionChart({
  brandName,
  points,
  onRefresh,
  isRunning,
  canWrite = true,
}: BrandEvolutionChartProps) {
  if (points.length < 2) {
    return (
      <div className="space-y-3 rounded-xl border border-dashed border-border bg-card p-6 text-center">
        <div className="mx-auto flex size-10 items-center justify-center rounded-xl border border-border bg-muted/40">
          <TrendingUp className="size-4 text-indigo-600" />
        </div>
        <div className="mx-auto max-w-md space-y-1">
          <h4 className="text-sm font-semibold text-foreground">
            Run a second capture to unlock {brandName} trends
          </h4>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Once at least two snapshots are recorded, this chart tracks App
            Store rating stability, review volume growth, and website copy
            updates over time.
          </p>
        </div>
        {canWrite && (
          <NotraButton
            variant="primary"
            onClick={onRefresh}
            disabled={isRunning}
          >
            <RefreshCw className="size-3.5" />
            Refresh Data Now
          </NotraButton>
        )}
      </div>
    );
  }

  const ratingPts = points.filter(
    (p): p is BrandTrendPoint & { appRating: number } => p.appRating !== null,
  );
  const reviewPts = points.filter(
    (p): p is BrandTrendPoint & { appRatingCount: number } =>
      p.appRatingCount !== null,
  );

  const width = 560;
  const height = 160;
  const padX = 36;
  const padY = 22;

  const renderSvgSeries = (
    data: Array<{ id: string; label: string; value: number }>,
    color: string,
    formatVal: (v: number) => string,
    fixedMin?: number,
    fixedMax?: number,
  ) => {
    const vals = data.map((d) => d.value);
    const rawMin = fixedMin ?? Math.min(...vals);
    const rawMax = fixedMax ?? Math.max(...vals);
    const padding =
      rawMax === rawMin ? Math.max(1, rawMax * 0.05) : (rawMax - rawMin) * 0.15;
    const min = fixedMin !== undefined ? fixedMin : rawMin - padding;
    const max = fixedMax !== undefined ? fixedMax : rawMax + padding;
    const span = max - min || 1;

    const coords = data.map((d, idx) => {
      const x =
        data.length === 1
          ? width / 2
          : padX + (idx / (data.length - 1)) * (width - padX * 2);
      const y = height - padY - ((d.value - min) / span) * (height - padY * 2);
      return { ...d, x, y };
    });

    const linePoints = coords
      .map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(" ");
    const firstCoord = coords[0];
    const lastCoord = coords[coords.length - 1];
    const areaPath =
      coords.length >= 2 && firstCoord && lastCoord
        ? `M ${firstCoord.x},${height - padY} ${coords.map((c) => `L ${c.x},${c.y}`).join(" ")} L ${lastCoord.x},${height - padY} Z`
        : "";

    return (
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-40 w-full overflow-visible"
        role="img"
        aria-label={`${brandName} trend chart`}
      >
        {[0, 0.5, 1].map((t) => {
          const y = padY + t * (height - padY * 2);
          const v = max - t * (max - min);
          return (
            <g key={`guide-${t}`}>
              <line
                x1={padX}
                x2={width - padX}
                y1={y}
                y2={y}
                stroke="currentColor"
                strokeOpacity="0.08"
                strokeDasharray="3 3"
              />
              <text
                x={padX - 6}
                y={y + 3}
                textAnchor="end"
                className="fill-muted-foreground text-[10px]"
              >
                {formatVal(v)}
              </text>
            </g>
          );
        })}

        {areaPath && <path d={areaPath} fill={color} fillOpacity="0.08" />}

        <polyline
          fill="none"
          stroke={color}
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={linePoints}
        />

        {coords.map((c) => (
          <g key={c.id}>
            <circle
              cx={c.x}
              cy={c.y}
              r="4"
              fill="white"
              stroke={color}
              strokeWidth="2.2"
            />
            <text
              x={c.x}
              y={c.y - 9}
              textAnchor="middle"
              className="fill-foreground text-[10px] font-medium"
            >
              {formatVal(c.value)}
            </text>
            <text
              x={c.x}
              y={height - 4}
              textAnchor="middle"
              className="fill-muted-foreground text-[9px]"
            >
              {c.label}
            </text>
          </g>
        ))}
      </svg>
    );
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <div className="space-y-2 rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-semibold text-foreground">
            App Store Rating Evolution
          </h4>
          <span className="text-[11px] text-muted-foreground">
            {ratingPts.length} data points
          </span>
        </div>
        {ratingPts.length >= 2 ? (
          renderSvgSeries(
            ratingPts.map((p) => ({
              id: p.runId,
              label: formatShortDate(p.startedAt),
              value: p.appRating,
            })),
            "#4f46e5",
            (v) => `${v.toFixed(2)}★`,
            Math.max(
              0,
              Math.floor(
                (Math.min(...ratingPts.map((p) => p.appRating)) - 0.3) * 10,
              ) / 10,
            ),
            5.0,
          )
        ) : (
          <p className="py-10 text-center text-xs text-muted-foreground">
            No App Store rating captured yet for {brandName}.
          </p>
        )}
      </div>

      <div className="space-y-2 rounded-xl border border-border bg-card p-4">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-semibold text-foreground">
            Review Volume Evolution
          </h4>
          <span className="text-[11px] text-muted-foreground">
            {reviewPts.length} data points
          </span>
        </div>
        {reviewPts.length >= 2 ? (
          renderSvgSeries(
            reviewPts.map((p) => ({
              id: p.runId,
              label: formatShortDate(p.startedAt),
              value: p.appRatingCount,
            })),
            "#059669",
            (v) =>
              v >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}`,
          )
        ) : (
          <p className="py-10 text-center text-xs text-muted-foreground">
            No review volume history captured yet for {brandName}.
          </p>
        )}
      </div>
    </div>
  );
}
