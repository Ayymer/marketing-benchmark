import {
  createExternalCommsItem,
  createSecurityIncidentItem,
  deleteExternalCommsItem,
  deleteSecurityIncidentItem,
  EXTERNAL_COMMS_CATEGORIES,
  EXTERNAL_COMMS_SENTIMENTS,
  type ExternalCommsCategory,
  type ExternalCommsSentiment,
  getExternalCommsItem,
  getSecurityIncidentItem,
  LIBRARY_ITEM_STATUSES,
  type LibraryItemStatus,
  LibraryValidationError,
  listExternalCommsItems,
  listSecurityIncidentItems,
  RevisionConflictError,
  SECURITY_INCIDENT_CATEGORIES,
  SECURITY_INCIDENT_SEVERITIES,
  type SecurityIncidentCategory,
  type SecurityIncidentSeverity,
  sanitizeAgentOutput,
  updateExternalCommsItem,
  updateSecurityIncidentItem,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface LibrariesRouteDeps {
  getDb: () => AppDb;
}

const citationSchema = z.object({
  label: z.string().trim().min(1).max(160),
  url: z.string().trim().min(1).max(1000),
  quote: z.string().max(320).optional(),
  capturedAt: z.string().max(64).optional(),
  evidenceRef: z.string().max(160).optional(),
});

// Intentionally strips/ignores any spoofable `actor` or `createdBy` fields;
// actor is derived strictly from the verified `principal` (`"human"` on human routes).
const createExternalCommsSchema = z.object({
  title: z.string().min(1).max(200),
  category: z.enum(EXTERNAL_COMMS_CATEGORIES).optional(),
  summary: z.string().max(3000).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  publishedAt: z.string().max(64).nullable().optional(),
  sentiment: z.enum(EXTERNAL_COMMS_SENTIMENTS).optional(),
  status: z.enum(LIBRARY_ITEM_STATUSES).optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
});

const updateExternalCommsSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  category: z.enum(EXTERNAL_COMMS_CATEGORIES).optional(),
  summary: z.string().max(3000).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  publishedAt: z.string().max(64).nullable().optional(),
  sentiment: z.enum(EXTERNAL_COMMS_SENTIMENTS).optional(),
  status: z.enum(LIBRARY_ITEM_STATUSES).optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  expectedRevision: z.number().int().min(0).optional(),
});

const createSecurityIncidentSchema = z.object({
  title: z.string().min(1).max(200),
  category: z.enum(SECURITY_INCIDENT_CATEGORIES).optional(),
  severity: z.enum(SECURITY_INCIDENT_SEVERITIES).optional(),
  summary: z.string().max(3000).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  occurredAt: z.string().max(64).nullable().optional(),
  status: z.enum(LIBRARY_ITEM_STATUSES).optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
});

const updateSecurityIncidentSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  category: z.enum(SECURITY_INCIDENT_CATEGORIES).optional(),
  severity: z.enum(SECURITY_INCIDENT_SEVERITIES).optional(),
  summary: z.string().max(3000).optional(),
  sourceUrl: z.string().max(1000).nullable().optional(),
  occurredAt: z.string().max(64).nullable().optional(),
  status: z.enum(LIBRARY_ITEM_STATUSES).optional(),
  humanLocked: z.boolean().optional(),
  citations: z.array(citationSchema).max(20).optional(),
  expectedRevision: z.number().int().min(0).optional(),
});

