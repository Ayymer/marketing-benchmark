import crypto from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { readJsonb } from "../db/jsonb.js";
import {
  campaigns,
  offerCampaigns,
  offers,
  priceChartItems,
  projectBrands,
} from "../db/schema/index.js";
import { RevisionConflictError } from "../ports/index.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import type {
  LinkedCampaignBadge,
  OfferRecord,
  PriceChartItemRecord,
} from "../shared/workspace-dto.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedBrand,
  getScopedProject,
  lockScopedBrandForUpdate,
} from "./workspace-scope.js";

export type { LinkedCampaignBadge, OfferRecord, PriceChartItemRecord };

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

export class PriceChartMetricConflictError extends Error {
  public readonly code = "METRIC_KEY_CONFLICT" as const;
  public readonly metricKey: string;

  constructor(metricKey: string, metricLabel: string) {
    super(`Metric "${metricLabel}" already exists.`);
    this.name = "PriceChartMetricConflictError";
    this.metricKey = metricKey;
  }
}

export function normalizeMetricKey(input: string): string {
  const cleaned = String(input || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64)
    .replace(/^_+|_+$/g, "");
  if (!cleaned) {
    throw new Error("Metric key or label is required.");
  }
  return cleaned;
}

function normalizeOptionalSourceUrl(
  raw: string | null | undefined,
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new Error(
      "Source URL must be a valid http:// or https:// web address without embedded credentials.",
    );
  }
  return safe;
}

async function hydrateOffersWithCampaigns(
  db: AppDbOrTx,
  offerRows: Array<typeof offers.$inferSelect>,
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
    .innerJoin(
      campaigns,
      and(
        eq(campaigns.id, offerCampaigns.campaignId),
        eq(campaigns.brandId, offerCampaigns.brandId),
      ),
    )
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
    projectId: row.projectId,
    brandId: row.brandId,
    title: row.title,
    category: row.category,
    priceSummary: row.priceSummary,
    conditions: row.conditions,
    welcomeBonus: row.welcomeBonus,
    targetInsight: row.targetInsight,
    sourceUrl: row.sourceUrl ?? null,
    status:
      row.status === "draft" || row.status === "archived"
        ? row.status
        : "active",
    lockedFields: readJsonb<string[]>(row.lockedFieldsJson, []),
    position: row.position,
    linkedCampaigns: (linksByOffer.get(row.id) || []).sort((a, b) =>
      a.name.localeCompare(b.name),
    ),
    revision: row.revision,
    createdAt: formatIso(row.createdAt),
    updatedAt: formatIso(row.updatedAt),
  }));
}

async function setOfferCampaignLinksTx(
  tx: AppDbOrTx,
  brandId: string,
  offerId: string,
  campaignIds: string[],
): Promise<void> {
  const uniqueIds = [
    ...new Set(campaignIds.map((s) => s.trim()).filter(Boolean)),
  ];
  const validCampaigns =
    uniqueIds.length > 0
      ? await tx
          .select({ id: campaigns.id })
          .from(campaigns)
          .where(
            and(
              eq(campaigns.brandId, brandId),
              inArray(campaigns.id, uniqueIds),
            ),
          )
      : [];

  await tx
    .delete(offerCampaigns)
    .where(
      and(
        eq(offerCampaigns.brandId, brandId),
        eq(offerCampaigns.offerId, offerId),
      ),
    );
  for (const c of validCampaigns) {
    await tx
      .insert(offerCampaigns)
      .values({ brandId, offerId, campaignId: c.id })
      .onConflictDoNothing();
  }
}

export async function listBrandOffers(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<OfferRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }
  const rows = await db
    .select()
    .from(offers)
    .where(and(eq(offers.projectId, projectId), eq(offers.brandId, brandId)))
    .orderBy(asc(offers.position), asc(offers.createdAt));
  return hydrateOffersWithCampaigns(db, rows);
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
  lockedFields?: string[];
  campaignIds?: string[];
}

