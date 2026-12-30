import { NextResponse } from "next/server";
import { z } from "zod";
import {
  deleteSwipeBoard,
  getSwipeBoard,
  SwipeBoardValidationError,
  updateSwipeBoard,
} from "@/lib/workspace/swipe-boards-service";

const updateSwipeBoardSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).optional(),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; boardId: string }> }
) {
  const { id, boardId } = await context.params;
  const board = await getSwipeBoard(id, boardId);
  if (!board) {
    return NextResponse.json({ error: "Swipe board not found" }, { status: 404 });
  }
  return NextResponse.json(
    { board },
    { headers: { "cache-control": "no-store" } }
  );
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; boardId: string }> }
) {
  const { id, boardId } = await context.params;
  try {
    const body = await request.json();
    const parsed = updateSwipeBoardSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid swipe board update payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const board = await updateSwipeBoard(id, boardId, parsed.data);
    if (!board) {
      return NextResponse.json({ error: "Swipe board not found" }, { status: 404 });
    }
    return NextResponse.json({ board });
  } catch (err) {
    if (err instanceof SwipeBoardValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update swipe board" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string; boardId: string }> }
) {
  const { id, boardId } = await context.params;
  const deleted = await deleteSwipeBoard(id, boardId);
  if (!deleted) {
    return NextResponse.json({ error: "Swipe board not found" }, { status: 404 });
  }
  return NextResponse.json({ deleted: true });
}
