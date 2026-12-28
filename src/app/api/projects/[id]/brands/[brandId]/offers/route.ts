import { NextResponse } from "next/server";
import { z } from "zod";
import {
  createBrandOffer,
  listBrandOffers,
} from "@/lib/workspace/offers-service";

const createOfferSchema = z.object({
  title: z.string().min(1).max(160),
  category: z.string().max(80).optional(),
  priceSummary: z.string().max(200).optional(),
  conditions: z.string().max(1000).optional(),
  welcomeBonus: z.string().max(200).optional(),
  targetInsight: z.string().max(600).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  status: z.enum(["active", "draft", "archived"]).optional(),
  campaignIds: z.array(z.string().max(64)).max(50).optional(),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const items = await listBrandOffers(id, brandId);
  if (items === null) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }
  return NextResponse.json({ offers: items });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = createOfferSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid offer details", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const created = await createBrandOffer(id, brandId, parsed.data);
    if (!created) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ offer: created }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create offer" },
      { status: 400 }
    );
  }
}
