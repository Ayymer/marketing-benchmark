import {
  analyzeCampaign,
  type BrandInput,
  CAMPAIGN_CHANNELS,
  type CampaignChannel,
  type CampaignIntent,
  type CampaignLockableField,
  type CampaignRecord,
  type CampaignSortKey,
  CPM_BOUNDS_STORAGE_KEY,
  type CpmBounds,
  DEFAULT_CPM_BOUNDS,
  formatRelativeTime,
  formatUsd,
  getStatusDisplay,
  type ObservationRecord,
  type OfferRecord,
  sanitizeCpmBounds,
  sortAnalyzedCampaigns,
  summarizeCampaignPortfolio,
} from "@perca/core/shared";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  Coins,
  ExternalLink,
  FolderKanban,
  Layers,
  Lock,
  Plus,
  Sparkles,
  Tag,
  Unlock,
  X,
} from "lucide-react";
import * as React from "react";
import { type AuthContextValue, useAuth } from "../../../auth";
import {
  ApiError,
  apiFetchJson,
  getActiveWorkspaceId,
} from "../../../lib/api-client";
import {
  NotraButton,
  NotraSpinner,
  NotraStatusBadge,
} from "../../notra/primitives";
import { asPaidAds, getPaidAdsDisplaySummary } from "./adapters";
import { CampaignCard } from "./campaign-card";
import {
  CampaignExecutiveKpiStrip,
  CampaignSortFilterBar,
} from "./campaign-insights-bar";
import { SafeExternalLink } from "./shared";

interface CampaignFieldSnapshot {
  name: string;
  status: "active" | "draft" | "paused" | "ended";
  channel: CampaignChannel;
  objective: string;
  targetAudience: string;
  keyMessage: string;
  ctaText: string;
  landingUrl: string;
  startDate: string;
  endDate: string;
  estimatedReach: string;
  lockedFields: CampaignLockableField[];
}

function snapshotCampaignFields(
  form: Pick<
    CampaignFormState,
    | "name"
    | "status"
    | "channel"
    | "objective"
    | "targetAudience"
    | "keyMessage"
    | "ctaText"
    | "landingUrl"
    | "startDate"
    | "endDate"
    | "estimatedReach"
    | "lockedFields"
  >,
): CampaignFieldSnapshot {
  return {
    name: form.name.trim(),
    status: form.status,
    channel: form.channel,
    objective: form.objective.trim(),
    targetAudience: form.targetAudience.trim(),
    keyMessage: form.keyMessage.trim(),
    ctaText: form.ctaText.trim(),
    landingUrl: form.landingUrl.trim(),
    startDate: form.startDate.trim(),
    endDate: form.endDate.trim(),
    estimatedReach: form.estimatedReach.trim(),
    lockedFields: [...form.lockedFields].sort(),
  };
}

function campaignFieldsEqual(
  a: CampaignFieldSnapshot,
  b: CampaignFieldSnapshot,
): boolean {
  return (
    a.name === b.name &&
    a.status === b.status &&
    a.channel === b.channel &&
    a.objective === b.objective &&
    a.targetAudience === b.targetAudience &&
    a.keyMessage === b.keyMessage &&
    a.ctaText === b.ctaText &&
    a.landingUrl === b.landingUrl &&
    a.startDate === b.startDate &&
    a.endDate === b.endDate &&
    a.estimatedReach === b.estimatedReach &&
    a.lockedFields.length === b.lockedFields.length &&
    a.lockedFields.every((f, idx) => f === b.lockedFields[idx])
  );
}

interface CampaignFormState {
  id?: string;
  revision?: number;
  name: string;
  status: "active" | "draft" | "paused" | "ended";
  channel: CampaignChannel;
  objective: string;
  targetAudience: string;
  keyMessage: string;
  ctaText: string;
  landingUrl: string;
  startDate: string;
  endDate: string;
  estimatedReach: string;
  offerIds: string[];
  initialOfferIds: string[];
  pendingAddOfferIds: string[];
  pendingRemoveOfferIds: string[];
  lockedFields: CampaignLockableField[];
  committedFields?: CampaignFieldSnapshot;
}

const EMPTY_FORM: CampaignFormState = {
  name: "",
  status: "active",
  channel: "meta",
  objective: "",
  targetAudience: "",
  keyMessage: "",
  ctaText: "",
  landingUrl: "",
  startDate: "",
  endDate: "",
  estimatedReach: "",
  offerIds: [],
  initialOfferIds: [],
  pendingAddOfferIds: [],
  pendingRemoveOfferIds: [],
  lockedFields: [],
};

const EDITABLE_LOCK_FIELDS: Array<{
  key: CampaignLockableField;
  label: string;
}> = [
  { key: "name", label: "Name" },
  { key: "objective", label: "Objective" },
  { key: "targetAudience", label: "Audience" },
  { key: "keyMessage", label: "Key Message" },
  { key: "ctaText", label: "CTA" },
  { key: "landingUrl", label: "Landing URL" },
];

interface BatchEnrichResponse {
  processedCount?: number;
  enrichedCampaignCount?: number;
  unavailableCampaignCount?: number;
  remainingUnenrichedCount?: number;
  quotaReached?: boolean;
  quotaMessage?: string | null;
  results?: Array<{ status: string; campaignId: string }>;
  warnings?: string[];
  campaigns?: CampaignRecord[];
}

// P0.5: Shared write registry across Campaigns and Offers tabs for the same concrete scope
// (via globalThis symbol so lazy-split chunks remain independent with zero cross-chunk imports).
const SHARED_CAMPAIGN_OFFER_WRITES_KEY = Symbol.for(
  "perca.brandTabs.campaignOfferPendingWrites",
);
const pendingCampaignWritesByScope: Map<
  string,
  Set<Promise<unknown>>
> = (() => {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[SHARED_CAMPAIGN_OFFER_WRITES_KEY] as
    | Map<string, Set<Promise<unknown>>>
    | undefined;
  if (!map) {
    map = new Map<string, Set<Promise<unknown>>>();
    g[SHARED_CAMPAIGN_OFFER_WRITES_KEY] = map;
  }
  return map;
})();

function trackCampaignWrite(scopeKey: string, promise: Promise<unknown>): void {
  let set = pendingCampaignWritesByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    pendingCampaignWritesByScope.set(scopeKey, set);
  }
  set.add(promise);
  void promise.finally(() => {
    const cur = pendingCampaignWritesByScope.get(scopeKey);
    if (!cur) return;
    cur.delete(promise);
    if (cur.size === 0) pendingCampaignWritesByScope.delete(scopeKey);
  });
}

async function awaitPendingCampaignWrites(scopeKey: string): Promise<void> {
  while (true) {
    const pending = pendingCampaignWritesByScope.get(scopeKey);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled(Array.from(pending));
  }
}

