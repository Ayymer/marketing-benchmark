import { redactDeep, redactSecretValue } from "../services/agent-sanitizer.js";
import type {
  ObservationLink,
  PaidAdSampleItem,
  PaidAdsValue,
} from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  ANYAPI_LINKEDIN_ADS_ENDPOINT,
  getTregEndpointMeta,
  HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
  SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
  SCRAPECREATORS_TIKTOK_ADS_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
  TREG_ALLOWED_ORIGIN,
} from "./endpoints.js";
import {
  type DeduplicatedTregOperation,
  InvalidTregPayloadError,
  MAX_COMPLETE_AD_IDS,
  MAX_SAMPLE_ADS,
  type NormalizedTregTarget,
  type RunCostStatus,
} from "./types.js";

export interface ParsedBillingHeader {
  valid: boolean;
  micro: number | null;
  raw: string | null;
}

/**
 * Strictly parses the `X-Treg-Cost-Micro` billing confirmation header
 * (case-insensitive header lookup). Returns `{ valid: true, micro }` ONLY
 * for a non-negative integer string matching `/^\d+$/` within safe integer
 * bounds. Missing, empty, negative, NaN, or non-numeric headers return
 * `{ valid: false, micro: null }` so HTTP 200 without a valid billing header
 * is ALWAYS preserved as `uncertain` (`v041-hardening.test.ts:989`).
 */
export function parseTregCostMicroHeader(
  headers: Record<string, string>,
): ParsedBillingHeader {
  let raw: string | null = null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "x-treg-cost-micro") {
      raw = v;
      break;
    }
  }
  if (typeof raw !== "string") {
    return { valid: false, micro: null, raw: null };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, micro: null, raw };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return { valid: false, micro: null, raw };
  }
  return { valid: true, micro: parsed, raw: trimmed };
}

export function extractTregCallIdHeader(
  headers: Record<string, string>,
  secretToRedact?: string | null,
): string | null {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "x-treg-call-id" && typeof v === "string" && v) {
      return redactSecretValue(v, secretToRedact);
    }
  }
  return null;
}

export function buildTregCallUrl(
  endpoint: string,
  op: Pick<
    DeduplicatedTregOperation,
    "metaPageId" | "targetIdentifier" | "country"
  >,
): string {
  let callParams: URLSearchParams;
  switch (endpoint) {
    case SCRAPECREATORS_TREG_ENDPOINT:
      callParams = new URLSearchParams({
        pageId: op.metaPageId,
        country: op.country,
        status: "ACTIVE",
        sort_by: "total_impressions",
      });
      break;
    case SCRAPECREATORS_GOOGLE_ADS_ENDPOINT:
      callParams = new URLSearchParams({
        domain: op.targetIdentifier,
        country: op.country,
      });
      break;
    case SCRAPECREATORS_TIKTOK_ADS_ENDPOINT:
      callParams = new URLSearchParams({
        query: op.targetIdentifier,
        country: op.country,
      });
      break;
    case ANYAPI_LINKEDIN_ADS_ENDPOINT:
    case HARVESTAPI_LINKEDIN_ADS_ENDPOINT:
      callParams = new URLSearchParams({
        query: op.targetIdentifier,
        country: op.country,
      });
      break;
    default:
      callParams = new URLSearchParams({
        page_id: op.metaPageId,
        country: op.country,
      });
      break;
  }
  return `${TREG_ALLOWED_ORIGIN}/call/${endpoint}?${callParams.toString()}`;
}

