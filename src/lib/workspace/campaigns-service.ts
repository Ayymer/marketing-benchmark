import crypto from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import {
  campaigns,
  observations,
  offerCampaigns,
  offers,
  projectBrands,
} from "@/db/schema";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import type {
  EuDemographics,
  EuTargetSummary,
  PaidAdsValue,
} from "../types";
import { safeJsonParse } from "../utils";

export type CampaignLockableField =
  | "name"
  | "status"
  | "objective"
  | "targetAudience"
  | "keyMessage"
  | "ctaText"
  | "landingUrl"
  | "startDate"
  | "endDate"
  | "estimatedReach";

export const CAMPAIGN_LOCKABLE_FIELDS: CampaignLockableField[] = [
  "name",
  "status",
  "objective",
  "targetAudience",
  "keyMessage",
  "ctaText",
  "landingUrl",
  "startDate",
  "endDate",
  "estimatedReach",
];

export interface CampaignAdCard {
  adArchiveId: string | null;
  headline: string | null;
  body: string | null;
  ctaText: string | null;
  platforms: string[];
  startDate: string | null;
  snapshotUrl: string | null;
  displayFormat?: string | null;
  collationId?: string | null;
  collationCount?: number | null;
  imageUrls?: string[];
  videoPreviewUrl?: string | null;
  landingUrl?: string | null;
  impressionRank?: number | null;
  isEuDsaEligible?: boolean | null;
  euTotalReach?: number | null;
  euTargetSummary?: EuTargetSummary | null;
  euDemographics?: EuDemographics | null;
}

export interface LinkedOfferBadge {
  id: string;
  title: string;
  status: string;
}

export interface CampaignRecord {
  id: string;
  brandId: string;
  name: string;
  status: "active" | "draft" | "paused" | "ended";
  objective: string;
  targetAudience: string;
  keyMessage: string;
  ctaText: string;
  landingUrl: string | null;
  startDate: string | null;
  endDate: string | null;
  estimatedReach: string | null;
  sourceType: "manual" | "treg_meta_ads" | "hybrid";
  ads: CampaignAdCard[];
  lockedFields: CampaignLockableField[];
  linkedOffers: LinkedOfferBadge[];
  createdAt: string;
  updatedAt: string;
}

export interface GroupedCampaignDraft {
  groupKey: string;
  name: string;
  objective: string;
  targetAudience: string;
  keyMessage: string;
  ctaText: string;
  landingUrl: string | null;
  startDate: string | null;
  ads: CampaignAdCard[];
}

export interface GroupAdsResult {
  createdCount: number;
  updatedCount: number;
  totalAdsGrouped: number;
  hadImportedAds: boolean;
  campaigns: CampaignRecord[];
}

function normalizeOptionalUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new Error(
      "Landing URL must be a valid http:// or https:// web address without embedded credentials."
    );
  }
  return safe;
}

function sanitizeEuTargetSummary(raw: unknown): EuTargetSummary | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const locations = Array.isArray(obj.locations)
    ? obj.locations
        .filter((l): l is string => typeof l === "string" && Boolean(l.trim()))
        .map((l) => l.trim().slice(0, 80))
        .slice(0, 30)
    : [];
  const ageMin =
    typeof obj.ageMin === "number" && Number.isFinite(obj.ageMin)
      ? Math.max(13, Math.min(100, Math.round(obj.ageMin)))
      : null;
  const ageMax =
    typeof obj.ageMax === "number" && Number.isFinite(obj.ageMax)
      ? Math.max(13, Math.min(100, Math.round(obj.ageMax)))
      : null;
  const gender =
    typeof obj.gender === "string" && obj.gender.trim()
      ? obj.gender.trim().slice(0, 40)
      : null;
  const payer =
    typeof obj.payer === "string" && obj.payer.trim()
      ? obj.payer.trim().slice(0, 140)
      : null;
  if (
    locations.length === 0 &&
    ageMin === null &&
    ageMax === null &&
    gender === null &&
    payer === null
  ) {
    return null;
  }
  return { locations, ageMin, ageMax, gender, payer };
}

