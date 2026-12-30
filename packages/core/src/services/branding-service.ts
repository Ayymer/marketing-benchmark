import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDb, AppDbOrTx } from "../db/client.js";
import { readJsonb } from "../db/jsonb.js";
import { brandProfiles, observations } from "../db/schema/index.js";
import { RevisionConflictError } from "../ports/index.js";
import {
  deriveReasonsToBelieve,
  filterMeaningfulHeadings,
  type ReasonToBelieveItem,
  type VisualShowcaseItem,
} from "../shared/branding-signals.js";
import type { HomepageMessagingValue, PaidAdsValue } from "../shared/types.js";
import { sanitizeHttpUrl } from "../shared/url-sanitize.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedBrand,
  lockScopedBrandForUpdate,
} from "./workspace-scope.js";

export type BrandProfileField =
  | "targetAudience"
  | "valueProposition"
  | "toneOfVoice"
  | "visualGuidelines"
  | "editorialNotes";

export const BRAND_PROFILE_FIELDS: BrandProfileField[] = [
  "targetAudience",
  "valueProposition",
  "toneOfVoice",
  "visualGuidelines",
  "editorialNotes",
];

export interface BrandDraftSource {
  field: BrandProfileField;
  label: string;
  url: string;
  capturedAt: string;
  evidenceRef?: string;
  inferred?: boolean;
}

export interface BrandProfileRecord {
  brandId: string;
  targetAudience: string;
  valueProposition: string;
  toneOfVoice: string;
  visualGuidelines: string;
  editorialNotes: string;
  lockedFields: BrandProfileField[];
  draftSources: BrandDraftSource[];
  reasonsToBelieve: ReasonToBelieveItem[];
  showcaseItems: VisualShowcaseItem[];
  revision: number;
  updatedAt: string | null;
}

export interface DraftFromCaptureResult {
  profile: BrandProfileRecord;
  updatedFields: BrandProfileField[];
  skippedLockedFields: BrandProfileField[];
  sourcesUsed: BrandDraftSource[];
  hadCaptures: boolean;
}

export function sanitizeBrandProfileLockedFields(
  raw: unknown,
): BrandProfileField[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(BRAND_PROFILE_FIELDS);
  const out: BrandProfileField[] = [];
  for (const item of raw) {
    if (
      typeof item === "string" &&
      allowed.has(item) &&
      !out.includes(item as BrandProfileField)
    ) {
      out.push(item as BrandProfileField);
    }
  }
  return out;
}

export function sanitizeBrandDraftSources(raw: unknown): BrandDraftSource[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(BRAND_PROFILE_FIELDS);
  const out: BrandDraftSource[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const field = typeof obj.field === "string" ? obj.field : "";
    const url = sanitizeHttpUrl(typeof obj.url === "string" ? obj.url : "");
    if (!allowed.has(field) || !url) continue;
    out.push({
      field: field as BrandProfileField,
      label: typeof obj.label === "string" ? obj.label.slice(0, 120) : "Source",
      url,
      capturedAt: typeof obj.capturedAt === "string" ? obj.capturedAt : "",
      ...(typeof obj.evidenceRef === "string" && obj.evidenceRef.trim()
        ? { evidenceRef: obj.evidenceRef.trim().slice(0, 160) }
        : {}),
      ...(typeof obj.inferred === "boolean" ? { inferred: obj.inferred } : {}),
    });
  }
  return out;
}

