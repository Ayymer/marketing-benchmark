import crypto from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { canonicalJsonStringify, readJsonb } from "../db/jsonb.js";
import {
  brandingDrafts,
  brandProfiles,
  brandSearchSnippets,
  observations,
} from "../db/schema/index.js";
import { RevisionConflictError } from "../ports/index.js";
import {
  analyzeFreePromoTheme,
  type DeduplicatedAdCreative,
  deduplicateSampleAds,
  type FreePromoThemeReport,
  filterMeaningfulHeadings,
  type ReasonToBelieveItem,
  SEARCH_ENGINES,
  type SearchEngineType,
  type VisualShowcaseItem,
} from "../shared/branding-signals.js";
import type {
  BrandOverrides,
  HomepageMessagingValue,
  PaidAdsValue,
} from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import { sanitizeAgentOutput } from "./agent-sanitizer.js";
import {
  BRAND_PROFILE_FIELDS,
  type BrandDraftSource,
  type BrandProfileField,
  type BrandProfileRecord,
  emptyBrandProfile,
  getBrandProfile,
  hydrateBrandProfileRow,
  sanitizeReasonsToBelieve,
  sanitizeShowcaseItems,
} from "./branding-service.js";
import { listBrandManualCaptures } from "./captures-service.js";
import { listBrandOffers } from "./offers-service.js";
import {
  assertWorkspaceId,
  formatIso,
  formatNullableIso,
  getScopedBrand,
  lockScopedBrandForUpdate,
} from "./workspace-scope.js";

export { SEARCH_ENGINES, type SearchEngineType };

export interface SearchSnippetRecord {
  id: string;
  projectId: string;
  brandId: string;
  engine: SearchEngineType;
  query: string;
  locale: string;
  capturedDate: string;
  publisher: string;
  url: string;
  snippet: string;
  createdAt: string;
  updatedAt: string;
}

export interface SearchSnippetInput {
  engine: SearchEngineType;
  query: string;
  locale?: string;
  capturedDate?: string;
  publisher?: string;
  url: string;
  snippet: string;
}

export class BrandingValidationError extends Error {
  public readonly code:
    | "INVALID_URL"
    | "INVALID_INPUT"
    | "LOCKED_FIELD_CONFLICT"
    | "STALE_DRAFT"
    | "MISSING_CITATION"
    | "INVALID_EVIDENCE_REF"
    | "EMPTY_DRAFT"
    | "DRAFT_NOT_FOUND"
    | "DRAFT_ALREADY_REVIEWED";
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: BrandingValidationError["code"],
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "BrandingValidationError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function normalizeEngine(raw: string | undefined): SearchEngineType {
  const match = SEARCH_ENGINES.find(
    (e) =>
      e.toLowerCase() ===
      String(raw || "")
        .trim()
        .toLowerCase(),
  );
  if (!match) {
    throw new BrandingValidationError(
      "INVALID_INPUT",
      `Search engine must be one of: ${SEARCH_ENGINES.join(", ")}.`,
      400,
    );
  }
  return match;
}

function normalizeRequiredHttpUrl(rawUrl: string, fieldLabel = "URL"): string {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) {
    throw new BrandingValidationError(
      "INVALID_URL",
      `${fieldLabel} must be a valid http:// or https:// web address without embedded credentials.`,
      400,
    );
  }
  return safe;
}

function hydrateSearchSnippet(
  row: typeof brandSearchSnippets.$inferSelect,
): SearchSnippetRecord {
  const engine = SEARCH_ENGINES.includes(row.engine as SearchEngineType)
    ? (row.engine as SearchEngineType)
    : "Other";
  const safeUrl = sanitizeHttpUrl(row.url) || "";
  return {
    id: row.id,
    projectId: row.projectId,
    brandId: row.brandId,
    engine,
    query: row.query,
    locale: row.locale,
    capturedDate: row.capturedDate,
    publisher: row.publisher,
    url: safeUrl,
    snippet: row.snippet,
    createdAt: formatIso(row.createdAt),
    updatedAt: formatIso(row.updatedAt),
  };
}

export async function listBrandSearchSnippets(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<SearchSnippetRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return null;

  const rows = await db
    .select()
    .from(brandSearchSnippets)
    .where(
      and(
        eq(brandSearchSnippets.projectId, projectId),
        eq(brandSearchSnippets.brandId, brandId),
      ),
    )
    .orderBy(
      desc(brandSearchSnippets.capturedDate),
      desc(brandSearchSnippets.createdAt),
    );

  return rows.map(hydrateSearchSnippet);
}

export async function createBrandSearchSnippet(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  input: SearchSnippetInput,
): Promise<SearchSnippetRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return null;

  const engine = normalizeEngine(input.engine);
  const query = String(input.query || "")
    .trim()
    .slice(0, 240);
  const snippet = String(input.snippet || "")
    .trim()
    .slice(0, 1200);
  if (!query) {
    throw new BrandingValidationError(
      "INVALID_INPUT",
      "Search query is required.",
      400,
    );
  }
  if (!snippet) {
    throw new BrandingValidationError(
      "INVALID_INPUT",
      "Snippet text is required.",
      400,
    );
  }

  const url = normalizeRequiredHttpUrl(input.url, "Search snippet URL");
  const locale =
    String(input.locale || "fr-FR")
      .trim()
      .slice(0, 32) || "fr-FR";
  const now = new Date();
  const capturedDate =
    String(input.capturedDate || "")
      .trim()
      .slice(0, 40) || formatIso(now).slice(0, 10);
  const publisher = String(input.publisher || "")
    .trim()
    .slice(0, 140);
  const id = crypto.randomUUID();

  await db.insert(brandSearchSnippets).values({
    id,
    projectId,
    brandId,
    engine,
    query,
    locale,
    capturedDate,
    publisher,
    url,
    snippet,
    createdAt: now,
    updatedAt: now,
  });

  return {
    id,
    projectId,
    brandId,
    engine,
    query,
    locale,
    capturedDate,
    publisher,
    url,
    snippet,
    createdAt: formatIso(now),
    updatedAt: formatIso(now),
  };
}