export interface BrandCampaignsTabProps {
  projectId: string;
  brand: BrandInput;
  workspaceId?: string | null;
  canWrite?: boolean;
  isOwner?: boolean;
  adsLinksObs?: ObservationRecord;
  adsSnapshotObs?: ObservationRecord;
  highlightCampaignId?: string | null;
  highlightedCampaignId?: string | null;
  devMode: boolean;
  onOpenImportAds: () => void;
  onJumpToOffer?: (offerId: string) => void;
}

interface BrandCampaignsTabInnerProps extends BrandCampaignsTabProps {
  effectiveWorkspaceId: string | null;
}

function BrandCampaignsTabInner({
  projectId,
  brand,
  effectiveWorkspaceId,
  canWrite = false,
  isOwner = false,
  adsLinksObs,
  adsSnapshotObs,
  highlightCampaignId,
  highlightedCampaignId,
  devMode,
  onOpenImportAds,
  onJumpToOffer,
}: BrandCampaignsTabInnerProps) {
  const activeHighlightId =
    highlightCampaignId ?? highlightedCampaignId ?? null;

  const adsVal = asPaidAds(adsSnapshotObs);
  const summary = getPaidAdsDisplaySummary(adsSnapshotObs);

  const [campaigns, setCampaigns] = React.useState<CampaignRecord[]>([]);
  const [brandOffers, setBrandOffers] = React.useState<OfferRecord[]>([]);
  const [loading, setLoading] = React.useState(true);
  const [grouping, setGrouping] = React.useState(false);
  const [batchEnriching, setBatchEnriching] = React.useState(false);
  const [enrichingIds, setEnrichingIds] = React.useState<
    Record<string, boolean>
  >({});
  const [formOpen, setFormOpen] = React.useState(false);
  const [form, setForm] = React.useState<CampaignFormState>(EMPTY_FORM);
  const [saving, setSaving] = React.useState(false);
  const [statusMessage, setStatusMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const [sortBy, setSortBy] = React.useState<CampaignSortKey>("variants");
  const [intentFilter, setIntentFilter] = React.useState<
    "All" | CampaignIntent
  >("All");
  const [platformFilter, setPlatformFilter] = React.useState<string>("all");
  const [cpmBounds, setCpmBounds] =
    React.useState<CpmBounds>(DEFAULT_CPM_BOUNDS);
  const [rawDevOpen, setRawDevOpen] = React.useState(false);

  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${projectId}::${brand.id}`;
  const mountedRef = React.useRef(true);
  const readGenRef = React.useRef(0);
  const writeVersionRef = React.useRef(0);
  const activeReadAbortRef = React.useRef<AbortController | null>(null);
  const editSessionRef = React.useRef(0);
  const draftRevRef = React.useRef(0);
  const loadingRef = React.useRef(true);
  loadingRef.current = loading;

  React.useEffect(() => {
    try {
      const raw = window.localStorage.getItem(CPM_BOUNDS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<CpmBounds>;
        setCpmBounds(sanitizeCpmBounds(parsed));
      }
    } catch {
      // ignore localStorage errors
    }
  }, []);

  function handleCpmBoundsChange(next: CpmBounds) {
    const clean = sanitizeCpmBounds(next);
    setCpmBounds(clean);
    try {
      window.localStorage.setItem(
        CPM_BOUNDS_STORAGE_KEY,
        JSON.stringify(clean),
      );
    } catch {
      // ignore localStorage errors
    }
  }

  const loadData = React.useCallback(async () => {
    activeReadAbortRef.current?.abort();
    const controller = new AbortController();
    activeReadAbortRef.current = controller;
    const myGen = ++readGenRef.current;

    setLoading(true);
    try {
      // P0.3: Wait for any cross-mount in-flight writes in this concrete scope before GET.
      if (pendingCampaignWritesByScope.has(scopeKey)) {
        await awaitPendingCampaignWrites(scopeKey);
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          readGenRef.current !== myGen
        ) {
          return;
        }
      }
      const myWriteVer = writeVersionRef.current;
      const [cJson, oJson] = await Promise.all([
        apiFetchJson<{ campaigns?: CampaignRecord[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns`,
          {
            method: "GET",
            cache: "no-store",
            workspaceId: effectiveWorkspaceId,
            signal: controller.signal,
          },
        ),
        apiFetchJson<{ offers?: OfferRecord[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers`,
          {
            method: "GET",
            cache: "no-store",
            workspaceId: effectiveWorkspaceId,
            signal: controller.signal,
          },
        ),
      ]);
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        readGenRef.current !== myGen ||
        writeVersionRef.current !== myWriteVer
      ) {
        return;
      }
      setCampaigns(Array.isArray(cJson.campaigns) ? cJson.campaigns : []);
      setBrandOffers(Array.isArray(oJson.offers) ? oJson.offers : []);
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        readGenRef.current !== myGen
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load campaigns");
    } finally {
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        readGenRef.current === myGen
      ) {
        setLoading(false);
      }
    }
  }, [projectId, brand.id, effectiveWorkspaceId, scopeKey]);

  React.useEffect(() => {
    mountedRef.current = true;
    void loadData();

    return () => {
      mountedRef.current = false;
      readGenRef.current += 1;
      activeReadAbortRef.current?.abort();
    };
  }, [loadData]);

  // Scroll highlighted campaign card into view when loaded.
  React.useEffect(() => {
    if (!activeHighlightId || loading || campaigns.length === 0) return;
    const el = document.getElementById(`campaign-folder-${activeHighlightId}`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [activeHighlightId, loading, campaigns.length]);

  const analyzedCampaigns = React.useMemo(
    () => campaigns.map((c) => analyzeCampaign(c, { cpmBounds })),
    [campaigns, cpmBounds],
  );

  const portfolio = React.useMemo(
    () => summarizeCampaignPortfolio(analyzedCampaigns, cpmBounds),
    [analyzedCampaigns, cpmBounds],
  );

  const availablePlatforms = React.useMemo(() => {
    const set = new Set<string>();
    for (const item of analyzedCampaigns) {
      for (const p of item.platforms) set.add(p);
    }
    return [...set].sort();
  }, [analyzedCampaigns]);

  const visibleCampaigns = React.useMemo(() => {
    const filtered = analyzedCampaigns.filter((item) => {
      if (intentFilter !== "All" && item.intent !== intentFilter) return false;
      if (
        platformFilter !== "all" &&
        !item.platforms.includes(platformFilter)
      ) {
        return false;
      }
      return true;
    });
    return sortAnalyzedCampaigns(filtered, sortBy);
  }, [analyzedCampaigns, intentFilter, platformFilter, sortBy]);

  const hasEnrichableCampaigns = React.useMemo(
    () => analyzedCampaigns.some((a) => a.hasAnyAdArchiveId),
    [analyzedCampaigns],
  );

  function updateForm(
    updater:
      | CampaignFormState
      | ((prev: CampaignFormState) => CampaignFormState),
  ) {
    draftRevRef.current += 1;
    setForm(updater);
  }

  function openNewForm() {
    if (!canWrite) return;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    setForm(EMPTY_FORM);
    setFormOpen(true);
    setError(null);
  }

  function openEditForm(c: CampaignRecord) {
    if (!canWrite) return;
    editSessionRef.current += 1;
    draftRevRef.current += 1;
    const initialOfferIds = c.linkedOffers.map((o) => o.id);
    const initialForm: CampaignFormState = {
      id: c.id,
      revision: c.revision,
      name: c.name,
      status: c.status,
      channel: c.channel,
      objective: c.objective,
      targetAudience: c.targetAudience,
      keyMessage: c.keyMessage,
      ctaText: c.ctaText,
      landingUrl: c.landingUrl || "",
      startDate: c.startDate || "",
      endDate: c.endDate || "",
      estimatedReach: c.estimatedReach || "",
      offerIds: initialOfferIds,
      initialOfferIds,
      pendingAddOfferIds: [],
      pendingRemoveOfferIds: [],
      lockedFields: c.lockedFields || [],
    };
    initialForm.committedFields = snapshotCampaignFields(initialForm);
    setForm(initialForm);
    setFormOpen(true);
    setError(null);
  }

  function toggleOfferSelection(offerId: string) {
    updateForm((prev) => {
      const isSelected = prev.offerIds.includes(offerId);
      if (isSelected) {
        const nextOfferIds = prev.offerIds.filter((id) => id !== offerId);
        const nextAdds = prev.pendingAddOfferIds.filter((id) => id !== offerId);
        const nextRemoves =
          prev.initialOfferIds.includes(offerId) &&
          !prev.pendingRemoveOfferIds.includes(offerId)
            ? [...prev.pendingRemoveOfferIds, offerId]
            : prev.pendingRemoveOfferIds;
        return {
          ...prev,
          offerIds: nextOfferIds,
          pendingAddOfferIds: nextAdds,
          pendingRemoveOfferIds: nextRemoves,
        };
      }
      const nextOfferIds = [...prev.offerIds, offerId];
      const nextRemoves = prev.pendingRemoveOfferIds.filter(
        (id) => id !== offerId,
      );
      const nextAdds =
        !prev.initialOfferIds.includes(offerId) &&
        !prev.pendingAddOfferIds.includes(offerId)
          ? [...prev.pendingAddOfferIds, offerId]
          : prev.pendingAddOfferIds;
      return {
        ...prev,
        offerIds: nextOfferIds,
        pendingAddOfferIds: nextAdds,
        pendingRemoveOfferIds: nextRemoves,
      };
    });
  }

  function toggleFieldLock(field: CampaignLockableField) {
    updateForm((prev) => ({
      ...prev,
      lockedFields: prev.lockedFields.includes(field)
        ? prev.lockedFields.filter((f) => f !== field)
        : [...prev.lockedFields, field],
    }));
  }

  function invalidateReadsForWrite(): boolean {
    const hadActiveRead =
      loadingRef.current || activeReadAbortRef.current !== null;
    writeVersionRef.current += 1;
    readGenRef.current += 1;
    activeReadAbortRef.current?.abort();
    activeReadAbortRef.current = null;
    return hadActiveRead;
  }

  async function handleSaveForm(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    if (!form.name.trim()) {
      setError("Campaign name is required.");
      return;
    }

    const capturedSession = editSessionRef.current;
    const capturedDraftRev = draftRevRef.current;
    const submittedForm = { ...form };
    const hadAbortedRead = invalidateReadsForWrite();
    setSaving(true);
    setError(null);

    const writePromise = (async () => {
      let fieldsCommitted = false;
      let committedRevision: number | undefined = submittedForm.revision;
      let committedOfferIds: string[] = [...submittedForm.initialOfferIds];

      const mergeReturnedOfferIds = (
        prev: CampaignFormState,
        returnedOfferIds: string[],
        confirmedAddId?: string,
        confirmedRemoveId?: string,
      ): CampaignFormState => {
        const returnedSet = new Set(returnedOfferIds);
        const nextRemoves = prev.pendingRemoveOfferIds.filter(
          (id) => id !== confirmedRemoveId && returnedSet.has(id),
        );
        const removeSet = new Set(nextRemoves);
        const nextAdds = prev.pendingAddOfferIds.filter(
          (id) => id !== confirmedAddId && !returnedSet.has(id),
        );
        // Merge externally-added server links (not explicitly removed by this user) into offerIds
        const mergedOfferIds = new Set(prev.offerIds);
        if (confirmedRemoveId) mergedOfferIds.delete(confirmedRemoveId);
        for (const id of returnedOfferIds) {
          if (!removeSet.has(id)) mergedOfferIds.add(id);
        }
        return {
          ...prev,
          revision: committedRevision,
          initialOfferIds: returnedOfferIds,
          offerIds: Array.from(mergedOfferIds),
          pendingAddOfferIds: nextAdds,
          pendingRemoveOfferIds: nextRemoves,
        };
      };

      const mergeServerLocks = (
        prev: CampaignFormState,
        serverLocks: CampaignLockableField[],
        committedSnapshot: CampaignFieldSnapshot,
      ): CampaignFormState => {
        const submittedLockSet = new Set(submittedForm.lockedFields);
        const mergedLocks = new Set<CampaignLockableField>(serverLocks);
        for (const f of prev.lockedFields) {
          if (!submittedLockSet.has(f)) mergedLocks.add(f);
        }
        for (const f of submittedForm.lockedFields) {
          if (!prev.lockedFields.includes(f)) mergedLocks.delete(f);
        }
        return {
          ...prev,
          revision: committedRevision,
          lockedFields: Array.from(mergedLocks),
          committedFields: committedSnapshot,
        };
      };

      try {
        const baseCampaignUrl = `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns`;

        if (!submittedForm.id) {
          const created = await apiFetchJson<{ campaign: CampaignRecord }>(
            baseCampaignUrl,
            {
              method: "POST",
              json: {
                name: submittedForm.name.trim(),
                status: submittedForm.status,
                channel: submittedForm.channel,
                objective: submittedForm.objective.trim(),
                targetAudience: submittedForm.targetAudience.trim(),
                keyMessage: submittedForm.keyMessage.trim(),
                ctaText: submittedForm.ctaText.trim(),
                landingUrl: submittedForm.landingUrl.trim() || null,
                startDate: submittedForm.startDate.trim() || null,
                endDate: submittedForm.endDate.trim() || null,
                estimatedReach: submittedForm.estimatedReach.trim() || null,
                offerIds: submittedForm.offerIds,
              },
              workspaceId: effectiveWorkspaceId,
            },
          );
          if (!mountedRef.current) return;

          const createdCampaign = created.campaign;
          committedRevision = createdCampaign?.revision;
          const serverLocks =
            createdCampaign?.lockedFields ?? submittedForm.lockedFields;
          const committedSnapshot: CampaignFieldSnapshot = {
            ...snapshotCampaignFields(submittedForm),
            lockedFields: [...serverLocks].sort(),
          };
          const hasReturnedLinks = Array.isArray(createdCampaign?.linkedOffers);
          const returnedOfferIds = hasReturnedLinks
            ? createdCampaign.linkedOffers.map((o) => o.id)
            : [];
          const returnedSet = new Set(returnedOfferIds);
          const requestedOfferIds = submittedForm.offerIds;
          const unconfirmedOfferIds =
            requestedOfferIds.length > 0 && !hasReturnedLinks
              ? requestedOfferIds
              : requestedOfferIds.filter((id) => !returnedSet.has(id));

          if (unconfirmedOfferIds.length > 0) {
            fieldsCommitted = true;
            if (editSessionRef.current === capturedSession && createdCampaign) {
              setForm((prev) => {
                const withLocks = mergeServerLocks(
                  prev,
                  serverLocks,
                  committedSnapshot,
                );
                const withLinks = mergeReturnedOfferIds(
                  withLocks,
                  returnedOfferIds,
                );
                return {
                  ...withLinks,
                  id: createdCampaign.id,
                  pendingAddOfferIds: Array.from(
                    new Set([
                      ...withLinks.pendingAddOfferIds,
                      ...unconfirmedOfferIds,
                    ]),
                  ),
                };
              });
            }
            throw new Error(
              `Requested offer link(s) (${unconfirmedOfferIds.join(", ")}) could not be confirmed (target may have been deleted). Remove unavailable offers or retry.`,
            );
          }

          if (
            editSessionRef.current === capturedSession &&
            draftRevRef.current === capturedDraftRev
          ) {
            setFormOpen(false);
          } else if (
            editSessionRef.current === capturedSession &&
            createdCampaign
          ) {
            // Retain returned ID, revision, committed snapshot, server auto-locks, and link baseline.
            setForm((prev) => {
              const withLocks = mergeServerLocks(
                prev,
                serverLocks,
                committedSnapshot,
              );
              const withLinks = mergeReturnedOfferIds(
                withLocks,
                returnedOfferIds,
              );
              return {
                ...withLinks,
                id: createdCampaign.id,
              };
            });
          }
          setStatusMessage("Campaign folder created.");
        } else {
          // P0.2, P0.3, P0.4 & P0.6: Skip redundant field PATCH on retry when fields are already
          // committed, merge returned auto-locks without dropping manual toggles, and apply
          // explicit user add/remove deltas while verifying returned linkedOffers.
          const itemUrl = `${baseCampaignUrl}/${encodeURIComponent(submittedForm.id)}`;
          const currentFieldSnapshot = snapshotCampaignFields(submittedForm);
          const fieldsChanged =
            !submittedForm.committedFields ||
            !campaignFieldsEqual(
              submittedForm.committedFields,
              currentFieldSnapshot,
            );

          if (fieldsChanged) {
            const patched = await apiFetchJson<{ campaign: CampaignRecord }>(
              itemUrl,
              {
                method: "PATCH",
                json: {
                  name: submittedForm.name.trim(),
                  status: submittedForm.status,
                  channel: submittedForm.channel,
                  objective: submittedForm.objective.trim(),
                  targetAudience: submittedForm.targetAudience.trim(),
                  keyMessage: submittedForm.keyMessage.trim(),
                  ctaText: submittedForm.ctaText.trim(),
                  landingUrl: submittedForm.landingUrl.trim() || null,
                  startDate: submittedForm.startDate.trim() || null,
                  endDate: submittedForm.endDate.trim() || null,
                  estimatedReach: submittedForm.estimatedReach.trim() || null,
                  lockedFields: submittedForm.lockedFields,
                  ...(committedRevision !== undefined
                    ? { expectedRevision: committedRevision }
                    : {}),
                },
                workspaceId: effectiveWorkspaceId,
              },
            );
            fieldsCommitted = true;
            committedRevision = patched.campaign?.revision ?? committedRevision;
            const serverLocks =
              patched.campaign?.lockedFields ?? submittedForm.lockedFields;
            const committedSnapshot: CampaignFieldSnapshot = {
              ...currentFieldSnapshot,
              lockedFields: [...serverLocks].sort(),
            };

            if (
              mountedRef.current &&
              editSessionRef.current === capturedSession
            ) {
              setForm((prev) =>
                mergeServerLocks(prev, serverLocks, committedSnapshot),
              );
            }
          }

          const addedOfferIds = [...submittedForm.pendingAddOfferIds];
          const removedOfferIds = [...submittedForm.pendingRemoveOfferIds];

          for (const addId of addedOfferIds) {
            const res: { campaign: CampaignRecord } = await apiFetchJson<{
              campaign: CampaignRecord;
            }>(itemUrl, {
              method: "PATCH",
              json: {
                linkOfferId: addId,
                ...(committedRevision !== undefined
                  ? { expectedRevision: committedRevision }
                  : {}),
              },
              workspaceId: effectiveWorkspaceId,
            });
            committedRevision = res.campaign?.revision ?? committedRevision;
            const returnedOfferIds = Array.isArray(res.campaign?.linkedOffers)
              ? res.campaign.linkedOffers.map((o) => o.id)
              : null;
            if (!returnedOfferIds?.includes(addId)) {
              const baseline = returnedOfferIds ?? committedOfferIds;
              committedOfferIds = baseline;
              if (
                mountedRef.current &&
                editSessionRef.current === capturedSession
              ) {
                setForm((prev) => mergeReturnedOfferIds(prev, baseline));
              }
              throw new Error(
                `Offer "${addId}" could not be linked (it may have been deleted). Remove it or refresh to inspect available offers.`,
              );
            }
            committedOfferIds = returnedOfferIds;
            if (
              mountedRef.current &&
              editSessionRef.current === capturedSession
            ) {
              setForm((prev) =>
                mergeReturnedOfferIds(prev, returnedOfferIds, addId),
              );
            }
          }

          for (const removeId of removedOfferIds) {
            const res: { campaign: CampaignRecord } = await apiFetchJson<{
              campaign: CampaignRecord;
            }>(itemUrl, {
              method: "PATCH",
              json: {
                unlinkOfferId: removeId,
                ...(committedRevision !== undefined
                  ? { expectedRevision: committedRevision }
                  : {}),
              },
              workspaceId: effectiveWorkspaceId,
            });
            committedRevision = res.campaign?.revision ?? committedRevision;
            const returnedOfferIds = Array.isArray(res.campaign?.linkedOffers)
              ? res.campaign.linkedOffers.map((o) => o.id)
              : null;
            if (!returnedOfferIds || returnedOfferIds.includes(removeId)) {
              const baseline = returnedOfferIds ?? committedOfferIds;
              committedOfferIds = baseline;
              if (
                mountedRef.current &&
                editSessionRef.current === capturedSession
              ) {
                setForm((prev) => mergeReturnedOfferIds(prev, baseline));
              }
              throw new Error(
                `Offer "${removeId}" could not be unlinked. Refresh to inspect the latest links.`,
              );
            }
            committedOfferIds = returnedOfferIds;
            if (
              mountedRef.current &&
              editSessionRef.current === capturedSession
            ) {
              setForm((prev) =>
                mergeReturnedOfferIds(
                  prev,
                  returnedOfferIds,
                  undefined,
                  removeId,
                ),
              );
            }
          }

          if (!mountedRef.current) return;
          if (
            editSessionRef.current === capturedSession &&
            draftRevRef.current === capturedDraftRev
          ) {
            setFormOpen(false);
          }
          setStatusMessage("Campaign folder updated (edited fields locked).");
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg =
          err instanceof ApiError && err.status === 409
            ? `Revision conflict (409): ${err.message || "This campaign was modified in another session. Reload to inspect the latest version."}`
            : err instanceof Error
              ? err.message
              : "Failed to save campaign";
        if (fieldsCommitted) {
          setError(
            `Campaign fields were saved (rev ${committedRevision ?? "?"}), but updating linked offers failed: ${msg}. Click Save Changes to retry the remaining link updates.`,
          );
        } else {
          setError(msg);
        }
      } finally {
        if (mountedRef.current) {
          setSaving(false);
        }
      }
    })();

    trackCampaignWrite(scopeKey, writePromise);
    await writePromise;
    // P0.2: Always run replacement read after write settles (success or aborted initial GET).
    if (mountedRef.current && (hadAbortedRead || !error)) {
      await loadData();
    }
  }

  async function handleDeleteCampaign(campaignId: string) {
    if (!canWrite) return;
    const hadAbortedRead = invalidateReadsForWrite();
    setError(null);
    const writePromise = (async () => {
      try {
        await apiFetchJson<{ deleted: boolean }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns/${encodeURIComponent(campaignId)}`,
          {
            method: "DELETE",
            workspaceId: effectiveWorkspaceId,
          },
        );
      } catch (err) {
        if (!mountedRef.current) return;
        setError(
          err instanceof Error ? err.message : "Failed to delete campaign",
        );
      }
    })();
    trackCampaignWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current && (hadAbortedRead || true)) {
      await loadData();
    }
  }

  async function handleToggleOfferLink(
    campaign: CampaignRecord,
    offerId: string,
    currentlyLinked: boolean,
  ) {
    if (!canWrite) return;
    const hadAbortedRead = invalidateReadsForWrite();
    setError(null);
    const writePromise = (async () => {
      try {
        const res = await apiFetchJson<{ campaign: CampaignRecord }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns/${encodeURIComponent(campaign.id)}`,
          {
            method: "PATCH",
            json: {
              ...(currentlyLinked
                ? { unlinkOfferId: offerId }
                : { linkOfferId: offerId }),
              expectedRevision: campaign.revision,
            },
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        const returnedOfferIds = Array.isArray(res.campaign?.linkedOffers)
          ? res.campaign.linkedOffers.map((o) => o.id)
          : null;
        const confirmed = returnedOfferIds
          ? currentlyLinked
            ? !returnedOfferIds.includes(offerId)
            : returnedOfferIds.includes(offerId)
          : false;
        if (!confirmed) {
          setError(
            currentlyLinked
              ? `Offer "${offerId}" could not be unlinked. Reloading latest state.`
              : `Offer "${offerId}" could not be linked (it may have been deleted). Reloading latest state.`,
          );
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof ApiError && err.status === 409) {
          setError(
            `Revision conflict (409): ${err.message || "Campaign changed in another session. Reloading latest state."}`,
          );
        } else {
          setError(
            err instanceof Error ? err.message : "Failed to update offer link",
          );
        }
      }
    })();
    trackCampaignWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current && (hadAbortedRead || true)) {
      await loadData();
    }
  }

  async function handleGroupImportedAds() {
    if (!canWrite) return;
    invalidateReadsForWrite();
    setGrouping(true);
    setError(null);
    setStatusMessage(null);
    const writePromise = (async () => {
      try {
        const json = await apiFetchJson<{
          hadImportedAds?: boolean;
          totalAdsGrouped?: number;
          createdCount?: number;
          updatedCount?: number;
          campaigns?: CampaignRecord[];
        }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns`,
          {
            method: "POST",
            json: { action: "group_imported_ads" },
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        if (!json.hadImportedAds) {
          setStatusMessage(
            "No imported Meta ads snapshot found yet. Click Import Meta Ads first.",
          );
        } else {
          setStatusMessage(
            `Grouped ${json.totalAdsGrouped ?? 0} ads into Campaign Folders (${json.createdCount ?? 0} created, ${json.updatedCount ?? 0} updated; human-locked fields preserved).`,
          );
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : "Grouping failed");
      } finally {
        if (mountedRef.current) {
          setGrouping(false);
        }
      }
    })();
    trackCampaignWrite(scopeKey, writePromise);
    await writePromise;
    // P0.2: Always run replacement read so offers are fetched and loading is cleared.
    if (mountedRef.current) {
      await loadData();
    }
  }

  async function handlePullEuReach(campaignId: string) {
    if (!isOwner) return;
    const hadAbortedRead = invalidateReadsForWrite();
    setEnrichingIds((prev) => ({ ...prev, [campaignId]: true }));
    setError(null);
    setStatusMessage(null);
    const writePromise = (async () => {
      try {
        const json = await apiFetchJson<{
          campaign?: CampaignRecord;
          enrichedCount?: number;
          attemptedCount?: number;
          cachedCount?: number;
          quotaReached?: boolean;
          quotaMessage?: string | null;
          warnings?: string[];
        }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns/${encodeURIComponent(campaignId)}/enrich-reach`,
          {
            method: "POST",
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        if (json.campaign) {
          const updatedCampaign = json.campaign;
          setCampaigns((prev) =>
            prev.map((c) =>
              c.id === campaignId && updatedCampaign.revision >= c.revision
                ? updatedCampaign
                : c,
            ),
          );
        }
        if (json.quotaReached) {
          setError(
            json.quotaMessage ||
              "Daily EU DSA reach lookup quota reached before this campaign could be enriched.",
          );
        } else {
          const cacheNote =
            (json.cachedCount ?? 0) > 0
              ? ` (${json.cachedCount} from 24h cache)`
              : "";
          setStatusMessage(
            `Pulled EU DSA reach & demographics for ${json.enrichedCount ?? 0}/${json.attemptedCount ?? 0} unique creatives${cacheNote}.${
              json.warnings?.length ? ` Note: ${json.warnings[0]}` : ""
            }`,
          );
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(
          err instanceof Error ? err.message : "EU DSA reach lookup failed",
        );
      } finally {
        if (mountedRef.current) {
          setEnrichingIds((prev) => ({ ...prev, [campaignId]: false }));
        }
      }
    })();
    trackCampaignWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current && hadAbortedRead) {
      await loadData();
    }
  }

  async function handleBatchPullEuReach() {
    if (!isOwner) return;
    invalidateReadsForWrite();
    setBatchEnriching(true);
    setError(null);
    setStatusMessage(null);
    const writePromise = (async () => {
      try {
        const json = await apiFetchJson<BatchEnrichResponse>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns/enrich-reach-batch`,
          {
            method: "POST",
            json: {},
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;

        // P0.10: Use actual EnrichBrandCampaignsEuReachBatchResult fields and surface
        // quota-stopped, failed, unavailable, and partial outcomes honestly.
        const enriched = json.enrichedCampaignCount ?? 0;
        const processed = json.processedCount ?? 0;
        const remaining = json.remainingUnenrichedCount ?? 0;
        const failedCount = (json.results ?? []).filter(
          (r) => r.status === "failed",
        ).length;
        const unavailableCount =
          json.unavailableCampaignCount ??
          (json.results ?? []).filter((r) => r.status === "unavailable").length;

        if (json.quotaReached) {
          const detail =
            json.quotaMessage ||
            "Daily EU DSA reach quota reached; batch stopped early.";
          setError(
            `Batch stopped by quota: ${enriched} enriched out of ${processed} attempted (${remaining} remaining). ${detail}`,
          );
        } else if (failedCount > 0) {
          setError(
            `Batch finished with errors: ${enriched} enriched, ${failedCount} failed, ${unavailableCount} unavailable (${remaining} remaining).`,
          );
        } else if (enriched === 0 && processed > 0) {
          setStatusMessage(
            `Batch checked ${processed} campaign${processed === 1 ? "" : "s"}: 0 enriched (${unavailableCount} unavailable, ${remaining} remaining).${
              json.warnings?.[0] ? ` ${json.warnings[0]}` : ""
            }`,
          );
        } else {
          const parts = [`${enriched} enriched`];
          if (unavailableCount > 0)
            parts.push(`${unavailableCount} unavailable`);
          if (remaining > 0) parts.push(`${remaining} remaining`);
          setStatusMessage(
            `Batch EU DSA reach enrichment: ${parts.join(", ")}.`,
          );
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(
          err instanceof Error
            ? err.message
            : "Batch EU DSA reach lookup failed",
        );
      } finally {
        if (mountedRef.current) {
          setBatchEnriching(false);
        }
      }
    })();
    trackCampaignWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadData();
    }
  }

  return (
    <div className="space-y-5">
      {/* Header & Primary Actions */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
            <FolderKanban className="size-4 text-indigo-600" />
            Campaign Intelligence &amp; Folders
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Deduplicated creatives, intent, push intensity, longevity, and EU
            DSA reach estimates for {brand.name}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isOwner && (
            <NotraButton variant="accent" size="sm" onClick={onOpenImportAds}>
              <Coins className="size-3.5" />
              Import Meta Ads
            </NotraButton>
          )}
          {isOwner && hasEnrichableCampaigns && (
            <NotraButton
              type="button"
              variant="secondary"
              size="sm"
              disabled={batchEnriching}
              onClick={() => void handleBatchPullEuReach()}
            >
              {batchEnriching ? (
                <NotraSpinner />
              ) : (
                <Sparkles className="size-3.5 text-indigo-600" />
              )}
              Batch Enrich EU Reach
            </NotraButton>
          )}
          {canWrite && (
            <>
              <NotraButton
                type="button"
                variant="secondary"
                size="sm"
                disabled={grouping}
                onClick={() => void handleGroupImportedAds()}
              >
                {grouping ? (
                  <NotraSpinner />
                ) : (
                  <Layers className="size-3.5 text-indigo-600" />
                )}
                Group Imported Ads
              </NotraButton>
              <NotraButton
                type="button"
                variant="primary"
                size="sm"
                onClick={openNewForm}
              >
                <Plus className="size-3.5" />
                New Campaign Folder
              </NotraButton>
            </>
          )}
        </div>
      </div>

      {/* Top Executive KPI Strip */}
      <CampaignExecutiveKpiStrip portfolio={portfolio} cpmBounds={cpmBounds} />

      {/* Status / Error / Failed Import Banners */}
      {statusMessage && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-900">
          {statusMessage}
        </div>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
        >
          {error}
        </div>
      )}
      {adsSnapshotObs && summary.isFailedSnapshot && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/80 p-3.5 text-xs text-amber-950">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-700" />
          <div className="space-y-0.5">
            <p className="font-semibold">
              {adsVal.costStatus === "uncertain"
                ? "Latest Meta Ad Library request timed out — billing status pending check"
                : "Latest Meta Ad Library import did not succeed"}
            </p>
            <p className="leading-relaxed text-amber-900/90">
              {summary.errorMessage}
            </p>
          </div>
        </div>
      )}

      {/* Create / Edit Campaign Folder Form */}
      {canWrite && formOpen && (
        <form
          onSubmit={handleSaveForm}
          className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/30 p-4"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-indigo-950">
              {form.id ? "Edit Campaign Folder" : "Create Campaign Folder"}
            </span>
            <button
              type="button"
              onClick={() => {
                editSessionRef.current += 1;
                setFormOpen(false);
              }}
              aria-label="Close campaign form"
              className="cursor-pointer p-1 text-muted-foreground hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Campaign Name *
              </span>
              <input
                required
                value={form.name}
                onChange={(e) => updateForm({ ...form, name: e.target.value })}
                placeholder="e.g. Pink Weekend, Welcome Bonus Q4..."
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-primary/20"
              />
            </label>

            <div className="grid grid-cols-2 gap-2">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Status
                </span>
                <select
                  value={form.status}
                  onChange={(e) =>
                    updateForm({
                      ...form,
                      status: e.target.value as CampaignFormState["status"],
                    })
                  }
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                >
                  <option value="active">Active</option>
                  <option value="draft">Draft</option>
                  <option value="paused">Paused</option>
                  <option value="ended">Ended</option>
                </select>
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Channel
                </span>
                <select
                  value={form.channel}
                  onChange={(e) =>
                    updateForm({
                      ...form,
                      channel: e.target.value as CampaignChannel,
                    })
                  }
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                >
                  {CAMPAIGN_CHANNELS.map((ch) => (
                    <option key={ch} value={ch}>
                      {ch.replace(/_/g, " ")}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Objective
              </span>
              <input
                value={form.objective}
                onChange={(e) =>
                  updateForm({ ...form, objective: e.target.value })
                }
                placeholder="e.g. New account acquisition, App installs"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Target Audience
              </span>
              <input
                value={form.targetAudience}
                onChange={(e) =>
                  updateForm({ ...form, targetAudience: e.target.value })
                }
                placeholder="e.g. Frequent travelers, Students 18-25"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="space-y-1 md:col-span-2">
              <span className="text-[11px] font-medium text-foreground">
                Key Message / Hook
              </span>
              <textarea
                rows={2}
                value={form.keyMessage}
                onChange={(e) =>
                  updateForm({ ...form, keyMessage: e.target.value })
                }
                placeholder="Primary offer hook or positioning promise..."
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Primary CTA
              </span>
              <input
                value={form.ctaText}
                onChange={(e) =>
                  updateForm({ ...form, ctaText: e.target.value })
                }
                placeholder="e.g. Ouvrir un compte, Install Now"
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
            </label>

            <label className="space-y-1">
              <span className="text-[11px] font-medium text-foreground">
                Landing URL
              </span>
              <input
                type="url"
                value={form.landingUrl}
                onChange={(e) =>
                  updateForm({ ...form, landingUrl: e.target.value })
                }
                placeholder={`https://${brand.domain}/...`}
                className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
              />
            </label>

            <div className="grid grid-cols-3 gap-2 md:col-span-2">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Start Date
                </span>
                <input
                  value={form.startDate}
                  onChange={(e) =>
                    updateForm({ ...form, startDate: e.target.value })
                  }
                  placeholder="YYYY-MM-DD"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  End Date
                </span>
                <input
                  value={form.endDate}
                  onChange={(e) =>
                    updateForm({ ...form, endDate: e.target.value })
                  }
                  placeholder="YYYY-MM-DD"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Est. Reach
                </span>
                <input
                  value={form.estimatedReach}
                  onChange={(e) =>
                    updateForm({ ...form, estimatedReach: e.target.value })
                  }
                  placeholder="e.g. 500k–1M EU"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>
            </div>

            {form.id && (
              <div className="space-y-1.5 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">
                  Human-Locked Fields (protected from automated re-grouping)
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {EDITABLE_LOCK_FIELDS.map(({ key, label }) => {
                    const isLocked = form.lockedFields.includes(key);
                    return (
                      <button
                        key={key}
                        type="button"
                        onClick={() => toggleFieldLock(key)}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${
                          isLocked
                            ? "border-amber-200 bg-amber-50 text-amber-800"
                            : "border-border bg-background text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {isLocked ? (
                          <Lock className="size-2.5" />
                        ) : (
                          <Unlock className="size-2.5" />
                        )}
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {(brandOffers.length > 0 ||
              form.offerIds.some(
                (id) => !brandOffers.some((o) => o.id === id),
              )) && (
              <div className="space-y-1.5 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">
                  Linked Offers (two-way link)
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {brandOffers.map((o) => {
                    const checked = form.offerIds.includes(o.id);
                    return (
                      <button
                        key={o.id}
                        type="button"
                        onClick={() => toggleOfferSelection(o.id)}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          checked
                            ? "border-indigo-300 bg-indigo-100 text-indigo-900"
                            : "border-border bg-background text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <Tag className="size-3" />
                        {o.title}
                      </button>
                    );
                  })}
                  {form.offerIds
                    .filter((id) => !brandOffers.some((o) => o.id === id))
                    .map((missingId) => (
                      <button
                        key={missingId}
                        type="button"
                        onClick={() => toggleOfferSelection(missingId)}
                        aria-label={`Remove unavailable offer ${missingId}`}
                        title="This offer is no longer available. Click to remove it from the draft."
                        className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-rose-300 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-800 hover:bg-rose-100"
                      >
                        <AlertTriangle className="size-3" />
                        Unavailable offer ({missingId})
                        <X className="size-3" />
                      </button>
                    ))}
                </div>
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <NotraButton
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => {
                editSessionRef.current += 1;
                setFormOpen(false);
              }}
            >
              Cancel
            </NotraButton>
            <NotraButton
              type="submit"
              size="sm"
              variant="primary"
              disabled={saving}
            >
              {saving ? <NotraSpinner /> : <Check className="size-3" />}
              {form.id ? "Save Changes" : "Create Folder"}
            </NotraButton>
          </div>
        </form>
      )}

      {/* Sort & Filter Bar */}
      {campaigns.length > 0 && (
        <CampaignSortFilterBar
          sortBy={sortBy}
          onSortChange={setSortBy}
          intentFilter={intentFilter}
          onIntentChange={setIntentFilter}
          platformFilter={platformFilter}
          onPlatformChange={setPlatformFilter}
          availablePlatforms={availablePlatforms}
          cpmBounds={cpmBounds}
          onCpmBoundsChange={handleCpmBoundsChange}
          resultCount={visibleCampaigns.length}
          totalCount={campaigns.length}
        />
      )}

      {/* Visual Deduplicated Campaign Cards */}
      {loading ? (
        <p className="text-xs text-muted-foreground">
          Loading campaign folders...
        </p>
      ) : campaigns.length === 0 ? (
        <div className="space-y-3 rounded-xl border border-dashed border-border bg-muted/20 p-6 text-center">
          <p className="mx-auto max-w-md text-xs text-muted-foreground">
            {summary.isImportedOk && (adsVal.sampleAds?.length || 0) > 0
              ? `${adsVal.activeAdCount ?? adsVal.adsReturned ?? adsVal.sampleAds?.length} active Meta ads are imported and ready. Click "Group Imported Ads" to organize them into deduplicated Campaign Folders with intent & longevity insights.`
              : `No campaign folders yet. Import ${brand.name}'s Meta ads or create a campaign folder manually.`}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {canWrite &&
            summary.isImportedOk &&
            (adsVal.sampleAds?.length || 0) > 0 ? (
              <NotraButton
                type="button"
                variant="primary"
                size="sm"
                disabled={grouping}
                onClick={() => void handleGroupImportedAds()}
              >
                {grouping ? <NotraSpinner /> : <Layers className="size-3.5" />}
                Group Imported Ads into Campaigns
              </NotraButton>
            ) : (
              isOwner && (
                <NotraButton
                  type="button"
                  variant="accent"
                  size="sm"
                  onClick={onOpenImportAds}
                >
                  <Coins className="size-3.5" />
                  Import Meta Ads
                </NotraButton>
              )
            )}
          </div>
        </div>
      ) : visibleCampaigns.length === 0 ? (
        <div className="space-y-2 rounded-xl border border-dashed border-border bg-muted/20 p-5 text-center">
          <p className="text-xs text-muted-foreground">
            No campaigns match the active intent/platform filters.
          </p>
          <NotraButton
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setIntentFilter("All");
              setPlatformFilter("all");
            }}
          >
            Reset Filters
          </NotraButton>
        </div>
      ) : (
        <div className="space-y-3">
          {visibleCampaigns.map((analyzed) => (
            <CampaignCard
              key={analyzed.campaign.id}
              analyzed={analyzed}
              brandOffers={brandOffers}
              workspaceId={effectiveWorkspaceId}
              canWrite={canWrite}
              isOwner={isOwner}
              isHighlighted={activeHighlightId === analyzed.campaign.id}
              enriching={Boolean(enrichingIds[analyzed.campaign.id])}
              devMode={devMode}
              onEdit={openEditForm}
              onDelete={(cid) => void handleDeleteCampaign(cid)}
              onToggleOfferLink={(c, oid, linked) =>
                void handleToggleOfferLink(c, oid, linked)
              }
              onJumpToOffer={onJumpToOffer}
              onPullEuReach={(cid) => void handlePullEuReach(cid)}
            />
          ))}
        </div>
      )}

      {/* Compact Public Ad Libraries Strip */}
      <div className="space-y-3 rounded-xl border border-border bg-card p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="text-xs font-semibold text-foreground">
              Public EU Ad Libraries
            </h4>
            <p className="text-[11px] text-muted-foreground">
              Verify active creatives directly in Meta, Google &amp; TikTok
              transparency libraries.
            </p>
          </div>
          {adsSnapshotObs && summary.isImportedOk && (
            <span className="text-[11px] text-muted-foreground">
              Last Meta import: {formatRelativeTime(adsSnapshotObs.fetchedAt)} (
              {summary.snapshotBadgeLabel})
            </span>
          )}
        </div>

        {adsLinksObs && adsLinksObs.links.length > 0 ? (
          <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
            {adsLinksObs.links.map((link) => (
              <SafeExternalLink
                key={`${link.label}-${link.url}`}
                href={link.url}
                className="group flex items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5 transition-colors hover:border-indigo-300 hover:bg-indigo-50/30"
              >
                <span className="truncate text-xs font-medium text-foreground group-hover:text-indigo-700">
                  {link.label}
                </span>
                <ExternalLink className="size-3 shrink-0 text-muted-foreground group-hover:text-indigo-700" />
              </SafeExternalLink>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Refresh data to generate verified Ad Library links for {brand.name}.
          </p>
        )}
      </div>

      {/* Dev Mode Only: Raw Imported Snapshot Inspector */}
      {devMode && adsSnapshotObs && (
        <div className="space-y-3 rounded-xl border border-dashed border-border bg-muted/20 p-4">
          <button
            type="button"
            onClick={() => setRawDevOpen((v) => !v)}
            className="flex w-full cursor-pointer items-center justify-between gap-2 text-xs font-semibold text-foreground"
          >
            <span className="inline-flex items-center gap-1.5">
              <Code2 className="size-3.5 text-indigo-600" />
              Dev Mode: Raw Imported Meta Snapshot (
              {adsVal.sampleAds?.length || 0} parsed / {adsVal.adsReturned ?? 0}{" "}
              returned)
            </span>
            <span className="inline-flex items-center gap-2">
              <NotraStatusBadge
                status={
                  getStatusDisplay(adsSnapshotObs.status, true).badgeStatus
                }
                label={summary.snapshotBadgeLabel}
              />
              {rawDevOpen ? (
                <ChevronDown className="size-3.5 text-muted-foreground" />
              ) : (
                <ChevronRight className="size-3.5 text-muted-foreground" />
              )}
            </span>
          </button>

          <div className="flex flex-wrap gap-3 rounded-lg bg-muted/60 px-3 py-2 font-mono text-[11px] text-muted-foreground">
            <span>Provider: {adsSnapshotObs.provider}</span>
            <span>Endpoint: {adsSnapshotObs.endpoint}</span>
            <span>Page ID: {adsVal.metaPageId || "n/a"}</span>
            <span>
              Cost:{" "}
              {adsVal.costStatus === "uncertain"
                ? `uncertain (est. ${formatUsd(adsSnapshotObs.costUsd)})`
                : formatUsd(adsSnapshotObs.costUsd)}
            </span>
            <span>Cache: {adsSnapshotObs.cached ? "hit" : "miss"}</span>
            {adsVal.tregCallId && <span>Call ID: {adsVal.tregCallId}</span>}
          </div>

          {rawDevOpen && (
            <div className="max-h-96 space-y-2 overflow-y-auto pr-1">
              {(adsVal.sampleAds || []).map((ad, i) => (
                <div
                  key={ad.adArchiveId || i}
                  className="space-y-1 rounded-lg border border-border bg-background p-2.5 font-mono text-[11px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">
                      #{ad.impressionRank ?? i + 1} · ID{" "}
                      {ad.adArchiveId || "n/a"}
                      {ad.collationId ? ` · collation ${ad.collationId}` : ""}
                      {ad.displayFormat ? ` · ${ad.displayFormat}` : ""}
                    </span>
                    <span className="text-muted-foreground">
                      {ad.startDate || "no date"}
                    </span>
                  </div>
                  {ad.headline && (
                    <div className="truncate text-foreground">
                      {ad.headline}
                    </div>
                  )}
                  {ad.landingUrl && (
                    <div className="truncate text-indigo-700">
                      {ad.landingUrl}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function BrandCampaignsTab(props: BrandCampaignsTabProps) {
  // P0.5 & P1-Sec.2: Subscribe to reactive AuthContext when workspaceId is omitted.
  let auth: AuthContextValue | null = null;
  try {
    // biome-ignore lint/correctness/useHookAtTopLevel: useAuth calls useContext unconditionally before throwing outside AuthProvider
    auth = useAuth();
  } catch {
    auth = null;
  }
  const effectiveWorkspaceId =
    props.workspaceId !== undefined
      ? props.workspaceId
      : auth
        ? auth.activeWorkspaceId
        : getActiveWorkspaceId();
  const sessionGen =
    props.workspaceId === undefined && auth ? auth.sessionGeneration : 0;
  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${sessionGen}::${props.projectId}::${props.brand.id}`;

  return (
    <BrandCampaignsTabInner
      key={scopeKey}
      {...props}
      effectiveWorkspaceId={effectiveWorkspaceId}
    />
  );
}

export default BrandCampaignsTab;
