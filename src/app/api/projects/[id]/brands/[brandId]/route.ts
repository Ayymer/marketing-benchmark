import { NextResponse } from "next/server";
import { z } from "zod";
import { SsrfBlockedError } from "@/lib/net/ssrf";
import { updateBrandOverrides } from "@/lib/projects/service";

const adTopicFilterSchema = z
  .object({
    includeKeywords: z.array(z.string().max(80)).max(50).optional(),
    excludeKeywords: z.array(z.string().max(80)).max(50).optional(),
  })
  .strict()
  .nullable()
  .optional();

const overridesSchema = z.object({
  entryUrl: z.string().max(500).nullable().optional(),
  legalEntityId: z.string().max(32).nullable().optional(),
  offerUrls: z.array(z.string().max(1000)).max(5).optional(),
  appleAppId: z.string().max(32).nullable().optional(),
  googlePlayId: z.string().max(120).nullable().optional(),
  metaPageId: z.string().max(1000).nullable().optional(),
  googleAdvertiserDomain: z.string().max(255).nullable().optional(),
  tiktokAdvertiserQuery: z.string().max(160).nullable().optional(),
  linkedinAdvertiserName: z.string().max(160).nullable().optional(),
  adTopicFilter: adTopicFilterSchema,
});

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; brandId: string }> }
) {
  const { id, brandId } = await context.params;
  try {
    const body = await request.json();
    const parsed = overridesSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid brand settings", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const updated = await updateBrandOverrides(id, brandId, parsed.data);
    if (!updated) {
      return NextResponse.json({ error: "Brand not found" }, { status: 404 });
    }
    return NextResponse.json({ brand: updated });
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return NextResponse.json(
        {
          error: `URL rejected for security: only public HTTP/HTTPS web addresses without embedded credentials are allowed (${err.reason}).`,
          code: "SSRF_BLOCKED",
        },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to update brand settings" },
      { status: 400 }
    );
  }
}
