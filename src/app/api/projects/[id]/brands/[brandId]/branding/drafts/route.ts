import { NextResponse } from "next/server";
import { z } from "zod";
import { BRAND_PROFILE_FIELDS } from "@/lib/workspace/branding-service";
import {
  BrandingValidationError,
  createBrandingDraftProposal,
  listBrandBrandingDrafts,
} from "@/lib/workspace/branding-evidence-service";

const citationFieldEnum = z.enum([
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

const createDraftSchema = z.object({
  baseSnapshotFingerprint: z.string().min(1).max(128),
  sourceAgent: z.string().max(120).optional(),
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
  citations: z.array(
    z.object({
      field: citationFieldEnum,
      evidenceRef: z.string().trim().min(1).max(160),
      label: z.string().trim().min(1).max(120),
      url: z.string().trim().min(1).max(1000),
      quote: z.string().max(280).optional(),
      capturedAt: z.string().max(64).optional(),
      inferred: z.boolean().optional(),
    })
  ),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const drafts = await listBrandBrandingDrafts(id, brandId);
  if (drafts === null) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }
  return NextResponse.json({ drafts });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = createDraftSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid cited branding draft JSON structure.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const draft = await createBrandingDraftProposal(id, brandId, parsed.data);
    if (!draft) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ draft }, { status: 201 });
  } catch (err) {
    if (err instanceof BrandingValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to import branding draft" },
      { status: 400 }
    );
  }
}
