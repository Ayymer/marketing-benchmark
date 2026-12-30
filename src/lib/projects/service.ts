import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { asc, desc, eq, inArray } from "drizzle-orm";
import { getDb, reconcileStaleRunsForDb, type AppDb } from "@/db";
import { folders, observations, projectBrands, projects, runs } from "@/db/schema";
import {
  compareHomepageMessaging,
  hasEquivalentMessagingChange,
  normalizeComparableUrl,
  type HomepageMessagingDiff,
} from "../diff/engine";
import {
  checkPublicIp,
  SsrfBlockedError,
  validatePublicUrl,
  type DnsLookupFn,
} from "../net/ssrf";
import {
  escapeMarkdownCode,
  escapeMarkdownText,
  escapeMarkdownUrl,
  sanitizeHttpUrl,
} from "../net/url-sanitize";
import { safeJsonParse } from "../utils";
import { extractMetaPageId } from "../treg/meta-page-id";
import {
  CAPABILITY_LABELS,
  CAPABILITY_ORDER,
  deriveBrandName,
  normalizeDomain,
  type BrandInput,
  type BrandOverrides,
  type CapabilityId,
  type HomepageMessagingValue,
  type MobileAppValue,
  type ObservationError,
  type ObservationEvidence,
  type ObservationLink,
  type ObservationRecord,
  type ObservationStatus,
  type OffersPricingValue,
  type RunInputsSnapshot,
  type RunProgress,
} from "../types";

export interface PresetDefinition {
  id: string;
  label: string;
  description: string;
  country: string;
  brands: Array<{
    domain: string;
    name?: string;
    aliases?: string[];
    entryUrl?: string | null;
    hintedOfferPaths?: string[];
  }>;
}

