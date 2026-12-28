import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { runs } from "@/db/schema";
import { createQueuedLayer1Run, executeLayer1Run } from "@/lib/collectors";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const waitSync = searchParams.get("sync") === "1";

  try {
    const { runId, snapshot, brands } = await createQueuedLayer1Run(id);

    if (waitSync) {
      await executeLayer1Run(runId, snapshot, brands);
      const db = getDb();
      const actualRows = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId))
        .limit(1);
      const actualStatus = actualRows[0]?.status || "failed";
      return NextResponse.json(
        { runId, status: actualStatus },
        { status: actualStatus === "completed" ? 201 : 500 }
      );
    }

    // Fire-and-forget in Node.js runtime; UI polls GET /api/runs/[id]
    void executeLayer1Run(runId, snapshot, brands).catch((err) => {
      console.error("[Layer 1 run error]", err);
    });

    return NextResponse.json({ runId, status: "queued" }, { status: 202 });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Failed to start run";
    const status = msg.includes("not found") ? 404 : 400;
    return NextResponse.json({ error: msg }, { status });
  }
}