function mapLibraryError(err: unknown, fallbackMessage: string): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof LibraryValidationError) {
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

export function createLibrariesRouter(deps: LibrariesRouteDeps) {
  return (
    new Hono<AppEnv>()
      // #44 GET /api/projects/:id/brands/:brandId/external-comms
      .get(
        "/api/projects/:id/brands/:brandId/external-comms",
        requireCapability("libraries:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const status = c.req.query("status") || undefined;
          const category = c.req.query("category") || undefined;
          const sentiment = c.req.query("sentiment") || undefined;

          try {
            const items = await listExternalCommsItems(
              db,
              principal.workspaceId,
              id,
              brandId,
              {
                status: status as LibraryItemStatus | undefined,
                category: category as ExternalCommsCategory | undefined,
                sentiment: sentiment as ExternalCommsSentiment | undefined,
              },
            );
            if (items === null) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            c.header("Cache-Control", "no-store");
            return c.json(sanitizeAgentOutput({ items }), 200);
          } catch (err) {
            mapLibraryError(err, "Failed to list external comms items.");
          }
        },
      )
      // #45 POST /api/projects/:id/brands/:brandId/external-comms
      .post(
        "/api/projects/:id/brands/:brandId/external-comms",
        requireCapability("workspace:write"),
        validateRequest("json", createExternalCommsSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");
          const actor = principal.actor;

          try {
            const item = await createExternalCommsItem(
              db,
              principal.workspaceId,
              id,
              brandId,
              { ...body, createdBy: actor },
              { actor },
            );
            if (!item) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json({ item }, 201);
          } catch (err) {
            mapLibraryError(err, "Failed to create external comms item.");
          }
        },
      )
      // #46 GET /api/projects/:id/brands/:brandId/external-comms/:itemId
      .get(
        "/api/projects/:id/brands/:brandId/external-comms/:itemId",
        requireCapability("libraries:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, itemId } = c.req.param();
          const item = await getExternalCommsItem(
            db,
            principal.workspaceId,
            id,
            brandId,
            itemId,
          );
          if (!item) {
            throw new HttpError(
              404,
              "NOT_FOUND",
              "External comms item not found.",
            );
          }
          c.header("Cache-Control", "no-store");
          return c.json(sanitizeAgentOutput({ item }), 200);
        },
      )
      // #47 PATCH /api/projects/:id/brands/:brandId/external-comms/:itemId
      .patch(
        "/api/projects/:id/brands/:brandId/external-comms/:itemId",
        requireCapability("workspace:write"),
        validateRequest("json", updateExternalCommsSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, itemId } = c.req.param();
          const body = c.req.valid("json");
          const actor = principal.actor;

          try {
            const item = await updateExternalCommsItem(
              db,
              principal.workspaceId,
              id,
              brandId,
              itemId,
              body,
              { actor },
            );
            if (!item) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "External comms item not found.",
              );
            }
            return c.json({ item }, 200);
          } catch (err) {
            mapLibraryError(err, "Failed to update external comms item.");
          }
        },
      )
      // #48 DELETE /api/projects/:id/brands/:brandId/external-comms/:itemId
      .delete(
        "/api/projects/:id/brands/:brandId/external-comms/:itemId",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, itemId } = c.req.param();
          const actor = principal.actor;

          try {
            const deleted = await deleteExternalCommsItem(
              db,
              principal.workspaceId,
              id,
              brandId,
              itemId,
              { actor },
            );
            if (!deleted) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "External comms item not found.",
              );
            }
            return c.json({ deleted: true }, 200);
          } catch (err) {
            mapLibraryError(err, "Failed to delete external comms item.");
          }
        },
      )
      // #56 GET /api/projects/:id/brands/:brandId/security-incidents
      .get(
        "/api/projects/:id/brands/:brandId/security-incidents",
        requireCapability("libraries:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const status = c.req.query("status") || undefined;
          const category = c.req.query("category") || undefined;
          const severity = c.req.query("severity") || undefined;

          try {
            const items = await listSecurityIncidentItems(
              db,
              principal.workspaceId,
              id,
              brandId,
              {
                status: status as LibraryItemStatus | undefined,
                category: category as SecurityIncidentCategory | undefined,
                severity: severity as SecurityIncidentSeverity | undefined,
              },
            );
            if (items === null) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            c.header("Cache-Control", "no-store");
            return c.json(sanitizeAgentOutput({ items }), 200);
          } catch (err) {
            mapLibraryError(err, "Failed to list security incident items.");
          }
        },
      )
      // #57 POST /api/projects/:id/brands/:brandId/security-incidents
      .post(
        "/api/projects/:id/brands/:brandId/security-incidents",
        requireCapability("workspace:write"),
        validateRequest("json", createSecurityIncidentSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");
          const actor = principal.actor;

          try {
            const item = await createSecurityIncidentItem(
              db,
              principal.workspaceId,
              id,
              brandId,
              { ...body, createdBy: actor },
              { actor },
            );
            if (!item) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json({ item }, 201);
          } catch (err) {
            mapLibraryError(err, "Failed to create security incident item.");
          }
        },
      )
      // #58 GET /api/projects/:id/brands/:brandId/security-incidents/:itemId
      .get(
        "/api/projects/:id/brands/:brandId/security-incidents/:itemId",
        requireCapability("libraries:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, itemId } = c.req.param();
          const item = await getSecurityIncidentItem(
            db,
            principal.workspaceId,
            id,
            brandId,
            itemId,
          );
          if (!item) {
            throw new HttpError(
              404,
              "NOT_FOUND",
              "Security incident item not found.",
            );
          }
          c.header("Cache-Control", "no-store");
          return c.json(sanitizeAgentOutput({ item }), 200);
        },
      )
      // #59 PATCH /api/projects/:id/brands/:brandId/security-incidents/:itemId
      .patch(
        "/api/projects/:id/brands/:brandId/security-incidents/:itemId",
        requireCapability("workspace:write"),
        validateRequest("json", updateSecurityIncidentSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, itemId } = c.req.param();
          const body = c.req.valid("json");
          const actor = principal.actor;

          try {
            const item = await updateSecurityIncidentItem(
              db,
              principal.workspaceId,
              id,
              brandId,
              itemId,
              body,
              { actor },
            );
            if (!item) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "Security incident item not found.",
              );
            }
            return c.json({ item }, 200);
          } catch (err) {
            mapLibraryError(err, "Failed to update security incident item.");
          }
        },
      )
      // #60 DELETE /api/projects/:id/brands/:brandId/security-incidents/:itemId
      .delete(
        "/api/projects/:id/brands/:brandId/security-incidents/:itemId",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, itemId } = c.req.param();
          const actor = principal.actor;

          try {
            const deleted = await deleteSecurityIncidentItem(
              db,
              principal.workspaceId,
              id,
              brandId,
              itemId,
              { actor },
            );
            if (!deleted) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "Security incident item not found.",
              );
            }
            return c.json({ deleted: true }, 200);
          } catch (err) {
            mapLibraryError(err, "Failed to delete security incident item.");
          }
        },
      )
  );
}
