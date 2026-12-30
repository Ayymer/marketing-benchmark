import crypto from "node:crypto";
import path from "node:path";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import type { AppDbOrTx } from "../db/client.js";
import { manualCaptures, projectBrands, projects } from "../db/schema/index.js";
import type { StorageProvider, StorageReadResult } from "../ports/index.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedBrand,
  getScopedProject,
} from "./workspace-scope.js";

export const MAX_CAPTURE_BYTES = 20 * 1024 * 1024; // 20 MB

export const ALLOWED_CAPTURE_MIME_BY_EXT: Record<string, readonly string[]> = {
  png: ["image/png"],
  jpg: ["image/jpeg"],
  jpeg: ["image/jpeg"],
  webp: ["image/webp"],
  pdf: ["application/pdf"],
  mp4: ["video/mp4"],
  webm: ["video/webm"],
  txt: ["text/plain"],
  md: ["text/markdown", "text/x-markdown", "text/plain"],
};

export type CaptureSection =
  "product_ux" | "offers_pricing" | "branding" | "campaigns" | "custom";

export const FLOW_CATEGORIES = [
  "onboarding",
  "card",
  "savings",
  "app_home",
  "kyc",
  "support",
  "other",
] as const;

export type FlowCategory = (typeof FLOW_CATEGORIES)[number];

export interface ManualCaptureRecord {
  id: string;
  projectId: string;
  brandId: string;
  section: string;
  slotKey: string;
  title: string;
  notes: string;
  fileName: string;
  storedRelPath: string;
  contentSha256: string | null;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
  fileUrl: string;
  flowId: string | null;
  flowName: string | null;
  flowCategory: FlowCategory | null;
  stepOrder: number | null;
  stepCaption: string | null;
}

export interface FlowMetadataInput {
  flowId?: string | null;
  flowName?: string | null;
  flowCategory?: FlowCategory | string | null;
  stepOrder?: number | string | null;
  stepCaption?: string | null;
}

export interface UpdateManualCaptureInput extends FlowMetadataInput {
  title?: string;
  notes?: string;
  section?: string;
  slotKey?: string;
}

export interface UxFlowStep {
  captureId: string;
  stepOrder: number | null;
  stepCaption: string | null;
  title: string;
  notes: string;
  section: string;
  slotKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  fileUrl: string;
  createdAt: string;
}

export interface UxFlowSequence {
  flowId: string;
  flowName: string;
  flowCategory: FlowCategory;
  projectId: string;
  brandId: string;
  brandName: string;
  brandDomain: string;
  brandPosition: number;
  stepCount: number;
  updatedAt: string;
  steps: UxFlowStep[];
}

export interface ProjectFlowsResult {
  projectId: string;
  filters: {
    brandId: string | null;
    flowCategory: FlowCategory | null;
  };
  totalFlows: number;
  totalSteps: number;
  flows: UxFlowSequence[];
}

export class CaptureSecurityError extends Error {
  public readonly code:
    | "UNSUPPORTED_FILE_TYPE"
    | "MIME_MISMATCH"
    | "FILE_TOO_LARGE"
    | "EMPTY_FILE"
    | "PATH_TRAVERSAL"
    | "INVALID_IDENTIFIER"
    | "INVALID_FLOW_METADATA"
    | "STORAGE_ERROR";
  public readonly httpStatus: number;

