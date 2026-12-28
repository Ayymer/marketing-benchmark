import crypto from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import {
  campaigns,
  offerCampaigns,
  offers,
  priceChartItems,
  projectBrands,
} from "@/db/schema";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import { safeJsonParse } from "../utils";

export interface LinkedCampaignBadge {
  id: string;
  name: string;
  status: string;
}

export interface OfferRecord {
  id: string;
  brandId: string;
  title: string;
  category: string;
  priceSummary: string;
  conditions: string;
  welcomeBonus: string;
  targetInsight: string;
  sourceUrl: string | null;
  status: "active" | "draft" | "archived";
  lockedFields: string[];
  position: number;
  linkedCampaigns: LinkedCampaignBadge[];
  createdAt: string;
  updatedAt: string;
}

export interface PriceChartItemRecord {
  id: string;
  projectId: string;
  brandId: string;
  metricKey: string;
  metricLabel: string;
  valueText: string;
  notes: string;
  sourceUrl: string | null;
  updatedAt: string;
}

export const BANKING_PRICE_CHART_TEMPLATE: Array<{
  metricKey: string;
  metricLabel: string;
}> = [
  { metricKey: "account_fee", metricLabel: "Account fee" },
  { metricKey: "standard_card", metricLabel: "Standard card" },
  { metricKey: "premium_card", metricLabel: "Premium card" },
  { metricKey: "foreign_atm_fx_fee", metricLabel: "Foreign ATM / FX fee" },
  { metricKey: "instant_transfer", metricLabel: "Instant transfer" },
  { metricKey: "welcome_bonus", metricLabel: "Welcome bonus" },
];

export function normalizeMetricKey(input: string): string {
  const cleaned = String(input || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  if (!cleaned) {
    throw new Error("Metric key or label is required.");
  }
  return cleaned;
}

function normalizeOptionalSourceUrl(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new Error(
      "Source URL must be a valid http:// or https:// web address without embedded credentials."
    );
  }
  return safe;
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

async function hydrateOffersWithCampaigns(
  offerRows: Array<typeof offers.$inferSelect>,
  db: AppDb
): Promise<OfferRecord[]> {
  if (offerRows.length === 0) return [];
  const offerIds = offerRows.map((o) => o.id);
  const linkRows = await db
    .select({
      offerId: offerCampaigns.offerId,
      campaignId: campaigns.id,
      campaignName: campaigns.name,
      campaignStatus: campaigns.status,
    })
    .from(offerCampaigns)
    .innerJoin(campaigns, eq(campaigns.id, offerCampaigns.campaignId))
    .where(inArray(offerCampaigns.offerId, offerIds));

  const linksByOffer = new Map<string, LinkedCampaignBadge[]>();
  for (const row of linkRows) {
    const arr = linksByOffer.get(row.offerId) || [];
    arr.push({
      id: row.campaignId,
      name: row.campaignName,
      status: row.campaignStatus,
    });
    linksByOffer.set(row.offerId, arr);
  }

  return offerRows.map((row) => ({
    id: row.id,
    brandId: row.brandId,
    title: row.title,
    category: row.category,
    priceSummary: row.priceSummary,
    conditions: row.conditions,
    welcomeBonus: row.welcomeBonus,
    targetInsight: row.targetInsight,
    sourceUrl: row.sourceUrl,
    status:
      row.status === "draft" || row.status === "archived" ? row.status : "active",
    lockedFields: safeJsonParse<string[]>(row.lockedFieldsJson, []),
    position: row.position,
    linkedCampaigns: (linksByOffer.get(row.id) || []).sort((a, b) =>
      a.name.localeCompare(b.name)
    ),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }));
}

export async function listBrandOffers(
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<OfferRecord[] | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const rows = await db
    .select()
    .from(offers)
    .where(eq(offers.brandId, brandId))
    .orderBy(asc(offers.position), asc(offers.createdAt));
  return hydrateOffersWithCampaigns(rows, db);
}

export interface CreateOfferInput {
  title: string;
  category?: string;
  priceSummary?: string;
  conditions?: string;
  welcomeBonus?: string;
  targetInsight?: string;
  sourceUrl?: string | null;
  status?: "active" | "draft" | "archived";
  campaignIds?: string[];
}

export async function createBrandOffer(
  projectId: string,
  brandId: string,
  input: CreateOfferInput,
  db: AppDb = getDb()
): Promise<OfferRecord | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const title = String(input.title || "").trim();
  if (!title) {
    throw new Error("Offer title is required.");
  }

  const sourceUrl = normalizeOptionalSourceUrl(input.sourceUrl);
  const existing = await db
    .select({ position: offers.position })
    .from(offers)
    .where(eq(offers.brandId, brandId));
  const nextPosition =
    existing.length > 0 ? Math.max(...existing.map((e) => e.position)) + 1 : 0;

  const now = new Date().toISOString();
  const offerId = crypto.randomUUID();

  await db.insert(offers).values({
    id: offerId,
    brandId,
    title: title.slice(0, 160),
    category: String(input.category || "").trim().slice(0, 80),
    priceSummary: String(input.priceSummary || "").trim().slice(0, 200),
    conditions: String(input.conditions || "").trim().slice(0, 1000),
    welcomeBonus: String(input.welcomeBonus || "").trim().slice(0, 200),
    targetInsight: String(input.targetInsight || "").trim().slice(0, 600),
    sourceUrl,
    status:
      input.status === "draft" || input.status === "archived"
        ? input.status
        : "active",
    lockedFieldsJson: "[]",
    position: nextPosition,
    createdAt: now,
    updatedAt: now,
  });

  if (Array.isArray(input.campaignIds) && input.campaignIds.length > 0) {
    await setOfferCampaignLinks(brandId, offerId, input.campaignIds, db);
  }

  const createdRows = await db
    .select()
    .from(offers)
    .where(eq(offers.id, offerId))
    .limit(1);
  const hydrated = await hydrateOffersWithCampaigns(createdRows, db);
  return hydrated[0] || null;
}