export async function updateBrandSearchSnippet(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  snippetId: string,
  patch: Partial<SearchSnippetInput>,
): Promise<SearchSnippetRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return null;

  const rows = await db
    .select()
    .from(brandSearchSnippets)
    .where(
      and(
        eq(brandSearchSnippets.id, snippetId),
        eq(brandSearchSnippets.projectId, projectId),
        eq(brandSearchSnippets.brandId, brandId),
      ),
    )
    .limit(1);
  const existing = rows[0];
  if (!existing) return null;

  const engine =
    patch.engine !== undefined
      ? normalizeEngine(patch.engine)
      : (existing.engine as SearchEngineType);
  const query =
    patch.query !== undefined
      ? String(patch.query).trim().slice(0, 240)
      : existing.query;
  const snippet =
    patch.snippet !== undefined
      ? String(patch.snippet).trim().slice(0, 1200)
      : existing.snippet;
  if (!query) {
    throw new BrandingValidationError(
      "INVALID_INPUT",
      "Search query cannot be empty.",
      400,
    );
  }
  if (!snippet) {
    throw new BrandingValidationError(
      "INVALID_INPUT",
      "Snippet text cannot be empty.",
      400,
    );
  }

  const url =
    patch.url !== undefined
      ? normalizeRequiredHttpUrl(patch.url, "Search snippet URL")
      : existing.url;
  const locale =
    patch.locale !== undefined
      ? String(patch.locale).trim().slice(0, 32) || existing.locale
      : existing.locale;
  const capturedDate =
    patch.capturedDate !== undefined
      ? String(patch.capturedDate).trim().slice(0, 40) || existing.capturedDate
      : existing.capturedDate;
  const publisher =
    patch.publisher !== undefined
      ? String(patch.publisher).trim().slice(0, 140)
      : existing.publisher;
  const now = new Date();

  await db
    .update(brandSearchSnippets)
    .set({
      engine,
      query,
      locale,
      capturedDate,
      publisher,
      url,
      snippet,
      updatedAt: now,
    })
    .where(
      and(
        eq(brandSearchSnippets.id, snippetId),
        eq(brandSearchSnippets.projectId, projectId),
        eq(brandSearchSnippets.brandId, brandId),
      ),
    );

  return {
    id: existing.id,
    projectId: existing.projectId,
    brandId: existing.brandId,
    engine,
    query,
    locale,
    capturedDate,
    publisher,
    url,
    snippet,
    createdAt: formatIso(existing.createdAt),
    updatedAt: formatIso(now),
  };
}

export async function deleteBrandSearchSnippet(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  snippetId: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return false;

  const deleted = await db
    .delete(brandSearchSnippets)
    .where(
      and(
        eq(brandSearchSnippets.id, snippetId),
        eq(brandSearchSnippets.projectId, projectId),
        eq(brandSearchSnippets.brandId, brandId),
      ),
    )
    .returning({ id: brandSearchSnippets.id });
  return deleted.length > 0;
}

/* =========================================================================
 * Brand-Scoped Agent Evidence Bundle Export (ZERO Vault Secrets)
 * ========================================================================= */

export interface EvidenceIndexEntry {
  ref: string;
  kind: "homepage" | "ad" | "offer" | "capture" | "search_snippet";
  label: string;
  url: string | null;
  capturedAt: string;
}

export interface BrandEvidenceBundle {
  schemaVersion: "1.0.0";
  exportedAt: string;
  snapshotFingerprint: string;
  brand: {
    id: string;
    projectId: string;
    name: string;
    domain: string;
    country: string;
    effectiveStartUrl: string;
  };
  currentProfile: BrandProfileRecord;
  evidenceTimestamps: {
    homepageCapturedAt: string | null;
    adsCapturedAt: string | null;
    latestOfferUpdatedAt: string | null;
    latestCaptureCreatedAt: string | null;
    latestSearchSnippetUpdatedAt: string | null;
    profileUpdatedAt: string | null;
  };
  evidence: {
    homepageMessaging: {
      observationId: string;
      status: string;
      fetchedAt: string;
      sourceUrl: string | null;
      finalUrl: string | null;
      title: string | null;
      metaDescription: string | null;
      h1Claims: string[];
      filteredH2Claims: string[];
      promoSnippets: string[];
      contentHash: string | null;
    } | null;
    activeAds: {
      observationId: string;
      status: string;
      fetchedAt: string;
      activeAdCount: number | null;
      rawAdsReturned: number;
      uniqueCreativeCount: number;
      truncated: boolean;
      creatives: DeduplicatedAdCreative[];
    } | null;
    offers: Array<{
      id: string;
      title: string;
      category: string;
      priceSummary: string;
      conditions: string;
      welcomeBonus: string;
      targetInsight: string;
      sourceUrl: string | null;
      status: string;
      updatedAt: string;
    }>;
    manualCaptures: Array<{
      id: string;
      section: string;
      slotKey: string;
      title: string;
      notes: string;
      fileName: string;
      mimeType: string;
      sizeBytes: number;
      createdAt: string;
      fileUrl: string;
    }>;
    searchSnippets: SearchSnippetRecord[];
    promoThemePilot: FreePromoThemeReport;
  };
  evidenceIndex: EvidenceIndexEntry[];
}

