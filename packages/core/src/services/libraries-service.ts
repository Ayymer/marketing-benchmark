import crypto from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { readJsonb } from "../db/jsonb.js";
import {
  externalCommsItems,
  securityIncidentsItems,
} from "../db/schema/index.js";
import { RevisionConflictError } from "../ports/index.js";
import {
  type CreateExternalCommsInput,
  type CreateSecurityIncidentInput,
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  type ExternalCommsCategory,
  type ExternalCommsItemRecord,
  type ExternalCommsListFilters,
  type ExternalCommsSentiment,
  LIBRARY_ITEM_STATUSES,
  type LibraryActor,
  type LibraryCitation,
  type LibraryItemStatus,
  SECURITY_INCIDENT_CATEGORIES,
  SECURITY_INCIDENT_SEVERITIES,
  type SecurityIncidentCategory,
  type SecurityIncidentItemRecord,
  type SecurityIncidentListFilters,
  type SecurityIncidentSeverity,
  type UpdateExternalCommsInput,
  type UpdateSecurityIncidentInput,
} from "../shared/libraries-types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedBrand,
} from "./workspace-scope.js";

export class LibraryValidationError extends Error {
  public readonly code:
    | "INVALID_URL"
    | "INVALID_INPUT"
    | "HUMAN_LOCKED"
    | "IMMUTABLE_ITEM"
    | "MISSING_CITATION"
    | "NOT_FOUND";
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: LibraryValidationError["code"],
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LibraryValidationError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface LibraryWriteOptions {
  /** Verified actor derived by auth layer — NEVER from spoofable client headers/body. */
  actor: LibraryActor;
}

export function normalizeOptionalHttpUrl(
  raw: string | null | undefined,
  fieldLabel = "Source URL",
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new LibraryValidationError(
      "INVALID_URL",
      `${fieldLabel} must be a valid http:// or https:// web address without embedded credentials.`,
      400,
    );
  }
  return safe;
}

export function validateLibraryCitations(
  rawCitations: unknown,
  options: { required?: boolean } = {},
): LibraryCitation[] {
  if (rawCitations === undefined || rawCitations === null) {
    if (options.required) {
      throw new LibraryValidationError(
        "MISSING_CITATION",
        "At least one valid source citation is required for agent-created or agent-updated drafts.",
        400,
      );
    }
    return [];
  }

  if (!Array.isArray(rawCitations)) {
    throw new LibraryValidationError(
      "INVALID_INPUT",
      "Citations must be an array of source objects.",
      400,
    );
  }

  const out: LibraryCitation[] = [];
  for (let i = 0; i < rawCitations.length; i++) {
    const item = rawCitations[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new LibraryValidationError(
        "INVALID_INPUT",
        `Citation #${i + 1} must be an object with label and url.`,
        400,
      );
    }
    const obj = item as Record<string, unknown>;
    const label = String(obj.label || "")
      .trim()
      .slice(0, 160);
    if (!label) {
      throw new LibraryValidationError(
        "INVALID_INPUT",
        `Citation #${i + 1} is missing a label.`,
        400,
      );
    }
    const safeUrl = sanitizeHttpUrl(typeof obj.url === "string" ? obj.url : "");
    if (!safeUrl) {
      throw new LibraryValidationError(
        "INVALID_URL",
        `Citation #${i + 1} ("${label}") must have a valid http:// or https:// URL without embedded credentials.`,
        400,
      );
    }
    const quote =
      typeof obj.quote === "string" && obj.quote.trim()
        ? obj.quote.trim().slice(0, 320)
        : undefined;
    const capturedAt =
      typeof obj.capturedAt === "string" && obj.capturedAt.trim()
        ? obj.capturedAt.trim().slice(0, 64)
        : undefined;
    const evidenceRef =
      typeof obj.evidenceRef === "string" && obj.evidenceRef.trim()
        ? obj.evidenceRef.trim().slice(0, 160)
        : undefined;

    out.push({
      label,
      url: safeUrl,
      ...(quote ? { quote } : {}),
      ...(capturedAt ? { capturedAt } : {}),
      ...(evidenceRef ? { evidenceRef } : {}),
    });

    if (out.length >= 20) break;
  }

  if (options.required && out.length === 0) {
    throw new LibraryValidationError(
      "MISSING_CITATION",
      "At least one valid source citation is required for agent-created or agent-updated drafts.",
      400,
    );
  }

  return out;
}