export function buildChannelDeepLink(
  op: Pick<
    DeduplicatedTregOperation,
    "metaPageId" | "targetIdentifier" | "country" | "channel"
  >,
): ObservationLink {
  switch (op.channel) {
    case "google_youtube":
      return {
        label: `Google Ads Transparency (${op.targetIdentifier})`,
        url: `https://adstransparency.google.com/?region=${encodeURIComponent(op.country)}&domain=${encodeURIComponent(op.targetIdentifier)}`,
      };
    case "tiktok":
      return {
        label: `TikTok Ad Library (${op.targetIdentifier})`,
        url: `https://library.tiktok.com/ads?region=${encodeURIComponent(op.country)}&adv_name=${encodeURIComponent(op.targetIdentifier)}`,
      };
    case "linkedin":
      return {
        label: `LinkedIn Ad Library (${op.targetIdentifier})`,
        url: `https://www.linkedin.com/ad-library/search?accountOwner=${encodeURIComponent(op.targetIdentifier)}&countries=${encodeURIComponent(op.country)}`,
      };
    default:
      return {
        label: `Meta Ad Library (Page ${op.metaPageId})`,
        url: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${encodeURIComponent(op.country)}&view_all_page_id=${encodeURIComponent(op.metaPageId)}`,
      };
  }
}

function isPlainObj(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function isTemplatePlaceholder(val: string): boolean {
  return /^\{\{[^}]+\}\}$/.test(val.trim());
}

function pickCleanText(candidates: unknown[]): string {
  let fallback = "";
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!isTemplatePlaceholder(trimmed)) return trimmed;
    if (!fallback) fallback = trimmed;
  }
  return fallback;
}

function extractSanitizedAdImageUrls(
  ad: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  creativesArr: unknown[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushCandidate = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const safe = sanitizeHttpUrl(raw);
    if (!safe || seen.has(safe)) return;
    seen.add(safe);
    out.push(safe);
  };

  const inspectImageContainer = (obj: Record<string, unknown>) => {
    pushCandidate(obj.image_url);
    pushCandidate(obj.imageUrl);
    pushCandidate(obj.resized_image_url);
    pushCandidate(obj.original_image_url);
    pushCandidate(obj.thumbnail_url);
    pushCandidate(obj.thumbnailUrl);
    pushCandidate(obj.preview_image_url);
    pushCandidate(obj.preview_url);
    pushCandidate(obj.previewUrl);
    pushCandidate(obj.cover_image);
    pushCandidate(obj.coverImage);
    pushCandidate(obj.poster_url);
    pushCandidate(obj.posterUrl);
    pushCandidate(obj.media_url);
    pushCandidate(obj.mediaUrl);
    pushCandidate(obj.video_preview_image_url);

    if (Array.isArray(obj.image_urls)) {
      for (const u of obj.image_urls) pushCandidate(u);
    }
    if (Array.isArray(obj.imageUrls)) {
      for (const u of obj.imageUrls) pushCandidate(u);
    }
    if (Array.isArray(obj.images)) {
      for (const img of obj.images) {
        if (typeof img === "string") {
          pushCandidate(img);
        } else if (isPlainObj(img)) {
          pushCandidate(img.resized_image_url);
          pushCandidate(img.original_image_url);
          pushCandidate(img.image_url);
          pushCandidate(img.thumbnail_url);
          pushCandidate(img.url);
        }
      }
    }
    if (Array.isArray(obj.cards)) {
      for (const card of obj.cards) {
        if (isPlainObj(card)) {
          pushCandidate(card.resized_image_url);
          pushCandidate(card.original_image_url);
          pushCandidate(card.image_url);
          pushCandidate(card.video_preview_image_url);
        }
      }
    }
    if (Array.isArray(obj.media)) {
      for (const media of obj.media) {
        if (isPlainObj(media)) {
          pushCandidate(media.image_url);
          pushCandidate(media.thumbnail_url);
          pushCandidate(media.preview_image_url);
          const mType = String(
            media.type || media.media_type || "",
          ).toLowerCase();
          if (mType === "image" || mType === "photo") {
            pushCandidate(media.url);
          }
        }
      }
    }
  };

  for (const c of creativesArr) {
    if (isPlainObj(c)) inspectImageContainer(c);
  }
  inspectImageContainer(snapshot);
  inspectImageContainer(ad);
  return out.slice(0, 6);
}

function detectAdHasVideo(
  ad: Record<string, unknown>,
  snapshot: Record<string, unknown>,
  creativesArr: unknown[],
): boolean {
  const checkObj = (obj: Record<string, unknown>): boolean => {
    const mediaType = String(
      obj.media_type || obj.display_format || obj.type || "",
    ).toLowerCase();
    if (mediaType === "video") return true;
    if (typeof obj.video_url === "string" && obj.video_url.trim().length > 0) {
      return true;
    }
    if (
      typeof obj.video_hd_url === "string" &&
      obj.video_hd_url.trim().length > 0
    ) {
      return true;
    }
    if (
      typeof obj.video_sd_url === "string" &&
      obj.video_sd_url.trim().length > 0
    ) {
      return true;
    }
    if (Array.isArray(obj.videos) && obj.videos.length > 0) return true;
    if (Array.isArray(obj.video_urls) && obj.video_urls.length > 0) return true;
    return false;
  };

  if (checkObj(ad) || checkObj(snapshot)) return true;
  for (const c of creativesArr) {
    if (isPlainObj(c) && checkObj(c)) return true;
  }
  return false;
}

export function extractMediaFromAdSnapshot(
  snapshot: Record<string, unknown> | null,
): {
  displayFormat: string | null;
  imageUrls: string[];
  videoPreviewUrl: string | null;
  videoHdUrl: string | null;
  videoSdUrl: string | null;
  videoUrl: string | null;
  videoHeight: number | null;
  landingUrl: string | null;
} {
  if (!snapshot) {
    return {
      displayFormat: null,
      imageUrls: [],
      videoPreviewUrl: null,
      videoHdUrl: null,
      videoSdUrl: null,
      videoUrl: null,
      videoHeight: null,
      landingUrl: null,
    };
  }

  const displayFormat =
    typeof snapshot.display_format === "string" &&
    snapshot.display_format.trim()
      ? snapshot.display_format.trim().slice(0, 40)
      : null;

  const cards = Array.isArray(snapshot.cards)
    ? snapshot.cards.filter(isPlainObj)
    : [];
  const images = Array.isArray(snapshot.images) ? snapshot.images : [];
  const videos = Array.isArray(snapshot.videos)
    ? snapshot.videos.filter(isPlainObj)
    : [];

  const imageSet = new Set<string>();
  const addImage = (raw: unknown) => {
    if (typeof raw !== "string" || imageSet.size >= 8) return;
    const safe = sanitizeHttpUrl(raw);
    if (safe) imageSet.add(safe);
  };

  for (const card of cards) {
    addImage(card.resized_image_url);
    if (imageSet.size < 8 && !card.resized_image_url) {
      addImage(card.original_image_url);
    }
  }
  for (const img of images) {
    if (typeof img === "string") {
      addImage(img);
    } else if (isPlainObj(img)) {
      addImage(img.resized_image_url || img.original_image_url || img.url);
    }
  }

  let videoPreviewUrl: string | null = null;
  let videoHdUrl: string | null = null;
  let videoSdUrl: string | null = null;
  let videoUrl: string | null = null;
  let videoHeight: number | null = null;

  const pickUrl = (current: string | null, raw: unknown): string | null => {
    if (current || typeof raw !== "string") return current;
    return sanitizeHttpUrl(raw);
  };
  const pickHeight = (raw: unknown) => {
    if (videoHeight !== null) return;
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      videoHeight = Math.round(raw);
    }
  };

  for (const card of cards) {
    videoPreviewUrl = pickUrl(videoPreviewUrl, card.video_preview_image_url);
    videoHdUrl = pickUrl(videoHdUrl, card.video_hd_url || card.videoHdUrl);
    videoSdUrl = pickUrl(videoSdUrl, card.video_sd_url || card.videoSdUrl);
    videoUrl = pickUrl(videoUrl, card.video_url || card.videoUrl);
    pickHeight(card.video_height ?? card.height);
  }
  for (const vid of videos) {
    videoPreviewUrl = pickUrl(
      videoPreviewUrl,
      vid.video_preview_image_url || vid.thumbnail_url || vid.thumbnailUrl,
    );
    videoHdUrl = pickUrl(
      videoHdUrl,
      vid.video_hd_url || vid.videoHdUrl || vid.hd_url,
    );
    videoSdUrl = pickUrl(
      videoSdUrl,
      vid.video_sd_url || vid.videoSdUrl || vid.sd_url,
    );
    videoUrl = pickUrl(videoUrl, vid.video_url || vid.videoUrl || vid.url);
    pickHeight(vid.video_height ?? vid.height);
  }
  videoPreviewUrl = pickUrl(
    videoPreviewUrl,
    snapshot.video_preview_image_url ||
      snapshot.thumbnail_url ||
      snapshot.poster_url,
  );
  videoHdUrl = pickUrl(
    videoHdUrl,
    snapshot.video_hd_url || snapshot.videoHdUrl,
  );
  videoSdUrl = pickUrl(
    videoSdUrl,
    snapshot.video_sd_url || snapshot.videoSdUrl,
  );
  videoUrl = pickUrl(videoUrl, snapshot.video_url || snapshot.videoUrl);
  pickHeight(snapshot.video_height ?? snapshot.height);

  let landingUrl: string | null = null;
  const candidateLinks: unknown[] = [snapshot.link_url];
  for (const card of cards) {
    candidateLinks.push(card.link_url);
  }
  for (const link of candidateLinks) {
    if (typeof link !== "string") continue;
    const safe = sanitizeHttpUrl(link);
    if (safe) {
      landingUrl = safe;
      break;
    }
  }

  return {
    displayFormat,
    imageUrls: [...imageSet],
    videoPreviewUrl,
    videoHdUrl,
    videoSdUrl,
    videoUrl,
    videoHeight,
    landingUrl,
  };
}

/**
 * Strictly parses and validates Treg advertiser payloads across Virlo,
 * ScrapeCreators, AnyAPI, and HarvestAPI formats, deep-redacting secrets
 * before any extraction or truncation.
 */
export function parseTregAdvertiserPayload(
  rawBody: string,
  target: Pick<NormalizedTregTarget, "country" | "metaPageId">,
  callId: string | null,
  costStatus: RunCostStatus,
  options: {
    secretToRedact?: string | null;
    costSource?: "provider_header" | "estimated_from_quote" | "cache" | "none";
    endpoint?: string;
    sortedByImpressions?: boolean;
  } = {},
): PaidAdsValue {
  const cleanBody = redactSecretValue(rawBody, options.secretToRedact);

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(cleanBody);
  } catch {
    throw new InvalidTregPayloadError(
      "Treg returned invalid JSON payload; refusing to cache or treat as zero ads.",
    );
  }

  parsedRaw = redactDeep(parsedRaw, options.secretToRedact);

  if (!isPlainObj(parsedRaw)) {
    throw new InvalidTregPayloadError(
      "Treg returned non-object JSON payload; expected structured advertiser object.",
    );
  }

  const parsed = parsedRaw;
  const bodyContainer = isPlainObj(parsed.body) ? parsed.body : undefined;
  const outputObj = isPlainObj(parsed.output) ? parsed.output : undefined;
  const dataObj = isPlainObj(parsed.data) ? parsed.data : undefined;
  const endpointMeta = getTregEndpointMeta(
    options.endpoint || ALLOWLISTED_TREG_ENDPOINT,
  );
  const channel = endpointMeta.channel;

  let rawAds: unknown[] | null = null;
  let fromResultsContainer = false;
  if (Array.isArray(parsed.ads)) rawAds = parsed.ads;
  else if (Array.isArray(parsed.data)) rawAds = parsed.data;
  else if (Array.isArray(parsed.results)) {
    rawAds = parsed.results;
    fromResultsContainer = true;
  } else if (Array.isArray(parsed.creatives)) {
    rawAds = parsed.creatives;
  } else if (Array.isArray(parsed.search_results)) {
    rawAds = parsed.search_results;
    fromResultsContainer = true;
  } else if (Array.isArray(parsed.elements)) {
    rawAds = parsed.elements;
  } else if (bodyContainer && Array.isArray(bodyContainer.results)) {
    rawAds = bodyContainer.results;
    fromResultsContainer = true;
  } else if (bodyContainer && Array.isArray(bodyContainer.ads)) {
    rawAds = bodyContainer.ads;
  } else if (bodyContainer && Array.isArray(bodyContainer.data)) {
    rawAds = bodyContainer.data;
  } else if (bodyContainer && Array.isArray(bodyContainer.creatives)) {
    rawAds = bodyContainer.creatives;
  } else if (bodyContainer && Array.isArray(bodyContainer.elements)) {
    rawAds = bodyContainer.elements;
  } else if (dataObj && Array.isArray(dataObj.ads)) {
    rawAds = dataObj.ads;
  } else if (dataObj && Array.isArray(dataObj.results)) {
    rawAds = dataObj.results;
    fromResultsContainer = true;
  } else if (dataObj && Array.isArray(dataObj.elements)) {
    rawAds = dataObj.elements;
  } else if (outputObj && Array.isArray(outputObj.ads)) {
    rawAds = outputObj.ads;
  } else if (outputObj && Array.isArray(outputObj.results)) {
    rawAds = outputObj.results;
    fromResultsContainer = true;
  }

  if (rawAds === null) {
    throw new InvalidTregPayloadError(
      "Treg JSON payload missing expected ads array (`ads`, `data`, `results`, `creatives`, `elements`, or `output.ads`).",
    );
  }

  for (const item of rawAds) {
    if (!isPlainObj(item)) {
      throw new InvalidTregPayloadError(
        "Treg JSON payload contains malformed non-object ad entry.",
      );
    }
  }

  const paginationObj: Record<string, unknown> = isPlainObj(parsed.pagination)
    ? parsed.pagination
    : isPlainObj(parsed.paging)
      ? parsed.paging
      : isPlainObj(bodyContainer?.pagination)
        ? bodyContainer.pagination
        : {};
  const advertiserObj: Record<string, unknown> = isPlainObj(parsed.advertiser)
    ? parsed.advertiser
    : {};
  const advertiserPlatformData: Record<string, unknown> = isPlainObj(
    advertiserObj.platform_data,
  )
    ? advertiserObj.platform_data
    : {};

  const nextCursor =
    (typeof parsed.next_cursor === "string" && parsed.next_cursor) ||
    (typeof paginationObj.next_cursor === "string" &&
      paginationObj.next_cursor) ||
    (typeof parsed.cursor === "string" && parsed.cursor) ||
    (typeof bodyContainer?.cursor === "string" && bodyContainer.cursor) ||
    (typeof bodyContainer?.next_cursor === "string" &&
      bodyContainer.next_cursor) ||
    (typeof paginationObj.next === "string" ? "has_next" : null) ||
    null;

  const reportedTotal =
    typeof parsed.total_count === "number" &&
    Number.isFinite(parsed.total_count)
      ? parsed.total_count
      : typeof parsed.count === "number" && Number.isFinite(parsed.count)
        ? parsed.count
        : typeof parsed.active_ad_count === "number" &&
            Number.isFinite(parsed.active_ad_count)
          ? parsed.active_ad_count
          : typeof parsed.search_results_count === "number" &&
              Number.isFinite(parsed.search_results_count)
            ? parsed.search_results_count
            : typeof bodyContainer?.total_count === "number" &&
                Number.isFinite(bodyContainer.total_count)
              ? bodyContainer.total_count
              : typeof bodyContainer?.search_results_count === "number" &&
                  Number.isFinite(bodyContainer.search_results_count)
                ? bodyContainer.search_results_count
                : typeof advertiserPlatformData.ad_count === "number" &&
                    Number.isFinite(advertiserPlatformData.ad_count)
                  ? advertiserPlatformData.ad_count
                  : rawAds.length;

  const hasMore = Boolean(
    parsed.has_more ||
      bodyContainer?.has_more ||
      paginationObj.has_more ||
      parsed.truncated ||
      nextCursor ||
      reportedTotal > rawAds.length,
  );

  const extractedIds: string[] = [];
  let allAdIdsStable = true;
  for (const item of rawAds) {
    const ad = item as Record<string, unknown>;
    const rawId =
      ad.ad_archive_id ??
      ad.creative_id ??
      ad.creativeId ??
      ad.ad_id ??
      ad.adId ??
      ad.id ??
      ad.adArchiveID;
    const stableId =
      typeof rawId === "string" || typeof rawId === "number"
        ? String(rawId).trim()
        : "";
    if (!stableId) {
      allAdIdsStable = false;
    } else {
      extractedIds.push(stableId);
    }
  }

  const completeAdIds =
    !hasMore &&
    allAdIdsStable &&
    rawAds.length === reportedTotal &&
    extractedIds.length <= MAX_COMPLETE_AD_IDS
      ? [...new Set(extractedIds)]
      : null;

  const isScrapeCreatorsEndpoint =
    options.endpoint === SCRAPECREATORS_TREG_ENDPOINT;

  const sampleAds: PaidAdSampleItem[] = rawAds
    .slice(0, MAX_SAMPLE_ADS)
    .map((item, idx) => {
      const ad = item as Record<string, unknown>;
      const creativesArr = Array.isArray(ad.creatives) ? ad.creatives : [];
      const firstCreative = (creativesArr.find((c) => isPlainObj(c)) ??
        {}) as Record<string, unknown>;
      const explicitSnapshot = isPlainObj(ad.snapshot) ? ad.snapshot : null;
      const snapshot = (explicitSnapshot ??
        (isPlainObj(ad.creative) ? ad.creative : firstCreative)) as Record<
        string,
        unknown
      >;
      const cards =
        explicitSnapshot && Array.isArray(explicitSnapshot.cards)
          ? explicitSnapshot.cards.filter(isPlainObj)
          : [];
      const firstCard = cards[0] ?? null;

      const bodyObj = (
        isPlainObj(snapshot.body)
          ? snapshot.body
          : isPlainObj(ad.body)
            ? ad.body
            : {}
      ) as Record<string, unknown>;

      const adArchiveId =
        String(
          ad.ad_archive_id ||
            ad.creative_id ||
            ad.creativeId ||
            ad.ad_id ||
            ad.adId ||
            ad.id ||
            ad.adArchiveID ||
            "",
        ).trim() || null;

      const rawSnapshotUrl = String(
        ad.ad_snapshot_url ||
          ad.snapshot_url ||
          ad.ad_library_url ||
          ad.adLibraryUrl ||
          ad.adUrl ||
          ad.url ||
          "",
      );
      let snapshotUrl = sanitizeHttpUrl(rawSnapshotUrl);
      if (
        !snapshotUrl &&
        explicitSnapshot &&
        adArchiveId &&
        channel === "meta"
      ) {
        snapshotUrl = `https://www.facebook.com/ads/library/?id=${encodeURIComponent(adArchiveId)}`;
      }

      const headlineText = pickCleanText([
        ad.headline,
        ad.title,
        snapshot.title,
        snapshot.headline,
        firstCard?.title,
        firstCreative.title,
        ad.advertiser_name,
        ad.advertiserName,
      ]);

      const bodyText = pickCleanText([
        typeof ad.body === "string" ? ad.body : null,
        typeof ad.description === "string" ? ad.description : null,
        typeof ad.caption === "string" ? ad.caption : null,
        typeof ad.ad_text === "string" ? ad.ad_text : null,
        typeof ad.commentary === "string" ? ad.commentary : null,
        typeof ad.adCopy === "string" ? ad.adCopy : null,
        typeof ad.ad_copy === "string" ? ad.ad_copy : null,
        typeof ad.text === "string" ? ad.text : null,
        typeof bodyObj.text === "string" ? bodyObj.text : null,
        typeof firstCard?.body === "string" ? firstCard.body : null,
        typeof firstCreative.body === "string" ? firstCreative.body : null,
        typeof ad.creative_body === "string" ? ad.creative_body : null,
      ]);

      const ctaText = pickCleanText([
        ad.cta_text,
        ad.ctaText,
        ad.cta,
        ad.call_to_action,
        ad.callToAction,
        snapshot.cta_text,
        firstCard?.cta_text,
        firstCreative.cta_text,
      ]);

      const rawPlatforms = Array.isArray(ad.publisher_platforms)
        ? ad.publisher_platforms
        : Array.isArray(ad.publisher_platform)
          ? ad.publisher_platform
          : Array.isArray(ad.platforms)
            ? ad.platforms
            : [];
      let platforms = [
        ...new Set(
          rawPlatforms
            .map((p) =>
              String(p || "")
                .trim()
                .toLowerCase(),
            )
            .filter(Boolean),
        ),
      ];

      let startDate: string | null = null;
      const rawStartCandidates: unknown[] = [
        ad.started_at,
        ad.startedAt,
        ad.start_date_string,
        ad.start_date,
        ad.startDate,
        ad.first_shown,
        ad.firstShown,
        ad.first_shown_date,
        ad.firstImpressionAt,
        ad.create_time,
        ad.ad_delivery_start_time,
      ];
      for (const candidate of rawStartCandidates) {
        if (typeof candidate === "string" && candidate.trim()) {
          startDate = candidate.trim();
          break;
        }
        if (
          typeof candidate === "number" &&
          Number.isFinite(candidate) &&
          candidate > 0
        ) {
          const ms = candidate > 1e12 ? candidate : candidate * 1000;
          startDate = new Date(ms).toISOString();
          break;
        }
      }

      const media = extractMediaFromAdSnapshot(explicitSnapshot);
      const rawFormatCandidate =
        media.displayFormat ||
        (typeof ad.display_format === "string" && ad.display_format.trim()
          ? ad.display_format.trim()
          : typeof ad.format === "string" && ad.format.trim()
            ? ad.format.trim()
            : typeof ad.ad_type === "string" && ad.ad_type.trim()
              ? ad.ad_type.trim()
              : typeof ad.adType === "string" && ad.adType.trim()
                ? ad.adType.trim()
                : typeof ad.media_type === "string" && ad.media_type.trim()
                  ? ad.media_type.trim()
                  : null);
      const displayFormat = rawFormatCandidate
        ? rawFormatCandidate.slice(0, 40)
        : null;

      const collationId =
        (typeof ad.collation_id === "string" ||
          typeof ad.collation_id === "number") &&
        String(ad.collation_id).trim()
          ? String(ad.collation_id).trim().slice(0, 80)
          : null;
      const collationCount =
        typeof ad.collation_count === "number" &&
        Number.isFinite(ad.collation_count) &&
        ad.collation_count > 0
          ? Math.round(ad.collation_count)
          : null;

      const landingUrl =
        media.landingUrl ||
        sanitizeHttpUrl(
          typeof firstCreative.link_url === "string"
            ? firstCreative.link_url
            : typeof snapshot.link_url === "string"
              ? snapshot.link_url
              : typeof ad.landing_url === "string"
                ? ad.landing_url
                : typeof ad.landingUrl === "string"
                  ? ad.landingUrl
                  : typeof ad.landing_page_url === "string"
                    ? ad.landing_page_url
                    : typeof ad.destination_url === "string"
                      ? ad.destination_url
                      : typeof ad.destinationUrl === "string"
                        ? ad.destinationUrl
                        : typeof ad.click_url === "string"
                          ? ad.click_url
                          : typeof ad.clickUrl === "string"
                            ? ad.clickUrl
                            : typeof ad.link_url === "string"
                              ? ad.link_url
                              : null,
        );

      const isEuDsaEligible =
        typeof ad.is_aaa_eligible === "boolean" ? ad.is_aaa_eligible : null;

      const rawEuReach = ad.eu_total_reach ?? ad.eu_reach ?? ad.euReach ?? null;
      const euTotalReach =
        typeof rawEuReach === "number" &&
        Number.isFinite(rawEuReach) &&
        rawEuReach >= 0
          ? Math.round(rawEuReach)
          : null;

      const includeImpressionRank =
        options.sortedByImpressions === true ||
        (options.sortedByImpressions !== false &&
          (isScrapeCreatorsEndpoint ||
            (fromResultsContainer && explicitSnapshot !== null)));

      const videoPreviewUrl =
        media.videoPreviewUrl ||
        sanitizeHttpUrl(
          typeof ad.video_preview_image_url === "string"
            ? ad.video_preview_image_url
            : typeof ad.cover_image === "string"
              ? ad.cover_image
              : typeof ad.coverImage === "string"
                ? ad.coverImage
                : typeof ad.poster_url === "string"
                  ? ad.poster_url
                  : typeof ad.thumbnail_url === "string"
                    ? ad.thumbnail_url
                    : typeof ad.thumbnailUrl === "string"
                      ? ad.thumbnailUrl
                      : null,
        );

      const videoHdUrl =
        media.videoHdUrl ||
        sanitizeHttpUrl(
          typeof ad.video_hd_url === "string"
            ? ad.video_hd_url
            : typeof ad.videoHdUrl === "string"
              ? ad.videoHdUrl
              : null,
        );
      const videoSdUrl =
        media.videoSdUrl ||
        sanitizeHttpUrl(
          typeof ad.video_sd_url === "string"
            ? ad.video_sd_url
            : typeof ad.videoSdUrl === "string"
              ? ad.videoSdUrl
              : null,
        );
      const videoUrl =
        media.videoUrl ||
        sanitizeHttpUrl(
          typeof ad.video_url === "string"
            ? ad.video_url
            : typeof ad.videoUrl === "string"
              ? ad.videoUrl
              : typeof ad.youtube_url === "string"
                ? ad.youtube_url
                : typeof ad.youtubeUrl === "string"
                  ? ad.youtubeUrl
                  : null,
        );
      const videoHeight =
        media.videoHeight ??
        (typeof ad.video_height === "number" &&
        Number.isFinite(ad.video_height) &&
        ad.video_height > 0
          ? Math.round(ad.video_height)
          : typeof ad.height === "number" &&
              Number.isFinite(ad.height) &&
              ad.height > 0
            ? Math.round(ad.height)
            : null);

      const mergedImages = new Set<string>(media.imageUrls);
      for (const url of extractSanitizedAdImageUrls(
        ad,
        explicitSnapshot ? {} : snapshot,
        creativesArr,
      )) {
        if (mergedImages.size >= 8) break;
        if (videoPreviewUrl && url === videoPreviewUrl) continue;
        mergedImages.add(url);
      }
      const imageUrls = [...mergedImages];
      const hasVideo =
        detectAdHasVideo(ad, snapshot, creativesArr) ||
        Boolean(videoHdUrl || videoSdUrl || videoUrl) ||
        displayFormat?.toUpperCase() === "VIDEO";

      if (platforms.length === 0) {
        if (channel === "google_youtube") {
          platforms = hasVideo ? ["youtube"] : ["google"];
        } else if (channel === "tiktok") {
          platforms = ["tiktok"];
        } else if (channel === "linkedin") {
          platforms = ["linkedin"];
        }
      }

      const entry: PaidAdSampleItem = {
        adArchiveId,
        headline: headlineText.slice(0, 140) || null,
        body: bodyText.slice(0, 280) || null,
        ctaText: ctaText.slice(0, 60) || null,
        platforms,
        startDate,
        snapshotUrl,
        imageUrls,
      };

      if (displayFormat) entry.displayFormat = displayFormat;
      if (collationId) entry.collationId = collationId;
      if (collationCount !== null) entry.collationCount = collationCount;
      if (videoPreviewUrl) entry.videoPreviewUrl = videoPreviewUrl;
      if (videoHdUrl) entry.videoHdUrl = videoHdUrl;
      if (videoSdUrl) entry.videoSdUrl = videoSdUrl;
      if (videoUrl) entry.videoUrl = videoUrl;
      if (videoHeight !== null) entry.videoHeight = videoHeight;
      if (landingUrl) entry.landingUrl = landingUrl;
      if (hasVideo) entry.hasVideo = true;
      if (includeImpressionRank) entry.impressionRank = idx + 1;
      if (isEuDsaEligible !== null) entry.isEuDsaEligible = isEuDsaEligible;
      if (euTotalReach !== null) entry.euTotalReach = euTotalReach;
      if (channel !== "meta") {
        entry.channel = channel;
        if (target.country) entry.country = target.country;
      }

      return entry;
    });

  const value: PaidAdsValue = {
    mode: "advertiser_snapshot",
    channel,
    country: target.country,
    metaPageId: target.metaPageId,
    targetIdentifier: target.metaPageId,
    activeAdCount: reportedTotal,
    adsReturned: rawAds.length,
    truncated: hasMore,
    nextCursor,
    completeAdIds,
    allAdIdsStable,
    sampleAds,
    tregCallId: callId
      ? redactSecretValue(callId, options.secretToRedact)
      : null,
    costStatus,
    costSource: options.costSource,
  };

  return redactDeep(value, options.secretToRedact);
}