export async function buildBrandEvidenceBundle(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<BrandEvidenceBundle | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const ctx = await getScopedBrand(db, wsId, projectId, brandId);
  if (!ctx) return null;

  const { project, brand } = ctx;
  const overrides = readJsonb<BrandOverrides>(brand.overridesJson, {});
  const effectiveStartUrl =
    sanitizeHttpUrl(overrides.entryUrl?.trim()) || `https://${brand.domain}/`;

  const currentProfile = await getBrandProfile(db, wsId, projectId, brandId);
  if (!currentProfile) return null;

  const msgRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.projectId, projectId),
        eq(observations.brandId, brandId),
        eq(observations.capability, "homepage_messaging"),
      ),
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(1);
  const msgObs = msgRows[0] ?? null;
  const msgVal = msgObs
    ? readJsonb<Partial<HomepageMessagingValue>>(msgObs.typedValueJson, {})
    : null;

  const adRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.projectId, projectId),
        eq(observations.brandId, brandId),
        eq(observations.capability, "paid_ads"),
      ),
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(10);

  let adsObs: typeof observations.$inferSelect | null = null;
  let adsVal: Partial<PaidAdsValue> | null = null;
  for (const row of adRows) {
    const parsed = readJsonb<Partial<PaidAdsValue>>(row.typedValueJson, {});
    if (parsed.mode === "advertiser_snapshot") {
      adsObs = row;
      adsVal = parsed;
      break;
    }
  }

  const brandOffers =
    (await listBrandOffers(db, wsId, projectId, brandId)) || [];
  const brandCaptures =
    (await listBrandManualCaptures(db, wsId, projectId, brandId)) || [];
  const brandSnippets =
    (await listBrandSearchSnippets(db, wsId, projectId, brandId)) || [];

  const dedupedAds =
    adsObs && adsObs.status === "ok"
      ? deduplicateSampleAds(adsVal?.sampleAds)
      : [];

  const homepageEvidence = msgObs
    ? {
        observationId: msgObs.id,
        status: msgObs.status,
        fetchedAt: formatIso(msgObs.fetchedAt),
        sourceUrl: sanitizeHttpUrl(msgVal?.sourceUrl || effectiveStartUrl),
        finalUrl: sanitizeHttpUrl(
          msgVal?.finalUrl || msgVal?.sourceUrl || effectiveStartUrl,
        ),
        title: msgVal?.title || null,
        metaDescription: msgVal?.metaDescription || null,
        h1Claims: Array.isArray(msgVal?.h1Claims) ? msgVal.h1Claims : [],
        filteredH2Claims: filterMeaningfulHeadings(msgVal?.h2Claims || [], 8),
        promoSnippets: Array.isArray(msgVal?.promoSnippets)
          ? msgVal.promoSnippets
          : [],
        contentHash: msgVal?.contentHash || null,
      }
    : null;

  const adsEvidence = adsObs
    ? {
        observationId: adsObs.id,
        status: adsObs.status,
        fetchedAt: formatIso(adsObs.fetchedAt),
        activeAdCount: adsVal?.activeAdCount ?? null,
        rawAdsReturned: adsVal?.adsReturned ?? 0,
        uniqueCreativeCount: dedupedAds.length,
        truncated: Boolean(adsVal?.truncated),
        creatives: dedupedAds,
      }
    : null;

  const sanitizedOffers = brandOffers.map((o) => ({
    id: o.id,
    title: o.title,
    category: o.category,
    priceSummary: o.priceSummary,
    conditions: o.conditions,
    welcomeBonus: o.welcomeBonus,
    targetInsight: o.targetInsight,
    sourceUrl: sanitizeHttpUrl(o.sourceUrl),
    status: o.status,
    updatedAt: o.updatedAt,
  }));

  const sanitizedCaptures = brandCaptures.map((c) => ({
    id: c.id,
    section: c.section,
    slotKey: c.slotKey,
    title: c.title,
    notes: c.notes,
    fileName: c.fileName,
    mimeType: c.mimeType,
    sizeBytes: c.sizeBytes,
    createdAt: c.createdAt,
    fileUrl: c.fileUrl,
  }));

  const promoThemePilot = analyzeFreePromoTheme({
    pages: homepageEvidence
      ? [
          {
            id: homepageEvidence.observationId,
            title:
              homepageEvidence.title ||
              homepageEvidence.h1Claims[0] ||
              `${brand.name} Homepage`,
            url: homepageEvidence.finalUrl || homepageEvidence.sourceUrl,
            capturedAt: homepageEvidence.fetchedAt,
            status: homepageEvidence.status,
            texts: [
              homepageEvidence.title || "",
              homepageEvidence.metaDescription || "",
              ...homepageEvidence.h1Claims,
              ...(Array.isArray(msgVal?.h2Claims) ? msgVal.h2Claims : []),
              ...homepageEvidence.promoSnippets,
            ].filter(Boolean),
          },
        ]
      : [],
    sampleAds: adsObs?.status === "ok" ? adsVal?.sampleAds : [],
    adsCapturedAt: adsObs ? formatIso(adsObs.fetchedAt) : "",
    adsSnapshotOk: adsObs?.status === "ok",
    adsTruncated: Boolean(adsObs?.status === "ok" && adsVal?.truncated),
    rawSavedAdCount:
      adsObs?.status === "ok"
        ? (adsVal?.activeAdCount ?? adsVal?.adsReturned ?? 0)
        : 0,
  });

  const evidenceIndex: EvidenceIndexEntry[] = [];
  if (homepageEvidence) {
    evidenceIndex.push({
      ref: `homepage:${homepageEvidence.observationId}`,
      kind: "homepage",
      label: homepageEvidence.title || `${brand.name} Homepage`,
      url: homepageEvidence.finalUrl || homepageEvidence.sourceUrl,
      capturedAt: homepageEvidence.fetchedAt,
    });
  }
  for (const ad of dedupedAds) {
    const adRef = ad.adArchiveId ? `ad:${ad.adArchiveId}` : `ad:${ad.key}`;
    evidenceIndex.push({
      ref: adRef,
      kind: "ad",
      label: ad.headline || ad.body?.slice(0, 60) || "Active Meta Ad",
      url: ad.snapshotUrl || ad.landingUrl,
      capturedAt: ad.startDate || (adsObs ? formatIso(adsObs.fetchedAt) : ""),
    });
  }
  for (const o of sanitizedOffers) {
    evidenceIndex.push({
      ref: `offer:${o.id}`,
      kind: "offer",
      label: o.title,
      url: o.sourceUrl || effectiveStartUrl,
      capturedAt: o.updatedAt,
    });
  }
  for (const c of sanitizedCaptures) {
    evidenceIndex.push({
      ref: `capture:${c.id}`,
      kind: "capture",
      label: c.title,
      url: c.fileUrl,
      capturedAt: c.createdAt,
    });
  }
  for (const s of brandSnippets) {
    evidenceIndex.push({
      ref: `search:${s.id}`,
      kind: "search_snippet",
      label: `${s.engine}: ${s.query}`,
      url: s.url,
      capturedAt: s.capturedDate,
    });
  }

  // Deterministic sorted-key canonical JSON + UTC-ms ISO fingerprint (Rev 2.1 §4.2)
  const fingerprintBasis = {
    brandId,
    homepage: homepageEvidence
      ? {
          id: homepageEvidence.observationId,
          fetchedAt: homepageEvidence.fetchedAt,
          contentHash: homepageEvidence.contentHash,
          status: homepageEvidence.status,
        }
      : null,
    ads: adsEvidence
      ? {
          id: adsEvidence.observationId,
          fetchedAt: adsEvidence.fetchedAt,
          status: adsEvidence.status,
          activeAdCount: adsEvidence.activeAdCount,
          creativeKeys: dedupedAds.map((a) => a.key).sort(),
        }
      : null,
    offers: sanitizedOffers.map((o) => ({ id: o.id, updatedAt: o.updatedAt })),
    captures: sanitizedCaptures.map((c) => ({
      id: c.id,
      createdAt: c.createdAt,
    })),
    searchSnippets: brandSnippets.map((s) => ({
      id: s.id,
      updatedAt: s.updatedAt,
    })),
    lockedFields: [...currentProfile.lockedFields].sort(),
    profileUpdatedAt: currentProfile.updatedAt,
    profileRevision: currentProfile.revision,
  };

  const snapshotFingerprint = crypto
    .createHash("sha256")
    .update(canonicalJsonStringify(fingerprintBasis))
    .digest("hex")
    .slice(0, 32);

  const bundle: BrandEvidenceBundle = {
    schemaVersion: "1.0.0",
    exportedAt: formatIso(new Date()),
    snapshotFingerprint,
    brand: {
      id: brand.id,
      projectId: project.id,
      name: brand.name,
      domain: brand.domain,
      country: project.country,
      effectiveStartUrl,
    },
    currentProfile,
    evidenceTimestamps: {
      homepageCapturedAt: homepageEvidence?.fetchedAt || null,
      adsCapturedAt: adsEvidence?.fetchedAt || null,
      latestOfferUpdatedAt: sanitizedOffers[0]?.updatedAt || null,
      latestCaptureCreatedAt: sanitizedCaptures[0]?.createdAt || null,
      latestSearchSnippetUpdatedAt: brandSnippets[0]?.updatedAt || null,
      profileUpdatedAt: currentProfile.updatedAt,
    },
    evidence: {
      homepageMessaging: homepageEvidence,
      activeAds: adsEvidence,
      offers: sanitizedOffers,
      manualCaptures: sanitizedCaptures,
      searchSnippets: brandSnippets,
      promoThemePilot,
    },
    evidenceIndex,
  };

  return sanitizeAgentOutput(bundle);
}

