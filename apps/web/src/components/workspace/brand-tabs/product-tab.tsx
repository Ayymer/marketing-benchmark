import {
  type BrandInput,
  filterProductVaultCaptures,
  formatShortDate,
  formatUrlForDisplay,
  getStatusDisplay,
  type ManualCaptureRecord,
  type ObservationRecord,
  PRODUCT_VAULT_SLOTS,
} from "@perca/core/shared";
import { Compass, ExternalLink, FolderUp } from "lucide-react";
import * as React from "react";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import { NotraButton, NotraStatusBadge } from "../../notra/primitives";
import { asHomepageMessaging, asMobileApp } from "./adapters";
import { ManualCaptureSlotCard } from "./manual-capture-slot";
import { SafeExternalLink } from "./shared";

export { filterProductVaultCaptures, PRODUCT_VAULT_SLOTS };

function resolveConcreteWorkspaceId(
  workspaceId: string | null | undefined,
): string | null {
  if (workspaceId !== undefined) {
    const trimmed = workspaceId?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }
  return getActiveWorkspaceId()?.trim() || null;
}

export interface BrandProductTabProps {
  workspaceId?: string | null;
  projectId: string;
  brand: BrandInput;
  effectiveStartUrl?: string;
  messagingObs?: ObservationRecord;
  appObs?: ObservationRecord;
  devMode: boolean;
  /** Default-deny: must be explicitly `true` (owner/editor) to upload/delete captures or edit pins. */
  canWrite?: boolean;
  onOpenSettings: () => void;
  /** Optional fetch override for tests. */
  fetch?: typeof globalThis.fetch;
}