export async function createBrandOffer(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  input: CreateOfferInput,
): Promise<OfferRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const title = String(input.title || "").trim();
  if (!title) {
    throw new Error("Offer title is required.");
  }
  const sourceUrl = normalizeOptionalSourceUrl(input.sourceUrl);

  return db.transaction(async (tx) => {
    // P1.2: Always acquire parent `project_brands` lock first when mutating `offer_campaigns`
    const needsLinkLock =
      Array.isArray(input.campaignIds) && input.campaignIds.length > 0;
    const brandHandle = needsLinkLock
      ? await lockScopedBrandForUpdate(tx, wsId, projectId, brandId)
      : await getScopedBrand(tx, wsId, projectId, brandId);
    if (!brandHandle) {
      return null;
    }

    const existing = await tx
      .select({ position: offers.position })
      .from(offers)
      .where(and(eq(offers.projectId, projectId), eq(offers.brandId, brandId)));
    const nextPosition =
      existing.length > 0
        ? Math.max(...existing.map((e) => e.position)) + 1
        : 0;

    const now = new Date();
    const offerId = crypto.randomUUID();
    const lockedFields = Array.isArray(input.lockedFields)
      ? [
          ...new Set(
            input.lockedFields
              .filter(
                (f): f is string => typeof f === "string" && Boolean(f.trim()),
              )
              .map((f) => f.trim()),
          ),
        ]
      : [];

    await tx.insert(offers).values({
      id: offerId,
      projectId,
      brandId,
      title: title.slice(0, 160),
      category: String(input.category || "")
        .trim()
        .slice(0, 80),
      priceSummary: String(input.priceSummary || "")
        .trim()
        .slice(0, 200),
      conditions: String(input.conditions || "")
        .trim()
        .slice(0, 1000),
      welcomeBonus: String(input.welcomeBonus || "")
        .trim()
        .slice(0, 200),
      targetInsight: String(input.targetInsight || "")
        .trim()
        .slice(0, 600),
      sourceUrl,
      status:
        input.status === "draft" || input.status === "archived"
          ? input.status
          : "active",
      lockedFieldsJson: lockedFields,
      position: nextPosition,
      revision: 0,
      createdAt: now,
      updatedAt: now,
    });

    if (Array.isArray(input.campaignIds) && input.campaignIds.length > 0) {
      await setOfferCampaignLinksTx(tx, brandId, offerId, input.campaignIds);
    }

    const createdRows = await tx
      .select()
      .from(offers)
      .where(eq(offers.id, offerId))
      .limit(1);
    const hydrated = await hydrateOffersWithCampaigns(tx, createdRows);
    return hydrated[0] ?? null;
  });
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
  lockedFields?: string[];
  campaignIds?: string[];
  linkCampaignId?: string;
  unlinkCampaignId?: string;
  expectedRevision?: number;
}

