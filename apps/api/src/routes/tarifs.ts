import {
  buildProjectMonetizationReport,
  CLIENT_POOL_CONFIDENCES,
  createFeeSchedule,
  deleteFeeSchedule,
  deleteTarifPdfWatch,
  FEE_SCHEDULE_SOURCE_TYPES,
  type FeeScheduleSourceType,
  getClientPoolEstimate,
  getFeeSchedule,
  listFeeScheduleSnapshots,
  listProjectFeeSchedules,
  listTarifPdfWatches,
  RevisionConflictError,
  recomputeClientPoolEstimate,
  type SafeFetchPort,
  SsrfBlockedError,
  safeFetch,
  sanitizeAgentOutput,
  syncDatagouvTarifs,
  TarifsValidationError,
  type UrlValidatorPort,
  updateClientPoolEstimate,
  updateFeeSchedule,
  watchTarifPdf,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface TarifsRouteDeps {
  getDb: () => AppDb;
  safeFetch?: SafeFetchPort;
  urlValidator?: UrlValidatorPort;
}

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

const nullableFeeNumber = z.number().finite().min(0).nullable().optional();
const nullableIntNumber = z.number().int().min(0).nullable().optional();

// Actor is derived strictly from verified principal (`"human"` on human routes);
// any spoofable `actor` field in the request body is stripped/ignored.
const createFeeScheduleSchema = z.object({
  brandId: z.string().min(1).max(80).nullable().optional(),
  bankName: z.string().trim().min(1).max(140),
  offerName: z.string().trim().min(1).max(160),
  isMarketBenchmark: z.boolean().optional(),
  effectiveDate: z.string().max(64).nullable().optional(),
  sourceType: z.enum(FEE_SCHEDULE_SOURCE_TYPES).optional(),
  sourcePdfUrl: z.string().max(1000).nullable().optional(),
  sourcePdfSha256: z.string().max(128).nullable().optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  monthlySubscriptionEur: nullableFeeNumber,
  annualAccountFeeEur: nullableFeeNumber,
  annualCardFeeEur: nullableFeeNumber,
  inactivityFeeMonthEur: nullableFeeNumber,
  freeEurAtmUnlimited: z.boolean().nullable().optional(),
  freeEurAtmCountMonth: nullableIntNumber,
  freeEurAtmAmountMonthEur: nullableFeeNumber,
  paidAtmFeeEur: nullableFeeNumber,
  paidAtmFeePct: nullableFeeNumber,
  fxPaymentPct: nullableFeeNumber,
  fxPaymentFixedEur: nullableFeeNumber,
  fxWithdrawalPct: nullableFeeNumber,
  fxWithdrawalFixedEur: nullableFeeNumber,
  interventionCommissionEur: nullableFeeNumber,
  sepaRejectFeeEur: nullableFeeNumber,
  overdraftRateTaegPct: nullableFeeNumber,
  linkedOfferId: z.string().min(1).max(80).nullable().optional(),
  frontDoorHook: z.string().max(300).optional(),
  revenueLevers: z.array(z.string().max(80)).max(20).optional(),
  monetizationNote: z.string().max(2000).optional(),
});

const updateFeeScheduleSchema = z.object({
  brandId: z.string().min(1).max(80).nullable().optional(),
  bankName: z.string().trim().min(1).max(140).optional(),
  offerName: z.string().trim().min(1).max(160).optional(),
  isMarketBenchmark: z.boolean().optional(),
  effectiveDate: z.string().max(64).nullable().optional(),
  sourceType: z.enum(FEE_SCHEDULE_SOURCE_TYPES).optional(),
  sourcePdfUrl: z.string().max(1000).nullable().optional(),
  sourcePdfSha256: z.string().max(128).nullable().optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  monthlySubscriptionEur: nullableFeeNumber,
  annualAccountFeeEur: nullableFeeNumber,
  annualCardFeeEur: nullableFeeNumber,
  inactivityFeeMonthEur: nullableFeeNumber,
  freeEurAtmUnlimited: z.boolean().nullable().optional(),
  freeEurAtmCountMonth: nullableIntNumber,
  freeEurAtmAmountMonthEur: nullableFeeNumber,
  paidAtmFeeEur: nullableFeeNumber,
  paidAtmFeePct: nullableFeeNumber,
  fxPaymentPct: nullableFeeNumber,
  fxPaymentFixedEur: nullableFeeNumber,
  fxWithdrawalPct: nullableFeeNumber,
  fxWithdrawalFixedEur: nullableFeeNumber,
  interventionCommissionEur: nullableFeeNumber,
  sepaRejectFeeEur: nullableFeeNumber,
  overdraftRateTaegPct: nullableFeeNumber,
  linkedOfferId: z.string().min(1).max(80).nullable().optional(),
  frontDoorHook: z.string().max(300).optional(),
  revenueLevers: z.array(z.string().max(80)).max(20).optional(),
  monetizationNote: z.string().max(2000).optional(),
  expectedRevision: z.number().int().min(0).optional(),
  expectedUpdatedAt: z.string().max(64).optional(),
});

const syncDatagouvSchema = z
  .object({
    force: z.boolean().optional(),
    sourceUrl: z.string().max(1000).optional(),
  })
  .optional();

const watchPdfSchema = z
  .object({
    pdfUrl: z.string().trim().min(1).max(1000).optional(),
    watchId: z.string().trim().min(1).max(80).optional(),
    label: z.string().max(160).optional(),
    force: z.boolean().optional(),
  })
  .refine((d) => Boolean(d.pdfUrl || d.watchId), {
    message: "Either pdfUrl or watchId is required.",
  });

const patchClientPoolSchema = z.object({
  confidence: z.enum(CLIENT_POOL_CONFIDENCES).optional(),
  acquisitionDemographics: z
    .object({
      poolLabel: z.literal("Active Acquisition Pool").optional(),
      methodologyNote: z.string().max(600).optional(),
      totalObservedEuReach: z.number().finite().min(0).optional(),
      enrichedAdsCount: z.number().int().min(0).optional(),
      malePct: z.number().finite().min(0).max(100).nullable().optional(),
      femalePct: z.number().finite().min(0).max(100).nullable().optional(),
      unknownPct: z.number().finite().min(0).max(100).nullable().optional(),
      topAgeRange: z.string().max(30).nullable().optional(),
      topAgePct: z.number().finite().min(0).max(100).nullable().optional(),
      ageBreakdown: z
        .array(
          z.object({
            ageRange: z.string().min(1).max(30),
            reach: z.number().finite().min(0),
            pct: z.number().finite().min(0).max(100),
          }),
        )
        .max(20)
        .optional(),
    })
    .optional(),
  geoDistribution: z
    .object({
      primaryCountry: z.string().max(12).optional(),
      locations: z
        .array(
          z.object({
            name: z.string().min(1).max(80),
            reachWeightPct: z.number().finite().min(0).max(100),
            source: z.string().max(60),
          }),
        )
        .max(30)
        .optional(),
      hqCity: z.string().max(100).nullable().optional(),
      hqPostalCode: z.string().max(24).nullable().optional(),
      openEstablishments: z.number().int().min(0).nullable().optional(),
    })
    .optional(),
  segmentSignals: z
    .array(
      z.object({
        signalType: z.enum([
          "eu_dsa_demographics",
          "campaign_intent",
          "mobile_app",
          "offer_tier",
          "sirene_regional",
          "manual",
        ]),
        label: z.string().min(1).max(140),
        detail: z.string().max(400),
        personaImpact: z
          .enum([
            "everyday_digital_pct",
            "frequent_traveler_pct",
            "investor_affluent_pct",
            "occasional_edge_pct",
          ])
          .optional(),
        evidenceRef: z.string().max(160).optional(),
      }),
    )
    .max(40)
    .optional(),
  personaMix: z
    .object({
      everyday_digital_pct: z.number().finite().min(0).optional(),
      frequent_traveler_pct: z.number().finite().min(0).optional(),
      investor_affluent_pct: z.number().finite().min(0).optional(),
      occasional_edge_pct: z.number().finite().min(0).optional(),
    })
    .optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  expectedRevision: z.number().int().min(0).optional(),
  expectedUpdatedAt: z.string().max(64).optional(),
});

const recomputeClientPoolSchema = z
  .object({
    sireneRegionalOverride: z
      .object({
        hqCity: z.string().max(100).nullable().optional(),
        hqPostalCode: z.string().max(24).nullable().optional(),
        openEstablishments: z.number().int().min(0).nullable().optional(),
        regions: z.array(z.string().max(80)).max(20).optional(),
      })
      .optional(),
  })
  .optional();

function resolveSafeFetchPort(deps: TarifsRouteDeps): SafeFetchPort {
  if (deps.safeFetch) {
    return deps.safeFetch;
  }
  return async (url, options) => {
    if (deps.urlValidator) {
      try {
        await deps.urlValidator.validatePublicUrl(url);
      } catch (err) {
        return {
          ok: false,
          status: 0,
          headers: {},
          contentType: null,
          text: "",
          byteLength: 0,
          isBinary: false,
          truncated: false,
          ssrfBlocked: true,
          error:
            err instanceof Error
              ? err.message
              : "Target URL blocked by SSRF policy.",
        };
      }
    }
    try {
      return await safeFetch(url, options);
    } catch (err) {
      if (err instanceof SsrfBlockedError) {
        return {
          ok: false,
          status: 0,
          headers: {},
          contentType: null,
          text: "",
          byteLength: 0,
          isBinary: false,
          truncated: false,
          ssrfBlocked: true,
          error: err.message,
        };
      }
      throw err;
    }
  };
}

function mapTarifsError(err: unknown, fallbackMessage: string): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof TarifsValidationError) {
    throw new HttpError(
      err.httpStatus as ContentfulStatusCode,
      err.code,
      sanitizeAgentOutput(err.message),
      err.details ? sanitizeAgentOutput(err.details) : undefined,
    );
  }
  if (err instanceof RevisionConflictError) {
    throw new HttpError(
      409,
      err.code,
      sanitizeAgentOutput(err.message),
      err.details ? sanitizeAgentOutput(err.details) : undefined,
    );
  }
  throw new HttpError(
    400,
    "INVALID_INPUT",
    sanitizeAgentOutput(err instanceof Error ? err.message : fallbackMessage),
  );
}

