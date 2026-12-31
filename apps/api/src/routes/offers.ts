import {
  createBrandOffer,
  createPriceChartMetricRow,
  deleteBrandOffer,
  deletePriceChartItem,
  listBrandOffers,
  listProjectPriceChart,
  type PriceChartItemRecord,
  PriceChartMetricConflictError,
  RevisionConflictError,
  seedBankingPriceChartRows,
  updateBrandOffer,
  upsertPriceChartItem,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import { z } from "zod";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface OffersRouteDeps {
  getDb: () => AppDb;
}

const createOfferSchema = z.object({
  title: z.string().min(1).max(160),
  category: z.string().max(80).optional(),
  priceSummary: z.string().max(200).optional(),
  conditions: z.string().max(1000).optional(),
  welcomeBonus: z.string().max(200).optional(),
  targetInsight: z.string().max(600).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  status: z.enum(["active", "draft", "archived"]).optional(),
  campaignIds: z.array(z.string().max(64)).max(50).optional(),
});

const updateOfferSchema = z.object({
  title: z.string().min(1).max(160).optional(),
  category: z.string().max(80).optional(),
  priceSummary: z.string().max(200).optional(),
  conditions: z.string().max(1000).optional(),
  welcomeBonus: z.string().max(200).optional(),
  targetInsight: z.string().max(600).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  status: z.enum(["active", "draft", "archived"]).optional(),
  lockedFields: z.array(z.string().max(64)).max(20).optional(),
  campaignIds: z.array(z.string().max(64)).max(50).optional(),
  linkCampaignId: z.string().max(64).optional(),
  unlinkCampaignId: z.string().max(64).optional(),
  expectedRevision: z.number().int().min(0).optional(),
});

const priceChartUpsertEntrySchema = z.object({
  action: z.literal("upsert").optional(),
  brandId: z.string().min(1).max(64),
  metricKey: z.string().max(80).optional(),
  metricLabel: z.string().min(1).max(120),
  valueText: z.string().max(240),
  notes: z.string().max(500).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
});

const seedBankingSchema = z.object({
  action: z.literal("seed_banking_rows"),
  brandId: z.string().max(64).optional(),
});

const createMetricRowSchema = z.object({
  action: z.literal("create_metric_row"),
  brandId: z.string().min(1).max(64).optional(),
  metricKey: z.string().max(80).optional(),
  metricLabel: z.string().min(1).max(120),
  valueText: z.string().max(240).optional(),
});

const batchPriceChartSchema = z.object({
  items: z.array(priceChartUpsertEntrySchema).min(1).max(200),
});

const wrappedSinglePriceChartSchema = z.object({
  item: priceChartUpsertEntrySchema,
});

const postPriceChartSchema = z.union([
  seedBankingSchema,
  createMetricRowSchema,
  batchPriceChartSchema,
  wrappedSinglePriceChartSchema,
  priceChartUpsertEntrySchema,
]);

export function createOffersRouter(deps: OffersRouteDeps) {
  return (
    new Hono<AppEnv>()
      // #49 GET /api/projects/:id/brands/:brandId/offers
      .get(
        "/api/projects/:id/brands/:brandId/offers",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const items = await listBrandOffers(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (items === null) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json({ offers: items }, 200);
        },
      )
      // #50 POST /api/projects/:id/brands/:brandId/offers
      .post(
        "/api/projects/:id/brands/:brandId/offers",
        requireCapability("workspace:write"),
        validateRequest("json", createOfferSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const created = await createBrandOffer(
              db,
              principal.workspaceId,
              id,
              brandId,
              body,
            );
            if (!created) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json({ offer: created }, 201);
          } catch (err) {
            if (err instanceof HttpError) throw err;
            throw new HttpError(
              400,
              "INVALID_INPUT",
              err instanceof Error ? err.message : "Failed to create offer.",
            );
          }
        },
      )
      // #51 PATCH /api/projects/:id/brands/:brandId/offers/:offerId
      .patch(
        "/api/projects/:id/brands/:brandId/offers/:offerId",
        requireCapability("workspace:write"),
        validateRequest("json", updateOfferSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, offerId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const updated = await updateBrandOffer(
              db,
              principal.workspaceId,
              id,
              brandId,
              offerId,
              body,
            );
            if (!updated) {
              throw new HttpError(404, "NOT_FOUND", "Offer not found.");
            }
            return c.json({ offer: updated }, 200);
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err instanceof RevisionConflictError) {
              throw new HttpError(409, err.code, err.message, err.details);
            }
            throw new HttpError(
              400,
              "INVALID_INPUT",
              err instanceof Error ? err.message : "Failed to update offer.",
            );
          }
        },
      )
      // #52 DELETE /api/projects/:id/brands/:brandId/offers/:offerId
      .delete(
        "/api/projects/:id/brands/:brandId/offers/:offerId",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, offerId } = c.req.param();
          const deleted = await deleteBrandOffer(
            db,
            principal.workspaceId,
            id,
            brandId,
            offerId,
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "Offer not found.");
          }
          return c.json({ deleted: true }, 200);
        },
      )
      // #72 GET /api/projects/:id/price-chart
      .get(
        "/api/projects/:id/price-chart",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();
          const brandId = c.req.query("brandId") || undefined;
          const items = await listProjectPriceChart(
            db,
            principal.workspaceId,
            id,
            { brandId },
          );
          if (items === null) {
            throw new HttpError(404, "NOT_FOUND", "Project not found.");
          }
          return c.json({ items }, 200);
        },
      )
      // #73 POST /api/projects/:id/price-chart
      .post(
        "/api/projects/:id/price-chart",
        requireCapability("workspace:write"),
        validateRequest("json", postPriceChartSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();
          const body = c.req.valid("json");

          try {
            if ("action" in body && body.action === "seed_banking_rows") {
              const items = await seedBankingPriceChartRows(
                db,
                principal.workspaceId,
                id,
                { brandId: body.brandId },
              );
              if (items === null) {
                throw new HttpError(404, "NOT_FOUND", "Project not found.");
              }
              return c.json({ items }, 200);
            }

            if ("action" in body && body.action === "create_metric_row") {
              const item = await createPriceChartMetricRow(
                db,
                principal.workspaceId,
                id,
                body,
              );
              if (!item) {
                throw new HttpError(
                  404,
                  "NOT_FOUND",
                  "Project or brand not found.",
                );
              }
              return c.json({ item }, 201);
            }

            if ("items" in body) {
              const savedItems = await db.transaction(async (tx) => {
                const results: PriceChartItemRecord[] = [];
                for (const entry of body.items) {
                  const item = await upsertPriceChartItem(
                    tx,
                    principal.workspaceId,
                    id,
                    entry,
                  );
                  if (!item) {
                    throw new HttpError(
                      404,
                      "NOT_FOUND",
                      "Brand not found in project.",
                    );
                  }
                  results.push(item);
                }
                return results;
              });
              return c.json({ items: savedItems }, 200);
            }

            const entry = "item" in body ? body.item : body;
            const item = await upsertPriceChartItem(
              db,
              principal.workspaceId,
              id,
              entry,
            );
            if (!item) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "Brand not found in project.",
              );
            }
            return c.json({ item }, 200);
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err instanceof PriceChartMetricConflictError) {
              throw new HttpError(409, err.code, err.message, {
                metricKey: err.metricKey,
              });
            }
            throw new HttpError(
              400,
              "INVALID_INPUT",
              err instanceof Error
                ? err.message
                : "Failed to save price chart item.",
            );
          }
        },
      )
      // #74 DELETE /api/projects/:id/price-chart
      .delete(
        "/api/projects/:id/price-chart",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();

          let itemId = c.req.query("itemId")?.trim() || undefined;
          let metricKey = c.req.query("metricKey")?.trim() || undefined;

          if (!itemId && !metricKey) {
            const rawText = await c.req.text();
            if (rawText.trim().length > 0) {
              try {
                const parsed = JSON.parse(rawText) as {
                  itemId?: unknown;
                  metricKey?: unknown;
                };
                if (typeof parsed.itemId === "string" && parsed.itemId.trim()) {
                  itemId = parsed.itemId.trim();
                }
                if (
                  typeof parsed.metricKey === "string" &&
                  parsed.metricKey.trim()
                ) {
                  metricKey = parsed.metricKey.trim();
                }
              } catch {
                // ignore malformed body on DELETE when falling through to 400
              }
            }
          }

          if (!itemId && !metricKey) {
            throw new HttpError(
              400,
              "INVALID_INPUT",
              "Provide itemId or metricKey to delete.",
            );
          }

          const deleted = await deletePriceChartItem(
            db,
            principal.workspaceId,
            id,
            { itemId, metricKey },
          );
          return c.json({ deleted }, 200);
        },
      )
  );
}
