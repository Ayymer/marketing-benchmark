import type { AppDbOrTx } from "../db/client.js";
import {
  type AnalyzedCampaign,
  analyzeCampaign,
  formatCompactNumber,
  summarizeCampaignPortfolio,
} from "../shared/campaign-insights.js";
import type { FeedEvent } from "../shared/feed-types.js";
import {
  type BrandInput,
  CAPABILITY_LABELS,
  type CapabilityId,
  type CommsMarTechValue,
  type CompanyIdentityValue,
  type HomepageMessagingValue,
  type MobileAppValue,
  type ObservationRecord,
  type OffersPricingValue,
} from "../shared/types.js";
import {
  escapeMarkdownCode,
  escapeMarkdownText,
  escapeMarkdownUrl,
  sanitizeHttpUrl,
} from "../shared/url-sanitize.js";
import {
  redactExplicitSecretsOnly,
  redactSecretValue,
  sanitizeOutboundString,
} from "./agent-sanitizer.js";
import { listBrandSearchSnippets } from "./branding-evidence-service.js";
import {
  type BrandProfileField,
  type BrandProfileRecord,
  getBrandProfile,
} from "./branding-service.js";
import { listBrandCampaigns } from "./campaigns-service.js";
import { listBrandManualCaptures } from "./captures-service.js";
import { getProjectFeed } from "./feed-service.js";
import {
  listExternalCommsItems,
  listSecurityIncidentItems,
} from "./libraries-service.js";
import { listBrandOffers, listProjectPriceChart } from "./offers-service.js";
import { getProjectDetail } from "./projects-service.js";
import {
  assertWorkspaceId,
  formatIso,
  getScopedBrand,
  getScopedProject,
} from "./workspace-scope.js";

export type ProjectDetailData = NonNullable<
  Awaited<ReturnType<typeof getProjectDetail>>
>;

const PROFILE_FIELD_LABELS: Array<{ field: BrandProfileField; label: string }> =
  [
    { field: "targetAudience", label: "Target Audience" },
    { field: "valueProposition", label: "Value Proposition" },
    { field: "toneOfVoice", label: "Tone of Voice" },
    { field: "visualGuidelines", label: "Visual Guidelines" },
    { field: "editorialNotes", label: "Editorial Notes" },
  ];

const SAFE_INTERNAL_CAPTURE_URL_RE = /^\/api\/captures\/[A-Za-z0-9_-]+\/file$/;

function scrubRawText(
  raw: string | null | undefined,
  secretsToScrub: string[],
): string {
  if (raw === null || raw === undefined) return "";
  return sanitizeOutboundString(redactSecretValue(String(raw), secretsToScrub));
}

function mdText(
  raw: string | null | undefined,
  secretsToScrub: string[],
  maxLen?: number,
): string {
  const scrubbed = scrubRawText(raw, secretsToScrub);
  const sliced =
    maxLen !== undefined && scrubbed.length > maxLen
      ? `${scrubbed.slice(0, maxLen).trimEnd()}…`
      : scrubbed;
  return escapeMarkdownText(sliced);
}

function mdCode(
  raw: string | null | undefined,
  secretsToScrub: string[],
): string {
  return escapeMarkdownCode(scrubRawText(raw, secretsToScrub));
}

function mdSafeUrl(
  rawUrl: string | null | undefined,
  secretsToScrub: string[],
): string | null {
  const safe = escapeMarkdownUrl(rawUrl);
  if (!safe) return null;
  const scrubbed = scrubRawText(safe, secretsToScrub);
  if (!/^https?:\/\//i.test(scrubbed)) return null;
  return scrubbed;
}

function mdLink(
  label: string,
  rawUrl: string | null | undefined,
  secretsToScrub: string[],
  maxLabelLen = 80,
): string {
  const safeLabel = mdText(label, secretsToScrub, maxLabelLen) || "Source";
  const safeUrl = mdSafeUrl(rawUrl, secretsToScrub);
  if (!safeUrl) return safeLabel;
  return `[${safeLabel}](${safeUrl})`;
}

function mdCellJoin(parts: string[]): string {
  const nonEmpty = parts.filter((p) => p && p.trim() !== "");
  return nonEmpty.length > 0 ? nonEmpty.join(" · ") : "—";
}

function getPrimaryObservation<T>(
  detail: ProjectDetailData,
  brandId: string,
  capability: CapabilityId,
): ObservationRecord<T> | null {
  const cell = detail.matrix.cells[capability]?.[brandId];
  if (!cell || cell.observations.length === 0) return null;
  return (cell.observations[0] as ObservationRecord<T> | undefined) ?? null;
}

function formatEffectiveStartUrl(brand: BrandInput): string {
  return (
    sanitizeHttpUrl(brand.overrides.entryUrl?.trim()) ||
    `https://${brand.domain}/`
  );
}

function formatLegalSummary(
  brand: BrandInput,
  companyObs: ObservationRecord<CompanyIdentityValue> | null,
  secretsToScrub: string[],
): string {
  const val = companyObs?.typedValue;
  const match = val?.match;
  const siren =
    match?.siren || val?.pinnedSiren || brand.overrides.legalEntityId || null;
  const name = match?.fullName || match?.legalName || null;
  if (name && siren) {
    return `${mdText(name, secretsToScrub, 60)} (SIREN \`${mdCode(siren, secretsToScrub)}\`)`;
  }
  if (name) return mdText(name, secretsToScrub, 60);
  if (siren) return `SIREN \`${mdCode(siren, secretsToScrub)}\``;
  return "—";
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function resolveHistoricalCutoff(
  detail: ProjectDetailData,
  requestedRunId?: string | null,
): string | null {
  if (!requestedRunId?.trim()) return null;
  const selectedRun =
    detail.runs.find((r) => r.id === requestedRunId.trim()) || null;
  if (!selectedRun) return null;
  const latestLayer1Run =
    detail.runs.find((r) => r.layerScope === "layer1") ||
    detail.runs[0] ||
    null;
  if (!latestLayer1Run || selectedRun.id === latestLayer1Run.id) return null;
  return selectedRun.completedAt || selectedRun.startedAt;
}

function formatAppSummary(
  appObs: ObservationRecord<MobileAppValue> | null,
  secretsToScrub: string[],
): string {
  const ios =
    appObs?.typedValue &&
    typeof appObs.typedValue === "object" &&
    appObs.typedValue.iosApp &&
    typeof appObs.typedValue.iosApp === "object"
      ? appObs.typedValue.iosApp
      : null;
  if (!ios) return "—";
  const parts: string[] = [];
  const rating = toFiniteNumber(ios.rating);
  const ratingCount = toFiniteNumber(ios.ratingCount);
  if (rating !== null) {
    const countStr =
      ratingCount !== null ? ` (${formatCompactNumber(ratingCount)})` : "";
    parts.push(`${rating.toFixed(1)}★${countStr}`);
  }
  if (typeof ios.version === "string" || typeof ios.version === "number") {
    const verStr = String(ios.version).trim();
    if (verStr) {
      parts.push(`v${mdText(verStr, secretsToScrub, 24)}`);
    }
  }
  if (parts.length > 0) return parts.join(" · ");
  return typeof ios.trackName === "string" && ios.trackName.trim()
    ? mdText(ios.trackName, secretsToScrub, 40)
    : "—";
}

function getProfileFieldBadge(
  profile: BrandProfileRecord,
  field: BrandProfileField,
): "[Locked]" | "[Inferred]" | "[Draft]" | null {
  const val = profile[field]?.trim();
  if (!val) return null;
  if (profile.lockedFields.includes(field)) {
    return "[Locked]";
  }
  const fieldSources = profile.draftSources.filter((s) => s.field === field);
  if (fieldSources.length > 0) {
    return "[Inferred]";
  }
  return "[Draft]";
}

function isHighSignalEvent(ev: FeedEvent): boolean {
  if (ev.category === "security_incidents") return true;
  if (ev.eventType === "messaging_diff" || ev.eventType === "app_diff") {
    return true;
  }
  if (ev.eventType === "campaign_reach_milestone") return true;
  if (ev.eventType === "offer_update" || ev.eventType === "offers_page_diff") {
    return true;
  }
  if (ev.category === "external_comms" && ev.status === "published") {
    return true;
  }
  return false;
}

function collectCampaignThumbnailUrls(
  analyzed: AnalyzedCampaign,
  secretsToScrub: string[],
): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string | null | undefined) => {
    const safe = mdSafeUrl(raw, secretsToScrub);
    if (!safe || seen.has(safe)) return;
    seen.add(safe);
    urls.push(safe);
  };
  for (const media of analyzed.previewMedia) {
    push(media.url);
  }
  for (const ad of analyzed.campaign.ads) {
    for (const img of ad.imageUrls || []) {
      push(img);
    }
    push(ad.videoPreviewUrl);
  }
  return urls.slice(0, 4);
}

