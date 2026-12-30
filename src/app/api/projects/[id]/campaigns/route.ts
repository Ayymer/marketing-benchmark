import { NextResponse } from "next/server";
import {
  CAMPAIGN_CHANNELS,
  CAMPAIGN_FORMATS,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  queryProjectCampaigns,
} from "@/lib/workspace/campaigns-service";
import type { CampaignSortKey } from "@/lib/workspace/campaign-insights";

const VALID_SORT_KEYS = new Set<string>([
  "variants",
  "longevity",
  "eu_reach",
  "recent",
]);
const VALID_STATUSES = new Set<string>(["active", "draft", "paused", "ended"]);

function validateCsvEnum(
  raw: string | null,
  allowed: readonly string[],
  paramName: string
): string | null {
  if (!raw || !raw.trim()) return null;
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  for (const part of parts) {
    if (!allowed.includes(part)) {
      throw new Error(
        `Invalid "${paramName}" filter value "${part}". Allowed: ${allowed.join(", ")}.`
      );
    }
  }
  return parts.join(",");
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);

  try {
    const brandId = searchParams.get("brandId");
    const channel = validateCsvEnum(
      searchParams.get("channel"),
      CAMPAIGN_CHANNELS,
      "channel"
    );
    const theme = validateCsvEnum(
      searchParams.get("theme"),
      CAMPAIGN_THEMES,
      "theme"
    );
    const targetSegment = validateCsvEnum(
      searchParams.get("targetSegment"),
      CAMPAIGN_TARGET_SEGMENTS,
      "targetSegment"
    );
    const format = validateCsvEnum(
      searchParams.get("format"),
      CAMPAIGN_FORMATS,
      "format"
    );
    const country = searchParams.get("country")?.trim() || null;

    const rawStatus = searchParams.get("status")?.trim().toLowerCase() || null;
    if (rawStatus && !VALID_STATUSES.has(rawStatus)) {
      return NextResponse.json(
        {
          error: `Invalid "status" filter "${rawStatus}". Allowed: active, draft, paused, ended.`,
        },
        { status: 400 }
      );
    }

    const rawMinDays = searchParams.get("minDaysLive")?.trim() || null;
    let minDaysLive: number | null = null;
    if (rawMinDays !== null && rawMinDays !== "") {
      if (!/^\d+$/.test(rawMinDays)) {
        return NextResponse.json(
          { error: 'Query parameter "minDaysLive" must be a non-negative integer.' },
          { status: 400 }
        );
      }
      minDaysLive = Number.parseInt(rawMinDays, 10);
    }

    const rawSortBy = searchParams.get("sortBy")?.trim().toLowerCase() || null;
    if (rawSortBy && !VALID_SORT_KEYS.has(rawSortBy)) {
      return NextResponse.json(
        {
          error: `Invalid "sortBy" value "${rawSortBy}". Allowed: variants, longevity, eu_reach, recent.`,
        },
        { status: 400 }
      );
    }

    const result = await queryProjectCampaigns(id, {
      brandId,
      channel,
      theme,
      targetSegment,
      format,
      country,
      status: rawStatus,
      minDaysLive,
      sortBy: (rawSortBy as CampaignSortKey | null) || "recent",
    });

    if (!result) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to query cross-bank campaigns",
      },
      { status: 400 }
    );
  }
}
