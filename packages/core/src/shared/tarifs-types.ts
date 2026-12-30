import type { LibraryCitation } from "./libraries-types.js";

export const FEE_SCHEDULE_SOURCE_TYPES = [
  "datagouv_csv",
  "dit_pdf",
  "tarifs_gouv",
  "agent_mcp",
  "manual",
] as const;

export type FeeScheduleSourceType = (typeof FEE_SCHEDULE_SOURCE_TYPES)[number];

export const CLIENT_POOL_CONFIDENCES = ["low", "medium", "high"] as const;

export type ClientPoolConfidence = (typeof CLIENT_POOL_CONFIDENCES)[number];

export const TARIF_PDF_WATCH_STATUSES = [
  "active",
  "changed",
  "unchanged",
  "error",
] as const;

export type TarifPdfWatchStatus = (typeof TARIF_PDF_WATCH_STATUSES)[number];

export const TRADITIONAL_FR_BENCHMARK_BANKS = [
  "BNP Paribas",
  "Société Générale",
  "Crédit Agricole",
  "LCL",
] as const;

export type TraditionalFrBenchmarkBank =
  (typeof TRADITIONAL_FR_BENCHMARK_BANKS)[number];

export type TarifsErrorCode =
  | "INVALID_INPUT"
  | "INVALID_URL"
  | "NOT_FOUND"
  | "HUMAN_LOCKED"
  | "STALE_DRAFT"
  | "REVISION_CONFLICT"
  | "MISSING_CITATION"
  | "SSRF_BLOCKED"
  | "INVALID_PDF"
  | "PDF_TOO_LARGE"
  | "FETCH_FAILED"
  | "CROSS_PROJECT_REF";

export class TarifsValidationError extends Error {
  public readonly code: TarifsErrorCode;
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: TarifsErrorCode,
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "TarifsValidationError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface CcsfFeeFields {
  monthlySubscriptionEur: number | null;
  annualAccountFeeEur: number | null;
  annualCardFeeEur: number | null;
  inactivityFeeMonthEur: number | null;
  freeEurAtmUnlimited: boolean | null;
  freeEurAtmCountMonth: number | null;
  freeEurAtmAmountMonthEur: number | null;
  paidAtmFeeEur: number | null;
  paidAtmFeePct: number | null;
  fxPaymentPct: number | null;
  fxPaymentFixedEur: number | null;
  fxWithdrawalPct: number | null;
  fxWithdrawalFixedEur: number | null;
  interventionCommissionEur: number | null;
  sepaRejectFeeEur: number | null;
  overdraftRateTaegPct: number | null;
}

export type CcsfFeeFieldKey = keyof CcsfFeeFields;

export const CCSF_FEE_FIELD_META: Record<
  CcsfFeeFieldKey,
  {
    label: string;
    unit: "eur_mo" | "eur_yr" | "eur" | "pct" | "bool" | "count";
  }
> = {
  monthlySubscriptionEur: { label: "Monthly subscription", unit: "eur_mo" },
  annualAccountFeeEur: {
    label: "Annual account maintenance fee",
    unit: "eur_yr",
  },
  annualCardFeeEur: { label: "Annual bank card fee", unit: "eur_yr" },
  inactivityFeeMonthEur: { label: "Monthly inactivity fee", unit: "eur_mo" },
  freeEurAtmUnlimited: {
    label: "Unlimited free EUR ATM withdrawals",
    unit: "bool",
  },
  freeEurAtmCountMonth: {
    label: "Free EUR ATM withdrawals per month",
    unit: "count",
  },
  freeEurAtmAmountMonthEur: {
    label: "Free EUR ATM monthly amount cap",
    unit: "eur_mo",
  },
  paidAtmFeeEur: {
    label: "Out-of-allowance EUR ATM fixed fee",
    unit: "eur",
  },
  paidAtmFeePct: {
    label: "Out-of-allowance EUR ATM percentage fee",
    unit: "pct",
  },
  fxPaymentPct: {
    label: "Non-EUR card payment FX percentage fee",
    unit: "pct",
  },
  fxPaymentFixedEur: {
    label: "Non-EUR card payment fixed fee",
    unit: "eur",
  },
  fxWithdrawalPct: {
    label: "Non-EUR ATM withdrawal FX percentage fee",
    unit: "pct",
  },
  fxWithdrawalFixedEur: {
    label: "Non-EUR ATM withdrawal fixed fee",
    unit: "eur",
  },
  interventionCommissionEur: {
    label: "Intervention commission (incident)",
    unit: "eur",
  },
  sepaRejectFeeEur: {
    label: "SEPA direct debit rejection fee",
    unit: "eur",
  },
  overdraftRateTaegPct: {
    label: "Overdraft interest rate (TAEG)",
    unit: "pct",
  },
};

