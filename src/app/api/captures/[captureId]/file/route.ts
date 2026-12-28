import { NextResponse } from "next/server";
import {
  CaptureSecurityError,
  deleteManualCapture,
  readManualCaptureFile,
} from "@/lib/workspace/captures-service";

export async function GET(
  request: Request,
  context: { params: Promise<{ captureId: string }> }
) {
  const { captureId } = await context.params;
  const { searchParams } = new URL(request.url);
  const preferInline = searchParams.get("inline") === "1";

  try {
    const result = await readManualCaptureFile(captureId, { preferInline });
    if (!result) {
      return NextResponse.json({ error: "Capture not found" }, { status: 404 });
    }

    return new NextResponse(new Uint8Array(result.buffer), {
      status: 200,
      headers: {
        "content-type": result.capture.mimeType,
        "content-length": String(result.buffer.byteLength),
        "content-disposition": result.contentDisposition,
        "x-content-type-options": "nosniff",
        "cache-control": "private, no-store",
      },
    });
  } catch (err) {
    if (err instanceof CaptureSecurityError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: "Failed to read capture file" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ captureId: string }> }
) {
  const { captureId } = await context.params;
  const deleted = await deleteManualCapture(captureId);
  if (!deleted) {
    return NextResponse.json({ error: "Capture not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
