import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import {
  deleteSecurityIncidentItem,
  getSecurityIncidentItem,
  LibraryValidationError,
  updateSecurityIncidentItem,
} from "@/lib/workspace/libraries-service";
import {
  LIBRARY_ACTORS,
  LIBRARY_ITEM_STATUSES,
  SECURITY_INCIDENT_CATEGORIES,
  SECURITY_INCIDENT_SEVERITIES,
  type LibraryActor,
} from "@/lib/workspace/libraries-types";

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

const updateSecurityIncidentSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  category: z.enum(SECURITY_INCIDENT_CATEGORIES).optional(),
  severity: z.enum(SECURITY_INCIDENT_SEVERITIES).optional(),
  summary: z.string().max(3000).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  occurredAt: z.string().max(64).nullable().optional(),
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
  const item = await getSecurityIncidentItem(id, brandId, itemId);
  if (!item) {
    return NextResponse.json({ error: "Security incident item not found" }, { status: 404 });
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
    const parsed = updateSecurityIncidentSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid security incident update payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const { actor: bodyActor, ...patch } = parsed.data;
    const actor = resolveActor(request, bodyActor);
    const item = await updateSecurityIncidentItem(id, brandId, itemId, patch, { actor });
    if (!item) {
      return NextResponse.json({ error: "Security incident item not found" }, { status: 404 });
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
        error: err instanceof Error ? err.message : "Failed to update security incident item",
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
    const deleted = await deleteSecurityIncidentItem(id, brandId, itemId, { actor });
    if (!deleted) {
      return NextResponse.json({ error: "Security incident item not found" }, { status: 404 });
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
        error: err instanceof Error ? err.message : "Failed to delete security incident item",
      }),
      { status: 400 }
    );
  }
}
