import { NextResponse } from "next/server";
import { z } from "zod";
import {
  AgentHubError,
  submitAgentDraft,
} from "@/lib/workspace/agent-hub-service";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import { BrandingValidationError } from "@/lib/workspace/branding-evidence-service";
import { BRAND_PROFILE_FIELDS } from "@/lib/workspace/branding-service";
import { LibraryValidationError } from "@/lib/workspace/libraries-service";
import {
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  SECURITY_INCIDENT_CATEGORIES,
  SECURITY_INCIDENT_SEVERITIES,
} from "@/lib/workspace/libraries-types";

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
      err instanceof BrandingValidationError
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
