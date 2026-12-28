import type {
  BrandOverrides,
  HomepageMessagingValue,
  ObservationRecord,
  PaidAdsValue,
  RunInputsSnapshot,
} from "../types";

export type DiffComparisonStatus =
  | "unchanged"
  | "changed"
  | "incomparable";

export interface SetDiff {
  added: string[];
  removed: string[];
  unchanged: string[];
}

export interface TextFieldDiff {
  before: string | null;
  after: string | null;
  changed: boolean;
}

export interface HomepageMessagingDiff {
  brandId: string;
  brandName: string;
  domain: string;
  capability: "homepage_messaging";
  comparisonStatus: DiffComparisonStatus;
  incomparableReason: string | null;
  beforeStatus: string | null;
  afterStatus: string | null;
  beforeMeta: {
    sourceUrl: string | null;
    finalUrl: string | null;
    capturedAt: string | null;
  };
  afterMeta: {
    sourceUrl: string | null;
    finalUrl: string | null;
    capturedAt: string | null;
  };
  title: TextFieldDiff | null;
  metaDescription: TextFieldDiff | null;
  h1Claims: SetDiff | null;
  h2Claims: SetDiff | null;
  topCtas: SetDiff | null;
  promoSnippets: SetDiff | null;
  summary: string;
}

export interface CapabilityDiffResult {
  brandId: string;
  capability: string;
  comparisonStatus: DiffComparisonStatus;
  incomparableReason: string | null;
  added: string[];
  removed: string[];
  changedFields: string[];
  summary: string;
}

export function majorSchemaVersion(schemaVersion: string | null | undefined): string {
  return String(schemaVersion || "1").split(".")[0];
}

export function normalizeComparableUrl(
  rawUrl: string | null | undefined,
  fallbackDomain?: string
): string | null {
  const candidate = (rawUrl || "").trim() || (fallbackDomain ? `https://${fallbackDomain}/` : "");
  if (!candidate) return null;
  try {
    const u = new URL(candidate);
    const normalizedPath = u.pathname === "" ? "/" : u.pathname;
    return `${u.protocol}//${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ""}${normalizedPath}${u.search}`;
  } catch {
    return candidate.toLowerCase();
  }
}

export interface MessagingTrendComparablePoint {
  messagingStatus: string | null;
  messagingSourceUrl?: string | null;
  messagingProvider?: string | null;
  messagingSchemaVersion?: string | null;
  contentHash: string | null;
}

/**
 * Returns true ONLY when two `ok` trend points for the SAME normalized start URL,
 * provider, and major schema version have different `contentHash` values.
 * Prevents false "Copy changed" badges when a brand's `entryUrl` or schema changes.
 */
export function hasEquivalentMessagingChange(
  points: MessagingTrendComparablePoint[]
): boolean {
  const seenHashByEquivalenceKey = new Map<string, string>();
  for (const pt of points) {
    if (pt.messagingStatus !== "ok" || !pt.contentHash) continue;
    const normUrl = normalizeComparableUrl(pt.messagingSourceUrl) || "default";
    const provider = pt.messagingProvider || "direct_public_html";
    const schemaMajor = majorSchemaVersion(pt.messagingSchemaVersion);
    const eqKey = `${normUrl}::${provider}::v${schemaMajor}`;

    const prevHash = seenHashByEquivalenceKey.get(eqKey);
    if (prevHash !== undefined && prevHash !== pt.contentHash) {
      return true;
    }
    seenHashByEquivalenceKey.set(eqKey, pt.contentHash);
  }
  return false;
}

function diffStringLists(beforeList: string[], afterList: string[]): SetDiff {
  const beforeMap = new Map<string, string>();
  for (const item of beforeList) {
    const key = item.trim().toLowerCase();
    if (key && !beforeMap.has(key)) beforeMap.set(key, item.trim());
  }

  const afterMap = new Map<string, string>();
  for (const item of afterList) {
    const key = item.trim().toLowerCase();
    if (key && !afterMap.has(key)) afterMap.set(key, item.trim());
  }

  const added: string[] = [];
  const removed: string[] = [];
  const unchanged: string[] = [];

  for (const [k, v] of afterMap.entries()) {
    if (beforeMap.has(k)) unchanged.push(v);
    else added.push(v);
  }
  for (const [k, v] of beforeMap.entries()) {
    if (!afterMap.has(k)) removed.push(v);
  }

  return { added, removed, unchanged };
}

