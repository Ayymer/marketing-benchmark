import { NextResponse } from "next/server";
import { buildAgentBrandContext } from "@/lib/workspace/agent-hub-service";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const bundle = await buildAgentBrandContext(id, brandId);
    if (!bundle) {
      return NextResponse.json(
        { error: "Brand not found" },
        { status: 404, headers: { "cache-control": "no-store" } }
      );
    }
    return NextResponse.json(sanitizeAgentOutput(bundle), {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    return NextResponse.json(
      sanitizeAgentOutput({
        error: err instanceof Error ? err.message : "Failed to build brand context",
      }),
      { status: 500, headers: { "cache-control": "no-store" } }
    );
  }
}
