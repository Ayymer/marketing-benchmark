import { NextResponse } from "next/server";
import { z } from "zod";
import { VaultUnavailableError } from "@/lib/vault/key-provider";
import { TregPolicyError } from "@/lib/treg/pricing";
import {
  DEFAULT_BATCH_ENRICH_LIMIT,
  enrichBrandCampaignsEuReachBatch,
  MAX_BATCH_ENRICH_LIMIT,
} from "@/lib/treg/ad-details";

const batchEnrichSchema = z
  .object({
    limit: z.number().int().optional(),
  })
  .strict();

export async function POST(
  request: Request,
  context: {
    params: Promise<{ id: string; brandId: string }>;
  }
) {
  const { id, brandId } = await context.params;
  try {
    const rawText = await request.text();
    let limit = DEFAULT_BATCH_ENRICH_LIMIT;

    if (rawText.trim()) {
      let jsonBody: unknown;
      try {
        jsonBody = JSON.parse(rawText);
      } catch {
        return NextResponse.json(
          { error: "Request body must be valid JSON." },
          { status: 400 }
        );
      }
      const parsed = batchEnrichSchema.safeParse(jsonBody);
      if (!parsed.success) {
        return NextResponse.json(
          {
            error: `Invalid batch enrich request (limit must be an integer; values are clamped to 1..${MAX_BATCH_ENRICH_LIMIT}).`,
            details: parsed.error.flatten(),
          },
          { status: 400 }
        );
      }
      if (parsed.data.limit !== undefined) {
        limit = parsed.data.limit;
      }
    }

    const result = await enrichBrandCampaignsEuReachBatch(id, brandId, {
      limit,
    });
    if (!result) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json(result);
  } catch (err) {
    if (err instanceof VaultUnavailableError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: 503 }
      );
    }
    if (err instanceof TregPolicyError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to batch enrich EU DSA reach for brand campaigns",
      },
      { status: 400 }
    );
  }
}