export function createTarifsRouter(deps: TarifsRouteDeps) {
  const safeFetchPort = resolveSafeFetchPort(deps);

  return (
    new Hono<AppEnv>()
      // #91 GET /api/projects/:id/tarifs/monetization (registered before /:scheduleId)
      .get(
        "/api/projects/:id/tarifs/monetization",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();
          const report = await buildProjectMonetizationReport(
            db,
            principal.workspaceId,
            id,
          );
          if (!report) {
            throw new HttpError(404, "NOT_FOUND", "Project not found.");
          }
          c.header("Cache-Control", "no-store");
          return c.json(sanitizeAgentOutput(report), 200);
        },
      )
      // #92 POST /api/projects/:id/tarifs/sync-datagouv (registered before /:scheduleId)
      .post(
        "/api/projects/:id/tarifs/sync-datagouv",
        requireCapability("media:cache_and_sync"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();

          let rawBody: unknown;
          const rawText = await c.req.text();
          if (rawText.trim().length > 0) {
            try {
              rawBody = JSON.parse(rawText);
            } catch {
              throw new HttpError(
                400,
                "INVALID_JSON",
                "Invalid JSON request body.",
              );
            }
          }

          const parsed = syncDatagouvSchema.safeParse(rawBody);
          if (!parsed.success) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              "Invalid sync-datagouv request body.",
              {
                issues: parsed.error.issues.map((issue) => ({
                  path: issue.path.join("."),
                  message: issue.message,
                  code: issue.code,
                })),
              },
            );
          }

          try {
            const result = await syncDatagouvTarifs(
              db,
              principal.workspaceId,
              id,
              {
                force: parsed.data?.force,
                sourceUrl: parsed.data?.sourceUrl,
                safeFetch: safeFetchPort,
              },
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Project not found.");
            }
            return c.json(sanitizeAgentOutput(result), 200);
          } catch (err) {
            mapTarifsError(err, "Failed to sync data.gouv banking tarifs.");
          }
        },
      )
      // #86 GET /api/projects/:id/tarifs
      .get(
        "/api/projects/:id/tarifs",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();

          const brandId = c.req.query("brandId") || undefined;
          const includeBenchmarksParam = c.req.query("includeBenchmarks");
          const onlyBenchmarks = c.req.query("onlyBenchmarks") === "true";
          const rawSourceType = c.req.query("sourceType")?.trim() || undefined;

          let sourceTypeFilter: FeeScheduleSourceType | undefined;
          if (rawSourceType !== undefined) {
            if (
              !(FEE_SCHEDULE_SOURCE_TYPES as readonly string[]).includes(
                rawSourceType,
              )
            ) {
              throw new HttpError(
                400,
                "INVALID_INPUT",
                `Invalid "sourceType" filter "${rawSourceType}". Allowed: ${FEE_SCHEDULE_SOURCE_TYPES.join(", ")}.`,
              );
            }
            sourceTypeFilter = rawSourceType as FeeScheduleSourceType;
          }

          try {
            const schedules = await listProjectFeeSchedules(
              db,
              principal.workspaceId,
              id,
              {
                brandId,
                onlyBenchmarks,
                ...(includeBenchmarksParam !== undefined
                  ? { includeBenchmarks: includeBenchmarksParam !== "false" }
                  : {}),
              },
            );
            if (schedules === null) {
              throw new HttpError(404, "NOT_FOUND", "Project not found.");
            }
            const filtered = sourceTypeFilter
              ? schedules.filter((s) => s.sourceType === sourceTypeFilter)
              : schedules;

            c.header("Cache-Control", "no-store");
            return c.json(sanitizeAgentOutput({ schedules: filtered }), 200);
          } catch (err) {
            mapTarifsError(err, "Failed to list fee schedules.");
          }
        },
      )
      // #87 POST /api/projects/:id/tarifs
      .post(
        "/api/projects/:id/tarifs",
        requireCapability("workspace:write"),
        validateRequest("json", createFeeScheduleSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();
          const body = c.req.valid("json");
          const actor = principal.actor;

          try {
            const schedule = await createFeeSchedule(
              db,
              principal.workspaceId,
              id,
              body,
              { actor },
            );
            if (!schedule) {
              throw new HttpError(404, "NOT_FOUND", "Project not found.");
            }
            return c.json(sanitizeAgentOutput({ schedule }), 201);
          } catch (err) {
            mapTarifsError(err, "Failed to create fee schedule.");
          }
        },
      )
      // #88 GET /api/projects/:id/tarifs/:scheduleId
      .get(
        "/api/projects/:id/tarifs/:scheduleId",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, scheduleId } = c.req.param();
          const schedule = await getFeeSchedule(
            db,
            principal.workspaceId,
            id,
            scheduleId,
          );
          if (!schedule) {
            throw new HttpError(404, "NOT_FOUND", "Fee schedule not found.");
          }
          const snapshots =
            (await listFeeScheduleSnapshots(
              db,
              principal.workspaceId,
              id,
              scheduleId,
            )) ?? [];
          c.header("Cache-Control", "no-store");
          return c.json(sanitizeAgentOutput({ schedule, snapshots }), 200);
        },
      )
      // #89 PATCH /api/projects/:id/tarifs/:scheduleId
      .patch(
        "/api/projects/:id/tarifs/:scheduleId",
        requireCapability("workspace:write"),
        validateRequest("json", updateFeeScheduleSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, scheduleId } = c.req.param();
          const body = c.req.valid("json");
          const actor = principal.actor;

          try {
            const schedule = await updateFeeSchedule(
              db,
              principal.workspaceId,
              id,
              scheduleId,
              body,
              { actor },
            );
            if (!schedule) {
              throw new HttpError(404, "NOT_FOUND", "Fee schedule not found.");
            }
            return c.json(sanitizeAgentOutput({ schedule }), 200);
          } catch (err) {
            mapTarifsError(err, "Failed to update fee schedule.");
          }
        },
      )
      // #90 DELETE /api/projects/:id/tarifs/:scheduleId
      .delete(
        "/api/projects/:id/tarifs/:scheduleId",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, scheduleId } = c.req.param();
          const actor = principal.actor;

          try {
            const deleted = await deleteFeeSchedule(
              db,
              principal.workspaceId,
              id,
              scheduleId,
              { actor },
            );
            if (!deleted) {
              throw new HttpError(404, "NOT_FOUND", "Fee schedule not found.");
            }
            return c.json({ deleted: true, scheduleId }, 200);
          } catch (err) {
            mapTarifsError(err, "Failed to delete fee schedule.");
          }
        },
      )
      // #61 GET /api/projects/:id/brands/:brandId/tarifs/watch-pdf
      .get(
        "/api/projects/:id/brands/:brandId/tarifs/watch-pdf",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const watches = await listTarifPdfWatches(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (watches === null) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          c.header("Cache-Control", "no-store");
          return c.json(sanitizeAgentOutput({ watches }), 200);
        },
      )
      // #62 POST /api/projects/:id/brands/:brandId/tarifs/watch-pdf
      // Parity invariant: 201 on outcome === "initial", 200 on "changed" | "unchanged".
      .post(
        "/api/projects/:id/brands/:brandId/tarifs/watch-pdf",
        requireCapability("media:cache_and_sync"),
        validateRequest("json", watchPdfSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");

          try {
            const result = await watchTarifPdf(
              db,
              principal.workspaceId,
              id,
              brandId,
              body,
              { safeFetch: safeFetchPort },
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json(
              sanitizeAgentOutput(result),
              result.outcome === "initial" ? 201 : 200,
            );
          } catch (err) {
            mapTarifsError(err, "Failed to watch brochure PDF.");
          }
        },
      )
      // #63 DELETE /api/projects/:id/brands/:brandId/tarifs/watch-pdf
      .delete(
        "/api/projects/:id/brands/:brandId/tarifs/watch-pdf",
        requireCapability("media:cache_and_sync"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();

          let watchId = c.req.query("watchId")?.trim() || "";
          if (!watchId) {
            const rawText = await c.req.text();
            if (rawText.trim().length > 0) {
              try {
                const parsed = JSON.parse(rawText) as { watchId?: unknown };
                if (typeof parsed.watchId === "string") {
                  watchId = parsed.watchId.trim();
                }
              } catch {
                // ignore malformed body on DELETE
              }
            }
          }

          if (!watchId) {
            throw new HttpError(
              400,
              "INVALID_INPUT",
              "watchId query parameter or body field is required.",
            );
          }

          const deleted = await deleteTarifPdfWatch(
            db,
            principal.workspaceId,
            id,
            brandId,
            watchId,
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "PDF watch not found.");
          }
          return c.json({ deleted: true, watchId }, 200);
        },
      )
      // #64 DELETE /api/projects/:id/brands/:brandId/tarifs/watch-pdf/:watchId
      .delete(
        "/api/projects/:id/brands/:brandId/tarifs/watch-pdf/:watchId",
        requireCapability("media:cache_and_sync"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, watchId } = c.req.param();

          const deleted = await deleteTarifPdfWatch(
            db,
            principal.workspaceId,
            id,
            brandId,
            watchId,
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "PDF watch not found.");
          }
          return c.json({ deleted: true, watchId }, 200);
        },
      )
      // #41 GET /api/projects/:id/brands/:brandId/client-pool
      .get(
        "/api/projects/:id/brands/:brandId/client-pool",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const result = await getClientPoolEstimate(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (!result.brandExists) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          c.header("Cache-Control", "no-store");
          return c.json(
            sanitizeAgentOutput({ estimate: result.estimate }),
            200,
          );
        },
      )
      // #42 PATCH /api/projects/:id/brands/:brandId/client-pool
      .patch(
        "/api/projects/:id/brands/:brandId/client-pool",
        requireCapability("workspace:write"),
        validateRequest("json", patchClientPoolSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");
          const actor = principal.actor;

          try {
            const estimate = await updateClientPoolEstimate(
              db,
              principal.workspaceId,
              id,
              brandId,
              body,
              { actor },
            );
            if (!estimate) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json(sanitizeAgentOutput({ estimate }), 200);
          } catch (err) {
            mapTarifsError(err, "Failed to update client pool estimate.");
          }
        },
      )
      // #43 POST /api/projects/:id/brands/:brandId/client-pool/recompute
      .post(
        "/api/projects/:id/brands/:brandId/client-pool/recompute",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();

          let rawBody: unknown;
          const rawText = await c.req.text();
          if (rawText.trim().length > 0) {
            try {
              rawBody = JSON.parse(rawText);
            } catch {
              throw new HttpError(
                400,
                "INVALID_JSON",
                "Invalid JSON request body.",
              );
            }
          }

          const parsed = recomputeClientPoolSchema.safeParse(rawBody);
          if (!parsed.success) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              "Invalid client-pool recompute payload.",
              {
                issues: parsed.error.issues.map((issue) => ({
                  path: issue.path.join("."),
                  message: issue.message,
                  code: issue.code,
                })),
              },
            );
          }

          try {
            const result = await recomputeClientPoolEstimate(
              db,
              principal.workspaceId,
              id,
              brandId,
              {
                sireneRegionalOverride: parsed.data?.sireneRegionalOverride,
              },
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json(sanitizeAgentOutput(result), 200);
          } catch (err) {
            mapTarifsError(err, "Failed to recompute client pool estimate.");
          }
        },
      )
  );
}
