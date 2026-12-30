import crypto from "node:crypto";
import net from "node:net";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { readJsonb } from "../db/jsonb.js";
import type { QueryableClient } from "../db/pool.js";
import {
  folders,
  observations,
  projectBrands,
  projects,
  runs,
} from "../db/schema/index.js";
import type { UrlValidatorPort } from "../ports/index.js";
import {
  type BundledPresetDefinition,
  getBundledPresetById,
  loadBundledPresets,
} from "../presets/index.js";
import {
  compareHomepageMessaging,
  type HomepageMessagingDiff,
  hasEquivalentMessagingChange,
  normalizeComparableUrl,
} from "../shared/diff.js";
import {
  type BrandInput,
  type BrandOverrides,
  CAPABILITY_LABELS,
  CAPABILITY_ORDER,
  type CapabilityId,
  deriveBrandName,
  extractMetaPageId,
  type HomepageMessagingValue,
  type MobileAppValue,
  normalizeDomain,
  type ObservationError,
  type ObservationEvidence,
  type ObservationLink,
  type ObservationRecord,
  type ObservationStatus,
  type OffersPricingValue,
  type RunInputsSnapshot,
  type RunProgress,
} from "../shared/types.js";
import {
  escapeMarkdownCode,
  escapeMarkdownText,
  escapeMarkdownUrl,
  sanitizeHttpUrl,
} from "../shared/url-sanitize.js";
import {
  assertWorkspaceId,
  formatIso,
  formatNullableIso,
  getScopedBrand,
  getScopedProject,
  lockScopedBrandForUpdate,
} from "./workspace-scope.js";

export type PresetDefinition = BundledPresetDefinition;
export {
  getBundledPresetById,
  hasEquivalentMessagingChange,
  loadBundledPresets,
};

export interface FolderSummary {
  id: string;
  workspaceId: string;
  name: string;
  position: number;
  createdAt: string;
}

export interface ProjectBrandNavItem {
  id: string;
  domain: string;
  name: string;
  position: number;
  entryUrl: string | null;
}

export interface BrandTrendPoint {
  runId: string;
  startedAt: string;
  appRating: number | null;
  appRatingCount: number | null;
  appVersion: string | null;
  messagingStatus: ObservationStatus | null;
  messagingSourceUrl: string | null;
  messagingProvider: string | null;
  messagingSchemaVersion: string | null;
  h1Count: number;
  ctaCount: number;
  promoCount: number;
  contentHash: string | null;
  reachableOffers: number;
}

export interface ProjectSummary {
  id: string;
  workspaceId: string;
  folderId: string | null;
  name: string;
  description: string;
  country: string;
  presetId: string | null;
  brandCount: number;
  brands: ProjectBrandNavItem[];
  runCount: number;
  lastRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RunSummary {
  id: string;
  projectId: string;
  status: string;
  layerScope: string;
  quotedCostUsd: number;
  actualCostUsd: number | null;
  costStatus: string;
  progress: RunProgress;
  inputsSnapshot: RunInputsSnapshot;
  revision: number;
  startedAt: string;
  updatedAt: string | null;
  dispatchedAt: string | null;
  completedAt: string | null;
}

export interface CapabilityMatrixCell {
  brandId: string;
  capability: string;
  observations: ObservationRecord[];
  primaryStatus: ObservationStatus | "empty";
  providers: string[];
  totalCostUsd: number;
}

export interface CapabilityMatrix {
  capabilities: string[];
  brands: BrandInput[];
  cells: Record<string, Record<string, CapabilityMatrixCell>>;
}

export interface UpsertObservationInput {
  id?: string;
  runId: string;
  brandId: string;
  capability: string;
  provider: string;
  endpoint: string;
  schemaVersion: string;
  status: ObservationStatus;
  latencyMs?: number;
  cached?: boolean;
  costUsd?: number;
  evidence?: ObservationEvidence;
  typedValue?: Record<string, unknown>;
  warnings?: string[];
  links?: ObservationLink[];
  error?: ObservationError | null;
  fetchedAt?: Date | string;
}

const PRIVATE_OR_LOCAL_DOMAIN_SUFFIXES = [
  ".localhost",
  ".local",
  ".localdomain",
  ".internal",
  ".home.arpa",
  ".lan",
  ".intranet",
  ".corp",
];

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character rejection
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function isPrivateOrLocalHostname(host: string): boolean {
  const clean = host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  if (
    clean === "localhost" ||
    clean === "host.docker.internal" ||
    clean === "gateway.docker.internal" ||
    clean === "metadata.google.internal" ||
    clean === "metadata.goog" ||
    PRIVATE_OR_LOCAL_DOMAIN_SUFFIXES.some((suffix) => clean.endsWith(suffix))
  ) {
    return true;
  }
  if (net.isIP(clean) !== 0) {
    if (
      clean === "::1" ||
      clean === "0.0.0.0" ||
      clean.startsWith("127.") ||
      clean.startsWith("10.") ||
      clean.startsWith("169.254.") ||
      clean.startsWith("192.168.") ||
      /^172\.(?:1[6-9]|2\d|3[01])\./.test(clean) ||
      /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(clean) ||
      clean.startsWith("fc") ||
      clean.startsWith("fd") ||
      clean.startsWith("fe80:")
    ) {
      return true;
    }
  }
  return false;
}

function validatePublicAdvertiserDomain(rawDomain: string): string {
  const normalized = normalizeDomain(rawDomain);
  let canonicalHost = normalized;
  try {
    canonicalHost = new URL(`https://${normalized}`).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "");
  } catch {
    throw new Error("Invalid googleAdvertiserDomain format.");
  }

  if (
    net.isIP(normalized) !== 0 ||
    net.isIP(canonicalHost) !== 0 ||
    /(?:^|\.)\d+$/.test(normalized)
  ) {
    throw new Error(
      "googleAdvertiserDomain must be a public domain name, not an IP address.",
    );
  }

  if (
    isPrivateOrLocalHostname(normalized) ||
    isPrivateOrLocalHostname(canonicalHost)
  ) {
    throw new Error(
      "googleAdvertiserDomain must be a public domain (loopback and private/internal domains are not allowed).",
    );
  }
  return normalized;
}

function validateAdvertiserNameField(
  rawValue: string,
  fieldLabel: string,
): string | null {
  if (CONTROL_CHARS_RE.test(rawValue)) {
    throw new Error(`${fieldLabel} must not contain control characters.`);
  }
  const trimmed = rawValue.trim();
  return trimmed || null;
}

export async function validateAndNormalizeEntryUrl(
  rawUrl: string | null | undefined,
  options: { urlValidator?: UrlValidatorPort } = {},
): Promise<string | null> {
  if (rawUrl === undefined || rawUrl === null) return null;
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return null;
  const sanitized = sanitizeHttpUrl(trimmed);
  if (!sanitized) {
    throw new Error(
      "Only public http:// or https:// URLs without embedded credentials are allowed.",
    );
  }
  const parsed = new URL(sanitized);
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error("Start URL must point to a public host.");
  }
  if (options.urlValidator) {
    const validated = await options.urlValidator.validatePublicUrl(sanitized);
    return validated.href;
  }
  return sanitized;
}

