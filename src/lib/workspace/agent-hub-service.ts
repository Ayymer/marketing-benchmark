import { and, asc, desc, eq } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import {
  brandingDrafts,
  offers,
  projectBrands,
  projects,
} from "@/db/schema";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import type { BrandOverrides } from "../types";
import { safeJsonParse } from "../utils";
import {
  sanitizeAgentOutput,
  stripSensitiveParamsFromUrl,
} from "./agent-sanitizer";
import {
  buildBrandEvidenceBundle,
  createBrandingDraftProposal,
  type BrandEvidenceBundle,
  type BrandingDraftCitation,
  type BrandingDraftInput,
  type BrandingDraftRecord,
} from "./branding-evidence-service";
import {
  ingestBrandActivations,
  listBrandCampaigns,
  type BrandActivationDraftInput,
  type CampaignRecord,
} from "./campaigns-service";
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
} from "./libraries-service";
import type {
  AgentCampaignSummaryItem,
  AgentProjectBrandSummary,
  AgentProjectsResponse,
  AgentProjectSummary,
  CreateExternalCommsInput,
  CreateSecurityIncidentInput,
  ExternalCommsItemRecord,
  LibraryCitation,
  SecurityIncidentItemRecord,
  UpdateExternalCommsInput,
  UpdateSecurityIncidentInput,
} from "./libraries-types";
import {
  createBrandOffer,
  listBrandOffers,
  listProjectPriceChart,
  type OfferRecord,
  type PriceChartItemRecord,
} from "./offers-service";
import {
  computeClientPoolSnapshotFingerprint,
  getClientPoolEstimate,
  updateClientPoolEstimate,
} from "./client-pool-service";
import {
  computeTarifsSnapshotFingerprint,
  createFeeSchedule,
  getFeeSchedule,
  listProjectFeeSchedules,
  listTarifPdfWatches,
  updateFeeSchedule,
} from "./tarifs-service";
import {
  TarifsValidationError,
  type CcsfFeeFields,
  type ClientPoolEstimateRecord,
  type FeeScheduleRecord,
  type TarifPdfWatchRecord,
  type UpdateClientPoolInput,
} from "./tarifs-types";

export class AgentHubError extends Error {
  public readonly code:
    | "INVALID_INPUT"
    | "INVALID_URL"
    | "MISSING_CITATION"
    | "HUMAN_LOCKED"
    | "STALE_DRAFT"
    | "NOT_FOUND";
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: AgentHubError["code"],
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "AgentHubError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function parseAliases(raw: string): string[] {
  const parsed = safeJsonParse<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter((v): v is string => typeof v === "string" && Boolean(v.trim()))
    .map((v) => v.trim().slice(0, 120))
    .slice(0, 30);
}

/* =========================================================================
 * GET /api/agent/projects
 * ========================================================================= */

