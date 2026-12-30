import { NextResponse } from "next/server";
import { z } from "zod";
import {
  AgentHubError,
  submitAgentDraft,
} from "@/lib/workspace/agent-hub-service";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import { BrandingValidationError } from "@/lib/workspace/branding-evidence-service";
import { BRAND_PROFILE_FIELDS } from "@/lib/workspace/branding-service";
import {
  ACTIVATION_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  CampaignActivationError,
} from "@/lib/workspace/campaigns-service";
import { LibraryValidationError } from "@/lib/workspace/libraries-service";
import {
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  SECURITY_INCIDENT_CATEGORIES,
  SECURITY_INCIDENT_SEVERITIES,
} from "@/lib/workspace/libraries-types";
import {
  CLIENT_POOL_CONFIDENCES,
  TarifsValidationError,
} from "@/lib/workspace/tarifs-types";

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
          })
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
          })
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
      freeEurAtmAmountMonthEur: z.number().finite().min(0).nullable().optional(),
      paidAtmFeeEur: z.number().finite().min(0).nullable().optional(),
      paidAtmFeePct: z.number().finite().min(0).nullable().optional(),
      fxPaymentPct: z.number().finite().min(0).nullable().optional(),
      fxPaymentFixedEur: z.number().finite().min(0).nullable().optional(),
      fxWithdrawalPct: z.number().finite().min(0).nullable().optional(),
      fxWithdrawalFixedEur: z.number().finite().min(0).nullable().optional(),
      interventionCommissionEur: z.number().finite().min(0).nullable().optional(),
      sepaRejectFeeEur: z.number().finite().min(0).nullable().optional(),
      overdraftRateTaegPct: z.number().finite().min(0).nullable().optional(),
      linkedOfferId: z.string().min(1).max(80).nullable().optional(),
      frontDoorHook: z.string().max(300).optional(),
      revenueLevers: z.array(z.string().max(80)).max(20).optional(),
      monetizationNote: z.string().max(2000).optional(),
      baseSnapshotFingerprint: z.string().max(128).optional(),
      baseUpdatedAt: z.string().max(64).optional(),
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
              })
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
              })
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
          })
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
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
]);

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = unifiedDraftSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        sanitizeAgentOutput({
          error: "Invalid agent draft payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        }),
        { status: 400 }
      );
    }

    const result = await submitAgentDraft(id, brandId, parsed.data);
    if (!result) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }

    return NextResponse.json(sanitizeAgentOutput(result), {
      status: result.action === "created" ? 201 : 200,
    });
  } catch (err) {
    if (
      err instanceof AgentHubError ||
      err instanceof LibraryValidationError ||
      err instanceof BrandingValidationError ||
      err instanceof CampaignActivationError ||
      err instanceof TarifsValidationError
    ) {
      return NextResponse.json(
        sanitizeAgentOutput({
          error: err.message,
          code: err.code,
          details: err.details,
        }),
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      sanitizeAgentOutput({
        error: err instanceof Error ? err.message : "Failed to submit agent draft",
      }),
      { status: 400 }
    );
  }
}
