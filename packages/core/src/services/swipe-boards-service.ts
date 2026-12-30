import crypto from "node:crypto";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { isPgUniqueViolation } from "../db/errors.js";
import { readJsonb } from "../db/jsonb.js";
import {
  campaigns,
  manualCaptures,
  observations,
  projectBrands,
  runs,
  swipeBoardItems,
  swipeBoards,
} from "../db/schema/index.js";
import { RevisionConflictError } from "../ports/index.js";
import {
  type AddSwipeBoardItemInput,
  type AddSwipeBoardItemResult,
  type CreateSwipeBoardInput,
  SWIPE_BOARD_ITEM_TYPES,
  type SwipeBoardDetailRecord,
  type SwipeBoardItemRecord,
  type SwipeBoardItemType,
  type SwipeBoardRecord,
  type UpdateSwipeBoardInput,
  type UpdateSwipeBoardItemInput,
} from "../shared/swipe-boards-types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedProject,
} from "./workspace-scope.js";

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
    details?: Record<string, unknown>,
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
  fieldLabel: string,
): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const safe = sanitizeHttpUrl(trimmed);
  if (!safe) {
    throw new SwipeBoardValidationError(
      "INVALID_URL",
      `${fieldLabel} must be a valid http:// or https:// URL without embedded credentials.`,
      400,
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
      400,
    );
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") {
      throw new SwipeBoardValidationError(
        "INVALID_INPUT",
        "Each tag must be a string.",
        400,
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

function hydrateStoredTags(rawJsonb: unknown): string[] {
  const parsed = readJsonb<unknown[]>(rawJsonb, []);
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
    400,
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
      400,
    );
  }
  return raw;
}

function hydrateSwipeBoardItem(
  row: typeof swipeBoardItems.$inferSelect,
  brand: { name: string; domain: string },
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
    createdAt: formatIso(row.createdAt),
  };
}

export async function listProjectSwipeBoards(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
): Promise<SwipeBoardRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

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
    revision: board.revision,
    createdAt: formatIso(board.createdAt),
    updatedAt: formatIso(board.updatedAt),
  }));
}

export async function createSwipeBoard(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  input: CreateSwipeBoardInput,
): Promise<SwipeBoardRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

  const name = String(input.name || "")
    .trim()
    .slice(0, 160);
  if (!name) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "Swipe board name is required.",
      400,
    );
  }
  const description = String(input.description || "")
    .trim()
    .slice(0, 2000);
  const now = new Date();
  const id = crypto.randomUUID();

  await db.insert(swipeBoards).values({
    id,
    projectId,
    name,
    description,
    revision: 0,
    createdAt: now,
    updatedAt: now,
  });

  return {
    id,
    projectId,
    name,
    description,
    itemCount: 0,
    revision: 0,
    createdAt: formatIso(now),
    updatedAt: formatIso(now),
  };
}

export async function getSwipeBoard(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  boardId: string,
): Promise<SwipeBoardDetailRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

  const boardRows = await db
    .select()
    .from(swipeBoards)
    .where(
      and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)),
    )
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
        eq(swipeBoardItems.projectId, projectId),
      ),
    )
    .orderBy(
      asc(swipeBoardItems.position),
      asc(swipeBoardItems.createdAt),
      asc(swipeBoardItems.id),
    );

  const items = itemRows.map((row) =>
    hydrateSwipeBoardItem(row.item, {
      name: row.brandName,
      domain: row.brandDomain,
    }),
  );

  return {
    id: board.id,
    projectId: board.projectId,
    name: board.name,
    description: board.description,
    itemCount: items.length,
    revision: board.revision,
    createdAt: formatIso(board.createdAt),
    updatedAt: formatIso(board.updatedAt),
    items,
  };
}