export async function validateAndNormalizeOfferUrls(
  rawUrls: string[] | undefined,
  options: { urlValidator?: UrlValidatorPort } = {},
): Promise<string[]> {
  if (!Array.isArray(rawUrls)) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawUrls) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) continue;
    const sanitized = sanitizeHttpUrl(trimmed);
    if (!sanitized) {
      throw new Error(
        "Pinned Offer URL rejected: only public http:// or https:// URLs without embedded credentials are allowed.",
      );
    }
    const parsed = new URL(sanitized);
    if (isPrivateOrLocalHostname(parsed.hostname)) {
      throw new Error("Pinned Offer URL must point to a public host.");
    }
    const href = options.urlValidator
      ? (await options.urlValidator.validatePublicUrl(sanitized)).href
      : sanitized;
    if (!seen.has(href)) {
      seen.add(href);
      normalized.push(href);
    }
  }
  return normalized;
}

function normalizeTopicKeywordList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim().replace(/\s+/g, " ").slice(0, 80);
    if (!cleaned) continue;
    const key = cleaned
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 50) break;
  }
  return out;
}

export function normalizeAdTopicFilter(
  raw: BrandOverrides["adTopicFilter"] | unknown,
): { includeKeywords: string[]; excludeKeywords: string[] } | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      "adTopicFilter must be an object with includeKeywords/excludeKeywords arrays or null.",
    );
  }
  const obj = raw as Record<string, unknown>;
  const includeKeywords = normalizeTopicKeywordList(obj.includeKeywords);
  const excludeKeywords = normalizeTopicKeywordList(obj.excludeKeywords);
  if (includeKeywords.length === 0 && excludeKeywords.length === 0) {
    return null;
  }
  return { includeKeywords, excludeKeywords };
}

export function hydrateObservationRow(
  row: typeof observations.$inferSelect,
): ObservationRecord {
  const evidence = readJsonb<Record<string, unknown>>(row.evidenceJson, {});
  const typedValue = readJsonb<Record<string, unknown>>(row.typedValueJson, {});
  const rawWarnings = readJsonb<unknown[]>(row.warningsJson, []);
  const rawLinks = readJsonb<unknown[]>(row.linksJson, []);
  const errorObj =
    row.errorJson &&
    typeof row.errorJson === "object" &&
    !Array.isArray(row.errorJson)
      ? (row.errorJson as unknown as ObservationError)
      : null;

  return {
    id: row.id,
    projectId: row.projectId,
    runId: row.runId,
    brandId: row.brandId,
    capability: row.capability,
    provider: row.provider,
    endpoint: row.endpoint,
    schemaVersion: row.schemaVersion,
    status: row.status as ObservationStatus,
    latencyMs: row.latencyMs,
    cached: Boolean(row.cached),
    costUsd: row.costUsd,
    evidence: evidence as ObservationEvidence,
    typedValue,
    warnings: rawWarnings.filter((w): w is string => typeof w === "string"),
    links: rawLinks.filter((l): l is ObservationLink =>
      Boolean(l && typeof l === "object" && !Array.isArray(l)),
    ),
    error: errorObj,
    fetchedAt: formatIso(row.fetchedAt),
  };
}

export function hydrateRunRow(row: typeof runs.$inferSelect): RunSummary {
  const progressObj = readJsonb<Record<string, unknown>>(row.progressJson, {});
  const snapObj = readJsonb<Record<string, unknown>>(
    row.inputsSnapshotJson,
    {},
  );
  const startedAt = formatIso(row.startedAt);

  return {
    id: row.id,
    projectId: row.projectId,
    status: row.status,
    layerScope: row.layerScope,
    quotedCostUsd: row.quotedCostUsd,
    actualCostUsd: row.actualCostUsd ?? null,
    costStatus: row.costStatus,
    progress: {
      totalTasks:
        typeof progressObj.totalTasks === "number" ? progressObj.totalTasks : 0,
      completedTasks:
        typeof progressObj.completedTasks === "number"
          ? progressObj.completedTasks
          : 0,
      ...(typeof progressObj.currentBrand === "string" &&
      progressObj.currentBrand
        ? { currentBrand: progressObj.currentBrand }
        : {}),
      ...(typeof progressObj.currentStep === "string" && progressObj.currentStep
        ? { currentStep: progressObj.currentStep }
        : {}),
    },
    inputsSnapshot: {
      projectId:
        typeof snapObj.projectId === "string"
          ? snapObj.projectId
          : row.projectId,
      projectName:
        typeof snapObj.projectName === "string" ? snapObj.projectName : "",
      country: typeof snapObj.country === "string" ? snapObj.country : "FR",
      capturedAt:
        typeof snapObj.capturedAt === "string" ? snapObj.capturedAt : startedAt,
      brands: Array.isArray(snapObj.brands)
        ? (snapObj.brands as RunInputsSnapshot["brands"])
        : [],
    },
    revision: row.revision,
    startedAt,
    updatedAt: formatNullableIso(row.updatedAt),
    dispatchedAt: formatNullableIso(row.dispatchedAt),
    completedAt: formatNullableIso(row.completedAt),
  };
}

export function buildCapabilityMatrix(
  brands: BrandInput[],
  obsList: ObservationRecord[],
): CapabilityMatrix {
  const capabilitySet = new Set<string>(CAPABILITY_ORDER);
  for (const obs of obsList) {
    capabilitySet.add(obs.capability);
  }
  const capabilities = [...capabilitySet];

  const byCellProvider = new Map<string, Map<string, ObservationRecord>>();
  const sortedObs = [...obsList].sort((a, b) =>
    a.fetchedAt.localeCompare(b.fetchedAt),
  );
  for (const obs of sortedObs) {
    const cellKey = `${obs.capability}::${obs.brandId}`;
    let provMap = byCellProvider.get(cellKey);
    if (!provMap) {
      provMap = new Map();
      byCellProvider.set(cellKey, provMap);
    }
    provMap.set(obs.provider, obs);
  }

  const STATUS_PRIORITY: Record<ObservationStatus, number> = {
    ok: 6,
    partial: 5,
    link_only: 4,
    blocked: 3,
    unavailable: 2,
    error: 1,
  };

  const cells: CapabilityMatrix["cells"] = {};
  for (const cap of capabilities) {
    const capCells: Record<string, CapabilityMatrixCell> = {};
    cells[cap] = capCells;
    for (const brand of brands) {
      const cellKey = `${cap}::${brand.id}`;
      const provMap = byCellProvider.get(cellKey);
      const cellObs = provMap ? [...provMap.values()] : [];
      cellObs.sort((a, b) => {
        const diff =
          (STATUS_PRIORITY[b.status] || 0) - (STATUS_PRIORITY[a.status] || 0);
        if (diff !== 0) return diff;
        return b.fetchedAt.localeCompare(a.fetchedAt);
      });

      capCells[brand.id] = {
        brandId: brand.id,
        capability: cap,
        observations: cellObs,
        primaryStatus: cellObs[0]?.status || "empty",
        providers: cellObs.map((o) => o.provider),
        totalCostUsd: Number(
          cellObs.reduce((sum, o) => sum + (o.costUsd || 0), 0).toFixed(6),
        ),
      };
    }
  }

  return { capabilities, brands, cells };
}

/* =========================================================================
 * Folders CRUD (workspace-scoped)
 * ========================================================================= */

