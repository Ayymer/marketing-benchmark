/**
 * MIT-licensed UI primitives adapted from Notra UI (`https://ui.usenotra.com/`, `@notra` registry,
 * Copyright (c) 2026 Notra, Inc.) for Tailwind CSS v4 + `@base-ui/react` ^1.0.0.
 */

import { Progress as ProgressPrimitive } from "@base-ui/react/progress";
import { Separator as SeparatorPrimitive } from "@base-ui/react/separator";
import type * as React from "react";
import { cn } from "../../lib/cn";

/* ---------- Notra Spinner ---------- */
export type NotraSpinnerTone = "current" | "muted" | "primary";

const SPINNER_TONE_CLASSES: Record<NotraSpinnerTone, string> = {
  current: "",
  muted: "text-muted-foreground",
  primary: "text-primary",
};

export interface NotraSpinnerProps extends React.ComponentProps<"svg"> {
  tone?: NotraSpinnerTone;
}

export function NotraSpinner({
  className,
  tone = "current",
  ...props
}: NotraSpinnerProps) {
  return (
    <svg
      aria-hidden="true"
      className={cn(
        "size-4 shrink-0 motion-safe:animate-spin",
        SPINNER_TONE_CLASSES[tone],
        className,
      )}
      data-slot="spinner"
      fill="none"
      viewBox="0 0 16 16"
      {...props}
    >
      <circle
        cx="8"
        cy="8"
        r="6"
        stroke="currentColor"
        strokeOpacity="0.25"
        strokeWidth="2"
      />
      <path
        d="M14 8A6 6 0 0 0 8 2"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="2"
      />
    </svg>
  );
}

/* ---------- Notra Skeleton ---------- */
export type NotraSkeletonRadius = "none" | "sm" | "md" | "lg" | "xl" | "full";
export type NotraSkeletonTone = "default" | "subtle";

const SKELETON_RADIUS_CLASSES: Record<NotraSkeletonRadius, string> = {
  none: "rounded-none",
  sm: "rounded-sm",
  md: "rounded-md",
  lg: "rounded-lg",
  xl: "rounded-xl",
  full: "rounded-full",
};

const SKELETON_TONE_CLASSES: Record<NotraSkeletonTone, string> = {
  default: "bg-muted",
  subtle: "bg-muted/50",
};

export interface NotraSkeletonProps extends React.ComponentProps<"div"> {
  radius?: NotraSkeletonRadius;
  tone?: NotraSkeletonTone;
}

export function NotraSkeleton({
  className,
  radius = "md",
  tone = "default",
  ...props
}: NotraSkeletonProps) {
  return (
    <div
      className={cn(
        "relative max-w-full overflow-hidden before:absolute before:inset-0 before:animate-skeleton-shimmer before:bg-linear-to-r before:from-transparent before:via-white/70 before:to-transparent motion-reduce:before:hidden",
        SKELETON_RADIUS_CLASSES[radius],
        SKELETON_TONE_CLASSES[tone],
        className,
      )}
      data-slot="skeleton"
      {...props}
    />
  );
}

/* ---------- Notra Progress (Base UI ^1.0.0) ---------- */
export interface NotraProgressProps {
  className?: string;
  value: number;
  label?: string;
  detail?: string;
  variant?: "default" | "warning" | "destructive";
}