export function hydrateStoredCitations(rawJsonb: unknown): LibraryCitation[] {
  const parsed = readJsonb<unknown[]>(rawJsonb, []);
  const out: LibraryCitation[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const label = typeof obj.label === "string" ? obj.label.trim() : "";
    const url = sanitizeHttpUrl(typeof obj.url === "string" ? obj.url : "");
    if (!label || !url) continue;
    out.push({
      label: label.slice(0, 160),
      url,
      ...(typeof obj.quote === "string" && obj.quote.trim()
        ? { quote: obj.quote.trim().slice(0, 320) }
        : {}),
      ...(typeof obj.capturedAt === "string" && obj.capturedAt.trim()
        ? { capturedAt: obj.capturedAt.trim().slice(0, 64) }
        : {}),
      ...(typeof obj.evidenceRef === "string" && obj.evidenceRef.trim()
        ? { evidenceRef: obj.evidenceRef.trim().slice(0, 160) }
        : {}),
    });
  }
  return out;
}

function assertEnum<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  fallback: T,
  fieldName: string,
): T {
  if (raw === undefined) return fallback;
  if ((allowed as readonly string[]).includes(raw)) {
    return raw as T;
  }
  throw new LibraryValidationError(
    "INVALID_INPUT",
    `${fieldName} must be one of: ${allowed.join(", ")}.`,
    400,
  );
}

function normalizeOptionalDate(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim().slice(0, 64);
  return trimmed || null;
}

/* =========================================================================
 * External Comms Library Service
 * ========================================================================= */

function hydrateExternalCommsRow(
  row: typeof externalCommsItems.$inferSelect,
): ExternalCommsItemRecord {
  const category = (EXTERNAL_COMMS_CATEGORIES as readonly string[]).includes(
    row.category,
  )
    ? (row.category as ExternalCommsCategory)
    : "other";
  const sentiment = (EXTERNAL_COMMS_SENTIMENTS as readonly string[]).includes(
    row.sentiment,
  )
    ? (row.sentiment as ExternalCommsSentiment)
    : "neutral";
  const status = (LIBRARY_ITEM_STATUSES as readonly string[]).includes(
    row.status,
  )
    ? (row.status as LibraryItemStatus)
    : "draft";
  const createdBy: LibraryActor = row.createdBy === "agent" ? "agent" : "human";

  return {
    id: row.id,
    projectId: row.projectId,
    brandId: row.brandId,
    title: row.title,
    category,
    summary: row.summary,
    sourceUrl: sanitizeHttpUrl(row.sourceUrl),
    publishedAt: row.publishedAt ?? null,
    sentiment,
    status,
    humanLocked: Boolean(row.humanLocked),
    citations: hydrateStoredCitations(row.citationsJson),
    createdBy,
    revision: row.revision,
    createdAt: formatIso(row.createdAt),
    updatedAt: formatIso(row.updatedAt),
  };
}

export async function listExternalCommsItems(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  filters: ExternalCommsListFilters = {},
): Promise<ExternalCommsItemRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }

  const conditions = [
    eq(externalCommsItems.projectId, projectId),
    eq(externalCommsItems.brandId, brandId),
  ];

  if (filters.status) {
    const status = assertEnum(
      filters.status,
      LIBRARY_ITEM_STATUSES,
      "draft",
      "status",
    );
    conditions.push(eq(externalCommsItems.status, status));
  }
  if (filters.category) {
    const category = assertEnum(
      filters.category,
      EXTERNAL_COMMS_CATEGORIES,
      "other",
      "category",
    );
    conditions.push(eq(externalCommsItems.category, category));
  }
  if (filters.sentiment) {
    const sentiment = assertEnum(
      filters.sentiment,
      EXTERNAL_COMMS_SENTIMENTS,
      "neutral",
      "sentiment",
    );
    conditions.push(eq(externalCommsItems.sentiment, sentiment));
  }

  const rows = await db
    .select()
    .from(externalCommsItems)
    .where(and(...conditions))
    .orderBy(
      desc(externalCommsItems.updatedAt),
      desc(externalCommsItems.createdAt),
    );

  return rows.map(hydrateExternalCommsRow);
}

