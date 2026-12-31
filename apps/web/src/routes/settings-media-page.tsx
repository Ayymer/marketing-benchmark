import {
  CAMPAIGN_CHANNELS,
  type MediaSettingsWithStats,
} from "@perca/core/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  CheckCircle2,
  Film,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Lock,
  Save,
} from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { useAuth } from "../auth/auth-context";
import { ApiError, apiFetchJson } from "../lib/api-client";
import { cn } from "../lib/cn";
import { queryKeys } from "../lib/query-keys";

const MIN_CACHE_MB = 1;
const MAX_CACHE_MB = 102_400;

const CHANNEL_DISPLAY_LABELS: Record<string, string> = {
  meta: "Meta (Facebook & Instagram)",
  google_youtube: "Google & YouTube",
  tiktok: "TikTok",
  linkedin: "LinkedIn",
  tv_cinema: "TV & Cinema",
  ooh_print: "OOH & Print",
  sponsoring: "Sponsoring",
  events: "Events",
  partnerships: "Partnerships",
  press: "Press",
};

interface RequestIdentity {
  userId: string | null;
  workspaceId: string | null;
  sessionGeneration: number;
}

function isSameIdentity(a: RequestIdentity, b: RequestIdentity): boolean {
  return (
    a.userId === b.userId &&
    a.workspaceId === b.workspaceId &&
    a.sessionGeneration === b.sessionGeneration
  );
}

function formatChannelLabel(channel: string): string {
  return (
    CHANNEL_DISPLAY_LABELS[channel] ??
    channel.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
  );
}

export interface SettingsMediaPageProps {
  /** Optional fetch override (useful for tests). */
  fetch?: typeof globalThis.fetch;
}

