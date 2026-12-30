import {
  ACTIVATION_CHANNELS,
  CAMPAIGN_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_LOCKABLE_FIELDS,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  CampaignActivationError,
  type CampaignSortKey,
  createBrandCampaign,
  deleteBrandCampaign,
  groupImportedAdsIntoCampaigns,
  ingestBrandActivations,
  listBrandCampaigns,
  type MediaCachePort,
  queryProjectCampaigns,
  RevisionConflictError,
  type SafeFetchPort,
  sanitizeAgentOutput,
  type TregPaidTransport,
  TregPolicyError,
  updateBrandCampaign,
  type VaultKeyProviderOptions,
  VaultUnavailableError,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireCapability, requireOwner } from "../auth/rbac.js";
import { type AppEnv, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";
import {
  DEFAULT_BATCH_ENRICH_LIMIT,
  enrichBrandCampaignsEuReachBatch,
  enrichCampaignEuReach,
  MAX_BATCH_ENRICH_LIMIT,
} from "../treg/ad-details.js";

export interface CampaignsRouteDeps {
  getDb: () => AppDb;
  mediaCache?: MediaCachePort;
  vaultOptions?: VaultKeyProviderOptions;
  safeFetch?: SafeFetchPort;
  tregTransport?: TregPaidTransport;
}

const VALID_SORT_KEYS = new Set<string>([
  "variants",
  "longevity",
  "eu_reach",
  "recent",
]);
const VALID_STATUSES = new Set<string>(["active", "draft", "paused", "ended"]);

function validateCsvEnum(
  raw: string | undefined,
  allowed: readonly string[],
  paramName: string,
): string | null {
  if (!raw?.trim()) return null;
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const part of parts) {
    if (!allowed.includes(part)) {
      throw new HttpError(
        400,
        "INVALID_FILTER",
        `Invalid "${paramName}" filter value "${part}". Allowed: ${allowed.join(", ")}.`,
      );
    }
  }
  return parts.join(",");
}

const lockableFieldEnum = z.enum(
  CAMPAIGN_LOCKABLE_FIELDS as [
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
    "channel",
    "country",
    "format",
    "theme",
    "targetSegment",
  ],
);

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

const createCampaignSchema = z.object({
  name: z.string().min(1).max(160),
  status: z.enum(["active", "draft", "paused", "ended"]).optional(),
  objective: z.string().max(160).optional(),
  targetAudience: z.string().max(400).optional(),
  keyMessage: z.string().max(600).optional(),
  ctaText: z.string().max(80).optional(),
  landingUrl: z.string().max(1000).nullable().optional(),
  startDate: z.string().max(40).nullable().optional(),
  endDate: z.string().max(40).nullable().optional(),
  estimatedReach: z.string().max(80).nullable().optional(),
  channel: z.enum(CAMPAIGN_CHANNELS).optional(),
  country: z.string().trim().min(2).max(3).optional(),
  format: z.enum(CAMPAIGN_FORMATS).optional(),
  theme: z.enum(CAMPAIGN_THEMES).optional(),
  targetSegment: z.enum(CAMPAIGN_TARGET_SEGMENTS).optional(),
  offerIds: z.array(z.string().max(64)).max(50).optional(),
});

const groupActionSchema = z.object({
  action: z.enum(["group_from_ads", "group_imported_ads"]),
  channel: z.enum(CAMPAIGN_CHANNELS).optional(),
});

const postBrandCampaignSchema = z.union([
  groupActionSchema,
  createCampaignSchema,
]);

const updateCampaignSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  status: z.enum(["active", "draft", "paused", "ended"]).optional(),
  objective: z.string().max(160).optional(),
  targetAudience: z.string().max(400).optional(),
  keyMessage: z.string().max(600).optional(),
  ctaText: z.string().max(80).optional(),
  landingUrl: z.string().max(1000).nullable().optional(),
  startDate: z.string().max(40).nullable().optional(),
  endDate: z.string().max(40).nullable().optional(),
  estimatedReach: z.string().max(80).nullable().optional(),
  channel: z.enum(CAMPAIGN_CHANNELS).optional(),
  country: z.string().trim().min(2).max(3).optional(),
  format: z.enum(CAMPAIGN_FORMATS).optional(),
  theme: z.enum(CAMPAIGN_THEMES).optional(),
  targetSegment: z.enum(CAMPAIGN_TARGET_SEGMENTS).optional(),
  confidenceScore: z.number().int().min(0).max(100).nullable().optional(),
  sourceCitations: z.array(citationSchema).max(20).optional(),
  lockedFields: z.array(lockableFieldEnum).max(20).optional(),
  autoLockEditedFields: z.boolean().optional(),
  offerIds: z.array(z.string().max(64)).max(50).optional(),
  linkOfferId: z.string().max(64).optional(),
  unlinkOfferId: z.string().max(64).optional(),
  expectedRevision: z.number().int().min(0).optional(),
});

const activationItemSchema = z.object({
  campaignId: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1).max(160),
  channel: z.enum(ACTIVATION_CHANNELS),
  country: z.string().trim().min(2).max(3).optional(),
  format: z.enum(CAMPAIGN_FORMATS).optional(),
  theme: z.enum(CAMPAIGN_THEMES).optional(),
  targetSegment: z.enum(CAMPAIGN_TARGET_SEGMENTS).optional(),
  objective: z.string().max(160).optional(),
  targetAudience: z.string().max(400).optional(),
  keyMessage: z.string().max(600).optional(),
  ctaText: z.string().max(80).optional(),
  landingUrl: z.string().max(1000).nullable().optional(),
  startDate: z.string().max(40).nullable().optional(),
  endDate: z.string().max(40).nullable().optional(),
  estimatedReach: z.string().max(80).nullable().optional(),
  confidenceScore: z.number().int().min(0).max(100),
  sourceCitations: z.array(citationSchema).min(1).max(20),
  imageUrls: z.array(z.string().max(1000)).max(8).optional(),
  videoPreviewUrl: z.string().max(1000).nullable().optional(),
  videoUrl: z.string().max(1000).nullable().optional(),
});

const discoverActivationsBodySchema = z.union([
  z.object({
    activations: z.array(activationItemSchema).min(1).max(50),
  }),
  activationItemSchema,
]);

const batchEnrichSchema = z
  .object({
    limit: z.number().int().optional(),
  })
  .strict();

function mapEnrichError(err: unknown, fallbackMessage: string): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof VaultUnavailableError) {
    throw new HttpError(503, err.code, err.message);
  }
  if (err instanceof TregPolicyError) {
    throw new HttpError(
      err.httpStatus as ContentfulStatusCode,
      err.code,
      err.message,
      err.details,
    );
  }
  if (err instanceof RevisionConflictError) {
    throw new HttpError(409, err.code, err.message, err.details);
  }
  throw new HttpError(
    400,
    "ENRICH_FAILED",
    err instanceof Error ? err.message : fallbackMessage,
  );
}

