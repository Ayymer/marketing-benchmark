import { NextResponse } from "next/server";
import { VaultUnavailableError } from "@/lib/vault/key-provider";
import { TregPolicyError } from "@/lib/treg/pricing";
import { enrichCampaignEuReach } from "@/lib/treg/ad-details";

export async function POST(
  _request: Request,
  context: {
    params: Promise<{ id: string; brandId: string; campaignId: string }>;
  }
) {
  const { id, brandId, campaignId } = await context.params;
  try {
    const result = await enrichCampaignEuReach(id, brandId, campaignId);
    if (!result) {
      return NextResponse.json({ error: "Campaign not found" }, { status: 404 });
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
            : "Failed to pull EU DSA reach for campaign",
      },
      { status: 400 }
    );
  }
}
