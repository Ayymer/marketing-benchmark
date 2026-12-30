import { NextResponse } from "next/server";
import { z } from "zod";
import {
  getMediaSettingsWithStats,
  updateWorkspaceMediaSettings,
} from "@/lib/media/media-cache-service";
import {
  MAX_MAX_CACHE_MB,
  MediaCacheError,
  MIN_MAX_CACHE_MB,
} from "@/lib/media/media-cache-types";

const patchMediaSettingsSchema = z.object({
  channelVideoPolicies: z.record(z.string(), z.boolean()).optional(),
  maxCacheMb: z
    .number()
    .int()
    .min(MIN_MAX_CACHE_MB)
    .max(MAX_MAX_CACHE_MB)
    .optional(),
});

export async function GET() {
  try {
    const data = await getMediaSettingsWithStats();
    return NextResponse.json(data);
  } catch (err) {
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to load media settings",
      },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const parsed = patchMediaSettingsSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid media settings update",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const updated = await updateWorkspaceMediaSettings(parsed.data);
    return NextResponse.json(updated);
  } catch (err) {
    if (err instanceof MediaCacheError) {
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
            : "Failed to update media settings",
      },
      { status: 400 }
    );
  }
}
