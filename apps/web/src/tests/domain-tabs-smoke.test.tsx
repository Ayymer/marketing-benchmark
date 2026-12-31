// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost:3000/" }
import type {
  BrandInput,
  BrandingDraftRecord,
  BrandProfileRecord,
  CampaignRecord,
  ExternalCommsItemRecord,
  ObservationRecord,
  OfferRecord,
  SearchSnippetRecord,
  SecurityIncidentItemRecord,
} from "@perca/core/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider, useAuth } from "../auth";
import BrandingTabDefault, {
  BrandBrandingTab,
} from "../components/workspace/brand-tabs/branding-tab";
import CampaignsTabDefault, {
  BrandCampaignsTab,
} from "../components/workspace/brand-tabs/campaigns-tab";
import { BrandExternalTab } from "../components/workspace/brand-tabs/external-tab";
import OffersTabDefault, {
  BrandOffersTab,
} from "../components/workspace/brand-tabs/offers-tab";
import { BrandSecurityTab } from "../components/workspace/brand-tabs/security-tab";
import { setActiveWorkspaceId, WORKSPACE_ID_HEADER } from "../lib/api-client";

const BRAND_A: BrandInput = {
  id: "brand-a",
  domain: "boursobank.com",
  name: "BoursoBank",
  aliases: ["Boursorama"],
  position: 0,
  overrides: {
    entryUrl: "https://www.boursobank.com/",
    offerUrls: ["https://www.boursobank.com/tarifs"],
  },
};

