import { sanitizeHttpUrl } from "../net/url-sanitize";
import type { HomepageMessagingValue, ObservationRecord, PaidAdsValue } from "../types";

export const SEARCH_ENGINES = ["Google", "Kagi", "Bing", "Other"] as const;
export type SearchEngineType = (typeof SEARCH_ENGINES)[number];

export type SampleAdItem = NonNullable<PaidAdsValue["sampleAds"]>[number];

export interface DeduplicatedAdCreative {
  key: string;
  adArchiveId: string | null;
  adArchiveIds: string[];
  headline: string | null;
  body: string | null;
  ctaText: string | null;
  platforms: string[];
  startDate: string | null;
  snapshotUrl: string | null;
  landingUrl: string | null;
  imageUrls: string[];
  hasVideo: boolean;
  variantCount: number;
}

export interface ReasonToBelieveItem {
  id: string;
  claim: string;
  sourceLabel: string;
  sourceUrl: string;
  capturedAt: string;
  evidenceRef?: string;
  inferred?: boolean;
}

export interface VisualShowcaseItem {
  id: string;
  kind: "homepage_hero" | "ad_creative" | "brand_visual";
  title: string;
  imageUrl: string | null;
  signaturePhrase: string;
  visualCue: string;
  takeaway: string;
  inferred: boolean;
  sourceLabel: string;
  sourceUrl: string | null;
  landingUrl?: string | null;
  capturedAt: string;
  platforms?: string[];
  variantCount?: number;
  evidenceRef?: string;
  isPinnedCapture?: boolean;
}

export interface FreePromoPageInput {
  id: string;
  title: string;
  url: string | null;
  capturedAt: string;
  status?: string;
  texts: string[];
}

export interface FreePromoMatchedItem {
  id: string;
  kind: "page" | "creative";
  title: string;
  matchedTerms: string[];
  excerpt: string;
  conditions: string[];
  capturedAt: string;
  sourceUrl: string | null;
  landingUrl?: string | null;
  sourceLabel: string;
  platforms?: string[];
  variantCount?: number;
  captionOnlyNote?: string | null;
}

export interface UnreadableMediaAsset {
  id: string;
  title: string;
  reason: string;
  capturedAt: string;
  sourceUrl: string | null;
  landingUrl?: string | null;
  platforms: string[];
  hasVideo: boolean;
  variantCount: number;
}

export interface FreePromoThemeReport {
  theme: "free";
  tokensMonitored: string[];
  pages: {
    matchingCount: number;
    eligibleCount: number;
    excludedBoilerplateCount: number;
    items: FreePromoMatchedItem[];
  };
  creatives: {
    matchingCount: number;
    eligibleCount: number;
    uniqueCreativeCount: number;
    rawSavedAdCount: number;
    duplicateVariantsCollapsed: number;
    unreadableMediaCount: number;
    truncatedSnapshot: boolean;
    items: FreePromoMatchedItem[];
    unreadableAssets: UnreadableMediaAsset[];
  };
  methodologyCaveat: string;
}