export const CCSF_FEE_KEYS = Object.keys(
  CCSF_FEE_FIELD_META,
) as CcsfFeeFieldKey[];

export interface FeeScheduleRecord extends CcsfFeeFields {
  id: string;
  projectId: string;
  brandId: string | null;
  bankName: string;
  offerName: string;
  isMarketBenchmark: boolean;
  syncKey: string | null;
  effectiveDate: string | null;
  sourceType: FeeScheduleSourceType;
  sourcePdfUrl: string | null;
  sourcePdfSha256: string | null;
  humanLocked: boolean;
  createdBy: "human" | "agent";
  citations: LibraryCitation[];
  linkedOfferId: string | null;
  frontDoorHook: string;
  revenueLevers: string[];
  monetizationNote: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateFeeScheduleInput extends Partial<CcsfFeeFields> {
  brandId?: string | null;
  bankName: string;
  offerName: string;
  isMarketBenchmark?: boolean;
  syncKey?: string | null;
  effectiveDate?: string | null;
  sourceType?: FeeScheduleSourceType;
  sourcePdfUrl?: string | null;
  sourcePdfSha256?: string | null;
  humanLocked?: boolean;
  citations?: LibraryCitation[];
  linkedOfferId?: string | null;
  frontDoorHook?: string;
  revenueLevers?: string[];
  monetizationNote?: string;
  expectedSnapshotFingerprint?: string;
}

export interface UpdateFeeScheduleInput extends Partial<CcsfFeeFields> {
  brandId?: string | null;
  bankName?: string;
  offerName?: string;
  isMarketBenchmark?: boolean;
  effectiveDate?: string | null;
  sourceType?: FeeScheduleSourceType;
  sourcePdfUrl?: string | null;
  sourcePdfSha256?: string | null;
  humanLocked?: boolean;
  citations?: LibraryCitation[];
  linkedOfferId?: string | null;
  frontDoorHook?: string;
  revenueLevers?: string[];
  monetizationNote?: string;
  expectedRevision?: number;
  expectedUpdatedAt?: string;
  expectedSnapshotFingerprint?: string;
}

export interface FeeScheduleSnapshotRecord {
  id: string;
  seq: number;
  feeScheduleId: string;
  projectId: string;
  brandId: string | null;
  capturedAt: string;
  sourceType: FeeScheduleSourceType;
  sourcePdfSha256: string | null;
  fees: CcsfFeeFields;
}

export interface FeeDiffFieldChange {
  field: CcsfFeeFieldKey;
  label: string;
  before: number | boolean | null;
  after: number | boolean | null;
  delta: number | null;
  summary: string;
}

export interface FeeSchedulePlainDiff {
  feeScheduleId: string;
  brandId: string | null;
  bankName: string;
  offerName: string;
  isMarketBenchmark: boolean;
  previousSnapshotId: string;
  currentSnapshotId: string;
  previousCapturedAt: string;
  currentCapturedAt: string;
  previousSourceType: FeeScheduleSourceType;
  currentSourceType: FeeScheduleSourceType;
  changes: FeeDiffFieldChange[];
  plainEnglishSummary: string;
}

export interface TarifPdfWatchRecord {
  id: string;
  projectId: string;
  brandId: string;
  label: string;
  pdfUrl: string;
  etag: string | null;
  lastModified: string | null;
  lastSha256: string | null;
  lastByteLength: number | null;
  lastCheckedAt: string | null;
  lastChangedAt: string | null;
  status: TarifPdfWatchStatus;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WatchPdfInput {
  pdfUrl?: string;
  watchId?: string;
  label?: string;
  force?: boolean;
}

export interface WatchPdfResult {
  outcome: "initial" | "unchanged" | "changed";
  changed: boolean;
  httpStatus: number;
  previousSha256: string | null;
  currentSha256: string | null;
  watch: TarifPdfWatchRecord;
}

export interface DatagouvSyncResult {
  sourceUrl: string;
  cached: boolean;
  totalRowsParsed: number;
  matchedBrandSchedules: number;
  benchmarkSchedulesUpserted: number;
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  skippedLockedCount: number;
  skippedLockedIds: string[];
  snapshotsCreatedCount: number;
  syncedAt: string;
  warnings: string[];
  schedules: FeeScheduleRecord[];
}

export interface ClientPoolPersonaMix {
  everyday_digital_pct: number;
  frequent_traveler_pct: number;
  investor_affluent_pct: number;
  occasional_edge_pct: number;
}

export type ClientPoolPersonaKey =
  | "everyday_digital"
  | "frequent_traveler"
  | "investor_affluent"
  | "occasional_edge";

export interface ClientPoolAgeBucket {
  ageRange: string;
  reach: number;
  pct: number;
}

export interface ClientPoolAcquisitionDemographics {
  poolLabel: "Active Acquisition Pool";
  methodologyNote: string;
  totalObservedEuReach: number;
  enrichedAdsCount: number;
  malePct: number | null;
  femalePct: number | null;
  unknownPct: number | null;
  topAgeRange: string | null;
  topAgePct: number | null;
  ageBreakdown: ClientPoolAgeBucket[];
}

export interface ClientPoolGeoLocation {
  name: string;
  reachWeightPct: number;
  source: string;
}

export interface ClientPoolGeoDistribution {
  primaryCountry: string;
  locations: ClientPoolGeoLocation[];
  hqCity: string | null;
  hqPostalCode: string | null;
  openEstablishments: number | null;
}

export type ClientPoolSignalType =
  | "eu_dsa_demographics"
  | "campaign_intent"
  | "mobile_app"
  | "offer_tier"
  | "sirene_regional"
  | "manual";

export interface ClientPoolSegmentSignal {
  signalType: ClientPoolSignalType;
  label: string;
  detail: string;
  personaImpact?: keyof ClientPoolPersonaMix;
  evidenceRef?: string;
}

export interface ClientPoolEstimateRecord {
  id: string;
  projectId: string;
  brandId: string;
  confidence: ClientPoolConfidence;
  acquisitionDemographics: ClientPoolAcquisitionDemographics;
  geoDistribution: ClientPoolGeoDistribution;
  segmentSignals: ClientPoolSegmentSignal[];
  personaMix: ClientPoolPersonaMix;
  humanLocked: boolean;
  createdBy: "human" | "agent";
  citations: LibraryCitation[];
  revision: number;
  computedAt: string;
  updatedAt: string;
}

export interface UpdateClientPoolInput {
  confidence?: ClientPoolConfidence;
  acquisitionDemographics?: Partial<ClientPoolAcquisitionDemographics>;
  geoDistribution?: Partial<ClientPoolGeoDistribution>;
  segmentSignals?: ClientPoolSegmentSignal[];
  personaMix?: Partial<ClientPoolPersonaMix>;
  humanLocked?: boolean;
  citations?: LibraryCitation[];
  expectedRevision?: number;
  expectedUpdatedAt?: string;
  expectedSnapshotFingerprint?: string;
}

export interface RecomputeClientPoolResult {
  skipped: boolean;
  reason: "human_locked" | null;
  estimate: ClientPoolEstimateRecord;
}

export interface PersonaAssumptionSpec {
  key: ClientPoolPersonaKey;
  label: string;
  description: string;
  inactiveMonthsPerYear: number;
  eurAtmWithdrawalsPerMonth: number;
  eurAtmAvgAmountEur: number;
  fxPaymentAnnualEur: number;
  fxPaymentTxCount: number;
  fxWithdrawalAnnualEur: number;
  fxWithdrawalCount: number;
  interventionCount: number;
  sepaRejectCount: number;
  overdraftAvgBalanceEur: number;
  overdraftDaysPerYear: number;
}

export interface PersonaCostBreakdown {
  fixedSubscriptionAndAccountEur: number;
  cardFeeEur: number;
  inactivityEur: number;
  eurAtmEur: number;
  fxPaymentsEur: number;
  fxWithdrawalsEur: number;
  incidentsAndOverdraftEur: number;
  totalEurYr: number;
}

export interface SchedulePersonaSimulation {
  feeScheduleId: string;
  brandId: string | null;
  bankName: string;
  offerName: string;
  isMarketBenchmark: boolean;
  personas: Record<ClientPoolPersonaKey, PersonaCostBreakdown>;
  deltaVsBaselineEurYr: Record<ClientPoolPersonaKey, number | null>;
  clientPoolWeightedEurYr: number;
  clientPoolWeightedDeltaVsBaselineEurYr: number | null;
  weightingSource: "brand_client_pool" | "default_prior";
  personaMixUsed: ClientPoolPersonaMix;
}

export interface MonetizationMatrixRow {
  feeScheduleId: string;
  brandId: string | null;
  brandName: string | null;
  bankName: string;
  offerName: string;
  isMarketBenchmark: boolean;
  effectiveDate: string | null;
  sourceType: FeeScheduleSourceType;
  humanLocked: boolean;
  linkedOfferId: string | null;
  frontDoorHook: string;
  fees: CcsfFeeFields;
  annualFixedTotalEur: number;
  deltaVsBaseline: {
    annualFixedTotalEur: number | null;
    monthlySubscriptionEur: number | null;
    annualAccountFeeEur: number | null;
    annualCardFeeEur: number | null;
    inactivityFeeMonthEur: number | null;
    paidAtmFeeEur: number | null;
    fxPaymentPct: number | null;
    fxWithdrawalPct: number | null;
    interventionCommissionEur: number | null;
    sepaRejectFeeEur: number | null;
    overdraftRateTaegPct: number | null;
  };
}

export interface RevenueLeverBreakdownItem {
  lever:
    | "fixed_subscription_account"
    | "card_fee"
    | "inactivity_penalty"
    | "eur_atm_overage"
    | "fx_markup"
    | "incidents_and_overdraft";
  label: string;
  weightedEurYr: number;
  sharePct: number;
}

export interface MonetizationTensionFlag {
  code:
    | "free_front_door_inactivity_clawback"
    | "free_front_door_fx_markup"
    | "free_front_door_incident_overdraft"
    | "free_front_door_atm_limits"
    | "paid_tier_residual_fx";
  severity: "low" | "medium" | "high";
  title: string;
  detail: string;
  frontDoorClaim: string;
  backEndFeeSummary: string;
  affectedPersona: ClientPoolPersonaKey;
  affectedPersonaPct: number;
}

export interface ScheduleMonetizationSignal {
  feeScheduleId: string;
  brandId: string | null;
  bankName: string;
  offerName: string;
  isMarketBenchmark: boolean;
  frontDoorHook: string;
  declaredRevenueLevers: string[];
  monetizationNote: string;
  clientPoolConfidence: ClientPoolConfidence | null;
  weightingSource: "brand_client_pool" | "default_prior";
  weightedExpectedFeeRevenueEurYr: number;
  primaryRevenueLever:
    | RevenueLeverBreakdownItem["lever"]
    | "interchange_and_float_only";
  revenueLeverBreakdown: RevenueLeverBreakdownItem[];
  tensionFlags: MonetizationTensionFlag[];
}

export interface ProjectMonetizationReport {
  projectId: string;
  generatedAt: string;
  traditionalBaseline: {
    targetBanks: readonly TraditionalFrBenchmarkBank[];
    matchedBanks: string[];
    scheduleCount: number;
    averageFees: CcsfFeeFields;
    averageAnnualFixedTotalEur: number | null;
    baselinePersonaCosts: Record<
      ClientPoolPersonaKey,
      PersonaCostBreakdown
    > | null;
  };
  matrix: MonetizationMatrixRow[];
  personaAssumptions: PersonaAssumptionSpec[];
  personaSimulator: SchedulePersonaSimulation[];
  monetizationSignals: ScheduleMonetizationSignal[];
  feeDiffs: FeeSchedulePlainDiff[];
}