export async function getExternalCommsItem(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  itemId: string,
): Promise<ExternalCommsItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }
  const rows = await db
    .select()
    .from(externalCommsItems)
    .where(
      and(
        eq(externalCommsItems.id, itemId),
        eq(externalCommsItems.projectId, projectId),
        eq(externalCommsItems.brandId, brandId),
      ),
    )
    .limit(1);
  return rows[0] ? hydrateExternalCommsRow(rows[0]) : null;
}

export async function createExternalCommsItem(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  input: CreateExternalCommsInput,
  options: LibraryWriteOptions,
): Promise<ExternalCommsItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }

  const title = String(input.title || "")
    .trim()
    .slice(0, 200);
  if (!title) {
    throw new LibraryValidationError(
      "INVALID_INPUT",
      "Title is required.",
      400,
    );
  }

  const effectiveActor: LibraryActor = options.actor;
  const category = assertEnum(
    input.category,
    EXTERNAL_COMMS_CATEGORIES,
    "other",
    "category",
  );
  const sentiment = assertEnum(
    input.sentiment,
    EXTERNAL_COMMS_SENTIMENTS,
    "neutral",
    "sentiment",
  );
  const citations = validateLibraryCitations(input.citations, {
    required: effectiveActor === "agent",
  });

  let sourceUrl = normalizeOptionalHttpUrl(input.sourceUrl, "Source URL");
  if (!sourceUrl && effectiveActor === "agent" && citations[0]) {
    sourceUrl = citations[0].url;
  }

  const status: LibraryItemStatus =
    effectiveActor === "agent"
      ? "draft"
      : assertEnum(input.status, LIBRARY_ITEM_STATUSES, "draft", "status");
  const humanLocked =
    effectiveActor === "agent" ? false : Boolean(input.humanLocked);

  const summary = String(input.summary || "")
    .trim()
    .slice(0, 3000);
  const publishedAt = normalizeOptionalDate(input.publishedAt);
  const now = new Date();
  const id = crypto.randomUUID();

  await db.insert(externalCommsItems).values({
    id,
    projectId,
    brandId,
    title,
    category,
    summary,
    sourceUrl,
    publishedAt,
    sentiment,
    status,
    humanLocked,
    citationsJson: citations,
    createdBy: effectiveActor,
    revision: 0,
    createdAt: now,
    updatedAt: now,
  });

  return {
    id,
    projectId,
    brandId,
    title,
    category,
    summary,
    sourceUrl,
    publishedAt,
    sentiment,
    status,
    humanLocked,
    citations,
    createdBy: effectiveActor,
    revision: 0,
    createdAt: formatIso(now),
    updatedAt: formatIso(now),
  };
}

