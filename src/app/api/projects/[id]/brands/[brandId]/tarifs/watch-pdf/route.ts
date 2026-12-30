import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import {
  deleteTarifPdfWatch,
  listTarifPdfWatches,
  watchTarifPdf,
} from "@/lib/workspace/tarifs-service";
import { TarifsValidationError } from "@/lib/workspace/tarifs-types";

const watchPdfSchema = z
  .object({
    pdfUrl: z.string().trim().min(1).max(1000).optional(),
    watchId: z.string().trim().min(1).max(80).optional(),
    label: z.string().max(160).optional(),
    force: z.boolean().optional(),
  })
  .refine((d) => Boolean(d.pdfUrl || d.watchId), {
    message: "Either pdfUrl or watchId is required.",
  });

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const watches = await listTarifPdfWatches(id, brandId);
  if (watches === null) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }
  return NextResponse.json(sanitizeAgentOutput({ watches }), {
    headers: { "cache-control": "no-store" },
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = watchPdfSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid watch-pdf payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const result = await watchTarifPdf(id, brandId, parsed.data);
    if (!result) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json(sanitizeAgentOutput(result), {
      status: result.outcome === "initial" ? 201 : 200,
    });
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
        error: err instanceof Error ? err.message : "Failed to watch brochure PDF",
      }),
      { status: 400 }
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const { searchParams } = new URL(request.url);
  let watchId = searchParams.get("watchId")?.trim() || "";

  if (!watchId) {
    try {
      const text = await request.text();
      if (text.trim()) {
        const body = JSON.parse(text) as { watchId?: string };
        watchId = String(body.watchId || "").trim();
      }
    } catch {
      // ignore invalid JSON on DELETE
    }
  }

  if (!watchId) {
    return NextResponse.json(
      { error: "watchId query parameter or body field is required.", code: "INVALID_INPUT" },
      { status: 400 }
    );
  }

  const deleted = await deleteTarifPdfWatch(id, brandId, watchId);
  if (!deleted) {
    return NextResponse.json({ error: "PDF watch not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true, watchId });
}