/* =========================================================================
 * Cited Branding Draft Proposals & Atomic Human Acceptance/Rejection Gate
 * ========================================================================= */

export type BrandingDraftCitationField =
  BrandProfileField | "reasonsToBelieve" | "showcaseItems";

export interface BrandingDraftCitation {
  field: BrandingDraftCitationField;
  evidenceRef: string;
  label: string;
  url: string;
  quote?: string;
  capturedAt?: string;
  inferred?: boolean;
}

export interface BrandingDraftProposedPayload {
  profileFields?: Partial<Record<BrandProfileField, string>>;
  reasonsToBelieve?: ReasonToBelieveItem[];
  showcaseItems?: VisualShowcaseItem[];
}

export interface BrandingDraftInput {
  baseSnapshotFingerprint: string;
  sourceAgent?: string;
  notes?: string;
  proposedProfile?: Partial<Record<BrandProfileField, string>>;
  proposedReasonsToBelieve?: Array<{
    claim: string;
    sourceLabel: string;
    sourceUrl: string;
    evidenceRef: string;
    capturedAt?: string;
    inferred?: boolean;
  }>;
  proposedShowcaseItems?: Array<{
    kind: "homepage_hero" | "ad_creative" | "brand_visual";
    title: string;
    imageUrl?: string | null;
    signaturePhrase: string;
    visualCue: string;
    takeaway: string;
    sourceLabel: string;
    sourceUrl: string;
    evidenceRef: string;
    capturedAt?: string;
    inferred?: boolean;
  }>;
  citations: BrandingDraftCitation[];
}

export interface BrandingDraftRecord {
  id: string;
  projectId: string;
  brandId: string;
  status: "pending" | "accepted" | "rejected";
  sourceAgent: string;
  baseSnapshotFingerprint: string;
  proposed: BrandingDraftProposedPayload;
  citations: BrandingDraftCitation[];
  notes: string;
  revision: number;
  createdAt: string;
  reviewedAt: string | null;
  isStale?: boolean;
  conflictingLockedFields?: BrandProfileField[];
}

function hydrateDraftRow(
  row: typeof brandingDrafts.$inferSelect,
  liveContext?: {
    currentFingerprint: string;
    lockedFields: BrandProfileField[];
  },
): BrandingDraftRecord {
  const proposed = readJsonb<BrandingDraftProposedPayload>(
    row.proposedFieldsJson,
    {},
  );
  const citations = readJsonb<BrandingDraftCitation[]>(row.citationsJson, []);
  const status =
    row.status === "accepted" || row.status === "rejected"
      ? row.status
      : "pending";

  const proposedFieldKeys = Object.keys(
    proposed.profileFields || {},
  ) as BrandProfileField[];
  const conflictingLockedFields = liveContext
    ? proposedFieldKeys.filter((f) => liveContext.lockedFields.includes(f))
    : undefined;

  return {
    id: row.id,
    projectId: row.projectId,
    brandId: row.brandId,
    status,
    sourceAgent: row.sourceAgent,
    baseSnapshotFingerprint: row.baseSnapshotFingerprint,
    proposed,
    citations,
    notes: row.notes,
    revision: row.revision,
    createdAt: formatIso(row.createdAt),
    reviewedAt: formatNullableIso(row.reviewedAt),
    ...(liveContext
      ? {
          isStale:
            row.baseSnapshotFingerprint !== liveContext.currentFingerprint,
          conflictingLockedFields,
        }
      : {}),
  };
}