  constructor(
    code: CaptureSecurityError["code"],
    message: string,
    httpStatus = 400,
  ) {
    super(message);
    this.name = "CaptureSecurityError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_FLOW_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const MAX_STEP_ORDER = 10_000;

function normalizeMimeType(rawMime: string): string {
  return (
    String(rawMime || "")
      .split(";")[0]
      ?.trim()
      .toLowerCase() ?? ""
  );
}

export function sanitizeDownloadFilename(rawName: string): string {
  const base = path.posix.basename(
    String(rawName || "capture").replace(/\\/g, "/"),
  );
  const cleaned = base
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional filename control-char strip
    .replace(/[\u0000-\u001f\u007f"\\/;]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 160) || "capture";
}

export function buildSafeContentDisposition(
  fileName: string,
  mimeType: string,
  preferInline = false,
): string {
  const safeName = sanitizeDownloadFilename(fileName);
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, "_") || "capture";
  const encodedUtf8 = encodeURIComponent(safeName);
  const inlineAllowed =
    preferInline &&
    (mimeType.startsWith("image/") ||
      mimeType === "application/pdf" ||
      mimeType.startsWith("video/"));
  const disposition = inlineAllowed ? "inline" : "attachment";
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

function slugifyFlowName(flowName: string): string {
  const slug = flowName
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "flow";
}

export function normalizeFlowCategory(
  raw: string | null | undefined,
): FlowCategory | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if ((FLOW_CATEGORIES as readonly string[]).includes(trimmed)) {
    return trimmed as FlowCategory;
  }
  throw new CaptureSecurityError(
    "INVALID_FLOW_METADATA",
    `Invalid flowCategory "${trimmed}". Allowed values: ${FLOW_CATEGORIES.join(", ")}.`,
    400,
  );
}

export function normalizeStepOrder(
  raw: number | string | null | undefined,
): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!/^\d+$/.test(trimmed)) {
      throw new CaptureSecurityError(
        "INVALID_FLOW_METADATA",
        `stepOrder must be a non-negative integer between 0 and ${MAX_STEP_ORDER}.`,
        400,
      );
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < 0 ||
      parsed > MAX_STEP_ORDER
    ) {
      throw new CaptureSecurityError(
        "INVALID_FLOW_METADATA",
        `stepOrder must be a non-negative integer between 0 and ${MAX_STEP_ORDER}.`,
        400,
      );
    }
    return parsed;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > MAX_STEP_ORDER
  ) {
    throw new CaptureSecurityError(
      "INVALID_FLOW_METADATA",
      `stepOrder must be a non-negative integer between 0 and ${MAX_STEP_ORDER}.`,
      400,
    );
  }
  return raw;
}

function normalizeFlowId(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  if (!SAFE_FLOW_ID_RE.test(trimmed)) {
    throw new CaptureSecurityError(
      "INVALID_FLOW_METADATA",
      "flowId may contain only letters, digits, '-', '_', '.', ':' (max 80 chars).",
      400,
    );
  }
  return trimmed;
}

function normalizeFlowMetadataForCreate(input: FlowMetadataInput): {
  flowId: string | null;
  flowName: string | null;
  flowCategory: FlowCategory | null;
  stepOrder: number | null;
  stepCaption: string | null;
} {
  const flowNameRaw =
    input.flowName === undefined || input.flowName === null
      ? null
      : String(input.flowName).trim().slice(0, 160) || null;
  const explicitFlowId = normalizeFlowId(input.flowId);
  const flowId =
    explicitFlowId ??
    (input.flowId === undefined && flowNameRaw
      ? slugifyFlowName(flowNameRaw)
      : null);
  const flowCategory = normalizeFlowCategory(input.flowCategory);
  const stepOrder = normalizeStepOrder(input.stepOrder);
  const stepCaption =
    input.stepCaption === undefined || input.stepCaption === null
      ? null
      : String(input.stepCaption).trim().slice(0, 500) || null;

  return {
    flowId,
    flowName: flowNameRaw,
    flowCategory,
    stepOrder,
    stepCaption,
  };
}