export async function listAgentProjects(
  db: AppDb = getDb()
): Promise<AgentProjectsResponse> {
  const projectRows = await db
    .select()
    .from(projects)
    .orderBy(desc(projects.updatedAt), asc(projects.name));

  const brandRows = await db
    .select()
    .from(projectBrands)
    .orderBy(asc(projectBrands.position), asc(projectBrands.name));

  const brandsByProject = new Map<string, AgentProjectBrandSummary[]>();
  for (const b of brandRows) {
    const overrides = safeJsonParse<BrandOverrides>(b.overridesJson, {});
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
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    brands: brandsByProject.get(p.id) || [],
  }));

  return sanitizeAgentOutput({
    schemaVersion: "1.0.0",
    generatedAt: new Date().toISOString(),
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
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<AgentBrandContextBundle | null> {
  const projRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const project = projRows[0];
  if (!project) return null;

  const brandRows = await db
    .select()
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  const brand = brandRows[0];
  if (!brand) return null;

  const brandingBundle = await buildBrandEvidenceBundle(projectId, brandId, db);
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
          eq(brandingDrafts.status, "pending")
        )
      ),
    listBrandOffers(projectId, brandId, db),
    listProjectPriceChart(projectId, { brandId, db }),
    listBrandCampaigns(projectId, brandId, db),
    listExternalCommsItems(projectId, brandId, {}, db),
    listSecurityIncidentItems(projectId, brandId, {}, db),
    listProjectFeeSchedules(projectId, { brandId }, db),
    listTarifPdfWatches(projectId, brandId, db),
    getClientPoolEstimate(projectId, brandId, db),
  ]);

  const safeOffers = (brandOffers || []).map((o) => ({
    ...o,
    sourceUrl: sanitizeHttpUrl(o.sourceUrl),
  }));
  const safePriceChart = brandPriceChart.map((p) => ({
    ...p,
    sourceUrl: sanitizeHttpUrl(p.sourceUrl),
  }));

  const campaignsList = brandCampaigns || [];
  const compactCampaigns: AgentCampaignSummaryItem[] = campaignsList.map((c) => ({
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
    updatedAt: c.updatedAt,
  }));

  const campaignsSummary = {
    totalCampaigns: compactCampaigns.length,
    activeCount: compactCampaigns.filter((c) => c.status === "active").length,
    draftCount: compactCampaigns.filter((c) => c.status === "draft").length,
    pausedCount: compactCampaigns.filter((c) => c.status === "paused").length,
    endedCount: compactCampaigns.filter((c) => c.status === "ended").length,
    totalAdsCount: compactCampaigns.reduce((sum, c) => sum + c.adCount, 0),
    campaigns: compactCampaigns,
  };

  const sanitizeOptionalUrl = (url: string | null | undefined): string | null => {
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
    pdfUrl: sanitizeOptionalUrl(w.pdfUrl) || stripSensitiveParamsFromUrl(w.pdfUrl),
  }));
  const clientPoolEstimate = brandClientPool.estimate
    ? {
        ...brandClientPool.estimate,
        citations: sanitizeCitationsList(brandClientPool.estimate.citations),
      }
    : null;

  const bundle: AgentBrandContextBundle = {
    schemaVersion: "1.0.0",
    generatedAt: new Date().toISOString(),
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
      snapshotFingerprint: computeClientPoolSnapshotFingerprint(clientPoolEstimate),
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
}

