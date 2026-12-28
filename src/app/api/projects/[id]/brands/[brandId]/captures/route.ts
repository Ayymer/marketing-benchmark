import { NextResponse } from "next/server";
import {
  CaptureSecurityError,
  deleteManualCapture,
  listBrandManualCaptures,
  MAX_CAPTURE_BYTES,
  saveManualCapture,
} from "@/lib/workspace/captures-service";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const { searchParams } = new URL(request.url);
  const section = searchParams.get("section") || undefined;

  const captures = await listBrandManualCaptures(id, brandId, { section });
  if (captures === null) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }
  return NextResponse.json({ captures });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const formData = await request.formData();
    const file = formData.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: "A file upload is required (`file` field)." },
        { status: 400 }
      );
    }

    if (file.size > MAX_CAPTURE_BYTES) {
      return NextResponse.json(
        { error: "File exceeds the 20 MB maximum size limit.", code: "FILE_TOO_LARGE" },
        { status: 413 }
      );
    }

    const section = String(formData.get("section") || "product_ux");
    const slotKey = String(formData.get("slotKey") || "custom_evidence");
    const title = String(formData.get("title") || "").trim();
    const notes = String(formData.get("notes") || "").trim();
    const buffer = Buffer.from(await file.arrayBuffer());

    const created = await saveManualCapture({
      projectId: id,
      brandId,
      section,
      slotKey,
      title: title || file.name,
      notes,
      fileName: file.name,
      mimeType: file.type,
      buffer,
    });

    if (!created) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ capture: created }, { status: 201 });
  } catch (err) {
    if (err instanceof CaptureSecurityError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to upload manual capture" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const { searchParams } = new URL(request.url);
  const captureId = searchParams.get("captureId");
  if (!captureId) {
    return NextResponse.json(
      { error: "captureId query parameter is required." },
      { status: 400 }
    );
  }

  const deleted = await deleteManualCapture(captureId, {
    projectId: id,
    brandId,
  });
  if (!deleted) {
    return NextResponse.json({ error: "Capture not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