export function validateCaptureFileInput(params: {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}): { ext: string; normalizedMime: string; safeFileName: string } {
  const safeFileName = sanitizeDownloadFilename(params.fileName);
  const dotIdx = safeFileName.lastIndexOf(".");
  const ext = dotIdx > 0 ? safeFileName.slice(dotIdx + 1).toLowerCase() : "";

  const allowedMimes = ALLOWED_CAPTURE_MIME_BY_EXT[ext];
  if (!allowedMimes) {
    throw new CaptureSecurityError(
      "UNSUPPORTED_FILE_TYPE",
      `File type ".${ext || "unknown"}" is not allowed. Allowed extensions: ${Object.keys(ALLOWED_CAPTURE_MIME_BY_EXT).join(", ")}.`,
      400,
    );
  }

  const normalizedMime = normalizeMimeType(params.mimeType);
  if (!allowedMimes.includes(normalizedMime)) {
    throw new CaptureSecurityError(
      "MIME_MISMATCH",
      `MIME type "${normalizedMime || "unknown"}" does not match ".${ext}" (expected ${allowedMimes.join(" or ")}).`,
      400,
    );
  }

  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0) {
    throw new CaptureSecurityError(
      "EMPTY_FILE",
      "Uploaded file cannot be empty.",
      400,
    );
  }

  if (params.sizeBytes > MAX_CAPTURE_BYTES) {
    throw new CaptureSecurityError(
      "FILE_TOO_LARGE",
      `File exceeds the 20 MB maximum size limit (${Math.ceil(params.sizeBytes / (1024 * 1024))} MB).`,
      413,
    );
  }

  return { ext, normalizedMime, safeFileName };
}

export function assertSafeStorageObjectKey(
  key: string,
  expected?: { workspaceId?: string; projectId?: string; brandId?: string },
): void {
  const segments = String(key || "").split("/");
  if (
    !key ||
    key.includes("\0") ||
    key.includes("\\") ||
    key.startsWith("/") ||
    segments.some((s) => s === "" || s === "." || s === "..")
  ) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Rejected invalid or unsafe capture storage object key.",
      400,
    );
  }
  // P1.7: Validate exact positional prefix `captures/<workspaceId>/<projectId>/<brandId>/<fileName>`
  if (segments.length !== 5 || segments[0] !== "captures") {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Capture object key does not match expected storage prefix structure.",
      400,
    );
  }
  if (expected?.workspaceId && segments[1] !== expected.workspaceId) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Capture object key does not match workspace scope.",
      400,
    );
  }
  if (expected?.projectId && segments[2] !== expected.projectId) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Capture object key does not match project scope.",
      400,
    );
  }
  if (expected?.brandId && segments[3] !== expected.brandId) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Capture object key does not match brand scope.",
      400,
    );
  }
}

function hydrateCaptureRow(
  row: typeof manualCaptures.$inferSelect,
): ManualCaptureRecord {
  const flowCategory =
    row.flowCategory &&
    (FLOW_CATEGORIES as readonly string[]).includes(row.flowCategory)
      ? (row.flowCategory as FlowCategory)
      : null;

  return {
    id: row.id,
    projectId: row.projectId,
    brandId: row.brandId,
    section: row.section,
    slotKey: row.slotKey,
    title: row.title,
    notes: row.notes,
    fileName: row.fileName,
    storedRelPath: row.storedRelPath,
    contentSha256: row.contentSha256 ?? null,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: formatIso(row.createdAt),
    fileUrl: `/api/captures/${encodeURIComponent(row.id)}/file`,
    flowId: row.flowId ?? null,
    flowName: row.flowName ?? null,
    flowCategory,
    stepOrder: row.stepOrder ?? null,
    stepCaption: row.stepCaption ?? null,
  };
}

export async function listBrandManualCaptures(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  options: {
    section?: string;
    flowId?: string;
    flowCategory?: string;
  } = {},
): Promise<ManualCaptureRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return null;

  const conditions = [
    eq(manualCaptures.projectId, projectId),
    eq(manualCaptures.brandId, brandId),
  ];

  if (options.section) {
    conditions.push(eq(manualCaptures.section, options.section));
  }
  if (options.flowId) {
    const safeFlowId = normalizeFlowId(options.flowId);
    if (safeFlowId) {
      conditions.push(eq(manualCaptures.flowId, safeFlowId));
    }
  }
  if (options.flowCategory) {
    const safeCategory = normalizeFlowCategory(options.flowCategory);
    if (safeCategory) {
      conditions.push(eq(manualCaptures.flowCategory, safeCategory));
    }
  }

  const rows = await db
    .select()
    .from(manualCaptures)
    .where(and(...conditions))
    .orderBy(desc(manualCaptures.createdAt));

  return rows.map(hydrateCaptureRow);
}

