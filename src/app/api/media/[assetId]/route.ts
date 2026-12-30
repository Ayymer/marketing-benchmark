import { NextResponse } from "next/server";
import { readCachedMediaAsset } from "@/lib/media/media-cache-service";
import { MediaCacheError } from "@/lib/media/media-cache-types";

export async function GET(
  request: Request,
  context: { params: Promise<{ assetId: string }> }
) {
  const { assetId } = await context.params;
  const rangeHeader = request.headers.get("range");

  try {
    const result = await readCachedMediaAsset(assetId, { rangeHeader });
    if (!result) {
      return NextResponse.json(
        { error: "Cached media asset not found" },
        { status: 404 }
      );
    }

    if (result.status === 416) {
      return new NextResponse(null, {
        status: 416,
        headers: {
          "content-range": `bytes */${result.totalSize}`,
          "accept-ranges": "bytes",
          "x-content-type-options": "nosniff",
        },
      });
    }

    const headers: Record<string, string> = {
      "content-type": result.asset.mimeType,
      "content-length": String(result.buffer.byteLength),
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "cache-control": "private, max-age=31536000, immutable",
    };

    if (result.status === 206) {
      headers["content-range"] =
        `bytes ${result.start}-${result.end}/${result.totalSize}`;
    }

    return new NextResponse(new Uint8Array(result.buffer), {
      status: result.status,
      headers,
    });
  } catch (err) {
    if (err instanceof MediaCacheError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: "Failed to read cached media asset" },
      { status: 500 }
    );
  }
}
