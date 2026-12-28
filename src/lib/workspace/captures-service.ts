import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { getDb, resolveDataDir, type AppDb } from "@/db";
import { manualCaptures, projectBrands } from "@/db/schema";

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
}

export class CaptureSecurityError extends Error {
  public readonly code:
    | "UNSUPPORTED_FILE_TYPE"
    | "MIME_MISMATCH"
    | "FILE_TOO_LARGE"
    | "EMPTY_FILE"
    | "PATH_TRAVERSAL"
    | "INVALID_IDENTIFIER";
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

/**
 * Resolves a stored relative capture path and enforces strict realpath containment
 * inside `${DATA_DIR}/uploads`. Rejects `..`, absolute paths, backslashes, and symlink escapes.
 */
export function resolveContainedUploadPath(
  storedRelPath: string,
  dataDir?: string
): string {
  const rel = String(storedRelPath || "");
  if (
    !rel ||
    rel.includes("\0") ||
    rel.includes("\\") ||
    path.isAbsolute(rel) ||
    rel.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  ) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Rejected invalid or unsafe capture storage path.",
      400
    );
  }

  const uploadsRoot = resolveUploadsRoot(dataDir);
  if (!fs.existsSync(uploadsRoot)) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Uploads directory does not exist.",
      404
    );
  }

  const uploadsRootReal = fs.realpathSync(uploadsRoot);
  const candidate = path.resolve(uploadsRootReal, rel);
  if (!candidate.startsWith(uploadsRootReal + path.sep)) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Capture path escapes uploads root directory.",
      403
    );
  }

  if (!fs.existsSync(candidate)) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Stored capture file is missing on disk.",
      404
    );
  }

  const targetReal = fs.realpathSync(candidate);
  if (!targetReal.startsWith(uploadsRootReal + path.sep)) {
    throw new CaptureSecurityError(
      "PATH_TRAVERSAL",
      "Resolved capture realpath escapes uploads root directory.",
      403
    );
  }

  return targetReal;
}

function hydrateCaptureRow(
  row: typeof manualCaptures.$inferSelect
): ManualCaptureRecord {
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
  };
}

export async function listBrandManualCaptures(
  projectId: string,
  brandId: string,
  options: CaptureStorageDeps & { section?: string } = {}
): Promise<ManualCaptureRecord[] | null> {
  const db = options.db || getDb();
  const brand = await db
    .select({ id: projectBrands.id })
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  if (brand.length === 0) return null;

  const rows = options.section
    ? await db
        .select()
        .from(manualCaptures)
        .where(
          and(
            eq(manualCaptures.projectId, projectId),
            eq(manualCaptures.brandId, brandId),
            eq(manualCaptures.section, options.section)
          )
        )
        .orderBy(desc(manualCaptures.createdAt))
    : await db
        .select()
        .from(manualCaptures)
        .where(
          and(
            eq(manualCaptures.projectId, projectId),
            eq(manualCaptures.brandId, brandId)
          )
        )
        .orderBy(desc(manualCaptures.createdAt));

  return rows.map(hydrateCaptureRow);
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
  },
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

  const { ext, normalizedMime, safeFileName } = validateCaptureFileInput({
    fileName: params.fileName,
    mimeType: params.mimeType,
    sizeBytes: params.buffer.byteLength,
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

  // Delete DB row first, then remove contained file from disk
  await db.delete(manualCaptures).where(eq(manualCaptures.id, row.id));

  try {
    const fullPath = resolveContainedUploadPath(row.storedRelPath, options.dataDir);
    fs.unlinkSync(fullPath);
  } catch {
    // If file was already removed or missing, DB deletion still succeeded cleanly
  }

  return true;
}
