import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AppDb, AppDbOrTx } from "@perca/core/db";
import { readJsonb, toCanonicalUtcMsIso } from "@perca/core/db";
import { agentApiKeys, workspaceMembers } from "@perca/core/db/schema";
import { AGENT_SCOPES, type AgentScope } from "@perca/core/shared";
import { and, desc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { HttpError } from "../http/errors.js";

export const PAT_PREFIX = "prc_pat_";
const PAT_RANDOM_BYTES = 32;
const PAT_PREFIX_SUFFIX_LEN = 8;

const ALLOWED_SCOPE_SET = new Set<string>(AGENT_SCOPES);

export type WorkspaceRole = "owner" | "editor" | "viewer";

export interface AgentApiKeyMetadata {
  id: string;
  workspaceId: string;
  userId: string;
  name: string;
  keyPrefix: string;
  scopes: AgentScope[];
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

export interface IssueAgentPatInput {
  workspaceId: string;
  userId: string;
  name: string;
  scopes?: readonly string[];
  expiresAt?: Date | null;
}

export interface IssueAgentPatResult {
  apiKey: AgentApiKeyMetadata;
  token: string;
}

export interface VerifiedAgentPat {
  apiKeyId: string;
  apiKeyPrefix: string;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  scopes: AgentScope[];
}

export function hashTokenSha256(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Locks and revalidates the caller's active `owner` membership row inside the
 * same transaction as a privileged mutation (PAT issuance/revocation, invite
 * creation/revocation) so role demotion or suspension between auth middleware
 * and DB write fails closed with `403 FORBIDDEN`.
 */
export async function assertActiveOwnerTx(
  tx: AppDbOrTx,
  workspaceId: string,
  userId: string,
): Promise<void> {
  const [member] = await tx
    .select({
      id: workspaceMembers.id,
      role: workspaceMembers.role,
      status: workspaceMembers.status,
    })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
      ),
    )
    .for("update");

  if (member?.status !== "active" || member.role !== "owner") {
    throw new HttpError(
      403,
      "FORBIDDEN",
      "Active workspace owner membership is required for this action.",
    );
  }
}

export function generatePatToken(): {
  token: string;
  keyPrefix: string;
  keyHashSha256: string;
} {
  const randomSegment = randomBytes(PAT_RANDOM_BYTES).toString("base64url");
  const token = `${PAT_PREFIX}${randomSegment}`;
  const keyPrefix = `${PAT_PREFIX}${randomSegment.slice(0, PAT_PREFIX_SUFFIX_LEN)}`;
  const keyHashSha256 = hashTokenSha256(token);
  return { token, keyPrefix, keyHashSha256 };
}

/**
 * Validates requested PAT scopes against the strict Rev 2.1 §5.3.2 allowlist.
 * Defaults to `["agent:read"]` when omitted and NEVER auto-grants
 * `"agent:write_unlocked_tarif"`.
 */
export function validatePatScopes(
  requestedScopes?: readonly string[],
): AgentScope[] {
  if (requestedScopes === undefined) {
    return ["agent:read"];
  }
  if (!Array.isArray(requestedScopes) || requestedScopes.length === 0) {
    throw new HttpError(
      400,
      "INVALID_SCOPES",
      "At least one valid agent scope must be specified.",
    );
  }

  const deduped: AgentScope[] = [];
  const seen = new Set<string>();
  for (const raw of requestedScopes) {
    if (typeof raw !== "string" || !ALLOWED_SCOPE_SET.has(raw)) {
      throw new HttpError(
        400,
        "INVALID_SCOPES",
        `Unsupported agent scope "${String(raw)}". Allowed scopes: ${AGENT_SCOPES.join(", ")}.`,
      );
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      deduped.push(raw as AgentScope);
    }
  }
  return deduped;
}

function parseStoredScopes(raw: unknown): AgentScope[] {
  const parsed = readJsonb<unknown>(raw, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const scopes: AgentScope[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (
      typeof item === "string" &&
      ALLOWED_SCOPE_SET.has(item) &&
      !seen.has(item)
    ) {
      seen.add(item);
      scopes.push(item as AgentScope);
    }
  }
  return scopes;
}

function toMetadata(
  row: typeof agentApiKeys.$inferSelect,
): AgentApiKeyMetadata {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    name: row.name,
    keyPrefix: row.keyPrefix,
    scopes: parseStoredScopes(row.scopesJson),
    expiresAt: row.expiresAt ? toCanonicalUtcMsIso(row.expiresAt) : null,
    revokedAt: row.revokedAt ? toCanonicalUtcMsIso(row.revokedAt) : null,
    lastUsedAt: row.lastUsedAt ? toCanonicalUtcMsIso(row.lastUsedAt) : null,
    createdAt: toCanonicalUtcMsIso(row.createdAt),
  };
}

export async function issueAgentPat(
  db: AppDb,
  input: IssueAgentPatInput,
): Promise<IssueAgentPatResult> {
  const name = input.name.trim();
  if (!name || name.length > 120) {
    throw new HttpError(
      400,
      "INVALID_INPUT",
      "API key name must be between 1 and 120 characters.",
    );
  }

  const scopes = validatePatScopes(input.scopes);

  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    if (
      !(input.expiresAt instanceof Date) ||
      Number.isNaN(input.expiresAt.getTime()) ||
      input.expiresAt.getTime() <= Date.now()
    ) {
      throw new HttpError(
        400,
        "INVALID_EXPIRY",
        "API key expiration timestamp must be in the future.",
      );
    }
  }

  const { token, keyPrefix, keyHashSha256 } = generatePatToken();
  const id = `pat_${randomUUID().replace(/-/g, "")}`;

  const inserted = await db.transaction(async (tx) => {
    await assertActiveOwnerTx(tx, input.workspaceId, input.userId);

    const [created] = await tx
      .insert(agentApiKeys)
      .values({
        id,
        workspaceId: input.workspaceId,
        userId: input.userId,
        name,
        keyPrefix,
        keyHashSha256,
        scopesJson: scopes,
        expiresAt: input.expiresAt ?? null,
        revokedAt: null,
        lastUsedAt: null,
        createdAt: new Date(),
      })
      .returning();

    if (!created) {
      throw new HttpError(500, "INTERNAL_ERROR", "Failed to create API key.");
    }
    return created;
  });

  return {
    apiKey: toMetadata(inserted),
    token,
  };
}