export function sanitizeReasonsToBelieve(raw: unknown): ReasonToBelieveItem[] {
  if (!Array.isArray(raw)) return [];
  const out: ReasonToBelieveItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const claim =
      typeof obj.claim === "string"
        ? obj.claim.replace(/\s+/g, " ").trim()
        : "";
    const sourceUrl = sanitizeHttpUrl(
      typeof obj.sourceUrl === "string" ? obj.sourceUrl : "",
    );
    if (!claim || !sourceUrl) continue;
    out.push({
      id:
        typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim().slice(0, 80)
          : `rtb-${out.length + 1}`,
      claim: claim.slice(0, 260),
      sourceLabel:
        typeof obj.sourceLabel === "string" && obj.sourceLabel.trim()
          ? obj.sourceLabel.trim().slice(0, 100)
          : "Source",
      sourceUrl,
      capturedAt:
        typeof obj.capturedAt === "string" ? obj.capturedAt.slice(0, 64) : "",
      ...(typeof obj.evidenceRef === "string" && obj.evidenceRef.trim()
        ? { evidenceRef: obj.evidenceRef.trim().slice(0, 160) }
        : {}),
      ...(typeof obj.inferred === "boolean" ? { inferred: obj.inferred } : {}),
    });
    if (out.length >= 6) break;
  }
  return out;
}

export function sanitizeShowcaseItems(raw: unknown): VisualShowcaseItem[] {
  if (!Array.isArray(raw)) return [];
  const out: VisualShowcaseItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const signaturePhrase =
      typeof obj.signaturePhrase === "string" ? obj.signaturePhrase.trim() : "";
    const takeaway =
      typeof obj.takeaway === "string" ? obj.takeaway.trim() : "";
    if (!signaturePhrase || !takeaway) continue;
    const kind =
      obj.kind === "homepage_hero" ||
      obj.kind === "ad_creative" ||
      obj.kind === "brand_visual"
        ? obj.kind
        : "brand_visual";
    const sourceUrl = sanitizeHttpUrl(
      typeof obj.sourceUrl === "string" ? obj.sourceUrl : "",
    );
    const landingUrl = sanitizeHttpUrl(
      typeof obj.landingUrl === "string" ? obj.landingUrl : "",
    );
    const rawImg = typeof obj.imageUrl === "string" ? obj.imageUrl.trim() : "";
    const imageUrl = rawImg.startsWith("/api/captures/")
      ? rawImg
      : sanitizeHttpUrl(rawImg);

    out.push({
      id:
        typeof obj.id === "string" && obj.id.trim()
          ? obj.id.trim().slice(0, 80)
          : `showcase-${out.length + 1}`,
      kind,
      title:
        typeof obj.title === "string" && obj.title.trim()
          ? obj.title.trim().slice(0, 100)
          : "Brand Visual",
      imageUrl,
      signaturePhrase: signaturePhrase.slice(0, 260),
      visualCue:
        typeof obj.visualCue === "string"
          ? obj.visualCue.trim().slice(0, 260)
          : "",
      takeaway: takeaway.slice(0, 320),
      inferred: obj.inferred !== false,
      sourceLabel:
        typeof obj.sourceLabel === "string" && obj.sourceLabel.trim()
          ? obj.sourceLabel.trim().slice(0, 100)
          : "Source",
      sourceUrl,
      ...(landingUrl ? { landingUrl } : {}),
      capturedAt:
        typeof obj.capturedAt === "string" ? obj.capturedAt.slice(0, 64) : "",
      ...(typeof obj.evidenceRef === "string" && obj.evidenceRef.trim()
        ? { evidenceRef: obj.evidenceRef.trim().slice(0, 160) }
        : {}),
    });
    if (out.length >= 6) break;
  }
  return out;
}

export function emptyBrandProfile(brandId: string): BrandProfileRecord {
  return {
    brandId,
    targetAudience: "",
    valueProposition: "",
    toneOfVoice: "",
    visualGuidelines: "",
    editorialNotes: "",
    lockedFields: [],
    draftSources: [],
    reasonsToBelieve: [],
    showcaseItems: [],
    revision: 0,
    updatedAt: null,
  };
}

