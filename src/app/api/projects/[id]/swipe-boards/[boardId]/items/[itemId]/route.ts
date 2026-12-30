import { NextResponse } from "next/server";
import { z } from "zod";
import {
  deleteSwipeBoardItem,
  getSwipeBoardItem,
  SwipeBoardValidationError,
  updateSwipeBoardItem,
} from "@/lib/workspace/swipe-boards-service";

const updateSwipeBoardItemSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(2000).optional(),
  thumbnailUrl: z.string().max(1000).nullable().optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  position: z.number().int().min(0).max(10_000).optional(),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; boardId: string; itemId: string }> }
) {
  const { id, boardId, itemId } = await context.params;
  const item = await getSwipeBoardItem(id, boardId, itemId);
  if (!item) {
    return NextResponse.json({ error: "Swipe board item not found" }, { status: 404 });
  }
  return NextResponse.json(
    { item },
    { headers: { "cache-control": "no-store" } }
  );
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; boardId: string; itemId: string }> }
) {
  const { id, boardId, itemId } = await context.params;
  try {
    const body = await request.json();
    const parsed = updateSwipeBoardItemSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid swipe board item update payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const item = await updateSwipeBoardItem(id, boardId, itemId, parsed.data);
    if (!item) {
      return NextResponse.json({ error: "Swipe board item not found" }, { status: 404 });
    }
    return NextResponse.json({ item });
  } catch (err) {
    if (err instanceof SwipeBoardValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update swipe board item" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string; boardId: string; itemId: string }> }
) {
  const { id, boardId, itemId } = await context.params;
  const deleted = await deleteSwipeBoardItem(id, boardId, itemId);
  if (!deleted) {
    return NextResponse.json({ error: "Swipe board item not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
