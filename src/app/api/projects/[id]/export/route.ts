import { NextResponse } from "next/server";
import {
  getProjectDetail,
  renderProjectMarkdownExport,
} from "@/lib/projects/service";
import { redactDeep, redactSecretValue } from "@/lib/vault/crypto";
import { readDecryptedConnectorSecret, TREG_SECRET_KEY } from "@/lib/vault/store";

async function getOptionalActiveSecretsForScrubbing(): Promise<string[]> {
  try {
    const treg = await readDecryptedConnectorSecret(TREG_SECRET_KEY);
    return treg?.plaintext ? [treg.plaintext] : [];
  } catch {
    // Never block export if vault master key is unconfigured
    return [];
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const format = (searchParams.get("format") || "json").toLowerCase();
  const runId = searchParams.get("runId");
  const compareRunId = searchParams.get("compareRunId");

  const detail = await getProjectDetail(id, { runId, compareRunId });
  if (!detail) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const secretsToScrub = await getOptionalActiveSecretsForScrubbing();

  const safeSlug =
    detail.project.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "benchmark";

  if (format === "markdown" || format === "md") {
    const md = redactSecretValue(renderProjectMarkdownExport(detail), secretsToScrub);
    return new NextResponse(md, {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="${safeSlug}-benchmark.md"`,
      },
    });
  }

  // JSON export contains project, brands, capability matrix, and diffs — scrubbed of any secret material
  const scrubbedDetail = redactDeep(detail, secretsToScrub);
  const jsonPayload = redactSecretValue(
    JSON.stringify(scrubbedDetail, null, 2),
    secretsToScrub
  );
  return new NextResponse(jsonPayload, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${safeSlug}-benchmark.json"`,
    },
  });
}