function buildAllowedEvidenceUrlsByRef(
  bundle: BrandEvidenceBundle,
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const addUrl = (ref: string, rawUrl: string | null | undefined) => {
    if (!rawUrl) return;
    const set = map.get(ref) || new Set<string>();
    const trimmed = rawUrl.trim();
    if (trimmed.startsWith("/api/captures/")) {
      set.add(trimmed);
    } else {
      const safe = sanitizeHttpUrl(trimmed);
      if (safe) set.add(safe);
    }
    map.set(ref, set);
  };

  for (const entry of bundle.evidenceIndex) {
    addUrl(entry.ref, entry.url);
  }
  if (bundle.evidence.homepageMessaging) {
    const hpRef = `homepage:${bundle.evidence.homepageMessaging.observationId}`;
    addUrl(hpRef, bundle.evidence.homepageMessaging.sourceUrl);
    addUrl(hpRef, bundle.evidence.homepageMessaging.finalUrl);
  }
  if (bundle.evidence.activeAds) {
    for (const ad of bundle.evidence.activeAds.creatives) {
      const adRef = ad.adArchiveId ? `ad:${ad.adArchiveId}` : `ad:${ad.key}`;
      addUrl(adRef, ad.snapshotUrl);
      addUrl(adRef, ad.landingUrl);
    }
  }
  return map;
}

function validateEvidenceCitationUrl(
  rawUrl: string,
  evidenceEntry: EvidenceIndexEntry,
  allowedUrls?: Set<string>,
): string {
  const trimmed = String(rawUrl || "").trim();
  if (
    evidenceEntry.kind === "capture" &&
    trimmed.startsWith("/api/captures/") &&
    trimmed === evidenceEntry.url
  ) {
    return trimmed;
  }
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new BrandingValidationError(
      "INVALID_URL",
      `Citation URL for "${evidenceEntry.ref}" must be a valid http:// or https:// web address.`,
      400,
    );
  }
  if (allowedUrls && allowedUrls.size > 0 && !allowedUrls.has(safe)) {
    throw new BrandingValidationError(
      "INVALID_EVIDENCE_REF",
      `Citation URL "${safe}" does not match the referenced evidence "${evidenceEntry.ref}".`,
      400,
    );
  }
  return safe;
}

