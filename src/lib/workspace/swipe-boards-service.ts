import crypto from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import {
  campaigns,
  manualCaptures,
  observations,
  projectBrands,
  projects,
  runs,
  swipeBoardItems,
  swipeBoards,
} from "@/db/schema";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import { safeJsonParse } from "../utils";
import {
  SWIPE_BOARD_ITEM_TYPES,
  type AddSwipeBoardItemInput,
  type AddSwipeBoardItemResult,
  type CreateSwipeBoardInput,
  type SwipeBoardDetailRecord,
  type SwipeBoardItemRecord,
  type SwipeBoardItemType,
  type SwipeBoardRecord,
  type UpdateSwipeBoardInput,
  type UpdateSwipeBoardItemInput,
} from "./swipe-boards-types";

export class SwipeBoardValidationError extends Error {
  public readonly code:
    | "INVALID_INPUT"
    | "INVALID_URL"
    | "BRAND_PROJECT_MISMATCH"
    | "NOT_FOUND";
  public readonly httpStatus: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: SwipeBoardValidationError["code"],
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "SwipeBoardValidationError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export function normalizeSwipeOptionalHttpUrl(
  raw: string | null | undefined,
  fieldLabel: string
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new SwipeBoardValidationError(
      "INVALID_URL",
      `${fieldLabel} must be a valid http:// or https:// URL without embedded credentials.`,
      400
    );
  }
  return safe;
}

export function normalizeSwipeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "tags must be an array of strings.",
      400
    );
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new SwipeBoardValidationError(
        "INVALID_INPUT",
        "Each tag must be a string.",
        400
      );
    }
    const cleaned = entry.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 20) break;
  }
  return out;
}

function hydrateStoredTags(rawJson: string): string[] {
  const parsed = safeJsonParse<unknown>(rawJson, []);
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry !== "string") continue;
    const cleaned = entry.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 20) break;
  }
  return out;
}

function assertSwipeItemType(raw: unknown): SwipeBoardItemType {
  if (
    typeof raw === "string" &&
    (SWIPE_BOARD_ITEM_TYPES as readonly string[]).includes(raw)
  ) {
    return raw as SwipeBoardItemType;
  }
  throw new SwipeBoardValidationError(
    "INVALID_INPUT",
    `itemType must be one of: ${SWIPE_BOARD_ITEM_TYPES.join(", ")}.`,
    400
  );
}

function assertNonNegativePosition(raw: unknown): number {
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > 10_000
  ) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "position must be a non-negative integer between 0 and 10000.",
      400
    );
  }
  return raw;
}

function hydrateSwipeBoardItem(
  row: typeof swipeBoardItems.$inferSelect,
  brand: { name: string; domain: string }
): SwipeBoardItemRecord {
  const itemType: SwipeBoardItemType = (
    SWIPE_BOARD_ITEM_TYPES as readonly string[]
  ).includes(row.itemType)
    ? (row.itemType as SwipeBoardItemType)
    : "ad";

  return {
    id: row.id,
    boardId: row.boardId,
    projectId: row.projectId,
    brandId: row.brandId,
    brandName: brand.name,
    brandDomain: brand.domain,
    itemType,
    refId: row.refId,
    title: row.title,
    notes: row.notes,
    thumbnailUrl: sanitizeHttpUrl(row.thumbnailUrl),
    sourceUrl: sanitizeHttpUrl(row.sourceUrl),
    tags: hydrateStoredTags(row.tagsJson),
    position: row.position,
    createdAt: row.createdAt,
  };
}

async function assertProjectExists(projectId: string, db: AppDb): Promise<boolean> {
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return rows.length > 0;
}

