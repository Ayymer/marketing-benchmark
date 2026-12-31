import {
  type BrandInput,
  type BrandOverrides,
  extractMetaPageId,
  type FindPageIdResponse,
  type MetaPageCandidate,
} from "@perca/core/shared";
import { AlertTriangle, BadgeCheck, Check, Lock, Search } from "lucide-react";
import * as React from "react";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import { NotraButton, NotraSpinner } from "../../notra/primitives";

function parseLineList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function resolveConcreteWorkspaceId(
  workspaceId: string | null | undefined,
): string | null {
  if (workspaceId !== undefined) {
    const trimmed = workspaceId?.trim() ?? "";
    return trimmed.length > 0 ? trimmed : null;
  }
  return getActiveWorkspaceId()?.trim() || null;
}

type SettingsFieldKey =
  | "entryUrl"
  | "legalEntityId"
  | "offerUrls"
  | "metaPageId"
  | "appleAppId"
  | "googlePlayId"
  | "googleAdvertiserDomain"
  | "tiktokAdvertiserQuery"
  | "linkedinAdvertiserName"
  | "includeKeywords"
  | "excludeKeywords";

interface NormalizedSettingsBaseline {
  entryUrl: string | null;
  legalEntityId: string | null;
  offerUrls: string[];
  metaPageId: string | null;
  appleAppId: string | null;
  googlePlayId: string | null;
  googleAdvertiserDomain: string | null;
  tiktokAdvertiserQuery: string | null;
  linkedinAdvertiserName: string | null;
  includeKeywords: string[];
  excludeKeywords: string[];
}