function getBrandSnapshotEntry(
  snapshot: RunInputsSnapshot | null | undefined,
  brandId: string
): { domain?: string; overrides: BrandOverrides } {
  const entry = snapshot?.brands?.find((b) => b.id === brandId);
  return {
    domain: entry?.domain,
    overrides: entry?.overrides || {},
  };
}

function pinsChangedForCapability(
  capability: string,
  beforeEntry: { domain?: string; overrides: BrandOverrides },
  afterEntry: { domain?: string; overrides: BrandOverrides },
  fallbackDomain?: string
): string | null {
  const beforeOverrides = beforeEntry.overrides;
  const afterOverrides = afterEntry.overrides;

  if (capability === "homepage_messaging") {
    const a = normalizeComparableUrl(
      beforeOverrides.entryUrl,
      beforeEntry.domain || fallbackDomain
    );
    const b = normalizeComparableUrl(
      afterOverrides.entryUrl,
      afterEntry.domain || fallbackDomain
    );
    if (a && b && a !== b) {
      return `Monitored Start URL (entryUrl) changed (${a} -> ${b}); runs are not equivalent.`;
    }
    const rawA = (beforeOverrides.entryUrl || "").trim();
    const rawB = (afterOverrides.entryUrl || "").trim();
    if (!a && !b && rawA !== rawB) {
      return `Custom Start URL changed (${rawA || "default root"} -> ${rawB || "default root"}); runs are not equivalent.`;
    }
  }
  if (capability === "company_identity") {
    const a = (beforeOverrides.legalEntityId || "").replace(/\s+/g, "");
    const b = (afterOverrides.legalEntityId || "").replace(/\s+/g, "");
    if (a !== b) {
      return `Pinned SIREN / legalEntityId changed (${a || "none"} -> ${b || "none"}); runs are not equivalent.`;
    }
  }
  if (capability === "mobile_app") {
    const a = (beforeOverrides.appleAppId || "").trim();
    const b = (afterOverrides.appleAppId || "").trim();
    if (a !== b) {
      return `Pinned Apple App ID changed (${a || "none"} -> ${b || "none"}); runs are not equivalent.`;
    }
  }
  if (capability === "paid_ads") {
    const a = (beforeOverrides.metaPageId || "").trim();
    const b = (afterOverrides.metaPageId || "").trim();
    if (a !== b) {
      return `Pinned Meta Page ID changed (${a || "none"} -> ${b || "none"}); runs are not equivalent.`;
    }
  }
  if (capability === "offers_pricing") {
    const a = JSON.stringify((beforeOverrides.offerUrls || []).slice().sort());
    const b = JSON.stringify((afterOverrides.offerUrls || []).slice().sort());
    if (a !== b) {
      return "Pinned Offer URLs changed between runs; runs are not equivalent.";
    }
  }
  return null;
}

/**
 * Extracts a confirmed complete set of stable ad archive IDs from a `PaidAdsValue`.
 * Returns `null` if the snapshot is truncated, missing stable IDs, or only contains
 * a partial sample slice (e.g. 10-item `sampleAds` when >10 ads exist).
 */
