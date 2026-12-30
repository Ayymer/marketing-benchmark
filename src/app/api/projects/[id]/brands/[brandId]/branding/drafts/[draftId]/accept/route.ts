import { NextResponse } from "next/server";
import {
  acceptBrandingDraftProposal,
  BrandingValidationError,
} from "@/lib/workspace/branding-evidence-service";

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string; draftId: string }> }
) {
  const { id, brandId, draftId } = await context.params;
  try {
    const result = await acceptBrandingDraftProposal(id, brandId, draftId);
    if (!result) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof BrandingValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to accept branding draft" },
      { status: 400 }
    );
  }
}
