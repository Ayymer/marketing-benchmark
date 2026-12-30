import type { AgentAuthContext } from "@perca/core";
import type { AgentDraftTarget, AgentScope } from "@perca/core/shared";
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../http/context.js";
import { HttpError } from "../http/errors.js";

export const WORKSPACE_ROLES = ["owner", "editor", "viewer"] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export interface HumanPrincipal {
  kind: "human";
  actor: "human";
  userId: string;
  email: string;
  name: string;
  workspaceId: string;
  role: WorkspaceRole;
  scopes: readonly AgentScope[];
  sessionId: string;
}

export interface AgentPrincipal {
  kind: "agent";
  actor: "agent";
  userId: string;
  workspaceId: string;
  role: WorkspaceRole;
  scopes: readonly AgentScope[];
  apiKeyId: string;
  apiKeyPrefix: string;
}

export type AuthPrincipal = HumanPrincipal | AgentPrincipal;

export interface RbacPolicyRule {
  readonly description: string;
  readonly humanRoles: readonly WorkspaceRole[];
  readonly allowPat: boolean;
  readonly patScopes: readonly AgentScope[];
}

/**
 * Full Rev 2.1 §5.3.2 RBAC & PAT Permission Matrix.
 * Covers all 6 roles/scopes:
 * - Human roles: `owner`, `editor`, `viewer`
 * - Agent PAT scopes: `agent:read`, `agent:draft`, `agent:write_unlocked_tarif`
 */
export const RBAC_POLICY = {
  "workspace:read": {
    description:
      "Read projects, brands, runs, matrix, diff, feed, flows, and exports on human routes",
    humanRoles: ["owner", "editor", "viewer"],
    allowPat: false,
    patScopes: [],
  },
  "libraries:read": {
    description:
      "Read curated libraries (external_comms, security_incidents) on human routes",
    humanRoles: ["owner", "editor", "viewer"],
    allowPat: false,
    patScopes: [],
  },
  "media:read": {
    description: "Stream authenticated media assets and manual captures",
    humanRoles: ["owner", "editor", "viewer"],
    allowPat: false,
    patScopes: [],
  },
  "agent:read": {
    description:
      "Read projects, brand context, and curated libraries via /api/agent/** or /mcp",
    humanRoles: ["owner", "editor", "viewer"],
    allowPat: true,
    patScopes: ["agent:read", "agent:draft", "agent:write_unlocked_tarif"],
  },
  "workspace:write": {
    description:
      "Create/edit projects, folders, offers, campaigns, branding, captures, swipe boards, and tarifs",
    humanRoles: ["owner", "editor"],
    allowPat: false,
    patScopes: [],
  },
  "drafts:submit": {
    description:
      "Submit reviewable cited drafts (external_comms, security_incidents, offer, branding, brand_activation with autoCacheMedia: false)",
    humanRoles: ["owner", "editor"],
    allowPat: true,
    patScopes: ["agent:draft"],
  },
  "tarifs:agent_write_unlocked": {
    description:
      "Mutate unlocked B4 tarif / client_pool rows (mandatory citations, human_locked = false, atomic revision guard)",
    humanRoles: ["owner", "editor"],
    allowPat: true,
    patScopes: ["agent:write_unlocked_tarif"],
  },
  "drafts:review_and_lock": {
    description: "Accept/reject drafts and toggle human_locked / lockedFields",
    humanRoles: ["owner", "editor"],
    allowPat: false,
    patScopes: [],
  },
  "runs:layer1_trigger": {
    description: "Trigger free Layer 1 collection runs",
    humanRoles: ["owner", "editor"],
    allowPat: false,
    patScopes: [],
  },
  "media:cache_and_sync": {
    description:
      "Trigger media URL ingestion (POST /api/media/cache), tarifs/sync-datagouv, and PDF watches",
    humanRoles: ["owner", "editor"],
    allowPat: false,
    patScopes: [],
  },
  "settings:media_write": {
    description:
      "Update workspace media cache settings (PATCH /api/settings/media)",
    humanRoles: ["owner"],
    allowPat: false,
    patScopes: [],
  },
  "treg:paid_and_credentialed": {
    description:
      "Credential-backed Treg calls (find-page-id, quote, execute, enrich-reach, reconcile / resolveUncertainPaidAttempt)",
    humanRoles: ["owner"],
    allowPat: false,
    patScopes: [],
  },
  "settings:vault": {
    description: "Vault secret read/write/delete (/api/settings/vault)",
    humanRoles: ["owner"],
    allowPat: false,
    patScopes: [],
  },
  "settings:invites": {
    description:
      "Workspace invitations and member management (/api/settings/invites)",
    humanRoles: ["owner"],
    allowPat: false,
    patScopes: [],
  },
  "settings:api_keys": {
    description: "Issue and revoke Agent PATs (/api/settings/api-keys)",
    humanRoles: ["owner"],
    allowPat: false,
    patScopes: [],
  },
} as const satisfies Record<string, RbacPolicyRule>;

export type RbacCapability = keyof typeof RBAC_POLICY;

export const ALL_RBAC_CAPABILITIES = Object.keys(
  RBAC_POLICY,
) as RbacCapability[];

const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i;

/**
 * PATs are strictly restricted to `/api/agent/**` and `/mcp` (Rev 2.1 §5.3.2).
 * Rejects path traversal attempts and all human routes (`/api/media/*`,
 * `/api/captures/*`, `/api/projects/*`, `/api/settings/*`, etc.).
 */
