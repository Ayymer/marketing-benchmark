import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/index.js";
import { readJsonb, toCanonicalUtcMsIso } from "../db/index.js";
import {
  brandingDrafts,
  offers,
  projectBrands,
  projects,
} from "../db/schema/index.js";
import type { MediaCachePort } from "../ports/index.js";
import { RevisionConflictError } from "../ports/index.js";
import type { CampaignRecord } from "../shared/campaign-insights.js";
import type {
  AgentCampaignSummaryItem,
  AgentProjectBrandSummary,
  AgentProjectSummary,
  AgentProjectsResponse,
  AgentScope,
  CreateExternalCommsInput,
  CreateSecurityIncidentInput,
  ExternalCommsItemRecord,
  LibraryCitation,
  SecurityIncidentItemRecord,
} from "../shared/libraries-types.js";
import type {
  CcsfFeeFields,
  ClientPoolEstimateRecord,
  FeeScheduleRecord,
  TarifPdfWatchRecord,
  UpdateClientPoolInput,
} from "../shared/tarifs-types.js";
import type { BrandOverrides } from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import {
  sanitizeAgentOutput,
  stripSensitiveParamsFromUrl,
} from "./agent-sanitizer.js";
import {
  type BrandEvidenceBundle,
  type BrandingDraftCitation,
  type BrandingDraftInput,
  type BrandingDraftRecord,
  buildBrandEvidenceBundle,
  createBrandingDraftProposal,
} from "./branding-evidence-service.js";
import {
  type BrandActivationDraftInput,
  ingestBrandActivations,
  listBrandCampaigns,
} from "./campaigns-service.js";
import {
  computeClientPoolSnapshotFingerprint,
  getClientPoolEstimate,
  updateClientPoolEstimate,
} from "./client-pool-service.js";
import {
  createExternalCommsItem,
  createSecurityIncidentItem,
  LibraryValidationError,
  listExternalCommsItems,
  listSecurityIncidentItems,
  normalizeOptionalHttpUrl,
  updateExternalCommsItem,
  updateSecurityIncidentItem,
  validateLibraryCitations,
} from "./libraries-service.js";
import {
  createBrandOffer,
  listBrandOffers,
  listProjectPriceChart,
  type OfferRecord,
  type PriceChartItemRecord,
} from "./offers-service.js";
import {
  computeTarifsSnapshotFingerprint,
  createFeeSchedule,
  listProjectFeeSchedules,
  listTarifPdfWatches,
  updateFeeSchedule,
} from "./tarifs-service.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedBrand,
  getScopedProject,
} from "./workspace-scope.js";

/**
 * Verified caller authentication context passed down from the auth/session or
 * PAT verification middleware. Services NEVER fall back to spoofable client
 * actor strings.
 */
export interface AgentAuthContext {
  workspaceId: string;
  actor: "human" | "agent";
  /**
   * Verified scopes granted to an agent PAT.
   * - Standard draft targets require `"agent:draft"`.
   * - Direct unlocked B4 `tarif` / `client_pool` writes require explicit
   *   `"agent:write_unlocked_tarif"` (Rev 2.1 §5.3).
   */
  scopes?: readonly AgentScope[];
}

export class AgentHubError extends Error {
  public readonly code:
    | "INVALID_INPUT"
    | "INVALID_URL"
    | "MISSING_CITATION"
    | "HUMAN_LOCKED"
    | "STALE_DRAFT"
    | "NOT_FOUND"
    | "FORBIDDEN_SCOPE";
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: AgentHubError["code"],
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AgentHubError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function parseAliases(raw: unknown): string[] {
  const parsed = readJsonb<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
    .map((v) => v.trim().slice(0, 120))
    .slice(0, 30);
}

function assertValidAuthContext(auth: AgentAuthContext): void {
  if (
    !auth ||
    typeof auth !== "object" ||
    (auth.actor !== "human" && auth.actor !== "agent")
  ) {
    throw new AgentHubError(
      "INVALID_INPUT",
      'Invalid or missing verified actor in auth context (must be "human" or "agent").',
      400,
    );
  }
}

function assertAgentScope(
  auth: AgentAuthContext,
  requiredScope: AgentScope,
  target: string,
): void {
  assertValidAuthContext(auth);
  if (auth.actor !== "agent") return;
  if (!Array.isArray(auth.scopes) || !auth.scopes.includes(requiredScope)) {
    throw new AgentHubError(
      "FORBIDDEN_SCOPE",
      requiredScope === "agent:write_unlocked_tarif"
        ? `Direct agent writes to unlocked "${target}" records require explicit "${requiredScope}" scope (standard "agent:draft" tokens may only submit reviewable drafts).`
        : `Agent token is missing required scope "${requiredScope}" for target "${target}".`,
      403,
      { requiredScope, target },
    );
  }
}

const FORBIDDEN_AGENT_TARIF_KEYS = [
  "brandId",
  "isMarketBenchmark",
  "humanLocked",
  "syncKey",
  "sourceType",
  "createdBy",
] as const;

const ALLOWED_AGENT_TARIF_KEYS = [
  "monthlySubscriptionEur",
  "annualAccountFeeEur",
  "annualCardFeeEur",
  "inactivityFeeMonthEur",
  "freeEurAtmUnlimited",
  "freeEurAtmCountMonth",
  "freeEurAtmAmountMonthEur",
  "paidAtmFeeEur",
  "paidAtmFeePct",
  "fxPaymentPct",
  "fxPaymentFixedEur",
  "fxWithdrawalPct",
  "fxWithdrawalFixedEur",
  "interventionCommissionEur",
  "sepaRejectFeeEur",
  "overdraftRateTaegPct",
  "bankName",
  "offerName",
  "effectiveDate",
  "sourcePdfUrl",
  "sourcePdfSha256",
  "linkedOfferId",
  "frontDoorHook",
  "revenueLevers",
  "monetizationNote",
] as const;

function pickAllowlistedAgentTarifFields(
  payload: AgentTarifDraftPayload,
): Omit<
  AgentTarifDraftPayload,
  "baseSnapshotFingerprint" | "baseUpdatedAt" | "expectedRevision"
> {
  const raw = payload as Record<string, unknown>;
  for (const forbidden of FORBIDDEN_AGENT_TARIF_KEYS) {
    if (Object.hasOwn(raw, forbidden) && raw[forbidden] !== undefined) {
      throw new AgentHubError(
        "INVALID_INPUT",
        `Agent tarif payload cannot specify protected property "${forbidden}".`,
        400,
        { field: forbidden },
      );
    }
  }

  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_AGENT_TARIF_KEYS) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }
  return out as Omit<
    AgentTarifDraftPayload,
    "baseSnapshotFingerprint" | "baseUpdatedAt" | "expectedRevision"
  >;
}

