import { NextResponse } from "next/server";
import { z } from "zod";
import {
  createBrandCampaign,
  groupImportedAdsIntoCampaigns,
  listBrandCampaigns,
} from "@/lib/workspace/campaigns-service";

const createCampaignSchema = z.object({
  name: z.string().min(1).max(160),
  status: z.enum(["active", "draft", "paused", "ended"]).optional(),
  objective: z.string().max(160).optional(),
  targetAudience: z.string().max(400).optional(),
  keyMessage: z.string().max(600).optional(),
  ctaText: z.string().max(80).optional(),
  landingUrl: z.string().max(1000).nullable().optional(),
  startDate: z.string().max(40).nullable().optional(),
  endDate: z.string().max(40).nullable().optional(),
  estimatedReach: z.string().max(80).nullable().optional(),
  offerIds: z.array(z.string().max(64)).max(50).optional(),
});

const groupActionSchema = z.object({
  action: z.literal("group_imported_ads"),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const items = await listBrandCampaigns(id, brandId);
  if (items === null) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }
  return NextResponse.json({ campaigns: items });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();

    const groupParsed = groupActionSchema.safeParse(body);
    if (groupParsed.success) {
      const grouped = await groupImportedAdsIntoCampaigns(id, brandId);
      if (!grouped) {
        return NextResponse.json({ error: "Brand not found" }, { status: 404 });
      }
      return NextResponse.json(grouped);
    }

    const parsed = createCampaignSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid campaign folder data", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const created = await createBrandCampaign(id, brandId, parsed.data);
    if (!created) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ campaign: created }, { status: 201 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save campaign folder" },
      { status: 400 }
    );
  }
}