function normalizeForComparison(text: string): string {
  return String(text || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function cleanWhitespace(text: string): string {
  return String(text || "").replace(/\s+/g, " ").trim();
}

/* =========================================================================
 * 1. Boilerplate / Legal / Navigation Heading Filter (presentation layer)
 *    Keeps homepage-messaging.ts schema 1.0.0 & diff hashes untouched.
 * ========================================================================= */

const BOILERPLATE_HEADING_EXACT = new Set([
  "details des conditions",
  "detail des conditions",
  "conditions",
  "conditions generales",
  "conditions generales d'utilisation",
  "conditions generales de vente",
  "conditions d'utilisation",
  "mentions legales",
  "informations legales",
  "informations reglementaires",
  "notes legales",
  "politique de confidentialite",
  "politique de cookies",
  "gestion des cookies",
  "parametres des cookies",
  "preferences cookies",
  "cookies",
  "protection des donnees",
  "donnees personnelles",
  "plan du site",
  "navigation",
  "menu",
  "menu principal",
  "rechercher",
  "recherche",
  "pied de page",
  "footer",
  "contact",
  "contactez-nous",
  "nous contacter",
  "aide",
  "aide & contact",
  "aide et contact",
  "besoin d'aide",
  "centre d'aide",
  "faq",
  "questions frequentes",
  "foire aux questions",
  "suivez-nous",
  "reseaux sociaux",
  "newsletter",
  "accessibilite",
  "cgu",
  "cgv",
  "a propos",
  "qui sommes-nous",
  "qui sommes-nous ?",
  "legal",
  "legal notice",
  "privacy",
  "privacy policy",
  "cookie settings",
  "cookie policy",
  "terms",
  "terms of use",
  "terms & conditions",
  "terms and conditions",
  "sitemap",
  "follow us",
  "contact us",
  "help",
  "help center",
  "customer service",
  "about us",
  "all rights reserved",
  "tous droits reserves",
]);

const BOILERPLATE_HEADING_PATTERNS: RegExp[] = [
  /^details?\s+des\s+conditions\b/i,
  /^voir\s+(?:les\s+)?conditions\b/i,
  /^mentions?\s+legales?\b/i,
  /^(?:gestion|parametres?|preferences?|politique)\s+(?:des\s+)?cookies?\b/i,
  /^politique\s+de\s+confidentialite\b/i,
  /^protection\s+des\s+donnees\b/i,
  /^informations?\s+(?:legales?|reglementaires?)\b/i,
  /^conditions?\s+generales?\b/i,
  /^(?:cgu|cgv)\b/i,
  /^plan\s+du\s+site\b/i,
  /^(?:©|copyright)\b/i,
  /^tous\s+droits\s+reserves\b/i,
  /^\(?[0-9]+\)\s+/, // Footnote lines like "(1) Sous réserve..."
  /^\*+\s*/, // Footnote lines starting with "*"
  /^en\s+savoir\s+plus$/i,
  /^decouvrir$/i,
  /^liens?\s+utiles?$/i,
  /^espace\s+client$/i,
  /^connexion$/i,
  /^se\s+connecter$/i,
];

const BOILERPLATE_LEGAL_FOOTER_PATTERNS: RegExp[] = [
  ...BOILERPLATE_HEADING_PATTERNS,
  /\b(?:mentions?\s+legales?|politique\s+de\s+confidentialite|gestion\s+des\s+cookies|parametres?\s+des\s+cookies|tous\s+droits\s+reserves|all\s+rights\s+reserved|copyright\s+©?)\b/i,
  /\b(?:numero\s+vert\s+gratuit|appel\s+gratuit|appel\s+non\s+surtaxe|service\s+et\s+appel\s+gratuits?|service\s+client\s+gratuit)\b/i,
  /\b(?:cookies?\s+strictement\s+necessaires|accepter\s+les\s+cookies|refuser\s+les\s+cookies)\b/i,
];

/**
 * Returns true if a heading is UI chrome, legal boilerplate, footer nav, or a footnote marker
 * (e.g. "Détails des conditions", "Mentions légales", "Gestion des cookies").
 */
export function isBoilerplateHeading(raw: string): boolean {
  const cleaned = cleanWhitespace(raw);
  if (cleaned.length < 4) return true;
  const norm = normalizeForComparison(cleaned).replace(/[.:!?]+$/, "").trim();
  if (!norm || norm.length < 4) return true;
  if (BOILERPLATE_HEADING_EXACT.has(norm)) return true;
  return BOILERPLATE_HEADING_PATTERNS.some((re) => re.test(norm));
}

/**
 * Filters raw H2 claims strictly at the signal/presentation layer without altering
 * stored homepage_messaging 1.0.0 snapshots or diff hashes.
 */
export function filterMeaningfulHeadings(
  headings: Array<string | null | undefined>,
  maxItems = 8
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of headings) {
    const cleaned = cleanWhitespace(raw || "");
    if (!cleaned || isBoilerplateHeading(cleaned)) continue;
    const key = normalizeForComparison(cleaned);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * Detects legal footers, cookie banners, and non-offer boilerplate sentences so
 * promo theme analyzers never count them as promotional claims.
 */
export function isBoilerplateLegalText(raw: string): boolean {
  const cleaned = cleanWhitespace(raw);
  if (cleaned.length < 4) return true;
  if (isBoilerplateHeading(cleaned)) return true;
  const norm = normalizeForComparison(cleaned);
  return BOILERPLATE_LEGAL_FOOTER_PATTERNS.some((re) => re.test(norm));
}

/* =========================================================================
 * 2. Active Ad Creative Deduplication
 * ========================================================================= */

function normalizeCopySignature(headline: string | null, body: string | null): string {
  const h = normalizeForComparison(headline || "").replace(/[^a-z0-9€$%]+/g, " ").trim();
  const b = normalizeForComparison(body || "").replace(/[^a-z0-9€$%]+/g, " ").trim();
  return `${h}||${b}`;
}

export function hasReadableCreativeCopy(
  headline: string | null | undefined,
  body: string | null | undefined
): boolean {
  const combined = `${headline || ""} ${body || ""}`.replace(/[^a-zA-Z0-9À-ÿ€$%]+/g, "").trim();
  return combined.length >= 4;
}

/**
 * Deduplicates repeated ad copies / creative variants across a Meta Ad Library snapshot
 * so repeated placements/variants count as ONE unique creative.
 */
export function deduplicateSampleAds(
  sampleAds: SampleAdItem[] | undefined
): DeduplicatedAdCreative[] {
  if (!Array.isArray(sampleAds) || sampleAds.length === 0) return [];

  const byKey = new Map<string, DeduplicatedAdCreative>();

  sampleAds.forEach((ad, idx) => {
    const headline = cleanWhitespace(ad.headline || "") || null;
    const body = cleanWhitespace(ad.body || "") || null;
    const ctaText = cleanWhitespace(ad.ctaText || "") || null;
    const archiveId = cleanWhitespace(ad.adArchiveId || "") || null;
    const snapshotUrl = sanitizeHttpUrl(ad.snapshotUrl);
    const landingUrl = sanitizeHttpUrl(ad.landingUrl);
    const imageUrls = Array.isArray(ad.imageUrls)
      ? ad.imageUrls
          .map((u) => sanitizeHttpUrl(u))
          .filter((u): u is string => Boolean(u))
      : [];
    const platforms = Array.isArray(ad.platforms)
      ? [...new Set(ad.platforms.map((p) => cleanWhitespace(p).toLowerCase()).filter(Boolean))]
      : [];
    const hasVideo = Boolean(ad.hasVideo);
    const startDate = cleanWhitespace(ad.startDate || "") || null;

    const readable = hasReadableCreativeCopy(headline, body);
    const key = readable
      ? `copy:${normalizeCopySignature(headline, body)}`
      : imageUrls[0]
        ? `media:${imageUrls[0]}`
        : archiveId
          ? `id:${archiveId}`
          : `media-idx:${idx}`;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        adArchiveId: archiveId,
        adArchiveIds: archiveId ? [archiveId] : [],
        headline,
        body,
        ctaText,
        platforms,
        startDate,
        snapshotUrl,
        landingUrl,
        imageUrls: [...new Set(imageUrls)],
        hasVideo,
        variantCount: 1,
      });
    } else {
      existing.variantCount += 1;
      if (archiveId && !existing.adArchiveIds.includes(archiveId)) {
        existing.adArchiveIds.push(archiveId);
      }
      if (!existing.adArchiveId && archiveId) existing.adArchiveId = archiveId;
      for (const p of platforms) {
        if (!existing.platforms.includes(p)) existing.platforms.push(p);
      }
      for (const img of imageUrls) {
        if (!existing.imageUrls.includes(img)) existing.imageUrls.push(img);
      }
      if (!existing.snapshotUrl && snapshotUrl) existing.snapshotUrl = snapshotUrl;
      if (!existing.landingUrl && landingUrl) existing.landingUrl = landingUrl;
      if (!existing.ctaText && ctaText) existing.ctaText = ctaText;
      if (hasVideo) existing.hasVideo = true;
      if (!existing.startDate && startDate) existing.startDate = startDate;
    }
  });

  return [...byKey.values()];
}