export async function listFolders(
  db: AppDbOrTx,
  workspaceId: string,
): Promise<FolderSummary[]> {
  const wsId = assertWorkspaceId(workspaceId);
  const rows = await db
    .select()
    .from(folders)
    .where(eq(folders.workspaceId, wsId))
    .orderBy(asc(folders.position), asc(folders.createdAt));

  return rows.map((r) => ({
    id: r.id,
    workspaceId: r.workspaceId,
    name: r.name,
    position: r.position,
    createdAt: formatIso(r.createdAt),
  }));
}

export async function createFolder(
  db: AppDbOrTx,
  workspaceId: string,
  input: { name: string },
): Promise<FolderSummary> {
  const wsId = assertWorkspaceId(workspaceId);
  const trimmed = String(input.name || "").trim();
  if (!trimmed) {
    throw new Error("Folder name is required.");
  }
  if (trimmed.length > 80) {
    throw new Error("Folder name must be 80 characters or fewer.");
  }

  const existing = await db
    .select({ position: folders.position })
    .from(folders)
    .where(eq(folders.workspaceId, wsId));
  const nextPosition =
    existing.length > 0 ? Math.max(...existing.map((f) => f.position)) + 1 : 0;

  const id = crypto.randomUUID();
  const now = new Date();

  await db.insert(folders).values({
    id,
    workspaceId: wsId,
    name: trimmed,
    position: nextPosition,
    createdAt: now,
  });

  return {
    id,
    workspaceId: wsId,
    name: trimmed,
    position: nextPosition,
    createdAt: formatIso(now),
  };
}

export async function updateFolder(
  db: AppDbOrTx,
  workspaceId: string,
  folderId: string,
  patch: { name?: string; position?: number },
): Promise<FolderSummary | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const rows = await db
    .select()
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.workspaceId, wsId)))
    .limit(1);
  const existing = rows[0];
  if (!existing) return null;

  const nextName =
    patch.name !== undefined ? String(patch.name).trim() : existing.name;
  if (!nextName) {
    throw new Error("Folder name cannot be empty.");
  }
  if (nextName.length > 80) {
    throw new Error("Folder name must be 80 characters or fewer.");
  }
  const nextPosition =
    typeof patch.position === "number" ? patch.position : existing.position;

  await db
    .update(folders)
    .set({ name: nextName, position: nextPosition })
    .where(and(eq(folders.id, folderId), eq(folders.workspaceId, wsId)));

  return {
    id: existing.id,
    workspaceId: existing.workspaceId,
    name: nextName,
    position: nextPosition,
    createdAt: formatIso(existing.createdAt),
  };
}

/**
 * Atomically reassigns projects in the folder to Uncategorized and deletes the
 * folder inside a single async Postgres transaction.
 */
export async function deleteFolder(
  db: AppDb,
  workspaceId: string,
  folderId: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  return db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, folderId), eq(folders.workspaceId, wsId)))
      .for("update")
      .limit(1);
    if (existing.length === 0) return false;

    const now = new Date();
    await tx
      .update(projects)
      .set({ folderId: null, updatedAt: now })
      .where(
        and(eq(projects.workspaceId, wsId), eq(projects.folderId, folderId)),
      );

    await tx
      .delete(folders)
      .where(and(eq(folders.id, folderId), eq(folders.workspaceId, wsId)));
    return true;
  });
}

/* =========================================================================
 * Projects & Brands CRUD (workspace-scoped)
 * ========================================================================= */

export async function listProjects(
  db: AppDbOrTx,
  workspaceId: string,
): Promise<ProjectSummary[]> {
  const wsId = assertWorkspaceId(workspaceId);
  const allProjects = await db
    .select()
    .from(projects)
    .where(eq(projects.workspaceId, wsId))
    .orderBy(desc(projects.updatedAt));

  if (allProjects.length === 0) return [];
  const projectIds = allProjects.map((p) => p.id);

  const [allBrands, allRuns] = await Promise.all([
    db
      .select()
      .from(projectBrands)
      .where(inArray(projectBrands.projectId, projectIds))
      .orderBy(asc(projectBrands.position)),
    db
      .select()
      .from(runs)
      .where(inArray(runs.projectId, projectIds))
      .orderBy(desc(runs.startedAt)),
  ]);

  return allProjects.map((p) => {
    const pBrands = allBrands
      .filter((b) => b.projectId === p.id)
      .sort((a, b) => a.position - b.position);
    const pRuns = allRuns.filter((r) => r.projectId === p.id);
    return {
      id: p.id,
      workspaceId: p.workspaceId,
      folderId: p.folderId ?? null,
      name: p.name,
      description: p.description,
      country: p.country,
      presetId: p.presetId ?? null,
      brandCount: pBrands.length,
      brands: pBrands.map((b) => {
        const overrides = readJsonb<BrandOverrides>(b.overridesJson, {});
        return {
          id: b.id,
          domain: b.domain,
          name: b.name,
          position: b.position,
          entryUrl: overrides.entryUrl ?? null,
        };
      }),
      runCount: pRuns.length,
      lastRunAt: pRuns[0] ? formatIso(pRuns[0].startedAt) : null,
      createdAt: formatIso(p.createdAt),
      updatedAt: formatIso(p.updatedAt),
    };
  });
}

