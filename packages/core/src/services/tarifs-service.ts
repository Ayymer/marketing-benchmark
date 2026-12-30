import crypto from "node:crypto";
import { and, asc, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { canonicalJsonStringify, readJsonb } from "../db/jsonb.js";
import {
  collectorCache,
  feeScheduleSnapshots,
  feeSchedules,
  offers,
  projectBrands,
  tarifPdfWatches,
} from "../db/schema/index.js";
import {
  RevisionConflictError,
  type SafeFetchPort,
  type SafeFetchRequestOptions,
} from "../ports/index.js";
import type { LibraryCitation } from "../shared/libraries-types.js";
import {
  CCSF_FEE_FIELD_META,
  CCSF_FEE_KEYS,
  type CcsfFeeFieldKey,
  type CcsfFeeFields,
  type CreateFeeScheduleInput,
  type DatagouvSyncResult,
  FEE_SCHEDULE_SOURCE_TYPES,
  type FeeDiffFieldChange,
  type FeeSchedulePlainDiff,
  type FeeScheduleRecord,
  type FeeScheduleSnapshotRecord,
  type FeeScheduleSourceType,
  TARIF_PDF_WATCH_STATUSES,
  type TarifPdfWatchRecord,
  type TarifPdfWatchStatus,
  TarifsValidationError,
  type TraditionalFrBenchmarkBank,
  type UpdateFeeScheduleInput,
  type WatchPdfInput,
  type WatchPdfResult,
} from "../shared/tarifs-types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import { redactSecretValue } from "./agent-sanitizer.js";
import {
  hydrateStoredCitations,
  LibraryValidationError,
  validateLibraryCitations,
} from "./libraries-service.js";
import {
  assertWorkspaceId,
  formatIso,
  formatNullableIso,
  getScopedBrand,
  getScopedProject,
  lockScopedBrandForUpdate,
} from "./workspace-scope.js";

export const DATAGOUV_TARIFS_CSV_URL =
  "https://savoirplacer.fr/donnees/csv/tarifs-bancaires.csv";
export const DATAGOUV_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const DATAGOUV_CSV_MAX_BYTES = 10 * 1024 * 1024;

export const MAX_TARIF_PDF_BYTES = 15 * 1024 * 1024;
export const TARIF_PDF_TIMEOUT_MS = 15_000;
export const TARIF_PDF_MAX_REDIRECTS = 3;

export type TarifsWriteActor = "human" | "agent" | "sync";

export interface TarifsWriteOptions {
  /** Verified actor derived from auth context or system sync worker. */
  actor: TarifsWriteActor;
  /**
   * When set, `updateFeeSchedule` verifies `brand_id = expectedBrandId`
   * **under the `FOR UPDATE` lock** inside the transaction (closing TOCTOU
   * authorization races on concurrent brand reassignments).
   */
  expectedBrandId?: string;
  /**
   * When true, `updateFeeSchedule` rejects market benchmark schedules
   * (`is_market_benchmark = true`) **under the `FOR UPDATE` lock**.
   */
  requireNonBenchmark?: boolean;
}

function roundTo(value: number, decimals = 4): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function normalizeMatchText(raw: string | null | undefined): string {
  return String(raw || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function buildDatagouvSyncKey(params: {
  isMarketBenchmark: boolean;
  brandId: string | null;
  bankName: string;
  offerName: string;
}): string {
  const offerNorm = normalizeMatchText(params.offerName) || "standard";
  if (params.isMarketBenchmark) {
    const bankNorm = normalizeMatchText(params.bankName) || "bank";
    return `benchmark:${bankNorm}:${offerNorm}`;
  }
  return `brand:${params.brandId || "none"}:${offerNorm}`;
}

function normalizeOptionalDate(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim().slice(0, 64);
  return trimmed || null;
}

function normalizeOptionalSha256(
  raw: string | null | undefined,
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim().toLowerCase();
  if (!trimmed) return null;
  if (!/^[a-f0-9]{64}$/.test(trimmed)) {
    throw new TarifsValidationError(
      "INVALID_INPUT",
      "sourcePdfSha256 must be a valid 64-character lowercase hex SHA-256 digest.",
      400,
    );
  }
  return trimmed;
}

function normalizeOptionalHttpUrl(
  raw: string | null | undefined,
  fieldLabel: string,
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new TarifsValidationError(
      "INVALID_URL",
      `${fieldLabel} must be a valid http:// or https:// URL without embedded credentials.`,
      400,
    );
  }
  return safe;
}

function normalizeCitationsInput(
  raw: unknown,
  options: { required?: boolean } = {},
): LibraryCitation[] {
  try {
    return validateLibraryCitations(raw, options);
  } catch (err) {
    if (err instanceof LibraryValidationError) {
      const mappedCode =
        err.code === "MISSING_CITATION"
          ? "MISSING_CITATION"
          : err.code === "INVALID_URL"
            ? "INVALID_URL"
            : "INVALID_INPUT";
      throw new TarifsValidationError(mappedCode, err.message, err.httpStatus);
    }
    throw err;
  }
}

function normalizeRevenueLevers(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new TarifsValidationError(
      "INVALID_INPUT",
      "revenueLevers must be an array of non-empty strings.",
      400,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().slice(0, 80);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cleaned);
    }
    if (out.length >= 20) break;
  }
  return out;
}

function assertSourceType(
  raw: string | undefined,
  fallback: FeeScheduleSourceType,
): FeeScheduleSourceType {
  if (raw === undefined) return fallback;
  if ((FEE_SCHEDULE_SOURCE_TYPES as readonly string[]).includes(raw)) {
    return raw as FeeScheduleSourceType;
  }
  throw new TarifsValidationError(
    "INVALID_INPUT",
    `sourceType must be one of: ${FEE_SCHEDULE_SOURCE_TYPES.join(", ")}.`,
    400,
  );
}

function normalizeNullableNumber(
  raw: unknown,
  fieldName: string,
  options: { integer?: boolean; max?: number } = {},
): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new TarifsValidationError(
      "INVALID_INPUT",
      `${fieldName} must be a finite non-negative number or null.`,
      400,
    );
  }
  if (raw < 0) {
    throw new TarifsValidationError(
      "INVALID_INPUT",
      `${fieldName} cannot be negative.`,
      400,
    );
  }
  if (options.max !== undefined && raw > options.max) {
    throw new TarifsValidationError(
      "INVALID_INPUT",
      `${fieldName} exceeds maximum allowed value (${options.max}).`,
      400,
    );
  }
  return options.integer ? Math.round(raw) : roundTo(raw, 4);
}

function normalizeNullableBoolean(
  raw: unknown,
  fieldName: string,
): boolean | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "boolean") {
    throw new TarifsValidationError(
      "INVALID_INPUT",
      `${fieldName} must be a boolean or null.`,
      400,
    );
  }
  return raw;
}

export function extractCcsfFees(source: Partial<CcsfFeeFields>): CcsfFeeFields {
  return {
    monthlySubscriptionEur: source.monthlySubscriptionEur ?? null,
    annualAccountFeeEur: source.annualAccountFeeEur ?? null,
    annualCardFeeEur: source.annualCardFeeEur ?? null,
    inactivityFeeMonthEur: source.inactivityFeeMonthEur ?? null,
    freeEurAtmUnlimited:
      source.freeEurAtmUnlimited === undefined
        ? null
        : source.freeEurAtmUnlimited,
    freeEurAtmCountMonth: source.freeEurAtmCountMonth ?? null,
    freeEurAtmAmountMonthEur: source.freeEurAtmAmountMonthEur ?? null,
    paidAtmFeeEur: source.paidAtmFeeEur ?? null,
    paidAtmFeePct: source.paidAtmFeePct ?? null,
    fxPaymentPct: source.fxPaymentPct ?? null,
    fxPaymentFixedEur: source.fxPaymentFixedEur ?? null,
    fxWithdrawalPct: source.fxWithdrawalPct ?? null,
    fxWithdrawalFixedEur: source.fxWithdrawalFixedEur ?? null,
    interventionCommissionEur: source.interventionCommissionEur ?? null,
    sepaRejectFeeEur: source.sepaRejectFeeEur ?? null,
    overdraftRateTaegPct: source.overdraftRateTaegPct ?? null,
  };
}

function normalizeCcsfFeesInput(
  input: Partial<CcsfFeeFields>,
  base?: CcsfFeeFields,
): CcsfFeeFields {
  const prev = base ?? extractCcsfFees({});
  return {
    monthlySubscriptionEur:
      input.monthlySubscriptionEur !== undefined
        ? normalizeNullableNumber(
            input.monthlySubscriptionEur,
            "monthlySubscriptionEur",
            { max: 10_000 },
          )
        : prev.monthlySubscriptionEur,
    annualAccountFeeEur:
      input.annualAccountFeeEur !== undefined
        ? normalizeNullableNumber(
            input.annualAccountFeeEur,
            "annualAccountFeeEur",
            { max: 50_000 },
          )
        : prev.annualAccountFeeEur,
    annualCardFeeEur:
      input.annualCardFeeEur !== undefined
        ? normalizeNullableNumber(input.annualCardFeeEur, "annualCardFeeEur", {
            max: 50_000,
          })
        : prev.annualCardFeeEur,
    inactivityFeeMonthEur:
      input.inactivityFeeMonthEur !== undefined
        ? normalizeNullableNumber(
            input.inactivityFeeMonthEur,
            "inactivityFeeMonthEur",
            { max: 1_000 },
          )
        : prev.inactivityFeeMonthEur,
    freeEurAtmUnlimited:
      input.freeEurAtmUnlimited !== undefined
        ? normalizeNullableBoolean(
            input.freeEurAtmUnlimited,
            "freeEurAtmUnlimited",
          )
        : prev.freeEurAtmUnlimited,
    freeEurAtmCountMonth:
      input.freeEurAtmCountMonth !== undefined
        ? normalizeNullableNumber(
            input.freeEurAtmCountMonth,
            "freeEurAtmCountMonth",
            { integer: true, max: 1000 },
          )
        : prev.freeEurAtmCountMonth,
    freeEurAtmAmountMonthEur:
      input.freeEurAtmAmountMonthEur !== undefined
        ? normalizeNullableNumber(
            input.freeEurAtmAmountMonthEur,
            "freeEurAtmAmountMonthEur",
            { max: 1_000_000 },
          )
        : prev.freeEurAtmAmountMonthEur,
    paidAtmFeeEur:
      input.paidAtmFeeEur !== undefined
        ? normalizeNullableNumber(input.paidAtmFeeEur, "paidAtmFeeEur", {
            max: 1_000,
          })
        : prev.paidAtmFeeEur,
    paidAtmFeePct:
      input.paidAtmFeePct !== undefined
        ? normalizeNullableNumber(input.paidAtmFeePct, "paidAtmFeePct", {
            max: 100,
          })
        : prev.paidAtmFeePct,
    fxPaymentPct:
      input.fxPaymentPct !== undefined
        ? normalizeNullableNumber(input.fxPaymentPct, "fxPaymentPct", {
            max: 100,
          })
        : prev.fxPaymentPct,
    fxPaymentFixedEur:
      input.fxPaymentFixedEur !== undefined
        ? normalizeNullableNumber(
            input.fxPaymentFixedEur,
            "fxPaymentFixedEur",
            { max: 1_000 },
          )
        : prev.fxPaymentFixedEur,
    fxWithdrawalPct:
      input.fxWithdrawalPct !== undefined
        ? normalizeNullableNumber(input.fxWithdrawalPct, "fxWithdrawalPct", {
            max: 100,
          })
        : prev.fxWithdrawalPct,
    fxWithdrawalFixedEur:
      input.fxWithdrawalFixedEur !== undefined
        ? normalizeNullableNumber(
            input.fxWithdrawalFixedEur,
            "fxWithdrawalFixedEur",
            { max: 1_000 },
          )
        : prev.fxWithdrawalFixedEur,
    interventionCommissionEur:
      input.interventionCommissionEur !== undefined
        ? normalizeNullableNumber(
            input.interventionCommissionEur,
            "interventionCommissionEur",
            { max: 1_000 },
          )
        : prev.interventionCommissionEur,
    sepaRejectFeeEur:
      input.sepaRejectFeeEur !== undefined
        ? normalizeNullableNumber(input.sepaRejectFeeEur, "sepaRejectFeeEur", {
            max: 1_000,
          })
        : prev.sepaRejectFeeEur,
    overdraftRateTaegPct:
      input.overdraftRateTaegPct !== undefined
        ? normalizeNullableNumber(
            input.overdraftRateTaegPct,
            "overdraftRateTaegPct",
            { max: 100 },
          )
        : prev.overdraftRateTaegPct,
  };
}

