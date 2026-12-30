import { NextResponse } from "next/server";
import {
  getProjectDetail,
  renderProjectMarkdownExport,
} from "@/lib/projects/service";
import { redactDeep, redactSecretValue } from "@/lib/vault/crypto";
import { readDecryptedConnectorSecret, TREG_SECRET_KEY } from "@/lib/vault/store";
import { sanitizeOutboundString } from "@/lib/workspace/agent-sanitizer";
import {
  renderBattlecardMarkdownExport,
  renderBrandDossierMarkdownExport,
  renderProjectCsvExport,
} from "@/lib/workspace/battlecard-export";

async function getOptionalActiveSecretsForScrubbing(): Promise<string[]> {
  try {
    const treg = await readDecryptedConnectorSecret(TREG_SECRET_KEY);
    return treg?.plaintext ? [treg.plaintext] : [];
  } catch {
    // Never block export if vault master key is unconfigured
    return [];
  }
}

function toSafeSlug(
  input: string,
  fallback: string,
  secretsToScrub: string[] = []
): string {
  const scrubbed = sanitizeOutboundString(
    redactSecretValue(String(input || ""), secretsToScrub)
  ).replace(/\[REDACTED\]/gi, " ");
  return (
    scrubbed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || fallback
  );
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const format = (searchParams.get("format") || "json").toLowerCase().trim();
  const runId = searchParams.get("runId");
  const compareRunId = searchParams.get("compareRunId");
  const brandId = (searchParams.get("brandId") || "").trim();

  const detail = await getProjectDetail(id, { runId, compareRunId });
  if (!detail) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  const secretsToScrub = await getOptionalActiveSecretsForScrubbing();
  const safeSlug = toSafeSlug(detail.project.name, "benchmark", secretsToScrub);

  if (format === "battlecard-md") {
    const result = await renderBattlecardMarkdownExport(id, {
      detail,
      runId,
      compareRunId,
      secretsToScrub,
    });
    if (!result) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return new NextResponse(result.markdown, {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="${safeSlug}-battlecard.md"`,
        "cache-control": "no-store",
      },
    });
  }

  if (format === "brand-dossier-md") {
    if (!brandId) {
      return NextResponse.json(
        {
          error:
            "Query parameter 'brandId' is required for format=brand-dossier-md.",
        },
        { status: 400 }
      );
    }

    const result = await renderBrandDossierMarkdownExport(id, brandId, {
      detail,
      runId,
      compareRunId,
      secretsToScrub,
    });
    if (!result) {
      return NextResponse.json(
        { error: "Brand not found in this project" },
        { status: 404 }
      );
    }

    const brandSlug = toSafeSlug(result.brandName, "brand", secretsToScrub);
    return new NextResponse(result.markdown, {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="${safeSlug}-${brandSlug}-dossier.md"`,
        "cache-control": "no-store",
      },
    });
  }

  if (format === "csv") {
    const csv = renderProjectCsvExport(detail, secretsToScrub);
    return new NextResponse(csv, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${safeSlug}-benchmark.csv"`,
        "cache-control": "no-store",
      },
    });
  }

  if (format === "markdown" || format === "md") {
    const md = sanitizeOutboundString(
      redactSecretValue(renderProjectMarkdownExport(detail), secretsToScrub)
    );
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
  const jsonPayload = sanitizeOutboundString(
    redactSecretValue(JSON.stringify(scrubbedDetail, null, 2), secretsToScrub)
  );
  return new NextResponse(jsonPayload, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${safeSlug}-benchmark.json"`,
    },
  });
}