export async function updateBrandOffer(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  offerId: string,
  patch: UpdateOfferInput,
): Promise<OfferRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    // P1.2: Always acquire parent `project_brands` lock BEFORE `offers`/`campaigns`
    // whenever mutating `offer_campaigns` links to eliminate FK key-share deadlocks.
    const mutatesLinks =
      patch.campaignIds !== undefined ||
      Boolean(patch.linkCampaignId) ||
      Boolean(patch.unlinkCampaignId);
    const brandHandle = mutatesLinks
      ? await lockScopedBrandForUpdate(tx, wsId, projectId, brandId)
      : await getScopedBrand(tx, wsId, projectId, brandId);
    if (!brandHandle) {
      return null;
    }

    const rows = await tx
      .select()
      .from(offers)
      .where(
        and(
          eq(offers.id, offerId),
          eq(offers.projectId, projectId),
          eq(offers.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const existing = rows[0];
    if (!existing) return null;

    if (
      patch.expectedRevision !== undefined &&
      existing.revision !== patch.expectedRevision
    ) {
      throw new RevisionConflictError(
        `Offer revision conflict: expected ${patch.expectedRevision}, actual ${existing.revision}.`,
        {
          offerId,
          expectedRevision: patch.expectedRevision,
          actualRevision: existing.revision,
        },
      );
    }

    const nextTitle =
      patch.title !== undefined ? String(patch.title).trim() : existing.title;
    if (!nextTitle) {
      throw new Error("Offer title cannot be empty.");
    }

    const nextSourceUrl =
      patch.sourceUrl !== undefined
        ? normalizeOptionalSourceUrl(patch.sourceUrl)
        : existing.sourceUrl;

    const nextLocked =
      patch.lockedFields !== undefined
        ? [
            ...new Set(
              patch.lockedFields
                .filter(
                  (f): f is string =>
                    typeof f === "string" && Boolean(f.trim()),
                )
                .map((f) => f.trim()),
            ),
          ]
        : readJsonb<string[]>(existing.lockedFieldsJson, []);

    const now = new Date();
    const updated = await tx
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
        lockedFieldsJson: nextLocked,
        revision: sql`${offers.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(offers.id, offerId),
          eq(offers.brandId, brandId),
          eq(offers.revision, existing.revision),
        ),
      )
      .returning();

    if (updated.length === 0) {
      throw new RevisionConflictError(
        "Offer was updated concurrently before write completed.",
        { offerId, expectedRevision: existing.revision },
      );
    }

    if (Array.isArray(patch.campaignIds)) {
      await setOfferCampaignLinksTx(tx, brandId, offerId, patch.campaignIds);
    } else {
      if (patch.linkCampaignId) {
        // Same-brand invariant enforced at both application and composite FK level
        const targetCampaign = await tx
          .select({ id: campaigns.id })
          .from(campaigns)
          .where(
            and(
              eq(campaigns.id, patch.linkCampaignId),
              eq(campaigns.projectId, projectId),
              eq(campaigns.brandId, brandId),
            ),
          )
          .limit(1);
        if (targetCampaign[0]) {
          await tx
            .insert(offerCampaigns)
            .values({
              brandId,
              offerId,
              campaignId: targetCampaign[0].id,
            })
            .onConflictDoNothing();
        }
      }
      if (patch.unlinkCampaignId) {
        await tx
          .delete(offerCampaigns)
          .where(
            and(
              eq(offerCampaigns.brandId, brandId),
              eq(offerCampaigns.offerId, offerId),
              eq(offerCampaigns.campaignId, patch.unlinkCampaignId),
            ),
          );
      }
    }

    const hydrated = await hydrateOffersWithCampaigns(tx, updated);
    return hydrated[0] ?? null;
  });
}

export async function deleteBrandOffer(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  offerId: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return false;
  }
  const deleted = await db
    .delete(offers)
    .where(
      and(
        eq(offers.id, offerId),
        eq(offers.projectId, projectId),
        eq(offers.brandId, brandId),
      ),
    )
    .returning({ id: offers.id });
  return deleted.length > 0;
}

/* =========================================================================
 * Price Chart (Grille tarifaire) — Atomic ON CONFLICT DO UPDATE
 * ========================================================================= */

export async function listProjectPriceChart(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  options: { brandId?: string } = {},
): Promise<PriceChartItemRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) {
    return null;
  }

  const rows = options.brandId
    ? await db
        .select()
        .from(priceChartItems)
        .where(
          and(
            eq(priceChartItems.projectId, projectId),
            eq(priceChartItems.brandId, options.brandId),
          ),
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
    sourceUrl: r.sourceUrl ?? null,
    updatedAt: formatIso(r.updatedAt),
  }));
}

/**
 * Atomic Postgres upsert on `(project_id, brand_id, metric_key)` eliminating
 * legacy select-then-insert TOCTOU races (`offers-service.ts:483`).
 */
export async function upsertPriceChartItem(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  input: {
    brandId: string;
    metricKey?: string;
    metricLabel: string;
    valueText: string;
    notes?: string;
    sourceUrl?: string | null;
  },
): Promise<PriceChartItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, input.brandId))) {
    return null;
  }

  const metricLabel = String(input.metricLabel || "")
    .trim()
    .slice(0, 120);
  if (!metricLabel) {
    throw new Error("Metric label is required.");
  }
  const metricKey = normalizeMetricKey(input.metricKey || metricLabel);
  const valueText = String(input.valueText ?? "")
    .trim()
    .slice(0, 240);
  const notes = String(input.notes ?? "")
    .trim()
    .slice(0, 500);
  const sourceUrl = normalizeOptionalSourceUrl(input.sourceUrl);
  const now = new Date();

  return db.transaction(async (tx) => {
    const lockKey = `price_chart_metric:${projectId}:${metricKey}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

    // Inspect ALL rows in this project matching the canonical key or any legacy alias spelling.
    const projectAliasRows = await tx
      .select()
      .from(priceChartItems)
      .where(
        and(
          eq(priceChartItems.projectId, projectId),
          sql`trim(both '_' from ${priceChartItems.metricKey}) = ${metricKey}`,
        ),
      );

    // Reject if ANY brand in this project has multiple alias spellings (e.g. both K and K_)
    // so we never silently overwrite another cell's value, notes, or source URL.
    const countsByBrand = new Map<string, number>();
    for (const r of projectAliasRows) {
      countsByBrand.set(r.brandId, (countsByBrand.get(r.brandId) ?? 0) + 1);
      if ((countsByBrand.get(r.brandId) ?? 0) > 1) {
        throw new PriceChartMetricConflictError(metricKey, metricLabel);
      }
    }

    // Reconcile any legacy alias rows across the entire project to the canonical key
    // so sibling brands remain unified on the same canonical metric row.
    const hasLegacyProjectAlias = projectAliasRows.some(
      (r) => r.metricKey !== metricKey,
    );
    if (hasLegacyProjectAlias) {
      await tx
        .update(priceChartItems)
        .set({ metricKey })
        .where(
          and(
            eq(priceChartItems.projectId, projectId),
            sql`trim(both '_' from ${priceChartItems.metricKey}) = ${metricKey}`,
            sql`${priceChartItems.metricKey} <> ${metricKey}`,
          ),
        );
    }

    const id = crypto.randomUUID();
    const [row] = await tx
      .insert(priceChartItems)
      .values({
        id,
        projectId,
        brandId: input.brandId,
        metricKey,
        metricLabel,
        valueText,
        notes,
        sourceUrl,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          priceChartItems.projectId,
          priceChartItems.brandId,
          priceChartItems.metricKey,
        ],
        set: {
          metricLabel,
          valueText,
          notes,
          sourceUrl,
          updatedAt: now,
        },
      })
      .returning();

    if (!row) return null;

    return {
      id: row.id,
      projectId: row.projectId,
      brandId: row.brandId,
      metricKey: row.metricKey,
      metricLabel: row.metricLabel,
      valueText: row.valueText,
      notes: row.notes,
      sourceUrl: row.sourceUrl ?? null,
      updatedAt: formatIso(row.updatedAt),
    };
  });
}