export async function createProject(
  db: AppDb,
  workspaceId: string,
  input: {
    name: string;
    description?: string;
    country?: string;
    presetId?: string | null;
    folderId?: string | null;
    brands: Array<{
      domain: string;
      name?: string;
      aliases?: string[];
      entryUrl?: string | null;
      overrides?: BrandOverrides;
      hintedOfferPaths?: string[];
    }>;
  },
  options: { urlValidator?: UrlValidatorPort } = {},
): Promise<{ id: string; workspaceId: string; brands: BrandInput[] }> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!input.brands || input.brands.length < 1 || input.brands.length > 6) {
    throw new Error(
      "A benchmark project must have between 1 and 6 competitor domains.",
    );
  }

  // Validate all external/URL inputs OUTSIDE the DB transaction
  const preparedBrands: Array<{
    domain: string;
    name: string;
    aliases: string[];
    overrides: BrandOverrides;
  }> = [];
  const seenDomains = new Set<string>();

  for (const entry of input.brands) {
    const domain = normalizeDomain(entry.domain);
    if (seenDomains.has(domain)) continue;
    seenDomains.add(domain);

    const name = entry.name?.trim() || deriveBrandName(domain);
    const aliases = Array.isArray(entry.aliases)
      ? entry.aliases.filter(
          (a): a is string => typeof a === "string" && Boolean(a.trim()),
        )
      : [];
    const rawEntryUrl = entry.entryUrl ?? entry.overrides?.entryUrl;
    const normalizedEntryUrl =
      rawEntryUrl !== undefined &&
      rawEntryUrl !== null &&
      String(rawEntryUrl).trim() !== ""
        ? await validateAndNormalizeEntryUrl(rawEntryUrl, options)
        : undefined;

    const normalizedOfferUrls =
      entry.overrides?.offerUrls && entry.overrides.offerUrls.length > 0
        ? await validateAndNormalizeOfferUrls(
            entry.overrides.offerUrls,
            options,
          )
        : undefined;

    const normalizedAdTopicFilter =
      entry.overrides && "adTopicFilter" in entry.overrides
        ? normalizeAdTopicFilter(entry.overrides.adTopicFilter)
        : undefined;

    const overrides: BrandOverrides = {
      ...(entry.overrides || {}),
      ...(entry.hintedOfferPaths?.length
        ? { hintedOfferPaths: entry.hintedOfferPaths }
        : {}),
      ...(normalizedEntryUrl !== undefined
        ? { entryUrl: normalizedEntryUrl }
        : {}),
      ...(normalizedOfferUrls !== undefined
        ? { offerUrls: normalizedOfferUrls }
        : {}),
      ...(normalizedAdTopicFilter !== undefined
        ? { adTopicFilter: normalizedAdTopicFilter }
        : {}),
    };

    preparedBrands.push({ domain, name, aliases, overrides });
  }

  if (preparedBrands.length === 0) {
    throw new Error("At least one valid competitor domain is required.");
  }

  return db.transaction(async (tx) => {
    let resolvedFolderId: string | null = input.folderId ?? null;
    if (resolvedFolderId) {
      const folderRows = await tx
        .select({ id: folders.id })
        .from(folders)
        .where(
          and(eq(folders.id, resolvedFolderId), eq(folders.workspaceId, wsId)),
        )
        .limit(1);
      if (folderRows.length === 0) {
        resolvedFolderId = null;
      }
    }

    const now = new Date();
    const projectId = crypto.randomUUID();
    const country = (input.country || "FR").trim().toUpperCase().slice(0, 4);

    await tx.insert(projects).values({
      id: projectId,
      workspaceId: wsId,
      folderId: resolvedFolderId,
      name: input.name.trim() || "Untitled Benchmark",
      description: (input.description || "").trim(),
      country,
      presetId: input.presetId ?? null,
      createdAt: now,
      updatedAt: now,
    });

    const createdBrands: BrandInput[] = [];
    for (let i = 0; i < preparedBrands.length; i++) {
      const pb = preparedBrands[i];
      if (!pb) continue;
      const brandId = crypto.randomUUID();
      await tx.insert(projectBrands).values({
        id: brandId,
        projectId,
        domain: pb.domain,
        name: pb.name,
        position: i,
        aliasesJson: pb.aliases,
        overridesJson: pb.overrides as Record<string, unknown>,
      });

      createdBrands.push({
        id: brandId,
        domain: pb.domain,
        name: pb.name,
        position: i,
        aliases: pb.aliases,
        overrides: pb.overrides,
      });
    }

    return { id: projectId, workspaceId: wsId, brands: createdBrands };
  });
}

export async function updateProject(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  patch: { folderId?: string | null; name?: string; description?: string },
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  const existing = await getScopedProject(db, wsId, projectId);
  if (!existing) return false;

  let nextFolderId = existing.folderId;
  if (patch.folderId !== undefined) {
    if (patch.folderId === null || patch.folderId === "") {
      nextFolderId = null;
    } else {
      const folderRows = await db
        .select({ id: folders.id })
        .from(folders)
        .where(
          and(eq(folders.id, patch.folderId), eq(folders.workspaceId, wsId)),
        )
        .limit(1);
      if (folderRows.length === 0) {
        throw new Error("Selected folder does not exist in this workspace.");
      }
      nextFolderId = patch.folderId;
    }
  }

  const nextName =
    patch.name !== undefined
      ? patch.name.trim() || existing.name
      : existing.name;
  const nextDescription =
    patch.description !== undefined
      ? patch.description.trim()
      : existing.description;

  await db
    .update(projects)
    .set({
      folderId: nextFolderId,
      name: nextName,
      description: nextDescription,
      updatedAt: new Date(),
    })
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, wsId)));

  return true;
}

export async function deleteProject(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  const deleted = await db
    .delete(projects)
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, wsId)))
    .returning({ id: projects.id });
  return deleted.length > 0;
}

/**
 * Updates brand overrides while preserving F1A multi-channel advertiser
 * overrides (`googleAdvertiserDomain`, `tiktokAdvertiserQuery`,
 * `linkedinAdvertiserName`, `metaPageId`, `adTopicFilter`, `entryUrl`, etc.).
 */
export async function updateBrandOverrides(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  overridesPatch: Partial<BrandOverrides>,
  options: { urlValidator?: UrlValidatorPort } = {},
): Promise<BrandInput | null> {
  const wsId = assertWorkspaceId(workspaceId);

  // Pre-validate URLs outside DB transaction (never hold external I/O in tx)
  const validatedEntryUrl =
    "entryUrl" in overridesPatch
      ? await validateAndNormalizeEntryUrl(overridesPatch.entryUrl, options)
      : undefined;
  const validatedOfferUrls =
    "offerUrls" in overridesPatch
      ? await validateAndNormalizeOfferUrls(overridesPatch.offerUrls, options)
      : undefined;

  return db.transaction(async (tx) => {
    // P1.8: Lock `project_brands` FOR UPDATE so concurrent override edits serialize cleanly
    const row = await lockScopedBrandForUpdate(tx, wsId, projectId, brandId);
    if (!row) return null;

    const existing = readJsonb<BrandOverrides>(row.overridesJson, {});
    const merged: BrandOverrides = {
      ...existing,
      ...overridesPatch,
    };

    if ("entryUrl" in overridesPatch) {
      merged.entryUrl = validatedEntryUrl ?? null;
    }
    if ("offerUrls" in overridesPatch) {
      merged.offerUrls = validatedOfferUrls ?? [];
    }

    if (typeof merged.legalEntityId === "string") {
      merged.legalEntityId = merged.legalEntityId.trim() || null;
    }
    if (typeof merged.appleAppId === "string") {
      merged.appleAppId = merged.appleAppId.trim() || null;
    }
    if (typeof merged.googlePlayId === "string") {
      merged.googlePlayId = merged.googlePlayId.trim() || null;
    }
    if (typeof merged.metaPageId === "string") {
      const extracted = extractMetaPageId(merged.metaPageId);
      if (extracted.error) {
        throw new Error(extracted.error);
      }
      merged.metaPageId = extracted.pageId;
    }
    if (typeof merged.googleAdvertiserDomain === "string") {
      const trimmed = merged.googleAdvertiserDomain.trim();
      merged.googleAdvertiserDomain = trimmed
        ? validatePublicAdvertiserDomain(trimmed)
        : null;
    }
    if (typeof merged.tiktokAdvertiserQuery === "string") {
      merged.tiktokAdvertiserQuery = validateAdvertiserNameField(
        merged.tiktokAdvertiserQuery,
        "tiktokAdvertiserQuery",
      );
    }
    if (typeof merged.linkedinAdvertiserName === "string") {
      merged.linkedinAdvertiserName = validateAdvertiserNameField(
        merged.linkedinAdvertiserName,
        "linkedinAdvertiserName",
      );
    }
    if ("adTopicFilter" in overridesPatch) {
      merged.adTopicFilter = normalizeAdTopicFilter(
        overridesPatch.adTopicFilter,
      );
    }

    await tx
      .update(projectBrands)
      .set({ overridesJson: merged as Record<string, unknown> })
      .where(
        and(
          eq(projectBrands.id, brandId),
          eq(projectBrands.projectId, projectId),
        ),
      );

    await tx
      .update(projects)
      .set({ updatedAt: new Date() })
      .where(and(eq(projects.id, projectId), eq(projects.workspaceId, wsId)));

    return {
      id: row.id,
      domain: row.domain,
      name: row.name,
      position: row.position,
      aliases: readJsonb<string[]>(row.aliasesJson, []),
      overrides: merged,
    };
  });
}