/* =========================================================================
 * 3. Deterministic Reasons to Believe (2-3 cited items, boilerplate-free)
 * ========================================================================= */

export function deriveReasonsToBelieve(params: {
  messagingObs?: ObservationRecord;
  messagingVal?: Partial<HomepageMessagingValue> | null;
  adsSnapshotObs?: ObservationRecord;
  adsVal?: Partial<PaidAdsValue> | null;
  effectiveStartUrl?: string;
}): ReasonToBelieveItem[] {
  const results: ReasonToBelieveItem[] = [];
  const seenClaims = new Set<string>();

  const msgOk = !params.messagingObs || params.messagingObs.status === "ok";
  const msg = msgOk ? params.messagingVal : null;
  const pageUrl = sanitizeHttpUrl(
    msg?.finalUrl || msg?.sourceUrl || params.effectiveStartUrl || ""
  );
  const pageDate = msg?.capturedAt || params.messagingObs?.fetchedAt || "";

  const pushRtb = (item: Omit<ReasonToBelieveItem, "id">) => {
    const clean = cleanWhitespace(item.claim);
    if (!clean || clean.length < 6 || isBoilerplateHeading(clean)) return;
    const norm = normalizeForComparison(clean);
    if (seenClaims.has(norm)) return;
    seenClaims.add(norm);
    results.push({
      id: `rtb-${results.length + 1}`,
      ...item,
      claim: clean.slice(0, 220),
    });
  };

  if (msg && pageUrl) {
    const meaningfulH2s = filterMeaningfulHeadings(msg.h2Claims || [], 4);
    for (const h2 of meaningfulH2s) {
      if (results.length >= 2) break;
      pushRtb({
        claim: h2,
        sourceLabel: "Homepage section",
        sourceUrl: pageUrl,
        capturedAt: pageDate,
        evidenceRef: params.messagingObs?.id ? `homepage:${params.messagingObs.id}` : undefined,
        inferred: false,
      });
    }

    for (const promo of msg.promoSnippets || []) {
      if (results.length >= 3) break;
      if (isBoilerplateLegalText(promo)) continue;
      pushRtb({
        claim: promo,
        sourceLabel: "Homepage highlight",
        sourceUrl: pageUrl,
        capturedAt: pageDate,
        evidenceRef: params.messagingObs?.id ? `homepage:${params.messagingObs.id}` : undefined,
        inferred: false,
      });
    }
  }

  // Supplement up to 3 from distinct active ads if needed
  const adsOk = params.adsSnapshotObs?.status === "ok" && params.adsVal?.mode === "advertiser_snapshot";
  if (adsOk && results.length < 3) {
    const uniqueAds = deduplicateSampleAds(params.adsVal?.sampleAds);
    for (const ad of uniqueAds) {
      if (results.length >= 3) break;
      const claim = ad.headline || ad.body;
      const url = ad.snapshotUrl || ad.landingUrl;
      if (!claim || !url) continue;
      pushRtb({
        claim,
        sourceLabel: "Active Meta ad",
        sourceUrl: url,
        capturedAt: ad.startDate || params.adsSnapshotObs?.fetchedAt || "",
        evidenceRef: ad.adArchiveId ? `ad:${ad.adArchiveId}` : undefined,
        inferred: false,
      });
    }
  }

  return results.slice(0, 3);
}