/**
 * Atomic create-only custom metric row operation.
 * Serializes concurrent creators on `(projectId, canonicalMetricKey)` via a
 * transaction-scoped advisory lock and rejects with `PriceChartMetricConflictError`
 * if ANY brand in the project already has a row for that canonical metric key,
 * preventing overwrites of existing cell values, notes, or source URLs.
 */
export async function createPriceChartMetricRow(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  input: {
    brandId?: string;
    metricKey?: string;
    metricLabel: string;
    valueText?: string;
  },
): Promise<PriceChartItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const metricLabel = String(input.metricLabel || "")
    .trim()
    .slice(0, 120);
  if (!metricLabel) {
    throw new Error("Metric label is required.");
  }
  const valueText = String(input.valueText ?? "")
    .trim()
    .slice(0, 240);
  const metricKey = normalizeMetricKey(input.metricKey || metricLabel);

  return db.transaction(async (tx) => {
    const project = await getScopedProject(tx, wsId, projectId);
    if (!project) {
      return null;
    }

    let targetBrandId: string | null = null;
    if (input.brandId) {
      const scopedBrand = await getScopedBrand(
        tx,
        wsId,
        projectId,
        input.brandId,
      );
      if (!scopedBrand) {
        return null;
      }
      targetBrandId = scopedBrand.brand.id;
    } else {
      const [firstBrand] = await tx
        .select({ id: projectBrands.id })
        .from(projectBrands)
        .where(eq(projectBrands.projectId, projectId))
        .orderBy(asc(projectBrands.position), asc(projectBrands.name))
        .limit(1);
      if (!firstBrand) {
        return null;
      }
      targetBrandId = firstBrand.id;
    }

    // Serialize concurrent creates/upserts for the same canonical project metric key.
    const lockKey = `price_chart_metric:${projectId}:${metricKey}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

    // Check canonical key AND any legacy alias spelling (e.g. 63 'a's + '_') across all brands.
    const [existing] = await tx
      .select({ id: priceChartItems.id })
      .from(priceChartItems)
      .where(
        and(
          eq(priceChartItems.projectId, projectId),
          sql`trim(both '_' from ${priceChartItems.metricKey}) = ${metricKey}`,
        ),
      )
      .limit(1);

    if (existing) {
      throw new PriceChartMetricConflictError(metricKey, metricLabel);
    }

    const now = new Date();
    const [created] = await tx
      .insert(priceChartItems)
      .values({
        id: crypto.randomUUID(),
        projectId,
        brandId: targetBrandId,
        metricKey,
        metricLabel,
        valueText,
        notes: "",
        sourceUrl: null,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();

    if (!created) {
      throw new PriceChartMetricConflictError(metricKey, metricLabel);
    }

    return {
      id: created.id,
      projectId: created.projectId,
      brandId: created.brandId,
      metricKey: created.metricKey,
      metricLabel: created.metricLabel,
      valueText: created.valueText,
      notes: created.notes,
      sourceUrl: created.sourceUrl ?? null,
      updatedAt: formatIso(created.updatedAt),
    };
  });
}

export async function seedBankingPriceChartRows(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  options: { brandId?: string } = {},
): Promise<PriceChartItemRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) {
    return null;
  }

  const targetBrands = options.brandId
    ? await db
        .select({ id: projectBrands.id })
        .from(projectBrands)
        .where(
          and(
            eq(projectBrands.projectId, projectId),
            eq(projectBrands.id, options.brandId),
          ),
        )
    : await db
        .select({ id: projectBrands.id })
        .from(projectBrands)
        .where(eq(projectBrands.projectId, projectId));

  const now = new Date();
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

  return listProjectPriceChart(db, wsId, projectId, {
    brandId: options.brandId,
  });
}

export async function deletePriceChartItem(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  opts: { itemId?: string; metricKey?: string },
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) {
    return false;
  }
  if (opts.itemId) {
    const res = await db
      .delete(priceChartItems)
      .where(
        and(
          eq(priceChartItems.projectId, projectId),
          eq(priceChartItems.id, opts.itemId),
        ),
      )
      .returning({ id: priceChartItems.id });
    return res.length > 0;
  }
  if (opts.metricKey) {
    let canonicalKey: string | null = null;
    try {
      canonicalKey = normalizeMetricKey(opts.metricKey);
    } catch {
      canonicalKey = null;
    }
    const res = await db
      .delete(priceChartItems)
      .where(
        and(
          eq(priceChartItems.projectId, projectId),
          canonicalKey
            ? sql`(${priceChartItems.metricKey} = ${opts.metricKey} OR trim(both '_' from ${priceChartItems.metricKey}) = ${canonicalKey})`
            : eq(priceChartItems.metricKey, opts.metricKey),
        ),
      )
      .returning({ id: priceChartItems.id });
    return res.length > 0;
  }
  return false;
}