function sanitizeEuDemographics(raw: unknown): EuDemographics | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const breakdown = Array.isArray(obj.breakdown)
    ? obj.breakdown
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item) && typeof item === "object" && !Array.isArray(item)
        )
        .map((item) => ({
          ageRange: typeof item.ageRange === "string" ? item.ageRange.slice(0, 30) : "Unknown",
          male:
            typeof item.male === "number" && Number.isFinite(item.male)
              ? Math.max(0, Math.round(item.male))
              : 0,
          female:
            typeof item.female === "number" && Number.isFinite(item.female)
              ? Math.max(0, Math.round(item.female))
              : 0,
          unknown:
            typeof item.unknown === "number" && Number.isFinite(item.unknown)
              ? Math.max(0, Math.round(item.unknown))
              : 0,
          total:
            typeof item.total === "number" && Number.isFinite(item.total)
              ? Math.max(0, Math.round(item.total))
              : 0,
        }))
        .slice(0, 20)
    : [];

  const summary =
    typeof obj.summary === "string" && obj.summary.trim()
      ? obj.summary.trim().slice(0, 160)
      : null;
  const pct = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v)
      ? Math.max(0, Math.min(100, Math.round(v)))
      : null;

  if (!summary && breakdown.length === 0) return null;
  return {
    summary,
    malePct: pct(obj.malePct),
    femalePct: pct(obj.femalePct),
    unknownPct: pct(obj.unknownPct),
    topAgeRange:
      typeof obj.topAgeRange === "string" && obj.topAgeRange.trim()
        ? obj.topAgeRange.trim().slice(0, 30)
        : null,
    topAgePct: pct(obj.topAgePct),
    breakdown,
  };
}

export function sanitizeAdsArray(raw: unknown): CampaignAdCard[] {
  if (!Array.isArray(raw)) return [];
  const out: CampaignAdCard[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const card: CampaignAdCard = {
      adArchiveId: typeof obj.adArchiveId === "string" ? obj.adArchiveId : null,
      headline: typeof obj.headline === "string" ? obj.headline.slice(0, 160) : null,
      body: typeof obj.body === "string" ? obj.body.slice(0, 320) : null,
      ctaText: typeof obj.ctaText === "string" ? obj.ctaText.slice(0, 80) : null,
      platforms: Array.isArray(obj.platforms)
        ? obj.platforms.filter((p): p is string => typeof p === "string")
        : [],
      startDate: typeof obj.startDate === "string" ? obj.startDate : null,
      snapshotUrl: sanitizeHttpUrl(
        typeof obj.snapshotUrl === "string" ? obj.snapshotUrl : null
      ),
    };

    if (typeof obj.displayFormat === "string" && obj.displayFormat.trim()) {
      card.displayFormat = obj.displayFormat.trim().slice(0, 40);
    }
    if (typeof obj.collationId === "string" && obj.collationId.trim()) {
      card.collationId = obj.collationId.trim().slice(0, 80);
    }
    if (
      typeof obj.collationCount === "number" &&
      Number.isFinite(obj.collationCount) &&
      obj.collationCount > 0
    ) {
      card.collationCount = Math.round(obj.collationCount);
    }
    if (Array.isArray(obj.imageUrls)) {
      const safeImgs = [
        ...new Set(
          obj.imageUrls
            .map((u) => sanitizeHttpUrl(typeof u === "string" ? u : null))
            .filter((u): u is string => Boolean(u))
        ),
      ].slice(0, 8);
      if (safeImgs.length > 0) card.imageUrls = safeImgs;
    }
    const safeVideo = sanitizeHttpUrl(
      typeof obj.videoPreviewUrl === "string" ? obj.videoPreviewUrl : null
    );
    if (safeVideo) card.videoPreviewUrl = safeVideo;

    const safeLanding = sanitizeHttpUrl(
      typeof obj.landingUrl === "string" ? obj.landingUrl : null
    );
    if (safeLanding) card.landingUrl = safeLanding;

    if (
      typeof obj.impressionRank === "number" &&
      Number.isFinite(obj.impressionRank) &&
      obj.impressionRank > 0
    ) {
      card.impressionRank = Math.round(obj.impressionRank);
    }
    if (typeof obj.isEuDsaEligible === "boolean") {
      card.isEuDsaEligible = obj.isEuDsaEligible;
    }
    if (
      typeof obj.euTotalReach === "number" &&
      Number.isFinite(obj.euTotalReach) &&
      obj.euTotalReach >= 0
    ) {
      card.euTotalReach = Math.round(obj.euTotalReach);
    }
    const safeTarget = sanitizeEuTargetSummary(obj.euTargetSummary);
    if (safeTarget) card.euTargetSummary = safeTarget;

    const safeDemo = sanitizeEuDemographics(obj.euDemographics);
    if (safeDemo) card.euDemographics = safeDemo;

    out.push(card);
  }
  return out;
}

