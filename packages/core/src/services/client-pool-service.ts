import crypto from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { canonicalJsonStringify, readJsonb } from "../db/jsonb.js";
import {
  campaigns,
  clientPoolEstimates,
  feeSchedules,
  observations,
  offers,
} from "../db/schema/index.js";
import { RevisionConflictError } from "../ports/index.js";
import {
  type CampaignChannel,
  normalizeCampaignChannel,
} from "../shared/campaign-taxonomy.js";
import type { LibraryCitation } from "../shared/libraries-types.js";
import {
  CLIENT_POOL_CONFIDENCES,
  type ClientPoolAcquisitionDemographics,
  type ClientPoolAgeBucket,
  type ClientPoolConfidence,
  type ClientPoolEstimateRecord,
  type ClientPoolGeoDistribution,
  type ClientPoolGeoLocation,
  type ClientPoolPersonaMix,
  type ClientPoolSegmentSignal,
  type ClientPoolSignalType,
  type RecomputeClientPoolResult,
  TarifsValidationError,
  type UpdateClientPoolInput,
} from "../shared/tarifs-types.js";
import type {
  CompanyIdentityValue,
  EuDemographics,
  EuTargetSummary,
  MobileAppValue,
  PaidAdsValue,
} from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import { sanitizeAdsArray } from "./campaigns-service.js";
import {
  hydrateStoredCitations,
  LibraryValidationError,
  validateLibraryCitations,
} from "./libraries-service.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedBrand,
  getScopedProject,
  lockScopedBrandForUpdate,
} from "./workspace-scope.js";

export const DEFAULT_PERSONA_MIX: ClientPoolPersonaMix = {
  everyday_digital_pct: 45,
  frequent_traveler_pct: 20,
  investor_affluent_pct: 15,
  occasional_edge_pct: 20,
};

const PERSONA_MIX_KEYS = [
  "everyday_digital_pct",
  "frequent_traveler_pct",
  "investor_affluent_pct",
  "occasional_edge_pct",
] as const;

const VALID_SIGNAL_TYPES = new Set<ClientPoolSignalType>([
  "eu_dsa_demographics",
  "campaign_intent",
  "mobile_app",
  "offer_tier",
  "sirene_regional",
  "manual",
]);

const AGE_BUCKET_ORDER = [
  "13-17",
  "18-24",
  "25-34",
  "35-44",
  "45-54",
  "55-64",
  "65+",
];

const ACTIVE_ACQUISITION_POOL_METHODOLOGY =
  "Active Acquisition Pool inferred strictly from public EU DSA Meta Ad Library reach/demographics, campaign intent mix, public App Store / Google Play observations, offer tiers, and SIRENE registry data. This is NOT private bank CRM customer data.";

function ageOrderIdx(ageRange: string): number {
  const norm = ageRange.trim().replace(/[–—]/g, "-");
  const idx = AGE_BUCKET_ORDER.indexOf(norm);
  if (idx !== -1) return idx;
  const n = Number.parseInt(norm, 10);
  return Number.isFinite(n) ? 100 + n : 999;
}

export function normalizePersonaMix(
  raw: Partial<ClientPoolPersonaMix> | undefined | null,
  options: { strictValidation?: boolean; fallback?: ClientPoolPersonaMix } = {},
): ClientPoolPersonaMix {
  const fallback = options.fallback ?? DEFAULT_PERSONA_MIX;
  if (!raw || typeof raw !== "object") {
    return { ...fallback };
  }

  const values: number[] = [];
  for (const key of PERSONA_MIX_KEYS) {
    const v = raw[key];
    if (v === undefined) {
      values.push(fallback[key]);
      continue;
    }
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      if (options.strictValidation) {
        throw new TarifsValidationError(
          "INVALID_INPUT",
          `personaMix.${key} must be a non-negative finite number.`,
          400,
        );
      }
      values.push(fallback[key]);
      continue;
    }
    values.push(v);
  }

  const sum = values.reduce((a, b) => a + b, 0);
  if (sum <= 0) {
    return { ...fallback };
  }

  const scaled = values.map((v) => (v / sum) * 100);
  const floors = scaled.map((v) => Math.floor(v));
  let remainder = 100 - floors.reduce((a, b) => a + b, 0);

  const ranked = scaled
    .map((v, idx) => ({ idx, frac: v - (floors[idx] ?? 0) }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);

  for (let i = 0; i < ranked.length && remainder > 0; i++) {
    const entry = ranked[i];
    if (!entry) break;
    floors[entry.idx] = (floors[entry.idx] ?? 0) + 1;
    remainder -= 1;
  }

  return {
    everyday_digital_pct: floors[0] ?? 0,
    frequent_traveler_pct: floors[1] ?? 0,
    investor_affluent_pct: floors[2] ?? 0,
    occasional_edge_pct: floors[3] ?? 0,
  };
}

