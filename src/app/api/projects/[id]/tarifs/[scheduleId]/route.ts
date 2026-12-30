import { NextResponse } from "next/server";
import { z } from "zod";
import { sanitizeAgentOutput } from "@/lib/workspace/agent-sanitizer";
import {
  deleteFeeSchedule,
  getFeeSchedule,
  listFeeScheduleSnapshots,
  updateFeeSchedule,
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

const updateFeeScheduleSchema = z.object({
  brandId: z.string().min(1).max(80).nullable().optional(),
  bankName: z.string().trim().min(1).max(140).optional(),
  offerName: z.string().trim().min(1).max(160).optional(),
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
  _request: Request,
  context: { params: Promise<{ id: string; scheduleId: string }> }
) {
  const { id, scheduleId } = await context.params;
  const schedule = await getFeeSchedule(id, scheduleId);
  if (!schedule) {
    return NextResponse.json(
      { error: "Fee schedule not found" },
      { status: 404 }
    );
  }
  const snapshots = await listFeeScheduleSnapshots(id, scheduleId);
  return NextResponse.json(sanitizeAgentOutput({ schedule, snapshots }), {
    headers: { "cache-control": "no-store" },
  });
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ id: string; scheduleId: string }> }
) {
  const { id, scheduleId } = await context.params;
  try {
    const body = await request.json();
    const parsed = updateFeeScheduleSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        {
          error: "Invalid fee schedule patch payload.",
          code: "INVALID_INPUT",
          details: parsed.error.flatten(),
        },
        { status: 400 }
      );
    }

    const { actor: bodyActor, ...patch } = parsed.data;
    const actor = resolveActor(request, bodyActor);
    const schedule = await updateFeeSchedule(id, scheduleId, patch, { actor });
    if (!schedule) {
      return NextResponse.json(
        { error: "Fee schedule not found" },
        { status: 404 }
      );
    }
    return NextResponse.json(sanitizeAgentOutput({ schedule }));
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
        error: err instanceof Error ? err.message : "Failed to update fee schedule",
      }),
      { status: 400 }
    );
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ id: string; scheduleId: string }> }
) {
  const { id, scheduleId } = await context.params;
  try {
    let bodyActor: "human" | "agent" | undefined;
    try {
      const contentType = request.headers.get("content-type") || "";
      if (contentType.includes("application/json")) {
        const body = (await request.json()) as { actor?: unknown } | null;
        if (body && (body.actor === "human" || body.actor === "agent")) {
          bodyActor = body.actor;
        }
      }
    } catch {
      // Empty or non-JSON DELETE body is normal
    }

    const actor = resolveActor(request, bodyActor);
    const deleted = await deleteFeeSchedule(id, scheduleId, { actor });
    if (!deleted) {
      return NextResponse.json(
        { error: "Fee schedule not found" },
        { status: 404 }
      );
    }
    return NextResponse.json({ deleted: true, scheduleId });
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
        error:
          err instanceof Error
            ? err.message
            : "Failed to delete fee schedule",
      }),
      { status: 400 }
    );
  }
}