const ALLOWED_AGENT_CLIENT_POOL_KEYS = [
  "confidence",
  "acquisitionDemographics",
  "geoDistribution",
  "segmentSignals",
  "personaMix",
] as const;

function pickAllowlistedAgentClientPoolFields(
  payload: AgentClientPoolDraftPayload,
): Omit<
  AgentClientPoolDraftPayload,
  | "baseSnapshotFingerprint"
  | "baseUpdatedAt"
  | "expectedRevision"
  | "expectedUpdatedAt"
> {
  const raw = payload as Record<string, unknown>;
  for (const forbidden of ["humanLocked", "brandId", "createdBy"] as const) {
    if (Object.hasOwn(raw, forbidden) && raw[forbidden] !== undefined) {
      throw new AgentHubError(
        "INVALID_INPUT",
        `Agent client_pool payload cannot specify protected property "${forbidden}".`,
        400,
        { field: forbidden },
      );
    }
  }
  const out: Record<string, unknown> = {};
  for (const key of ALLOWED_AGENT_CLIENT_POOL_KEYS) {
    if (Object.hasOwn(raw, key) && raw[key] !== undefined) {
      out[key] = raw[key];
    }
  }
  return out as Omit<
    AgentClientPoolDraftPayload,
    | "baseSnapshotFingerprint"
    | "baseUpdatedAt"
    | "expectedRevision"
    | "expectedUpdatedAt"
  >;
}

/* =========================================================================
 * GET /api/agent/projects
 * ========================================================================= */

export async function listAgentProjects(
  db: AppDbOrTx,
  workspaceId: string,
): Promise<AgentProjectsResponse> {
  const wsId = assertWorkspaceId(workspaceId);

  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.workspaceId, wsId))
    .orderBy(desc(projects.updatedAt), asc(projects.name));

  const projectIds = projectRows.map((p) => p.id);
  const brandRows =
    projectIds.length > 0
      ? await db
          .select()
          .from(projectBrands)
          .where(inArray(projectBrands.projectId, projectIds))
          .orderBy(asc(projectBrands.position), asc(projectBrands.name))
      : [];

  const brandsByProject = new Map<string, AgentProjectBrandSummary[]>();
  for (const b of brandRows) {
    const overrides = readJsonb<BrandOverrides>(b.overridesJson, {});
    const effectiveStartUrl =
      sanitizeHttpUrl(overrides.entryUrl?.trim()) || `https://${b.domain}/`;
    const list = brandsByProject.get(b.projectId) || [];
    list.push({
      id: b.id,
      name: b.name,
      domain: b.domain,
      position: b.position,
      aliases: parseAliases(b.aliasesJson),
      effectiveStartUrl,
    });
    brandsByProject.set(b.projectId, list);
  }

  const items: AgentProjectSummary[] = projectRows.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    country: p.country,
    presetId: p.presetId,
    createdAt: formatIso(p.createdAt),
    updatedAt: formatIso(p.updatedAt),
    brands: brandsByProject.get(p.id) || [],
  }));

  return sanitizeAgentOutput({
    schemaVersion: "1.0.0",
    generatedAt: toCanonicalUtcMsIso(new Date()),
    projects: items,
  });
}

/* =========================================================================
 * GET /api/agent/projects/[id]/brands/[brandId]/context
 * ========================================================================= */

