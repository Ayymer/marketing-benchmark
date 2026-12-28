import { and, desc, eq } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import { brandProfiles, observations, projectBrands } from "@/db/schema";
import { sanitizeHttpUrl } from "../net/url-sanitize";
import type { HomepageMessagingValue, PaidAdsValue } from "../types";
import { safeJsonParse } from "../utils";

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
  updatedAt: string | null;
}

export interface DraftFromCaptureResult {
  profile: BrandProfileRecord;
  updatedFields: BrandProfileField[];
  skippedLockedFields: BrandProfileField[];
  sourcesUsed: BrandDraftSource[];
  hadCaptures: boolean;
}

function sanitizeLockedFields(raw: unknown): BrandProfileField[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<string>(BRAND_PROFILE_FIELDS);
  const out: BrandProfileField[] = [];
  for (const item of raw) {
    if (typeof item === "string" && allowed.has(item) && !out.includes(item as BrandProfileField)) {
      out.push(item as BrandProfileField);
    }
  }
  return out;
}

function sanitizeDraftSources(raw: unknown): BrandDraftSource[] {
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
    });
  }
  return out;
}

async function getProjectBrand(
  projectId: string,
  brandId: string,
  db: AppDb
): Promise<typeof projectBrands.$inferSelect | null> {
  const rows = await db
    .select()
    .from(projectBrands)
    .where(and(eq(projectBrands.id, brandId), eq(projectBrands.projectId, projectId)))
    .limit(1);
  return rows[0] || null;
}

function emptyProfile(brandId: string): BrandProfileRecord {
  return {
    brandId,
    targetAudience: "",
    valueProposition: "",
    toneOfVoice: "",
    visualGuidelines: "",
    editorialNotes: "",
    lockedFields: [],
    draftSources: [],
    updatedAt: null,
  };
}

export async function getBrandProfile(
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<BrandProfileRecord | null> {
  const brand = await getProjectBrand(projectId, brandId, db);
  if (!brand) return null;

  const rows = await db
    .select()
    .from(brandProfiles)
    .where(eq(brandProfiles.brandId, brandId))
    .limit(1);
  const row = rows[0];
  if (!row) return emptyProfile(brandId);

  return {
    brandId: row.brandId,
    targetAudience: row.targetAudience,
    valueProposition: row.valueProposition,
    toneOfVoice: row.toneOfVoice,
    visualGuidelines: row.visualGuidelines,
    editorialNotes: row.editorialNotes,
    lockedFields: sanitizeLockedFields(safeJsonParse(row.lockedFieldsJson, [])),
    draftSources: sanitizeDraftSources(safeJsonParse(row.draftSourcesJson, [])),
    updatedAt: row.updatedAt,
  };
}

export interface SaveBrandProfileInput {
  targetAudience?: string;
  valueProposition?: string;
  toneOfVoice?: string;
  visualGuidelines?: string;
  editorialNotes?: string;
  lockedFields?: BrandProfileField[];
  autoLockEditedFields?: boolean;
}

export async function saveBrandProfile(
  projectId: string,
  brandId: string,
  patch: SaveBrandProfileInput,
  db: AppDb = getDb()
): Promise<BrandProfileRecord | null> {
  const existing = await getBrandProfile(projectId, brandId, db);
  if (!existing) return null;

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
      ? sanitizeLockedFields(patch.lockedFields)
      : existing.lockedFields
  );

  // Auto-lock any field whose text content was modified by the user (unless caller disabled auto-lock)
  if (patch.autoLockEditedFields !== false) {
    for (const field of BRAND_PROFILE_FIELDS) {
      if (patch[field] !== undefined && nextValues[field] !== existing[field]) {
        if (nextValues[field].length > 0) {
          lockedSet.add(field);
        }
      }
    }
  }

  const nextLocked = [...lockedSet];
  const now = new Date().toISOString();

  await db
    .insert(brandProfiles)
    .values({
      brandId,
      targetAudience: nextValues.targetAudience,
      valueProposition: nextValues.valueProposition,
      toneOfVoice: nextValues.toneOfVoice,
      visualGuidelines: nextValues.visualGuidelines,
      editorialNotes: nextValues.editorialNotes,
      lockedFieldsJson: JSON.stringify(nextLocked),
      draftSourcesJson: JSON.stringify(existing.draftSources),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: brandProfiles.brandId,
      set: {
        targetAudience: nextValues.targetAudience,
        valueProposition: nextValues.valueProposition,
        toneOfVoice: nextValues.toneOfVoice,
        visualGuidelines: nextValues.visualGuidelines,
        editorialNotes: nextValues.editorialNotes,
        lockedFieldsJson: JSON.stringify(nextLocked),
        updatedAt: now,
      },
    });

  return {
    brandId,
    ...nextValues,
    lockedFields: nextLocked,
    draftSources: existing.draftSources,
    updatedAt: now,
  };
}