export async function updateSwipeBoard(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  boardId: string,
  patch: UpdateSwipeBoardInput,
): Promise<SwipeBoardRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    if (!(await getScopedProject(tx, wsId, projectId))) return null;

    const existingRows = await tx
      .select()
      .from(swipeBoards)
      .where(
        and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)),
      )
      .for("update")
      .limit(1);
    const existing = existingRows[0];
    if (!existing) return null;

    if (
      patch.expectedRevision !== undefined &&
      existing.revision !== patch.expectedRevision
    ) {
      throw new RevisionConflictError(
        `Swipe board revision conflict: expected ${patch.expectedRevision}, actual ${existing.revision}.`,
        {
          boardId,
          expectedRevision: patch.expectedRevision,
          actualRevision: existing.revision,
        },
      );
    }

    const nextName =
      patch.name !== undefined
        ? String(patch.name).trim().slice(0, 160)
        : existing.name;
    if (!nextName) {
      throw new SwipeBoardValidationError(
        "INVALID_INPUT",
        "Swipe board name cannot be empty.",
        400,
      );
    }

    const nextDescription =
      patch.description !== undefined
        ? String(patch.description).trim().slice(0, 2000)
        : existing.description;
    const now = new Date();

    const [updated] = await tx
      .update(swipeBoards)
      .set({
        name: nextName,
        description: nextDescription,
        revision: sql`${swipeBoards.revision} + 1`,
        updatedAt: now,
      })
      .where(
        and(
          eq(swipeBoards.id, boardId),
          eq(swipeBoards.projectId, projectId),
          eq(swipeBoards.revision, existing.revision),
        ),
      )
      .returning();

    if (!updated) {
      throw new RevisionConflictError(
        "Swipe board changed concurrently before update completed.",
        { boardId },
      );
    }

    const itemRows = await tx
      .select({ id: swipeBoardItems.id })
      .from(swipeBoardItems)
      .where(eq(swipeBoardItems.boardId, boardId));

    return {
      id: updated.id,
      projectId: updated.projectId,
      name: updated.name,
      description: updated.description,
      itemCount: itemRows.length,
      revision: updated.revision,
      createdAt: formatIso(updated.createdAt),
      updatedAt: formatIso(updated.updatedAt),
    };
  });
}

export async function deleteSwipeBoard(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  boardId: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return false;

  const deleted = await db
    .delete(swipeBoards)
    .where(
      and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)),
    )
    .returning({ id: swipeBoards.id });
  return deleted.length > 0;
}

export async function listSwipeBoardItems(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  boardId: string,
): Promise<SwipeBoardItemRecord[] | null> {
  const board = await getSwipeBoard(db, workspaceId, projectId, boardId);
  if (!board) return null;
  return board.items;
}

export async function getSwipeBoardItem(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  boardId: string,
  itemId: string,
): Promise<SwipeBoardItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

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
        eq(swipeBoardItems.projectId, projectId),
      ),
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
  db: AppDbOrTx,
  projectId: string,
  brandId: string,
  itemType: SwipeBoardItemType,
  refId: string,
): Promise<void> {
  if (itemType === "capture") {
    const capRows = await db
      .select({ id: manualCaptures.id })
      .from(manualCaptures)
      .where(
        and(
          eq(manualCaptures.id, refId),
          eq(manualCaptures.projectId, projectId),
          eq(manualCaptures.brandId, brandId),
        ),
      )
      .limit(1);
    if (capRows.length === 0) {
      throw new SwipeBoardValidationError(
        "BRAND_PROJECT_MISMATCH",
        "Referenced capture does not exist for the specified project and brand.",
        400,
        { projectId, brandId, itemType, refId },
      );
    }
    return;
  }

  if (itemType === "campaign") {
    const campRows = await db
      .select({ id: campaigns.id })
      .from(campaigns)
      .where(
        and(
          eq(campaigns.id, refId),
          eq(campaigns.projectId, projectId),
          eq(campaigns.brandId, brandId),
        ),
      )
      .limit(1);
    if (campRows.length === 0) {
      throw new SwipeBoardValidationError(
        "BRAND_PROJECT_MISMATCH",
        "Referenced campaign does not exist for the specified project and brand.",
        400,
        { projectId, brandId, itemType, refId },
      );
    }
    return;
  }

  const brandCampaigns = await db
    .select({ adsJson: campaigns.adsJson })
    .from(campaigns)
    .where(
      and(eq(campaigns.projectId, projectId), eq(campaigns.brandId, brandId)),
    );

  for (const camp of brandCampaigns) {
    const parsedAds = readJsonb<unknown[]>(camp.adsJson, []);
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
        eq(observations.projectId, projectId),
        eq(observations.brandId, brandId),
        eq(observations.capability, "paid_ads"),
      ),
    );

  for (const obs of paidAdsObservations) {
    const parsedVal = readJsonb<Record<string, unknown>>(
      obs.typedValueJson,
      {},
    );
    if (extractAdArchiveIdsFromArray(parsedVal.sampleAds).has(refId)) {
      return;
    }
  }

  throw new SwipeBoardValidationError(
    "BRAND_PROJECT_MISMATCH",
    "Referenced ad does not exist in this brand's imported ad snapshots or campaigns.",
    400,
    { projectId, brandId, itemType, refId },
  );
}