export interface UpdateOfferInput {
  title?: string;
  category?: string;
  priceSummary?: string;
  conditions?: string;
  welcomeBonus?: string;
  targetInsight?: string;
  sourceUrl?: string | null;
  status?: "active" | "draft" | "archived";
  campaignIds?: string[];
  linkCampaignId?: string;
  unlinkCampaignId?: string;
}

async function setOfferCampaignLinks(
  brandId: string,
  offerId: string,
  campaignIds: string[],
  db: AppDb
): Promise<void> {
  const uniqueIds = [...new Set(campaignIds.map((s) => s.trim()).filter(Boolean))];
  const validCampaigns =
    uniqueIds.length > 0
      ? await db
          .select({ id: campaigns.id })
          .from(campaigns)
          .where(and(eq(campaigns.brandId, brandId), inArray(campaigns.id, uniqueIds)))
      : [];

  db.transaction((tx) => {
    tx.delete(offerCampaigns).where(eq(offerCampaigns.offerId, offerId)).run();
    for (const c of validCampaigns) {
      tx.insert(offerCampaigns)
        .values({ offerId, campaignId: c.id })
        .onConflictDoNothing()
        .run();
    }
  });
}

export async function updateBrandOffer(
  projectId: string,
  brandId: string,
  offerId: string,
  patch: UpdateOfferInput,
  db: AppDb = getDb()
): Promise<OfferRecord | null> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return null;
  }
  const rows = await db
    .select()
    .from(offers)
    .where(and(eq(offers.id, offerId), eq(offers.brandId, brandId)))
    .limit(1);
  const existing = rows[0];
  if (!existing) return null;

  const nextTitle =
    patch.title !== undefined ? String(patch.title).trim() : existing.title;
  if (!nextTitle) {
    throw new Error("Offer title cannot be empty.");
  }

  const nextSourceUrl =
    patch.sourceUrl !== undefined
      ? normalizeOptionalSourceUrl(patch.sourceUrl)
      : existing.sourceUrl;

  const now = new Date().toISOString();
  await db
    .update(offers)
    .set({
      title: nextTitle.slice(0, 160),
      category:
        patch.category !== undefined
          ? String(patch.category).trim().slice(0, 80)
          : existing.category,
      priceSummary:
        patch.priceSummary !== undefined
          ? String(patch.priceSummary).trim().slice(0, 200)
          : existing.priceSummary,
      conditions:
        patch.conditions !== undefined
          ? String(patch.conditions).trim().slice(0, 1000)
          : existing.conditions,
      welcomeBonus:
        patch.welcomeBonus !== undefined
          ? String(patch.welcomeBonus).trim().slice(0, 200)
          : existing.welcomeBonus,
      targetInsight:
        patch.targetInsight !== undefined
          ? String(patch.targetInsight).trim().slice(0, 600)
          : existing.targetInsight,
      sourceUrl: nextSourceUrl,
      status:
        patch.status === "active" ||
        patch.status === "draft" ||
        patch.status === "archived"
          ? patch.status
          : existing.status,
      updatedAt: now,
    })
    .where(eq(offers.id, offerId));

  if (Array.isArray(patch.campaignIds)) {
    await setOfferCampaignLinks(brandId, offerId, patch.campaignIds, db);
  } else {
    if (patch.linkCampaignId) {
      const targetCampaign = await db
        .select({ id: campaigns.id })
        .from(campaigns)
        .where(
          and(
            eq(campaigns.id, patch.linkCampaignId),
            eq(campaigns.brandId, brandId)
          )
        )
        .limit(1);
      if (targetCampaign[0]) {
        await db
          .insert(offerCampaigns)
          .values({ offerId, campaignId: targetCampaign[0].id })
          .onConflictDoNothing();
      }
    }
    if (patch.unlinkCampaignId) {
      await db
        .delete(offerCampaigns)
        .where(
          and(
            eq(offerCampaigns.offerId, offerId),
            eq(offerCampaigns.campaignId, patch.unlinkCampaignId)
          )
        );
    }
  }

  const updatedRows = await db
    .select()
    .from(offers)
    .where(eq(offers.id, offerId))
    .limit(1);
  const hydrated = await hydrateOffersWithCampaigns(updatedRows, db);
  return hydrated[0] || null;
}

