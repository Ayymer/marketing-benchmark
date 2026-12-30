/**
 * Browser-safe UI label maps, formatters, and Product Vault slot configurations.
 * Ported cleanly from legacy `src/lib/ui/labels.ts`, `src/lib/utils.ts`, and
 * `src/components/workspace/brand-tabs/product-tab.tsx`.
 *
 * INVARIANT: ZERO Node built-in imports.
 */

import type { ManualCaptureRecord } from "./workspace-dto.js";

export type BrandCategoryTabId =
  | "overview"
  | "branding"
  | "campaigns"
  | "offers"
  | "product"
  | "external"
  | "security"
  | "company";

export interface BrandCategoryTab {
  id: BrandCategoryTabId;
  label: string;
  shortLabel: string;
  plannedBadge?: string;
}

export const BRAND_CATEGORY_TABS: BrandCategoryTab[] = [
  { id: "overview", label: "Overview & Trends", shortLabel: "Overview" },
  { id: "branding", label: "Branding", shortLabel: "Branding" },
  { id: "campaigns", label: "Campaigns", shortLabel: "Campaigns" },
  { id: "offers", label: "Offers & Pricing", shortLabel: "Offers" },
  { id: "product", label: "Product & UX Vault", shortLabel: "Product & UX" },
  {
    id: "external",
    label: "External Comms",
    shortLabel: "External",
    plannedBadge: "v0.6",
  },
  {
    id: "security",
    label: "Security & Incidents",
    shortLabel: "Security",
    plannedBadge: "v0.6",
  },
  { id: "company", label: "Company Info", shortLabel: "Company" },
];

export function capabilityToBrandTab(capability?: string): BrandCategoryTabId {
  switch (capability) {
    case "homepage_messaging":
      return "branding";
    case "paid_ads":
      return "campaigns";
    case "offers_pricing":
      return "offers";
    case "mobile_app":
      return "product";
    case "comms_martech":
      return "security";
    case "company_identity":
      return "company";
    default:
      return "overview";
  }
}

export function getStatusDisplay(
  status: string,
  devMode: boolean,
): { label: string; badgeStatus: string } {
  const key = (status || "empty").toLowerCase();
  if (devMode) {
    return {
      label: key.replace(/_/g, " "),
      badgeStatus: key,
    };
  }

  const marketerLabels: Record<string, string> = {
    ok: "Available",
    partial: "Partial",
    link_only: "Ad Links",
    blocked: "Unavailable",
    unavailable: "Unavailable",
    error: "Unavailable",
    incomparable: "Not compared",
    changed: "Updated",
    unchanged: "No change",
    confirmed: "Confirmed",
    uncertain: "Pending check",
    not_charged: "Not charged",
    free: "Included",
    running: "Refreshing",
    queued: "Queued",
    completed: "Completed",
    failed: "Unavailable",
    empty: "Not captured",
  };

  return {
    label: marketerLabels[key] || key.replace(/_/g, " "),
    badgeStatus: key,
  };
}

export function getCapabilityDisplay(
  capability: string,
  devMode: boolean,
): { title: string; subtitle: string; devHint?: string } {
  if (devMode) {
    const devMap: Record<
      string,
      { title: string; subtitle: string; devHint: string }
    > = {
      homepage_messaging: {
        title: "Homepage Messaging",
        subtitle:
          "Hero H1/H2 claims, meta description, top CTAs & promo snippets",
        devHint: "Layer 1 · direct_public_html",
      },
      company_identity: {
        title: "Company Identity",
        subtitle:
          "Operating legal entity, SIREN/NAF, HQ & parent disambiguation",
        devHint: "Layer 1 · gouv_fr_recherche_entreprises",
      },
      mobile_app: {
        title: "Mobile App",
        subtitle:
          "Apple App Store metadata, ratings, version & Play Store links",
        devHint: "Layer 1 · apple_itunes_api",
      },
      comms_martech: {
        title: "Comms & MarTech",
        subtitle:
          "DNS (SPF/DMARC/MX/DKIM + DoH fallback), pre-consent tags & robots",
        devHint: "Layer 1 · dns_doh_and_html",
      },
      offers_pricing: {
        title: "Offers & Pricing",
        subtitle:
          "Public offer/pricing URL reachability & static price token check",
        devHint: "Layer 1 · direct_offer_probe",
      },
      paid_ads: {
        title: "Paid Ads & EU DSA",
        subtitle:
          "EU DSA deep links (Layer 1) + metered Meta Ad Library (Layer 2)",
        devHint: "Layer 1 link_only · Layer 2 Treg BYOK",
      },
    };
    if (devMap[capability]) return devMap[capability];
  } else {
    const marketerMap: Record<string, { title: string; subtitle: string }> = {
      homepage_messaging: {
        title: "Website & Messaging",
        subtitle:
          "Headline positioning, calls to action & promotional highlights",
      },
      company_identity: {
        title: "Company Info",
        subtitle: "Operating company, headquarters & parent group",
      },
      mobile_app: {
        title: "Mobile App",
        subtitle: "App Store rating, review volume, version & Play Store link",
      },
      comms_martech: {
        title: "Website & Email Trust",
        subtitle: "Email authentication & website access posture",
      },
      offers_pricing: {
        title: "Offers & Pricing",
        subtitle: "Public offer pages, fee brochures & pricing mentions",
      },
      paid_ads: {
        title: "Ad Library",
        subtitle: "Public ad libraries & Meta ad snapshots",
      },
    };
    if (marketerMap[capability]) return marketerMap[capability];
  }

  return {
    title: capability
      .replace(/_/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase()),
    subtitle: "Captured brand signals",
  };
}

