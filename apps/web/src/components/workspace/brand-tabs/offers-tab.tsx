import {
  type BrandInput,
  type CampaignRecord,
  formatUrlForDisplay,
  type ManualCaptureRecord,
  type ObservationRecord,
  type OfferRecord,
  type PriceChartItemRecord,
} from "@perca/core/shared";
import {
  AlertTriangle,
  Check,
  ExternalLink,
  FileText,
  FolderKanban,
  Link2,
  Lock,
  Pencil,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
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
  NotraFramedTable,
  NotraSpinner,
  NotraStatusBadge,
} from "../../notra/primitives";
import { asOffersPricing } from "./adapters";
import {
  ManualCaptureSlotCard,
  type ManualCaptureSlotConfig,
} from "./manual-capture-slot";
import { SafeExternalLink } from "./shared";

interface OfferFormState {
  id?: string;
  revision?: number;
  title: string;
  category: string;
  priceSummary: string;
  conditions: string;
  welcomeBonus: string;
  targetInsight: string;
  sourceUrl: string;
  status: "active" | "draft" | "archived";
  campaignIds: string[];
  initialCampaignIds: string[];
  pendingAddCampaignIds: string[];
  pendingRemoveCampaignIds: string[];
  lockedFields: string[];
}

const EMPTY_OFFER_FORM: OfferFormState = {
  title: "",
  category: "",
  priceSummary: "",
  conditions: "",
  welcomeBonus: "",
  targetInsight: "",
  sourceUrl: "",
  status: "active",
  campaignIds: [],
  initialCampaignIds: [],
  pendingAddCampaignIds: [],
  pendingRemoveCampaignIds: [],
  lockedFields: [],
};

const OFFER_LOCKABLE_FIELDS: Array<{ key: string; label: string }> = [
  { key: "title", label: "Title" },
  { key: "priceSummary", label: "Price" },
  { key: "welcomeBonus", label: "Bonus" },
  { key: "conditions", label: "Conditions" },
  { key: "targetInsight", label: "Target" },
];

const FEE_BROCHURE_SLOT: ManualCaptureSlotConfig = {
  section: "offers_pricing",
  slotKey: "private_fee_brochure",
  title: "Fee Brochure PDF & Tariff Captures",
  description:
    "Upload official fee schedules, tariff PDFs, or pricing screenshots for quick side-by-side verification.",
  tag: "PDF / Images",
  accept: ".pdf,.png,.jpg,.jpeg,.webp,.txt,.md",
};

// P0.3 & P0.5: Shared cross-mount pending write registry coordinated across both Campaigns & Offers
const SHARED_CO_WRITES_SYMBOL = Symbol.for(
  "perca.brandTabs.campaignOfferPendingWrites",
);
const priceKeyChainsByScope = new Map<string, Promise<void>>();
const deletedPriceKeysByScope = new Map<string, Set<string>>();

function getSharedCampaignOfferWritesMap(): Map<string, Set<Promise<unknown>>> {
  const g = globalThis as Record<symbol, unknown>;
  let map = g[SHARED_CO_WRITES_SYMBOL] as
    | Map<string, Set<Promise<unknown>>>
    | undefined;
  if (!map) {
    map = new Map();
    g[SHARED_CO_WRITES_SYMBOL] = map;
  }
  return map;
}

function trackOffersWrite(scopeKey: string, promise: Promise<unknown>): void {
  const map = getSharedCampaignOfferWritesMap();
  let set = map.get(scopeKey);
  if (!set) {
    set = new Set();
    map.set(scopeKey, set);
  }
  set.add(promise);
  void promise.finally(() => {
    const cur = map.get(scopeKey);
    if (!cur) return;
    cur.delete(promise);
    if (cur.size === 0) map.delete(scopeKey);
  });
}

async function awaitPendingOffersWrites(scopeKey: string): Promise<void> {
  const map = getSharedCampaignOfferWritesMap();
  while (true) {
    const pending = map.get(scopeKey);
    if (!pending || pending.size === 0) return;
    await Promise.allSettled(Array.from(pending));
  }
}

function getDeletedPriceKeysForScope(scopeKey: string): Set<string> {
  let set = deletedPriceKeysByScope.get(scopeKey);
  if (!set) {
    set = new Set();
    deletedPriceKeysByScope.set(scopeKey, set);
  }
  return set;
}

function enqueueScopedPriceKeyOp(
  scopeKey: string,
  metricKey: string,
  op: () => Promise<void>,
): Promise<void> {
  const compositeKey = `${scopeKey}::${metricKey}`;
  const prev = priceKeyChainsByScope.get(compositeKey) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(op);
  priceKeyChainsByScope.set(compositeKey, next);
  trackOffersWrite(scopeKey, next);
  void next.finally(() => {
    if (priceKeyChainsByScope.get(compositeKey) === next) {
      priceKeyChainsByScope.delete(compositeKey);
    }
  });
  return next;
}

export interface BrandOffersTabProps {
  projectId: string;
  brand: BrandInput;
  workspaceId?: string | null;
  canWrite?: boolean;
  offersObs?: ObservationRecord;
  highlightOfferId?: string | null;
  highlightedOfferId?: string | null;
  devMode: boolean;
  onOpenSettings: () => void;
  onJumpToCampaign?: (campaignId: string) => void;
}

interface BrandOffersTabInnerProps extends BrandOffersTabProps {
  effectiveWorkspaceId: string | null;
}

