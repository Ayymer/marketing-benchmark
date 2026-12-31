import {
  createProject,
  deleteProject,
  getBundledPresetById,
  getProjectDetail,
  listProjects,
  redactDeep,
  redactSecretValue,
  renderBattlecardMarkdownExport,
  renderBrandDossierMarkdownExport,
  renderProjectCsvExport,
  renderProjectMarkdownExport,
  sanitizeOutboundString,
  type UrlValidatorPort,
  updateBrandOverrides,
  updateProject,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { connectorSecrets } from "@perca/core/db/schema";
import { SsrfBlockedError, validatePublicUrl } from "@perca/core/net";
import {
  readDecryptedConnectorSecret,
  type VaultKeyProviderOptions,
} from "@perca/core/vault";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, getAppDb, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface ProjectsRouteDeps {
  getDb?: () => AppDb;
  vaultOptions?: VaultKeyProviderOptions;
  urlValidator?: UrlValidatorPort;
}

const createProjectSchema = z.object({
  presetId: z.string().optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(400).optional(),
  country: z.string().min(2).max(4).optional(),
  folderId: z.string().nullable().optional(),
  brands: z
    .array(
      z.object({
        domain: z.string().min(3),
        name: z.string().optional(),
        aliases: z.array(z.string()).optional(),
        entryUrl: z.string().max(500).nullable().optional(),
        hintedOfferPaths: z.array(z.string()).optional(),
      }),
    )
    .min(1)
    .max(6)
    .optional(),
});

const updateProjectSchema = z.object({
  folderId: z.string().nullable().optional(),
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(400).optional(),
});

const adTopicFilterSchema = z
  .object({
    includeKeywords: z.array(z.string().max(80)).max(50).optional(),
    excludeKeywords: z.array(z.string().max(80)).max(50).optional(),
  })
  .strict()
  .nullable()
  .optional();

const brandOverridesSchema = z.object({
  entryUrl: z.string().max(500).nullable().optional(),
  legalEntityId: z.string().max(32).nullable().optional(),
  offerUrls: z.array(z.string().max(1000)).max(5).optional(),
  appleAppId: z.string().max(32).nullable().optional(),
  googlePlayId: z.string().max(120).nullable().optional(),
  metaPageId: z.string().max(1000).nullable().optional(),
  googleAdvertiserDomain: z.string().max(255).nullable().optional(),
  tiktokAdvertiserQuery: z.string().max(160).nullable().optional(),
  linkedinAdvertiserName: z.string().max(160).nullable().optional(),
  adTopicFilter: adTopicFilterSchema,
});

async function getOptionalActiveSecretsForScrubbing(
  db: AppDb,
  workspaceId: string,
  vaultOptions?: VaultKeyProviderOptions,
): Promise<string[]> {
  try {
    const keyRows = await db
      .select({ secretKey: connectorSecrets.secretKey })
      .from(connectorSecrets)
      .where(eq(connectorSecrets.workspaceId, workspaceId));

    if (keyRows.length === 0) return [];

    const secrets: string[] = [];
    for (const row of keyRows) {
      try {
        const decrypted = await readDecryptedConnectorSecret(
          db,
          workspaceId,
          row.secretKey,
          vaultOptions,
        );
        if (decrypted?.plaintext) {
          secrets.push(decrypted.plaintext);
        }
      } catch {
        // Never block export if an individual secret or vault key is unavailable
      }
    }
    return secrets;
  } catch {
    return [];
  }
}

function toSafeSlug(
  input: string,
  fallback: string,
  secretsToScrub: string[] = [],
): string {
  const scrubbed = sanitizeOutboundString(
    redactSecretValue(String(input || ""), secretsToScrub),
  ).replace(/\[REDACTED\]/gi, " ");
  return (
    scrubbed
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || fallback
  );
}

function isSsrfRejectionError(err: unknown): boolean {
  if (err instanceof SsrfBlockedError) return true;
  if (!(err instanceof Error)) return false;
  if (err.name === "SsrfBlockedError") return true;
  return /must point to a public host|only public http:\/\/ or https:\/\/ urls without embedded credentials|loopback and private\/internal domains are not allowed/i.test(
    err.message,
  );
}

export function createProjectsRouter(deps: ProjectsRouteDeps = {}) {
  const resolveDb = (c: { get: (k: "db") => AppDb | undefined }): AppDb =>
    c.get("db") ?? (deps.getDb ? deps.getDb() : getAppDb(c as never));

  const urlValidator: UrlValidatorPort = deps.urlValidator ?? {
    validatePublicUrl: (url: string) => validatePublicUrl(url),
  };

  return new Hono<AppEnv>()
    .get("/", requireCapability("workspace:read"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const projects = await listProjects(db, principal.workspaceId);
      return c.json({ projects }, 200);
    })
    .post(
      "/",
      requireCapability("workspace:write"),
      validateRequest("json", createProjectSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const data = c.req.valid("json");

        try {
          if (data.presetId) {
            const preset = getBundledPresetById(data.presetId);
            if (!preset) {
              throw new HttpError(
                404,
                "PRESET_NOT_FOUND",
                `Preset not found: ${data.presetId}`,
              );
            }
            const created = await createProject(
              db,
              principal.workspaceId,
              {
                name: data.name || preset.label,
                description: data.description || preset.description,
                country: data.country || preset.country,
                presetId: preset.id,
                folderId: data.folderId ?? null,
                brands: preset.brands,
              },
              { urlValidator },
            );
            return c.json(created, 201);
          }

          if (!data.brands || data.brands.length === 0) {
            throw new HttpError(
              400,
              "VALIDATION_ERROR",
              "Provide 1-6 competitor domains or a presetId.",
            );
          }

          const created = await createProject(
            db,
            principal.workspaceId,
            {
              name:
                data.name ||
                `Benchmark (${data.brands.map((b) => b.domain).join(", ")})`,
              description: data.description || "",
              country: data.country || "FR",
              folderId: data.folderId ?? null,
              brands: data.brands,
            },
            { urlValidator },
          );
          return c.json(created, 201);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (isSsrfRejectionError(err)) {
            const reason =
              err instanceof SsrfBlockedError
                ? err.reason
                : err instanceof Error
                  ? err.message
                  : "blocked host";
            throw new HttpError(
              400,
              "SSRF_BLOCKED",
              `URL rejected for security: only public HTTP/HTTPS web addresses without embedded credentials are allowed (${reason}).`,
            );
          }
          throw new HttpError(
            400,
            "BAD_REQUEST",
            err instanceof Error ? err.message : "Failed to create project.",
          );
        }
      },
    )
    .get("/:id", requireCapability("workspace:read"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const id = c.req.param("id");
      const runId = c.req.query("runId") ?? null;
      const compareRunId = c.req.query("compareRunId") ?? null;

      const detail = await getProjectDetail(db, principal.workspaceId, id, {
        runId,
        compareRunId,
      });
      if (!detail) {
        throw new HttpError(404, "NOT_FOUND", "Project not found.");
      }
      return c.json(detail, 200);
    })
    .patch(
      "/:id",
      requireCapability("workspace:write"),
      validateRequest("json", updateProjectSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const id = c.req.param("id");
        const body = c.req.valid("json");
        try {
          const updated = await updateProject(
            db,
            principal.workspaceId,
            id,
            body,
          );
          if (!updated) {
            throw new HttpError(404, "NOT_FOUND", "Project not found.");
          }
          return c.json({ updated: true, id }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(
            400,
            "BAD_REQUEST",
            err instanceof Error ? err.message : "Failed to update project.",
          );
        }
      },
    )
    .delete("/:id", requireCapability("workspace:write"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const id = c.req.param("id");
      const deleted = await deleteProject(db, principal.workspaceId, id);
      if (!deleted) {
        throw new HttpError(404, "NOT_FOUND", "Project not found.");
      }
      return c.json({ deleted: true, id }, 200);
    })
    .patch(
      "/:id/brands/:brandId",
      requireCapability("workspace:write"),
      validateRequest("json", brandOverridesSchema),
      async (c) => {
        const db = resolveDb(c);
        const principal = requirePrincipal(c);
        const id = c.req.param("id");
        const brandId = c.req.param("brandId");
        const body = c.req.valid("json");

        try {
          const updated = await updateBrandOverrides(
            db,
            principal.workspaceId,
            id,
            brandId,
            body,
            { urlValidator },
          );
          if (!updated) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json({ brand: updated }, 200);
        } catch (err) {
          if (err instanceof HttpError) throw err;
          if (isSsrfRejectionError(err)) {
            const reason =
              err instanceof SsrfBlockedError
                ? err.reason
                : err instanceof Error
                  ? err.message
                  : "blocked host";
            throw new HttpError(
              400,
              "SSRF_BLOCKED",
              `URL rejected for security: only public HTTP/HTTPS web addresses without embedded credentials are allowed (${reason}).`,
            );
          }
          throw new HttpError(
            400,
            "BAD_REQUEST",
            err instanceof Error
              ? err.message
              : "Failed to update brand settings.",
          );
        }
      },
    )
    .get("/:id/diff", requireCapability("workspace:read"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const id = c.req.param("id");
      const before = c.req.query("before") ?? null;
      const after = c.req.query("after") ?? null;

      const detail = await getProjectDetail(db, principal.workspaceId, id, {
        runId: after,
        compareRunId: before,
      });
      if (!detail) {
        throw new HttpError(404, "NOT_FOUND", "Project not found.");
      }

      return c.json(
        {
          projectId: detail.project.id,
          beforeRunId: detail.beforeRunId,
          afterRunId: detail.afterRunId,
          messagingDiffs: detail.messagingDiffs,
        },
        200,
      );
    })
    .get("/:id/export", requireCapability("workspace:read"), async (c) => {
      const db = resolveDb(c);
      const principal = requirePrincipal(c);
      const id = c.req.param("id");
      const format = (c.req.query("format") || "json").toLowerCase().trim();
      const runId = c.req.query("runId") ?? null;
      const compareRunId = c.req.query("compareRunId") ?? null;
      const brandId = (c.req.query("brandId") || "").trim();

      const detail = await getProjectDetail(db, principal.workspaceId, id, {
        runId,
        compareRunId,
      });
      if (!detail) {
        throw new HttpError(404, "NOT_FOUND", "Project not found.");
      }

      const secretsToScrub = await getOptionalActiveSecretsForScrubbing(
        db,
        principal.workspaceId,
        deps.vaultOptions,
      );
      const safeSlug = toSafeSlug(
        detail.project.name,
        "benchmark",
        secretsToScrub,
      );

      if (format === "battlecard-md") {
        const result = await renderBattlecardMarkdownExport(
          db,
          principal.workspaceId,
          id,
          {
            detail,
            runId,
            compareRunId,
            secretsToScrub,
          },
        );
        if (!result) {
          throw new HttpError(404, "NOT_FOUND", "Project not found.");
        }
        return new Response(result.markdown, {
          status: 200,
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition": `attachment; filename="${safeSlug}-battlecard.md"`,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }

      if (format === "brand-dossier-md") {
        if (!brandId) {
          throw new HttpError(
            400,
            "VALIDATION_ERROR",
            "Query parameter 'brandId' is required for format=brand-dossier-md.",
          );
        }

        const result = await renderBrandDossierMarkdownExport(
          db,
          principal.workspaceId,
          id,
          brandId,
          {
            detail,
            runId,
            compareRunId,
            secretsToScrub,
          },
        );
        if (!result) {
          throw new HttpError(
            404,
            "NOT_FOUND",
            "Brand not found in this project.",
          );
        }

        const brandSlug = toSafeSlug(result.brandName, "brand", secretsToScrub);
        return new Response(result.markdown, {
          status: 200,
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition": `attachment; filename="${safeSlug}-${brandSlug}-dossier.md"`,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }

      if (format === "csv") {
        const csv = renderProjectCsvExport(detail, secretsToScrub);
        return new Response(csv, {
          status: 200,
          headers: {
            "content-type": "text/csv; charset=utf-8",
            "content-disposition": `attachment; filename="${safeSlug}-benchmark.csv"`,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }

      if (format === "markdown" || format === "md") {
        const md = sanitizeOutboundString(
          redactSecretValue(
            renderProjectMarkdownExport(detail),
            secretsToScrub,
          ),
        );
        return new Response(md, {
          status: 200,
          headers: {
            "content-type": "text/markdown; charset=utf-8",
            "content-disposition": `attachment; filename="${safeSlug}-benchmark.md"`,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }

      const scrubbedDetail = redactDeep(detail, secretsToScrub);
      const jsonPayload = sanitizeOutboundString(
        redactSecretValue(
          JSON.stringify(scrubbedDetail, null, 2),
          secretsToScrub,
        ),
      );
      return new Response(jsonPayload, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "content-disposition": `attachment; filename="${safeSlug}-benchmark.json"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    });
}
