import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import {
  deleteExternalCommsItem,
  getExternalCommsItem,
  LibraryValidationError,
  updateExternalCommsItem,
} from "@/lib/workspace/libraries-service";
import {
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  LIBRARY_ACTORS,
  LIBRARY_ITEM_STATUSES,
  type LibraryActor,
} from "@/lib/workspace/libraries-types";

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

const updateExternalCommsSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  category: z.enum(EXTERNAL_COMMS_CATEGORIES).optional(),
  summary: z.string().max(3000).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  publishedAt: z.string().max(64).nullable().optional(),
  sentiment: z.enum(EXTERNAL_COMMS_SENTIMENTS).optional(),
  status: z.enum(LIBRARY_ITEM_STATUSES).optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  actor: z.enum(LIBRARY_ACTORS).optional(),
});

function resolveActor(request: Request, bodyActor?: LibraryActor): LibraryActor {
  const headerActor = request.headers.get("x-benchmark-actor")?.trim().toLowerCase();
  if (headerActor === "agent" || bodyActor === "agent") {
    return "agent";
  }
  return "human";
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string; itemId: string }> }
) {
  const { id, brandId, itemId } = await context.params;
  const item = await getExternalCommsItem(id, brandId, itemId);
  if (!item) {
    return NextResponse.json({ error: "External comms item not found" }, { status: 404 });
  }
  return NextResponse.json(sanitizeAgentOutput({ item }), {
    headers: { "cache-control": "no-store" },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string; itemId: string }> }
) {
  const { id, brandId, itemId } = await context.params;
  try {
    const body = await request.json();
    const parsed = updateExternalCommsSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid external comms update payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const { actor: bodyActor, ...patch } = parsed.data;
    const actor = resolveActor(request, bodyActor);
    const item = await updateExternalCommsItem(id, brandId, itemId, patch, { actor });
    if (!item) {
      return NextResponse.json({ error: "External comms item not found" }, { status: 404 });
    }
    return NextResponse.json(
      actor === "agent" ? sanitizeAgentOutput({ item }) : { item }
    );
  } catch (err) {
    if (err instanceof LibraryValidationError) {
      return NextResponse.json(
        sanitizeAgentOutput({
          error: err.message,
          code: err.code,
          details: err.details,
        }),
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      sanitizeAgentOutput({
        error: err instanceof Error ? err.message : "Failed to update external comms item",
      }),
      { status: 400 }
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string; itemId: string }> }
) {
  const { id, brandId, itemId } = await context.params;
  try {
    const actor = resolveActor(request);
    const deleted = await deleteExternalCommsItem(id, brandId, itemId, { actor });
    if (!deleted) {
      return NextResponse.json({ error: "External comms item not found" }, { status: 404 });
    }
    return NextResponse.json({ deleted: true });
  } catch (err) {
    if (err instanceof LibraryValidationError) {
      return NextResponse.json(
        sanitizeAgentOutput({
          error: err.message,
          code: err.code,
          details: err.details,
        }),
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      sanitizeAgentOutput({
        error: err instanceof Error ? err.message : "Failed to delete external comms item",
      }),
      { status: 400 }
    );
  }
}
