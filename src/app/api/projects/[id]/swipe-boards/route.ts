import { NextResponse } from "next/server";
import { z } from "zod";
import {
  createSwipeBoard,
  listProjectSwipeBoards,
  SwipeBoardValidationError,
} from "@/lib/workspace/swipe-boards-service";

const createSwipeBoardSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().max(2000).optional(),
});

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const boards = await listProjectSwipeBoards(id);
  if (boards === null) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  return NextResponse.json(
    { boards },
    { headers: { "cache-control": "no-store" } }
  );
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const body = await request.json();
    const parsed = createSwipeBoardSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid swipe board payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const board = await createSwipeBoard(id, parsed.data);
    if (!board) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json({ board }, { status: 201 });
  } catch (err) {
    if (err instanceof SwipeBoardValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code, details: err.details },
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to create swipe board" },
      { status: 400 }
    );
  }
}
