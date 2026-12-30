import { NextResponse } from "next/server";
import { z } from "zod";
import {
  CaptureSecurityError,
  deleteManualCapture,
  FLOW_CATEGORIES,
  getBrandManualCapture,
  updateManualCapture,
} from "@/lib/workspace/captures-service";

const updateCaptureSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  notes: z.string().max(1000).optional(),
  section: z.string().trim().min(1).max(40).optional(),
  slotKey: z.string().trim().min(1).max(64).optional(),
  flowId: z.string().max(80).nullable().optional(),
  flowName: z.string().max(160).nullable().optional(),
  flowCategory: z.enum(FLOW_CATEGORIES).nullable().optional(),
  stepOrder: z.number().int().min(0).max(10_000).nullable().optional(),
  stepCaption: z.string().max(500).nullable().optional(),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string; captureId: string }> }
) {
  const { id, brandId, captureId } = await context.params;
  const capture = await getBrandManualCapture(id, brandId, captureId);
  if (!capture) {
    return NextResponse.json({ error: "Capture not found" }, { status: 404 });
  }
  return NextResponse.json({ capture });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string; captureId: string }> }
) {
  const { id, brandId, captureId } = await context.params;
  try {
    const body = await request.json();
    const parsed = updateCaptureSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid capture update payload.",
          code: "INVALID_FLOW_METADATA",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const updated = await updateManualCapture(id, brandId, captureId, parsed.data);
    if (!updated) {
      return NextResponse.json({ error: "Capture not found" }, { status: 404 });
    }
    return NextResponse.json({ capture: updated });
  } catch (err) {
    if (err instanceof CaptureSecurityError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update capture" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string; captureId: string }> }
) {
  const { id, brandId, captureId } = await context.params;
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