function sanitizeDemographics(
  raw: unknown,
  fallback?: ClientPoolAcquisitionDemographics,
): ClientPoolAcquisitionDemographics {
  const base: ClientPoolAcquisitionDemographics = fallback ?? {
    poolLabel: "Active Acquisition Pool",
    methodologyNote: ACTIVE_ACQUISITION_POOL_METHODOLOGY,
    totalObservedEuReach: 0,
    enrichedAdsCount: 0,
    malePct: null,
    femalePct: null,
    unknownPct: null,
    topAgeRange: null,
    topAgePct: null,
    ageBreakdown: [],
  };

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...base, poolLabel: "Active Acquisition Pool" };
  }
  const obj = raw as Record<string, unknown>;

  const pct = (v: unknown, def: number | null): number | null => {
    if (v === undefined) return def;
    if (v === null) return null;
    if (typeof v === "number" && Number.isFinite(v)) {
      return Math.max(0, Math.min(100, Math.round(v)));
    }
    return def;
  };

  let ageBreakdown: ClientPoolAgeBucket[] = base.ageBreakdown;
  if (Array.isArray(obj.ageBreakdown)) {
    ageBreakdown = obj.ageBreakdown
      .filter(
        (b): b is Record<string, unknown> =>
          Boolean(b) && typeof b === "object" && !Array.isArray(b),
      )
      .map((b) => ({
        ageRange: String(b.ageRange || "Unknown")
          .trim()
          .slice(0, 30),
        reach:
          typeof b.reach === "number" &&
          Number.isFinite(b.reach) &&
          b.reach >= 0
            ? Math.round(b.reach)
            : 0,
        pct:
          typeof b.pct === "number" && Number.isFinite(b.pct)
            ? Math.max(0, Math.min(100, Math.round(b.pct)))
            : 0,
      }))
      .slice(0, 20);
  }

  return {
    poolLabel: "Active Acquisition Pool",
    methodologyNote:
      typeof obj.methodologyNote === "string" && obj.methodologyNote.trim()
        ? obj.methodologyNote.trim().slice(0, 600)
        : base.methodologyNote,
    totalObservedEuReach:
      typeof obj.totalObservedEuReach === "number" &&
      Number.isFinite(obj.totalObservedEuReach) &&
      obj.totalObservedEuReach >= 0
        ? Math.round(obj.totalObservedEuReach)
        : base.totalObservedEuReach,
    enrichedAdsCount:
      typeof obj.enrichedAdsCount === "number" &&
      Number.isFinite(obj.enrichedAdsCount) &&
      obj.enrichedAdsCount >= 0
        ? Math.round(obj.enrichedAdsCount)
        : base.enrichedAdsCount,
    malePct: pct(obj.malePct, base.malePct),
    femalePct: pct(obj.femalePct, base.femalePct),
    unknownPct: pct(obj.unknownPct, base.unknownPct),
    topAgeRange:
      obj.topAgeRange === undefined
        ? base.topAgeRange
        : typeof obj.topAgeRange === "string" && obj.topAgeRange.trim()
          ? obj.topAgeRange.trim().slice(0, 30)
          : null,
    topAgePct: pct(obj.topAgePct, base.topAgePct),
    ageBreakdown,
  };
}

function sanitizeGeoDistribution(
  raw: unknown,
  primaryCountry = "FR",
  fallback?: ClientPoolGeoDistribution,
): ClientPoolGeoDistribution {
  const base: ClientPoolGeoDistribution = fallback ?? {
    primaryCountry,
    locations: [],
    hqCity: null,
    hqPostalCode: null,
    openEstablishments: null,
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...base };
  }
  const obj = raw as Record<string, unknown>;

  let locations: ClientPoolGeoLocation[] = base.locations;
  if (Array.isArray(obj.locations)) {
    locations = obj.locations
      .filter(
        (l): l is Record<string, unknown> =>
          Boolean(l) && typeof l === "object" && !Array.isArray(l),
      )
      .map((l) => ({
        name: String(l.name || "")
          .trim()
          .slice(0, 80),
        reachWeightPct:
          typeof l.reachWeightPct === "number" &&
          Number.isFinite(l.reachWeightPct)
            ? Math.max(0, Math.min(100, Math.round(l.reachWeightPct)))
            : 0,
        source: String(l.source || "manual")
          .trim()
          .slice(0, 60),
      }))
      .filter((l) => Boolean(l.name))
      .slice(0, 30);
  }

  return {
    primaryCountry:
      typeof obj.primaryCountry === "string" && obj.primaryCountry.trim()
        ? obj.primaryCountry.trim().toUpperCase().slice(0, 12)
        : base.primaryCountry,
    locations,
    hqCity:
      obj.hqCity === undefined
        ? base.hqCity
        : typeof obj.hqCity === "string" && obj.hqCity.trim()
          ? obj.hqCity.trim().slice(0, 100)
          : null,
    hqPostalCode:
      obj.hqPostalCode === undefined
        ? base.hqPostalCode
        : typeof obj.hqPostalCode === "string" && obj.hqPostalCode.trim()
          ? obj.hqPostalCode.trim().slice(0, 24)
          : null,
    openEstablishments:
      obj.openEstablishments === undefined
        ? base.openEstablishments
        : typeof obj.openEstablishments === "number" &&
            Number.isFinite(obj.openEstablishments) &&
            obj.openEstablishments >= 0
          ? Math.round(obj.openEstablishments)
          : null,
  };
}

function sanitizeSegmentSignals(raw: unknown): ClientPoolSegmentSignal[] {
  if (!Array.isArray(raw)) return [];
  const out: ClientPoolSegmentSignal[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const signalType = VALID_SIGNAL_TYPES.has(
      obj.signalType as ClientPoolSignalType,
    )
      ? (obj.signalType as ClientPoolSignalType)
      : "manual";
    const label = String(obj.label || "")
      .trim()
      .slice(0, 140);
    const detail = String(obj.detail || "")
      .trim()
      .slice(0, 400);
    if (!label) continue;
    const personaImpact = (PERSONA_MIX_KEYS as readonly string[]).includes(
      String(obj.personaImpact || ""),
    )
      ? (obj.personaImpact as keyof ClientPoolPersonaMix)
      : undefined;
    const evidenceRef =
      typeof obj.evidenceRef === "string" && obj.evidenceRef.trim()
        ? obj.evidenceRef.trim().slice(0, 160)
        : undefined;

    out.push({
      signalType,
      label,
      detail,
      ...(personaImpact ? { personaImpact } : {}),
      ...(evidenceRef ? { evidenceRef } : {}),
    });
    if (out.length >= 40) break;
  }
  return out;
}

function hydrateClientPoolRow(
  row: typeof clientPoolEstimates.$inferSelect,
  primaryCountry = "FR",
): ClientPoolEstimateRecord {
  const confidence = (CLIENT_POOL_CONFIDENCES as readonly string[]).includes(
    row.confidence,
  )
    ? (row.confidence as ClientPoolConfidence)
    : "low";

  return {
    id: row.id,
    projectId: row.projectId,
    brandId: row.brandId,
    confidence,
    acquisitionDemographics: sanitizeDemographics(
      readJsonb<Record<string, unknown>>(row.acquisitionDemographicsJson, {}),
    ),
    geoDistribution: sanitizeGeoDistribution(
      readJsonb<Record<string, unknown>>(row.geoDistributionJson, {}),
      primaryCountry,
    ),
    segmentSignals: sanitizeSegmentSignals(
      readJsonb<unknown[]>(row.segmentSignalsJson, []),
    ),
    personaMix: normalizePersonaMix(
      readJsonb<Partial<ClientPoolPersonaMix>>(row.personaMixJson, {}),
    ),
    humanLocked: Boolean(row.humanLocked),
    createdBy: row.createdBy === "agent" ? "agent" : "human",
    citations: hydrateStoredCitations(row.citationsJson),
    revision: row.revision,
    computedAt: formatIso(row.computedAt),
    updatedAt: formatIso(row.updatedAt),
  };
}