export function SettingsMediaPage({
  fetch: customFetch,
}: SettingsMediaPageProps = {}) {
  const { user, activeWorkspaceId, role, sessionGeneration } = useAuth();
  const queryClient = useQueryClient();
  const isOwner = role === "owner";

  const [maxCacheMbInput, setMaxCacheMbInput] = useState<string>("2048");
  const [policies, setPolicies] = useState<Record<string, boolean>>({});
  const [isSaving, setIsSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const identity: RequestIdentity = {
    userId: user?.id ?? null,
    workspaceId: activeWorkspaceId,
    sessionGeneration,
  };
  const latestIdentityRef = useRef<RequestIdentity>(identity);
  latestIdentityRef.current = identity;

  const isMountedRef = useRef(true);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  // P0.3: Abort any in-flight PATCH and reset status/error whenever user,
  // workspace, or session generation changes.
  useEffect(() => {
    void user?.id;
    void activeWorkspaceId;
    void sessionGeneration;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsSaving(false);
    setStatusMessage(null);
    setErrorMessage(null);
  }, [user?.id, activeWorkspaceId, sessionGeneration]);

  const mediaQuery = useQuery({
    queryKey: activeWorkspaceId
      ? queryKeys.settings.media(activeWorkspaceId)
      : ["ws", "__none__", "settings", "media"],
    enabled: Boolean(activeWorkspaceId),
    queryFn: () =>
      apiFetchJson<MediaSettingsWithStats>("/api/settings/media", {
        method: "GET",
        workspaceId: activeWorkspaceId,
        fetch: customFetch,
      }),
  });

  useEffect(() => {
    if (!mediaQuery.data) return;
    if (
      activeWorkspaceId &&
      mediaQuery.data.settings.workspaceId !== activeWorkspaceId
    ) {
      return;
    }
    setMaxCacheMbInput(String(mediaQuery.data.settings.maxCacheMb));
    setPolicies({ ...mediaQuery.data.settings.channelVideoPolicies });
  }, [mediaQuery.data, activeWorkspaceId]);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!isOwner || !activeWorkspaceId || isSaving) return;

    const parsedMaxMb = Number(maxCacheMbInput);
    if (
      !Number.isInteger(parsedMaxMb) ||
      parsedMaxMb < MIN_CACHE_MB ||
      parsedMaxMb > MAX_CACHE_MB
    ) {
      setErrorMessage(
        `Max cache quota must be an integer between ${MIN_CACHE_MB} and ${MAX_CACHE_MB} MB.`,
      );
      return;
    }

    const originIdentity: RequestIdentity = { ...latestIdentityRef.current };
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsSaving(true);
    setErrorMessage(null);
    setStatusMessage(null);

    const isOriginStillValid = (): boolean =>
      isMountedRef.current &&
      !controller.signal.aborted &&
      abortControllerRef.current === controller &&
      Boolean(originIdentity.workspaceId) &&
      isSameIdentity(originIdentity, latestIdentityRef.current);

    try {
      const updated = await apiFetchJson<MediaSettingsWithStats>(
        "/api/settings/media",
        {
          method: "PATCH",
          workspaceId: originIdentity.workspaceId,
          json: {
            maxCacheMb: parsedMaxMb,
            channelVideoPolicies: { ...policies },
          },
          signal: controller.signal,
          fetch: customFetch,
        },
      );

      // Round 4 P0.2: Verify mount, abort, and originating identity BEFORE
      // cancelling queries so a stale/unmounted PATCH can NEVER cancel a newly
      // mounted or swapped account's active GET for the same workspace key.
      if (!isOriginStillValid()) {
        return;
      }

      const mediaKey = queryKeys.settings.media(
        originIdentity.workspaceId as string,
      );
      await queryClient.cancelQueries({ queryKey: mediaKey, exact: true });
      const existingQuery = queryClient
        .getQueryCache()
        .find({ queryKey: mediaKey, exact: true });
      if (existingQuery?.promise) {
        await existingQuery.promise.catch(() => undefined);
      }

      // Recheck mount, abort, and originating identity AFTER settlement too.
      if (!isOriginStillValid()) {
        return;
      }

      queryClient.setQueryData(mediaKey, updated);
      setMaxCacheMbInput(String(updated.settings.maxCacheMb));
      setPolicies({ ...updated.settings.channelVideoPolicies });
      setErrorMessage(null);
      setStatusMessage("Media cache settings updated.");
    } catch (err) {
      if (!isOriginStillValid()) {
        return;
      }
      setStatusMessage(null);
      setErrorMessage(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to update media settings.",
      );
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (
        isMountedRef.current &&
        !controller.signal.aborted &&
        isSameIdentity(originIdentity, latestIdentityRef.current)
      ) {
        setIsSaving(false);
      }
    }
  };

  const toggleChannel = (channel: string) => {
    if (!isOwner || isSaving) return;
    setPolicies((prev) => ({
      ...prev,
      [channel]: !prev[channel],
    }));
  };

  const data = mediaQuery.data;
  const displayedChannels = data
    ? Array.from(
        new Set([
          ...Object.keys(data.settings.channelVideoPolicies),
          ...CAMPAIGN_CHANNELS.slice(0, 4),
        ]),
      )
    : [];

  const usagePct = data ? Math.min(100, Math.max(0, data.stats.usagePct)) : 0;

  return (
    <div className="space-y-6">
      <section className="rounded-xl border border-border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold tracking-tight text-foreground">
              Media Cache &amp; Video Policies
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Manage workspace storage quota and per-channel 720p video caching
              rules.
            </p>
          </div>
          {!isOwner ? (
            <span
              data-testid="media-readonly-badge"
              className="inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground"
            >
              <Lock className="h-3 w-3" />
              View only (owner can edit)
            </span>
          ) : null}
        </div>

        {mediaQuery.isLoading ? (
          <div className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading media settings...
          </div>
        ) : mediaQuery.isError ? (
          <div
            role="alert"
            className="mt-5 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {mediaQuery.error instanceof Error
                ? mediaQuery.error.message
                : "Failed to load media settings."}
            </span>
          </div>
        ) : data ? (
          <div className="mt-6 space-y-6">
            <div className="rounded-lg border border-border bg-background p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <HardDrive className="h-4 w-4 text-muted-foreground" />
                  <span>Cache usage</span>
                </div>
                <span className="font-mono text-xs text-muted-foreground">
                  {data.stats.totalMb.toFixed(1)} MB / {data.stats.maxCacheMb}{" "}
                  MB ({usagePct.toFixed(1)}%)
                </span>
              </div>

              <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn(
                    "h-full rounded-full transition-all",
                    usagePct >= 90
                      ? "bg-badge-destructive"
                      : usagePct >= 75
                        ? "bg-badge-warning"
                        : "bg-primary",
                  )}
                  style={{ width: `${usagePct}%` }}
                />
              </div>

              <div className="mt-4 grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                <div className="rounded-lg border border-border bg-card p-3">
                  <div className="text-muted-foreground">Cached assets</div>
                  <div className="mt-1 text-base font-semibold text-foreground">
                    {data.stats.cachedAssets}
                  </div>
                </div>
                <div className="rounded-lg border border-border bg-card p-3">
                  <div className="flex items-center gap-1 text-muted-foreground">
                    <ImageIcon className="h-3.5 w-3.5" />
                    Images / thumbs
                  </div>
                  <div className="mt-1 text-base font-semibold text-foreground">
                    {data.stats.byKind.image + data.stats.byKind.thumbnail}
                  </div>
                </div>
                <div className="rounded-lg border border-border bg-card p-3">
                  <div className="flex items-center gap-1 text-muted-foreground">
                    <Film className="h-3.5 w-3.5" />
                    Videos (720p)
                  </div>
                  <div className="mt-1 text-base font-semibold text-foreground">
                    {data.stats.byKind.video}
                  </div>
                </div>
                <div className="rounded-lg border border-border bg-card p-3">
                  <div className="text-muted-foreground">Failed / skipped</div>
                  <div className="mt-1 text-base font-semibold text-foreground">
                    {data.stats.failedAssets + data.stats.skippedAssets}
                  </div>
                </div>
              </div>
            </div>

            {statusMessage ? (
              <div
                role="status"
                className="flex items-start gap-2 rounded-lg border border-badge-success/30 bg-badge-success/10 px-3.5 py-2.5 text-sm text-foreground"
              >
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-badge-success" />
                <span>{statusMessage}</span>
              </div>
            ) : null}

            {errorMessage ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{errorMessage}</span>
              </div>
            ) : null}

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="space-y-5"
              noValidate
            >
              <div className="space-y-1.5">
                <label
                  htmlFor="media-max-cache-mb"
                  className="block text-xs font-medium text-foreground"
                >
                  Maximum cache quota (MB)
                </label>
                <input
                  id="media-max-cache-mb"
                  name="maxCacheMb"
                  type="number"
                  min={MIN_CACHE_MB}
                  max={MAX_CACHE_MB}
                  step={1}
                  value={maxCacheMbInput}
                  disabled={!isOwner || isSaving}
                  onChange={(e) => setMaxCacheMbInput(e.target.value)}
                  className="w-full max-w-xs rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                />
                <p className="text-xs text-muted-foreground">
                  Allowed range: {MIN_CACHE_MB} MB to{" "}
                  {MAX_CACHE_MB.toLocaleString()} MB.
                </p>
              </div>

              <div className="space-y-2.5">
                <div className="text-xs font-medium text-foreground">
                  Per-channel video caching policies
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {displayedChannels.map((channel) => {
                    const checked = Boolean(policies[channel]);
                    return (
                      <label
                        key={channel}
                        className={cn(
                          "flex items-center justify-between rounded-lg border border-border bg-background px-3.5 py-2.5 text-sm",
                          isOwner
                            ? "cursor-pointer hover:bg-muted/50"
                            : "cursor-not-allowed opacity-75",
                        )}
                      >
                        <span className="font-medium text-foreground">
                          {formatChannelLabel(channel)}
                        </span>
                        <input
                          type="checkbox"
                          aria-label={`Cache videos for ${formatChannelLabel(channel)}`}
                          checked={checked}
                          disabled={!isOwner || isSaving}
                          onChange={() => toggleChannel(channel)}
                          className="h-4 w-4 rounded border-input accent-primary"
                        />
                      </label>
                    );
                  })}
                </div>
              </div>

              {isOwner ? (
                <button
                  type="submit"
                  disabled={isSaving}
                  className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isSaving ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Saving settings...
                    </>
                  ) : (
                    <>
                      <Save className="h-4 w-4" />
                      Save media settings
                    </>
                  )}
                </button>
              ) : null}
            </form>
          </div>
        ) : null}
      </section>
    </div>
  );
}
