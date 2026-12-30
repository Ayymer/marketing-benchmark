import { NextResponse } from "next/server";
import { z } from "zod";
import {
  CAMPAIGN_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_LOCKABLE_FIELDS,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  deleteBrandCampaign,
  updateBrandCampaign,
} from "@/lib/workspace/campaigns-service";

const lockableFieldEnum = z.enum(
  CAMPAIGN_LOCKABLE_FIELDS as [
    "name",
    "status",
    "objective",
    "targetAudience",
    "keyMessage",
    "ctaText",
    "landingUrl",
    "startDate",
    "endDate",
    "estimatedReach",
    "channel",
    "country",
    "format",
    "theme",
    "targetSegment",
  ]
);

const updateCampaignSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  status: z.enum(["active", "draft", "paused", "ended"]).optional(),
  objective: z.string().max(160).optional(),
  targetAudience: z.string().max(400).optional(),
  keyMessage: z.string().max(600).optional(),
  ctaText: z.string().max(80).optional(),
  landingUrl: z.string().max(1000).nullable().optional(),
  startDate: z.string().max(40).nullable().optional(),
  endDate: z.string().max(40).nullable().optional(),
  estimatedReach: z.string().max(80).nullable().optional(),
  channel: z.enum(CAMPAIGN_CHANNELS).optional(),
  country: z.string().trim().min(2).max(3).optional(),
  format: z.enum(CAMPAIGN_FORMATS).optional(),
  theme: z.enum(CAMPAIGN_THEMES).optional(),
  targetSegment: z.enum(CAMPAIGN_TARGET_SEGMENTS).optional(),
  confidenceScore: z.number().int().min(0).max(100).nullable().optional(),
  lockedFields: z.array(lockableFieldEnum).max(20).optional(),
  autoLockEditedFields: z.boolean().optional(),
  offerIds: z.array(z.string().max(64)).max(50).optional(),
  linkOfferId: z.string().max(64).optional(),
  unlinkOfferId: z.string().max(64).optional(),
});

export async function PATCH(
  request: Request,
  context: {
    params: Promise<{ id: string; brandId: string; campaignId: string }>;
  }
) {
  const { id, brandId, campaignId } = await context.params;
  try {
    const body = await request.json();
    const parsed = updateCampaignSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid campaign update", details: parsed.error.flatten() },
        { status: 400 }
      );
    }
    const updated = await updateBrandCampaign(id, brandId, campaignId, parsed.data);
    if (!updated) {
      return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
    }
    return NextResponse.json({ campaign: updated });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update campaign" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: {
    params: Promise<{ id: string; brandId: string; campaignId: string }>;
  }
) {
  const { id, brandId, campaignId } = await context.params;
  const deleted = await deleteBrandCampaign(id, brandId, campaignId);
  if (!deleted) {
    return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
