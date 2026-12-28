import { NextResponse } from "next/server";
import { z } from "zod";
import { VaultUnavailableError } from "@/lib/vault/key-provider";
import { quoteTregMetaAdsEnrichment } from "@/lib/treg/connector";
import { ALLOWLISTED_TREG_ENDPOINT, TregPolicyError } from "@/lib/treg/pricing";

const quoteSchema = z.object({
  brandIds: z.array(z.string()).optional(),
  endpoint: z.string().default(ALLOWLISTED_TREG_ENDPOINT),
});

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const body = await request.json().catch(() => ({}));
    const parsed = quoteSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid quote request", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const quote = await quoteTregMetaAdsEnrichment({
      projectId: id,
      brandIds: parsed.data.brandIds,
      endpoint: parsed.data.endpoint,
    });
    return NextResponse.json({ quote });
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
      { error: err instanceof Error ? err.message : "Failed to quote Treg enrichment" },
      { status: 400 }
    );
  }
}