function sanitizeLockedFields(raw: unknown): CampaignLockableField[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(CAMPAIGN_LOCKABLE_FIELDS);
  const out: CampaignLockableField[] = [];
  for (const item of raw) {
    if (
      typeof item === "string" &&
      allowed.has(item) &&
      !out.includes(item as CampaignLockableField)
    ) {
      out.push(item as CampaignLockableField);
    }
  }
  return out;
}

async function assertBrandBelongsToProject(
  projectId: string,
  brandId: string,
  db: AppDb
): Promise<boolean> {
  const rows = await db
    .select({ id: projectBrands.id })
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  return rows.length > 0;
}

async function hydrateCampaignsWithOffers(
  rows: Array<typeof campaigns.$inferSelect>,
  db: AppDb
): Promise<CampaignRecord[]> {
  if (rows.length === 0) return [];
  const campaignIds = rows.map((c) => c.id);
  const linkRows = await db
    .select({
      campaignId: offerCampaigns.campaignId,
      offerId: offers.id,
      offerTitle: offers.title,
      offerStatus: offers.status,
    })
    .from(offerCampaigns)
    .innerJoin(offers, eq(offers.id, offerCampaigns.offerId))
    .where(inArray(offerCampaigns.campaignId, campaignIds));

  const linksByCampaign = new Map<string, LinkedOfferBadge[]>();
  for (const row of linkRows) {
    const arr = linksByCampaign.get(row.campaignId) || [];
    arr.push({
      id: row.offerId,
      title: row.offerTitle,
      status: row.offerStatus,
    });
    linksByCampaign.set(row.campaignId, arr);
  }

  return rows.map((row) => ({
    id: row.id,
    brandId: row.brandId,
    name: row.name,
    status:
      row.status === "draft" || row.status === "paused" || row.status === "ended"
        ? row.status
        : "active",
    objective: row.objective,
    targetAudience: row.targetAudience,
    keyMessage: row.keyMessage,
    ctaText: row.ctaText,
    landingUrl: row.landingUrl,
    startDate: row.startDate,
    endDate: row.endDate,
    estimatedReach: row.estimatedReach,
    sourceType:
      row.sourceType === "treg_meta_ads" || row.sourceType === "hybrid"
        ? row.sourceType
        : "manual",
    ads: sanitizeAdsArray(safeJsonParse(row.adsJson, [])),
    lockedFields: sanitizeLockedFields(safeJsonParse(row.lockedFieldsJson, [])),
    linkedOffers: (linksByCampaign.get(row.id) || []).sort((a, b) =>
      a.title.localeCompare(b.title)
    ),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

async function setCampaignOfferLinks(
  brandId: string,
  campaignId: string,
  offerIds: string[],
  db: AppDb
): Promise<void> {
  const uniqueIds = [...new Set(offerIds.map((s) => s.trim()).filter(Boolean))];
  const validOffers =
    uniqueIds.length > 0
      ? await db
          .select({ id: offers.id })
          .from(offers)
          .where(and(eq(offers.brandId, brandId), inArray(offers.id, uniqueIds)))
      : [];

  db.transaction((tx) => {
    tx.delete(offerCampaigns)
      .where(eq(offerCampaigns.campaignId, campaignId))
      .run();
    for (const o of validOffers) {
      tx.insert(offerCampaigns)
        .values({ offerId: o.id, campaignId })
        .onConflictDoNothing()
        .run();
    }
  });
}

export async function listBrandCampaigns(
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<CampaignRecord[] | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const rows = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.brandId, brandId))
    .orderBy(desc(campaigns.updatedAt));
  return hydrateCampaignsWithOffers(rows, db);
}

export interface CreateCampaignInput {
  name: string;
  status?: "active" | "draft" | "paused" | "ended";
  objective?: string;
  targetAudience?: string;
  keyMessage?: string;
  ctaText?: string;
  landingUrl?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  estimatedReach?: string | null;
  sourceType?: "manual" | "treg_meta_ads" | "hybrid";
  ads?: CampaignAdCard[];
  offerIds?: string[];
}

export async function createBrandCampaign(
  projectId: string,
  brandId: string,
  input: CreateCampaignInput,
  db: AppDb = getDb()
): Promise<CampaignRecord | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const name = String(input.name || "").trim();
  if (!name) {
    throw new Error("Campaign name is required.");
  }

  const landingUrl = normalizeOptionalUrl(input.landingUrl);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const safeAds = sanitizeAdsArray(input.ads || []);

  // Human-created campaigns lock their explicitly provided core fields by default
  const initialLocked: CampaignLockableField[] =
    input.sourceType === "treg_meta_ads" ? [] : ["name"];

  await db.insert(campaigns).values({
    id,
    brandId,
    name: name.slice(0, 160),
    status:
      input.status === "draft" ||
      input.status === "paused" ||
      input.status === "ended"
        ? input.status
        : "active",
    objective: String(input.objective || "").trim().slice(0, 160),
    targetAudience: String(input.targetAudience || "").trim().slice(0, 400),
    keyMessage: String(input.keyMessage || "").trim().slice(0, 600),
    ctaText: String(input.ctaText || "").trim().slice(0, 80),
    landingUrl,
    startDate: input.startDate ? String(input.startDate).trim().slice(0, 40) : null,
    endDate: input.endDate ? String(input.endDate).trim().slice(0, 40) : null,
    estimatedReach: input.estimatedReach
      ? String(input.estimatedReach).trim().slice(0, 80)
      : null,
    sourceType:
      input.sourceType === "treg_meta_ads" || input.sourceType === "hybrid"
        ? input.sourceType
        : "manual",
    adsJson: JSON.stringify(safeAds),
    lockedFieldsJson: JSON.stringify(initialLocked),
    createdAt: now,
    updatedAt: now,
  });

  if (Array.isArray(input.offerIds) && input.offerIds.length > 0) {
    await setCampaignOfferLinks(brandId, id, input.offerIds, db);
  }

  const created = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, id))
    .limit(1);
  const hydrated = await hydrateCampaignsWithOffers(created, db);
  return hydrated[0] || null;
}

