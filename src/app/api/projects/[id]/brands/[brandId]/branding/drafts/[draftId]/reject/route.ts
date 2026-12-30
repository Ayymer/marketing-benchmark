import { NextResponse } from "next/server";
import {
  BrandingValidationError,
  rejectBrandingDraftProposal,
} from "@/lib/workspace/branding-evidence-service";

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string; draftId: string }> }
) {
  const { id, brandId, draftId } = await context.params;
  try {
    const draft = await rejectBrandingDraftProposal(id, brandId, draftId);
    if (!draft) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ draft });
  } catch (err) {
    if (err instanceof BrandingValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to reject branding draft" },
      { status: 400 }
    );
  }
}
