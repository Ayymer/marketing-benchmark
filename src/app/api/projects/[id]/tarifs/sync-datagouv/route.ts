import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import { syncDatagouvTarifs } from "@/lib/workspace/tarifs-service";
import { TarifsValidationError } from "@/lib/workspace/tarifs-types";

const syncDatagouvSchema = z
  .object({
    force: z.boolean().optional(),
    sourceUrl: z.string().max(1000).optional(),
  })
  .optional();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    let rawBody: unknown = undefined;
    const contentType = request.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      const text = await request.text();
      if (text.trim()) {
        rawBody = JSON.parse(text);
      }
    }

    const parsed = syncDatagouvSchema.safeParse(rawBody);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid sync-datagouv request body.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const result = await syncDatagouvTarifs(id, {
      force: parsed.data?.force,
      sourceUrl: parsed.data?.sourceUrl,
    });
    if (!result) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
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
            : "Failed to sync data.gouv banking tarifs",
      }),
      { status: 400 }
    );
  }
}
