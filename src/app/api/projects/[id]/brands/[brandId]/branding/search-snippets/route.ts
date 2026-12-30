import { NextResponse } from "next/server";
import { z } from "zod";
import {
  BrandingValidationError,
  createBrandSearchSnippet,
  listBrandSearchSnippets,
  SEARCH_ENGINES,
} from "@/lib/workspace/branding-evidence-service";

const createSnippetSchema = z.object({
  engine: z.enum(SEARCH_ENGINES),
  query: z.string().min(1).max(240),
  locale: z.string().max(32).optional(),
  capturedDate: z.string().max(40).optional(),
  publisher: z.string().max(140).optional(),
  url: z.string().min(1).max(1000),
  snippet: z.string().min(1).max(1200),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const snippets = await listBrandSearchSnippets(id, brandId);
  if (snippets === null) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }
  return NextResponse.json({ snippets });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = createSnippetSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid search snippet payload", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const snippet = await createBrandSearchSnippet(id, brandId, parsed.data);
    if (!snippet) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ snippet }, { status: 201 });
  } catch (err) {
    if (err instanceof BrandingValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save search snippet" },
      { status: 400 }
    );
  }
}