export async function deleteBrandOffer(
  projectId: string,
  brandId: string,
  offerId: string,
  db: AppDb = getDb()
): Promise<boolean> {
  if (!(await assertBrandBelongsToProject(projectId, brandId, db))) {
    return false;
  }
  const existing = await db
    .select({ id: offers.id })
    .from(offers)
    .where(and(eq(offers.id, offerId), eq(offers.brandId, brandId)))
    .limit(1);
  if (existing.length === 0) return false;

  await db.delete(offers).where(eq(offers.id, offerId));
  return true;
}

/* =========================================================================
 * Price Chart (Grille tarifaire)
 * ========================================================================= */

export async function listProjectPriceChart(
  projectId: string,
  options: { brandId?: string; db?: AppDb } = {}
): Promise<PriceChartItemRecord[]> {
  const db = options.db || getDb();
  const rows = options.brandId
    ? await db
        .select()
        .from(priceChartItems)
        .where(
          and(
            eq(priceChartItems.projectId, projectId),
            eq(priceChartItems.brandId, options.brandId)
          )
        )
        .orderBy(asc(priceChartItems.metricLabel))
    : await db
        .select()
        .from(priceChartItems)
        .where(eq(priceChartItems.projectId, projectId))
        .orderBy(asc(priceChartItems.metricLabel));

  return rows.map((r) => ({
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    metricKey: r.metricKey,
    metricLabel: r.metricLabel,
    valueText: r.valueText,
    notes: r.notes,
    sourceUrl: r.sourceUrl,
    updatedAt: r.updatedAt,
  }));
}

