export const CAMPAIGN_CHANNELS = [
  "meta",
  "google_youtube",
  "tiktok",
  "linkedin",
  "tv_cinema",
  "ooh_print",
  "sponsoring",
  "events",
  "partnerships",
  "press",
] as const;

export type CampaignChannel = (typeof CAMPAIGN_CHANNELS)[number];

export const ACTIVATION_CHANNELS = [
  "sponsoring",
  "events",
  "tv_cinema",
  "ooh_print",
  "partnerships",
  "press",
] as const;

export type ActivationChannel = (typeof ACTIVATION_CHANNELS)[number];

export const CAMPAIGN_FORMATS = [
  "video",
  "image",
  "carousel",
  "activation_event",
  "print_ooh",
] as const;

export type CampaignFormat = (typeof CAMPAIGN_FORMATS)[number];

export const CAMPAIGN_THEMES = [
  "premium_metal",
  "everyday_banking",
  "travel",
  "savings_investing",
  "credit_mortgage",
  "youth",
  "brand_sponsoring",
  "other",
] as const;

export type CampaignTheme = (typeof CAMPAIGN_THEMES)[number];

export const CAMPAIGN_TARGET_SEGMENTS = [
  "premium_affluent",
  "mass_market",
  "youth_student",
  "travelers",
  "pro_sme",
  "general_brand",
] as const;

export type CampaignTargetSegment = (typeof CAMPAIGN_TARGET_SEGMENTS)[number];

export const CAMPAIGN_PROVENANCES = ["observed", "inferred"] as const;

export type CampaignProvenance = (typeof CAMPAIGN_PROVENANCES)[number];

export const CAMPAIGN_SOURCE_TYPES = [
  "manual",
  "treg_meta_ads",
  "treg_google_ads",
  "treg_tiktok_ads",
  "treg_linkedin_ads",
  "agent_activation",
  "hybrid",
] as const;

export type CampaignSourceType = (typeof CAMPAIGN_SOURCE_TYPES)[number];

export function normalizeCampaignChannel(
  raw: unknown,
  fallback: CampaignChannel = "meta",
): CampaignChannel {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if ((CAMPAIGN_CHANNELS as readonly string[]).includes(clean)) {
      return clean as CampaignChannel;
    }
  }
  return fallback;
}

export function isActivationChannel(raw: unknown): raw is ActivationChannel {
  return (
    typeof raw === "string" &&
    (ACTIVATION_CHANNELS as readonly string[]).includes(
      raw.trim().toLowerCase(),
    )
  );
}

export function normalizeCampaignFormat(
  raw: unknown,
  fallback: CampaignFormat = "image",
): CampaignFormat {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if ((CAMPAIGN_FORMATS as readonly string[]).includes(clean)) {
      return clean as CampaignFormat;
    }
  }
  return fallback;
}

export function normalizeCampaignTheme(
  raw: unknown,
  fallback: CampaignTheme = "other",
): CampaignTheme {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if ((CAMPAIGN_THEMES as readonly string[]).includes(clean)) {
      return clean as CampaignTheme;
    }
  }
  return fallback;
}

export function normalizeCampaignTargetSegment(
  raw: unknown,
  fallback: CampaignTargetSegment = "general_brand",
): CampaignTargetSegment {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if ((CAMPAIGN_TARGET_SEGMENTS as readonly string[]).includes(clean)) {
      return clean as CampaignTargetSegment;
    }
  }
  return fallback;
}

export function normalizeCampaignProvenance(
  raw: unknown,
  fallback: CampaignProvenance = "observed",
): CampaignProvenance {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if ((CAMPAIGN_PROVENANCES as readonly string[]).includes(clean)) {
      return clean as CampaignProvenance;
    }
  }
  return fallback;
}

export function normalizeCampaignSourceType(
  raw: unknown,
  fallback: CampaignSourceType = "manual",
): CampaignSourceType {
  if (typeof raw === "string") {
    const clean = raw.trim().toLowerCase();
    if ((CAMPAIGN_SOURCE_TYPES as readonly string[]).includes(clean)) {
      return clean as CampaignSourceType;
    }
  }
  return fallback;
}

export function normalizeCountryCode(raw: unknown, fallback = "FR"): string {
  if (typeof raw === "string") {
    const clean = raw.trim().toUpperCase();
    if (/^[A-Z]{2,3}$/.test(clean)) return clean;
  }
  return fallback;
}

export function normalizeConfidenceScore(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const rounded = Math.round(raw);
  return Math.max(0, Math.min(100, rounded));
}

