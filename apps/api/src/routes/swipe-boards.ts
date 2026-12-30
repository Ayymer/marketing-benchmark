import {
  addSwipeBoardItem,
  createSwipeBoard,
  deleteSwipeBoard,
  deleteSwipeBoardItem,
  getSwipeBoard,
  getSwipeBoardItem,
  listProjectSwipeBoards,
  listSwipeBoardItems,
  RevisionConflictError,
  SWIPE_BOARD_ITEM_TYPES,
  SwipeBoardValidationError,
  updateSwipeBoard,
  updateSwipeBoardItem,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface SwipeBoardsRouteDeps {
  getDb: () => AppDb;
}

const createSwipeBoardSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().max(2000).optional(),
});

const updateSwipeBoardSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2000).optional(),
  expectedRevision: z.number().int().min(0).optional(),
});

const addSwipeBoardItemSchema = z.object({
  brandId: z.string().trim().min(1).max(80),
  itemType: z.enum(SWIPE_BOARD_ITEM_TYPES),
  refId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  notes: z.string().max(2000).optional(),
  thumbnailUrl: z.string().max(1000).nullable().optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  position: z.number().int().min(0).max(10_000).optional(),
});

const updateSwipeBoardItemSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(2000).optional(),
  thumbnailUrl: z.string().max(1000).nullable().optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  position: z.number().int().min(0).max(10_000).optional(),
});

function mapSwipeBoardError(err: unknown, fallbackMessage: string): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof SwipeBoardValidationError) {
    throw new HttpError(
      err.httpStatus as ContentfulStatusCode,
      err.code,
      err.message,
      err.details,
    );
  }
  if (err instanceof RevisionConflictError) {
    throw new HttpError(409, err.code, err.message, err.details);
  }
  throw new HttpError(
    400,
    "INVALID_INPUT",
    err instanceof Error ? err.message : fallbackMessage,
  );
}

export function createSwipeBoardsRouter(deps: SwipeBoardsRouteDeps) {
  return (
    new Hono<AppEnv>()
      // #76 GET /api/projects/:id/swipe-boards
      .get(
        "/api/projects/:id/swipe-boards",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();
          const boards = await listProjectSwipeBoards(
            db,
            principal.workspaceId,
            id,
          );
          if (boards === null) {
            throw new HttpError(404, "NOT_FOUND", "Project not found.");
          }
          c.header("Cache-Control", "no-store");
          return c.json({ boards }, 200);
        },
      )
      // #77 POST /api/projects/:id/swipe-boards
      .post(
        "/api/projects/:id/swipe-boards",
        requireCapability("workspace:write"),
        validateRequest("json", createSwipeBoardSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();
          const body = c.req.valid("json");
          try {
            const board = await createSwipeBoard(
              db,
              principal.workspaceId,
              id,
              body,
            );
            if (!board) {
              throw new HttpError(404, "NOT_FOUND", "Project not found.");
            }
            return c.json({ board }, 201);
          } catch (err) {
            mapSwipeBoardError(err, "Failed to create swipe board.");
          }
        },
      )
      // #78 GET /api/projects/:id/swipe-boards/:boardId
      .get(
        "/api/projects/:id/swipe-boards/:boardId",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, boardId } = c.req.param();
          const board = await getSwipeBoard(
            db,
            principal.workspaceId,
            id,
            boardId,
          );
          if (!board) {
            throw new HttpError(404, "NOT_FOUND", "Swipe board not found.");
          }
          c.header("Cache-Control", "no-store");
          return c.json({ board }, 200);
        },
      )
      // #79 PATCH /api/projects/:id/swipe-boards/:boardId
      .patch(
        "/api/projects/:id/swipe-boards/:boardId",
        requireCapability("workspace:write"),
        validateRequest("json", updateSwipeBoardSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, boardId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const board = await updateSwipeBoard(
              db,
              principal.workspaceId,
              id,
              boardId,
              body,
            );
            if (!board) {
              throw new HttpError(404, "NOT_FOUND", "Swipe board not found.");
            }
            return c.json({ board }, 200);
          } catch (err) {
            mapSwipeBoardError(err, "Failed to update swipe board.");
          }
        },
      )
      // #80 DELETE /api/projects/:id/swipe-boards/:boardId
      .delete(
        "/api/projects/:id/swipe-boards/:boardId",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, boardId } = c.req.param();
          const deleted = await deleteSwipeBoard(
            db,
            principal.workspaceId,
            id,
            boardId,
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "Swipe board not found.");
          }
          return c.json({ deleted: true }, 200);
        },
      )
      // #81 GET /api/projects/:id/swipe-boards/:boardId/items
      .get(
        "/api/projects/:id/swipe-boards/:boardId/items",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, boardId } = c.req.param();
          const items = await listSwipeBoardItems(
            db,
            principal.workspaceId,
            id,
            boardId,
          );
          if (items === null) {
            throw new HttpError(404, "NOT_FOUND", "Swipe board not found.");
          }
          c.header("Cache-Control", "no-store");
          return c.json({ items }, 200);
        },
      )
      // #82 POST /api/projects/:id/swipe-boards/:boardId/items
      // Parity invariant: 201 { item, deduplicated: false } on insert,
      // 200 { item, deduplicated: true } on duplicate pin (NOT 409).
      .post(
        "/api/projects/:id/swipe-boards/:boardId/items",
        requireCapability("workspace:write"),
        validateRequest("json", addSwipeBoardItemSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, boardId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const result = await addSwipeBoardItem(
              db,
              principal.workspaceId,
              id,
              boardId,
              body,
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Swipe board not found.");
            }
            return c.json(result, result.deduplicated ? 200 : 201);
          } catch (err) {
            mapSwipeBoardError(err, "Failed to pin swipe board item.");
          }
        },
      )
      // #83 GET /api/projects/:id/swipe-boards/:boardId/items/:itemId
      .get(
        "/api/projects/:id/swipe-boards/:boardId/items/:itemId",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, boardId, itemId } = c.req.param();
          const item = await getSwipeBoardItem(
            db,
            principal.workspaceId,
            id,
            boardId,
            itemId,
          );
          if (!item) {
            throw new HttpError(
              404,
              "NOT_FOUND",
              "Swipe board item not found.",
            );
          }
          c.header("Cache-Control", "no-store");
          return c.json({ item }, 200);
        },
      )
      // #84 PATCH /api/projects/:id/swipe-boards/:boardId/items/:itemId
      .patch(
        "/api/projects/:id/swipe-boards/:boardId/items/:itemId",
        requireCapability("workspace:write"),
        validateRequest("json", updateSwipeBoardItemSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, boardId, itemId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const item = await updateSwipeBoardItem(
              db,
              principal.workspaceId,
              id,
              boardId,
              itemId,
              body,
            );
            if (!item) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "Swipe board item not found.",
              );
            }
            return c.json({ item }, 200);
          } catch (err) {
            mapSwipeBoardError(err, "Failed to update swipe board item.");
          }
        },
      )
      // #85 DELETE /api/projects/:id/swipe-boards/:boardId/items/:itemId
      .delete(
        "/api/projects/:id/swipe-boards/:boardId/items/:itemId",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, boardId, itemId } = c.req.param();
          const deleted = await deleteSwipeBoardItem(
            db,
            principal.workspaceId,
            id,
            boardId,
            itemId,
          );
          if (!deleted) {
            throw new HttpError(
              404,
              "NOT_FOUND",
              "Swipe board item not found.",
            );
          }
          return c.json({ deleted: true }, 200);
        },
      )
  );
}
