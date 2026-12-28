import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { projects } from "@/db/schema";
import { getProjectDetail, updateProject } from "@/lib/projects/service";

const updateProjectSchema = z.object({
  folderId: z.string().nullable().optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(400).optional(),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const runId = searchParams.get("runId");
  const compareRunId = searchParams.get("compareRunId");

  const detail = await getProjectDetail(id, { runId, compareRunId });
  if (!detail) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  return NextResponse.json(detail);
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const body = await request.json();
    const parsed = updateProjectSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid project update payload" },
        { status: 400 }
      );
    }
    const ok = await updateProject(id, parsed.data);
    if (!ok) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json({ updated: true, id });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update project" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const db = getDb();
  const existing = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, id))
    .limit(1);
  if (existing.length === 0) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }
  await db.delete(projects).where(eq(projects.id, id));
  return NextResponse.json({ deleted: true, id });
}
