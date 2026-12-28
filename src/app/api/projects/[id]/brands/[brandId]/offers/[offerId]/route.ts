import { NextResponse } from "next/server";
import { z } from "zod";
import {
  deleteBrandOffer,
  updateBrandOffer,
} from "@/lib/workspace/offers-service";

const updateOfferSchema = z.object({
  title: z.string().min(1).max(160).optional(),
  category: z.string().max(80).optional(),
  priceSummary: z.string().max(200).optional(),
  conditions: z.string().max(1000).optional(),
  welcomeBonus: z.string().max(200).optional(),
  targetInsight: z.string().max(600).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  status: z.enum(["active", "draft", "archived"]).optional(),
  campaignIds: z.array(z.string().max(64)).max(50).optional(),
  linkCampaignId: z.string().max(64).optional(),
  unlinkCampaignId: z.string().max(64).optional(),
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string; offerId: string }> }
) {
  const { id, brandId, offerId } = await context.params;
  try {
    const body = await request.json();
    const parsed = updateOfferSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid offer update", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const updated = await updateBrandOffer(id, brandId, offerId, parsed.data);
    if (!updated) {
      return NextResponse.json({ error: "Offer not found" }, { status: 404 });
    }
    return NextResponse.json({ offer: updated });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update offer" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string; offerId: string }> }
) {
  const { id, brandId, offerId } = await context.params;
  const deleted = await deleteBrandOffer(id, brandId, offerId);
  if (!deleted) {
    return NextResponse.json({ error: "Offer not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
