import { eq } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import { offers, projectBrands, projects } from "@/db/schema";
import {
  DEFAULT_PERSONA_MIX,
  listProjectClientPoolEstimates,
  normalizePersonaMix,
} from "./client-pool-service";
import {
  computePlainEnglishFeeDiffs,
  extractCcsfFees,
  listProjectFeeSchedules,
} from "./tarifs-service";
import {
  TRADITIONAL_FR_BENCHMARK_BANKS,
  type CcsfFeeFieldKey,
  type CcsfFeeFields,
  type ClientPoolPersonaKey,
  type ClientPoolPersonaMix,
  type FeeScheduleRecord,
  type MonetizationMatrixRow,
  type MonetizationTensionFlag,
  type PersonaAssumptionSpec,
  type PersonaCostBreakdown,
  type ProjectMonetizationReport,
  type RevenueLeverBreakdownItem,
  type ScheduleMonetizationSignal,
  type SchedulePersonaSimulation,
} from "./tarifs-types";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function diffOrNull(a: number | null, b: number | null): number | null {
  if (typeof a !== "number" || typeof b !== "number") return null;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return round2(a - b);
}

/**
 * Explicit, transparent, deterministic annual behavioral assumptions for the
 * 4 French retail banking customer personas used in the $0 cost simulator.
 */
export const PERSONA_ASSUMPTIONS: PersonaAssumptionSpec[] = [
  {
    key: "everyday_digital",
    label: "Everyday Digital Primary User",
    description:
      "Uses the account as a primary French current account every month; occasional domestic ATM cash and minor non-EUR online purchases; zero incidents.",
    inactiveMonthsPerYear: 0,
    eurAtmWithdrawalsPerMonth: 2,
    eurAtmAvgAmountEur: 100,
    fxPaymentAnnualEur: 200,
    fxPaymentTxCount: 2,
    fxWithdrawalAnnualEur: 0,
    fxWithdrawalCount: 0,
    interventionCount: 0,
    sepaRejectCount: 0,
    overdraftAvgBalanceEur: 0,
    overdraftDaysPerYear: 0,
  },
  {
    key: "frequent_traveler",
    label: "Frequent International Traveler",
    description:
      "Active every month with heavy non-EUR card spend (€4,000/yr across 20 transactions) and €1,200/yr in non-EUR ATM withdrawals (6 withdrawals).",
    inactiveMonthsPerYear: 0,
    eurAtmWithdrawalsPerMonth: 2,
    eurAtmAvgAmountEur: 100,
    fxPaymentAnnualEur: 4000,
    fxPaymentTxCount: 20,
    fxWithdrawalAnnualEur: 1200,
    fxWithdrawalCount: 6,
    interventionCount: 0,
    sepaRejectCount: 0,
    overdraftAvgBalanceEur: 0,
    overdraftDaysPerYear: 0,
  },
  {
    key: "investor_affluent",
    label: "Affluent / Investor Multi-Product User",
    description:
      "Active monthly with higher domestic ATM usage (4x €150/mo) and moderate international card & cash travel spend (€2,500 payments, €600 withdrawals).",
    inactiveMonthsPerYear: 0,
    eurAtmWithdrawalsPerMonth: 4,
    eurAtmAvgAmountEur: 150,
    fxPaymentAnnualEur: 2500,
    fxPaymentTxCount: 10,
    fxWithdrawalAnnualEur: 600,
    fxWithdrawalCount: 3,
    interventionCount: 0,
    sepaRejectCount: 0,
    overdraftAvgBalanceEur: 0,
    overdraftDaysPerYear: 0,
  },
  {
    key: "occasional_edge",
    label: "Occasional / Secondary Account & Edge-Case User",
    description:
      "Secondary/bonus-acquired account left inactive 4 months/year, plus modest foreign usage and occasional friction (2 intervention commissions, 1 SEPA reject, 15 days of €300 overdraft).",
    inactiveMonthsPerYear: 4,
    eurAtmWithdrawalsPerMonth: 1,
    eurAtmAvgAmountEur: 100,
    fxPaymentAnnualEur: 300,
    fxPaymentTxCount: 3,
    fxWithdrawalAnnualEur: 200,
    fxWithdrawalCount: 1,
    interventionCount: 2,
    sepaRejectCount: 1,
    overdraftAvgBalanceEur: 300,
    overdraftDaysPerYear: 15,
  },
];

