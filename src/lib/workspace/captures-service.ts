import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, desc, eq, isNotNull } from "drizzle-orm";
import { getDb, resolveDataDir, type AppDb } from "@/db";
import { manualCaptures, projectBrands, projects } from "@/db/schema";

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
  | "product_ux"
  | "offers_pricing"
  | "branding"
  | "campaigns"
  | "custom";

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
    httpStatus = 400
  ) {
    super(message);
    this.name = "CaptureSecurityError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface CaptureStorageDeps {
  db?: AppDb;
  dataDir?: string;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]{1,80}$/;
const SAFE_FLOW_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const MAX_STEP_ORDER = 10_000;

export function resolveUploadsRoot(dataDir?: string): string {
  const base = path.resolve(dataDir || resolveDataDir());
  return path.join(base, "uploads");
}

function normalizeMimeType(rawMime: string): string {
  return String(rawMime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
}

export function sanitizeDownloadFilename(rawName: string): string {
  const base = path.basename(String(rawName || "capture"));
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"\\/;]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 160) || "capture";
}

export function buildSafeContentDisposition(
  fileName: string,
  mimeType: string,
  preferInline = false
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
  raw: string | null | undefined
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
    400
  );
}

export function normalizeStepOrder(
  raw: number | string | null | undefined
): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!/^\d+$/.test(trimmed)) {
      throw new CaptureSecurityError(
        "INVALID_FLOW_METADATA",
        `stepOrder must be a non-negative integer between 0 and ${MAX_STEP_ORDER}.`,
        400
      );
    }
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_STEP_ORDER) {
      throw new CaptureSecurityError(
        "INVALID_FLOW_METADATA",
        `stepOrder must be a non-negative integer between 0 and ${MAX_STEP_ORDER}.`,
        400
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
      400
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
      400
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

/**
 * Validates file extension, matching MIME type, and size <= 20 MB.
 */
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
      400
    );
  }

  const normalizedMime = normalizeMimeType(params.mimeType);
  if (!allowedMimes.includes(normalizedMime)) {
    throw new CaptureSecurityError(
      "MIME_MISMATCH",
      `MIME type "${normalizedMime || "unknown"}" does not match ".${ext}" (expected ${allowedMimes.join(" or ")}).`,
      400
    );
  }

  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0) {
    throw new CaptureSecurityError("EMPTY_FILE", "Uploaded file cannot be empty.", 400);
  }

  if (params.sizeBytes > MAX_CAPTURE_BYTES) {
    throw new CaptureSecurityError(
      "FILE_TOO_LARGE",
      `File exceeds the 20 MB maximum size limit (${Math.ceil(params.sizeBytes / (1024 * 1024))} MB).`,
      413
    );
  }

  return { ext, normalizedMime, safeFileName };
}

function isNodeErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return Boolean(err && typeof err === "object" && "code" in err);
}

interface VerifiedUploadPath {
  exists: boolean;
  filePath: string | null;
}

/**
 * Walks `${DATA_DIR}/uploads` and every segment of `storedRelPath` using `lstatSync`
 * (never following symlinks). Rejects any symlink at the uploads root or any segment
 * below it, enforces regular-file leaf type, and optionally enforces exact
 * `<projectId>/<brandId>/<filename>` hierarchy containment.
 */