/**
 * Validates an already-decoded Postgres JSONB cached `PaidAdsValue` payload
 * (or legacy JSON string if present), deep-redacting secrets immediately.
 */
export function parseCachedPaidAdsPayload(
  payloadValue: unknown,
  secretToRedact?: string | null,
): PaidAdsValue {
  let parsed: unknown = payloadValue;
  if (typeof payloadValue === "string") {
    try {
      parsed = JSON.parse(payloadValue);
    } catch {
      throw new InvalidTregPayloadError(
        "Cached Treg payload contains malformed JSON; refusing to return an empty zero-ad snapshot.",
      );
    }
  }

  parsed = redactDeep(parsed, secretToRedact);

  if (!isPlainObj(parsed)) {
    throw new InvalidTregPayloadError(
      "Cached Treg payload is not a structured advertiser snapshot object.",
    );
  }

  if (parsed.mode !== "advertiser_snapshot") {
    throw new InvalidTregPayloadError(
      'Cached Treg payload is missing valid `mode: "advertiser_snapshot"`.',
    );
  }
  if (
    typeof parsed.adsReturned !== "number" ||
    !Number.isFinite(parsed.adsReturned) ||
    parsed.adsReturned < 0
  ) {
    throw new InvalidTregPayloadError(
      "Cached Treg payload has missing or invalid `adsReturned` count.",
    );
  }
  if (
    parsed.activeAdCount !== undefined &&
    parsed.activeAdCount !== null &&
    (typeof parsed.activeAdCount !== "number" ||
      !Number.isFinite(parsed.activeAdCount))
  ) {
    throw new InvalidTregPayloadError(
      "Cached Treg payload has invalid `activeAdCount` field.",
    );
  }
  if (parsed.sampleAds !== undefined && !Array.isArray(parsed.sampleAds)) {
    throw new InvalidTregPayloadError(
      "Cached Treg payload has non-array `sampleAds` field.",
    );
  }

  return parsed as unknown as PaidAdsValue;
}