const PERSONA_MIX_WEIGHT_KEY: Record<
  ClientPoolPersonaKey,
  keyof ClientPoolPersonaMix
> = {
  everyday_digital: "everyday_digital_pct",
  frequent_traveler: "frequent_traveler_pct",
  investor_affluent: "investor_affluent_pct",
  occasional_edge: "occasional_edge_pct",
};

export function computeAnnualFixedTotalEur(fees: CcsfFeeFields): number {
  const monthly = (fees.monthlySubscriptionEur ?? 0) * 12;
  const account = fees.annualAccountFeeEur ?? 0;
  const card = fees.annualCardFeeEur ?? 0;
  return round2(monthly + account + card);
}

export function simulatePersonaAnnualCost(
  fees: CcsfFeeFields,
  persona: PersonaAssumptionSpec
): PersonaCostBreakdown {
  const fixedSubscriptionAndAccountEur = round2(
    (fees.monthlySubscriptionEur ?? 0) * 12 + (fees.annualAccountFeeEur ?? 0)
  );
  const cardFeeEur = round2(fees.annualCardFeeEur ?? 0);
  const inactivityEur = round2(
    (fees.inactivityFeeMonthEur ?? 0) * persona.inactiveMonthsPerYear
  );

  let eurAtmEur = 0;
  if (fees.freeEurAtmUnlimited !== true) {
    const freeCount = fees.freeEurAtmCountMonth ?? 0;
    const excessMonthlyCount = Math.max(
      0,
      persona.eurAtmWithdrawalsPerMonth - freeCount
    );
    const fixedAtmAnnual =
      excessMonthlyCount * 12 * (fees.paidAtmFeeEur ?? 0);

    const monthlyAtmVolume =
      persona.eurAtmWithdrawalsPerMonth * persona.eurAtmAvgAmountEur;
    const excessMonthlyAmount =
      fees.freeEurAtmAmountMonthEur !== null
        ? Math.max(0, monthlyAtmVolume - fees.freeEurAtmAmountMonthEur)
        : excessMonthlyCount * persona.eurAtmAvgAmountEur;
    const pctAtmAnnual =
      excessMonthlyAmount * 12 * ((fees.paidAtmFeePct ?? 0) / 100);

    eurAtmEur = round2(fixedAtmAnnual + pctAtmAnnual);
  }

  const fxPaymentsEur = round2(
    persona.fxPaymentAnnualEur * ((fees.fxPaymentPct ?? 0) / 100) +
      persona.fxPaymentTxCount * (fees.fxPaymentFixedEur ?? 0)
  );

  const fxWithdrawalsEur = round2(
    persona.fxWithdrawalAnnualEur * ((fees.fxWithdrawalPct ?? 0) / 100) +
      persona.fxWithdrawalCount * (fees.fxWithdrawalFixedEur ?? 0)
  );

  const overdraftInterestEur =
    persona.overdraftAvgBalanceEur *
    ((fees.overdraftRateTaegPct ?? 0) / 100) *
    (persona.overdraftDaysPerYear / 365);

  const incidentsAndOverdraftEur = round2(
    persona.interventionCount * (fees.interventionCommissionEur ?? 0) +
      persona.sepaRejectCount * (fees.sepaRejectFeeEur ?? 0) +
      overdraftInterestEur
  );

  const totalEurYr = round2(
    fixedSubscriptionAndAccountEur +
      cardFeeEur +
      inactivityEur +
      eurAtmEur +
      fxPaymentsEur +
      fxWithdrawalsEur +
      incidentsAndOverdraftEur
  );

  return {
    fixedSubscriptionAndAccountEur,
    cardFeeEur,
    inactivityEur,
    eurAtmEur,
    fxPaymentsEur,
    fxWithdrawalsEur,
    incidentsAndOverdraftEur,
    totalEurYr,
  };
}