export interface UpdateCampaignInput {
  name?: string;
  status?: "active" | "draft" | "paused" | "ended";
  objective?: string;
  targetAudience?: string;
  keyMessage?: string;
  ctaText?: string;
  landingUrl?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  estimatedReach?: string | null;
  lockedFields?: CampaignLockableField[];
  autoLockEditedFields?: boolean;
  offerIds?: string[];
  linkOfferId?: string;
  unlinkOfferId?: string;
}

export async function updateBrandCampaign(
  projectId: string,
  brandId: string,
  campaignId: string,
  patch: UpdateCampaignInput,
  db: AppDb = getDb()
): Promise<CampaignRecord | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const rows = await db
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.brandId, brandId)))
    .limit(1);
  const existing = rows[0];
  if (!existing) return null;

  const nextName =
    patch.name !== undefined ? String(patch.name).trim() : existing.name;
  if (!nextName) {
    throw new Error("Campaign name cannot be empty.");
  }

  const nextLandingUrl =
    patch.landingUrl !== undefined
      ? normalizeOptionalUrl(patch.landingUrl)
      : existing.landingUrl;

  const nextValues = {
    name: nextName.slice(0, 160),
    status:
      patch.status === "active" ||
      patch.status === "draft" ||
      patch.status === "paused" ||
      patch.status === "ended"
        ? patch.status
        : existing.status,
    objective:
      patch.objective !== undefined
        ? String(patch.objective).trim().slice(0, 160)
        : existing.objective,
    targetAudience:
      patch.targetAudience !== undefined
        ? String(patch.targetAudience).trim().slice(0, 400)
        : existing.targetAudience,
    keyMessage:
      patch.keyMessage !== undefined
        ? String(patch.keyMessage).trim().slice(0, 600)
        : existing.keyMessage,
    ctaText:
      patch.ctaText !== undefined
        ? String(patch.ctaText).trim().slice(0, 80)
        : existing.ctaText,
    landingUrl: nextLandingUrl,
    startDate:
      patch.startDate !== undefined
        ? patch.startDate
          ? String(patch.startDate).trim().slice(0, 40)
          : null
        : existing.startDate,
    endDate:
      patch.endDate !== undefined
        ? patch.endDate
          ? String(patch.endDate).trim().slice(0, 40)
          : null
        : existing.endDate,
    estimatedReach:
      patch.estimatedReach !== undefined
        ? patch.estimatedReach
          ? String(patch.estimatedReach).trim().slice(0, 80)
          : null
        : existing.estimatedReach,
  };

  const existingLocked = sanitizeLockedFields(
    safeJsonParse(existing.lockedFieldsJson, [])
  );
  const lockedSet = new Set<CampaignLockableField>(
    patch.lockedFields !== undefined
      ? sanitizeLockedFields(patch.lockedFields)
      : existingLocked
  );

  if (patch.autoLockEditedFields !== false) {
    const fieldMap: Array<[CampaignLockableField, unknown, unknown]> = [
      ["name", nextValues.name, existing.name],
      ["status", nextValues.status, existing.status],
      ["objective", nextValues.objective, existing.objective],
      ["targetAudience", nextValues.targetAudience, existing.targetAudience],
      ["keyMessage", nextValues.keyMessage, existing.keyMessage],
      ["ctaText", nextValues.ctaText, existing.ctaText],
      ["landingUrl", nextValues.landingUrl, existing.landingUrl],
      ["startDate", nextValues.startDate, existing.startDate],
      ["endDate", nextValues.endDate, existing.endDate],
      ["estimatedReach", nextValues.estimatedReach, existing.estimatedReach],
    ];
    for (const [key, nextVal, prevVal] of fieldMap) {
      if (patch[key] !== undefined && nextVal !== prevVal) {
        lockedSet.add(key);
      }
    }
  }

  const now = new Date().toISOString();
  await db
    .update(campaigns)
    .set({
      ...nextValues,
      lockedFieldsJson: JSON.stringify([...lockedSet]),
      updatedAt: now,
    })
    .where(eq(campaigns.id, campaignId));

  if (Array.isArray(patch.offerIds)) {
    await setCampaignOfferLinks(brandId, campaignId, patch.offerIds, db);
  } else {
    if (patch.linkOfferId) {
      const targetOffer = await db
        .select({ id: offers.id })
        .from(offers)
        .where(and(eq(offers.id, patch.linkOfferId), eq(offers.brandId, brandId)))
        .limit(1);
      if (targetOffer[0]) {
        await db
          .insert(offerCampaigns)
          .values({ offerId: targetOffer[0].id, campaignId })
          .onConflictDoNothing();
      }
    }
    if (patch.unlinkOfferId) {
      await db
        .delete(offerCampaigns)
        .where(
          and(
            eq(offerCampaigns.offerId, patch.unlinkOfferId),
            eq(offerCampaigns.campaignId, campaignId)
          )
        );
    }
  }

  const updated = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.id, campaignId))
    .limit(1);
  const hydrated = await hydrateCampaignsWithOffers(updated, db);
  return hydrated[0] || null;
}