export function haveFeesChanged(
  prev: CcsfFeeFields,
  next: CcsfFeeFields,
): boolean {
  for (const key of CCSF_FEE_KEYS) {
    const a = prev[key];
    const b = next[key];
    if (a === b) continue;
    if (typeof a === "number" && typeof b === "number") {
      if (Math.abs(a - b) < 1e-6) continue;
    }
    return true;
  }
  return false;
}

async function assertScopedLinkedOffer(
  db: AppDbOrTx,
  projectId: string,
  brandId: string | null,
  linkedOfferId: string | null | undefined,
): Promise<string | null> {
  if (linkedOfferId === undefined || linkedOfferId === null) return null;
  const trimmed = String(linkedOfferId).trim();
  if (!trimmed) return null;

  const rows = await db
    .select({
      offerId: offers.id,
      offerBrandId: offers.brandId,
      offerProjectId: offers.projectId,
    })
    .from(offers)
    .where(eq(offers.id, trimmed))
    .limit(1);

  const found = rows[0];
  if (!found || found.offerProjectId !== projectId) {
    throw new TarifsValidationError(
      "CROSS_PROJECT_REF",
      "linkedOfferId does not belong to this project.",
      400,
      { linkedOfferId: trimmed },
    );
  }
  if (brandId && found.offerBrandId !== brandId) {
    throw new TarifsValidationError(
      "CROSS_PROJECT_REF",
      "linkedOfferId belongs to a different brand than this fee schedule.",
      400,
      { linkedOfferId: trimmed, brandId, offerBrandId: found.offerBrandId },
    );
  }
  return found.offerId;
}

function hydrateFeeScheduleRow(
  row: typeof feeSchedules.$inferSelect,
): FeeScheduleRecord {
  const sourceType = (FEE_SCHEDULE_SOURCE_TYPES as readonly string[]).includes(
    row.sourceType,
  )
    ? (row.sourceType as FeeScheduleSourceType)
    : "manual";

  return {
    id: row.id,
    projectId: row.projectId,
    brandId: row.brandId ?? null,
    bankName: row.bankName,
    offerName: row.offerName,
    isMarketBenchmark: Boolean(row.isMarketBenchmark),
    syncKey: row.syncKey ?? null,
    effectiveDate: row.effectiveDate ?? null,
    sourceType,
    sourcePdfUrl: sanitizeHttpUrl(row.sourcePdfUrl),
    sourcePdfSha256: row.sourcePdfSha256 ?? null,
    humanLocked: Boolean(row.humanLocked),
    createdBy: row.createdBy === "agent" ? "agent" : "human",
    citations: hydrateStoredCitations(row.citationsJson),
    monthlySubscriptionEur: row.monthlySubscriptionEur ?? null,
    annualAccountFeeEur: row.annualAccountFeeEur ?? null,
    annualCardFeeEur: row.annualCardFeeEur ?? null,
    inactivityFeeMonthEur: row.inactivityFeeMonthEur ?? null,
    // Strictly preserve nullable boolean: true | false | null
    freeEurAtmUnlimited:
      row.freeEurAtmUnlimited === null || row.freeEurAtmUnlimited === undefined
        ? null
        : Boolean(row.freeEurAtmUnlimited),
    freeEurAtmCountMonth: row.freeEurAtmCountMonth ?? null,
    freeEurAtmAmountMonthEur: row.freeEurAtmAmountMonthEur ?? null,
    paidAtmFeeEur: row.paidAtmFeeEur ?? null,
    paidAtmFeePct: row.paidAtmFeePct ?? null,
    fxPaymentPct: row.fxPaymentPct ?? null,
    fxPaymentFixedEur: row.fxPaymentFixedEur ?? null,
    fxWithdrawalPct: row.fxWithdrawalPct ?? null,
    fxWithdrawalFixedEur: row.fxWithdrawalFixedEur ?? null,
    interventionCommissionEur: row.interventionCommissionEur ?? null,
    sepaRejectFeeEur: row.sepaRejectFeeEur ?? null,
    overdraftRateTaegPct: row.overdraftRateTaegPct ?? null,
    linkedOfferId: row.linkedOfferId ?? null,
    frontDoorHook: row.frontDoorHook,
    revenueLevers: normalizeRevenueLevers(
      readJsonb<unknown[]>(row.revenueLeversJson, []),
    ),
    monetizationNote: row.monetizationNote,
    revision: row.revision,
    createdAt: formatIso(row.createdAt),
    updatedAt: formatIso(row.updatedAt),
  };
}

function hydrateSnapshotRow(
  row: typeof feeScheduleSnapshots.$inferSelect,
): FeeScheduleSnapshotRecord {
  const sourceType = (FEE_SCHEDULE_SOURCE_TYPES as readonly string[]).includes(
    row.sourceType,
  )
    ? (row.sourceType as FeeScheduleSourceType)
    : "manual";
  const parsedFees = readJsonb<Partial<CcsfFeeFields>>(row.feesJson, {});
  return {
    id: row.id,
    seq: row.seq,
    feeScheduleId: row.feeScheduleId,
    projectId: row.projectId,
    brandId: row.brandId ?? null,
    capturedAt: formatIso(row.capturedAt),
    sourceType,
    sourcePdfSha256: row.sourcePdfSha256 ?? null,
    fees: extractCcsfFees(parsedFees),
  };
}

function hydrateWatchRow(
  row: typeof tarifPdfWatches.$inferSelect,
): TarifPdfWatchRecord {
  const status = (TARIF_PDF_WATCH_STATUSES as readonly string[]).includes(
    row.status,
  )
    ? (row.status as TarifPdfWatchStatus)
    : "active";
  return {
    id: row.id,
    projectId: row.projectId,
    brandId: row.brandId,
    label: row.label,
    pdfUrl: sanitizeHttpUrl(row.pdfUrl) || row.pdfUrl,
    etag: row.etag ?? null,
    lastModified: row.lastModified ?? null,
    lastSha256: row.lastSha256 ?? null,
    lastByteLength: row.lastByteLength ?? null,
    lastCheckedAt: formatNullableIso(row.lastCheckedAt),
    lastChangedAt: formatNullableIso(row.lastChangedAt),
    status,
    lastError: row.lastError ?? null,
    createdAt: formatIso(row.createdAt),
    updatedAt: formatIso(row.updatedAt),
  };
}

async function insertFeeScheduleSnapshotTx(
  tx: AppDbOrTx,
  params: {
    feeScheduleId: string;
    projectId: string;
    brandId: string | null;
    capturedAt: Date;
    sourceType: FeeScheduleSourceType;
    sourcePdfSha256: string | null;
    fees: CcsfFeeFields;
  },
): Promise<FeeScheduleSnapshotRecord> {
  const id = crypto.randomUUID();
  const [inserted] = await tx
    .insert(feeScheduleSnapshots)
    .values({
      id,
      feeScheduleId: params.feeScheduleId,
      projectId: params.projectId,
      brandId: params.brandId,
      capturedAt: params.capturedAt,
      sourceType: params.sourceType,
      sourcePdfSha256: params.sourcePdfSha256,
      feesJson: params.fees as unknown as Record<string, unknown>,
    })
    .returning();
  if (!inserted) {
    throw new Error("Failed to insert fee schedule snapshot.");
  }
  return hydrateSnapshotRow(inserted);
}

