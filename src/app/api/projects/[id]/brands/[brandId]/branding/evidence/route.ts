import { NextResponse } from "next/server";
import { buildBrandEvidenceBundle } from "@/lib/workspace/branding-evidence-service";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  const bundle = await buildBrandEvidenceBundle(id, brandId);
  if (!bundle) {
    return NextResponse.json({ error: "Brand not found" }, { status: 404 });
  }

  const { searchParams } = new URL(request.url);
  const download = searchParams.get("download") === "1";

  if (download) {
    const safeSlug = bundle.brand.domain.replace(/[^a-z0-9.-]/gi, "_");
    return new NextResponse(JSON.stringify(bundle, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "content-disposition": `attachment; filename="${safeSlug}-branding-evidence.json"`,
        "cache-control": "no-store",
      },
    });
  }

  return NextResponse.json(bundle, {
    headers: { "cache-control": "no-store" },
  });
}
