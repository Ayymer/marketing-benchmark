import { workspaceMembers, workspaces } from "@perca/core/db/schema";
import type {
  SessionContextResponse,
  SessionWorkspaceMembership,
  WorkspaceRole,
} from "@perca/core/shared";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { WORKSPACE_ID_HEADER } from "../auth/middleware.js";
import { requireHumanRole } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError } from "../http/errors.js";

function isWorkspaceRole(role: string): role is WorkspaceRole {
  return role === "owner" || role === "editor" || role === "viewer";
}

export function createSessionRouter() {
  return new Hono<AppEnv>().get(
    "/",
    requireHumanRole("owner", "editor", "viewer"),
    async (c) => {
      const principal = requirePrincipal(c);

      if (principal.kind !== "human") {
        throw new HttpError(
          403,
          "PAT_ROUTE_FORBIDDEN",
          "Personal access tokens cannot access human-only routes.",
        );
      }

      // Single-snapshot path: reuse the exact membership snapshot resolved by
      // `createAuthMiddleware` so concurrent invite acceptance cannot desync
      // `memberships` from `requiresWorkspaceSelection` / `activeWorkspaceId`.
      const snapshotContext = c.get("sessionContext");
      if (snapshotContext && snapshotContext.user.id === principal.userId) {
        c.header("Cache-Control", "no-store");
        return c.json(snapshotContext, 200);
      }

      // Standalone fallback (if router is mounted without auth middleware):
      // derive memberships, activeWorkspaceId, role, and requiresWorkspaceSelection
      // from ONE single query snapshot and the validated X-Workspace-Id header.
      const db = getAppDb(c);
      const rawWorkspaceHeader = c.req.header(WORKSPACE_ID_HEADER);
      if (
        rawWorkspaceHeader !== undefined &&
        rawWorkspaceHeader.trim().length === 0
      ) {
        throw new HttpError(
          400,
          "INVALID_WORKSPACE_HEADER",
          "X-Workspace-Id header cannot be empty.",
        );
      }
      const requestedWorkspaceId = rawWorkspaceHeader?.trim() ?? null;

      const rows = await db
        .select({
          workspaceId: workspaceMembers.workspaceId,
          workspaceName: workspaces.name,
          role: workspaceMembers.role,
        })
        .from(workspaceMembers)
        .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
        .where(
          and(
            eq(workspaceMembers.userId, principal.userId),
            eq(workspaceMembers.status, "active"),
          ),
        )
        .orderBy(
          asc(workspaceMembers.createdAt),
          asc(workspaceMembers.workspaceId),
        );

      const memberships: SessionWorkspaceMembership[] = [];
      for (const row of rows) {
        if (isWorkspaceRole(row.role)) {
          memberships.push({
            workspaceId: row.workspaceId,
            workspaceName: row.workspaceName,
            role: row.role,
          });
        }
      }

      if (memberships.length === 0) {
        throw new HttpError(
          403,
          "NO_ACTIVE_WORKSPACE",
          "No active workspace membership found for this account.",
        );
      }

      const activeMembership =
        requestedWorkspaceId !== null
          ? memberships.find((m) => m.workspaceId === requestedWorkspaceId)
          : memberships[0];

      if (!activeMembership) {
        throw new HttpError(
          403,
          "WORKSPACE_FORBIDDEN",
          "You do not have active membership in the requested workspace.",
        );
      }

      const body: SessionContextResponse = {
        user: {
          id: principal.userId,
          email: principal.email,
          name: principal.name,
        },
        activeWorkspaceId: activeMembership.workspaceId,
        role: activeMembership.role,
        memberships,
        requiresWorkspaceSelection:
          requestedWorkspaceId === null && memberships.length > 1,
      };

      c.header("Cache-Control", "no-store");
      return c.json(body, 200);
    },
  );
}