/**
 * Adds a pin to a swipe board serialized via parent `swipe_boards` `FOR UPDATE`.
 * Returns `{ item, deduplicated: true }` idempotently on duplicate pins.
 */
export async function addSwipeBoardItem(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  boardId: string,
  input: AddSwipeBoardItemInput,
): Promise<AddSwipeBoardItemResult | null> {
  const wsId = assertWorkspaceId(workspaceId);
  if (!(await getScopedProject(db, wsId, projectId))) return null;

  const brandId = String(input.brandId || "").trim();
  if (!brandId) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "brandId is required.",
      400,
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
        eq(projectBrands.projectId, projectId),
      ),
    )
    .limit(1);
  const brand = brandRows[0];
  if (!brand) {
    throw new SwipeBoardValidationError(
      "BRAND_PROJECT_MISMATCH",
      "Brand does not belong to this project.",
      400,
      { projectId, brandId },
    );
  }

  const itemType = assertSwipeItemType(input.itemType);
  const refId = String(input.refId || "")
    .trim()
    .slice(0, 200);
  if (!refId) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "refId is required.",
      400,
    );
  }

  const title = String(input.title || "")
    .trim()
    .slice(0, 200);
  if (!title) {
    throw new SwipeBoardValidationError(
      "INVALID_INPUT",
      "Item title is required.",
      400,
    );
  }

  const notes = String(input.notes || "")
    .trim()
    .slice(0, 2000);
  const thumbnailUrl = normalizeSwipeOptionalHttpUrl(
    input.thumbnailUrl,
    "Thumbnail URL",
  );
  const sourceUrl = normalizeSwipeOptionalHttpUrl(
    input.sourceUrl,
    "Source URL",
  );
  const tags = normalizeSwipeTags(input.tags);
  const requestedPosition =
    input.position !== undefined
      ? assertNonNegativePosition(input.position)
      : undefined;

  await assertScopedSwipeItemReference(db, projectId, brandId, itemType, refId);

  const now = new Date();
  const id = crypto.randomUUID();

  try {
    return await db.transaction(
      async (tx): Promise<AddSwipeBoardItemResult | null> => {
        // Lock parent swipe_board row FOR UPDATE to serialize inserts/reorders/deletes
        const lockedBoard = await tx
          .select({ id: swipeBoards.id })
          .from(swipeBoards)
          .where(
            and(
              eq(swipeBoards.id, boardId),
              eq(swipeBoards.projectId, projectId),
            ),
          )
          .for("update")
          .limit(1);
        if (lockedBoard.length === 0) return null;

        const dupRows = await tx
          .select()
          .from(swipeBoardItems)
          .where(
            and(
              eq(swipeBoardItems.boardId, boardId),
              eq(swipeBoardItems.projectId, projectId),
              eq(swipeBoardItems.brandId, brandId),
              eq(swipeBoardItems.itemType, itemType),
              eq(swipeBoardItems.refId, refId),
            ),
          )
          .limit(1);

        if (dupRows[0]) {
          return {
            item: hydrateSwipeBoardItem(dupRows[0], brand),
            deduplicated: true,
          };
        }

        const existingOrdered = await tx
          .select({
            id: swipeBoardItems.id,
            position: swipeBoardItems.position,
          })
          .from(swipeBoardItems)
          .where(eq(swipeBoardItems.boardId, boardId))
          .orderBy(
            asc(swipeBoardItems.position),
            asc(swipeBoardItems.createdAt),
            asc(swipeBoardItems.id),
          );

        const insertIdx =
          requestedPosition === undefined
            ? existingOrdered.length
            : Math.max(0, Math.min(requestedPosition, existingOrdered.length));
        const hasExistingGaps = existingOrdered.some(
          (row, idx) => row.position !== idx,
        );

        await tx.insert(swipeBoardItems).values({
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
          tagsJson: tags,
          position: insertIdx,
          createdAt: now,
        });

        if (insertIdx < existingOrdered.length || hasExistingGaps) {
          const nextOrder = [
            ...existingOrdered.slice(0, insertIdx).map((r) => r.id),
            id,
            ...existingOrdered.slice(insertIdx).map((r) => r.id),
          ];
          for (let i = 0; i < nextOrder.length; i++) {
            const itemIdAtPos = nextOrder[i];
            if (!itemIdAtPos) continue;
            await tx
              .update(swipeBoardItems)
              .set({ position: i })
              .where(eq(swipeBoardItems.id, itemIdAtPos));
          }
        }

        await tx
          .update(swipeBoards)
          .set({
            updatedAt: now,
            revision: sql`${swipeBoards.revision} + 1`,
          })
          .where(eq(swipeBoards.id, boardId));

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
            createdAt: formatIso(now),
          },
          deduplicated: false,
        };
      },
    );
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      const existing = await db
        .select()
        .from(swipeBoardItems)
        .where(
          and(
            eq(swipeBoardItems.boardId, boardId),
            eq(swipeBoardItems.projectId, projectId),
            eq(swipeBoardItems.brandId, brandId),
            eq(swipeBoardItems.itemType, itemType),
            eq(swipeBoardItems.refId, refId),
          ),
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

/**
 * Updates/reorders a swipe board item serialized via parent `swipe_boards`
 * `FOR UPDATE` (Rev 2.1 §5.4 TOCTOU #5 fix), maintaining contiguous `0..N-1`
 * positions under concurrent reorders.
 */
export async function updateSwipeBoardItem(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  boardId: string,
  itemId: string,
  patch: UpdateSwipeBoardItemInput,
): Promise<SwipeBoardItemRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);

  const requestedPosition =
    patch.position !== undefined
      ? assertNonNegativePosition(patch.position)
      : undefined;

  return db.transaction(async (tx) => {
    if (!(await getScopedProject(tx, wsId, projectId))) return null;

    // Serialize all reorders/mutations on this board via parent FOR UPDATE
    const lockedBoard = await tx
      .select({ id: swipeBoards.id })
      .from(swipeBoards)
      .where(
        and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)),
      )
      .for("update")
      .limit(1);
    if (lockedBoard.length === 0) return null;

    const existingRows = await tx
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
          eq(swipeBoardItems.projectId, projectId),
        ),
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
        400,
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

    const now = new Date();

    await tx
      .update(swipeBoardItems)
      .set({
        title: nextTitle,
        notes: nextNotes,
        thumbnailUrl: nextThumbnailUrl,
        sourceUrl: nextSourceUrl,
        tagsJson: nextTags,
      })
      .where(
        and(
          eq(swipeBoardItems.id, itemId),
          eq(swipeBoardItems.boardId, boardId),
          eq(swipeBoardItems.projectId, projectId),
        ),
      );

    let resolvedPosition = existing.position;

    if (requestedPosition !== undefined) {
      const ordered = (
        await tx
          .select({ id: swipeBoardItems.id })
          .from(swipeBoardItems)
          .where(eq(swipeBoardItems.boardId, boardId))
          .orderBy(
            asc(swipeBoardItems.position),
            asc(swipeBoardItems.createdAt),
            asc(swipeBoardItems.id),
          )
      ).map((r) => r.id);

      const withoutTarget = ordered.filter((id) => id !== itemId);
      const clampedIdx = Math.max(
        0,
        Math.min(requestedPosition, withoutTarget.length),
      );
      withoutTarget.splice(clampedIdx, 0, itemId);

      for (let i = 0; i < withoutTarget.length; i++) {
        const currentId = withoutTarget[i];
        if (!currentId) continue;
        await tx
          .update(swipeBoardItems)
          .set({ position: i })
          .where(eq(swipeBoardItems.id, currentId));
      }
      resolvedPosition = clampedIdx;
    }

    await tx
      .update(swipeBoards)
      .set({
        updatedAt: now,
        revision: sql`${swipeBoards.revision} + 1`,
      })
      .where(eq(swipeBoards.id, boardId));

    return hydrateSwipeBoardItem(
      {
        ...existing,
        title: nextTitle,
        notes: nextNotes,
        thumbnailUrl: nextThumbnailUrl,
        sourceUrl: nextSourceUrl,
        tagsJson: nextTags,
        position: resolvedPosition,
      },
      { name: row.brandName, domain: row.brandDomain },
    );
  });
}