export async function deleteBrandCampaign(
  projectId: string,
  brandId: string,
  campaignId: string,
  db: AppDb = getDb()
): Promise<boolean> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return false;
  }
  const existing = await db
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.brandId, brandId)))
    .limit(1);
  if (existing.length === 0) return false;
  await db.delete(campaigns).where(eq(campaigns.id, campaignId));
  return true;
}

/* =========================================================================
 * Deterministic Rule-First Grouping of Imported Meta Ads into Campaign Folders
 * ========================================================================= */

function normalizeLandingKey(url: string | null | undefined): string | null {
  const safe = sanitizeHttpUrl(url);
  if (!safe) return null;
  try {
    const parsed = new URL(safe);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    // Ignore generic Meta Ad Library individual ad permalink URLs
    if (
      (host === "facebook.com" || host === "m.facebook.com") &&
      parsed.pathname.toLowerCase().startsWith("/ads/library")
    ) {
      return null;
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "").toLowerCase() || "/";
    return `${host}${cleanPath}`;
  } catch {
    return null;
  }
}

function derivePromoKeywordTheme(text: string): {
  key: string;
  name: string;
  objective: string;
  audience: string;
} | null {
  const lower = text.toLowerCase();
  if (/pink\s*weekend/i.test(lower)) {
    return {
      key: "promo:pink_weekend",
      name: "Pink Weekend Promo",
      objective: "Limited-time acquisition burst",
      audience: "New account prospects",
    };
  }
  if (
    /\b(offert|offerts|bienvenue|bonus|prime|cashback|parrainage|jusqu'à\s*\d+\s*€|\d+\s*€\s*offerts?)\b/i.test(
      lower
    )
  ) {
    return {
      key: "promo:welcome_bonus",
      name: "Welcome Bonus & Cashback",
      objective: "New customer acquisition",
      audience: "Switchers & new online banking prospects",
    };
  }
  if (
    /\b(voyage|voyageur|voyageurs|étranger|devises|fx|sans frais à l'étranger|travel|ultim|metal)\b/i.test(
      lower
    )
  ) {
    return {
      key: "promo:travel_cards",
      name: "Travel & International Cards",
      objective: "Card acquisition & international usage",
      audience: "Frequent travelers & international spenders",
    };
  }
  if (
    /\b(épargne|epargne|livret|bourse|pea|assurance\s*vie|invest|placement|trading)\b/i.test(
      lower
    )
  ) {
    return {
      key: "promo:savings_investing",
      name: "Savings & Investing",
      objective: "Deposit & investment growth",
      audience: "Savers & retail investors",
    };
  }
  if (/\b(crédit|credit|prêt|pret|immobilier|conso|rachat)\b/i.test(lower)) {
    return {
      key: "promo:credit_lending",
      name: "Credit & Lending",
      objective: "Loan origination",
      audience: "Borrowers & home buyers",
    };
  }
  if (/\b(pro|entreprise|indépendant|business|freelance)\b/i.test(lower)) {
    return {
      key: "promo:pro_business",
      name: "Business & Pro Accounts",
      objective: "SME / freelancer acquisition",
      audience: "Freelancers & small businesses",
    };
  }
  return null;
}