export async function getBrandManualCapture(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  captureId: string,
): Promise<ManualCaptureRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return null;
  const rows = await db
    .select()
    .from(manualCaptures)
    .where(
      and(
        eq(manualCaptures.id, captureId),
        eq(manualCaptures.projectId, projectId),
        eq(manualCaptures.brandId, brandId),
      ),
    )
    .limit(1);
  return rows[0] ? hydrateCaptureRow(rows[0]) : null;
}

/**
 * Persists capture bytes via injected `StorageProvider` port (outside any DB
 * transaction), computes `contentSha256`, and inserts the DB metadata row.
 * Rolls back the stored object if DB insertion fails.
 */
export async function saveManualCapture(
  db: AppDbOrTx,
  workspaceId: string,
  params: {
    projectId: string;
    brandId: string;
    section: string;
    slotKey: string;
    title?: string;
    notes?: string;
    fileName: string;
    mimeType: string;
    buffer: Buffer;
  } & FlowMetadataInput,
  storage: StorageProvider,
): Promise<ManualCaptureRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);

  if (
    !SAFE_SEGMENT_RE.test(params.projectId) ||
    !SAFE_SEGMENT_RE.test(params.brandId)
  ) {
    throw new CaptureSecurityError(
      "INVALID_IDENTIFIER",
      "Invalid project or brand identifier for capture upload.",
      400,
    );
  }

  if (!(await getScopedBrand(db, wsId, params.projectId, params.brandId))) {
    return null;
  }

  const { ext, normalizedMime, safeFileName } = validateCaptureFileInput({
    fileName: params.fileName,
    mimeType: params.mimeType,
    sizeBytes: params.buffer.byteLength,
  });

  const flowMeta = normalizeFlowMetadataForCreate({
    flowId: params.flowId,
    flowName: params.flowName,
    flowCategory: params.flowCategory,
    stepOrder: params.stepOrder,
    stepCaption: params.stepCaption,
  });

  const captureId = crypto.randomUUID();
  const storedFileName = `${captureId}.${ext}`;
  const storedRelPath = `captures/${wsId}/${params.projectId}/${params.brandId}/${storedFileName}`;
  assertSafeStorageObjectKey(storedRelPath, {
    workspaceId: wsId,
    projectId: params.projectId,
    brandId: params.brandId,
  });

  const contentSha256 = crypto
    .createHash("sha256")
    .update(params.buffer)
    .digest("hex");

  await storage.put({
    key: storedRelPath,
    body: params.buffer,
    contentType: normalizedMime,
  });

  const now = new Date();
  const section =
    String(params.section || "custom")
      .trim()
      .slice(0, 40) || "custom";
  const slotKey =
    String(params.slotKey || "custom_evidence")
      .trim()
      .slice(0, 64) || "custom_evidence";
  const title =
    String(params.title || "")
      .trim()
      .slice(0, 160) || safeFileName;
  const notes = String(params.notes || "")
    .trim()
    .slice(0, 1000);

  try {
    await db.insert(manualCaptures).values({
      id: captureId,
      projectId: params.projectId,
      brandId: params.brandId,
      section,
      slotKey,
      title,
      notes,
      fileName: safeFileName,
      storedRelPath,
      contentSha256,
      mimeType: normalizedMime,
      sizeBytes: params.buffer.byteLength,
      createdAt: now,
      flowId: flowMeta.flowId,
      flowName: flowMeta.flowName,
      flowCategory: flowMeta.flowCategory,
      stepOrder: flowMeta.stepOrder,
      stepCaption: flowMeta.stepCaption,
    });
  } catch (err) {
    await storage.delete(storedRelPath).catch(() => undefined);
    throw err;
  }

  return {
    id: captureId,
    projectId: params.projectId,
    brandId: params.brandId,
    section,
    slotKey,
    title,
    notes,
    fileName: safeFileName,
    storedRelPath,
    contentSha256,
    mimeType: normalizedMime,
    sizeBytes: params.buffer.byteLength,
    createdAt: formatIso(now),
    fileUrl: `/api/captures/${encodeURIComponent(captureId)}/file`,
    flowId: flowMeta.flowId,
    flowName: flowMeta.flowName,
    flowCategory: flowMeta.flowCategory,
    stepOrder: flowMeta.stepOrder,
    stepCaption: flowMeta.stepCaption,
  };
}