export async function createBrandingDraftProposal(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  input: BrandingDraftInput,
): Promise<BrandingDraftRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const bundle = await buildBrandEvidenceBundle(db, wsId, projectId, brandId);
  if (!bundle) return null;

  const currentProfile = bundle.currentProfile;
  const lockedSet = new Set<BrandProfileField>(currentProfile.lockedFields);
  const evidenceByRef = new Map<string, EvidenceIndexEntry>(
    bundle.evidenceIndex.map((entry) => [entry.ref, entry]),
  );
  const allowedUrlsByRef = buildAllowedEvidenceUrlsByRef(bundle);

  const proposedProfileFields: Partial<Record<BrandProfileField, string>> = {};
  if (input.proposedProfile && typeof input.proposedProfile === "object") {
    for (const field of BRAND_PROFILE_FIELDS) {
      const raw = input.proposedProfile[field];
      if (typeof raw === "string") {
        const cleaned = raw.trim().slice(0, 3000);
        if (cleaned.length > 0) {
          proposedProfileFields[field] = cleaned;
        }
      }
    }
  }
  const proposedFieldKeys = Object.keys(
    proposedProfileFields,
  ) as BrandProfileField[];

  const conflictingLocked = proposedFieldKeys.filter((f) => lockedSet.has(f));
  if (conflictingLocked.length > 0) {
    throw new BrandingValidationError(
      "LOCKED_FIELD_CONFLICT",
      `Draft rejected: cannot propose edits to human-locked field(s): ${conflictingLocked.join(", ")}.`,
      409,
      { lockedFields: conflictingLocked },
    );
  }

  const baseFp = String(input.baseSnapshotFingerprint || "").trim();
  if (!baseFp || baseFp !== bundle.snapshotFingerprint) {
    throw new BrandingValidationError(
      "STALE_DRAFT",
      "Draft rejected: baseSnapshotFingerprint is missing or stale relative to the brand's latest evidence snapshot. Export fresh evidence before proposing a draft.",
      409,
      {
        expectedFingerprint: bundle.snapshotFingerprint,
        receivedFingerprint: baseFp || null,
      },
    );
  }

  const validatedReasons: ReasonToBelieveItem[] = [];
  if (Array.isArray(input.proposedReasonsToBelieve)) {
    for (let i = 0; i < input.proposedReasonsToBelieve.length; i++) {
      const item = input.proposedReasonsToBelieve[i];
      if (!item) continue;
      const claim = String(item.claim || "")
        .replace(/\s+/g, " ")
        .trim();
      const ref = String(item.evidenceRef || "").trim();
      if (!claim) {
        throw new BrandingValidationError(
          "MISSING_CITATION",
          `Proposed Reason to Believe #${i + 1} is missing claim text.`,
          400,
        );
      }
      const evidenceEntry = evidenceByRef.get(ref);
      if (!evidenceEntry) {
        throw new BrandingValidationError(
          "INVALID_EVIDENCE_REF",
          `Proposed Reason to Believe "${claim.slice(0, 50)}" references unknown or uncaptured evidenceRef "${ref}".`,
          400,
        );
      }
      const safeUrl = validateEvidenceCitationUrl(
        item.sourceUrl,
        evidenceEntry,
        allowedUrlsByRef.get(ref),
      );
      const trimmedSourceLabel =
        item.sourceLabel !== undefined ? String(item.sourceLabel).trim() : "";
      if (item.sourceLabel !== undefined && !trimmedSourceLabel) {
        throw new BrandingValidationError(
          "INVALID_INPUT",
          `Proposed Reason to Believe #${i + 1} has an empty or whitespace-only sourceLabel.`,
          400,
        );
      }
      validatedReasons.push({
        id: `draft-rtb-${i + 1}`,
        claim: claim.slice(0, 260),
        sourceLabel:
          (trimmedSourceLabel || evidenceEntry.label).slice(0, 100) ||
          evidenceEntry.label,
        sourceUrl: safeUrl,
        capturedAt: String(item.capturedAt || evidenceEntry.capturedAt)
          .trim()
          .slice(0, 64),
        evidenceRef: ref,
        inferred: Boolean(item.inferred),
      });
    }
  }

  const validatedShowcase: VisualShowcaseItem[] = [];
  if (Array.isArray(input.proposedShowcaseItems)) {
    for (let i = 0; i < input.proposedShowcaseItems.length; i++) {
      const item = input.proposedShowcaseItems[i];
      if (!item) continue;
      const phrase = String(item.signaturePhrase || "").trim();
      const takeaway = String(item.takeaway || "").trim();
      const ref = String(item.evidenceRef || "").trim();
      if (!phrase || !takeaway) {
        throw new BrandingValidationError(
          "MISSING_CITATION",
          `Proposed showcase item #${i + 1} requires both signaturePhrase and takeaway.`,
          400,
        );
      }
      const evidenceEntry = evidenceByRef.get(ref);
      if (!evidenceEntry) {
        throw new BrandingValidationError(
          "INVALID_EVIDENCE_REF",
          `Proposed showcase item "${item.title || i + 1}" references unknown evidenceRef "${ref}".`,
          400,
        );
      }
      const safeUrl = validateEvidenceCitationUrl(
        item.sourceUrl,
        evidenceEntry,
        allowedUrlsByRef.get(ref),
      );
      const trimmedShowcaseLabel =
        item.sourceLabel !== undefined ? String(item.sourceLabel).trim() : "";
      if (item.sourceLabel !== undefined && !trimmedShowcaseLabel) {
        throw new BrandingValidationError(
          "INVALID_INPUT",
          `Proposed showcase item #${i + 1} has an empty or whitespace-only sourceLabel.`,
          400,
        );
      }
      const rawImg =
        typeof item.imageUrl === "string" ? item.imageUrl.trim() : "";
      const safeImg = rawImg?.startsWith("/api/captures/")
        ? rawImg
        : sanitizeHttpUrl(rawImg);

      validatedShowcase.push({
        id: `draft-showcase-${i + 1}`,
        kind:
          item.kind === "homepage_hero" ||
          item.kind === "ad_creative" ||
          item.kind === "brand_visual"
            ? item.kind
            : "brand_visual",
        title: String(item.title || "Brand Visual")
          .trim()
          .slice(0, 100),
        imageUrl: safeImg,
        signaturePhrase: phrase.slice(0, 260),
        visualCue: String(item.visualCue || "")
          .trim()
          .slice(0, 260),
        takeaway: takeaway.slice(0, 320),
        inferred: item.inferred !== false,
        sourceLabel: (trimmedShowcaseLabel || evidenceEntry.label).slice(
          0,
          100,
        ),
        sourceUrl: safeUrl,
        capturedAt: String(item.capturedAt || evidenceEntry.capturedAt)
          .trim()
          .slice(0, 64),
        evidenceRef: ref,
      });
    }
  }

  if (
    proposedFieldKeys.length === 0 &&
    validatedReasons.length === 0 &&
    validatedShowcase.length === 0
  ) {
    throw new BrandingValidationError(
      "EMPTY_DRAFT",
      "Draft must propose at least one unlocked profile field, Reason to Believe, or showcase item.",
      400,
    );
  }

  if (!Array.isArray(input.citations)) {
    throw new BrandingValidationError(
      "MISSING_CITATION",
      "Draft must include a `citations` array backing every proposed claim.",
      400,
    );
  }

  const allowedCitationFields = new Set<string>([
    ...BRAND_PROFILE_FIELDS,
    "reasonsToBelieve",
    "showcaseItems",
  ]);
  const validatedCitations: BrandingDraftCitation[] = [];
  const citedProfileFields = new Set<BrandProfileField>();

  for (const rawCit of input.citations) {
    if (!rawCit || typeof rawCit !== "object") continue;
    const field = String(rawCit.field || "").trim();
    if (!allowedCitationFields.has(field)) {
      throw new BrandingValidationError(
        "INVALID_INPUT",
        `Unknown citation target field "${field}".`,
        400,
      );
    }
    const ref = String(rawCit.evidenceRef || "").trim();
    const evidenceEntry = evidenceByRef.get(ref);
    if (!evidenceEntry) {
      throw new BrandingValidationError(
        "INVALID_EVIDENCE_REF",
        `Citation for "${field}" references unknown evidenceRef "${ref}" (not present in this brand's evidence bundle).`,
        400,
      );
    }
    const safeUrl = validateEvidenceCitationUrl(
      rawCit.url,
      evidenceEntry,
      allowedUrlsByRef.get(ref),
    );
    const trimmedLabel = String(rawCit.label ?? "").trim();
    if (!trimmedLabel) {
      throw new BrandingValidationError(
        "INVALID_INPUT",
        `Citation for "${field}" must have a non-empty label.`,
        400,
      );
    }
    validatedCitations.push({
      field: field as BrandingDraftCitationField,
      evidenceRef: ref,
      label: trimmedLabel.slice(0, 120),
      url: safeUrl,
      ...(typeof rawCit.quote === "string" && rawCit.quote.trim()
        ? { quote: rawCit.quote.trim().slice(0, 280) }
        : {}),
      capturedAt: String(rawCit.capturedAt || evidenceEntry.capturedAt)
        .trim()
        .slice(0, 64),
      inferred: Boolean(rawCit.inferred),
    });

    if (BRAND_PROFILE_FIELDS.includes(field as BrandProfileField)) {
      citedProfileFields.add(field as BrandProfileField);
    }
  }

  const uncitedFields = proposedFieldKeys.filter(
    (f) => !citedProfileFields.has(f),
  );
  if (uncitedFields.length > 0) {
    throw new BrandingValidationError(
      "MISSING_CITATION",
      `Draft rejected: proposed field(s) lack valid source citations: ${uncitedFields.join(", ")}.`,
      400,
      { uncitedFields },
    );
  }

  const now = new Date();
  const id = crypto.randomUUID();
  const proposedPayload: BrandingDraftProposedPayload = {
    ...(proposedFieldKeys.length > 0
      ? { profileFields: proposedProfileFields }
      : {}),
    ...(validatedReasons.length > 0
      ? { reasonsToBelieve: validatedReasons }
      : {}),
    ...(validatedShowcase.length > 0
      ? { showcaseItems: validatedShowcase }
      : {}),
  };

  const sourceAgent =
    String(input.sourceAgent || "External Agent")
      .trim()
      .slice(0, 120) || "External Agent";
  const notes = String(input.notes || "")
    .trim()
    .slice(0, 1000);

  await db.insert(brandingDrafts).values({
    id,
    projectId,
    brandId,
    status: "pending",
    sourceAgent,
    baseSnapshotFingerprint: baseFp,
    proposedFieldsJson: proposedPayload as Record<string, unknown>,
    citationsJson: validatedCitations,
    notes,
    revision: 0,
    createdAt: now,
    reviewedAt: null,
  });

  return {
    id,
    projectId,
    brandId,
    status: "pending",
    sourceAgent,
    baseSnapshotFingerprint: baseFp,
    proposed: proposedPayload,
    citations: validatedCitations,
    notes,
    revision: 0,
    createdAt: formatIso(now),
    reviewedAt: null,
    isStale: false,
    conflictingLockedFields: [],
  };
}

