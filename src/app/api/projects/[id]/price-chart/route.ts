import { NextResponse } from "next/server";
import { z } from "zod";
import {
  deletePriceChartItem,
  listProjectPriceChart,
  seedBankingPriceChartRows,
  upsertPriceChartItem,
} from "@/lib/workspace/offers-service";

const upsertSchema = z.object({
  action: z.literal("upsert").optional(),
  brandId: z.string().min(1).max(64),
  metricKey: z.string().max(80).optional(),
  metricLabel: z.string().min(1).max(120),
  valueText: z.string().max(240),
  notes: z.string().max(500).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
});

const seedBankingSchema = z.object({
  action: z.literal("seed_banking_rows"),
  brandId: z.string().max(64).optional(),
});

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const brandId = searchParams.get("brandId") || undefined;
  const items = await listProjectPriceChart(id, { brandId });
  return NextResponse.json({ items });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const body = await request.json();

    const seedParsed = seedBankingSchema.safeParse(body);
    if (seedParsed.success) {
      const items = await seedBankingPriceChartRows(id, {
        brandId: seedParsed.data.brandId,
      });
      return NextResponse.json({ items });
    }

    const parsed = upsertSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid price chart entry", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const item = await upsertPriceChartItem(id, parsed.data);
    if (!item) {
      return NextResponse.json({ error: "Brand not found in project" }, { status: 404 });
    }
    return NextResponse.json({ item });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to save price chart item" },
      { status: 400 }
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const { searchParams } = new URL(request.url);
  const itemId = searchParams.get("itemId") || undefined;
  const metricKey = searchParams.get("metricKey") || undefined;

  if (!itemId && !metricKey) {
    return NextResponse.json(
      { error: "Provide itemId or metricKey to delete." },
      { status: 400 }
    );
  }

  const deleted = await deletePriceChartItem(id, { itemId, metricKey });
  return NextResponse.json({ deleted });
}
