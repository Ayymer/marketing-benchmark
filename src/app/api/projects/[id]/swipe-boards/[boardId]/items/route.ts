import { NextResponse } from "next/server";
import { z } from "zod";
import {
  addSwipeBoardItem,
  listSwipeBoardItems,
  SwipeBoardValidationError,
} from "@/lib/workspace/swipe-boards-service";
import { SWIPE_BOARD_ITEM_TYPES } from "@/lib/workspace/swipe-boards-types";

const addSwipeBoardItemSchema = z.object({
  brandId: z.string().trim().min(1).max(80),
  itemType: z.enum(SWIPE_BOARD_ITEM_TYPES),
  refId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  notes: z.string().max(2000).optional(),
  thumbnailUrl: z.string().max(1000).nullable().optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  position: z.number().int().min(0).max(10_000).optional(),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; boardId: string }> }
) {
  const { id, boardId } = await context.params;
  const items = await listSwipeBoardItems(id, boardId);
  if (items === null) {
    return NextResponse.json({ error: "Swipe board not found" }, { status: 404 });
  }
  return NextResponse.json(
    { items },
    { headers: { "cache-control": "no-store" } }
  );
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string; boardId: string }> }
) {
  const { id, boardId } = await context.params;
  try {
    const body = await request.json();
    const parsed = addSwipeBoardItemSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid swipe board item payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const result = await addSwipeBoardItem(id, boardId, parsed.data);
    if (!result) {
      return NextResponse.json({ error: "Swipe board not found" }, { status: 404 });
    }
    return NextResponse.json(result, {
      status: result.deduplicated ? 200 : 201,
    });
  } catch (err) {
    if (err instanceof SwipeBoardValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to pin swipe board item" },
      { status: 400 }
    );
  }
}
