import {
  acceptBrandingDraftProposal,
  BRAND_PROFILE_FIELDS,
  BrandingValidationError,
  buildBrandEvidenceBundle,
  createBrandingDraftProposal,
  createBrandSearchSnippet,
  deleteBrandSearchSnippet,
  draftBrandProfileFromLatestCapture,
  getBrandProfile,
  listBrandBrandingDrafts,
  listBrandSearchSnippets,
  RevisionConflictError,
  rejectBrandingDraftProposal,
  SEARCH_ENGINES,
  saveBrandProfile,
  updateBrandSearchSnippet,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { requireCapability } from "../auth/rbac.js";
import { type AppEnv, requirePrincipal } from "../http/context.js";
import { HttpError, validateRequest } from "../http/errors.js";

export interface BrandingRouteDeps {
  getDb: () => AppDb;
}

const fieldEnum = z.enum(
  BRAND_PROFILE_FIELDS as [
    "targetAudience",
    "valueProposition",
    "toneOfVoice",
    "visualGuidelines",
    "editorialNotes",
  ],
);

const citationFieldEnum = z.enum([
  ...(BRAND_PROFILE_FIELDS as [
    "targetAudience",
    "valueProposition",
    "toneOfVoice",
    "visualGuidelines",
    "editorialNotes",
  ]),
  "reasonsToBelieve",
  "showcaseItems",
]);

const reasonToBelieveSchema = z.object({
  id: z.string().max(80).default(""),
  claim: z.string().min(1).max(260),
  sourceLabel: z.string().max(100).default("Source"),
  sourceUrl: z.string().min(1).max(1000),
  capturedAt: z.string().max(64).default(""),
  evidenceRef: z.string().max(160).optional(),
  inferred: z.boolean().default(false),
});

const showcaseItemSchema = z.object({
  id: z.string().max(80).default(""),
  kind: z.enum(["homepage_hero", "ad_creative", "brand_visual"]),
  title: z.string().min(1).max(100),
  imageUrl: z.string().max(1000).nullable().default(null),
  signaturePhrase: z.string().min(1).max(260),
  visualCue: z.string().max(260).default(""),
  takeaway: z.string().min(1).max(320),
  sourceLabel: z.string().max(100).default("Source"),
  sourceUrl: z.string().min(1).max(1000),
  capturedAt: z.string().max(64).default(""),
  evidenceRef: z.string().max(160).optional(),
  inferred: z.boolean().default(false),
});

const patchProfileSchema = z.object({
  targetAudience: z.string().max(3000).optional(),
  valueProposition: z.string().max(3000).optional(),
  toneOfVoice: z.string().max(3000).optional(),
  visualGuidelines: z.string().max(3000).optional(),
  editorialNotes: z.string().max(3000).optional(),
  lockedFields: z.array(fieldEnum).max(10).optional(),
  autoLockEditedFields: z.boolean().optional(),
  reasonsToBelieve: z.array(reasonToBelieveSchema).max(6).optional(),
  showcaseItems: z.array(showcaseItemSchema).max(6).optional(),
  expectedRevision: z.number().int().min(0).optional(),
});

const postProfileActionSchema = z.object({
  action: z.literal("draft_from_capture"),
});

const createDraftSchema = z.object({
  baseSnapshotFingerprint: z.string().min(1).max(128),
  sourceAgent: z.string().max(120).optional(),
  notes: z.string().max(1000).optional(),
  proposedProfile: z
    .object({
      targetAudience: z.string().max(3000).optional(),
      valueProposition: z.string().max(3000).optional(),
      toneOfVoice: z.string().max(3000).optional(),
      visualGuidelines: z.string().max(3000).optional(),
      editorialNotes: z.string().max(3000).optional(),
    })
    .optional(),
  proposedReasonsToBelieve: z
    .array(
      z.object({
        claim: z.string().min(1).max(260),
        sourceLabel: z.string().max(100).default("Source"),
        sourceUrl: z.string().min(1).max(1000),
        evidenceRef: z.string().min(1).max(160),
        capturedAt: z.string().max(64).optional(),
        inferred: z.boolean().optional(),
      }),
    )
    .max(6)
    .optional(),
  proposedShowcaseItems: z
    .array(
      z.object({
        kind: z.enum(["homepage_hero", "ad_creative", "brand_visual"]),
        title: z.string().min(1).max(100),
        imageUrl: z.string().max(1000).nullable().default(null),
        signaturePhrase: z.string().min(1).max(260),
        visualCue: z.string().max(260).default(""),
        takeaway: z.string().min(1).max(320),
        sourceLabel: z.string().max(100).default("Source"),
        sourceUrl: z.string().min(1).max(1000),
        evidenceRef: z.string().min(1).max(160),
        capturedAt: z.string().max(64).optional(),
        inferred: z.boolean().optional(),
      }),
    )
    .max(6)
    .optional(),
  citations: z.array(
    z.object({
      field: citationFieldEnum,
      evidenceRef: z.string().trim().min(1).max(160),
      label: z.string().trim().min(1).max(120),
      url: z.string().trim().min(1).max(1000),
      quote: z.string().max(280).optional(),
      capturedAt: z.string().max(64).optional(),
      inferred: z.boolean().optional(),
    }),
  ),
});

const acceptDraftBodySchema = z
  .object({
    expectedProfileRevision: z.number().int().min(0).optional(),
  })
  .optional();

const createSnippetSchema = z.object({
  engine: z.enum(SEARCH_ENGINES),
  query: z.string().min(1).max(240),
  locale: z.string().max(32).optional(),
  capturedDate: z.string().max(40).optional(),
  publisher: z.string().max(140).optional(),
  url: z.string().min(1).max(1000),
  snippet: z.string().min(1).max(1200),
});

const patchSnippetSchema = z.object({
  engine: z.enum(SEARCH_ENGINES).optional(),
  query: z.string().min(1).max(240).optional(),
  locale: z.string().max(32).optional(),
  capturedDate: z.string().max(40).optional(),
  publisher: z.string().max(140).optional(),
  url: z.string().min(1).max(1000).optional(),
  snippet: z.string().min(1).max(1200).optional(),
});

function mapBrandingError(err: unknown, fallbackMessage: string): never {
  if (err instanceof HttpError) throw err;
  if (err instanceof BrandingValidationError) {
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

export function createBrandingRouter(deps: BrandingRouteDeps) {
  return (
    new Hono<AppEnv>()
      // #53 GET /api/projects/:id/brands/:brandId/profile
      .get(
        "/api/projects/:id/brands/:brandId/profile",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const profile = await getBrandProfile(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (!profile) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json({ profile }, 200);
        },
      )
      // #54 PATCH /api/projects/:id/brands/:brandId/profile
      .patch(
        "/api/projects/:id/brands/:brandId/profile",
        requireCapability("workspace:write"),
        validateRequest("json", patchProfileSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const profile = await saveBrandProfile(
              db,
              principal.workspaceId,
              id,
              brandId,
              body,
            );
            if (!profile) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json({ profile }, 200);
          } catch (err) {
            mapBrandingError(err, "Failed to save branding profile.");
          }
        },
      )
      // #55 POST /api/projects/:id/brands/:brandId/profile
      .post(
        "/api/projects/:id/brands/:brandId/profile",
        requireCapability("workspace:write"),
        validateRequest("json", postProfileActionSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const result = await draftBrandProfileFromLatestCapture(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (!result) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json(result, 200);
        },
      )
      // #19 GET /api/projects/:id/brands/:brandId/branding/drafts
      .get(
        "/api/projects/:id/brands/:brandId/branding/drafts",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const drafts = await listBrandBrandingDrafts(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (drafts === null) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json({ drafts }, 200);
        },
      )
      // #20 POST /api/projects/:id/brands/:brandId/branding/drafts
      .post(
        "/api/projects/:id/brands/:brandId/branding/drafts",
        requireCapability("workspace:write"),
        validateRequest("json", createDraftSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const draft = await createBrandingDraftProposal(
              db,
              principal.workspaceId,
              id,
              brandId,
              body,
            );
            if (!draft) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json({ draft }, 201);
          } catch (err) {
            mapBrandingError(err, "Failed to import branding draft.");
          }
        },
      )
      // #21 POST /api/projects/:id/brands/:brandId/branding/drafts/:draftId/accept
      .post(
        "/api/projects/:id/brands/:brandId/branding/drafts/:draftId/accept",
        requireCapability("drafts:review_and_lock"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, draftId } = c.req.param();

          let expectedProfileRevision: number | undefined;
          const rawText = await c.req.text();
          if (rawText.trim().length > 0) {
            let parsedJson: unknown;
            try {
              parsedJson = JSON.parse(rawText);
            } catch {
              throw new HttpError(
                400,
                "INVALID_JSON",
                "Invalid JSON request body.",
              );
            }
            const parsed = acceptDraftBodySchema.safeParse(parsedJson);
            if (!parsed.success) {
              throw new HttpError(
                400,
                "VALIDATION_ERROR",
                "Invalid branding draft accept payload.",
                {
                  issues: parsed.error.issues.map((issue) => ({
                    path: issue.path.join("."),
                    message: issue.message,
                    code: issue.code,
                  })),
                },
              );
            }
            expectedProfileRevision = parsed.data?.expectedProfileRevision;
          }

          try {
            const result = await acceptBrandingDraftProposal(
              db,
              principal.workspaceId,
              id,
              brandId,
              draftId,
              expectedProfileRevision !== undefined
                ? { expectedProfileRevision }
                : {},
            );
            if (!result) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json(result, 200);
          } catch (err) {
            mapBrandingError(err, "Failed to accept branding draft.");
          }
        },
      )
      // #22 POST /api/projects/:id/brands/:brandId/branding/drafts/:draftId/reject
      .post(
        "/api/projects/:id/brands/:brandId/branding/drafts/:draftId/reject",
        requireCapability("drafts:review_and_lock"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, draftId } = c.req.param();
          try {
            const draft = await rejectBrandingDraftProposal(
              db,
              principal.workspaceId,
              id,
              brandId,
              draftId,
            );
            if (!draft) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json({ draft }, 200);
          } catch (err) {
            mapBrandingError(err, "Failed to reject branding draft.");
          }
        },
      )
      // #23 GET /api/projects/:id/brands/:brandId/branding/evidence
      .get(
        "/api/projects/:id/brands/:brandId/branding/evidence",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const bundle = await buildBrandEvidenceBundle(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (!bundle) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }

          c.header("Cache-Control", "no-store");
          if (c.req.query("download") === "1") {
            const safeSlug = bundle.brand.domain.replace(/[^a-z0-9.-]/gi, "_");
            c.header(
              "Content-Disposition",
              `attachment; filename="${safeSlug}-branding-evidence.json"`,
            );
            c.header("Content-Type", "application/json; charset=utf-8");
            return c.body(JSON.stringify(bundle, null, 2), 200);
          }

          return c.json(bundle, 200);
        },
      )
      // #24 GET /api/projects/:id/brands/:brandId/branding/search-snippets
      .get(
        "/api/projects/:id/brands/:brandId/branding/search-snippets",
        requireCapability("workspace:read"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const snippets = await listBrandSearchSnippets(
            db,
            principal.workspaceId,
            id,
            brandId,
          );
          if (snippets === null) {
            throw new HttpError(404, "NOT_FOUND", "Brand not found.");
          }
          return c.json({ snippets }, 200);
        },
      )
      // #25 POST /api/projects/:id/brands/:brandId/branding/search-snippets
      .post(
        "/api/projects/:id/brands/:brandId/branding/search-snippets",
        requireCapability("workspace:write"),
        validateRequest("json", createSnippetSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const snippet = await createBrandSearchSnippet(
              db,
              principal.workspaceId,
              id,
              brandId,
              body,
            );
            if (!snippet) {
              throw new HttpError(404, "NOT_FOUND", "Brand not found.");
            }
            return c.json({ snippet }, 201);
          } catch (err) {
            mapBrandingError(err, "Failed to save search snippet.");
          }
        },
      )
      // #26 PATCH /api/projects/:id/brands/:brandId/branding/search-snippets/:snippetId
      .patch(
        "/api/projects/:id/brands/:brandId/branding/search-snippets/:snippetId",
        requireCapability("workspace:write"),
        validateRequest("json", patchSnippetSchema),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, snippetId } = c.req.param();
          const body = c.req.valid("json");
          try {
            const snippet = await updateBrandSearchSnippet(
              db,
              principal.workspaceId,
              id,
              brandId,
              snippetId,
              body,
            );
            if (!snippet) {
              throw new HttpError(
                404,
                "NOT_FOUND",
                "Search snippet not found.",
              );
            }
            return c.json({ snippet }, 200);
          } catch (err) {
            mapBrandingError(err, "Failed to update search snippet.");
          }
        },
      )
      // #27 DELETE /api/projects/:id/brands/:brandId/branding/search-snippets/:snippetId
      .delete(
        "/api/projects/:id/brands/:brandId/branding/search-snippets/:snippetId",
        requireCapability("workspace:write"),
        async (c) => {
          const db = c.get("db") ?? deps.getDb();
          const principal = requirePrincipal(c);
          const { id, brandId, snippetId } = c.req.param();
          const deleted = await deleteBrandSearchSnippet(
            db,
            principal.workspaceId,
            id,
            brandId,
            snippetId,
          );
          if (!deleted) {
            throw new HttpError(404, "NOT_FOUND", "Search snippet not found.");
          }
          return c.json({ deleted: true }, 200);
        },
      )
  );
}
