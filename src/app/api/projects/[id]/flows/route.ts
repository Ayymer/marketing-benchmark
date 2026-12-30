import { NextResponse } from "next/server";
import {
  CaptureSecurityError,
  listProjectFlows,
} from "@/lib/workspace/captures-service";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const brandId = searchParams.get("brandId") || undefined;
  const flowCategory = searchParams.get("flowCategory") || undefined;

  try {
    const result = await listProjectFlows(id, { brandId, flowCategory });
    if (!result) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json(result, {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    if (err instanceof CaptureSecurityError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to list project UX flows" },
      { status: 400 }
    );
  }
}