export interface AgentBrandContextBundle {
  schemaVersion: "1.0.0";
  generatedAt: string;
  project: {
    id: string;
    name: string;
    description: string;
    country: string;
    presetId: string | null;
  };
  brand: {
    id: string;
    projectId: string;
    name: string;
    domain: string;
    country: string;
    aliases: string[];
    effectiveStartUrl: string;
  };
  branding: {
    snapshotFingerprint: string;
    profile: BrandEvidenceBundle["currentProfile"];
    evidenceTimestamps: BrandEvidenceBundle["evidenceTimestamps"];
    homepageMessaging: BrandEvidenceBundle["evidence"]["homepageMessaging"];
    activeAds: BrandEvidenceBundle["evidence"]["activeAds"];
    manualCaptures: BrandEvidenceBundle["evidence"]["manualCaptures"];
    searchSnippets: BrandEvidenceBundle["evidence"]["searchSnippets"];
    promoThemePilot: BrandEvidenceBundle["evidence"]["promoThemePilot"];
    pendingDraftsCount: number;
    evidenceIndex: BrandEvidenceBundle["evidenceIndex"];
  };
  offers: {
    items: OfferRecord[];
    priceChart: PriceChartItemRecord[];
  };
  campaignsSummary: {
    totalCampaigns: number;
    activeCount: number;
    draftCount: number;
    pausedCount: number;
    endedCount: number;
    totalAdsCount: number;
    campaigns: AgentCampaignSummaryItem[];
  };
  externalComms: {
    counts: {
      total: number;
      draft: number;
      published: number;
      archived: number;
      humanLocked: number;
    };
    items: ExternalCommsItemRecord[];
  };
  securityIncidents: {
    counts: {
      total: number;
      draft: number;
      published: number;
      archived: number;
      humanLocked: number;
      bySeverity: {
        low: number;
        medium: number;
        high: number;
        critical: number;
      };
    };
    items: SecurityIncidentItemRecord[];
  };
  tarifs: {
    snapshotFingerprint: string;
    schedules: FeeScheduleRecord[];
    pdfWatches: TarifPdfWatchRecord[];
  };
  clientPool: {
    snapshotFingerprint: string;
    estimate: ClientPoolEstimateRecord | null;
  };
}