export interface FolderSummary {
  id: string;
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

export { hasEquivalentMessagingChange };

export interface ProjectSummary {
  id: string;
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
  startedAt: string;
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

export function loadAvailablePresets(): PresetDefinition[] {
  const presetsDir = path.resolve(process.cwd(), "spike", "presets");
  if (!fs.existsSync(presetsDir)) return [];
  const files = fs.readdirSync(presetsDir).filter((f) => f.endsWith(".json"));
  const presets: PresetDefinition[] = [];
  for (const file of files) {
    try {
      const raw = fs.readFileSync(path.join(presetsDir, file), "utf8");
      const parsed = JSON.parse(raw) as PresetDefinition;
      if (parsed?.id && Array.isArray(parsed.brands)) {
        presets.push(parsed);
      }
    } catch {
      // ignore invalid preset files
    }
  }
  return presets;
}

export function hydrateObservationRow(
  row: typeof observations.$inferSelect
): ObservationRecord {
  const parsedEvidence = safeJsonParse<unknown>(row.evidenceJson, {});
  const parsedTypedValue = safeJsonParse<unknown>(row.typedValueJson, {});
  const parsedWarnings = safeJsonParse<unknown>(row.warningsJson, []);
  const parsedLinks = safeJsonParse<unknown>(row.linksJson, []);
  const parsedError = safeJsonParse<unknown>(row.errorJson, null);

  return {
    id: row.id,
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
    evidence:
      parsedEvidence && typeof parsedEvidence === "object" && !Array.isArray(parsedEvidence)
        ? (parsedEvidence as ObservationEvidence)
        : {},
    typedValue:
      parsedTypedValue && typeof parsedTypedValue === "object" && !Array.isArray(parsedTypedValue)
        ? (parsedTypedValue as Record<string, unknown>)
        : {},
    warnings: Array.isArray(parsedWarnings)
      ? parsedWarnings.filter((w): w is string => typeof w === "string")
      : [],
    links: Array.isArray(parsedLinks)
      ? parsedLinks.filter(
          (l): l is ObservationLink =>
            Boolean(l && typeof l === "object" && !Array.isArray(l))
        )
      : [],
    error:
      parsedError && typeof parsedError === "object" && !Array.isArray(parsedError)
        ? (parsedError as ObservationError)
        : null,
    fetchedAt: row.fetchedAt,
  };
}

export function hydrateRunRow(row: typeof runs.$inferSelect): RunSummary {
  const rawProgress = safeJsonParse<unknown>(row.progressJson, null);
  const progressObj =
    rawProgress && typeof rawProgress === "object" && !Array.isArray(rawProgress)
      ? (rawProgress as Partial<RunProgress>)
      : {};
  const rawSnapshot = safeJsonParse<unknown>(row.inputsSnapshotJson, null);
  const snapObj =
    rawSnapshot && typeof rawSnapshot === "object" && !Array.isArray(rawSnapshot)
      ? (rawSnapshot as Partial<RunInputsSnapshot>)
      : {};

  return {
    id: row.id,
    projectId: row.projectId,
    status: row.status,
    layerScope: row.layerScope,
    quotedCostUsd: row.quotedCostUsd,
    actualCostUsd: row.actualCostUsd,
    costStatus: row.costStatus,
    progress: {
      totalTasks: typeof progressObj.totalTasks === "number" ? progressObj.totalTasks : 0,
      completedTasks:
        typeof progressObj.completedTasks === "number" ? progressObj.completedTasks : 0,
      ...(progressObj.currentBrand ? { currentBrand: progressObj.currentBrand } : {}),
      ...(progressObj.currentStep ? { currentStep: progressObj.currentStep } : {}),
    },
    inputsSnapshot: {
      projectId: typeof snapObj.projectId === "string" ? snapObj.projectId : row.projectId,
      projectName: typeof snapObj.projectName === "string" ? snapObj.projectName : "",
      country: typeof snapObj.country === "string" ? snapObj.country : "FR",
      capturedAt: typeof snapObj.capturedAt === "string" ? snapObj.capturedAt : row.startedAt,
      brands: Array.isArray(snapObj.brands) ? snapObj.brands : [],
    },
    startedAt: row.startedAt,
    completedAt: row.completedAt,
  };
}

export function buildCapabilityMatrix(
  brands: BrandInput[],
  obsList: ObservationRecord[]
): CapabilityMatrix {
  const capabilitySet = new Set<string>(CAPABILITY_ORDER);
  for (const obs of obsList) {
    capabilitySet.add(obs.capability);
  }
  const capabilities = [...capabilitySet];

  // Keep latest observation per (capability, brandId, provider)
  const byCellProvider = new Map<string, Map<string, ObservationRecord>>();
  const sortedObs = [...obsList].sort((a, b) =>
    a.fetchedAt.localeCompare(b.fetchedAt)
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
    cells[cap] = {};
    for (const brand of brands) {
      const cellKey = `${cap}::${brand.id}`;
      const provMap = byCellProvider.get(cellKey);
      const cellObs = provMap ? [...provMap.values()] : [];
      cellObs.sort((a, b) => {
        const diff = (STATUS_PRIORITY[b.status] || 0) - (STATUS_PRIORITY[a.status] || 0);
        if (diff !== 0) return diff;
        return b.fetchedAt.localeCompare(a.fetchedAt);
      });

      cells[cap][brand.id] = {
        brandId: brand.id,
        capability: cap,
        observations: cellObs,
        primaryStatus: cellObs[0]?.status || "empty",
        providers: cellObs.map((o) => o.provider),
        totalCostUsd: Number(
          cellObs.reduce((sum, o) => sum + (o.costUsd || 0), 0).toFixed(6)
        ),
      };
    }
  }

  return { capabilities, brands, cells };
}

export async function listFolders(db: AppDb = getDb()): Promise<FolderSummary[]> {
  const rows = await db
    .select()
    .from(folders)
    .orderBy(asc(folders.position), asc(folders.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    position: r.position,
    createdAt: r.createdAt,
  }));
}

export async function createFolder(
  input: { name: string },
  db: AppDb = getDb()
): Promise<FolderSummary> {
  const trimmed = String(input.name || "").trim();
  if (!trimmed) {
    throw new Error("Folder name is required.");
  }
  if (trimmed.length > 80) {
    throw new Error("Folder name must be 80 characters or fewer.");
  }

  const existing = await db.select({ position: folders.position }).from(folders);
  const nextPosition =
    existing.length > 0 ? Math.max(...existing.map((f) => f.position)) + 1 : 0;

  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();

  await db.insert(folders).values({
    id,
    name: trimmed,
    position: nextPosition,
    createdAt,
  });

  return { id, name: trimmed, position: nextPosition, createdAt };
}

export async function updateFolder(
  folderId: string,
  patch: { name?: string; position?: number },
  db: AppDb = getDb()
): Promise<FolderSummary | null> {
  const rows = await db
    .select()
    .from(folders)
    .where(eq(folders.id, folderId))
    .limit(1);
  const existing = rows[0];
  if (!existing) return null;

  const nextName =
    patch.name !== undefined ? String(patch.name).trim() : existing.name;
  if (!nextName) {
    throw new Error("Folder name cannot be empty.");
  }
  const nextPosition =
    typeof patch.position === "number" ? patch.position : existing.position;

  await db
    .update(folders)
    .set({ name: nextName, position: nextPosition })
    .where(eq(folders.id, folderId));

  return {
    id: existing.id,
    name: nextName,
    position: nextPosition,
    createdAt: existing.createdAt,
  };
}

/**
 * Atomically reassigns projects in the folder to Uncategorized and deletes the folder
 * inside a single SQLite transaction.
 */
export async function deleteFolder(
  folderId: string,
  db: AppDb = getDb()
): Promise<boolean> {
  return db.transaction((tx) => {
    const existing = tx
      .select({ id: folders.id })
      .from(folders)
      .where(eq(folders.id, folderId))
      .get();
    if (!existing) return false;

    tx.update(projects)
      .set({ folderId: null, updatedAt: new Date().toISOString() })
      .where(eq(projects.folderId, folderId))
      .run();

    tx.delete(folders).where(eq(folders.id, folderId)).run();
    return true;
  });
}

export async function updateProject(
  projectId: string,
  patch: { folderId?: string | null; name?: string; description?: string },
  db: AppDb = getDb()
): Promise<boolean> {
  const existingRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const existing = existingRows[0];
  if (!existing) return false;

  let nextFolderId = existing.folderId;
  if (patch.folderId !== undefined) {
    if (patch.folderId === null || patch.folderId === "") {
      nextFolderId = null;
    } else {
      const folderRows = await db
        .select({ id: folders.id })
        .from(folders)
        .where(eq(folders.id, patch.folderId))
        .limit(1);
      if (folderRows.length === 0) {
        throw new Error("Selected folder does not exist.");
      }
      nextFolderId = patch.folderId;
    }
  }

  const nextName =
    patch.name !== undefined ? patch.name.trim() || existing.name : existing.name;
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
      updatedAt: new Date().toISOString(),
    })
    .where(eq(projects.id, projectId));

  return true;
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

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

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

  // Reject abbreviated/integer IPv4 (e.g. 127.1, 127.0.1, 0, 0.0, 2130706433) and any IP literal
  if (
    net.isIP(normalized) !== 0 ||
    net.isIP(canonicalHost) !== 0 ||
    /(?:^|\.)\d+$/.test(normalized)
  ) {
    const candidateIp = net.isIP(canonicalHost) !== 0 ? canonicalHost : normalized;
    const ipCheck =
      net.isIP(candidateIp) !== 0 ? checkPublicIp(candidateIp) : { allowed: false };
    if (!ipCheck.allowed) {
      throw new Error(
        "googleAdvertiserDomain must be a public domain (loopback and private IP addresses are not allowed)."
      );
    }
    throw new Error(
      "googleAdvertiserDomain must be a public domain name, not an IP address."
    );
  }

  if (
    normalized === "localhost" ||
    canonicalHost === "localhost" ||
    normalized === "metadata.google.internal" ||
    canonicalHost === "metadata.google.internal" ||
    PRIVATE_OR_LOCAL_DOMAIN_SUFFIXES.some(
      (suffix) => normalized.endsWith(suffix) || canonicalHost.endsWith(suffix)
    )
  ) {
    throw new Error(
      "googleAdvertiserDomain must be a public domain (loopback and private/internal domains are not allowed)."
    );
  }
  return normalized;
}