export function hydrateBrandProfileRow(
  row: typeof brandProfiles.$inferSelect,
): BrandProfileRecord {
  return {
    brandId: row.brandId,
    targetAudience: row.targetAudience,
    valueProposition: row.valueProposition,
    toneOfVoice: row.toneOfVoice,
    visualGuidelines: row.visualGuidelines,
    editorialNotes: row.editorialNotes,
    lockedFields: sanitizeBrandProfileLockedFields(
      readJsonb<unknown[]>(row.lockedFieldsJson, []),
    ),
    draftSources: sanitizeBrandDraftSources(
      readJsonb<unknown[]>(row.draftSourcesJson, []),
    ),
    reasonsToBelieve: sanitizeReasonsToBelieve(
      readJsonb<unknown[]>(row.reasonsToBelieveJson, []),
    ),
    showcaseItems: sanitizeShowcaseItems(
      readJsonb<unknown[]>(row.showcaseItemsJson, []),
    ),
    revision: row.revision,
    updatedAt: formatIso(row.updatedAt),
  };
}

export async function getBrandProfile(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<BrandProfileRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const scoped = await getScopedBrand(db, wsId, projectId, brandId);
  if (!scoped) return null;

  const rows = await db
    .select()
    .from(brandProfiles)
    .where(eq(brandProfiles.brandId, brandId))
    .limit(1);
  const row = rows[0];
  if (!row) return emptyBrandProfile(brandId);

  return hydrateBrandProfileRow(row);
}

export interface SaveBrandProfileInput {
  targetAudience?: string;
  valueProposition?: string;
  toneOfVoice?: string;
  visualGuidelines?: string;
  editorialNotes?: string;
  lockedFields?: BrandProfileField[];
  autoLockEditedFields?: boolean;
  reasonsToBelieve?: ReasonToBelieveItem[];
  showcaseItems?: VisualShowcaseItem[];
  expectedRevision?: number;
}

/**
 * Saves human edits to `brand_profiles` serialized via parent `project_brands`
 * `FOR UPDATE` (handling absent `brand_profiles` rows safely) and optional
 * optimistic `expectedRevision` verification.
 */