export function simulateAllPersonas(
  fees: CcsfFeeFields
): Record<ClientPoolPersonaKey, PersonaCostBreakdown> {
  const out = {} as Record<ClientPoolPersonaKey, PersonaCostBreakdown>;
  for (const spec of PERSONA_ASSUMPTIONS) {
    out[spec.key] = simulatePersonaAnnualCost(fees, spec);
  }
  return out;
}

function computeAverageBaselineFees(
  benchmarks: FeeScheduleRecord[]
): CcsfFeeFields {
  const avgNum = (key: CcsfFeeFieldKey): number | null => {
    const vals = benchmarks
      .map((b) => b[key])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (vals.length === 0) return null;
    return round2(vals.reduce((s, v) => s + v, 0) / vals.length);
  };

  const bools = benchmarks
    .map((b) => b.freeEurAtmUnlimited)
    .filter((v): v is boolean => typeof v === "boolean");
  const freeEurAtmUnlimited =
    bools.length === 0
      ? null
      : bools.filter(Boolean).length >= bools.length / 2;

  const avgCount = avgNum("freeEurAtmCountMonth");

  return {
    monthlySubscriptionEur: avgNum("monthlySubscriptionEur"),
    annualAccountFeeEur: avgNum("annualAccountFeeEur"),
    annualCardFeeEur: avgNum("annualCardFeeEur"),
    inactivityFeeMonthEur: avgNum("inactivityFeeMonthEur"),
    freeEurAtmUnlimited,
    freeEurAtmCountMonth: avgCount !== null ? Math.round(avgCount) : null,
    freeEurAtmAmountMonthEur: avgNum("freeEurAtmAmountMonthEur"),
    paidAtmFeeEur: avgNum("paidAtmFeeEur"),
    paidAtmFeePct: avgNum("paidAtmFeePct"),
    fxPaymentPct: avgNum("fxPaymentPct"),
    fxPaymentFixedEur: avgNum("fxPaymentFixedEur"),
    fxWithdrawalPct: avgNum("fxWithdrawalPct"),
    fxWithdrawalFixedEur: avgNum("fxWithdrawalFixedEur"),
    interventionCommissionEur: avgNum("interventionCommissionEur"),
    sepaRejectFeeEur: avgNum("sepaRejectFeeEur"),
    overdraftRateTaegPct: avgNum("overdraftRateTaegPct"),
  };
}

const FREE_FRONT_DOOR_RE =
  /\b(0\s*€|0\s*eur|gratuit|gratuite|sans\s+frais|free|offert|offerte|welcome|prime|bienvenue)\b/i;