export async function listProjectSwipeBoards(
  projectId: string,
  db: AppDb = getDb()
): Promise<SwipeBoardRecord[] | null> {
  if (!(await assertProjectExists(projectId, db))) return null;

  const boards = await db
    .select()
    .from(swipeBoards)
    .where(eq(swipeBoards.projectId, projectId))
    .orderBy(desc(swipeBoards.updatedAt), desc(swipeBoards.createdAt));

  const itemRows = await db
    .select({ boardId: swipeBoardItems.boardId })
    .from(swipeBoardItems)
    .where(eq(swipeBoardItems.projectId, projectId));

  const countByBoard = new Map<string, number>();
  for (const row of itemRows) {
    countByBoard.set(row.boardId, (countByBoard.get(row.boardId) ?? 0) + 1);
  }

  return boards.map((board) => ({
    id: board.id,
    projectId: board.projectId,
    name: board.name,
    description: board.description,
    itemCount: countByBoard.get(board.id) ?? 0,
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
  }));
}

export async function createSwipeBoard(
  projectId: string,
  input: CreateSwipeBoardInput,
  db: AppDb = getDb()
): Promise<SwipeBoardRecord | null> {
  if (!(await assertProjectExists(projectId, db))) return null;

  const name = String(input.name || "").trim().slice(0, 160);
  if (!name) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "Swipe board name is required.",
      400
    );
  }
  const description = String(input.description || "").trim().slice(0, 2000);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  await db.insert(swipeBoards).values({
    id,
    projectId,
    name,
    description,
    createdAt: now,
    updatedAt: now,
  });

  return {
    id,
    projectId,
    name,
    description,
    itemCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export async function getSwipeBoard(
  projectId: string,
  boardId: string,
  db: AppDb = getDb()
): Promise<SwipeBoardDetailRecord | null> {
  const boardRows = await db
    .select()
    .from(swipeBoards)
    .where(and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)))
    .limit(1);
  const board = boardRows[0];
  if (!board) return null;

  const itemRows = await db
    .select({
      item: swipeBoardItems,
      brandName: projectBrands.name,
      brandDomain: projectBrands.domain,
    })
    .from(swipeBoardItems)
    .innerJoin(projectBrands, eq(swipeBoardItems.brandId, projectBrands.id))
    .where(
      and(
        eq(swipeBoardItems.boardId, boardId),
        eq(swipeBoardItems.projectId, projectId)
      )
    )
    .orderBy(
      asc(swipeBoardItems.position),
      asc(swipeBoardItems.createdAt),
      asc(swipeBoardItems.id)
    );

  const items = itemRows.map((row) =>
    hydrateSwipeBoardItem(row.item, {
      name: row.brandName,
      domain: row.brandDomain,
    })
  );

  return {
    id: board.id,
    projectId: board.projectId,
    name: board.name,
    description: board.description,
    itemCount: items.length,
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
    items,
  };
}

export async function updateSwipeBoard(
  projectId: string,
  boardId: string,
  patch: UpdateSwipeBoardInput,
  db: AppDb = getDb()
): Promise<SwipeBoardRecord | null> {
  const existingRows = await db
    .select()
    .from(swipeBoards)
    .where(and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)))
    .limit(1);
  const existing = existingRows[0];
  if (!existing) return null;

  const nextName =
    patch.name !== undefined
      ? String(patch.name).trim().slice(0, 160)
      : existing.name;
  if (!nextName) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "Swipe board name cannot be empty.",
      400
    );
  }

  const nextDescription =
    patch.description !== undefined
      ? String(patch.description).trim().slice(0, 2000)
      : existing.description;
  const now = new Date().toISOString();

  await db
    .update(swipeBoards)
    .set({
      name: nextName,
      description: nextDescription,
      updatedAt: now,
    })
    .where(and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)));

  const itemRows = await db
    .select({ id: swipeBoardItems.id })
    .from(swipeBoardItems)
    .where(eq(swipeBoardItems.boardId, boardId));

  return {
    id: existing.id,
    projectId: existing.projectId,
    name: nextName,
    description: nextDescription,
    itemCount: itemRows.length,
    createdAt: existing.createdAt,
    updatedAt: now,
  };
}

