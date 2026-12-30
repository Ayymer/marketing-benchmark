import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import {
  ACTIVATION_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  CampaignActivationError,
  ingestBrandActivations,
} from "@/lib/workspace/campaigns-service";

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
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

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = discoverActivationsBodySchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        sanitizeAgentOutput({
          error: "Invalid brand activations discovery payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        }),
        { status: 400 }
      );
    }

    const items =
      "activations" in parsed.data ? parsed.data.activations : [parsed.data];

    const result = await ingestBrandActivations(id, brandId, items);
    if (!result) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }

    return NextResponse.json(sanitizeAgentOutput(result), {
      status: result.created.length > 0 ? 201 : 200,
    });
  } catch (err) {
    if (err instanceof CampaignActivationError) {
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
            : "Failed to ingest brand activations",
      }),
      { status: 400 }
    );
  }
}