function verifyContainedUploadPath(
  storedRelPath: string,
  options: {
    dataDir?: string;
    expectedProjectId?: string;
    expectedBrandId?: string;
    allowMissing?: boolean;
  } = {}
): VerifiedUploadPath {
  const rel = String(storedRelPath || "");
  const segments = rel.split("/");
  if (
    !rel ||
    rel.includes("\0") ||
    rel.includes("\\") ||
    path.isAbsolute(rel) ||
    segments.some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Rejected invalid or unsafe capture storage path.",
      400
    );
  }

  if (options.expectedProjectId !== undefined || options.expectedBrandId !== undefined) {
    if (
      segments.length !== 3 ||
      (options.expectedProjectId !== undefined &&
        segments[0] !== options.expectedProjectId) ||
      (options.expectedBrandId !== undefined &&
        segments[1] !== options.expectedBrandId)
    ) {
      throw new CaptureSecurityError(
        "PATH_TRAVERSAL",
        "Capture storage path does not match expected project/brand upload hierarchy.",
        400
      );
    }
  }

  const uploadsRoot = resolveUploadsRoot(options.dataDir);
  let uploadsRootStat: fs.Stats;
  try {
    uploadsRootStat = fs.lstatSync(uploadsRoot);
  } catch (err) {
    if (isNodeErrnoException(err) && err.code === "ENOENT") {
      if (options.allowMissing) {
        return { exists: false, filePath: null };
      }
      throw new CaptureSecurityError(
        "PATH_TRAVERSAL",
        "Uploads directory does not exist.",
        404
      );
    }
    throw new CaptureSecurityError(
      "STORAGE_ERROR",
      "Unable to inspect uploads root directory.",
      500
    );
  }

  if (uploadsRootStat.isSymbolicLink() || !uploadsRootStat.isDirectory()) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Uploads root directory cannot be a symlink or non-directory.",
      400
    );
  }

  let uploadsRootReal: string;
  try {
    uploadsRootReal = fs.realpathSync(uploadsRoot);
  } catch {
    throw new CaptureSecurityError(
      "STORAGE_ERROR",
      "Unable to resolve uploads root directory.",
      500
    );
  }

  let current = uploadsRootReal;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    if (!current.startsWith(uploadsRootReal + path.sep)) {
      throw new CaptureSecurityError(
        "PATH_TRAVERSAL",
        "Capture path escapes uploads root directory.",
        400
      );
    }

    let segStat: fs.Stats;
    try {
      segStat = fs.lstatSync(current);
    } catch (err) {
      if (isNodeErrnoException(err) && err.code === "ENOENT") {
        if (options.allowMissing) {
          return { exists: false, filePath: null };
        }
        throw new CaptureSecurityError(
          "PATH_TRAVERSAL",
          "Stored capture file is missing on disk.",
          404
        );
      }
      if (isNodeErrnoException(err) && err.code === "ENOTDIR") {
        throw new CaptureSecurityError(
          "PATH_TRAVERSAL",
          "Invalid capture storage path segment.",
          400
        );
      }
      throw new CaptureSecurityError(
        "STORAGE_ERROR",
        "Unable to inspect capture storage path on disk.",
        500
      );
    }

    if (segStat.isSymbolicLink()) {
      throw new CaptureSecurityError(
        "PATH_TRAVERSAL",
        "Rejected symlink in capture upload path.",
        400
      );
    }

    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !segStat.isDirectory()) {
      throw new CaptureSecurityError(
        "PATH_TRAVERSAL",
        "Expected directory segment in capture upload path.",
        400
      );
    }
    if (isLeaf && !segStat.isFile()) {
      throw new CaptureSecurityError(
        "PATH_TRAVERSAL",
        "Capture storage target must be a regular file.",
        400
      );
    }
  }

  let targetReal: string;
  try {
    targetReal = fs.realpathSync(current);
  } catch {
    throw new CaptureSecurityError(
      "STORAGE_ERROR",
      "Unable to resolve capture file path.",
      500
    );
  }

  if (
    targetReal !== current ||
    !targetReal.startsWith(uploadsRootReal + path.sep)
  ) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Resolved capture path escapes uploads root directory.",
      400
    );
  }

  return { exists: true, filePath: current };
}

/**
 * Resolves a stored relative capture path and enforces strict no-symlink containment
 * inside `${DATA_DIR}/uploads`. Rejects `..`, absolute paths, backslashes, and symlinks.
 */
export function resolveContainedUploadPath(
  storedRelPath: string,
  dataDir?: string
): string {
  const verified = verifyContainedUploadPath(storedRelPath, {
    dataDir,
    allowMissing: false,
  });
  return verified.filePath!;
}