export async function buildAgentBrandContext(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<AgentBrandContextBundle | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const project = await getScopedProject(db, wsId, projectId);
  if (!project) return null;

  const scopedBrand = await getScopedBrand(db, wsId, projectId, brandId);
  if (!scopedBrand) return null;
  const brand = scopedBrand.brand;

  const brandingBundle = await buildBrandEvidenceBundle(
    db,
    wsId,
    projectId,
    brandId,
  );
  if (!brandingBundle) return null;

  const [
    pendingDraftRows,
    brandOffers,
    brandPriceChart,
    brandCampaigns,
    extCommsItems,
    secIncidentItems,
    brandFeeSchedules,
    brandPdfWatches,
    brandClientPool,
  ] = await Promise.all([
    db
      .select({ id: brandingDrafts.id })
      .from(brandingDrafts)
      .where(
        and(
          eq(brandingDrafts.projectId, projectId),
          eq(brandingDrafts.brandId, brandId),
          eq(brandingDrafts.status, "pending"),
        ),
      ),
    listBrandOffers(db, wsId, projectId, brandId),
    listProjectPriceChart(db, wsId, projectId, { brandId }),
    listBrandCampaigns(db, wsId, projectId, brandId),
    listExternalCommsItems(db, wsId, projectId, brandId, {}),
    listSecurityIncidentItems(db, wsId, projectId, brandId, {}),
    listProjectFeeSchedules(db, wsId, projectId, { brandId }),
    listTarifPdfWatches(db, wsId, projectId, brandId),
    getClientPoolEstimate(db, wsId, projectId, brandId),
  ]);

  const safeOffers = (brandOffers || []).map((o) => ({
    ...o,
    sourceUrl: sanitizeHttpUrl(o.sourceUrl),
  }));
  const safePriceChart = (brandPriceChart || []).map((p) => ({
    ...p,
    sourceUrl: sanitizeHttpUrl(p.sourceUrl),
  }));

  const campaignsList = brandCampaigns || [];
  const compactCampaigns: AgentCampaignSummaryItem[] = campaignsList.map(
    (c) => ({
      id: c.id,
      name: c.name,
      status: c.status,
      objective: c.objective,
      targetAudience: c.targetAudience,
      keyMessage: c.keyMessage,
      ctaText: c.ctaText,
      landingUrl: sanitizeHttpUrl(c.landingUrl),
      startDate: c.startDate,
      endDate: c.endDate,
      estimatedReach: c.estimatedReach,
      sourceType: c.sourceType,
      channel: c.channel,
      country: c.country,
      format: c.format,
      theme: c.theme,
      targetSegment: c.targetSegment,
      provenance: c.provenance,
      confidenceScore: c.confidenceScore,
      adCount: c.ads.length,
      lockedFields: c.lockedFields,
      linkedOffers: c.linkedOffers,
      revision: c.revision,
      updatedAt: c.updatedAt,
    }),
  );

  const campaignsSummary = {
    totalCampaigns: compactCampaigns.length,
    activeCount: compactCampaigns.filter((c) => c.status === "active").length,
    draftCount: compactCampaigns.filter((c) => c.status === "draft").length,
    pausedCount: compactCampaigns.filter((c) => c.status === "paused").length,
    endedCount: compactCampaigns.filter((c) => c.status === "ended").length,
    totalAdsCount: compactCampaigns.reduce((sum, c) => sum + c.adCount, 0),
    campaigns: compactCampaigns,
  };

  const sanitizeOptionalUrl = (
    url: string | null | undefined,
  ): string | null => {
    const safe = sanitizeHttpUrl(url);
    return safe ? stripSensitiveParamsFromUrl(safe) : null;
  };
  const sanitizeCitationsList = <T extends { url: string }>(list: T[]): T[] =>
    list.map((c) => ({
      ...c,
      url: sanitizeOptionalUrl(c.url) || stripSensitiveParamsFromUrl(c.url),
    }));

  const extItems = (extCommsItems || []).map((item) => ({
    ...item,
    sourceUrl: sanitizeOptionalUrl(item.sourceUrl),
    citations: sanitizeCitationsList(item.citations),
  }));
  const secItems = (secIncidentItems || []).map((item) => ({
    ...item,
    sourceUrl: sanitizeOptionalUrl(item.sourceUrl),
    citations: sanitizeCitationsList(item.citations),
  }));
  const tarifSchedules = (brandFeeSchedules || []).map((sched) => ({
    ...sched,
    sourcePdfUrl: sanitizeOptionalUrl(sched.sourcePdfUrl),
    citations: sanitizeCitationsList(sched.citations),
  }));
  const tarifWatches = (brandPdfWatches || []).map((w) => ({
    ...w,
    pdfUrl:
      sanitizeOptionalUrl(w.pdfUrl) || stripSensitiveParamsFromUrl(w.pdfUrl),
  }));
  const clientPoolEstimate = brandClientPool.estimate
    ? {
        ...brandClientPool.estimate,
        citations: sanitizeCitationsList(brandClientPool.estimate.citations),
      }
    : null;

  const bundle: AgentBrandContextBundle = {
    schemaVersion: "1.0.0",
    generatedAt: toCanonicalUtcMsIso(new Date()),
    project: {
      id: project.id,
      name: project.name,
      description: project.description,
      country: project.country,
      presetId: project.presetId,
    },
    brand: {
      id: brand.id,
      projectId: project.id,
      name: brand.name,
      domain: brand.domain,
      country: project.country,
      aliases: parseAliases(brand.aliasesJson),
      effectiveStartUrl: brandingBundle.brand.effectiveStartUrl,
    },
    branding: {
      snapshotFingerprint: brandingBundle.snapshotFingerprint,
      profile: brandingBundle.currentProfile,
      evidenceTimestamps: brandingBundle.evidenceTimestamps,
      homepageMessaging: brandingBundle.evidence.homepageMessaging,
      activeAds: brandingBundle.evidence.activeAds,
      manualCaptures: brandingBundle.evidence.manualCaptures,
      searchSnippets: brandingBundle.evidence.searchSnippets,
      promoThemePilot: brandingBundle.evidence.promoThemePilot,
      pendingDraftsCount: pendingDraftRows.length,
      evidenceIndex: brandingBundle.evidenceIndex,
    },
    offers: {
      items: safeOffers,
      priceChart: safePriceChart,
    },
    campaignsSummary,
    externalComms: {
      counts: {
        total: extItems.length,
        draft: extItems.filter((i) => i.status === "draft").length,
        published: extItems.filter((i) => i.status === "published").length,
        archived: extItems.filter((i) => i.status === "archived").length,
        humanLocked: extItems.filter((i) => i.humanLocked).length,
      },
      items: extItems,
    },
    securityIncidents: {
      counts: {
        total: secItems.length,
        draft: secItems.filter((i) => i.status === "draft").length,
        published: secItems.filter((i) => i.status === "published").length,
        archived: secItems.filter((i) => i.status === "archived").length,
        humanLocked: secItems.filter((i) => i.humanLocked).length,
        bySeverity: {
          low: secItems.filter((i) => i.severity === "low").length,
          medium: secItems.filter((i) => i.severity === "medium").length,
          high: secItems.filter((i) => i.severity === "high").length,
          critical: secItems.filter((i) => i.severity === "critical").length,
        },
      },
      items: secItems,
    },
    tarifs: {
      snapshotFingerprint: computeTarifsSnapshotFingerprint(tarifSchedules),
      schedules: tarifSchedules,
      pdfWatches: tarifWatches,
    },
    clientPool: {
      snapshotFingerprint:
        computeClientPoolSnapshotFingerprint(clientPoolEstimate),
      estimate: clientPoolEstimate,
    },
  };

  return sanitizeAgentOutput(bundle);
}

/* =========================================================================
 * POST /api/agent/projects/[id]/brands/[brandId]/drafts
 * ========================================================================= */

export interface AgentOfferDraftPayload {
  title?: string;
  category?: string;
  priceSummary?: string;
  conditions?: string;
  welcomeBonus?: string;
  targetInsight?: string;
  sourceUrl?: string | null;
  expectedRevision?: number;
}

export interface AgentTarifDraftPayload extends Partial<CcsfFeeFields> {
  bankName?: string;
  offerName?: string;
  effectiveDate?: string | null;
  sourcePdfUrl?: string | null;
  sourcePdfSha256?: string | null;
  linkedOfferId?: string | null;
  frontDoorHook?: string;
  revenueLevers?: string[];
  monetizationNote?: string;
  baseSnapshotFingerprint?: string;
  baseUpdatedAt?: string;
  expectedRevision?: number;
}