function validateAdvertiserNameField(
  rawValue: string,
  fieldLabel: string
): string | null {
  if (CONTROL_CHARS_RE.test(rawValue)) {
    throw new Error(
      `${fieldLabel} must not contain control characters.`
    );
  }
  const trimmed = rawValue.trim();
  return trimmed || null;
}

export async function validateAndNormalizeEntryUrl(
  rawUrl: string | null | undefined,
  options: { dnsLookup?: DnsLookupFn } = {}
): Promise<string | null> {
  if (rawUrl === undefined || rawUrl === null) return null;
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return null;
  const sanitized = sanitizeHttpUrl(trimmed);
  if (!sanitized) {
    throw new SsrfBlockedError(
      "[redacted-url]",
      "Only public http:// or https:// URLs without embedded credentials are allowed"
    );
  }
  const validated = await validatePublicUrl(sanitized, options.dnsLookup);
  return validated.parsedUrl.href;
}

export async function validateAndNormalizeOfferUrls(
  rawUrls: string[] | undefined,
  options: { dnsLookup?: DnsLookupFn } = {}
): Promise<string[]> {
  if (!Array.isArray(rawUrls)) return [];
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawUrls) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) continue;
    const sanitized = sanitizeHttpUrl(trimmed);
    if (!sanitized) {
      throw new SsrfBlockedError(
        "[redacted-url]",
        "Pinned Offer URL rejected: only public http:// or https:// URLs without embedded credentials are allowed"
      );
    }
    const validated = await validatePublicUrl(sanitized, options.dnsLookup);
    if (!seen.has(validated.parsedUrl.href)) {
      seen.add(validated.parsedUrl.href);
      normalized.push(validated.parsedUrl.href);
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
  raw: BrandOverrides["adTopicFilter"] | unknown
): { includeKeywords: string[]; excludeKeywords: string[] } | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("adTopicFilter must be an object with includeKeywords/excludeKeywords arrays or null.");
  }
  const obj = raw as Record<string, unknown>;
  const includeKeywords = normalizeTopicKeywordList(obj.includeKeywords);
  const excludeKeywords = normalizeTopicKeywordList(obj.excludeKeywords);
  if (includeKeywords.length === 0 && excludeKeywords.length === 0) {
    return null;
  }
  return { includeKeywords, excludeKeywords };
}

