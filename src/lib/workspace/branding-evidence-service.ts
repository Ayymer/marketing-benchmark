import crypto from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import {
  brandingDrafts,
  brandProfiles,
  brandSearchSnippets,
  observations,
  projectBrands,
  projects,
} from "@/db/schema";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import type {
  BrandOverrides,
  HomepageMessagingValue,
  PaidAdsValue,
} from "../types";
import { safeJsonParse } from "../utils";
import { redactDeep } from "../vault/crypto";
import {
  BRAND_PROFILE_FIELDS,
  getBrandProfile,
  sanitizeReasonsToBelieve,
  sanitizeShowcaseItems,
  type BrandDraftSource,
  type BrandProfileField,
  type BrandProfileRecord,
} from "./branding-service";
import {
  analyzeFreePromoTheme,
  deduplicateSampleAds,
  filterMeaningfulHeadings,
  SEARCH_ENGINES,
  type DeduplicatedAdCreative,
  type FreePromoThemeReport,
  type ReasonToBelieveItem,
  type SearchEngineType,
  type VisualShowcaseItem,
} from "./branding-signals";
import { listBrandManualCaptures } from "./captures-service";
import { listBrandOffers } from "./offers-service";

/* =========================================================================
 * Structured Search Snippets (Manual Linked Search Citations)
 * ========================================================================= */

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
    details?: Record<string, unknown>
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
    (e) => e.toLowerCase() === String(raw || "").trim().toLowerCase()
  );
  if (!match) {
    throw new BrandingValidationError(
      "INVALID_INPUT",
      `Search engine must be one of: ${SEARCH_ENGINES.join(", ")}.`,
      400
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
      400
    );
  }
  return safe;
}

async function getBrandContext(
  projectId: string,
  brandId: string,
  db: AppDb
): Promise<{
  project: typeof projects.$inferSelect;
  brand: typeof projectBrands.$inferSelect;
} | null> {
  const projRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const project = projRows[0];
  if (!project) return null;

  const brandRows = await db
    .select()
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  const brand = brandRows[0];
  if (!brand) return null;

  return { project, brand };
}