function formatEurAmount(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return "—";
  }
  return `€${formatCompactNumber(amount)}`;
}

function escapeCsvCell(raw: unknown, secretsToScrub: string[]): string {
  let str = scrubRawText(
    raw === null || raw === undefined ? "" : String(raw),
    secretsToScrub,
  );
  str = str.replace(/\r\n|\r|\n/g, " ");
  if (/^[=+\-@\t]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function renderProjectCsvExport(
  detail: ProjectDetailData,
  secretsToScrub: string[] = [],
): string {
  const headers = [
    "Project",
    "Country",
    "Brand",
    "Domain",
    "Capability",
    "Status",
    "Provider",
    "Cached",
    "LatencyMs",
    "CostUsd",
    "FetchedAt",
    "PrimaryLink",
  ];
  const rows: string[] = [headers.join(",")];

  for (const brand of detail.brands) {
    for (const cap of detail.matrix.capabilities) {
      const capLabel = CAPABILITY_LABELS[cap as CapabilityId]?.title || cap;
      const cell = detail.matrix.cells[cap]?.[brand.id];
      const obsList = cell?.observations || [];
      if (obsList.length === 0) {
        rows.push(
          [
            detail.project.name,
            detail.project.country,
            brand.name,
            brand.domain,
            capLabel,
            "empty",
            "",
            "",
            "",
            "",
            "",
            "",
          ]
            .map((c) => escapeCsvCell(c, secretsToScrub))
            .join(","),
        );
        continue;
      }
      for (const obs of obsList) {
        const primaryUrl =
          (Array.isArray(obs.links) ? obs.links : [])
            .map((l) =>
              l && typeof l.url === "string" ? sanitizeHttpUrl(l.url) : null,
            )
            .find((u): u is string => Boolean(u)) || "";
        rows.push(
          [
            detail.project.name,
            detail.project.country,
            brand.name,
            brand.domain,
            capLabel,
            obs.status,
            obs.provider,
            obs.cached ? "true" : "false",
            obs.latencyMs,
            obs.costUsd,
            obs.fetchedAt,
            primaryUrl,
          ]
            .map((c) => escapeCsvCell(c, secretsToScrub))
            .join(","),
        );
      }
    }
  }

  return sanitizeOutboundString(
    redactSecretValue(rows.join("\n"), secretsToScrub),
  );
}

async function resolveVerifiedExportDetail(
  db: AppDbOrTx,
  wsId: string,
  projectId: string,
  options: {
    detail?: ProjectDetailData;
    runId?: string | null;
    compareRunId?: string | null;
  },
): Promise<ProjectDetailData | null> {
  // P0.3: Always verify current DB ownership under `wsId` before using any preloaded detail.
  const scopedProject = await getScopedProject(db, wsId, projectId);
  if (!scopedProject) return null;

  if (options.detail) {
    if (
      options.detail.project.workspaceId !== wsId ||
      options.detail.project.id !== projectId
    ) {
      return null;
    }
    return options.detail;
  }

  return getProjectDetail(db, wsId, projectId, {
    runId: options.runId,
    compareRunId: options.compareRunId,
  });
}

export async function renderBattlecardMarkdownExport(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  options: {
    detail?: ProjectDetailData;
    runId?: string | null;
    compareRunId?: string | null;
    secretsToScrub?: string[];
  } = {},
): Promise<{ markdown: string; projectName: string } | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const secretsToScrub = options.secretsToScrub || [];

  const detail = await resolveVerifiedExportDetail(
    db,
    wsId,
    projectId,
    options,
  );
  if (!detail) return null;

  const historicalCutoff = resolveHistoricalCutoff(detail, options.runId);
  const workspaceStateSuffix = historicalCutoff
    ? " (current workspace state)"
    : "";

  const [feed, perBrandData] = await Promise.all([
    getProjectFeed(
      db,
      wsId,
      projectId,
      { limit: 100 },
      { secretsToScrub, until: historicalCutoff },
    ),
    Promise.all(
      detail.brands.map(async (brand) => {
        const [profile, brandCampaigns, brandOffers, extComms, secIncidents] =
          await Promise.all([
            getBrandProfile(db, wsId, projectId, brand.id),
            listBrandCampaigns(db, wsId, projectId, brand.id),
            listBrandOffers(db, wsId, projectId, brand.id),
            listExternalCommsItems(db, wsId, projectId, brand.id),
            listSecurityIncidentItems(db, wsId, projectId, brand.id),
          ]);
        const analyzedCampaigns = (brandCampaigns || []).map((c) =>
          analyzeCampaign(c),
        );
        const portfolio = summarizeCampaignPortfolio(analyzedCampaigns);
        return {
          brand,
          profile,
          analyzedCampaigns,
          portfolio,
          offers: brandOffers || [],
          extComms: extComms || [],
          secIncidents: secIncidents || [],
        };
      }),
    ),
  ]);

  const allFeedEvents = feed?.events || [];
  const highSignalEvents = allFeedEvents.filter(isHighSignalEvent);

  const lines: string[] = [];
  lines.push(
    `# ${mdText(detail.project.name, secretsToScrub)} — Cross-Brand Executive Battlecard`,
  );
  lines.push("");
  lines.push(
    `- **Country:** ${mdText(detail.project.country, secretsToScrub)} | **Brands:** ${detail.brands.length} | **Exported:** ${formatIso(new Date())}`,
  );
  if (detail.activeRunId) {
    lines.push(
      `- **Active Run:** \`${mdCode(detail.activeRunId, secretsToScrub)}\`${
        detail.beforeRunId
          ? ` | **Compared Against:** \`${mdCode(detail.beforeRunId, secretsToScrub)}\``
          : ""
      }`,
    );
  }
  if (historicalCutoff) {
    lines.push(
      `- **Historical Run Cutoff:** \`${mdCode(historicalCutoff, secretsToScrub)}\` — automated run observations and change feed events are capped at this run; curated workspace tables (offers, campaigns, and libraries) reflect current workspace state.`,
    );
  }
  lines.push("");

  lines.push("## Executive Comparison Matrix");
  lines.push("");
  lines.push(
    "| Brand | Legal / SIREN | App Rating | Active Campaigns | Top EU DSA Reach | Key Offers / Welcome Bonus | Recent High-Signal Events |",
  );
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");

  for (const entry of perBrandData) {
    const { brand, analyzedCampaigns, portfolio, offers: brandOffers } = entry;
    const companyObs = getPrimaryObservation<CompanyIdentityValue>(
      detail,
      brand.id,
      "company_identity",
    );
    const appObs = getPrimaryObservation<MobileAppValue>(
      detail,
      brand.id,
      "mobile_app",
    );

    const legalCol = formatLegalSummary(brand, companyObs, secretsToScrub);
    const appCol = formatAppSummary(appObs, secretsToScrub);

    const activeCampaignsCol =
      portfolio.activeCampaignCount > 0 || portfolio.totalCampaignCount > 0
        ? `${portfolio.activeCampaignCount} active (${portfolio.rawAdCount} ads)`
        : "0";

    const topCampaignReach = analyzedCampaigns.reduce<number | null>(
      (max, c) =>
        c.euTotalReach !== null && (max === null || c.euTotalReach > max)
          ? c.euTotalReach
          : max,
      null,
    );
    const reachCol =
      topCampaignReach !== null
        ? `${formatCompactNumber(topCampaignReach)} top${
            portfolio.totalEuReach && portfolio.totalEuReach > topCampaignReach
              ? ` (${formatCompactNumber(portfolio.totalEuReach)} total)`
              : ""
          }`
        : "—";

    const activeOffers = brandOffers.filter((o) => o.status !== "archived");
    const offersCol = mdCellJoin(
      activeOffers.slice(0, 2).map((o) => {
        const chunks = [mdText(o.title, secretsToScrub, 40)];
        if (o.priceSummary) {
          chunks.push(mdText(o.priceSummary, secretsToScrub, 30));
        }
        if (o.welcomeBonus) {
          chunks.push(`Bonus: ${mdText(o.welcomeBonus, secretsToScrub, 30)}`);
        }
        return chunks.join(" — ");
      }),
    );

    const brandSignals = highSignalEvents.filter((e) => e.brandId === brand.id);
    const signalsCol = mdCellJoin(
      brandSignals
        .slice(0, 2)
        .map(
          (e) =>
            `${mdText(e.title, secretsToScrub, 55)} (${e.timestamp.slice(0, 10)})`,
        ),
    );

    lines.push(
      `| **${mdText(brand.name, secretsToScrub)}** (\`${mdCode(brand.domain, secretsToScrub)}\`) | ${legalCol} | ${appCol} | ${activeCampaignsCol} | ${reachCol} | ${offersCol} | ${signalsCol} |`,
    );
  }
  lines.push("");

  if (allFeedEvents.length > 0) {
    lines.push("## Recent Cross-Brand Change Feed");
    lines.push("");
    const topEvents = (
      highSignalEvents.length > 0 ? highSignalEvents : allFeedEvents
    ).slice(0, 10);
    for (const ev of topEvents) {
      const dateStr = ev.timestamp.slice(0, 10);
      const linkPart = ev.sourceUrl
        ? ` — ${mdLink("Source", ev.sourceUrl, secretsToScrub)}`
        : "";
      lines.push(
        `- **${dateStr}** · **${mdText(ev.brandName, secretsToScrub)}** \`${mdCode(ev.category, secretsToScrub)}\` — **${mdText(ev.title, secretsToScrub, 120)}**: ${mdText(ev.summary, secretsToScrub, 180)}${linkPart}`,
      );
    }
    lines.push("");
  }

  lines.push("## Brand Battlecards");
  lines.push("");

  for (const entry of perBrandData) {
    const {
      brand,
      profile,
      analyzedCampaigns,
      portfolio,
      offers: brandOffers,
      extComms,
      secIncidents,
    } = entry;

    const companyObs = getPrimaryObservation<CompanyIdentityValue>(
      detail,
      brand.id,
      "company_identity",
    );
    const appObs = getPrimaryObservation<MobileAppValue>(
      detail,
      brand.id,
      "mobile_app",
    );
    const msgObs = getPrimaryObservation<HomepageMessagingValue>(
      detail,
      brand.id,
      "homepage_messaging",
    );
    const msgDiff =
      detail.messagingDiffs.find((d) => d.brandId === brand.id) || null;
    const startUrl = formatEffectiveStartUrl(brand);

    lines.push(
      `### ${mdText(brand.name, secretsToScrub)} (\`${mdCode(brand.domain, secretsToScrub)}\`)`,
    );
    lines.push("");
    lines.push(
      `- **Monitored URL:** ${mdLink(startUrl, startUrl, secretsToScrub, 100)}`,
    );
    lines.push(
      `- **Legal / SIREN:** ${formatLegalSummary(brand, companyObs, secretsToScrub)}`,
    );

    const ios = appObs?.typedValue?.iosApp;
    const appStorePart = ios?.storeUrl
      ? ` — ${mdLink("App Store", ios.storeUrl, secretsToScrub)}`
      : "";
    lines.push(
      `- **Mobile App:** ${formatAppSummary(appObs, secretsToScrub)}${appStorePart}`,
    );

    if (profile?.valueProposition) {
      const badge = getProfileFieldBadge(profile, "valueProposition");
      lines.push(
        `- **Value Proposition** ${badge ? `\`${badge}\`` : ""}: ${mdText(profile.valueProposition, secretsToScrub, 280)}`,
      );
    } else if (msgObs?.typedValue?.h1Claims?.length) {
      lines.push(
        `- **Homepage Hero H1:** ${mdText(msgObs.typedValue.h1Claims[0], secretsToScrub, 220)}`,
      );
    }

    if (msgDiff) {
      lines.push(
        `- **Latest Messaging Diff** (\`${mdCode(msgDiff.comparisonStatus, secretsToScrub)}\`): ${mdText(msgDiff.summary, secretsToScrub, 200)}`,
      );
    }

    const sortedCampaigns = [...analyzedCampaigns].sort((a, b) => {
      const activeDiff =
        (b.campaign.status === "active" ? 1 : 0) -
        (a.campaign.status === "active" ? 1 : 0);
      if (activeDiff !== 0) return activeDiff;
      return (
        (b.euTotalReach ?? -1) - (a.euTotalReach ?? -1) ||
        b.rawAdCount - a.rawAdCount
      );
    });

    if (sortedCampaigns.length > 0) {
      lines.push(
        `- **Campaigns${workspaceStateSuffix} (${portfolio.activeCampaignCount} active / ${portfolio.totalCampaignCount} total, ${portfolio.rawAdCount} ads${portfolio.totalEuReach ? `, ${formatCompactNumber(portfolio.totalEuReach)} EU reach` : ""}):**`,
      );
      for (const ac of sortedCampaigns.slice(0, 5)) {
        const c = ac.campaign;
        const metaParts: string[] = [
          `\`${mdCode(c.status, secretsToScrub)}\``,
          `${ac.rawAdCount} ads`,
        ];
        if (ac.euTotalReach !== null && ac.euTotalReach > 0) {
          metaParts.push(`${formatCompactNumber(ac.euTotalReach)} EU reach`);
        }
        if (c.ctaText) {
          metaParts.push(`CTA: ${mdText(c.ctaText, secretsToScrub, 50)}`);
        }
        const linkParts: string[] = [];
        if (c.landingUrl) {
          const safeLanding = mdSafeUrl(c.landingUrl, secretsToScrub);
          if (safeLanding) linkParts.push(`[Landing](${safeLanding})`);
        }
        const firstSnapshot = c.ads
          .map((a) => mdSafeUrl(a.snapshotUrl, secretsToScrub))
          .find((u): u is string => Boolean(u));
        if (firstSnapshot) {
          linkParts.push(`[Ad Library](${firstSnapshot})`);
        }
        const thumbs = collectCampaignThumbnailUrls(ac, secretsToScrub);
        thumbs.slice(0, 2).forEach((thumbUrl, idx) => {
          linkParts.push(`[Ad Thumbnail ${idx + 1}](${thumbUrl})`);
        });

        lines.push(
          `  - **${mdText(c.name, secretsToScrub, 100)}** (${metaParts.join(" · ")})${
            c.keyMessage
              ? ` — ${mdText(c.keyMessage, secretsToScrub, 140)}`
              : ""
          }${linkParts.length > 0 ? ` · ${linkParts.join(" | ")}` : ""}`,
        );
      }
    } else {
      lines.push("- **Campaigns:** No tracked campaigns yet.");
    }

    const activeOffers = brandOffers.filter((o) => o.status !== "archived");
    if (activeOffers.length > 0) {
      lines.push(
        `- **Key Offers${workspaceStateSuffix} (${activeOffers.length}):**`,
      );
      for (const o of activeOffers.slice(0, 5)) {
        const parts: string[] = [];
        if (o.priceSummary) {
          parts.push(`Price: ${mdText(o.priceSummary, secretsToScrub, 80)}`);
        }
        if (o.welcomeBonus) {
          parts.push(`Bonus: ${mdText(o.welcomeBonus, secretsToScrub, 80)}`);
        }
        const safeSrc = mdSafeUrl(o.sourceUrl, secretsToScrub);
        const srcSuffix = safeSrc ? ` · [Source](${safeSrc})` : "";
        lines.push(
          `  - **${mdText(o.title, secretsToScrub, 100)}**${parts.length ? ` (${parts.join(" · ")})` : ""}${srcSuffix}`,
        );
      }
    }

    const activeComms = extComms.filter((i) => i.status !== "archived");
    if (activeComms.length > 0) {
      lines.push(
        `- **External Comms${workspaceStateSuffix} (${activeComms.length}):**`,
      );
      for (const item of activeComms.slice(0, 3)) {
        const safeSrc = mdSafeUrl(
          item.sourceUrl || item.citations[0]?.url,
          secretsToScrub,
        );
        lines.push(
          `  - **${mdText(item.title, secretsToScrub, 100)}** (\`${mdCode(item.category, secretsToScrub)}\` · \`${mdCode(item.sentiment, secretsToScrub)}\` · \`${mdCode(item.status, secretsToScrub)}\`)${safeSrc ? ` · [Source](${safeSrc})` : ""}`,
        );
      }
    }

    const activeSec = secIncidents.filter((i) => i.status !== "archived");
    if (activeSec.length > 0) {
      lines.push(
        `- **Security & Incidents${workspaceStateSuffix} (${activeSec.length}):**`,
      );
      for (const item of activeSec.slice(0, 3)) {
        const safeSrc = mdSafeUrl(
          item.sourceUrl || item.citations[0]?.url,
          secretsToScrub,
        );
        lines.push(
          `  - **${mdText(item.title, secretsToScrub, 100)}** (\`${mdCode(item.category, secretsToScrub)}\` · **${mdText(item.severity.toUpperCase(), secretsToScrub)}** · \`${mdCode(item.status, secretsToScrub)}\`)${safeSrc ? ` · [Source](${safeSrc})` : ""}`,
        );
      }
    }

    lines.push("");
  }

  const finalMarkdown = redactExplicitSecretsOnly(
    lines.join("\n"),
    secretsToScrub,
  );
  return { markdown: finalMarkdown, projectName: detail.project.name };
}