function normalizeHeadlineClusterKey(headline: string | null | undefined): string {
  const cleaned = String(headline || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "general_brand_ads";
  return cleaned.split(" ").slice(0, 5).join("_");
}

function titleFromLandingKey(landingKey: string): string {
  if (landingKey.startsWith("play.google.com/")) {
    return "App Acquisition (Android)";
  }
  if (landingKey.startsWith("apps.apple.com/") || landingKey.startsWith("itunes.apple.com/")) {
    return "App Acquisition (iOS)";
  }
  const parts = landingKey.split("/").filter(Boolean);
  const lastSegment = parts[parts.length - 1] || landingKey;
  const cleaned = lastSegment
    .replace(/\.(html|php|aspx)$/i, "")
    .replace(/[-_]+/g, " ")
    .trim();
  if (!cleaned) return `Landing: ${landingKey}`;
  return cleaned
    .split(" ")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ")
    .slice(0, 80);
}

/**
 * Pure deterministic rule-first grouping of Meta Ad Library creatives into Campaign Folder drafts.
 * Precedence:
 * 1. Non-Meta normalized landing URL (`landingUrl` / non-ad-library `snapshotUrl`)
 * 2. Recognized promo/theme keywords (Welcome Bonus, Travel & Cards, Savings, Pink Weekend, etc.)
 * 3. Normalized headline cluster (fallback: "General Brand Ads")
 */
export function clusterAdsIntoCampaignDrafts(
  ads: CampaignAdCard[]
): GroupedCampaignDraft[] {
  const groups = new Map<
    string,
    {
      name: string;
      objective: string;
      targetAudience: string;
      landingUrl: string | null;
      ads: CampaignAdCard[];
    }
  >();

  for (const ad of ads) {
    const rawLandingCandidate = ad.landingUrl || ad.snapshotUrl;
    const landingKey = normalizeLandingKey(rawLandingCandidate);
    const combinedText = `${ad.headline || ""} ${ad.body || ""}`.trim();
    const theme = derivePromoKeywordTheme(combinedText);

    let groupKey: string;
    let defaultName: string;
    let defaultObjective = "Brand & acquisition";
    let defaultAudience = "";

    if (landingKey) {
      groupKey = `url:${landingKey}`;
      defaultName = theme?.name || titleFromLandingKey(landingKey);
      if (theme) {
        defaultObjective = theme.objective;
        defaultAudience = theme.audience;
      }
    } else if (theme) {
      groupKey = theme.key;
      defaultName = theme.name;
      defaultObjective = theme.objective;
      defaultAudience = theme.audience;
    } else {
      const hlKey = normalizeHeadlineClusterKey(ad.headline || ad.body);
      groupKey = `hl:${hlKey}`;
      defaultName =
        (ad.headline && ad.headline.trim().slice(0, 70)) || "General Brand Ads";
    }

    let bucket = groups.get(groupKey);
    if (!bucket) {
      bucket = {
        name: defaultName,
        objective: defaultObjective,
        targetAudience: defaultAudience,
        landingUrl: landingKey ? sanitizeHttpUrl(rawLandingCandidate) : null,
        ads: [],
      };
      groups.set(groupKey, bucket);
    }
    bucket.ads.push(ad);
  }

  const drafts: GroupedCampaignDraft[] = [];
  for (const [groupKey, bucket] of groups.entries()) {
    const firstHeadline = bucket.ads.find((a) => a.headline)?.headline || "";
    const firstBody = bucket.ads.find((a) => a.body)?.body || "";
    const keyMessage = [firstHeadline, firstBody].filter(Boolean).join(" — ").slice(0, 400);
    const ctaText = bucket.ads.find((a) => a.ctaText)?.ctaText || "";
    const validDates = bucket.ads
      .map((a) => a.startDate)
      .filter((d): d is string => Boolean(d))
      .sort();
    const earliestStart = validDates[0] || null;

    drafts.push({
      groupKey,
      name: bucket.name,
      objective: bucket.objective,
      targetAudience: bucket.targetAudience,
      keyMessage,
      ctaText,
      landingUrl: bucket.landingUrl,
      startDate: earliestStart,
      ads: bucket.ads,
    });
  }

  drafts.sort((a, b) => b.ads.length - a.ads.length || a.name.localeCompare(b.name));
  return drafts;
}

function mergeAdCards(
  existingAds: CampaignAdCard[],
  incomingAds: CampaignAdCard[]
): CampaignAdCard[] {
  const byKey = new Map<string, CampaignAdCard>();
  const keyOf = (ad: CampaignAdCard) =>
    ad.adArchiveId
      ? `id:${ad.adArchiveId}`
      : `txt:${(ad.headline || "").toLowerCase()}::${(ad.body || "").toLowerCase()}`;

  for (const ad of existingAds) {
    byKey.set(keyOf(ad), ad);
  }
  for (const ad of incomingAds) {
    const k = keyOf(ad);
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, ad);
      continue;
    }
    // Preserve previously enriched EU DSA reach/demographics & media when re-grouping
    byKey.set(k, {
      ...prev,
      ...ad,
      displayFormat: ad.displayFormat ?? prev.displayFormat,
      collationId: ad.collationId ?? prev.collationId,
      collationCount: ad.collationCount ?? prev.collationCount,
      imageUrls:
        ad.imageUrls && ad.imageUrls.length > 0 ? ad.imageUrls : prev.imageUrls,
      videoPreviewUrl: ad.videoPreviewUrl ?? prev.videoPreviewUrl,
      landingUrl: ad.landingUrl ?? prev.landingUrl,
      impressionRank: ad.impressionRank ?? prev.impressionRank,
      isEuDsaEligible: ad.isEuDsaEligible ?? prev.isEuDsaEligible,
      euTotalReach: ad.euTotalReach ?? prev.euTotalReach,
      euTargetSummary: ad.euTargetSummary ?? prev.euTargetSummary,
      euDemographics: ad.euDemographics ?? prev.euDemographics,
    });
  }
  return [...byKey.values()];
}