function hydrateSearchSnippet(
  row: typeof brandSearchSnippets.$inferSelect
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
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function listBrandSearchSnippets(
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<SearchSnippetRecord[] | null> {
  const ctx = await getBrandContext(projectId, brandId, db);
  if (!ctx) return null;

  const rows = await db
    .select()
    .from(brandSearchSnippets)
    .where(
      and(
        eq(brandSearchSnippets.projectId, projectId),
        eq(brandSearchSnippets.brandId, brandId)
      )
    )
    .orderBy(desc(brandSearchSnippets.capturedDate), desc(brandSearchSnippets.createdAt));

  return rows.map(hydrateSearchSnippet);
}

export async function createBrandSearchSnippet(
  projectId: string,
  brandId: string,
  input: SearchSnippetInput,
  db: AppDb = getDb()
): Promise<SearchSnippetRecord | null> {
  const ctx = await getBrandContext(projectId, brandId, db);
  if (!ctx) return null;

  const engine = normalizeEngine(input.engine);
  const query = String(input.query || "").trim().slice(0, 240);
  const snippet = String(input.snippet || "").trim().slice(0, 1200);
  if (!query) {
    throw new BrandingValidationError("INVALID_INPUT", "Search query is required.", 400);
  }
  if (!snippet) {
    throw new BrandingValidationError("INVALID_INPUT", "Snippet text is required.", 400);
  }

  const url = normalizeRequiredHttpUrl(input.url, "Search snippet URL");
  const locale = String(input.locale || "fr-FR").trim().slice(0, 32) || "fr-FR";
  const capturedDate =
    String(input.capturedDate || "").trim().slice(0, 40) ||
    new Date().toISOString().slice(0, 10);
  const publisher = String(input.publisher || "").trim().slice(0, 140);
  const now = new Date().toISOString();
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
    createdAt: now,
    updatedAt: now,
  };
}

export async function updateBrandSearchSnippet(
  projectId: string,
  brandId: string,
  snippetId: string,
  patch: Partial<SearchSnippetInput>,
  db: AppDb = getDb()
): Promise<SearchSnippetRecord | null> {
  const rows = await db
    .select()
    .from(brandSearchSnippets)
    .where(
      and(
        eq(brandSearchSnippets.id, snippetId),
        eq(brandSearchSnippets.projectId, projectId),
        eq(brandSearchSnippets.brandId, brandId)
      )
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
    throw new BrandingValidationError("INVALID_INPUT", "Search query cannot be empty.", 400);
  }
  if (!snippet) {
    throw new BrandingValidationError("INVALID_INPUT", "Snippet text cannot be empty.", 400);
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
  const now = new Date().toISOString();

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
    .where(eq(brandSearchSnippets.id, snippetId));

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
    createdAt: existing.createdAt,
    updatedAt: now,
  };
}

export async function deleteBrandSearchSnippet(
  projectId: string,
  brandId: string,
  snippetId: string,
  db: AppDb = getDb()
): Promise<boolean> {
  const rows = await db
    .select({ id: brandSearchSnippets.id })
    .from(brandSearchSnippets)
    .where(
      and(
        eq(brandSearchSnippets.id, snippetId),
        eq(brandSearchSnippets.projectId, projectId),
        eq(brandSearchSnippets.brandId, brandId)
      )
    )
    .limit(1);
  if (rows.length === 0) return false;

  await db.delete(brandSearchSnippets).where(eq(brandSearchSnippets.id, snippetId));
  return true;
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
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<BrandEvidenceBundle | null> {
  const ctx = await getBrandContext(projectId, brandId, db);
  if (!ctx) return null;

  const { project, brand } = ctx;
  const overrides = safeJsonParse<BrandOverrides>(brand.overridesJson, {});
  const effectiveStartUrl =
    sanitizeHttpUrl(overrides.entryUrl?.trim()) || `https://${brand.domain}/`;

  const currentProfile = await getBrandProfile(projectId, brandId, db);
  if (!currentProfile) return null;

  // Latest homepage messaging observation
  const msgRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.brandId, brandId),
        eq(observations.capability, "homepage_messaging")
      )
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(1);
  const msgObs = msgRows[0] || null;
  const msgVal = msgObs
    ? safeJsonParse<Partial<HomepageMessagingValue>>(msgObs.typedValueJson, {})
    : null;

  // Latest paid_ads advertiser_snapshot observation
  const adRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.brandId, brandId),
        eq(observations.capability, "paid_ads")
      )
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(10);

  let adsObs: typeof observations.$inferSelect | null = null;
  let adsVal: Partial<PaidAdsValue> | null = null;
  for (const row of adRows) {
    const parsed = safeJsonParse<Partial<PaidAdsValue>>(row.typedValueJson, {});
    if (parsed.mode === "advertiser_snapshot") {
      adsObs = row;
      adsVal = parsed;
      break;
    }
  }

  const brandOffers = (await listBrandOffers(projectId, brandId, db)) || [];
  const brandCaptures = (await listBrandManualCaptures(projectId, brandId, { db })) || [];
  const brandSnippets = (await listBrandSearchSnippets(projectId, brandId, db)) || [];

  const dedupedAds =
    adsObs && adsObs.status === "ok"
      ? deduplicateSampleAds(adsVal?.sampleAds)
      : [];

  const homepageEvidence = msgObs
    ? {
        observationId: msgObs.id,
        status: msgObs.status,
        fetchedAt: msgObs.fetchedAt,
        sourceUrl: sanitizeHttpUrl(msgVal?.sourceUrl || effectiveStartUrl),
        finalUrl: sanitizeHttpUrl(msgVal?.finalUrl || msgVal?.sourceUrl || effectiveStartUrl),
        title: msgVal?.title || null,
        metaDescription: msgVal?.metaDescription || null,
        h1Claims: Array.isArray(msgVal?.h1Claims) ? msgVal.h1Claims : [],
        filteredH2Claims: filterMeaningfulHeadings(msgVal?.h2Claims || [], 8),
        promoSnippets: Array.isArray(msgVal?.promoSnippets) ? msgVal.promoSnippets : [],
        contentHash: msgVal?.contentHash || null,
      }
    : null;

  const adsEvidence = adsObs
    ? {
        observationId: adsObs.id,
        status: adsObs.status,
        fetchedAt: adsObs.fetchedAt,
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

  // Strictly metadata only — never expose storedRelPath or internal disk paths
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
    adsCapturedAt: adsObs?.fetchedAt || "",
    adsSnapshotOk: adsObs?.status === "ok",
    adsTruncated: Boolean(adsObs?.status === "ok" && adsVal?.truncated),
    rawSavedAdCount:
      adsObs?.status === "ok"
        ? adsVal?.activeAdCount ?? adsVal?.adsReturned ?? 0
        : 0,
  });

  // Build citable evidence index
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
      capturedAt: ad.startDate || adsObs?.fetchedAt || "",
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

  // Deterministic snapshot fingerprint covering all brand evidence & lock state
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
    captures: sanitizedCaptures.map((c) => ({ id: c.id, createdAt: c.createdAt })),
    searchSnippets: brandSnippets.map((s) => ({ id: s.id, updatedAt: s.updatedAt })),
    lockedFields: [...currentProfile.lockedFields].sort(),
    profileUpdatedAt: currentProfile.updatedAt,
  };

  const snapshotFingerprint = crypto
    .createHash("sha256")
    .update(JSON.stringify(fingerprintBasis))
    .digest("hex")
    .slice(0, 32);

  const bundle: BrandEvidenceBundle = {
    schemaVersion: "1.0.0",
    exportedAt: new Date().toISOString(),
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

  // Defense-in-depth redaction guarantees zero secret material in exported JSON
  return redactDeep(bundle);
}

