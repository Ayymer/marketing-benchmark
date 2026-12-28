import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb, reconcileStaleRunsForDb } from "@/db";
import { observations, runs } from "@/db/schema";
import { hydrateObservationRow, hydrateRunRow } from "@/lib/projects/service";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const db = getDb();
  // Recover any stale/orphaned runs cleanly on read
  reconcileStaleRunsForDb(db);

  const runRows = await db.select().from(runs).where(eq(runs.id, id)).limit(1);
  const runRow = runRows[0];
  if (!runRow) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  const obsRows = await db
    .select()
    .from(observations)
    .where(eq(observations.runId, id));

  return NextResponse.json({
    run: hydrateRunRow(runRow),
    observations: obsRows.map(hydrateObservationRow),
  });
}
