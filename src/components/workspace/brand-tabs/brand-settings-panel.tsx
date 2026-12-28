"use client";

import * as React from "react";
import { AlertTriangle, BadgeCheck, Check, Search } from "lucide-react";
import { NotraButton, NotraSpinner } from "@/components/notra/primitives";
import type { BrandInput } from "@/lib/types";
import { extractMetaPageId } from "@/lib/treg/meta-page-id";
import type { MetaPageCandidate } from "@/lib/treg/find-page-id";

export function BrandSettingsPanel({
  projectId,
  brand,
  onClose,
  onOverridesSaved,
}: {
  projectId: string;
  brand: BrandInput;
  onClose: () => void;
  onOverridesSaved: () => Promise<void>;
}) {
  const [entryUrl, setEntryUrl] = React.useState(brand.overrides.entryUrl || "");
  const [legalEntityId, setLegalEntityId] = React.useState(
    brand.overrides.legalEntityId || ""
  );
  const [offerUrlsText, setOfferUrlsText] = React.useState(
    (brand.overrides.offerUrls || []).join("\n")
  );
  const [metaPageId, setMetaPageId] = React.useState(brand.overrides.metaPageId || "");
  const [metaExtractNote, setMetaExtractNote] = React.useState<string | null>(null);
  const [metaExtractError, setMetaExtractError] = React.useState<string | null>(null);

  // Free 1-Click "Find Page ID" lookup via Treg
  const [pageSearchOpen, setPageSearchOpen] = React.useState(false);
  const [pageSearchQuery, setPageSearchQuery] = React.useState(brand.name);
  const [pageSearching, setPageSearching] = React.useState(false);
  const [pageSearchError, setPageSearchError] = React.useState<string | null>(null);
  const [pageCandidates, setPageCandidates] = React.useState<MetaPageCandidate[] | null>(
    null
  );

  const [appleAppId, setAppleAppId] = React.useState(brand.overrides.appleAppId || "");
  const [googlePlayId, setGooglePlayId] = React.useState(
    brand.overrides.googlePlayId || ""
  );
  const [saving, setSaving] = React.useState(false);
  const [saveMessage, setSaveMessage] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);

  React.useEffect(() => {
    setEntryUrl(brand.overrides.entryUrl || "");
    setLegalEntityId(brand.overrides.legalEntityId || "");
    setOfferUrlsText((brand.overrides.offerUrls || []).join("\n"));
    setMetaPageId(brand.overrides.metaPageId || "");
    setMetaExtractNote(null);
    setMetaExtractError(null);
    setPageSearchQuery(brand.name);
    setPageCandidates(null);
    setPageSearchError(null);
    setAppleAppId(brand.overrides.appleAppId || "");
    setGooglePlayId(brand.overrides.googlePlayId || "");
    setSaveMessage(null);
    setSaveError(null);
  }, [brand]);

  function handleMetaPageIdChange(rawValue: string) {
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
      setMetaExtractNote(`Extracted Meta Page ID ${extracted.pageId} from Ad Library URL.`);
      return;
    }

    setMetaPageId(rawValue);
    if (extracted.error && (trimmed.includes("http") || trimmed.includes("facebook.com"))) {
      setMetaExtractError(extracted.error);
    }
  }

  async function handleFindMetaPageId() {
    const q = pageSearchQuery.trim();
    if (q.length < 2) {
      setPageSearchError("Enter at least 2 characters to search.");
      return;
    }
    setPageSearching(true);
    setPageSearchError(null);
    try {
      const res = await fetch(`/api/treg/find-page-id?q=${encodeURIComponent(q)}`);
      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Could not search Meta Page IDs");
      }
      setPageCandidates(Array.isArray(json.candidates) ? json.candidates : []);
    } catch (err) {
      setPageSearchError(
        err instanceof Error ? err.message : "Could not search Meta Page IDs"
      );
      setPageCandidates(null);
    } finally {
      setPageSearching(false);
    }
  }

  async function handleSaveSettings(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);
    setSaveMessage(null);
    try {
      const offerUrls = offerUrlsText
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean);

      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/brands/${encodeURIComponent(brand.id)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            entryUrl: entryUrl.trim() || null,
            legalEntityId: legalEntityId.trim() || null,
            offerUrls,
            metaPageId: metaPageId.trim() || null,
            appleAppId: appleAppId.trim() || null,
            googlePlayId: googlePlayId.trim() || null,
          }),
        }
      );

      const json = await res.json();
      if (!res.ok) {
        throw new Error(json.error || "Could not save brand settings");
      }
      if (json.brand?.overrides?.metaPageId) {
        setMetaPageId(json.brand.overrides.metaPageId);
      }
      setSaveMessage("Brand settings saved. Refresh data to apply changes.");
      await onOverridesSaved();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      onSubmit={handleSaveSettings}
      className="rounded-xl border border-border bg-card p-5 shadow-xs space-y-4"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">
            Brand Settings &amp; Tracking Targets
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            Pin a dedicated landing page, company registration ID, offer links, or Meta Page ID for {brand.name}.
          </p>
        </div>
        <NotraButton type="button" variant="ghost" size="sm" onClick={onClose}>
          Close
        </NotraButton>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
        <label className="space-y-1 md:col-span-2">
          <span className="text-xs font-medium text-foreground">
            Custom Start URL (for Website &amp; Messaging)
          </span>
          <input
            type="url"
            value={entryUrl}
            onChange={(e) => setEntryUrl(e.target.value)}
            placeholder={`https://${brand.domain}/ (or e.g. https://www.axa.fr/compte-bancaire.html)`}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
          />
          <span className="block text-[11px] text-muted-foreground">
            Useful when a brand lives on a subpath of a larger corporate site. Only public HTTPS/HTTP web addresses are accepted.
          </span>
        </label>

        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">Legal Entity ID</span>
          <input
            value={legalEntityId}
            onChange={(e) => setLegalEntityId(e.target.value)}
            placeholder="e.g. 384288890"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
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
            <button
              type="button"
              onClick={() => setPageSearchOpen((v) => !v)}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline cursor-pointer"
            >
              <Search className="size-3" />
              {pageSearchOpen ? "Hide Finder" : "Find Page ID (Free)"}
            </button>
          </div>
          <input
            id={`meta-page-id-${brand.id}`}
            value={metaPageId}
            onChange={(e) => handleMetaPageIdChange(e.target.value)}
            placeholder="Paste numeric ID or full facebook.com/ads/library/?...view_all_page_id=..."
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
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

        {pageSearchOpen && (
          <div className="md:col-span-2 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-xs font-semibold text-indigo-950">
                  Find Meta Page ID (Free Lookup)
                </div>
                <p className="text-[11px] text-indigo-900/80">
                  Search official Facebook pages and pick the verified advertiser in one click.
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
                  className="rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs w-52 focus:outline-none focus:ring-2 focus:ring-primary/20"
                />
                <NotraButton
                  type="button"
                  variant="accent"
                  size="sm"
                  disabled={pageSearching}
                  onClick={() => void handleFindMetaPageId()}
                >
                  {pageSearching ? <NotraSpinner /> : <Search className="size-3" />}
                  Search
                </NotraButton>
              </div>
            </div>

            {pageSearchError && (
              <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-[11px] text-rose-800">
                {pageSearchError}
              </div>
            )}

            {pageCandidates && pageCandidates.length === 0 && (
              <p className="text-xs text-muted-foreground">
                No active Meta pages matched &ldquo;{pageSearchQuery}&rdquo;. Try a shorter brand name or paste the Meta Ad Library URL directly.
              </p>
            )}

            {pageCandidates && pageCandidates.length > 0 && (
              <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
                {pageCandidates.map((c) => (
                  <div
                    key={c.pageId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-semibold text-foreground">{c.name}</span>
                        {c.isBlueVerified && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-sky-50 border border-sky-200 px-1.5 py-0.2 text-[10px] font-medium text-sky-700">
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
                        <span className="font-mono text-indigo-700">ID {c.pageId}</span>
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
                        setMetaPageId(c.pageId);
                        setMetaExtractError(null);
                        setMetaExtractNote(
                          `Selected ${c.name} (Page ID ${c.pageId}). Click Save Brand Settings to persist.`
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
          <span className="text-xs font-medium text-foreground">Apple App Store ID</span>
          <input
            value={appleAppId}
            onChange={(e) => setAppleAppId(e.target.value)}
            placeholder="e.g. 365595620"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
          />
        </label>

        <label className="space-y-1">
          <span className="text-xs font-medium text-foreground">
            Google Play Package ID
          </span>
          <input
            value={googlePlayId}
            onChange={(e) => setGooglePlayId(e.target.value)}
            placeholder="e.g. com.boursorama.android.clients"
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
          />
        </label>

        <label className="space-y-1 md:col-span-2">
          <span className="text-xs font-medium text-foreground">
            Pinned Offer &amp; Pricing URLs (one per line)
          </span>
          <textarea
            rows={2}
            value={offerUrlsText}
            onChange={(e) => setOfferUrlsText(e.target.value)}
            placeholder={`https://${brand.domain}/tarifs`}
            className="w-full rounded-lg border border-input bg-background px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-primary/20"
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="text-xs">
          {saveMessage && (
            <span className="inline-flex items-center gap-1 font-medium text-emerald-700">
              <Check className="size-3.5" /> {saveMessage}
            </span>
          )}
          {saveError && (
            <span className="inline-flex items-center gap-1 font-medium text-rose-700">
              <AlertTriangle className="size-3.5" /> {saveError}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <NotraButton type="button" variant="secondary" onClick={onClose}>
            Cancel
          </NotraButton>
          <NotraButton type="submit" variant="primary" disabled={saving}>
            {saving ? "Saving..." : "Save Brand Settings"}
          </NotraButton>
        </div>
      </div>
    </form>
  );
}