export async function updateManualCapture(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  captureId: string,
  patch: UpdateManualCaptureInput,
): Promise<ManualCaptureRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) return null;

  const rows = await db
    .select()
    .from(manualCaptures)
    .where(
      and(
        eq(manualCaptures.id, captureId),
        eq(manualCaptures.projectId, projectId),
        eq(manualCaptures.brandId, brandId),
      ),
    )
    .limit(1);
  const existing = rows[0];
  if (!existing) return null;

  const nextTitle =
    patch.title !== undefined
      ? String(patch.title).trim().slice(0, 160)
      : existing.title;
  if (!nextTitle) {
    throw new CaptureSecurityError(
      "INVALID_FLOW_METADATA",
      "Capture title cannot be empty.",
      400,
    );
  }

  const nextNotes =
    patch.notes !== undefined
      ? String(patch.notes).trim().slice(0, 1000)
      : existing.notes;
  const nextSection =
    patch.section !== undefined
      ? String(patch.section).trim().slice(0, 40) || existing.section
      : existing.section;
  const nextSlotKey =
    patch.slotKey !== undefined
      ? String(patch.slotKey).trim().slice(0, 64) || existing.slotKey
      : existing.slotKey;

  const nextFlowName =
    patch.flowName !== undefined
      ? patch.flowName === null
        ? null
        : String(patch.flowName).trim().slice(0, 160) || null
      : (existing.flowName ?? null);

  const providedNonEmptyFlowName =
    patch.flowName !== undefined &&
    patch.flowName !== null &&
    String(patch.flowName).trim().length > 0;

  let nextFlowId: string | null;
  if (patch.flowId !== undefined) {
    nextFlowId = normalizeFlowId(patch.flowId);
  } else if (!existing.flowId && providedNonEmptyFlowName && nextFlowName) {
    nextFlowId = slugifyFlowName(nextFlowName);
  } else {
    nextFlowId = existing.flowId ?? null;
  }

  const existingFlowCategory =
    existing.flowCategory &&
    (FLOW_CATEGORIES as readonly string[]).includes(existing.flowCategory)
      ? (existing.flowCategory as FlowCategory)
      : null;
  const nextFlowCategory =
    patch.flowCategory !== undefined
      ? normalizeFlowCategory(patch.flowCategory)
      : existingFlowCategory;

  const nextStepOrder =
    patch.stepOrder !== undefined
      ? normalizeStepOrder(patch.stepOrder)
      : (existing.stepOrder ?? null);

  const nextStepCaption =
    patch.stepCaption !== undefined
      ? patch.stepCaption === null
        ? null
        : String(patch.stepCaption).trim().slice(0, 500) || null
      : (existing.stepCaption ?? null);

  await db
    .update(manualCaptures)
    .set({
      title: nextTitle,
      notes: nextNotes,
      section: nextSection,
      slotKey: nextSlotKey,
      flowId: nextFlowId,
      flowName: nextFlowName,
      flowCategory: nextFlowCategory,
      stepOrder: nextStepOrder,
      stepCaption: nextStepCaption,
    })
    .where(
      and(
        eq(manualCaptures.id, captureId),
        eq(manualCaptures.projectId, projectId),
        eq(manualCaptures.brandId, brandId),
      ),
    );

  return hydrateCaptureRow({
    ...existing,
    title: nextTitle,
    notes: nextNotes,
    section: nextSection,
    slotKey: nextSlotKey,
    flowId: nextFlowId,
    flowName: nextFlowName,
    flowCategory: nextFlowCategory,
    stepOrder: nextStepOrder,
    stepCaption: nextStepCaption,
  });
}