/* =========================================================================
 * 4. Visual Branding & Copy Showcase Gallery (1 Hero + 2 Distinct Ads)
 * ========================================================================= */

function inferCopyTakeaway(text: string, fallback: string): string {
  const norm = normalizeForComparison(text);
  if (/gratuit|0\s*€|sans frais|moins chere|moins cher|free/.test(norm)) {
    return "Leads with price-leadership and low/zero-fee accessibility to lower switching friction.";
  }
  if (/voyage|etranger|devises|international/.test(norm)) {
    return "Targets mobile, internationally active customers with travel-friendly card benefits.";
  }
  if (/recommander|confiance|client|elu|prefere|note/.test(norm)) {
    return "Anchors brand trust on social proof, peer recommendation, and customer satisfaction.";
  }
  if (/epargne|bourse|livret|invest|patrimoine/.test(norm)) {
    return "Broadens perception beyond everyday checking toward full-service savings and wealth.";
  }
  if (/offert|bonus|prime|bienvenue|pink/.test(norm)) {
    return "Uses time-bound welcome incentives to accelerate immediate account openings.";
  }
  return fallback;
}

export function buildVisualShowcaseCards(params: {
  brandName: string;
  effectiveStartUrl: string;
  messagingObs?: ObservationRecord;
  messagingVal?: Partial<HomepageMessagingValue> | null;
  adsSnapshotObs?: ObservationRecord;
  adsVal?: Partial<PaidAdsValue> | null;
  pinnedBrandingCaptures?: Array<{
    id: string;
    slotKey: string;
    title: string;
    notes: string;
    mimeType: string;
    fileUrl: string;
    createdAt: string;
  }>;
}): VisualShowcaseItem[] {
  const cards: VisualShowcaseItem[] = [];
  const brandingCaptures = params.pinnedBrandingCaptures || [];
  const heroCapture =
    brandingCaptures.find(
      (c) => c.slotKey === "homepage_hero_screenshot" && c.mimeType.startsWith("image/")
    ) ||
    brandingCaptures.find((c) => c.mimeType.startsWith("image/")) ||
    null;

  const msgOk = params.messagingObs?.status === "ok";
  const msg = msgOk ? params.messagingVal : null;
  const heroUrl = sanitizeHttpUrl(
    msg?.finalUrl || msg?.sourceUrl || params.effectiveStartUrl
  );
  const heroPhrase =
    msg?.h1Claims?.[0] ||
    msg?.title ||
    msg?.metaDescription ||
    `${params.brandName} homepage positioning not captured yet`;
  const heroDate =
    msg?.capturedAt ||
    params.messagingObs?.fetchedAt ||
    heroCapture?.createdAt ||
    "";

  cards.push({
    id: "showcase-homepage-hero",
    kind: "homepage_hero",
    title: "Homepage Hero",
    imageUrl: heroCapture ? `${heroCapture.fileUrl}?inline=1` : null,
    signaturePhrase: heroPhrase,
    visualCue: heroCapture
      ? heroCapture.notes
        ? `Pinned screenshot: ${heroCapture.title} — ${heroCapture.notes}`
        : `Pinned screenshot: ${heroCapture.title}`
      : msgOk
        ? "Live homepage copy captured — pin a homepage screenshot below to preserve layout, palette & typography."
        : "Public webpage unavailable — pin a manual homepage screenshot below to complete the visual audit.",
    takeaway: msgOk
      ? inferCopyTakeaway(
          `${heroPhrase} ${msg?.metaDescription || ""}`,
          "Establishes the primary above-the-fold positioning promise presented to first-time visitors."
        )
      : "Requires a captured homepage or pinned screenshot to assess visual hierarchy and hero positioning.",
    inferred: true,
    sourceLabel: "Homepage",
    sourceUrl: heroUrl,
    capturedAt: heroDate,
    evidenceRef: params.messagingObs?.id ? `homepage:${params.messagingObs.id}` : undefined,
    isPinnedCapture: Boolean(heroCapture),
  });

  // Pick 2 distinct active ads (preferring creatives with readable copy + image preview)
  const adsOk =
    params.adsSnapshotObs?.status === "ok" &&
    params.adsVal?.mode === "advertiser_snapshot";
  if (adsOk) {
    const uniqueAds = deduplicateSampleAds(params.adsVal?.sampleAds);
    const ranked = [...uniqueAds].sort((a, b) => {
      const scoreA =
        (a.imageUrls.length > 0 ? 4 : 0) +
        (hasReadableCreativeCopy(a.headline, a.body) ? 2 : 0) +
        (a.snapshotUrl ? 1 : 0);
      const scoreB =
        (b.imageUrls.length > 0 ? 4 : 0) +
        (hasReadableCreativeCopy(b.headline, b.body) ? 2 : 0) +
        (b.snapshotUrl ? 1 : 0);
      return scoreB - scoreA;
    });

    const selectedAds = ranked.slice(0, 2);
    selectedAds.forEach((ad, idx) => {
      const phrase =
        ad.headline ||
        ad.body ||
        (ad.hasVideo
          ? "Video-only creative (no readable text caption in snapshot)"
          : "Visual-only creative (no readable text copy in snapshot)");
      const platformText =
        ad.platforms.length > 0
          ? ad.platforms.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join(", ")
          : "Meta placements";
      const formatCue = ad.imageUrls.length > 0
        ? `${platformText} · Creative visual preview available`
        : ad.hasVideo
          ? `${platformText} · Video asset (open ad link to inspect visual)`
          : `${platformText} · Text snapshot (pin creative visual or open Ad Library)`;

      cards.push({
        id: `showcase-ad-${ad.adArchiveId || idx + 1}`,
        kind: "ad_creative",
        title: `Active Ad Creative #${idx + 1}`,
        imageUrl: ad.imageUrls[0] || null,
        signaturePhrase: phrase,
        visualCue: formatCue,
        takeaway: hasReadableCreativeCopy(ad.headline, ad.body)
          ? inferCopyTakeaway(
              `${ad.headline || ""} ${ad.body || ""}`,
              "Reinforces paid acquisition messaging with a direct benefit-led creative angle."
            )
          : "Media-only creative without extractable copy; inspect the linked Ad Library preview before drawing conclusions.",
        inferred: true,
        sourceLabel: "Meta Ad Library",
        sourceUrl: ad.snapshotUrl || ad.landingUrl,
        landingUrl: ad.landingUrl,
        capturedAt: ad.startDate || params.adsSnapshotObs?.fetchedAt || "",
        platforms: ad.platforms,
        variantCount: ad.variantCount,
        evidenceRef: ad.adArchiveId ? `ad:${ad.adArchiveId}` : undefined,
      });
    });
  }

  return cards;
}