export async function listAgentPats(
  db: AppDb,
  workspaceId: string,
): Promise<AgentApiKeyMetadata[]> {
  const rows = await db
    .select()
    .from(agentApiKeys)
    .where(eq(agentApiKeys.workspaceId, workspaceId))
    .orderBy(desc(agentApiKeys.createdAt));

  return rows.map(toMetadata);
}

export async function revokeAgentPat(
  db: AppDb,
  workspaceId: string,
  keyId: string,
  actorUserId: string,
): Promise<AgentApiKeyMetadata | null> {
  return db.transaction(async (tx) => {
    await assertActiveOwnerTx(tx, workspaceId, actorUserId);

    const [updated] = await tx
      .update(agentApiKeys)
      .set({
        revokedAt: sql`COALESCE(${agentApiKeys.revokedAt}, clock_timestamp())`,
      })
      .where(
        and(
          eq(agentApiKeys.id, keyId),
          eq(agentApiKeys.workspaceId, workspaceId),
        ),
      )
      .returning();

    return updated ? toMetadata(updated) : null;
  });
}

/**
 * Live PAT verification on every authenticated request:
 * - Requires `prc_pat_` prefix
 * - Matches `sha256(token)` in `agent_api_keys`
 * - Enforces `revoked_at IS NULL` and `(expires_at IS NULL OR expires_at > clock_timestamp())`
 * - Enforces live `workspace_members` row with `status = 'active'` for `(workspace_id, user_id)`
 * - Prevents demoted `viewer` members from exercising write scopes (`agent:draft`,
 *   `agent:write_unlocked_tarif`) via a previously minted PAT
 * - Safely updates `last_used_at` without breaking read-only DB failures
 */
export async function verifyAgentPat(
  db: AppDb,
  rawToken: string,
): Promise<VerifiedAgentPat | null> {
  const token = rawToken.trim();
  if (!token.startsWith(PAT_PREFIX) || token.length < PAT_PREFIX.length + 16) {
    return null;
  }

  const keyHash = hashTokenSha256(token);

  const [row] = await db
    .select({
      apiKeyId: agentApiKeys.id,
      apiKeyPrefix: agentApiKeys.keyPrefix,
      workspaceId: agentApiKeys.workspaceId,
      userId: agentApiKeys.userId,
      scopesJson: agentApiKeys.scopesJson,
      memberRole: workspaceMembers.role,
    })
    .from(agentApiKeys)
    .innerJoin(
      workspaceMembers,
      and(
        eq(workspaceMembers.workspaceId, agentApiKeys.workspaceId),
        eq(workspaceMembers.userId, agentApiKeys.userId),
      ),
    )
    .where(
      and(
        eq(agentApiKeys.keyHashSha256, keyHash),
        isNull(agentApiKeys.revokedAt),
        or(
          isNull(agentApiKeys.expiresAt),
          gt(agentApiKeys.expiresAt, sql`clock_timestamp()`),
        ),
        eq(workspaceMembers.status, "active"),
      ),
    )
    .limit(1);

  if (!row) {
    return null;
  }

  if (
    row.memberRole !== "owner" &&
    row.memberRole !== "editor" &&
    row.memberRole !== "viewer"
  ) {
    return null;
  }

  const storedScopes = parseStoredScopes(row.scopesJson);
  // Least-privilege live demotion guard: a demoted viewer cannot retain write PAT scopes.
  const effectiveScopes =
    row.memberRole === "viewer"
      ? storedScopes.filter((s) => s === "agent:read")
      : storedScopes;

  if (effectiveScopes.length === 0) {
    return null;
  }

  try {
    await db
      .update(agentApiKeys)
      .set({ lastUsedAt: new Date() })
      .where(
        and(eq(agentApiKeys.id, row.apiKeyId), isNull(agentApiKeys.revokedAt)),
      );
  } catch {
    // Best-effort telemetry update; never break authenticated reads on read-only DB errors.
  }

  return {
    apiKeyId: row.apiKeyId,
    apiKeyPrefix: row.apiKeyPrefix,
    workspaceId: row.workspaceId,
    userId: row.userId,
    role: row.memberRole,
    scopes: effectiveScopes,
  };
}