export async function listProjectFlows(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  options: {
    brandId?: string;
    flowCategory?: string;
  } = {},
): Promise<ProjectFlowsResult | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

  const validatedCategory = options.flowCategory
    ? normalizeFlowCategory(options.flowCategory)
    : null;
  const brandIdFilter = options.brandId?.trim() || null;

  const conditions = [
    eq(manualCaptures.projectId, projectId),
    isNotNull(manualCaptures.flowId),
  ];
  if (brandIdFilter) {
    conditions.push(eq(manualCaptures.brandId, brandIdFilter));
  }

  const rows = await db
    .select({
      capture: manualCaptures,
      brandName: projectBrands.name,
      brandDomain: projectBrands.domain,
      brandPosition: projectBrands.position,
    })
    .from(manualCaptures)
    .innerJoin(projectBrands, eq(manualCaptures.brandId, projectBrands.id))
    .where(and(...conditions));

  type FlowStepWithMeta = {
    step: UxFlowStep;
    flowName: string | null;
    flowCategory: FlowCategory | null;
  };

  type FlowAccumulator = {
    flowId: string;
    projectId: string;
    brandId: string;
    brandName: string;
    brandDomain: string;
    brandPosition: number;
    updatedAt: string;
    entries: FlowStepWithMeta[];
  };

  const groups = new Map<string, FlowAccumulator>();

  for (const row of rows) {
    const cap = row.capture;
    const flowId = cap.flowId?.trim();
    if (!flowId) continue;

    const createdAtIso = formatIso(cap.createdAt);
    const groupKey = `${cap.brandId}::${flowId}`;
    let group = groups.get(groupKey);
    const validCategory =
      cap.flowCategory &&
      (FLOW_CATEGORIES as readonly string[]).includes(cap.flowCategory)
        ? (cap.flowCategory as FlowCategory)
        : null;

    if (!group) {
      group = {
        flowId,
        projectId: cap.projectId,
        brandId: cap.brandId,
        brandName: row.brandName,
        brandDomain: row.brandDomain,
        brandPosition: row.brandPosition,
        updatedAt: createdAtIso,
        entries: [],
      };
      groups.set(groupKey, group);
    } else if (createdAtIso > group.updatedAt) {
      group.updatedAt = createdAtIso;
    }

    group.entries.push({
      flowName: cap.flowName?.trim() || null,
      flowCategory: validCategory,
      step: {
        captureId: cap.id,
        stepOrder: cap.stepOrder ?? null,
        stepCaption: cap.stepCaption ?? null,
        title: cap.title,
        notes: cap.notes,
        section: cap.section,
        slotKey: cap.slotKey,
        fileName: cap.fileName,
        mimeType: cap.mimeType,
        sizeBytes: cap.sizeBytes,
        fileUrl: `/api/captures/${encodeURIComponent(cap.id)}/file`,
        createdAt: createdAtIso,
      },
    });
  }

  const allFlows: UxFlowSequence[] = [];

  for (const group of groups.values()) {
    group.entries.sort((a, b) => {
      const aOrder = a.step.stepOrder ?? Number.POSITIVE_INFINITY;
      const bOrder = b.step.stepOrder ?? Number.POSITIVE_INFINITY;
      if (aOrder !== bOrder) return aOrder - bOrder;
      if (a.step.createdAt !== b.step.createdAt) {
        return a.step.createdAt < b.step.createdAt ? -1 : 1;
      }
      return a.step.captureId < b.step.captureId
        ? -1
        : a.step.captureId > b.step.captureId
          ? 1
          : 0;
    });

    const derivedFlowName =
      group.entries.find((e) => e.flowName)?.flowName || group.flowId;
    const derivedFlowCategory: FlowCategory =
      group.entries.find((e) => e.flowCategory)?.flowCategory || "other";
    const steps = group.entries.map((e) => e.step);

    allFlows.push({
      flowId: group.flowId,
      flowName: derivedFlowName,
      flowCategory: derivedFlowCategory,
      projectId: group.projectId,
      brandId: group.brandId,
      brandName: group.brandName,
      brandDomain: group.brandDomain,
      brandPosition: group.brandPosition,
      stepCount: steps.length,
      updatedAt: group.updatedAt,
      steps,
    });
  }

  const flows = validatedCategory
    ? allFlows.filter((flow) => flow.flowCategory === validatedCategory)
    : allFlows;

  flows.sort((a, b) => {
    if (a.brandPosition !== b.brandPosition) {
      return a.brandPosition - b.brandPosition;
    }
    if (a.flowCategory !== b.flowCategory) {
      return a.flowCategory.localeCompare(b.flowCategory);
    }
    const nameCmp = a.flowName.localeCompare(b.flowName);
    if (nameCmp !== 0) return nameCmp;
    return a.flowId.localeCompare(b.flowId);
  });

  const totalSteps = flows.reduce((sum, flow) => sum + flow.stepCount, 0);

  return {
    projectId,
    filters: {
      brandId: brandIdFilter,
      flowCategory: validatedCategory,
    },
    totalFlows: flows.length,
    totalSteps,
    flows,
  };
}

