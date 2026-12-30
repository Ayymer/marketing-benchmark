import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import {
  getClientPoolEstimate,
  updateClientPoolEstimate,
} from "@/lib/workspace/client-pool-service";
import {
  CLIENT_POOL_CONFIDENCES,
  TarifsValidationError,
} from "@/lib/workspace/tarifs-types";

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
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
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  actor: z.enum(["human", "agent"]).optional(),
});

function resolveActor(
  request: Request,
  bodyActor?: "human" | "agent"
): "human" | "agent" {
  const headerActor = request.headers.get("x-benchmark-actor")?.trim().toLowerCase();
  if (headerActor === "agent" || bodyActor === "agent") return "agent";
  return "human";
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const result = await getClientPoolEstimate(id, brandId);
  if (!result.brandExists) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }
  return NextResponse.json(
    sanitizeAgentOutput({ estimate: result.estimate }),
    { headers: { "cache-control": "no-store" } }
  );
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = patchClientPoolSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid client pool patch payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const { actor: bodyActor, ...patch } = parsed.data;
    const actor = resolveActor(request, bodyActor);
    const estimate = await updateClientPoolEstimate(id, brandId, patch, {
      actor,
    });
    if (!estimate) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json(sanitizeAgentOutput({ estimate }));
  } catch (err) {
    if (err instanceof TarifsValidationError) {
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
        error:
          err instanceof Error
            ? err.message
            : "Failed to update client pool estimate",
      }),
      { status: 400 }
    );
  }
}