/* =========================================================================
 * Compact `pg_notify` Run Events (Rev 2.1 §6.3 — shared with M4b-1 SSE)
 * ========================================================================= */

export const DEFAULT_RUN_EVENTS_CHANNEL = "perca_run_events" as const;

const RUN_EVENTS_CHANNEL_RE = /^[a-z_][a-z0-9_]{0,62}$/i;

export interface RunEventNotificationPayload {
  runId: string;
  revision: number;
  status: string;
}

export type RunEventNotifyExecutor = AppDbOrTx | QueryableClient;

export function resolveRunEventsChannel(channel?: string): string {
  const raw = (
    channel ??
    process.env.RUN_EVENTS_CHANNEL ??
    DEFAULT_RUN_EVENTS_CHANNEL
  ).trim();
  if (!RUN_EVENTS_CHANNEL_RE.test(raw)) {
    throw new Error(
      `Invalid Postgres NOTIFY channel "${raw}": must match ${RUN_EVENTS_CHANNEL_RE.source}.`,
    );
  }
  return raw;
}

function isQueryableClient(
  executor: RunEventNotifyExecutor,
): executor is QueryableClient {
  return (
    typeof (executor as QueryableClient).query === "function" &&
    typeof (executor as { execute?: unknown }).execute !== "function"
  );
}

/**
 * Emits a compact (<8 KB) Postgres `pg_notify` run event inside the active
 * transaction or connection whenever `runs.revision` advances.
 */
export async function notifyRunEvent(
  executor: RunEventNotifyExecutor,
  payload: RunEventNotificationPayload,
  channel?: string,
): Promise<void> {
  const resolvedChannel = resolveRunEventsChannel(channel);
  const revision = Number.isFinite(payload.revision)
    ? Math.trunc(payload.revision)
    : 0;
  const runId = String(payload.runId);
  const status = String(payload.status);

  if (isQueryableClient(executor)) {
    await executor.query(
      "SELECT pg_notify($1, json_build_object('runId', $2::text, 'revision', $3::int, 'status', $4::text)::text)",
      [resolvedChannel, runId, revision, status],
    );
    return;
  }

  await executor.execute(
    sql`SELECT pg_notify(${resolvedChannel}, json_build_object('runId', ${runId}::text, 'revision', ${revision}::int, 'status', ${status}::text)::text)`,
  );
}

/* =========================================================================
 * Runs & Retry-Safe Observations (Monotonic `runs.revision` Increment)
 * ========================================================================= */

export async function createRun(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  input: {
    id?: string;
    status?: "queued" | "running" | "completed" | "failed";
    layerScope: "layer1" | "layer2_treg";
    inputsSnapshot?: RunInputsSnapshot;
    quotedCostUsd?: number;
    actualCostUsd?: number | null;
    costStatus?: "free" | "confirmed" | "uncertain" | "not_charged";
    progress?: RunProgress;
    startedAt?: Date | string;
    completedAt?: Date | string | null;
  },
): Promise<RunSummary | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const project = await getScopedProject(db, wsId, projectId);
  if (!project) return null;

  const id = input.id ?? crypto.randomUUID();
  const startedAt =
    input.startedAt !== undefined ? new Date(input.startedAt) : new Date();
  const completedAt =
    input.completedAt !== undefined && input.completedAt !== null
      ? new Date(input.completedAt)
      : null;

  let snapshot = input.inputsSnapshot;
  if (!snapshot) {
    const brandRows = await db
      .select()
      .from(projectBrands)
      .where(eq(projectBrands.projectId, projectId))
      .orderBy(asc(projectBrands.position));
    snapshot = {
      projectId: project.id,
      projectName: project.name,
      country: project.country,
      capturedAt: formatIso(startedAt),
      brands: brandRows.map((b) => ({
        id: b.id,
        domain: b.domain,
        name: b.name,
        aliases: readJsonb<string[]>(b.aliasesJson, []),
        overrides: readJsonb<BrandOverrides>(b.overridesJson, {}),
      })),
    };
  }

  const [inserted] = await db
    .insert(runs)
    .values({
      id,
      projectId,
      status: input.status ?? "queued",
      layerScope: input.layerScope,
      inputsSnapshotJson: snapshot as unknown as Record<string, unknown>,
      quotedCostUsd: input.quotedCostUsd ?? 0,
      actualCostUsd: input.actualCostUsd ?? null,
      costStatus: input.costStatus ?? "free",
      progressJson: (input.progress ?? {
        totalTasks: 0,
        completedTasks: 0,
      }) as unknown as Record<string, unknown>,
      revision: 0,
      startedAt,
      updatedAt: startedAt,
      completedAt,
    })
    .returning();

  return inserted ? hydrateRunRow(inserted) : null;
}

export async function updateRunProgress(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  runId: string,
  patch: {
    status?: "queued" | "running" | "completed" | "failed";
    progress?: RunProgress;
    actualCostUsd?: number | null;
    costStatus?: "free" | "confirmed" | "uncertain" | "not_charged";
    completedAt?: Date | string | null;
  },
  options: { notifyChannel?: string } = {},
): Promise<RunSummary | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const project = await getScopedProject(db, wsId, projectId);
  if (!project) return null;

  const now = new Date();
  const [updated] = await db
    .update(runs)
    .set({
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.progress !== undefined
        ? {
            progressJson: patch.progress as unknown as Record<string, unknown>,
          }
        : {}),
      ...(patch.actualCostUsd !== undefined
        ? { actualCostUsd: patch.actualCostUsd }
        : {}),
      ...(patch.costStatus !== undefined
        ? { costStatus: patch.costStatus }
        : {}),
      ...(patch.completedAt !== undefined
        ? {
            completedAt:
              patch.completedAt !== null ? new Date(patch.completedAt) : null,
          }
        : {}),
      updatedAt: now,
      revision: sql`${runs.revision} + 1`,
    })
    .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)))
    .returning();

  if (!updated) return null;

  await notifyRunEvent(
    db,
    {
      runId: updated.id,
      revision: updated.revision,
      status: updated.status,
    },
    options.notifyChannel,
  );

  return hydrateRunRow(updated);
}

/**
 * Retry-safe observation upsert on `(run_id, brand_id, capability, provider, endpoint)`
 * populating `project_id` and atomically incrementing `runs.revision` monotonically.
 */
