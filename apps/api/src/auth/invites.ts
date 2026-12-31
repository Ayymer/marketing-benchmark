import { randomBytes, randomUUID } from "node:crypto";
import type { AppDb } from "@perca/core/db";
import { isPgUniqueViolation, toCanonicalUtcMsIso } from "@perca/core/db";
import {
  authAccount,
  authUser,
  workspaceInvites,
  workspaceMembers,
} from "@perca/core/db/schema";
import { hashPassword } from "better-auth/crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { HttpError } from "../http/errors.js";
import { assertActiveOwnerTx, hashTokenSha256 } from "./pat.js";

export const INVITE_ROLES = ["editor", "viewer"] as const;
export type InviteRole = (typeof INVITE_ROLES)[number];

/**
 * Rev 2.1 §5.3.3 strictly caps invitation lifetime at 72 hours.
 */
export const DEFAULT_INVITE_TTL_HOURS = 72;
export const MIN_INVITE_TTL_HOURS = 1;
export const MAX_INVITE_TTL_HOURS = 72;
const INVITE_TOKEN_PREFIX = "prc_inv_";

export type InviteStatus = "pending" | "accepted" | "revoked" | "expired";

export interface WorkspaceInviteMetadata {
  id: string;
  workspaceId: string;
  email: string;
  role: "owner" | "editor" | "viewer";
  invitedByUserId: string | null;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  status: InviteStatus;
}

export interface CreateWorkspaceInviteInput {
  workspaceId: string;
  invitedByUserId: string;
  email: string;
  role: InviteRole;
  expiresInHours?: number;
  appBaseUrl?: string;
}

export interface CreateWorkspaceInviteResult {
  invite: WorkspaceInviteMetadata;
  token: string;
  inviteUrl: string;
}

export interface AuthenticatedInviteAcceptor {
  userId: string;
  email: string;
}

export interface AcceptWorkspaceInviteInput {
  token: string;
  email: string;
  password?: string;
  name?: string;
  /**
   * Verified Better Auth session user when an already-registered user accepts
   * an invitation into an additional workspace. Eliminates password-guessing
   * oracles on the public invite endpoint.
   */
  authenticatedUser?: AuthenticatedInviteAcceptor | null;
  /**
   * Optional hook invoked ONLY after `token` matches a real `workspace_invites`
   * row, so per-invite/recipient rate limits are never charged by arbitrary
   * invalid tokens targeting a known email address.
   */
  onMatchedInvite?: (invite: {
    id: string;
    email: string;
    workspaceId: string;
  }) => void;
}

export interface AcceptWorkspaceInviteResult {
  user: {
    id: string;
    name: string;
    email: string;
  };
  membership: {
    id: string;
    workspaceId: string;
    userId: string;
    role: "owner" | "editor" | "viewer";
    status: "active";
  };
  invite: {
    id: string;
    workspaceId: string;
    acceptedAt: string;
  };
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

function computeInviteStatus(
  row: typeof workspaceInvites.$inferSelect,
  nowMs = Date.now(),
): InviteStatus {
  if (row.acceptedAt) return "accepted";
  if (row.revokedAt) return "revoked";
  if (row.expiresAt.getTime() <= nowMs) return "expired";
  return "pending";
}

function toInviteMetadata(
  row: typeof workspaceInvites.$inferSelect,
): WorkspaceInviteMetadata {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    email: row.email,
    role: row.role as "owner" | "editor" | "viewer",
    invitedByUserId: row.invitedByUserId,
    expiresAt: toCanonicalUtcMsIso(row.expiresAt),
    acceptedAt: row.acceptedAt ? toCanonicalUtcMsIso(row.acceptedAt) : null,
    revokedAt: row.revokedAt ? toCanonicalUtcMsIso(row.revokedAt) : null,
    createdAt: toCanonicalUtcMsIso(row.createdAt),
    status: computeInviteStatus(row),
  };
}