export function NotraProgress({
  className,
  value,
  label,
  detail,
  variant = "default",
}: NotraProgressProps) {
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <ProgressPrimitive.Root
      className={cn("flex w-full flex-col gap-1.5", className)}
      data-slot="progress"
      min={0}
      max={100}
      value={clamped}
    >
      {(label || detail) && (
        <div className="flex items-center justify-between gap-2 text-xs">
          {label ? (
            <ProgressPrimitive.Label className="truncate font-medium text-foreground">
              {label}
            </ProgressPrimitive.Label>
          ) : (
            <span className="truncate font-medium text-foreground" />
          )}
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {detail || `${clamped}%`}
          </span>
        </div>
      )}
      <ProgressPrimitive.Track className="relative flex h-1.5 w-full items-center overflow-hidden rounded-full bg-muted">
        <ProgressPrimitive.Indicator
          className={cn(
            "h-full rounded-full transition-all duration-300",
            variant === "default" && "bg-primary",
            variant === "warning" && "bg-warning-yellow",
            variant === "destructive" && "bg-destructive",
          )}
        />
      </ProgressPrimitive.Track>
    </ProgressPrimitive.Root>
  );
}

/* ---------- Notra Separator (Base UI ^1.0.0) ---------- */
export type NotraSeparatorVariant = "solid" | "dashed";

const SEPARATOR_VARIANT_CLASSES: Record<NotraSeparatorVariant, string> = {
  solid: "bg-border",
  dashed:
    "border-border border-dashed bg-transparent data-[orientation=horizontal]:border-t data-[orientation=vertical]:border-l",
};

const SEPARATOR_BASE_CLASSES =
  "shrink-0 data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:w-px data-[orientation=vertical]:self-stretch";

export interface NotraSeparatorProps extends SeparatorPrimitive.Props {
  variant?: NotraSeparatorVariant;
}

export function NotraSeparator({
  className,
  orientation = "horizontal",
  variant = "solid",
  ...props
}: NotraSeparatorProps) {
  const baseClass = cn(
    SEPARATOR_BASE_CLASSES,
    SEPARATOR_VARIANT_CLASSES[variant],
  );
  const resolvedClassName =
    typeof className === "function"
      ? (state: SeparatorPrimitive.State) => cn(baseClass, className(state))
      : cn(baseClass, className);

  return (
    <SeparatorPrimitive
      className={resolvedClassName}
      data-slot="separator"
      orientation={orientation}
      {...props}
    />
  );
}

/* ---------- Notra Empty State ---------- */
export interface NotraEmptyProps {
  icon?: React.ReactNode;
  title: string;
  description: string;
  actions?: React.ReactNode;
  className?: string;
}

export function NotraEmpty({
  icon,
  title,
  description,
  actions,
  className,
}: NotraEmptyProps) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center text-balance",
        className,
      )}
    >
      {icon && (
        <div className="relative flex size-11 items-center justify-center rounded-xl border border-border bg-card text-foreground shadow-xs">
          {icon}
        </div>
      )}
      <div className="max-w-md space-y-1">
        <h3 className="text-sm font-semibold text-foreground">{title}</h3>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
      {actions && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {actions}
        </div>
      )}
    </div>
  );
}

/* ---------- Notra Semantic Status Badge ---------- */
const STATUS_STYLES: Record<string, string> = {
  ok: "border-emerald-200 bg-emerald-50 text-[var(--badge-success)]",
  confirmed: "border-emerald-200 bg-emerald-50 text-[var(--badge-success)]",
  unchanged: "border-slate-200 bg-slate-50 text-[var(--badge-secondary)]",
  partial: "border-amber-200 bg-amber-50 text-[var(--badge-warning)]",
  changed: "border-indigo-200 bg-indigo-50 text-[var(--badge-merged)]",
  link_only: "border-sky-200 bg-sky-50 text-[var(--badge-info)]",
  free: "border-sky-200 bg-sky-50 text-[var(--badge-info)]",
  blocked: "border-rose-200 bg-rose-50 text-[var(--badge-destructive)]",
  error: "border-rose-200 bg-rose-50 text-[var(--badge-destructive)]",
  uncertain: "border-amber-300 bg-amber-50 text-[var(--badge-warning)]",
  incomparable: "border-amber-200 bg-amber-50 text-[var(--badge-warning)]",
  unavailable: "border-slate-200 bg-slate-100 text-slate-600",
  empty: "border-slate-200 bg-slate-50 text-slate-500",
  running: "border-sky-200 bg-sky-50 text-[var(--badge-info)]",
  queued: "border-slate-200 bg-slate-100 text-slate-600",
  completed: "border-emerald-200 bg-emerald-50 text-[var(--badge-success)]",
  failed: "border-rose-200 bg-rose-50 text-[var(--badge-destructive)]",
};