function extractCompleteStableAdIds(val: PaidAdsValue): string[] | null {
  if (val.truncated || Boolean(val.nextCursor)) {
    return null;
  }

  // Preferred path: explicit completeAdIds recorded at capture time
  if (Array.isArray(val.completeAdIds)) {
    if (val.allAdIdsStable === false) return null;
    if (
      val.activeAdCount != null &&
      val.adsReturned != null &&
      val.adsReturned < val.activeAdCount
    ) {
      return null;
    }
    const clean = val.completeAdIds.map((id) => String(id || "").trim()).filter(Boolean);
    if (clean.length !== val.completeAdIds.length) return null;
    return clean;
  }

  // Legacy fallback: ONLY safe when sampleAds represents 100% of returned & active ads
  // AND every entry has an explicit stable adArchiveId (never a 10-item slice of >10 ads).
  const sample = Array.isArray(val.sampleAds) ? val.sampleAds : null;
  if (!sample) return null;

  const adsReturned = val.adsReturned ?? sample.length;
  const activeCount = val.activeAdCount ?? adsReturned;

  if (adsReturned > sample.length || activeCount > sample.length) {
    return null;
  }

  const ids: string[] = [];
  for (const ad of sample) {
    const stableId = typeof ad.adArchiveId === "string" ? ad.adArchiveId.trim() : "";
    if (!stableId) return null;
    ids.push(stableId);
  }
  return ids;
}

/**
 * Strict equivalent-only diff for a single (brand, capability) pair.
 * Core invariant: a 403 WAF block, changed pin/entryUrl, changed schema/provider,
 * timeout/error, partial/truncated HTML, or incomplete/sample ad list NEVER flags a removal.
 */
