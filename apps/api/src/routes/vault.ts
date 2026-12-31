import type { AppDb } from "@perca/core/db";
import {
  deleteConnectorSecret,
  getVaultStatus,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
  upsertConnectorSecret,
  VaultError,
  type VaultKeyProviderOptions,
  VaultUnavailableError,
} from "@perca/core/vault";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireCapability, requireOwner } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface VaultRouteDeps {
  getDb?: () => AppDb;
  vaultOptions?: VaultKeyProviderOptions;
}

const upsertSecretSchema = z.object({
  secretKey: z.string().default(TREG_SECRET_KEY),
  provider: z.string().default(TREG_PROVIDER),
  token: z.string().trim().min(8, "Token must be at least 8 characters"),
});

function toStatus(status: number): ContentfulStatusCode {
  if (status >= 400 && status <= 599) {
    return status as ContentfulStatusCode;
  }
  return 500;
}

export function createVaultRouter(deps: VaultRouteDeps = {}) {
  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  return new Hono<AppEnv>()
    .get(
      "/",
      requireOwner(),
      requireCapability("settings:vault"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const status = await getVaultStatus(
          db,
          principal.workspaceId,
          deps.vaultOptions,
        );
        return c.json(status, 200);
      },
    )
    .put(
      "/",
      requireOwner(),
      requireCapability("settings:vault"),
      validateRequest("json", upsertSecretSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const body = c.req.valid("json");

        if (body.secretKey !== TREG_SECRET_KEY) {
          throw new HttpError(
            400,
            "UNSUPPORTED_SECRET_KEY",
            `Unsupported secret key "${body.secretKey}".`,
          );
        }

        try {
          const summary = await upsertConnectorSecret(
            db,
            principal.workspaceId,
            {
              secretKey: body.secretKey,
              provider: TREG_PROVIDER,
              token: body.token,
            },
            deps.vaultOptions,
          );
          // Strictly return safe metadata ONLY — never plaintext or ciphertext
          return c.json({ secret: summary }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (err instanceof VaultUnavailableError) {
            throw new HttpError(503, err.code, err.message);
          }
          if (err instanceof VaultError) {
            throw new HttpError(
              toStatus(err.httpStatus),
              err.code,
              err.message,
            );
          }
          throw new HttpError(
            400,
            "VAULT_ERROR",
            err instanceof Error ? err.message : "Failed to save secret.",
          );
        }
      },
    )
    .delete(
      "/",
      requireOwner(),
      requireCapability("settings:vault"),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const secretKey = c.req.query("secretKey") || TREG_SECRET_KEY;

        const result = await deleteConnectorSecret(
          db,
          principal.workspaceId,
          secretKey,
        );
        return c.json({ deleted: result.removed, secretKey }, 200);
      },
    );
}