export async function updateExternalCommsItem(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  itemId: string,
  patch: UpdateExternalCommsInput,
  options: LibraryWriteOptions,
): Promise<ExternalCommsItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const actor = options.actor;

  return db.transaction(async (tx) => {
    if (!(await getScopedBrand(tx, wsId, projectId, brandId))) {
      return null;
    }

    const rows = await tx
      .select()
      .from(externalCommsItems)
      .where(
        and(
          eq(externalCommsItems.id, itemId),
          eq(externalCommsItems.projectId, projectId),
          eq(externalCommsItems.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const existing = rows[0];
    if (!existing) return null;

    if (
      patch.expectedRevision !== undefined &&
      existing.revision !== patch.expectedRevision
    ) {
      throw new RevisionConflictError(
        `External comms item revision conflict: expected ${patch.expectedRevision}, actual ${existing.revision}.`,
        {
          itemId,
          expectedRevision: patch.expectedRevision,
          actualRevision: existing.revision,
        },
      );
    }

    if (actor === "agent") {
      if (existing.humanLocked) {
        throw new LibraryValidationError(
          "HUMAN_LOCKED",
          "Update rejected: this external comms item is human-locked and cannot be overwritten by an agent.",
          409,
          { itemId, library: "external_comms" },
        );
      }
      if (existing.status !== "draft") {
        throw new LibraryValidationError(
          "IMMUTABLE_ITEM",
          `Update rejected: this external comms item is ${existing.status} and cannot be mutated by an agent. Submit a new draft instead.`,
          409,
          { itemId, library: "external_comms", status: existing.status },
        );
      }
      if (patch.humanLocked !== undefined) {
        throw new LibraryValidationError(
          "INVALID_INPUT",
          "Agent writes cannot modify the humanLocked flag.",
          400,
        );
      }
      if (patch.status !== undefined && patch.status !== "draft") {
        throw new LibraryValidationError(
          "INVALID_INPUT",
          "Agent writes can only keep library items in draft status.",
          400,
        );
      }
      const modifiesContent =
        patch.title !== undefined ||
        patch.category !== undefined ||
        patch.summary !== undefined ||
        patch.sourceUrl !== undefined ||
        patch.publishedAt !== undefined ||
        patch.sentiment !== undefined;
      if (modifiesContent && patch.citations === undefined) {
        throw new LibraryValidationError(
          "MISSING_CITATION",
          "Agent updates modifying external comms content must include fresh source citations.",
          400,
        );
      }
    }

    const nextTitle =
      patch.title !== undefined
        ? String(patch.title).trim().slice(0, 200)
        : existing.title;
    if (!nextTitle) {
      throw new LibraryValidationError(
        "INVALID_INPUT",
        "Title cannot be empty.",
        400,
      );
    }

    const existingCategory = (
      EXTERNAL_COMMS_CATEGORIES as readonly string[]
    ).includes(existing.category)
      ? (existing.category as ExternalCommsCategory)
      : "other";
    const nextCategory =
      patch.category !== undefined
        ? assertEnum(
            patch.category,
            EXTERNAL_COMMS_CATEGORIES,
            existingCategory,
            "category",
          )
        : existingCategory;

    const existingSentiment = (
      EXTERNAL_COMMS_SENTIMENTS as readonly string[]
    ).includes(existing.sentiment)
      ? (existing.sentiment as ExternalCommsSentiment)
      : "neutral";
    const nextSentiment =
      patch.sentiment !== undefined
        ? assertEnum(
            patch.sentiment,
            EXTERNAL_COMMS_SENTIMENTS,
            existingSentiment,
            "sentiment",
          )
        : existingSentiment;

    const existingStatus = (
      LIBRARY_ITEM_STATUSES as readonly string[]
    ).includes(existing.status)
      ? (existing.status as LibraryItemStatus)
      : "draft";
    const nextStatus: LibraryItemStatus =
      actor === "agent"
        ? "draft"
        : patch.status !== undefined
          ? assertEnum(
              patch.status,
              LIBRARY_ITEM_STATUSES,
              existingStatus,
              "status",
            )
          : existingStatus;

    const existingCitations = hydrateStoredCitations(existing.citationsJson);
    const nextCitations =
      patch.citations !== undefined
        ? validateLibraryCitations(patch.citations, {
            required: actor === "agent",
          })
        : existingCitations;

    if (actor === "agent" && nextCitations.length === 0) {
      throw new LibraryValidationError(
        "MISSING_CITATION",
        "Agent updates must include at least one valid source citation.",
        400,
      );
    }

    const nextSourceUrl =
      patch.sourceUrl !== undefined
        ? normalizeOptionalHttpUrl(patch.sourceUrl, "Source URL")
        : sanitizeHttpUrl(existing.sourceUrl);
    const nextSummary =
      patch.summary !== undefined
        ? String(patch.summary).trim().slice(0, 3000)
        : existing.summary;
    const nextPublishedAt =
      patch.publishedAt !== undefined
        ? normalizeOptionalDate(patch.publishedAt)
        : existing.publishedAt;
    const nextHumanLocked =
      actor === "agent"
        ? false
        : patch.humanLocked !== undefined
          ? Boolean(patch.humanLocked)
          : Boolean(existing.humanLocked);

    const now = new Date();
    const [updated] = await tx
      .update(externalCommsItems)
      .set({
        title: nextTitle,
        category: nextCategory,
        summary: nextSummary,
        sourceUrl: nextSourceUrl,
        publishedAt: nextPublishedAt,
        sentiment: nextSentiment,
        ...(actor === "human"
          ? { status: nextStatus, humanLocked: nextHumanLocked }
          : {}),
        citationsJson: nextCitations,
        revision: sql`${externalCommsItems.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(externalCommsItems.id, itemId),
          eq(externalCommsItems.projectId, projectId),
          eq(externalCommsItems.brandId, brandId),
          eq(externalCommsItems.revision, existing.revision),
          ...(actor === "agent"
            ? [
                eq(externalCommsItems.humanLocked, false),
                eq(externalCommsItems.status, "draft"),
              ]
            : []),
        ),
      )
      .returning();

    if (!updated) {
      throw new RevisionConflictError(
        "External comms item changed concurrently before update completed.",
        { itemId },
      );
    }

    return hydrateExternalCommsRow(updated);
  });
}

export async function deleteExternalCommsItem(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  itemId: string,
  options: LibraryWriteOptions,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  return db.transaction(async (tx) => {
    if (!(await getScopedBrand(tx, wsId, projectId, brandId))) {
      return false;
    }

    const rows = await tx
      .select()
      .from(externalCommsItems)
      .where(
        and(
          eq(externalCommsItems.id, itemId),
          eq(externalCommsItems.projectId, projectId),
          eq(externalCommsItems.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const existing = rows[0];
    if (!existing) return false;

    if (options.actor === "agent") {
      if (existing.humanLocked) {
        throw new LibraryValidationError(
          "HUMAN_LOCKED",
          "Delete rejected: this external comms item is human-locked and cannot be deleted by an agent.",
          409,
          { itemId, library: "external_comms" },
        );
      }
      if (existing.status !== "draft") {
        throw new LibraryValidationError(
          "IMMUTABLE_ITEM",
          `Delete rejected: this external comms item is ${existing.status} and cannot be deleted by an agent.`,
          409,
          { itemId, library: "external_comms", status: existing.status },
        );
      }
    }

    const deleted = await tx
      .delete(externalCommsItems)
      .where(
        and(
          eq(externalCommsItems.id, itemId),
          eq(externalCommsItems.projectId, projectId),
          eq(externalCommsItems.brandId, brandId),
          ...(options.actor === "agent"
            ? [
                eq(externalCommsItems.humanLocked, false),
                eq(externalCommsItems.status, "draft"),
              ]
            : []),
        ),
      )
      .returning({ id: externalCommsItems.id });
    return deleted.length > 0;
  });
}

/* =========================================================================
 * Security & Incidents Library Service
 * ========================================================================= */

function hydrateSecurityIncidentRow(
  row: typeof securityIncidentsItems.$inferSelect,
): SecurityIncidentItemRecord {
  const category = (SECURITY_INCIDENT_CATEGORIES as readonly string[]).includes(
    row.category,
  )
    ? (row.category as SecurityIncidentCategory)
    : "other";
  const severity = (SECURITY_INCIDENT_SEVERITIES as readonly string[]).includes(
    row.severity,
  )
    ? (row.severity as SecurityIncidentSeverity)
    : "medium";
  const status = (LIBRARY_ITEM_STATUSES as readonly string[]).includes(
    row.status,
  )
    ? (row.status as LibraryItemStatus)
    : "draft";
  const createdBy: LibraryActor = row.createdBy === "agent" ? "agent" : "human";

  return {
    id: row.id,
    projectId: row.projectId,
    brandId: row.brandId,
    title: row.title,
    category,
    severity,
    summary: row.summary,
    sourceUrl: sanitizeHttpUrl(row.sourceUrl),
    occurredAt: row.occurredAt ?? null,
    status,
    humanLocked: Boolean(row.humanLocked),
    citations: hydrateStoredCitations(row.citationsJson),
    createdBy,
    revision: row.revision,
    createdAt: formatIso(row.createdAt),
    updatedAt: formatIso(row.updatedAt),
  };
}

export async function listSecurityIncidentItems(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  filters: SecurityIncidentListFilters = {},
): Promise<SecurityIncidentItemRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }

  const conditions = [
    eq(securityIncidentsItems.projectId, projectId),
    eq(securityIncidentsItems.brandId, brandId),
  ];

  if (filters.status) {
    const status = assertEnum(
      filters.status,
      LIBRARY_ITEM_STATUSES,
      "draft",
      "status",
    );
    conditions.push(eq(securityIncidentsItems.status, status));
  }
  if (filters.category) {
    const category = assertEnum(
      filters.category,
      SECURITY_INCIDENT_CATEGORIES,
      "other",
      "category",
    );
    conditions.push(eq(securityIncidentsItems.category, category));
  }
  if (filters.severity) {
    const severity = assertEnum(
      filters.severity,
      SECURITY_INCIDENT_SEVERITIES,
      "medium",
      "severity",
    );
    conditions.push(eq(securityIncidentsItems.severity, severity));
  }

  const rows = await db
    .select()
    .from(securityIncidentsItems)
    .where(and(...conditions))
    .orderBy(
      desc(securityIncidentsItems.updatedAt),
      desc(securityIncidentsItems.createdAt),
    );

  return rows.map(hydrateSecurityIncidentRow);
}

export async function getSecurityIncidentItem(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  itemId: string,
): Promise<SecurityIncidentItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }
  const rows = await db
    .select()
    .from(securityIncidentsItems)
    .where(
      and(
        eq(securityIncidentsItems.id, itemId),
        eq(securityIncidentsItems.projectId, projectId),
        eq(securityIncidentsItems.brandId, brandId),
      ),
    )
    .limit(1);
  return rows[0] ? hydrateSecurityIncidentRow(rows[0]) : null;
}

export async function createSecurityIncidentItem(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  input: CreateSecurityIncidentInput,
  options: LibraryWriteOptions,
): Promise<SecurityIncidentItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }

  const title = String(input.title || "")
    .trim()
    .slice(0, 200);
  if (!title) {
    throw new LibraryValidationError(
      "INVALID_INPUT",
      "Title is required.",
      400,
    );
  }

  const effectiveActor: LibraryActor = options.actor;
  const category = assertEnum(
    input.category,
    SECURITY_INCIDENT_CATEGORIES,
    "other",
    "category",
  );
  const severity = assertEnum(
    input.severity,
    SECURITY_INCIDENT_SEVERITIES,
    "medium",
    "severity",
  );
  const citations = validateLibraryCitations(input.citations, {
    required: effectiveActor === "agent",
  });

  let sourceUrl = normalizeOptionalHttpUrl(input.sourceUrl, "Source URL");
  if (!sourceUrl && effectiveActor === "agent" && citations[0]) {
    sourceUrl = citations[0].url;
  }

  const status: LibraryItemStatus =
    effectiveActor === "agent"
      ? "draft"
      : assertEnum(input.status, LIBRARY_ITEM_STATUSES, "draft", "status");
  const humanLocked =
    effectiveActor === "agent" ? false : Boolean(input.humanLocked);

  const summary = String(input.summary || "")
    .trim()
    .slice(0, 3000);
  const occurredAt = normalizeOptionalDate(input.occurredAt);
  const now = new Date();
  const id = crypto.randomUUID();

  await db.insert(securityIncidentsItems).values({
    id,
    projectId,
    brandId,
    title,
    category,
    severity,
    summary,
    sourceUrl,
    occurredAt,
    status,
    humanLocked,
    citationsJson: citations,
    createdBy: effectiveActor,
    revision: 0,
    createdAt: now,
    updatedAt: now,
  });

  return {
    id,
    projectId,
    brandId,
    title,
    category,
    severity,
    summary,
    sourceUrl,
    occurredAt,
    status,
    humanLocked,
    citations,
    createdBy: effectiveActor,
    revision: 0,
    createdAt: formatIso(now),
    updatedAt: formatIso(now),
  };
}

export async function updateSecurityIncidentItem(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  itemId: string,
  patch: UpdateSecurityIncidentInput,
  options: LibraryWriteOptions,
): Promise<SecurityIncidentItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const actor = options.actor;

  return db.transaction(async (tx) => {
    if (!(await getScopedBrand(tx, wsId, projectId, brandId))) {
      return null;
    }

    const rows = await tx
      .select()
      .from(securityIncidentsItems)
      .where(
        and(
          eq(securityIncidentsItems.id, itemId),
          eq(securityIncidentsItems.projectId, projectId),
          eq(securityIncidentsItems.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const existing = rows[0];
    if (!existing) return null;

    if (
      patch.expectedRevision !== undefined &&
      existing.revision !== patch.expectedRevision
    ) {
      throw new RevisionConflictError(
        `Security incident revision conflict: expected ${patch.expectedRevision}, actual ${existing.revision}.`,
        {
          itemId,
          expectedRevision: patch.expectedRevision,
          actualRevision: existing.revision,
        },
      );
    }

    if (actor === "agent") {
      if (existing.humanLocked) {
        throw new LibraryValidationError(
          "HUMAN_LOCKED",
          "Update rejected: this security incident item is human-locked and cannot be overwritten by an agent.",
          409,
          { itemId, library: "security_incidents" },
        );
      }
      if (existing.status !== "draft") {
        throw new LibraryValidationError(
          "IMMUTABLE_ITEM",
          `Update rejected: this security incident item is ${existing.status} and cannot be mutated by an agent. Submit a new draft instead.`,
          409,
          { itemId, library: "security_incidents", status: existing.status },
        );
      }
      if (patch.humanLocked !== undefined) {
        throw new LibraryValidationError(
          "INVALID_INPUT",
          "Agent writes cannot modify the humanLocked flag.",
          400,
        );
      }
      if (patch.status !== undefined && patch.status !== "draft") {
        throw new LibraryValidationError(
          "INVALID_INPUT",
          "Agent writes can only keep library items in draft status.",
          400,
        );
      }
      const modifiesContent =
        patch.title !== undefined ||
        patch.category !== undefined ||
        patch.severity !== undefined ||
        patch.summary !== undefined ||
        patch.sourceUrl !== undefined ||
        patch.occurredAt !== undefined;
      if (modifiesContent && patch.citations === undefined) {
        throw new LibraryValidationError(
          "MISSING_CITATION",
          "Agent updates modifying security incident content must include fresh source citations.",
          400,
        );
      }
    }

    const nextTitle =
      patch.title !== undefined
        ? String(patch.title).trim().slice(0, 200)
        : existing.title;
    if (!nextTitle) {
      throw new LibraryValidationError(
        "INVALID_INPUT",
        "Title cannot be empty.",
        400,
      );
    }

    const existingCategory = (
      SECURITY_INCIDENT_CATEGORIES as readonly string[]
    ).includes(existing.category)
      ? (existing.category as SecurityIncidentCategory)
      : "other";
    const nextCategory =
      patch.category !== undefined
        ? assertEnum(
            patch.category,
            SECURITY_INCIDENT_CATEGORIES,
            existingCategory,
            "category",
          )
        : existingCategory;

    const existingSeverity = (
      SECURITY_INCIDENT_SEVERITIES as readonly string[]
    ).includes(existing.severity)
      ? (existing.severity as SecurityIncidentSeverity)
      : "medium";
    const nextSeverity =
      patch.severity !== undefined
        ? assertEnum(
            patch.severity,
            SECURITY_INCIDENT_SEVERITIES,
            existingSeverity,
            "severity",
          )
        : existingSeverity;

    const existingStatus = (
      LIBRARY_ITEM_STATUSES as readonly string[]
    ).includes(existing.status)
      ? (existing.status as LibraryItemStatus)
      : "draft";
    const nextStatus: LibraryItemStatus =
      actor === "agent"
        ? "draft"
        : patch.status !== undefined
          ? assertEnum(
              patch.status,
              LIBRARY_ITEM_STATUSES,
              existingStatus,
              "status",
            )
          : existingStatus;

    const existingCitations = hydrateStoredCitations(existing.citationsJson);
    const nextCitations =
      patch.citations !== undefined
        ? validateLibraryCitations(patch.citations, {
            required: actor === "agent",
          })
        : existingCitations;

    if (actor === "agent" && nextCitations.length === 0) {
      throw new LibraryValidationError(
        "MISSING_CITATION",
        "Agent updates must include at least one valid source citation.",
        400,
      );
    }

    const nextSourceUrl =
      patch.sourceUrl !== undefined
        ? normalizeOptionalHttpUrl(patch.sourceUrl, "Source URL")
        : sanitizeHttpUrl(existing.sourceUrl);
    const nextSummary =
      patch.summary !== undefined
        ? String(patch.summary).trim().slice(0, 3000)
        : existing.summary;
    const nextOccurredAt =
      patch.occurredAt !== undefined
        ? normalizeOptionalDate(patch.occurredAt)
        : existing.occurredAt;
    const nextHumanLocked =
      actor === "agent"
        ? false
        : patch.humanLocked !== undefined
          ? Boolean(patch.humanLocked)
          : Boolean(existing.humanLocked);

    const now = new Date();
    const [updated] = await tx
      .update(securityIncidentsItems)
      .set({
        title: nextTitle,
        category: nextCategory,
        severity: nextSeverity,
        summary: nextSummary,
        sourceUrl: nextSourceUrl,
        occurredAt: nextOccurredAt,
        ...(actor === "human"
          ? { status: nextStatus, humanLocked: nextHumanLocked }
          : {}),
        citationsJson: nextCitations,
        revision: sql`${securityIncidentsItems.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(securityIncidentsItems.id, itemId),
          eq(securityIncidentsItems.projectId, projectId),
          eq(securityIncidentsItems.brandId, brandId),
          eq(securityIncidentsItems.revision, existing.revision),
          ...(actor === "agent"
            ? [
                eq(securityIncidentsItems.humanLocked, false),
                eq(securityIncidentsItems.status, "draft"),
              ]
            : []),
        ),
      )
      .returning();

    if (!updated) {
      throw new RevisionConflictError(
        "Security incident item changed concurrently before update completed.",
        { itemId },
      );
    }

    return hydrateSecurityIncidentRow(updated);
  });
}

export async function deleteSecurityIncidentItem(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  itemId: string,
  options: LibraryWriteOptions,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  return db.transaction(async (tx) => {
    if (!(await getScopedBrand(tx, wsId, projectId, brandId))) {
      return false;
    }

    const rows = await tx
      .select()
      .from(securityIncidentsItems)
      .where(
        and(
          eq(securityIncidentsItems.id, itemId),
          eq(securityIncidentsItems.projectId, projectId),
          eq(securityIncidentsItems.brandId, brandId),
        ),
      )
      .for("update")
      .limit(1);
    const existing = rows[0];
    if (!existing) return false;

    if (options.actor === "agent") {
      if (existing.humanLocked) {
        throw new LibraryValidationError(
          "HUMAN_LOCKED",
          "Delete rejected: this security incident item is human-locked and cannot be deleted by an agent.",
          409,
          { itemId, library: "security_incidents" },
        );
      }
      if (existing.status !== "draft") {
        throw new LibraryValidationError(
          "IMMUTABLE_ITEM",
          `Delete rejected: this security incident item is ${existing.status} and cannot be deleted by an agent.`,
          409,
          { itemId, library: "security_incidents", status: existing.status },
        );
      }
    }

    const deleted = await tx
      .delete(securityIncidentsItems)
      .where(
        and(
          eq(securityIncidentsItems.id, itemId),
          eq(securityIncidentsItems.projectId, projectId),
          eq(securityIncidentsItems.brandId, brandId),
          ...(options.actor === "agent"
            ? [
                eq(securityIncidentsItems.humanLocked, false),
                eq(securityIncidentsItems.status, "draft"),
              ]
            : []),
        ),
      )
      .returning({ id: securityIncidentsItems.id });
    return deleted.length > 0;
  });
}