export interface AgentClientPoolDraftPayload
  extends Omit<UpdateClientPoolInput, "humanLocked" | "citations"> {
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
      > & { title?: string };
      citations?: LibraryCitation[];
    }
  | {
      target: "security_incidents";
      sourceAgent?: string;
      itemId?: string;
      payload: Omit<
        CreateSecurityIncidentInput,
        "title" | "status" | "humanLocked" | "createdBy" | "citations"
      > & { title?: string };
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
      payload: Omit<BrandActivationDraftInput, "sourceCitations" | "campaignId">;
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

export async function submitAgentDraft(
  projectId: string,
  brandId: string,
  input: UnifiedAgentDraftInput,
  db: AppDb = getDb()
): Promise<UnifiedAgentDraftResult | null> {
  const brandRows = await db
    .select({ id: projectBrands.id, name: projectBrands.name })
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  const brandRecord = brandRows[0];
  if (!brandRecord) return null;

  if (input.target === "external_comms") {
    const citations = validateLibraryCitations(input.citations, { required: true });
    if (input.itemId) {
      const updated = await updateExternalCommsItem(
        projectId,
        brandId,
        input.itemId,
        {
          ...(input.payload.title !== undefined ? { title: input.payload.title } : {}),
          ...(input.payload.category !== undefined ? { category: input.payload.category } : {}),
          ...(input.payload.summary !== undefined ? { summary: input.payload.summary } : {}),
          ...(input.payload.sourceUrl !== undefined ? { sourceUrl: input.payload.sourceUrl } : {}),
          ...(input.payload.publishedAt !== undefined ? { publishedAt: input.payload.publishedAt } : {}),
          ...(input.payload.sentiment !== undefined ? { sentiment: input.payload.sentiment } : {}),
          citations,
        },
        { actor: "agent", db }
      );
      if (!updated) {
        throw new AgentHubError("NOT_FOUND", "External comms item not found.", 404);
      }
      return sanitizeAgentOutput({
        target: "external_comms",
        action: "updated",
        draft: updated,
      });
    }

    const created = await createExternalCommsItem(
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
      { actor: "agent", db }
    );
    if (!created) return null;
    return sanitizeAgentOutput({
      target: "external_comms",
      action: "created",
      draft: created,
    });
  }

  if (input.target === "security_incidents") {
    const citations = validateLibraryCitations(input.citations, { required: true });
    if (input.itemId) {
      const updated = await updateSecurityIncidentItem(
        projectId,
        brandId,
        input.itemId,
        {
          ...(input.payload.title !== undefined ? { title: input.payload.title } : {}),
          ...(input.payload.category !== undefined ? { category: input.payload.category } : {}),
          ...(input.payload.severity !== undefined ? { severity: input.payload.severity } : {}),
          ...(input.payload.summary !== undefined ? { summary: input.payload.summary } : {}),
          ...(input.payload.sourceUrl !== undefined ? { sourceUrl: input.payload.sourceUrl } : {}),
          ...(input.payload.occurredAt !== undefined ? { occurredAt: input.payload.occurredAt } : {}),
          citations,
        },
        { actor: "agent", db }
      );
      if (!updated) {
        throw new AgentHubError("NOT_FOUND", "Security incident item not found.", 404);
      }
      return sanitizeAgentOutput({
        target: "security_incidents",
        action: "updated",
        draft: updated,
      });
    }

    const created = await createSecurityIncidentItem(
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
      { actor: "agent", db }
    );
    if (!created) return null;
    return sanitizeAgentOutput({
      target: "security_incidents",
      action: "created",
      draft: created,
    });
  }

  if (input.target === "offer") {
    const citations = validateLibraryCitations(input.citations, { required: true });
    let explicitSourceUrl: string | null | undefined = undefined;
    if (input.payload.sourceUrl !== undefined) {
      try {
        explicitSourceUrl = normalizeOptionalHttpUrl(
          input.payload.sourceUrl,
          "Offer source URL"
        );
      } catch (err) {
        if (err instanceof LibraryValidationError) {
          throw new AgentHubError("INVALID_URL", err.message, 400);
        }
        throw err;
      }
    }

    if (input.offerId) {
      const existingRows = await db
        .select()
        .from(offers)
        .where(and(eq(offers.id, input.offerId), eq(offers.brandId, brandId)))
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
          { offerId: existing.id, status: existing.status }
        );
      }

      // Compute final field values WITHOUT implicit first-citation fallback for omitted sourceUrl
      const nextTitle =
        input.payload.title !== undefined
          ? String(input.payload.title).trim().slice(0, 160)
          : existing.title;
      if (!nextTitle) {
        throw new AgentHubError("INVALID_INPUT", "Offer title cannot be empty.", 400);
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
          explicitSourceUrl !== undefined ? explicitSourceUrl : existing.sourceUrl,
      };

      const lockedFields = safeJsonParse<string[]>(existing.lockedFieldsJson, []);
      const offerFieldKeys = [
        "title",
        "category",
        "priceSummary",
        "conditions",
        "welcomeBonus",
        "targetInsight",
        "sourceUrl",
      ] as const;

      // Validate BOTH explicitly proposed fields AND any actual final mutated fields against lockedFields
      const mutatedOrProposed = offerFieldKeys.filter(
        (k) => input.payload[k] !== undefined || nextValues[k] !== existing[k]
      );
      const conflictingLocked = mutatedOrProposed.filter(
        (k) => lockedFields.includes("*") || lockedFields.includes(k)
      );
      if (conflictingLocked.length > 0) {
        throw new AgentHubError(
          "HUMAN_LOCKED",
          `Agent draft rejected: offer field(s) ${conflictingLocked.join(", ")} are human-locked.`,
          409,
          { offerId: existing.id, lockedFields: conflictingLocked }
        );
      }

      // Atomic SQLite guard: require status='draft' AND unchanged locked_fields_json; never mutate status or locked_fields_json
      const now = new Date().toISOString();
      const updatedIds = await db
        .update(offers)
        .set({
          title: nextValues.title,
          category: nextValues.category,
          priceSummary: nextValues.priceSummary,
          conditions: nextValues.conditions,
          welcomeBonus: nextValues.welcomeBonus,
          targetInsight: nextValues.targetInsight,
          sourceUrl: nextValues.sourceUrl,
          updatedAt: now,
        })
        .where(
          and(
            eq(offers.id, existing.id),
            eq(offers.brandId, brandId),
            eq(offers.status, "draft"),
            eq(offers.lockedFieldsJson, existing.lockedFieldsJson)
          )
        )
        .returning({ id: offers.id });

      if (updatedIds.length === 0) {
        const latest = await db
          .select({ id: offers.id, status: offers.status, lockedFieldsJson: offers.lockedFieldsJson })
          .from(offers)
          .where(and(eq(offers.id, existing.id), eq(offers.brandId, brandId)))
          .limit(1);
        if (!latest[0]) {
          throw new AgentHubError("NOT_FOUND", "Offer not found.", 404);
        }
        throw new AgentHubError(
          "HUMAN_LOCKED",
          "Agent draft rejected: offer status or human locks changed concurrently before the update completed.",
          409,
          {
            offerId: existing.id,
            status: latest[0].status,
            lockedFields: safeJsonParse<string[]>(latest[0].lockedFieldsJson, []),
          }
        );
      }

      const hydratedOffers = (await listBrandOffers(projectId, brandId, db)) || [];
      const updated = hydratedOffers.find((o) => o.id === existing.id);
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

    // Apply first-citation fallback for sourceUrl ONLY when creating a new draft offer
    const createSourceUrl =
      explicitSourceUrl !== undefined && explicitSourceUrl !== null
        ? explicitSourceUrl
        : citations[0]?.url || null;

    const created = await createBrandOffer(
      projectId,
      brandId,
      {
        title,
        category: input.payload.category,
        priceSummary: input.payload.priceSummary,
        conditions: input.payload.conditions,
        welcomeBonus: input.payload.welcomeBonus,
        targetInsight: input.payload.targetInsight,
        sourceUrl: createSourceUrl,
        status: "draft",
      },
      db
    );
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
        400
      );
    }

    const draft = await createBrandingDraftProposal(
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
      db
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
    const ingested = await ingestBrandActivations(
      projectId,
      brandId,
      [
        {
          ...input.payload,
          ...(input.campaignId ? { campaignId: input.campaignId } : {}),
          sourceCitations: citations,
        },
      ],
      { db }
    );
    if (!ingested) return null;
    const isUpdated = ingested.updated.length > 0;
    const draft = isUpdated ? ingested.updated[0] : ingested.created[0];
    if (!draft) {
      throw new AgentHubError(
        "INVALID_INPUT",
        "Failed to create or update brand activation draft.",
        400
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
    const citations = validateLibraryCitations(input.citations, { required: true });
    const {
      baseSnapshotFingerprint,
      baseUpdatedAt,
      ...tarifFields
    } = input.payload;

    const currentSchedules =
      (await listProjectFeeSchedules(projectId, { brandId }, db)) || [];
    const currentFingerprint = computeTarifsSnapshotFingerprint(currentSchedules);

    if (
      baseSnapshotFingerprint &&
      baseSnapshotFingerprint.trim() !== currentFingerprint
    ) {
      throw new TarifsValidationError(
        "STALE_DRAFT",
        "Tarif draft rejected: brand fee schedules have changed since baseSnapshotFingerprint was read. Re-fetch context and retry.",
        409,
        {
          expectedFingerprint: currentFingerprint,
          receivedFingerprint: baseSnapshotFingerprint,
        }
      );
    }

    if (input.scheduleId) {
      const existing = await getFeeSchedule(projectId, input.scheduleId, db);
      if (!existing || existing.brandId !== brandId || existing.isMarketBenchmark) {
        throw new AgentHubError(
          "NOT_FOUND",
          "Brand fee schedule not found.",
          404
        );
      }
      if (existing.humanLocked) {
        throw new TarifsValidationError(
          "HUMAN_LOCKED",
          `Agent draft rejected: fee schedule "${existing.bankName} — ${existing.offerName}" is human-locked.`,
          409,
          { scheduleId: existing.id }
        );
      }
      if (baseUpdatedAt && baseUpdatedAt.trim() !== existing.updatedAt) {
        throw new TarifsValidationError(
          "STALE_DRAFT",
          `Tarif draft rejected: fee schedule "${existing.offerName}" was updated since baseUpdatedAt.`,
          409,
          {
            scheduleId: existing.id,
            expectedUpdatedAt: existing.updatedAt,
            receivedUpdatedAt: baseUpdatedAt,
          }
        );
      }

      const updated = await updateFeeSchedule(
        projectId,
        existing.id,
        {
          ...tarifFields,
          citations,
        },
        { actor: "agent", db }
      );
      if (!updated) {
        throw new AgentHubError("NOT_FOUND", "Brand fee schedule not found.", 404);
      }
      return sanitizeAgentOutput({
        target: "tarif",
        action: "updated",
        draft: updated,
        citations,
      });
    }

    const offerName = String(tarifFields.offerName || "").trim();
    if (!offerName) {
      throw new AgentHubError(
        "INVALID_INPUT",
        "offerName is required when creating a new tarif draft.",
        400
      );
    }

    const created = await createFeeSchedule(
      projectId,
      {
        ...tarifFields,
        brandId,
        bankName: String(tarifFields.bankName || brandRecord.name).trim(),
        offerName,
        isMarketBenchmark: false,
        sourceType: "agent_mcp",
        citations,
      },
      { actor: "agent", db }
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
    const citations = validateLibraryCitations(input.citations, { required: true });
    const {
      baseSnapshotFingerprint,
      baseUpdatedAt,
      ...poolFields
    } = input.payload;

    const currentState = await getClientPoolEstimate(projectId, brandId, db);
    const existing = currentState.estimate;
    const currentFingerprint = computeClientPoolSnapshotFingerprint(existing);

    if (existing?.humanLocked) {
      throw new TarifsValidationError(
        "HUMAN_LOCKED",
        `Agent draft rejected: client pool estimate for "${brandRecord.name}" is human-locked.`,
        409,
        { brandId }
      );
    }

    if (
      baseSnapshotFingerprint &&
      baseSnapshotFingerprint.trim() !== currentFingerprint
    ) {
      throw new TarifsValidationError(
        "STALE_DRAFT",
        "Client pool draft rejected: estimate has changed since baseSnapshotFingerprint was read. Re-fetch context and retry.",
        409,
        {
          expectedFingerprint: currentFingerprint,
          receivedFingerprint: baseSnapshotFingerprint,
        }
      );
    }

    if (baseUpdatedAt) {
      if (!existing || baseUpdatedAt.trim() !== existing.updatedAt) {
        throw new TarifsValidationError(
          "STALE_DRAFT",
          "Client pool draft rejected: estimate was updated since baseUpdatedAt.",
          409,
          {
            expectedUpdatedAt: existing?.updatedAt ?? null,
            receivedUpdatedAt: baseUpdatedAt,
          }
        );
      }
    }

    const updated = await updateClientPoolEstimate(
      projectId,
      brandId,
      {
        ...poolFields,
        citations,
      },
      { actor: "agent", db }
    );
    if (!updated) return null;

    return sanitizeAgentOutput({
      target: "client_pool",
      action: existing ? "updated" : "created",
      draft: updated,
      citations,
    });
  }

  throw new AgentHubError("INVALID_INPUT", "Unsupported draft target.", 400);
}