export async function upsertPriceChartItem(
  projectId: string,
  input: {
    brandId: string;
    metricKey?: string;
    metricLabel: string;
    valueText: string;
    notes?: string;
    sourceUrl?: string | null;
  },
  db: AppDb = getDb()
): Promise<PriceChartItemRecord | null> {
  if (!(await assertBrandBelongsToProject(projectId, input.brandId, db))) {
    return null;
  }

  const metricLabel = String(input.metricLabel || "").trim().slice(0, 120);
  if (!metricLabel) {
    throw new Error("Metric label is required.");
  }
  const metricKey = normalizeMetricKey(input.metricKey || metricLabel);
  const valueText = String(input.valueText ?? "").trim().slice(0, 240);
  const notes = String(input.notes ?? "").trim().slice(0, 500);
  const sourceUrl = normalizeOptionalSourceUrl(input.sourceUrl);
  const now = new Date().toISOString();

  const existing = await db
    .select()
    .from(priceChartItems)
    .where(
      and(
        eq(priceChartItems.projectId, projectId),
        eq(priceChartItems.brandId, input.brandId),
        eq(priceChartItems.metricKey, metricKey)
      )
    )
    .limit(1);

  if (existing[0]) {
    await db
      .update(priceChartItems)
      .set({
        metricLabel,
        valueText,
        notes,
        sourceUrl,
        updatedAt: now,
      })
      .where(eq(priceChartItems.id, existing[0].id));
    return {
      ...existing[0],
      metricLabel,
      valueText,
      notes,
      sourceUrl,
      updatedAt: now,
    };
  }

  const id = crypto.randomUUID();
  await db.insert(priceChartItems).values({
    id,
    projectId,
    brandId: input.brandId,
    metricKey,
    metricLabel,
    valueText,
    notes,
    sourceUrl,
    updatedAt: now,
  });

  return {
    id,
    projectId,
    brandId: input.brandId,
    metricKey,
    metricLabel,
    valueText,
    notes,
    sourceUrl,
    updatedAt: now,
  };
}

export async function seedBankingPriceChartRows(
  projectId: string,
  options: { brandId?: string; db?: AppDb } = {}
): Promise<PriceChartItemRecord[]> {
  const db = options.db || getDb();
  const targetBrands = options.brandId
    ? await db
        .select({ id: projectBrands.id })
        .from(projectBrands)
        .where(
          and(
            eq(projectBrands.projectId, projectId),
            eq(projectBrands.id, options.brandId)
          )
        )
    : await db
        .select({ id: projectBrands.id })
        .from(projectBrands)
        .where(eq(projectBrands.projectId, projectId));

  const now = new Date().toISOString();
  for (const brand of targetBrands) {
    for (const metric of BANKING_PRICE_CHART_TEMPLATE) {
      await db
        .insert(priceChartItems)
        .values({
          id: crypto.randomUUID(),
          projectId,
          brandId: brand.id,
          metricKey: metric.metricKey,
          metricLabel: metric.metricLabel,
          valueText: "",
          notes: "",
          sourceUrl: null,
          updatedAt: now,
        })
        .onConflictDoNothing();
    }
  }

  return listProjectPriceChart(projectId, { brandId: options.brandId, db });
}

export async function deletePriceChartItem(
  projectId: string,
  opts: { itemId?: string; metricKey?: string },
  db: AppDb = getDb()
): Promise<boolean> {
  if (opts.itemId) {
    const res = await db
      .delete(priceChartItems)
      .where(
        and(
          eq(priceChartItems.projectId, projectId),
          eq(priceChartItems.id, opts.itemId)
        )
      )
      .returning({ id: priceChartItems.id });
    return res.length > 0;
  }
  if (opts.metricKey) {
    const res = await db
      .delete(priceChartItems)
      .where(
        and(
          eq(priceChartItems.projectId, projectId),
          eq(priceChartItems.metricKey, opts.metricKey)
        )
      )
      .returning({ id: priceChartItems.id });
    return res.length > 0;
  }
  return false;
}