const BRAND_B: BrandInput = {
  id: "brand-b",
  domain: "fortuneo.fr",
  name: "Fortuneo",
  aliases: [],
  position: 1,
  overrides: {},
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeProfile(
  overrides: Partial<BrandProfileRecord> = {},
): BrandProfileRecord {
  return {
    brandId: "brand-a",
    targetAudience: "Digital-first French retail banking customers",
    valueProposition: "La banque la moins chère depuis 18 ans",
    toneOfVoice: "Direct, transparent, price-forward",
    visualGuidelines: "Deep navy and magenta accents",
    editorialNotes: "Strong emphasis on €0 everyday card",
    lockedFields: ["valueProposition"],
    draftSources: [],
    reasonsToBelieve: [],
    showcaseItems: [],
    revision: 3,
    updatedAt: "2026-10-10T10:00:00.000Z",
    ...overrides,
  };
}

function makePendingDraft(
  overrides: Partial<BrandingDraftRecord> = {},
): BrandingDraftRecord {
  return {
    id: "draft-1",
    projectId: "proj-1",
    brandId: "brand-a",
    status: "pending",
    sourceAgent: "Perche Analyst",
    baseSnapshotFingerprint: "fp-abcdef123456",
    proposed: {
      profileFields: {
        toneOfVoice: "Confident, data-backed, savings-focused",
      },
    },
    citations: [
      {
        field: "toneOfVoice",
        evidenceRef: "homepage:obs-1",
        label: "Homepage",
        url: "https://www.boursobank.com/",
        inferred: true,
      },
    ],
    notes: "Refined tone after Q4 capture",
    revision: 1,
    createdAt: "2026-10-11T08:00:00.000Z",
    reviewedAt: null,
    isStale: false,
    conflictingLockedFields: [],
    ...overrides,
  };
}

function makeCampaign(overrides: Partial<CampaignRecord> = {}): CampaignRecord {
  return {
    id: "camp-1",
    projectId: "proj-1",
    brandId: "brand-a",
    name: "Pink Weekend Q4",
    status: "active",
    objective: "New account acquisition",
    targetAudience: "Mass market FR",
    keyMessage: "Jusqu'à 150€ offerts pour l'ouverture de votre compte",
    ctaText: "Ouvrir un compte",
    landingUrl: "https://www.boursobank.com/pink-weekend",
    startDate: "2026-09-01",
    endDate: null,
    estimatedReach: null,
    sourceType: "treg_meta_ads",
    channel: "meta",
    country: "FR",
    format: "image",
    theme: "everyday_banking",
    targetSegment: "mass_market",
    provenance: "observed",
    confidenceScore: 95,
    sourceCitations: [],
    ads: [
      {
        adArchiveId: "ad-999",
        headline: "Pink Weekend 150€",
        body: "Ouvrez votre compte gratuit aujourd'hui",
        ctaText: "Ouvrir un compte",
        platforms: ["facebook", "instagram"],
        startDate: "2026-09-01",
        snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-999",
        displayFormat: "IMAGE",
        cachedImageUrls: ["/api/media/asset-720p"],
        landingUrl: "javascript:alert(1)",
      },
    ],
    lockedFields: ["name"],
    linkedOffers: [{ id: "offer-1", title: "Carte Ultim", status: "active" }],
    revision: 2,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeOffer(overrides: Partial<OfferRecord> = {}): OfferRecord {
  return {
    id: "offer-1",
    projectId: "proj-1",
    brandId: "brand-a",
    title: "Carte Ultim",
    category: "Everyday Card",
    priceSummary: "0 €/mois sous condition d'utilisation",
    conditions: "1 paiement par mois sinon 9 €",
    welcomeBonus: "Jusqu'à 150 € offerts",
    targetInsight: "Travelers and digital natives",
    sourceUrl: "https://www.boursobank.com/banque/carte-ultim",
    status: "active",
    lockedFields: ["priceSummary"],
    position: 0,
    linkedCampaigns: [
      { id: "camp-1", name: "Pink Weekend Q4", status: "active" },
    ],
    revision: 4,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

function SwitchWorkspaceTestButton() {
  const { switchWorkspace } = useAuth();
  return (
    <button type="button" onClick={() => void switchWorkspace("ws-2")}>
      Switch To WS2
    </button>
  );
}

describe("M5b-3 Domain Tabs & Brand Library Tabs", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let createObjectUrlMock: ReturnType<typeof vi.fn>;
  let revokeObjectUrlMock: ReturnType<typeof vi.fn>;
  const origCreateObjectUrl = URL.createObjectURL;
  const origRevokeObjectUrl = URL.revokeObjectURL;

  beforeEach(() => {
    setActiveWorkspaceId("ws-1");
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    let urlCounter = 0;
    createObjectUrlMock = vi.fn(() => `blob:mock-object-${++urlCounter}`);
    revokeObjectUrlMock = vi.fn();
    URL.createObjectURL =
      createObjectUrlMock as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL =
      revokeObjectUrlMock as unknown as typeof URL.revokeObjectURL;
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    URL.createObjectURL = origCreateObjectUrl;
    URL.revokeObjectURL = origRevokeObjectUrl;
    setActiveWorkspaceId(null);
  });

  it("exposes clean default exports matching named exports for lazy chunks", () => {
    expect(BrandingTabDefault).toBe(BrandBrandingTab);
    expect(CampaignsTabDefault).toBe(BrandCampaignsTab);
    expect(OffersTabDefault).toBe(BrandOffersTab);
  });

  it("BrandingTab: default-deny viewer hides mutations, editor handles 409 draft conflict & snippet CRUD", async () => {
    const snippets: SearchSnippetRecord[] = [
      {
        id: "snip-1",
        projectId: "proj-1",
        brandId: "brand-a",
        engine: "Google",
        query: "boursobank carte gratuite",
        locale: "fr-FR",
        capturedDate: "2026-10-05",
        publisher: "BoursoBank",
        url: "https://www.boursobank.com/",
        snippet: "Carte bancaire gratuite sans condition de revenus.",
        createdAt: "2026-10-05T10:00:00.000Z",
        updatedAt: "2026-10-05T10:00:00.000Z",
      },
    ];

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        const headers = new Headers(init?.headers);
        expect(headers.get(WORKSPACE_ID_HEADER)).toBe("ws-1");
        expect(headers.get("authorization")).toBeNull();
        expect(init?.credentials).toBe("include");

        if (url.endsWith("/profile") && method === "GET") {
          return jsonResponse({ profile: makeProfile() });
        }
        if (url.includes("/captures?section=branding") && method === "GET") {
          return jsonResponse({ captures: [] });
        }
        if (url.endsWith("/branding/search-snippets") && method === "GET") {
          return jsonResponse({ snippets });
        }
        if (url.endsWith("/branding/drafts") && method === "GET") {
          return jsonResponse({ drafts: [makePendingDraft()] });
        }
        if (
          url.endsWith("/branding/drafts/draft-1/accept") &&
          method === "POST"
        ) {
          return jsonResponse(
            {
              error: "Draft was already reviewed by another analyst.",
              code: "REVISION_CONFLICT",
            },
            409,
          );
        }
        if (
          url.endsWith("/branding/search-snippets/snip-1") &&
          method === "DELETE"
        ) {
          snippets.length = 0;
          return jsonResponse({ deleted: true });
        }
        return jsonResponse({});
      },
    );

    // Viewer mode (canWrite omitted -> defaults to false)
    const { rerender } = render(
      <BrandBrandingTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        effectiveStartUrl="https://www.boursobank.com/"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    await screen.findByText("La banque la moins chère depuis 18 ans");
    expect(screen.queryByRole("button", { name: /^Edit$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Accept Draft/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Add Snippet/i })).toBeNull();

    // Editor mode (canWrite={true})
    rerender(
      <BrandBrandingTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        effectiveStartUrl="https://www.boursobank.com/"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    const acceptBtn = await screen.findByRole("button", {
      name: /Accept Draft/i,
    });
    fireEvent.click(acceptBtn);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Conflict \(409\): Draft was already reviewed/i,
      );
    });

    // Delete snippet
    fireEvent.click(
      screen.getByRole("button", {
        name: /Delete snippet boursobank carte gratuite/i,
      }),
    );
    await waitFor(() => {
      expect(
        screen.queryByText(/Carte bancaire gratuite sans condition/i),
      ).toBeNull();
    });
  });

  it("CampaignsTab & CampaignCard: scoped /api/media object URL lifecycle, owner-only EU reach gating, highlight & variants drawer", async () => {
    const campaign = makeCampaign();
    const offer = makeOffer();
    const enrichedRequests: string[] = [];

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        const headers = new Headers(init?.headers);
        expect(headers.get(WORKSPACE_ID_HEADER)).toBe("ws-1");
        expect(init?.credentials).toBe("include");

        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({ campaigns: [campaign] });
        }
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({ offers: [offer] });
        }
        if (url === "/api/media/asset-720p" && method === "GET") {
          return new Response(new Blob(["img-bytes"], { type: "image/jpeg" }), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }
        if (
          url.endsWith("/campaigns/camp-1/enrich-reach") &&
          method === "POST"
        ) {
          enrichedRequests.push(url);
          return jsonResponse({
            campaign,
            enrichedCount: 1,
            attemptedCount: 1,
            cachedCount: 0,
            warnings: [],
          });
        }
        if (
          url.endsWith("/campaigns/enrich-reach-batch") &&
          method === "POST"
        ) {
          enrichedRequests.push(url);
          return jsonResponse({
            processedCount: 1,
            enrichedCampaignCount: 1,
            unavailableCampaignCount: 0,
            remainingUnenrichedCount: 0,
            quotaReached: false,
            quotaMessage: null,
            results: [{ campaignId: "camp-1", status: "enriched" }],
            warnings: [],
            campaigns: [campaign],
          });
        }
        return jsonResponse({});
      },
    );

    // Editor (canWrite=true, isOwner=false): EU reach enrich MUST be hidden!
    const { rerender, unmount } = render(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={false}
        highlightCampaignId="camp-1"
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "Pink Weekend Q4" });
    expect(document.getElementById("campaign-folder-camp-1")).toHaveAttribute(
      "data-highlighted",
      "true",
    );
    expect(screen.queryByRole("button", { name: /Pull EU Reach/i })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Batch Enrich EU Reach/i }),
    ).toBeNull();

    // Cached /api/media/asset-720p fetched via scoped binary fetch -> object URL
    await waitFor(() => {
      expect(createObjectUrlMock).toHaveBeenCalled();
    });

    // Expand variants drawer and ensure javascript: landingUrl is NOT rendered as <a href="javascript:...">
    fireEvent.click(
      screen.getByRole("button", { name: /Show Variants & Creatives/i }),
    );
    await screen.findByText(/Deduplicated Creative Clusters/i);
    fireEvent.click(screen.getByRole("button", { name: /^1 ad$/i }));
    const landingEl = await screen.findByText("Landing");
    expect(landingEl.tagName).toBe("SPAN");

    // Owner (isOwner=true): EU reach enrich buttons appear and call owner endpoints
    rerender(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={true}
        highlightCampaignId="camp-1"
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    const pullBtn = await screen.findByRole("button", {
      name: /Pull EU Reach/i,
    });
    fireEvent.click(pullBtn);
    const batchBtn = screen.getByRole("button", {
      name: /Batch Enrich EU Reach/i,
    });
    fireEvent.click(batchBtn);

    await waitFor(() => {
      expect(enrichedRequests).toContain(
        "/api/projects/proj-1/brands/brand-a/campaigns/camp-1/enrich-reach",
      );
      expect(enrichedRequests).toContain(
        "/api/projects/proj-1/brands/brand-a/campaigns/enrich-reach-batch",
      );
    });

    // Unmount revokes all created object URLs
    unmount();
    expect(revokeObjectUrlMock).toHaveBeenCalled();
  });

  it("OffersTab: renders highlightOfferId, enforces viewer default-deny, and performs editor CRUD with 409 handling", async () => {
    const offers: OfferRecord[] = [makeOffer()];

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();

        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({ offers });
        }
        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({ campaigns: [] });
        }
        if (url.includes("/price-chart") && method === "GET") {
          return jsonResponse({ items: [] });
        }
        if (
          url.includes("/captures?section=offers_pricing") &&
          method === "GET"
        ) {
          return jsonResponse({ captures: [] });
        }
        if (url.endsWith("/offers") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as { title: string };
          const created = makeOffer({ id: "offer-2", title: body.title });
          offers.push(created);
          return jsonResponse({ offer: created }, 201);
        }
        return jsonResponse({});
      },
    );

    const { rerender } = render(
      <BrandOffersTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        highlightOfferId="offer-1"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    await screen.findByText("Carte Ultim");
    expect(document.getElementById("offer-card-offer-1")).toHaveAttribute(
      "data-highlighted",
      "true",
    );
    expect(screen.queryByRole("button", { name: /Add Offer/i })).toBeNull();

    // Enable write access and create an offer
    rerender(
      <BrandOffersTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        highlightOfferId="offer-1"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Add Offer/i }));
    fireEvent.change(screen.getByPlaceholderText(/Carte Ultim/i), {
      target: { value: "Compte Metal" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create Offer/i }));

    await screen.findByText("Compte Metal");
  });

  it("ExternalTab & SecurityTab: live CRUD, trust card, severity badges, viewer default-deny, and cross-brand scope isolation", async () => {
    const extItems: ExternalCommsItemRecord[] = [
      {
        id: "ext-1",
        projectId: "proj-1",
        brandId: "brand-a",
        title: "BoursoBank ranked #1 by MoneyVox",
        category: "comparison_site",
        summary: "Lowest everyday banking fees in 2026.",
        sourceUrl: "https://www.moneyvox.fr/banque/",
        publishedAt: "2026-10-01",
        sentiment: "positive",
        status: "published",
        humanLocked: false,
        citations: [],
        createdBy: "human",
        revision: 1,
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ];

    const secItems: SecurityIncidentItemRecord[] = [
      {
        id: "sec-1",
        projectId: "proj-1",
        brandId: "brand-a",
        title: "Mobile login outage (45 min)",
        category: "outage",
        severity: "high",
        summary: "Intermittent 503 errors on iOS app.",
        sourceUrl: "https://status.boursobank.com/",
        occurredAt: "2026-09-15",
        status: "published",
        humanLocked: true,
        citations: [],
        createdBy: "human",
        revision: 2,
        createdAt: "2026-09-15T00:00:00.000Z",
        updatedAt: "2026-09-15T00:00:00.000Z",
      },
    ];

    let resolveSlowBrandA!: (res: Response) => void;
    const slowBrandAPromise = new Promise<Response>((resolve) => {
      resolveSlowBrandA = resolve;
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();

        if (
          url.includes("/brands/brand-a/external-comms") &&
          method === "GET"
        ) {
          return jsonResponse({ items: extItems });
        }
        if (
          url.includes("/brands/brand-a/external-comms") &&
          method === "POST"
        ) {
          const body = JSON.parse(String(init?.body)) as { title: string };
          const created: ExternalCommsItemRecord = {
            id: "ext-2",
            projectId: "proj-1",
            brandId: "brand-a",
            title: body.title,
            category: "press",
            summary: "",
            sourceUrl: null,
            publishedAt: null,
            sentiment: "neutral",
            status: "published",
            humanLocked: false,
            citations: [],
            createdBy: "human",
            revision: 1,
            createdAt: "2026-10-02T00:00:00.000Z",
            updatedAt: "2026-10-02T00:00:00.000Z",
          };
          extItems.push(created);
          return jsonResponse({ item: created }, 201);
        }
        if (
          url.includes("/brands/brand-a/security-incidents") &&
          method === "GET"
        ) {
          return slowBrandAPromise;
        }
        if (
          url.includes("/brands/brand-b/security-incidents") &&
          method === "GET"
        ) {
          return jsonResponse({ items: [] });
        }
        return jsonResponse({});
      },
    );

    // 1. ExternalTab viewer default-deny + editor create
    const { rerender: rerenderExt } = render(
      <BrandExternalTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
      />,
    );
    await screen.findByText("BoursoBank ranked #1 by MoneyVox");
    expect(
      screen.queryByRole("button", { name: /Add External Mention/i }),
    ).toBeNull();

    rerenderExt(
      <BrandExternalTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: /Add External Mention/i }),
    );
    fireEvent.change(screen.getByPlaceholderText(/named best online bank/i), {
      target: { value: "Les Echos CEO interview" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create Entry/i }));
    await screen.findByText("Les Echos CEO interview");

    // 2. SecurityTab trust card + cross-brand scope isolation race check
    const trustObs: ObservationRecord = {
      id: "obs-trust",
      runId: "run-1",
      projectId: "proj-1",
      brandId: "brand-a",
      capability: "comms_martech",
      provider: "dns_robots",
      endpoint: "boursobank.com",
      status: "ok",
      fetchedAt: "2026-10-01T10:00:00.000Z",
      schemaVersion: "1.0.0",
      typedValue: {
        dns: {
          spfPresent: true,
          dmarcPresent: true,
          dmarcPolicy: "reject",
        },
        robotsTxt: {
          reachable: true,
          aiBotsMentioned: ["GPTBot", "ClaudeBot"],
        },
      },
      links: [],
      warnings: [],
      error: null,
      costUsd: 0,
      cached: false,
      latencyMs: 42,
      evidence: {
        summary: "DNS SPF/DMARC and robots.txt checked",
        rawUrl: "https://boursobank.com/robots.txt",
      },
    };

    const { rerender: rerenderSec } = render(
      <BrandSecurityTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        trustObs={trustObs}
        devMode={false}
      />,
    );

    expect(
      screen.getByText(/Strict anti-spoofing email protection is enforced/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Log Incident/i })).toBeNull();

    // Switch immediately to Brand B (Workspace 2) BEFORE Brand A's slow GET resolves!
    rerenderSec(
      <BrandSecurityTab
        projectId="proj-1"
        brand={BRAND_B}
        workspaceId="ws-2"
        devMode={false}
      />,
    );

    await screen.findByText(/No security incidents logged/i);

    // Now resolve the stale Brand A response — it MUST NOT leak into Brand B!
    resolveSlowBrandA(jsonResponse({ items: secItems }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Mobile login outage (45 min)")).toBeNull();
  });

  it("P0.1, P0.7 & P0.8: failed profile GET blocks Edit/Accept with Retry, revision 0 works, Cancel restores locks, showcase-only draft is visible", async () => {
    let profileAttempts = 0;
    let acceptBody: Record<string, unknown> | null = null;

    const showcaseDraft = makePendingDraft({
      id: "draft-showcase",
      proposed: {
        showcaseItems: [
          {
            id: "sc-1",
            kind: "brand_visual",
            title: "Q4 Hero Banner",
            imageUrl: "/api/captures/../secret/file",
            signaturePhrase: "0€ par mois sans frais cachés",
            visualCue: "High-contrast navy card",
            takeaway: "Reinforces price leadership",
            sourceLabel: "Homepage Hero",
            sourceUrl: "https://www.boursobank.com/",
            capturedAt: "2026-10-10",
            inferred: false,
          },
        ],
      },
      citations: [],
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/profile") && method === "GET") {
          profileAttempts += 1;
          if (profileAttempts === 1) {
            return jsonResponse({ error: "Service unavailable" }, 503);
          }
          return jsonResponse({
            profile: makeProfile({ revision: 0, lockedFields: [] }),
          });
        }
        if (url.includes("/captures?section=branding")) {
          return jsonResponse({ captures: [] });
        }
        if (url.endsWith("/branding/search-snippets")) {
          return jsonResponse({ snippets: [] });
        }
        if (url.endsWith("/branding/drafts") && method === "GET") {
          return jsonResponse({ drafts: [showcaseDraft] });
        }
        if (
          url.endsWith("/branding/drafts/draft-showcase/accept") &&
          method === "POST"
        ) {
          acceptBody = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          return jsonResponse({
            draft: { ...showcaseDraft, status: "accepted" },
            profile: makeProfile({ revision: 1, lockedFields: [] }),
          });
        }
        return jsonResponse({});
      },
    );

    render(
      <BrandBrandingTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        effectiveStartUrl="https://www.boursobank.com/"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    // P0.1: After 503, Edit and Accept Draft are disabled, and Retry Load is shown
    const retryBtn = await screen.findByRole("button", { name: /Retry Load/i });
    expect(screen.getByRole("button", { name: /^Edit$/i })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: /Accept Draft/i }),
    ).toBeDisabled();

    // P0.8: Showcase-only draft content is visible before approval
    expect(screen.getByText("Q4 Hero Banner")).toBeInTheDocument();
    expect(
      screen.getByText(/Accepting replaces the existing visual showcase/i),
    ).toBeInTheDocument();

    // Retry succeeds with revision 0 -> Edit and Accept Draft become enabled
    fireEvent.click(retryBtn);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Edit$/i })).toBeEnabled();
      expect(
        screen.getByRole("button", { name: /Accept Draft/i }),
      ).toBeEnabled();
    });

    // P0.7: Entering Edit disables Draft from Capture, and Cancel restores persisted locks
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    expect(
      screen.getByRole("button", { name: /Draft from Capture/i }),
    ).toBeDisabled();
    const lockButtons = screen.getAllByRole("button", { name: /Unlocked/i });
    const firstLock = lockButtons[0];
    if (!firstLock) throw new Error("Expected at least one lock button");
    fireEvent.click(firstLock);
    const cancelBtn = screen.getAllByRole("button", { name: /Cancel/i })[0];
    if (!cancelBtn) throw new Error("Expected Cancel button");
    fireEvent.click(cancelBtn);
    expect(screen.queryByText("Human Curated")).toBeNull();

    // Accepting draft sends expectedProfileRevision: 0
    fireEvent.click(screen.getByRole("button", { name: /Accept Draft/i }));
    await waitFor(() => {
      expect(acceptBody).toEqual({ expectedProfileRevision: 0 });
    });
  });

  it("P0.2, P0.3 & P0.4: OffersTab uses atomic create_metric_row (409 preserves input), invalidates deleted row editor, and omits unchanged campaignIds", async () => {
    const patchBodies: Record<string, unknown>[] = [];
    const postBodies: Record<string, unknown>[] = [];
    const priceItems = [
      {
        id: "pc-1",
        projectId: "proj-1",
        brandId: "brand-a",
        metricKey: "account_fee",
        metricLabel: "Account fee",
        valueText: "€0",
        notes: "No conditions",
        sourceUrl: "https://www.boursobank.com/tarifs",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ];

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({ offers: [makeOffer()] });
        }
        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({ campaigns: [makeCampaign()] });
        }
        if (url.includes("/price-chart") && method === "GET") {
          return jsonResponse({ items: priceItems });
        }
        if (url.includes("/captures?section=offers_pricing")) {
          return jsonResponse({ captures: [] });
        }
        if (url.endsWith("/price-chart") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          postBodies.push(body);
          if (body.action === "create_metric_row") {
            return jsonResponse(
              {
                error: 'Metric "Account fee" already exists.',
                code: "METRIC_ALREADY_EXISTS",
              },
              409,
            );
          }
          return jsonResponse({ item: priceItems[0] });
        }
        if (url.includes("/price-chart?itemId=pc-1") && method === "DELETE") {
          priceItems.length = 0;
          return jsonResponse({ deleted: true });
        }
        if (url.endsWith("/offers/offer-1") && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          patchBodies.push(body);
          return jsonResponse({ offer: makeOffer({ revision: 5 }) });
        }
        return jsonResponse({});
      },
    );

    render(
      <BrandOffersTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    await screen.findByText("Account fee");

    // P0.1 & P0.2: Adding existing metric uses single atomic create_metric_row, surfaces 409, preserves entered label
    const labelInput = screen.getByPlaceholderText(/Custom metric/i);
    fireEvent.change(labelInput, { target: { value: "Account fee" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Row/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Duplicate metric \(409\)/i,
      );
    });
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]).toEqual({
      action: "create_metric_row",
      brandId: "brand-a",
      metricLabel: "Account fee",
    });
    expect(labelInput).toHaveValue("Account fee");

    // P0.3: Opening editor for Account fee and deleting it closes the editor immediately
    fireEvent.click(
      screen.getByRole("button", { name: /Edit price row Account fee/i }),
    );
    expect(
      screen.getByRole("button", { name: /Save Row/i }),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: /Delete price row Account fee/i }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Save Row/i })).toBeNull();
    });

    // P0.4: Editing offer title without changing linked campaigns omits campaignIds
    fireEvent.click(
      screen.getByRole("button", { name: /Edit offer Carte Ultim/i }),
    );
    fireEvent.change(screen.getByDisplayValue("Carte Ultim"), {
      target: { value: "Carte Ultim Pro" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(patchBodies.length).toBe(1);
    });
    expect(patchBodies[0]).not.toHaveProperty("campaignIds");
    expect(patchBodies[0]).toMatchObject({
      title: "Carte Ultim Pro",
      expectedRevision: 4,
    });
  });

  it("P0.5, P0.6 & P0.9: ExternalTab keys on active workspace when omitted, ignores stale initial GET after write, and sends only dirty fields", async () => {
    const patchBodies: Record<string, unknown>[] = [];
    const itemsWs1: ExternalCommsItemRecord[] = [
      {
        id: "ext-iso",
        projectId: "proj-1",
        brandId: "brand-a",
        title: "Original Press Hit",
        category: "press",
        summary: "Full summary",
        sourceUrl: "https://example.com/article",
        publishedAt: "2026-10-01T14:30:00.000Z",
        sentiment: "positive",
        status: "published",
        humanLocked: false,
        citations: [],
        createdBy: "human",
        revision: 2,
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ];

    let getCountWs1 = 0;
    let resolveSlowInitialGet!: (res: Response) => void;
    const slowInitialGetPromise = new Promise<Response>((resolve) => {
      resolveSlowInitialGet = resolve;
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        const ws = new Headers(init?.headers).get(WORKSPACE_ID_HEADER);

        if (url.endsWith("/external-comms") && method === "GET") {
          if (ws === "ws-2") {
            return jsonResponse({ items: [] });
          }
          getCountWs1 += 1;
          if (getCountWs1 === 1) {
            return slowInitialGetPromise;
          }
          return jsonResponse({ items: itemsWs1 });
        }
        if (url.endsWith("/external-comms") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as { title: string };
          const created: ExternalCommsItemRecord = {
            id: "ext-new",
            projectId: "proj-1",
            brandId: "brand-a",
            title: body.title,
            category: "press",
            summary: "Full summary",
            sourceUrl: "https://example.com/article",
            publishedAt: "2026-10-01T14:30:00.000Z",
            sentiment: "positive",
            status: "published",
            humanLocked: false,
            citations: [],
            createdBy: "human",
            revision: 1,
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          };
          itemsWs1.push(created);
          return jsonResponse({ item: created }, 201);
        }
        if (url.endsWith("/external-comms/ext-iso") && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          patchBodies.push(body);
          return jsonResponse({
            item: { ...itemsWs1[0], ...body, revision: 3 },
          });
        }
        return jsonResponse({});
      },
    );

    setActiveWorkspaceId("ws-1");
    // Omit workspaceId prop intentionally (P0.5)
    const { rerender } = render(
      <BrandExternalTab projectId="proj-1" brand={BRAND_A} canWrite={true} />,
    );

    // Create while initial GET is still in flight (P0.6)
    fireEvent.click(
      screen.getByRole("button", { name: /Add External Mention/i }),
    );
    fireEvent.change(screen.getByPlaceholderText(/named best online bank/i), {
      target: { value: "Created While Loading" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create Entry/i }));
    await screen.findByText("Created While Loading");

    // Resolve the delayed initial GET with empty list — it MUST NOT erase the new item!
    resolveSlowInitialGet(jsonResponse({ items: [] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText("Created While Loading")).toBeInTheDocument();

    // P0.9: Edit only title on ext-iso — must NOT send truncated publishedAt
    fireEvent.click(
      screen.getByRole("button", { name: /Edit mention Original Press Hit/i }),
    );
    fireEvent.change(screen.getByDisplayValue("Original Press Hit"), {
      target: { value: "Updated Press Hit" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(patchBodies.length).toBe(1);
    });
    expect(patchBodies[0]).toEqual({
      title: "Updated Press Hit",
      expectedRevision: 2,
    });

    // P0.5: Switch active workspace to ws-2 without workspaceId prop and rerender
    setActiveWorkspaceId("ws-2");
    rerender(
      <BrandExternalTab projectId="proj-1" brand={BRAND_A} canWrite={true} />,
    );
    expect(screen.queryByText("Created While Loading")).toBeNull();
    await screen.findByText(/No external mentions logged yet/i);
  });

  it("P0.10, P0.11 & P1-Sec.1/2: CampaignsTab surfaces quota-stopped batch result, never fetches cachedVideoUrl or dot-segment path into img, and uses cache: no-store + redirect: error", async () => {
    const fetchedUrls: Array<{
      url: string;
      cache: RequestCache | undefined;
      redirect: RequestRedirect | undefined;
    }> = [];

    const videoCampaign = makeCampaign({
      id: "camp-vid",
      name: "Video Campaign",
      ads: [
        {
          adArchiveId: "ad-vid-1",
          headline: "Watch Now",
          body: "Video body",
          ctaText: "Learn More",
          platforms: ["instagram"],
          startDate: "2026-09-10",
          snapshotUrl: "https://www.facebook.com/ads/library/?id=ad-vid-1",
          displayFormat: "VIDEO",
          cachedVideoUrl: "/api/media/video-stream-mp4",
          cachedThumbnailUrl: "/api/media/thumb-720p",
          videoPreviewUrl: "https://cdn.example.com/fallback-thumb.jpg",
        },
        {
          adArchiveId: "ad-bad-path",
          headline: "Bad Path",
          body: "Dot segment",
          ctaText: "Go",
          platforms: ["facebook"],
          startDate: "2026-09-11",
          snapshotUrl: null,
          cachedImageUrls: ["/api/captures/../secret/file"],
        },
      ],
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        fetchedUrls.push({
          url,
          cache: init?.cache,
          redirect: init?.redirect,
        });

        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({ campaigns: [videoCampaign] });
        }
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({ offers: [] });
        }
        if (url === "/api/media/thumb-720p" && method === "GET") {
          return new Response(new Blob(["jpeg"], { type: "image/jpeg" }), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
          });
        }
        if (
          url.endsWith("/campaigns/enrich-reach-batch") &&
          method === "POST"
        ) {
          return jsonResponse({
            processedCount: 1,
            enrichedCampaignCount: 0,
            unavailableCampaignCount: 0,
            remainingUnenrichedCount: 2,
            quotaReached: true,
            quotaMessage: "Daily free EU DSA quota exhausted.",
            results: [{ campaignId: "camp-vid", status: "stopped_quota" }],
            warnings: [],
            campaigns: [videoCampaign],
          });
        }
        return jsonResponse({});
      },
    );

    render(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={true}
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "Video Campaign" });

    // P0.11 + P1-Sec.1/2: thumb fetched with no-store & redirect: error; video & dot-segment NEVER fetched
    await waitFor(() => {
      const thumbReq = fetchedUrls.find(
        (r) => r.url === "/api/media/thumb-720p",
      );
      expect(thumbReq).toBeDefined();
      expect(thumbReq?.cache).toBe("no-store");
      expect(thumbReq?.redirect).toBe("error");
    });
    expect(fetchedUrls.some((r) => r.url.includes("video-stream-mp4"))).toBe(
      false,
    );
    expect(fetchedUrls.some((r) => r.url.includes("secret"))).toBe(false);

    // P0.10: Batch quota stop surfaces honest quota error (0 enriched, not 1 updated)
    fireEvent.click(
      screen.getByRole("button", { name: /Batch Enrich EU Reach/i }),
    );
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Batch stopped by quota: 0 enriched out of 1 attempted \(2 remaining\)/i,
      );
    });
  });

  it("Round 2 P0.2, P0.6 & P1-Sec.1: Group Imported Ads during initial GET clears loading, partial link delta retains new revision, and absolute same-origin URLs are scoped or blocked", async () => {
    const origin = window.location.origin;
    const fetched: Array<{
      url: string;
      cache: RequestCache | undefined;
      redirect: RequestRedirect | undefined;
    }> = [];
    const patchRevisions: Array<{
      expectedRevision: unknown;
      linkOfferId?: unknown;
    }> = [];
    let failFirstLink = true;
    let grouped = false;

    const offer2 = makeOffer({ id: "offer-2", title: "Livret Boosté" });
    const absOriginCampaign = makeCampaign({
      id: "camp-abs",
      name: "Same Origin Test",
      revision: 2,
      linkedOffers: [],
      ads: [
        {
          adArchiveId: "ad-abs-1",
          headline: "Abs Media",
          body: "Body",
          ctaText: "Go",
          platforms: ["facebook"],
          startDate: "2026-09-10",
          snapshotUrl: null,
          cachedImageUrls: [`${origin}/api/media/abs-same-origin`],
        },
        {
          adArchiveId: "ad-abs-2",
          headline: "Abs Session",
          body: "Body 2",
          ctaText: "Go",
          platforms: ["instagram"],
          startDate: "2026-09-11",
          snapshotUrl: null,
          cachedImageUrls: [`${origin}/api/session`],
        },
      ],
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        fetched.push({ url, cache: init?.cache, redirect: init?.redirect });

        if (url.endsWith("/campaigns") && method === "GET") {
          if (!grouped) {
            return new Promise<Response>(() => {
              // Intentionally hang initial GET until aborted by Group Imported Ads
            });
          }
          return jsonResponse({ campaigns: [absOriginCampaign] });
        }
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({ offers: [offer2] });
        }
        if (url.endsWith("/campaigns") && method === "POST") {
          grouped = true;
          return jsonResponse({
            hadImportedAds: true,
            totalAdsGrouped: 2,
            createdCount: 1,
            updatedCount: 0,
            campaigns: [absOriginCampaign],
          });
        }
        if (url === "/api/media/abs-same-origin" && method === "GET") {
          return new Response(new Blob(["png"], { type: "image/png" }), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        if (url.endsWith("/campaigns/camp-abs") && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          patchRevisions.push({
            expectedRevision: body.expectedRevision,
            linkOfferId: body.linkOfferId,
          });
          if (body.linkOfferId && failFirstLink) {
            failFirstLink = false;
            return jsonResponse({ error: "Transient link error" }, 500);
          }
          const nextRev = Number(body.expectedRevision ?? 2) + 1;
          return jsonResponse({
            campaign: {
              ...absOriginCampaign,
              revision: nextRev,
              linkedOffers: body.linkOfferId
                ? [{ id: String(body.linkOfferId), title: "Livret Boosté" }]
                : absOriginCampaign.linkedOffers,
            },
          });
        }
        return jsonResponse({});
      },
    );

    render(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={true}
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    // P0.2: Click Group Imported Ads while initial GET is pending -> replacement GET clears loading
    fireEvent.click(
      screen.getByRole("button", { name: /Group Imported Ads/i }),
    );
    await screen.findByRole("heading", { name: "Same Origin Test" });

    // P1-Sec.1: Absolute same-origin /api/media/abs-same-origin routed via scoped fetch, /api/session blocked
    await waitFor(() => {
      const mediaReq = fetched.find(
        (f) => f.url === "/api/media/abs-same-origin",
      );
      expect(mediaReq).toBeDefined();
      expect(mediaReq?.cache).toBe("no-store");
      expect(mediaReq?.redirect).toBe("error");
    });
    expect(fetched.some((f) => f.url.includes("/api/session"))).toBe(false);

    // P0.6: Partial commit (field PATCH succeeds rev 2->3, link PATCH fails) -> retry uses rev 3!
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("Same Origin Test"), {
      target: { value: "Same Origin Renamed" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Livret Boosté/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Campaign fields were saved \(rev 3\)/i,
      );
    });

    // Retry Save Changes -> skips already-committed field PATCH and retries link PATCH with rev 3
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(patchRevisions.length).toBe(3);
    });
    expect(patchRevisions[0]?.expectedRevision).toBe(2);
    expect(patchRevisions[1]?.expectedRevision).toBe(3);
    expect(patchRevisions[2]?.expectedRevision).toBe(3);
    expect(patchRevisions[2]?.linkOfferId).toBe("offer-2");
  });

  it("Round 2 P0.3, P0.4 & P1-Sec.2: cross-mount pending write coordination, in-flight draft preservation, and reactive AuthProvider switch without rerender", async () => {
    const itemsByWs: Record<string, ExternalCommsItemRecord[]> = {
      "ws-1": [
        {
          id: "ext-ws1",
          projectId: "proj-1",
          brandId: "brand-a",
          title: "WS1 Private Mention",
          category: "press",
          summary: "WS1 only",
          sourceUrl: null,
          publishedAt: null,
          sentiment: "neutral",
          status: "published",
          humanLocked: false,
          citations: [],
          createdBy: "human",
          revision: 1,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
      ],
      "ws-2": [
        {
          id: "ext-ws2",
          projectId: "proj-1",
          brandId: "brand-a",
          title: "WS2 Mention",
          category: "press",
          summary: "WS2 only",
          sourceUrl: null,
          publishedAt: null,
          sentiment: "positive",
          status: "published",
          humanLocked: false,
          citations: [],
          createdBy: "human",
          revision: 1,
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
        },
      ],
    };

    let resolveDelayedPost!: (res: Response) => void;
    const delayedPostPromise = new Promise<Response>((resolve) => {
      resolveDelayedPost = resolve;
    });

    const mockFetch = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        const ws = new Headers(init?.headers).get(WORKSPACE_ID_HEADER) || "";

        if (url === "/api/session" && method === "GET") {
          const targetWs = ws || "ws-1";
          return jsonResponse({
            user: { id: "u-1", email: "a@b.com", name: "Alice" },
            activeWorkspaceId: targetWs,
            role: "owner",
            memberships: [
              { workspaceId: "ws-1", workspaceName: "WS 1", role: "owner" },
              { workspaceId: "ws-2", workspaceName: "WS 2", role: "owner" },
            ],
            requiresWorkspaceSelection: false,
          });
        }
        if (url.endsWith("/external-comms") && method === "GET") {
          return jsonResponse({ items: itemsByWs[ws] ?? [] });
        }
        if (url.endsWith("/external-comms") && method === "POST") {
          return delayedPostPromise;
        }
        return jsonResponse({});
      },
    );
    vi.stubGlobal("fetch", mockFetch);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <AuthProvider
          fetch={mockFetch as unknown as typeof globalThis.fetch}
          initialSession={{
            user: { id: "u-1", email: "a@b.com", name: "Alice" },
            activeWorkspaceId: "ws-1",
            role: "owner",
            memberships: [
              { workspaceId: "ws-1", workspaceName: "WS 1", role: "owner" },
              { workspaceId: "ws-2", workspaceName: "WS 2", role: "owner" },
            ],
            requiresWorkspaceSelection: false,
          }}
        >
          <SwitchWorkspaceTestButton />
          <BrandExternalTab
            projectId="proj-1"
            brand={BRAND_A}
            canWrite={true}
          />
        </AuthProvider>
      </QueryClientProvider>,
    );

    await screen.findByText("WS1 Private Mention");

    // P0.4: Start saving a new entry, keep typing while POST is pending -> form stays open with newer draft!
    fireEvent.click(
      screen.getByRole("button", { name: /Add External Mention/i }),
    );
    const titleInput = screen.getByPlaceholderText(/named best online bank/i);
    fireEvent.change(titleInput, { target: { value: "First Draft" } });
    fireEvent.click(screen.getByRole("button", { name: /Create Entry/i }));
    fireEvent.change(titleInput, { target: { value: "First Draft + Edits" } });

    const createdItem: ExternalCommsItemRecord = {
      id: "ext-created",
      projectId: "proj-1",
      brandId: "brand-a",
      title: "First Draft",
      category: "press",
      summary: "",
      sourceUrl: null,
      publishedAt: null,
      sentiment: "neutral",
      status: "published",
      humanLocked: false,
      citations: [],
      createdBy: "human",
      revision: 1,
      createdAt: "2026-10-02T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
    };
    itemsByWs["ws-1"]?.push(createdItem);
    resolveDelayedPost(jsonResponse({ item: createdItem }, 201));

    await waitFor(() => {
      // Newer draft is preserved and button switched to Save Changes (retained ID!)
      expect(
        screen.getByDisplayValue("First Draft + Edits"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Save Changes/i }),
      ).toBeInTheDocument();
    });

    // P1-Sec.2: Switch workspace via AuthProvider WITHOUT manual parent rerender!
    fireEvent.click(screen.getByRole("button", { name: /Switch To WS2/i }));
    await screen.findByText("WS2 Mention");
    expect(screen.queryByText("WS1 Private Mention")).toBeNull();
  });

  it("Round 2 P0.5 & P0.7: Branding Edit disables Accept Draft and showcase approval displays exact full URL", async () => {
    const fullImageUrl =
      "https://cdn.boursobank.com:8443/hero/banner.png?variant=q4&token=abc";
    const showcaseDraft = makePendingDraft({
      id: "draft-full-url",
      proposed: {
        showcaseItems: [
          {
            id: "sc-url",
            kind: "brand_visual",
            title: "Full URL Showcase",
            imageUrl: fullImageUrl,
            signaturePhrase: "Zero fee banking",
            visualCue: "Magenta accent",
            takeaway: "Price leadership",
            sourceLabel: "Homepage",
            sourceUrl: "https://www.boursobank.com/",
            capturedAt: "2026-10-10",
            inferred: false,
          },
        ],
      },
      citations: [],
    });

    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/profile")) {
        return jsonResponse({ profile: makeProfile() });
      }
      if (url.endsWith("/branding/drafts")) {
        return jsonResponse({ drafts: [showcaseDraft] });
      }
      if (url.includes("/captures")) return jsonResponse({ captures: [] });
      if (url.endsWith("/search-snippets"))
        return jsonResponse({ snippets: [] });
      return jsonResponse({});
    });

    render(
      <BrandBrandingTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        effectiveStartUrl="https://www.boursobank.com/"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    // P0.7: Exact full URL (scheme, port, path, query) is visible for inspection
    expect(await screen.findByText(fullImageUrl)).toBeInTheDocument();

    // P0.5: Entering Edit disables Accept Draft
    const editBtn = screen.getByRole("button", { name: /^Edit$/i });
    const acceptBtn = screen.getByRole("button", { name: /Accept Draft/i });
    expect(acceptBtn).toBeEnabled();
    fireEvent.click(editBtn);
    expect(acceptBtn).toBeDisabled();
  });

  it("Round 4 P0.1: Offers Add Row persists metricLabel and valueText in a single atomic POST and preserves both on 409", async () => {
    const postPayloads: Array<Record<string, unknown>> = [];
    let failConflict = true;

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({
            offers: [],
            priceChartItems: [],
          });
        }
        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({ campaigns: [] });
        }
        if (url.includes("/captures")) return jsonResponse({ captures: [] });
        if (url.endsWith("/price-chart") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          postPayloads.push(body);
          if (failConflict) {
            failConflict = false;
            return jsonResponse(
              { error: 'Metric "Account fee" already exists' },
              409,
            );
          }
          return jsonResponse(
            {
              item: {
                id: "pc-new",
                projectId: "proj-1",
                brandId: "brand-a",
                metricKey: "account_fee",
                metricLabel: String(body.metricLabel),
                valueText: String(body.valueText ?? ""),
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-12T00:00:00.000Z",
              },
            },
            201,
          );
        }
        return jsonResponse({});
      },
    );

    render(
      <BrandOffersTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    await screen.findByText(/Price Chart \(Grille tarifaire\)/i);

    const labelInput = screen.getByPlaceholderText(/Custom metric/i);
    const valueInput = screen.getByPlaceholderText(/Value \(e\.g\./i);
    fireEvent.change(labelInput, { target: { value: "Account fee" } });
    fireEvent.change(valueInput, { target: { value: "0 € / mois" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Row/i }));

    // 409 conflict preserves both entered values and only sent 1 POST
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /already exists|conflict/i,
      );
    });
    expect(postPayloads.length).toBe(1);
    expect(postPayloads[0]).toMatchObject({
      action: "create_metric_row",
      metricLabel: "Account fee",
      valueText: "0 € / mois",
    });
    expect(screen.getByDisplayValue("Account fee")).toBeInTheDocument();
    expect(screen.getByDisplayValue("0 € / mois")).toBeInTheDocument();

    // Retry with distinct metric persists both in a single atomic POST
    fireEvent.change(labelInput, { target: { value: "Metal Card Fee" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Row/i }));
    await waitFor(() => {
      expect(postPayloads.length).toBe(2);
    });
    expect(postPayloads[1]).toMatchObject({
      action: "create_metric_row",
      metricLabel: "Metal Card Fee",
      valueText: "0 € / mois",
    });
  });

  it("Round 4 P0.2 & P0.3: Campaign retry preserves auto-locked fields and missing link target keeps editor open with updated revision", async () => {
    const patchBodies: Array<Record<string, unknown>> = [];
    const baseCamp = makeCampaign({
      id: "camp-lock",
      name: "Initial Name",
      revision: 4,
      lockedFields: [],
      linkedOffers: [],
    });
    const offerDeleted = makeOffer({
      id: "offer-deleted",
      title: "Deleted Offer",
    });

    let linkAttempts = 0;
    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({ campaigns: [baseCamp] });
        }
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({ offers: [offerDeleted] });
        }
        if (url.endsWith("/campaigns/camp-lock") && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          patchBodies.push(body);
          if (body.name) {
            // Server auto-locks "name" when renamed
            return jsonResponse({
              campaign: {
                ...baseCamp,
                name: String(body.name),
                revision: 5,
                lockedFields: ["name"],
              },
            });
          }
          if (body.linkOfferId) {
            linkAttempts += 1;
            if (linkAttempts === 1) {
              return jsonResponse({ error: "Temporary network blip" }, 500);
            }
            // Simulate deleted offer target: revision bumps to 6, but linkedOffers does NOT include offer-deleted
            return jsonResponse({
              campaign: {
                ...baseCamp,
                name: "Renamed Campaign",
                revision: 6,
                lockedFields: ["name"],
                linkedOffers: [],
              },
            });
          }
        }
        return jsonResponse({});
      },
    );

    render(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={false}
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "Initial Name" });
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.change(screen.getByDisplayValue("Initial Name"), {
      target: { value: "Renamed Campaign" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Deleted Offer/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    // Field PATCH succeeded (rev 5, auto-locked "name"), first link PATCH failed
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Campaign fields were saved \(rev 5\)/i,
      );
    });

    // Retry Save Changes -> must NOT re-send field PATCH (no lockedFields wipe!), only linkOfferId at rev 5
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    // Missing link target (rev 6, linkedOffers still []) keeps editor open and reports unresolved link
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /could not be linked/i,
      );
    });
    expect(patchBodies.length).toBe(3);
    expect(patchBodies[0]).toMatchObject({
      name: "Renamed Campaign",
      expectedRevision: 4,
    });
    expect(patchBodies[1]).toMatchObject({
      linkOfferId: "offer-deleted",
      expectedRevision: 5,
    });
    expect(patchBodies[2]).toMatchObject({
      linkOfferId: "offer-deleted",
      expectedRevision: 5,
    });
    // Editor remains open because link was not confirmed
    expect(screen.getByDisplayValue("Renamed Campaign")).toBeInTheDocument();
  });

  it("Round 4 P0.4 & P0.6: Branding serializes concurrent draft acceptances, disables Draft from Capture during acceptance, and awaits in-flight snippet writes on remount", async () => {
    const draftA = makePendingDraft({
      id: "draft-a",
      sourceAgent: "Agent A",
    });
    const draftB = makePendingDraft({
      id: "draft-b",
      sourceAgent: "Agent B",
    });

    let resolveAcceptA!: (res: Response) => void;
    const acceptAPromise = new Promise<Response>((resolve) => {
      resolveAcceptA = resolve;
    });

    let resolveSnippetPost!: (res: Response) => void;
    const snippetPostPromise = new Promise<Response>((resolve) => {
      resolveSnippetPost = resolve;
    });

    let snippetCommitted = false;
    let remountSnippetGetCount = 0;

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/profile") && method === "GET") {
          return jsonResponse({ profile: makeProfile({ revision: 2 }) });
        }
        if (url.endsWith("/branding/drafts") && method === "GET") {
          return jsonResponse({ drafts: [draftA, draftB] });
        }
        if (url.includes("/captures")) return jsonResponse({ captures: [] });
        if (url.endsWith("/search-snippets") && method === "GET") {
          if (snippetCommitted) {
            remountSnippetGetCount += 1;
            return jsonResponse({
              snippets: [
                {
                  id: "snip-1",
                  projectId: "proj-1",
                  brandId: "brand-a",
                  engine: "Google",
                  query: "boursobank",
                  locale: "fr-FR",
                  capturedDate: "2026-10-12",
                  publisher: "MoneyVox",
                  url: "https://www.moneyvox.fr/test",
                  snippet: "Best online bank",
                  createdAt: "2026-10-12T00:00:00.000Z",
                },
              ],
            });
          }
          return jsonResponse({ snippets: [] });
        }
        if (url.endsWith("/branding/drafts/draft-a/accept")) {
          return acceptAPromise;
        }
        if (url.endsWith("/search-snippets") && method === "POST") {
          return snippetPostPromise;
        }
        return jsonResponse({});
      },
    );

    const { unmount } = render(
      <BrandBrandingTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        effectiveStartUrl="https://www.boursobank.com/"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    await screen.findByText(/Agent A/i);
    const acceptButtons = screen.getAllByRole("button", {
      name: /Accept Draft/i,
    });
    const rejectButtons = screen.getAllByRole("button", { name: /^Reject$/i });
    const draftCaptureBtn = screen.getByRole("button", {
      name: /Draft from Capture/i,
    });
    const editBtn = screen.getByRole("button", { name: /^Edit$/i });

    // P0.6: Clicking Accept on Draft A disables Draft B's Accept/Reject, Edit, AND Draft from Capture
    const firstAcceptBtn = acceptButtons[0];
    if (!firstAcceptBtn) throw new Error("Expected first accept button");
    fireEvent.click(firstAcceptBtn);
    expect(acceptButtons[0]).toBeDisabled();
    expect(acceptButtons[1]).toBeDisabled();
    expect(rejectButtons[0]).toBeDisabled();
    expect(rejectButtons[1]).toBeDisabled();
    expect(draftCaptureBtn).toBeDisabled();
    expect(editBtn).toBeDisabled();

    resolveAcceptA(
      jsonResponse({
        draft: { ...draftA, status: "accepted" },
        profile: makeProfile({ revision: 3 }),
      }),
    );
    await waitFor(() => {
      expect(draftCaptureBtn).toBeEnabled();
    });

    // P0.4: Submit a delayed snippet create, unmount immediately, remount -> remount awaits snippet POST before GET!
    fireEvent.click(screen.getByRole("button", { name: /Add Snippet/i }));
    fireEvent.change(
      screen.getByPlaceholderText(/BoursoBank, MoneyVox, Trustpilot/i),
      {
        target: { value: "MoneyVox" },
      },
    );
    fireEvent.change(
      screen.getByPlaceholderText(
        /https:\/\/www\.boursobank\.com\/banque\/compte-bancaire/i,
      ),
      {
        target: { value: "https://www.moneyvox.fr/test" },
      },
    );
    fireEvent.change(
      screen.getByPlaceholderText(/Paste the exact search result snippet/i),
      { target: { value: "Best online bank" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /Save Snippet/i }));

    unmount();

    render(
      <BrandBrandingTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        effectiveStartUrl="https://www.boursobank.com/"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    // Resolve delayed snippet POST AFTER remount -> remounted GET must have waited and now sees the committed snippet!
    snippetCommitted = true;
    resolveSnippetPost(
      jsonResponse(
        {
          snippet: {
            id: "snip-1",
            projectId: "proj-1",
            brandId: "brand-a",
            engine: "Google",
            query: "boursobank",
            locale: "fr-FR",
            capturedDate: "2026-10-12",
            publisher: "MoneyVox",
            url: "https://www.moneyvox.fr/test",
            snippet: "Best online bank",
            createdAt: "2026-10-12T00:00:00.000Z",
          },
        },
        201,
      ),
    );

    expect(await screen.findByText("Best online bank")).toBeInTheDocument();
    expect(remountSnippetGetCount).toBeGreaterThanOrEqual(1);
  });

  it("Round 4 P0.5: Switching directly from Campaigns to Offers awaits pending campaign link write before Offers GET", async () => {
    const camp = makeCampaign({
      id: "camp-x",
      name: "Autumn Promo",
      revision: 1,
      linkedOffers: [],
    });
    const offer = makeOffer({
      id: "offer-x",
      title: "Carte Ultim",
      linkedCampaigns: [],
    });

    let linkCommitted = false;
    let resolveLinkPatch!: (res: Response) => void;
    const linkPatchPromise = new Promise<Response>((resolve) => {
      resolveLinkPatch = resolve;
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({
            campaigns: [
              linkCommitted
                ? {
                    ...camp,
                    revision: 2,
                    linkedOffers: [{ id: "offer-x", title: "Carte Ultim" }],
                  }
                : camp,
            ],
          });
        }
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({
            offers: [
              linkCommitted
                ? {
                    ...offer,
                    linkedCampaigns: [{ id: "camp-x", name: "Autumn Promo" }],
                  }
                : offer,
            ],
            priceChartItems: [],
          });
        }
        if (url.includes("/captures")) return jsonResponse({ captures: [] });
        if (url.endsWith("/campaigns/camp-x") && method === "PATCH") {
          return linkPatchPromise;
        }
        return jsonResponse({});
      },
    );

    const { unmount } = render(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={false}
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "Autumn Promo" });
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Carte Ultim/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    // Immediately switch to Offers tab while campaign link PATCH is still in flight
    unmount();

    render(
      <BrandOffersTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    // Commit the delayed campaign link PATCH AFTER Offers mounted
    linkCommitted = true;
    resolveLinkPatch(
      jsonResponse({
        campaign: {
          ...camp,
          revision: 2,
          linkedOffers: [{ id: "offer-x", title: "Carte Ultim" }],
        },
      }),
    );

    // Offers must have awaited the pending campaign write and now displays the linked campaign pill!
    expect(await screen.findByText("Autumn Promo")).toBeInTheDocument();
  });

  it("Final Fix #1: Branding blocks Cancel and Edit re-entry while a manual profile PATCH is pending", async () => {
    let resolvePatch!: (res: Response) => void;
    const patchPromise = new Promise<Response>((resolve) => {
      resolvePatch = resolve;
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/profile") && method === "GET") {
          return jsonResponse({
            profile: makeProfile({
              revision: 3,
              valueProposition: "Initial Promise",
            }),
          });
        }
        if (url.endsWith("/profile") && method === "PATCH") {
          return patchPromise;
        }
        if (url.endsWith("/branding/drafts")) {
          return jsonResponse({ drafts: [] });
        }
        if (url.includes("/captures")) return jsonResponse({ captures: [] });
        if (url.endsWith("/search-snippets")) {
          return jsonResponse({ snippets: [] });
        }
        return jsonResponse({});
      },
    );

    render(
      <BrandBrandingTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        effectiveStartUrl="https://www.boursobank.com/"
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    const editBtn = await screen.findByRole("button", { name: /^Edit$/i });
    await waitFor(() => {
      expect(editBtn).toBeEnabled();
    });
    fireEvent.click(editBtn);

    const promiseInput = screen.getByDisplayValue("Initial Promise");
    fireEvent.change(promiseInput, { target: { value: "Updated Promise" } });

    fireEvent.click(screen.getByRole("button", { name: /Save Positioning/i }));

    // Both Cancel buttons (header + form footer) must be disabled while PATCH is pending
    const cancelButtons = screen.getAllByRole("button", { name: /^Cancel$/i });
    expect(cancelButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of cancelButtons) {
      expect(btn).toBeDisabled();
      fireEvent.click(btn);
    }
    // Form remains open (cannot cancel and reopen stale editor mid-PATCH)
    expect(screen.getByDisplayValue("Updated Promise")).toBeInTheDocument();

    resolvePatch(
      jsonResponse({
        profile: makeProfile({
          revision: 4,
          valueProposition: "Updated Promise",
        }),
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^Edit$/i }),
      ).toBeInTheDocument();
    });
  });

  it("Final Fix #2 & #3: Campaigns & Offers preserve concurrent external link C on retry and let users remove unavailable deleted targets", async () => {
    // --- Part A: Campaigns ---
    const campPatchBodies: Array<Record<string, unknown>> = [];
    const offerA = makeOffer({ id: "offer-a", title: "Offer A" });
    const offerB = makeOffer({ id: "offer-b", title: "Offer B" });
    const offerGone = makeOffer({ id: "offer-gone", title: "Offer Gone" });
    let offerGoneExists = true;
    let failB = true;

    const baseCamp = makeCampaign({
      id: "camp-delta",
      name: "Delta Campaign",
      revision: 1,
      linkedOffers: [],
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({ campaigns: [baseCamp] });
        }
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({
            offers: offerGoneExists
              ? [offerA, offerB, offerGone]
              : [offerA, offerB],
          });
        }
        if (url.endsWith("/campaigns/camp-delta") && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          campPatchBodies.push(body);
          if (body.linkOfferId === "offer-a") {
            // Concurrent external link "offer-c" was added from Offers tab!
            return jsonResponse({
              campaign: {
                ...baseCamp,
                revision: 2,
                linkedOffers: [
                  { id: "offer-a", title: "Offer A" },
                  { id: "offer-c", title: "External Offer C" },
                ],
              },
            });
          }
          if (body.linkOfferId === "offer-b") {
            if (failB) {
              failB = false;
              return jsonResponse({ error: "Transient B failure" }, 500);
            }
            return jsonResponse({
              campaign: {
                ...baseCamp,
                revision: 3,
                linkedOffers: [
                  { id: "offer-a", title: "Offer A" },
                  { id: "offer-c", title: "External Offer C" },
                  { id: "offer-b", title: "Offer B" },
                ],
              },
            });
          }
          if (body.linkOfferId === "offer-gone") {
            offerGoneExists = false;
            return jsonResponse({
              campaign: {
                ...baseCamp,
                revision: 4,
                linkedOffers: [
                  { id: "offer-a", title: "Offer A" },
                  { id: "offer-c", title: "External Offer C" },
                  { id: "offer-b", title: "Offer B" },
                ],
              },
            });
          }
        }
        return jsonResponse({});
      },
    );

    const { unmount } = render(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={false}
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    await screen.findByRole("heading", { name: "Delta Campaign" });
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.click(screen.getByRole("button", { name: /Offer A/i }));
    fireEvent.click(screen.getByRole("button", { name: /Offer B/i }));
    fireEvent.click(screen.getByRole("button", { name: /Offer Gone/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    // A succeeded returning [A, C], B failed -> retry sends ONLY +B (and +Gone), NEVER unlinks C!
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Transient B failure/i,
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    // B succeeds, Gone is unconfirmed & disappears from refreshed offers list -> unavailable pill appears!
    await waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: /Remove unavailable offer offer-gone/i,
        }),
      ).toBeInTheDocument();
    });

    // Verify ZERO unlinkOfferId: "offer-c" was ever sent
    expect(campPatchBodies.some((b) => b.unlinkOfferId === "offer-c")).toBe(
      false,
    );

    // Click Remove on unavailable offer-gone pill -> Save Changes succeeds with zero further PATCHes!
    const countBeforeDiscard = campPatchBodies.length;
    fireEvent.click(
      screen.getByRole("button", {
        name: /Remove unavailable offer offer-gone/i,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Save Changes/i }),
      ).toBeNull();
    });
    expect(campPatchBodies.length).toBe(countBeforeDiscard);
    unmount();

    // --- Part B: Offers ---
    const offerPatchBodies: Array<Record<string, unknown>> = [];
    const campA = makeCampaign({ id: "camp-a", name: "Camp A" });
    const campB = makeCampaign({ id: "camp-b", name: "Camp B" });
    const campGone = makeCampaign({ id: "camp-gone", name: "Camp Gone" });
    let campGoneExists = true;
    let failCampB = true;

    const baseOffer = makeOffer({
      id: "offer-delta",
      title: "Delta Offer",
      revision: 1,
      linkedCampaigns: [],
    });

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({ offers: [baseOffer], priceChartItems: [] });
        }
        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({
            campaigns: campGoneExists
              ? [campA, campB, campGone]
              : [campA, campB],
          });
        }
        if (url.includes("/captures")) return jsonResponse({ captures: [] });
        if (url.endsWith("/offers/offer-delta") && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          offerPatchBodies.push(body);
          if (body.title) {
            return jsonResponse({
              offer: { ...baseOffer, revision: 2 },
            });
          }
          if (body.linkCampaignId === "camp-a") {
            return jsonResponse({
              offer: {
                ...baseOffer,
                revision: 3,
                linkedCampaigns: [
                  { id: "camp-a", name: "Camp A" },
                  { id: "camp-c", name: "External Camp C" },
                ],
              },
            });
          }
          if (body.linkCampaignId === "camp-b") {
            if (failCampB) {
              failCampB = false;
              return jsonResponse({ error: "Transient Camp B error" }, 500);
            }
            return jsonResponse({
              offer: {
                ...baseOffer,
                revision: 4,
                linkedCampaigns: [
                  { id: "camp-a", name: "Camp A" },
                  { id: "camp-c", name: "External Camp C" },
                  { id: "camp-b", name: "Camp B" },
                ],
              },
            });
          }
          if (body.linkCampaignId === "camp-gone") {
            campGoneExists = false;
            return jsonResponse({
              offer: {
                ...baseOffer,
                revision: 5,
                linkedCampaigns: [
                  { id: "camp-a", name: "Camp A" },
                  { id: "camp-c", name: "External Camp C" },
                  { id: "camp-b", name: "Camp B" },
                ],
              },
            });
          }
        }
        return jsonResponse({});
      },
    );

    render(
      <BrandOffersTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        devMode={false}
        onOpenSettings={vi.fn()}
      />,
    );

    await screen.findByText("Delta Offer");
    fireEvent.click(
      screen.getByRole("button", { name: /Edit offer Delta Offer/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Camp A/i }));
    fireEvent.click(screen.getByRole("button", { name: /Camp B/i }));
    fireEvent.click(screen.getByRole("button", { name: /Camp Gone/i }));
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Transient Camp B error/i,
      );
    });

    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));

    await waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: /Remove unavailable campaign camp-gone/i,
        }),
      ).toBeInTheDocument();
    });

    // Never unlinks external camp-c!
    expect(offerPatchBodies.some((b) => b.unlinkCampaignId === "camp-c")).toBe(
      false,
    );

    // Discard unavailable camp-gone and save cleanly
    fireEvent.click(
      screen.getByRole("button", {
        name: /Remove unavailable campaign camp-gone/i,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Save Changes/i }),
      ).toBeNull();
    });
  });

  it("Final Fix #4 & #5: Campaign POST confirms links (no duplicate POST on deleted target), merges server auto-locks on in-flight edit, and quick-link surfaces unconfirmed link errors", async () => {
    const postCalls: Array<Record<string, unknown>> = [];
    const patchCalls: Array<Record<string, unknown>> = [];
    const deletedOffer = makeOffer({
      id: "offer-del",
      title: "Soon Deleted Offer",
    });
    let resolveDelayedPost!: (res: Response) => void;
    let delayedPostMode = false;
    let createdOnServer: CampaignRecord | null = null;

    fetchMock.mockImplementation(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();
        if (url.endsWith("/campaigns") && method === "GET") {
          return jsonResponse({
            campaigns: createdOnServer ? [createdOnServer] : [],
          });
        }
        if (url.endsWith("/offers") && method === "GET") {
          return jsonResponse({ offers: [deletedOffer] });
        }
        if (url.endsWith("/campaigns") && method === "POST") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          postCalls.push(body);
          if (delayedPostMode) {
            return new Promise<Response>((resolve) => {
              resolveDelayedPost = resolve;
            });
          }
          createdOnServer = makeCampaign({
            id: "camp-created-1",
            name: String(body.name),
            revision: 1,
            lockedFields: ["name"],
            linkedOffers: [], // Server omitted deleted offer-del!
          });
          return jsonResponse({ campaign: createdOnServer }, 201);
        }
        if (url.includes("/campaigns/camp-created-") && method === "PATCH") {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          patchCalls.push(body);
          return jsonResponse({
            campaign: {
              ...(createdOnServer ??
                makeCampaign({ id: "camp-created-2", name: "In-Flight Camp" })),
              revision: Number(body.expectedRevision ?? 1) + 1,
              lockedFields: (body.lockedFields as string[]) ?? ["name"],
              linkedOffers: [], // Unconfirmed quick-link!
            },
          });
        }
        return jsonResponse({});
      },
    );

    const { unmount } = render(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={false}
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    await screen.findByText(/No campaign folders yet/i);

    // Fix #4a: POST with deleted offer -> keeps editor open in edit mode with ID/rev, no second POST
    fireEvent.click(screen.getByRole("button", { name: /New Campaign/i }));
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Pink Weekend/i), {
      target: { value: "Promo With Deleted Offer" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Soon Deleted Offer/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Create Folder/i }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /could not be confirmed/i,
      );
    });
    // Button transitioned to "Save Changes" (retaining created ID)
    expect(
      screen.getByRole("button", { name: /Save Changes/i }),
    ).toBeInTheDocument();
    // Deselect deleted offer and save -> must NOT issue a second POST!
    fireEvent.click(
      screen.getByRole("button", { name: /Soon Deleted Offer/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: /Save Changes/i }));
    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: /Save Changes/i }),
      ).toBeNull();
    });
    expect(postCalls.length).toBe(1);

    // Fix #4b: Quick-link PATCH unconfirmed -> surfaces error alert!
    const quickLinkSelect = await screen.findByRole("combobox", {
      name: /Link offer to Promo With Deleted Offer/i,
    });
    fireEvent.change(quickLinkSelect, { target: { value: "offer-del" } });
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent(
        /could not be linked/i,
      );
    });
    unmount();

    // Fix #5: Edit another field while campaign POST is in flight -> follow-up PATCH preserves server lockedFields: ["name"]!
    postCalls.length = 0;
    patchCalls.length = 0;
    delayedPostMode = true;
    createdOnServer = null;

    render(
      <BrandCampaignsTab
        projectId="proj-1"
        brand={BRAND_A}
        workspaceId="ws-1"
        canWrite={true}
        isOwner={false}
        devMode={false}
        onOpenImportAds={vi.fn()}
      />,
    );

    await screen.findByText(/No campaign folders yet/i);
    fireEvent.click(screen.getByRole("button", { name: /New Campaign/i }));
    fireEvent.change(screen.getByPlaceholderText(/e\.g\. Pink Weekend/i), {
      target: { value: "In-Flight Camp" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create Folder/i }));

    // Edit objective while POST is still pending
    fireEvent.change(
      screen.getByPlaceholderText(/e\.g\. New account acquisition/i),
      { target: { value: "Lead Gen" } },
    );

    createdOnServer = makeCampaign({
      id: "camp-created-2",
      name: "In-Flight Camp",
      revision: 1,
      lockedFields: ["name"],
      linkedOffers: [],
    });
    resolveDelayedPost(jsonResponse({ campaign: createdOnServer }, 201));

    // Form stays open with Save Changes; click Save Changes -> PATCH must preserve lockedFields: ["name"]!
    const saveBtn = await screen.findByRole("button", {
      name: /Save Changes/i,
    });
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(patchCalls.length).toBe(1);
    });
    expect(patchCalls[0]).toMatchObject({
      objective: "Lead Gen",
      expectedRevision: 1,
      lockedFields: ["name"],
    });
  });
});