/* =========================================================================
 * 5. Honest Promo Theme Pilot: "free"
 *    - Matches: gratuit(e/s/es), 0€ / 0 €, sans frais, free
 *    - Excludes: boilerplate/legal footers, duplicates, false monetary hits (100 €, 150 €)
 *    - Separates: Matching/Eligible Pages vs. Unique Active Creatives
 *    - Retains: attached offer conditions (sous conditions, *, selon utilisation, etc.)
 *    - Flags: unreadable media-only / video assets honestly
 * ========================================================================= */

export const FREE_THEME_TOKENS = [
  "gratuit",
  "gratuite",
  "0€",
  "0 €",
  "sans frais",
  "free",
];

const FREE_TOKEN_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "gratuit", regex: /\bgratuit(?:e|s|es)?\b/gi },
  // Strict zero-euro check: NEVER matches 100 €, 150 €, 80€, 10 €, 0.50 €
  { label: "0 €", regex: /(?<![\d,.])0(?:[.,]00)?\s*€(?![\d])/gi },
  { label: "sans frais", regex: /\bsans\s+frais\b/gi },
  // Exclude hyphenated non-price idioms like risk-free / duty-free / hassle-free
  { label: "free", regex: /(?<![a-zA-Z-])\bfree\b(?![-][a-zA-Z])/gi },
];