export async function listProjects(db: AppDb = getDb()): Promise<ProjectSummary[]> {
  const allProjects = await db
    .select()
    .from(projects)
    .orderBy(desc(projects.updatedAt));
  const allBrands = await db.select().from(projectBrands);
  const allRuns = await db.select().from(runs).orderBy(desc(runs.startedAt));

  return allProjects.map((p) => {
    const pBrands = allBrands
      .filter((b) => b.projectId === p.id)
      .sort((a, b) => a.position - b.position);
    const pRuns = allRuns.filter((r) => r.projectId === p.id);
    return {
      id: p.id,
      folderId: p.folderId,
      name: p.name,
      description: p.description,
      country: p.country,
      presetId: p.presetId,
      brandCount: pBrands.length,
      brands: pBrands.map((b) => {
        const overrides = safeJsonParse<BrandOverrides>(b.overridesJson, {});
        return {
          id: b.id,
          domain: b.domain,
          name: b.name,
          position: b.position,
          entryUrl: overrides.entryUrl ?? null,
        };
      }),
      runCount: pRuns.length,
      lastRunAt: pRuns[0]?.startedAt || null,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  });
}

export async function createProject(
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
  db: AppDb = getDb(),
  options: { dnsLookup?: DnsLookupFn; skipEntryUrlDnsCheck?: boolean } = {}
): Promise<{ id: string; brands: BrandInput[] }> {
  if (!input.brands || input.brands.length < 1 || input.brands.length > 6) {
    throw new Error("A benchmark project must have between 1 and 6 competitor domains.");
  }

  let resolvedFolderId: string | null = input.folderId ?? null;
  if (resolvedFolderId) {
    const folderRows = await db
      .select({ id: folders.id })
      .from(folders)
      .where(eq(folders.id, resolvedFolderId))
      .limit(1);
    if (folderRows.length === 0) {
      resolvedFolderId = null;
    }
  }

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
    const aliases = Array.isArray(entry.aliases) ? entry.aliases.filter(Boolean) : [];
    const rawEntryUrl = entry.entryUrl ?? entry.overrides?.entryUrl;
    let normalizedEntryUrl: string | null | undefined = undefined;
    if (rawEntryUrl !== undefined && rawEntryUrl !== null && String(rawEntryUrl).trim() !== "") {
      if (options.skipEntryUrlDnsCheck) {
        const safe = sanitizeHttpUrl(String(rawEntryUrl).trim());
        if (!safe) {
          throw new SsrfBlockedError(String(rawEntryUrl), "Disallowed Start URL");
        }
        normalizedEntryUrl = safe;
      } else {
        normalizedEntryUrl = await validateAndNormalizeEntryUrl(rawEntryUrl, {
          dnsLookup: options.dnsLookup,
        });
      }
    }

    let normalizedOfferUrls: string[] | undefined = undefined;
    if (entry.overrides?.offerUrls && entry.overrides.offerUrls.length > 0) {
      if (options.skipEntryUrlDnsCheck) {
        normalizedOfferUrls = entry.overrides.offerUrls
          .map((u) => sanitizeHttpUrl(u))
          .filter((u): u is string => Boolean(u));
      } else {
        normalizedOfferUrls = await validateAndNormalizeOfferUrls(
          entry.overrides.offerUrls,
          { dnsLookup: options.dnsLookup }
        );
      }
    }

    const normalizedAdTopicFilter =
      entry.overrides && "adTopicFilter" in entry.overrides
        ? normalizeAdTopicFilter(entry.overrides.adTopicFilter)
        : undefined;

    const overrides: BrandOverrides = {
      ...(entry.overrides || {}),
      ...(entry.hintedOfferPaths?.length
        ? { hintedOfferPaths: entry.hintedOfferPaths }
        : {}),
      ...(normalizedEntryUrl !== undefined ? { entryUrl: normalizedEntryUrl } : {}),
      ...(normalizedOfferUrls !== undefined ? { offerUrls: normalizedOfferUrls } : {}),
      ...(normalizedAdTopicFilter !== undefined
        ? { adTopicFilter: normalizedAdTopicFilter }
        : {}),
    };

    preparedBrands.push({ domain, name, aliases, overrides });
  }

  const now = new Date().toISOString();
  const projectId = crypto.randomUUID();
  const country = (input.country || "FR").trim().toUpperCase().slice(0, 4);

  await db.insert(projects).values({
    id: projectId,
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
    const brandId = crypto.randomUUID();
    await db.insert(projectBrands).values({
      id: brandId,
      projectId,
      domain: pb.domain,
      name: pb.name,
      position: i,
      aliasesJson: JSON.stringify(pb.aliases),
      overridesJson: JSON.stringify(pb.overrides),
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

  return { id: projectId, brands: createdBrands };
}

export async function getProjectDetail(
  projectId: string,
  options: { runId?: string | null; compareRunId?: string | null; db?: AppDb } = {}
) {
  const db = options.db || getDb();
  // Reconcile stale/orphaned runs cleanly on read (B8)
  reconcileStaleRunsForDb(db);

  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const project = projectRows[0];
  if (!project) return null;

  const brandRows = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.projectId, projectId));
  brandRows.sort((a, b) => a.position - b.position);

  const brands: BrandInput[] = brandRows.map((b) => ({
    id: b.id,
    domain: b.domain,
    name: b.name,
    position: b.position,
    aliases: safeJsonParse<string[]>(b.aliasesJson, []),
    overrides: safeJsonParse<BrandOverrides>(b.overridesJson, {}),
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

  // Historical-safe observation selection (P1 #4):
  // - If viewing an older historical run, select per-brand paid observations ONLY up to
  //   that selected run's timestamp cutoff (never pulling future paid runs into historical views).
  // - If viewing the latest Layer 1 run (default current view), include all completed paid runs
  //   so per-brand enrichments performed across different Treg runs all appear cleanly.
  const relevantRunIds = new Set<string>();
  const isHistoricalSelection =
    Boolean(options.runId) &&
    Boolean(activeRun) &&
    Boolean(latestLayer1Run) &&
    activeRun!.id !== latestLayer1Run!.id;

  const cutoffIso =
    activeRun && isHistoricalSelection
      ? activeRun.completedAt || activeRun.startedAt
      : null;

  if (activeRun) {
    relevantRunIds.add(activeRun.id);
    if (activeRun.layerScope === "layer2_treg") {
      // Include latest Layer 1 run at or before this Layer 2 run
      const matchingLayer1 = layer1Runs.find(
        (r) => r.startedAt <= (activeRun.completedAt || activeRun.startedAt)
      );
      if (matchingLayer1) relevantRunIds.add(matchingLayer1.id);
    }
  }

  const completedTregRuns = hydratedRuns.filter(
    (r) =>
      r.layerScope === "layer2_treg" &&
      r.status === "completed" &&
      (!cutoffIso || r.startedAt <= cutoffIso)
  );
  for (const tregRun of completedTregRuns) {
    relevantRunIds.add(tregRun.id);
  }

  let activeObservations: ObservationRecord[] = [];
  if (relevantRunIds.size > 0) {
    const obsRows = await db
      .select()
      .from(observations)
      .where(inArray(observations.runId, [...relevantRunIds]));
    activeObservations = obsRows
      .map(hydrateObservationRow)
      .filter((obs) => !cutoffIso || obs.fetchedAt <= cutoffIso || obs.runId === activeRun?.id);
  }

  const matrix = buildCapabilityMatrix(brands, activeObservations);

  // Weekly before/after Homepage Messaging diff:
  // Always choose an EARLIER completed Layer 1 baseline by default (P1 #4).
  const completedLayer1Runs = layer1Runs.filter((r) => r.status === "completed");
  const afterRun =
    (activeRun && activeRun.layerScope === "layer1" ? activeRun : completedLayer1Runs[0]) ||
    null;

  let beforeRun: RunSummary | null = null;
  if (options.compareRunId) {
    beforeRun = hydratedRuns.find((r) => r.id === options.compareRunId) || null;
  } else if (afterRun) {
    const afterIdx = completedLayer1Runs.findIndex((r) => r.id === afterRun.id);
    if (afterIdx >= 0 && afterIdx + 1 < completedLayer1Runs.length) {
      beforeRun = completedLayer1Runs[afterIdx + 1];
    } else {
      beforeRun =
        completedLayer1Runs.find(
          (r) => r.id !== afterRun.id && r.startedAt <= afterRun.startedAt
        ) || null;
    }
  }

  let messagingDiffs: HomepageMessagingDiff[] = [];
  if (beforeRun && afterRun && beforeRun.id !== afterRun.id) {
    messagingDiffs = await computeProjectMessagingDiff(
      brands,
      beforeRun.id,
      afterRun.id,
      db,
      {
        beforeSnapshot: beforeRun.inputsSnapshot,
        afterSnapshot: afterRun.inputsSnapshot,
      }
    );
  }

  // Multi-run trend series across completed Layer 1 runs (oldest -> newest)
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
      .where(inArray(observations.runId, runIds));
    const histObs = histObsRows.map(hydrateObservationRow);

    for (const run of chronologicalRuns) {
      const runObs = histObs.filter((o) => o.runId === run.id);
      for (const brand of brands) {
        const appObs = runObs.find(
          (o) => o.brandId === brand.id && o.capability === "mobile_app"
        ) as ObservationRecord<MobileAppValue> | undefined;
        const msgObs = runObs.find(
          (o) => o.brandId === brand.id && o.capability === "homepage_messaging"
        ) as ObservationRecord<HomepageMessagingValue> | undefined;
        const offerObs = runObs.find(
          (o) => o.brandId === brand.id && o.capability === "offers_pricing"
        ) as ObservationRecord<OffersPricingValue> | undefined;

        const snapBrand = Array.isArray(run.inputsSnapshot?.brands)
          ? run.inputsSnapshot.brands.find((b) => b && b.id === brand.id)
          : undefined;
        const messagingSourceUrl =
          normalizeComparableUrl(
            snapBrand?.overrides?.entryUrl || msgObs?.typedValue?.sourceUrl,
            brand.domain
          ) || null;

        const rawRating = appObs?.typedValue?.iosApp?.rating;
        const appRating =
          typeof rawRating === "number" && Number.isFinite(rawRating)
            ? rawRating
            : typeof rawRating === "string" && Number.isFinite(Number(rawRating))
              ? Number(rawRating)
              : null;
        const rawRatingCount = appObs?.typedValue?.iosApp?.ratingCount;
        const appRatingCount =
          typeof rawRatingCount === "number" && Number.isFinite(rawRatingCount)
            ? rawRatingCount
            : typeof rawRatingCount === "string" && Number.isFinite(Number(rawRatingCount))
              ? Number(rawRatingCount)
              : null;
        const offerPages = Array.isArray(offerObs?.typedValue?.offerPages)
          ? offerObs.typedValue.offerPages.filter(
              (p) => Boolean(p && typeof p === "object")
            )
          : [];

        brandTrends[brand.id].push({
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
          contentHash: msgObs?.status === "ok" ? msgObs.typedValue?.contentHash ?? null : null,
          reachableOffers: offerPages.filter((p) => Boolean(p.reachable)).length,
        });
      }
    }
  }

  return {
    project: {
      id: project.id,
      folderId: project.folderId,
      name: project.name,
      description: project.description,
      country: project.country,
      presetId: project.presetId,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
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

/**
 * Computes weekly homepage messaging diffs while enforcing immutable `inputsSnapshot`
 * equivalence (`entryUrl`, source identity, and schema version) from both runs (B4).
 */
export async function computeProjectMessagingDiff(
  brands: BrandInput[],
  beforeRunId: string,
  afterRunId: string,
  db: AppDb = getDb(),
  snapshots?: {
    beforeSnapshot?: RunInputsSnapshot | null;
    afterSnapshot?: RunInputsSnapshot | null;
  }
): Promise<HomepageMessagingDiff[]> {
  let beforeSnapshot = snapshots?.beforeSnapshot ?? null;
  let afterSnapshot = snapshots?.afterSnapshot ?? null;

  if (!beforeSnapshot || !afterSnapshot) {
    const runRows = await db
      .select()
      .from(runs)
      .where(inArray(runs.id, [beforeRunId, afterRunId]));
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
    .where(inArray(observations.runId, [beforeRunId, afterRunId]));
  const hydrated = obsRows
    .map(hydrateObservationRow)
    .filter((o) => o.capability === "homepage_messaging");

  return brands.map((brand) => {
    const before =
      (hydrated.find(
        (o) => o.runId === beforeRunId && o.brandId === brand.id
      ) as ObservationRecord<HomepageMessagingValue> | undefined) || null;
    const after =
      (hydrated.find(
        (o) => o.runId === afterRunId && o.brandId === brand.id
      ) as ObservationRecord<HomepageMessagingValue> | undefined) || null;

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

export async function updateBrandOverrides(
  projectId: string,
  brandId: string,
  overridesPatch: Partial<BrandOverrides>,
  db: AppDb = getDb(),
  options: { dnsLookup?: DnsLookupFn } = {}
): Promise<BrandInput | null> {
  const rows = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.id, brandId))
    .limit(1);
  const row = rows[0];
  if (!row || row.projectId !== projectId) return null;

  const existing = safeJsonParse<BrandOverrides>(row.overridesJson, {});
  const merged: BrandOverrides = {
    ...existing,
    ...overridesPatch,
  };

  // Validate custom Start URL (`entryUrl`) through SSRF public-address guard + URL allowlist
  if ("entryUrl" in overridesPatch) {
    merged.entryUrl = await validateAndNormalizeEntryUrl(overridesPatch.entryUrl, {
      dnsLookup: options.dnsLookup,
    });
  }

  // Validate pinned Offer URLs (`offerUrls`) through SSRF public-address guard + URL allowlist (B10)
  if ("offerUrls" in overridesPatch) {
    merged.offerUrls = await validateAndNormalizeOfferUrls(overridesPatch.offerUrls, {
      dnsLookup: options.dnsLookup,
    });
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
      "tiktokAdvertiserQuery"
    );
  }
  if (typeof merged.linkedinAdvertiserName === "string") {
    merged.linkedinAdvertiserName = validateAdvertiserNameField(
      merged.linkedinAdvertiserName,
      "linkedinAdvertiserName"
    );
  }

  if ("adTopicFilter" in overridesPatch) {
    merged.adTopicFilter = normalizeAdTopicFilter(overridesPatch.adTopicFilter);
  }

  await db
    .update(projectBrands)
    .set({ overridesJson: JSON.stringify(merged) })
    .where(eq(projectBrands.id, brandId));

  await db
    .update(projects)
    .set({ updatedAt: new Date().toISOString() })
    .where(eq(projects.id, projectId));

  return {
    id: row.id,
    domain: row.domain,
    name: row.name,
    position: row.position,
    aliases: safeJsonParse<string[]>(row.aliasesJson, []),
    overrides: merged,
  };
}

export function renderProjectMarkdownExport(
  detail: NonNullable<Awaited<ReturnType<typeof getProjectDetail>>>
): string {
  const lines: string[] = [];
  lines.push(`# ${escapeMarkdownText(detail.project.name)} — Competitor Marketing Benchmark`);
  lines.push("");
  lines.push(
    `- **Country:** ${escapeMarkdownText(detail.project.country)} | **Exported:** ${new Date().toISOString()}`
  );
  lines.push(
    `- **Competitors (${detail.brands.length}):** ${detail.brands
      .map((b) => `${escapeMarkdownText(b.name)} (${escapeMarkdownText(b.domain)})`)
      .join(", ")}`
  );
  if (detail.activeRunId) {
    lines.push(`- **Active Run ID:** \`${escapeMarkdownCode(detail.activeRunId)}\``);
  }
  lines.push("");

  // Capability Matrix Summary Table
  lines.push("## Capability Comparison Matrix");
  lines.push("");
  lines.push(
    `| Capability | ${detail.brands
      .map((b) => `${escapeMarkdownText(b.name)} (${escapeMarkdownText(b.domain)})`)
      .join(" | ")} |`
  );
  lines.push(`| --- | ${detail.brands.map(() => "---").join(" | ")} |`);

  for (const cap of detail.matrix.capabilities) {
    const label = escapeMarkdownText(CAPABILITY_LABELS[cap as CapabilityId]?.title || cap);
    const cols = detail.brands.map((brand) => {
      const cell = detail.matrix.cells[cap]?.[brand.id];
      if (!cell || cell.observations.length === 0) return "—";
      return cell.observations
        .map(
          (o) =>
            `**${escapeMarkdownText(o.status)}** (${escapeMarkdownText(o.provider)}${o.cached ? ", cached" : ""})`
        )
        .join("; ");
    });
    lines.push(`| ${label} | ${cols.join(" | ")} |`);
  }
  lines.push("");

  // Weekly Homepage Messaging Diff
  if (detail.messagingDiffs.length > 0) {
    lines.push("## Weekly Homepage Messaging Diff");
    lines.push("");
    for (const diff of detail.messagingDiffs) {
      lines.push(
        `### ${escapeMarkdownText(diff.brandName)} (\`${escapeMarkdownCode(diff.domain)}\`) — ${escapeMarkdownText(diff.comparisonStatus.toUpperCase())}`
      );
      lines.push(`- ${escapeMarkdownText(diff.summary)}`);
      const safeSourceUrl = escapeMarkdownUrl(
        diff.afterMeta.finalUrl || diff.afterMeta.sourceUrl
      );
      if (safeSourceUrl) {
        lines.push(`- Source: <${safeSourceUrl}>`);
      }
      if (diff.comparisonStatus === "changed") {
        if (diff.h1Claims?.added.length) {
          lines.push(
            `- **Added H1:** ${diff.h1Claims.added.map(escapeMarkdownText).join(" ; ")}`
          );
        }
        if (diff.h1Claims?.removed.length) {
          lines.push(
            `- **Removed H1:** ${diff.h1Claims.removed.map(escapeMarkdownText).join(" ; ")}`
          );
        }
        if (diff.topCtas?.added.length) {
          lines.push(
            `- **Added CTAs:** ${diff.topCtas.added.map(escapeMarkdownText).join(" ; ")}`
          );
        }
        if (diff.promoSnippets?.added.length) {
          lines.push(
            `- **Added Promos:** ${diff.promoSnippets.added.map(escapeMarkdownText).join(" ; ")}`
          );
        }
      }
      lines.push("");
    }
  }

  // Per-brand details
  lines.push("## Brand Dossiers");
  lines.push("");
  for (const brand of detail.brands) {
    lines.push(
      `### ${escapeMarkdownText(brand.name)} (${escapeMarkdownText(brand.domain)})`
    );
    for (const cap of detail.matrix.capabilities) {
      const cell = detail.matrix.cells[cap]?.[brand.id];
      if (!cell || cell.observations.length === 0) continue;
      for (const obs of cell.observations) {
        lines.push(
          `- **${escapeMarkdownText(cap)}** [${escapeMarkdownText(obs.status)}] via \`${escapeMarkdownCode(obs.provider)}\` (${obs.latencyMs}ms${obs.costUsd > 0 ? `, $${obs.costUsd}` : ""})`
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
