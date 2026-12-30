import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import {
  createExternalCommsItem,
  LibraryValidationError,
  listExternalCommsItems,
} from "@/lib/workspace/libraries-service";
import {
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  LIBRARY_ACTORS,
  LIBRARY_ITEM_STATUSES,
  type ExternalCommsCategory,
  type ExternalCommsSentiment,
  type LibraryActor,
  type LibraryItemStatus,
} from "@/lib/workspace/libraries-types";

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

const createExternalCommsSchema = z.object({
  title: z.string().min(1).max(200),
  category: z.enum(EXTERNAL_COMMS_CATEGORIES).optional(),
  summary: z.string().max(3000).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  publishedAt: z.string().max(64).nullable().optional(),
  sentiment: z.enum(EXTERNAL_COMMS_SENTIMENTS).optional(),
  status: z.enum(LIBRARY_ITEM_STATUSES).optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  createdBy: z.enum(LIBRARY_ACTORS).optional(),
  actor: z.enum(LIBRARY_ACTORS).optional(),
});

function resolveActor(request: Request, bodyActor?: LibraryActor, createdBy?: LibraryActor): LibraryActor {
  const headerActor = request.headers.get("x-benchmark-actor")?.trim().toLowerCase();
  if (headerActor === "agent" || bodyActor === "agent" || createdBy === "agent") {
    return "agent";
  }
  return "human";
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const { searchParams } = new URL(request.url);
    const status = searchParams.get("status") || undefined;
    const category = searchParams.get("category") || undefined;
    const sentiment = searchParams.get("sentiment") || undefined;

    const items = await listExternalCommsItems(id, brandId, {
      status: status as LibraryItemStatus | undefined,
      category: category as ExternalCommsCategory | undefined,
      sentiment: sentiment as ExternalCommsSentiment | undefined,
    });
    if (items === null) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json(sanitizeAgentOutput({ items }), {
      headers: { "cache-control": "no-store" },
    });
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
        error: err instanceof Error ? err.message : "Failed to list external comms items",
      }),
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
    const body = await request.json();
    const parsed = createExternalCommsSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid external comms item payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const { actor: bodyActor, ...input } = parsed.data;
    const actor = resolveActor(request, bodyActor, input.createdBy);
    const item = await createExternalCommsItem(id, brandId, input, { actor });
    if (!item) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json(
      actor === "agent" ? sanitizeAgentOutput({ item }) : { item },
      { status: 201 }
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
        error: err instanceof Error ? err.message : "Failed to create external comms item",
      }),
      { status: 400 }
    );
  }
}
