"use client";

import * as React from "react";
import { ExternalLink, FolderUp } from "lucide-react";
import { NotraButton, NotraStatusBadge } from "@/components/notra/primitives";
import type { BrandInput, ObservationRecord } from "@/lib/types";
import type { ManualCaptureRecord } from "@/lib/workspace/captures-service";
import { formatShortDate, getStatusDisplay } from "@/lib/ui/labels";
import { asMobileApp } from "./adapters";
import { SafeExternalLink } from "./shared";
import {
  ManualCaptureSlotCard,
  type ManualCaptureSlotConfig,
} from "./manual-capture-slot";

const PRODUCT_VAULT_SLOTS: ManualCaptureSlotConfig[] = [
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

export function BrandProductTab({
  projectId,
  brand,
  appObs,
  devMode,
  onOpenSettings,
}: {
  projectId: string;
  brand: BrandInput;
  appObs?: ObservationRecord;
  devMode: boolean;
  onOpenSettings: () => void;
}) {
  const appVal = asMobileApp(appObs);
  const [captures, setCaptures] = React.useState<ManualCaptureRecord[]>([]);
  const [loadingCaptures, setLoadingCaptures] = React.useState(true);

  const loadCaptures = React.useCallback(async () => {
    setLoadingCaptures(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/captures`
      );
      if (res.ok) {
        const json = await res.json();
        setCaptures(Array.isArray(json.captures) ? json.captures : []);
      }
    } finally {
      setLoadingCaptures(false);
    }
  }, [projectId, brand.id]);

  React.useEffect(() => {
    void loadCaptures();
  }, [loadCaptures]);

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-border bg-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Mobile App Presence
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              Public App Store metrics and Google Play store links for {brand.name}.
            </p>
          </div>
          {appObs && (
            <NotraStatusBadge
              status={getStatusDisplay(appObs.status, devMode).badgeStatus}
              label={getStatusDisplay(appObs.status, devMode).label}
            />
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Apple App Store Card */}
          <div className="rounded-xl border border-border bg-background p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                Apple App Store
              </span>
              {appVal.iosApp?.storeUrl && (
                <SafeExternalLink
                  href={appVal.iosApp.storeUrl}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline"
                >
                  Open Store <ExternalLink className="size-3" />
                </SafeExternalLink>
              )}
            </div>

            {appVal.iosApp ? (
              <div className="space-y-3">
                <div>
                  <div className="text-sm font-semibold text-foreground">
                    {appVal.iosApp.trackName}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {appVal.iosApp.sellerName}
                    {appVal.iosApp.primaryGenre
                      ? ` · ${appVal.iosApp.primaryGenre}`
                      : ""}
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div className="rounded-lg bg-muted/40 p-2.5">
                    <div className="text-[10px] text-muted-foreground">Rating</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {appVal.iosApp.rating != null
                        ? `${appVal.iosApp.rating.toFixed(2)}★`
                        : "—"}
                    </div>
                  </div>
                  <div className="rounded-lg bg-muted/40 p-2.5">
                    <div className="text-[10px] text-muted-foreground">Reviews</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {(appVal.iosApp.ratingCount ?? 0).toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-lg bg-muted/40 p-2.5">
                    <div className="text-[10px] text-muted-foreground">Version</div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      v{appVal.iosApp.version || "?"}
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>Price: {appVal.iosApp.formattedPrice || "Free"}</span>
                  {appVal.iosApp.currentVersionReleaseDate && (
                    <span>
                      Updated {formatShortDate(appVal.iosApp.currentVersionReleaseDate)}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-2 py-2">
                <p className="text-xs text-muted-foreground">
                  No iOS app matched automatically. You can pin an Apple App Store ID in Brand Settings.
                </p>
                <NotraButton size="sm" variant="secondary" onClick={onOpenSettings}>
                  Pin Apple App ID
                </NotraButton>
              </div>
            )}
          </div>

          {/* Google Play Store Card */}
          <div className="rounded-xl border border-border bg-background p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                Google Play Store
              </span>
              {appVal.googlePlayLinkDetected?.url && (
                <SafeExternalLink
                  href={appVal.googlePlayLinkDetected.url}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline"
                >
                  Open Store <ExternalLink className="size-3" />
                </SafeExternalLink>
              )}
            </div>

            {appVal.googlePlayLinkDetected ? (
              <div className="space-y-2">
                <p className="text-xs text-foreground font-medium">
                  Android app listing detected
                </p>
                <p className="text-[11px] text-muted-foreground font-mono">
                  {appVal.googlePlayLinkDetected.packageId}
                </p>
                <SafeExternalLink
                  href={appVal.googlePlayLinkDetected.url}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
                >
                  View on Google Play <ExternalLink className="size-3" />
                </SafeExternalLink>
              </div>
            ) : (
              <div className="space-y-2 py-2">
                <p className="text-xs text-muted-foreground">
                  No Google Play link detected on the public landing page. Pin the Android package ID in Brand Settings to keep a direct shortcut here.
                </p>
                <NotraButton size="sm" variant="secondary" onClick={onOpenSettings}>
                  Pin Play Store ID
                </NotraButton>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Live Manual Capture Vault (v0.5) */}
      <div className="rounded-xl border border-border bg-muted/20 p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <FolderUp className="size-4 text-indigo-600" />
              <h4 className="text-sm font-semibold text-foreground">
                Manual Capture Vault — Human-Captured Product &amp; UX Evidence
              </h4>
            </div>
            <p className="text-xs text-muted-foreground">
              Upload local screenshots, screen recordings, fee PDFs, and CRM emails for competitor experiences behind login walls or KYC flows.
            </p>
          </div>
          {!loadingCaptures && (
            <span className="rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
              {captures.length} {captures.length === 1 ? "file" : "files"} stored
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
          {PRODUCT_VAULT_SLOTS.map((slot) => (
            <ManualCaptureSlotCard
              key={slot.slotKey}
              projectId={projectId}
              brandId={brand.id}
              slot={slot}
              captures={captures.filter((c) => c.slotKey === slot.slotKey)}
              onChanged={loadCaptures}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