export async function upsertObservation(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  input: UpsertObservationInput,
  options: { notifyChannel?: string } = {},
): Promise<{ observation: ObservationRecord; runRevision: number } | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    const scopedBrand = await getScopedBrand(
      tx,
      wsId,
      projectId,
      input.brandId,
    );
    if (!scopedBrand) return null;

    const runRows = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, input.runId), eq(runs.projectId, projectId)))
      .for("update")
      .limit(1);
    if (runRows.length === 0) return null;

    const id = input.id ?? crypto.randomUUID();
    const fetchedAt =
      input.fetchedAt !== undefined ? new Date(input.fetchedAt) : new Date();

    const [upserted] = await tx
      .insert(observations)
      .values({
        id,
        projectId,
        runId: input.runId,
        brandId: input.brandId,
        capability: input.capability,
        provider: input.provider,
        endpoint: input.endpoint,
        schemaVersion: input.schemaVersion,
        status: input.status,
        latencyMs: input.latencyMs ?? 0,
        cached: Boolean(input.cached),
        costUsd: input.costUsd ?? 0,
        evidenceJson: (input.evidence ?? {}) as Record<string, unknown>,
        typedValueJson: input.typedValue ?? {},
        warningsJson: input.warnings ?? [],
        linksJson: input.links ?? [],
        errorJson: (input.error ?? null) as Record<string, unknown> | null,
        fetchedAt,
      })
      .onConflictDoUpdate({
        target: [
          observations.runId,
          observations.brandId,
          observations.capability,
          observations.provider,
          observations.endpoint,
        ],
        set: {
          schemaVersion: input.schemaVersion,
          status: input.status,
          latencyMs: input.latencyMs ?? 0,
          cached: Boolean(input.cached),
          costUsd: input.costUsd ?? 0,
          evidenceJson: (input.evidence ?? {}) as Record<string, unknown>,
          typedValueJson: input.typedValue ?? {},
          warningsJson: input.warnings ?? [],
          linksJson: input.links ?? [],
          errorJson: (input.error ?? null) as Record<string, unknown> | null,
          fetchedAt,
        },
      })
      .returning();

    const [bumpedRun] = await tx
      .update(runs)
      .set({
        updatedAt: new Date(),
        revision: sql`${runs.revision} + 1`,
      })
      .where(and(eq(runs.id, input.runId), eq(runs.projectId, projectId)))
      .returning({ revision: runs.revision, status: runs.status });

    if (!upserted || !bumpedRun) return null;

    await notifyRunEvent(
      tx,
      {
        runId: input.runId,
        revision: bumpedRun.revision,
        status: bumpedRun.status,
      },
      options.notifyChannel,
    );

    return {
      observation: hydrateObservationRow(upserted),
      runRevision: bumpedRun.revision,
    };
  });
}

export async function getRunDetail(
  db: AppDbOrTx,
  workspaceId: string,
  runId: string,
): Promise<{
  run: RunSummary;
  observations: ObservationRecord[];
} | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const runRows = await db
    .select({ run: runs })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .where(and(eq(runs.id, runId), eq(projects.workspaceId, wsId)))
    .limit(1);
  const runRow = runRows[0]?.run;
  if (!runRow) return null;

  const obsRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.projectId, runRow.projectId),
        eq(observations.runId, runRow.id),
      ),
    )
    .orderBy(asc(observations.fetchedAt));

  return {
    run: hydrateRunRow(runRow),
    observations: obsRows.map(hydrateObservationRow),
  };
}

/**
 * P0.5: Reconciles stale free Layer 1 runs atomically using heartbeat freshness
 * (`COALESCE(updated_at, started_at) < $cutoff`) inside a single conditional
 * `UPDATE ... WHERE` scoped strictly to `workspaceId` and `layer_scope = 'layer1'`.
 * Paid Layer 2 runs are intentionally left to M2c's serialized state machine.
 */
export async function reconcileStaleRuns(
  db: AppDbOrTx,
  workspaceId: string,
  options: {
    staleThresholdMs?: number;
    now?: Date;
    notifyChannel?: string;
  } = {},
): Promise<number> {
  const wsId = assertWorkspaceId(workspaceId);
  const staleThresholdMs = options.staleThresholdMs ?? 15 * 60 * 1000;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - staleThresholdMs);

  const updated = await db
    .update(runs)
    .set({
      status: "failed",
      costStatus: "free",
      actualCostUsd: 0,
      completedAt: now,
      updatedAt: now,
      revision: sql`${runs.revision} + 1`,
    })
    .where(
      and(
        eq(runs.layerScope, "layer1"),
        inArray(runs.status, ["queued", "running"]),
        sql`COALESCE(${runs.updatedAt}, ${runs.startedAt}) < ${cutoff}`,
        sql`EXISTS (
          SELECT 1
          FROM ${projects}
          WHERE ${projects.id} = ${runs.projectId}
            AND ${projects.workspaceId} = ${wsId}
        )`,
      ),
    )
    .returning({
      id: runs.id,
      revision: runs.revision,
      status: runs.status,
    });

  for (const row of updated) {
    await notifyRunEvent(
      db,
      {
        runId: row.id,
        revision: row.revision,
        status: row.status,
      },
      options.notifyChannel,
    );
  }

  return updated.length;
}

export interface ReconcileAllStaleRunsResult {
  reconciledCount: number;
  reconciledRunIds: string[];
}

/**
 * Cross-workspace stale-run reconciler for the `runs.reconcile-stale` worker
 * cron (`layer_scope = 'layer1'` only). Paid Layer 2 runs are reconciled by
 * `@perca/core/paid` `reconcileStalePaidAttempts`.
 */
export async function reconcileAllStaleRuns(
  db: AppDbOrTx,
  options: {
    staleThresholdMs?: number;
    now?: Date;
    notifyChannel?: string;
    limit?: number;
  } = {},
): Promise<ReconcileAllStaleRunsResult> {
  const staleThresholdMs = options.staleThresholdMs ?? 15 * 60 * 1000;
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - staleThresholdMs);
  const limit = options.limit;

  const stalePredicates = and(
    eq(runs.layerScope, "layer1"),
    inArray(runs.status, ["queued", "running"]),
    sql`COALESCE(${runs.updatedAt}, ${runs.startedAt}) < ${cutoff}`,
  );

  const whereClause =
    typeof limit === "number" && Number.isInteger(limit) && limit > 0
      ? and(
          stalePredicates,
          sql`${runs.id} IN (
            SELECT ${runs.id}
            FROM ${runs}
            WHERE ${runs.layerScope} = 'layer1'
              AND ${runs.status} IN ('queued', 'running')
              AND COALESCE(${runs.updatedAt}, ${runs.startedAt}) < ${cutoff}
            ORDER BY COALESCE(${runs.updatedAt}, ${runs.startedAt}) ASC, ${runs.id} ASC
            LIMIT ${limit}
            FOR UPDATE SKIP LOCKED
          )`,
        )
      : stalePredicates;

  const updated = await db
    .update(runs)
    .set({
      status: "failed",
      costStatus: "free",
      actualCostUsd: 0,
      completedAt: now,
      updatedAt: now,
      revision: sql`${runs.revision} + 1`,
    })
    .where(whereClause)
    .returning({
      id: runs.id,
      revision: runs.revision,
      status: runs.status,
    });

  for (const row of updated) {
    await notifyRunEvent(
      db,
      {
        runId: row.id,
        revision: row.revision,
        status: row.status,
      },
      options.notifyChannel,
    );
  }

  return {
    reconciledCount: updated.length,
    reconciledRunIds: updated.map((r) => r.id),
  };
}

/* =========================================================================
 * Project Detail, Messaging Diff & Markdown Export (workspace-scoped)
 * ========================================================================= */

