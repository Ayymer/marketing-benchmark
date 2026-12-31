import { and, asc, eq, inArray } from "drizzle-orm";
import type { AppDbOrTx } from "../db/client.js";
import { readJsonb } from "../db/jsonb.js";
import {
  campaigns,
  externalCommsItems,
  observations,
  offers,
  projectBrands,
  runs,
  securityIncidentsItems,
} from "../db/schema/index.js";
import {
  analyzeCampaign,
  type CampaignRecord,
  formatCompactNumber,
} from "../shared/campaign-insights.js";
import {
  normalizeCampaignChannel,
  normalizeCampaignFormat,
  normalizeCampaignProvenance,
  normalizeCampaignSourceType,
  normalizeCampaignTargetSegment,
  normalizeCampaignTheme,
  normalizeConfidenceScore,
  normalizeCountryCode,
} from "../shared/campaign-taxonomy.js";
import {
  compareCapabilityObservations,
  compareHomepageMessaging,
} from "../shared/diff.js";
import {
  FEED_EVENT_CATEGORIES,
  FEED_FILTER_CATEGORIES,
  type FeedEvent,
  type FeedEventCategory,
  type FeedEventLink,
  type FeedFilterCategory,
  FeedValidationError,
  type ProjectFeedFilters,
  type ProjectFeedResponse,
} from "../shared/feed-types.js";
import {
  EXTERNAL_COMMS_SENTIMENTS,
  type ExternalCommsSentiment,
  LIBRARY_ITEM_STATUSES,
  type LibraryItemStatus,
  SECURITY_INCIDENT_SEVERITIES,
  type SecurityIncidentSeverity,
} from "../shared/libraries-types.js";
import type {
  HomepageMessagingValue,
  MobileAppValue,
  ObservationRecord,
  ObservationStatus,
  OffersPricingValue,
} from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import {
  redactDeep,
  redactSecretValue,
  sanitizeAgentOutput,
  sanitizeOutboundString,
} from "./agent-sanitizer.js";
import { sanitizeAdsArray } from "./campaigns-service.js";
import { hydrateObservationRow, hydrateRunRow } from "./projects-service.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedProject,
} from "./workspace-scope.js";

export const DEFAULT_FEED_LIMIT = 50;
export const MIN_FEED_LIMIT = 1;
export const MAX_FEED_LIMIT = 200;

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

const STATUS_PRIORITY: Record<ObservationStatus, number> = {
  ok: 6,
  partial: 5,
  link_only: 4,
  blocked: 3,
  unavailable: 2,
  error: 1,
};

export function parseFeedCategory(
  raw: string | null | undefined,
): FeedFilterCategory {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return "all";
  }
  const normalized = String(raw).trim().toLowerCase();
  if ((FEED_FILTER_CATEGORIES as readonly string[]).includes(normalized)) {
    return normalized as FeedFilterCategory;
  }
  throw new FeedValidationError(
    "INVALID_CATEGORY",
    `Invalid query parameter 'category'. Expected one of: ${FEED_FILTER_CATEGORIES.join(", ")}.`,
    400,
  );
}

export function parseFeedLimit(
  raw: number | string | null | undefined,
): number {
  if (raw === undefined || raw === null) return DEFAULT_FEED_LIMIT;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) {
      throw new FeedValidationError(
        "INVALID_LIMIT",
        "Query parameter 'limit' must be an integer.",
        400,
      );
    }
    return Math.max(MIN_FEED_LIMIT, Math.min(MAX_FEED_LIMIT, raw));
  }
  const trimmed = String(raw).trim();
  if (!trimmed) return DEFAULT_FEED_LIMIT;
  if (!/^[+-]?\d+$/.test(trimmed)) {
    throw new FeedValidationError(
      "INVALID_LIMIT",
      "Query parameter 'limit' must be an integer.",
      400,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) {
    throw new FeedValidationError(
      "INVALID_LIMIT",
      "Query parameter 'limit' must be an integer.",
      400,
    );
  }
  return Math.max(MIN_FEED_LIMIT, Math.min(MAX_FEED_LIMIT, parsed));
}

export function parseIsoDateStrict(raw: string | null | undefined): {
  iso: string;
  ms: number;
} | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const match = ISO_DATE_RE.exec(trimmed);
  if (!match) {
    throw new FeedValidationError(
      "INVALID_SINCE",
      "Invalid query parameter 'since'. Expected YYYY-MM-DD or an ISO-8601 timestamp.",
      400,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    throw new FeedValidationError(
      "INVALID_SINCE",
      "Invalid calendar date in query parameter 'since'.",
      400,
    );
  }

  const normalizedInput =
    trimmed.length === 10
      ? `${trimmed}T00:00:00.000Z`
      : match[8]
        ? trimmed.replace(" ", "T")
        : `${trimmed.replace(" ", "T")}Z`;

  const ms = Date.parse(normalizedInput);
  if (!Number.isFinite(ms)) {
    throw new FeedValidationError(
      "INVALID_SINCE",
      "Invalid ISO timestamp in query parameter 'since'.",
      400,
    );
  }

  return { iso: new Date(ms).toISOString(), ms };
}

function normalizeEventTimestamp(
  ...candidates: Array<Date | string | null | undefined>
): { iso: string; ms: number } {
  for (const raw of candidates) {
    if (!raw) continue;
    if (raw instanceof Date) {
      const ms = raw.getTime();
      if (Number.isFinite(ms)) {
        return { iso: new Date(ms).toISOString(), ms };
      }
      continue;
    }
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const ms = Date.parse(`${trimmed}T00:00:00.000Z`);
      if (Number.isFinite(ms)) {
        return { iso: new Date(ms).toISOString(), ms };
      }
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) {
      return { iso: new Date(ms).toISOString(), ms };
    }
  }
  return { iso: new Date(0).toISOString(), ms: 0 };
}