const CONDITION_PATTERNS: RegExp[] = [
  /sous\s+conditions?(?:\s+d['’][^.;,\n]{2,55}|\s+de\s+[^.;,\n]{2,55}|[^.;,\n]{0,45})?/gi,
  /selon\s+(?:utilisation|profil|conditions?)[^.;,\n]{0,45}/gi,
  /voir\s+(?:les\s+)?conditions[^.;,\n]{0,45}/gi,
  /hors\s+frais[^.;,\n]{0,45}/gi,
  /pendant\s+\d+\s+mois(?:\s+puis\s+[^.;,\n]{2,35})?/gi,
  /puis\s+\d+(?:[.,]\d+)?\s*€(?:\s*\/\s*mois)?/gi,
  /(?:subject\s+to\s+[^.;,\n]{2,50}|terms\s+(?:and\s+conditions\s+)?apply|conditions\s+apply)/gi,
];

function findFreeThemeMatchesInText(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const { regex } of FREE_TOKEN_PATTERNS) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      const verbatim = cleanWhitespace(m[0]);
      const key = verbatim.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        found.push(verbatim);
      }
    }
  }
  return found;
}

export function extractOfferConditions(texts: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  let sawAsterisk = false;

  for (const raw of texts) {
    const clean = cleanWhitespace(raw);
    if (!clean) continue;

    for (const re of CONDITION_PATTERNS) {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(clean)) !== null) {
        const cond = cleanWhitespace(m[0]).replace(/[,;:\s]+$/, "");
        if (!cond) continue;
        const key = normalizeForComparison(cond);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(cond);
        }
      }
    }

    if (/(?:gratuit(?:e|s|es)?|0(?:[.,]00)?\s*€|sans\s+frais|free)\s*\*+|\(\d\)|\*\s*$/i.test(clean) || /\*/.test(clean)) {
      sawAsterisk = true;
    }
  }

  if (sawAsterisk) {
    const hasAsteriskLabel = out.some((c) => c.includes("*"));
    if (!hasAsteriskLabel) {
      out.push("* (conditions/footnote attached)");
    }
  }

  return out.slice(0, 4);
}