function extractBaseline(brand: BrandInput): NormalizedSettingsBaseline {
  return {
    entryUrl: brand.overrides.entryUrl?.trim() || null,
    legalEntityId: brand.overrides.legalEntityId?.trim() || null,
    offerUrls: [...(brand.overrides.offerUrls || [])],
    metaPageId: brand.overrides.metaPageId?.trim() || null,
    appleAppId: brand.overrides.appleAppId?.trim() || null,
    googlePlayId: brand.overrides.googlePlayId?.trim() || null,
    googleAdvertiserDomain:
      brand.overrides.googleAdvertiserDomain?.trim() || null,
    tiktokAdvertiserQuery:
      brand.overrides.tiktokAdvertiserQuery?.trim() || null,
    linkedinAdvertiserName:
      brand.overrides.linkedinAdvertiserName?.trim() || null,
    includeKeywords: [
      ...(brand.overrides.adTopicFilter?.includeKeywords || []),
    ],
    excludeKeywords: [
      ...(brand.overrides.adTopicFilter?.excludeKeywords || []),
    ],
  };
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface BrandSettingsPanelProps {
  workspaceId?: string | null;
  projectId: string;
  brand: BrandInput;
  /** Default-deny: must be explicitly `true` (owner/editor) to save brand settings. */
  canWrite?: boolean;
  /** Default-deny: must be explicitly `true` (owner) to use credentialed Treg Page ID lookup. */
  isOwner?: boolean;
  onClose: () => void;
  onOverridesSaved: () => Promise<void> | void;
  /** Optional fetch override for tests. */
  fetch?: typeof globalThis.fetch;
}

export function BrandSettingsPanel({
  workspaceId,
  projectId,
  brand,
  canWrite = false,
  isOwner = false,
  onClose,
  onOverridesSaved,
  fetch: customFetch,
}: BrandSettingsPanelProps) {
  const resolvedWorkspaceId = resolveConcreteWorkspaceId(workspaceId);
  const scopeKey = `${resolvedWorkspaceId ?? "__unbound__"}::${projectId}::${brand.id}`;

  const [entryUrl, setEntryUrl] = React.useState(
    brand.overrides.entryUrl || "",
  );
  const [legalEntityId, setLegalEntityId] = React.useState(
    brand.overrides.legalEntityId || "",
  );
  const [offerUrlsText, setOfferUrlsText] = React.useState(
    (brand.overrides.offerUrls || []).join("\n"),
  );
  const [metaPageId, setMetaPageId] = React.useState(
    brand.overrides.metaPageId || "",
  );
  const [metaExtractNote, setMetaExtractNote] = React.useState<string | null>(
    null,
  );
  const [metaExtractError, setMetaExtractError] = React.useState<string | null>(
    null,
  );

  // Owner-only 1-Click "Find Page ID" lookup via Treg (`GET /api/treg/find-page-id?q=...`)
  const [pageSearchOpen, setPageSearchOpen] = React.useState(false);
  const [pageSearchQuery, setPageSearchQuery] = React.useState(brand.name);
  const [pageSearching, setPageSearching] = React.useState(false);
  const [pageSearchError, setPageSearchError] = React.useState<string | null>(
    null,
  );
  const [pageCandidates, setPageCandidates] = React.useState<
    MetaPageCandidate[] | null
  >(null);

  const [appleAppId, setAppleAppId] = React.useState(
    brand.overrides.appleAppId || "",
  );
  const [googlePlayId, setGooglePlayId] = React.useState(
    brand.overrides.googlePlayId || "",
  );

  // F1A multi-channel advertiser overrides + ad topic filter
  const [googleAdvertiserDomain, setGoogleAdvertiserDomain] = React.useState(
    brand.overrides.googleAdvertiserDomain || "",
  );
  const [tiktokAdvertiserQuery, setTiktokAdvertiserQuery] = React.useState(
    brand.overrides.tiktokAdvertiserQuery || "",
  );
  const [linkedinAdvertiserName, setLinkedinAdvertiserName] = React.useState(
    brand.overrides.linkedinAdvertiserName || "",
  );
  const [includeKeywordsText, setIncludeKeywordsText] = React.useState(
    (brand.overrides.adTopicFilter?.includeKeywords || []).join("\n"),
  );
  const [excludeKeywordsText, setExcludeKeywordsText] = React.useState(
    (brand.overrides.adTopicFilter?.excludeKeywords || []).join("\n"),
  );

  const [saving, setSaving] = React.useState(false);
  const [saveMessage, setSaveMessage] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);

  // P0.9: Track dirty fields and server baseline separately from identity changes
  // so same-ID brand refetches NEVER abort in-flight saves or overwrite unsaved edits!
  const dirtyFieldsRef = React.useRef<Set<SettingsFieldKey>>(new Set());
  const baselineRef = React.useRef<NormalizedSettingsBaseline>(
    extractBaseline(brand),
  );
  const lastScopeKeyRef = React.useRef(scopeKey);
  const latestBrandRef = React.useRef(brand);
  latestBrandRef.current = brand;

  const saveGenRef = React.useRef(0);
  const searchGenRef = React.useRef(0);
  const isMountedRef = React.useRef(true);
  const saveInFlightRef = React.useRef(false);
  const saveAbortRef = React.useRef<AbortController | null>(null);
  const searchAbortRef = React.useRef<AbortController | null>(null);

  React.useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
      saveGenRef.current += 1;
      searchGenRef.current += 1;
    };
  }, []);

  // Effect 1 (P0.9): Reset all drafts and abort in-flight requests ONLY when
  // actual identity `(workspaceId, projectId, brand.id)` changes!
  React.useEffect(() => {
    if (lastScopeKeyRef.current === scopeKey) {
      return;
    }
    lastScopeKeyRef.current = scopeKey;
    const currentBrand = latestBrandRef.current;

    saveAbortRef.current?.abort();
    saveAbortRef.current = null;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    saveGenRef.current += 1;
    searchGenRef.current += 1;
    saveInFlightRef.current = false;
    dirtyFieldsRef.current = new Set();
    baselineRef.current = extractBaseline(currentBrand);

    setEntryUrl(currentBrand.overrides.entryUrl || "");
    setLegalEntityId(currentBrand.overrides.legalEntityId || "");
    setOfferUrlsText((currentBrand.overrides.offerUrls || []).join("\n"));
    setMetaPageId(currentBrand.overrides.metaPageId || "");
    setMetaExtractNote(null);
    setMetaExtractError(null);
    setPageSearchOpen(false);
    setPageSearchQuery(currentBrand.name);
    setPageSearching(false);
    setPageCandidates(null);
    setPageSearchError(null);
    setAppleAppId(currentBrand.overrides.appleAppId || "");
    setGooglePlayId(currentBrand.overrides.googlePlayId || "");
    setGoogleAdvertiserDomain(
      currentBrand.overrides.googleAdvertiserDomain || "",
    );
    setTiktokAdvertiserQuery(
      currentBrand.overrides.tiktokAdvertiserQuery || "",
    );
    setLinkedinAdvertiserName(
      currentBrand.overrides.linkedinAdvertiserName || "",
    );
    setIncludeKeywordsText(
      (currentBrand.overrides.adTopicFilter?.includeKeywords || []).join("\n"),
    );
    setExcludeKeywordsText(
      (currentBrand.overrides.adTopicFilter?.excludeKeywords || []).join("\n"),
    );
    setSaving(false);
    setSaveMessage(null);
    setSaveError(null);
  }, [scopeKey]);

  // Effect 2 (P0.9): On same-ID brand refresh, preserve dirty fields and do NOT
  // abort in-flight saves; silently refresh ONLY clean fields from the latest snapshot.
  React.useEffect(() => {
    if (lastScopeKeyRef.current !== scopeKey) {
      return;
    }
    const fresh = extractBaseline(brand);
    const dirty = dirtyFieldsRef.current;

    if (!dirty.has("entryUrl")) {
      setEntryUrl(fresh.entryUrl || "");
      baselineRef.current.entryUrl = fresh.entryUrl;
    }
    if (!dirty.has("legalEntityId")) {
      setLegalEntityId(fresh.legalEntityId || "");
      baselineRef.current.legalEntityId = fresh.legalEntityId;
    }
    if (!dirty.has("offerUrls")) {
      setOfferUrlsText(fresh.offerUrls.join("\n"));
      baselineRef.current.offerUrls = fresh.offerUrls;
    }
    if (!dirty.has("metaPageId")) {
      setMetaPageId(fresh.metaPageId || "");
      baselineRef.current.metaPageId = fresh.metaPageId;
    }
    if (!dirty.has("appleAppId")) {
      setAppleAppId(fresh.appleAppId || "");
      baselineRef.current.appleAppId = fresh.appleAppId;
    }
    if (!dirty.has("googlePlayId")) {
      setGooglePlayId(fresh.googlePlayId || "");
      baselineRef.current.googlePlayId = fresh.googlePlayId;
    }
    if (!dirty.has("googleAdvertiserDomain")) {
      setGoogleAdvertiserDomain(fresh.googleAdvertiserDomain || "");
      baselineRef.current.googleAdvertiserDomain = fresh.googleAdvertiserDomain;
    }
    if (!dirty.has("tiktokAdvertiserQuery")) {
      setTiktokAdvertiserQuery(fresh.tiktokAdvertiserQuery || "");
      baselineRef.current.tiktokAdvertiserQuery = fresh.tiktokAdvertiserQuery;
    }
    if (!dirty.has("linkedinAdvertiserName")) {
      setLinkedinAdvertiserName(fresh.linkedinAdvertiserName || "");
      baselineRef.current.linkedinAdvertiserName = fresh.linkedinAdvertiserName;
    }
    if (!dirty.has("includeKeywords")) {
      setIncludeKeywordsText(fresh.includeKeywords.join("\n"));
      baselineRef.current.includeKeywords = fresh.includeKeywords;
    }
    if (!dirty.has("excludeKeywords")) {
      setExcludeKeywordsText(fresh.excludeKeywords.join("\n"));
      baselineRef.current.excludeKeywords = fresh.excludeKeywords;
    }
  }, [brand, scopeKey]);

  function markDirty(field: SettingsFieldKey) {
    dirtyFieldsRef.current.add(field);
  }

  function handleMetaPageIdChange(rawValue: string) {
    markDirty("metaPageId");
    setMetaExtractNote(null);
    setMetaExtractError(null);

    const trimmed = rawValue.trim();
    if (!trimmed) {
      setMetaPageId("");
      return;
    }

    const extracted = extractMetaPageId(trimmed);
    if (extracted.extractedFromUrl && extracted.pageId) {
      setMetaPageId(extracted.pageId);
      setMetaExtractNote(
        `Extracted Meta Page ID ${extracted.pageId} from Ad Library URL.`,
      );
      return;
    }

    setMetaPageId(rawValue);
    if (
      extracted.error &&
      (trimmed.includes("http") || trimmed.includes("facebook.com"))
    ) {
      setMetaExtractError(extracted.error);
    }
  }

  async function handleFindMetaPageId() {
    if (!isOwner || !canWrite || !resolvedWorkspaceId) return;
    const q = pageSearchQuery.trim();
    if (q.length < 2) {
      setPageSearchError("Enter at least 2 characters to search.");
      return;
    }

    const capturedGen = searchGenRef.current + 1;
    searchGenRef.current = capturedGen;
    const capturedWorkspaceId = resolvedWorkspaceId;

    const controller = new AbortController();
    searchAbortRef.current?.abort();
    searchAbortRef.current = controller;
    setPageSearching(true);
    setPageSearchError(null);

    try {
      const data = await apiFetchJson<FindPageIdResponse>(
        `/api/treg/find-page-id?q=${encodeURIComponent(q)}`,
        {
          method: "GET",
          workspaceId: capturedWorkspaceId,
          signal: controller.signal,
          fetch: customFetch,
        },
      );

      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        searchGenRef.current !== capturedGen
      ) {
        return;
      }

      setPageCandidates(Array.isArray(data.candidates) ? data.candidates : []);
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        searchGenRef.current !== capturedGen
      ) {
        return;
      }
      setPageSearchError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Could not search Meta Page IDs",
      );
      setPageCandidates(null);
    } finally {
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
      }
      if (isMountedRef.current && searchGenRef.current === capturedGen) {
        setPageSearching(false);
      }
    }
  }

  async function handleSaveSettings(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!canWrite || saveInFlightRef.current) return;

    const targetWorkspaceId = resolveConcreteWorkspaceId(workspaceId);
    if (!targetWorkspaceId) {
      setSaveError("Select an active workspace before saving brand settings.");
      return;
    }

    // P0.9 + Round 2 P0.5: Build a sparse PATCH containing ONLY fields that
    // were actually edited (dirty) AND differ from baseline, using lossless
    // line-delimited serialization so embedded commas in URLs or keywords are
    // NEVER split or sent on unrelated pin saves!
    const base = baselineRef.current;
    const dirty = dirtyFieldsRef.current;
    const patchBody: Partial<BrandOverrides> = {};
    const sentFields: SettingsFieldKey[] = [];

    if (dirty.has("entryUrl")) {
      const nextEntryUrl = entryUrl.trim() || null;
      if (nextEntryUrl !== base.entryUrl) {
        patchBody.entryUrl = nextEntryUrl;
        sentFields.push("entryUrl");
      }
    }
    if (dirty.has("legalEntityId")) {
      const nextLegalEntityId = legalEntityId.trim() || null;
      if (nextLegalEntityId !== base.legalEntityId) {
        patchBody.legalEntityId = nextLegalEntityId;
        sentFields.push("legalEntityId");
      }
    }
    if (dirty.has("offerUrls")) {
      const nextOfferUrls = parseLineList(offerUrlsText);
      if (!arraysEqual(nextOfferUrls, base.offerUrls)) {
        patchBody.offerUrls = nextOfferUrls;
        sentFields.push("offerUrls");
      }
    }
    if (dirty.has("metaPageId")) {
      const nextMetaPageId = metaPageId.trim() || null;
      if (nextMetaPageId !== base.metaPageId) {
        patchBody.metaPageId = nextMetaPageId;
        sentFields.push("metaPageId");
      }
    }
    if (dirty.has("appleAppId")) {
      const nextAppleAppId = appleAppId.trim() || null;
      if (nextAppleAppId !== base.appleAppId) {
        patchBody.appleAppId = nextAppleAppId;
        sentFields.push("appleAppId");
      }
    }
    if (dirty.has("googlePlayId")) {
      const nextGooglePlayId = googlePlayId.trim() || null;
      if (nextGooglePlayId !== base.googlePlayId) {
        patchBody.googlePlayId = nextGooglePlayId;
        sentFields.push("googlePlayId");
      }
    }
    if (dirty.has("googleAdvertiserDomain")) {
      const nextGoogleDomain = googleAdvertiserDomain.trim() || null;
      if (nextGoogleDomain !== base.googleAdvertiserDomain) {
        patchBody.googleAdvertiserDomain = nextGoogleDomain;
        sentFields.push("googleAdvertiserDomain");
      }
    }
    if (dirty.has("tiktokAdvertiserQuery")) {
      const nextTiktokQuery = tiktokAdvertiserQuery.trim() || null;
      if (nextTiktokQuery !== base.tiktokAdvertiserQuery) {
        patchBody.tiktokAdvertiserQuery = nextTiktokQuery;
        sentFields.push("tiktokAdvertiserQuery");
      }
    }
    if (dirty.has("linkedinAdvertiserName")) {
      const nextLinkedinName = linkedinAdvertiserName.trim() || null;
      if (nextLinkedinName !== base.linkedinAdvertiserName) {
        patchBody.linkedinAdvertiserName = nextLinkedinName;
        sentFields.push("linkedinAdvertiserName");
      }
    }
    if (dirty.has("includeKeywords") || dirty.has("excludeKeywords")) {
      const nextInclude = dirty.has("includeKeywords")
        ? parseLineList(includeKeywordsText)
        : base.includeKeywords;
      const nextExclude = dirty.has("excludeKeywords")
        ? parseLineList(excludeKeywordsText)
        : base.excludeKeywords;
      const topicChanged =
        !arraysEqual(nextInclude, base.includeKeywords) ||
        !arraysEqual(nextExclude, base.excludeKeywords);
      if (topicChanged) {
        patchBody.adTopicFilter =
          nextInclude.length > 0 || nextExclude.length > 0
            ? { includeKeywords: nextInclude, excludeKeywords: nextExclude }
            : null;
        if (dirty.has("includeKeywords")) sentFields.push("includeKeywords");
        if (dirty.has("excludeKeywords")) sentFields.push("excludeKeywords");
      }
    }

    if (sentFields.length === 0) {
      setSaveError(null);
      setSaveMessage("No changes to save.");
      return;
    }

    const capturedGen = saveGenRef.current + 1;
    saveGenRef.current = capturedGen;
    const capturedProjectId = projectId;
    const capturedBrandId = brand.id;

    const controller = new AbortController();
    saveAbortRef.current?.abort();
    saveAbortRef.current = controller;
    saveInFlightRef.current = true;
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);

    try {
      const data = await apiFetchJson<{ brand: BrandInput }>(
        `/api/projects/${encodeURIComponent(capturedProjectId)}/brands/${encodeURIComponent(capturedBrandId)}`,
        {
          method: "PATCH",
          workspaceId: targetWorkspaceId,
          json: patchBody,
          signal: controller.signal,
          fetch: customFetch,
        },
      );

      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        saveGenRef.current !== capturedGen
      ) {
        return;
      }

      // Advance baseline & clear dirty flag for the fields that were just saved.
      for (const field of sentFields) {
        dirtyFieldsRef.current.delete(field);
      }
      if (data.brand) {
        const returnedBaseline = extractBaseline(data.brand);
        for (const field of sentFields) {
          if (field === "entryUrl")
            baselineRef.current.entryUrl = returnedBaseline.entryUrl;
          else if (field === "legalEntityId")
            baselineRef.current.legalEntityId = returnedBaseline.legalEntityId;
          else if (field === "offerUrls")
            baselineRef.current.offerUrls = returnedBaseline.offerUrls;
          else if (field === "metaPageId") {
            baselineRef.current.metaPageId = returnedBaseline.metaPageId;
            if (returnedBaseline.metaPageId) {
              setMetaPageId(returnedBaseline.metaPageId);
            }
          } else if (field === "appleAppId")
            baselineRef.current.appleAppId = returnedBaseline.appleAppId;
          else if (field === "googlePlayId")
            baselineRef.current.googlePlayId = returnedBaseline.googlePlayId;
          else if (field === "googleAdvertiserDomain")
            baselineRef.current.googleAdvertiserDomain =
              returnedBaseline.googleAdvertiserDomain;
          else if (field === "tiktokAdvertiserQuery")
            baselineRef.current.tiktokAdvertiserQuery =
              returnedBaseline.tiktokAdvertiserQuery;
          else if (field === "linkedinAdvertiserName")
            baselineRef.current.linkedinAdvertiserName =
              returnedBaseline.linkedinAdvertiserName;
          else if (field === "includeKeywords")
            baselineRef.current.includeKeywords =
              returnedBaseline.includeKeywords;
          else if (field === "excludeKeywords")
            baselineRef.current.excludeKeywords =
              returnedBaseline.excludeKeywords;
        }
      }

      setSaveMessage("Brand settings saved. Refresh data to apply changes.");
      await onOverridesSaved();
    } catch (err) {
      if (
        !isMountedRef.current ||
        controller.signal.aborted ||
        saveGenRef.current !== capturedGen
      ) {
        return;
      }
      setSaveError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to save settings",
      );
    } finally {
      if (saveAbortRef.current === controller) {
        saveAbortRef.current = null;
      }
      if (isMountedRef.current && saveGenRef.current === capturedGen) {
        saveInFlightRef.current = false;
        setSaving(false);
      }
    }
  }

  return (
    <form
      onSubmit={(e) => void handleSaveSettings(e)}
      className="space-y-4 rounded-xl border border-border bg-card p-5 shadow-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              Brand Settings &amp; Tracking Targets
            </h3>
            {!canWrite && (
              <span
                data-testid="brand-settings-readonly-badge"
                className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
              >
                <Lock className="size-2.5" />
                Read-only
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Pin a dedicated landing page, company registration ID, offer links,
            and multi-channel advertiser identifiers for {brand.name}.
          </p>
        </div>
        <NotraButton type="button" variant="ghost" size="sm" onClick={onClose}>
          Close
        </NotraButton>
      </div>

      <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
        <label className="space-y-1 md:col-span-2">
          <span className="text-xs font-medium text-foreground">
            Custom Start URL (for Website &amp; Messaging)
          </span>
          <input
            type="url"
            value={entryUrl}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("entryUrl");
              setEntryUrl(e.target.value);
            }}
            placeholder={`https://${brand.domain}/ (or e.g. https://www.axa.fr/compte-bancaire.html)`}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
          <span className="block text-[11px] text-muted-foreground">
            Useful when a brand lives on a subpath of a larger corporate site.
            Only public HTTPS/HTTP web addresses are accepted.
          </span>
        </label>

        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            Legal Entity ID (SIREN)
          </span>
          <input
            value={legalEntityId}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("legalEntityId");
              setLegalEntityId(e.target.value);
            }}
            placeholder="e.g. 384288890"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor={`meta-page-id-${brand.id}`}
              className="text-xs font-medium text-foreground"
            >
              Meta Page ID or Ad Library URL
            </label>
            {isOwner && canWrite && (
              <button
                type="button"
                onClick={() => setPageSearchOpen((v) => !v)}
                className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline"
              >
                <Search className="size-3" />
                {pageSearchOpen ? "Hide Finder" : "Find Page ID (Owner)"}
              </button>
            )}
          </div>
          <input
            id={`meta-page-id-${brand.id}`}
            value={metaPageId}
            disabled={!canWrite || saving}
            onChange={(e) => handleMetaPageIdChange(e.target.value)}
            placeholder="Paste numeric ID or full facebook.com/ads/library/?...view_all_page_id=..."
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
          {metaExtractNote && (
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700">
              <Check className="size-3" /> {metaExtractNote}
            </span>
          )}
          {metaExtractError && (
            <span className="inline-flex items-center gap-1 text-[11px] text-rose-700">
              <AlertTriangle className="size-3" /> {metaExtractError}
            </span>
          )}
        </div>

        {isOwner && canWrite && pageSearchOpen && (
          <div className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3.5 md:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-indigo-950">
                  Find Meta Page ID (Treg Lookup)
                </div>
                <p className="text-[11px] text-indigo-900/80">
                  Search official Facebook pages and pick the verified
                  advertiser in one click.
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  value={pageSearchQuery}
                  onChange={(e) => setPageSearchQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleFindMetaPageId();
                    }
                  }}
                  placeholder="Brand name (e.g. BoursoBank)"
                  className="w-52 rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
                <NotraButton
                  type="button"
                  variant="accent"
                  size="sm"
                  disabled={pageSearching}
                  onClick={() => void handleFindMetaPageId()}
                >
                  {pageSearching ? (
                    <NotraSpinner />
                  ) : (
                    <Search className="size-3" />
                  )}
                  Search
                </NotraButton>
              </div>
            </div>

            {pageSearchError && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-800"
              >
                {pageSearchError}
              </div>
            )}

            {pageCandidates && pageCandidates.length === 0 && (
              <p className="text-xs text-muted-foreground">
                No active Meta pages matched &ldquo;{pageSearchQuery}&rdquo;.
                Try a shorter brand name or paste the Meta Ad Library URL
                directly.
              </p>
            )}

            {pageCandidates && pageCandidates.length > 0 && (
              <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                {pageCandidates.map((c) => (
                  <div
                    key={c.pageId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-foreground">
                          {c.name}
                        </span>
                        {c.isBlueVerified && (
                          <span className="inline-flex items-center gap-0.5 rounded-full border border-sky-200 bg-sky-50 px-1.5 py-0.2 text-[10px] font-medium text-sky-700">
                            <BadgeCheck className="size-3" /> Verified
                          </span>
                        )}
                        {c.category && (
                          <span className="text-[11px] text-muted-foreground">
                            · {c.category}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                        <span className="font-mono text-indigo-700">
                          ID {c.pageId}
                        </span>
                        {c.likes != null && (
                          <span>{c.likes.toLocaleString()} likes</span>
                        )}
                        {c.igUsername && (
                          <span>
                            @{c.igUsername}
                            {c.igFollowers != null
                              ? ` (${c.igFollowers.toLocaleString()} IG)`
                              : ""}
                          </span>
                        )}
                      </div>
                    </div>
                    <NotraButton
                      type="button"
                      size="sm"
                      variant="primary"
                      onClick={() => {
                        markDirty("metaPageId");
                        setMetaPageId(c.pageId);
                        setMetaExtractError(null);
                        setMetaExtractNote(
                          `Selected ${c.name} (Page ID ${c.pageId}). Click Save Brand Settings to persist.`,
                        );
                      }}
                    >
                      Use Page ID
                    </NotraButton>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            Apple App Store ID
          </span>
          <input
            value={appleAppId}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("appleAppId");
              setAppleAppId(e.target.value);
            }}
            placeholder="e.g. 365595620"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>

        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            Google Play Package ID
          </span>
          <input
            value={googlePlayId}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("googlePlayId");
              setGooglePlayId(e.target.value);
            }}
            placeholder="e.g. com.boursorama.android.clients"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>

        {/* F1A Multi-Channel Advertiser Overrides */}
        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            Google Ads Advertiser Domain
          </span>
          <input
            value={googleAdvertiserDomain}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("googleAdvertiserDomain");
              setGoogleAdvertiserDomain(e.target.value);
            }}
            placeholder={`e.g. ${brand.domain}`}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>

        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            TikTok Advertiser Query / Handle
          </span>
          <input
            value={tiktokAdvertiserQuery}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("tiktokAdvertiserQuery");
              setTiktokAdvertiserQuery(e.target.value);
            }}
            placeholder={`e.g. ${brand.name}`}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>

        <label className="space-y-1 md:col-span-2">
          <span className="text-xs font-medium text-foreground">
            LinkedIn Advertiser Name
          </span>
          <input
            value={linkedinAdvertiserName}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("linkedinAdvertiserName");
              setLinkedinAdvertiserName(e.target.value);
            }}
            placeholder={`e.g. ${brand.name}`}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>

        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            Ad Topic Include Keywords (one per line)
          </span>
          <textarea
            rows={2}
            value={includeKeywordsText}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("includeKeywords");
              setIncludeKeywordsText(e.target.value);
            }}
            placeholder={"compte bancaire\ncarte\nassurance vie"}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>

        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            Ad Topic Exclude Keywords (one per line)
          </span>
          <textarea
            rows={2}
            value={excludeKeywordsText}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("excludeKeywords");
              setExcludeKeywordsText(e.target.value);
            }}
            placeholder={"recrutement\ncarrière"}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>

        <label className="space-y-1 md:col-span-2">
          <span className="text-xs font-medium text-foreground">
            Pinned Offer &amp; Pricing URLs (one per line)
          </span>
          <textarea
            rows={2}
            value={offerUrlsText}
            disabled={!canWrite || saving}
            onChange={(e) => {
              markDirty("offerUrls");
              setOfferUrlsText(e.target.value);
            }}
            placeholder={`https://${brand.domain}/tarifs`}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/20 disabled:opacity-60"
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="text-xs">
          {saveMessage && (
            <span
              role="status"
              className="inline-flex items-center gap-1 font-medium text-emerald-700"
            >
              <Check className="size-3.5" /> {saveMessage}
            </span>
          )}
          {saveError && (
            <span
              role="alert"
              className="inline-flex items-center gap-1 font-medium text-rose-700"
            >
              <AlertTriangle className="size-3.5" /> {saveError}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <NotraButton type="button" variant="secondary" onClick={onClose}>
            {canWrite ? "Cancel" : "Close"}
          </NotraButton>
          {canWrite && (
            <NotraButton type="submit" variant="primary" disabled={saving}>
              {saving ? <NotraSpinner /> : null}
              {saving ? "Saving..." : "Save Brand Settings"}
            </NotraButton>
          )}
        </div>
      </div>
    </form>
  );
}
