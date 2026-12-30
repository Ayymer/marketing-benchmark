import { NextResponse } from "next/server";
import { listAgentProjects } from "@/lib/workspace/agent-hub-service";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";

export async function GET() {
  try {
    const payload = await listAgentProjects();
    return NextResponse.json(sanitizeAgentOutput(payload), {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    return NextResponse.json(
      sanitizeAgentOutput({
        error: err instanceof Error ? err.message : "Failed to list projects",
      }),
      { status: 500, headers: { "cache-control": "no-store" } }
    );
  }
}
