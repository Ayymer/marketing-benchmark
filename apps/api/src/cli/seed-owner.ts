import { randomUUID } from "node:crypto";
import { type AppDb, createAppDb, createPgPool } from "@perca/core/db";
import {
  authAccount,
  authSession,
  authUser,
  workspaceMembers,
  workspaces,
} from "@perca/core/db/schema";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { and, eq, sql } from "drizzle-orm";
import { canUseLocalDevFallbacks } from "../auth/index.js";
import { normalizeEmail } from "../auth/invites.js";
import { resolveDatabaseUrl } from "../runtime/database-url.js";
import { isDirectExecution } from "../runtime/entrypoint.js";

/**
 * Aligned with `@perca/core`'s SQLite-to-Postgres migration CLI default workspace ID (`"default"`).
 */
export const DEFAULT_SEED_WORKSPACE_ID = "default";
export const DEFAULT_SEED_WORKSPACE_SLUG = "default";
export const DEFAULT_SEED_WORKSPACE_NAME = "Default Workspace";
export const DEFAULT_SEED_OWNER_EMAIL = "owner@perca.local";
export const DEFAULT_SEED_OWNER_NAME = "Perca Owner";
const DEFAULT_DEV_OWNER_PASSWORD = "perca-dev-owner-password";

export interface SeedOwnerOptions {
  workspaceId?: string;
  workspaceSlug?: string;
  workspaceName?: string;
  email?: string;
  password?: string;
  name?: string;
  /** Optional database URL used to enforce loopback restriction for dev fallback password. */
  databaseUrl?: string;
  /**
   * Explicit trusted account binding when intentionally promoting an ALREADY-VERIFIED
   * existing `auth_user` to owner of a different workspace without matching password proof.
   */
  trustExistingUserId?: string;
  /**
   * When true, updates the existing credential account password hash on re-run and
   * revokes existing `auth_session` rows for that user under lock.
   */
  resetPassword?: boolean;
}

export interface SeedOwnerResult {
  workspace: {
    id: string;
    slug: string;
    name: string;
    created: boolean;
  };
  user: {
    id: string;
    email: string;
    name: string;
    created: boolean;
  };
  membership: {
    id: string;
    workspaceId: string;
    userId: string;
    role: "owner";
    status: "active";
    created: boolean;
  };
}

function readOptionalNonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function seedOwner(
  db: AppDb,
  options: SeedOwnerOptions = {},
): Promise<SeedOwnerResult> {
  const explicitWorkspaceId =
    readOptionalNonEmpty(options.workspaceId) ??
    readOptionalNonEmpty(process.env.PERCA_OWNER_WORKSPACE_ID);
  const explicitWorkspaceSlug =
    readOptionalNonEmpty(options.workspaceSlug)?.toLowerCase() ??
    readOptionalNonEmpty(process.env.PERCA_OWNER_WORKSPACE_SLUG)?.toLowerCase();

  // When neither identifier is supplied, the migration default ID ("default") is
  // authoritative — an existing non-default workspace that happens to hold slug
  // "default" MUST NOT be hijacked.
  const isSlugOnlyLookup =
    explicitWorkspaceSlug !== undefined && explicitWorkspaceId === undefined;
  const workspaceId =
    explicitWorkspaceId ?? explicitWorkspaceSlug ?? DEFAULT_SEED_WORKSPACE_ID;
  const workspaceSlug =
    explicitWorkspaceSlug ??
    explicitWorkspaceId?.toLowerCase() ??
    DEFAULT_SEED_WORKSPACE_SLUG;
  const workspaceName = (
    options.workspaceName ??
    process.env.PERCA_OWNER_WORKSPACE_NAME ??
    (workspaceId === DEFAULT_SEED_WORKSPACE_ID
      ? DEFAULT_SEED_WORKSPACE_NAME
      : workspaceId)
  ).trim();
  const email = normalizeEmail(
    options.email ?? process.env.PERCA_OWNER_EMAIL ?? DEFAULT_SEED_OWNER_EMAIL,
  );
  const name = (
    options.name ??
    process.env.PERCA_OWNER_NAME ??
    DEFAULT_SEED_OWNER_NAME
  ).trim();

  const explicitPassword = options.password ?? process.env.PERCA_OWNER_PASSWORD;

  if (!explicitPassword) {
    if (
      !canUseLocalDevFallbacks({
        nodeEnv: process.env.NODE_ENV,
        databaseUrl: options.databaseUrl,
        db,
      })
    ) {
      throw new Error(
        "PERCA_OWNER_PASSWORD must be explicitly provided unless NODE_ENV is 'development' or 'test' with a known loopback database destination.",
      );
    }
  }

  const password = explicitPassword ?? DEFAULT_DEV_OWNER_PASSWORD;

  if (!workspaceId || !workspaceSlug || !workspaceName) {
    throw new Error("Workspace id, slug, and name must be non-empty.");
  }
  if (!email.includes("@")) {
    throw new Error("Owner email must be a valid email address.");
  }
  if (!name) {
    throw new Error("Owner name must be non-empty.");
  }
  if (password.length < 8 || password.length > 128) {
    throw new Error("Owner password must be between 8 and 128 characters.");
  }
  if (/change_me/i.test(password)) {
    throw new Error(
      "Refusing to seed owner with a placeholder password containing 'CHANGE_ME'. Generate a unique secret password first.",
    );
  }

  const passwordHash = await hashPassword(password);

  return db.transaction(async (tx) => {
    const now = new Date();

    // 1. Resolve workspace strictly by authoritative id/slug; fail closed on ANY conflict.
    const [existingById] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("update");

    const [existingBySlug] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.slug, workspaceSlug))
      .for("update");

    if (
      existingById &&
      existingBySlug &&
      existingById.id !== existingBySlug.id
    ) {
      throw new Error(
        `Workspace conflict: id "${workspaceId}" and slug "${workspaceSlug}" refer to different existing workspaces.`,
      );
    }

    if (
      existingById &&
      explicitWorkspaceSlug !== undefined &&
      existingById.slug !== workspaceSlug
    ) {
      throw new Error(
        `Workspace conflict: workspace id "${workspaceId}" already exists with slug "${existingById.slug}", which conflicts with requested slug "${workspaceSlug}".`,
      );
    }

    if (
      existingBySlug &&
      !isSlugOnlyLookup &&
      existingBySlug.id !== workspaceId
    ) {
      throw new Error(
        `Workspace conflict: workspace slug "${workspaceSlug}" already exists with id "${existingBySlug.id}", which conflicts with authoritative workspace id "${workspaceId}".`,
      );
    }

    let wsRow = isSlugOnlyLookup ? existingBySlug : existingById;
    let workspaceCreated = false;
    if (!wsRow) {
      const [insertedWs] = await tx
        .insert(workspaces)
        .values({
          id: workspaceId,
          slug: workspaceSlug,
          name: workspaceName,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!insertedWs) {
        throw new Error("Failed to insert workspace row.");
      }
      wsRow = insertedWs;
      workspaceCreated = true;
    }

    // 2. Resolve or create Better Auth owner user + credential account.
    const [existingUser] = await tx
      .select()
      .from(authUser)
      .where(sql`lower(${authUser.email}) = ${email}`)
      .for("update");

    let userRow = existingUser;
    let userCreated = false;
    if (!userRow) {
      const newUserId = `usr_${randomUUID().replace(/-/g, "")}`;
      const [insertedUser] = await tx
        .insert(authUser)
        .values({
          id: newUserId,
          name,
          email,
          // Operator-seeded owner account is trusted/verified on initial creation.
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!insertedUser) {
        throw new Error("Failed to insert auth_user row.");
      }
      userRow = insertedUser;
      userCreated = true;
    } else {
      // Security (P0.2): Prevent invite-squatted / unverified accounts from being
      // silently promoted to owner of another workspace with attacker credentials/sessions.
      if (!userRow.emailVerified) {
        throw new Error(
          `Refusing to grant owner privileges to unverified account "${email}" (userId=${userRow.id}). Verify mailbox control before binding this account as workspace owner.`,
        );
      }

      const [existingMemberInTarget] = await tx
        .select()
        .from(workspaceMembers)
        .where(
          and(
            eq(workspaceMembers.workspaceId, wsRow.id),
            eq(workspaceMembers.userId, userRow.id),
          ),
        )
        .for("update");

      const isExistingTargetOwner =
        existingMemberInTarget?.role === "owner" &&
        existingMemberInTarget.status === "active";

      if (!isExistingTargetOwner) {
        // Promoting an existing verified user into a new workspace requires either
        // explicit trusted account binding (trustExistingUserId) OR matching password proof.
        const explicitTrustMatches =
          options.trustExistingUserId !== undefined &&
          options.trustExistingUserId === userRow.id;

        if (!explicitTrustMatches) {
          const [credAccount] = await tx
            .select()
            .from(authAccount)
            .where(
              and(
                eq(authAccount.userId, userRow.id),
                eq(authAccount.providerId, "credential"),
              ),
            )
            .for("update");

          const passwordMatches = credAccount?.password
            ? await verifyPassword({
                hash: credAccount.password,
                password,
              })
            : false;

          if (!passwordMatches) {
            throw new Error(
              `Refusing to bind existing account "${email}" as owner of workspace "${wsRow.id}" without matching credential proof or explicit trustExistingUserId.`,
            );
          }
        }
      }
    }

    // Lock the credential account FOR UPDATE so concurrent sign-in session issuance
    // (`FOR SHARE` in Better Auth's session create hooks) strictly serializes with rotation.
    const [existingAccount] = await tx
      .select()
      .from(authAccount)
      .where(
        and(
          eq(authAccount.userId, userRow.id),
          eq(authAccount.providerId, "credential"),
        ),
      )
      .for("update");

    if (!existingAccount) {
      await tx.insert(authAccount).values({
        id: `acc_${randomUUID().replace(/-/g, "")}`,
        accountId: userRow.id,
        providerId: "credential",
        userId: userRow.id,
        password: passwordHash,
        createdAt: now,
        updatedAt: now,
      });
    } else if (options.resetPassword) {
      await tx
        .update(authAccount)
        .set({ password: passwordHash, updatedAt: sql`clock_timestamp()` })
        .where(eq(authAccount.id, existingAccount.id));
      // Revoke all existing sessions under the locked credential account.
      await tx.delete(authSession).where(eq(authSession.userId, userRow.id));
    }

    // 3. Idempotently ensure active owner membership exists.
    const [existingMember] = await tx
      .select()
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, wsRow.id),
          eq(workspaceMembers.userId, userRow.id),
        ),
      )
      .for("update");

    let memberRow = existingMember;
    let membershipCreated = false;
    if (!memberRow) {
      const [insertedMember] = await tx
        .insert(workspaceMembers)
        .values({
          id: `mem_${randomUUID().replace(/-/g, "")}`,
          workspaceId: wsRow.id,
          userId: userRow.id,
          role: "owner",
          status: "active",
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!insertedMember) {
        throw new Error("Failed to insert workspace_members row.");
      }
      memberRow = insertedMember;
      membershipCreated = true;
    } else if (memberRow.role !== "owner" || memberRow.status !== "active") {
      const [updatedMember] = await tx
        .update(workspaceMembers)
        .set({
          role: "owner",
          status: "active",
          updatedAt: now,
        })
        .where(eq(workspaceMembers.id, memberRow.id))
        .returning();
      if (updatedMember) {
        memberRow = updatedMember;
      }
    }

    return {
      workspace: {
        id: wsRow.id,
        slug: wsRow.slug,
        name: wsRow.name,
        created: workspaceCreated,
      },
      user: {
        id: userRow.id,
        email: userRow.email,
        name: userRow.name,
        created: userCreated,
      },
      membership: {
        id: memberRow.id,
        workspaceId: memberRow.workspaceId,
        userId: memberRow.userId,
        role: "owner",
        status: "active",
        created: membershipCreated,
      },
    };
  });
}

async function runCli(): Promise<void> {
  const databaseUrl = resolveDatabaseUrl();

  const pool = createPgPool({
    connectionString: databaseUrl,
    max: 2,
    application_name: "perca_seed_owner",
  });

  try {
    const db = createAppDb(pool);
    const result = await seedOwner(db, { databaseUrl });
    console.log(
      JSON.stringify(
        {
          ok: true,
          workspace: result.workspace,
          user: result.user,
          membership: result.membership,
        },
        null,
        2,
      ),
    );
  } finally {
    await pool.end();
  }
}

if (isDirectExecution(import.meta.url)) {
  runCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[seed-owner] failed: ${message}`);
    process.exitCode = 1;
  });
}