export async function deleteSwipeBoard(
  projectId: string,
  boardId: string,
  db: AppDb = getDb()
): Promise<boolean> {
  const deleted = await db
    .delete(swipeBoards)
    .where(and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)))
    .returning({ id: swipeBoards.id });
  return deleted.length > 0;
}

export async function listSwipeBoardItems(
  projectId: string,
  boardId: string,
  db: AppDb = getDb()
): Promise<SwipeBoardItemRecord[] | null> {
  const board = await getSwipeBoard(projectId, boardId, db);
  if (!board) return null;
  return board.items;
}

export async function getSwipeBoardItem(
  projectId: string,
  boardId: string,
  itemId: string,
  db: AppDb = getDb()
): Promise<SwipeBoardItemRecord | null> {
  const rows = await db
    .select({
      item: swipeBoardItems,
      brandName: projectBrands.name,
      brandDomain: projectBrands.domain,
    })
    .from(swipeBoardItems)
    .innerJoin(projectBrands, eq(swipeBoardItems.brandId, projectBrands.id))
    .where(
      and(
        eq(swipeBoardItems.id, itemId),
        eq(swipeBoardItems.boardId, boardId),
        eq(swipeBoardItems.projectId, projectId)
      )
    )
    .limit(1);

  if (!rows[0]) return null;
  return hydrateSwipeBoardItem(rows[0].item, {
    name: rows[0].brandName,
    domain: rows[0].brandDomain,
  });
}

function extractAdArchiveIdsFromArray(raw: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(raw)) return ids;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const candidate = (entry as Record<string, unknown>).adArchiveId;
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (trimmed) ids.add(trimmed);
    }
  }
  return ids;
}