function scrubAndSlice(
  text: string | null | undefined,
  maxLen: number,
  secretsToScrub: string[],
): string {
  if (!text) return "";
  const scrubbed = sanitizeOutboundString(
    redactSecretValue(text, secretsToScrub),
  );
  return scrubbed.length <= maxLen ? scrubbed : scrubbed.slice(0, maxLen);
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asNonNullObject(val: unknown): Record<string, unknown> | null {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return null;
}

function dedupeSafeLinks(
  rawLinks: Array<{ label: string; url: string | null | undefined }>,
  secretsToScrub: string[] = [],
  max = 5,
): FeedEventLink[] {
  const seen = new Set<string>();
  const out: FeedEventLink[] = [];
  for (const item of rawLinks) {
    const safeUrl = sanitizeHttpUrl(item.url);
    if (!safeUrl || seen.has(safeUrl)) continue;
    seen.add(safeUrl);
    const label =
      scrubAndSlice(
        String(item.label || "Source").trim(),
        120,
        secretsToScrub,
      ).trim() || "Source";
    out.push({ label, url: safeUrl });
    if (out.length >= max) break;
  }
  return out;
}

function getEuReachMilestoneLabel(euTotalReach: number | null): string | null {
  if (
    euTotalReach === null ||
    !Number.isFinite(euTotalReach) ||
    euTotalReach < 10_000
  ) {
    return null;
  }
  if (euTotalReach >= 1_000_000) return "1M+ EU reach";
  if (euTotalReach >= 500_000) return "500k+ EU reach";
  if (euTotalReach >= 100_000) return "100k+ EU reach";
  if (euTotalReach >= 50_000) return "50k+ EU reach";
  return "10k+ EU reach";
}

function pickBestObservation(
  list: ObservationRecord[],
): ObservationRecord | null {
  if (list.length === 0) return null;
  const sorted = [...list].sort((a, b) => {
    const prioDiff =
      (STATUS_PRIORITY[b.status] || 0) - (STATUS_PRIORITY[a.status] || 0);
    if (prioDiff !== 0) return prioDiff;
    return b.fetchedAt.localeCompare(a.fetchedAt);
  });
  return sorted[0] || null;
}

function hasPopulatedOffersPricingValue(val: unknown): boolean {
  const obj = asNonNullObject(val);
  if (!obj) return false;
  return Array.isArray(obj.offerPages);
}

function extractValidOfferPages(
  val: Partial<OffersPricingValue> | null | undefined,
): Array<OffersPricingValue["offerPages"][number]> {
  if (!val || !Array.isArray(val.offerPages)) return [];
  return val.offerPages.filter(
    (p): p is OffersPricingValue["offerPages"][number] =>
      Boolean(p && typeof p === "object" && !Array.isArray(p)),
  );
}

function summarizeOffersPricingSemanticShape(
  val: Partial<OffersPricingValue>,
): string {
  const pages = extractValidOfferPages(val)
    .map((p) => ({
      requestedUrl: typeof p.requestedUrl === "string" ? p.requestedUrl : "",
      finalUrl: typeof p.finalUrl === "string" ? p.finalUrl : "",
      status: toFiniteNumber(p.status),
      reachable: Boolean(p.reachable),
      isPdf: Boolean(p.isPdf),
      title: typeof p.title === "string" ? p.title.trim() : "",
      hasStaticPriceTokens: Boolean(p.hasStaticPriceTokens),
    }))
    .sort((a, b) => a.requestedUrl.localeCompare(b.requestedUrl));
  return JSON.stringify({
    anyReachable: Boolean(val.anyReachable),
    pages,
  });
}

function hasPopulatedMobileAppValue(val: unknown): boolean {
  const obj = asNonNullObject(val);
  if (!obj) return false;
  const ios = asNonNullObject(obj.iosApp);
  const gp = asNonNullObject(obj.googlePlayLinkDetected);
  const hasIosSignal =
    ios !== null &&
    (ios.trackId !== undefined ||
      typeof ios.trackName === "string" ||
      ios.version !== undefined ||
      ios.rating !== undefined);
  const hasGpSignal =
    gp !== null && typeof gp.url === "string" && gp.url.trim() !== "";
  const hasExplicitStructure =
    "iosApp" in obj ||
    "itunesApiStatus" in obj ||
    "googlePlayLinkDetected" in obj;
  return (
    hasIosSignal ||
    hasGpSignal ||
    (hasExplicitStructure && Object.keys(obj).length > 0)
  );
}

function summarizeMobileAppSemanticShape(val: Partial<MobileAppValue>): string {
  const ios = asNonNullObject(val.iosApp);
  const gp = asNonNullObject(val.googlePlayLinkDetected);
  return JSON.stringify({
    iosApp: ios
      ? {
          trackId: toFiniteNumber(ios.trackId),
          trackName: typeof ios.trackName === "string" ? ios.trackName : null,
          version:
            typeof ios.version === "string" || typeof ios.version === "number"
              ? String(ios.version).trim() || null
              : null,
          rating: toFiniteNumber(ios.rating),
          ratingCount: toFiniteNumber(ios.ratingCount),
          formattedPrice:
            typeof ios.formattedPrice === "string" ? ios.formattedPrice : null,
          currentVersionReleaseDate:
            typeof ios.currentVersionReleaseDate === "string"
              ? ios.currentVersionReleaseDate
              : null,
          storeUrl: typeof ios.storeUrl === "string" ? ios.storeUrl : null,
        }
      : null,
    googlePlay: gp
      ? {
          packageId: typeof gp.packageId === "string" ? gp.packageId : null,
          url: typeof gp.url === "string" ? gp.url : null,
        }
      : null,
  });
}

function parseCitationsLinks(
  citationsJsonb: unknown,
  secretsToScrub: string[] = [],
): FeedEventLink[] {
  const parsed = readJsonb<unknown[]>(citationsJsonb, []);
  const raw: Array<{ label: string; url: string | null }> = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    raw.push({
      label:
        typeof obj.label === "string" && obj.label.trim()
          ? obj.label.trim()
          : "Citation",
      url: typeof obj.url === "string" ? obj.url : null,
    });
  }
  return dedupeSafeLinks(raw, secretsToScrub, 5);
}