export async function readManualCaptureFile(
  db: AppDbOrTx,
  workspaceId: string,
  captureId: string,
  storage: StorageProvider,
  options: { preferInline?: boolean; rangeHeader?: string | null } = {},
): Promise<{
  capture: ManualCaptureRecord;
  storageResult: StorageReadResult;
  contentDisposition: string;
} | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const rows = await db
    .select({ capture: manualCaptures })
    .from(manualCaptures)
    .innerJoin(projects, eq(projects.id, manualCaptures.projectId))
    .where(
      and(eq(manualCaptures.id, captureId), eq(projects.workspaceId, wsId)),
    )
    .limit(1);
  const row = rows[0]?.capture;
  if (!row) return null;

  assertSafeStorageObjectKey(row.storedRelPath, {
    workspaceId: wsId,
    projectId: row.projectId,
    brandId: row.brandId,
  });

  const storageResult = await storage.get(
    row.storedRelPath,
    options.rangeHeader,
  );
  if (!storageResult) return null;

  const capture = hydrateCaptureRow(row);
  const contentDisposition = buildSafeContentDisposition(
    capture.fileName,
    capture.mimeType,
    Boolean(options.preferInline),
  );

  return { capture, storageResult, contentDisposition };
}

export async function deleteManualCapture(
  db: AppDbOrTx,
  workspaceId: string,
  captureId: string,
  storage: StorageProvider,
  options: { projectId?: string; brandId?: string } = {},
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  const conditions = [
    eq(manualCaptures.id, captureId),
    eq(projects.workspaceId, wsId),
  ];
  if (options.projectId) {
    conditions.push(eq(manualCaptures.projectId, options.projectId));
  }
  if (options.brandId) {
    conditions.push(eq(manualCaptures.brandId, options.brandId));
  }

  const rows = await db
    .select({ capture: manualCaptures })
    .from(manualCaptures)
    .innerJoin(projects, eq(projects.id, manualCaptures.projectId))
    .where(and(...conditions))
    .limit(1);
  const row = rows[0]?.capture;
  if (!row) return false;

  assertSafeStorageObjectKey(row.storedRelPath, {
    workspaceId: wsId,
    projectId: row.projectId,
    brandId: row.brandId,
  });

  const deleted = await db
    .delete(manualCaptures)
    .where(
      and(
        eq(manualCaptures.id, row.id),
        eq(manualCaptures.projectId, row.projectId),
      ),
    )
    .returning({ id: manualCaptures.id });

  if (deleted.length === 0) return false;

  await storage.delete(row.storedRelPath).catch(() => undefined);
  return true;
}