async function assertScopedSwipeItemReference(
  projectId: string,
  brandId: string,
  itemType: SwipeBoardItemType,
  refId: string,
  db: AppDb
): Promise<void> {
  if (itemType === "capture") {
    const capRows = await db
      .select({ id: manualCaptures.id })
      .from(manualCaptures)
      .where(
        and(
          eq(manualCaptures.id, refId),
          eq(manualCaptures.projectId, projectId),
          eq(manualCaptures.brandId, brandId)
        )
      )
      .limit(1);
    if (capRows.length === 0) {
      throw new SwipeBoardValidationError(
        "BRAND_PROJECT_MISMATCH",
        "Referenced capture does not exist for the specified project and brand.",
        400,
        { projectId, brandId, itemType, refId }
      );
    }
    return;
  }

  if (itemType === "campaign") {
    const campRows = await db
      .select({ id: campaigns.id })
      .from(campaigns)
      .innerJoin(projectBrands, eq(campaigns.brandId, projectBrands.id))
      .where(
        and(
          eq(campaigns.id, refId),
          eq(campaigns.brandId, brandId),
          eq(projectBrands.projectId, projectId)
        )
      )
      .limit(1);
    if (campRows.length === 0) {
      throw new SwipeBoardValidationError(
        "BRAND_PROJECT_MISMATCH",
        "Referenced campaign does not exist for the specified project and brand.",
        400,
        { projectId, brandId, itemType, refId }
      );
    }
    return;
  }

  // itemType === "ad": verify refId exists in this brand's campaign ads or imported paid_ads snapshots
  const brandCampaigns = await db
    .select({ adsJson: campaigns.adsJson })
    .from(campaigns)
    .innerJoin(projectBrands, eq(campaigns.brandId, projectBrands.id))
    .where(
      and(
        eq(campaigns.brandId, brandId),
        eq(projectBrands.projectId, projectId)
      )
    );

  for (const camp of brandCampaigns) {
    const parsedAds = safeJsonParse<unknown>(camp.adsJson, []);
    if (extractAdArchiveIdsFromArray(parsedAds).has(refId)) {
      return;
    }
  }

  const paidAdsObservations = await db
    .select({ typedValueJson: observations.typedValueJson })
    .from(observations)
    .innerJoin(runs, eq(observations.runId, runs.id))
    .where(
      and(
        eq(runs.projectId, projectId),
        eq(observations.brandId, brandId),
        eq(observations.capability, "paid_ads")
      )
    );

  for (const obs of paidAdsObservations) {
    const parsedVal = safeJsonParse<Record<string, unknown>>(
      obs.typedValueJson,
      {}
    );
    if (extractAdArchiveIdsFromArray(parsedVal?.sampleAds).has(refId)) {
      return;
    }
  }

  throw new SwipeBoardValidationError(
    "BRAND_PROJECT_MISMATCH",
    "Referenced ad does not exist in this brand's imported ad snapshots or campaigns.",
    400,
    { projectId, brandId, itemType, refId }
  );
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  if (
    typeof code === "string" &&
    (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT")
  ) {
    return true;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(message);
}

export async function addSwipeBoardItem(
  projectId: string,
  boardId: string,
  input: AddSwipeBoardItemInput,
  db: AppDb = getDb()
): Promise<AddSwipeBoardItemResult | null> {
  const boardRows = await db
    .select({ id: swipeBoards.id })
    .from(swipeBoards)
    .where(and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)))
    .limit(1);
  if (boardRows.length === 0) return null;

  const brandId = String(input.brandId || "").trim();
  if (!brandId) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "brandId is required.",
      400
    );
  }

  const brandRows = await db
    .select({
      id: projectBrands.id,
      name: projectBrands.name,
      domain: projectBrands.domain,
    })
    .from(projectBrands)
    .where(
      and(
        eq(projectBrands.id, brandId),
        eq(projectBrands.projectId, projectId)
      )
    )
    .limit(1);
  const brand = brandRows[0];
  if (!brand) {
    throw new SwipeBoardValidationError(
      "BRAND_PROJECT_MISMATCH",
      "Brand does not belong to this project.",
      400,
      { projectId, brandId }
    );
  }

  const itemType = assertSwipeItemType(input.itemType);
  const refId = String(input.refId || "").trim().slice(0, 200);
  if (!refId) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "refId is required.",
      400
    );
  }

  const title = String(input.title || "").trim().slice(0, 200);
  if (!title) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "Item title is required.",
      400
    );
  }

  const notes = String(input.notes || "").trim().slice(0, 2000);
  const thumbnailUrl = normalizeSwipeOptionalHttpUrl(
    input.thumbnailUrl,
    "Thumbnail URL"
  );
  const sourceUrl = normalizeSwipeOptionalHttpUrl(
    input.sourceUrl,
    "Source URL"
  );
  const tags = normalizeSwipeTags(input.tags);
  const requestedPosition =
    input.position !== undefined ? assertNonNegativePosition(input.position) : undefined;

  // Positive scoped ownership verification for capture, campaign, and ad references
  await assertScopedSwipeItemReference(projectId, brandId, itemType, refId, db);

  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  try {
    const txResult = db.transaction((tx): AddSwipeBoardItemResult => {
      // Atomic duplicate-pin check inside the transaction
      const dupRows = tx
        .select()
        .from(swipeBoardItems)
        .where(
          and(
            eq(swipeBoardItems.boardId, boardId),
            eq(swipeBoardItems.projectId, projectId),
            eq(swipeBoardItems.brandId, brandId),
            eq(swipeBoardItems.itemType, itemType),
            eq(swipeBoardItems.refId, refId)
          )
        )
        .limit(1)
        .all();

      if (dupRows[0]) {
        return {
          item: hydrateSwipeBoardItem(dupRows[0], brand),
          deduplicated: true,
        };
      }

      const existingOrdered = tx
        .select({
          id: swipeBoardItems.id,
          position: swipeBoardItems.position,
        })
        .from(swipeBoardItems)
        .where(eq(swipeBoardItems.boardId, boardId))
        .orderBy(
          asc(swipeBoardItems.position),
          asc(swipeBoardItems.createdAt),
          asc(swipeBoardItems.id)
        )
        .all();

      const insertIdx =
        requestedPosition === undefined
          ? existingOrdered.length
          : Math.max(0, Math.min(requestedPosition, existingOrdered.length));
      const hasExistingGaps = existingOrdered.some(
        (row, idx) => row.position !== idx
      );

      tx.insert(swipeBoardItems)
        .values({
          id,
          boardId,
          projectId,
          brandId,
          itemType,
          refId,
          title,
          notes,
          thumbnailUrl,
          sourceUrl,
          tagsJson: JSON.stringify(tags),
          position: insertIdx,
          createdAt: now,
        })
        .run();

      if (insertIdx < existingOrdered.length || hasExistingGaps) {
        const nextOrder = [
          ...existingOrdered.slice(0, insertIdx).map((r) => r.id),
          id,
          ...existingOrdered.slice(insertIdx).map((r) => r.id),
        ];
        for (let i = 0; i < nextOrder.length; i++) {
          tx.update(swipeBoardItems)
            .set({ position: i })
            .where(eq(swipeBoardItems.id, nextOrder[i]))
            .run();
        }
      }

      tx.update(swipeBoards)
        .set({ updatedAt: now })
        .where(eq(swipeBoards.id, boardId))
        .run();

      return {
        item: {
          id,
          boardId,
          projectId,
          brandId,
          brandName: brand.name,
          brandDomain: brand.domain,
          itemType,
          refId,
          title,
          notes,
          thumbnailUrl,
          sourceUrl,
          tags,
          position: insertIdx,
          createdAt: now,
        },
        deduplicated: false,
      };
    });

    return txResult;
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const existing = await db
        .select()
        .from(swipeBoardItems)
        .where(
          and(
            eq(swipeBoardItems.boardId, boardId),
            eq(swipeBoardItems.projectId, projectId),
            eq(swipeBoardItems.brandId, brandId),
            eq(swipeBoardItems.itemType, itemType),
            eq(swipeBoardItems.refId, refId)
          )
        )
        .limit(1);
      if (existing[0]) {
        return {
          item: hydrateSwipeBoardItem(existing[0], brand),
          deduplicated: true,
        };
      }
    }
    throw err;
  }
}