/**
 * Deletes a swipe board item serialized via parent `swipe_boards` `FOR UPDATE`
 * and compacts remaining positions cleanly to `0..N-1`.
 */
export async function deleteSwipeBoardItem(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  boardId: string,
  itemId: string,
): Promise<boolean> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    if (!(await getScopedProject(tx, wsId, projectId))) return false;

    const lockedBoard = await tx
      .select({ id: swipeBoards.id })
      .from(swipeBoards)
      .where(
        and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)),
      )
      .for("update")
      .limit(1);
    if (lockedBoard.length === 0) return false;

    const deleted = await tx
      .delete(swipeBoardItems)
      .where(
        and(
          eq(swipeBoardItems.id, itemId),
          eq(swipeBoardItems.boardId, boardId),
          eq(swipeBoardItems.projectId, projectId),
        ),
      )
      .returning({ id: swipeBoardItems.id });

    if (deleted.length === 0) return false;

    const remaining = await tx
      .select({ id: swipeBoardItems.id })
      .from(swipeBoardItems)
      .where(eq(swipeBoardItems.boardId, boardId))
      .orderBy(
        asc(swipeBoardItems.position),
        asc(swipeBoardItems.createdAt),
        asc(swipeBoardItems.id),
      );

    for (let i = 0; i < remaining.length; i++) {
      const rem = remaining[i];
      if (!rem) continue;
      await tx
        .update(swipeBoardItems)
        .set({ position: i })
        .where(eq(swipeBoardItems.id, rem.id));
    }

    await tx
      .update(swipeBoards)
      .set({
        updatedAt: new Date(),
        revision: sql`${swipeBoards.revision} + 1`,
      })
      .where(eq(swipeBoards.id, boardId));

    return true;
  });
}