const STATUS_DOTS: Record<string, string> = {
  ok: "bg-emerald-500",
  confirmed: "bg-emerald-500",
  partial: "bg-amber-500",
  changed: "bg-indigo-500",
  link_only: "bg-sky-500",
  free: "bg-sky-500",
  blocked: "bg-rose-500",
  error: "bg-rose-500",
  uncertain: "bg-amber-500",
  incomparable: "bg-amber-500",
  unavailable: "bg-slate-400",
  empty: "bg-slate-300",
  running: "bg-sky-500 animate-pulse",
  queued: "bg-slate-400",
  completed: "bg-emerald-500",
  failed: "bg-rose-500",
};

export interface NotraStatusBadgeProps {
  status: string;
  label?: string;
  className?: string;
}

export function NotraStatusBadge({
  status,
  label,
  className,
}: NotraStatusBadgeProps) {
  const key = status.toLowerCase();
  const display = label || status.replace(/_/g, " ");
  return (
    <span
      data-slot="status-badge"
      data-status={key}
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-medium capitalize tracking-tight",
        STATUS_STYLES[key] ||
          "border-border bg-secondary text-secondary-foreground",
        className,
      )}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          STATUS_DOTS[key] || "bg-slate-400",
        )}
      />
      {display}
    </span>
  );
}

/* ---------- Notra Dualtone Framed Table Shell ---------- */
export interface NotraFramedTableProps {
  children: React.ReactNode;
  className?: string;
}

export function NotraFramedTable({
  children,
  className,
}: NotraFramedTableProps) {
  return (
    <div
      data-slot="framed-table"
      className={cn(
        "rounded-xl border border-table-shell-border bg-table-frame p-1 shadow-xs",
        className,
      )}
    >
      <div className="overflow-x-auto rounded-[10px] border border-table-card-border bg-table-card">
        {children}
      </div>
    </div>
  );
}

/* ---------- Notra Button ---------- */
export type NotraButtonVariant =
  "primary" | "secondary" | "ghost" | "danger" | "accent";

export type NotraButtonSize = "sm" | "md" | "lg";

const BUTTON_VARIANT_CLASSES: Record<NotraButtonVariant, string> = {
  primary:
    "bg-primary text-primary-foreground border border-primary/80 shadow-xs hover:bg-primary/90",
  secondary:
    "bg-card text-foreground border border-border shadow-2xs hover:bg-muted/70",
  ghost: "text-muted-foreground hover:text-foreground hover:bg-muted/70",
  danger:
    "bg-rose-600 text-white border border-rose-700/60 shadow-xs hover:bg-rose-700",
  accent:
    "bg-indigo-600 text-white border border-indigo-700/60 shadow-xs hover:bg-indigo-700",
};

const BUTTON_SIZE_CLASSES: Record<NotraButtonSize, string> = {
  sm: "h-7 px-2.5 text-[11px]",
  md: "h-8 px-3 text-xs",
  lg: "h-9 px-4 text-xs",
};

export interface NotraButtonProps extends React.ComponentProps<"button"> {
  variant?: NotraButtonVariant;
  size?: NotraButtonSize;
}

export function NotraButton({
  className,
  variant = "secondary",
  size = "md",
  type = "button",
  ...props
}: NotraButtonProps) {
  return (
    <button
      type={type}
      data-slot="button"
      className={cn(
        "inline-flex cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-lg text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-50",
        BUTTON_VARIANT_CLASSES[variant],
        BUTTON_SIZE_CLASSES[size],
        className,
      )}
      {...props}
    />
  );
}