export async function updateSwipeBoardItem(
  projectId: string,
  boardId: string,
  itemId: string,
  patch: UpdateSwipeBoardItemInput,
  db: AppDb = getDb()
): Promise<SwipeBoardItemRecord | null> {
  const existingRows = await db
    .select({
      item: swipeBoardItems,
      brandName: projectBrands.name,
      brandDomain: projectBrands.domain,
    })
    .from(swipeBoardItems)
    .innerJoin(projectBrands, eq(swipeBoardItems.brandId, projectBrands.id))
    .where(
      and(
        eq(swipeBoardItems.id, itemId),
        eq(swipeBoardItems.boardId, boardId),
        eq(swipeBoardItems.projectId, projectId)
      )
    )
    .limit(1);

  const row = existingRows[0];
  if (!row) return null;
  const existing = row.item;

  const nextTitle =
    patch.title !== undefined
      ? String(patch.title).trim().slice(0, 200)
      : existing.title;
  if (!nextTitle) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "Item title cannot be empty.",
      400
    );
  }

  const nextNotes =
    patch.notes !== undefined
      ? String(patch.notes).trim().slice(0, 2000)
      : existing.notes;
  const nextThumbnailUrl =
    patch.thumbnailUrl !== undefined
      ? normalizeSwipeOptionalHttpUrl(patch.thumbnailUrl, "Thumbnail URL")
      : sanitizeHttpUrl(existing.thumbnailUrl);
  const nextSourceUrl =
    patch.sourceUrl !== undefined
      ? normalizeSwipeOptionalHttpUrl(patch.sourceUrl, "Source URL")
      : sanitizeHttpUrl(existing.sourceUrl);
  const nextTags =
    patch.tags !== undefined
      ? normalizeSwipeTags(patch.tags)
      : hydrateStoredTags(existing.tagsJson);
  const requestedPosition =
    patch.position !== undefined ? assertNonNegativePosition(patch.position) : undefined;

  const now = new Date().toISOString();

  const finalPosition = db.transaction((tx) => {
    tx.update(swipeBoardItems)
      .set({
        title: nextTitle,
        notes: nextNotes,
        thumbnailUrl: nextThumbnailUrl,
        sourceUrl: nextSourceUrl,
        tagsJson: JSON.stringify(nextTags),
      })
      .where(
        and(
          eq(swipeBoardItems.id, itemId),
          eq(swipeBoardItems.boardId, boardId),
          eq(swipeBoardItems.projectId, projectId)
        )
      )
      .run();

    let resolvedPosition = existing.position;

    if (requestedPosition !== undefined) {
      const ordered = tx
        .select({ id: swipeBoardItems.id })
        .from(swipeBoardItems)
        .where(eq(swipeBoardItems.boardId, boardId))
        .orderBy(
          asc(swipeBoardItems.position),
          asc(swipeBoardItems.createdAt),
          asc(swipeBoardItems.id)
        )
        .all()
        .map((r) => r.id);

      const withoutTarget = ordered.filter((id) => id !== itemId);
      const clampedIdx = Math.max(
        0,
        Math.min(requestedPosition, withoutTarget.length)
      );
      withoutTarget.splice(clampedIdx, 0, itemId);

      for (let i = 0; i < withoutTarget.length; i++) {
        tx.update(swipeBoardItems)
          .set({ position: i })
          .where(eq(swipeBoardItems.id, withoutTarget[i]))
          .run();
      }
      resolvedPosition = clampedIdx;
    }

    tx.update(swipeBoards)
      .set({ updatedAt: now })
      .where(eq(swipeBoards.id, boardId))
      .run();

    return resolvedPosition;
  });

  return hydrateSwipeBoardItem(
    {
      ...existing,
      title: nextTitle,
      notes: nextNotes,
      thumbnailUrl: nextThumbnailUrl,
      sourceUrl: nextSourceUrl,
      tagsJson: JSON.stringify(nextTags),
      position: finalPosition,
    },
    { name: row.brandName, domain: row.brandDomain }
  );
}

