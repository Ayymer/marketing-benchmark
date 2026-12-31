import { AGENT_SCOPES } from "@perca/core/shared";
import { Hono } from "hono";
import { z } from "zod";
import { issueAgentPat, listAgentPats, revokeAgentPat } from "../auth/pat.js";
import { requireCapability, requireOwner } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

const createApiKeySchema = z.object({
  name: z.string().trim().min(1).max(120),
  scopes: z.array(z.enum(AGENT_SCOPES)).min(1).optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional().nullable(),
});

export function createApiKeysRouter() {
  return new Hono<AppEnv>()
    .use("*", requireOwner(), requireCapability("settings:api_keys"))
    .get("/", async (c) => {
      const db = getAppDb(c);
      const principal = requirePrincipal(c);
      const apiKeys = await listAgentPats(db, principal.workspaceId);
      return c.json({ apiKeys }, 200);
    })
    .post("/", validateRequest("json", createApiKeySchema), async (c) => {
      const db = getAppDb(c);
      const principal = requirePrincipal(c);
      const body = c.req.valid("json");

      if (
        body.expiresInDays !== undefined &&
        body.expiresAt !== undefined &&
        body.expiresAt !== null
      ) {
        throw new HttpError(
          400,
          "INVALID_EXPIRY",
          "Specify either expiresInDays or expiresAt, not both.",
        );
      }

      let expiresAt: Date | null = null;
      if (body.expiresInDays !== undefined) {
        expiresAt = new Date(Date.now() + body.expiresInDays * 86_400_000);
      } else if (body.expiresAt) {
        expiresAt = new Date(body.expiresAt);
      }

      const result = await issueAgentPat(db, {
        workspaceId: principal.workspaceId,
        userId: principal.userId,
        name: body.name,
        scopes: body.scopes,
        expiresAt,
      });

      return c.json(result, 201);
    })
    .delete("/:id", async (c) => {
      const db = getAppDb(c);
      const principal = requirePrincipal(c);
      const keyId = c.req.param("id");
      const revoked = await revokeAgentPat(
        db,
        principal.workspaceId,
        keyId,
        principal.userId,
      );
      if (!revoked) {
        throw new HttpError(404, "NOT_FOUND", "API key not found.");
      }
      return c.json({ apiKey: revoked, revoked: true }, 200);
    });
}
