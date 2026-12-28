import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/**
 * Formats a USD amount without rounding away microdollar precision.
 * Always displays at least 2 decimal places ($0.00, $0.01) and preserves
 * up to 6 significant fractional digits ($0.0125, $0.0005, $0.000001).
 */
export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value) || !Number.isFinite(value)) {
    return "n/a";
  }
  if (value === 0) return "$0.00";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  const fixed6 = abs.toFixed(6);
  const [intPart, decPart] = fixed6.split(".");
  const trimmedDec = decPart.replace(/0+$/, "");
  const finalDec = trimmedDec.length < 2 ? decPart.slice(0, 2) : trimmedDec;
  return `${sign}$${intPart}.${finalDec}`;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