export async function computeProjectMessagingDiff(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brands: BrandInput[],
  beforeRunId: string,
  afterRunId: string,
  snapshots?: {
    beforeSnapshot?: RunInputsSnapshot | null;
    afterSnapshot?: RunInputsSnapshot | null;
  },
): Promise<HomepageMessagingDiff[]> {
  const wsId = assertWorkspaceId(workspaceId);
  const project = await getScopedProject(db, wsId, projectId);
  if (!project) return [];

  let beforeSnapshot = snapshots?.beforeSnapshot ?? null;
  let afterSnapshot = snapshots?.afterSnapshot ?? null;

  if (!beforeSnapshot || !afterSnapshot) {
    const runRows = await db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.projectId, projectId),
          inArray(runs.id, [beforeRunId, afterRunId]),
        ),
      );
    const beforeRow = runRows.find((r) => r.id === beforeRunId);
    const afterRow = runRows.find((r) => r.id === afterRunId);
    if (!beforeSnapshot && beforeRow) {
      beforeSnapshot = hydrateRunRow(beforeRow).inputsSnapshot;
    }
    if (!afterSnapshot && afterRow) {
      afterSnapshot = hydrateRunRow(afterRow).inputsSnapshot;
    }
  }

  const obsRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.projectId, projectId),
        inArray(observations.runId, [beforeRunId, afterRunId]),
      ),
    );
  const hydrated = obsRows
    .map(hydrateObservationRow)
    .filter((o) => o.capability === "homepage_messaging");

  return brands.map((brand) => {
    const before =
      (hydrated.find(
        (o) => o.runId === beforeRunId && o.brandId === brand.id,
      ) as ObservationRecord<HomepageMessagingValue> | undefined) || null;
    const after =
      (hydrated.find((o) => o.runId === afterRunId && o.brandId === brand.id) as
        | ObservationRecord<HomepageMessagingValue>
        | undefined) || null;

    return compareHomepageMessaging({
      brandId: brand.id,
      brandName: brand.name,
      domain: brand.domain,
      before,
      after,
      beforeSnapshot,
      afterSnapshot,
    });
  });
}

export async function getProjectDetail(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  options: { runId?: string | null; compareRunId?: string | null } = {},
) {
  const wsId = assertWorkspaceId(workspaceId);
  const project = await getScopedProject(db, wsId, projectId);
  if (!project) return null;

  const brandRows = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.projectId, projectId))
    .orderBy(asc(projectBrands.position));

  const brands: BrandInput[] = brandRows.map((b) => ({
    id: b.id,
    domain: b.domain,
    name: b.name,
    position: b.position,
    aliases: readJsonb<string[]>(b.aliasesJson, []),
    overrides: readJsonb<BrandOverrides>(b.overridesJson, {}),
  }));

  const runRows = await db
    .select()
    .from(runs)
    .where(eq(runs.projectId, projectId))
    .orderBy(desc(runs.startedAt));
  const hydratedRuns = runRows.map(hydrateRunRow);

  const layer1Runs = hydratedRuns.filter((r) => r.layerScope === "layer1");
  const latestLayer1Run = layer1Runs[0] || null;
  const activeRun =
    (options.runId && hydratedRuns.find((r) => r.id === options.runId)) ||
    latestLayer1Run ||
    hydratedRuns[0] ||
    null;

  const relevantRunIds = new Set<string>();
  const isHistoricalSelection =
    Boolean(options.runId) &&
    Boolean(activeRun) &&
    Boolean(latestLayer1Run) &&
    activeRun?.id !== latestLayer1Run?.id;

  const cutoffIso =
    activeRun && isHistoricalSelection
      ? activeRun.completedAt || activeRun.startedAt
      : null;

  if (activeRun) {
    relevantRunIds.add(activeRun.id);
    if (activeRun.layerScope === "layer2_treg") {
      const matchingLayer1 = layer1Runs.find(
        (r) => r.startedAt <= (activeRun.completedAt || activeRun.startedAt),
      );
      if (matchingLayer1) relevantRunIds.add(matchingLayer1.id);
    }
  }

  const completedTregRuns = hydratedRuns.filter(
    (r) =>
      r.layerScope === "layer2_treg" &&
      r.status === "completed" &&
      (!cutoffIso || r.startedAt <= cutoffIso),
  );
  for (const tregRun of completedTregRuns) {
    relevantRunIds.add(tregRun.id);
  }

  let activeObservations: ObservationRecord[] = [];
  if (relevantRunIds.size > 0) {
    const obsRows = await db
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.projectId, projectId),
          inArray(observations.runId, [...relevantRunIds]),
        ),
      );
    activeObservations = obsRows
      .map(hydrateObservationRow)
      .filter(
        (obs) =>
          !cutoffIso ||
          obs.fetchedAt <= cutoffIso ||
          obs.runId === activeRun?.id,
      );
  }

  const matrix = buildCapabilityMatrix(brands, activeObservations);

  const completedLayer1Runs = layer1Runs.filter(
    (r) => r.status === "completed",
  );
  const afterRun =
    (activeRun && activeRun.layerScope === "layer1"
      ? activeRun
      : completedLayer1Runs[0]) || null;

  let beforeRun: RunSummary | null = null;
  if (options.compareRunId) {
    beforeRun = hydratedRuns.find((r) => r.id === options.compareRunId) || null;
  } else if (afterRun) {
    const afterIdx = completedLayer1Runs.findIndex((r) => r.id === afterRun.id);
    if (afterIdx >= 0 && afterIdx + 1 < completedLayer1Runs.length) {
      beforeRun = completedLayer1Runs[afterIdx + 1] ?? null;
    } else {
      beforeRun =
        completedLayer1Runs.find(
          (r) => r.id !== afterRun.id && r.startedAt <= afterRun.startedAt,
        ) || null;
    }
  }

  let messagingDiffs: HomepageMessagingDiff[] = [];
  if (beforeRun && afterRun && beforeRun.id !== afterRun.id) {
    messagingDiffs = await computeProjectMessagingDiff(
      db,
      wsId,
      projectId,
      brands,
      beforeRun.id,
      afterRun.id,
      {
        beforeSnapshot: beforeRun.inputsSnapshot,
        afterSnapshot: afterRun.inputsSnapshot,
      },
    );
  }

  const chronologicalRuns = [...completedLayer1Runs].reverse();
  const brandTrends: Record<string, BrandTrendPoint[]> = {};
  for (const brand of brands) {
    brandTrends[brand.id] = [];
  }

  if (chronologicalRuns.length > 0) {
    const runIds = chronologicalRuns.map((r) => r.id);
    const histObsRows = await db
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.projectId, projectId),
          inArray(observations.runId, runIds),
        ),
      );
    const histObs = histObsRows.map(hydrateObservationRow);

    for (const run of chronologicalRuns) {
      const runObs = histObs.filter((o) => o.runId === run.id);
      for (const brand of brands) {
        const appObs = runObs.find(
          (o) => o.brandId === brand.id && o.capability === "mobile_app",
        ) as ObservationRecord<MobileAppValue> | undefined;
        const msgObs = runObs.find(
          (o) =>
            o.brandId === brand.id && o.capability === "homepage_messaging",
        ) as ObservationRecord<HomepageMessagingValue> | undefined;
        const offerObs = runObs.find(
          (o) => o.brandId === brand.id && o.capability === "offers_pricing",
        ) as ObservationRecord<OffersPricingValue> | undefined;

        const snapBrand = Array.isArray(run.inputsSnapshot?.brands)
          ? run.inputsSnapshot.brands.find((b) => b && b.id === brand.id)
          : undefined;
        const messagingSourceUrl =
          normalizeComparableUrl(
            snapBrand?.overrides?.entryUrl || msgObs?.typedValue?.sourceUrl,
            brand.domain,
          ) || null;

        const rawRating = appObs?.typedValue?.iosApp?.rating;
        const appRating =
          typeof rawRating === "number" && Number.isFinite(rawRating)
            ? rawRating
            : typeof rawRating === "string" &&
                Number.isFinite(Number(rawRating))
              ? Number(rawRating)
              : null;
        const rawRatingCount = appObs?.typedValue?.iosApp?.ratingCount;
        const appRatingCount =
          typeof rawRatingCount === "number" && Number.isFinite(rawRatingCount)
            ? rawRatingCount
            : typeof rawRatingCount === "string" &&
                Number.isFinite(Number(rawRatingCount))
              ? Number(rawRatingCount)
              : null;
        const offerPages = Array.isArray(offerObs?.typedValue?.offerPages)
          ? offerObs.typedValue.offerPages.filter((p) =>
              Boolean(p && typeof p === "object"),
            )
          : [];

        brandTrends[brand.id]?.push({
          runId: run.id,
          startedAt: run.startedAt,
          appRating,
          appRatingCount,
          appVersion:
            typeof appObs?.typedValue?.iosApp?.version === "string"
              ? appObs.typedValue.iosApp.version
              : null,
          messagingStatus: msgObs?.status ?? null,
          messagingSourceUrl,
          messagingProvider: msgObs?.provider ?? null,
          messagingSchemaVersion: msgObs?.schemaVersion ?? null,
          h1Count: Array.isArray(msgObs?.typedValue?.h1Claims)
            ? msgObs.typedValue.h1Claims.length
            : 0,
          ctaCount: Array.isArray(msgObs?.typedValue?.topCtas)
            ? msgObs.typedValue.topCtas.length
            : 0,
          promoCount: Array.isArray(msgObs?.typedValue?.promoSnippets)
            ? msgObs.typedValue.promoSnippets.length
            : 0,
          contentHash:
            msgObs?.status === "ok"
              ? (msgObs.typedValue?.contentHash ?? null)
              : null,
          reachableOffers: offerPages.filter((p) => Boolean(p.reachable))
            .length,
        });
      }
    }
  }

  return {
    project: {
      id: project.id,
      workspaceId: project.workspaceId,
      folderId: project.folderId ?? null,
      name: project.name,
      description: project.description,
      country: project.country,
      presetId: project.presetId ?? null,
      createdAt: formatIso(project.createdAt),
      updatedAt: formatIso(project.updatedAt),
    },
    brands,
    runs: hydratedRuns,
    activeRunId: activeRun?.id || null,
    beforeRunId: beforeRun?.id || null,
    afterRunId: afterRun?.id || null,
    matrix,
    messagingDiffs,
    brandTrends,
  };
}

