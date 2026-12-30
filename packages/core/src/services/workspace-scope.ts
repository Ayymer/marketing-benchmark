import { and, eq, exists, sql } from "drizzle-orm";
import type { AppDbOrTx } from "../db/client.js";
import { toCanonicalUtcMsIso } from "../db/jsonb.js";
import { projectBrands, projects } from "../db/schema/index.js";
import { WorkspaceScopeError } from "../ports/index.js";

/**
 * Enforces an explicit non-empty `workspaceId` on every production read/write.
 * Never falls back to an implicit `'default'` workspace.
 */
export function assertWorkspaceId(workspaceId: string): string {
  if (typeof workspaceId !== "string" || workspaceId.trim().length === 0) {
    throw new WorkspaceScopeError(
      "Explicit non-empty workspaceId is required for every domain operation.",
    );
  }
  return workspaceId.trim();
}

export function formatIso(value: Date | string): string {
  return toCanonicalUtcMsIso(value);
}

export function formatNullableIso(
  value: Date | string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  return toCanonicalUtcMsIso(value);
}

export async function getScopedProject(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
): Promise<typeof projects.$inferSelect | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const rows = await db
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.workspaceId, wsId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function getScopedBrand(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<{
  project: typeof projects.$inferSelect;
  brand: typeof projectBrands.$inferSelect;
} | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const rows = await db
    .select({
      project: projects,
      brand: projectBrands,
    })
    .from(projectBrands)
    .innerJoin(projects, eq(projects.id, projectBrands.projectId))
    .where(
      and(
        eq(projectBrands.id, brandId),
        eq(projectBrands.projectId, projectId),
        eq(projects.workspaceId, wsId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Acquires a `FOR UPDATE` row lock strictly on the parent `project_brands` row
 * while enforcing workspace ownership via `EXISTS`, avoiding locking `projects`
 * across sibling brands. Used to serialize brand-scoped writes even when child
 * rows (like `brand_profiles` or `client_pool_estimates`) do not exist yet.
 */
export async function lockScopedBrandForUpdate(
  tx: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<typeof projectBrands.$inferSelect | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const rows = await tx
    .select()
    .from(projectBrands)
    .where(
      and(
        eq(projectBrands.id, brandId),
        eq(projectBrands.projectId, projectId),
        exists(
          tx
            .select({ one: sql`1` })
            .from(projects)
            .where(
              and(
                eq(projects.id, projectBrands.projectId),
                eq(projects.workspaceId, wsId),
              ),
            ),
        ),
      ),
    )
    .for("update")
    .limit(1);
  return rows[0] ?? null;
}