function canonicalizeUrlKey(rawUrl: string | null | undefined, fallbackId: string): string {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return `id:${fallbackId}`;
  try {
    const u = new URL(safe);
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.hostname.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return safe.toLowerCase();
  }
}

export function analyzeFreePromoTheme(params: {
  pages: FreePromoPageInput[];
  sampleAds?: SampleAdItem[];
  adsCapturedAt?: string;
  adsSnapshotOk?: boolean;
  adsTruncated?: boolean;
  rawSavedAdCount?: number;
}): FreePromoThemeReport {
  // 1. Evaluate unique eligible pages (each canonical URL counted once)
  const seenPageKeys = new Set<string>();
  let eligiblePages = 0;
  let excludedBoilerplateCount = 0;
  const matchedPages: FreePromoMatchedItem[] = [];

  for (const page of params.pages) {
    if (page.status && page.status !== "ok") continue;
    const pageKey = canonicalizeUrlKey(page.url, page.id);
    if (seenPageKeys.has(pageKey)) continue;
    seenPageKeys.add(pageKey);

    const nonBoilerplateTexts: string[] = [];
    for (const rawText of page.texts) {
      const cleaned = cleanWhitespace(rawText);
      if (!cleaned) continue;
      if (isBoilerplateLegalText(cleaned)) {
        excludedBoilerplateCount += 1;
        continue;
      }
      nonBoilerplateTexts.push(cleaned);
    }

    if (nonBoilerplateTexts.length === 0) continue;
    eligiblePages += 1;

    const matchedTerms: string[] = [];
    const matchedSnippets: string[] = [];
    const seenTerms = new Set<string>();

    for (const snippet of nonBoilerplateTexts) {
      const hits = findFreeThemeMatchesInText(snippet);
      if (hits.length > 0) {
        matchedSnippets.push(snippet);
        for (const h of hits) {
          const k = h.toLowerCase();
          if (!seenTerms.has(k)) {
            seenTerms.add(k);
            matchedTerms.push(h);
          }
        }
      }
    }

    if (matchedTerms.length > 0) {
      // Extract conditions from matched snippets + full non-boilerplate context
      const conditions = extractOfferConditions(matchedSnippets);
      matchedPages.push({
        id: page.id,
        kind: "page",
        title: cleanWhitespace(page.title) || "Captured page",
        matchedTerms,
        excerpt: matchedSnippets[0].slice(0, 220),
        conditions,
        capturedAt: page.capturedAt,
        sourceUrl: sanitizeHttpUrl(page.url),
        sourceLabel: "Captured page",
      });
    }
  }

  // 2. Evaluate unique active creatives (strictly separated from pages, deduplicated)
  const rawAds = params.adsSnapshotOk === false ? [] : params.sampleAds || [];
  const rawSavedAdCount =
    params.adsSnapshotOk === false
      ? 0
      : Math.max(params.rawSavedAdCount ?? rawAds.length, rawAds.length);
  const uniqueCreatives = deduplicateSampleAds(rawAds);
  const duplicateVariantsCollapsed = Math.max(0, rawAds.length - uniqueCreatives.length);

  let eligibleCreatives = 0;
  const matchedCreatives: FreePromoMatchedItem[] = [];
  const unreadableAssets: UnreadableMediaAsset[] = [];

  for (const ad of uniqueCreatives) {
    const readable = hasReadableCreativeCopy(ad.headline, ad.body);
    const adDate = ad.startDate || params.adsCapturedAt || "";
    const adUrl = ad.snapshotUrl || ad.landingUrl;

    if (!readable) {
      const reason = ad.hasVideo
        ? "Video-only creative — audio/frames not transcribed in snapshot"
        : ad.imageUrls.length > 0
          ? "Image-only creative — text inside graphic not extracted"
          : "Media-only creative — no readable copy in snapshot";
      unreadableAssets.push({
        id: ad.adArchiveId || ad.key,
        title: ad.ctaText ? `Media-only ad (${ad.ctaText})` : "Media-only ad creative",
        reason,
        capturedAt: adDate,
        sourceUrl: adUrl,
        landingUrl: ad.landingUrl,
        platforms: ad.platforms,
        hasVideo: ad.hasVideo,
        variantCount: ad.variantCount,
      });
      continue;
    }

    const parts = [ad.headline || "", ad.body || ""].filter((p) => {
      const c = cleanWhitespace(p);
      if (!c) return false;
      if (isBoilerplateLegalText(c)) {
        excludedBoilerplateCount += 1;
        return false;
      }
      return true;
    });

    if (parts.length === 0) {
      continue;
    }

    eligibleCreatives += 1;
    const combined = parts.join(" — ");
    const matchedTerms = findFreeThemeMatchesInText(combined);

    if (matchedTerms.length > 0) {
      const conditions = extractOfferConditions(parts);
      matchedCreatives.push({
        id: ad.adArchiveId || ad.key,
        kind: "creative",
        title: ad.headline || parts[0].slice(0, 90),
        matchedTerms,
        excerpt: combined.slice(0, 220),
        conditions,
        capturedAt: adDate,
        sourceUrl: adUrl,
        landingUrl: ad.landingUrl,
        sourceLabel: "Meta Ad Library",
        platforms: ad.platforms,
        variantCount: ad.variantCount,
        captionOnlyNote: ad.hasVideo
          ? "Video caption analyzed; visual/audio track not transcribed"
          : null,
      });
    }
  }

  return {
    theme: "free",
    tokensMonitored: FREE_THEME_TOKENS,
    pages: {
      matchingCount: matchedPages.length,
      eligibleCount: eligiblePages,
      excludedBoilerplateCount,
      items: matchedPages,
    },
    creatives: {
      matchingCount: matchedCreatives.length,
      eligibleCount: eligibleCreatives,
      uniqueCreativeCount: uniqueCreatives.length,
      rawSavedAdCount,
      duplicateVariantsCollapsed,
      unreadableMediaCount: unreadableAssets.length,
      truncatedSnapshot: Boolean(params.adsTruncated),
      items: matchedCreatives,
      unreadableAssets,
    },
    methodologyCaveat:
      "Counts unique captured pages and deduplicated active ad creatives separately. Does not represent ad spend, impressions, or audience reach; media-only/video assets without readable copy are flagged separately.",
  };
}