export function renderProjectMarkdownExport(
  detail: NonNullable<Awaited<ReturnType<typeof getProjectDetail>>>,
): string {
  const lines: string[] = [];
  lines.push(
    `# ${escapeMarkdownText(detail.project.name)} — Competitor Marketing Benchmark`,
  );
  lines.push("");
  lines.push(
    `- **Country:** ${escapeMarkdownText(detail.project.country)} | **Exported:** ${new Date().toISOString()}`,
  );
  lines.push(
    `- **Competitors (${detail.brands.length}):** ${detail.brands
      .map(
        (b) =>
          `${escapeMarkdownText(b.name)} (${escapeMarkdownText(b.domain)})`,
      )
      .join(", ")}`,
  );
  if (detail.activeRunId) {
    lines.push(
      `- **Active Run ID:** \`${escapeMarkdownCode(detail.activeRunId)}\``,
    );
  }
  lines.push("");

  lines.push("## Capability Comparison Matrix");
  lines.push("");
  lines.push(
    `| Capability | ${detail.brands
      .map(
        (b) =>
          `${escapeMarkdownText(b.name)} (${escapeMarkdownText(b.domain)})`,
      )
      .join(" | ")} |`,
  );
  lines.push(`| --- | ${detail.brands.map(() => "---").join(" | ")} |`);

  for (const cap of detail.matrix.capabilities) {
    const label = escapeMarkdownText(
      CAPABILITY_LABELS[cap as CapabilityId]?.title || cap,
    );
    const cols = detail.brands.map((brand) => {
      const cell = detail.matrix.cells[cap]?.[brand.id];
      if (!cell || cell.observations.length === 0) return "—";
      return cell.observations
        .map(
          (o) =>
            `**${escapeMarkdownText(o.status)}** (${escapeMarkdownText(o.provider)}${o.cached ? ", cached" : ""})`,
        )
        .join("; ");
    });
    lines.push(`| ${label} | ${cols.join(" | ")} |`);
  }
  lines.push("");

  if (detail.messagingDiffs.length > 0) {
    lines.push("## Weekly Homepage Messaging Diff");
    lines.push("");
    for (const diff of detail.messagingDiffs) {
      lines.push(
        `### ${escapeMarkdownText(diff.brandName)} (\`${escapeMarkdownCode(diff.domain)}\`) — ${escapeMarkdownText(diff.comparisonStatus.toUpperCase())}`,
      );
      lines.push(`- ${escapeMarkdownText(diff.summary)}`);
      const safeSourceUrl = escapeMarkdownUrl(
        diff.afterMeta.finalUrl || diff.afterMeta.sourceUrl,
      );
      if (safeSourceUrl) {
        lines.push(`- Source: <${safeSourceUrl}>`);
      }
      if (diff.comparisonStatus === "changed") {
        if (diff.h1Claims?.added.length) {
          lines.push(
            `- **Added H1:** ${diff.h1Claims.added.map(escapeMarkdownText).join(" ; ")}`,
          );
        }
        if (diff.h1Claims?.removed.length) {
          lines.push(
            `- **Removed H1:** ${diff.h1Claims.removed.map(escapeMarkdownText).join(" ; ")}`,
          );
        }
        if (diff.topCtas?.added.length) {
          lines.push(
            `- **Added CTAs:** ${diff.topCtas.added.map(escapeMarkdownText).join(" ; ")}`,
          );
        }
        if (diff.promoSnippets?.added.length) {
          lines.push(
            `- **Added Promos:** ${diff.promoSnippets.added.map(escapeMarkdownText).join(" ; ")}`,
          );
        }
      }
      lines.push("");
    }
  }

  lines.push("## Brand Dossiers");
  lines.push("");
  for (const brand of detail.brands) {
    lines.push(
      `### ${escapeMarkdownText(brand.name)} (${escapeMarkdownText(brand.domain)})`,
    );
    for (const cap of detail.matrix.capabilities) {
      const cell = detail.matrix.cells[cap]?.[brand.id];
      if (!cell || cell.observations.length === 0) continue;
      for (const obs of cell.observations) {
        lines.push(
          `- **${escapeMarkdownText(cap)}** [${escapeMarkdownText(obs.status)}] via \`${escapeMarkdownCode(obs.provider)}\` (${obs.latencyMs}ms${obs.costUsd > 0 ? `, $${obs.costUsd}` : ""})`,
        );
        for (const link of obs.links.slice(0, 3)) {
          const safeUrl = escapeMarkdownUrl(link.url);
          if (safeUrl) {
            lines.push(`  - [${escapeMarkdownText(link.label)}](${safeUrl})`);
          }
        }
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}