/**
 * Groups the brand's latest saved Treg Meta Ads observation into Campaign Folders
 * using deterministic rule-first clustering, while strictly preserving human-locked fields
 * on any matching existing Campaign Folder.
 */
export async function groupImportedAdsIntoCampaigns(
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<GroupAdsResult | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }

  const adObsRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.brandId, brandId),
        eq(observations.capability, "paid_ads"),
        eq(observations.status, "ok")
      )
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(10);

  let latestSnapshot: PaidAdsValue | null = null;
  for (const row of adObsRows) {
    const val = safeJsonParse<Partial<PaidAdsValue>>(row.typedValueJson, {});
    if (val.mode === "advertiser_snapshot") {
      latestSnapshot = val as PaidAdsValue;
      break;
    }
  }

  const rawSampleAds = sanitizeAdsArray(latestSnapshot?.sampleAds || []);
  if (rawSampleAds.length === 0) {
    const current = (await listBrandCampaigns(projectId, brandId, db)) || [];
    return {
      createdCount: 0,
      updatedCount: 0,
      totalAdsGrouped: 0,
      hadImportedAds: false,
      campaigns: current,
    };
  }

  const drafts = clusterAdsIntoCampaignDrafts(rawSampleAds);
  const existingRows = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.brandId, brandId));

  const existingByNormName = new Map<string, typeof campaigns.$inferSelect>();
  for (const row of existingRows) {
    existingByNormName.set(row.name.trim().toLowerCase(), row);
  }

  let createdCount = 0;
  let updatedCount = 0;
  const now = new Date().toISOString();

  for (const draft of drafts) {
    // Match by normalized name OR overlapping adArchiveId
    let match = existingByNormName.get(draft.name.trim().toLowerCase());
    if (!match) {
      const draftAdIds = new Set(
        draft.ads.map((a) => a.adArchiveId).filter((x): x is string => Boolean(x))
      );
      if (draftAdIds.size > 0) {
        match = existingRows.find((row) => {
          const rowAds = sanitizeAdsArray(safeJsonParse(row.adsJson, []));
          return rowAds.some((a) => a.adArchiveId && draftAdIds.has(a.adArchiveId));
        });
      }
    }

    if (match) {
      const locked = new Set(
        sanitizeLockedFields(safeJsonParse(match.lockedFieldsJson, []))
      );
      const mergedAds = mergeAdCards(
        sanitizeAdsArray(safeJsonParse(match.adsJson, [])),
        draft.ads
      );

      await db
        .update(campaigns)
        .set({
          name: locked.has("name") ? match.name : draft.name,
          objective: locked.has("objective") ? match.objective : draft.objective,
          targetAudience: locked.has("targetAudience")
            ? match.targetAudience
            : draft.targetAudience || match.targetAudience,
          keyMessage: locked.has("keyMessage")
            ? match.keyMessage
            : draft.keyMessage || match.keyMessage,
          ctaText: locked.has("ctaText") ? match.ctaText : draft.ctaText || match.ctaText,
          landingUrl: locked.has("landingUrl")
            ? match.landingUrl
            : draft.landingUrl ?? match.landingUrl,
          startDate: locked.has("startDate")
            ? match.startDate
            : draft.startDate ?? match.startDate,
          sourceType:
            match.sourceType === "manual" ? "hybrid" : match.sourceType,
          adsJson: JSON.stringify(mergedAds),
          updatedAt: now,
        })
        .where(eq(campaigns.id, match.id));
      updatedCount++;
    } else {
      const id = crypto.randomUUID();
      await db.insert(campaigns).values({
        id,
        brandId,
        name: draft.name,
        status: "active",
        objective: draft.objective,
        targetAudience: draft.targetAudience,
        keyMessage: draft.keyMessage,
        ctaText: draft.ctaText,
        landingUrl: draft.landingUrl,
        startDate: draft.startDate,
        endDate: null,
        estimatedReach: null,
        sourceType: "treg_meta_ads",
        adsJson: JSON.stringify(draft.ads),
        lockedFieldsJson: "[]",
        createdAt: now,
        updatedAt: now,
      });
      createdCount++;
    }
  }

  const finalCampaigns = (await listBrandCampaigns(projectId, brandId, db)) || [];
  return {
    createdCount,
    updatedCount,
    totalAdsGrouped: rawSampleAds.length,
    hadImportedAds: true,
    campaigns: finalCampaigns,
  };
}