export function defaultFormatForActivationChannel(
  channel: ActivationChannel,
): CampaignFormat {
  switch (channel) {
    case "tv_cinema":
      return "video";
    case "ooh_print":
      return "print_ooh";
    default:
      return "activation_event";
  }
}

export function inferCampaignFormatFromAds(
  ads: Array<{
    displayFormat?: string | null;
    imageUrls?: string[];
    videoPreviewUrl?: string | null;
    videoHdUrl?: string | null;
    videoSdUrl?: string | null;
    videoUrl?: string | null;
    hasVideo?: boolean;
  }>,
  channel: CampaignChannel = "meta",
): CampaignFormat {
  if (channel === "ooh_print") return "print_ooh";
  if (
    channel === "sponsoring" ||
    channel === "events" ||
    channel === "partnerships" ||
    channel === "press"
  ) {
    return "activation_event";
  }
  if (channel === "tv_cinema") return "video";

  let hasVideo = false;
  let hasCarousel = false;
  for (const ad of ads) {
    const fmt = String(ad.displayFormat || "").toUpperCase();
    if (
      fmt.includes("VIDEO") ||
      ad.hasVideo ||
      ad.videoPreviewUrl ||
      ad.videoHdUrl ||
      ad.videoSdUrl ||
      ad.videoUrl
    ) {
      hasVideo = true;
    }
    if (
      fmt.includes("CAROUSEL") ||
      fmt === "DCO" ||
      fmt === "DPA" ||
      (Array.isArray(ad.imageUrls) && ad.imageUrls.length >= 2)
    ) {
      hasCarousel = true;
    }
  }
  if (hasVideo) return "video";
  if (hasCarousel) return "carousel";
  return "image";
}

export function inferCampaignThemeFromText(
  text: string,
  channel: CampaignChannel = "meta",
): CampaignTheme {
  const norm = String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (
    channel === "sponsoring" ||
    channel === "events" ||
    channel === "partnerships" ||
    /\b(sponsor|sponsoring|partenaire|festival|roland[- ]garros|jo|olymp|tournoi|naming)\b/i.test(
      norm,
    )
  ) {
    return "brand_sponsoring";
  }
  if (
    /\b(metal|black|gold|world elite|infinite|premium|privee|patrimoine|ultim\s*metal)\b/i.test(
      norm,
    )
  ) {
    return "premium_metal";
  }
  if (
    /\b(voyage|voyageur|etranger|devises|fx|travel|sans frais a l['’]?etranger|multidevise)\b/i.test(
      norm,
    )
  ) {
    return "travel";
  }
  if (
    /\b(epargne|livret|bourse|pea|assurance[- ]vie|invest|placement|trading|etf|crypto|per)\b/i.test(
      norm,
    )
  ) {
    return "savings_investing";
  }
  if (
    /\b(credit|pret|immobilier|conso|hypotheque|rachat|mortgage|loan)\b/i.test(
      norm,
    )
  ) {
    return "credit_mortgage";
  }
  if (
    /\b(jeune|jeunes|etudiant|etudiants|18-25|ado|mineur|campus|student|youth|freedom)\b/i.test(
      norm,
    )
  ) {
    return "youth";
  }
  if (
    /\b(compte courant|compte bancaire|carte gratuite|quotidien|salaire|virement|cashback|bienvenue|offert|0\s*€)\b/i.test(
      norm,
    )
  ) {
    return "everyday_banking";
  }
  return "other";
}

export function inferTargetSegmentFromText(
  text: string,
): CampaignTargetSegment {
  const norm = String(text || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");

  if (
    /\b(pro|entreprise|independant|business|freelance|pme|tpe|sme|b2b|dirigeant)\b/i.test(
      norm,
    )
  ) {
    return "pro_sme";
  }
  if (
    /\b(jeune|jeunes|etudiant|etudiants|campus|student|youth|18-24|18-25|ado|mineur)\b/i.test(
      norm,
    )
  ) {
    return "youth_student";
  }
  if (/\b(voyage|voyageur|etranger|devises|travel|expat)\b/i.test(norm)) {
    return "travelers";
  }
  if (
    /\b(metal|black|infinite|premium|privee|patrimoine|affluent|haut de gamme|wealth)\b/i.test(
      norm,
    )
  ) {
    return "premium_affluent";
  }
  if (
    /\b(compte courant|compte bancaire|quotidien|offert|bienvenue|cashback|livret)\b/i.test(
      norm,
    )
  ) {
    return "mass_market";
  }
  return "general_brand";
}
