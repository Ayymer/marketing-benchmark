import {
  createFolder,
  deleteFolder,
  listFolders,
  updateFolder,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import { z } from "zod";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface FoldersRouteDeps {
  getDb?: () => AppDb;
}

const createFolderSchema = z.object({
  name: z.string().trim().min(1).max(80),
});

const updateFolderSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  position: z.number().int().min(0).optional(),
});

export function createFoldersRouter(deps: FoldersRouteDeps = {}) {
  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  return new Hono<AppEnv>()
    .get("/", requireCapability("workspace:read"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const folders = await listFolders(db, principal.workspaceId);
      return c.json({ folders }, 200);
    })
    .post(
      "/",
      requireCapability("workspace:write"),
      validateRequest("json", createFolderSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const body = c.req.valid("json");
        try {
          const folder = await createFolder(db, principal.workspaceId, {
            name: body.name,
          });
          return c.json({ folder }, 201);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(
            400,
            "BAD_REQUEST",
            err instanceof Error ? err.message : "Failed to create folder.",
          );
        }
      },
    )
    .patch(
      "/:id",
      requireCapability("workspace:write"),
      validateRequest("json", updateFolderSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const id = c.req.param("id");
        const body = c.req.valid("json");
        try {
          const folder = await updateFolder(
            db,
            principal.workspaceId,
            id,
            body,
          );
          if (!folder) {
            throw new HttpError(404, "NOT_FOUND", "Folder not found.");
          }
          return c.json({ folder }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(
            400,
            "BAD_REQUEST",
            err instanceof Error ? err.message : "Failed to update folder.",
          );
        }
      },
    )
    .delete("/:id", requireCapability("workspace:write"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const id = c.req.param("id");
      const deleted = await deleteFolder(db, principal.workspaceId, id);
      if (!deleted) {
        throw new HttpError(404, "NOT_FOUND", "Folder not found.");
      }
      return c.json({ deleted: true, id }, 200);
    });
}
