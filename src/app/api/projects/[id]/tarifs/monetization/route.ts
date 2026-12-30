import { NextResponse } from "next/server";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import { buildProjectMonetizationReport } from "@/lib/workspace/monetization-service";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const report = await buildProjectMonetizationReport(id);
    if (!report) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json(sanitizeAgentOutput(report), {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    return NextResponse.json(
      sanitizeAgentOutput({
        error:
          err instanceof Error
            ? err.message
            : "Failed to compute monetization report",
      }),
      { status: 500 }
    );
  }
}
