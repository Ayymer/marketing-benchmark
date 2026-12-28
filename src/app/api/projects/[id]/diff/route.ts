import { NextResponse } from "next/server";
import { getProjectDetail } from "@/lib/projects/service";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const before = searchParams.get("before");
  const after = searchParams.get("after");

  const detail = await getProjectDetail(id, {
    runId: after,
    compareRunId: before,
  });
  if (!detail) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  return NextResponse.json({
    projectId: detail.project.id,
    beforeRunId: detail.beforeRunId,
    afterRunId: detail.afterRunId,
    messagingDiffs: detail.messagingDiffs,
  });
}
