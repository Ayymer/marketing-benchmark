import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import {
  createFeeSchedule,
  listProjectFeeSchedules,
  type TarifsWriteActor,
} from "@/lib/workspace/tarifs-service";
import {
  FEE_SCHEDULE_SOURCE_TYPES,
  TarifsValidationError,
} from "@/lib/workspace/tarifs-types";

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

const nullableFeeNumber = z.number().finite().min(0).nullable().optional();
const nullableIntNumber = z.number().int().min(0).nullable().optional();

const createFeeScheduleSchema = z.object({
  brandId: z.string().min(1).max(80).nullable().optional(),
  bankName: z.string().trim().min(1).max(140),
  offerName: z.string().trim().min(1).max(160),
  isMarketBenchmark: z.boolean().optional(),
  effectiveDate: z.string().max(64).nullable().optional(),
  sourceType: z.enum(FEE_SCHEDULE_SOURCE_TYPES).optional(),
  sourcePdfUrl: z.string().max(1000).nullable().optional(),
  sourcePdfSha256: z.string().max(128).nullable().optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  monthlySubscriptionEur: nullableFeeNumber,
  annualAccountFeeEur: nullableFeeNumber,
  annualCardFeeEur: nullableFeeNumber,
  inactivityFeeMonthEur: nullableFeeNumber,
  freeEurAtmUnlimited: z.boolean().nullable().optional(),
  freeEurAtmCountMonth: nullableIntNumber,
  freeEurAtmAmountMonthEur: nullableFeeNumber,
  paidAtmFeeEur: nullableFeeNumber,
  paidAtmFeePct: nullableFeeNumber,
  fxPaymentPct: nullableFeeNumber,
  fxPaymentFixedEur: nullableFeeNumber,
  fxWithdrawalPct: nullableFeeNumber,
  fxWithdrawalFixedEur: nullableFeeNumber,
  interventionCommissionEur: nullableFeeNumber,
  sepaRejectFeeEur: nullableFeeNumber,
  overdraftRateTaegPct: nullableFeeNumber,
  linkedOfferId: z.string().min(1).max(80).nullable().optional(),
  frontDoorHook: z.string().max(300).optional(),
  revenueLevers: z.array(z.string().max(80)).max(20).optional(),
  monetizationNote: z.string().max(2000).optional(),
  actor: z.enum(["human", "agent"]).optional(),
});

function resolveActor(request: Request, bodyActor?: "human" | "agent"): TarifsWriteActor {
  const headerActor = request.headers.get("x-benchmark-actor")?.trim().toLowerCase();
  if (headerActor === "agent" || bodyActor === "agent") return "agent";
  return "human";
}

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const { searchParams } = new URL(request.url);
    const brandId = searchParams.get("brandId") || undefined;
    const includeBenchmarksParam = searchParams.get("includeBenchmarks");
    const onlyBenchmarks = searchParams.get("onlyBenchmarks") === "true";

    const schedules = await listProjectFeeSchedules(id, {
      brandId,
      onlyBenchmarks,
      ...(includeBenchmarksParam !== null
        ? { includeBenchmarks: includeBenchmarksParam !== "false" }
        : {}),
    });
    if (schedules === null) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json(sanitizeAgentOutput({ schedules }), {
      headers: { "cache-control": "no-store" },
    });
  } catch (err) {
    if (err instanceof TarifsValidationError) {
      return NextResponse.json(
        sanitizeAgentOutput({
          error: err.message,
          code: err.code,
          details: err.details,
        }),
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      sanitizeAgentOutput({
        error: err instanceof Error ? err.message : "Failed to list fee schedules",
      }),
      { status: 400 }
    );
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const body = await request.json();
    const parsed = createFeeScheduleSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid fee schedule payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const { actor: bodyActor, ...input } = parsed.data;
    const actor = resolveActor(request, bodyActor);
    const schedule = await createFeeSchedule(id, input, { actor });
    if (!schedule) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json(sanitizeAgentOutput({ schedule }), { status: 201 });
  } catch (err) {
    if (err instanceof TarifsValidationError) {
      return NextResponse.json(
        sanitizeAgentOutput({
          error: err.message,
          code: err.code,
          details: err.details,
        }),
        { status: err.httpStatus }
      );
    }
    return NextResponse.json(
      sanitizeAgentOutput({
        error: err instanceof Error ? err.message : "Failed to create fee schedule",
      }),
      { status: 400 }
    );
  }
}
