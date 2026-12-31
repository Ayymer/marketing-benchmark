import crypto from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { AppDbOrTx } from "../db/client.js";
import { canonicalJsonStringify, toCanonicalUtcMsIso } from "../db/jsonb.js";
import {
  approvalTokens,
  brandingDrafts,
  brandProfiles,
  brandSearchSnippets,
  cachedMediaAssets,
  campaigns,
  clientPoolEstimates,
  collectorCache,
  connectorSecrets,
  externalCommsItems,
  feeScheduleSnapshots,
  feeSchedules,
  folders,
  manualCaptures,
  observations,
  offerCampaigns,
  offers,
  paidOperationAttempts,
  paidOperations,
  priceChartItems,
  projectBrands,
  projects,
  runs,
  securityIncidentsItems,
  swipeBoardItems,
  swipeBoards,
  tarifPdfWatches,
  workspaceMediaSettings,
} from "../db/schema/index.js";
import {
  MIGRATION_MANIFEST_CACHE_KEY_PREFIX,
  MIGRATION_PUB_CACHE_KEY_PREFIX,
} from "../paid/canonical.js";
import {
  buildLegacyV0Aad,
  buildWorkspaceV1Aad,
  computeSecretFingerprint,
  decryptSecret,
  VAULT_KEY_VERSION_LEGACY,
  VAULT_KEY_VERSION_V1,
} from "../vault/crypto.js";
import {
  resolveVaultMasterKey,
  type VaultKeyProviderOptions,
} from "../vault/key-provider.js";
import type { NormalizedSqliteDataset } from "./lineage.js";
import {
  type ManifestParityCheck,
  MIGRATED_DOMAIN_TABLES,
  type MigratedDomainTableName,
  type MigrationBlobManifest,
  type SourceBlobDigestEntry,
  type SourceMigrationManifest,
  type SourceTableManifestEntry,
} from "./types.js";

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function isoReq(value: Date | string | null | undefined): string {
  if (value === null || value === undefined) return "";
  return toCanonicalUtcMsIso(value);
}

function isoOpt(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toCanonicalUtcMsIso(value);
}

function numOpt(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

function strOpt(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function boolOpt(value: boolean | null | undefined): boolean | null {
  if (value === null || value === undefined) return null;
  return Boolean(value);
}

function hashRowsSortedByPk(
  entries: Array<{ pk: string; logical: Record<string, unknown> }>,
): SourceTableManifestEntry {
  const sorted = [...entries].sort((a, b) => a.pk.localeCompare(b.pk));
  const primaryKeys = sorted.map((e) => e.pk);
  const tableDigest = sha256Hex(
    canonicalJsonStringify(sorted.map((e) => e.logical)),
  );
  return {
    rowCount: sorted.length,
    primaryKeys,
    tableDigest,
  };
}

/**
 * Preserves exact input sequence order (used for `fee_schedule_snapshots` so
 * `rowid ASC -> seq ASC` ordering is part of the table digest!).
 */
function hashRowsOrdered(
  entries: Array<{ pk: string; logical: Record<string, unknown> }>,
): SourceTableManifestEntry {
  const primaryKeys = entries.map((e) => e.pk);
  const tableDigest = sha256Hex(
    canonicalJsonStringify(entries.map((e) => e.logical)),
  );
  return {
    rowCount: entries.length,
    primaryKeys,
    tableDigest,
  };
}

function computeOverallDigest(
  tables: Record<MigratedDomainTableName, SourceTableManifestEntry>,
  blobs: readonly SourceBlobDigestEntry[],
): string {
  const tableSummary: Record<
    string,
    { rowCount: number; tableDigest: string }
  > = {};
  for (const t of MIGRATED_DOMAIN_TABLES) {
    tableSummary[t] = {
      rowCount: tables[t].rowCount,
      tableDigest: tables[t].tableDigest,
    };
  }
  const sortedBlobs = [...blobs]
    .map((b) => ({
      kind: b.kind,
      recordIds: [...b.recordIds].sort(),
      contentSha256: b.contentSha256,
      sizeBytes: b.sizeBytes,
    }))
    .sort((a, b) =>
      `${a.kind}:${a.recordIds.join(",")}`.localeCompare(
        `${b.kind}:${b.recordIds.join(",")}`,
      ),
    );
  return sha256Hex(
    canonicalJsonStringify({
      manifestVersion: 1,
      tables: tableSummary,
      blobs: sortedBlobs,
    }),
  );
}

/* =========================================================================
 * Canonical Logical Projections (Shared Identically by Source & Target!)
 * ========================================================================= */

const projectFolder = (r: {
  id: string;
  workspaceId: string;
  name: string;
  position?: number;
  createdAt?: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    workspaceId: r.workspaceId,
    name: r.name,
    position: Number(r.position ?? 0),
    createdAt: isoReq(r.createdAt),
  },
});

const projectProject = (r: {
  id: string;
  workspaceId: string;
  folderId?: string | null;
  name: string;
  description?: string;
  country?: string;
  presetId?: string | null;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    workspaceId: r.workspaceId,
    folderId: strOpt(r.folderId),
    name: r.name,
    description: r.description ?? "",
    country: r.country ?? "FR",
    presetId: strOpt(r.presetId),
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectBrand = (r: {
  id: string;
  projectId: string;
  domain: string;
  name: string;
  position?: number;
  aliasesJson?: string[];
  overridesJson?: Record<string, unknown>;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    domain: r.domain,
    name: r.name,
    position: Number(r.position ?? 0),
    aliasesJson: r.aliasesJson ?? [],
    overridesJson: r.overridesJson ?? {},
  },
});

const projectRun = (r: {
  id: string;
  projectId: string;
  status: string;
  layerScope: string;
  inputsSnapshotJson: Record<string, unknown>;
  quotedCostUsd?: number;
  actualCostUsd?: number | null;
  costStatus?: string;
  progressJson?: Record<string, unknown>;
  revision?: number;
  startedAt: Date | string;
  updatedAt?: Date | string | null;
  dispatchedAt?: Date | string | null;
  completedAt?: Date | string | null;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    status: r.status,
    layerScope: r.layerScope,
    inputsSnapshotJson: r.inputsSnapshotJson,
    quotedCostUsd: Number(r.quotedCostUsd ?? 0),
    actualCostUsd: numOpt(r.actualCostUsd),
    costStatus: r.costStatus ?? "free",
    progressJson: r.progressJson ?? {},
    revision: Number(r.revision ?? 0),
    startedAt: isoReq(r.startedAt),
    updatedAt: isoOpt(r.updatedAt),
    dispatchedAt: isoOpt(r.dispatchedAt),
    completedAt: isoOpt(r.completedAt),
  },
});

const projectObservation = (r: {
  id: string;
  projectId: string;
  runId: string;
  brandId: string;
  capability: string;
  provider: string;
  endpoint: string;
  schemaVersion: string;
  status: string;
  latencyMs?: number;
  cached?: boolean;
  costUsd?: number;
  evidenceJson?: Record<string, unknown>;
  typedValueJson?: Record<string, unknown>;
  warningsJson?: string[];
  linksJson?: unknown[];
  errorJson?: Record<string, unknown> | null;
  fetchedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    runId: r.runId,
    brandId: r.brandId,
    capability: r.capability,
    provider: r.provider,
    endpoint: r.endpoint,
    schemaVersion: r.schemaVersion,
    status: r.status,
    latencyMs: Number(r.latencyMs ?? 0),
    cached: Boolean(r.cached ?? false),
    costUsd: Number(r.costUsd ?? 0),
    evidenceJson: r.evidenceJson ?? {},
    typedValueJson: r.typedValueJson ?? {},
    warningsJson: r.warningsJson ?? [],
    linksJson: r.linksJson ?? [],
    errorJson: r.errorJson ?? null,
    fetchedAt: isoReq(r.fetchedAt),
  },
});