export function compareCapabilityObservations(params: {
  brandId: string;
  capability: string;
  before: ObservationRecord | null;
  after: ObservationRecord | null;
  beforeSnapshot?: RunInputsSnapshot | null;
  afterSnapshot?: RunInputsSnapshot | null;
}): CapabilityDiffResult {
  const { brandId, capability, before, after, beforeSnapshot, afterSnapshot } = params;

  if (!before || !after) {
    return {
      brandId,
      capability,
      comparisonStatus: "incomparable",
      incomparableReason: !before
        ? "Missing baseline observation in earlier run."
        : "Missing observation in current run.",
      added: [],
      removed: [],
      changedFields: [],
      summary: "Incomparable: observation missing in one of the selected runs.",
    };
  }

  if (before.capability !== after.capability) {
    return {
      brandId,
      capability,
      comparisonStatus: "incomparable",
      incomparableReason: `Capability mismatch (${before.capability} vs ${after.capability}).`,
      added: [],
      removed: [],
      changedFields: [],
      summary: "Incomparable: mismatched capabilities.",
    };
  }

  if (before.provider !== after.provider) {
    return {
      brandId,
      capability,
      comparisonStatus: "incomparable",
      incomparableReason: `Source provider changed (${before.provider} -> ${after.provider}); runs are not equivalent.`,
      added: [],
      removed: [],
      changedFields: [],
      summary: "Incomparable: data provider changed.",
    };
  }

  if (majorSchemaVersion(before.schemaVersion) !== majorSchemaVersion(after.schemaVersion)) {
    return {
      brandId,
      capability,
      comparisonStatus: "incomparable",
      incomparableReason: `Incompatible schema versions (${before.schemaVersion} vs ${after.schemaVersion}).`,
      added: [],
      removed: [],
      changedFields: [],
      summary: "Incomparable: schema version changed.",
    };
  }

  // Pin / identity equivalence guard
  const pinDiffReason = pinsChangedForCapability(
    capability,
    getBrandSnapshotEntry(beforeSnapshot, brandId),
    getBrandSnapshotEntry(afterSnapshot, brandId)
  );
  if (pinDiffReason) {
    return {
      brandId,
      capability,
      comparisonStatus: "incomparable",
      incomparableReason: pinDiffReason,
      added: [],
      removed: [],
      changedFields: [],
      summary: `Incomparable: ${pinDiffReason}`,
    };
  }

  // Both observations must be strictly "ok"
  if (before.status !== "ok" || after.status !== "ok") {
    const reason =
      after.status === "blocked" || before.status === "blocked"
        ? `Access blocked/WAF (${before.status} -> ${after.status}); cannot compare or infer removals.`
        : `Non-equivalent observation status (${before.status} -> ${after.status}); only successful observations are diffed.`;
    return {
      brandId,
      capability,
      comparisonStatus: "incomparable",
      incomparableReason: reason,
      added: [],
      removed: [],
      changedFields: [],
      summary: `Incomparable: ${reason}`,
    };
  }

  // Paid Ads capability: NEVER infer removals unless a complete set of stable ad IDs is confirmed
  if (capability === "paid_ads") {
    const beforeAds = before.typedValue as unknown as PaidAdsValue;
    const afterAds = after.typedValue as unknown as PaidAdsValue;

    if (beforeAds.mode !== "advertiser_snapshot" || afterAds.mode !== "advertiser_snapshot") {
      return {
        brandId,
        capability,
        comparisonStatus: "incomparable",
        incomparableReason:
          "Link-only EU DSA records cannot be diffed against structured ad snapshots.",
        added: [],
        removed: [],
        changedFields: [],
        summary: "Incomparable: link-only vs structured snapshot.",
      };
    }

    if (
      beforeAds.metaPageId &&
      afterAds.metaPageId &&
      beforeAds.metaPageId !== afterAds.metaPageId
    ) {
      return {
        brandId,
        capability,
        comparisonStatus: "incomparable",
        incomparableReason: `Meta Page ID changed (${beforeAds.metaPageId} -> ${afterAds.metaPageId}).`,
        added: [],
        removed: [],
        changedFields: [],
        summary: "Incomparable: Meta Page ID changed.",
      };
    }

    if (
      beforeAds.truncated ||
      afterAds.truncated ||
      Boolean(beforeAds.nextCursor) ||
      Boolean(afterAds.nextCursor)
    ) {
      return {
        brandId,
        capability,
        comparisonStatus: "incomparable",
        incomparableReason:
          "Truncated single-page ad snapshot (more pages exist); cannot infer removed ads safely.",
        added: [],
        removed: [],
        changedFields: [],
        summary: "Incomparable: truncated ad page never flags removals.",
      };
    }

    const beforeIds = extractCompleteStableAdIds(beforeAds);
    const afterIds = extractCompleteStableAdIds(afterAds);
    if (beforeIds === null || afterIds === null) {
      return {
        brandId,
        capability,
        comparisonStatus: "incomparable",
        incomparableReason:
          "Ad snapshot does not contain a confirmed complete set of stable ad IDs (partial sample slice or missing ad archive IDs); cannot infer removals safely.",
        added: [],
        removed: [],
        changedFields: [],
        summary: "Incomparable: incomplete ad ID set never flags removals.",
      };
    }

    const diff = diffStringLists(beforeIds, afterIds);
    const changed = diff.added.length > 0 || diff.removed.length > 0;
    return {
      brandId,
      capability,
      comparisonStatus: changed ? "changed" : "unchanged",
      incomparableReason: null,
      added: diff.added,
      removed: diff.removed,
      changedFields: changed ? ["completeAdIds"] : [],
      summary: changed
        ? `${diff.added.length} added, ${diff.removed.length} removed across complete advertiser snapshots.`
        : "No changes detected across complete advertiser snapshots.",
    };
  }

  // Homepage messaging capability
  if (capability === "homepage_messaging") {
    const detailed = compareHomepageMessaging({
      brandId,
      brandName: brandId,
      domain: getBrandSnapshotEntry(afterSnapshot, brandId).domain || "",
      before: before as unknown as ObservationRecord<HomepageMessagingValue>,
      after: after as unknown as ObservationRecord<HomepageMessagingValue>,
      beforeSnapshot,
      afterSnapshot,
    });

    if (detailed.comparisonStatus === "incomparable") {
      return {
        brandId,
        capability,
        comparisonStatus: "incomparable",
        incomparableReason: detailed.incomparableReason,
        added: [],
        removed: [],
        changedFields: [],
        summary: detailed.summary,
      };
    }

    const added = [
      ...(detailed.h1Claims?.added || []),
      ...(detailed.h2Claims?.added || []),
      ...(detailed.topCtas?.added || []),
      ...(detailed.promoSnippets?.added || []),
    ];
    const removed = [
      ...(detailed.h1Claims?.removed || []),
      ...(detailed.h2Claims?.removed || []),
      ...(detailed.topCtas?.removed || []),
      ...(detailed.promoSnippets?.removed || []),
    ];
    const changedFields: string[] = [];
    if (detailed.title?.changed) changedFields.push("title");
    if (detailed.metaDescription?.changed) changedFields.push("metaDescription");
    if ((detailed.h1Claims?.added.length || 0) + (detailed.h1Claims?.removed.length || 0) > 0) {
      changedFields.push("h1Claims");
    }
    if ((detailed.h2Claims?.added.length || 0) + (detailed.h2Claims?.removed.length || 0) > 0) {
      changedFields.push("h2Claims");
    }
    if ((detailed.topCtas?.added.length || 0) + (detailed.topCtas?.removed.length || 0) > 0) {
      changedFields.push("topCtas");
    }
    if (
      (detailed.promoSnippets?.added.length || 0) + (detailed.promoSnippets?.removed.length || 0) >
      0
    ) {
      changedFields.push("promoSnippets");
    }

    return {
      brandId,
      capability,
      comparisonStatus: detailed.comparisonStatus,
      incomparableReason: null,
      added,
      removed,
      changedFields,
      summary: detailed.summary,
    };
  }

  // Generic capability comparison for equivalent successful observations
  const beforeJson = JSON.stringify(before.typedValue);
  const afterJson = JSON.stringify(after.typedValue);
  const changed = beforeJson !== afterJson;
  return {
    brandId,
    capability,
    comparisonStatus: changed ? "changed" : "unchanged",
    incomparableReason: null,
    added: [],
    removed: [],
    changedFields: changed ? ["typedValue"] : [],
    summary: changed ? "Updated values observed." : "No changes observed.",
  };
}