export async function listBrandBrandingDrafts(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<BrandingDraftRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const bundle = await buildBrandEvidenceBundle(db, wsId, projectId, brandId);
  if (!bundle) return null;

  const rows = await db
    .select()
    .from(brandingDrafts)
    .where(
      and(
        eq(brandingDrafts.projectId, projectId),
        eq(brandingDrafts.brandId, brandId),
      ),
    )
    .orderBy(desc(brandingDrafts.createdAt))
    .limit(20);

  return rows.map((row) =>
    hydrateDraftRow(row, {
      currentFingerprint: bundle.snapshotFingerprint,
      lockedFields: bundle.currentProfile.lockedFields,
    }),
  );
}

/**
 * Atomic Human Acceptance Gate (Rev 2.1 §5.4 TOCTOU #1 fix):
 * 1. Locks parent `project_brands` row `FOR UPDATE` (serializing even when
 *    `brand_profiles` row does not exist yet).
 * 2. Re-reads draft (`status = 'pending'`), live `brand_profiles`, and live
 *    `snapshotFingerprint` inside the same short Postgres transaction.
 * 3. Verifies `lockedFields`, `baseSnapshotFingerprint`, and optional
 *    `expectedProfileRevision`.
 * 4. Inserts or conditionally updates `brand_profiles` (`WHERE brand_id = $id AND revision = $rev`).
 * 5. Atomically marks draft `accepted` with `WHERE id = $draftId AND status = 'pending' RETURNING id`.
 */