const projectCollectorCache = (r: {
  workspaceId: string;
  cacheKey: string;
  capability: string;
  provider: string;
  domain: string;
  payloadJson: Record<string, unknown>;
  fetchedAt: Date | string;
  expiresAt: Date | string;
}) => ({
  pk: r.cacheKey,
  logical: {
    workspaceId: r.workspaceId,
    cacheKey: r.cacheKey,
    capability: r.capability,
    provider: r.provider,
    domain: r.domain,
    payloadJson: r.payloadJson,
    fetchedAt: isoReq(r.fetchedAt),
    expiresAt: isoReq(r.expiresAt),
  },
});

// P0.4: Full cryptographic tuple for unrotated key_version = 0 secrets so any
// ciphertext, IV, auth tag, key_version, or ID tampering breaks tableDigest immediately!
const projectConnectorSecret = (r: {
  id: string;
  workspaceId: string;
  secretKey: string;
  provider: string;
  keyVersion?: number;
  wrappedDekB64?: string | null;
  ciphertextB64: string;
  ivB64: string;
  authTagB64: string;
  fingerprintSha256: string;
  hintLast4: string;
  lastVerifiedAt?: Date | string | null;
}) => ({
  pk: r.secretKey,
  logical: {
    id: r.id,
    workspaceId: r.workspaceId,
    secretKey: r.secretKey,
    provider: r.provider,
    keyVersion: Number(r.keyVersion ?? VAULT_KEY_VERSION_LEGACY),
    wrappedDekB64: strOpt(r.wrappedDekB64),
    ciphertextB64: r.ciphertextB64,
    ivB64: r.ivB64,
    authTagB64: r.authTagB64,
    fingerprintSha256: r.fingerprintSha256,
    hintLast4: r.hintLast4,
    lastVerifiedAt: isoOpt(r.lastVerifiedAt),
  },
});

// Normalizes unconsumed token `expiresAt` to "EXPIRED_AT_CUTOVER" so repeated `--resume-verified`
// runs at a later wall-clock time match deterministically (while verification independently
// enforces `expiresAt <= now` and `inputsHashVersion === 1`!).
const projectApprovalToken = (r: {
  tokenId: string;
  workspaceId: string;
  projectId: string;
  endpoint: string;
  inputsHash: string;
  inputsHashVersion?: number;
  credentialFingerprint: string;
  quotedTotalUsd: number;
  unitPriceMicro?: number;
  uncachedTargetsJson?: string;
  expiresAt: Date | string;
  consumedAt?: Date | string | null;
}) => {
  const consumed = isoOpt(r.consumedAt);
  return {
    pk: r.tokenId,
    logical: {
      tokenId: r.tokenId,
      workspaceId: r.workspaceId,
      projectId: r.projectId,
      endpoint: r.endpoint,
      inputsHash: r.inputsHash,
      inputsHashVersion: Number(r.inputsHashVersion ?? 1),
      credentialFingerprint: r.credentialFingerprint,
      quotedTotalUsd: Number(r.quotedTotalUsd),
      unitPriceMicro: Number(r.unitPriceMicro ?? 0),
      uncachedTargetsJson: r.uncachedTargetsJson ?? "[]",
      expiresAt: consumed === null ? "EXPIRED_AT_CUTOVER" : isoReq(r.expiresAt),
      consumedAt: consumed,
    },
  };
};

const projectPaidAttempt = (r: {
  id: string;
  workspaceId: string;
  operationKey: string;
  approvalTokenId: string;
  projectId?: string | null;
  runId?: string | null;
  pgBossJobId?: string | null;
  ownerGenerationToken: string;
  status: string;
  idempotencyKey: string;
  unitPriceMicro?: number;
  credentialFingerprint: string;
  reservedAt: Date | string;
  dispatchedAt?: Date | string | null;
  completedAt?: Date | string | null;
  leaseExpiresAt: Date | string;
  resolutionAuditJson?: Record<string, unknown> | null;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    workspaceId: r.workspaceId,
    operationKey: r.operationKey,
    approvalTokenId: r.approvalTokenId,
    projectId: strOpt(r.projectId),
    runId: strOpt(r.runId),
    pgBossJobId: strOpt(r.pgBossJobId),
    ownerGenerationToken: r.ownerGenerationToken,
    status: r.status,
    idempotencyKey: r.idempotencyKey,
    unitPriceMicro: Number(r.unitPriceMicro ?? 0),
    credentialFingerprint: r.credentialFingerprint,
    reservedAt: isoReq(r.reservedAt),
    dispatchedAt: isoOpt(r.dispatchedAt),
    completedAt: isoOpt(r.completedAt),
    leaseExpiresAt: isoReq(r.leaseExpiresAt),
    resolutionAuditJson: r.resolutionAuditJson ?? null,
  },
});