export function computeClientPoolSnapshotFingerprint(
  estimate: ClientPoolEstimateRecord | null,
): string {
  if (!estimate) return "empty";
  return crypto
    .createHash("sha256")
    .update(
      canonicalJsonStringify({
        id: estimate.id,
        revision: estimate.revision,
        updatedAt: estimate.updatedAt,
        humanLocked: estimate.humanLocked,
        confidence: estimate.confidence,
        personaMix: estimate.personaMix,
      }),
    )
    .digest("hex")
    .slice(0, 24);
}

export async function getClientPoolEstimate(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<{
  brandExists: boolean;
  estimate: ClientPoolEstimateRecord | null;
}> {
  const wsId = assertWorkspaceId(workspaceId);
  const scoped = await getScopedBrand(db, wsId, projectId, brandId);
  if (!scoped) return { brandExists: false, estimate: null };

  const rows = await db
    .select()
    .from(clientPoolEstimates)
    .where(
      and(
        eq(clientPoolEstimates.projectId, projectId),
        eq(clientPoolEstimates.brandId, brandId),
      ),
    )
    .limit(1);

  return {
    brandExists: true,
    estimate: rows[0]
      ? hydrateClientPoolRow(rows[0], scoped.project.country)
      : null,
  };
}

export async function listProjectClientPoolEstimates(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
): Promise<ClientPoolEstimateRecord[]> {
  const wsId = assertWorkspaceId(workspaceId);
  const project = await getScopedProject(db, wsId, projectId);
  if (!project) return [];

  const rows = await db
    .select()
    .from(clientPoolEstimates)
    .where(eq(clientPoolEstimates.projectId, projectId));

  return rows.map((r) => hydrateClientPoolRow(r, project.country));
}

/**
 * Atomic update of `client_pool_estimates` serialized via parent
 * `project_brands` `FOR UPDATE` (handles both absent and existing rows),
 * preserving `human_locked = false` for agent writes and verifying
 * `expectedRevision` / `expectedUpdatedAt` inside the transaction.
 */
export async function updateClientPoolEstimate(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  patch: UpdateClientPoolInput,
  options: { actor: "human" | "agent" } = { actor: "human" },
): Promise<ClientPoolEstimateRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const actor = options.actor;

  return db.transaction(async (tx) => {
    const lockedBrand = await lockScopedBrandForUpdate(
      tx,
      wsId,
      projectId,
      brandId,
    );
    if (!lockedBrand) return null;

    const project = await getScopedProject(tx, wsId, projectId);
    if (!project) return null;

    const existingRows = await tx
      .select()
      .from(clientPoolEstimates)
      .where(
        and(
          eq(clientPoolEstimates.projectId, projectId),
          eq(clientPoolEstimates.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const existingRow = existingRows[0] ?? null;
    const existing = existingRow
      ? hydrateClientPoolRow(existingRow, project.country)
      : null;

    if (actor === "agent") {
      if (existing?.humanLocked) {
        throw new TarifsValidationError(
          "HUMAN_LOCKED",
          `Client pool estimate for "${lockedBrand.name}" is human-locked and cannot be overwritten by an agent.`,
          409,
          { brandId },
        );
      }
      if (patch.humanLocked !== undefined) {
        throw new TarifsValidationError(
          "INVALID_INPUT",
          "Agent writes cannot modify humanLocked.",
          400,
        );
      }
      // P0.1: Require freshness precondition whenever an agent updates an EXISTING row
      // (evaluated under the parent project_brands + client_pool_estimates FOR UPDATE locks).
      if (existing !== null) {
        const hasFreshnessGuard =
          patch.expectedRevision !== undefined ||
          Boolean(patch.expectedUpdatedAt?.trim()) ||
          Boolean(patch.expectedSnapshotFingerprint?.trim());
        if (!hasFreshnessGuard) {
          throw new TarifsValidationError(
            "INVALID_INPUT",
            "Agent updates to an existing client pool estimate require at least one freshness precondition (expectedRevision, expectedUpdatedAt, or expectedSnapshotFingerprint).",
            400,
            { brandId },
          );
        }
      }
    }

    if (patch.expectedRevision !== undefined) {
      const actualRevision = existing?.revision ?? 0;
      if (actualRevision !== patch.expectedRevision) {
        throw new RevisionConflictError(
          `Client pool estimate revision conflict: expected ${patch.expectedRevision}, actual ${actualRevision}.`,
          {
            brandId,
            expectedRevision: patch.expectedRevision,
            actualRevision,
          },
        );
      }
    }

    if (patch.expectedUpdatedAt !== undefined) {
      if (!existing || patch.expectedUpdatedAt.trim() !== existing.updatedAt) {
        throw new TarifsValidationError(
          "STALE_DRAFT",
          "Client pool draft rejected: estimate was updated since expectedUpdatedAt.",
          409,
          {
            expectedUpdatedAt: existing?.updatedAt ?? null,
            receivedUpdatedAt: patch.expectedUpdatedAt,
          },
        );
      }
    }

    if (patch.expectedSnapshotFingerprint !== undefined) {
      const currentFp = computeClientPoolSnapshotFingerprint(existing);
      if (patch.expectedSnapshotFingerprint.trim() !== currentFp) {
        throw new TarifsValidationError(
          "STALE_DRAFT",
          "Client pool draft rejected: estimate has changed since expectedSnapshotFingerprint was read. Re-fetch context and retry.",
          409,
          {
            expectedFingerprint: currentFp,
            receivedFingerprint: patch.expectedSnapshotFingerprint,
          },
        );
      }
    }

    let nextConfidence: ClientPoolConfidence = existing?.confidence ?? "low";
    if (patch.confidence !== undefined) {
      if (
        !(CLIENT_POOL_CONFIDENCES as readonly string[]).includes(
          patch.confidence,
        )
      ) {
        throw new TarifsValidationError(
          "INVALID_INPUT",
          `confidence must be one of: ${CLIENT_POOL_CONFIDENCES.join(", ")}.`,
          400,
        );
      }
      nextConfidence = patch.confidence;
    }

    let nextCitations: LibraryCitation[];
    if (patch.citations !== undefined) {
      try {
        nextCitations = validateLibraryCitations(patch.citations, {
          required: actor === "agent",
        });
      } catch (err) {
        if (err instanceof LibraryValidationError) {
          throw new TarifsValidationError(
            err.code === "MISSING_CITATION"
              ? "MISSING_CITATION"
              : err.code === "INVALID_URL"
                ? "INVALID_URL"
                : "INVALID_INPUT",
            err.message,
            err.httpStatus,
          );
        }
        throw err;
      }
    } else {
      nextCitations = existing?.citations ?? [];
      if (actor === "agent" && nextCitations.length === 0) {
        throw new TarifsValidationError(
          "MISSING_CITATION",
          "Agent client pool drafts require at least one valid citation.",
          400,
        );
      }
    }

    const nextDemographics = sanitizeDemographics(
      patch.acquisitionDemographics !== undefined
        ? {
            ...(existing?.acquisitionDemographics ?? {}),
            ...patch.acquisitionDemographics,
          }
        : existing?.acquisitionDemographics,
      existing?.acquisitionDemographics,
    );

    const nextGeo = sanitizeGeoDistribution(
      patch.geoDistribution !== undefined
        ? { ...(existing?.geoDistribution ?? {}), ...patch.geoDistribution }
        : existing?.geoDistribution,
      project.country,
      existing?.geoDistribution,
    );

    const nextSignals =
      patch.segmentSignals !== undefined
        ? sanitizeSegmentSignals(patch.segmentSignals)
        : (existing?.segmentSignals ?? []);

    const nextPersonaMix =
      patch.personaMix !== undefined
        ? normalizePersonaMix(patch.personaMix, {
            strictValidation: true,
            fallback: existing?.personaMix ?? DEFAULT_PERSONA_MIX,
          })
        : (existing?.personaMix ?? { ...DEFAULT_PERSONA_MIX });

    const nextHumanLocked =
      actor === "human"
        ? patch.humanLocked !== undefined
          ? Boolean(patch.humanLocked)
          : (existing?.humanLocked ?? false)
        : false;

    const now = new Date();

    if (existingRow) {
      const [updated] = await tx
        .update(clientPoolEstimates)
        .set({
          confidence: nextConfidence,
          acquisitionDemographicsJson: nextDemographics as unknown as Record<
            string,
            unknown
          >,
          geoDistributionJson: nextGeo as unknown as Record<string, unknown>,
          segmentSignalsJson: nextSignals,
          personaMixJson: nextPersonaMix as unknown as Record<string, unknown>,
          ...(actor === "human" ? { humanLocked: nextHumanLocked } : {}),
          citationsJson: nextCitations,
          revision: sql`${clientPoolEstimates.revision} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(clientPoolEstimates.id, existingRow.id),
            eq(clientPoolEstimates.revision, existingRow.revision),
            ...(actor === "agent"
              ? [eq(clientPoolEstimates.humanLocked, false)]
              : []),
          ),
        )
        .returning();

      if (!updated) {
        throw new RevisionConflictError(
          "Client pool estimate changed concurrently before update completed.",
          { brandId, expectedRevision: existingRow.revision },
        );
      }

      return hydrateClientPoolRow(updated, project.country);
    }

    const [inserted] = await tx
      .insert(clientPoolEstimates)
      .values({
        id: crypto.randomUUID(),
        projectId,
        brandId,
        confidence: nextConfidence,
        acquisitionDemographicsJson: nextDemographics as unknown as Record<
          string,
          unknown
        >,
        geoDistributionJson: nextGeo as unknown as Record<string, unknown>,
        segmentSignalsJson: nextSignals,
        personaMixJson: nextPersonaMix as unknown as Record<string, unknown>,
        humanLocked: nextHumanLocked,
        createdBy: actor,
        citationsJson: nextCitations,
        revision: 1,
        computedAt: now,
        updatedAt: now,
      })
      .returning();

    return inserted ? hydrateClientPoolRow(inserted, project.country) : null;
  });
}

/* =========================================================================
 * $0 Deterministic Recompute from Postgres Evidence (Channel-Aware)
 * ========================================================================= */

const TRAVEL_RE =
  /\b(voyage|travel|etranger|devises?|sans\s+frais\s+(?:a\s+l|hors)|multi[- ]?devises?|fx|hors\s+zone\s+euro|international|ultim|fosfo|metal|revolut)\b/i;
const INVESTOR_RE =
  /\b(bourse|pea|assurance[- ]?vie|epargne|patrimoine|invest|trading|etf|private|prive|premier|world\s+elite|gold|black|metal|affluent|gestion\s+pilotee)\b/i;
const BONUS_EDGE_RE =
  /\b(prime|offert|offerte|bonus|bienvenue|parrainage|gratuit|0\s*€|sans\s+condition|compte\s+secondaire|welcome)\b/i;

function normalizeTextForKeywords(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

interface ObservedEuAdSignal {
  adKey: string;
  channel: CampaignChannel;
  euTotalReach: number | null;
  euDemographics: EuDemographics | null;
  euTargetSummary: EuTargetSummary | null;
  snapshotUrl: string | null;
}

function inferPaidAdsChannelFromProvider(
  provider: string | null | undefined,
): CampaignChannel {
  switch (
    String(provider || "")
      .trim()
      .toLowerCase()
  ) {
    case "treg_google_ads":
      return "google_youtube";
    case "treg_tiktok_ads":
      return "tiktok";
    case "treg_linkedin_ads":
      return "linkedin";
    default:
      return "meta";
  }
}

export function makeChannelAwareCreativeKey(
  channel: string | null | undefined,
  adArchiveId: string,
): string {
  return `${normalizeCampaignChannel(channel, "meta")}:${adArchiveId.trim()}`;
}

export async function recomputeClientPoolEstimate(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  options: {
    sireneRegionalOverride?: {
      hqCity?: string | null;
      hqPostalCode?: string | null;
      openEstablishments?: number | null;
      regions?: string[];
    };
  } = {},
): Promise<RecomputeClientPoolResult | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    const lockedBrand = await lockScopedBrandForUpdate(
      tx,
      wsId,
      projectId,
      brandId,
    );
    if (!lockedBrand) return null;

    const project = await getScopedProject(tx, wsId, projectId);
    if (!project) return null;

    const existingRows = await tx
      .select()
      .from(clientPoolEstimates)
      .where(
        and(
          eq(clientPoolEstimates.projectId, projectId),
          eq(clientPoolEstimates.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const existingRow = existingRows[0] ?? null;
    if (existingRow?.humanLocked) {
      return {
        skipped: true,
        reason: "human_locked",
        estimate: hydrateClientPoolRow(existingRow, project.country),
      };
    }

    const brandCampaigns = await tx
      .select()
      .from(campaigns)
      .where(
        and(eq(campaigns.projectId, projectId), eq(campaigns.brandId, brandId)),
      );
    const brandOffers = await tx
      .select()
      .from(offers)
      .where(and(eq(offers.projectId, projectId), eq(offers.brandId, brandId)));
    const brandObservations = await tx
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.projectId, projectId),
          eq(observations.brandId, brandId),
        ),
      )
      .orderBy(desc(observations.fetchedAt));
    const brandSchedules = await tx
      .select()
      .from(feeSchedules)
      .where(
        and(
          eq(feeSchedules.projectId, projectId),
          eq(feeSchedules.brandId, brandId),
        ),
      );

    const now = new Date();
    const nowIso = formatIso(now);
    const citations: LibraryCitation[] = [];
    const seenCitationUrls = new Set<string>();
    const addCitation = (c: LibraryCitation) => {
      const safe = sanitizeHttpUrl(c.url);
      if (!safe) return;
      const dedupeKey = `${c.evidenceRef || ""}::${safe}`;
      if (seenCitationUrls.has(dedupeKey)) return;
      seenCitationUrls.add(dedupeKey);
      citations.push({ ...c, url: safe });
    };

    const adMap = new Map<string, ObservedEuAdSignal>();
    let anonymousIdx = 0;

    for (const camp of brandCampaigns) {
      const campChannel = normalizeCampaignChannel(camp.channel, "meta");
      const ads = sanitizeAdsArray(readJsonb<unknown[]>(camp.adsJson, []));
      for (const ad of ads) {
        const hasEu =
          (typeof ad.euTotalReach === "number" && ad.euTotalReach > 0) ||
          Boolean(ad.euDemographics) ||
          Boolean(ad.euTargetSummary);
        if (!hasEu) continue;
        const adKey = ad.adArchiveId?.trim()
          ? makeChannelAwareCreativeKey(campChannel, ad.adArchiveId)
          : `${campChannel}:camp:${camp.id}:${anonymousIdx++}`;
        if (!adMap.has(adKey)) {
          adMap.set(adKey, {
            adKey,
            channel: campChannel,
            euTotalReach: ad.euTotalReach ?? null,
            euDemographics: ad.euDemographics ?? null,
            euTargetSummary: ad.euTargetSummary ?? null,
            snapshotUrl: ad.snapshotUrl ?? null,
          });
        }
      }
    }

    const latestPaidAdsByProvider = new Map<
      string,
      (typeof brandObservations)[number]
    >();
    for (const obs of brandObservations) {
      if (obs.capability !== "paid_ads") continue;
      if (!latestPaidAdsByProvider.has(obs.provider)) {
        latestPaidAdsByProvider.set(obs.provider, obs);
      }
    }
    for (const latestPaidAdsObs of latestPaidAdsByProvider.values()) {
      const val = readJsonb<Partial<PaidAdsValue>>(
        latestPaidAdsObs.typedValueJson,
        {},
      );
      const defaultObsChannel = normalizeCampaignChannel(
        val.channel ||
          inferPaidAdsChannelFromProvider(latestPaidAdsObs.provider),
        "meta",
      );
      const sampleAds = Array.isArray(val.sampleAds) ? val.sampleAds : [];
      for (const ad of sampleAds) {
        const hasEu =
          (typeof ad.euTotalReach === "number" && ad.euTotalReach > 0) ||
          Boolean(ad.euDemographics) ||
          Boolean(ad.euTargetSummary);
        if (!hasEu) continue;
        const adChannel = normalizeCampaignChannel(
          ad.channel || defaultObsChannel,
          defaultObsChannel,
        );
        const adKey = ad.adArchiveId?.trim()
          ? makeChannelAwareCreativeKey(adChannel, ad.adArchiveId)
          : `${adChannel}:obs:${latestPaidAdsObs.id}:${anonymousIdx++}`;
        if (!adMap.has(adKey)) {
          adMap.set(adKey, {
            adKey,
            channel: adChannel,
            euTotalReach: ad.euTotalReach ?? null,
            euDemographics: ad.euDemographics ?? null,
            euTargetSummary: ad.euTargetSummary ?? null,
            snapshotUrl: sanitizeHttpUrl(ad.snapshotUrl),
          });
        }
      }
    }

    const euAds = [...adMap.values()];
    let totalObservedEuReach = 0;
    let totalMale = 0;
    let totalFemale = 0;
    let totalUnknown = 0;
    const ageTotals = new Map<string, number>();
    const locationWeights = new Map<string, number>();

    for (const ad of euAds) {
      const adReach =
        typeof ad.euTotalReach === "number" && ad.euTotalReach > 0
          ? ad.euTotalReach
          : 0;

      let breakdownReach = 0;
      if (ad.euDemographics?.breakdown?.length) {
        for (const b of ad.euDemographics.breakdown) {
          const range = b.ageRange.trim().replace(/[–—]/g, "-");
          const rowTotal =
            b.total > 0 ? b.total : b.male + b.female + b.unknown;
          breakdownReach += rowTotal;
          totalMale += b.male;
          totalFemale += b.female;
          totalUnknown += b.unknown;
          ageTotals.set(range, (ageTotals.get(range) || 0) + rowTotal);
        }
      } else if (ad.euDemographics && adReach > 0) {
        if (typeof ad.euDemographics.malePct === "number") {
          totalMale += Math.round((adReach * ad.euDemographics.malePct) / 100);
        }
        if (typeof ad.euDemographics.femalePct === "number") {
          totalFemale += Math.round(
            (adReach * ad.euDemographics.femalePct) / 100,
          );
        }
        if (typeof ad.euDemographics.unknownPct === "number") {
          totalUnknown += Math.round(
            (adReach * ad.euDemographics.unknownPct) / 100,
          );
        }
      }

      const effectiveReach = Math.max(adReach, breakdownReach);
      totalObservedEuReach += effectiveReach;

      if (ad.euTargetSummary?.locations?.length) {
        const locWeight = Math.max(1, effectiveReach);
        for (const loc of ad.euTargetSummary.locations) {
          const cleanLoc = loc.trim();
          if (!cleanLoc) continue;
          locationWeights.set(
            cleanLoc,
            (locationWeights.get(cleanLoc) || 0) + locWeight,
          );
        }
      }

      if (ad.snapshotUrl) {
        addCitation({
          label: `Meta EU DSA Ad Transparency (${ad.adKey})`,
          url: ad.snapshotUrl,
          capturedAt: nowIso,
          evidenceRef: `eu_dsa:${ad.adKey}`,
        });
      }
    }

    const genderTotal = totalMale + totalFemale + totalUnknown;
    const malePct =
      genderTotal > 0 ? Math.round((totalMale / genderTotal) * 100) : null;
    const femalePct =
      genderTotal > 0 ? Math.round((totalFemale / genderTotal) * 100) : null;
    const unknownPct =
      genderTotal > 0 && malePct !== null && femalePct !== null
        ? Math.max(0, 100 - malePct - femalePct)
        : null;

    const totalAgeReach = [...ageTotals.values()].reduce((s, v) => s + v, 0);
    const ageBreakdown: ClientPoolAgeBucket[] = [...ageTotals.entries()]
      .map(([ageRange, reach]) => ({
        ageRange,
        reach,
        pct: totalAgeReach > 0 ? Math.round((reach / totalAgeReach) * 100) : 0,
      }))
      .sort((a, b) => ageOrderIdx(a.ageRange) - ageOrderIdx(b.ageRange));

    let topAgeRange: string | null = null;
    let topAgePct: number | null = null;
    if (ageBreakdown.length > 0) {
      const sorted = [...ageBreakdown].sort((a, b) => b.reach - a.reach);
      topAgeRange = sorted[0]?.ageRange ?? null;
      topAgePct = sorted[0]?.pct ?? null;
    }

    const segmentSignals: ClientPoolSegmentSignal[] = [];

    const personaScores = {
      everyday_digital_pct: DEFAULT_PERSONA_MIX.everyday_digital_pct,
      frequent_traveler_pct: DEFAULT_PERSONA_MIX.frequent_traveler_pct,
      investor_affluent_pct: DEFAULT_PERSONA_MIX.investor_affluent_pct,
      occasional_edge_pct: DEFAULT_PERSONA_MIX.occasional_edge_pct,
    };

    let corroboratingFamilies = 0;

    if (euAds.length > 0) {
      const youngReach = ageBreakdown
        .filter((b) => b.ageRange === "18-24" || b.ageRange === "25-34")
        .reduce((s, b) => s + b.reach, 0);
      const matureReach = ageBreakdown
        .filter(
          (b) =>
            b.ageRange === "45-54" ||
            b.ageRange === "55-64" ||
            b.ageRange === "65+",
        )
        .reduce((s, b) => s + b.reach, 0);

      const youngShare = totalAgeReach > 0 ? youngReach / totalAgeReach : 0;
      const matureShare = totalAgeReach > 0 ? matureReach / totalAgeReach : 0;

      if (youngShare >= 0.45) {
        personaScores.everyday_digital_pct += 10;
        personaScores.frequent_traveler_pct += 8;
        personaScores.investor_affluent_pct = Math.max(
          5,
          personaScores.investor_affluent_pct - 4,
        );
        segmentSignals.push({
          signalType: "eu_dsa_demographics",
          label: "Young digital acquisition skew (18-34)",
          detail: `${Math.round(youngShare * 100)}% of observed EU DSA ad reach (${totalObservedEuReach.toLocaleString("en-US")} reach across ${euAds.length} ads) falls in ages 18-34.`,
          personaImpact: "everyday_digital_pct",
          evidenceRef: "campaigns:eu_dsa_reach",
        });
      } else if (matureShare >= 0.4) {
        personaScores.investor_affluent_pct += 12;
        personaScores.occasional_edge_pct = Math.max(
          5,
          personaScores.occasional_edge_pct - 4,
        );
        segmentSignals.push({
          signalType: "eu_dsa_demographics",
          label: "Mature / affluent acquisition skew (45+)",
          detail: `${Math.round(matureShare * 100)}% of observed EU DSA ad reach (${totalObservedEuReach.toLocaleString("en-US")} reach) targets ages 45+.`,
          personaImpact: "investor_affluent_pct",
          evidenceRef: "campaigns:eu_dsa_reach",
        });
      } else {
        segmentSignals.push({
          signalType: "eu_dsa_demographics",
          label: "Balanced EU DSA active acquisition pool",
          detail: `Observed ${totalObservedEuReach.toLocaleString("en-US")} EU DSA reach across ${euAds.length} ad(s)${topAgeRange ? ` (top age bracket: ${topAgeRange} at ${topAgePct}%)` : ""}.`,
          evidenceRef: "campaigns:eu_dsa_reach",
        });
      }

      if (citations.length === 0) {
        addCitation({
          label: `${lockedBrand.name} EU DSA Ad Reach (Local Campaigns)`,
          url: `https://${lockedBrand.domain}/`,
          capturedAt: nowIso,
          evidenceRef: "campaigns:eu_dsa_reach",
        });
      }
    } else {
      segmentSignals.push({
        signalType: "eu_dsa_demographics",
        label: "No EU DSA ad reach enriched yet",
        detail:
          "EU DSA reach and age/gender breakdowns are missing for this brand; confidence degrades to low until EU ad reach is enriched.",
      });
    }

    if (brandCampaigns.length > 0) {
      corroboratingFamilies++;
      let travelHits = 0;
      let investorHits = 0;
      let bonusHits = 0;

      for (const c of brandCampaigns) {
        const combined = normalizeTextForKeywords(
          `${c.name} ${c.objective} ${c.targetAudience} ${c.keyMessage} ${c.ctaText}`,
        );
        if (TRAVEL_RE.test(combined)) travelHits++;
        if (INVESTOR_RE.test(combined)) investorHits++;
        if (BONUS_EDGE_RE.test(combined)) bonusHits++;
        if (c.landingUrl) {
          addCitation({
            label: `Campaign: ${c.name}`,
            url: c.landingUrl,
            capturedAt: formatIso(c.updatedAt),
            evidenceRef: `campaign:${c.id}`,
          });
        }
      }

      if (travelHits > 0) {
        personaScores.frequent_traveler_pct += Math.min(16, travelHits * 6);
        segmentSignals.push({
          signalType: "campaign_intent",
          label: "Travel & FX-free campaign emphasis",
          detail: `${travelHits} of ${brandCampaigns.length} campaign(s) emphasize travel, foreign payments, or zero-FX cards.`,
          personaImpact: "frequent_traveler_pct",
          evidenceRef: "campaigns:intent_mix",
        });
      }
      if (investorHits > 0) {
        personaScores.investor_affluent_pct += Math.min(16, investorHits * 6);
        segmentSignals.push({
          signalType: "campaign_intent",
          label: "Savings / investment campaign emphasis",
          detail: `${investorHits} of ${brandCampaigns.length} campaign(s) promote investing, savings, or premium wealth tiers.`,
          personaImpact: "investor_affluent_pct",
          evidenceRef: "campaigns:intent_mix",
        });
      }
      if (bonusHits > 0) {
        personaScores.occasional_edge_pct += Math.min(12, bonusHits * 5);
        segmentSignals.push({
          signalType: "campaign_intent",
          label: "Welcome bonus / free front-door acquisition",
          detail: `${bonusHits} of ${brandCampaigns.length} campaign(s) lead with welcome bonuses or 0€ accounts, attracting secondary-account signups.`,
          personaImpact: "occasional_edge_pct",
          evidenceRef: "campaigns:intent_mix",
        });
      }
    }

    const latestMobileObs = brandObservations.find(
      (o) => o.capability === "mobile_app" && o.status === "ok",
    );
    if (latestMobileObs) {
      const mobileVal = readJsonb<Partial<MobileAppValue>>(
        latestMobileObs.typedValueJson,
        {},
      );
      const ios = mobileVal.iosApp;
      const play = mobileVal.googlePlayLinkDetected;
      if (ios || play) {
        corroboratingFamilies++;
        const ratingCount = ios?.ratingCount ?? 0;
        const rating = ios?.rating ?? null;
        if (ratingCount >= 50_000) {
          personaScores.everyday_digital_pct += 10;
        } else if (ratingCount >= 5_000) {
          personaScores.everyday_digital_pct += 5;
        }
        segmentSignals.push({
          signalType: "mobile_app",
          label: "Mobile-first app adoption signal",
          detail: ios
            ? `iOS app "${ios.trackName}" rated ${rating ?? "n/a"}/5 across ${ratingCount.toLocaleString("en-US")} ratings${play ? ` (+ Android ${play.packageId})` : ""}.`
            : `Google Play app detected (${play?.packageId}).`,
          personaImpact: "everyday_digital_pct",
          evidenceRef: `observation:${latestMobileObs.id}`,
        });
        if (ios?.storeUrl) {
          addCitation({
            label: `Apple App Store (${ios.trackName})`,
            url: ios.storeUrl,
            capturedAt: formatIso(latestMobileObs.fetchedAt),
            evidenceRef: `observation:${latestMobileObs.id}`,
          });
        }
        if (play?.url) {
          addCitation({
            label: `Google Play (${play.packageId})`,
            url: play.url,
            capturedAt: formatIso(latestMobileObs.fetchedAt),
            evidenceRef: `observation:${latestMobileObs.id}`,
          });
        }
      }
    }

    if (brandOffers.length > 0 || brandSchedules.length > 0) {
      corroboratingFamilies++;
      const combinedOfferTexts = [
        ...brandOffers.map((o) =>
          normalizeTextForKeywords(
            `${o.title} ${o.category} ${o.priceSummary} ${o.conditions} ${o.welcomeBonus} ${o.targetInsight}`,
          ),
        ),
        ...brandSchedules.map((s) =>
          normalizeTextForKeywords(
            `${s.offerName} ${s.frontDoorHook} ${s.monetizationNote}`,
          ),
        ),
      ];

      const hasTravelTier =
        combinedOfferTexts.some((t) => TRAVEL_RE.test(t)) ||
        brandSchedules.some((s) => s.fxPaymentPct === 0);
      const hasAffluentTier =
        combinedOfferTexts.some((t) => INVESTOR_RE.test(t)) ||
        brandSchedules.some((s) => (s.monthlySubscriptionEur ?? 0) >= 9);
      const hasFreeBonusTier =
        combinedOfferTexts.some((t) => BONUS_EDGE_RE.test(t)) ||
        brandSchedules.some(
          (s) =>
            (s.monthlySubscriptionEur === 0 ||
              s.monthlySubscriptionEur === null) &&
            (s.inactivityFeeMonthEur ?? 0) > 0,
        );

      if (hasTravelTier) {
        personaScores.frequent_traveler_pct += 8;
        segmentSignals.push({
          signalType: "offer_tier",
          label: "Zero-FX / travel card tier in offer lineup",
          detail:
            "Offer catalog or fee schedule includes 0% FX or travel-oriented card benefits.",
          personaImpact: "frequent_traveler_pct",
          evidenceRef: "offers:brand_tiers",
        });
      }
      if (hasAffluentTier) {
        personaScores.investor_affluent_pct += 8;
        segmentSignals.push({
          signalType: "offer_tier",
          label: "Premium / wealth tier in offer lineup",
          detail:
            "Offer catalog includes premium paid metal/wealth/investing products.",
          personaImpact: "investor_affluent_pct",
          evidenceRef: "offers:brand_tiers",
        });
      }
      if (hasFreeBonusTier) {
        personaScores.occasional_edge_pct += 6;
        segmentSignals.push({
          signalType: "offer_tier",
          label: "Free entry / bonus-driven tier structure",
          detail:
            "Free entry tier or welcome-bonus positioning tends to draw multi-banked / occasional users.",
          personaImpact: "occasional_edge_pct",
          evidenceRef: "offers:brand_tiers",
        });
      }

      for (const o of brandOffers) {
        if (o.sourceUrl) {
          addCitation({
            label: `Offer: ${o.title}`,
            url: o.sourceUrl,
            capturedAt: formatIso(o.updatedAt),
            evidenceRef: `offer:${o.id}`,
          });
        }
      }
    }

    let hqCity: string | null = options.sireneRegionalOverride?.hqCity ?? null;
    let hqPostalCode: string | null =
      options.sireneRegionalOverride?.hqPostalCode ?? null;
    let openEstablishments: number | null =
      options.sireneRegionalOverride?.openEstablishments ?? null;

    const latestCompanyObs = brandObservations.find(
      (o) => o.capability === "company_identity" && o.status === "ok",
    );
    if (latestCompanyObs) {
      const compVal = readJsonb<Partial<CompanyIdentityValue>>(
        latestCompanyObs.typedValueJson,
        {},
      );
      if (compVal.match) {
        corroboratingFamilies++;
        hqCity = hqCity ?? compVal.match.hqCity ?? null;
        hqPostalCode = hqPostalCode ?? compVal.match.hqPostalCode ?? null;
        openEstablishments =
          openEstablishments ?? compVal.match.openEstablishments ?? null;

        if ((openEstablishments ?? 0) >= 50) {
          personaScores.investor_affluent_pct += 6;
        }
        segmentSignals.push({
          signalType: "sirene_regional",
          label: "SIRENE French legal entity & footprint",
          detail: `HQ: ${hqCity || "n/a"}${hqPostalCode ? ` (${hqPostalCode})` : ""}; open establishments: ${openEstablishments ?? "n/a"}.`,
          evidenceRef: `observation:${latestCompanyObs.id}`,
        });
        if (compVal.match.siren) {
          addCitation({
            label: `Annuaire des Entreprises (SIREN ${compVal.match.siren})`,
            url: `https://annuaire-entreprises.data.gouv.fr/entreprise/${encodeURIComponent(compVal.match.siren)}`,
            capturedAt: formatIso(latestCompanyObs.fetchedAt),
            evidenceRef: `observation:${latestCompanyObs.id}`,
          });
        }
      }
    } else if (options.sireneRegionalOverride) {
      corroboratingFamilies++;
      segmentSignals.push({
        signalType: "sirene_regional",
        label: "Regional SIRENE footprint input",
        detail: `HQ: ${hqCity || "n/a"}${hqPostalCode ? ` (${hqPostalCode})` : ""}; open establishments: ${openEstablishments ?? "n/a"}.`,
        evidenceRef: "sirene:regional_input",
      });
    }

    const locations: ClientPoolGeoLocation[] = [];
    const totalLocWeight = [...locationWeights.values()].reduce(
      (s, v) => s + v,
      0,
    );
    if (totalLocWeight > 0) {
      const entries = [...locationWeights.entries()].sort(
        (a, b) => b[1] - a[1],
      );
      for (const [name, weight] of entries.slice(0, 15)) {
        locations.push({
          name,
          reachWeightPct: Math.round((weight / totalLocWeight) * 100),
          source: "eu_dsa_ad_targeting",
        });
      }
    }
    if (options.sireneRegionalOverride?.regions?.length) {
      for (const region of options.sireneRegionalOverride.regions) {
        if (
          region.trim() &&
          !locations.some(
            (l) => l.name.toLowerCase() === region.trim().toLowerCase(),
          )
        ) {
          locations.push({
            name: region.trim().slice(0, 80),
            reachWeightPct: locations.length === 0 ? 100 : 0,
            source: "sirene_regional",
          });
        }
      }
    }
    if (locations.length === 0) {
      locations.push({
        name:
          project.country.toUpperCase() === "FR" ? "France" : project.country,
        reachWeightPct: 100,
        source: "project_country_default",
      });
    }

    let confidence: ClientPoolConfidence;
    if (totalObservedEuReach === 0 && euAds.length === 0) {
      confidence = "low";
    } else if (
      (totalObservedEuReach >= 5_000 ||
        (euAds.length >= 2 && ageBreakdown.length >= 2)) &&
      corroboratingFamilies >= 2
    ) {
      confidence = "high";
    } else {
      confidence = "medium";
    }

    if (citations.length === 0) {
      addCitation({
        label: `${lockedBrand.name} Official Domain`,
        url: `https://${lockedBrand.domain}/`,
        capturedAt: nowIso,
        evidenceRef: `brand:${lockedBrand.id}`,
      });
    }

    const acquisitionDemographics: ClientPoolAcquisitionDemographics = {
      poolLabel: "Active Acquisition Pool",
      methodologyNote:
        confidence === "low"
          ? `${ACTIVE_ACQUISITION_POOL_METHODOLOGY} Low confidence: no EU DSA ad reach has been enriched for this brand yet.`
          : ACTIVE_ACQUISITION_POOL_METHODOLOGY,
      totalObservedEuReach,
      enrichedAdsCount: euAds.length,
      malePct,
      femalePct,
      unknownPct,
      topAgeRange,
      topAgePct,
      ageBreakdown,
    };

    const geoDistribution: ClientPoolGeoDistribution = {
      primaryCountry: project.country.toUpperCase(),
      locations,
      hqCity,
      hqPostalCode,
      openEstablishments,
    };

    const personaMix = normalizePersonaMix(personaScores);

    let saved: typeof clientPoolEstimates.$inferSelect | undefined;
    if (existingRow) {
      const [updated] = await tx
        .update(clientPoolEstimates)
        .set({
          confidence,
          acquisitionDemographicsJson:
            acquisitionDemographics as unknown as Record<string, unknown>,
          geoDistributionJson: geoDistribution as unknown as Record<
            string,
            unknown
          >,
          segmentSignalsJson: segmentSignals,
          personaMixJson: personaMix as unknown as Record<string, unknown>,
          citationsJson: citations,
          revision: sql`${clientPoolEstimates.revision} + 1`,
          computedAt: now,
          updatedAt: now,
        })
        .where(
          and(
            eq(clientPoolEstimates.id, existingRow.id),
            eq(clientPoolEstimates.humanLocked, false),
            eq(clientPoolEstimates.revision, existingRow.revision),
          ),
        )
        .returning();
      saved = updated;
    } else {
      const [inserted] = await tx
        .insert(clientPoolEstimates)
        .values({
          id: crypto.randomUUID(),
          projectId,
          brandId,
          confidence,
          acquisitionDemographicsJson:
            acquisitionDemographics as unknown as Record<string, unknown>,
          geoDistributionJson: geoDistribution as unknown as Record<
            string,
            unknown
          >,
          segmentSignalsJson: segmentSignals,
          personaMixJson: personaMix as unknown as Record<string, unknown>,
          humanLocked: false,
          createdBy: "human",
          citationsJson: citations,
          revision: 1,
          computedAt: now,
          updatedAt: now,
        })
        .returning();
      saved = inserted;
    }

    if (!saved) return null;

    return {
      skipped: false,
      reason: null,
      estimate: hydrateClientPoolRow(saved, project.country),
    };
  });
}