export async function acceptBrandingDraftProposal(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  draftId: string,
  options: { expectedProfileRevision?: number } = {},
): Promise<{
  draft: BrandingDraftRecord;
  profile: BrandProfileRecord;
} | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    const lockedBrand = await lockScopedBrandForUpdate(
      tx,
      wsId,
      projectId,
      brandId,
    );
    if (!lockedBrand) return null;

    const bundle = await buildBrandEvidenceBundle(tx, wsId, projectId, brandId);
    if (!bundle) return null;

    const draftRows = await tx
      .select()
      .from(brandingDrafts)
      .where(
        and(
          eq(brandingDrafts.id, draftId),
          eq(brandingDrafts.projectId, projectId),
          eq(brandingDrafts.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const row = draftRows[0];
    if (!row) {
      throw new BrandingValidationError(
        "DRAFT_NOT_FOUND",
        "Branding draft not found.",
        404,
      );
    }
    if (row.status !== "pending") {
      throw new BrandingValidationError(
        "DRAFT_ALREADY_REVIEWED",
        `Draft has already been ${row.status}.`,
        409,
      );
    }

    const profileRows = await tx
      .select()
      .from(brandProfiles)
      .where(eq(brandProfiles.brandId, brandId))
      .for("update")
      .limit(1);
    const existingProfileRow = profileRows[0] ?? null;
    const existing = existingProfileRow
      ? hydrateBrandProfileRow(existingProfileRow)
      : emptyBrandProfile(brandId);

    if (
      options.expectedProfileRevision !== undefined &&
      existing.revision !== options.expectedProfileRevision
    ) {
      throw new RevisionConflictError(
        `Brand profile revision conflict: expected ${options.expectedProfileRevision}, actual ${existing.revision}.`,
        {
          brandId,
          expectedRevision: options.expectedProfileRevision,
          actualRevision: existing.revision,
        },
      );
    }

    const draft = hydrateDraftRow(row);
    const lockedSet = new Set<BrandProfileField>(existing.lockedFields);
    const proposedFields = draft.proposed.profileFields || {};
    const proposedFieldKeys = Object.keys(
      proposedFields,
    ) as BrandProfileField[];

    const conflictingLocked = proposedFieldKeys.filter((f) => lockedSet.has(f));
    if (conflictingLocked.length > 0) {
      throw new BrandingValidationError(
        "LOCKED_FIELD_CONFLICT",
        `Cannot accept draft: field(s) ${conflictingLocked.join(", ")} are currently human-locked.`,
        409,
        { lockedFields: conflictingLocked },
      );
    }

    if (draft.baseSnapshotFingerprint !== bundle.snapshotFingerprint) {
      throw new BrandingValidationError(
        "STALE_DRAFT",
        "Cannot accept stale draft: brand evidence or profile changed since this draft was generated. Re-export fresh evidence and re-propose.",
        409,
        {
          expectedFingerprint: bundle.snapshotFingerprint,
          receivedFingerprint: draft.baseSnapshotFingerprint,
        },
      );
    }

    const nextValues: Record<BrandProfileField, string> = {
      targetAudience: existing.targetAudience,
      valueProposition: existing.valueProposition,
      toneOfVoice: existing.toneOfVoice,
      visualGuidelines: existing.visualGuidelines,
      editorialNotes: existing.editorialNotes,
    };

    const appliedFields = new Set<BrandProfileField>();
    for (const field of BRAND_PROFILE_FIELDS) {
      const val = proposedFields[field];
      if (
        typeof val === "string" &&
        val.trim().length > 0 &&
        !lockedSet.has(field)
      ) {
        nextValues[field] = val.trim().slice(0, 3000);
        appliedFields.add(field);
      }
    }

    const retainedSources = existing.draftSources.filter(
      (s) => !appliedFields.has(s.field),
    );
    const addedSources: BrandDraftSource[] = [];
    for (const cit of draft.citations) {
      if (!appliedFields.has(cit.field as BrandProfileField)) continue;
      const safeUrl = sanitizeHttpUrl(cit.url);
      if (!safeUrl) continue;
      addedSources.push({
        field: cit.field as BrandProfileField,
        label: cit.label,
        url: safeUrl,
        capturedAt: cit.capturedAt || draft.createdAt,
        evidenceRef: cit.evidenceRef,
        inferred: Boolean(cit.inferred),
      });
    }
    const mergedSources = [...retainedSources, ...addedSources];

    const nextReasons =
      draft.proposed.reasonsToBelieve &&
      draft.proposed.reasonsToBelieve.length > 0
        ? sanitizeReasonsToBelieve(draft.proposed.reasonsToBelieve)
        : existing.reasonsToBelieve;

    const nextShowcase =
      draft.proposed.showcaseItems && draft.proposed.showcaseItems.length > 0
        ? sanitizeShowcaseItems(draft.proposed.showcaseItems)
        : existing.showcaseItems;

    const now = new Date();
    const nextProfileRevision = existing.revision + 1;

    if (!existingProfileRow) {
      await tx.insert(brandProfiles).values({
        brandId,
        targetAudience: nextValues.targetAudience,
        valueProposition: nextValues.valueProposition,
        toneOfVoice: nextValues.toneOfVoice,
        visualGuidelines: nextValues.visualGuidelines,
        editorialNotes: nextValues.editorialNotes,
        lockedFieldsJson: existing.lockedFields,
        draftSourcesJson: mergedSources,
        reasonsToBelieveJson: nextReasons,
        showcaseItemsJson: nextShowcase,
        revision: nextProfileRevision,
        updatedAt: now,
      });
    } else {
      const updatedProfiles = await tx
        .update(brandProfiles)
        .set({
          targetAudience: nextValues.targetAudience,
          valueProposition: nextValues.valueProposition,
          toneOfVoice: nextValues.toneOfVoice,
          visualGuidelines: nextValues.visualGuidelines,
          editorialNotes: nextValues.editorialNotes,
          draftSourcesJson: mergedSources,
          reasonsToBelieveJson: nextReasons,
          showcaseItemsJson: nextShowcase,
          revision: sql`${brandProfiles.revision} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(brandProfiles.brandId, brandId),
            eq(brandProfiles.revision, existingProfileRow.revision),
          ),
        )
        .returning({ brandId: brandProfiles.brandId });

      if (updatedProfiles.length === 0) {
        throw new RevisionConflictError(
          "Brand profile changed concurrently during draft acceptance.",
          { brandId, expectedRevision: existingProfileRow.revision },
        );
      }
    }

    const acceptedDrafts = await tx
      .update(brandingDrafts)
      .set({
        status: "accepted",
        reviewedAt: now,
        revision: sql`${brandingDrafts.revision} + 1`,
      })
      .where(
        and(
          eq(brandingDrafts.id, draftId),
          eq(brandingDrafts.projectId, projectId),
          eq(brandingDrafts.brandId, brandId),
          eq(brandingDrafts.status, "pending"),
        ),
      )
      .returning({ id: brandingDrafts.id, revision: brandingDrafts.revision });

    if (acceptedDrafts.length === 0) {
      throw new BrandingValidationError(
        "DRAFT_ALREADY_REVIEWED",
        "Draft was reviewed concurrently before acceptance completed.",
        409,
      );
    }

    const nowIso = formatIso(now);
    const updatedProfile: BrandProfileRecord = {
      brandId,
      ...nextValues,
      lockedFields: existing.lockedFields,
      draftSources: mergedSources,
      reasonsToBelieve: nextReasons,
      showcaseItems: nextShowcase,
      revision: nextProfileRevision,
      updatedAt: nowIso,
    };

    return {
      draft: {
        ...draft,
        status: "accepted",
        revision: acceptedDrafts[0]?.revision ?? draft.revision + 1,
        reviewedAt: nowIso,
        isStale: false,
        conflictingLockedFields: [],
      },
      profile: updatedProfile,
    };
  });
}

/**
 * Atomic Draft Rejection Gate (Rev 2.1 §5.4):
 * Serializes against accept/reject races via parent `project_brands` `FOR UPDATE`
 * AND `WHERE id = $draftId AND status = 'pending' RETURNING id`.
 */
export async function rejectBrandingDraftProposal(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  draftId: string,
): Promise<BrandingDraftRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    const lockedBrand = await lockScopedBrandForUpdate(
      tx,
      wsId,
      projectId,
      brandId,
    );
    if (!lockedBrand) return null;

    const existingRows = await tx
      .select()
      .from(brandingDrafts)
      .where(
        and(
          eq(brandingDrafts.id, draftId),
          eq(brandingDrafts.projectId, projectId),
          eq(brandingDrafts.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const row = existingRows[0];
    if (!row) {
      throw new BrandingValidationError(
        "DRAFT_NOT_FOUND",
        "Branding draft not found.",
        404,
      );
    }
    if (row.status !== "pending") {
      throw new BrandingValidationError(
        "DRAFT_ALREADY_REVIEWED",
        `Draft has already been ${row.status}.`,
        409,
      );
    }

    const now = new Date();
    const rejected = await tx
      .update(brandingDrafts)
      .set({
        status: "rejected",
        reviewedAt: now,
        revision: sql`${brandingDrafts.revision} + 1`,
      })
      .where(
        and(
          eq(brandingDrafts.id, draftId),
          eq(brandingDrafts.projectId, projectId),
          eq(brandingDrafts.brandId, brandId),
          eq(brandingDrafts.status, "pending"),
        ),
      )
      .returning({ id: brandingDrafts.id, revision: brandingDrafts.revision });

    if (rejected.length === 0) {
      throw new BrandingValidationError(
        "DRAFT_ALREADY_REVIEWED",
        "Draft was reviewed concurrently before rejection completed.",
        409,
      );
    }

    return {
      ...hydrateDraftRow(row),
      status: "rejected",
      revision: rejected[0]?.revision ?? row.revision + 1,
      reviewedAt: formatIso(now),
    };
  });
}