function hydrateCaptureRow(
  row: typeof manualCaptures.$inferSelect
): ManualCaptureRecord {
  const flowCategory =
    row.flowCategory && (FLOW_CATEGORIES as readonly string[]).includes(row.flowCategory)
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
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
    fileUrl: `/api/captures/${encodeURIComponent(row.id)}/file`,
    flowId: row.flowId ?? null,
    flowName: row.flowName ?? null,
    flowCategory,
    stepOrder: row.stepOrder ?? null,
    stepCaption: row.stepCaption ?? null,
  };
}

export async function listBrandManualCaptures(
  projectId: string,
  brandId: string,
  options: CaptureStorageDeps & {
    section?: string;
    flowId?: string;
    flowCategory?: string;
  } = {}
): Promise<ManualCaptureRecord[] | null> {
  const db = options.db || getDb();
  const brand = await db
    .select({ id: projectBrands.id })
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  if (brand.length === 0) return null;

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
  projectId: string,
  brandId: string,
  captureId: string,
  options: CaptureStorageDeps = {}
): Promise<ManualCaptureRecord | null> {
  const db = options.db || getDb();
  const rows = await db
    .select()
    .from(manualCaptures)
    .where(
      and(
        eq(manualCaptures.id, captureId),
        eq(manualCaptures.projectId, projectId),
        eq(manualCaptures.brandId, brandId)
      )
    )
    .limit(1);
  return rows[0] ? hydrateCaptureRow(rows[0]) : null;
}

export async function saveManualCapture(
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
  deps: CaptureStorageDeps = {}
): Promise<ManualCaptureRecord | null> {
  const db = deps.db || getDb();

  if (!SAFE_SEGMENT_RE.test(params.projectId) || !SAFE_SEGMENT_RE.test(params.brandId)) {
    throw new CaptureSecurityError(
      "INVALID_IDENTIFIER",
      "Invalid project or brand identifier for capture upload.",
      400
    );
  }

  const brand = await db
    .select({ id: projectBrands.id })
    .from(projectBrands)
    .where(
      and(
        eq(projectBrands.id, params.brandId),
        eq(projectBrands.projectId, params.projectId)
      )
    )
    .limit(1);
  if (brand.length === 0) return null;

  // Validate file AND flow metadata before touching disk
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
  const storedRelPath = `${params.projectId}/${params.brandId}/${storedFileName}`;

  const uploadsRoot = resolveUploadsRoot(deps.dataDir);
  fs.mkdirSync(uploadsRoot, { recursive: true });
  const uploadsRootReal = fs.realpathSync(uploadsRoot);

  const brandDir = path.join(uploadsRootReal, params.projectId, params.brandId);
  fs.mkdirSync(brandDir, { recursive: true });
  const brandDirReal = fs.realpathSync(brandDir);
  if (!brandDirReal.startsWith(uploadsRootReal + path.sep)) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Upload target directory escapes uploads root.",
      403
    );
  }

  const destPath = path.join(brandDirReal, storedFileName);
  fs.writeFileSync(destPath, params.buffer, { mode: 0o600 });

  // Double-check realpath containment after write
  const writtenReal = resolveContainedUploadPath(storedRelPath, deps.dataDir);

  const now = new Date().toISOString();
  const section = String(params.section || "custom").trim().slice(0, 40) || "custom";
  const slotKey = String(params.slotKey || "custom_evidence").trim().slice(0, 64) || "custom_evidence";
  const title =
    String(params.title || "").trim().slice(0, 160) || safeFileName;
  const notes = String(params.notes || "").trim().slice(0, 1000);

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
    // Roll back written file if DB insert fails
    try {
      fs.unlinkSync(writtenReal);
    } catch {
      // ignore
    }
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
    mimeType: normalizedMime,
    sizeBytes: params.buffer.byteLength,
    createdAt: now,
    fileUrl: `/api/captures/${encodeURIComponent(captureId)}/file`,
    flowId: flowMeta.flowId,
    flowName: flowMeta.flowName,
    flowCategory: flowMeta.flowCategory,
    stepOrder: flowMeta.stepOrder,
    stepCaption: flowMeta.stepCaption,
  };
}