export function isPatAllowedPath(pathname: string): boolean {
  if (!pathname || typeof pathname !== "string") {
    return false;
  }
  if (
    pathname.includes("..") ||
    pathname.includes("\\") ||
    ENCODED_TRAVERSAL_RE.test(pathname)
  ) {
    return false;
  }
  return (
    pathname === "/api/agent" ||
    pathname.startsWith("/api/agent/") ||
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/")
  );
}

export type AuthorizationDecision =
  { allowed: true } | { allowed: false; code: string; reason: string };

export function isAuthorized(
  principal: AuthPrincipal,
  capability: RbacCapability,
  pathname?: string,
): AuthorizationDecision {
  const rule = RBAC_POLICY[capability];

  if (principal.kind === "agent") {
    if (pathname !== undefined && !isPatAllowedPath(pathname)) {
      return {
        allowed: false,
        code: "PAT_ROUTE_FORBIDDEN",
        reason:
          "Personal access tokens are restricted to /api/agent/* and /mcp routes.",
      };
    }

    if (!rule.allowPat) {
      return {
        allowed: false,
        code: "FORBIDDEN",
        reason: `Personal access tokens are not permitted for capability "${capability}".`,
      };
    }

    const hasRequiredScope = rule.patScopes.some((scope) =>
      principal.scopes.includes(scope),
    );
    if (!hasRequiredScope) {
      return {
        allowed: false,
        code: "FORBIDDEN_SCOPE",
        reason: `Personal access token is missing required scope (${rule.patScopes.join(" or ")}) for "${capability}".`,
      };
    }

    return { allowed: true };
  }

  const allowedRoles: readonly WorkspaceRole[] = rule.humanRoles;
  if (!allowedRoles.includes(principal.role)) {
    return {
      allowed: false,
      code: "FORBIDDEN",
      reason: `Workspace role "${principal.role}" is not permitted for "${capability}".`,
    };
  }

  return { allowed: true };
}

export function requiredCapabilityForAgentDraftTarget(
  target: AgentDraftTarget,
): "drafts:submit" | "tarifs:agent_write_unlocked" {
  if (target === "tarif" || target === "client_pool") {
    return "tarifs:agent_write_unlocked";
  }
  return "drafts:submit";
}

/**
 * Converts a verified `AuthPrincipal` into an explicit `@perca/core`
 * `AgentAuthContext`. Never falls back to implicit defaults or client-supplied
 * actor strings.
 */
export function toAgentAuthContext(
  principal: AuthPrincipal | undefined | null,
): AgentAuthContext {
  if (
    !principal?.workspaceId ||
    (principal.actor !== "human" && principal.actor !== "agent")
  ) {
    throw new HttpError(
      401,
      "UNAUTHENTICATED",
      "Verified authentication context is required.",
    );
  }

  if (principal.kind === "agent") {
    return {
      workspaceId: principal.workspaceId,
      actor: "agent",
      scopes: [...principal.scopes],
    };
  }

  return {
    workspaceId: principal.workspaceId,
    actor: "human",
  };
}

export function requireCapability(
  capability: RbacCapability,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const principal = c.get("principal");
    if (!principal) {
      throw new HttpError(401, "UNAUTHENTICATED", "Authentication required.");
    }

    const decision = isAuthorized(principal, capability, c.req.path);
    if (!decision.allowed) {
      throw new HttpError(403, decision.code, decision.reason);
    }

    await next();
  };
}

/**
 * Human-only owner guard for privileged operations: Vault, Treg paid/credentialed
 * endpoints, `resolveUncertainPaidAttempt`, workspace media settings, invites, and PATs.
 */
export function requireOwner(): MiddlewareHandler<AppEnv> {
  return requireHumanRole("owner");
}

export function requireHumanRole(
  ...roles: WorkspaceRole[]
): MiddlewareHandler<AppEnv> {
  const allowedSet = new Set<WorkspaceRole>(roles);
  return async (c, next) => {
    const principal = c.get("principal");
    if (!principal) {
      throw new HttpError(401, "UNAUTHENTICATED", "Authentication required.");
    }

    if (principal.kind !== "human") {
      throw new HttpError(
        403,
        "PAT_ROUTE_FORBIDDEN",
        "Personal access tokens cannot access human-only routes.",
      );
    }

    if (!allowedSet.has(principal.role)) {
      throw new HttpError(
        403,
        "FORBIDDEN",
        `Workspace role "${principal.role}" is not permitted for this action.`,
      );
    }

    await next();
  };
}

export function requireAgentScope(
  requiredScope: AgentScope,
  allowedHumanRoles: readonly WorkspaceRole[] = ["owner", "editor"],
): MiddlewareHandler<AppEnv> {
  const humanRoleSet = new Set<WorkspaceRole>(allowedHumanRoles);
  return async (c, next) => {
    const principal = c.get("principal");
    if (!principal) {
      throw new HttpError(401, "UNAUTHENTICATED", "Authentication required.");
    }

    if (principal.kind === "agent") {
      if (!isPatAllowedPath(c.req.path)) {
        throw new HttpError(
          403,
          "PAT_ROUTE_FORBIDDEN",
          "Personal access tokens are restricted to /api/agent/* and /mcp routes.",
        );
      }
      if (!principal.scopes.includes(requiredScope)) {
        throw new HttpError(
          403,
          "FORBIDDEN_SCOPE",
          `Personal access token is missing required scope "${requiredScope}".`,
        );
      }
      await next();
      return;
    }

    if (!humanRoleSet.has(principal.role)) {
      throw new HttpError(
        403,
        "FORBIDDEN",
        `Workspace role "${principal.role}" is not permitted for this action.`,
      );
    }

    await next();
  };
}
