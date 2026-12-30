import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import { recomputeClientPoolEstimate } from "@/lib/workspace/client-pool-service";
import { TarifsValidationError } from "@/lib/workspace/tarifs-types";

const recomputeSchema = z
  .object({
    sireneRegionalOverride: z
      .object({
        hqCity: z.string().max(100).nullable().optional(),
        hqPostalCode: z.string().max(24).nullable().optional(),
        openEstablishments: z.number().int().min(0).nullable().optional(),
        regions: z.array(z.string().max(80)).max(20).optional(),
      })
      .optional(),
  })
  .optional();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    let rawBody: unknown = undefined;
    const contentType = request.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const text = await request.text();
      if (text.trim()) {
        rawBody = JSON.parse(text);
      }
    }

    const parsed = recomputeSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid client-pool recompute payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const result = await recomputeClientPoolEstimate(id, brandId, {
      sireneRegionalOverride: parsed.data?.sireneRegionalOverride,
    });
    if (!result) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json(sanitizeAgentOutput(result));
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
            : "Failed to recompute client pool estimate",
      }),
      { status: 400 }
    );
  }
}