interface InternalFeedEvent {
  event: FeedEvent;
  timestampMs: number;
}

export async function getProjectFeed(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  filters: ProjectFeedFilters = {},
  options: { secretsToScrub?: string[]; until?: string | null } = {},
): Promise<ProjectFeedResponse | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const secretsToScrub = options.secretsToScrub || [];

  const category = parseFeedCategory(filters.category);
  const limit = parseFeedLimit(filters.limit);
  const sinceParsed = parseIsoDateStrict(filters.since);
  const untilParsed = options.until
    ? normalizeEventTimestamp(options.until)
    : null;
  const requestedBrandId =
    typeof filters.brandId === "string" && filters.brandId.trim()
      ? filters.brandId.trim()
      : null;

  const project = await getScopedProject(db, wsId, projectId);
  if (!project) return null;

  const brandRows = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.projectId, projectId))
    .orderBy(asc(projectBrands.position), asc(projectBrands.name));

  const brandById = new Map(brandRows.map((b) => [b.id, b]));
  if (requestedBrandId && !brandById.has(requestedBrandId)) {
    throw new FeedValidationError(
      "BRAND_NOT_FOUND",
      "Requested brandId does not belong to this project.",
      404,
    );
  }

  const targetBrands = requestedBrandId
    ? brandRows.filter((b) => b.id === requestedBrandId)
    : brandRows;
  const targetBrandIds = targetBrands.map((b) => b.id);

  const collected: InternalFeedEvent[] = [];

  if (targetBrandIds.length > 0) {
    const runRows = await db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.projectId, projectId),
          eq(runs.layerScope, "layer1"),
          eq(runs.status, "completed"),
        ),
      )
      .orderBy(asc(runs.startedAt), asc(runs.id));

    const completedLayer1Runs = runRows.map(hydrateRunRow).filter((r) => {
      if (!untilParsed) return true;
      const runTs = normalizeEventTimestamp(r.completedAt, r.startedAt);
      return runTs.ms <= untilParsed.ms;
    });

    if (completedLayer1Runs.length >= 2) {
      const runIds = completedLayer1Runs.map((r) => r.id);
      const diffCapabilities = [
        "homepage_messaging",
        "mobile_app",
        "offers_pricing",
      ];
      const obsRows = await db
        .select()
        .from(observations)
        .where(
          and(
            eq(observations.projectId, projectId),
            inArray(observations.runId, runIds),
            inArray(observations.brandId, targetBrandIds),
            inArray(observations.capability, diffCapabilities),
          ),
        );
      const hydratedObs = obsRows.map(hydrateObservationRow);

      const obsByCell = new Map<string, ObservationRecord[]>();
      for (const obs of hydratedObs) {
        const key = `${obs.runId}::${obs.brandId}::${obs.capability}`;
        const arr = obsByCell.get(key) || [];
        arr.push(obs);
        obsByCell.set(key, arr);
      }

      for (let i = 1; i < completedLayer1Runs.length; i++) {
        const beforeRun = completedLayer1Runs[i - 1];
        const afterRun = completedLayer1Runs[i];
        if (!beforeRun || !afterRun) continue;

        for (const brand of targetBrands) {
          const beforeMsg = pickBestObservation(
            obsByCell.get(`${beforeRun.id}::${brand.id}::homepage_messaging`) ||
              [],
          ) as ObservationRecord<HomepageMessagingValue> | null;
          const afterMsg = pickBestObservation(
            obsByCell.get(`${afterRun.id}::${brand.id}::homepage_messaging`) ||
              [],
          ) as ObservationRecord<HomepageMessagingValue> | null;

          const beforeMsgRaw = asNonNullObject(beforeMsg?.typedValue);
          const afterMsgRaw = asNonNullObject(afterMsg?.typedValue);
          if (
            beforeMsg &&
            afterMsg &&
            typeof beforeMsgRaw?.httpStatus === "number" &&
            typeof afterMsgRaw?.httpStatus === "number"
          ) {
            const msgDiff = compareHomepageMessaging({
              brandId: brand.id,
              brandName: brand.name,
              domain: brand.domain,
              before: beforeMsg,
              after: afterMsg,
              beforeSnapshot: beforeRun.inputsSnapshot,
              afterSnapshot: afterRun.inputsSnapshot,
            });

            if (msgDiff.comparisonStatus === "changed") {
              const ts = normalizeEventTimestamp(
                msgDiff.afterMeta.capturedAt,
                afterMsg.fetchedAt,
                afterRun.completedAt,
                afterRun.startedAt,
              );
              const badges: string[] = [];
              if (msgDiff.title?.changed) badges.push("title changed");
              if (msgDiff.metaDescription?.changed) badges.push("meta changed");
              if (msgDiff.h1Claims?.added.length) {
                badges.push(`+${msgDiff.h1Claims.added.length} H1`);
              }
              if (msgDiff.h1Claims?.removed.length) {
                badges.push(`-${msgDiff.h1Claims.removed.length} H1`);
              }
              if (msgDiff.topCtas?.added.length) {
                badges.push(`+${msgDiff.topCtas.added.length} CTA`);
              }
              if (msgDiff.promoSnippets?.added.length) {
                badges.push(`+${msgDiff.promoSnippets.added.length} promo`);
              }

              const detailParts: string[] = [msgDiff.summary];
              if (msgDiff.h1Claims?.added.length) {
                detailParts.push(
                  `Added H1: ${msgDiff.h1Claims.added.slice(0, 2).join(" | ")}`,
                );
              }
              if (msgDiff.promoSnippets?.added.length) {
                detailParts.push(
                  `New promos: ${msgDiff.promoSnippets.added.slice(0, 2).join(" | ")}`,
                );
              }

              const sourceLinks = dedupeSafeLinks(
                [
                  {
                    label: "Monitored page",
                    url:
                      msgDiff.afterMeta.finalUrl || msgDiff.afterMeta.sourceUrl,
                  },
                  ...(Array.isArray(afterMsg.links) ? afterMsg.links : []).map(
                    (l) => ({
                      label: typeof l?.label === "string" ? l.label : "Source",
                      url: typeof l?.url === "string" ? l.url : null,
                    }),
                  ),
                ],
                secretsToScrub,
              );

              collected.push({
                timestampMs: ts.ms,
                event: {
                  id: `diff:messaging:${afterRun.id}:${beforeRun.id}:${brand.id}`,
                  projectId,
                  brandId: brand.id,
                  brandName: brand.name,
                  brandDomain: brand.domain,
                  category: "messaging",
                  eventType: "messaging_diff",
                  timestamp: ts.iso,
                  title: `${brand.name} homepage messaging changed`,
                  summary: detailParts.join(" · "),
                  sourceUrl: sourceLinks[0]?.url || null,
                  sourceLinks,
                  badges,
                  metadata: {
                    beforeRunId: beforeRun.id,
                    afterRunId: afterRun.id,
                    titleChanged: Boolean(msgDiff.title?.changed),
                    metaDescriptionChanged: Boolean(
                      msgDiff.metaDescription?.changed,
                    ),
                    addedH1: msgDiff.h1Claims?.added || [],
                    removedH1: msgDiff.h1Claims?.removed || [],
                    addedCtas: msgDiff.topCtas?.added || [],
                    removedCtas: msgDiff.topCtas?.removed || [],
                    addedPromos: msgDiff.promoSnippets?.added || [],
                    removedPromos: msgDiff.promoSnippets?.removed || [],
                  },
                },
              });
            }
          }

          const beforeApp = pickBestObservation(
            obsByCell.get(`${beforeRun.id}::${brand.id}::mobile_app`) || [],
          );
          const afterApp = pickBestObservation(
            obsByCell.get(`${afterRun.id}::${brand.id}::mobile_app`) || [],
          );

          if (
            beforeApp &&
            afterApp &&
            hasPopulatedMobileAppValue(beforeApp.typedValue) &&
            hasPopulatedMobileAppValue(afterApp.typedValue)
          ) {
            const appDiff = compareCapabilityObservations({
              brandId: brand.id,
              capability: "mobile_app",
              before: beforeApp,
              after: afterApp,
              beforeSnapshot: beforeRun.inputsSnapshot,
              afterSnapshot: afterRun.inputsSnapshot,
            });

            if (appDiff.comparisonStatus === "changed") {
              const bv = (asNonNullObject(beforeApp.typedValue) ||
                {}) as Partial<MobileAppValue>;
              const av = (asNonNullObject(afterApp.typedValue) ||
                {}) as Partial<MobileAppValue>;
              if (
                summarizeMobileAppSemanticShape(bv) !==
                summarizeMobileAppSemanticShape(av)
              ) {
                const ts = normalizeEventTimestamp(
                  afterApp.fetchedAt,
                  afterRun.completedAt,
                  afterRun.startedAt,
                );
                const parts: string[] = [];
                const badges: string[] = [];

                const bIos = asNonNullObject(bv.iosApp);
                const aIos = asNonNullObject(av.iosApp);
                const bVer =
                  typeof bIos?.version === "string" ||
                  typeof bIos?.version === "number"
                    ? String(bIos.version).trim() || null
                    : null;
                const aVer =
                  typeof aIos?.version === "string" ||
                  typeof aIos?.version === "number"
                    ? String(aIos.version).trim() || null
                    : null;
                if (bVer !== aVer && (bVer || aVer)) {
                  parts.push(`iOS version ${bVer || "—"} → ${aVer || "—"}`);
                  if (aVer) badges.push(`v${aVer}`);
                }

                const bRating = toFiniteNumber(bIos?.rating);
                const aRating = toFiniteNumber(aIos?.rating);
                if (
                  bRating !== aRating &&
                  (bRating !== null || aRating !== null)
                ) {
                  parts.push(
                    `Rating ${bRating !== null ? bRating.toFixed(2) : "—"} → ${aRating !== null ? aRating.toFixed(2) : "—"}`,
                  );
                  if (aRating !== null) badges.push(`${aRating.toFixed(1)}★`);
                }

                const bCount = toFiniteNumber(bIos?.ratingCount);
                const aCount = toFiniteNumber(aIos?.ratingCount);
                if (bCount !== aCount && (bCount !== null || aCount !== null)) {
                  parts.push(
                    `Ratings count ${formatCompactNumber(bCount)} → ${formatCompactNumber(aCount)}`,
                  );
                }

                const bGp = asNonNullObject(bv.googlePlayLinkDetected);
                const aGp = asNonNullObject(av.googlePlayLinkDetected);
                const bGpUrl = typeof bGp?.url === "string" ? bGp.url : null;
                const aGpUrl = typeof aGp?.url === "string" ? aGp.url : null;
                if (bGpUrl !== aGpUrl && aGpUrl) {
                  parts.push("Google Play link updated");
                  badges.push("Google Play");
                }

                const aTrackName =
                  typeof aIos?.trackName === "string" && aIos.trackName.trim()
                    ? aIos.trackName.trim()
                    : null;
                const aStoreUrl =
                  typeof aIos?.storeUrl === "string" ? aIos.storeUrl : null;

                const sourceLinks = dedupeSafeLinks(
                  [
                    { label: aTrackName || "App Store", url: aStoreUrl },
                    { label: "Google Play", url: aGpUrl },
                    ...(Array.isArray(afterApp.links)
                      ? afterApp.links
                      : []
                    ).map((l) => ({
                      label: typeof l?.label === "string" ? l.label : "Source",
                      url: typeof l?.url === "string" ? l.url : null,
                    })),
                  ],
                  secretsToScrub,
                );

                collected.push({
                  timestampMs: ts.ms,
                  event: {
                    id: `diff:app:${afterRun.id}:${beforeRun.id}:${brand.id}`,
                    projectId,
                    brandId: brand.id,
                    brandName: brand.name,
                    brandDomain: brand.domain,
                    category: "app",
                    eventType: "app_diff",
                    timestamp: ts.iso,
                    title: `${brand.name} mobile app updated${aVer && bVer !== aVer ? ` (v${aVer})` : ""}`,
                    summary:
                      parts.length > 0
                        ? parts.join(" · ")
                        : "Mobile app metadata updated between runs.",
                    sourceUrl: sourceLinks[0]?.url || null,
                    sourceLinks,
                    badges,
                    metadata: {
                      beforeRunId: beforeRun.id,
                      afterRunId: afterRun.id,
                      trackName: aTrackName,
                      beforeVersion: bVer,
                      afterVersion: aVer,
                      beforeRating: bRating,
                      afterRating: aRating,
                      beforeRatingCount: bCount,
                      afterRatingCount: aCount,
                    },
                  },
                });
              }
            }
          }

          const beforeOffers = pickBestObservation(
            obsByCell.get(`${beforeRun.id}::${brand.id}::offers_pricing`) || [],
          );
          const afterOffers = pickBestObservation(
            obsByCell.get(`${afterRun.id}::${brand.id}::offers_pricing`) || [],
          );

          if (
            beforeOffers &&
            afterOffers &&
            hasPopulatedOffersPricingValue(beforeOffers.typedValue) &&
            hasPopulatedOffersPricingValue(afterOffers.typedValue)
          ) {
            const offersDiff = compareCapabilityObservations({
              brandId: brand.id,
              capability: "offers_pricing",
              before: beforeOffers,
              after: afterOffers,
              beforeSnapshot: beforeRun.inputsSnapshot,
              afterSnapshot: afterRun.inputsSnapshot,
            });

            if (offersDiff.comparisonStatus === "changed") {
              const bv = (asNonNullObject(beforeOffers.typedValue) ||
                {}) as Partial<OffersPricingValue>;
              const av = (asNonNullObject(afterOffers.typedValue) ||
                {}) as Partial<OffersPricingValue>;
              if (
                summarizeOffersPricingSemanticShape(bv) !==
                summarizeOffersPricingSemanticShape(av)
              ) {
                const ts = normalizeEventTimestamp(
                  afterOffers.fetchedAt,
                  afterRun.completedAt,
                  afterRun.startedAt,
                );
                const beforePages = extractValidOfferPages(bv);
                const afterPages = extractValidOfferPages(av);
                const beforeReachable = beforePages.filter((p) =>
                  Boolean(p.reachable),
                ).length;
                const afterReachable = afterPages.filter((p) =>
                  Boolean(p.reachable),
                ).length;
                const beforePricePages = beforePages.filter((p) =>
                  Boolean(p.hasStaticPriceTokens),
                ).length;
                const afterPricePages = afterPages.filter((p) =>
                  Boolean(p.hasStaticPriceTokens),
                ).length;

                const parts: string[] = [];
                if (beforeReachable !== afterReachable) {
                  parts.push(
                    `Reachable offer pages: ${beforeReachable} → ${afterReachable}`,
                  );
                }
                if (beforePricePages !== afterPricePages) {
                  parts.push(
                    `Pages with static price tokens: ${beforePricePages} → ${afterPricePages}`,
                  );
                }

                const beforeTitleByUrl = new Map(
                  beforePages.map((p) => [
                    typeof p.requestedUrl === "string" ? p.requestedUrl : "",
                    typeof p.title === "string" ? p.title.trim() : "",
                  ]),
                );
                const changedTitles = afterPages
                  .filter(
                    (p) =>
                      typeof p.title === "string" &&
                      p.title.trim() &&
                      typeof p.requestedUrl === "string" &&
                      beforeTitleByUrl.has(p.requestedUrl) &&
                      beforeTitleByUrl.get(p.requestedUrl) !== p.title.trim(),
                  )
                  .map((p) =>
                    typeof p.title === "string" ? p.title.trim() : "",
                  );
                if (changedTitles.length > 0) {
                  parts.push(`Updated page title: ${changedTitles[0]}`);
                }

                const sourceLinks = dedupeSafeLinks(
                  [
                    ...afterPages
                      .filter((p) => Boolean(p.reachable))
                      .map((p) => ({
                        label:
                          typeof p.title === "string" && p.title.trim()
                            ? p.title.trim()
                            : "Offer page",
                        url:
                          (typeof p.finalUrl === "string" && p.finalUrl) ||
                          (typeof p.requestedUrl === "string"
                            ? p.requestedUrl
                            : null),
                      })),
                    ...(Array.isArray(afterOffers.links)
                      ? afterOffers.links
                      : []
                    ).map((l) => ({
                      label: typeof l?.label === "string" ? l.label : "Source",
                      url: typeof l?.url === "string" ? l.url : null,
                    })),
                  ],
                  secretsToScrub,
                );

                collected.push({
                  timestampMs: ts.ms,
                  event: {
                    id: `diff:offers:${afterRun.id}:${beforeRun.id}:${brand.id}`,
                    projectId,
                    brandId: brand.id,
                    brandName: brand.name,
                    brandDomain: brand.domain,
                    category: "offers",
                    eventType: "offers_page_diff",
                    timestamp: ts.iso,
                    title: `${brand.name} offer pages changed`,
                    summary:
                      parts.length > 0
                        ? parts.join(" · ")
                        : "Tracked offer/pricing pages updated between runs.",
                    sourceUrl: sourceLinks[0]?.url || null,
                    sourceLinks,
                    badges: [
                      `${afterReachable} reachable`,
                      ...(afterPricePages > 0
                        ? [`${afterPricePages} priced`]
                        : []),
                    ],
                    metadata: {
                      beforeRunId: beforeRun.id,
                      afterRunId: afterRun.id,
                      beforeReachableCount: beforeReachable,
                      afterReachableCount: afterReachable,
                      beforePriceTokenPages: beforePricePages,
                      afterPriceTokenPages: afterPricePages,
                    },
                  },
                });
              }
            }
          }
        }
      }
    }

    const campaignRows = await db
      .select()
      .from(campaigns)
      .where(
        and(
          eq(campaigns.projectId, projectId),
          inArray(campaigns.brandId, targetBrandIds),
        ),
      );

    for (const row of campaignRows) {
      const brand = brandById.get(row.brandId);
      if (!brand) continue;

      const ads = sanitizeAdsArray(readJsonb<unknown[]>(row.adsJson, []));
      const createdAtIso = formatIso(row.createdAt);
      const updatedAtIso = formatIso(row.updatedAt);
      const campaignRecord: CampaignRecord = {
        id: row.id,
        projectId: row.projectId,
        brandId: row.brandId,
        name: row.name,
        status:
          row.status === "draft" ||
          row.status === "paused" ||
          row.status === "ended"
            ? row.status
            : "active",
        objective: row.objective,
        targetAudience: row.targetAudience,
        keyMessage: row.keyMessage,
        ctaText: row.ctaText,
        landingUrl: sanitizeHttpUrl(row.landingUrl),
        startDate: row.startDate ?? null,
        endDate: row.endDate ?? null,
        estimatedReach: row.estimatedReach ?? null,
        sourceType: normalizeCampaignSourceType(row.sourceType, "manual"),
        channel: normalizeCampaignChannel(row.channel, "meta"),
        country: normalizeCountryCode(row.country, "FR"),
        format: normalizeCampaignFormat(row.format, "image"),
        theme: normalizeCampaignTheme(row.theme, "other"),
        targetSegment: normalizeCampaignTargetSegment(
          row.targetSegment,
          "general_brand",
        ),
        provenance: normalizeCampaignProvenance(row.provenance, "observed"),
        confidenceScore: normalizeConfidenceScore(row.confidenceScore),
        sourceCitations: [],
        ads,
        lockedFields: [],
        linkedOffers: [],
        revision: row.revision,
        createdAt: createdAtIso,
        updatedAt: updatedAtIso,
      };

      const analyzed = analyzeCampaign(campaignRecord);
      const reachMilestone = getEuReachMilestoneLabel(analyzed.euTotalReach);
      const ts = normalizeEventTimestamp(row.updatedAt, row.createdAt);

      const summaryParts: string[] = [
        `Status: ${campaignRecord.status}`,
        `${analyzed.rawAdCount} ${analyzed.rawAdCount === 1 ? "ad" : "ads"} (${analyzed.uniqueCreativeCount} unique ${analyzed.uniqueCreativeCount === 1 ? "creative" : "creatives"})`,
      ];
      if (analyzed.euTotalReach !== null && analyzed.euTotalReach > 0) {
        summaryParts.push(
          `EU DSA reach: ${formatCompactNumber(analyzed.euTotalReach)}`,
        );
      } else if (row.estimatedReach) {
        summaryParts.push(`Est. reach: ${row.estimatedReach}`);
      }
      if (analyzed.platforms.length > 0) {
        summaryParts.push(`Channels: ${analyzed.platforms.join(", ")}`);
      }
      if (row.keyMessage) {
        summaryParts.push(scrubAndSlice(row.keyMessage, 140, secretsToScrub));
      }

      const sourceLinks = dedupeSafeLinks(
        [
          { label: "Campaign landing page", url: row.landingUrl },
          ...ads.map((ad, idx) => ({
            label: ad.headline
              ? `Ad: ${scrubAndSlice(ad.headline, 60, secretsToScrub)}`
              : `Ad Library snapshot #${idx + 1}`,
            url: ad.snapshotUrl,
          })),
          ...ads.map((ad) => ({
            label: "Ad landing page",
            url: ad.landingUrl,
          })),
        ],
        secretsToScrub,
      );

      const thumbnailUrls = analyzed.previewMedia
        .map((m) => sanitizeHttpUrl(m.url))
        .filter((u): u is string => Boolean(u));

      const badges: string[] = [campaignRecord.status];
      if (analyzed.rawAdCount > 0) badges.push(`${analyzed.rawAdCount} ads`);
      if (reachMilestone) badges.push(reachMilestone);
      else if (analyzed.euTotalReach && analyzed.euTotalReach > 0) {
        badges.push(`${formatCompactNumber(analyzed.euTotalReach)} EU reach`);
      }

      collected.push({
        timestampMs: ts.ms,
        event: {
          id: `campaign:${row.id}`,
          projectId,
          brandId: brand.id,
          brandName: brand.name,
          brandDomain: brand.domain,
          category: "campaigns",
          eventType: reachMilestone
            ? "campaign_reach_milestone"
            : "campaign_activity",
          timestamp: ts.iso,
          title: reachMilestone
            ? `${row.name} reached ${formatCompactNumber(analyzed.euTotalReach)} EU DSA reach`
            : `${row.name}`,
          summary: summaryParts.join(" · "),
          sourceUrl: sourceLinks[0]?.url || null,
          sourceLinks,
          status: campaignRecord.status,
          badges,
          metadata: {
            campaignId: row.id,
            campaignName: row.name,
            status: campaignRecord.status,
            sourceType: campaignRecord.sourceType,
            adCount: analyzed.rawAdCount,
            uniqueCreativeCount: analyzed.uniqueCreativeCount,
            euTotalReach: analyzed.euTotalReach,
            reachMilestone,
            estimatedReach: row.estimatedReach,
            platforms: analyzed.platforms,
            thumbnailUrls,
            createdAt: createdAtIso,
            updatedAt: updatedAtIso,
          },
        },
      });
    }

    const offerRows = await db
      .select()
      .from(offers)
      .where(
        and(
          eq(offers.projectId, projectId),
          inArray(offers.brandId, targetBrandIds),
        ),
      );

    for (const row of offerRows) {
      const brand = brandById.get(row.brandId);
      if (!brand) continue;

      const createdAtIso = formatIso(row.createdAt);
      const updatedAtIso = formatIso(row.updatedAt);
      const ts = normalizeEventTimestamp(row.updatedAt, row.createdAt);
      const isUpdated = updatedAtIso !== createdAtIso;
      const summaryParts: string[] = [];
      if (row.priceSummary) summaryParts.push(`Price: ${row.priceSummary}`);
      if (row.welcomeBonus) {
        summaryParts.push(`Welcome bonus: ${row.welcomeBonus}`);
      }
      if (row.category) summaryParts.push(`Category: ${row.category}`);
      summaryParts.push(`Status: ${row.status}`);
      if (row.conditions) {
        summaryParts.push(scrubAndSlice(row.conditions, 140, secretsToScrub));
      }

      const sourceLinks = dedupeSafeLinks(
        [{ label: row.title || "Offer page", url: row.sourceUrl }],
        secretsToScrub,
      );

      const badges: string[] = [row.status];
      if (row.category) badges.push(row.category);
      if (row.welcomeBonus) badges.push("welcome bonus");

      collected.push({
        timestampMs: ts.ms,
        event: {
          id: `offer:${row.id}`,
          projectId,
          brandId: brand.id,
          brandName: brand.name,
          brandDomain: brand.domain,
          category: "offers",
          eventType: "offer_update",
          timestamp: ts.iso,
          title: `${isUpdated ? "Offer updated" : "Offer added"}: ${row.title}`,
          summary: summaryParts.join(" · "),
          sourceUrl: sourceLinks[0]?.url || null,
          sourceLinks,
          status: row.status,
          badges,
          metadata: {
            offerId: row.id,
            title: row.title,
            offerCategory: row.category,
            priceSummary: row.priceSummary,
            welcomeBonus: row.welcomeBonus,
            conditions: row.conditions,
            targetInsight: row.targetInsight,
            status: row.status,
            isUpdated,
            createdAt: createdAtIso,
            updatedAt: updatedAtIso,
          },
        },
      });
    }

    const extCommsRows = await db
      .select()
      .from(externalCommsItems)
      .where(
        and(
          eq(externalCommsItems.projectId, projectId),
          inArray(externalCommsItems.brandId, targetBrandIds),
        ),
      );

    for (const row of extCommsRows) {
      const brand = brandById.get(row.brandId);
      if (!brand) continue;

      const sentiment: ExternalCommsSentiment = (
        EXTERNAL_COMMS_SENTIMENTS as readonly string[]
      ).includes(row.sentiment)
        ? (row.sentiment as ExternalCommsSentiment)
        : "neutral";
      const status: LibraryItemStatus = (
        LIBRARY_ITEM_STATUSES as readonly string[]
      ).includes(row.status)
        ? (row.status as LibraryItemStatus)
        : "draft";

      const ts = normalizeEventTimestamp(
        row.publishedAt,
        row.updatedAt,
        row.createdAt,
      );
      const citationLinks = parseCitationsLinks(
        row.citationsJson,
        secretsToScrub,
      );
      const sourceLinks = dedupeSafeLinks(
        [{ label: "Source", url: row.sourceUrl }, ...citationLinks],
        secretsToScrub,
      );

      const summaryParts: string[] = [
        `Category: ${row.category}`,
        `Sentiment: ${sentiment}`,
        `Status: ${status}`,
      ];
      if (row.summary) {
        summaryParts.push(scrubAndSlice(row.summary, 220, secretsToScrub));
      }

      collected.push({
        timestampMs: ts.ms,
        event: {
          id: `external_comms:${row.id}`,
          projectId,
          brandId: brand.id,
          brandName: brand.name,
          brandDomain: brand.domain,
          category: "external_comms",
          eventType: "external_comms",
          timestamp: ts.iso,
          title: row.title,
          summary: summaryParts.join(" · "),
          sourceUrl: sourceLinks[0]?.url || null,
          sourceLinks,
          sentiment,
          status,
          badges: [
            row.category,
            sentiment,
            status,
            ...(row.humanLocked ? ["locked"] : []),
          ],
          metadata: {
            itemId: row.id,
            libraryCategory: row.category,
            sentiment,
            status,
            humanLocked: Boolean(row.humanLocked),
            createdBy: row.createdBy,
            publishedAt: row.publishedAt,
            createdAt: formatIso(row.createdAt),
            updatedAt: formatIso(row.updatedAt),
          },
        },
      });
    }

    const secRows = await db
      .select()
      .from(securityIncidentsItems)
      .where(
        and(
          eq(securityIncidentsItems.projectId, projectId),
          inArray(securityIncidentsItems.brandId, targetBrandIds),
        ),
      );

    for (const row of secRows) {
      const brand = brandById.get(row.brandId);
      if (!brand) continue;

      const severity: SecurityIncidentSeverity = (
        SECURITY_INCIDENT_SEVERITIES as readonly string[]
      ).includes(row.severity)
        ? (row.severity as SecurityIncidentSeverity)
        : "medium";
      const status: LibraryItemStatus = (
        LIBRARY_ITEM_STATUSES as readonly string[]
      ).includes(row.status)
        ? (row.status as LibraryItemStatus)
        : "draft";

      const ts = normalizeEventTimestamp(
        row.occurredAt,
        row.updatedAt,
        row.createdAt,
      );
      const citationLinks = parseCitationsLinks(
        row.citationsJson,
        secretsToScrub,
      );
      const sourceLinks = dedupeSafeLinks(
        [{ label: "Source", url: row.sourceUrl }, ...citationLinks],
        secretsToScrub,
      );

      const summaryParts: string[] = [
        `Category: ${row.category}`,
        `Severity: ${severity}`,
        `Status: ${status}`,
      ];
      if (row.summary) {
        summaryParts.push(scrubAndSlice(row.summary, 220, secretsToScrub));
      }

      collected.push({
        timestampMs: ts.ms,
        event: {
          id: `security_incident:${row.id}`,
          projectId,
          brandId: brand.id,
          brandName: brand.name,
          brandDomain: brand.domain,
          category: "security_incidents",
          eventType: "security_incident",
          timestamp: ts.iso,
          title: row.title,
          summary: summaryParts.join(" · "),
          sourceUrl: sourceLinks[0]?.url || null,
          sourceLinks,
          severity,
          status,
          badges: [
            row.category,
            severity,
            status,
            ...(row.humanLocked ? ["locked"] : []),
          ],
          metadata: {
            itemId: row.id,
            libraryCategory: row.category,
            severity,
            status,
            humanLocked: Boolean(row.humanLocked),
            createdBy: row.createdBy,
            occurredAt: row.occurredAt,
            createdAt: formatIso(row.createdAt),
            updatedAt: formatIso(row.updatedAt),
          },
        },
      });
    }
  }

  const afterWindow = collected.filter((item) => {
    if (sinceParsed && item.timestampMs < sinceParsed.ms) return false;
    if (untilParsed && item.timestampMs > untilParsed.ms) return false;
    return true;
  });

  const categoryCounts: Record<FeedEventCategory, number> = {
    messaging: 0,
    campaigns: 0,
    offers: 0,
    app: 0,
    external_comms: 0,
    security_incidents: 0,
  };
  for (const item of afterWindow) {
    categoryCounts[item.event.category]++;
  }

  const filtered =
    category === "all"
      ? afterWindow
      : afterWindow.filter((item) => item.event.category === category);

  filtered.sort((a, b) => {
    if (b.timestampMs !== a.timestampMs) {
      return b.timestampMs - a.timestampMs;
    }
    const isoCmp = b.event.timestamp.localeCompare(a.event.timestamp);
    if (isoCmp !== 0) return isoCmp;
    return a.event.id.localeCompare(b.event.id);
  });

  const sliced = filtered.slice(0, limit).map((item) => item.event);

  const response: ProjectFeedResponse = {
    schemaVersion: "1.0.0",
    projectId: project.id,
    projectName: project.name,
    generatedAt: formatIso(new Date()),
    filters: {
      brandId: requestedBrandId,
      category,
      since: sinceParsed?.iso || null,
      limit,
    },
    totalMatching: filtered.length,
    returnedCount: sliced.length,
    truncated: filtered.length > sliced.length,
    categoryCounts,
    events: sliced,
  };

  const afterExplicitSecrets =
    secretsToScrub.length > 0 ? redactDeep(response, secretsToScrub) : response;
  return sanitizeAgentOutput(afterExplicitSecrets);
}

export { FEED_EVENT_CATEGORIES, FEED_FILTER_CATEGORIES };
