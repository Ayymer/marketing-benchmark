import { NextResponse } from "next/server";
import { deleteTarifPdfWatch } from "@/lib/workspace/tarifs-service";

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string; watchId: string }> }
) {
  const { id, brandId, watchId } = await context.params;
  const deleted = await deleteTarifPdfWatch(id, brandId, watchId);
  if (!deleted) {
    return NextResponse.json({ error: "PDF watch not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true, watchId });
}