export async function deleteSwipeBoardItem(
  projectId: string,
  boardId: string,
  itemId: string,
  db: AppDb = getDb()
): Promise<boolean> {
  const now = new Date().toISOString();

  return db.transaction((tx) => {
    const deleted = tx
      .delete(swipeBoardItems)
      .where(
        and(
          eq(swipeBoardItems.id, itemId),
          eq(swipeBoardItems.boardId, boardId),
          eq(swipeBoardItems.projectId, projectId)
        )
      )
      .returning({ id: swipeBoardItems.id })
      .all();

    if (deleted.length === 0) return false;

    // Compact remaining positions cleanly to 0..N-1
    const remaining = tx
      .select({ id: swipeBoardItems.id })
      .from(swipeBoardItems)
      .where(eq(swipeBoardItems.boardId, boardId))
      .orderBy(
        asc(swipeBoardItems.position),
        asc(swipeBoardItems.createdAt),
        asc(swipeBoardItems.id)
      )
      .all();

    for (let i = 0; i < remaining.length; i++) {
      tx.update(swipeBoardItems)
        .set({ position: i })
        .where(eq(swipeBoardItems.id, remaining[i].id))
        .run();
    }

    tx.update(swipeBoards)
      .set({ updatedAt: now })
      .where(eq(swipeBoards.id, boardId))
      .run();

    return true;
  });
}