/* =========================================================================
 * Cited Branding Draft Proposals & Human Acceptance Gate
 * Dedicated lock-enforcing service — NEVER calls `saveBrandProfile`!
 * ========================================================================= */

export type BrandingDraftCitationField =
  | BrandProfileField
  | "reasonsToBelieve"
  | "showcaseItems";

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
  }
): BrandingDraftRecord {
  const proposed = safeJsonParse<BrandingDraftProposedPayload>(
    row.proposedFieldsJson,
    {}
  );
  const citations = safeJsonParse<BrandingDraftCitation[]>(row.citationsJson, []);
  const status =
    row.status === "accepted" || row.status === "rejected" ? row.status : "pending";

  const proposedFieldKeys = Object.keys(proposed.profileFields || {}) as BrandProfileField[];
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
    createdAt: row.createdAt,
    reviewedAt: row.reviewedAt,
    ...(liveContext
      ? {
          isStale: row.baseSnapshotFingerprint !== liveContext.currentFingerprint,
          conflictingLockedFields,
        }
      : {}),
  };
}

function buildAllowedEvidenceUrlsByRef(
  bundle: BrandEvidenceBundle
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
  allowedUrls?: Set<string>
): string {
  const trimmed = String(rawUrl || "").trim();
  // Allow internal capture file URL ONLY when citing a manual capture ref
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
      400
    );
  }
  if (allowedUrls && allowedUrls.size > 0 && !allowedUrls.has(safe)) {
    throw new BrandingValidationError(
      "INVALID_EVIDENCE_REF",
      `Citation URL "${safe}" does not match the referenced evidence "${evidenceEntry.ref}".`,
      400
    );
  }
  return safe;
}