/**
 * Rich weekly Homepage Messaging diff with before/after claims, CTAs, promos, and source URLs.
 * Enforces `entryUrl` / source identity / schema version equivalence so changing `entryUrl`
 * or comparing incompatible captures NEVER produces false removals.
 */
export function compareHomepageMessaging(params: {
  brandId: string;
  brandName: string;
  domain: string;
  before: ObservationRecord<HomepageMessagingValue> | null;
  after: ObservationRecord<HomepageMessagingValue> | null;
  beforeSnapshot?: RunInputsSnapshot | null;
  afterSnapshot?: RunInputsSnapshot | null;
}): HomepageMessagingDiff {
  const { brandId, brandName, domain, before, after, beforeSnapshot, afterSnapshot } = params;

  const beforeMeta = {
    sourceUrl: before?.typedValue?.sourceUrl || before?.evidence?.sourceUrl || null,
    finalUrl: before?.typedValue?.finalUrl || before?.evidence?.finalUrl || null,
    capturedAt: before?.typedValue?.capturedAt || before?.fetchedAt || null,
  };
  const afterMeta = {
    sourceUrl: after?.typedValue?.sourceUrl || after?.evidence?.sourceUrl || null,
    finalUrl: after?.typedValue?.finalUrl || after?.evidence?.finalUrl || null,
    capturedAt: after?.typedValue?.capturedAt || after?.fetchedAt || null,
  };

  const incomparable = (reason: string): HomepageMessagingDiff => ({
    brandId,
    brandName,
    domain,
    capability: "homepage_messaging",
    comparisonStatus: "incomparable",
    incomparableReason: reason,
    beforeStatus: before?.status || null,
    afterStatus: after?.status || null,
    beforeMeta,
    afterMeta,
    title: null,
    metaDescription: null,
    h1Claims: null,
    h2Claims: null,
    topCtas: null,
    promoSnippets: null,
    summary: reason,
  });

  if (!before || !after) {
    return incomparable(
      !before
        ? "No baseline homepage observation in the earlier run."
        : "No homepage observation in the current run."
    );
  }

  if (before.provider !== after.provider) {
    return incomparable(
      `Homepage source provider changed (${before.provider} -> ${after.provider}); runs are not equivalent.`
    );
  }

  if (majorSchemaVersion(before.schemaVersion) !== majorSchemaVersion(after.schemaVersion)) {
    return incomparable(
      `Incompatible schema versions (${before.schemaVersion} vs ${after.schemaVersion}); cannot compare safely.`
    );
  }

  // Enforce entryUrl equivalence from immutable run snapshots
  if (beforeSnapshot || afterSnapshot) {
    const pinDiffReason = pinsChangedForCapability(
      "homepage_messaging",
      getBrandSnapshotEntry(beforeSnapshot, brandId),
      getBrandSnapshotEntry(afterSnapshot, brandId),
      domain
    );
    if (pinDiffReason) {
      return incomparable(pinDiffReason);
    }
  }

  // Also enforce observed sourceUrl equivalence directly (catches entryUrl changes even without snapshots)
  const normBeforeSource = normalizeComparableUrl(beforeMeta.sourceUrl, domain);
  const normAfterSource = normalizeComparableUrl(afterMeta.sourceUrl, domain);
  if (normBeforeSource && normAfterSource && normBeforeSource !== normAfterSource) {
    return incomparable(
      `Monitored Start URL changed (${normBeforeSource} -> ${normAfterSource}); runs are not equivalent. No removals are flagged.`
    );
  }

  if (before.status !== "ok" || after.status !== "ok") {
    const reason =
      before.status === "blocked" || after.status === "blocked"
        ? `Homepage access was blocked (WAF/403: ${before.status} -> ${after.status}). No removals are flagged.`
        : `Homepage fetch did not succeed cleanly in both runs (${before.status} -> ${after.status}). No removals are flagged.`;
    return incomparable(reason);
  }

  const bv = before.typedValue;
  const av = after.typedValue;

  if (bv.truncated || av.truncated) {
    return incomparable(
      "Homepage HTML was truncated at the byte limit in one of the runs; cannot compare or infer removals safely."
    );
  }

  if (bv.httpStatus < 200 || bv.httpStatus >= 300 || av.httpStatus < 200 || av.httpStatus >= 300) {
    return incomparable(
      `Non-2xx HTTP status (${bv.httpStatus} -> ${av.httpStatus}); cannot compare safely.`
    );
  }

  const title: TextFieldDiff = {
    before: bv.title ?? null,
    after: av.title ?? null,
    changed: (bv.title || "").trim() !== (av.title || "").trim(),
  };

  const metaDescription: TextFieldDiff = {
    before: bv.metaDescription ?? null,
    after: av.metaDescription ?? null,
    changed: (bv.metaDescription || "").trim() !== (av.metaDescription || "").trim(),
  };

  const h1Claims = diffStringLists(bv.h1Claims || [], av.h1Claims || []);
  const h2Claims = diffStringLists(bv.h2Claims || [], av.h2Claims || []);
  const topCtas = diffStringLists(
    (bv.topCtas || []).map((c) => c.text),
    (av.topCtas || []).map((c) => c.text)
  );
  const promoSnippets = diffStringLists(bv.promoSnippets || [], av.promoSnippets || []);

  const totalAdded =
    h1Claims.added.length +
    h2Claims.added.length +
    topCtas.added.length +
    promoSnippets.added.length;
  const totalRemoved =
    h1Claims.removed.length +
    h2Claims.removed.length +
    topCtas.removed.length +
    promoSnippets.removed.length;
  const hasChange =
    title.changed || metaDescription.changed || totalAdded > 0 || totalRemoved > 0;

  return {
    brandId,
    brandName,
    domain,
    capability: "homepage_messaging",
    comparisonStatus: hasChange ? "changed" : "unchanged",
    incomparableReason: null,
    beforeStatus: before.status,
    afterStatus: after.status,
    beforeMeta,
    afterMeta,
    title,
    metaDescription,
    h1Claims,
    h2Claims,
    topCtas,
    promoSnippets,
    summary: hasChange
      ? `Messaging updated: +${totalAdded} added, -${totalRemoved} removed${title.changed ? ", title changed" : ""}${metaDescription.changed ? ", meta description changed" : ""}.`
      : "No messaging changes detected between runs.",
  };
}