const projectPaidOperation = (r: {
  workspaceId: string;
  operationKey: string;
  endpoint: string;
  metaPageId: string;
  country: string;
  projectId?: string | null;
  runId?: string | null;
  approvalTokenId?: string | null;
  lastAttemptId?: string | null;
  idempotencyKey: string;
  status: string;
  startedAt: Date | string;
  updatedAt: Date | string;
  expiresAt: Date | string;
  resolutionAuditJson?: Record<string, unknown> | null;
}) => ({
  pk: r.operationKey,
  logical: {
    workspaceId: r.workspaceId,
    operationKey: r.operationKey,
    endpoint: r.endpoint,
    metaPageId: r.metaPageId,
    country: r.country,
    projectId: strOpt(r.projectId),
    runId: strOpt(r.runId),
    approvalTokenId: strOpt(r.approvalTokenId),
    lastAttemptId: strOpt(r.lastAttemptId),
    idempotencyKey: r.idempotencyKey,
    status: r.status,
    startedAt: isoReq(r.startedAt),
    updatedAt: isoReq(r.updatedAt),
    expiresAt: isoReq(r.expiresAt),
    resolutionAuditJson: r.resolutionAuditJson ?? null,
  },
});

const projectBrandProfile = (r: {
  brandId: string;
  targetAudience?: string;
  valueProposition?: string;
  toneOfVoice?: string;
  visualGuidelines?: string;
  editorialNotes?: string;
  lockedFieldsJson?: string[];
  draftSourcesJson?: unknown[];
  reasonsToBelieveJson?: unknown[];
  showcaseItemsJson?: unknown[];
  revision?: number;
  updatedAt: Date | string;
}) => ({
  pk: r.brandId,
  logical: {
    brandId: r.brandId,
    targetAudience: r.targetAudience ?? "",
    valueProposition: r.valueProposition ?? "",
    toneOfVoice: r.toneOfVoice ?? "",
    visualGuidelines: r.visualGuidelines ?? "",
    editorialNotes: r.editorialNotes ?? "",
    lockedFieldsJson: r.lockedFieldsJson ?? [],
    draftSourcesJson: r.draftSourcesJson ?? [],
    reasonsToBelieveJson: r.reasonsToBelieveJson ?? [],
    showcaseItemsJson: r.showcaseItemsJson ?? [],
    revision: Number(r.revision ?? 0),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectBrandSnippet = (r: {
  id: string;
  projectId: string;
  brandId: string;
  engine?: string;
  query: string;
  locale?: string;
  capturedDate: string;
  publisher?: string;
  url: string;
  snippet: string;
  createdAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    engine: r.engine ?? "Google",
    query: r.query,
    locale: r.locale ?? "fr-FR",
    capturedDate: r.capturedDate,
    publisher: r.publisher ?? "",
    url: r.url,
    snippet: r.snippet,
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectBrandingDraft = (r: {
  id: string;
  projectId: string;
  brandId: string;
  status?: string;
  sourceAgent?: string;
  baseSnapshotFingerprint: string;
  proposedFieldsJson?: Record<string, unknown>;
  citationsJson?: unknown[];
  notes?: string;
  revision?: number;
  createdAt: Date | string;
  reviewedAt?: Date | string | null;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    status: r.status ?? "pending",
    sourceAgent: r.sourceAgent ?? "",
    baseSnapshotFingerprint: r.baseSnapshotFingerprint,
    proposedFieldsJson: r.proposedFieldsJson ?? {},
    citationsJson: r.citationsJson ?? [],
    notes: r.notes ?? "",
    revision: Number(r.revision ?? 0),
    createdAt: isoReq(r.createdAt),
    reviewedAt: isoOpt(r.reviewedAt),
  },
});

const projectOffer = (r: {
  id: string;
  projectId: string;
  brandId: string;
  title: string;
  category?: string;
  priceSummary?: string;
  conditions?: string;
  welcomeBonus?: string;
  targetInsight?: string;
  sourceUrl?: string | null;
  status?: string;
  lockedFieldsJson?: string[];
  position?: number;
  revision?: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    title: r.title,
    category: r.category ?? "",
    priceSummary: r.priceSummary ?? "",
    conditions: r.conditions ?? "",
    welcomeBonus: r.welcomeBonus ?? "",
    targetInsight: r.targetInsight ?? "",
    sourceUrl: strOpt(r.sourceUrl),
    status: r.status ?? "active",
    lockedFieldsJson: r.lockedFieldsJson ?? [],
    position: Number(r.position ?? 0),
    revision: Number(r.revision ?? 0),
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectPriceChartItem = (r: {
  id: string;
  projectId: string;
  brandId: string;
  metricKey: string;
  metricLabel: string;
  valueText?: string;
  notes?: string;
  sourceUrl?: string | null;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    metricKey: r.metricKey,
    metricLabel: r.metricLabel,
    valueText: r.valueText ?? "",
    notes: r.notes ?? "",
    sourceUrl: strOpt(r.sourceUrl),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectCampaign = (r: {
  id: string;
  projectId: string;
  brandId: string;
  name: string;
  status?: string;
  objective?: string;
  targetAudience?: string;
  keyMessage?: string;
  ctaText?: string;
  landingUrl?: string | null;
  startDate?: string | null;
  endDate?: string | null;
  estimatedReach?: string | null;
  sourceType?: string;
  channel?: string;
  country?: string;
  format?: string;
  theme?: string;
  targetSegment?: string;
  provenance?: string;
  confidenceScore?: number | null;
  sourceCitationsJson?: unknown[];
  adsJson?: unknown[];
  lockedFieldsJson?: string[];
  revision?: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    name: r.name,
    status: r.status ?? "active",
    objective: r.objective ?? "",
    targetAudience: r.targetAudience ?? "",
    keyMessage: r.keyMessage ?? "",
    ctaText: r.ctaText ?? "",
    landingUrl: strOpt(r.landingUrl),
    startDate: strOpt(r.startDate),
    endDate: strOpt(r.endDate),
    estimatedReach: strOpt(r.estimatedReach),
    sourceType: r.sourceType ?? "manual",
    channel: r.channel ?? "meta",
    country: r.country ?? "FR",
    format: r.format ?? "image",
    theme: r.theme ?? "other",
    targetSegment: r.targetSegment ?? "general_brand",
    provenance: r.provenance ?? "observed",
    confidenceScore: numOpt(r.confidenceScore),
    sourceCitationsJson: r.sourceCitationsJson ?? [],
    adsJson: r.adsJson ?? [],
    lockedFieldsJson: r.lockedFieldsJson ?? [],
    revision: Number(r.revision ?? 0),
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectOfferCampaign = (r: {
  brandId: string;
  offerId: string;
  campaignId: string;
}) => ({
  pk: `${r.offerId}:${r.campaignId}`,
  logical: {
    brandId: r.brandId,
    offerId: r.offerId,
    campaignId: r.campaignId,
  },
});

// Excludes random generation UUID in `storedRelPath` (checked independently by workspace prefix + streamed SHA-256!)
const projectManualCapture = (r: {
  id: string;
  projectId: string;
  brandId: string;
  section: string;
  slotKey: string;
  title: string;
  notes?: string;
  fileName: string;
  contentSha256?: string | null;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date | string;
  flowId?: string | null;
  flowName?: string | null;
  flowCategory?: string | null;
  stepOrder?: number | null;
  stepCaption?: string | null;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    section: r.section,
    slotKey: r.slotKey,
    title: r.title,
    notes: r.notes ?? "",
    fileName: r.fileName,
    contentSha256: strOpt(r.contentSha256),
    mimeType: r.mimeType,
    sizeBytes: Number(r.sizeBytes),
    createdAt: isoReq(r.createdAt),
    flowId: strOpt(r.flowId),
    flowName: strOpt(r.flowName),
    flowCategory: strOpt(r.flowCategory),
    stepOrder: numOpt(r.stepOrder),
    stepCaption: strOpt(r.stepCaption),
  },
});

const projectExternalComm = (r: {
  id: string;
  projectId: string;
  brandId: string;
  title: string;
  category?: string;
  summary?: string;
  sourceUrl?: string | null;
  publishedAt?: string | null;
  sentiment?: string;
  status?: string;
  humanLocked?: boolean;
  citationsJson?: unknown[];
  createdBy?: string;
  revision?: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    title: r.title,
    category: r.category ?? "other",
    summary: r.summary ?? "",
    sourceUrl: strOpt(r.sourceUrl),
    publishedAt: strOpt(r.publishedAt),
    sentiment: r.sentiment ?? "neutral",
    status: r.status ?? "draft",
    humanLocked: Boolean(r.humanLocked ?? false),
    citationsJson: r.citationsJson ?? [],
    createdBy: r.createdBy ?? "human",
    revision: Number(r.revision ?? 0),
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectSecurityIncident = (r: {
  id: string;
  projectId: string;
  brandId: string;
  title: string;
  category?: string;
  severity?: string;
  summary?: string;
  sourceUrl?: string | null;
  occurredAt?: string | null;
  status?: string;
  humanLocked?: boolean;
  citationsJson?: unknown[];
  createdBy?: string;
  revision?: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    title: r.title,
    category: r.category ?? "other",
    severity: r.severity ?? "medium",
    summary: r.summary ?? "",
    sourceUrl: strOpt(r.sourceUrl),
    occurredAt: strOpt(r.occurredAt),
    status: r.status ?? "draft",
    humanLocked: Boolean(r.humanLocked ?? false),
    citationsJson: r.citationsJson ?? [],
    createdBy: r.createdBy ?? "human",
    revision: Number(r.revision ?? 0),
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectSwipeBoard = (r: {
  id: string;
  projectId: string;
  name: string;
  description?: string;
  revision?: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    name: r.name,
    description: r.description ?? "",
    revision: Number(r.revision ?? 0),
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectSwipeBoardItem = (r: {
  id: string;
  boardId: string;
  projectId: string;
  brandId: string;
  itemType: string;
  refId: string;
  title: string;
  notes?: string;
  thumbnailUrl?: string | null;
  sourceUrl?: string | null;
  tagsJson?: string[];
  position?: number;
  createdAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    boardId: r.boardId,
    projectId: r.projectId,
    brandId: r.brandId,
    itemType: r.itemType,
    refId: r.refId,
    title: r.title,
    notes: r.notes ?? "",
    thumbnailUrl: strOpt(r.thumbnailUrl),
    sourceUrl: strOpt(r.sourceUrl),
    tagsJson: r.tagsJson ?? [],
    position: Number(r.position ?? 0),
    createdAt: isoReq(r.createdAt),
  },
});

const projectWorkspaceMediaSettings = (
  r: {
    workspaceId: string;
    channelVideoPoliciesJson?: Record<string, boolean>;
    maxCacheMb?: number;
    reservedBytes?: number;
    updatedAt: Date | string;
  },
  willSeedDefaultMediaSettings: boolean,
) => ({
  pk: r.workspaceId,
  logical: {
    workspaceId: r.workspaceId,
    channelVideoPoliciesJson: r.channelVideoPoliciesJson ?? {},
    maxCacheMb: Number(r.maxCacheMb ?? 2048),
    reservedBytes: Number(r.reservedBytes ?? 0),
    updatedAt: willSeedDefaultMediaSettings
      ? "SEEDED_DEFAULT"
      : isoReq(r.updatedAt),
  },
});

// Excludes random generation UUID in `localRelPath` (checked independently by workspace prefix + streamed SHA-256!)
const projectCachedMediaAsset = (r: {
  id: string;
  workspaceId: string;
  contentSha256: string;
  sourceUrl: string;
  localRelPath: string;
  mimeType: string;
  mediaKind: string;
  width?: number | null;
  height?: number | null;
  durationSec?: number | null;
  sizeBytes?: number;
  resolutionCap?: string | null;
  status?: string;
  refCount?: number;
  createdAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    workspaceId: r.workspaceId,
    contentSha256: r.contentSha256,
    sourceUrl: r.sourceUrl,
    hasBlob: r.localRelPath.length > 0,
    mimeType: r.mimeType,
    mediaKind: r.mediaKind,
    width: numOpt(r.width),
    height: numOpt(r.height),
    durationSec: numOpt(r.durationSec),
    sizeBytes: Number(r.sizeBytes ?? 0),
    resolutionCap: strOpt(r.resolutionCap),
    status: r.status ?? "cached",
    refCount: Number(r.refCount ?? 0),
    createdAt: isoReq(r.createdAt),
  },
});

const projectFeeSchedule = (r: {
  id: string;
  projectId: string;
  brandId?: string | null;
  bankName: string;
  offerName: string;
  isMarketBenchmark?: boolean;
  syncKey?: string | null;
  effectiveDate?: string | null;
  sourceType?: string;
  sourcePdfUrl?: string | null;
  sourcePdfSha256?: string | null;
  humanLocked?: boolean;
  createdBy?: string;
  citationsJson?: unknown[];
  monthlySubscriptionEur?: number | null;
  annualAccountFeeEur?: number | null;
  annualCardFeeEur?: number | null;
  inactivityFeeMonthEur?: number | null;
  freeEurAtmUnlimited?: boolean | null;
  freeEurAtmCountMonth?: number | null;
  freeEurAtmAmountMonthEur?: number | null;
  paidAtmFeeEur?: number | null;
  paidAtmFeePct?: number | null;
  fxPaymentPct?: number | null;
  fxPaymentFixedEur?: number | null;
  fxWithdrawalPct?: number | null;
  fxWithdrawalFixedEur?: number | null;
  interventionCommissionEur?: number | null;
  sepaRejectFeeEur?: number | null;
  overdraftRateTaegPct?: number | null;
  linkedOfferId?: string | null;
  frontDoorHook?: string;
  revenueLeversJson?: unknown[];
  monetizationNote?: string;
  revision?: number;
  createdAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: strOpt(r.brandId),
    bankName: r.bankName,
    offerName: r.offerName,
    isMarketBenchmark: Boolean(r.isMarketBenchmark ?? false),
    syncKey: strOpt(r.syncKey),
    effectiveDate: strOpt(r.effectiveDate),
    sourceType: r.sourceType ?? "manual",
    sourcePdfUrl: strOpt(r.sourcePdfUrl),
    sourcePdfSha256: strOpt(r.sourcePdfSha256),
    humanLocked: Boolean(r.humanLocked ?? false),
    createdBy: r.createdBy ?? "human",
    citationsJson: r.citationsJson ?? [],
    monthlySubscriptionEur: numOpt(r.monthlySubscriptionEur),
    annualAccountFeeEur: numOpt(r.annualAccountFeeEur),
    annualCardFeeEur: numOpt(r.annualCardFeeEur),
    inactivityFeeMonthEur: numOpt(r.inactivityFeeMonthEur),
    freeEurAtmUnlimited: boolOpt(r.freeEurAtmUnlimited),
    freeEurAtmCountMonth: numOpt(r.freeEurAtmCountMonth),
    freeEurAtmAmountMonthEur: numOpt(r.freeEurAtmAmountMonthEur),
    paidAtmFeeEur: numOpt(r.paidAtmFeeEur),
    paidAtmFeePct: numOpt(r.paidAtmFeePct),
    fxPaymentPct: numOpt(r.fxPaymentPct),
    fxPaymentFixedEur: numOpt(r.fxPaymentFixedEur),
    fxWithdrawalPct: numOpt(r.fxWithdrawalPct),
    fxWithdrawalFixedEur: numOpt(r.fxWithdrawalFixedEur),
    interventionCommissionEur: numOpt(r.interventionCommissionEur),
    sepaRejectFeeEur: numOpt(r.sepaRejectFeeEur),
    overdraftRateTaegPct: numOpt(r.overdraftRateTaegPct),
    linkedOfferId: strOpt(r.linkedOfferId),
    frontDoorHook: r.frontDoorHook ?? "",
    revenueLeversJson: r.revenueLeversJson ?? [],
    monetizationNote: r.monetizationNote ?? "",
    revision: Number(r.revision ?? 0),
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectTarifPdfWatch = (r: {
  id: string;
  projectId: string;
  brandId: string;
  label: string;
  pdfUrl: string;
  etag?: string | null;
  lastModified?: string | null;
  lastSha256?: string | null;
  lastByteLength?: number | null;
  lastCheckedAt?: Date | string | null;
  lastChangedAt?: Date | string | null;
  status?: string;
  lastError?: string | null;
  createdAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    label: r.label,
    pdfUrl: r.pdfUrl,
    etag: strOpt(r.etag),
    lastModified: strOpt(r.lastModified),
    lastSha256: strOpt(r.lastSha256),
    lastByteLength: numOpt(r.lastByteLength),
    lastCheckedAt: isoOpt(r.lastCheckedAt),
    lastChangedAt: isoOpt(r.lastChangedAt),
    status: r.status ?? "active",
    lastError: strOpt(r.lastError),
    createdAt: isoReq(r.createdAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

const projectFeeScheduleSnapshot = (r: {
  id: string;
  feeScheduleId: string;
  projectId: string;
  brandId?: string | null;
  capturedAt: Date | string;
  sourceType: string;
  sourcePdfSha256?: string | null;
  feesJson: Record<string, unknown>;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    feeScheduleId: r.feeScheduleId,
    projectId: r.projectId,
    brandId: strOpt(r.brandId),
    capturedAt: isoReq(r.capturedAt),
    sourceType: r.sourceType,
    sourcePdfSha256: strOpt(r.sourcePdfSha256),
    feesJson: r.feesJson,
  },
});

const projectClientPoolEstimate = (r: {
  id: string;
  projectId: string;
  brandId: string;
  confidence?: string;
  acquisitionDemographicsJson?: Record<string, unknown>;
  geoDistributionJson?: Record<string, unknown>;
  segmentSignalsJson?: unknown[];
  personaMixJson?: Record<string, unknown>;
  humanLocked?: boolean;
  createdBy?: string;
  citationsJson?: unknown[];
  revision?: number;
  computedAt: Date | string;
  updatedAt: Date | string;
}) => ({
  pk: r.id,
  logical: {
    id: r.id,
    projectId: r.projectId,
    brandId: r.brandId,
    confidence: r.confidence ?? "low",
    acquisitionDemographicsJson: r.acquisitionDemographicsJson ?? {},
    geoDistributionJson: r.geoDistributionJson ?? {},
    segmentSignalsJson: r.segmentSignalsJson ?? [],
    personaMixJson: r.personaMixJson ?? {},
    humanLocked: Boolean(r.humanLocked ?? false),
    createdBy: r.createdBy ?? "human",
    citationsJson: r.citationsJson ?? [],
    revision: Number(r.revision ?? 0),
    computedAt: isoReq(r.computedAt),
    updatedAt: isoReq(r.updatedAt),
  },
});

/**
 * Builds the deterministic Source Migration Manifest (P0.4) containing complete
 * primary-key inventories, canonical per-table & overall logical row digests,
 * and per-blob source SHA-256 + byte lengths.
 */
export function buildSourceMigrationManifest(params: {
  dataset: NormalizedSqliteDataset;
  blobManifest: MigrationBlobManifest;
  sourceDbSha256: string;
}): SourceMigrationManifest {
  const { dataset, blobManifest, sourceDbSha256 } = params;
  const seedFlag = dataset.lineage.willSeedDefaultMediaSettings;

  const orderedSnapshots = [...dataset.feeScheduleSnapshots].sort(
    (a, b) => a.legacyRowid - b.legacyRowid,
  );

  const tables: Record<MigratedDomainTableName, SourceTableManifestEntry> = {
    folders: hashRowsSortedByPk(dataset.folders.map(projectFolder)),
    projects: hashRowsSortedByPk(dataset.projects.map(projectProject)),
    project_brands: hashRowsSortedByPk(dataset.projectBrands.map(projectBrand)),
    runs: hashRowsSortedByPk(dataset.runs.map(projectRun)),
    observations: hashRowsSortedByPk(
      dataset.observations.map(projectObservation),
    ),
    collector_cache: hashRowsSortedByPk(
      dataset.collectorCache.map(projectCollectorCache),
    ),
    connector_secrets: hashRowsSortedByPk(
      dataset.connectorSecrets.map(projectConnectorSecret),
    ),
    approval_tokens: hashRowsSortedByPk(
      dataset.approvalTokens.map(projectApprovalToken),
    ),
    paid_operation_attempts: hashRowsSortedByPk(
      dataset.paidOperationAttempts.map(projectPaidAttempt),
    ),
    paid_operations: hashRowsSortedByPk(
      dataset.paidOperations.map(projectPaidOperation),
    ),
    brand_profiles: hashRowsSortedByPk(
      dataset.brandProfiles.map(projectBrandProfile),
    ),
    brand_search_snippets: hashRowsSortedByPk(
      dataset.brandSearchSnippets.map(projectBrandSnippet),
    ),
    branding_drafts: hashRowsSortedByPk(
      dataset.brandingDrafts.map(projectBrandingDraft),
    ),
    offers: hashRowsSortedByPk(dataset.offers.map(projectOffer)),
    price_chart_items: hashRowsSortedByPk(
      dataset.priceChartItems.map(projectPriceChartItem),
    ),
    campaigns: hashRowsSortedByPk(dataset.campaigns.map(projectCampaign)),
    offer_campaigns: hashRowsSortedByPk(
      dataset.offerCampaigns.map(projectOfferCampaign),
    ),
    manual_captures: hashRowsSortedByPk(
      dataset.manualCaptures.map((c) => projectManualCapture(c.row)),
    ),
    external_comms_items: hashRowsSortedByPk(
      dataset.externalCommsItems.map(projectExternalComm),
    ),
    security_incidents_items: hashRowsSortedByPk(
      dataset.securityIncidentsItems.map(projectSecurityIncident),
    ),
    swipe_boards: hashRowsSortedByPk(
      dataset.swipeBoards.map(projectSwipeBoard),
    ),
    swipe_board_items: hashRowsSortedByPk(
      dataset.swipeBoardItems.map(projectSwipeBoardItem),
    ),
    workspace_media_settings: hashRowsSortedByPk(
      dataset.workspaceMediaSettings.map((r) =>
        projectWorkspaceMediaSettings(r, seedFlag),
      ),
    ),
    cached_media_assets: hashRowsSortedByPk(
      dataset.cachedMediaAssets.map((m) => projectCachedMediaAsset(m.row)),
    ),
    fee_schedules: hashRowsSortedByPk(
      dataset.feeSchedules.map(projectFeeSchedule),
    ),
    tarif_pdf_watches: hashRowsSortedByPk(
      dataset.tarifPdfWatches.map(projectTarifPdfWatch),
    ),
    fee_schedule_snapshots: hashRowsOrdered(
      orderedSnapshots.map((s) => projectFeeScheduleSnapshot(s.row)),
    ),
    client_pool_estimates: hashRowsSortedByPk(
      dataset.clientPoolEstimates.map(projectClientPoolEstimate),
    ),
  };

  const blobs: SourceBlobDigestEntry[] = blobManifest.entries.map((e) => ({
    kind: e.kind,
    recordIds: [...e.recordIds].sort(),
    sourceRelPath: e.sourceRelPath,
    contentSha256: e.contentSha256,
    sizeBytes: e.sizeBytes,
  }));

  const overallDigest = computeOverallDigest(tables, blobs);

  return {
    manifestVersion: 1,
    workspaceId: dataset.workspaceId,
    lineage: dataset.lineage.lineage,
    sourceDbSha256,
    willSeedDefaultMediaSettings: seedFlag,
    overallDigest,
    tables,
    blobs,
  };
}

/**
 * Computes the canonical logical table digests directly from Postgres 16 for
 * `workspaceId` using the EXACT same logical projections as
 * `buildSourceMigrationManifest` (P0.4).
 */
export async function computeTargetWorkspaceManifestParity(params: {
  db: AppDbOrTx;
  workspaceId: string;
  expectedManifest: SourceMigrationManifest;
  sourceSecrets?: ReadonlyArray<typeof connectorSecrets.$inferInsert>;
  vaultOptions?: VaultKeyProviderOptions;
}): Promise<ManifestParityCheck> {
  const { db, workspaceId, expectedManifest, sourceSecrets, vaultOptions } =
    params;
  const seedFlag = expectedManifest.willSeedDefaultMediaSettings;

  const wsFolders = await db
    .select()
    .from(folders)
    .where(eq(folders.workspaceId, workspaceId));
  const wsProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.workspaceId, workspaceId));
  const projectIds = wsProjects.map((p) => p.id);

  const wsBrands =
    projectIds.length > 0
      ? await db
          .select()
          .from(projectBrands)
          .where(inArray(projectBrands.projectId, projectIds))
      : [];
  const brandIds = wsBrands.map((b) => b.id);

  const wsRuns =
    projectIds.length > 0
      ? await db.select().from(runs).where(inArray(runs.projectId, projectIds))
      : [];
  const wsObservations =
    projectIds.length > 0
      ? await db
          .select()
          .from(observations)
          .where(inArray(observations.projectId, projectIds))
      : [];
  const wsCache = await db
    .select()
    .from(collectorCache)
    .where(
      and(
        eq(collectorCache.workspaceId, workspaceId),
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_PUB_CACHE_KEY_PREFIX})`,
        sql`NOT starts_with(${collectorCache.cacheKey}, ${MIGRATION_MANIFEST_CACHE_KEY_PREFIX})`,
      ),
    );
  const wsSecrets = await db
    .select()
    .from(connectorSecrets)
    .where(eq(connectorSecrets.workspaceId, workspaceId));
  const wsApprovalTokens = await db
    .select()
    .from(approvalTokens)
    .where(eq(approvalTokens.workspaceId, workspaceId));
  const wsPaidAttempts = await db
    .select()
    .from(paidOperationAttempts)
    .where(eq(paidOperationAttempts.workspaceId, workspaceId));
  const wsPaidOps = await db
    .select()
    .from(paidOperations)
    .where(eq(paidOperations.workspaceId, workspaceId));
  const wsBrandProfiles =
    brandIds.length > 0
      ? await db
          .select()
          .from(brandProfiles)
          .where(inArray(brandProfiles.brandId, brandIds))
      : [];
  const wsSnippets =
    projectIds.length > 0
      ? await db
          .select()
          .from(brandSearchSnippets)
          .where(inArray(brandSearchSnippets.projectId, projectIds))
      : [];
  const wsBrandingDrafts =
    projectIds.length > 0
      ? await db
          .select()
          .from(brandingDrafts)
          .where(inArray(brandingDrafts.projectId, projectIds))
      : [];
  const wsOffers =
    projectIds.length > 0
      ? await db
          .select()
          .from(offers)
          .where(inArray(offers.projectId, projectIds))
      : [];
  const wsPriceChart =
    projectIds.length > 0
      ? await db
          .select()
          .from(priceChartItems)
          .where(inArray(priceChartItems.projectId, projectIds))
      : [];
  const wsCampaigns =
    projectIds.length > 0
      ? await db
          .select()
          .from(campaigns)
          .where(inArray(campaigns.projectId, projectIds))
      : [];
  const wsOfferCampaigns =
    brandIds.length > 0
      ? await db
          .select()
          .from(offerCampaigns)
          .where(inArray(offerCampaigns.brandId, brandIds))
      : [];
  const wsCaptures =
    projectIds.length > 0
      ? await db
          .select()
          .from(manualCaptures)
          .where(inArray(manualCaptures.projectId, projectIds))
      : [];
  const wsExternalComms =
    projectIds.length > 0
      ? await db
          .select()
          .from(externalCommsItems)
          .where(inArray(externalCommsItems.projectId, projectIds))
      : [];
  const wsSecurityIncidents =
    projectIds.length > 0
      ? await db
          .select()
          .from(securityIncidentsItems)
          .where(inArray(securityIncidentsItems.projectId, projectIds))
      : [];
  const wsSwipeBoards =
    projectIds.length > 0
      ? await db
          .select()
          .from(swipeBoards)
          .where(inArray(swipeBoards.projectId, projectIds))
      : [];
  const wsSwipeBoardItems =
    projectIds.length > 0
      ? await db
          .select()
          .from(swipeBoardItems)
          .where(inArray(swipeBoardItems.projectId, projectIds))
      : [];
  const wsMediaSettings = await db
    .select()
    .from(workspaceMediaSettings)
    .where(eq(workspaceMediaSettings.workspaceId, workspaceId));
  const wsCachedMedia = await db
    .select()
    .from(cachedMediaAssets)
    .where(eq(cachedMediaAssets.workspaceId, workspaceId));
  const wsFeeSchedules =
    projectIds.length > 0
      ? await db
          .select()
          .from(feeSchedules)
          .where(inArray(feeSchedules.projectId, projectIds))
      : [];
  const wsTarifWatches =
    projectIds.length > 0
      ? await db
          .select()
          .from(tarifPdfWatches)
          .where(inArray(tarifPdfWatches.projectId, projectIds))
      : [];
  const wsSnapshots =
    projectIds.length > 0
      ? await db
          .select()
          .from(feeScheduleSnapshots)
          .where(inArray(feeScheduleSnapshots.projectId, projectIds))
          .orderBy(asc(feeScheduleSnapshots.seq))
      : [];
  const wsClientPool =
    projectIds.length > 0
      ? await db
          .select()
          .from(clientPoolEstimates)
          .where(inArray(clientPoolEstimates.projectId, projectIds))
      : [];

  // P0.4: Verify connector_secrets with exact ciphertext/IV/tag/version/id parity for
  // unrotated key_version=0 rows, and require authenticated KEK plaintext-SHA-256
  // equivalence for rotated key_version=1 rows (failing closed if KEK is absent!).
  const sourceSecretByKey = new Map(
    (sourceSecrets ?? []).map((s) => [s.secretKey, s]),
  );
  let resolvedKek: Buffer | null = null;
  let kekResolutionError: string | null = null;
  const hasRotatedTargetSecrets = wsSecrets.some(
    (s) => s.keyVersion === VAULT_KEY_VERSION_V1,
  );
  if (hasRotatedTargetSecrets && vaultOptions) {
    try {
      resolvedKek = resolveVaultMasterKey(vaultOptions).key;
    } catch (err) {
      kekResolutionError =
        err instanceof Error ? err.message : "Vault KEK resolution failed.";
    }
  }

  const projectedTargetSecrets = wsSecrets.map((targetRow) => {
    if (targetRow.keyVersion !== VAULT_KEY_VERSION_V1) {
      return projectConnectorSecret(targetRow);
    }

    const sourceRow = sourceSecretByKey.get(targetRow.secretKey);
    if (!sourceRow) {
      return {
        pk: targetRow.secretKey,
        logical: {
          ...projectConnectorSecret(targetRow).logical,
          rotatedEquivalenceError: "missing_source_secret",
        },
      };
    }

    if (!vaultOptions || !resolvedKek) {
      return {
        pk: targetRow.secretKey,
        logical: {
          ...projectConnectorSecret(targetRow).logical,
          rotatedEquivalenceError:
            kekResolutionError ??
            "kek_required_for_rotated_v1_secret_verification",
        },
      };
    }

    try {
      const targetPlaintext = decryptSecret(
        {
          ciphertextB64: targetRow.ciphertextB64,
          ivB64: targetRow.ivB64,
          authTagB64: targetRow.authTagB64,
        },
        resolvedKek,
        buildWorkspaceV1Aad(
          targetRow.workspaceId,
          targetRow.secretKey,
          targetRow.provider,
        ),
      );
      const sourcePlaintext = decryptSecret(
        {
          ciphertextB64: sourceRow.ciphertextB64,
          ivB64: sourceRow.ivB64,
          authTagB64: sourceRow.authTagB64,
        },
        resolvedKek,
        buildLegacyV0Aad(sourceRow.secretKey, sourceRow.provider),
      );

      const targetFp = computeSecretFingerprint(targetPlaintext);
      const sourceFp = computeSecretFingerprint(sourcePlaintext);
      const metadataMatches =
        targetRow.id === sourceRow.id &&
        targetRow.workspaceId === sourceRow.workspaceId &&
        targetRow.provider === sourceRow.provider &&
        targetRow.hintLast4 === sourceRow.hintLast4 &&
        isoOpt(targetRow.lastVerifiedAt) === isoOpt(sourceRow.lastVerifiedAt) &&
        targetFp === sourceFp &&
        targetFp === targetRow.fingerprintSha256 &&
        sourceFp === sourceRow.fingerprintSha256;

      if (!metadataMatches) {
        return {
          pk: targetRow.secretKey,
          logical: {
            ...projectConnectorSecret(targetRow).logical,
            rotatedEquivalenceError:
              "authenticated_plaintext_or_metadata_mismatch",
          },
        };
      }

      // Authenticated plaintext + metadata equivalence proved: project canonical source tuple
      return projectConnectorSecret(sourceRow);
    } catch {
      return {
        pk: targetRow.secretKey,
        logical: {
          ...projectConnectorSecret(targetRow).logical,
          rotatedEquivalenceError: "authenticated_decryption_failed",
        },
      };
    }
  });

  const actualTables: Record<
    MigratedDomainTableName,
    SourceTableManifestEntry
  > = {
    folders: hashRowsSortedByPk(wsFolders.map(projectFolder)),
    projects: hashRowsSortedByPk(wsProjects.map(projectProject)),
    project_brands: hashRowsSortedByPk(wsBrands.map(projectBrand)),
    runs: hashRowsSortedByPk(wsRuns.map(projectRun)),
    observations: hashRowsSortedByPk(wsObservations.map(projectObservation)),
    collector_cache: hashRowsSortedByPk(wsCache.map(projectCollectorCache)),
    connector_secrets: hashRowsSortedByPk(projectedTargetSecrets),
    approval_tokens: hashRowsSortedByPk(
      wsApprovalTokens.map(projectApprovalToken),
    ),
    paid_operation_attempts: hashRowsSortedByPk(
      wsPaidAttempts.map(projectPaidAttempt),
    ),
    paid_operations: hashRowsSortedByPk(wsPaidOps.map(projectPaidOperation)),
    brand_profiles: hashRowsSortedByPk(
      wsBrandProfiles.map(projectBrandProfile),
    ),
    brand_search_snippets: hashRowsSortedByPk(
      wsSnippets.map(projectBrandSnippet),
    ),
    branding_drafts: hashRowsSortedByPk(
      wsBrandingDrafts.map(projectBrandingDraft),
    ),
    offers: hashRowsSortedByPk(wsOffers.map(projectOffer)),
    price_chart_items: hashRowsSortedByPk(
      wsPriceChart.map(projectPriceChartItem),
    ),
    campaigns: hashRowsSortedByPk(wsCampaigns.map(projectCampaign)),
    offer_campaigns: hashRowsSortedByPk(
      wsOfferCampaigns.map(projectOfferCampaign),
    ),
    manual_captures: hashRowsSortedByPk(wsCaptures.map(projectManualCapture)),
    external_comms_items: hashRowsSortedByPk(
      wsExternalComms.map(projectExternalComm),
    ),
    security_incidents_items: hashRowsSortedByPk(
      wsSecurityIncidents.map(projectSecurityIncident),
    ),
    swipe_boards: hashRowsSortedByPk(wsSwipeBoards.map(projectSwipeBoard)),
    swipe_board_items: hashRowsSortedByPk(
      wsSwipeBoardItems.map(projectSwipeBoardItem),
    ),
    workspace_media_settings: hashRowsSortedByPk(
      wsMediaSettings.map((r) => projectWorkspaceMediaSettings(r, seedFlag)),
    ),
    cached_media_assets: hashRowsSortedByPk(
      wsCachedMedia.map(projectCachedMediaAsset),
    ),
    fee_schedules: hashRowsSortedByPk(wsFeeSchedules.map(projectFeeSchedule)),
    tarif_pdf_watches: hashRowsSortedByPk(
      wsTarifWatches.map(projectTarifPdfWatch),
    ),
    fee_schedule_snapshots: hashRowsOrdered(
      wsSnapshots.map(projectFeeScheduleSnapshot),
    ),
    client_pool_estimates: hashRowsSortedByPk(
      wsClientPool.map(projectClientPoolEstimate),
    ),
  };

  // Build target blob digest entries from Postgres rows so overallDigest matches identically
  const actualBlobs: SourceBlobDigestEntry[] = [];
  for (const cap of wsCaptures) {
    actualBlobs.push({
      kind: "manual_capture",
      recordIds: [cap.id],
      sourceRelPath: "",
      contentSha256: cap.contentSha256 ?? "",
      sizeBytes: Number(cap.sizeBytes),
    });
  }
  const mediaByKey = new Map<
    string,
    { recordIds: string[]; contentSha256: string; sizeBytes: number }
  >();
  for (const asset of wsCachedMedia) {
    if (asset.status === "failed" || asset.status === "skipped") continue;
    const key = asset.localRelPath;
    const existing = mediaByKey.get(key);
    if (existing) {
      existing.recordIds.push(asset.id);
    } else {
      mediaByKey.set(key, {
        recordIds: [asset.id],
        contentSha256: asset.contentSha256,
        sizeBytes: Number(asset.sizeBytes),
      });
    }
  }
  for (const group of mediaByKey.values()) {
    actualBlobs.push({
      kind: "cached_media_asset",
      recordIds: [...group.recordIds].sort(),
      sourceRelPath: "",
      contentSha256: group.contentSha256,
      sizeBytes: group.sizeBytes,
    });
  }

  const actualOverallDigest = computeOverallDigest(actualTables, actualBlobs);
  const driftedTables: ManifestParityCheck["driftedTables"] = [];

  for (const table of MIGRATED_DOMAIN_TABLES) {
    const expected = expectedManifest.tables[table];
    const actual = actualTables[table];
    if (
      expected.rowCount !== actual.rowCount ||
      expected.tableDigest !== actual.tableDigest
    ) {
      driftedTables.push({
        table,
        expectedDigest: expected.tableDigest,
        actualDigest: actual.tableDigest,
        expectedCount: expected.rowCount,
        actualCount: actual.rowCount,
      });
    }
  }

  return {
    checked: true,
    expectedOverallDigest: expectedManifest.overallDigest,
    actualOverallDigest,
    overallMatch:
      driftedTables.length === 0 &&
      actualOverallDigest === expectedManifest.overallDigest,
    driftedTables,
  };
}