export async function createBrandingDraftProposal(
  projectId: string,
  brandId: string,
  input: BrandingDraftInput,
  db: AppDb = getDb()
): Promise<BrandingDraftRecord | null> {
  const bundle = await buildBrandEvidenceBundle(projectId, brandId, db);
  if (!bundle) return null;

  const currentProfile = bundle.currentProfile;
  const lockedSet = new Set<BrandProfileField>(currentProfile.lockedFields);
  const evidenceByRef = new Map<string, EvidenceIndexEntry>(
    bundle.evidenceIndex.map((entry) => [entry.ref, entry])
  );
  const allowedUrlsByRef = buildAllowedEvidenceUrlsByRef(bundle);

  // 1. Normalize proposed profile fields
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
  const proposedFieldKeys = Object.keys(proposedProfileFields) as BrandProfileField[];

  // 2. STRICT Human-Lock Check — reject any draft targeting a human-locked field!
  const conflictingLocked = proposedFieldKeys.filter((f) => lockedSet.has(f));
  if (conflictingLocked.length > 0) {
    throw new BrandingValidationError(
      "LOCKED_FIELD_CONFLICT",
      `Draft rejected: cannot propose edits to human-locked field(s): ${conflictingLocked.join(", ")}.`,
      409,
      { lockedFields: conflictingLocked }
    );
  }

  // 3. STRICT Stale Snapshot Fingerprint Check
  const baseFp = String(input.baseSnapshotFingerprint || "").trim();
  if (!baseFp || baseFp !== bundle.snapshotFingerprint) {
    throw new BrandingValidationError(
      "STALE_DRAFT",
      "Draft rejected: baseSnapshotFingerprint is missing or stale relative to the brand's latest evidence snapshot. Export fresh evidence before proposing a draft.",
      409,
      {
        expectedFingerprint: bundle.snapshotFingerprint,
        receivedFingerprint: baseFp || null,
      }
    );
  }

  // 4. Validate proposed Reasons to Believe (every claim must have valid evidenceRef & URL)
  const validatedReasons: ReasonToBelieveItem[] = [];
  if (Array.isArray(input.proposedReasonsToBelieve)) {
    for (let i = 0; i < input.proposedReasonsToBelieve.length; i++) {
      const item = input.proposedReasonsToBelieve[i];
      const claim = String(item?.claim || "").replace(/\s+/g, " ").trim();
      const ref = String(item?.evidenceRef || "").trim();
      if (!claim) {
        throw new BrandingValidationError(
          "MISSING_CITATION",
          `Proposed Reason to Believe #${i + 1} is missing claim text.`,
          400
        );
      }
      const evidenceEntry = evidenceByRef.get(ref);
      if (!evidenceEntry) {
        throw new BrandingValidationError(
          "INVALID_EVIDENCE_REF",
          `Proposed Reason to Believe "${claim.slice(0, 50)}" references unknown or uncaptured evidenceRef "${ref}".`,
          400
        );
      }
      const safeUrl = validateEvidenceCitationUrl(
        item.sourceUrl,
        evidenceEntry,
        allowedUrlsByRef.get(ref)
      );
      const trimmedSourceLabel =
        item.sourceLabel !== undefined ? String(item.sourceLabel).trim() : "";
      if (item.sourceLabel !== undefined && !trimmedSourceLabel) {
        throw new BrandingValidationError(
          "INVALID_INPUT",
          `Proposed Reason to Believe #${i + 1} has an empty or whitespace-only sourceLabel.`,
          400
        );
      }
      validatedReasons.push({
        id: `draft-rtb-${i + 1}`,
        claim: claim.slice(0, 260),
        sourceLabel:
          (trimmedSourceLabel || evidenceEntry.label).slice(0, 100) ||
          evidenceEntry.label,
        sourceUrl: safeUrl,
        capturedAt:
          String(item.capturedAt || evidenceEntry.capturedAt).trim().slice(0, 64),
        evidenceRef: ref,
        inferred: Boolean(item.inferred),
      });
    }
  }

  // 5. Validate proposed Showcase Items (every item must have valid evidenceRef & URL)
  const validatedShowcase: VisualShowcaseItem[] = [];
  if (Array.isArray(input.proposedShowcaseItems)) {
    for (let i = 0; i < input.proposedShowcaseItems.length; i++) {
      const item = input.proposedShowcaseItems[i];
      const phrase = String(item?.signaturePhrase || "").trim();
      const takeaway = String(item?.takeaway || "").trim();
      const ref = String(item?.evidenceRef || "").trim();
      if (!phrase || !takeaway) {
        throw new BrandingValidationError(
          "MISSING_CITATION",
          `Proposed showcase item #${i + 1} requires both signaturePhrase and takeaway.`,
          400
        );
      }
      const evidenceEntry = evidenceByRef.get(ref);
      if (!evidenceEntry) {
        throw new BrandingValidationError(
          "INVALID_EVIDENCE_REF",
          `Proposed showcase item "${item?.title || i + 1}" references unknown evidenceRef "${ref}".`,
          400
        );
      }
      const safeUrl = validateEvidenceCitationUrl(
        item.sourceUrl,
        evidenceEntry,
        allowedUrlsByRef.get(ref)
      );
      const trimmedShowcaseLabel =
        item.sourceLabel !== undefined ? String(item.sourceLabel).trim() : "";
      if (item.sourceLabel !== undefined && !trimmedShowcaseLabel) {
        throw new BrandingValidationError(
          "INVALID_INPUT",
          `Proposed showcase item #${i + 1} has an empty or whitespace-only sourceLabel.`,
          400
        );
      }
      const rawImg = typeof item.imageUrl === "string" ? item.imageUrl.trim() : "";
      const safeImg =
        rawImg && rawImg.startsWith("/api/captures/")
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
        title: String(item.title || "Brand Visual").trim().slice(0, 100),
        imageUrl: safeImg,
        signaturePhrase: phrase.slice(0, 260),
        visualCue: String(item.visualCue || "").trim().slice(0, 260),
        takeaway: takeaway.slice(0, 320),
        inferred: item.inferred !== false,
        sourceLabel: (trimmedShowcaseLabel || evidenceEntry.label).slice(0, 100),
        sourceUrl: safeUrl,
        capturedAt:
          String(item.capturedAt || evidenceEntry.capturedAt).trim().slice(0, 64),
        evidenceRef: ref,
      });
    }
  }

  // Must propose at least one actual update
  if (
    proposedFieldKeys.length === 0 &&
    validatedReasons.length === 0 &&
    validatedShowcase.length === 0
  ) {
    throw new BrandingValidationError(
      "EMPTY_DRAFT",
      "Draft must propose at least one unlocked profile field, Reason to Believe, or showcase item.",
      400
    );
  }

  // 6. Validate all citations & ensure EVERY proposed profile field is backed by >=1 valid citation
  if (!Array.isArray(input.citations)) {
    throw new BrandingValidationError(
      "MISSING_CITATION",
      "Draft must include a `citations` array backing every proposed claim.",
      400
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
        400
      );
    }
    const ref = String(rawCit.evidenceRef || "").trim();
    const evidenceEntry = evidenceByRef.get(ref);
    if (!evidenceEntry) {
      throw new BrandingValidationError(
        "INVALID_EVIDENCE_REF",
        `Citation for "${field}" references unknown evidenceRef "${ref}" (not present in this brand's evidence bundle).`,
        400
      );
    }
    const safeUrl = validateEvidenceCitationUrl(
      rawCit.url,
      evidenceEntry,
      allowedUrlsByRef.get(ref)
    );
    const trimmedLabel = String(rawCit.label ?? "").trim();
    if (!trimmedLabel) {
      throw new BrandingValidationError(
        "INVALID_INPUT",
        `Citation for "${field}" must have a non-empty label.`,
        400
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

  const uncitedFields = proposedFieldKeys.filter((f) => !citedProfileFields.has(f));
  if (uncitedFields.length > 0) {
    throw new BrandingValidationError(
      "MISSING_CITATION",
      `Draft rejected: proposed field(s) lack valid source citations: ${uncitedFields.join(", ")}.`,
      400,
      { uncitedFields }
    );
  }

  // 7. Save ONLY as Pending Draft (NEVER updates brand_profiles until human accepts!)
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const proposedPayload: BrandingDraftProposedPayload = {
    ...(proposedFieldKeys.length > 0 ? { profileFields: proposedProfileFields } : {}),
    ...(validatedReasons.length > 0 ? { reasonsToBelieve: validatedReasons } : {}),
    ...(validatedShowcase.length > 0 ? { showcaseItems: validatedShowcase } : {}),
  };

  const sourceAgent =
    String(input.sourceAgent || "External Agent").trim().slice(0, 120) ||
    "External Agent";
  const notes = String(input.notes || "").trim().slice(0, 1000);

  await db.insert(brandingDrafts).values({
    id,
    projectId,
    brandId,
    status: "pending",
    sourceAgent,
    baseSnapshotFingerprint: baseFp,
    proposedFieldsJson: JSON.stringify(proposedPayload),
    citationsJson: JSON.stringify(validatedCitations),
    notes,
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
    createdAt: now,
    reviewedAt: null,
    isStale: false,
    conflictingLockedFields: [],
  };
}

export async function listBrandBrandingDrafts(
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<BrandingDraftRecord[] | null> {
  const bundle = await buildBrandEvidenceBundle(projectId, brandId, db);
  if (!bundle) return null;

  const rows = await db
    .select()
    .from(brandingDrafts)
    .where(
      and(
        eq(brandingDrafts.projectId, projectId),
        eq(brandingDrafts.brandId, brandId)
      )
    )
    .orderBy(desc(brandingDrafts.createdAt))
    .limit(20);

  return rows.map((row) =>
    hydrateDraftRow(row, {
      currentFingerprint: bundle.snapshotFingerprint,
      lockedFields: bundle.currentProfile.lockedFields,
    })
  );
}

/**
 * Explicit Human Acceptance Gate:
 * Re-verifies human locks and snapshot freshness, then applies ONLY unlocked proposed
 * fields directly to `brand_profiles` (dedicated lock-enforcing path — NEVER calls
 * `saveBrandProfile`, and NEVER locks agent-accepted fields).
 */
export async function acceptBrandingDraftProposal(
  projectId: string,
  brandId: string,
  draftId: string,
  db: AppDb = getDb()
): Promise<{ draft: BrandingDraftRecord; profile: BrandProfileRecord } | null> {
  const bundle = await buildBrandEvidenceBundle(projectId, brandId, db);
  if (!bundle) return null;

  const rows = await db
    .select()
    .from(brandingDrafts)
    .where(
      and(
        eq(brandingDrafts.id, draftId),
        eq(brandingDrafts.projectId, projectId),
        eq(brandingDrafts.brandId, brandId)
      )
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new BrandingValidationError(
      "DRAFT_NOT_FOUND",
      "Branding draft not found.",
      404
    );
  }
  if (row.status !== "pending") {
    throw new BrandingValidationError(
      "DRAFT_ALREADY_REVIEWED",
      `Draft has already been ${row.status}.`,
      409
    );
  }

  const draft = hydrateDraftRow(row);
  const existing = bundle.currentProfile;
  const lockedSet = new Set<BrandProfileField>(existing.lockedFields);
  const proposedFields = draft.proposed.profileFields || {};
  const proposedFieldKeys = Object.keys(proposedFields) as BrandProfileField[];

  // Re-verify human locks before writing!
  const conflictingLocked = proposedFieldKeys.filter((f) => lockedSet.has(f));
  if (conflictingLocked.length > 0) {
    throw new BrandingValidationError(
      "LOCKED_FIELD_CONFLICT",
      `Cannot accept draft: field(s) ${conflictingLocked.join(", ")} are currently human-locked.`,
      409,
      { lockedFields: conflictingLocked }
    );
  }

  // Re-verify snapshot freshness before writing!
  if (draft.baseSnapshotFingerprint !== bundle.snapshotFingerprint) {
    throw new BrandingValidationError(
      "STALE_DRAFT",
      "Cannot accept stale draft: brand evidence or profile changed since this draft was generated. Re-export fresh evidence and re-propose.",
      409
    );
  }

  // Apply ONLY unlocked proposed fields — strictly preserving all locked fields verbatim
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
    if (typeof val === "string" && val.trim().length > 0 && !lockedSet.has(field)) {
      nextValues[field] = val.trim().slice(0, 3000);
      appliedFields.add(field);
    }
  }

  // Merge citations into draftSources (keep existing sources for untouched/locked fields)
  const retainedSources = existing.draftSources.filter(
    (s) => !appliedFields.has(s.field)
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
    draft.proposed.reasonsToBelieve && draft.proposed.reasonsToBelieve.length > 0
      ? sanitizeReasonsToBelieve(draft.proposed.reasonsToBelieve)
      : existing.reasonsToBelieve;

  const nextShowcase =
    draft.proposed.showcaseItems && draft.proposed.showcaseItems.length > 0
      ? sanitizeShowcaseItems(draft.proposed.showcaseItems)
      : existing.showcaseItems;

  const now = new Date().toISOString();

  // Direct lock-enforcing upsert into brand_profiles (does NOT auto-lock agent fields)
  await db
    .insert(brandProfiles)
    .values({
      brandId,
      targetAudience: nextValues.targetAudience,
      valueProposition: nextValues.valueProposition,
      toneOfVoice: nextValues.toneOfVoice,
      visualGuidelines: nextValues.visualGuidelines,
      editorialNotes: nextValues.editorialNotes,
      lockedFieldsJson: JSON.stringify(existing.lockedFields),
      draftSourcesJson: JSON.stringify(mergedSources),
      reasonsToBelieveJson: JSON.stringify(nextReasons),
      showcaseItemsJson: JSON.stringify(nextShowcase),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: brandProfiles.brandId,
      set: {
        targetAudience: nextValues.targetAudience,
        valueProposition: nextValues.valueProposition,
        toneOfVoice: nextValues.toneOfVoice,
        visualGuidelines: nextValues.visualGuidelines,
        editorialNotes: nextValues.editorialNotes,
        draftSourcesJson: JSON.stringify(mergedSources),
        reasonsToBelieveJson: JSON.stringify(nextReasons),
        showcaseItemsJson: JSON.stringify(nextShowcase),
        updatedAt: now,
      },
    });

  await db
    .update(brandingDrafts)
    .set({ status: "accepted", reviewedAt: now })
    .where(eq(brandingDrafts.id, draftId));

  const updatedProfile: BrandProfileRecord = {
    brandId,
    ...nextValues,
    lockedFields: existing.lockedFields,
    draftSources: mergedSources,
    reasonsToBelieve: nextReasons,
    showcaseItems: nextShowcase,
    updatedAt: now,
  };

  return {
    draft: {
      ...draft,
      status: "accepted",
      reviewedAt: now,
      isStale: false,
      conflictingLockedFields: [],
    },
    profile: updatedProfile,
  };
}

export async function rejectBrandingDraftProposal(
  projectId: string,
  brandId: string,
  draftId: string,
  db: AppDb = getDb()
): Promise<BrandingDraftRecord | null> {
  const ctx = await getBrandContext(projectId, brandId, db);
  if (!ctx) return null;

  const rows = await db
    .select()
    .from(brandingDrafts)
    .where(
      and(
        eq(brandingDrafts.id, draftId),
        eq(brandingDrafts.projectId, projectId),
        eq(brandingDrafts.brandId, brandId)
      )
    )
    .limit(1);
  const row = rows[0];
  if (!row) {
    throw new BrandingValidationError(
      "DRAFT_NOT_FOUND",
      "Branding draft not found.",
      404
    );
  }
  if (row.status !== "pending") {
    throw new BrandingValidationError(
      "DRAFT_ALREADY_REVIEWED",
      `Draft has already been ${row.status}.`,
      409
    );
  }

  const now = new Date().toISOString();
  await db
    .update(brandingDrafts)
    .set({ status: "rejected", reviewedAt: now })
    .where(eq(brandingDrafts.id, draftId));

  return {
    ...hydrateDraftRow(row),
    status: "rejected",
    reviewedAt: now,
  };
}