export function createCampaignsRouter(deps: CampaignsRouteDeps) {
  return (
    new Hono<AppEnv>()
      // #65 GET /api/projects/:id/campaigns
      .get(
        "/api/projects/:id/campaigns",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();

          const brandId = c.req.query("brandId") ?? null;
          const channel = validateCsvEnum(
            c.req.query("channel"),
            CAMPAIGN_CHANNELS,
            "channel",
          );
          const theme = validateCsvEnum(
            c.req.query("theme"),
            CAMPAIGN_THEMES,
            "theme",
          );
          const targetSegment = validateCsvEnum(
            c.req.query("targetSegment"),
            CAMPAIGN_TARGET_SEGMENTS,
            "targetSegment",
          );
          const format = validateCsvEnum(
            c.req.query("format"),
            CAMPAIGN_FORMATS,
            "format",
          );
          const country = c.req.query("country")?.trim() || null;

          const rawStatus = c.req.query("status")?.trim().toLowerCase() || null;
          if (rawStatus && !VALID_STATUSES.has(rawStatus)) {
            throw new HttpError(
              400,
              "INVALID_FILTER",
              `Invalid "status" filter "${rawStatus}". Allowed: active, draft, paused, ended.`,
            );
          }

          const rawMinDays = c.req.query("minDaysLive")?.trim() || null;
          let minDaysLive: number | null = null;
          if (rawMinDays !== null && rawMinDays !== "") {
            if (!/^\d+$/.test(rawMinDays)) {
              throw new HttpError(
                400,
                "INVALID_FILTER",
                'Query parameter "minDaysLive" must be a non-negative integer.',
              );
            }
            minDaysLive = Number.parseInt(rawMinDays, 10);
          }

          const rawSortBy = c.req.query("sortBy")?.trim().toLowerCase() || null;
          if (rawSortBy && !VALID_SORT_KEYS.has(rawSortBy)) {
            throw new HttpError(
              400,
              "INVALID_FILTER",
              `Invalid "sortBy" value "${rawSortBy}". Allowed: variants, longevity, eu_reach, recent.`,
            );
          }

          const result = await queryProjectCampaigns(
            db,
            principal.workspaceId,
            id,
            {
              brandId,
              channel,
              theme,
              targetSegment,
              format,
              country,
              status: rawStatus,
              minDaysLive,
              sortBy: (rawSortBy as CampaignSortKey | null) || "recent",
            },
            { mediaCache: deps.mediaCache },
          );
          if (!result) {
            throw new HttpError(404, "NOT_FOUND", "Project not found.");
          }
          return c.json(result, 200);
        },
      )
      // #28 GET /api/projects/:id/brands/:brandId/campaigns
      .get(
        "/api/projects/:id/brands/:brandId/campaigns",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const items = await listBrandCampaigns(
            db,
            principal.workspaceId,
            id,
            brandId,
            { mediaCache: deps.mediaCache },
          );
          if (items === null) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json({ campaigns: items }, 200);
        },
      )
      // #29 POST /api/projects/:id/brands/:brandId/campaigns
      .post(
        "/api/projects/:id/brands/:brandId/campaigns",
        requireCapability("workspace:write"),
        validateRequest("json", postBrandCampaignSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");

          try {
            if ("action" in body) {
              const grouped = await groupImportedAdsIntoCampaigns(
                db,
                principal.workspaceId,
                id,
                brandId,
                {
                  mediaCache: deps.mediaCache,
                  ...(body.channel ? { channel: body.channel } : {}),
                },
              );
              if (!grouped) {
                throw new HttpError(404, "NOT_FOUND", "Brand not found.");
              }
              return c.json(grouped, 200);
            }

            const created = await createBrandCampaign(
              db,
              principal.workspaceId,
              id,
              brandId,
              body,
              { mediaCache: deps.mediaCache },
            );
            if (!created) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json({ campaign: created }, 201);
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err instanceof RevisionConflictError) {
              throw new HttpError(409, err.code, err.message, err.details);
            }
            throw new HttpError(
              400,
              "INVALID_INPUT",
              err instanceof Error
                ? err.message
                : "Failed to save campaign folder.",
            );
          }
        },
      )
      // #33 POST /api/projects/:id/brands/:brandId/campaigns/discover-activations
      .post(
        "/api/projects/:id/brands/:brandId/campaigns/discover-activations",
        requireCapability("workspace:write"),
        validateRequest("json", discoverActivationsBodySchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");

          const items = "activations" in body ? body.activations : [body];

          try {
            const result = await ingestBrandActivations(
              db,
              principal.workspaceId,
              id,
              brandId,
              items,
              { mediaCache: deps.mediaCache },
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json(
              sanitizeAgentOutput(result),
              result.created.length > 0 ? 201 : 200,
            );
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err instanceof CampaignActivationError) {
              return c.json(
                sanitizeAgentOutput({
                  error: err.message,
                  code: err.code,
                  ...(err.details ? { details: err.details } : {}),
                }),
                err.httpStatus as ContentfulStatusCode,
              );
            }
            if (err instanceof RevisionConflictError) {
              return c.json(
                sanitizeAgentOutput({
                  error: err.message,
                  code: err.code,
                  ...(err.details ? { details: err.details } : {}),
                }),
                409,
              );
            }
            return c.json(
              sanitizeAgentOutput({
                error:
                  err instanceof Error
                    ? err.message
                    : "Failed to ingest brand activations.",
                code: "INVALID_INPUT",
              }),
              400,
            );
          }
        },
      )
      // #34 POST /api/projects/:id/brands/:brandId/campaigns/enrich-reach-batch (owner-only!)
      .post(
        "/api/projects/:id/brands/:brandId/campaigns/enrich-reach-batch",
        requireOwner(),
        requireCapability("treg:paid_and_credentialed"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();

          const rawText = await c.req.text();
          let limit = DEFAULT_BATCH_ENRICH_LIMIT;

          if (rawText.trim().length > 0) {
            let jsonBody: unknown;
            try {
              jsonBody = JSON.parse(rawText);
            } catch {
              throw new HttpError(
                400,
                "INVALID_JSON",
                "Request body must be valid JSON.",
              );
            }
            const parsed = batchEnrichSchema.safeParse(jsonBody);
            if (!parsed.success) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                `Invalid batch enrich request (limit must be an integer; values are clamped to 1..${MAX_BATCH_ENRICH_LIMIT}).`,
                {
                  issues: parsed.error.issues.map((issue) => ({
                    path: issue.path.join("."),
                    message: issue.message,
                    code: issue.code,
                  })),
                },
              );
            }
            if (parsed.data.limit !== undefined) {
              limit = parsed.data.limit;
            }
          }

          try {
            const result = await enrichBrandCampaignsEuReachBatch(
              db,
              principal.workspaceId,
              id,
              brandId,
              { limit },
              {
                vaultOptions: deps.vaultOptions,
                tregTransport: deps.tregTransport,
                safeFetch: deps.safeFetch,
                mediaCache: deps.mediaCache,
              },
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json(result, 200);
          } catch (err) {
            mapEnrichError(
              err,
              "Failed to batch enrich EU DSA reach for brand campaigns.",
            );
          }
        },
      )
      // #32 POST /api/projects/:id/brands/:brandId/campaigns/:campaignId/enrich-reach (owner-only!)
      .post(
        "/api/projects/:id/brands/:brandId/campaigns/:campaignId/enrich-reach",
        requireOwner(),
        requireCapability("treg:paid_and_credentialed"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, campaignId } = c.req.param();

          try {
            const result = await enrichCampaignEuReach(
              db,
              principal.workspaceId,
              id,
              brandId,
              campaignId,
              {
                vaultOptions: deps.vaultOptions,
                tregTransport: deps.tregTransport,
                safeFetch: deps.safeFetch,
                mediaCache: deps.mediaCache,
              },
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Campaign not found.");
            }
            return c.json(result, 200);
          } catch (err) {
            mapEnrichError(err, "Failed to pull EU DSA reach for campaign.");
          }
        },
      )
      // #30 PATCH /api/projects/:id/brands/:brandId/campaigns/:campaignId
      .patch(
        "/api/projects/:id/brands/:brandId/campaigns/:campaignId",
        requireCapability("workspace:write"),
        validateRequest("json", updateCampaignSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, campaignId } = c.req.param();
          const body = c.req.valid("json");

          try {
            const updated = await updateBrandCampaign(
              db,
              principal.workspaceId,
              id,
              brandId,
              campaignId,
              body,
              { mediaCache: deps.mediaCache },
            );
            if (!updated) {
              throw new HttpError(404, "NOT_FOUND", "Campaign not found.");
            }
            return c.json({ campaign: updated }, 200);
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err instanceof RevisionConflictError) {
              throw new HttpError(409, err.code, err.message, err.details);
            }
            throw new HttpError(
              400,
              "INVALID_INPUT",
              err instanceof Error ? err.message : "Failed to update campaign.",
            );
          }
        },
      )
      // #31 DELETE /api/projects/:id/brands/:brandId/campaigns/:campaignId
      .delete(
        "/api/projects/:id/brands/:brandId/campaigns/:campaignId",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, campaignId } = c.req.param();
          const deleted = await deleteBrandCampaign(
            db,
            principal.workspaceId,
            id,
            brandId,
            campaignId,
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "Campaign not found.");
          }
          return c.json({ deleted: true }, 200);
        },
      )
  );
}