/**
 * Convenience wrapper building the "free" theme pilot directly from BrandWorkspace observations.
 */
export function analyzeBrandFreePromoTheme(params: {
  messagingObs?: ObservationRecord;
  messagingVal?: Partial<HomepageMessagingValue> | null;
  adsSnapshotObs?: ObservationRecord;
  adsVal?: Partial<PaidAdsValue> | null;
  extraPages?: FreePromoPageInput[];
}): FreePromoThemeReport {
  const pages: FreePromoPageInput[] = [];

  if (params.messagingObs && params.messagingVal) {
    const msg = params.messagingVal;
    pages.push({
      id: params.messagingObs.id,
      title: msg.title || msg.h1Claims?.[0] || "Monitored Homepage",
      url: msg.finalUrl || msg.sourceUrl || null,
      capturedAt: msg.capturedAt || params.messagingObs.fetchedAt,
      status: params.messagingObs.status,
      texts: [
        msg.title || "",
        msg.metaDescription || "",
        ...(msg.h1Claims || []),
        ...(msg.h2Claims || []),
        ...(msg.promoSnippets || []),
      ].filter(Boolean),
    });
  }

  if (params.extraPages?.length) {
    pages.push(...params.extraPages);
  }

  const adsOk =
    params.adsSnapshotObs?.status === "ok" &&
    params.adsVal?.mode === "advertiser_snapshot";

  return analyzeFreePromoTheme({
    pages,
    sampleAds: adsOk ? params.adsVal?.sampleAds : [],
    adsCapturedAt: params.adsSnapshotObs?.fetchedAt || "",
    adsSnapshotOk: adsOk,
    adsTruncated: Boolean(adsOk && params.adsVal?.truncated),
    rawSavedAdCount: adsOk
      ? params.adsVal?.activeAdCount ?? params.adsVal?.adsReturned ?? params.adsVal?.sampleAds?.length ?? 0
      : 0,
  });
}