export async function renderBrandDossierMarkdownExport(
  db: AppDbOrTx,
  workspaceId: string,
  projectId: string,
  brandId: string,
  options: {
    detail?: ProjectDetailData;
    runId?: string | null;
    compareRunId?: string | null;
    secretsToScrub?: string[];
  } = {},
): Promise<{
  markdown: string;
  projectName: string;
  brandName: string;
  brandDomain: string;
} | null> {
  const wsId = assertWorkspaceId(workspaceId);
  const secretsToScrub = options.secretsToScrub || [];

  const detail = await resolveVerifiedExportDetail(
    db,
    wsId,
    projectId,
    options,
  );
  if (!detail) return null;

  if (!(await getScopedBrand(db, wsId, projectId, brandId))) {
    return null;
  }

  const brand = detail.brands.find((b) => b.id === brandId);
  if (!brand) return null;

  const historicalCutoff = resolveHistoricalCutoff(detail, options.runId);
  const workspaceSectionSuffix = historicalCutoff
    ? " (Current Workspace State)"
    : "";

  const [
    profile,
    searchSnippets,
    brandCampaigns,
    brandOffers,
    priceChart,
    captures,
    extComms,
    secIncidents,
    brandFeed,
  ] = await Promise.all([
    getBrandProfile(db, wsId, projectId, brandId),
    listBrandSearchSnippets(db, wsId, projectId, brandId),
    listBrandCampaigns(db, wsId, projectId, brandId),
    listBrandOffers(db, wsId, projectId, brandId),
    listProjectPriceChart(db, wsId, projectId, { brandId }),
    listBrandManualCaptures(db, wsId, projectId, brandId),
    listExternalCommsItems(db, wsId, projectId, brandId),
    listSecurityIncidentItems(db, wsId, projectId, brandId),
    getProjectFeed(
      db,
      wsId,
      projectId,
      { brandId, limit: 25 },
      { secretsToScrub, until: historicalCutoff },
    ),
  ]);

  const analyzedCampaigns = (brandCampaigns || []).map((c) =>
    analyzeCampaign(c),
  );
  const portfolio = summarizeCampaignPortfolio(analyzedCampaigns);
  const startUrl = formatEffectiveStartUrl(brand);

  const companyObs = getPrimaryObservation<CompanyIdentityValue>(
    detail,
    brand.id,
    "company_identity",
  );
  const appObs = getPrimaryObservation<MobileAppValue>(
    detail,
    brand.id,
    "mobile_app",
  );
  const msgObs = getPrimaryObservation<HomepageMessagingValue>(
    detail,
    brand.id,
    "homepage_messaging",
  );
  const offersObs = getPrimaryObservation<OffersPricingValue>(
    detail,
    brand.id,
    "offers_pricing",
  );
  const martechObs = getPrimaryObservation<CommsMarTechValue>(
    detail,
    brand.id,
    "comms_martech",
  );
  const msgDiff =
    detail.messagingDiffs.find((d) => d.brandId === brand.id) || null;

  const lines: string[] = [];
  lines.push(
    `# ${mdText(brand.name, secretsToScrub)} — Competitive Brand Dossier`,
  );
  lines.push("");
  lines.push(
    `- **Project:** ${mdText(detail.project.name, secretsToScrub)} (${mdText(detail.project.country, secretsToScrub)})`,
  );
  lines.push(
    `- **Domain:** \`${mdCode(brand.domain, secretsToScrub)}\` | **Monitored Start URL:** ${mdLink(startUrl, startUrl, secretsToScrub, 100)}`,
  );
  lines.push(
    `- **Exported:** ${formatIso(new Date())}${
      detail.activeRunId
        ? ` | **Active Run:** \`${mdCode(detail.activeRunId, secretsToScrub)}\``
        : ""
    }`,
  );
  if (historicalCutoff) {
    lines.push(
      `- **Historical Run Cutoff:** \`${mdCode(historicalCutoff, secretsToScrub)}\` — automated run observations and change timeline are capped at this run; curated workspace sections reflect current workspace state.`,
    );
  }
  lines.push("");

  lines.push(`## 1. Branding Profile${workspaceSectionSuffix}`);
  lines.push("");
  if (profile) {
    for (const { field, label } of PROFILE_FIELD_LABELS) {
      const value = profile[field]?.trim();
      const badge = getProfileFieldBadge(profile, field);
      const badgeStr = badge ? ` \`${badge}\`` : "";
      lines.push(`### ${label}${badgeStr}`);
      if (value) {
        lines.push(mdText(value, secretsToScrub));
      } else {
        lines.push("_Not yet documented._");
      }

      const citations = profile.draftSources.filter((s) => s.field === field);
      if (citations.length > 0) {
        const citationLinks = citations
          .map((c) => {
            const safeUrl = mdSafeUrl(c.url, secretsToScrub);
            if (!safeUrl) return null;
            const inferredTag = c.inferred ? " (inferred)" : "";
            return `[${mdText(c.label, secretsToScrub, 60)}${inferredTag}](${safeUrl})`;
          })
          .filter((x): x is string => Boolean(x));
        if (citationLinks.length > 0) {
          lines.push(`- **Sources:** ${citationLinks.join(" · ")}`);
        }
      }
      lines.push("");
    }

    if (profile.reasonsToBelieve.length > 0) {
      lines.push("### Reasons to Believe");
      lines.push("");
      for (const rtb of profile.reasonsToBelieve) {
        const tag = rtb.inferred ? " `[Inferred]`" : "";
        const safeUrl = mdSafeUrl(rtb.sourceUrl, secretsToScrub);
        const src = safeUrl
          ? ` — [${mdText(rtb.sourceLabel, secretsToScrub, 60)}](${safeUrl})`
          : "";
        lines.push(`- ${mdText(rtb.claim, secretsToScrub)}${tag}${src}`);
      }
      lines.push("");
    }

    if (profile.showcaseItems.length > 0) {
      lines.push("### Visual Showcase");
      lines.push("");
      for (const item of profile.showcaseItems) {
        const tag = item.inferred ? " `[Inferred]`" : "";
        const links: string[] = [];
        const safeSrc = mdSafeUrl(item.sourceUrl, secretsToScrub);
        if (safeSrc) {
          links.push(
            `[${mdText(item.sourceLabel, secretsToScrub, 50)}](${safeSrc})`,
          );
        }
        const safeImg = mdSafeUrl(item.imageUrl, secretsToScrub);
        if (safeImg) links.push(`[Visual Thumbnail](${safeImg})`);
        lines.push(
          `- **${mdText(item.title, secretsToScrub)}** (\`${mdCode(item.kind, secretsToScrub)}\`)${tag}: "${mdText(item.signaturePhrase, secretsToScrub)}" — ${mdText(item.takeaway, secretsToScrub)}${
            links.length ? ` · ${links.join(" | ")}` : ""
          }`,
        );
      }
      lines.push("");
    }
  } else {
    lines.push("_No brand profile recorded yet._");
    lines.push("");
  }

  if (searchSnippets && searchSnippets.length > 0) {
    lines.push("### Linked Search Citations");
    lines.push("");
    lines.push("| Engine | Query | Publisher | Date | Snippet | Source |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const snip of searchSnippets.slice(0, 12)) {
      const safeUrl = mdSafeUrl(snip.url, secretsToScrub);
      lines.push(
        `| ${mdText(snip.engine, secretsToScrub)} | ${mdText(snip.query, secretsToScrub, 60)} | ${mdText(snip.publisher || "—", secretsToScrub, 40)} | ${mdText(snip.capturedDate, secretsToScrub, 20)} | ${mdText(snip.snippet, secretsToScrub, 140)} | ${safeUrl ? `[Open](${safeUrl})` : "—"} |`,
      );
    }
    lines.push("");
  }

  lines.push(`## 2. Active Campaigns & EU DSA Reach${workspaceSectionSuffix}`);
  lines.push("");
  if (analyzedCampaigns.length > 0) {
    lines.push(
      `- **Portfolio Summary:** ${portfolio.activeCampaignCount} active / ${portfolio.totalCampaignCount} total campaigns · ${portfolio.rawAdCount} ads (${portfolio.uniqueCreativeCount} unique creatives)${
        portfolio.totalEuReach !== null
          ? ` · **Total EU DSA Reach:** ${formatCompactNumber(portfolio.totalEuReach)}`
          : ""
      }${
        portfolio.longestRunning
          ? ` · **Longest Running:** ${mdText(portfolio.longestRunning.campaignName, secretsToScrub, 60)} (${portfolio.longestRunning.daysLive}d)`
          : ""
      }`,
    );
    lines.push("");
    lines.push(
      "| Campaign | Status | Ads / Creatives | EU DSA Reach | Channels | Key Message & CTA | Sources & Thumbnails |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");

    for (const ac of analyzedCampaigns) {
      const c = ac.campaign;
      const msgParts = [
        c.keyMessage ? mdText(c.keyMessage, secretsToScrub, 100) : "",
        c.ctaText ? `CTA: ${mdText(c.ctaText, secretsToScrub, 40)}` : "",
      ];
      const links: string[] = [];
      const safeLanding = mdSafeUrl(c.landingUrl, secretsToScrub);
      if (safeLanding) links.push(`[Landing](${safeLanding})`);
      const firstSnap = c.ads
        .map((a) => mdSafeUrl(a.snapshotUrl, secretsToScrub))
        .find((u): u is string => Boolean(u));
      if (firstSnap) links.push(`[Ad Library](${firstSnap})`);
      const thumbs = collectCampaignThumbnailUrls(ac, secretsToScrub);
      thumbs.slice(0, 2).forEach((t, idx) => {
        links.push(`[Thumb ${idx + 1}](${t})`);
      });

      lines.push(
        `| **${mdText(c.name, secretsToScrub, 80)}** | \`${mdCode(c.status, secretsToScrub)}\` | ${ac.rawAdCount} / ${ac.uniqueCreativeCount} | ${ac.euTotalReach !== null ? formatCompactNumber(ac.euTotalReach) : mdText(c.estimatedReach || "—", secretsToScrub, 30)} | ${mdText(ac.platforms.join(", ") || "—", secretsToScrub, 50)} | ${mdCellJoin(msgParts)} | ${links.length ? links.join(" · ") : "—"} |`,
      );
    }
    lines.push("");
  } else {
    lines.push("_No campaigns recorded for this brand._");
    lines.push("");
  }

  lines.push(`## 3. Offers & Pricing${workspaceSectionSuffix}`);
  lines.push("");
  if (brandOffers && brandOffers.length > 0) {
    lines.push(
      "| Offer | Category | Price Summary | Welcome Bonus | Status | Conditions | Source |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const o of brandOffers) {
      const safeUrl = mdSafeUrl(o.sourceUrl, secretsToScrub);
      lines.push(
        `| **${mdText(o.title, secretsToScrub, 80)}** | ${mdText(o.category || "—", secretsToScrub, 40)} | ${mdText(o.priceSummary || "—", secretsToScrub, 80)} | ${mdText(o.welcomeBonus || "—", secretsToScrub, 80)} | \`${mdCode(o.status, secretsToScrub)}\` | ${mdText(o.conditions || "—", secretsToScrub, 120)} | ${safeUrl ? `[Source](${safeUrl})` : "—"} |`,
      );
    }
    lines.push("");
  } else {
    lines.push("_No curated offers recorded yet._");
    lines.push("");
  }

  const populatedChart = (priceChart || []).filter(
    (item) => item.valueText.trim() || item.notes.trim(),
  );
  if (populatedChart.length > 0) {
    lines.push("### Price Chart (Grille Tarifaire)");
    lines.push("");
    lines.push("| Metric | Value | Notes | Source |");
    lines.push("| --- | --- | --- | --- |");
    for (const row of populatedChart) {
      const safeUrl = mdSafeUrl(row.sourceUrl, secretsToScrub);
      lines.push(
        `| ${mdText(row.metricLabel, secretsToScrub, 60)} | ${mdText(row.valueText || "—", secretsToScrub, 100)} | ${mdText(row.notes || "—", secretsToScrub, 120)} | ${safeUrl ? `[Source](${safeUrl})` : "—"} |`,
      );
    }
    lines.push("");
  }

  const validOfferPages = Array.isArray(offersObs?.typedValue?.offerPages)
    ? offersObs.typedValue.offerPages.filter(
        (p): p is OffersPricingValue["offerPages"][number] =>
          Boolean(p && typeof p === "object" && !Array.isArray(p)),
      )
    : [];
  if (validOfferPages.length > 0) {
    lines.push("### Tracked Offer Page Reachability");
    lines.push("");
    for (const page of validOfferPages.slice(0, 8)) {
      const safeUrl = mdSafeUrl(
        page.finalUrl || page.requestedUrl,
        secretsToScrub,
      );
      const pageTitle =
        typeof page.title === "string" && page.title.trim()
          ? page.title.trim()
          : null;
      const linkStr = safeUrl
        ? `[${mdText(pageTitle || safeUrl, secretsToScrub, 80)}](${safeUrl})`
        : mdText(pageTitle || "Offer page", secretsToScrub, 80);
      const statusText =
        typeof page.status === "number" ? `HTTP ${page.status}` : "HTTP —";
      lines.push(
        `- ${linkStr} — ${statusText} (${page.reachable ? "reachable" : "unreachable"}${page.hasStaticPriceTokens ? ", price tokens detected" : ""})`,
      );
    }
    lines.push("");
  }

  lines.push("## 4. Product, Mobile App & UX Captures");
  lines.push("");
  const ios =
    appObs?.typedValue &&
    typeof appObs.typedValue === "object" &&
    appObs.typedValue.iosApp &&
    typeof appObs.typedValue.iosApp === "object"
      ? appObs.typedValue.iosApp
      : null;
  if (ios) {
    const storeLink = mdSafeUrl(ios.storeUrl, secretsToScrub);
    lines.push(
      `- **iOS App:** ${mdText(ios.trackName, secretsToScrub)} (\`${mdCode(ios.bundleId, secretsToScrub)}\`) · Rating: ${formatAppSummary(appObs, secretsToScrub)}${
        ios.formattedPrice
          ? ` · Price: ${mdText(ios.formattedPrice, secretsToScrub)}`
          : ""
      }${storeLink ? ` · [App Store](${storeLink})` : ""}`,
    );
  }
  if (appObs?.typedValue?.googlePlayLinkDetected?.url) {
    const gpLink = mdSafeUrl(
      appObs.typedValue.googlePlayLinkDetected.url,
      secretsToScrub,
    );
    if (gpLink) {
      lines.push(
        `- **Google Play:** [Store Listing](${gpLink}) (\`${mdCode(appObs.typedValue.googlePlayLinkDetected.packageId, secretsToScrub)}\`)`,
      );
    }
  }

  if (msgObs?.typedValue && typeof msgObs.typedValue === "object") {
    const mv = msgObs.typedValue;
    if (typeof mv.title === "string" && mv.title.trim()) {
      lines.push(
        `- **Homepage Title:** ${mdText(mv.title, secretsToScrub, 160)}`,
      );
    }
    if (Array.isArray(mv.h1Claims) && mv.h1Claims.length) {
      lines.push(
        `- **Hero H1 Claims:** ${mv.h1Claims
          .filter(
            (h): h is string => typeof h === "string" && Boolean(h.trim()),
          )
          .slice(0, 3)
          .map((h) => mdText(h, secretsToScrub, 120))
          .join(" · ")}`,
      );
    }
    if (Array.isArray(mv.topCtas) && mv.topCtas.length) {
      lines.push(
        `- **Top CTAs:** ${mv.topCtas
          .filter((c) =>
            Boolean(c && typeof c === "object" && typeof c.text === "string"),
          )
          .slice(0, 5)
          .map((c) => mdText(c.text, secretsToScrub, 50))
          .join(", ")}`,
      );
    }
    if (Array.isArray(mv.promoSnippets) && mv.promoSnippets.length) {
      lines.push(
        `- **Promo Snippets:** ${mv.promoSnippets
          .filter(
            (p): p is string => typeof p === "string" && Boolean(p.trim()),
          )
          .slice(0, 3)
          .map((p) => mdText(p, secretsToScrub, 120))
          .join(" · ")}`,
      );
    }
  }

  if (msgDiff) {
    lines.push(
      `- **Latest Messaging Diff** (\`${mdCode(msgDiff.comparisonStatus, secretsToScrub)}\`): ${mdText(msgDiff.summary, secretsToScrub, 220)}`,
    );
  }

  lines.push("");
  lines.push(`### Manual Product & UX Captures${workspaceSectionSuffix}`);
  lines.push("");
  if (captures && captures.length > 0) {
    lines.push("| Section | Slot | Title | File | Size | Captured | Notes |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const cap of captures) {
      const sizeKb = `${Math.max(1, Math.round(cap.sizeBytes / 1024))} KB`;
      const safeCapRef = SAFE_INTERNAL_CAPTURE_URL_RE.test(cap.fileUrl)
        ? `\`${mdCode(cap.fileName, secretsToScrub)}\``
        : mdText(cap.fileName, secretsToScrub, 60);
      lines.push(
        `| \`${mdCode(cap.section, secretsToScrub)}\` | \`${mdCode(cap.slotKey, secretsToScrub)}\` | ${mdText(cap.title, secretsToScrub, 80)} | ${safeCapRef} (\`${mdCode(cap.mimeType, secretsToScrub)}\`) | ${sizeKb} | ${mdText(cap.createdAt.slice(0, 10), secretsToScrub, 20)} | ${mdText(cap.notes || "—", secretsToScrub, 120)} |`,
      );
    }
  } else {
    lines.push("_No manual UX or product captures uploaded yet._");
  }
  lines.push("");

  lines.push(`## 5. External Comms${workspaceSectionSuffix}`);
  lines.push("");
  if (extComms && extComms.length > 0) {
    lines.push(
      "| Title | Category | Sentiment | Status | Published | Summary | Source |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const item of extComms) {
      const safeUrl = mdSafeUrl(
        item.sourceUrl || item.citations[0]?.url,
        secretsToScrub,
      );
      const lockBadge = item.humanLocked ? " `[Locked]`" : "";
      lines.push(
        `| **${mdText(item.title, secretsToScrub, 80)}**${lockBadge} | \`${mdCode(item.category, secretsToScrub)}\` | \`${mdCode(item.sentiment, secretsToScrub)}\` | \`${mdCode(item.status, secretsToScrub)}\` | ${mdText(item.publishedAt || item.updatedAt.slice(0, 10), secretsToScrub, 20)} | ${mdText(item.summary || "—", secretsToScrub, 160)} | ${safeUrl ? `[Source](${safeUrl})` : "—"} |`,
      );
    }
  } else {
    lines.push("_No external comms items recorded yet._");
  }
  lines.push("");

  lines.push(`## 6. Security & Incidents${workspaceSectionSuffix}`);
  lines.push("");
  if (secIncidents && secIncidents.length > 0) {
    lines.push(
      "| Title | Category | Severity | Status | Occurred | Summary | Source |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- | --- |");
    for (const item of secIncidents) {
      const safeUrl = mdSafeUrl(
        item.sourceUrl || item.citations[0]?.url,
        secretsToScrub,
      );
      const lockBadge = item.humanLocked ? " `[Locked]`" : "";
      lines.push(
        `| **${mdText(item.title, secretsToScrub, 80)}**${lockBadge} | \`${mdCode(item.category, secretsToScrub)}\` | **${mdText(item.severity.toUpperCase(), secretsToScrub)}** | \`${mdCode(item.status, secretsToScrub)}\` | ${mdText(item.occurredAt || item.updatedAt.slice(0, 10), secretsToScrub, 20)} | ${mdText(item.summary || "—", secretsToScrub, 160)} | ${safeUrl ? `[Source](${safeUrl})` : "—"} |`,
      );
    }
  } else {
    lines.push("_No security or incident records logged yet._");
  }
  lines.push("");

  lines.push("## 7. Company Info & MarTech Infrastructure");
  lines.push("");
  const match = companyObs?.typedValue?.match;
  if (match) {
    lines.push(
      `- **Legal Entity:** ${mdText(match.fullName || match.legalName || "—", secretsToScrub)}`,
    );
    if (match.siren) {
      lines.push(
        `- **SIREN / SIRET:** \`${mdCode(match.siren, secretsToScrub)}\`${
          match.siretSiege
            ? ` / \`${mdCode(match.siretSiege, secretsToScrub)}\``
            : ""
        } (Match confidence: \`${mdCode(companyObs?.typedValue?.matchConfidence || "unknown", secretsToScrub)}\`)`,
      );
    }
    if (match.nafCode || match.legalFormCode) {
      lines.push(
        `- **NAF / Legal Form:** ${mdText(match.nafCode || "—", secretsToScrub)} / ${mdText(match.legalFormCode || "—", secretsToScrub)}`,
      );
    }
    if (match.hqCity || match.hqPostalCode) {
      lines.push(
        `- **Headquarters:** ${mdText([match.hqPostalCode, match.hqCity].filter(Boolean).join(" "), secretsToScrub)}`,
      );
    }
    if (match.headcountBracket) {
      lines.push(
        `- **Headcount:** ${mdText(match.headcountBracket, secretsToScrub)}${
          match.headcountYear
            ? ` (${mdText(match.headcountYear, secretsToScrub)})`
            : ""
        }`,
      );
    }
    if (match.latestFinanceYear || match.latestRevenueEur !== null) {
      lines.push(
        `- **Latest Financials${match.latestFinanceYear ? ` (${mdText(match.latestFinanceYear, secretsToScrub)})` : ""}:** Revenue ${formatEurAmount(match.latestRevenueEur)} · Net Income ${formatEurAmount(match.latestNetIncomeEur)}`,
      );
    }
    if (companyObs?.typedValue?.parentEntityNote) {
      lines.push(
        `- **Parent Entity Note:** ${mdText(companyObs.typedValue.parentEntityNote, secretsToScrub)}`,
      );
    }
  } else {
    lines.push(
      `- **Legal / SIREN:** ${formatLegalSummary(brand, companyObs, secretsToScrub)}`,
    );
  }

  if (martechObs?.typedValue) {
    const mt = martechObs.typedValue;
    if (mt.dns?.spfProviders?.length) {
      lines.push(
        `- **Email / SPF Providers:** ${mt.dns.spfProviders.map((p) => mdText(p, secretsToScrub)).join(", ")}`,
      );
    }
    if (mt.dns?.dmarcPolicy) {
      lines.push(
        `- **DMARC Policy:** \`${mdCode(mt.dns.dmarcPolicy, secretsToScrub)}\``,
      );
    }
    if (mt.martechDetected?.length) {
      lines.push(
        `- **MarTech Detected:** ${mt.martechDetected
          .slice(0, 10)
          .map(
            (m) =>
              `${mdText(m.name, secretsToScrub)} (${mdText(m.category, secretsToScrub)})`,
          )
          .join(", ")}`,
      );
    }
    if (mt.infraHints?.length) {
      lines.push(
        `- **Infrastructure Hints:** ${mt.infraHints.map((h) => mdText(h, secretsToScrub)).join(", ")}`,
      );
    }
  }
  lines.push("");

  if (brandFeed && brandFeed.events.length > 0) {
    lines.push("## 8. Recent Change Timeline");
    lines.push("");
    for (const ev of brandFeed.events.slice(0, 10)) {
      const linkPart = ev.sourceUrl
        ? ` — ${mdLink("Source", ev.sourceUrl, secretsToScrub)}`
        : "";
      lines.push(
        `- **${ev.timestamp.slice(0, 10)}** \`${mdCode(ev.category, secretsToScrub)}\` — **${mdText(ev.title, secretsToScrub, 100)}**: ${mdText(ev.summary, secretsToScrub, 180)}${linkPart}`,
      );
    }
    lines.push("");
  }

  const finalMarkdown = redactExplicitSecretsOnly(
    lines.join("\n"),
    secretsToScrub,
  );
  return {
    markdown: finalMarkdown,
    projectName: detail.project.name,
    brandName: brand.name,
    brandDomain: brand.domain,
  };
}
