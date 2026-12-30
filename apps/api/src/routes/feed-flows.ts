import {
  CaptureSecurityError,
  FeedValidationError,
  getProjectFeed,
  listProjectFlows,
  readDecryptedConnectorSecret,
  TREG_SECRET_KEY,
  type VaultKeyProviderOptions,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, requirePrincipal } from "../http/context.js";
import { HttpError } from "../http/errors.js";

export interface FeedFlowsRouteDeps {
  getDb: () => AppDb;
  vaultOptions?: VaultKeyProviderOptions;
}

async function getOptionalActiveSecretsForScrubbing(
  db: AppDb,
  workspaceId: string,
  vaultOptions?: VaultKeyProviderOptions,
): Promise<string[]> {
  try {
    const treg = await readDecryptedConnectorSecret(
      db,
      workspaceId,
      TREG_SECRET_KEY,
      vaultOptions,
    );
    return treg?.plaintext ? [treg.plaintext] : [];
  } catch {
    // Never block feed reads if vault master key is unconfigured
    return [];
  }
}

export function createFeedFlowsRouter(deps: FeedFlowsRouteDeps) {
  return (
    new Hono<AppEnv>()
      // #70 GET /api/projects/:id/feed
      .get(
        "/api/projects/:id/feed",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();

          const brandId = c.req.query("brandId") ?? null;
          const category = c.req.query("category") ?? null;
          const since = c.req.query("since") ?? null;
          const limit = c.req.query("limit") ?? null;

          try {
            const secretsToScrub = await getOptionalActiveSecretsForScrubbing(
              db,
              principal.workspaceId,
              deps.vaultOptions,
            );
            const feed = await getProjectFeed(
              db,
              principal.workspaceId,
              id,
              { brandId, category, since, limit },
              { secretsToScrub },
            );

            if (!feed) {
              throw new HttpError(404, "NOT_FOUND", "Project not found.");
            }

            c.header("Cache-Control", "no-store");
            return c.json(feed, 200);
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err instanceof FeedValidationError) {
              throw new HttpError(
                err.httpStatus as ContentfulStatusCode,
                err.code,
                err.message,
              );
            }
            throw err;
          }
        },
      )
      // #71 GET /api/projects/:id/flows
      .get(
        "/api/projects/:id/flows",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id } = c.req.param();

          const brandId = c.req.query("brandId") || undefined;
          const flowCategory = c.req.query("flowCategory") || undefined;

          try {
            const result = await listProjectFlows(
              db,
              principal.workspaceId,
              id,
              { brandId, flowCategory },
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Project not found.");
            }
            c.header("Cache-Control", "no-store");
            return c.json(result, 200);
          } catch (err) {
            if (err instanceof HttpError) throw err;
            if (err instanceof CaptureSecurityError) {
              throw new HttpError(
                err.httpStatus as ContentfulStatusCode,
                err.code,
                err.message,
              );
            }
            throw new HttpError(
              400,
              "INVALID_INPUT",
              err instanceof Error
                ? err.message
                : "Failed to list project UX flows.",
            );
          }
        },
      )
  );
}