/**
 * Atomic bulk reorder of all items on a board serialized via parent
 * `swipe_boards` `FOR UPDATE`.
 */
export async function reorderSwipeBoardItems(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  boardId: string,
  orderedItemIds: string[],
): Promise<SwipeBoardItemRecord[] | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    if (!(await getScopedProject(tx, wsId, projectId))) return null;

    const lockedBoard = await tx
      .select({ id: swipeBoards.id })
      .from(swipeBoards)
      .where(
        and(eq(swipeBoards.id, boardId), eq(swipeBoards.projectId, projectId)),
      )
      .for("update")
      .limit(1);
    if (lockedBoard.length === 0) return null;

    const existingRows = await tx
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
          eq(swipeBoardItems.projectId, projectId),
        ),
      )
      .orderBy(
        asc(swipeBoardItems.position),
        asc(swipeBoardItems.createdAt),
        asc(swipeBoardItems.id),
      );

    const existingIds = new Set(existingRows.map((r) => r.item.id));
    const uniqueRequested = [
      ...new Set(orderedItemIds.filter((id) => existingIds.has(id))),
    ];
    const remainingIds = existingRows
      .map((r) => r.item.id)
      .filter((id) => !uniqueRequested.includes(id));
    const finalOrder = [...uniqueRequested, ...remainingIds];

    for (let i = 0; i < finalOrder.length; i++) {
      const id = finalOrder[i];
      if (!id) continue;
      await tx
        .update(swipeBoardItems)
        .set({ position: i })
        .where(
          and(eq(swipeBoardItems.id, id), eq(swipeBoardItems.boardId, boardId)),
        );
    }

    await tx
      .update(swipeBoards)
      .set({
        updatedAt: new Date(),
        revision: sql`${swipeBoards.revision} + 1`,
      })
      .where(eq(swipeBoards.id, boardId));

    const refreshed = await tx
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
          eq(swipeBoardItems.projectId, projectId),
          ...(finalOrder.length > 0
            ? [inArray(swipeBoardItems.id, finalOrder)]
            : []),
        ),
      )
      .orderBy(
        asc(swipeBoardItems.position),
        asc(swipeBoardItems.createdAt),
        asc(swipeBoardItems.id),
      );

    return refreshed.map((r) =>
      hydrateSwipeBoardItem(r.item, {
        name: r.brandName,
        domain: r.brandDomain,
      }),
    );
  });
}
