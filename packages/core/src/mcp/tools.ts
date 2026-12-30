import { z } from "zod";
import type { AppDb } from "../db/index.js";
import { RevisionConflictError } from "../ports/index.js";
import {
  type AgentAuthContext,
  AgentHubError,
  BRAND_PROFILE_FIELDS,
  BrandingValidationError,
  buildAgentBrandContext,
  CampaignActivationError,
  LibraryValidationError,
  listAgentProjects,
  listExternalCommsItems,
  listSecurityIncidentItems,
  sanitizeAgentOutput,
  submitAgentDraft,
  type UnifiedAgentDraftInput,
} from "../services/index.js";
import {
  ACTIVATION_CHANNELS,
  type AgentScope,
  CAMPAIGN_FORMATS,
  CAMPAIGN_TARGET_SEGMENTS,
  CAMPAIGN_THEMES,
  CLIENT_POOL_CONFIDENCES,
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  type ExternalCommsCategory,
  type ExternalCommsSentiment,
  type LibraryItemStatus,
  SECURITY_INCIDENT_CATEGORIES,
  SECURITY_INCIDENT_SEVERITIES,
  type SecurityIncidentCategory,
  type SecurityIncidentSeverity,
  TarifsValidationError,
} from "../shared/index.js";

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpCallToolResult {
  readonly content: readonly McpTextContent[];
  readonly structuredContent?: unknown;
  readonly isError: boolean;
}

export type PercheMcpToolOutcome =
  | {
      readonly ok: true;
      readonly result: McpCallToolResult;
    }
  | {
      readonly ok: false;
      readonly kind: "protocol";
      readonly code: -32602 | -32603;
      readonly message: string;
      readonly data?: unknown;
    }
  | {
      readonly ok: false;
      readonly kind: "tool";
      readonly status: number;
      readonly code: string;
      readonly result: McpCallToolResult;
    };

export const PERCHE_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "list_projects",
    description:
      "List all Perca projects and their brands in the caller's workspace (public metadata only; zero secrets or vault tokens).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "get_brand_context",
    description:
      "Fetch a read-only structured evidence bundle for a brand across Branding (including snapshotFingerprint and evidenceIndex), Offers, Multi-Channel Campaigns summary, External Comms, Security/Incidents, Tarifs, and Client Pool. Strictly zero secrets.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Project ID from list_projects.",
        },
        brandId: {
          type: "string",
          description: "Brand ID from list_projects.",
        },
      },
      required: ["projectId", "brandId"],
      additionalProperties: false,
    },
  },
  {
    name: "list_library_items",
    description:
      "List curated External Comms or Security & Incidents library items for a brand with optional status, category, sentiment, or severity filters.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Project ID.",
        },
        brandId: {
          type: "string",
          description: "Brand ID.",
        },
        library: {
          type: "string",
          enum: ["external_comms", "security_incidents"],
          description: "Target curated library.",
        },
        status: {
          type: "string",
          enum: ["draft", "published", "archived"],
          description: "Optional status filter.",
        },
        category: {
          type: "string",
          description:
            "Optional category filter (external_comms: press|comparison_site|sponsored|partnership|social|other; security_incidents: outage|regulator_sanction|data_breach|crisis_press|complaint_spike|trust_posture|other).",
        },
        sentiment: {
          type: "string",
          enum: ["positive", "neutral", "negative"],
          description: "Optional sentiment filter (external_comms only).",
        },
        severity: {
          type: "string",
          enum: ["low", "medium", "high", "critical"],
          description: "Optional severity filter (security_incidents only).",
        },
      },
      required: ["projectId", "brandId", "library"],
      additionalProperties: false,
    },
  },
  {
    name: "submit_cited_draft",
    description:
      "Submit a cited reviewable draft for a brand targeting external_comms, security_incidents, offer, branding, brand_activation (autoCacheMedia disabled), tarif (requires opt-in agent:write_unlocked_tarif), or client_pool (requires opt-in agent:write_unlocked_tarif). Mandatory citations are enforced and human-locked items/fields can never be overwritten.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: {
          type: "string",
          description: "Project ID.",
        },
        brandId: {
          type: "string",
          description: "Brand ID.",
        },
        target: {
          type: "string",
          enum: [
            "external_comms",
            "security_incidents",
            "offer",
            "branding",
            "brand_activation",
            "tarif",
            "client_pool",
          ],
          description: "Workspace domain to create or update a draft in.",
        },
        sourceAgent: {
          type: "string",
          description: "Optional identifier of the calling agent/client.",
        },
        itemId: {
          type: "string",
          description:
            "Optional existing item ID for updating an unlocked external_comms or security_incidents draft.",
        },
        offerId: {
          type: "string",
          description:
            "Optional existing draft offer ID for updating unlocked fields.",
        },
        campaignId: {
          type: "string",
          description:
            "Optional existing unlocked draft campaign ID for updating a brand_activation draft.",
        },
        scheduleId: {
          type: "string",
          description:
            "Optional existing fee schedule ID for updating an unlocked tarif draft.",
        },
        payload: {
          type: "object",
          description:
            "Target-specific draft fields (e.g. title/category/summary/sentiment for external_comms; title/category/severity/summary for security_incidents; title/priceSummary/conditions for offer; baseSnapshotFingerprint/proposedProfile for branding; name/channel/confidenceScore/keyMessage for brand_activation; offerName/CCSF fees/frontDoorHook/baseSnapshotFingerprint for tarif; confidence/personaMix/segmentSignals/baseSnapshotFingerprint for client_pool).",
        },
        citations: {
          type: "array",
          minItems: 1,
          description:
            "Mandatory source citations backing the draft (each with label and http/https url; branding citations also require field and evidenceRef).",
          items: {
            type: "object",
          },
        },
      },
      required: ["projectId", "brandId", "target", "payload", "citations"],
      additionalProperties: false,
    },
  },
] as const;

