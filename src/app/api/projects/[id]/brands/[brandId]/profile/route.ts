import { NextResponse } from "next/server";
import { z } from "zod";
import {
  BRAND_PROFILE_FIELDS,
  draftBrandProfileFromLatestCapture,
  getBrandProfile,
  saveBrandProfile,
} from "@/lib/workspace/branding-service";

const fieldEnum = z.enum(
  BRAND_PROFILE_FIELDS as [
    "targetAudience",
    "valueProposition",
    "toneOfVoice",
    "visualGuidelines",
    "editorialNotes",
  ]
);

const reasonToBelieveSchema = z.object({
  id: z.string().max(80).default(""),
  claim: z.string().min(1).max(260),
  sourceLabel: z.string().max(100).default("Source"),
  sourceUrl: z.string().min(1).max(1000),
  capturedAt: z.string().max(64).default(""),
  evidenceRef: z.string().max(160).optional(),
  inferred: z.boolean().optional(),
});

const patchProfileSchema = z.object({
  targetAudience: z.string().max(3000).optional(),
  valueProposition: z.string().max(3000).optional(),
  toneOfVoice: z.string().max(3000).optional(),
  visualGuidelines: z.string().max(3000).optional(),
  editorialNotes: z.string().max(3000).optional(),
  lockedFields: z.array(fieldEnum).max(10).optional(),
  autoLockEditedFields: z.boolean().optional(),
  reasonsToBelieve: z.array(reasonToBelieveSchema).max(6).optional(),
});

const postActionSchema = z.object({
  action: z.literal("draft_from_capture"),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const profile = await getBrandProfile(id, brandId);
  if (!profile) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }
  return NextResponse.json({ profile });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = patchProfileSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid branding profile payload", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const profile = await saveBrandProfile(id, brandId, parsed.data);
    if (!profile) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ profile });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save branding profile" },
      { status: 400 }
    );
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = postActionSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Expected action: 'draft_from_capture'" },
        { status: 400 }
      );
    }
    const result = await draftBrandProfileFromLatestCapture(id, brandId);
    if (!result) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to draft branding profile" },
      { status: 500 }
    );
  }
}