function BrandOffersTabInner({
  projectId,
  brand,
  effectiveWorkspaceId,
  canWrite = false,
  offersObs,
  highlightOfferId,
  highlightedOfferId,
  devMode,
  onOpenSettings,
  onJumpToCampaign,
}: BrandOffersTabInnerProps) {
  const activeHighlightId = highlightOfferId ?? highlightedOfferId ?? null;
  const offersVal = asOffersPricing(offersObs);

  const [offers, setOffers] = React.useState<OfferRecord[]>([]);
  const [campaigns, setCampaigns] = React.useState<CampaignRecord[]>([]);
  const [priceItems, setPriceItems] = React.useState<PriceChartItemRecord[]>(
    [],
  );
  const [brochureCaptures, setBrochureCaptures] = React.useState<
    ManualCaptureRecord[]
  >([]);
  const [loading, setLoading] = React.useState(true);

  const [formOpen, setFormOpen] = React.useState(false);
  const [form, setForm] = React.useState<OfferFormState>(EMPTY_OFFER_FORM);
  const [savingOffer, setSavingOffer] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Price chart inline editing state
  const [seedingRows, setSeedingRows] = React.useState(false);
  const [newMetricLabel, setNewMetricLabel] = React.useState("");
  const [newMetricValue, setNewMetricValue] = React.useState("");
  const [editingPriceRow, setEditingPriceRow] = React.useState<{
    itemId: string;
    metricKey: string;
    metricLabel: string;
    valueText: string;
    notes: string;
    sourceUrl: string;
  } | null>(null);
  const [savingPrice, setSavingPrice] = React.useState(false);
  const [deletingPriceKeys, setDeletingPriceKeys] = React.useState<
    Record<string, boolean>
  >({});

  const scopeKey = `${effectiveWorkspaceId ?? "__none__"}::${projectId}::${brand.id}`;
  const mountedRef = React.useRef(true);
  const readGenRef = React.useRef(0);
  const writeVersionRef = React.useRef(0);
  const activeReadAbortRef = React.useRef<AbortController | null>(null);
  const loadingRef = React.useRef(true);
  loadingRef.current = loading;
  const offerEditSessionRef = React.useRef(0);
  const offerDraftRevRef = React.useRef(0);
  const priceEditSessionRef = React.useRef(0);
  const priceDraftRevRef = React.useRef(0);
  const addRowDraftRevRef = React.useRef(0);

  function invalidateReadsForWrite(): boolean {
    const hadActiveRead =
      loadingRef.current || activeReadAbortRef.current !== null;
    writeVersionRef.current += 1;
    readGenRef.current += 1;
    activeReadAbortRef.current?.abort();
    activeReadAbortRef.current = null;
    return hadActiveRead;
  }

  function updateForm(
    updater: OfferFormState | ((prev: OfferFormState) => OfferFormState),
  ) {
    offerDraftRevRef.current += 1;
    setForm(updater);
  }

  const loadData = React.useCallback(async () => {
    activeReadAbortRef.current?.abort();
    const controller = new AbortController();
    activeReadAbortRef.current = controller;
    const myGen = ++readGenRef.current;

    setLoading(true);
    try {
      // P0.3 & P0.5: Await shared cross-mount pending Campaigns/Offers writes before GET.
      if (getSharedCampaignOfferWritesMap().has(scopeKey)) {
        await awaitPendingOffersWrites(scopeKey);
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          readGenRef.current !== myGen
        ) {
          return;
        }
      }
      const myWriteVer = writeVersionRef.current;
      const [oJson, cJson, pJson, capJson] = await Promise.all([
        apiFetchJson<{ offers?: OfferRecord[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers`,
          {
            method: "GET",
            cache: "no-store",
            workspaceId: effectiveWorkspaceId,
            signal: controller.signal,
          },
        ),
        apiFetchJson<{ campaigns?: CampaignRecord[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/campaigns`,
          {
            method: "GET",
            cache: "no-store",
            workspaceId: effectiveWorkspaceId,
            signal: controller.signal,
          },
        ),
        apiFetchJson<{ items?: PriceChartItemRecord[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/price-chart?brandId=${encodeURIComponent(brand.id)}`,
          {
            method: "GET",
            cache: "no-store",
            workspaceId: effectiveWorkspaceId,
            signal: controller.signal,
          },
        ),
        apiFetchJson<{ captures?: ManualCaptureRecord[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/captures?section=offers_pricing`,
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
      setOffers(Array.isArray(oJson.offers) ? oJson.offers : []);
      setCampaigns(Array.isArray(cJson.campaigns) ? cJson.campaigns : []);
      const nextPriceItems = Array.isArray(pJson.items) ? pJson.items : [];
      setPriceItems(nextPriceItems);
      setBrochureCaptures(
        Array.isArray(capJson.captures) ? capJson.captures : [],
      );
      const deletedSet = getDeletedPriceKeysForScope(scopeKey);
      for (const item of nextPriceItems) {
        deletedSet.delete(item.metricKey);
      }
    } catch (err) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        readGenRef.current !== myGen
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : "Failed to load offers");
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

  // Scroll highlighted offer card into view when loaded.
  React.useEffect(() => {
    if (!activeHighlightId || loading || offers.length === 0) return;
    const el = document.getElementById(`offer-card-${activeHighlightId}`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [activeHighlightId, loading, offers.length]);

  function openNewOffer() {
    if (!canWrite) return;
    offerEditSessionRef.current += 1;
    offerDraftRevRef.current += 1;
    setForm(EMPTY_OFFER_FORM);
    setFormOpen(true);
    setError(null);
  }

  function openEditOffer(offer: OfferRecord) {
    if (!canWrite) return;
    offerEditSessionRef.current += 1;
    offerDraftRevRef.current += 1;
    const initialCampaignIds = offer.linkedCampaigns.map((c) => c.id);
    setForm({
      id: offer.id,
      revision: offer.revision,
      title: offer.title,
      category: offer.category,
      priceSummary: offer.priceSummary,
      conditions: offer.conditions,
      welcomeBonus: offer.welcomeBonus,
      targetInsight: offer.targetInsight,
      sourceUrl: offer.sourceUrl || "",
      status: offer.status,
      campaignIds: initialCampaignIds,
      initialCampaignIds,
      pendingAddCampaignIds: [],
      pendingRemoveCampaignIds: [],
      lockedFields: offer.lockedFields || [],
    });
    setFormOpen(true);
    setError(null);
  }

  function toggleCampaignSelection(campaignId: string) {
    updateForm((prev) => {
      const isSelected = prev.campaignIds.includes(campaignId);
      if (isSelected) {
        const nextCampaignIds = prev.campaignIds.filter(
          (id) => id !== campaignId,
        );
        const nextAdds = prev.pendingAddCampaignIds.filter(
          (id) => id !== campaignId,
        );
        const nextRemoves =
          prev.initialCampaignIds.includes(campaignId) &&
          !prev.pendingRemoveCampaignIds.includes(campaignId)
            ? [...prev.pendingRemoveCampaignIds, campaignId]
            : prev.pendingRemoveCampaignIds;
        return {
          ...prev,
          campaignIds: nextCampaignIds,
          pendingAddCampaignIds: nextAdds,
          pendingRemoveCampaignIds: nextRemoves,
        };
      }
      const nextCampaignIds = [...prev.campaignIds, campaignId];
      const nextRemoves = prev.pendingRemoveCampaignIds.filter(
        (id) => id !== campaignId,
      );
      const nextAdds =
        !prev.initialCampaignIds.includes(campaignId) &&
        !prev.pendingAddCampaignIds.includes(campaignId)
          ? [...prev.pendingAddCampaignIds, campaignId]
          : prev.pendingAddCampaignIds;
      return {
        ...prev,
        campaignIds: nextCampaignIds,
        pendingAddCampaignIds: nextAdds,
        pendingRemoveCampaignIds: nextRemoves,
      };
    });
  }

  function toggleOfferLock(field: string) {
    updateForm((prev) => ({
      ...prev,
      lockedFields: prev.lockedFields.includes(field)
        ? prev.lockedFields.filter((f) => f !== field)
        : [...prev.lockedFields, field],
    }));
  }

  async function handleSaveOffer(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite) return;
    if (!form.title.trim()) {
      setError("Offer title is required.");
      return;
    }

    const capturedSession = offerEditSessionRef.current;
    const capturedDraftRev = offerDraftRevRef.current;
    const submittedForm = { ...form };
    invalidateReadsForWrite();
    setSavingOffer(true);
    setError(null);

    const writePromise = (async () => {
      let fieldsCommitted = false;
      let committedRevision: number | undefined = submittedForm.revision;
      let committedCampaignIds: string[] = [
        ...submittedForm.initialCampaignIds,
      ];

      const mergeReturnedCampaignIds = (
        prev: OfferFormState,
        returnedCampaignIds: string[],
        confirmedAddId?: string,
        confirmedRemoveId?: string,
      ): OfferFormState => {
        const returnedSet = new Set(returnedCampaignIds);
        const nextRemoves = prev.pendingRemoveCampaignIds.filter(
          (id) => id !== confirmedRemoveId && returnedSet.has(id),
        );
        const removeSet = new Set(nextRemoves);
        const nextAdds = prev.pendingAddCampaignIds.filter(
          (id) => id !== confirmedAddId && !returnedSet.has(id),
        );
        const mergedCampaignIds = new Set(prev.campaignIds);
        if (confirmedRemoveId) mergedCampaignIds.delete(confirmedRemoveId);
        for (const id of returnedCampaignIds) {
          if (!removeSet.has(id)) mergedCampaignIds.add(id);
        }
        return {
          ...prev,
          revision: committedRevision,
          initialCampaignIds: returnedCampaignIds,
          campaignIds: Array.from(mergedCampaignIds),
          pendingAddCampaignIds: nextAdds,
          pendingRemoveCampaignIds: nextRemoves,
        };
      };

      try {
        const baseOfferUrl = `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers`;

        if (!submittedForm.id) {
          const created = await apiFetchJson<{ offer: OfferRecord }>(
            baseOfferUrl,
            {
              method: "POST",
              json: {
                title: submittedForm.title.trim(),
                category: submittedForm.category.trim(),
                priceSummary: submittedForm.priceSummary.trim(),
                conditions: submittedForm.conditions.trim(),
                welcomeBonus: submittedForm.welcomeBonus.trim(),
                targetInsight: submittedForm.targetInsight.trim(),
                sourceUrl: submittedForm.sourceUrl.trim() || null,
                status: submittedForm.status,
                campaignIds: submittedForm.campaignIds,
              },
              workspaceId: effectiveWorkspaceId,
            },
          );
          if (!mountedRef.current) return;

          const createdOffer = created.offer;
          committedRevision = createdOffer?.revision;
          const hasReturnedLinks = Array.isArray(createdOffer?.linkedCampaigns);
          const returnedCampaignIds = hasReturnedLinks
            ? createdOffer.linkedCampaigns.map((c) => c.id)
            : [];
          const returnedSet = new Set(returnedCampaignIds);
          const requestedCampaignIds = submittedForm.campaignIds;
          const unconfirmedCampaignIds =
            requestedCampaignIds.length > 0 && !hasReturnedLinks
              ? requestedCampaignIds
              : requestedCampaignIds.filter((id) => !returnedSet.has(id));

          if (unconfirmedCampaignIds.length > 0) {
            fieldsCommitted = true;
            if (
              offerEditSessionRef.current === capturedSession &&
              createdOffer
            ) {
              setForm((prev) => {
                const withLinks = mergeReturnedCampaignIds(
                  prev,
                  returnedCampaignIds,
                );
                return {
                  ...withLinks,
                  id: createdOffer.id,
                  pendingAddCampaignIds: Array.from(
                    new Set([
                      ...withLinks.pendingAddCampaignIds,
                      ...unconfirmedCampaignIds,
                    ]),
                  ),
                };
              });
            }
            throw new Error(
              `Requested campaign link(s) (${unconfirmedCampaignIds.join(", ")}) could not be confirmed (target may have been deleted). Remove unavailable campaigns or retry.`,
            );
          }

          if (
            offerEditSessionRef.current === capturedSession &&
            offerDraftRevRef.current === capturedDraftRev
          ) {
            setFormOpen(false);
          } else if (
            offerEditSessionRef.current === capturedSession &&
            createdOffer
          ) {
            setForm((prev) => ({
              ...mergeReturnedCampaignIds(prev, returnedCampaignIds),
              id: createdOffer.id,
            }));
          }
        } else {
          // P0.4 & P0.6: Update fields first, then apply explicit user add/remove deltas
          // recording each committed revision & merging external server links safely.
          const itemUrl = `${baseOfferUrl}/${encodeURIComponent(submittedForm.id)}`;
          const patched = await apiFetchJson<{ offer: OfferRecord }>(itemUrl, {
            method: "PATCH",
            json: {
              title: submittedForm.title.trim(),
              category: submittedForm.category.trim(),
              priceSummary: submittedForm.priceSummary.trim(),
              conditions: submittedForm.conditions.trim(),
              welcomeBonus: submittedForm.welcomeBonus.trim(),
              targetInsight: submittedForm.targetInsight.trim(),
              sourceUrl: submittedForm.sourceUrl.trim() || null,
              status: submittedForm.status,
              lockedFields: submittedForm.lockedFields,
              ...(committedRevision !== undefined
                ? { expectedRevision: committedRevision }
                : {}),
            },
            workspaceId: effectiveWorkspaceId,
          });
          fieldsCommitted = true;
          committedRevision = patched.offer?.revision ?? committedRevision;

          if (
            mountedRef.current &&
            offerEditSessionRef.current === capturedSession
          ) {
            setForm((prev) => ({ ...prev, revision: committedRevision }));
          }

          const addedCampaignIds = [...submittedForm.pendingAddCampaignIds];
          const removedCampaignIds = [
            ...submittedForm.pendingRemoveCampaignIds,
          ];

          for (const addId of addedCampaignIds) {
            const res: { offer: OfferRecord } = await apiFetchJson<{
              offer: OfferRecord;
            }>(itemUrl, {
              method: "PATCH",
              json: {
                linkCampaignId: addId,
                ...(committedRevision !== undefined
                  ? { expectedRevision: committedRevision }
                  : {}),
              },
              workspaceId: effectiveWorkspaceId,
            });
            committedRevision = res.offer?.revision ?? committedRevision;
            const returnedCampaignIds = Array.isArray(
              res.offer?.linkedCampaigns,
            )
              ? res.offer.linkedCampaigns.map((c) => c.id)
              : null;
            if (!returnedCampaignIds?.includes(addId)) {
              const baseline = returnedCampaignIds ?? committedCampaignIds;
              committedCampaignIds = baseline;
              if (
                mountedRef.current &&
                offerEditSessionRef.current === capturedSession
              ) {
                setForm((prev) => mergeReturnedCampaignIds(prev, baseline));
              }
              throw new Error(
                "Could not link selected campaign because it no longer exists. Remove it or review your remaining campaign links.",
              );
            }
            committedCampaignIds = returnedCampaignIds;
            if (
              mountedRef.current &&
              offerEditSessionRef.current === capturedSession
            ) {
              setForm((prev) =>
                mergeReturnedCampaignIds(prev, returnedCampaignIds, addId),
              );
            }
          }

          for (const removeId of removedCampaignIds) {
            const res: { offer: OfferRecord } = await apiFetchJson<{
              offer: OfferRecord;
            }>(itemUrl, {
              method: "PATCH",
              json: {
                unlinkCampaignId: removeId,
                ...(committedRevision !== undefined
                  ? { expectedRevision: committedRevision }
                  : {}),
              },
              workspaceId: effectiveWorkspaceId,
            });
            committedRevision = res.offer?.revision ?? committedRevision;
            const returnedCampaignIds = Array.isArray(
              res.offer?.linkedCampaigns,
            )
              ? res.offer.linkedCampaigns.map((c) => c.id)
              : null;
            if (
              !returnedCampaignIds ||
              returnedCampaignIds.includes(removeId)
            ) {
              const baseline = returnedCampaignIds ?? committedCampaignIds;
              committedCampaignIds = baseline;
              if (
                mountedRef.current &&
                offerEditSessionRef.current === capturedSession
              ) {
                setForm((prev) => mergeReturnedCampaignIds(prev, baseline));
              }
              throw new Error(
                "Could not unlink campaign; the link is still present on the server.",
              );
            }
            committedCampaignIds = returnedCampaignIds;
            if (
              mountedRef.current &&
              offerEditSessionRef.current === capturedSession
            ) {
              setForm((prev) =>
                mergeReturnedCampaignIds(
                  prev,
                  returnedCampaignIds,
                  undefined,
                  removeId,
                ),
              );
            }
          }

          if (!mountedRef.current) return;
          if (
            offerEditSessionRef.current === capturedSession &&
            offerDraftRevRef.current === capturedDraftRev
          ) {
            setFormOpen(false);
          }
        }
      } catch (err) {
        if (!mountedRef.current) return;
        const msg =
          err instanceof ApiError && err.status === 409
            ? `Revision conflict (409): ${err.message || "This offer was updated in another session. Reload to inspect the latest version."}`
            : err instanceof Error
              ? err.message
              : "Failed to save offer";
        if (fieldsCommitted) {
          setError(
            `Offer fields were saved (rev ${committedRevision ?? "?"}), but updating linked campaigns failed: ${msg}. Click Save Changes to retry the remaining link updates.`,
          );
        } else {
          setError(msg);
        }
      } finally {
        if (mountedRef.current) {
          setSavingOffer(false);
        }
      }
    })();

    trackOffersWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadData();
    }
  }

  async function handleDeleteOffer(offerId: string) {
    if (!canWrite) return;
    invalidateReadsForWrite();
    setError(null);
    const writePromise = (async () => {
      try {
        await apiFetchJson<{ deleted: boolean }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers/${encodeURIComponent(offerId)}`,
          {
            method: "DELETE",
            workspaceId: effectiveWorkspaceId,
          },
        );
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err instanceof Error ? err.message : "Failed to delete offer");
      }
    })();
    trackOffersWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadData();
    }
  }

  async function handleToggleCampaignLink(
    offer: OfferRecord,
    campaignId: string,
    currentlyLinked: boolean,
  ) {
    if (!canWrite) return;
    invalidateReadsForWrite();
    setError(null);
    const writePromise = (async () => {
      try {
        const res = await apiFetchJson<{ offer: OfferRecord }>(
          `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}/offers/${encodeURIComponent(offer.id)}`,
          {
            method: "PATCH",
            json: {
              ...(currentlyLinked
                ? { unlinkCampaignId: campaignId }
                : { linkCampaignId: campaignId }),
              expectedRevision: offer.revision,
            },
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        const returnedCampaignIds = Array.isArray(res.offer?.linkedCampaigns)
          ? res.offer.linkedCampaigns.map((c) => c.id)
          : null;
        const confirmed = returnedCampaignIds
          ? currentlyLinked
            ? !returnedCampaignIds.includes(campaignId)
            : returnedCampaignIds.includes(campaignId)
          : false;
        if (!confirmed) {
          setError(
            currentlyLinked
              ? `Campaign "${campaignId}" could not be unlinked. Reloading latest state.`
              : `Campaign "${campaignId}" could not be linked (it may have been deleted). Reloading latest state.`,
          );
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof ApiError && err.status === 409) {
          setError(
            `Revision conflict (409): ${err.message || "Offer changed in another session. Reload to inspect the latest version."}`,
          );
        } else {
          setError(
            err instanceof Error
              ? err.message
              : "Failed to update campaign link",
          );
        }
      }
    })();
    trackOffersWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadData();
    }
  }

  async function handleSeedBankingRows() {
    if (!canWrite) return;
    invalidateReadsForWrite();
    setSeedingRows(true);
    setError(null);
    const writePromise = (async () => {
      try {
        await apiFetchJson<{ items: PriceChartItemRecord[] }>(
          `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
          {
            method: "POST",
            json: { action: "seed_banking_rows", brandId: brand.id },
            workspaceId: effectiveWorkspaceId,
          },
        );
      } catch (err) {
        if (!mountedRef.current) return;
        setError(
          err instanceof Error
            ? err.message
            : "Failed to seed banking fee rows",
        );
      } finally {
        if (mountedRef.current) {
          setSeedingRows(false);
        }
      }
    })();
    trackOffersWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadData();
    }
  }

  async function handleAddCustomPriceRow(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite || !newMetricLabel.trim()) return;

    const capturedDraftRev = addRowDraftRevRef.current;
    const labelToCreate = newMetricLabel.trim();
    const valueToCreate = newMetricValue.trim();

    invalidateReadsForWrite();
    setSavingPrice(true);
    setError(null);
    const writePromise = (async () => {
      try {
        // P0.1: Single atomic create-only POST persisting both metricLabel and valueText.
        await apiFetchJson<{ item: PriceChartItemRecord }>(
          `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
          {
            method: "POST",
            json: {
              action: "create_metric_row",
              brandId: brand.id,
              metricLabel: labelToCreate,
              ...(valueToCreate ? { valueText: valueToCreate } : {}),
            },
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        if (addRowDraftRevRef.current === capturedDraftRev) {
          setNewMetricLabel("");
          setNewMetricValue("");
        }
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof ApiError && err.status === 409) {
          setError(
            `Duplicate metric (409): ${err.message || `"${labelToCreate}" already exists. Edit the existing row instead of overwriting it.`}`,
          );
        } else {
          setError(
            err instanceof Error ? err.message : "Failed to add price row",
          );
        }
      } finally {
        if (mountedRef.current) {
          setSavingPrice(false);
        }
      }
    })();
    trackOffersWrite(scopeKey, writePromise);
    await writePromise;
    if (mountedRef.current) {
      await loadData();
    }
  }

  async function handleSaveEditingPrice(e: React.FormEvent) {
    e.preventDefault();
    if (!canWrite || !editingPriceRow) return;

    const rowToSave = { ...editingPriceRow };
    const capturedSession = priceEditSessionRef.current;
    const capturedDraftRev = priceDraftRevRef.current;
    const deletedSet = getDeletedPriceKeysForScope(scopeKey);

    if (deletedSet.has(rowToSave.metricKey)) {
      setEditingPriceRow(null);
      setError("That price row was deleted and can no longer be saved.");
      return;
    }

    invalidateReadsForWrite();
    setSavingPrice(true);
    setError(null);

    await enqueueScopedPriceKeyOp(scopeKey, rowToSave.metricKey, async () => {
      if (getDeletedPriceKeysForScope(scopeKey).has(rowToSave.metricKey)) {
        if (mountedRef.current) setSavingPrice(false);
        return;
      }
      try {
        await apiFetchJson<{ item: PriceChartItemRecord }>(
          `/api/projects/${encodeURIComponent(projectId)}/price-chart`,
          {
            method: "POST",
            json: {
              brandId: brand.id,
              metricKey: rowToSave.metricKey,
              metricLabel: rowToSave.metricLabel,
              valueText: rowToSave.valueText,
              notes: rowToSave.notes,
              sourceUrl: rowToSave.sourceUrl.trim() || null,
            },
            workspaceId: effectiveWorkspaceId,
          },
        );
        if (!mountedRef.current) return;
        if (
          priceEditSessionRef.current === capturedSession &&
          priceDraftRevRef.current === capturedDraftRev
        ) {
          setEditingPriceRow(null);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setError(
          err instanceof Error ? err.message : "Failed to save price row",
        );
      } finally {
        if (mountedRef.current) {
          setSavingPrice(false);
        }
      }
    });

    if (mountedRef.current) {
      await loadData();
    }
  }

  async function handleDeletePriceRow(item: PriceChartItemRecord) {
    if (!canWrite) return;

    // P0.3: Mark tombstone in module-scoped map and immediately close matching editor.
    getDeletedPriceKeysForScope(scopeKey).add(item.metricKey);
    setEditingPriceRow((prev) => {
      if (
        prev &&
        (prev.itemId === item.id || prev.metricKey === item.metricKey)
      ) {
        priceEditSessionRef.current += 1;
        return null;
      }
      return prev;
    });
    setDeletingPriceKeys((prev) => ({ ...prev, [item.metricKey]: true }));
    invalidateReadsForWrite();
    setError(null);

    await enqueueScopedPriceKeyOp(scopeKey, item.metricKey, async () => {
      try {
        await apiFetchJson<{ deleted: boolean }>(
          `/api/projects/${encodeURIComponent(projectId)}/price-chart?itemId=${encodeURIComponent(item.id)}`,
          {
            method: "DELETE",
            workspaceId: effectiveWorkspaceId,
          },
        );
      } catch (err) {
        getDeletedPriceKeysForScope(scopeKey).delete(item.metricKey);
        if (!mountedRef.current) return;
        setError(
          err instanceof Error ? err.message : "Failed to delete price row",
        );
      } finally {
        if (mountedRef.current) {
          setDeletingPriceKeys((prev) => {
            const next = { ...prev };
            delete next[item.metricKey];
            return next;
          });
        }
      }
    });

    if (mountedRef.current) {
      await loadData();
    }
  }

  return (
    <div className="space-y-5">
      {/* Structured Brand Offers Catalog */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-5 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
              <Tag className="size-4 text-indigo-600" />
              Offers &amp; Product Catalog
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Track {brand.name}&apos;s structured offers, welcome bonuses,
              conditions, and two-way links to Campaign Folders.
            </p>
          </div>
          {canWrite && (
            <NotraButton
              type="button"
              variant="primary"
              size="sm"
              onClick={openNewOffer}
            >
              <Plus className="size-3.5" />
              Add Offer
            </NotraButton>
          )}
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800"
          >
            {error}
          </div>
        )}

        {canWrite && formOpen && (
          <form
            onSubmit={handleSaveOffer}
            className="space-y-3 rounded-xl border border-indigo-200 bg-indigo-50/30 p-4"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-indigo-950">
                {form.id ? "Edit Offer" : "New Brand Offer"}
              </span>
              <button
                type="button"
                aria-label="Close offer form"
                onClick={() => {
                  offerEditSessionRef.current += 1;
                  setFormOpen(false);
                }}
                className="cursor-pointer p-1 text-muted-foreground hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Offer Title *
                </span>
                <input
                  required
                  value={form.title}
                  onChange={(e) =>
                    updateForm({ ...form, title: e.target.value })
                  }
                  placeholder="e.g. Carte Ultim, Compte Metal, Livret Boosté..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <div className="grid grid-cols-2 gap-2">
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">
                    Category
                  </span>
                  <input
                    value={form.category}
                    onChange={(e) =>
                      updateForm({ ...form, category: e.target.value })
                    }
                    placeholder="e.g. Everyday Card, Savings"
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] font-medium text-foreground">
                    Status
                  </span>
                  <select
                    value={form.status}
                    onChange={(e) =>
                      updateForm({
                        ...form,
                        status: e.target.value as OfferFormState["status"],
                      })
                    }
                    className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                  >
                    <option value="active">Active</option>
                    <option value="draft">Draft</option>
                    <option value="archived">Archived</option>
                  </select>
                </label>
              </div>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Price Summary
                </span>
                <input
                  value={form.priceSummary}
                  onChange={(e) =>
                    updateForm({ ...form, priceSummary: e.target.value })
                  }
                  placeholder="e.g. €0/mo (with 1 payment/mo, else €9)"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Welcome Bonus / Promo
                </span>
                <input
                  value={form.welcomeBonus}
                  onChange={(e) =>
                    updateForm({ ...form, welcomeBonus: e.target.value })
                  }
                  placeholder="e.g. Up to €150 bonus (Pink Weekend)"
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1 md:col-span-2">
                <span className="text-[11px] font-medium text-foreground">
                  Key Conditions
                </span>
                <textarea
                  rows={2}
                  value={form.conditions}
                  onChange={(e) =>
                    updateForm({ ...form, conditions: e.target.value })
                  }
                  placeholder="Income requirements, minimum deposit, inactivity fee..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Target Audience Insight
                </span>
                <input
                  value={form.targetInsight}
                  onChange={(e) =>
                    updateForm({ ...form, targetInsight: e.target.value })
                  }
                  placeholder="Who this offer is positioned for..."
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="space-y-1">
                <span className="text-[11px] font-medium text-foreground">
                  Source URL
                </span>
                <input
                  type="url"
                  value={form.sourceUrl}
                  onChange={(e) =>
                    updateForm({ ...form, sourceUrl: e.target.value })
                  }
                  placeholder={`https://${brand.domain}/tarifs`}
                  className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
                />
              </label>

              {form.id && (
                <div className="space-y-1.5 md:col-span-2">
                  <span className="text-[11px] font-medium text-foreground">
                    Human-Locked Fields
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {OFFER_LOCKABLE_FIELDS.map(({ key, label }) => {
                      const isLocked = form.lockedFields.includes(key);
                      return (
                        <button
                          key={key}
                          type="button"
                          onClick={() => toggleOfferLock(key)}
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

              {(campaigns.length > 0 ||
                form.campaignIds.some(
                  (id) => !campaigns.some((c) => c.id === id),
                )) && (
                <div className="space-y-1.5 md:col-span-2">
                  <span className="text-[11px] font-medium text-foreground">
                    Linked Campaign Folders
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {campaigns.map((c) => {
                      const checked = form.campaignIds.includes(c.id);
                      return (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => toggleCampaignSelection(c.id)}
                          className={`inline-flex cursor-pointer items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                            checked
                              ? "border-indigo-300 bg-indigo-100 text-indigo-900"
                              : "border-border bg-background text-muted-foreground hover:text-foreground"
                          }`}
                        >
                          <FolderKanban className="size-3" />
                          {c.name}
                        </button>
                      );
                    })}
                    {form.campaignIds
                      .filter((id) => !campaigns.some((c) => c.id === id))
                      .map((missingId) => (
                        <button
                          key={missingId}
                          type="button"
                          onClick={() => toggleCampaignSelection(missingId)}
                          aria-label={`Remove unavailable campaign ${missingId}`}
                          title="This campaign is no longer available. Click to remove it from the draft."
                          className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-rose-300 bg-rose-50 px-2.5 py-1 text-[11px] font-medium text-rose-800 hover:bg-rose-100"
                        >
                          <AlertTriangle className="size-3" />
                          Unavailable campaign ({missingId})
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
                  offerEditSessionRef.current += 1;
                  setFormOpen(false);
                }}
              >
                Cancel
              </NotraButton>
              <NotraButton
                type="submit"
                size="sm"
                variant="primary"
                disabled={savingOffer}
              >
                {savingOffer ? <NotraSpinner /> : <Check className="size-3" />}
                {form.id ? "Save Changes" : "Create Offer"}
              </NotraButton>
            </div>
          </form>
        )}

        {loading ? (
          <p className="text-xs text-muted-foreground">Loading offers...</p>
        ) : offers.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-muted/20 p-5 text-center">
            <p className="text-xs text-muted-foreground">
              No structured offers saved for {brand.name} yet. Click Add Offer
              to document cards, plans, fees, and welcome bonuses.
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {offers.map((offer) => {
              const isHighlighted = activeHighlightId === offer.id;
              const unlinkedCampaigns = campaigns.filter(
                (c) => !offer.linkedCampaigns.some((lc) => lc.id === c.id),
              );

              return (
                <div
                  key={offer.id}
                  id={`offer-card-${offer.id}`}
                  data-highlighted={isHighlighted ? "true" : undefined}
                  className={`space-y-2.5 rounded-xl border p-4 transition-colors ${
                    isHighlighted
                      ? "border-indigo-400 bg-indigo-50/30 ring-2 ring-indigo-200"
                      : "border-border bg-background"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="text-xs font-semibold text-foreground">
                          {offer.title}
                        </h4>
                        {offer.category && (
                          <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] text-muted-foreground">
                            {offer.category}
                          </span>
                        )}
                        <NotraStatusBadge
                          status={
                            offer.status === "active"
                              ? "ok"
                              : offer.status === "draft"
                                ? "partial"
                                : "unavailable"
                          }
                          label={offer.status}
                        />
                        {offer.lockedFields.length > 0 && (
                          <span
                            title={`Protected human-locked fields: ${offer.lockedFields.join(", ")}`}
                            className="inline-flex items-center gap-0.5 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-800"
                          >
                            <Lock className="size-2.5" />
                            {offer.lockedFields.length} locked
                          </span>
                        )}
                      </div>
                      {offer.priceSummary && (
                        <div className="text-xs font-medium text-indigo-800">
                          {offer.priceSummary}
                        </div>
                      )}
                    </div>
                    {canWrite && (
                      <div className="flex shrink-0 items-center gap-1">
                        <NotraButton
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`Edit offer ${offer.title}`}
                          onClick={() => openEditOffer(offer)}
                        >
                          <Pencil className="size-3" />
                        </NotraButton>
                        <NotraButton
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`Delete offer ${offer.title}`}
                          onClick={() => void handleDeleteOffer(offer.id)}
                        >
                          <Trash2 className="size-3 text-rose-600" />
                        </NotraButton>
                      </div>
                    )}
                  </div>

                  {offer.welcomeBonus && (
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 px-2.5 py-1.5 text-[11px] font-medium text-emerald-950">
                      Bonus: {offer.welcomeBonus}
                    </div>
                  )}

                  {offer.conditions && (
                    <p className="text-[11px] leading-relaxed text-muted-foreground">
                      <span className="font-medium text-foreground">
                        Conditions:
                      </span>{" "}
                      {offer.conditions}
                    </p>
                  )}

                  {offer.targetInsight && (
                    <p className="text-[11px] text-muted-foreground">
                      <span className="font-medium text-foreground">
                        Target:
                      </span>{" "}
                      {offer.targetInsight}
                    </p>
                  )}

                  {offer.sourceUrl && (
                    <div>
                      <SafeExternalLink
                        href={offer.sourceUrl}
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-indigo-700 hover:underline"
                      >
                        {formatUrlForDisplay(offer.sourceUrl)}
                        <ExternalLink className="size-2.5" />
                      </SafeExternalLink>
                    </div>
                  )}

                  {/* Two-way Linked Campaigns badges + inline picker */}
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                    <span className="inline-flex items-center gap-1 text-[10px] font-medium text-muted-foreground">
                      <Link2 className="size-3" /> Linked Campaigns:
                    </span>
                    {offer.linkedCampaigns.length === 0 ? (
                      <span className="text-[10px] text-muted-foreground">
                        None
                      </span>
                    ) : (
                      offer.linkedCampaigns.map((lc) => (
                        <span
                          key={lc.id}
                          className="inline-flex items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-900"
                        >
                          <button
                            type="button"
                            onClick={() => onJumpToCampaign?.(lc.id)}
                            className="inline-flex cursor-pointer items-center gap-1 hover:underline"
                          >
                            <FolderKanban className="size-2.5" />
                            {lc.name}
                          </button>
                          {canWrite && (
                            <button
                              type="button"
                              aria-label={`Unlink campaign ${lc.name}`}
                              title="Unlink campaign"
                              onClick={() =>
                                void handleToggleCampaignLink(
                                  offer,
                                  lc.id,
                                  true,
                                )
                              }
                              className="ml-0.5 cursor-pointer text-indigo-700 hover:text-rose-700"
                            >
                              <X className="size-2.5" />
                            </button>
                          )}
                        </span>
                      ))
                    )}

                    {canWrite && unlinkedCampaigns.length > 0 && (
                      <select
                        aria-label={`Link campaign to ${offer.title}`}
                        defaultValue=""
                        onChange={(e) => {
                          if (e.target.value) {
                            void handleToggleCampaignLink(
                              offer,
                              e.target.value,
                              false,
                            );
                            e.target.value = "";
                          }
                        }}
                        className="rounded-md border border-input bg-card px-1.5 py-0.5 text-[10px] text-muted-foreground"
                      >
                        <option value="">+ Link campaign...</option>
                        {unlinkedCampaigns.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Per-Brand Editable Price Chart (Grille tarifaire) */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-5 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              {brand.name} Price Chart (Grille tarifaire)
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Values edited here also appear automatically in the side-by-side
              Project Price Chart.
            </p>
          </div>
          {canWrite && (
            <NotraButton
              type="button"
              variant="secondary"
              size="sm"
              disabled={seedingRows}
              onClick={() => void handleSeedBankingRows()}
            >
              {seedingRows ? (
                <NotraSpinner />
              ) : (
                <Sparkles className="size-3 text-amber-600" />
              )}
              Add Banking Fee Rows
            </NotraButton>
          )}
        </div>

        {canWrite && editingPriceRow && (
          <form
            onSubmit={handleSaveEditingPrice}
            className="space-y-2.5 rounded-xl border border-indigo-200 bg-indigo-50/30 p-3.5"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-indigo-950">
                Edit &ldquo;{editingPriceRow.metricLabel}&rdquo;
              </span>
              <button
                type="button"
                onClick={() => {
                  priceEditSessionRef.current += 1;
                  setEditingPriceRow(null);
                }}
                className="cursor-pointer text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
              <input
                value={editingPriceRow.valueText}
                onChange={(e) => {
                  priceDraftRevRef.current += 1;
                  setEditingPriceRow({
                    ...editingPriceRow,
                    valueText: e.target.value,
                  });
                }}
                placeholder="Price / value"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
              <input
                value={editingPriceRow.notes}
                onChange={(e) => {
                  priceDraftRevRef.current += 1;
                  setEditingPriceRow({
                    ...editingPriceRow,
                    notes: e.target.value,
                  });
                }}
                placeholder="Notes or conditions"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
              />
              <input
                type="url"
                value={editingPriceRow.sourceUrl}
                onChange={(e) => {
                  priceDraftRevRef.current += 1;
                  setEditingPriceRow({
                    ...editingPriceRow,
                    sourceUrl: e.target.value,
                  });
                }}
                placeholder="Source URL (optional)"
                className="rounded-lg border border-input bg-background px-2.5 py-1.5 font-mono text-xs"
              />
            </div>
            <div className="flex justify-end">
              <NotraButton
                type="submit"
                size="sm"
                variant="primary"
                disabled={
                  savingPrice ||
                  Boolean(deletingPriceKeys[editingPriceRow.metricKey])
                }
              >
                <Check className="size-3" /> Save Row
              </NotraButton>
            </div>
          </form>
        )}

        {priceItems.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No price chart rows yet for {brand.name}. Use &ldquo;Add Banking Fee
            Rows&rdquo; or add a custom metric below.
          </p>
        ) : (
          <NotraFramedTable>
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-muted/40">
                  <th className="px-3 py-2 font-semibold text-foreground">
                    Metric
                  </th>
                  <th className="px-3 py-2 font-semibold text-foreground">
                    Value
                  </th>
                  <th className="px-3 py-2 font-semibold text-foreground">
                    Notes &amp; Source
                  </th>
                  {canWrite && <th className="w-16 px-2 py-2" />}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {priceItems.map((item) => (
                  <tr key={item.id} className="hover:bg-muted/20">
                    <td className="px-3 py-2 font-medium text-foreground">
                      {item.metricLabel}
                    </td>
                    <td className="px-3 py-2">
                      {item.valueText ? (
                        <span className="font-medium text-foreground">
                          {item.valueText}
                        </span>
                      ) : (
                        <span className="italic text-muted-foreground">
                          Not set
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-2">
                        {item.notes && <span>{item.notes}</span>}
                        {item.sourceUrl && (
                          <SafeExternalLink
                            href={item.sourceUrl}
                            className="inline-flex items-center gap-0.5 text-[11px] text-indigo-700 hover:underline"
                          >
                            Source <ExternalLink className="size-2.5" />
                          </SafeExternalLink>
                        )}
                      </div>
                    </td>
                    {canWrite && (
                      <td className="whitespace-nowrap px-2 py-2 text-right">
                        <button
                          type="button"
                          disabled={Boolean(deletingPriceKeys[item.metricKey])}
                          onClick={() => {
                            priceEditSessionRef.current += 1;
                            priceDraftRevRef.current += 1;
                            getDeletedPriceKeysForScope(scopeKey).delete(
                              item.metricKey,
                            );
                            setEditingPriceRow({
                              itemId: item.id,
                              metricKey: item.metricKey,
                              metricLabel: item.metricLabel,
                              valueText: item.valueText,
                              notes: item.notes,
                              sourceUrl: item.sourceUrl || "",
                            });
                          }}
                          aria-label={`Edit price row ${item.metricLabel}`}
                          className="cursor-pointer p-1 text-muted-foreground hover:text-foreground disabled:opacity-50"
                          title="Edit row"
                        >
                          <Pencil className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(deletingPriceKeys[item.metricKey])}
                          onClick={() => void handleDeletePriceRow(item)}
                          aria-label={`Delete price row ${item.metricLabel}`}
                          className="cursor-pointer p-1 text-muted-foreground hover:text-rose-700 disabled:opacity-50"
                          title="Delete row"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </NotraFramedTable>
        )}

        {canWrite && (
          <form
            onSubmit={handleAddCustomPriceRow}
            className="flex flex-wrap items-center gap-2"
          >
            <input
              value={newMetricLabel}
              onChange={(e) => {
                addRowDraftRevRef.current += 1;
                setNewMetricLabel(e.target.value);
              }}
              placeholder="Custom metric (e.g. Overdraft fee, Pro tier...)"
              className="w-60 rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
            />
            <input
              value={newMetricValue}
              onChange={(e) => {
                addRowDraftRevRef.current += 1;
                setNewMetricValue(e.target.value);
              }}
              placeholder="Value (e.g. €0, 1.5%, €9.90/mo)"
              className="w-52 rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs"
            />
            <NotraButton
              type="submit"
              size="sm"
              variant="secondary"
              disabled={savingPrice || !newMetricLabel.trim()}
            >
              <Plus className="size-3" />
              Add Row
            </NotraButton>
          </form>
        )}
      </div>

      {/* Live Fee Brochure PDF Manual Capture Upload Card */}
      <ManualCaptureSlotCard
        projectId={projectId}
        brandId={brand.id}
        workspaceId={effectiveWorkspaceId}
        canWrite={canWrite}
        slot={FEE_BROCHURE_SLOT}
        captures={brochureCaptures}
        onChanged={() => loadData()}
      />

      {/* Automated Public Offer & Pricing Pages Check */}
      <div className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              Public Offer &amp; Pricing Pages
            </h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Checked public tariff pages, fee brochures, and pinned offer URLs
              for {brand.name}.
            </p>
          </div>
          {canWrite && (
            <NotraButton variant="secondary" size="sm" onClick={onOpenSettings}>
              <SlidersHorizontal className="size-3.5" />
              Edit Pinned URLs
            </NotraButton>
          )}
        </div>

        {!offersObs || offersVal.offerPages.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No offer pages checked yet. Click Refresh Data or pin a pricing URL
            in Brand Settings.
          </p>
        ) : (
          <div className="space-y-2.5">
            {offersVal.offerPages.map((page) => {
              const targetUrl = page.finalUrl || page.requestedUrl;
              return (
                <div
                  key={`${page.requestedUrl}-${page.finalUrl}-${page.source}`}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background p-3.5"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <SafeExternalLink
                        href={targetUrl}
                        className="inline-flex max-w-full items-center gap-1 truncate text-xs font-semibold text-foreground hover:text-indigo-700 hover:underline"
                      >
                        {page.title || formatUrlForDisplay(targetUrl)}
                        <ExternalLink className="size-3 shrink-0" />
                      </SafeExternalLink>
                      <NotraStatusBadge
                        status={page.reachable ? "ok" : "unavailable"}
                        label={page.reachable ? "Live" : "Unavailable"}
                      />
                      {page.isPdf && (
                        <span className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground">
                          <FileText className="size-2.5" /> PDF Brochure
                        </span>
                      )}
                      {page.source === "pinned_override" && (
                        <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2 py-0.5 text-[10px] font-medium text-indigo-700">
                          Pinned
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {targetUrl}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      <span>
                        {page.reachable
                          ? page.isPdf
                            ? "Downloadable fee document"
                            : page.hasStaticPriceTokens
                              ? "Static price mentions detected on page"
                              : "Interactive or script-rendered pricing"
                          : "Could not load page publicly"}
                      </span>
                      {devMode && (
                        <span className="font-mono">
                          · HTTP {page.status} · {page.latencyMs}ms ·{" "}
                          {page.source}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="rounded-lg border border-border/80 bg-muted/30 px-3.5 py-2.5 text-[11px] text-muted-foreground">
          Note: Automated checks confirm whether public offer pages are live and
          show visible price mentions. Interactive calculators and multi-page
          fee PDFs still require manual review.
        </div>
      </div>

      {brand.overrides.offerUrls && brand.overrides.offerUrls.length > 0 && (
        <div className="space-y-2 rounded-xl border border-border bg-card p-4">
          <h4 className="text-xs font-semibold text-foreground">
            Pinned Offer URLs ({brand.overrides.offerUrls.length})
          </h4>
          <ul className="space-y-1">
            {brand.overrides.offerUrls.map((url) => (
              <li key={url} className="text-xs">
                <SafeExternalLink
                  href={url}
                  className="inline-flex items-center gap-1 font-mono text-[11px] text-indigo-700 hover:underline"
                >
                  {url} <ExternalLink className="size-3" />
                </SafeExternalLink>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function BrandOffersTab(props: BrandOffersTabProps) {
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
    <BrandOffersTabInner
      key={scopeKey}
      {...props}
      effectiveWorkspaceId={effectiveWorkspaceId}
    />
  );
}

export default BrandOffersTab;
