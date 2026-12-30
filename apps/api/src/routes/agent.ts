import {
  ACTIVATION_CHANNELS,
  AgentHubError,
  BRAND_PROFILE_FIELDS,
  BrandingValidationError,
  buildAgentBrandContext,
  CAMPAIGN_FORMATS,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  CampaignActivationError,
  CLIENT_POOL_CONFIDENCES,
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  type ExternalCommsCategory,
  type ExternalCommsSentiment,
  type LibraryItemStatus,
  LibraryValidationError,
  listAgentProjects,
  listExternalCommsItems,
  listSecurityIncidentItems,
  RevisionConflictError,
  SECURITY_INCIDENT_CATEGORIES,
  SECURITY_INCIDENT_SEVERITIES,
  type SecurityIncidentCategory,
  type SecurityIncidentSeverity,
  sanitizeAgentOutput,
  submitAgentDraft,
  TarifsValidationError,
  type UnifiedAgentDraftInput,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import {
  isAuthorized,
  requireCapability,
  requiredCapabilityForAgentDraftTarget,
  toAgentAuthContext,
} from "../auth/rbac.js";
import { type AppEnv, requirePrincipal } from "../http/context.js";
import { HttpError } from "../http/errors.js";

export interface AgentRouteDeps {
  getDb: () => AppDb;
}

const libraryCitationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

const brandingCitationFieldEnum = z.enum([
  ...(BRAND_PROFILE_FIELDS as [
    "targetAudience",
    "valueProposition",
    "toneOfVoice",
    "visualGuidelines",
    "editorialNotes",
  ]),
  "reasonsToBelieve",
  "showcaseItems",
]);

const brandingCitationSchema = z.object({
  field: brandingCitationFieldEnum,
  evidenceRef: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(280).optional(),
  capturedAt: z.string().max(64).optional(),
  inferred: z.boolean().optional(),
});

const unifiedDraftSchema = z.discriminatedUnion("target", [
  z.object({
    target: z.literal("external_comms"),
    sourceAgent: z.string().max(120).optional(),
    itemId: z.string().min(1).max(80).optional(),
    payload: z.object({
      title: z.string().min(1).max(200).optional(),
      category: z.enum(EXTERNAL_COMMS_CATEGORIES).optional(),
      summary: z.string().max(3000).optional(),
      sourceUrl: z.string().max(1000).nullable().optional(),
      publishedAt: z.string().max(64).nullable().optional(),
      sentiment: z.enum(EXTERNAL_COMMS_SENTIMENTS).optional(),
      expectedRevision: z.number().int().min(0).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("security_incidents"),
    sourceAgent: z.string().max(120).optional(),
    itemId: z.string().min(1).max(80).optional(),
    payload: z.object({
      title: z.string().min(1).max(200).optional(),
      category: z.enum(SECURITY_INCIDENT_CATEGORIES).optional(),
      severity: z.enum(SECURITY_INCIDENT_SEVERITIES).optional(),
      summary: z.string().max(3000).optional(),
      sourceUrl: z.string().max(1000).nullable().optional(),
      occurredAt: z.string().max(64).nullable().optional(),
      expectedRevision: z.number().int().min(0).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("offer"),
    sourceAgent: z.string().max(120).optional(),
    offerId: z.string().min(1).max(80).optional(),
    payload: z.object({
      title: z.string().min(1).max(160).optional(),
      category: z.string().max(80).optional(),
      priceSummary: z.string().max(200).optional(),
      conditions: z.string().max(1000).optional(),
      welcomeBonus: z.string().max(200).optional(),
      targetInsight: z.string().max(600).optional(),
      sourceUrl: z.string().max(1000).nullable().optional(),
      expectedRevision: z.number().int().min(0).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("branding"),
    sourceAgent: z.string().max(120).optional(),
    payload: z.object({
      baseSnapshotFingerprint: z.string().min(1).max(128),
      notes: z.string().max(1000).optional(),
      proposedProfile: z
        .object({
          targetAudience: z.string().max(3000).optional(),
          valueProposition: z.string().max(3000).optional(),
          toneOfVoice: z.string().max(3000).optional(),
          visualGuidelines: z.string().max(3000).optional(),
          editorialNotes: z.string().max(3000).optional(),
        })
        .optional(),
      proposedReasonsToBelieve: z
        .array(
          z.object({
            claim: z.string().min(1).max(260),
            sourceLabel: z.string().max(100).default("Source"),
            sourceUrl: z.string().min(1).max(1000),
            evidenceRef: z.string().min(1).max(160),
            capturedAt: z.string().max(64).optional(),
            inferred: z.boolean().optional(),
          }),
        )
        .max(6)
        .optional(),
      proposedShowcaseItems: z
        .array(
          z.object({
            kind: z.enum(["homepage_hero", "ad_creative", "brand_visual"]),
            title: z.string().min(1).max(100),
            imageUrl: z.string().max(1000).nullable().optional(),
            signaturePhrase: z.string().min(1).max(260),
            visualCue: z.string().max(260).default(""),
            takeaway: z.string().min(1).max(320),
            sourceLabel: z.string().max(100).default("Source"),
            sourceUrl: z.string().min(1).max(1000),
            evidenceRef: z.string().min(1).max(160),
            capturedAt: z.string().max(64).optional(),
            inferred: z.boolean().optional(),
          }),
        )
        .max(6)
        .optional(),
    }),
    citations: z.array(brandingCitationSchema).max(40).optional(),
  }),
  z.object({
    target: z.literal("brand_activation"),
    sourceAgent: z.string().max(120).optional(),
    campaignId: z.string().min(1).max(80).optional(),
    payload: z.object({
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
      imageUrls: z.array(z.string().max(1000)).max(8).optional(),
      videoPreviewUrl: z.string().max(1000).nullable().optional(),
      videoUrl: z.string().max(1000).nullable().optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("tarif"),
    sourceAgent: z.string().max(120).optional(),
    scheduleId: z.string().min(1).max(80).optional(),
    payload: z.object({
      bankName: z.string().trim().min(1).max(140).optional(),
      offerName: z.string().trim().min(1).max(160).optional(),
      effectiveDate: z.string().max(64).nullable().optional(),
      sourcePdfUrl: z.string().max(1000).nullable().optional(),
      sourcePdfSha256: z.string().max(128).nullable().optional(),
      monthlySubscriptionEur: z.number().finite().min(0).nullable().optional(),
      annualAccountFeeEur: z.number().finite().min(0).nullable().optional(),
      annualCardFeeEur: z.number().finite().min(0).nullable().optional(),
      inactivityFeeMonthEur: z.number().finite().min(0).nullable().optional(),
      freeEurAtmUnlimited: z.boolean().nullable().optional(),
      freeEurAtmCountMonth: z.number().int().min(0).nullable().optional(),
      freeEurAtmAmountMonthEur: z
        .number()
        .finite()
        .min(0)
        .nullable()
        .optional(),
      paidAtmFeeEur: z.number().finite().min(0).nullable().optional(),
      paidAtmFeePct: z.number().finite().min(0).nullable().optional(),
      fxPaymentPct: z.number().finite().min(0).nullable().optional(),
      fxPaymentFixedEur: z.number().finite().min(0).nullable().optional(),
      fxWithdrawalPct: z.number().finite().min(0).nullable().optional(),
      fxWithdrawalFixedEur: z.number().finite().min(0).nullable().optional(),
      interventionCommissionEur: z
        .number()
        .finite()
        .min(0)
        .nullable()
        .optional(),
      sepaRejectFeeEur: z.number().finite().min(0).nullable().optional(),
      overdraftRateTaegPct: z.number().finite().min(0).nullable().optional(),
      linkedOfferId: z.string().min(1).max(80).nullable().optional(),
      frontDoorHook: z.string().max(300).optional(),
      revenueLevers: z.array(z.string().max(80)).max(20).optional(),
      monetizationNote: z.string().max(2000).optional(),
      baseSnapshotFingerprint: z.string().max(128).optional(),
      baseUpdatedAt: z.string().max(64).optional(),
      expectedRevision: z.number().int().min(0).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("client_pool"),
    sourceAgent: z.string().max(120).optional(),
    payload: z.object({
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
      baseSnapshotFingerprint: z.string().max(128).optional(),
      baseUpdatedAt: z.string().max(64).optional(),
      expectedRevision: z.number().int().min(0).optional(),
      expectedUpdatedAt: z.string().max(64).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
]);

function mapAgentDomainError(err: unknown, fallbackMessage: string): never {
  if (err instanceof HttpError) throw err;
  if (
    err instanceof AgentHubError ||
    err instanceof LibraryValidationError ||
    err instanceof BrandingValidationError ||
    err instanceof CampaignActivationError ||
    err instanceof TarifsValidationError
  ) {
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
    "INVALID_INPUT",
    err instanceof Error ? err.message : fallbackMessage,
  );
}

export function createAgentRouter(deps: AgentRouteDeps) {
  return (
    new Hono<AppEnv>()
      // #1 GET /api/agent/projects
      .get(
        "/api/agent/projects",
        requireCapability("agent:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          c.header("Cache-Control", "no-store");
          const payload = await listAgentProjects(db, principal.workspaceId);
          return c.json(sanitizeAgentOutput(payload), 200);
        },
      )
      // #2 GET /api/agent/projects/:id/brands/:brandId/context
      .get(
        "/api/agent/projects/:id/brands/:brandId/context",
        requireCapability("agent:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          c.header("Cache-Control", "no-store");
          const bundle = await buildAgentBrandContext(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (!bundle) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json(sanitizeAgentOutput(bundle), 200);
        },
      )
      // NEW: GET /api/agent/projects/:id/brands/:brandId/libraries/:library
      .get(
        "/api/agent/projects/:id/brands/:brandId/libraries/:library",
        requireCapability("agent:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, library } = c.req.param();
          c.header("Cache-Control", "no-store");

          if (
            library !== "external_comms" &&
            library !== "security_incidents"
          ) {
            throw new HttpError(
              400,
              "INVALID_LIBRARY",
              'Library must be "external_comms" or "security_incidents".',
            );
          }

          const status = c.req.query("status") || undefined;
          const category = c.req.query("category") || undefined;

          try {
            if (library === "external_comms") {
              const sentiment = c.req.query("sentiment") || undefined;
              const items = await listExternalCommsItems(
                db,
                principal.workspaceId,
                id,
                brandId,
                {
                  status: status as LibraryItemStatus | undefined,
                  category: category as ExternalCommsCategory | undefined,
                  sentiment: sentiment as ExternalCommsSentiment | undefined,
                },
              );
              if (items === null) {
                throw new HttpError(404, "NOT_FOUND", "Brand not found.");
              }
              return c.json(sanitizeAgentOutput({ library, items }), 200);
            }

            const severity = c.req.query("severity") || undefined;
            const items = await listSecurityIncidentItems(
              db,
              principal.workspaceId,
              id,
              brandId,
              {
                status: status as LibraryItemStatus | undefined,
                category: category as SecurityIncidentCategory | undefined,
                severity: severity as SecurityIncidentSeverity | undefined,
              },
            );
            if (items === null) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json(sanitizeAgentOutput({ library, items }), 200);
          } catch (err) {
            mapAgentDomainError(err, "Failed to list library items.");
          }
        },
      )
      // #3 POST /api/agent/projects/:id/brands/:brandId/drafts
      .post("/api/agent/projects/:id/brands/:brandId/drafts", async (c) => {
        const db = c.get("db") ?? deps.getDb();
        const principal = requirePrincipal(c);
        const { id, brandId } = c.req.param();
        c.header("Cache-Control", "no-store");

        // Fail closed before parsing body for callers who cannot write ANY draft target
        const canDraft = isAuthorized(principal, "drafts:submit", c.req.path);
        const canTarif = isAuthorized(
          principal,
          "tarifs:agent_write_unlocked",
          c.req.path,
        );
        if (!canDraft.allowed && !canTarif.allowed) {
          throw new HttpError(403, canDraft.code, canDraft.reason);
        }

        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch {
          throw new HttpError(
            400,
            "INVALID_JSON",
            "Invalid JSON request body.",
          );
        }

        const parsed = unifiedDraftSchema.safeParse(rawBody);
        if (!parsed.success) {
          throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "Invalid agent draft payload.",
            {
              issues: parsed.error.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
                code: issue.code,
              })),
            },
          );
        }

        // Enforce exact per-target capability: `tarif` / `client_pool` require
        // opt-in `agent:write_unlocked_tarif` (403 under plain `agent:draft`).
        const requiredCapability = requiredCapabilityForAgentDraftTarget(
          parsed.data.target,
        );
        const decision = isAuthorized(
          principal,
          requiredCapability,
          c.req.path,
        );
        if (!decision.allowed) {
          throw new HttpError(403, decision.code, decision.reason);
        }

        const authCtx = toAgentAuthContext(principal);

        try {
          // Intentionally omit `mediaCache` so agent `brand_activation` drafts
          // strictly enforce `{ autoCacheMedia: false }` with zero media cache calls.
          const result = await submitAgentDraft(
            db,
            authCtx,
            id,
            brandId,
            parsed.data as UnifiedAgentDraftInput,
          );
          if (!result) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json(
            sanitizeAgentOutput(result),
            result.action === "created" ? 201 : 200,
          );
        } catch (err) {
          mapAgentDomainError(err, "Failed to submit agent draft.");
        }
      })
  );
}