export function formatCurrencyEur(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(amount)) {
    return "Not disclosed";
  }
  const abs = Math.abs(amount);
  const sign = amount < 0 ? "-" : "";
  if (abs >= 1_000_000_000) {
    return `${sign}€${(abs / 1_000_000_000).toFixed(2)}B`;
  }
  if (abs >= 1_000_000) {
    return `${sign}€${(abs / 1_000_000).toFixed(1)}M`;
  }
  if (abs >= 1_000) {
    return `${sign}€${Math.round(abs / 1_000).toLocaleString()}k`;
  }
  return `${sign}€${amount.toLocaleString()}`;
}

/**
 * Formats a USD amount without rounding away microdollar precision.
 * Always displays at least 2 decimal places ($0.00, $0.01) and preserves
 * up to 6 significant fractional digits ($0.0125, $0.0005, $0.000001).
 */
export function formatUsd(value: number | null | undefined): string {
  if (
    value === null ||
    value === undefined ||
    Number.isNaN(value) ||
    !Number.isFinite(value)
  ) {
    return "n/a";
  }
  if (value === 0) return "$0.00";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  const fixed6 = abs.toFixed(6);
  const [intPart = "0", decPart = "000000"] = fixed6.split(".");
  const trimmedDec = decPart.replace(/0+$/, "");
  const finalDec = trimmedDec.length < 2 ? decPart.slice(0, 2) : trimmedDec;
  return `${sign}$${intPart}.${finalDec}`;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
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

export function formatUrlForDisplay(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "");
    const path = u.pathname === "/" ? "" : u.pathname;
    return `${host}${path}`;
  } catch {
    return rawUrl;
  }
}

export function safeJsonParse<T>(
  raw: string | null | undefined,
  fallback: T,
): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export const DEV_MODE_STORAGE_KEY = "marketing_benchmark_dev_mode";

export interface ManualCaptureSlotConfig {
  section: string;
  slotKey: string;
  title: string;
  description: string;
  tag: string;
  accept?: string;
}

export const PRODUCT_VAULT_SLOTS: ManualCaptureSlotConfig[] = [
  {
    section: "product_ux",
    slotKey: "logged_in_app_ui",
    title: "Logged-in App UI & UX",
    description:
      "Screenshots and screen recordings behind customer login or identity verification.",
    tag: "Screenshots / Video",
    accept: ".png,.jpg,.jpeg,.webp,.mp4,.webm",
  },
  {
    section: "product_ux",
    slotKey: "onboarding_signup_flow",
    title: "Onboarding & Signup Flow",
    description:
      "Step-by-step captures of account opening, KYC screens, and activation nudges.",
    tag: "Flow Captures",
    accept: ".png,.jpg,.jpeg,.webp,.mp4,.webm,.pdf",
  },
  {
    section: "offers_pricing",
    slotKey: "private_fee_brochure",
    title: "Private Fee Brochure PDF",
    description:
      "Tariff schedules, pricing sheets, or PDFs gated behind customer forms or portals.",
    tag: "PDF Documents",
    accept: ".pdf,.png,.jpg,.jpeg,.webp",
  },
  {
    section: "product_ux",
    slotKey: "lifecycle_crm_emails",
    title: "Lifecycle / CRM Emails",
    description:
      "Welcome emails, retention campaigns, card-offer upsells, and push notification copy.",
    tag: "Email & CRM",
    accept: ".png,.jpg,.jpeg,.webp,.pdf,.txt,.md",
  },
  {
    section: "product_ux",
    slotKey: "custom_evidence",
    title: "Custom Evidence",
    description:
      "Any other competitor teardown notes, customer portal screens, or research attachments.",
    tag: "Any Allowed File",
  },
];

/**
 * Isolates Product Vault captures strictly to the slots rendered in Product & UX,
 * preventing `section="branding"` visual uploads from inflating Product Vault counts.
 */
export function filterProductVaultCaptures(
  captures: ManualCaptureRecord[],
  slots: ManualCaptureSlotConfig[] = PRODUCT_VAULT_SLOTS,
): ManualCaptureRecord[] {
  const allowedKeys = new Set(slots.map((s) => `${s.section}::${s.slotKey}`));
  return captures.filter((c) => allowedKeys.has(`${c.section}::${c.slotKey}`));
}