const READ_SCOPES: readonly AgentScope[] = [
  "agent:read",
  "agent:draft",
  "agent:write_unlocked_tarif",
];

const libraryCitationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

const brandingCitationFieldEnum = z.enum([
  ...(BRAND_PROFILE_FIELDS as [
    "targetAudience",
    "valueProposition",
    "toneOfVoice",
    "visualGuidelines",
    "editorialNotes",
  ]),
  "reasonsToBelieve",
  "showcaseItems",
]);

const brandingCitationSchema = z.object({
  field: brandingCitationFieldEnum,
  evidenceRef: z.string().trim().min(1).max(160),
  label: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(280).optional(),
  capturedAt: z.string().max(64).optional(),
  inferred: z.boolean().optional(),
});

const unifiedDraftSchema = z.discriminatedUnion("target", [
  z.object({
    target: z.literal("external_comms"),
    sourceAgent: z.string().max(120).optional(),
    itemId: z.string().min(1).max(80).optional(),
    payload: z.object({
      title: z.string().min(1).max(200).optional(),
      category: z.enum(EXTERNAL_COMMS_CATEGORIES).optional(),
      summary: z.string().max(3000).optional(),
      sourceUrl: z.string().max(1000).nullable().optional(),
      publishedAt: z.string().max(64).nullable().optional(),
      sentiment: z.enum(EXTERNAL_COMMS_SENTIMENTS).optional(),
      expectedRevision: z.number().int().min(0).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("security_incidents"),
    sourceAgent: z.string().max(120).optional(),
    itemId: z.string().min(1).max(80).optional(),
    payload: z.object({
      title: z.string().min(1).max(200).optional(),
      category: z.enum(SECURITY_INCIDENT_CATEGORIES).optional(),
      severity: z.enum(SECURITY_INCIDENT_SEVERITIES).optional(),
      summary: z.string().max(3000).optional(),
      sourceUrl: z.string().max(1000).nullable().optional(),
      occurredAt: z.string().max(64).nullable().optional(),
      expectedRevision: z.number().int().min(0).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("offer"),
    sourceAgent: z.string().max(120).optional(),
    offerId: z.string().min(1).max(80).optional(),
    payload: z.object({
      title: z.string().min(1).max(160).optional(),
      category: z.string().max(80).optional(),
      priceSummary: z.string().max(200).optional(),
      conditions: z.string().max(1000).optional(),
      welcomeBonus: z.string().max(200).optional(),
      targetInsight: z.string().max(600).optional(),
      sourceUrl: z.string().max(1000).nullable().optional(),
      expectedRevision: z.number().int().min(0).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("branding"),
    sourceAgent: z.string().max(120).optional(),
    payload: z.object({
      baseSnapshotFingerprint: z.string().min(1).max(128),
      notes: z.string().max(1000).optional(),
      proposedProfile: z
        .object({
          targetAudience: z.string().max(3000).optional(),
          valueProposition: z.string().max(3000).optional(),
          toneOfVoice: z.string().max(3000).optional(),
          visualGuidelines: z.string().max(3000).optional(),
          editorialNotes: z.string().max(3000).optional(),
        })
        .optional(),
      proposedReasonsToBelieve: z
        .array(
          z.object({
            claim: z.string().min(1).max(260),
            sourceLabel: z.string().max(100).default("Source"),
            sourceUrl: z.string().min(1).max(1000),
            evidenceRef: z.string().min(1).max(160),
            capturedAt: z.string().max(64).optional(),
            inferred: z.boolean().optional(),
          }),
        )
        .max(6)
        .optional(),
      proposedShowcaseItems: z
        .array(
          z.object({
            kind: z.enum(["homepage_hero", "ad_creative", "brand_visual"]),
            title: z.string().min(1).max(100),
            imageUrl: z.string().max(1000).nullable().optional(),
            signaturePhrase: z.string().min(1).max(260),
            visualCue: z.string().max(260).default(""),
            takeaway: z.string().min(1).max(320),
            sourceLabel: z.string().max(100).default("Source"),
            sourceUrl: z.string().min(1).max(1000),
            evidenceRef: z.string().min(1).max(160),
            capturedAt: z.string().max(64).optional(),
            inferred: z.boolean().optional(),
          }),
        )
        .max(6)
        .optional(),
    }),
    citations: z.array(brandingCitationSchema).max(40).optional(),
  }),
  z.object({
    target: z.literal("brand_activation"),
    sourceAgent: z.string().max(120).optional(),
    campaignId: z.string().min(1).max(80).optional(),
    payload: z.object({
      name: z.string().trim().min(1).max(160),
      channel: z.enum(ACTIVATION_CHANNELS),
      country: z.string().trim().min(2).max(3).optional(),
      format: z.enum(CAMPAIGN_FORMATS).optional(),
      theme: z.enum(CAMPAIGN_THEMES).optional(),
      targetSegment: z.enum(CAMPAIGN_TARGET_SEGMENTS).optional(),
      objective: z.string().max(160).optional(),
      targetAudience: z.string().max(400).optional(),
      keyMessage: z.string().max(600).optional(),
      ctaText: z.string().max(80).optional(),
      landingUrl: z.string().max(1000).nullable().optional(),
      startDate: z.string().max(40).nullable().optional(),
      endDate: z.string().max(40).nullable().optional(),
      estimatedReach: z.string().max(80).nullable().optional(),
      confidenceScore: z.number().int().min(0).max(100),
      imageUrls: z.array(z.string().max(1000)).max(8).optional(),
      videoPreviewUrl: z.string().max(1000).nullable().optional(),
      videoUrl: z.string().max(1000).nullable().optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("tarif"),
    sourceAgent: z.string().max(120).optional(),
    scheduleId: z.string().min(1).max(80).optional(),
    payload: z.object({
      bankName: z.string().trim().min(1).max(140).optional(),
      offerName: z.string().trim().min(1).max(160).optional(),
      effectiveDate: z.string().max(64).nullable().optional(),
      sourcePdfUrl: z.string().max(1000).nullable().optional(),
      sourcePdfSha256: z.string().max(128).nullable().optional(),
      monthlySubscriptionEur: z.number().finite().min(0).nullable().optional(),
      annualAccountFeeEur: z.number().finite().min(0).nullable().optional(),
      annualCardFeeEur: z.number().finite().min(0).nullable().optional(),
      inactivityFeeMonthEur: z.number().finite().min(0).nullable().optional(),
      freeEurAtmUnlimited: z.boolean().nullable().optional(),
      freeEurAtmCountMonth: z.number().int().min(0).nullable().optional(),
      freeEurAtmAmountMonthEur: z
        .number()
        .finite()
        .min(0)
        .nullable()
        .optional(),
      paidAtmFeeEur: z.number().finite().min(0).nullable().optional(),
      paidAtmFeePct: z.number().finite().min(0).nullable().optional(),
      fxPaymentPct: z.number().finite().min(0).nullable().optional(),
      fxPaymentFixedEur: z.number().finite().min(0).nullable().optional(),
      fxWithdrawalPct: z.number().finite().min(0).nullable().optional(),
      fxWithdrawalFixedEur: z.number().finite().min(0).nullable().optional(),
      interventionCommissionEur: z
        .number()
        .finite()
        .min(0)
        .nullable()
        .optional(),
      sepaRejectFeeEur: z.number().finite().min(0).nullable().optional(),
      overdraftRateTaegPct: z.number().finite().min(0).nullable().optional(),
      linkedOfferId: z.string().min(1).max(80).nullable().optional(),
      frontDoorHook: z.string().max(300).optional(),
      revenueLevers: z.array(z.string().max(80)).max(20).optional(),
      monetizationNote: z.string().max(2000).optional(),
      baseSnapshotFingerprint: z.string().max(128).optional(),
      baseUpdatedAt: z.string().max(64).optional(),
      expectedRevision: z.number().int().min(0).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
  z.object({
    target: z.literal("client_pool"),
    sourceAgent: z.string().max(120).optional(),
    payload: z.object({
      confidence: z.enum(CLIENT_POOL_CONFIDENCES).optional(),
      acquisitionDemographics: z
        .object({
          poolLabel: z.literal("Active Acquisition Pool").optional(),
          methodologyNote: z.string().max(600).optional(),
          totalObservedEuReach: z.number().finite().min(0).optional(),
          enrichedAdsCount: z.number().int().min(0).optional(),
          malePct: z.number().finite().min(0).max(100).nullable().optional(),
          femalePct: z.number().finite().min(0).max(100).nullable().optional(),
          unknownPct: z.number().finite().min(0).max(100).nullable().optional(),
          topAgeRange: z.string().max(30).nullable().optional(),
          topAgePct: z.number().finite().min(0).max(100).nullable().optional(),
          ageBreakdown: z
            .array(
              z.object({
                ageRange: z.string().min(1).max(30),
                reach: z.number().finite().min(0),
                pct: z.number().finite().min(0).max(100),
              }),
            )
            .max(20)
            .optional(),
        })
        .optional(),
      geoDistribution: z
        .object({
          primaryCountry: z.string().max(12).optional(),
          locations: z
            .array(
              z.object({
                name: z.string().min(1).max(80),
                reachWeightPct: z.number().finite().min(0).max(100),
                source: z.string().max(60),
              }),
            )
            .max(30)
            .optional(),
          hqCity: z.string().max(100).nullable().optional(),
          hqPostalCode: z.string().max(24).nullable().optional(),
          openEstablishments: z.number().int().min(0).nullable().optional(),
        })
        .optional(),
      segmentSignals: z
        .array(
          z.object({
            signalType: z.enum([
              "eu_dsa_demographics",
              "campaign_intent",
              "mobile_app",
              "offer_tier",
              "sirene_regional",
              "manual",
            ]),
            label: z.string().min(1).max(140),
            detail: z.string().max(400),
            personaImpact: z
              .enum([
                "everyday_digital_pct",
                "frequent_traveler_pct",
                "investor_affluent_pct",
                "occasional_edge_pct",
              ])
              .optional(),
            evidenceRef: z.string().max(160).optional(),
          }),
        )
        .max(40)
        .optional(),
      personaMix: z
        .object({
          everyday_digital_pct: z.number().finite().min(0).optional(),
          frequent_traveler_pct: z.number().finite().min(0).optional(),
          investor_affluent_pct: z.number().finite().min(0).optional(),
          occasional_edge_pct: z.number().finite().min(0).optional(),
        })
        .optional(),
      baseSnapshotFingerprint: z.string().max(128).optional(),
      baseUpdatedAt: z.string().max(64).optional(),
      expectedRevision: z.number().int().min(0).optional(),
      expectedUpdatedAt: z.string().max(64).optional(),
    }),
    citations: z.array(libraryCitationSchema).max(20).optional(),
  }),
]);

const POSIX_LOCAL_PATH_RE =
  /(^|[\s"'(:=,])(\/(?:Users|home|var|tmp|etc|opt|srv|root|app|mnt|Volumes|private)\/[^\s"'<>)}\],;]+)/g;
const WINDOWS_LOCAL_PATH_RE = /(^|[\s"'(:=,])([A-Za-z]:\\[^\s"'<>)}\],;]+)/g;
const SHA256_HEX_RE = /\b[a-f0-9]{64}\b/gi;

function scrubPathsAndHashes(input: unknown): unknown {
  if (typeof input === "string") {
    return input
      .replace(POSIX_LOCAL_PATH_RE, "$1[REDACTED_PATH]")
      .replace(WINDOWS_LOCAL_PATH_RE, "$1[REDACTED_PATH]")
      .replace(SHA256_HEX_RE, "[REDACTED_HASH]");
  }
  if (Array.isArray(input)) {
    return input.map((item) => scrubPathsAndHashes(item));
  }
  if (input && typeof input === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      out[k] = scrubPathsAndHashes(v);
    }
    return out;
  }
  return input;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function requireArgString(
  args: Record<string, unknown>,
  field: string,
): { ok: true; value: string } | { ok: false; outcome: PercheMcpToolOutcome } {
  const raw = args[field];
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return {
      ok: false,
      outcome: {
        ok: false,
        kind: "protocol",
        code: -32602,
        message: `Missing required string argument "${field}".`,
      },
    };
  }
  return { ok: true, value: trimmed };
}

function hasAnyReadScope(auth: AgentAuthContext): boolean {
  if (auth.actor !== "agent") return true;
  return (
    Array.isArray(auth.scopes) &&
    auth.scopes.some((scope) => READ_SCOPES.includes(scope))
  );
}

function hasRequiredWriteScope(
  auth: AgentAuthContext,
  target: string,
): { allowed: true } | { allowed: false; requiredScope: AgentScope } {
  const requiredScope: AgentScope =
    target === "tarif" || target === "client_pool"
      ? "agent:write_unlocked_tarif"
      : "agent:draft";
  if (auth.actor !== "agent") {
    return { allowed: true };
  }
  if (Array.isArray(auth.scopes) && auth.scopes.includes(requiredScope)) {
    return { allowed: true };
  }
  return { allowed: false, requiredScope };
}

function makeToolSuccess(payload: unknown): PercheMcpToolOutcome {
  const sanitized = sanitizeAgentOutput(payload);
  return {
    ok: true,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify(sanitized, null, 2),
        },
      ],
      structuredContent: sanitized,
      isError: false,
    },
  };
}

function makeToolError(
  status: number,
  code: string,
  error: string,
  details?: Record<string, unknown>,
): PercheMcpToolOutcome {
  const rawBody: Record<string, unknown> = {
    status,
    code,
    error,
    ...(details ? { details } : {}),
  };
  const sanitized = scrubPathsAndHashes(sanitizeAgentOutput(rawBody)) as Record<
    string,
    unknown
  >;
  return {
    ok: false,
    kind: "tool",
    status,
    code,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify(sanitized, null, 2),
        },
      ],
      structuredContent: sanitized,
      isError: true,
    },
  };
}

function mapDomainErrorToToolOutcome(
  err: unknown,
  fallbackMessage: string,
): PercheMcpToolOutcome {
  if (
    err instanceof AgentHubError ||
    err instanceof LibraryValidationError ||
    err instanceof BrandingValidationError ||
    err instanceof CampaignActivationError ||
    err instanceof TarifsValidationError
  ) {
    return makeToolError(err.httpStatus, err.code, err.message, err.details);
  }
  if (err instanceof RevisionConflictError) {
    return makeToolError(409, err.code, err.message, err.details);
  }
  return makeToolError(
    400,
    "INVALID_INPUT",
    err instanceof Error ? err.message : fallbackMessage,
  );
}

/**
 * Framework-agnostic Perche MCP tool dispatcher backed directly by `@perca/core`
 * agent services. Always derives actor and tenancy strictly from the verified
 * `AgentAuthContext`, ignoring any client-supplied actor fields, and wraps
 * every result (`content[].text` and `structuredContent`) and every error in
 * `sanitizeAgentOutput()`.
 */
export async function executePercheMcpTool(
  db: AppDb,
  auth: AgentAuthContext,
  toolName: string,
  rawArgs: unknown,
): Promise<PercheMcpToolOutcome> {
  if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
    return {
      ok: false,
      kind: "protocol",
      code: -32602,
      message: "Tool arguments must be a JSON object.",
    };
  }
  const args: Record<string, unknown> = isPlainObject(rawArgs) ? rawArgs : {};

  if (toolName === "list_projects") {
    if (!hasAnyReadScope(auth)) {
      return makeToolError(
        403,
        "FORBIDDEN_SCOPE",
        'Personal access token is missing required read scope ("agent:read") for "list_projects".',
      );
    }
    try {
      const payload = await listAgentProjects(db, auth.workspaceId);
      return makeToolSuccess(payload);
    } catch (err) {
      return mapDomainErrorToToolOutcome(err, "Failed to list projects.");
    }
  }

  if (toolName === "get_brand_context") {
    if (!hasAnyReadScope(auth)) {
      return makeToolError(
        403,
        "FORBIDDEN_SCOPE",
        'Personal access token is missing required read scope ("agent:read") for "get_brand_context".',
      );
    }
    const projectIdRes = requireArgString(args, "projectId");
    if (!projectIdRes.ok) return projectIdRes.outcome;
    const brandIdRes = requireArgString(args, "brandId");
    if (!brandIdRes.ok) return brandIdRes.outcome;

    try {
      const bundle = await buildAgentBrandContext(
        db,
        auth.workspaceId,
        projectIdRes.value,
        brandIdRes.value,
      );
      if (!bundle) {
        return makeToolError(404, "NOT_FOUND", "Brand not found.");
      }
      return makeToolSuccess(bundle);
    } catch (err) {
      return mapDomainErrorToToolOutcome(err, "Failed to fetch brand context.");
    }
  }

  if (toolName === "list_library_items") {
    if (!hasAnyReadScope(auth)) {
      return makeToolError(
        403,
        "FORBIDDEN_SCOPE",
        'Personal access token is missing required read scope ("agent:read") for "list_library_items".',
      );
    }
    const projectIdRes = requireArgString(args, "projectId");
    if (!projectIdRes.ok) return projectIdRes.outcome;
    const brandIdRes = requireArgString(args, "brandId");
    if (!brandIdRes.ok) return brandIdRes.outcome;
    const libraryRes = requireArgString(args, "library");
    if (!libraryRes.ok) return libraryRes.outcome;

    const library = libraryRes.value;
    if (library !== "external_comms" && library !== "security_incidents") {
      return {
        ok: false,
        kind: "protocol",
        code: -32602,
        message:
          'Argument "library" must be "external_comms" or "security_incidents".',
      };
    }

    const status =
      typeof args.status === "string" && args.status.trim()
        ? (args.status.trim() as LibraryItemStatus)
        : undefined;
    const category =
      typeof args.category === "string" && args.category.trim()
        ? args.category.trim()
        : undefined;

    try {
      if (library === "external_comms") {
        const sentiment =
          typeof args.sentiment === "string" && args.sentiment.trim()
            ? (args.sentiment.trim() as ExternalCommsSentiment)
            : undefined;
        const items = await listExternalCommsItems(
          db,
          auth.workspaceId,
          projectIdRes.value,
          brandIdRes.value,
          {
            status,
            category: category as ExternalCommsCategory | undefined,
            sentiment,
          },
        );
        if (items === null) {
          return makeToolError(404, "NOT_FOUND", "Brand not found.");
        }
        return makeToolSuccess({ library, items });
      }

      const severity =
        typeof args.severity === "string" && args.severity.trim()
          ? (args.severity.trim() as SecurityIncidentSeverity)
          : undefined;
      const items = await listSecurityIncidentItems(
        db,
        auth.workspaceId,
        projectIdRes.value,
        brandIdRes.value,
        {
          status,
          category: category as SecurityIncidentCategory | undefined,
          severity,
        },
      );
      if (items === null) {
        return makeToolError(404, "NOT_FOUND", "Brand not found.");
      }
      return makeToolSuccess({ library, items });
    } catch (err) {
      return mapDomainErrorToToolOutcome(err, "Failed to list library items.");
    }
  }

  if (toolName === "submit_cited_draft") {
    const projectIdRes = requireArgString(args, "projectId");
    if (!projectIdRes.ok) return projectIdRes.outcome;
    const brandIdRes = requireArgString(args, "brandId");
    if (!brandIdRes.ok) return brandIdRes.outcome;
    const targetRes = requireArgString(args, "target");
    if (!targetRes.ok) return targetRes.outcome;

    const target = targetRes.value;
    if (
      target !== "external_comms" &&
      target !== "security_incidents" &&
      target !== "offer" &&
      target !== "branding" &&
      target !== "brand_activation" &&
      target !== "tarif" &&
      target !== "client_pool"
    ) {
      return {
        ok: false,
        kind: "protocol",
        code: -32602,
        message:
          'Argument "target" must be one of: external_comms, security_incidents, offer, branding, brand_activation, tarif, client_pool.',
      };
    }

    // Check target-specific PAT scope before parsing/validating payload.
    const scopeCheck = hasRequiredWriteScope(auth, target);
    if (!scopeCheck.allowed) {
      return makeToolError(
        403,
        "FORBIDDEN_SCOPE",
        scopeCheck.requiredScope === "agent:write_unlocked_tarif"
          ? `Target "${target}" requires opt-in scope "agent:write_unlocked_tarif".`
          : `Target "${target}" requires scope "${scopeCheck.requiredScope}".`,
        { requiredScope: scopeCheck.requiredScope, target },
      );
    }

    if (!isPlainObject(args.payload)) {
      return {
        ok: false,
        kind: "protocol",
        code: -32602,
        message: 'Missing required object argument "payload".',
      };
    }

    // Explicitly construct draft body without ever forwarding client-supplied `actor`.
    const candidateDraft = {
      target,
      ...(typeof args.sourceAgent === "string" && args.sourceAgent.trim()
        ? { sourceAgent: args.sourceAgent.trim() }
        : { sourceAgent: "perca-perche" }),
      ...(typeof args.itemId === "string" && args.itemId.trim()
        ? { itemId: args.itemId.trim() }
        : {}),
      ...(typeof args.offerId === "string" && args.offerId.trim()
        ? { offerId: args.offerId.trim() }
        : {}),
      ...(typeof args.campaignId === "string" && args.campaignId.trim()
        ? { campaignId: args.campaignId.trim() }
        : {}),
      ...(typeof args.scheduleId === "string" && args.scheduleId.trim()
        ? { scheduleId: args.scheduleId.trim() }
        : {}),
      payload: args.payload,
      citations: Array.isArray(args.citations) ? args.citations : [],
    };

    const parsed = unifiedDraftSchema.safeParse(candidateDraft);
    if (!parsed.success) {
      return makeToolError(
        400,
        "VALIDATION_ERROR",
        "Invalid agent draft payload.",
        {
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            message: issue.message,
            code: issue.code,
          })),
        },
      );
    }

    try {
      // Intentionally omit `mediaCache` so `brand_activation` drafts strictly
      // enforce `{ autoCacheMedia: false }` with zero outbound media fetches.
      const result = await submitAgentDraft(
        db,
        auth,
        projectIdRes.value,
        brandIdRes.value,
        parsed.data as UnifiedAgentDraftInput,
      );
      if (!result) {
        return makeToolError(404, "NOT_FOUND", "Brand not found.");
      }
      return makeToolSuccess(result);
    } catch (err) {
      return mapDomainErrorToToolOutcome(err, "Failed to submit agent draft.");
    }
  }

  return {
    ok: false,
    kind: "protocol",
    code: -32602,
    message: sanitizeAgentOutput(`Unknown tool: "${toolName}"`),
  };
}