function detectTensionFlags(
  schedule: FeeScheduleRecord,
  linkedOfferSummary: string,
  personaMix: ClientPoolPersonaMix
): MonetizationTensionFlag[] {
  const flags: MonetizationTensionFlag[] = [];
  const hookText = `${schedule.frontDoorHook} ${linkedOfferSummary}`
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();

  const looksFreeFrontDoor =
    FREE_FRONT_DOOR_RE.test(hookText) ||
    ((schedule.monthlySubscriptionEur ?? 0) === 0 &&
      (schedule.annualAccountFeeEur ?? 0) === 0 &&
      (schedule.annualCardFeeEur ?? 0) === 0);

  const frontDoorClaim =
    schedule.frontDoorHook ||
    linkedOfferSummary ||
    ((schedule.monthlySubscriptionEur ?? 0) === 0
      ? "€0/mo headline account/card entry"
      : `€${(schedule.monthlySubscriptionEur ?? 0).toFixed(2)}/mo paid tier`);

  // 1. Free front-door vs inactivity clawback
  if (looksFreeFrontDoor && (schedule.inactivityFeeMonthEur ?? 0) >= 2) {
    const monthly = schedule.inactivityFeeMonthEur!;
    const occPct = personaMix.occasional_edge_pct;
    const severity =
      monthly >= 5 || occPct >= 25
        ? "high"
        : monthly >= 3
          ? "medium"
          : "low";
    flags.push({
      code: "free_front_door_inactivity_clawback",
      severity,
      title: "Free front-door hook vs. monthly card inactivity penalty",
      detail: `Advertised as low/zero entry cost ("${frontDoorClaim}"), but charges €${monthly.toFixed(2)}/mo when inactive — impacting ${occPct}% occasional/secondary users.`,
      frontDoorClaim,
      backEndFeeSummary: `€${monthly.toFixed(2)}/mo inactivity fee (€${(monthly * 4).toFixed(2)}/yr for 4 inactive months)`,
      affectedPersona: "occasional_edge",
      affectedPersonaPct: occPct,
    });
  }

  // 2. Free front-door vs FX markup
  const fxPay = schedule.fxPaymentPct ?? 0;
  const fxWdr = schedule.fxWithdrawalPct ?? 0;
  if (looksFreeFrontDoor && (fxPay >= 1.5 || fxWdr >= 1.5)) {
    const travPct = personaMix.frequent_traveler_pct;
    const severity =
      fxPay >= 1.9 || fxWdr >= 2 || travPct >= 25 ? "high" : "medium";
    flags.push({
      code: "free_front_door_fx_markup",
      severity,
      title: "Zero-fee headline vs. foreign currency FX markup",
      detail: `Front-door positioning ("${frontDoorClaim}") coexists with ${fxPay.toFixed(2)}% FX payment and ${fxWdr.toFixed(2)}% FX withdrawal markups, heavily affecting the ${travPct}% frequent traveler pool.`,
      frontDoorClaim,
      backEndFeeSummary: `FX payments ${fxPay.toFixed(2)}%${schedule.fxPaymentFixedEur ? ` + €${schedule.fxPaymentFixedEur.toFixed(2)}` : ""}; FX withdrawals ${fxWdr.toFixed(2)}%`,
      affectedPersona: "frequent_traveler",
      affectedPersonaPct: travPct,
    });
  }

  // 3. Free front-door vs incident / overdraft fees
  const interv = schedule.interventionCommissionEur ?? 0;
  const sepa = schedule.sepaRejectFeeEur ?? 0;
  const taeg = schedule.overdraftRateTaegPct ?? 0;
  if (looksFreeFrontDoor && (interv >= 6 || sepa >= 10 || taeg >= 14)) {
    const occPct = personaMix.occasional_edge_pct;
    const parts: string[] = [];
    if (interv > 0) parts.push(`€${interv.toFixed(2)} intervention commission`);
    if (sepa > 0) parts.push(`€${sepa.toFixed(2)} SEPA reject`);
    if (taeg > 0) parts.push(`${taeg.toFixed(2)}% overdraft TAEG`);
    flags.push({
      code: "free_front_door_incident_overdraft",
      severity: interv >= 8 || taeg >= 16 ? "high" : "medium",
      title: "Free entry account vs. high incident/overdraft back-end fees",
      detail: `Low headline price ("${frontDoorClaim}") is offset by steep incident or overdraft pricing (${parts.join(", ")}).`,
      frontDoorClaim,
      backEndFeeSummary: parts.join(" · "),
      affectedPersona: "occasional_edge",
      affectedPersonaPct: occPct,
    });
  }

  // 4. Free front-door vs restricted EUR ATM withdrawals
  if (
    looksFreeFrontDoor &&
    schedule.freeEurAtmUnlimited === false &&
    ((schedule.paidAtmFeeEur ?? 0) >= 1 || (schedule.paidAtmFeePct ?? 0) >= 1)
  ) {
    const edPct = personaMix.everyday_digital_pct;
    flags.push({
      code: "free_front_door_atm_limits",
      severity: (schedule.paidAtmFeeEur ?? 0) >= 2 ? "medium" : "low",
      title: "Free account vs. capped EUR ATM withdrawals",
      detail: `Limits free EUR ATM cash withdrawals (${schedule.freeEurAtmCountMonth ?? 0}/mo free) then charges €${(schedule.paidAtmFeeEur ?? 0).toFixed(2)}${schedule.paidAtmFeePct ? ` + ${schedule.paidAtmFeePct.toFixed(2)}%` : ""}.`,
      frontDoorClaim,
      backEndFeeSummary: `${schedule.freeEurAtmCountMonth ?? 0} free EUR ATMs/mo, then €${(schedule.paidAtmFeeEur ?? 0).toFixed(2)}${schedule.paidAtmFeePct ? ` / ${schedule.paidAtmFeePct.toFixed(2)}%` : ""}`,
      affectedPersona: "everyday_digital",
      affectedPersonaPct: edPct,
    });
  }

  // 5. Paid monthly tier still charging FX fees
  if ((schedule.monthlySubscriptionEur ?? 0) >= 5 && (fxPay > 0 || fxWdr > 0)) {
    const travPct = personaMix.frequent_traveler_pct;
    flags.push({
      code: "paid_tier_residual_fx",
      severity: fxPay >= 1.5 ? "high" : "medium",
      title: "Paid subscription tier still charges FX fees",
      detail: `Charges €${schedule.monthlySubscriptionEur!.toFixed(2)}/mo while retaining ${fxPay.toFixed(2)}% FX payment / ${fxWdr.toFixed(2)}% FX withdrawal fees.`,
      frontDoorClaim,
      backEndFeeSummary: `€${schedule.monthlySubscriptionEur!.toFixed(2)}/mo + ${fxPay.toFixed(2)}% FX pay / ${fxWdr.toFixed(2)}% FX ATM`,
      affectedPersona: "frequent_traveler",
      affectedPersonaPct: travPct,
    });
  }

  return flags;
}