export function computeTarifsSnapshotFingerprint(
  schedules: FeeScheduleRecord[],
): string {
  const canonical = schedules
    .map((s) => ({
      id: s.id,
      revision: s.revision,
      updatedAt: s.updatedAt,
      humanLocked: s.humanLocked,
      offerName: s.offerName,
      fees: extractCcsfFees(s),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return crypto
    .createHash("sha256")
    .update(canonicalJsonStringify(canonical))
    .digest("hex")
    .slice(0, 24);
}

/* =========================================================================
 * Tarifs CRUD & Snapshots (Atomic FOR UPDATE + Revision Guard)
 * ========================================================================= */

export interface ListFeeSchedulesFilters {
  brandId?: string;
  includeBenchmarks?: boolean;
  onlyBenchmarks?: boolean;
}

export async function listProjectFeeSchedules(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  filters: ListFeeSchedulesFilters = {},
): Promise<FeeScheduleRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

  const conditions = [eq(feeSchedules.projectId, projectId)];
  if (filters.onlyBenchmarks) {
    conditions.push(eq(feeSchedules.isMarketBenchmark, true));
  } else if (filters.brandId) {
    const brand = await getScopedBrand(db, wsId, projectId, filters.brandId);
    if (!brand) {
      throw new TarifsValidationError(
        "CROSS_PROJECT_REF",
        "brandId does not belong to this project.",
        400,
        { brandId: filters.brandId },
      );
    }
    conditions.push(eq(feeSchedules.brandId, filters.brandId));
  } else if (filters.includeBenchmarks === false) {
    conditions.push(eq(feeSchedules.isMarketBenchmark, false));
  }

  const rows = await db
    .select()
    .from(feeSchedules)
    .where(and(...conditions))
    .orderBy(
      asc(feeSchedules.isMarketBenchmark),
      asc(feeSchedules.bankName),
      asc(feeSchedules.offerName),
    );

  return rows.map(hydrateFeeScheduleRow);
}

export async function getFeeSchedule(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  scheduleId: string,
): Promise<FeeScheduleRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

  const rows = await db
    .select()
    .from(feeSchedules)
    .where(
      and(
        eq(feeSchedules.id, scheduleId),
        eq(feeSchedules.projectId, projectId),
      ),
    )
    .limit(1);
  return rows[0] ? hydrateFeeScheduleRow(rows[0]) : null;
}

export async function createFeeSchedule(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  input: CreateFeeScheduleInput,
  options: TarifsWriteOptions = { actor: "human" },
): Promise<FeeScheduleRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const actor = options.actor;

  return db.transaction(async (tx) => {
    if (!(await getScopedProject(tx, wsId, projectId))) return null;

    const isMarketBenchmark =
      actor === "agent" ? false : Boolean(input.isMarketBenchmark);

    const brandId: string | null =
      input.brandId !== undefined && input.brandId !== null
        ? String(input.brandId).trim() || null
        : null;

    if (brandId) {
      const brand = input.expectedSnapshotFingerprint
        ? await lockScopedBrandForUpdate(tx, wsId, projectId, brandId)
        : await getScopedBrand(tx, wsId, projectId, brandId);
      if (!brand) {
        throw new TarifsValidationError(
          "CROSS_PROJECT_REF",
          "brandId does not belong to this project.",
          400,
          { brandId },
        );
      }
      if (input.expectedSnapshotFingerprint) {
        const brandRows = await tx
          .select()
          .from(feeSchedules)
          .where(
            and(
              eq(feeSchedules.projectId, projectId),
              eq(feeSchedules.brandId, brandId),
            ),
          )
          .orderBy(
            asc(feeSchedules.isMarketBenchmark),
            asc(feeSchedules.bankName),
            asc(feeSchedules.offerName),
          );
        const currentFp = computeTarifsSnapshotFingerprint(
          brandRows.map(hydrateFeeScheduleRow),
        );
        if (input.expectedSnapshotFingerprint.trim() !== currentFp) {
          throw new TarifsValidationError(
            "STALE_DRAFT",
            "Tarif draft rejected: brand fee schedules have changed since expectedSnapshotFingerprint was read. Re-fetch context and retry.",
            409,
            {
              expectedFingerprint: currentFp,
              receivedFingerprint: input.expectedSnapshotFingerprint,
            },
          );
        }
      }
    } else if (!isMarketBenchmark) {
      throw new TarifsValidationError(
        "INVALID_INPUT",
        "brandId is required unless isMarketBenchmark is true.",
        400,
      );
    }

    const bankName = String(input.bankName || "")
      .trim()
      .slice(0, 140);
    const offerName = String(input.offerName || "")
      .trim()
      .slice(0, 160);
    if (!bankName || !offerName) {
      throw new TarifsValidationError(
        "INVALID_INPUT",
        "Both bankName and offerName are required.",
        400,
      );
    }

    const linkedOfferId = await assertScopedLinkedOffer(
      tx,
      projectId,
      brandId,
      input.linkedOfferId,
    );

    const sourceType =
      actor === "agent"
        ? "agent_mcp"
        : actor === "sync"
          ? "datagouv_csv"
          : assertSourceType(input.sourceType, "manual");

    const citations = normalizeCitationsInput(input.citations, {
      required: actor === "agent",
    });
    const sourcePdfUrl = normalizeOptionalHttpUrl(
      input.sourcePdfUrl,
      "sourcePdfUrl",
    );
    const sourcePdfSha256 = normalizeOptionalSha256(input.sourcePdfSha256);
    const effectiveDate = normalizeOptionalDate(input.effectiveDate);
    const fees = normalizeCcsfFeesInput(input);
    const revenueLevers = normalizeRevenueLevers(input.revenueLevers);
    const frontDoorHook = String(input.frontDoorHook || "")
      .trim()
      .slice(0, 300);
    const monetizationNote = String(input.monetizationNote || "")
      .trim()
      .slice(0, 2000);
    const humanLocked = actor === "human" ? Boolean(input.humanLocked) : false;
    const createdBy = actor === "agent" ? "agent" : "human";
    const syncKey =
      input.syncKey !== undefined && input.syncKey !== null
        ? String(input.syncKey).trim() || null
        : null;

    const now = new Date();
    const id = crypto.randomUUID();

    const [inserted] = await tx
      .insert(feeSchedules)
      .values({
        id,
        projectId,
        brandId,
        bankName,
        offerName,
        isMarketBenchmark,
        syncKey,
        effectiveDate,
        sourceType,
        sourcePdfUrl,
        sourcePdfSha256,
        humanLocked,
        createdBy,
        citationsJson: citations,
        ...fees,
        linkedOfferId,
        frontDoorHook,
        revenueLeversJson: revenueLevers,
        monetizationNote,
        revision: 0,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!inserted) return null;

    await insertFeeScheduleSnapshotTx(tx, {
      feeScheduleId: id,
      projectId,
      brandId,
      capturedAt: now,
      sourceType,
      sourcePdfSha256,
      fees,
    });

    return hydrateFeeScheduleRow(inserted);
  });
}

/**
 * Atomic fee schedule update (Rev 2.1 §5.4 TOCTOU #4 fix: `tarifs-service.ts:783`):
 * Locks target `fee_schedules` row `FOR UPDATE`, verifies `human_locked = false`
 * (for agent/sync actors) AND `expectedRevision` / `expectedUpdatedAt` inside
 * one short Postgres transaction, performs guarded `UPDATE ... RETURNING *`
 * incrementing `revision`, and inserts the snapshot in the SAME transaction.
 */
export async function updateFeeSchedule(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  scheduleId: string,
  patch: UpdateFeeScheduleInput,
  options: TarifsWriteOptions = { actor: "human" },
): Promise<FeeScheduleRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const actor = options.actor;

  return db.transaction(async (tx) => {
    if (!(await getScopedProject(tx, wsId, projectId))) return null;

    const existingRows = await tx
      .select()
      .from(feeSchedules)
      .where(
        and(
          eq(feeSchedules.id, scheduleId),
          eq(feeSchedules.projectId, projectId),
        ),
      )
      .for("update")
      .limit(1);
    const existingRow = existingRows[0];
    if (!existingRow) return null;

    const existing = hydrateFeeScheduleRow(existingRow);

    // P0.2: Enforce brand ownership & non-benchmark requirement UNDER the FOR UPDATE lock
    if (
      options.expectedBrandId !== undefined &&
      existingRow.brandId !== options.expectedBrandId
    ) {
      return null;
    }
    if (options.requireNonBenchmark && existingRow.isMarketBenchmark) {
      return null;
    }

    if (actor !== "human" && existing.humanLocked) {
      throw new TarifsValidationError(
        "HUMAN_LOCKED",
        `Fee schedule "${existing.bankName} — ${existing.offerName}" is human-locked and cannot be overwritten by ${actor} updates.`,
        409,
        {
          scheduleId,
          bankName: existing.bankName,
          offerName: existing.offerName,
        },
      );
    }

    if (actor === "agent") {
      if (patch.humanLocked !== undefined) {
        throw new TarifsValidationError(
          "INVALID_INPUT",
          "Agent writes cannot modify humanLocked.",
          400,
        );
      }
      if (
        patch.brandId !== undefined ||
        patch.isMarketBenchmark !== undefined
      ) {
        throw new TarifsValidationError(
          "INVALID_INPUT",
          "Agent writes cannot modify brandId or isMarketBenchmark.",
          400,
        );
      }
      // P0.1: Require at least one freshness precondition on existing schedule updates
      const hasFreshnessGuard =
        patch.expectedRevision !== undefined ||
        Boolean(patch.expectedUpdatedAt?.trim()) ||
        Boolean(patch.expectedSnapshotFingerprint?.trim());
      if (!hasFreshnessGuard) {
        throw new TarifsValidationError(
          "INVALID_INPUT",
          "Agent updates to an existing fee schedule require at least one freshness precondition (expectedRevision, expectedUpdatedAt, or expectedSnapshotFingerprint).",
          400,
          { scheduleId },
        );
      }
    }

    if (
      patch.expectedRevision !== undefined &&
      existing.revision !== patch.expectedRevision
    ) {
      throw new RevisionConflictError(
        `Fee schedule revision conflict: expected ${patch.expectedRevision}, actual ${existing.revision}.`,
        {
          scheduleId,
          expectedRevision: patch.expectedRevision,
          actualRevision: existing.revision,
        },
      );
    }

    if (
      patch.expectedUpdatedAt !== undefined &&
      patch.expectedUpdatedAt.trim() !== existing.updatedAt
    ) {
      throw new TarifsValidationError(
        "STALE_DRAFT",
        `Fee schedule "${existing.offerName}" was updated since expectedUpdatedAt.`,
        409,
        {
          scheduleId,
          expectedUpdatedAt: existing.updatedAt,
          receivedUpdatedAt: patch.expectedUpdatedAt,
        },
      );
    }

    if (patch.expectedSnapshotFingerprint !== undefined && existing.brandId) {
      const brandRows = await tx
        .select()
        .from(feeSchedules)
        .where(
          and(
            eq(feeSchedules.projectId, projectId),
            eq(feeSchedules.brandId, existing.brandId),
          ),
        )
        .orderBy(
          asc(feeSchedules.isMarketBenchmark),
          asc(feeSchedules.bankName),
          asc(feeSchedules.offerName),
        );
      const currentFp = computeTarifsSnapshotFingerprint(
        brandRows.map(hydrateFeeScheduleRow),
      );
      if (patch.expectedSnapshotFingerprint.trim() !== currentFp) {
        throw new TarifsValidationError(
          "STALE_DRAFT",
          "Tarif draft rejected: brand fee schedules have changed since expectedSnapshotFingerprint was read. Re-fetch context and retry.",
          409,
          {
            scheduleId,
            expectedFingerprint: currentFp,
            receivedFingerprint: patch.expectedSnapshotFingerprint,
          },
        );
      }
    }

    const nextIsBenchmark =
      actor === "human" && patch.isMarketBenchmark !== undefined
        ? Boolean(patch.isMarketBenchmark)
        : existing.isMarketBenchmark;

    let nextBrandId = existing.brandId;
    if (patch.brandId !== undefined) {
      const trimmed =
        patch.brandId === null ? null : String(patch.brandId).trim() || null;
      if (trimmed) {
        const brand = await getScopedBrand(tx, wsId, projectId, trimmed);
        if (!brand) {
          throw new TarifsValidationError(
            "CROSS_PROJECT_REF",
            "brandId does not belong to this project.",
            400,
            { brandId: trimmed },
          );
        }
      } else if (!nextIsBenchmark) {
        throw new TarifsValidationError(
          "INVALID_INPUT",
          "brandId cannot be cleared on a non-benchmark fee schedule.",
          400,
        );
      }
      nextBrandId = trimmed;
    }

    const nextBankName =
      patch.bankName !== undefined
        ? String(patch.bankName).trim().slice(0, 140)
        : existing.bankName;
    const nextOfferName =
      patch.offerName !== undefined
        ? String(patch.offerName).trim().slice(0, 160)
        : existing.offerName;
    if (!nextBankName || !nextOfferName) {
      throw new TarifsValidationError(
        "INVALID_INPUT",
        "bankName and offerName cannot be empty.",
        400,
      );
    }

    const nextLinkedOfferId =
      patch.linkedOfferId !== undefined
        ? await assertScopedLinkedOffer(
            tx,
            projectId,
            nextBrandId,
            patch.linkedOfferId,
          )
        : existing.linkedOfferId;

    if (patch.brandId !== undefined && nextLinkedOfferId) {
      await assertScopedLinkedOffer(
        tx,
        projectId,
        nextBrandId,
        nextLinkedOfferId,
      );
    }

    const nextSourceType =
      actor === "agent"
        ? "agent_mcp"
        : actor === "sync"
          ? "datagouv_csv"
          : patch.sourceType !== undefined
            ? assertSourceType(patch.sourceType, existing.sourceType)
            : existing.sourceType;

    const nextSourcePdfUrl =
      patch.sourcePdfUrl !== undefined
        ? normalizeOptionalHttpUrl(patch.sourcePdfUrl, "sourcePdfUrl")
        : existing.sourcePdfUrl;
    const nextSourcePdfSha256 =
      patch.sourcePdfSha256 !== undefined
        ? normalizeOptionalSha256(patch.sourcePdfSha256)
        : existing.sourcePdfSha256;
    const nextEffectiveDate =
      patch.effectiveDate !== undefined
        ? normalizeOptionalDate(patch.effectiveDate)
        : existing.effectiveDate;

    const nextCitations =
      patch.citations !== undefined
        ? normalizeCitationsInput(patch.citations, {
            required: actor === "agent",
          })
        : existing.citations;
    if (actor === "agent" && nextCitations.length === 0) {
      throw new TarifsValidationError(
        "MISSING_CITATION",
        "Agent updates to fee schedules require at least one valid citation.",
        400,
      );
    }

    const prevFees = extractCcsfFees(existing);
    const nextFees = normalizeCcsfFeesInput(patch, prevFees);
    const nextRevenueLevers =
      patch.revenueLevers !== undefined
        ? normalizeRevenueLevers(patch.revenueLevers)
        : existing.revenueLevers;
    const nextFrontDoorHook =
      patch.frontDoorHook !== undefined
        ? String(patch.frontDoorHook).trim().slice(0, 300)
        : existing.frontDoorHook;
    const nextMonetizationNote =
      patch.monetizationNote !== undefined
        ? String(patch.monetizationNote).trim().slice(0, 2000)
        : existing.monetizationNote;
    const nextHumanLocked =
      actor === "human" && patch.humanLocked !== undefined
        ? Boolean(patch.humanLocked)
        : existing.humanLocked;

    const now = new Date();
    const feesChanged = haveFeesChanged(prevFees, nextFees);

    // P1.5: Reconcile `sync_key` when identity fields change on a synced schedule
    let nextSyncKey = existingRow.syncKey;
    const identityChanged =
      nextIsBenchmark !== existing.isMarketBenchmark ||
      nextBrandId !== existing.brandId ||
      normalizeMatchText(nextBankName) !==
        normalizeMatchText(existing.bankName) ||
      normalizeMatchText(nextOfferName) !==
        normalizeMatchText(existing.offerName);
    if (existingRow.syncKey !== null && identityChanged) {
      const candidateSyncKey = buildDatagouvSyncKey({
        isMarketBenchmark: nextIsBenchmark,
        brandId: nextBrandId,
        bankName: nextBankName,
        offerName: nextOfferName,
      });
      const conflict = await tx
        .select({ id: feeSchedules.id })
        .from(feeSchedules)
        .where(
          and(
            eq(feeSchedules.projectId, projectId),
            eq(feeSchedules.syncKey, candidateSyncKey),
            ne(feeSchedules.id, scheduleId),
          ),
        )
        .limit(1);
      nextSyncKey = conflict.length === 0 ? candidateSyncKey : null;
    }

    const [updated] = await tx
      .update(feeSchedules)
      .set({
        brandId: nextBrandId,
        bankName: nextBankName,
        offerName: nextOfferName,
        isMarketBenchmark: nextIsBenchmark,
        syncKey: nextSyncKey,
        effectiveDate: nextEffectiveDate,
        sourceType: nextSourceType,
        sourcePdfUrl: nextSourcePdfUrl,
        sourcePdfSha256: nextSourcePdfSha256,
        ...(actor === "human" ? { humanLocked: nextHumanLocked } : {}),
        citationsJson: nextCitations,
        ...nextFees,
        linkedOfferId: nextLinkedOfferId,
        frontDoorHook: nextFrontDoorHook,
        revenueLeversJson: nextRevenueLevers,
        monetizationNote: nextMonetizationNote,
        revision: sql`${feeSchedules.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(feeSchedules.id, scheduleId),
          eq(feeSchedules.projectId, projectId),
          eq(feeSchedules.revision, existingRow.revision),
          ...(actor !== "human" ? [eq(feeSchedules.humanLocked, false)] : []),
        ),
      )
      .returning();

    if (!updated) {
      throw new RevisionConflictError(
        "Fee schedule changed concurrently before update completed.",
        { scheduleId, expectedRevision: existingRow.revision },
      );
    }

    if (feesChanged) {
      await insertFeeScheduleSnapshotTx(tx, {
        feeScheduleId: scheduleId,
        projectId,
        brandId: nextBrandId,
        capturedAt: now,
        sourceType: nextSourceType,
        sourcePdfSha256: nextSourcePdfSha256,
        fees: nextFees,
      });
    }

    return hydrateFeeScheduleRow(updated);
  });
}

export async function deleteFeeSchedule(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  scheduleId: string,
  options: TarifsWriteOptions = { actor: "human" },
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  const actor = options.actor;

  return db.transaction(async (tx) => {
    if (!(await getScopedProject(tx, wsId, projectId))) return false;

    const existingRows = await tx
      .select({
        id: feeSchedules.id,
        bankName: feeSchedules.bankName,
        offerName: feeSchedules.offerName,
        humanLocked: feeSchedules.humanLocked,
      })
      .from(feeSchedules)
      .where(
        and(
          eq(feeSchedules.id, scheduleId),
          eq(feeSchedules.projectId, projectId),
        ),
      )
      .for("update")
      .limit(1);
    const existing = existingRows[0];
    if (!existing) return false;

    if (actor !== "human" && existing.humanLocked) {
      throw new TarifsValidationError(
        "HUMAN_LOCKED",
        `Agent delete rejected: fee schedule "${existing.bankName} — ${existing.offerName}" is human-locked.`,
        409,
        { scheduleId },
      );
    }

    const deleted = await tx
      .delete(feeSchedules)
      .where(
        and(
          eq(feeSchedules.id, scheduleId),
          eq(feeSchedules.projectId, projectId),
          ...(actor !== "human" ? [eq(feeSchedules.humanLocked, false)] : []),
        ),
      )
      .returning({ id: feeSchedules.id });
    return deleted.length > 0;
  });
}

/**
 * Lists snapshots ordered deterministically by `(captured_at ASC, seq ASC)`
 * replacing SQLite `rowid ASC` (Rev 2.1 §4.2).
 */
export async function listFeeScheduleSnapshots(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  feeScheduleId?: string,
): Promise<FeeScheduleSnapshotRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

  const conditions = [eq(feeScheduleSnapshots.projectId, projectId)];
  if (feeScheduleId) {
    conditions.push(eq(feeScheduleSnapshots.feeScheduleId, feeScheduleId));
  }
  const rows = await db
    .select()
    .from(feeScheduleSnapshots)
    .where(and(...conditions))
    .orderBy(
      asc(feeScheduleSnapshots.capturedAt),
      asc(feeScheduleSnapshots.seq),
    );
  return rows.map(hydrateSnapshotRow);
}

function formatFeeValueForDiff(
  field: CcsfFeeFieldKey,
  val: number | boolean | null,
): string {
  if (val === null || val === undefined) return "unspecified";
  const meta = CCSF_FEE_FIELD_META[field];
  if (meta.unit === "bool") return val ? "unlimited" : "limited";
  if (typeof val !== "number") return String(val);
  if (meta.unit === "eur_mo") return `€${val.toFixed(2)}/mo`;
  if (meta.unit === "eur_yr") return `€${val.toFixed(2)}/yr`;
  if (meta.unit === "eur") return `€${val.toFixed(2)}`;
  if (meta.unit === "pct") return `${val.toFixed(2)}%`;
  return `${Math.round(val)}/mo`;
}

function formatFeeDeltaForDiff(field: CcsfFeeFieldKey, delta: number): string {
  const sign = delta >= 0 ? "+" : "-";
  const abs = Math.abs(delta);
  const meta = CCSF_FEE_FIELD_META[field];
  if (meta.unit === "eur_mo") return `${sign}€${abs.toFixed(2)}/mo`;
  if (meta.unit === "eur_yr") return `${sign}€${abs.toFixed(2)}/yr`;
  if (meta.unit === "eur") return `${sign}€${abs.toFixed(2)}`;
  if (meta.unit === "pct") return `${sign}${abs.toFixed(2)} pp`;
  return `${sign}${Math.round(abs)}/mo`;
}

export async function computePlainEnglishFeeDiffs(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
): Promise<FeeSchedulePlainDiff[]> {
  const [schedules, snapshots] = await Promise.all([
    listProjectFeeSchedules(db, workspaceId, projectId),
    listFeeScheduleSnapshots(db, workspaceId, projectId),
  ]);
  if (!schedules || schedules.length === 0 || !snapshots) return [];

  const scheduleMap = new Map(schedules.map((s) => [s.id, s]));
  const bySchedule = new Map<string, FeeScheduleSnapshotRecord[]>();
  for (const snap of snapshots) {
    const arr = bySchedule.get(snap.feeScheduleId) || [];
    arr.push(snap);
    bySchedule.set(snap.feeScheduleId, arr);
  }

  const diffs: FeeSchedulePlainDiff[] = [];

  for (const [scheduleId, snaps] of bySchedule.entries()) {
    const schedule = scheduleMap.get(scheduleId);
    if (!schedule || snaps.length < 2) continue;

    for (let i = 1; i < snaps.length; i++) {
      const prev = snaps[i - 1];
      const curr = snaps[i];
      if (!prev || !curr) continue;
      const changes: FeeDiffFieldChange[] = [];

      for (const key of CCSF_FEE_KEYS) {
        const before = prev.fees[key];
        const after = curr.fees[key];
        if (before === after) continue;
        if (
          typeof before === "number" &&
          typeof after === "number" &&
          Math.abs(before - after) < 1e-6
        ) {
          continue;
        }

        const meta = CCSF_FEE_FIELD_META[key];
        const delta =
          typeof before === "number" && typeof after === "number"
            ? roundTo(after - before, 4)
            : null;
        const beforeText = formatFeeValueForDiff(key, before);
        const afterText = formatFeeValueForDiff(key, after);

        let summary: string;
        if (delta !== null) {
          const verb = delta > 0 ? "increased" : "decreased";
          summary = `${meta.label} ${verb} from ${beforeText} to ${afterText} (${formatFeeDeltaForDiff(key, delta)})`;
        } else {
          summary = `${meta.label} changed from ${beforeText} to ${afterText}`;
        }

        changes.push({
          field: key,
          label: meta.label,
          before,
          after,
          delta,
          summary,
        });
      }

      if (changes.length === 0) continue;

      const header = `${schedule.bankName} — ${schedule.offerName}`;
      const plainEnglishSummary = `${header}: ${changes.map((c) => c.summary).join("; ")}.`;

      diffs.push({
        feeScheduleId: scheduleId,
        brandId: schedule.brandId,
        bankName: schedule.bankName,
        offerName: schedule.offerName,
        isMarketBenchmark: schedule.isMarketBenchmark,
        previousSnapshotId: prev.id,
        currentSnapshotId: curr.id,
        previousCapturedAt: prev.capturedAt,
        currentCapturedAt: curr.capturedAt,
        previousSourceType: prev.sourceType,
        currentSourceType: curr.sourceType,
        changes,
        plainEnglishSummary,
      });
    }
  }

  return diffs.sort((a, b) =>
    b.currentCapturedAt.localeCompare(a.currentCapturedAt),
  );
}

/* =========================================================================
 * Open-Data CSV Parsing & Atomic `sync_key` Upsert (Data.gouv / SavoirPlacer)
 * ========================================================================= */

export function parseCsvRecords(rawCsv: string): Array<Record<string, string>> {
  const cleaned = rawCsv.replace(/^\uFEFF/, "");
  if (!cleaned.trim()) return [];

  const firstNewline = cleaned.search(/\r?\n/);
  const headerLine =
    firstNewline === -1 ? cleaned : cleaned.slice(0, firstNewline);
  const semicolonCount = (headerLine.match(/;/g) || []).length;
  const commaCount = (headerLine.match(/,/g) || []).length;
  const delimiter = semicolonCount > commaCount ? ";" : ",";

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r") {
      if (cleaned[i + 1] === "\n") i++;
      row.push(field.trim());
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field.trim());
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  if (field !== "" || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell !== "")) rows.push(row);
  }

  if (rows.length < 2) return [];

  const headers = (rows[0] ?? []).map((h) =>
    normalizeMatchText(h).replace(/\s+/g, "_"),
  );
  const records: Array<Record<string, string>> = [];

  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r] ?? [];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const key = headers[c];
      if (!key) continue;
      obj[key] = (cells[c] ?? "").trim();
    }
    records.push(obj);
  }

  return records;
}

function parseFrenchNumericCell(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = normalizeMatchText(trimmed);
  if (
    lower === "n a" ||
    lower === "na" ||
    lower === "nc" ||
    lower === "non communique" ||
    lower === "non propose" ||
    lower === "indisponible" ||
    lower === "-"
  ) {
    return null;
  }
  if (
    lower === "gratuit" ||
    lower === "gratuite" ||
    lower === "neant" ||
    lower === "inclus" ||
    lower === "incluse" ||
    lower === "offert" ||
    lower === "aucun"
  ) {
    return 0;
  }
  const match = trimmed.replace(/\s+/g, "").match(/(-?\d+(?:[.,]\d+)?)/);
  if (!match?.[1]) return null;
  const num = Number.parseFloat(match[1].replace(",", "."));
  if (!Number.isFinite(num) || num < 0) return null;
  return roundTo(num, 4);
}

function parseFrenchUnlimitedCell(raw: string | undefined): boolean | null {
  if (!raw) return null;
  const norm = normalizeMatchText(raw);
  if (!norm) return null;
  if (
    norm.includes("illimit") ||
    norm === "oui" ||
    norm === "true" ||
    norm === "1" ||
    norm === "gratuit"
  ) {
    return true;
  }
  if (
    norm === "non" ||
    norm === "false" ||
    norm === "0" ||
    norm.includes("limite")
  ) {
    return false;
  }
  return null;
}

function pickCell(
  row: Record<string, string>,
  exactKeys: string[],
  includesPatterns: string[] = [],
): string | undefined {
  for (const k of exactKeys) {
    if (row[k] !== undefined && row[k] !== "") return row[k];
  }
  for (const pattern of includesPatterns) {
    const foundKey = Object.keys(row).find(
      (col) => col.includes(pattern) && row[col] !== "",
    );
    if (foundKey) return row[foundKey];
  }
  return undefined;
}

export interface ParsedDatagouvTarifRow {
  bankName: string;
  offerName: string;
  effectiveDate: string | null;
  sourcePdfUrl: string | null;
  fees: CcsfFeeFields;
}

export function parseDatagouvTarifRows(
  rawCsv: string,
): ParsedDatagouvTarifRow[] {
  const records = parseCsvRecords(rawCsv);
  const out: ParsedDatagouvTarifRow[] = [];

  for (const row of records) {
    const bankName =
      pickCell(
        row,
        [
          "bank_name",
          "nom_etablissement",
          "etablissement",
          "banque",
          "nom_banque",
          "enseigne",
          "nom_commercial",
        ],
        ["etablissement", "banque", "enseigne"],
      )?.trim() || "";
    if (!bankName) continue;

    const offerName =
      pickCell(
        row,
        [
          "offer_name",
          "nom_offre",
          "offre",
          "formule",
          "carte",
          "nom_carte",
          "package",
        ],
        ["offre", "formule"],
      )?.trim() || "Standard (CCSF)";

    const effectiveDate = normalizeOptionalDate(
      pickCell(
        row,
        ["effective_date", "date_effet", "date_maj", "date_tarif", "date"],
        ["date_effet", "date_maj"],
      ),
    );
    const sourcePdfUrl = sanitizeHttpUrl(
      pickCell(
        row,
        [
          "source_pdf_url",
          "url_brochure",
          "url_tarifs",
          "lien_tarifs",
          "pdf_url",
          "url",
        ],
        ["brochure", "pdf"],
      ),
    );

    const monthlySubscriptionEur = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "monthly_subscription_eur",
          "abonnement_mensuel",
          "cotisation_mensuelle",
          "prix_mensuel",
          "offre_groupee_mensuelle",
        ],
        ["abonnement_mensuel", "cotisation_mensuelle"],
      ),
    );
    const annualAccountFeeEur = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "annual_account_fee_eur",
          "tenue_de_compte",
          "frais_tenue_compte",
          "frais_de_tenue_de_compte",
          "tenue_compte_annuelle",
          "tenue_compte",
        ],
        ["tenue_de_compte", "tenue_compte"],
      ),
    );
    const annualCardFeeEur = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "annual_card_fee_eur",
          "cotisation_carte",
          "carte_debit_immediat",
          "carte_bancaire_annuelle",
          "frais_carte_annuel",
          "carte_visa_classic",
          "carte_debit_differe",
        ],
        ["cotisation_carte", "carte_debit"],
      ),
    );
    const inactivityFeeMonthEur = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "inactivity_fee_month_eur",
          "frais_inactivite",
          "frais_inactivite_mensuel",
          "frais_non_utilisation_carte",
        ],
        ["inactivite", "non_utilisation"],
      ),
    );

    const rawAtmUnlimited = pickCell(
      row,
      [
        "free_eur_atm_unlimited",
        "retraits_euro_illimites",
        "retrait_dab_illimite",
      ],
      ["retrait_illimite", "retraits_illimites"],
    );
    const rawAtmCount = pickCell(
      row,
      [
        "free_eur_atm_count_month",
        "nb_retraits_gratuits_mois",
        "retraits_gratuits_mois",
        "retraits_deplaces_gratuits",
      ],
      ["retraits_gratuits"],
    );

    let freeEurAtmUnlimited = parseFrenchUnlimitedCell(rawAtmUnlimited);
    if (freeEurAtmUnlimited === null && rawAtmCount) {
      const maybeUnl = parseFrenchUnlimitedCell(rawAtmCount);
      if (maybeUnl === true) freeEurAtmUnlimited = true;
    }
    const freeEurAtmCountMonthRaw = parseFrenchNumericCell(rawAtmCount);
    const freeEurAtmCountMonth =
      freeEurAtmCountMonthRaw !== null
        ? Math.round(freeEurAtmCountMonthRaw)
        : null;
    const freeEurAtmAmountMonthEur = parseFrenchNumericCell(
      pickCell(row, [
        "free_eur_atm_amount_month_eur",
        "plafond_retrait_gratuit_mois",
      ]),
    );
    const paidAtmFeeEur = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "paid_atm_fee_eur",
          "retrait_deplace",
          "retrait_dab_deplace",
          "retrait_dab_euro",
          "frais_retrait_dab",
        ],
        ["retrait_deplace", "retrait_dab"],
      ),
    );
    const paidAtmFeePct = parseFrenchNumericCell(
      pickCell(row, ["paid_atm_fee_pct", "retrait_dab_pct"]),
    );
    const fxPaymentPct = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "fx_payment_pct",
          "paiement_hors_zone_euro_pct",
          "paiement_devise_pct",
          "paiement_etranger_pct",
          "paiement_hors_sepa_pct",
        ],
        ["paiement_hors_zone_euro", "paiement_devise"],
      ),
    );
    const fxPaymentFixedEur = parseFrenchNumericCell(
      pickCell(row, [
        "fx_payment_fixed_eur",
        "paiement_hors_zone_euro_fixe",
        "paiement_devise_fixe",
        "paiement_etranger_fixe",
      ]),
    );
    const fxWithdrawalPct = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "fx_withdrawal_pct",
          "retrait_hors_zone_euro_pct",
          "retrait_devise_pct",
          "retrait_etranger_pct",
        ],
        ["retrait_hors_zone_euro", "retrait_devise"],
      ),
    );
    const fxWithdrawalFixedEur = parseFrenchNumericCell(
      pickCell(row, [
        "fx_withdrawal_fixed_eur",
        "retrait_hors_zone_euro_fixe",
        "retrait_devise_fixe",
        "retrait_etranger_fixe",
      ]),
    );
    const interventionCommissionEur = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "intervention_commission_eur",
          "commission_intervention",
          "commission_d_intervention",
          "commissions_intervention",
        ],
        ["commission_intervention", "intervention"],
      ),
    );
    const sepaRejectFeeEur = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "sepa_reject_fee_eur",
          "rejet_prelevement",
          "rejet_prelevement_sepa",
          "frais_rejet_prelevement",
        ],
        ["rejet_prelevement"],
      ),
    );
    const overdraftRateTaegPct = parseFrenchNumericCell(
      pickCell(
        row,
        [
          "overdraft_rate_taeg_pct",
          "taeg_decouvert",
          "taux_decouvert",
          "taux_debiteur_taeg",
        ],
        ["decouvert", "taeg"],
      ),
    );

    out.push({
      bankName,
      offerName,
      effectiveDate,
      sourcePdfUrl,
      fees: {
        monthlySubscriptionEur,
        annualAccountFeeEur,
        annualCardFeeEur,
        inactivityFeeMonthEur,
        freeEurAtmUnlimited,
        freeEurAtmCountMonth,
        freeEurAtmAmountMonthEur,
        paidAtmFeeEur,
        paidAtmFeePct,
        fxPaymentPct,
        fxPaymentFixedEur,
        fxWithdrawalPct,
        fxWithdrawalFixedEur,
        interventionCommissionEur,
        sepaRejectFeeEur,
        overdraftRateTaegPct,
      },
    });
  }

  return out;
}

const KNOWN_FR_BANK_SYNONYMS: Record<string, string[]> = {
  boursobank: ["boursobank", "boursorama", "boursorama banque"],
  fortuneo: ["fortuneo", "fortuneo banque"],
  "hello bank": ["hello bank", "hellobank", "hello bank!"],
  revolut: ["revolut", "revolut bank"],
  "axa banque": ["axa banque", "axa"],
  n26: ["n26", "n26 bank"],
  bforbank: ["bforbank"],
  monabanq: ["monabanq"],
  nickel: ["nickel", "compte nickel"],
};

const TRADITIONAL_BASELINE_MATCHERS: Array<{
  canonicalName: TraditionalFrBenchmarkBank;
  patterns: string[];
}> = [
  { canonicalName: "BNP Paribas", patterns: ["bnp paribas", "bnp"] },
  {
    canonicalName: "Société Générale",
    patterns: ["societe generale", "sg societe generale", "sg"],
  },
  {
    canonicalName: "Crédit Agricole",
    patterns: ["credit agricole", "caisse regionale de credit agricole"],
  },
  {
    canonicalName: "LCL",
    patterns: ["lcl", "credit lyonnais", "le credit lyonnais"],
  },
];

function matchTraditionalBaseline(
  csvBankName: string,
): TraditionalFrBenchmarkBank | null {
  const norm = normalizeMatchText(csvBankName);
  if (!norm) return null;
  for (const matcher of TRADITIONAL_BASELINE_MATCHERS) {
    for (const pat of matcher.patterns) {
      if (pat.length <= 3) {
        if (
          norm === pat ||
          norm.startsWith(`${pat} `) ||
          norm.endsWith(` ${pat}`)
        ) {
          return matcher.canonicalName;
        }
      } else if (norm === pat || norm.includes(pat)) {
        return matcher.canonicalName;
      }
    }
  }
  return null;
}

function matchProjectBrand(
  csvBankName: string,
  brands: Array<{
    id: string;
    name: string;
    domain: string;
    aliases: string[];
  }>,
): { id: string; name: string } | null {
  const normCsv = normalizeMatchText(csvBankName);
  if (!normCsv) return null;

  for (const b of brands) {
    const stem = normalizeMatchText(b.domain.split(".")[0]);
    const brandNorm = normalizeMatchText(b.name);
    const candidateTerms = new Set<string>([brandNorm]);
    if (stem.length >= 3) candidateTerms.add(stem);
    for (const a of b.aliases) {
      const na = normalizeMatchText(a);
      if (na) candidateTerms.add(na);
    }
    for (const [synKey, syns] of Object.entries(KNOWN_FR_BANK_SYNONYMS)) {
      if (
        brandNorm.includes(synKey) ||
        (stem && synKey.includes(stem)) ||
        syns.some((s) => brandNorm === s)
      ) {
        for (const s of syns) candidateTerms.add(s);
      }
    }

    for (const term of candidateTerms) {
      if (!term || term.length < 3) continue;
      if (
        normCsv === term ||
        normCsv.includes(term) ||
        term.includes(normCsv)
      ) {
        return { id: b.id, name: b.name };
      }
    }
  }
  return null;
}

function averageCcsfFees(list: CcsfFeeFields[]): CcsfFeeFields {
  const avgNum = (key: CcsfFeeFieldKey): number | null => {
    const vals = list
      .map((f) => f[key])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (vals.length === 0) return null;
    return roundTo(vals.reduce((s, v) => s + v, 0) / vals.length, 4);
  };

  const boolVals = list
    .map((f) => f.freeEurAtmUnlimited)
    .filter((v): v is boolean => typeof v === "boolean");
  const freeEurAtmUnlimited =
    boolVals.length === 0
      ? null
      : boolVals.filter(Boolean).length >= boolVals.length / 2;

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

function makeDatagouvCacheKey(sourceUrl: string): string {
  return crypto
    .createHash("sha256")
    .update(`tarifs:datagouv:v1:${sourceUrl}`)
    .digest("hex");
}

/**
 * Syncs open banking tarifs CSV using injected `SafeFetchPort` (external I/O
 * strictly OUTSIDE DB transactions) and atomic `(project_id, sync_key)` upsert
 * + `FOR UPDATE` locking respecting `human_locked = false`.
 */
export async function syncDatagouvTarifs(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  options: {
    force?: boolean;
    sourceUrl?: string;
    safeFetch: SafeFetchPort;
    fetchOptions?: SafeFetchRequestOptions;
  },
): Promise<DatagouvSyncResult | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

  const sourceUrl =
    normalizeOptionalHttpUrl(
      options.sourceUrl || DATAGOUV_TARIFS_CSV_URL,
      "sourceUrl",
    ) || DATAGOUV_TARIFS_CSV_URL;

  const cacheKey = makeDatagouvCacheKey(sourceUrl);
  const cacheCheckNow = new Date();
  let csvText: string | null = null;
  let cached = false;

  if (!options.force) {
    const cachedRows = await db
      .select()
      .from(collectorCache)
      .where(
        and(
          eq(collectorCache.workspaceId, wsId),
          eq(collectorCache.cacheKey, cacheKey),
          gt(collectorCache.expiresAt, cacheCheckNow),
        ),
      )
      .limit(1);
    if (cachedRows[0]) {
      const parsedPayload = readJsonb<{ csvText?: string }>(
        cachedRows[0].payloadJson,
        {},
      );
      if (typeof parsedPayload.csvText === "string") {
        csvText = parsedPayload.csvText;
        cached = true;
      }
    }
  }

  if (csvText === null) {
    const res = await options.safeFetch(sourceUrl, {
      method: "GET",
      timeoutMs: 15_000,
      maxBytes: DATAGOUV_CSV_MAX_BYTES,
      maxRedirects: 3,
      headers: {
        accept: "text/csv,text/plain;q=0.9,*/*;q=0.5",
      },
      ...(options.fetchOptions || {}),
    });

    if (res.ssrfBlocked) {
      throw new TarifsValidationError(
        "SSRF_BLOCKED",
        redactSecretValue(
          res.error || "Data.gouv CSV URL blocked by SSRF guard.",
          null,
        ),
        400,
      );
    }
    if (res.error || !res.ok) {
      throw new TarifsValidationError(
        "FETCH_FAILED",
        `Failed to fetch open banking tarifs CSV (HTTP ${res.status}): ${redactSecretValue(res.error || "request failed", null)}`,
        502,
      );
    }
    if (res.isBinary) {
      throw new TarifsValidationError(
        "FETCH_FAILED",
        "Open banking tarifs CSV endpoint returned unexpected binary content.",
        502,
      );
    }
    if (res.truncated) {
      throw new TarifsValidationError(
        "FETCH_FAILED",
        "Open banking tarifs CSV exceeded maximum allowed size.",
        502,
      );
    }

    csvText = res.text;
    const fetchedAt = new Date();
    const expiresAt = new Date(fetchedAt.getTime() + DATAGOUV_CACHE_TTL_MS);
    const parsedHost = new URL(sourceUrl).hostname;

    await db
      .insert(collectorCache)
      .values({
        workspaceId: wsId,
        cacheKey,
        capability: "tarifs_datagouv",
        provider: "savoirplacer_datagouv_csv",
        domain: parsedHost,
        payloadJson: { csvText },
        fetchedAt,
        expiresAt,
      })
      .onConflictDoUpdate({
        target: [collectorCache.workspaceId, collectorCache.cacheKey],
        set: {
          payloadJson: { csvText },
          fetchedAt,
          expiresAt,
        },
      });
  }

  const parsedRows = parseDatagouvTarifRows(csvText);
  const warnings: string[] = [];
  if (parsedRows.length === 0) {
    warnings.push("CSV contained zero parseable bank fee rows.");
  }

  const brandRows = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.projectId, projectId))
    .orderBy(asc(projectBrands.position));

  const projectBrandList = brandRows.map((b) => ({
    id: b.id,
    name: b.name,
    domain: b.domain,
    aliases: readJsonb<unknown[]>(b.aliasesJson, []).filter(
      (a): a is string => typeof a === "string",
    ),
  }));

  const brandTargets = new Map<
    string,
    {
      brandId: string;
      bankName: string;
      offerName: string;
      effectiveDate: string | null;
      sourcePdfUrl: string | null;
      rows: ParsedDatagouvTarifRow[];
    }
  >();

  const benchmarkTargets = new Map<
    string,
    {
      canonicalBank: TraditionalFrBenchmarkBank;
      offerName: string;
      effectiveDate: string | null;
      sourcePdfUrl: string | null;
      rows: ParsedDatagouvTarifRow[];
    }
  >();

  for (const row of parsedRows) {
    const offerKey = normalizeMatchText(row.offerName) || "standard";

    const matchedBrand = matchProjectBrand(row.bankName, projectBrandList);
    if (matchedBrand) {
      const key = `${matchedBrand.id}::${offerKey}`;
      const existing = brandTargets.get(key);
      if (existing) {
        existing.rows.push(row);
        if (!existing.effectiveDate && row.effectiveDate) {
          existing.effectiveDate = row.effectiveDate;
        }
        if (!existing.sourcePdfUrl && row.sourcePdfUrl) {
          existing.sourcePdfUrl = row.sourcePdfUrl;
        }
      } else {
        brandTargets.set(key, {
          brandId: matchedBrand.id,
          bankName: matchedBrand.name,
          offerName: row.offerName,
          effectiveDate: row.effectiveDate,
          sourcePdfUrl: row.sourcePdfUrl,
          rows: [row],
        });
      }
    }

    const matchedBench = matchTraditionalBaseline(row.bankName);
    if (matchedBench) {
      const key = `${matchedBench}::${offerKey}`;
      const existing = benchmarkTargets.get(key);
      if (existing) {
        existing.rows.push(row);
        if (!existing.effectiveDate && row.effectiveDate) {
          existing.effectiveDate = row.effectiveDate;
        }
        if (!existing.sourcePdfUrl && row.sourcePdfUrl) {
          existing.sourcePdfUrl = row.sourcePdfUrl;
        }
      } else {
        benchmarkTargets.set(key, {
          canonicalBank: matchedBench,
          offerName: row.offerName,
          effectiveDate: row.effectiveDate,
          sourcePdfUrl: row.sourcePdfUrl,
          rows: [row],
        });
      }
    }
  }

  let createdCount = 0;
  let updatedCount = 0;
  let unchangedCount = 0;
  let skippedLockedCount = 0;
  const skippedLockedIds: string[] = [];
  let snapshotsCreatedCount = 0;
  let matchedBrandSchedules = 0;
  let benchmarkSchedulesUpserted = 0;

  const makeBaseCitation = (capturedAtIso: string): LibraryCitation => ({
    label: "Open French Banking Tarifs CSV (data.gouv / savoirplacer.fr)",
    url: sourceUrl,
    capturedAt: capturedAtIso,
    evidenceRef: "tarifs:datagouv_csv",
  });

  async function atomicUpsertSyncTarget(target: {
    brandId: string | null;
    bankName: string;
    offerName: string;
    isMarketBenchmark: boolean;
    effectiveDate: string | null;
    sourcePdfUrl: string | null;
    fees: CcsfFeeFields;
  }): Promise<void> {
    const syncKey = buildDatagouvSyncKey(target);
    const offerNorm = normalizeMatchText(target.offerName);
    const bankNorm = normalizeMatchText(target.bankName);

    const outcome = await db.transaction(async (tx) => {
      // 1. Check if a schedule already exists by `sync_key` (locking FOR UPDATE)
      let lockedRow = (
        await tx
          .select()
          .from(feeSchedules)
          .where(
            and(
              eq(feeSchedules.projectId, projectId),
              eq(feeSchedules.syncKey, syncKey),
            ),
          )
          .for("update")
          .limit(1)
      )[0];

      // 2. P1.5: Fallback match restricted strictly to `sync_key IS NULL` with deterministic ORDER BY id ASC
      if (!lockedRow) {
        const candidates = await tx
          .select()
          .from(feeSchedules)
          .where(
            and(
              eq(feeSchedules.projectId, projectId),
              isNull(feeSchedules.syncKey),
              eq(feeSchedules.isMarketBenchmark, target.isMarketBenchmark),
              ...(target.isMarketBenchmark
                ? []
                : target.brandId
                  ? [eq(feeSchedules.brandId, target.brandId)]
                  : [isNull(feeSchedules.brandId)]),
            ),
          )
          .orderBy(asc(feeSchedules.id))
          .for("update");

        lockedRow = candidates.find((s) =>
          target.isMarketBenchmark
            ? normalizeMatchText(s.bankName) === bankNorm &&
              normalizeMatchText(s.offerName) === offerNorm
            : normalizeMatchText(s.offerName) === offerNorm,
        );
      }

      // 3. If no row exists yet, insert atomically using unique partial index `(project_id, sync_key) WHERE sync_key IS NOT NULL`
      if (!lockedRow) {
        // P1.6: Generate mutation/snapshot timestamps AFTER acquiring locks (post-fetch)
        const insertNow = new Date();
        const id = crypto.randomUUID();
        const [inserted] = await tx
          .insert(feeSchedules)
          .values({
            id,
            projectId,
            brandId: target.brandId,
            bankName: target.bankName,
            offerName: target.offerName,
            isMarketBenchmark: target.isMarketBenchmark,
            syncKey,
            effectiveDate: target.effectiveDate,
            sourceType: "datagouv_csv",
            sourcePdfUrl: target.sourcePdfUrl,
            sourcePdfSha256: null,
            humanLocked: false,
            createdBy: "human",
            citationsJson: [makeBaseCitation(formatIso(insertNow))],
            ...target.fees,
            linkedOfferId: null,
            frontDoorHook: "",
            revenueLeversJson: [],
            monetizationNote: "",
            revision: 0,
            createdAt: insertNow,
            updatedAt: insertNow,
          })
          .onConflictDoNothing({
            target: [feeSchedules.projectId, feeSchedules.syncKey],
            where: sql`${feeSchedules.syncKey} IS NOT NULL`,
          })
          .returning();

        if (inserted) {
          await insertFeeScheduleSnapshotTx(tx, {
            feeScheduleId: inserted.id,
            projectId,
            brandId: target.brandId,
            capturedAt: insertNow,
            sourceType: "datagouv_csv",
            sourcePdfSha256: null,
            fees: target.fees,
          });
          return { kind: "created" as const };
        }

        // Concurrent insert won the unique partial index — re-lock winner row
        lockedRow = (
          await tx
            .select()
            .from(feeSchedules)
            .where(
              and(
                eq(feeSchedules.projectId, projectId),
                eq(feeSchedules.syncKey, syncKey),
              ),
            )
            .for("update")
            .limit(1)
        )[0];
        if (!lockedRow) return { kind: "unchanged" as const };
      }

      // P1.6: Generate mutation/snapshot timestamp AFTER acquiring target row lock
      const mutationNow = new Date();
      const existing = hydrateFeeScheduleRow(lockedRow);
      if (existing.humanLocked) {
        return { kind: "locked" as const, id: existing.id };
      }

      const prevFees = extractCcsfFees(existing);
      const changed = haveFeesChanged(prevFees, target.fees);
      const nextEffectiveDate = target.effectiveDate ?? existing.effectiveDate;
      const nextSourcePdfUrl = target.sourcePdfUrl ?? existing.sourcePdfUrl;
      const metadataChanged =
        existing.effectiveDate !== nextEffectiveDate ||
        existing.sourcePdfUrl !== nextSourcePdfUrl ||
        lockedRow.syncKey !== syncKey;

      if (!changed && !metadataChanged) {
        return { kind: "unchanged" as const };
      }

      const updated = await tx
        .update(feeSchedules)
        .set({
          ...target.fees,
          syncKey,
          effectiveDate: nextEffectiveDate,
          sourcePdfUrl: nextSourcePdfUrl,
          sourceType: "datagouv_csv",
          citationsJson:
            existing.citations.length > 0
              ? existing.citations
              : [makeBaseCitation(formatIso(mutationNow))],
          revision: sql`${feeSchedules.revision} + 1`,
          updatedAt: mutationNow,
        })
        .where(
          and(
            eq(feeSchedules.id, lockedRow.id),
            eq(feeSchedules.projectId, projectId),
            eq(feeSchedules.humanLocked, false),
            eq(feeSchedules.revision, lockedRow.revision),
          ),
        )
        .returning({ id: feeSchedules.id });

      if (updated.length === 0) {
        return { kind: "locked" as const, id: lockedRow.id };
      }

      if (changed) {
        await insertFeeScheduleSnapshotTx(tx, {
          feeScheduleId: lockedRow.id,
          projectId,
          brandId: existing.brandId,
          capturedAt: mutationNow,
          sourceType: "datagouv_csv",
          sourcePdfSha256: existing.sourcePdfSha256,
          fees: target.fees,
        });
      }

      return { kind: "updated" as const, snapshotCreated: changed };
    });

    if (outcome.kind === "created") {
      createdCount++;
      snapshotsCreatedCount++;
    } else if (outcome.kind === "updated") {
      updatedCount++;
      if (outcome.snapshotCreated) snapshotsCreatedCount++;
    } else if (outcome.kind === "locked") {
      skippedLockedCount++;
      skippedLockedIds.push(outcome.id);
    } else {
      unchangedCount++;
    }
  }

  for (const target of brandTargets.values()) {
    matchedBrandSchedules++;
    await atomicUpsertSyncTarget({
      brandId: target.brandId,
      bankName: target.bankName,
      offerName: target.offerName,
      isMarketBenchmark: false,
      effectiveDate: target.effectiveDate,
      sourcePdfUrl: target.sourcePdfUrl,
      fees: averageCcsfFees(target.rows.map((r) => r.fees)),
    });
  }

  for (const target of benchmarkTargets.values()) {
    benchmarkSchedulesUpserted++;
    await atomicUpsertSyncTarget({
      brandId: null,
      bankName: target.canonicalBank,
      offerName: target.offerName,
      isMarketBenchmark: true,
      effectiveDate: target.effectiveDate,
      sourcePdfUrl: target.sourcePdfUrl,
      fees: averageCcsfFees(target.rows.map((r) => r.fees)),
    });
  }

  const finalSchedules =
    (await listProjectFeeSchedules(db, wsId, projectId)) || [];

  return {
    sourceUrl,
    cached,
    totalRowsParsed: parsedRows.length,
    matchedBrandSchedules,
    benchmarkSchedulesUpserted,
    createdCount,
    updatedCount,
    unchangedCount,
    skippedLockedCount,
    skippedLockedIds,
    snapshotsCreatedCount,
    syncedAt: formatIso(new Date()),
    warnings,
    schedules: finalSchedules,
  };
}

/* =========================================================================
 * Brochure PDF Watcher (Injected SafeFetchPort, 15 MB cap, 304, SHA-256)
 * ========================================================================= */

function hasPdfMagicBytes(buf: Buffer): boolean {
  if (buf.length < 5) return false;
  const windowLen = Math.min(buf.length, 1024);
  return buf.subarray(0, windowLen).includes(Buffer.from("%PDF-", "ascii"));
}

export async function listTarifPdfWatches(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<TarifPdfWatchRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return null;

  const rows = await db
    .select()
    .from(tarifPdfWatches)
    .where(
      and(
        eq(tarifPdfWatches.projectId, projectId),
        eq(tarifPdfWatches.brandId, brandId),
      ),
    )
    .orderBy(desc(tarifPdfWatches.updatedAt), asc(tarifPdfWatches.label));

  return rows.map(hydrateWatchRow);
}

export async function deleteTarifPdfWatch(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  watchId: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return false;

  const deleted = await db
    .delete(tarifPdfWatches)
    .where(
      and(
        eq(tarifPdfWatches.id, watchId),
        eq(tarifPdfWatches.projectId, projectId),
        eq(tarifPdfWatches.brandId, brandId),
      ),
    )
    .returning({ id: tarifPdfWatches.id });
  return deleted.length > 0;
}

export async function watchTarifPdf(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  input: WatchPdfInput,
  options: {
    safeFetch: SafeFetchPort;
    fetchOptions?: SafeFetchRequestOptions;
  },
): Promise<WatchPdfResult | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const scoped = await getScopedBrand(db, wsId, projectId, brandId);
  if (!scoped) return null;
  const brand = scoped.brand;

  let existingRow: typeof tarifPdfWatches.$inferSelect | null = null;
  if (input.watchId) {
    const found = await db
      .select()
      .from(tarifPdfWatches)
      .where(
        and(
          eq(tarifPdfWatches.id, input.watchId),
          eq(tarifPdfWatches.projectId, projectId),
          eq(tarifPdfWatches.brandId, brandId),
        ),
      )
      .limit(1);
    existingRow = found[0] ?? null;
    if (!existingRow) {
      throw new TarifsValidationError(
        "NOT_FOUND",
        "Tarif PDF watch not found.",
        404,
      );
    }
  }

  const rawUrl = input.pdfUrl ?? existingRow?.pdfUrl;
  const safePdfUrl = normalizeOptionalHttpUrl(rawUrl, "pdfUrl");
  if (!safePdfUrl) {
    throw new TarifsValidationError(
      "INVALID_URL",
      "A valid http:// or https:// pdfUrl is required.",
      400,
    );
  }

  if (
    existingRow &&
    input.pdfUrl !== undefined &&
    safePdfUrl !== existingRow.pdfUrl
  ) {
    throw new TarifsValidationError(
      "INVALID_INPUT",
      "Cannot change pdfUrl on an existing watchId; create a new PDF watch for a different URL.",
      400,
      { watchId: existingRow.id },
    );
  }

  if (!existingRow) {
    const byUrl = await db
      .select()
      .from(tarifPdfWatches)
      .where(
        and(
          eq(tarifPdfWatches.projectId, projectId),
          eq(tarifPdfWatches.brandId, brandId),
          eq(tarifPdfWatches.pdfUrl, safePdfUrl),
        ),
      )
      .limit(1);
    existingRow = byUrl[0] ?? null;
  }

  const label =
    (input.label !== undefined
      ? String(input.label).trim()
      : existingRow?.label || `${brand.name} — Conditions tarifaires PDF`
    ).slice(0, 160) || `${brand.name} — Conditions tarifaires PDF`;

  const conditionalHeaders: Record<string, string> = {
    accept: "application/pdf,*/*;q=0.5",
  };
  if (!input.force && existingRow?.etag) {
    conditionalHeaders["if-none-match"] = existingRow.etag;
  }
  if (!input.force && existingRow?.lastModified) {
    conditionalHeaders["if-modified-since"] = existingRow.lastModified;
  }

  // External HTTP fetch strictly OUTSIDE any DB transaction
  const res = await options.safeFetch(safePdfUrl, {
    method: "GET",
    allowBinary: true,
    maxBytes: MAX_TARIF_PDF_BYTES,
    timeoutMs: TARIF_PDF_TIMEOUT_MS,
    maxRedirects: TARIF_PDF_MAX_REDIRECTS,
    headers: conditionalHeaders,
    ...(options.fetchOptions || {}),
  });

  const now = new Date();

  if (res.ssrfBlocked) {
    const safeErr = redactSecretValue(
      res.error || "PDF URL blocked by SSRF protection.",
      null,
    );
    if (existingRow) {
      await db
        .update(tarifPdfWatches)
        .set({
          status: "error",
          lastError: safeErr.slice(0, 500),
          lastCheckedAt: now,
          updatedAt: now,
        })
        .where(eq(tarifPdfWatches.id, existingRow.id));
    }
    throw new TarifsValidationError("SSRF_BLOCKED", safeErr, 400);
  }

  if (res.status === 304) {
    if (!existingRow) {
      throw new TarifsValidationError(
        "FETCH_FAILED",
        "Received unexpected HTTP 304 Not Modified on an uninitialized PDF watch.",
        502,
      );
    }
    const nextEtag = res.headers.etag || existingRow.etag;
    const nextLastMod =
      res.headers["last-modified"] || existingRow.lastModified;

    const [updated] = await db
      .update(tarifPdfWatches)
      .set({
        label,
        etag: nextEtag,
        lastModified: nextLastMod,
        lastCheckedAt: now,
        status: "unchanged",
        lastError: null,
        updatedAt: now,
      })
      .where(eq(tarifPdfWatches.id, existingRow.id))
      .returning();

    if (!updated) return null;

    return {
      outcome: "unchanged",
      changed: false,
      httpStatus: 304,
      previousSha256: existingRow.lastSha256 ?? null,
      currentSha256: existingRow.lastSha256 ?? null,
      watch: hydrateWatchRow(updated),
    };
  }

  if (res.error || !res.ok) {
    const safeErr = redactSecretValue(
      res.error || `PDF fetch failed with HTTP ${res.status}`,
      null,
    );
    if (existingRow) {
      await db
        .update(tarifPdfWatches)
        .set({
          status: "error",
          lastError: safeErr.slice(0, 500),
          lastCheckedAt: now,
          updatedAt: now,
        })
        .where(eq(tarifPdfWatches.id, existingRow.id));
    }
    throw new TarifsValidationError("FETCH_FAILED", safeErr, 502, {
      httpStatus: res.status,
    });
  }

  if (res.truncated || res.byteLength > MAX_TARIF_PDF_BYTES) {
    const msg = `Brochure PDF exceeds the ${Math.round(MAX_TARIF_PDF_BYTES / (1024 * 1024))} MB safety limit.`;
    if (existingRow) {
      await db
        .update(tarifPdfWatches)
        .set({
          status: "error",
          lastError: msg,
          lastCheckedAt: now,
          updatedAt: now,
        })
        .where(eq(tarifPdfWatches.id, existingRow.id));
    }
    throw new TarifsValidationError("PDF_TOO_LARGE", msg, 413);
  }

  const pdfBuffer = res.buffer ?? Buffer.from(res.text, "utf8");
  if (pdfBuffer.length === 0 || !hasPdfMagicBytes(pdfBuffer)) {
    const msg = `Target URL did not return a valid PDF document (content-type: "${res.contentType || "unknown"}", missing %PDF- header).`;
    if (existingRow) {
      await db
        .update(tarifPdfWatches)
        .set({
          status: "error",
          lastError: msg,
          lastCheckedAt: now,
          updatedAt: now,
        })
        .where(eq(tarifPdfWatches.id, existingRow.id));
    }
    throw new TarifsValidationError("INVALID_PDF", msg, 422);
  }

  const sha256 = crypto.createHash("sha256").update(pdfBuffer).digest("hex");
  const byteLength = pdfBuffer.length;
  const etag = res.headers.etag ? res.headers.etag.slice(0, 200) : null;
  const lastModified = res.headers["last-modified"]
    ? res.headers["last-modified"].slice(0, 120)
    : null;

  const previousSha256 = existingRow?.lastSha256 ?? null;
  let outcome: WatchPdfResult["outcome"];
  let nextStatus: TarifPdfWatchStatus;
  let nextLastChangedAt: Date;

  if (!existingRow || !previousSha256) {
    outcome = "initial";
    nextStatus = "active";
    nextLastChangedAt = now;
  } else if (previousSha256 === sha256) {
    outcome = "unchanged";
    nextStatus = "unchanged";
    nextLastChangedAt = existingRow.lastChangedAt ?? now;
  } else {
    outcome = "changed";
    nextStatus = "changed";
    nextLastChangedAt = now;
  }

  let stored: typeof tarifPdfWatches.$inferSelect | undefined;
  if (existingRow) {
    const [updated] = await db
      .update(tarifPdfWatches)
      .set({
        label,
        etag: etag ?? existingRow.etag,
        lastModified: lastModified ?? existingRow.lastModified,
        lastSha256: sha256,
        lastByteLength: byteLength,
        lastCheckedAt: now,
        lastChangedAt: nextLastChangedAt,
        status: nextStatus,
        lastError: null,
        updatedAt: now,
      })
      .where(eq(tarifPdfWatches.id, existingRow.id))
      .returning();
    stored = updated;
  } else {
    const [inserted] = await db
      .insert(tarifPdfWatches)
      .values({
        id: crypto.randomUUID(),
        projectId,
        brandId,
        label,
        pdfUrl: safePdfUrl,
        etag,
        lastModified,
        lastSha256: sha256,
        lastByteLength: byteLength,
        lastCheckedAt: now,
        lastChangedAt: nextLastChangedAt,
        status: nextStatus,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [
          tarifPdfWatches.projectId,
          tarifPdfWatches.brandId,
          tarifPdfWatches.pdfUrl,
        ],
        set: {
          label,
          etag,
          lastModified,
          lastSha256: sha256,
          lastByteLength: byteLength,
          lastCheckedAt: now,
          lastChangedAt: nextLastChangedAt,
          status: nextStatus,
          lastError: null,
          updatedAt: now,
        },
      })
      .returning();
    stored = inserted;
  }

  if (!stored) return null;

  return {
    outcome,
    changed: outcome !== "unchanged",
    httpStatus: res.status,
    previousSha256,
    currentSha256: sha256,
    watch: hydrateWatchRow(stored),
  };
}
