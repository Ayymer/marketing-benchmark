import { NextResponse } from "next/server";
import {
  CaptureSecurityError,
  deleteManualCapture,
  listBrandManualCaptures,
  MAX_CAPTURE_BYTES,
  saveManualCapture,
} from "@/lib/workspace/captures-service";

function readOptionalFormString(formData: FormData, key: string): string | undefined {
  const raw = formData.get(key);
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const { searchParams } = new URL(request.url);
  const section = searchParams.get("section") || undefined;
  const flowId = searchParams.get("flowId") || undefined;
  const flowCategory = searchParams.get("flowCategory") || undefined;

  try {
    const captures = await listBrandManualCaptures(id, brandId, {
      section,
      flowId,
      flowCategory,
    });
    if (captures === null) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ captures });
  } catch (err) {
    if (err instanceof CaptureSecurityError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to list captures" },
      { status: 400 }
    );
  }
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
    const flowId = readOptionalFormString(formData, "flowId");
    const flowName = readOptionalFormString(formData, "flowName");
    const flowCategory = readOptionalFormString(formData, "flowCategory");
    const stepOrder = readOptionalFormString(formData, "stepOrder");
    const stepCaption = readOptionalFormString(formData, "stepCaption");
    const buffer = Buffer.from(await file.arrayBuffer());

    const created = await saveManualCapture({
      projectId: id,
      brandId,
      section,
      slotKey,
      title: title || file.name,
      notes,
      flowId,
      flowName,
      flowCategory,
      stepOrder,
      stepCaption,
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

  try {
    const deleted = await deleteManualCapture(captureId, {
      projectId: id,
      brandId,
    });
    if (!deleted) {
      return NextResponse.json({ error: "Capture not found" }, { status: 404 });
    }
    return NextResponse.json({ deleted: true });
  } catch (err) {
    if (err instanceof CaptureSecurityError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: "Failed to delete manual capture" },
      { status: 500 }
    );
  }
}