export interface AgentClientPoolDraftPayload
  extends Omit<
    UpdateClientPoolInput,
    "humanLocked" | "citations" | "expectedSnapshotFingerprint"
  > {
  baseSnapshotFingerprint?: string;
  baseUpdatedAt?: string;
}

export type UnifiedAgentDraftInput =
  | {
      target: "external_comms";
      sourceAgent?: string;
      itemId?: string;
      payload: Omit<
        CreateExternalCommsInput,
        "title" | "status" | "humanLocked" | "createdBy" | "citations"
      > & { title?: string; expectedRevision?: number };
      citations?: LibraryCitation[];
    }
  | {
      target: "security_incidents";
      sourceAgent?: string;
      itemId?: string;
      payload: Omit<
        CreateSecurityIncidentInput,
        "title" | "status" | "humanLocked" | "createdBy" | "citations"
      > & { title?: string; expectedRevision?: number };
      citations?: LibraryCitation[];
    }
  | {
      target: "offer";
      sourceAgent?: string;
      offerId?: string;
      payload: AgentOfferDraftPayload;
      citations?: LibraryCitation[];
    }
  | {
      target: "branding";
      sourceAgent?: string;
      payload: Omit<BrandingDraftInput, "citations" | "sourceAgent">;
      citations?: BrandingDraftCitation[];
    }
  | {
      target: "brand_activation";
      sourceAgent?: string;
      campaignId?: string;
      payload: Omit<
        BrandActivationDraftInput,
        "sourceCitations" | "campaignId"
      >;
      citations?: LibraryCitation[];
    }
  | {
      target: "tarif";
      sourceAgent?: string;
      scheduleId?: string;
      payload: AgentTarifDraftPayload;
      citations?: LibraryCitation[];
    }
  | {
      target: "client_pool";
      sourceAgent?: string;
      payload: AgentClientPoolDraftPayload;
      citations?: LibraryCitation[];
    };

export type UnifiedAgentDraftResult =
  | {
      target: "external_comms";
      action: "created" | "updated";
      draft: ExternalCommsItemRecord;
    }
  | {
      target: "security_incidents";
      action: "created" | "updated";
      draft: SecurityIncidentItemRecord;
    }
  | {
      target: "offer";
      action: "created" | "updated";
      draft: OfferRecord;
      citations: LibraryCitation[];
    }
  | {
      target: "branding";
      action: "created";
      draft: BrandingDraftRecord;
    }
  | {
      target: "brand_activation";
      action: "created" | "updated";
      draft: CampaignRecord;
      citations: LibraryCitation[];
    }
  | {
      target: "tarif";
      action: "created" | "updated";
      draft: FeeScheduleRecord;
      citations: LibraryCitation[];
    }
  | {
      target: "client_pool";
      action: "created" | "updated";
      draft: ClientPoolEstimateRecord;
      citations: LibraryCitation[];
    };

export interface SubmitAgentDraftOptions {
  /**
   * Optional media cache port — intentionally NOT invoked on `brand_activation`
   * submissions because agent activation drafts enforce `autoCacheMedia: false`
   * to close indirect PAT media-fetch bypasses (Rev 2.1 §5.3).
   */
  mediaCache?: MediaCachePort;
}