export async function createWorkspaceInvite(
  db: AppDb,
  input: CreateWorkspaceInviteInput,
): Promise<CreateWorkspaceInviteResult> {
  const email = normalizeEmail(input.email);
  if (!email.includes("@")) {
    throw new HttpError(
      400,
      "INVALID_EMAIL",
      "A valid email address is required.",
    );
  }

  if (input.role !== "editor" && input.role !== "viewer") {
    throw new HttpError(
      400,
      "INVALID_ROLE",
      'Invite role must be "editor" or "viewer".',
    );
  }

  const ttlHours = input.expiresInHours ?? DEFAULT_INVITE_TTL_HOURS;
  if (
    !Number.isInteger(ttlHours) ||
    ttlHours < MIN_INVITE_TTL_HOURS ||
    ttlHours > MAX_INVITE_TTL_HOURS
  ) {
    throw new HttpError(
      400,
      "INVALID_EXPIRY",
      `Invite expiration must be an integer between ${MIN_INVITE_TTL_HOURS} and ${MAX_INVITE_TTL_HOURS} hours.`,
    );
  }

  const token = `${INVITE_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const tokenHashSha256 = hashTokenSha256(token);
  const id = `inv_${randomUUID().replace(/-/g, "")}`;

  const inserted = await db.transaction(async (tx) => {
    await assertActiveOwnerTx(tx, input.workspaceId, input.invitedByUserId);

    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlHours * 3_600_000);

    const [created] = await tx
      .insert(workspaceInvites)
      .values({
        id,
        workspaceId: input.workspaceId,
        email,
        role: input.role,
        tokenHashSha256,
        invitedByUserId: input.invitedByUserId,
        expiresAt,
        acceptedAt: null,
        revokedAt: null,
        createdAt: now,
      })
      .returning();

    if (!created) {
      throw new HttpError(
        500,
        "INTERNAL_ERROR",
        "Failed to create workspace invite.",
      );
    }
    return created;
  });

  const baseUrl = (
    input.appBaseUrl ??
    process.env.APP_URL ??
    process.env.BETTER_AUTH_URL ??
    "http://127.0.0.1:3001"
  )
    .trim()
    .replace(/\/+$/, "");

  return {
    invite: toInviteMetadata(inserted),
    token,
    inviteUrl: `${baseUrl}/invite/${encodeURIComponent(token)}`,
  };
}

export async function listWorkspaceInvites(
  db: AppDb,
  workspaceId: string,
): Promise<WorkspaceInviteMetadata[]> {
  const rows = await db
    .select()
    .from(workspaceInvites)
    .where(eq(workspaceInvites.workspaceId, workspaceId))
    .orderBy(desc(workspaceInvites.createdAt));

  return rows.map(toInviteMetadata);
}

export async function revokeWorkspaceInvite(
  db: AppDb,
  workspaceId: string,
  inviteId: string,
  actorUserId: string,
): Promise<WorkspaceInviteMetadata | null> {
  return db.transaction(async (tx) => {
    await assertActiveOwnerTx(tx, workspaceId, actorUserId);

    const [existing] = await tx
      .select()
      .from(workspaceInvites)
      .where(
        and(
          eq(workspaceInvites.id, inviteId),
          eq(workspaceInvites.workspaceId, workspaceId),
        ),
      )
      .for("update");

    if (!existing) {
      return null;
    }

    if (existing.acceptedAt) {
      throw new HttpError(
        409,
        "INVITE_ALREADY_ACCEPTED",
        "Cannot revoke an invitation that has already been accepted.",
      );
    }

    const [updated] = await tx
      .update(workspaceInvites)
      .set({
        revokedAt: sql`COALESCE(${workspaceInvites.revokedAt}, clock_timestamp())`,
      })
      .where(
        and(
          eq(workspaceInvites.id, inviteId),
          eq(workspaceInvites.workspaceId, workspaceId),
          isNull(workspaceInvites.acceptedAt),
        ),
      )
      .returning();

    return updated ? toInviteMetadata(updated) : toInviteMetadata(existing);
  });
}

function assertInviteClaimable(
  invite: typeof workspaceInvites.$inferSelect,
  isExpired: boolean,
  normalizedEmail: string,
): void {
  if (invite.revokedAt !== null) {
    throw new HttpError(
      400,
      "INVITE_REVOKED",
      "This invitation has been revoked.",
    );
  }

  if (invite.acceptedAt !== null) {
    throw new HttpError(
      409,
      "INVITE_ALREADY_ACCEPTED",
      "This invitation has already been accepted.",
    );
  }

  if (isExpired) {
    throw new HttpError(400, "INVITE_EXPIRED", "This invitation has expired.");
  }

  if (normalizeEmail(invite.email) !== normalizedEmail) {
    throw new HttpError(
      400,
      "INVITE_EMAIL_MISMATCH",
      "Email address does not match the invitation.",
    );
  }
}

/**
 * Atomically validates and consumes a single-use workspace invite inside one
 * Postgres transaction:
 * - Cheaply rejects nonexistent/revoked/expired/mismatched tokens BEFORE running
 *   scrypt `hashPassword()` (prevents CPU DoS on invalid tokens).
 * - Requires verified Better Auth session proof when an account already exists
 *   for the invited email (eliminates public password-guessing oracles).
 * - Uses `SELECT ... FOR UPDATE` + post-lock `clock_timestamp()` conditional claim
 *   so lock waits that cross `expires_at` fail closed with `400 INVITE_EXPIRED`.
 * - Sets `emailVerified: false` on newly created invite accounts because an
 *   inviter-returned token proves invite possession, not mailbox verification.
 */
export async function acceptWorkspaceInvite(
  db: AppDb,
  input: AcceptWorkspaceInviteInput,
): Promise<AcceptWorkspaceInviteResult> {
  const rawToken = input.token.trim();
  const normalizedEmail = normalizeEmail(input.email);
  const name = input.name?.trim() ?? "";
  const password = input.password;

  if (!rawToken) {
    throw new HttpError(400, "INVALID_INVITE", "Invitation token is required.");
  }
  if (!normalizedEmail.includes("@")) {
    throw new HttpError(
      400,
      "INVALID_EMAIL",
      "A valid email address is required.",
    );
  }

  const tokenHash = hashTokenSha256(rawToken);

  // 1. Cheap unlocked pre-check BEFORE scrypt hashing to reject invalid/unusable tokens cheaply.
  const [precheckInvite] = await db
    .select({
      invite: workspaceInvites,
      isExpired: sql<boolean>`${workspaceInvites.expiresAt} <= clock_timestamp()`,
    })
    .from(workspaceInvites)
    .where(eq(workspaceInvites.tokenHashSha256, tokenHash))
    .limit(1);

  if (!precheckInvite) {
    throw new HttpError(
      400,
      "INVALID_INVITE",
      "Invalid or unknown invitation token.",
    );
  }

  // Charge per-invite/recipient rate limit ONLY after matching a real invite token.
  input.onMatchedInvite?.({
    id: precheckInvite.invite.id,
    email: precheckInvite.invite.email,
    workspaceId: precheckInvite.invite.workspaceId,
  });

  assertInviteClaimable(
    precheckInvite.invite,
    precheckInvite.isExpired,
    normalizedEmail,
  );

  // Pre-check whether an account already exists so we avoid scrypt when session proof is required.
  const [precheckUser] = await db
    .select({ id: authUser.id, email: authUser.email })
    .from(authUser)
    .where(sql`lower(${authUser.email}) = ${normalizedEmail}`)
    .limit(1);

  let passwordHash: string | null = null;
  if (precheckUser) {
    if (!input.authenticatedUser) {
      throw new HttpError(
        409,
        "ACCOUNT_EXISTS_SIGN_IN_REQUIRED",
        "An account with this email already exists. Sign in first and accept this invitation while authenticated.",
      );
    }
    if (
      input.authenticatedUser.userId !== precheckUser.id ||
      normalizeEmail(input.authenticatedUser.email) !== normalizedEmail
    ) {
      throw new HttpError(
        403,
        "INVITE_SESSION_MISMATCH",
        "Signed-in account does not match the invited email address.",
      );
    }
  } else {
    if (!name || name.length > 120) {
      throw new HttpError(
        400,
        "INVALID_INPUT",
        "Name must be between 1 and 120 characters.",
      );
    }
    if (!password || password.length < 8 || password.length > 128) {
      throw new HttpError(
        400,
        "INVALID_PASSWORD",
        "Password must be between 8 and 128 characters.",
      );
    }
    // Pre-compute scrypt hash outside the DB transaction AFTER cheap token validation passes.
    passwordHash = await hashPassword(password);
  }

  try {
    return await db.transaction(async (tx) => {
      // 2. Lock the invite row exclusively to serialize concurrent acceptance attempts.
      const [lockedInvite] = await tx
        .select()
        .from(workspaceInvites)
        .where(eq(workspaceInvites.tokenHashSha256, tokenHash))
        .for("update");

      if (!lockedInvite) {
        throw new HttpError(
          400,
          "INVALID_INVITE",
          "Invalid or unknown invitation token.",
        );
      }

      // 3. Evaluate ACTUAL wall-clock time AFTER acquiring the FOR UPDATE lock.
      //    (PostgreSQL NOW() is fixed at BEGIN and would miss expiry crossed during lock wait.)
      const [clockRow] = await tx
        .select({
          isExpired: sql<boolean>`${workspaceInvites.expiresAt} <= clock_timestamp()`,
        })
        .from(workspaceInvites)
        .where(eq(workspaceInvites.id, lockedInvite.id));
      const isExpiredAtClaim = Boolean(clockRow?.isExpired);

      assertInviteClaimable(lockedInvite, isExpiredAtClaim, normalizedEmail);

      // 4. Atomically claim the invite using live clock_timestamp() for both guard and accepted_at.
      const [claimedInvite] = await tx
        .update(workspaceInvites)
        .set({ acceptedAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(workspaceInvites.id, lockedInvite.id),
            isNull(workspaceInvites.acceptedAt),
            isNull(workspaceInvites.revokedAt),
            sql`${workspaceInvites.expiresAt} > clock_timestamp()`,
          ),
        )
        .returning();

      if (!claimedInvite?.acceptedAt) {
        // Re-check clock to distinguish expiry crossed right at claim from concurrent acceptance.
        const [postCheck] = await tx
          .select({
            isExpired: sql<boolean>`${workspaceInvites.expiresAt} <= clock_timestamp()`,
          })
          .from(workspaceInvites)
          .where(eq(workspaceInvites.id, lockedInvite.id));
        if (postCheck?.isExpired) {
          throw new HttpError(
            400,
            "INVITE_EXPIRED",
            "This invitation has expired.",
          );
        }
        throw new HttpError(
          409,
          "INVITE_ALREADY_ACCEPTED",
          "This invitation is no longer available for acceptance.",
        );
      }

      const claimTime = claimedInvite.acceptedAt;

      // 5. Resolve or create Better Auth user + credential account under row lock.
      const [existingUser] = await tx
        .select()
        .from(authUser)
        .where(sql`lower(${authUser.email}) = ${normalizedEmail}`)
        .for("update");

      let userId: string;
      let userName: string;
      let userEmail: string;

      if (existingUser) {
        // Require verified Better Auth session ownership (zero password-guessing oracle).
        if (!input.authenticatedUser) {
          throw new HttpError(
            409,
            "ACCOUNT_EXISTS_SIGN_IN_REQUIRED",
            "An account with this email already exists. Sign in first and accept this invitation while authenticated.",
          );
        }
        if (
          input.authenticatedUser.userId !== existingUser.id ||
          normalizeEmail(input.authenticatedUser.email) !== normalizedEmail
        ) {
          throw new HttpError(
            403,
            "INVITE_SESSION_MISMATCH",
            "Signed-in account does not match the invited email address.",
          );
        }

        const [existingMember] = await tx
          .select()
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, lockedInvite.workspaceId),
              eq(workspaceMembers.userId, existingUser.id),
            ),
          )
          .limit(1);

        if (existingMember) {
          throw new HttpError(
            409,
            "ALREADY_WORKSPACE_MEMBER",
            "This user already has a membership record for this workspace.",
          );
        }

        userId = existingUser.id;
        userName = existingUser.name;
        userEmail = existingUser.email;
      } else {
        if (!passwordHash) {
          if (!name || name.length > 120) {
            throw new HttpError(
              400,
              "INVALID_INPUT",
              "Name must be between 1 and 120 characters.",
            );
          }
          if (!password || password.length < 8 || password.length > 128) {
            throw new HttpError(
              400,
              "INVALID_PASSWORD",
              "Password must be between 8 and 128 characters.",
            );
          }
          passwordHash = await hashPassword(password);
        }

        userId = `usr_${randomUUID().replace(/-/g, "")}`;
        userName = name;
        userEmail = normalizedEmail;

        await tx.insert(authUser).values({
          id: userId,
          name: userName,
          email: userEmail,
          // An inviter-returned invite token proves invite possession, NOT mailbox control.
          emailVerified: false,
          image: null,
          createdAt: claimTime,
          updatedAt: claimTime,
        });

        await tx.insert(authAccount).values({
          id: `acc_${randomUUID().replace(/-/g, "")}`,
          accountId: userId,
          providerId: "credential",
          userId,
          password: passwordHash,
          createdAt: claimTime,
          updatedAt: claimTime,
        });
      }

      // 6. Create active workspace membership inside the exact same transaction.
      const membershipId = `mem_${randomUUID().replace(/-/g, "")}`;
      const [member] = await tx
        .insert(workspaceMembers)
        .values({
          id: membershipId,
          workspaceId: lockedInvite.workspaceId,
          userId,
          role: lockedInvite.role,
          status: "active",
          createdAt: claimTime,
          updatedAt: claimTime,
        })
        .returning();

      if (!member) {
        throw new HttpError(
          500,
          "INTERNAL_ERROR",
          "Failed to create workspace membership.",
        );
      }

      return {
        user: {
          id: userId,
          name: userName,
          email: userEmail,
        },
        membership: {
          id: member.id,
          workspaceId: member.workspaceId,
          userId: member.userId,
          role: member.role as "owner" | "editor" | "viewer",
          status: "active",
        },
        invite: {
          id: claimedInvite.id,
          workspaceId: claimedInvite.workspaceId,
          acceptedAt: toCanonicalUtcMsIso(claimedInvite.acceptedAt),
        },
      };
    });
  } catch (err) {
    if (err instanceof HttpError) {
      throw err;
    }
    if (isPgUniqueViolation(err)) {
      throw new HttpError(
        409,
        "USER_ALREADY_EXISTS",
        "Account or workspace membership already exists for this email.",
      );
    }
    throw err;
  }
}