function dedupeStrings(items: Array<string | null | undefined>, max = 5): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const clean = String(item || "").replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Deterministic on-demand draft synthesis from the brand's latest saved `homepage_messaging`
 * and `paid_ads` (`advertiser_snapshot`) observations.
 * - Requires ZERO external LLM API calls.
 * - NEVER overwrites any field present in `lockedFields`.
 * - Records clickable, sanitized source URL citations (`draftSources`).
 */
export async function draftBrandProfileFromLatestCapture(
  projectId: string,
  brandId: string,
  db: AppDb = getDb()
): Promise<DraftFromCaptureResult | null> {
  const brand = await getProjectBrand(projectId, brandId, db);
  if (!brand) return null;

  const existing = (await getBrandProfile(projectId, brandId, db)) || emptyProfile(brandId);
  const lockedSet = new Set<BrandProfileField>(existing.lockedFields);

  // Fetch latest successful homepage_messaging observation for this brand
  const msgRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.brandId, brandId),
        eq(observations.capability, "homepage_messaging"),
        eq(observations.status, "ok")
      )
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(1);

  // Fetch latest successful imported paid_ads snapshot for this brand
  const adRows = await db
    .select()
    .from(observations)
    .where(
      and(
        eq(observations.brandId, brandId),
        eq(observations.capability, "paid_ads"),
        eq(observations.status, "ok")
      )
    )
    .orderBy(desc(observations.fetchedAt))
    .limit(5);

  const msgObs = msgRows[0] || null;
  const msgVal = msgObs
    ? safeJsonParse<Partial<HomepageMessagingValue>>(msgObs.typedValueJson, {})
    : null;

  let adsObs: typeof observations.$inferSelect | null = null;
  let adsVal: Partial<PaidAdsValue> | null = null;
  for (const row of adRows) {
    const parsed = safeJsonParse<Partial<PaidAdsValue>>(row.typedValueJson, {});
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

  const pageUrl = sanitizeHttpUrl(msgVal?.finalUrl || msgVal?.sourceUrl || "");
  const pageCapturedAt = msgObs?.fetchedAt || "";

  const adLibraryUrl = (() => {
    if (!adsObs) return null;
    const links = safeJsonParse<Array<{ label?: string; url?: string }>>(adsObs.linksJson, []);
    for (const l of links) {
      const safe = sanitizeHttpUrl(l?.url);
      if (safe) return safe;
    }
    const sampleUrl = adsVal?.sampleAds?.find((a) => sanitizeHttpUrl(a?.snapshotUrl))?.snapshotUrl;
    return sanitizeHttpUrl(sampleUrl || "");
  })();
  const adsCapturedAt = adsObs?.fetchedAt || "";

  const h1s = dedupeStrings(msgVal?.h1Claims || [], 3);
  const h2s = dedupeStrings(msgVal?.h2Claims || [], 4);
  const ctas = dedupeStrings((msgVal?.topCtas || []).map((c) => c?.text), 5);
  const promos = dedupeStrings(msgVal?.promoSnippets || [], 3);
  const adHeadlines = dedupeStrings((adsVal?.sampleAds || []).map((a) => a?.headline), 4);
  const adBodies = dedupeStrings((adsVal?.sampleAds || []).map((a) => a?.body), 4);
  const adCtas = dedupeStrings((adsVal?.sampleAds || []).map((a) => a?.ctaText), 4);
  const adPlatforms = dedupeStrings(
    (adsVal?.sampleAds || []).flatMap((a) => a?.platforms || []),
    5
  );

  // Build deterministic field drafts strictly grounded in captured evidence
  const drafts: Partial<Record<BrandProfileField, string>> = {};
  const newSources: BrandDraftSource[] = [];

  const pushSource = (
    field: BrandProfileField,
    label: string,
    url: string | null,
    capturedAt: string
  ) => {
    if (!url) return;
    if (newSources.some((s) => s.field === field && s.url === url)) return;
    newSources.push({ field, label, url, capturedAt });
  };

  // 1. Target Audience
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
    audienceParts.push(`Inferred segments for ${brand.name}: ${audienceClues.join("; ")}.`);
  }
  if (adBodies.length > 0) {
    audienceParts.push(`Ad messaging hooks observed: "${adBodies.slice(0, 2).join('" · "')}".`);
  } else if (msgVal?.metaDescription) {
    audienceParts.push(`Homepage summary signal: "${msgVal.metaDescription}".`);
  }
  if (audienceParts.length > 0) {
    drafts.targetAudience = audienceParts.join(" ");
    pushSource("targetAudience", "Website capture", pageUrl, pageCapturedAt);
    pushSource("targetAudience", "Meta Ad Library snapshot", adLibraryUrl, adsCapturedAt);
  }

  // 2. Value Proposition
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
    vpParts.push(`Active promo highlights: ${promos.slice(0, 2).join(" · ")}.`);
  }
  if (vpParts.length === 0 && adHeadlines.length > 0) {
    vpParts.push(`Lead ad positioning: ${adHeadlines.slice(0, 3).join(" · ")}.`);
  }
  if (vpParts.length > 0) {
    drafts.valueProposition = vpParts.join(" ");
    pushSource("valueProposition", "Website capture", pageUrl, pageCapturedAt);
    if (adHeadlines.length > 0) {
      pushSource("valueProposition", "Meta Ad Library snapshot", adLibraryUrl, adsCapturedAt);
    }
  }

  // 3. Tone of Voice
  const toneParts: string[] = [];
  const allCtas = dedupeStrings([...ctas, ...adCtas], 5);
  if (allCtas.length > 0) {
    toneParts.push(`Action-oriented CTAs observed: ${allCtas.join(", ")}.`);
  }
  if (/[!?€%]/.test(combinedCopy)) {
    toneParts.push("Direct promotional cadence highlighting concrete numbers/offers.");
  } else if (combinedCopy.trim()) {
    toneParts.push("Informational and benefit-led brand copy.");
  }
  if (adHeadlines.length > 0) {
    toneParts.push(`Paid creative voice examples: "${adHeadlines.slice(0, 2).join('", "')}".`);
  }
  if (toneParts.length > 0) {
    drafts.toneOfVoice = toneParts.join(" ");
    pushSource("toneOfVoice", "Website capture", pageUrl, pageCapturedAt);
    pushSource("toneOfVoice", "Meta Ad Library snapshot", adLibraryUrl, adsCapturedAt);
  }

  // 4. Visual Guidelines
  const visualParts: string[] = [];
  if (adPlatforms.length > 0) {
    visualParts.push(`Active paid placement channels: ${adPlatforms.join(", ")}.`);
  }
  if (adsVal?.activeAdCount != null) {
    visualParts.push(
      `Latest Meta Ad Library snapshot captured ${adsVal.activeAdCount} active creatives (review visual consistency across card/app mockups).`
    );
  }
  if (msgVal?.title) {
    visualParts.push(`Web landing identity: "${msgVal.title}".`);
  }
  if (visualParts.length > 0) {
    drafts.visualGuidelines = visualParts.join(" ");
    pushSource("visualGuidelines", "Website capture", pageUrl, pageCapturedAt);
    pushSource("visualGuidelines", "Meta Ad Library snapshot", adLibraryUrl, adsCapturedAt);
  }

  // 5. Editorial Notes
  const notesParts: string[] = [];
  if (promos.length > 0) {
    notesParts.push(`Promo copy to track: ${promos.join(" | ")}.`);
  }
  if (adBodies.length > 0) {
    notesParts.push(`Recent ad copy excerpts: ${adBodies.slice(0, 2).join(" | ")}.`);
  }
  if (notesParts.length === 0 && h2s.length > 0) {
    notesParts.push(`Section headlines captured: ${h2s.join(" | ")}.`);
  }
  if (notesParts.length > 0) {
    drafts.editorialNotes = notesParts.join(" ");
    pushSource("editorialNotes", "Website capture", pageUrl, pageCapturedAt);
    pushSource("editorialNotes", "Meta Ad Library snapshot", adLibraryUrl, adsCapturedAt);
  }

  // Merge strictly respecting human-locked fields!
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

  // Preserve citations for locked fields + replace citations for updated fields
  const updatedSet = new Set(updatedFields);
  const retainedSources = existing.draftSources.filter((s) => !updatedSet.has(s.field));
  const appliedNewSources = newSources.filter((s) => updatedSet.has(s.field));
  const finalSources = [...retainedSources, ...appliedNewSources];
  const now = new Date().toISOString();

  await db
    .insert(brandProfiles)
    .values({
      brandId,
      targetAudience: merged.targetAudience,
      valueProposition: merged.valueProposition,
      toneOfVoice: merged.toneOfVoice,
      visualGuidelines: merged.visualGuidelines,
      editorialNotes: merged.editorialNotes,
      lockedFieldsJson: JSON.stringify(existing.lockedFields),
      draftSourcesJson: JSON.stringify(finalSources),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: brandProfiles.brandId,
      set: {
        targetAudience: merged.targetAudience,
        valueProposition: merged.valueProposition,
        toneOfVoice: merged.toneOfVoice,
        visualGuidelines: merged.visualGuidelines,
        editorialNotes: merged.editorialNotes,
        draftSourcesJson: JSON.stringify(finalSources),
        updatedAt: now,
      },
    });

  return {
    profile: {
      brandId,
      ...merged,
      lockedFields: existing.lockedFields,
      draftSources: finalSources,
      updatedAt: now,
    },
    updatedFields,
    skippedLockedFields,
    sourcesUsed: appliedNewSources,
    hadCaptures: true,
  };
}