export async function submitAgentDraft(
  db: AppDb,
  auth: AgentAuthContext,
  projectId: string,
  brandId: string,
  input: UnifiedAgentDraftInput,
  options: SubmitAgentDraftOptions = {},
): Promise<UnifiedAgentDraftResult | null> {
  const wsId = assertWorkspaceId(auth.workspaceId);
  const scoped = await getScopedBrand(db, wsId, projectId, brandId);
  if (!scoped) return null;
  const brandRecord = scoped.brand;

  // Rev 2.1 §5.3: explicit scope gate (fail-closed for agent PATs)
  if (input.target === "tarif" || input.target === "client_pool") {
    assertAgentScope(auth, "agent:write_unlocked_tarif", input.target);
  } else {
    assertAgentScope(auth, "agent:draft", input.target);
  }

  // Always enforce agent-draft semantics on downstream services even when a
  // human exercises the unified draft endpoint, so draft/lock guarantees hold.
  const effectiveWriteActor = "agent" as const;

  if (input.target === "external_comms") {
    const citations = validateLibraryCitations(input.citations, {
      required: true,
    });
    if (input.itemId) {
      const updated = await updateExternalCommsItem(
        db,
        wsId,
        projectId,
        brandId,
        input.itemId,
        {
          ...(input.payload.title !== undefined
            ? { title: input.payload.title }
            : {}),
          ...(input.payload.category !== undefined
            ? { category: input.payload.category }
            : {}),
          ...(input.payload.summary !== undefined
            ? { summary: input.payload.summary }
            : {}),
          ...(input.payload.sourceUrl !== undefined
            ? { sourceUrl: input.payload.sourceUrl }
            : {}),
          ...(input.payload.publishedAt !== undefined
            ? { publishedAt: input.payload.publishedAt }
            : {}),
          ...(input.payload.sentiment !== undefined
            ? { sentiment: input.payload.sentiment }
            : {}),
          ...(input.payload.expectedRevision !== undefined
            ? { expectedRevision: input.payload.expectedRevision }
            : {}),
          citations,
        },
        { actor: effectiveWriteActor },
      );
      if (!updated) {
        throw new AgentHubError(
          "NOT_FOUND",
          "External comms item not found.",
          404,
        );
      }
      return sanitizeAgentOutput({
        target: "external_comms",
        action: "updated",
        draft: updated,
      });
    }

    const created = await createExternalCommsItem(
      db,
      wsId,
      projectId,
      brandId,
      {
        title: String(input.payload.title || ""),
        category: input.payload.category,
        summary: input.payload.summary,
        sourceUrl: input.payload.sourceUrl,
        publishedAt: input.payload.publishedAt,
        sentiment: input.payload.sentiment,
        citations,
        createdBy: "agent",
      },
      { actor: effectiveWriteActor },
    );
    if (!created) return null;
    return sanitizeAgentOutput({
      target: "external_comms",
      action: "created",
      draft: created,
    });
  }

  if (input.target === "security_incidents") {
    const citations = validateLibraryCitations(input.citations, {
      required: true,
    });
    if (input.itemId) {
      const updated = await updateSecurityIncidentItem(
        db,
        wsId,
        projectId,
        brandId,
        input.itemId,
        {
          ...(input.payload.title !== undefined
            ? { title: input.payload.title }
            : {}),
          ...(input.payload.category !== undefined
            ? { category: input.payload.category }
            : {}),
          ...(input.payload.severity !== undefined
            ? { severity: input.payload.severity }
            : {}),
          ...(input.payload.summary !== undefined
            ? { summary: input.payload.summary }
            : {}),
          ...(input.payload.sourceUrl !== undefined
            ? { sourceUrl: input.payload.sourceUrl }
            : {}),
          ...(input.payload.occurredAt !== undefined
            ? { occurredAt: input.payload.occurredAt }
            : {}),
          ...(input.payload.expectedRevision !== undefined
            ? { expectedRevision: input.payload.expectedRevision }
            : {}),
          citations,
        },
        { actor: effectiveWriteActor },
      );
      if (!updated) {
        throw new AgentHubError(
          "NOT_FOUND",
          "Security incident item not found.",
          404,
        );
      }
      return sanitizeAgentOutput({
        target: "security_incidents",
        action: "updated",
        draft: updated,
      });
    }

    const created = await createSecurityIncidentItem(
      db,
      wsId,
      projectId,
      brandId,
      {
        title: String(input.payload.title || ""),
        category: input.payload.category,
        severity: input.payload.severity,
        summary: input.payload.summary,
        sourceUrl: input.payload.sourceUrl,
        occurredAt: input.payload.occurredAt,
        citations,
        createdBy: "agent",
      },
      { actor: effectiveWriteActor },
    );
    if (!created) return null;
    return sanitizeAgentOutput({
      target: "security_incidents",
      action: "created",
      draft: created,
    });
  }

  if (input.target === "offer") {
    const citations = validateLibraryCitations(input.citations, {
      required: true,
    });
    let explicitSourceUrl: string | null | undefined;
    if (input.payload.sourceUrl !== undefined) {
      try {
        explicitSourceUrl = normalizeOptionalHttpUrl(
          input.payload.sourceUrl,
          "Offer source URL",
        );
      } catch (err) {
        if (err instanceof LibraryValidationError) {
          throw new AgentHubError("INVALID_URL", err.message, 400);
        }
        throw err;
      }
    }

    if (input.offerId) {
      const targetOfferId = input.offerId;
      await db.transaction(async (tx) => {
        const existingRows = await tx
          .select()
          .from(offers)
          .where(
            and(
              eq(offers.id, targetOfferId),
              eq(offers.projectId, projectId),
              eq(offers.brandId, brandId),
            ),
          )
          .for("update")
          .limit(1);
        const existing = existingRows[0];
        if (!existing) {
          throw new AgentHubError("NOT_FOUND", "Offer not found.", 404);
        }
        if (existing.status !== "draft") {
          throw new AgentHubError(
            "HUMAN_LOCKED",
            `Agent draft rejected: offer "${existing.title}" is ${existing.status} and cannot be mutated directly. Create a new draft offer instead.`,
            409,
            { offerId: existing.id, status: existing.status },
          );
        }

        if (
          input.payload.expectedRevision !== undefined &&
          existing.revision !== input.payload.expectedRevision
        ) {
          throw new RevisionConflictError(
            `Offer revision conflict: expected ${input.payload.expectedRevision}, actual ${existing.revision}.`,
            {
              offerId: existing.id,
              expectedRevision: input.payload.expectedRevision,
              actualRevision: existing.revision,
            },
          );
        }

        const nextTitle =
          input.payload.title !== undefined
            ? String(input.payload.title).trim().slice(0, 160)
            : existing.title;
        if (!nextTitle) {
          throw new AgentHubError(
            "INVALID_INPUT",
            "Offer title cannot be empty.",
            400,
          );
        }

        const nextValues = {
          title: nextTitle,
          category:
            input.payload.category !== undefined
              ? String(input.payload.category).trim().slice(0, 80)
              : existing.category,
          priceSummary:
            input.payload.priceSummary !== undefined
              ? String(input.payload.priceSummary).trim().slice(0, 200)
              : existing.priceSummary,
          conditions:
            input.payload.conditions !== undefined
              ? String(input.payload.conditions).trim().slice(0, 1000)
              : existing.conditions,
          welcomeBonus:
            input.payload.welcomeBonus !== undefined
              ? String(input.payload.welcomeBonus).trim().slice(0, 200)
              : existing.welcomeBonus,
          targetInsight:
            input.payload.targetInsight !== undefined
              ? String(input.payload.targetInsight).trim().slice(0, 600)
              : existing.targetInsight,
          sourceUrl:
            explicitSourceUrl !== undefined
              ? explicitSourceUrl
              : existing.sourceUrl,
        };

        const lockedFields = readJsonb<string[]>(existing.lockedFieldsJson, []);
        const offerFieldKeys = [
          "title",
          "category",
          "priceSummary",
          "conditions",
          "welcomeBonus",
          "targetInsight",
          "sourceUrl",
        ] as const;

        const mutatedOrProposed = offerFieldKeys.filter(
          (k) =>
            input.payload[k] !== undefined || nextValues[k] !== existing[k],
        );
        const conflictingLocked = mutatedOrProposed.filter(
          (k) => lockedFields.includes("*") || lockedFields.includes(k),
        );
        if (conflictingLocked.length > 0) {
          throw new AgentHubError(
            "HUMAN_LOCKED",
            `Agent draft rejected: offer field(s) ${conflictingLocked.join(", ")} are human-locked.`,
            409,
            { offerId: existing.id, lockedFields: conflictingLocked },
          );
        }

        const now = new Date();
        await tx
          .update(offers)
          .set({
            title: nextValues.title,
            category: nextValues.category,
            priceSummary: nextValues.priceSummary,
            conditions: nextValues.conditions,
            welcomeBonus: nextValues.welcomeBonus,
            targetInsight: nextValues.targetInsight,
            sourceUrl: nextValues.sourceUrl,
            revision: sql`${offers.revision} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(offers.id, existing.id),
              eq(offers.projectId, projectId),
              eq(offers.brandId, brandId),
              eq(offers.status, "draft"),
              eq(offers.revision, existing.revision),
            ),
          );
      });

      const hydratedOffers =
        (await listBrandOffers(db, wsId, projectId, brandId)) || [];
      const updated = hydratedOffers.find((o) => o.id === targetOfferId);
      if (!updated) {
        throw new AgentHubError("NOT_FOUND", "Offer not found.", 404);
      }
      return sanitizeAgentOutput({
        target: "offer",
        action: "updated",
        draft: updated,
        citations,
      });
    }

    const title = String(input.payload.title || "").trim();
    if (!title) {
      throw new AgentHubError("INVALID_INPUT", "Offer title is required.", 400);
    }

    const createSourceUrl =
      explicitSourceUrl !== undefined && explicitSourceUrl !== null
        ? explicitSourceUrl
        : citations[0]?.url || null;

    const created = await createBrandOffer(db, wsId, projectId, brandId, {
      title,
      category: input.payload.category,
      priceSummary: input.payload.priceSummary,
      conditions: input.payload.conditions,
      welcomeBonus: input.payload.welcomeBonus,
      targetInsight: input.payload.targetInsight,
      sourceUrl: createSourceUrl,
      status: "draft",
    });
    if (!created) return null;
    return sanitizeAgentOutput({
      target: "offer",
      action: "created",
      draft: created,
      citations,
    });
  }

  if (input.target === "branding") {
    if (!Array.isArray(input.citations) || input.citations.length === 0) {
      throw new AgentHubError(
        "MISSING_CITATION",
        "Branding drafts must include at least one valid evidence citation.",
        400,
      );
    }

    const draft = await createBrandingDraftProposal(
      db,
      wsId,
      projectId,
      brandId,
      {
        baseSnapshotFingerprint: input.payload.baseSnapshotFingerprint,
        sourceAgent: input.sourceAgent,
        notes: input.payload.notes,
        proposedProfile: input.payload.proposedProfile,
        proposedReasonsToBelieve: input.payload.proposedReasonsToBelieve,
        proposedShowcaseItems: input.payload.proposedShowcaseItems,
        citations: input.citations,
      },
    );
    if (!draft) return null;
    return sanitizeAgentOutput({
      target: "branding",
      action: "created",
      draft,
    });
  }

  if (input.target === "brand_activation") {
    const citations = validateLibraryCitations(input.citations, {
      required: true,
    });

    // Rev 2.1 §5.3: ALWAYS force `autoCacheMedia: false` on agent activation
    // submissions so a PAT cannot trigger outbound media fetches indirectly.
    const ingested = await ingestBrandActivations(
      db,
      wsId,
      projectId,
      brandId,
      [
        {
          ...input.payload,
          ...(input.campaignId ? { campaignId: input.campaignId } : {}),
          sourceCitations: citations,
        },
      ],
      {
        mediaCache: options.mediaCache,
        autoCacheMedia: false,
      },
    );
    if (!ingested) return null;
    const isUpdated = ingested.updated.length > 0;
    const draft = isUpdated ? ingested.updated[0] : ingested.created[0];
    if (!draft) {
      throw new AgentHubError(
        "INVALID_INPUT",
        "Failed to create or update brand activation draft.",
        400,
      );
    }
    return sanitizeAgentOutput({
      target: "brand_activation",
      action: isUpdated ? "updated" : "created",
      draft,
      citations,
    });
  }

  if (input.target === "tarif") {
    const citations = validateLibraryCitations(input.citations, {
      required: true,
    });
    const { baseSnapshotFingerprint, baseUpdatedAt, expectedRevision } =
      input.payload;
    const allowlistedFields = pickAllowlistedAgentTarifFields(input.payload);

    if (input.scheduleId) {
      const hasFreshnessGuard =
        expectedRevision !== undefined ||
        Boolean(baseUpdatedAt?.trim()) ||
        Boolean(baseSnapshotFingerprint?.trim());
      if (!hasFreshnessGuard) {
        throw new AgentHubError(
          "INVALID_INPUT",
          "Updating an existing fee schedule requires at least one freshness precondition (expectedRevision, baseUpdatedAt, or baseSnapshotFingerprint).",
          400,
          { scheduleId: input.scheduleId },
        );
      }

      // Rev 2.1 §5.4 TOCTOU #4 + P0.2 fix:
      // Enforce brand ownership (`expectedBrandId`), `requireNonBenchmark: true`,
      // `human_locked = false`, and all freshness preconditions atomically
      // UNDER the `FOR UPDATE` row lock inside `updateFeeSchedule`.
      const updated = await updateFeeSchedule(
        db,
        wsId,
        projectId,
        input.scheduleId,
        {
          ...allowlistedFields,
          citations,
          ...(baseSnapshotFingerprint
            ? { expectedSnapshotFingerprint: baseSnapshotFingerprint }
            : {}),
          ...(baseUpdatedAt ? { expectedUpdatedAt: baseUpdatedAt } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
        },
        {
          actor: effectiveWriteActor,
          expectedBrandId: brandId,
          requireNonBenchmark: true,
        },
      );
      if (!updated) {
        throw new AgentHubError(
          "NOT_FOUND",
          "Brand fee schedule not found.",
          404,
        );
      }
      return sanitizeAgentOutput({
        target: "tarif",
        action: "updated",
        draft: updated,
        citations,
      });
    }

    const offerName = String(allowlistedFields.offerName || "").trim();
    if (!offerName) {
      throw new AgentHubError(
        "INVALID_INPUT",
        "offerName is required when creating a new tarif draft.",
        400,
      );
    }

    const created = await createFeeSchedule(
      db,
      wsId,
      projectId,
      {
        ...allowlistedFields,
        brandId,
        bankName: String(allowlistedFields.bankName || brandRecord.name).trim(),
        offerName,
        isMarketBenchmark: false,
        sourceType: "agent_mcp",
        citations,
        ...(baseSnapshotFingerprint
          ? { expectedSnapshotFingerprint: baseSnapshotFingerprint }
          : {}),
      },
      { actor: effectiveWriteActor },
    );
    if (!created) return null;
    return sanitizeAgentOutput({
      target: "tarif",
      action: "created",
      draft: created,
      citations,
    });
  }

  if (input.target === "client_pool") {
    const citations = validateLibraryCitations(input.citations, {
      required: true,
    });
    const {
      baseSnapshotFingerprint,
      baseUpdatedAt,
      expectedRevision,
      expectedUpdatedAt,
    } = input.payload;
    const allowlistedPoolFields = pickAllowlistedAgentClientPoolFields(
      input.payload,
    );
    const effectiveExpectedUpdatedAt = baseUpdatedAt ?? expectedUpdatedAt;

    const currentState = await getClientPoolEstimate(
      db,
      wsId,
      projectId,
      brandId,
    );
    const existedBefore = currentState.estimate !== null;

    // Rev 2.1 §5.4 TOCTOU #4 + P0.1 fix: `updateClientPoolEstimate` locks
    // parent `project_brands` + `client_pool_estimates` `FOR UPDATE`, requires
    // a freshness precondition when the row already exists (including if created
    // concurrently before our lock), and verifies `humanLocked === false` and
    // all optimistic guards atomically.
    const updated = await updateClientPoolEstimate(
      db,
      wsId,
      projectId,
      brandId,
      {
        ...allowlistedPoolFields,
        citations,
        ...(baseSnapshotFingerprint
          ? { expectedSnapshotFingerprint: baseSnapshotFingerprint }
          : {}),
        ...(effectiveExpectedUpdatedAt
          ? { expectedUpdatedAt: effectiveExpectedUpdatedAt }
          : {}),
        ...(expectedRevision !== undefined ? { expectedRevision } : {}),
      },
      { actor: effectiveWriteActor },
    );
    if (!updated) return null;

    return sanitizeAgentOutput({
      target: "client_pool",
      action: existedBefore ? "updated" : "created",
      draft: updated,
      citations,
    });
  }

  throw new AgentHubError("INVALID_INPUT", "Unsupported draft target.", 400);
}
