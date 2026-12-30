import { NextResponse } from "next/server";
import { z } from "zod";
import {
  BrandingValidationError,
  deleteBrandSearchSnippet,
  SEARCH_ENGINES,
  updateBrandSearchSnippet,
} from "@/lib/workspace/branding-evidence-service";

const patchSnippetSchema = z.object({
  engine: z.enum(SEARCH_ENGINES).optional(),
  query: z.string().min(1).max(240).optional(),
  locale: z.string().max(32).optional(),
  capturedDate: z.string().max(40).optional(),
  publisher: z.string().max(140).optional(),
  url: z.string().min(1).max(1000).optional(),
  snippet: z.string().min(1).max(1200).optional(),
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string; snippetId: string }> }
) {
  const { id, brandId, snippetId } = await context.params;
  try {
    const body = await request.json();
    const parsed = patchSnippetSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid search snippet update", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const snippet = await updateBrandSearchSnippet(id, brandId, snippetId, parsed.data);
    if (!snippet) {
      return NextResponse.json({ error: "Search snippet not found" }, { status: 404 });
    }
    return NextResponse.json({ snippet });
  } catch (err) {
    if (err instanceof BrandingValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update search snippet" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string; snippetId: string }> }
) {
  const { id, brandId, snippetId } = await context.params;
  const deleted = await deleteBrandSearchSnippet(id, brandId, snippetId);
  if (!deleted) {
    return NextResponse.json({ error: "Search snippet not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