export async function buildProjectMonetizationReport(
  projectId: string,
  db: AppDb = getDb()
): Promise<ProjectMonetizationReport | null> {
  const projRows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (projRows.length === 0) return null;

  const [brandRows, schedules, poolEstimates, feeDiffs] = await Promise.all([
    db
      .select({ id: projectBrands.id, name: projectBrands.name })
      .from(projectBrands)
      .where(eq(projectBrands.projectId, projectId)),
    listProjectFeeSchedules(projectId, {}, db),
    listProjectClientPoolEstimates(projectId, db),
    computePlainEnglishFeeDiffs(projectId, db),
  ]);

  const allSchedules = schedules || [];
  const brandNameById = new Map(brandRows.map((b) => [b.id, b.name]));
  const poolByBrandId = new Map(poolEstimates.map((e) => [e.brandId, e]));

  // Load project-scoped linked offers for front-door claim enrichment
  const offerRows = await db
    .select({
      id: offers.id,
      brandId: offers.brandId,
      title: offers.title,
      priceSummary: offers.priceSummary,
      welcomeBonus: offers.welcomeBonus,
    })
    .from(offers)
    .innerJoin(projectBrands, eq(projectBrands.id, offers.brandId))
    .where(eq(projectBrands.projectId, projectId));
  const offerById = new Map(offerRows.map((o) => [o.id, o]));

  // (a) Traditional French Agency Baseline average (BNP / SG / CA / LCL)
  const benchmarkSchedules = allSchedules.filter((s) => s.isMarketBenchmark);
  const matchedBaselineBanks = [
    ...new Set(benchmarkSchedules.map((b) => b.bankName)),
  ];
  const averageFees = computeAverageBaselineFees(benchmarkSchedules);
  const averageAnnualFixedTotalEur =
    benchmarkSchedules.length > 0
      ? computeAnnualFixedTotalEur(averageFees)
      : null;
  const baselinePersonaCosts =
    benchmarkSchedules.length > 0 ? simulateAllPersonas(averageFees) : null;

  const matrix: MonetizationMatrixRow[] = [];
  const personaSimulator: SchedulePersonaSimulation[] = [];
  const monetizationSignals: ScheduleMonetizationSignal[] = [];

  for (const schedule of allSchedules) {
    const fees = extractCcsfFees(schedule);
    const annualFixedTotalEur = computeAnnualFixedTotalEur(fees);

    matrix.push({
      feeScheduleId: schedule.id,
      brandId: schedule.brandId,
      brandName: schedule.brandId
        ? brandNameById.get(schedule.brandId) ?? null
        : null,
      bankName: schedule.bankName,
      offerName: schedule.offerName,
      isMarketBenchmark: schedule.isMarketBenchmark,
      effectiveDate: schedule.effectiveDate,
      sourceType: schedule.sourceType,
      humanLocked: schedule.humanLocked,
      linkedOfferId: schedule.linkedOfferId,
      frontDoorHook: schedule.frontDoorHook,
      fees,
      annualFixedTotalEur,
      deltaVsBaseline: {
        annualFixedTotalEur: diffOrNull(
          annualFixedTotalEur,
          averageAnnualFixedTotalEur
        ),
        monthlySubscriptionEur: diffOrNull(
          fees.monthlySubscriptionEur,
          averageFees.monthlySubscriptionEur
        ),
        annualAccountFeeEur: diffOrNull(
          fees.annualAccountFeeEur,
          averageFees.annualAccountFeeEur
        ),
        annualCardFeeEur: diffOrNull(
          fees.annualCardFeeEur,
          averageFees.annualCardFeeEur
        ),
        inactivityFeeMonthEur: diffOrNull(
          fees.inactivityFeeMonthEur,
          averageFees.inactivityFeeMonthEur
        ),
        paidAtmFeeEur: diffOrNull(
          fees.paidAtmFeeEur,
          averageFees.paidAtmFeeEur
        ),
        fxPaymentPct: diffOrNull(fees.fxPaymentPct, averageFees.fxPaymentPct),
        fxWithdrawalPct: diffOrNull(
          fees.fxWithdrawalPct,
          averageFees.fxWithdrawalPct
        ),
        interventionCommissionEur: diffOrNull(
          fees.interventionCommissionEur,
          averageFees.interventionCommissionEur
        ),
        sepaRejectFeeEur: diffOrNull(
          fees.sepaRejectFeeEur,
          averageFees.sepaRejectFeeEur
        ),
        overdraftRateTaegPct: diffOrNull(
          fees.overdraftRateTaegPct,
          averageFees.overdraftRateTaegPct
        ),
      },
    });

    // (b) 4-Persona Simulator + Client-Pool-Weighted Expected Annual Cost
    const personas = simulateAllPersonas(fees);
    const pool = schedule.brandId
      ? poolByBrandId.get(schedule.brandId) ?? null
      : null;
    const personaMixUsed = pool
      ? normalizePersonaMix(pool.personaMix)
      : { ...DEFAULT_PERSONA_MIX };
    const weightingSource: "brand_client_pool" | "default_prior" = pool
      ? "brand_client_pool"
      : "default_prior";

    let weightedTotal = 0;
    let weightedBaselineTotal = 0;
    const deltaVsBaselineEurYr = {} as Record<
      ClientPoolPersonaKey,
      number | null
    >;

    // Accumulate weighted lever contributions across personas
    const leverTotals = {
      fixed_subscription_account: 0,
      card_fee: 0,
      inactivity_penalty: 0,
      eur_atm_overage: 0,
      fx_markup: 0,
      incidents_and_overdraft: 0,
    };

    for (const spec of PERSONA_ASSUMPTIONS) {
      const weight = personaMixUsed[PERSONA_MIX_WEIGHT_KEY[spec.key]] / 100;
      const pCost = personas[spec.key];
      weightedTotal += pCost.totalEurYr * weight;

      leverTotals.fixed_subscription_account +=
        pCost.fixedSubscriptionAndAccountEur * weight;
      leverTotals.card_fee += pCost.cardFeeEur * weight;
      leverTotals.inactivity_penalty += pCost.inactivityEur * weight;
      leverTotals.eur_atm_overage += pCost.eurAtmEur * weight;
      leverTotals.fx_markup +=
        (pCost.fxPaymentsEur + pCost.fxWithdrawalsEur) * weight;
      leverTotals.incidents_and_overdraft +=
        pCost.incidentsAndOverdraftEur * weight;

      if (baselinePersonaCosts) {
        const bCost = baselinePersonaCosts[spec.key];
        deltaVsBaselineEurYr[spec.key] = round2(
          pCost.totalEurYr - bCost.totalEurYr
        );
        weightedBaselineTotal += bCost.totalEurYr * weight;
      } else {
        deltaVsBaselineEurYr[spec.key] = null;
      }
    }

    const clientPoolWeightedEurYr = round2(weightedTotal);
    const clientPoolWeightedDeltaVsBaselineEurYr = baselinePersonaCosts
      ? round2(weightedTotal - weightedBaselineTotal)
      : null;

    personaSimulator.push({
      feeScheduleId: schedule.id,
      brandId: schedule.brandId,
      bankName: schedule.bankName,
      offerName: schedule.offerName,
      isMarketBenchmark: schedule.isMarketBenchmark,
      personas,
      deltaVsBaselineEurYr,
      clientPoolWeightedEurYr,
      clientPoolWeightedDeltaVsBaselineEurYr,
      weightingSource,
      personaMixUsed,
    });

    // (c) Revenue-Lever Breakdown & Front-Door vs Back-End Tension Flags
    const leverSpecs: Array<{
      lever: RevenueLeverBreakdownItem["lever"];
      label: string;
      val: number;
    }> = [
      {
        lever: "fixed_subscription_account",
        label: "Subscription & Account Maintenance",
        val: round2(leverTotals.fixed_subscription_account),
      },
      {
        lever: "card_fee",
        label: "Annual Card Fee",
        val: round2(leverTotals.card_fee),
      },
      {
        lever: "inactivity_penalty",
        label: "Card Inactivity Penalties",
        val: round2(leverTotals.inactivity_penalty),
      },
      {
        lever: "eur_atm_overage",
        label: "Out-of-Allowance EUR ATM Fees",
        val: round2(leverTotals.eur_atm_overage),
      },
      {
        lever: "fx_markup",
        label: "Foreign Currency (FX) Markup",
        val: round2(leverTotals.fx_markup),
      },
      {
        lever: "incidents_and_overdraft",
        label: "Incidents & Overdraft Interest",
        val: round2(leverTotals.incidents_and_overdraft),
      },
    ];

    const leverSum = leverSpecs.reduce((s, l) => s + l.val, 0);
    const revenueLeverBreakdown: RevenueLeverBreakdownItem[] = leverSpecs
      .map((l) => ({
        lever: l.lever,
        label: l.label,
        weightedEurYr: l.val,
        sharePct: leverSum > 0 ? round2((l.val / leverSum) * 100) : 0,
      }))
      .sort((a, b) => b.weightedEurYr - a.weightedEurYr);

    const primaryRevenueLever =
      leverSum > 0
        ? revenueLeverBreakdown[0].lever
        : "interchange_and_float_only";

    const linkedOffer = schedule.linkedOfferId
      ? offerById.get(schedule.linkedOfferId)
      : undefined;
    const linkedOfferSummary = linkedOffer
      ? [linkedOffer.title, linkedOffer.priceSummary, linkedOffer.welcomeBonus]
          .filter(Boolean)
          .join(" — ")
      : "";

    const tensionFlags = detectTensionFlags(
      schedule,
      linkedOfferSummary,
      personaMixUsed
    );

    monetizationSignals.push({
      feeScheduleId: schedule.id,
      brandId: schedule.brandId,
      bankName: schedule.bankName,
      offerName: schedule.offerName,
      isMarketBenchmark: schedule.isMarketBenchmark,
      frontDoorHook: schedule.frontDoorHook,
      declaredRevenueLevers: schedule.revenueLevers,
      monetizationNote: schedule.monetizationNote,
      clientPoolConfidence: pool?.confidence ?? null,
      weightingSource,
      weightedExpectedFeeRevenueEurYr: clientPoolWeightedEurYr,
      primaryRevenueLever,
      revenueLeverBreakdown,
      tensionFlags,
    });
  }

  return {
    projectId,
    generatedAt: new Date().toISOString(),
    traditionalBaseline: {
      targetBanks: TRADITIONAL_FR_BENCHMARK_BANKS,
      matchedBanks: matchedBaselineBanks,
      scheduleCount: benchmarkSchedules.length,
      averageFees,
      averageAnnualFixedTotalEur,
      baselinePersonaCosts,
    },
    matrix,
    personaAssumptions: PERSONA_ASSUMPTIONS,
    personaSimulator,
    monetizationSignals,
    feeDiffs,
  };
}