export function BrandProductTab({
  workspaceId,
  projectId,
  brand,
  effectiveStartUrl,
  messagingObs,
  appObs,
  devMode,
  canWrite = false,
  onOpenSettings,
  fetch: customFetch,
}: BrandProductTabProps) {
  const resolvedWorkspaceId = resolveConcreteWorkspaceId(workspaceId);
  const scopeKey = `${resolvedWorkspaceId ?? "__unbound__"}::${projectId}::${brand.id}`;

  const appVal = asMobileApp(appObs);
  const msgVal = asHomepageMessaging(messagingObs);
  const monitoredUrl =
    msgVal.finalUrl ||
    msgVal.sourceUrl ||
    effectiveStartUrl ||
    `https://${brand.domain}/`;

  // P1-Sec.1: Tag captures with their originating scopeKey so the VERY FIRST render
  // after switching workspace/project/brand synchronously filters out A's captures
  // BEFORE any child ManualCaptureSlotCard effect can issue cross-tenant preview requests!
  const [scopedCaptures, setScopedCaptures] = React.useState<{
    scopeKey: string;
    items: ManualCaptureRecord[];
  }>({ scopeKey, items: [] });
  const [loadingScopeKey, setLoadingScopeKey] = React.useState<string | null>(
    scopeKey,
  );
  const [scopedLoadError, setScopedLoadError] = React.useState<{
    scopeKey: string;
    message: string;
  } | null>(null);

  const requestGenRef = React.useRef(0);
  const isMountedRef = React.useRef(true);
  const abortControllerRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestGenRef.current += 1;
    };
  }, []);

  const loadCaptures = React.useCallback(async () => {
    const capturedGen = requestGenRef.current + 1;
    requestGenRef.current = capturedGen;
    const capturedScopeKey = scopeKey;
    const capturedWorkspaceId = resolvedWorkspaceId;
    const capturedProjectId = projectId;
    const capturedBrandId = brand.id;

    const controller = new AbortController();
    abortControllerRef.current?.abort();
    abortControllerRef.current = controller;

    setLoadingScopeKey(capturedScopeKey);
    setScopedLoadError(null);
    try {
      const data = await apiFetchJson<{ captures: ManualCaptureRecord[] }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/brands/${encodeURIComponent(capturedBrandId)}/captures`,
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
      setScopedCaptures({
        scopeKey: capturedScopeKey,
        items: Array.isArray(data.captures) ? data.captures : [],
      });
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        requestGenRef.current !== capturedGen
      ) {
        return;
      }
      setScopedCaptures({ scopeKey: capturedScopeKey, items: [] });
      setScopedLoadError({
        scopeKey: capturedScopeKey,
        message:
          err instanceof ApiError || err instanceof Error
            ? err.message
            : "Failed to load manual captures",
      });
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (isMountedRef.current && requestGenRef.current === capturedGen) {
        setLoadingScopeKey((prev) => (prev === capturedScopeKey ? null : prev));
      }
    }
  }, [scopeKey, resolvedWorkspaceId, projectId, brand.id, customFetch]);

  // Reload captures whenever scope changes; abort previous scope's GET cleanly.
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional scope reload on scopeKey
  React.useEffect(() => {
    void loadCaptures();
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      requestGenRef.current += 1;
    };
  }, [scopeKey, loadCaptures]);

  // Synchronously drop prior-scope captures and errors on the first render of a new scope.
  const activeCaptures =
    scopedCaptures.scopeKey === scopeKey ? scopedCaptures.items : [];
  const loadingCaptures =
    loadingScopeKey === scopeKey || scopedCaptures.scopeKey !== scopeKey;
  const loadError =
    scopedLoadError && scopedLoadError.scopeKey === scopeKey
      ? scopedLoadError.message
      : null;

  const productVaultCaptures = React.useMemo(
    () => filterProductVaultCaptures(activeCaptures),
    [activeCaptures],
  );

  return (
    <div className="space-y-5">
      {/* Mobile App Presence */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Mobile App Presence
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Public App Store metrics and Google Play store links for{" "}
              {brand.name}.
            </p>
          </div>
          {appObs && (
            <NotraStatusBadge
              status={getStatusDisplay(appObs.status, devMode).badgeStatus}
              label={getStatusDisplay(appObs.status, devMode).label}
            />
          )}
        </div>

        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {/* Apple App Store Card */}
          <div className="space-y-3 rounded-xl border border-border bg-background p-4">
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
                    <div className="text-[10px] text-muted-foreground">
                      Rating
                    </div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {appVal.iosApp.rating != null
                        ? `${appVal.iosApp.rating.toFixed(2)}★`
                        : "—"}
                    </div>
                  </div>
                  <div className="rounded-lg bg-muted/40 p-2.5">
                    <div className="text-[10px] text-muted-foreground">
                      Reviews
                    </div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      {(appVal.iosApp.ratingCount ?? 0).toLocaleString()}
                    </div>
                  </div>
                  <div className="rounded-lg bg-muted/40 p-2.5">
                    <div className="text-[10px] text-muted-foreground">
                      Version
                    </div>
                    <div className="text-sm font-semibold tabular-nums text-foreground">
                      v{appVal.iosApp.version || "?"}
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span>Price: {appVal.iosApp.formattedPrice || "Free"}</span>
                  {appVal.iosApp.currentVersionReleaseDate && (
                    <span>
                      Updated{" "}
                      {formatShortDate(appVal.iosApp.currentVersionReleaseDate)}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="space-y-2 py-2">
                <p className="text-xs text-muted-foreground">
                  No iOS app matched automatically. You can pin an Apple App
                  Store ID in Brand Settings.
                </p>
                {canWrite && (
                  <NotraButton
                    size="sm"
                    variant="secondary"
                    onClick={onOpenSettings}
                  >
                    Pin Apple App ID
                  </NotraButton>
                )}
              </div>
            )}
          </div>

          {/* Google Play Store Card */}
          <div className="space-y-3 rounded-xl border border-border bg-background p-4">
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
                <p className="text-xs font-medium text-foreground">
                  Android app listing detected
                </p>
                <p className="font-mono text-[11px] text-muted-foreground">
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
                  No Google Play link detected on the public landing page. Pin
                  the Android package ID in Brand Settings to keep a direct
                  shortcut here.
                </p>
                {canWrite && (
                  <NotraButton
                    size="sm"
                    variant="secondary"
                    onClick={onOpenSettings}
                  >
                    Pin Play Store ID
                  </NotraButton>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Navigation & CTAs */}
      <div className="space-y-3.5 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <Compass className="size-4 text-indigo-600" />
              <h3 className="text-sm font-semibold text-foreground">
                Navigation &amp; CTAs
              </h3>
            </div>
            <p className="text-xs text-muted-foreground">
              Primary conversion buttons and navigation actions detected on{" "}
              <SafeExternalLink
                href={monitoredUrl}
                className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
              >
                {formatUrlForDisplay(monitoredUrl)}
                <ExternalLink className="size-3" />
              </SafeExternalLink>
              .
            </p>
          </div>
          {messagingObs && (
            <NotraStatusBadge
              status={
                getStatusDisplay(messagingObs.status, devMode).badgeStatus
              }
              label={getStatusDisplay(messagingObs.status, devMode).label}
            />
          )}
        </div>

        {!messagingObs ? (
          <p className="text-xs text-muted-foreground">
            No public webpage snapshot captured yet. Click Refresh Data to
            inspect {brand.name}&apos;s conversion CTAs.
          </p>
        ) : messagingObs.status !== "ok" ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/70 p-3.5 text-xs text-amber-950">
            <span>
              {devMode
                ? messagingObs.warnings.join(" ") ||
                  messagingObs.error?.message ||
                  `Status: ${messagingObs.status}`
                : `Public webpage CTAs could not be read from ${formatUrlForDisplay(monitoredUrl)}.`}
            </span>
            {canWrite && (
              <NotraButton
                size="sm"
                variant="secondary"
                onClick={onOpenSettings}
              >
                Edit Start URL
              </NotraButton>
            )}
          </div>
        ) : msgVal.topCtas.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No prominent call-to-action buttons were detected in the static HTML
            capture.
          </p>
        ) : (
          <div className="space-y-2.5">
            <div className="flex flex-wrap gap-2">
              {msgVal.topCtas.map((cta) =>
                cta.href ? (
                  <SafeExternalLink
                    key={`${cta.text}-${cta.href}`}
                    href={cta.href}
                    className="inline-flex items-center gap-1.5 rounded-full border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-indigo-300 hover:bg-indigo-50/40"
                  >
                    {cta.text}
                    <ExternalLink className="size-3 text-muted-foreground" />
                  </SafeExternalLink>
                ) : (
                  <span
                    key={cta.text}
                    className="inline-flex items-center rounded-full border border-border bg-muted/40 px-3 py-1.5 text-xs font-medium text-foreground"
                  >
                    {cta.text}
                  </span>
                ),
              )}
            </div>
            {msgVal.capturedAt && (
              <p className="text-[11px] text-muted-foreground">
                Captured {formatShortDate(msgVal.capturedAt)}
              </p>
            )}
          </div>
        )}
      </div>

      {/* Live Manual Capture Vault — keyed by scopeKey to prevent cross-scope child leakage (P1-Sec.1) */}
      <div className="space-y-4 rounded-xl border border-border bg-muted/20 p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <FolderUp className="size-4 text-indigo-600" />
              <h4 className="text-sm font-semibold text-foreground">
                Manual Capture Vault — Human-Captured Product &amp; UX Evidence
              </h4>
            </div>
            <p className="text-xs text-muted-foreground">
              Upload local screenshots, screen recordings, fee PDFs, and CRM
              emails for competitor experiences behind login walls or KYC flows.
            </p>
          </div>
          {!loadingCaptures && (
            <span className="rounded-full border border-border bg-card px-2.5 py-0.5 text-[11px] font-medium text-muted-foreground">
              {productVaultCaptures.length}{" "}
              {productVaultCaptures.length === 1 ? "file" : "files"} stored
            </span>
          )}
        </div>

        {loadError && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {loadError}
          </div>
        )}

        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
          {PRODUCT_VAULT_SLOTS.map((slot) => (
            <ManualCaptureSlotCard
              key={`${scopeKey}::${slot.slotKey}`}
              workspaceId={resolvedWorkspaceId}
              projectId={projectId}
              brandId={brand.id}
              canWrite={canWrite}
              slot={slot}
              captures={productVaultCaptures.filter(
                (c) => c.section === slot.section && c.slotKey === slot.slotKey,
              )}
              onChanged={loadCaptures}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