export async function saveBrandProfile(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
  patch: SaveBrandProfileInput,
): Promise<BrandProfileRecord | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    const lockedBrand = await lockScopedBrandForUpdate(
      tx,
      wsId,
      projectId,
      brandId,
    );
    if (!lockedBrand) return null;

    const existingRows = await tx
      .select()
      .from(brandProfiles)
      .where(eq(brandProfiles.brandId, brandId))
      .for("update")
      .limit(1);
    const existingRow = existingRows[0] ?? null;
    const existing = existingRow
      ? hydrateBrandProfileRow(existingRow)
      : emptyBrandProfile(brandId);

    if (
      patch.expectedRevision !== undefined &&
      existing.revision !== patch.expectedRevision
    ) {
      throw new RevisionConflictError(
        `Brand profile revision conflict: expected ${patch.expectedRevision}, actual ${existing.revision}.`,
        {
          brandId,
          expectedRevision: patch.expectedRevision,
          actualRevision: existing.revision,
        },
      );
    }

    const nextValues: Record<BrandProfileField, string> = {
      targetAudience:
        patch.targetAudience !== undefined
          ? String(patch.targetAudience).trim().slice(0, 3000)
          : existing.targetAudience,
      valueProposition:
        patch.valueProposition !== undefined
          ? String(patch.valueProposition).trim().slice(0, 3000)
          : existing.valueProposition,
      toneOfVoice:
        patch.toneOfVoice !== undefined
          ? String(patch.toneOfVoice).trim().slice(0, 3000)
          : existing.toneOfVoice,
      visualGuidelines:
        patch.visualGuidelines !== undefined
          ? String(patch.visualGuidelines).trim().slice(0, 3000)
          : existing.visualGuidelines,
      editorialNotes:
        patch.editorialNotes !== undefined
          ? String(patch.editorialNotes).trim().slice(0, 3000)
          : existing.editorialNotes,
    };

    const lockedSet = new Set<BrandProfileField>(
      patch.lockedFields !== undefined
        ? sanitizeBrandProfileLockedFields(patch.lockedFields)
        : existing.lockedFields,
    );

    if (patch.autoLockEditedFields !== false) {
      for (const field of BRAND_PROFILE_FIELDS) {
        if (
          patch[field] !== undefined &&
          nextValues[field] !== existing[field] &&
          nextValues[field].length > 0
        ) {
          lockedSet.add(field);
        }
      }
    }

    const nextLocked = [...lockedSet];
    const nextReasons =
      patch.reasonsToBelieve !== undefined
        ? sanitizeReasonsToBelieve(patch.reasonsToBelieve)
        : existing.reasonsToBelieve;
    const nextShowcase =
      patch.showcaseItems !== undefined
        ? sanitizeShowcaseItems(patch.showcaseItems)
        : existing.showcaseItems;
    const now = new Date();
    const nextRevision = existing.revision + 1;

    if (!existingRow) {
      await tx.insert(brandProfiles).values({
        brandId,
        targetAudience: nextValues.targetAudience,
        valueProposition: nextValues.valueProposition,
        toneOfVoice: nextValues.toneOfVoice,
        visualGuidelines: nextValues.visualGuidelines,
        editorialNotes: nextValues.editorialNotes,
        lockedFieldsJson: nextLocked,
        draftSourcesJson: existing.draftSources,
        reasonsToBelieveJson: nextReasons,
        showcaseItemsJson: nextShowcase,
        revision: nextRevision,
        updatedAt: now,
      });
    } else {
      const updated = await tx
        .update(brandProfiles)
        .set({
          targetAudience: nextValues.targetAudience,
          valueProposition: nextValues.valueProposition,
          toneOfVoice: nextValues.toneOfVoice,
          visualGuidelines: nextValues.visualGuidelines,
          editorialNotes: nextValues.editorialNotes,
          lockedFieldsJson: nextLocked,
          reasonsToBelieveJson: nextReasons,
          showcaseItemsJson: nextShowcase,
          revision: sql`${brandProfiles.revision} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(brandProfiles.brandId, brandId),
            eq(brandProfiles.revision, existingRow.revision),
          ),
        )
        .returning({ revision: brandProfiles.revision });

      if (updated.length === 0) {
        throw new RevisionConflictError(
          "Brand profile changed concurrently during save.",
          { brandId, expectedRevision: existingRow.revision },
        );
      }
    }

    return {
      brandId,
      ...nextValues,
      lockedFields: nextLocked,
      draftSources: existing.draftSources,
      reasonsToBelieve: nextReasons,
      showcaseItems: nextShowcase,
      revision: nextRevision,
      updatedAt: formatIso(now),
    };
  });
}

function dedupeStrings(
  items: Array<string | null | undefined>,
  max = 5,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = String(item || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

export async function draftBrandProfileFromLatestCapture(
  db: AppDb,
  workspaceId: string,
  projectId: string,
  brandId: string,
): Promise<DraftFromCaptureResult | null> {
  const wsId = assertWorkspaceId(workspaceId);

  return db.transaction(async (tx) => {
    const brand = await lockScopedBrandForUpdate(tx, wsId, projectId, brandId);
    if (!brand) return null;

    const existingRows = await tx
      .select()
      .from(brandProfiles)
      .where(eq(brandProfiles.brandId, brandId))
      .for("update")
      .limit(1);
    const existingRow = existingRows[0] ?? null;
    const existing = existingRow
      ? hydrateBrandProfileRow(existingRow)
      : emptyBrandProfile(brandId);
    const lockedSet = new Set<BrandProfileField>(existing.lockedFields);

    const msgRows = await tx
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.projectId, projectId),
          eq(observations.brandId, brandId),
          eq(observations.capability, "homepage_messaging"),
          eq(observations.status, "ok"),
        ),
      )
      .orderBy(desc(observations.fetchedAt))
      .limit(1);

    const adRows = await tx
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.projectId, projectId),
          eq(observations.brandId, brandId),
          eq(observations.capability, "paid_ads"),
          eq(observations.status, "ok"),
        ),
      )
      .orderBy(desc(observations.fetchedAt))
      .limit(5);

    const msgObs = msgRows[0] ?? null;
    const msgVal = msgObs
      ? readJsonb<Partial<HomepageMessagingValue>>(msgObs.typedValueJson, {})
      : null;

    let adsObs: typeof observations.$inferSelect | null = null;
    let adsVal: Partial<PaidAdsValue> | null = null;
    for (const row of adRows) {
      const parsed = readJsonb<Partial<PaidAdsValue>>(row.typedValueJson, {});
      if (parsed.mode === "advertiser_snapshot") {
        adsObs = row;
        adsVal = parsed;
        break;
      }
    }

    if (!msgObs && !adsObs) {
      return {
        profile: existing,
        updatedFields: [],
        skippedLockedFields: existing.lockedFields,
        sourcesUsed: [],
        hadCaptures: false,
      };
    }

    const pageUrl = sanitizeHttpUrl(
      msgVal?.finalUrl || msgVal?.sourceUrl || "",
    );
    const pageCapturedAt = msgObs ? formatIso(msgObs.fetchedAt) : "";

    const adLibraryUrl = (() => {
      if (!adsObs) return null;
      const links = readJsonb<Array<{ label?: string; url?: string }>>(
        adsObs.linksJson,
        [],
      );
      for (const l of links) {
        const safe = sanitizeHttpUrl(l?.url);
        if (safe) return safe;
      }
      const sampleUrl = adsVal?.sampleAds?.find((a) =>
        sanitizeHttpUrl(a?.snapshotUrl),
      )?.snapshotUrl;
      return sanitizeHttpUrl(sampleUrl || "");
    })();
    const adsCapturedAt = adsObs ? formatIso(adsObs.fetchedAt) : "";

    const h1s = dedupeStrings(msgVal?.h1Claims || [], 3);
    const h2s = filterMeaningfulHeadings(msgVal?.h2Claims || [], 4);
    const ctas = dedupeStrings(
      (msgVal?.topCtas || []).map((c) => c?.text),
      5,
    );
    const promos = dedupeStrings(msgVal?.promoSnippets || [], 3);
    const adHeadlines = dedupeStrings(
      (adsVal?.sampleAds || []).map((a) => a?.headline),
      4,
    );
    const adBodies = dedupeStrings(
      (adsVal?.sampleAds || []).map((a) => a?.body),
      4,
    );
    const adCtas = dedupeStrings(
      (adsVal?.sampleAds || []).map((a) => a?.ctaText),
      4,
    );
    const adPlatforms = dedupeStrings(
      (adsVal?.sampleAds || []).flatMap((a) => a?.platforms || []),
      5,
    );

    const drafts: Partial<Record<BrandProfileField, string>> = {};
    const newSources: BrandDraftSource[] = [];

    const pushSource = (
      field: BrandProfileField,
      label: string,
      url: string | null,
      capturedAt: string,
      inferred = false,
    ) => {
      if (!url) return;
      if (newSources.some((s) => s.field === field && s.url === url)) return;
      newSources.push({
        field,
        label,
        url,
        capturedAt,
        ...(inferred ? { inferred: true } : {}),
      });
    };

    const audienceClues: string[] = [];
    const combinedCopy = [
      msgVal?.metaDescription || "",
      ...h1s,
      ...h2s,
      ...adBodies,
      ...adHeadlines,
    ].join(" ");
    if (/voyage|voyageur|étranger|travel|fx|devises/i.test(combinedCopy)) {
      audienceClues.push("frequent travelers & international spenders");
    }
    if (/jeune|étudiant|18-25|student/i.test(combinedCopy)) {
      audienceClues.push("young adults & students");
    }
    if (/pro|entreprise|indépendant|business|freelance/i.test(combinedCopy)) {
      audienceClues.push("freelancers & business owners");
    }
    if (/épargne|bourse|invest|patrimoine|livret/i.test(combinedCopy)) {
      audienceClues.push("savers & retail investors");
    }
    if (/en ligne|mobile|app|sans frais|gratuit/i.test(combinedCopy)) {
      audienceClues.push("digital-first everyday banking customers");
    }
    const audienceParts: string[] = [];
    if (audienceClues.length > 0) {
      audienceParts.push(
        `Inferred segments for ${brand.name}: ${audienceClues.join("; ")}.`,
      );
    }
    if (adBodies.length > 0) {
      audienceParts.push(
        `Ad messaging hooks observed: "${adBodies.slice(0, 2).join('" · "')}".`,
      );
    } else if (msgVal?.metaDescription) {
      audienceParts.push(
        `Homepage summary signal: "${msgVal.metaDescription}".`,
      );
    }
    if (audienceParts.length > 0) {
      drafts.targetAudience = audienceParts.join(" ");
      pushSource(
        "targetAudience",
        "Website capture",
        pageUrl,
        pageCapturedAt,
        true,
      );
      pushSource(
        "targetAudience",
        "Meta Ad Library snapshot",
        adLibraryUrl,
        adsCapturedAt,
        true,
      );
    }

    const vpParts: string[] = [];
    if (h1s.length > 0) {
      vpParts.push(`Primary headline: "${h1s[0]}".`);
    }
    if (msgVal?.metaDescription) {
      vpParts.push(msgVal.metaDescription);
    }
    if (h2s.length > 0) {
      vpParts.push(`Key pillars: ${h2s.slice(0, 3).join(" · ")}.`);
    }
    if (promos.length > 0) {
      vpParts.push(
        `Active promo highlights: ${promos.slice(0, 2).join(" · ")}.`,
      );
    }
    if (vpParts.length === 0 && adHeadlines.length > 0) {
      vpParts.push(
        `Lead ad positioning: ${adHeadlines.slice(0, 3).join(" · ")}.`,
      );
    }
    if (vpParts.length > 0) {
      drafts.valueProposition = vpParts.join(" ");
      pushSource(
        "valueProposition",
        "Website capture",
        pageUrl,
        pageCapturedAt,
      );
      if (adHeadlines.length > 0) {
        pushSource(
          "valueProposition",
          "Meta Ad Library snapshot",
          adLibraryUrl,
          adsCapturedAt,
        );
      }
    }

    const toneParts: string[] = [];
    const allCtas = dedupeStrings([...ctas, ...adCtas], 5);
    if (allCtas.length > 0) {
      toneParts.push(`Action-oriented CTAs observed: ${allCtas.join(", ")}.`);
    }
    if (/[!?€%]/.test(combinedCopy)) {
      toneParts.push(
        "Direct promotional cadence highlighting concrete numbers/offers.",
      );
    } else if (combinedCopy.trim()) {
      toneParts.push("Informational and benefit-led brand copy.");
    }
    if (adHeadlines.length > 0) {
      toneParts.push(
        `Paid creative voice examples: "${adHeadlines.slice(0, 2).join('", "')}".`,
      );
    }
    if (toneParts.length > 0) {
      drafts.toneOfVoice = toneParts.join(" ");
      pushSource(
        "toneOfVoice",
        "Website capture",
        pageUrl,
        pageCapturedAt,
        true,
      );
      pushSource(
        "toneOfVoice",
        "Meta Ad Library snapshot",
        adLibraryUrl,
        adsCapturedAt,
        true,
      );
    }

    const visualParts: string[] = [];
    if (adPlatforms.length > 0) {
      visualParts.push(
        `Active paid placement channels: ${adPlatforms.join(", ")}.`,
      );
    }
    if (adsVal?.activeAdCount != null) {
      visualParts.push(
        `Latest Meta Ad Library snapshot captured ${adsVal.activeAdCount} active creatives (review visual consistency across card/app mockups).`,
      );
    }
    if (msgVal?.title) {
      visualParts.push(`Web landing identity: "${msgVal.title}".`);
    }
    if (visualParts.length > 0) {
      drafts.visualGuidelines = visualParts.join(" ");
      pushSource(
        "visualGuidelines",
        "Website capture",
        pageUrl,
        pageCapturedAt,
      );
      pushSource(
        "visualGuidelines",
        "Meta Ad Library snapshot",
        adLibraryUrl,
        adsCapturedAt,
      );
    }

    const notesParts: string[] = [];
    if (promos.length > 0) {
      notesParts.push(`Promo copy to track: ${promos.join(" | ")}.`);
    }
    if (adBodies.length > 0) {
      notesParts.push(
        `Recent ad copy excerpts: ${adBodies.slice(0, 2).join(" | ")}.`,
      );
    }
    if (notesParts.length === 0 && h2s.length > 0) {
      notesParts.push(`Section headlines captured: ${h2s.join(" | ")}.`);
    }
    if (notesParts.length > 0) {
      drafts.editorialNotes = notesParts.join(" ");
      pushSource("editorialNotes", "Website capture", pageUrl, pageCapturedAt);
      pushSource(
        "editorialNotes",
        "Meta Ad Library snapshot",
        adLibraryUrl,
        adsCapturedAt,
      );
    }

    const updatedFields: BrandProfileField[] = [];
    const skippedLockedFields: BrandProfileField[] = [];

    const merged: Record<BrandProfileField, string> = {
      targetAudience: existing.targetAudience,
      valueProposition: existing.valueProposition,
      toneOfVoice: existing.toneOfVoice,
      visualGuidelines: existing.visualGuidelines,
      editorialNotes: existing.editorialNotes,
    };

    for (const field of BRAND_PROFILE_FIELDS) {
      const draftVal = drafts[field];
      if (!draftVal) continue;
      if (lockedSet.has(field)) {
        skippedLockedFields.push(field);
        continue;
      }
      merged[field] = draftVal.slice(0, 3000);
      updatedFields.push(field);
    }

    const updatedSet = new Set(updatedFields);
    const retainedSources = existing.draftSources.filter(
      (s) => !updatedSet.has(s.field),
    );
    const appliedNewSources = newSources.filter((s) => updatedSet.has(s.field));
    const finalSources = [...retainedSources, ...appliedNewSources];
    const now = new Date();
    const nextRevision = existing.revision + 1;

    const nextReasons =
      existing.reasonsToBelieve.length > 0
        ? existing.reasonsToBelieve
        : deriveReasonsToBelieve({
            messagingVal: msgVal,
            adsVal,
            effectiveStartUrl: pageUrl || undefined,
          });

    if (!existingRow) {
      await tx.insert(brandProfiles).values({
        brandId,
        targetAudience: merged.targetAudience,
        valueProposition: merged.valueProposition,
        toneOfVoice: merged.toneOfVoice,
        visualGuidelines: merged.visualGuidelines,
        editorialNotes: merged.editorialNotes,
        lockedFieldsJson: existing.lockedFields,
        draftSourcesJson: finalSources,
        reasonsToBelieveJson: nextReasons,
        showcaseItemsJson: existing.showcaseItems,
        revision: nextRevision,
        updatedAt: now,
      });
    } else {
      await tx
        .update(brandProfiles)
        .set({
          targetAudience: merged.targetAudience,
          valueProposition: merged.valueProposition,
          toneOfVoice: merged.toneOfVoice,
          visualGuidelines: merged.visualGuidelines,
          editorialNotes: merged.editorialNotes,
          draftSourcesJson: finalSources,
          reasonsToBelieveJson: nextReasons,
          revision: sql`${brandProfiles.revision} + 1`,
          updatedAt: now,
        })
        .where(
          and(
            eq(brandProfiles.brandId, brandId),
            eq(brandProfiles.revision, existingRow.revision),
          ),
        );
    }

    return {
      profile: {
        brandId,
        ...merged,
        lockedFields: existing.lockedFields,
        draftSources: finalSources,
        reasonsToBelieve: nextReasons,
        showcaseItems: existing.showcaseItems,
        revision: nextRevision,
        updatedAt: formatIso(now),
      },
      updatedFields,
      skippedLockedFields,
      sourcesUsed: appliedNewSources,
      hadCaptures: true,
    };
  });
}
