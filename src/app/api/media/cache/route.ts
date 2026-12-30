import { NextResponse } from "next/server";
import { z } from "zod";
import {
  cacheRemoteMediaAsset,
  selectPreferredVideoStream,
} from "@/lib/media/media-cache-service";
import { MEDIA_KINDS, MediaCacheError } from "@/lib/media/media-cache-types";

const cacheMediaSchema = z
  .object({
    url: z.string().trim().min(1).max(2000).optional(),
    mediaKind: z.enum(MEDIA_KINDS).default("image"),
    videoHdUrl: z.string().trim().max(2000).nullable().optional(),
    videoSdUrl: z.string().trim().max(2000).nullable().optional(),
    videoUrl: z.string().trim().max(2000).nullable().optional(),
    declaredWidth: z.number().int().positive().max(20000).nullable().optional(),
    declaredHeight: z.number().int().positive().max(20000).nullable().optional(),
    declaredDurationSec: z.number().positive().max(86400).nullable().optional(),
  })
  .refine(
    (data) =>
      Boolean(
        data.url || data.videoHdUrl || data.videoSdUrl || data.videoUrl
      ),
    {
      message:
        "Provide either `url` or at least one video stream URL (`videoHdUrl`, `videoSdUrl`, `videoUrl`).",
    }
  );

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const parsed = cacheMediaSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid media cache request",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const data = parsed.data;
    let targetUrl = data.url || "";
    let estimatedHeight = data.declaredHeight ?? null;

    if (!targetUrl || data.mediaKind === "video") {
      const selected = selectPreferredVideoStream({
        videoHdUrl: data.videoHdUrl,
        videoSdUrl: data.videoSdUrl,
        videoUrl: data.videoUrl || data.url,
        videoHeight: data.declaredHeight ?? null,
      });
      if (selected) {
        targetUrl = selected.url;
        if (estimatedHeight === null) {
          estimatedHeight = selected.estimatedHeight;
        }
      }
    }

    if (!targetUrl) {
      return NextResponse.json(
        { error: "No valid http:// or https:// media URL provided." },
        { status: 400 }
      );
    }

    const result = await cacheRemoteMediaAsset({
      sourceUrl: targetUrl,
      mediaKind: data.mediaKind,
      declaredWidth: data.declaredWidth ?? null,
      declaredHeight: estimatedHeight,
      declaredDurationSec: data.declaredDurationSec ?? null,
      throwOnError: true,
    });

    return NextResponse.json(
      {
        asset: result.asset,
        localUrl: result.asset.localUrl,
        deduplicated: result.deduplicated,
        reusedByUrl: result.reusedByUrl,
      },
      { status: result.deduplicated ? 200 : 201 }
    );
  } catch (err) {
    if (err instanceof MediaCacheError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to cache media asset" },
      { status: 400 }
    );
  }
}