export async function updateManualCapture(
  projectId: string,
  brandId: string,
  captureId: string,
  patch: UpdateManualCaptureInput,
  deps: CaptureStorageDeps = {}
): Promise<ManualCaptureRecord | null> {
  const db = deps.db || getDb();
  const rows = await db
    .select()
    .from(manualCaptures)
    .where(
      and(
        eq(manualCaptures.id, captureId),
        eq(manualCaptures.projectId, projectId),
        eq(manualCaptures.brandId, brandId)
      )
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
      400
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
      : existing.flowName ?? null;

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
      : existing.stepOrder ?? null;

  const nextStepCaption =
    patch.stepCaption !== undefined
      ? patch.stepCaption === null
        ? null
        : String(patch.stepCaption).trim().slice(0, 500) || null
      : existing.stepCaption ?? null;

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
        eq(manualCaptures.brandId, brandId)
      )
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
  projectId: string,
  options: CaptureStorageDeps & {
    brandId?: string;
    flowCategory?: string;
  } = {}
): Promise<ProjectFlowsResult | null> {
  const db = options.db || getDb();

  const projectRows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  if (projectRows.length === 0) return null;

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
        updatedAt: cap.createdAt,
        entries: [],
      };
      groups.set(groupKey, group);
    } else if (cap.createdAt > group.updatedAt) {
      group.updatedAt = cap.createdAt;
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
        createdAt: cap.createdAt,
      },
    });
  }

  const allFlows: UxFlowSequence[] = [];

  for (const group of groups.values()) {
    // Sort steps deterministically BEFORE deriving flowName & flowCategory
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

  // Filter completed flow groups by resolved category AFTER grouping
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
  captureId: string,
  options: CaptureStorageDeps & { preferInline?: boolean } = {}
): Promise<{
  capture: ManualCaptureRecord;
  buffer: Buffer;
  contentDisposition: string;
} | null> {
  const db = options.db || getDb();
  const rows = await db
    .select()
    .from(manualCaptures)
    .where(eq(manualCaptures.id, captureId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;

  const fullPath = resolveContainedUploadPath(row.storedRelPath, options.dataDir);
  const buffer = fs.readFileSync(fullPath);
  const capture = hydrateCaptureRow(row);
  const contentDisposition = buildSafeContentDisposition(
    capture.fileName,
    capture.mimeType,
    Boolean(options.preferInline)
  );

  return { capture, buffer, contentDisposition };
}

export async function deleteManualCapture(
  captureId: string,
  options: CaptureStorageDeps & { projectId?: string; brandId?: string } = {}
): Promise<boolean> {
  const db = options.db || getDb();
  const conditions = [eq(manualCaptures.id, captureId)];
  if (options.projectId) conditions.push(eq(manualCaptures.projectId, options.projectId));
  if (options.brandId) conditions.push(eq(manualCaptures.brandId, options.brandId));

  const rows = await db
    .select()
    .from(manualCaptures)
    .where(and(...conditions))
    .limit(1);
  const row = rows[0];
  if (!row) return false;

  // Validate stored path with lstat on uploads root + every segment BEFORE touching DB or disk
  const verified = verifyContainedUploadPath(row.storedRelPath, {
    dataDir: options.dataDir,
    expectedProjectId: row.projectId,
    expectedBrandId: row.brandId,
    allowMissing: true,
  });

  // Unlink regular file inside DATA_DIR/uploads/<project>/<brand> before deleting DB row
  if (verified.exists && verified.filePath) {
    try {
      fs.unlinkSync(verified.filePath);
    } catch (err) {
      if (!(isNodeErrnoException(err) && err.code === "ENOENT")) {
        throw new CaptureSecurityError(
          "STORAGE_ERROR",
          "Failed to remove capture file from disk.",
          500
        );
      }
    }
  }

  await db.delete(manualCaptures).where(eq(manualCaptures.id, row.id));
  return true;
}
