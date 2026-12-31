import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ClientPoolEstimateRecord,
  FeeScheduleRecord,
  FolderSummary,
  PresetDefinition,
  ProjectDetailResponse,
  ProjectFeedResponse,
  ProjectFlowsResult,
  ProjectSummary,
  SessionContextResponse,
  SwipeBoardDetailRecord,
  SwipeBoardRecord,
  VaultStatusResponse,
} from "@perca/core/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, RouterProvider } from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthProvider } from "../auth/auth-context";
import {
  clearAllPersistedTregRuns,
  inFlightTregExecutesByScope,
  persistedTregRunsByScope,
} from "../components/workspace/treg-session-store";
import { setActiveWorkspaceId, WORKSPACE_ID_HEADER } from "../lib/api-client";
import { createAppRouter } from "../router";
import type { ProjectCampaignsResponse } from "../routes/project-campaigns-page";

const FORBIDDEN_BUNDLE_MODULES_RE =
  /\b(?:node:(?:fs|crypto|path|net)|pg-boss|better-sqlite3|drizzle-orm)\b/;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeSession(
  overrides: Partial<SessionContextResponse> = {},
): SessionContextResponse {
  return {
    user: {
      id: "usr_owner",
      email: "owner@perca.local",
      name: "Perca Owner",
    },
    activeWorkspaceId: "ws_alpha",
    role: "owner",
    memberships: [
      { workspaceId: "ws_alpha", workspaceName: "Alpha", role: "owner" },
      { workspaceId: "ws_beta", workspaceName: "Beta", role: "owner" },
    ],
    requiresWorkspaceSelection: false,
    ...overrides,
  };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
}

const SAMPLE_BRAND_1: ProjectDetailResponse["brands"][number] = {
  id: "brand_1",
  domain: "boursobank.com",
  name: "BoursoBank",
  position: 0,
  aliases: ["Boursorama"],
  overrides: {},
};

const SAMPLE_BRANDS: ProjectDetailResponse["brands"] = [SAMPLE_BRAND_1];

const SAMPLE_PROJECT_SUMMARY: ProjectSummary = {
  id: "proj_1",
  workspaceId: "ws_alpha",
  folderId: null,
  name: "FR Retail Banking Benchmark",
  description: "French online banking competitive set",
  country: "FR",
  presetId: "fr-retail-banking-demo",
  brandCount: 1,
  brands: [
    {
      id: "brand_1",
      domain: "boursobank.com",
      name: "BoursoBank",
      position: 0,
      entryUrl: null,
    },
  ],
  runCount: 2,
  lastRunAt: "2026-05-01T10:00:00.000Z",
  createdAt: "2026-04-01T10:00:00.000Z",
  updatedAt: "2026-05-01T10:00:00.000Z",
};

const SAMPLE_PROJECT_DETAIL: ProjectDetailResponse = {
  project: {
    id: "proj_1",
    workspaceId: "ws_alpha",
    folderId: null,
    name: "FR Retail Banking Benchmark",
    description: "French online banking competitive set",
    country: "FR",
    presetId: "fr-retail-banking-demo",
    createdAt: "2026-04-01T10:00:00.000Z",
    updatedAt: "2026-05-01T10:00:00.000Z",
  },
  brands: SAMPLE_BRANDS,
  runs: [
    {
      id: "run_2",
      projectId: "proj_1",
      status: "completed",
      layerScope: "layer1",
      quotedCostUsd: 0,
      actualCostUsd: 0,
      costStatus: "free",
      progress: {
        totalTasks: 5,
        completedTasks: 5,
      },
      inputsSnapshot: {
        projectId: "proj_1",
        projectName: "FR Retail Banking Benchmark",
        country: "FR",
        capturedAt: "2026-05-01T10:00:00.000Z",
        brands: [],
      },
      revision: 3,
      startedAt: "2026-05-01T10:00:00.000Z",
      updatedAt: "2026-05-01T10:01:00.000Z",
      dispatchedAt: "2026-05-01T10:00:01.000Z",
      completedAt: "2026-05-01T10:01:00.000Z",
    },
    {
      id: "run_1",
      projectId: "proj_1",
      status: "completed",
      layerScope: "layer1",
      quotedCostUsd: 0,
      actualCostUsd: 0,
      costStatus: "free",
      progress: {
        totalTasks: 5,
        completedTasks: 5,
      },
      inputsSnapshot: {
        projectId: "proj_1",
        projectName: "FR Retail Banking Benchmark",
        country: "FR",
        capturedAt: "2026-05-01T10:00:00.000Z",
        brands: [],
      },
      revision: 2,
      startedAt: "2026-04-20T10:00:00.000Z",
      updatedAt: "2026-04-20T10:01:00.000Z",
      dispatchedAt: "2026-04-20T10:00:01.000Z",
      completedAt: "2026-04-20T10:01:00.000Z",
    },
  ],
  activeRunId: "run_2",
  beforeRunId: "run_1",
  afterRunId: "run_2",
  matrix: {
    capabilities: ["homepage_messaging"],
    brands: SAMPLE_BRANDS,
    cells: {
      homepage_messaging: {
        brand_1: {
          brandId: "brand_1",
          capability: "homepage_messaging",
          observations: [
            {
              id: "obs_1",
              projectId: "proj_1",
              runId: "run_2",
              brandId: "brand_1",
              capability: "homepage_messaging",
              provider: "public_http",
              endpoint: "https://www.boursobank.com/",
              status: "ok",
              latencyMs: 120,
              evidence: {
                sourceUrl: "https://www.boursobank.com/",
                finalUrl: "https://www.boursobank.com/",
                httpStatus: 200,
                capturedAt: "2026-05-01T10:00:30.000Z",
              },
              costUsd: 0,
              cached: false,
              warnings: [],
              links: [],
              error: null,
              fetchedAt: "2026-05-01T10:00:30.000Z",
              schemaVersion: "1.0.0",
              typedValue: {
                title: "BoursoBank — La banque la moins chère",
                h1Claims: ["La banque la moins chère depuis 18 ans"],
                h2Claims: [],
                topCtas: [{ text: "Ouvrir un compte", href: null }],
                promoSnippets: ["Jusqu'à 150€ offerts"],
                httpStatus: 200,
              },
            },
          ],
          primaryStatus: "ok",
          providers: ["public_http"],
          totalCostUsd: 0,
        },
      },
    },
  },
  messagingDiffs: [
    {
      brandId: "brand_1",
      brandName: "BoursoBank",
      domain: "boursobank.com",
      capability: "homepage_messaging",
      comparisonStatus: "changed",
      incomparableReason: null,
      beforeStatus: "ok",
      afterStatus: "ok",
      beforeMeta: {
        capturedAt: "2026-04-20T10:00:30.000Z",
        sourceUrl: "https://www.boursobank.com/",
        finalUrl: "https://www.boursobank.com/",
      },
      afterMeta: {
        capturedAt: "2026-05-01T10:00:30.000Z",
        sourceUrl: "https://www.boursobank.com/",
        finalUrl: "https://www.boursobank.com/",
      },
      title: {
        before: "BoursoBank",
        after: "BoursoBank — La banque la moins chère",
        changed: true,
      },
      metaDescription: null,
      h1Claims: {
        added: ["La banque la moins chère depuis 18 ans"],
        removed: ["La banque en ligne"],
        unchanged: [],
      },
      h2Claims: null,
      topCtas: null,
      promoSnippets: null,
      summary: "1 headline updated",
    },
  ],
  brandTrends: {
    brand_1: [
      {
        runId: "run_1",
        startedAt: "2026-04-20T10:00:00.000Z",
        appRating: 4.8,
        appRatingCount: 410000,
        appVersion: "7.0.0",
        messagingStatus: "ok",
        messagingSourceUrl: "https://www.boursobank.com/",
        messagingProvider: "public_http",
        messagingSchemaVersion: "1.0.0",
        h1Count: 1,
        ctaCount: 1,
        promoCount: 1,
        contentHash: "hash_a",
        reachableOffers: 1,
      },
      {
        runId: "run_2",
        startedAt: "2026-05-01T10:00:00.000Z",
        appRating: 4.85,
        appRatingCount: 420000,
        appVersion: "7.1.0",
        messagingStatus: "ok",
        messagingSourceUrl: "https://www.boursobank.com/",
        messagingProvider: "public_http",
        messagingSchemaVersion: "1.0.0",
        h1Count: 1,
        ctaCount: 1,
        promoCount: 1,
        contentHash: "hash_b",
        reachableOffers: 1,
      },
    ],
  },
};

const SAMPLE_CAMPAIGNS: ProjectCampaignsResponse = {
  projectId: "proj_1",
  totalCount: 1,
  portfolioSummary: {
    totalCampaignCount: 1,
    activeCampaignCount: 1,
    uniqueCreativeCount: 4,
    rawAdCount: 4,
    longestRunning: {
      campaignId: "camp_1",
      campaignName: "Spring 150 EUR Welcome Push",
      daysLive: 30,
    },
    overallAggressiveness: "High",
    totalEuReach: 125000,
    campaignsWithReachCount: 1,
    totalInvestmentEstimate: null,
  },
  campaigns: [
    {
      brandId: "brand_1",
      brandName: "BoursoBank",
      brandDomain: "boursobank.com",
      campaign: {
        id: "camp_1",
        projectId: "proj_1",
        brandId: "brand_1",
        name: "Spring 150 EUR Welcome Push",
        status: "active",
        channel: "meta",
        sourceType: "treg_meta_ads",
        country: "FR",
        format: "image",
        theme: "everyday_banking",
        targetSegment: "mass_market",
        provenance: "observed",
        confidenceScore: 95,
        sourceCitations: [],
        objective: "Acquisition",
        targetAudience: "25-44 FR Digital",
        keyMessage: "Up to 150 EUR welcome bonus on BoursoBank Ultim",
        ctaText: "Ouvrir un compte",
        landingUrl: "https://www.boursobank.com/banque-en-ligne",
        startDate: "2026-04-01",
        endDate: null,
        estimatedReach: "125k",
        ads: [],
        linkedOffers: [],
        lockedFields: [],
        revision: 1,
        createdAt: "2026-04-01T10:00:00.000Z",
        updatedAt: "2026-05-01T10:00:00.000Z",
      },
      clusters: [],
      uniqueCreativeCount: 4,
      rawAdCount: 4,
      platforms: ["facebook", "instagram"],
      intent: "Promo / Offer",
      intentReason: "150 EUR welcome bonus",
      aggressiveness: {
        level: "High",
        score: 7,
        maxScore: 8,
        reasons: ["Active promo"],
        signals: {
          variantCount: 4,
          variantScore: 2,
          recentLaunchCount14d: 2,
          velocityScore: 2,
          platformCount: 2,
          platforms: ["facebook", "instagram"],
          channelScore: 1,
          hasDirectResponseCta: true,
          hasPromoUrgency: true,
          primaryCta: "Ouvrir un compte",
          directResponseScore: 2,
        },
      },
      longevity: {
        tier: "scaling",
        label: "Scaling (30d)",
        daysLive: 30,
        earliestStartDate: "2026-04-01",
        latestStartDate: "2026-05-01",
        topImpressionRank: 1,
      },
      euTotalReach: 125000,
      clustersWithReach: 2,
      euTargetSummary: null,
      euDemographics: null,
      investmentEstimate: null,
      previewMedia: [],
      hasAnyAdArchiveId: true,
      cachedMedia: [],
    },
  ],
};

const SAMPLE_TARIFS: FeeScheduleRecord[] = [
  {
    id: "tarif_1",
    projectId: "proj_1",
    brandId: "brand_1",
    bankName: "BoursoBank",
    offerName: "Ultim",
    isMarketBenchmark: false,
    syncKey: "datagouv:boursobank:ultim",
    effectiveDate: "2026-01-01",
    sourceType: "datagouv_csv",
    sourcePdfUrl: null,
    sourcePdfSha256: null,
    humanLocked: true,
    createdBy: "human",
    citations: [],
    linkedOfferId: null,
    frontDoorHook: "0 EUR/mo with 1 card payment",
    revenueLevers: ["inactivity_penalty"],
    monetizationNote: "",
    revision: 2,
    monthlySubscriptionEur: 0,
    annualAccountFeeEur: 0,
    annualCardFeeEur: 0,
    inactivityFeeMonthEur: 9,
    freeEurAtmUnlimited: true,
    freeEurAtmCountMonth: null,
    freeEurAtmAmountMonthEur: null,
    paidAtmFeeEur: 0,
    paidAtmFeePct: 0,
    fxPaymentPct: 0,
    fxPaymentFixedEur: 0,
    fxWithdrawalPct: 1.69,
    fxWithdrawalFixedEur: 0,
    interventionCommissionEur: 0,
    sepaRejectFeeEur: 0,
    overdraftRateTaegPct: 7,
    createdAt: "2026-04-01T10:00:00.000Z",
    updatedAt: "2026-05-01T10:00:00.000Z",
  },
];

const SAMPLE_CLIENT_POOL: ClientPoolEstimateRecord = {
  id: "cp_1",
  projectId: "proj_1",
  brandId: "brand_1",
  confidence: "high",
  acquisitionDemographics: {
    poolLabel: "Active Acquisition Pool",
    methodologyNote: "Derived from EU DSA Meta reach",
    totalObservedEuReach: 125000,
    enrichedAdsCount: 4,
    malePct: 54,
    femalePct: 45,
    unknownPct: 1,
    topAgeRange: "25-34",
    topAgePct: 42,
    ageBreakdown: [],
  },
  geoDistribution: {
    primaryCountry: "FR",
    locations: [],
    hqCity: "Boulogne-Billancourt",
    hqPostalCode: "92100",
    openEstablishments: 1,
  },
  segmentSignals: [],
  personaMix: {
    everyday_digital_pct: 55,
    frequent_traveler_pct: 25,
    investor_affluent_pct: 15,
    occasional_edge_pct: 5,
  },
  humanLocked: true,
  createdBy: "human",
  citations: [],
  revision: 1,
  computedAt: "2026-05-01T10:00:00.000Z",
  updatedAt: "2026-05-01T10:00:00.000Z",
};

const SAMPLE_FEED: ProjectFeedResponse = {
  schemaVersion: "1.0.0",
  projectId: "proj_1",
  projectName: "FR Retail Banking Benchmark",
  generatedAt: "2026-05-01T10:00:00.000Z",
  filters: { brandId: null, category: "all", since: null, limit: 50 },
  totalMatching: 1,
  returnedCount: 1,
  truncated: false,
  categoryCounts: {
    messaging: 1,
    campaigns: 0,
    offers: 0,
    app: 0,
    external_comms: 0,
    security_incidents: 0,
  },
  events: [
    {
      id: "ev_1",
      projectId: "proj_1",
      brandId: "brand_1",
      brandName: "BoursoBank",
      brandDomain: "boursobank.com",
      category: "messaging",
      eventType: "messaging_diff",
      timestamp: "2026-05-01T10:00:00.000Z",
      title: "Homepage headline updated to 18-year streak",
      summary: "Added 'La banque la moins chère depuis 18 ans'",
      sourceUrl: "https://www.boursobank.com/",
      sourceLinks: [],
      badges: ["messaging"],
      metadata: {},
    },
  ],
};

const SAMPLE_FLOWS: ProjectFlowsResult = {
  projectId: "proj_1",
  filters: { brandId: null, flowCategory: null },
  totalFlows: 1,
  totalSteps: 1,
  flows: [
    {
      flowId: "flow_1",
      flowName: "Account Opening Onboarding",
      flowCategory: "onboarding",
      projectId: "proj_1",
      brandId: "brand_1",
      brandName: "BoursoBank",
      brandDomain: "boursobank.com",
      brandPosition: 0,
      stepCount: 1,
      updatedAt: "2026-05-01T10:00:00.000Z",
      steps: [
        {
          captureId: "cap_1",
          stepOrder: 1,
          stepCaption: "Identity verification screen",
          title: "Step 1 KYC",
          notes: "",
          section: "product_ux",
          slotKey: "onboarding",
          fileName: "step-1.png",
          mimeType: "image/png",
          sizeBytes: 1024,
          fileUrl: "/api/captures/cap_1/file",
          createdAt: "2026-05-01T10:00:00.000Z",
        },
      ],
    },
  ],
};

interface MockApiOptions {
  projects?: ProjectSummary[];
  vaultStatus?: VaultStatusResponse;
  onRequest?: (
    url: string,
    init?: RequestInit,
  ) => Response | Promise<Response> | undefined;
}

function createMockApiFetch(opts: MockApiOptions = {}) {
  const calls: Array<{
    url: string;
    method: string;
    headers: Headers;
    credentials?: RequestCredentials;
  }> = [];
  let swipeBoards: SwipeBoardRecord[] = [
    {
      id: "board_1",
      projectId: "proj_1",
      name: "Q2 Welcome Bonus Brief",
      description: "Top performing welcome bonus hooks",
      itemCount: 1,
      revision: 1,
      createdAt: "2026-04-10T10:00:00.000Z",
      updatedAt: "2026-05-01T10:00:00.000Z",
    },
  ];
  const boardItemsByBoardId: Record<string, SwipeBoardDetailRecord["items"]> = {
    board_1: [
      {
        id: "item_1",
        boardId: "board_1",
        projectId: "proj_1",
        brandId: "brand_1",
        brandName: "BoursoBank",
        brandDomain: "boursobank.com",
        itemType: "campaign",
        refId: "camp_1",
        title: "150 EUR Ultim Promo Card",
        notes: "Strong contrast CTA",
        thumbnailUrl: null,
        sourceUrl: "https://www.boursobank.com/",
        tags: ["welcome-bonus"],
        position: 0,
        createdAt: "2026-05-01T10:00:00.000Z",
      },
    ],
  };

  const mockFetch: typeof globalThis.fetch = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      calls.push({ url, method, headers, credentials: init?.credentials });

      if (opts.onRequest) {
        const custom = await opts.onRequest(url, init);
        if (custom) return custom;
      }

      const parsed = new URL(url, "http://localhost:5173");
      const pathname = parsed.pathname;

      if (pathname === "/api/folders") {
        const folders: FolderSummary[] = [];
        return jsonResponse({ folders });
      }
      if (pathname === "/api/presets") {
        const presets: PresetDefinition[] = [];
        return jsonResponse({ presets });
      }
      if (pathname === "/api/projects" && method === "GET") {
        return jsonResponse({
          projects: opts.projects ?? [SAMPLE_PROJECT_SUMMARY],
        });
      }
      if (pathname === "/api/projects/proj_1" && method === "GET") {
        return jsonResponse(SAMPLE_PROJECT_DETAIL);
      }
      if (pathname === "/api/projects/proj_1/price-chart" && method === "GET") {
        return jsonResponse({ items: [] });
      }
      if (pathname === "/api/projects/proj_1/campaigns" && method === "GET") {
        return jsonResponse(SAMPLE_CAMPAIGNS);
      }
      if (pathname === "/api/projects/proj_1/tarifs" && method === "GET") {
        return jsonResponse({ schedules: SAMPLE_TARIFS });
      }
      if (pathname === "/api/projects/proj_1/tarifs/monetization") {
        return jsonResponse({
          projectId: "proj_1",
          generatedAt: "2026-05-01T10:00:00.000Z",
          traditionalBaseline: {
            targetBanks: [],
            matchedBanks: ["BNP Paribas"],
            scheduleCount: 1,
            averageFees: {},
            averageAnnualFixedTotalEur: 215,
            baselinePersonaCosts: null,
          },
          matrix: [],
          personaAssumptions: [],
          personaSimulator: [],
          monetizationSignals: [],
          feeDiffs: [],
        });
      }
      if (
        pathname === "/api/projects/proj_1/tarifs/sync-datagouv" &&
        method === "POST"
      ) {
        return jsonResponse({
          sourceUrl: "https://www.data.gouv.fr/tarifs.csv",
          cached: false,
          totalRowsParsed: 120,
          matchedBrandSchedules: 1,
          benchmarkSchedulesUpserted: 5,
          createdCount: 2,
          updatedCount: 1,
          unchangedCount: 0,
          skippedLockedCount: 1,
          skippedLockedIds: ["tarif_1"],
          snapshotsCreatedCount: 3,
          syncedAt: "2026-05-01T10:05:00.000Z",
          warnings: [],
          schedules: SAMPLE_TARIFS,
        });
      }
      if (pathname === "/api/projects/proj_1/brands/brand_1/client-pool") {
        return jsonResponse({ estimate: SAMPLE_CLIENT_POOL });
      }
      if (pathname === "/api/projects/proj_1/feed") {
        return jsonResponse(SAMPLE_FEED);
      }
      if (pathname === "/api/projects/proj_1/flows") {
        return jsonResponse(SAMPLE_FLOWS);
      }
      if (
        pathname === "/api/projects/proj_1/swipe-boards" &&
        method === "GET"
      ) {
        return jsonResponse({ boards: swipeBoards });
      }
      if (
        pathname === "/api/projects/proj_1/swipe-boards" &&
        method === "POST"
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          name?: string;
          description?: string;
        };
        const created: SwipeBoardRecord = {
          id: "board_new",
          projectId: "proj_1",
          name: body.name || "Untitled",
          description: body.description || "",
          itemCount: 0,
          revision: 1,
          createdAt: "2026-05-01T11:00:00.000Z",
          updatedAt: "2026-05-01T11:00:00.000Z",
        };
        swipeBoards = [created, ...swipeBoards];
        boardItemsByBoardId[created.id] = [];
        return jsonResponse({ board: created }, 201);
      }
      const boardMatch =
        /^\/api\/projects\/proj_1\/swipe-boards\/([^/]+)$/.exec(pathname);
      if (boardMatch?.[1]) {
        const bId = boardMatch[1];
        if (method === "GET") {
          const found = swipeBoards.find((b) => b.id === bId);
          if (!found) return jsonResponse({ error: "Not found" }, 404);
          return jsonResponse({
            board: { ...found, items: boardItemsByBoardId[bId] ?? [] },
          });
        }
        if (method === "DELETE") {
          swipeBoards = swipeBoards.filter((b) => b.id !== bId);
          return jsonResponse({ deleted: true });
        }
      }
      if (pathname === "/api/projects/proj_1/brands/brand_1/profile") {
        return jsonResponse({
          profile: {
            brandId: "brand_1",
            targetAudience: "Digital retail banking",
            valueProposition: "Lowest fees in France",
            toneOfVoice: "Direct",
            visualGuidelines: "Indigo & white",
            editorialNotes: "",
            reasonsToBelieve: [],
            draftSources: [],
            showcaseItems: [],
            lockedFields: [],
            revision: 1,
            updatedAt: "2026-05-01T10:00:00.000Z",
          },
          drafts: [],
          captures: [],
          searchSnippets: [],
        });
      }
      if (pathname === "/api/projects/proj_1/brands/brand_1/branding/drafts") {
        return jsonResponse({ drafts: [] });
      }
      if (
        pathname ===
        "/api/projects/proj_1/brands/brand_1/branding/search-snippets"
      ) {
        return jsonResponse({ snippets: [] });
      }
      if (pathname === "/api/projects/proj_1/brands/brand_1/campaigns") {
        return jsonResponse({
          campaigns: [SAMPLE_CAMPAIGNS.campaigns[0]?.campaign],
        });
      }
      if (pathname === "/api/projects/proj_1/brands/brand_1/offers") {
        return jsonResponse({
          offers: [
            {
              id: "offer_1",
              brandId: "brand_1",
              title: "BoursoBank Ultim",
              category: "Current Account",
              priceSummary: "0 EUR/mo",
              conditions: "1 payment/month",
              welcomeBonus: "Up to 150 EUR",
              targetInsight: "Mass affluent digital",
              sourceUrl: "https://www.boursobank.com/banque-en-ligne",
              status: "active",
              linkedCampaigns: [],
              lockedFields: [],
              revision: 1,
              createdAt: "2026-04-01T10:00:00.000Z",
              updatedAt: "2026-05-01T10:00:00.000Z",
            },
          ],
          captures: [],
        });
      }
      if (pathname === "/api/projects/proj_1/brands/brand_1/captures") {
        return jsonResponse({ captures: [] });
      }
      if (pathname === "/api/projects/proj_1/brands/brand_1/external-comms") {
        return jsonResponse({ items: [] });
      }
      if (
        pathname === "/api/projects/proj_1/brands/brand_1/security-incidents"
      ) {
        return jsonResponse({ items: [] });
      }
      if (pathname === "/api/settings/vault") {
        const vault: VaultStatusResponse = opts.vaultStatus ?? {
          workspaceId: "ws_alpha",
          vaultReady: true,
          keySource: "env",
          keyError: null,
          keyErrorCode: null,
          setupInstructions: "",
          secrets: [
            {
              id: "sec_1",
              workspaceId: "ws_alpha",
              secretKey: "treg_api_token",
              provider: "treg",
              keyVersion: 1,
              configured: true,
              hintLast4: "9876",
              fingerprintPrefix: "abcd1234",
              lastVerifiedAt: null,
              updatedAt: "2026-05-01T10:00:00.000Z",
            },
          ],
        };
        return jsonResponse(vault);
      }
      if (pathname === "/api/settings/media") {
        return jsonResponse({
          settings: {
            workspaceId: "ws_alpha",
            channelVideoPolicies: { meta: true },
            maxCacheMb: 2048,
            reservedBytes: 0,
            updatedAt: "2026-05-01T10:00:00.000Z",
          },
          stats: {
            totalAssets: 2,
            cachedAssets: 2,
            failedAssets: 0,
            skippedAssets: 0,
            uniqueFiles: 2,
            totalBytes: 1_048_576,
            reservedBytes: 0,
            totalMb: 1,
            maxCacheMb: 2048,
            usagePct: 0.1,
            byKind: { image: 2, thumbnail: 0, video: 0 },
          },
        });
      }
      if (pathname === "/api/settings/api-keys") {
        return jsonResponse({ apiKeys: [] });
      }
      if (pathname === "/api/settings/invites") {
        return jsonResponse({ invites: [] });
      }
      if (pathname === "/api/auth/sign-out" && method === "POST") {
        return jsonResponse({ ok: true });
      }

      return jsonResponse(
        { error: `Unhandled mock route: ${method} ${pathname}` },
        404,
      );
    },
  );

  return { mockFetch, calls };
}

function renderAppAt(
  initialPath: string,
  opts: {
    session: SessionContextResponse | null;
    mockFetch: typeof globalThis.fetch;
    queryClient?: QueryClient;
  },
) {
  vi.stubGlobal("fetch", opts.mockFetch);
  const queryClient = opts.queryClient ?? createTestQueryClient();
  const history = createMemoryHistory({ initialEntries: [initialPath] });
  const router = createAppRouter({ history, fetch: opts.mockFetch });

  const utils = render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider
        fetch={opts.mockFetch}
        initialSession={opts.session}
        skipInitialFetch
      >
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>,
  );

  return { ...utils, router, queryClient };
}

describe("M5b-4 — Full TanStack Router Tree, Lazy BenchmarkWorkspace, Project Views & Bundle Gate", () => {
  beforeEach(() => {
    window.scrollTo = vi.fn();
  });

  afterEach(() => {
    cleanup();
    clearAllPersistedTregRuns();
    vi.unstubAllGlobals();
    if (typeof window.sessionStorage?.clear === "function") {
      window.sessionStorage.clear();
    }
    if (typeof window.localStorage?.clear === "function") {
      window.localStorage.clear();
    }
    setActiveWorkspaceId(null);
    vi.restoreAllMocks();
  });

  describe("1. Deep-Link Navigation Across Full Rev 2.1 §8 URL Tree", () => {
    it("renders /login with sanitized ?redirect= and /invite/$token cleanly", async () => {
      const { mockFetch } = createMockApiFetch();
      const loginApp = renderAppAt(
        "/login?redirect=%2Fprojects%2Fproj_1%2Ftarifs",
        { session: null, mockFetch },
      );
      expect(await screen.findByLabelText(/email/i)).toBeInTheDocument();
      expect(loginApp.router.state.location.pathname).toBe("/login");
      loginApp.unmount();

      const evilLoginApp = renderAppAt(
        "/login?redirect=https%3A%2F%2Fevil.com%2Fsteal",
        { session: null, mockFetch },
      );
      await waitFor(() => {
        const search = evilLoginApp.router.state.location.search as {
          redirect?: string;
        };
        expect(search.redirect).toBe("/");
      });
      evilLoginApp.unmount();

      const inviteApp = renderAppAt("/invite/tok_m5_parity_123", {
        session: null,
        mockFetch,
      });
      expect(
        await screen.findByRole("heading", { name: /accept|invitation|join/i }),
      ).toBeInTheDocument();
      expect(inviteApp.router.state.location.pathname).toBe(
        "/invite/tok_m5_parity_123",
      );
    });

    it("redirects / to first project overview when projects exist, or renders empty-workspace onboarding", async () => {
      const { mockFetch } = createMockApiFetch();
      const withProjects = renderAppAt("/", {
        session: makeSession(),
        mockFetch,
      });

      await waitFor(() => {
        expect(withProjects.router.state.location.pathname).toBe(
          "/projects/proj_1/overview",
        );
      });
      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();
      withProjects.unmount();

      const emptyMock = createMockApiFetch({ projects: [] });
      renderAppAt("/", {
        session: makeSession(),
        mockFetch: emptyMock.mockFetch,
      });
      expect(
        await screen.findByTestId("empty-workspace-onboarding"),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /create project/i }),
      ).toBeInTheDocument();
    });

    it("deep-links across /settings/{vault,media,api-keys,invites}", async () => {
      const { mockFetch } = createMockApiFetch();
      const session = makeSession({ role: "owner" });

      for (const [routePath, expectedText] of [
        ["/settings/vault", /BYOK|Vault/i],
        ["/settings/media", /Media Cache|Quota/i],
        ["/settings/api-keys", /API Keys|Personal Access/i],
        ["/settings/invites", /Invites|Invite/i],
      ] as const) {
        const app = renderAppAt(routePath, { session, mockFetch });
        await waitFor(() => {
          expect(app.router.state.location.pathname).toBe(routePath);
        });
        expect(
          await screen.findByText(/Workspace Administration/i),
        ).toBeInTheDocument();
        expect(screen.getAllByText(expectedText).length).toBeGreaterThan(0);
        app.unmount();
      }
    });

    it("deep-links across all project sub-pages: overview, price-chart, changes, campaigns, tarifs, flows, swipe-boards", async () => {
      const { mockFetch } = createMockApiFetch();
      const session = makeSession({ role: "owner" });

      // Overview
      const overviewApp = renderAppAt("/projects/proj_1/overview", {
        session,
        mockFetch,
      });
      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();
      overviewApp.unmount();

      // Price Chart
      const priceApp = renderAppAt("/projects/proj_1/price-chart", {
        session,
        mockFetch,
      });
      expect(
        await screen.findByTestId("project-price-chart-view"),
      ).toBeInTheDocument();
      priceApp.unmount();

      // Changes
      const changesApp = renderAppAt("/projects/proj_1/changes", {
        session,
        mockFetch,
      });
      expect(
        await screen.findByTestId("project-changes-view"),
      ).toBeInTheDocument();
      changesApp.unmount();

      // Campaigns + click-through to brand campaigns with highlightCampaign
      const campaignsApp = renderAppAt("/projects/proj_1/campaigns", {
        session,
        mockFetch,
      });
      expect(
        await screen.findByTestId("project-campaign-card-camp_1"),
      ).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: /inspect in brand/i }),
      );
      await waitFor(() => {
        expect(campaignsApp.router.state.location.pathname).toBe(
          "/projects/proj_1/brands/brand_1/campaigns",
        );
        expect(
          (
            campaignsApp.router.state.location.search as {
              highlightCampaign?: string;
            }
          ).highlightCampaign,
        ).toBe("camp_1");
      });
      campaignsApp.unmount();

      // Tarifs & Client Pool + sync-datagouv
      const tarifsApp = renderAppAt("/projects/proj_1/tarifs", {
        session,
        mockFetch,
      });
      expect(
        await screen.findByTestId("tarif-locked-badge-tarif_1"),
      ).toBeInTheDocument();
      expect(
        await screen.findByTestId("client-pool-locked-badge"),
      ).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: /sync data\.gouv tarifs/i }),
      );
      expect(
        await screen.findByText(/human-locked preserved/i),
      ).toBeInTheDocument();
      tarifsApp.unmount();

      // Flows & Feed
      const flowsApp = renderAppAt("/projects/proj_1/flows", {
        session,
        mockFetch,
      });
      expect(await screen.findByTestId("ux-flow-flow_1")).toBeInTheDocument();
      expect(await screen.findByTestId("feed-event-ev_1")).toBeInTheDocument();
      flowsApp.unmount();

      // Swipe Boards + Create & Delete
      const boardsApp = renderAppAt("/projects/proj_1/swipe-boards", {
        session,
        mockFetch,
      });
      expect(
        await screen.findByTestId("swipe-board-row-board_1"),
      ).toBeInTheDocument();
      expect(
        await screen.findByTestId("swipe-board-item-item_1"),
      ).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText(/swipe board name/i), {
        target: { value: "Summer Card Launch" },
      });
      fireEvent.click(screen.getByRole("button", { name: /create board/i }));
      expect(
        await screen.findByTestId("swipe-board-row-board_new"),
      ).toBeInTheDocument();
      boardsApp.unmount();
    });

    it("deep-links to lazy brand tabs with ?highlightCampaign= and ?highlightOffer=", async () => {
      const { mockFetch } = createMockApiFetch();
      const session = makeSession({ role: "owner" });

      const campApp = renderAppAt(
        "/projects/proj_1/brands/brand_1/campaigns?highlightCampaign=camp_1",
        { session, mockFetch },
      );
      expect(
        await screen.findByTestId("project-brand-tab-view"),
      ).toBeInTheDocument();
      expect(
        (await screen.findAllByText(/Spring 150 EUR Welcome Push/i)).length,
      ).toBeGreaterThan(0);
      campApp.unmount();

      const offerApp = renderAppAt(
        "/projects/proj_1/brands/brand_1/offers?highlightOffer=offer_1",
        { session, mockFetch },
      );
      expect(
        (await screen.findAllByText(/BoursoBank Ultim/i)).length,
      ).toBeGreaterThan(0);
      offerApp.unmount();

      const brandingApp = renderAppAt(
        "/projects/proj_1/brands/brand_1/branding",
        { session, mockFetch },
      );
      expect(
        (await screen.findAllByText(/Lowest fees in France/i)).length,
      ).toBeGreaterThan(0);
      brandingApp.unmount();

      const externalApp = renderAppAt(
        "/projects/proj_1/brands/brand_1/external",
        { session, mockFetch },
      );
      expect(
        await screen.findByTestId("project-brand-tab-view"),
      ).toBeInTheDocument();
      expect(
        (await screen.findAllByText(/external|press|coverage|communications/i))
          .length,
      ).toBeGreaterThan(0);
      externalApp.unmount();

      const securityApp = renderAppAt(
        "/projects/proj_1/brands/brand_1/security",
        { session, mockFetch },
      );
      expect(
        await screen.findByTestId("project-brand-tab-view"),
      ).toBeInTheDocument();
      expect(
        (await screen.findAllByText(/security|incident|trust/i)).length,
      ).toBeGreaterThan(0);
      securityApp.unmount();
    });
  });

  describe("2. Auth Redirect, Logout Cache Clear, Scoped Export Download & Owner vs Viewer Gating", () => {
    it("redirects unauthenticated deep-links to /login?redirect=...", async () => {
      const { mockFetch } = createMockApiFetch();
      const app = renderAppAt("/projects/proj_1/tarifs", {
        session: null,
        mockFetch,
      });

      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe("/login");
        expect(
          (app.router.state.location.search as { redirect?: string }).redirect,
        ).toBe("/projects/proj_1/tarifs");
      });
    });

    it("clears QueryClient cache on sign out and navigates to /login", async () => {
      const { mockFetch } = createMockApiFetch();
      const queryClient = createTestQueryClient();
      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
        queryClient,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();
      expect(queryClient.getQueryCache().getAll().length).toBeGreaterThan(0);

      fireEvent.click(screen.getByRole("button", { name: /sign out/i }));

      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe("/login");
      });
      expect(queryClient.getQueryCache().getAll()).toHaveLength(0);
    });

    it("downloads multi-workspace scoped exports with X-Workspace-Id, zero raw /api/ links, and revokes Object URLs", async () => {
      const exportRequests: Array<{
        url: string;
        workspaceHeader: string | null;
        authHeader: string | null;
        credentials: RequestCredentials | undefined;
      }> = [];

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          if (url.includes("/api/projects/proj_1/export")) {
            const headers = new Headers(init?.headers);
            exportRequests.push({
              url,
              workspaceHeader: headers.get(WORKSPACE_ID_HEADER),
              authHeader: headers.get("authorization"),
              credentials: init?.credentials,
            });
            return new Response('{"project":"proj_1"}', {
              status: 200,
              headers: {
                "content-type": "application/json; charset=utf-8",
                "content-disposition":
                  'attachment; filename="fr-banking-benchmark.json"',
              },
            });
          }
          return undefined;
        },
      });

      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      const createObjectUrlSpy = vi.fn(() => "blob:http://localhost/export-1");
      const revokeObjectUrlSpy = vi.fn();
      URL.createObjectURL = createObjectUrlSpy;
      URL.revokeObjectURL = revokeObjectUrlSpy;
      const anchorClickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, "click")
        .mockImplementation(() => {});

      try {
        const { container } = renderAppAt("/projects/proj_1/overview", {
          session: makeSession({ activeWorkspaceId: "ws_beta" }),
          mockFetch,
        });

        expect(
          await screen.findByTestId("project-overview-view"),
        ).toBeInTheDocument();

        // Zero raw <a href="/api/..."> elements in DOM
        const rawApiLinks = container.querySelectorAll('a[href^="/api/"]');
        expect(rawApiLinks).toHaveLength(0);

        fireEvent.click(screen.getByRole("button", { name: /^export$/i }));
        fireEvent.click(
          await screen.findByRole("menuitem", { name: /project json/i }),
        );

        await waitFor(() => {
          expect(exportRequests).toHaveLength(1);
        });
        expect(exportRequests[0]?.workspaceHeader).toBe("ws_beta");
        expect(exportRequests[0]?.authHeader).toBeNull();
        expect(exportRequests[0]?.credentials).toBe("include");
        expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
        expect(anchorClickSpy).toHaveBeenCalledTimes(1);
        expect(revokeObjectUrlSpy).toHaveBeenCalledWith(
          "blob:http://localhost/export-1",
        );
      } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
      }
    });

    it("strictly enforces owner vs viewer gating and NEVER fetches /api/settings/vault for viewers", async () => {
      const { mockFetch, calls } = createMockApiFetch();
      const viewerSession = makeSession({
        role: "viewer",
        memberships: [
          { workspaceId: "ws_alpha", workspaceName: "Alpha", role: "viewer" },
        ],
      });

      renderAppAt("/projects/proj_1/overview", {
        session: viewerSession,
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();

      // Viewer never sees Refresh Data or Paid Treg Import buttons
      expect(
        screen.queryByRole("button", { name: /refresh data/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", {
          name: /ad library import|treg meta ads/i,
        }),
      ).not.toBeInTheDocument();

      // Viewer NEVER triggers GET /api/settings/vault
      const vaultCalls = calls.filter((c) =>
        c.url.includes("/api/settings/vault"),
      );
      expect(vaultCalls).toHaveLength(0);
    });
  });

  describe("3. Live SSE useRunEvents Progress Bar on BenchmarkWorkspace", () => {
    it("streams POST /api/projects/:id/runs (202) -> run.progress -> run.completed and invalidates project detail", async () => {
      let detailFetchCount = 0;
      let sseController: ReadableStreamDefaultController<Uint8Array> | null =
        null;
      const encoder = new TextEncoder();

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.includes("/api/projects/proj_1/runs") && method === "POST") {
            const headers = new Headers(init?.headers);
            expect(headers.get(WORKSPACE_ID_HEADER)).toBe("ws_alpha");
            return jsonResponse({ runId: "run_live_1", status: "queued" }, 202);
          }
          if (url.includes("/api/runs/run_live_1/events")) {
            const headers = new Headers(init?.headers);
            expect(headers.get(WORKSPACE_ID_HEADER)).toBe("ws_alpha");
            expect(init?.credentials).toBe("include");
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                sseController = controller;
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          if (
            url.endsWith("/api/projects/proj_1") ||
            url.includes("/api/projects/proj_1?")
          ) {
            detailFetchCount += 1;
            return jsonResponse(SAMPLE_PROJECT_DETAIL);
          }
          return undefined;
        },
      });

      renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();
      const initialDetailFetches = detailFetchCount;

      fireEvent.click(screen.getByRole("button", { name: /refresh data/i }));

      await waitFor(() => {
        expect(screen.getByTestId("live-run-sse-bar")).toBeInTheDocument();
        expect(sseController).not.toBeNull();
      });

      // Emit run.progress via SSE
      await act(async () => {
        sseController?.enqueue(
          encoder.encode(
            `event: run.progress\nid: 2\ndata: ${JSON.stringify({
              revision: 2,
              run: {
                ...SAMPLE_PROJECT_DETAIL.runs[0],
                id: "run_live_1",
                status: "running",
                revision: 2,
                progress: {
                  totalTasks: 4,
                  completedTasks: 2,
                  failedTasks: 0,
                  currentBrand: "BoursoBank",
                },
              },
              observations: [],
            })}\n\n`,
          ),
        );
      });

      expect(
        await screen.findByText(/Refreshing BoursoBank\.\.\./i),
      ).toBeInTheDocument();
      expect(screen.getByText(/2\/4 checks/i)).toBeInTheDocument();

      // Emit run.completed -> closes stream, hides bar, invalidates project detail
      await act(async () => {
        sseController?.enqueue(
          encoder.encode(
            `event: run.completed\nid: 3\ndata: ${JSON.stringify({
              revision: 3,
              run: {
                ...SAMPLE_PROJECT_DETAIL.runs[0],
                id: "run_live_1",
                status: "completed",
                revision: 3,
                progress: {
                  totalTasks: 4,
                  completedTasks: 4,
                  failedTasks: 0,
                  currentBrand: null,
                },
              },
              observations: [],
            })}\n\n`,
          ),
        );
        sseController?.close();
      });

      await waitFor(() => {
        expect(
          screen.queryByTestId("live-run-sse-bar"),
        ).not.toBeInTheDocument();
      });

      await waitFor(() => {
        expect(detailFetchCount).toBeGreaterThan(initialDetailFetches);
      });
    });
  });

  describe("4. Production Bundle Hygiene & True Lazy-Splitting Gate (P0.9)", () => {
    it("runs a fresh build, proves entry does not preload or statically import lazy chunks, and contains ZERO Node/server modules", () => {
      const testDir = path.dirname(fileURLToPath(import.meta.url));
      const webRoot = path.resolve(testDir, "../..");
      const distDir = path.join(webRoot, "dist");
      const assetsDir = path.join(distDir, "assets");

      // P0.9: Always perform a fresh production build so stale dist/ assets can never pass
      execFileSync("pnpm", ["build"], {
        cwd: webRoot,
        stdio: "pipe",
        env: { ...process.env, NODE_ENV: "production" },
      });

      const indexHtml = fs.readFileSync(
        path.join(distDir, "index.html"),
        "utf8",
      );
      const entryScriptMatch = /src="\/assets\/(index-[^"]+\.js)"/.exec(
        indexHtml,
      );
      expect(entryScriptMatch?.[1]).toBeTruthy();
      const entryChunk = entryScriptMatch?.[1] ?? "";

      // Entry HTML must NOT modulepreload any lazy domain chunk
      expect(indexHtml).not.toMatch(
        /modulepreload[^>]+chunk-(?:branding|offers|campaigns)/,
      );

      const files = fs.readdirSync(assetsDir);
      const jsFiles = files.filter((f) => f.endsWith(".js"));

      const brandingChunk = jsFiles.find((f) =>
        /^chunk-branding-.*\.js$/.test(f),
      );
      const offersChunk = jsFiles.find((f) => /^chunk-offers-.*\.js$/.test(f));
      const campaignsChunk = jsFiles.find((f) =>
        /^chunk-campaigns-.*\.js$/.test(f),
      );

      expect(brandingChunk).toBeTruthy();
      expect(offersChunk).toBeTruthy();
      expect(campaignsChunk).toBeTruthy();

      // Walk the entry chunk's transitive static ES import graph
      const staticImportRe =
        /\bfrom\s*["']\.\/([^"']+\.js)["']|\bimport\s*["']\.\/([^"']+\.js)["']/g;
      const visited = new Set<string>();
      const queue = [entryChunk];
      while (queue.length > 0) {
        const current = queue.shift();
        if (!current || visited.has(current)) continue;
        visited.add(current);
        const fullPath = path.join(assetsDir, current);
        if (!fs.existsSync(fullPath)) continue;
        const src = fs.readFileSync(fullPath, "utf8");
        for (const match of src.matchAll(staticImportRe)) {
          const target = match[1] || match[2];
          if (target && !visited.has(target)) {
            queue.push(target);
          }
        }
      }

      // None of the lazy tab chunks may be statically reachable from the entry bundle
      expect(visited.has(brandingChunk ?? "")).toBe(false);
      expect(visited.has(offersChunk ?? "")).toBe(false);
      expect(visited.has(campaignsChunk ?? "")).toBe(false);

      for (const file of jsFiles) {
        const content = fs.readFileSync(path.join(assetsDir, file), "utf8");
        expect(
          content,
          `Bundle chunk "${file}" must not contain Node built-ins or server modules`,
        ).not.toMatch(FORBIDDEN_BUNDLE_MODULES_RE);
      }
    });
  });

  describe("5. Round 1 Review Blockers Regression Suite", () => {
    it("P0.1 & P1-Sec.1: fetches scoped image previews with X-Workspace-Id/no-store/redirect:error, skips video cachedMedia, blocks same-origin non-media URLs, and revokes blob URLs", async () => {
      const previewRequests: Array<{
        url: string;
        workspaceId: string | null;
        cache: RequestCache | undefined;
        redirect: RequestRedirect | undefined;
      }> = [];
      let blobCounter = 0;
      const createdUrls: string[] = [];
      const revokedUrls: string[] = [];
      const origCreate = URL.createObjectURL;
      const origRevoke = URL.revokeObjectURL;
      URL.createObjectURL = vi.fn(() => {
        const u = `blob:http://localhost/preview-${++blobCounter}`;
        createdUrls.push(u);
        return u;
      });
      URL.revokeObjectURL = vi.fn((u: string) => {
        revokedUrls.push(u);
      });

      const sameOriginVaultUrl = `${window.location.origin}/api/settings/vault`;
      let vaultRequested = false;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          if (url.includes("/api/settings/vault")) {
            vaultRequested = true;
          }
          if (url.includes("/api/projects/proj_1/campaigns")) {
            return jsonResponse({
              ...SAMPLE_CAMPAIGNS,
              campaigns: [
                {
                  ...SAMPLE_CAMPAIGNS.campaigns[0],
                  cachedMedia: [
                    {
                      assetId: "vid_1",
                      localUrl: "/api/media/vid_1",
                      sourceUrl: "https://cdn.example.com/ad.mp4",
                      mediaKind: "video",
                    },
                    {
                      assetId: "thumb_1",
                      localUrl: "/api/media/thumb_1",
                      sourceUrl: "https://cdn.example.com/thumb.png",
                      mediaKind: "thumbnail",
                    },
                  ],
                },
              ],
            });
          }
          if (url.includes("/api/projects/proj_1/swipe-boards/board_1")) {
            return jsonResponse({
              board: {
                id: "board_1",
                projectId: "proj_1",
                name: "Q2 Welcome Bonus Brief",
                description: "Desc",
                itemCount: 1,
                revision: 1,
                createdAt: "2026-04-10T10:00:00.000Z",
                updatedAt: "2026-05-01T10:00:00.000Z",
                items: [
                  {
                    id: "item_evil",
                    boardId: "board_1",
                    projectId: "proj_1",
                    brandId: "brand_1",
                    brandName: "BoursoBank",
                    brandDomain: "boursobank.com",
                    itemType: "ad",
                    refId: "ad_1",
                    title: "Injected Same-Origin Thumbnail",
                    notes: "",
                    thumbnailUrl: sameOriginVaultUrl,
                    sourceUrl: null,
                    tags: [],
                    position: 0,
                    createdAt: "2026-05-01T10:00:00.000Z",
                  },
                ],
              },
            });
          }
          if (
            url.includes("/api/media/thumb_1") ||
            url.includes("/api/media/vid_1") ||
            url.includes("/api/captures/cap_1/file")
          ) {
            const headers = new Headers(init?.headers);
            previewRequests.push({
              url,
              workspaceId: headers.get(WORKSPACE_ID_HEADER),
              cache: init?.cache,
              redirect: init?.redirect,
            });
            return new Response(new Uint8Array([137, 80, 78, 71]), {
              status: 200,
              headers: { "content-type": "image/png" },
            });
          }
          return undefined;
        },
      });

      const viewerSession = makeSession({
        activeWorkspaceId: "ws_beta",
        role: "viewer",
        memberships: [
          { workspaceId: "ws_alpha", workspaceName: "Alpha", role: "viewer" },
          { workspaceId: "ws_beta", workspaceName: "Beta", role: "viewer" },
        ],
      });

      try {
        // 1) Campaigns page: skips video cachedMedia[0], loads thumbnail via scoped blob fetch
        const campApp = renderAppAt("/projects/proj_1/campaigns", {
          session: viewerSession,
          mockFetch,
        });
        await waitFor(() => {
          expect(
            campApp.container.querySelector('img[src^="blob:"]'),
          ).toBeInTheDocument();
        });
        expect(
          previewRequests.some((r) => r.url.includes("/api/media/vid_1")),
        ).toBe(false);
        const thumbReq = previewRequests.find((r) =>
          r.url.includes("/api/media/thumb_1"),
        );
        expect(thumbReq?.workspaceId).toBe("ws_beta");
        expect(thumbReq?.cache).toBe("no-store");
        expect(thumbReq?.redirect).toBe("error");
        campApp.unmount();

        // 2) Flows page: loads capture via scoped blob fetch (never raw img src="/api/captures/...")
        const flowsApp = renderAppAt("/projects/proj_1/flows", {
          session: viewerSession,
          mockFetch,
        });
        await waitFor(() => {
          expect(
            flowsApp.container.querySelector('img[src^="blob:"]'),
          ).toBeInTheDocument();
        });
        expect(
          flowsApp.container.querySelector('img[src^="/api/"]'),
        ).toBeNull();
        const capReq = previewRequests.find((r) =>
          r.url.includes("/api/captures/cap_1/file?inline=1"),
        );
        expect(capReq?.workspaceId).toBe("ws_beta");
        expect(capReq?.cache).toBe("no-store");
        expect(capReq?.redirect).toBe("error");
        flowsApp.unmount();

        // 3) Swipe boards page: absolute same-origin non-media URL (/api/settings/vault) is blocked
        const boardsApp = renderAppAt("/projects/proj_1/swipe-boards", {
          session: viewerSession,
          mockFetch,
        });
        expect(
          await screen.findByText(/Injected Same-Origin Thumbnail/i),
        ).toBeInTheDocument();
        expect(vaultRequested).toBe(false);
        expect(
          boardsApp.container.querySelector(`img[src*="settings/vault"]`),
        ).toBeNull();
        boardsApp.unmount();

        // Every created blob URL must have been cleanly revoked on unmount
        expect(createdUrls.length).toBeGreaterThanOrEqual(2);
        for (const u of createdUrls) {
          expect(revokedUrls).toContain(u);
        }
      } finally {
        URL.createObjectURL = origCreate;
        URL.revokeObjectURL = origRevoke;
      }
    });

    it("P0.2: isolates Refresh Data and Add FR Banking Demo generations so a failing preset never cancels or freezes refresh", async () => {
      let resolveRefreshPost!: (res: Response) => void;
      const refreshPostPromise = new Promise<Response>((res) => {
        resolveRefreshPost = res;
      });
      let sseOpenedForRun = "";

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.includes("/api/presets")) {
            return jsonResponse({
              presets: [
                {
                  id: "fr-retail-banking-demo",
                  label: "FR Retail Banking Demo",
                  description: "Demo",
                  country: "FR",
                  brands: [],
                },
              ],
            });
          }
          if (url.includes("/api/projects/proj_1/runs") && method === "POST") {
            return refreshPostPromise;
          }
          if (url.endsWith("/api/projects") && method === "POST") {
            return jsonResponse({ error: "Preset quota reached" }, 500);
          }
          if (url.includes("/api/runs/run_isolated_1/events")) {
            sseOpenedForRun = "run_isolated_1";
            const stream = new ReadableStream<Uint8Array>({
              start() {
                // keep open
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          return undefined;
        },
      });

      renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();

      // Start Refresh Data (still pending)
      fireEvent.click(screen.getByRole("button", { name: /refresh data/i }));

      // Trigger preset load while refresh POST is in-flight, and let preset fail
      fireEvent.click(
        await screen.findByRole("button", {
          name: /add fr banking demo project/i,
        }),
      );
      expect(
        await screen.findByText(/Preset quota reached/i),
      ).toBeInTheDocument();

      // Now resolve the Refresh POST -> runId MUST be accepted and SSE opened!
      resolveRefreshPost(
        jsonResponse({ runId: "run_isolated_1", status: "queued" }, 202),
      );

      await waitFor(() => {
        expect(screen.getByTestId("live-run-sse-bar")).toBeInTheDocument();
        expect(sseOpenedForRun).toBe("run_isolated_1");
      });
    });

    it("P0.3: clears live SSE bar on terminal snapshot + EOF AND on permanent 404 while keeping Refresh Data re-enabled", async () => {
      const encoder = new TextEncoder();
      let runCounter = 0;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.includes("/api/projects/proj_1/runs") && method === "POST") {
            runCounter += 1;
            return jsonResponse(
              { runId: `run_p03_${runCounter}`, status: "queued" },
              202,
            );
          }
          if (url.includes("/api/runs/run_p03_1/events")) {
            // Terminal snapshot followed immediately by EOF (no separate run.completed event)
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    `event: run.snapshot\nid: 5\ndata: ${JSON.stringify({
                      revision: 5,
                      run: {
                        ...SAMPLE_PROJECT_DETAIL.runs[0],
                        id: "run_p03_1",
                        status: "completed",
                        revision: 5,
                      },
                      observations: [],
                    })}\n\n`,
                  ),
                );
                controller.close();
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          if (url.includes("/api/runs/run_p03_2/events")) {
            return jsonResponse({ error: "Run deleted" }, 404);
          }
          return undefined;
        },
      });

      renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();

      // Case 1: terminal snapshot + EOF
      fireEvent.click(screen.getByRole("button", { name: /refresh data/i }));
      await waitFor(() => {
        expect(
          screen.queryByTestId("live-run-sse-bar"),
        ).not.toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: /refresh data/i }),
        ).not.toBeDisabled();
      });

      // Case 2: permanent 404 on SSE stream
      fireEvent.click(screen.getByRole("button", { name: /refresh data/i }));
      expect(await screen.findByText(/Run deleted/i)).toBeInTheDocument();
      await waitFor(() => {
        expect(
          screen.queryByTestId("live-run-sse-bar"),
        ).not.toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: /refresh data/i }),
        ).not.toBeDisabled();
      });
    });

    it("P0.4: pins export URLs to rendered detail activeRunId/beforeRunId and updates on explicit run selector changes", async () => {
      const exportUrls: string[] = [];
      const origCreate = URL.createObjectURL;
      const origRevoke = URL.revokeObjectURL;
      URL.createObjectURL = vi.fn(() => "blob:http://localhost/exp-p04");
      URL.revokeObjectURL = vi.fn();
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
        () => {},
      );

      const { mockFetch } = createMockApiFetch({
        onRequest: (url) => {
          if (url.includes("/api/projects/proj_1/export")) {
            exportUrls.push(url);
            return new Response("{}", {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return undefined;
        },
      });

      try {
        renderAppAt("/projects/proj_1/overview", {
          session: makeSession(),
          mockFetch,
        });
        expect(
          await screen.findByTestId("project-overview-view"),
        ).toBeInTheDocument();

        // Default selection must pin to detail.activeRunId=run_2 & detail.beforeRunId=run_1
        fireEvent.click(screen.getByRole("button", { name: /^export$/i }));
        fireEvent.click(
          await screen.findByRole("menuitem", { name: /project json/i }),
        );

        await waitFor(() => expect(exportUrls).toHaveLength(1));
        const defaultUrl = new URL(exportUrls[0] ?? "", "http://localhost");
        expect(defaultUrl.searchParams.get("runId")).toBe("run_2");
        expect(defaultUrl.searchParams.get("compareRunId")).toBe("run_1");

        // Explicitly select run_1 snapshot -> export must pin runId=run_1
        fireEvent.change(screen.getByLabelText(/snapshot run/i), {
          target: { value: "run_1" },
        });
        await waitFor(() => {
          expect(screen.getByLabelText(/snapshot run/i)).toHaveValue("run_1");
        });
        fireEvent.click(screen.getByRole("button", { name: /^export$/i }));
        fireEvent.click(
          await screen.findByRole("menuitem", { name: /project json/i }),
        );

        await waitFor(() => expect(exportUrls).toHaveLength(2));
        const explicitUrl = new URL(exportUrls[1] ?? "", "http://localhost");
        expect(explicitUrl.searchParams.get("runId")).toBe("run_1");
      } finally {
        URL.createObjectURL = origCreate;
        URL.revokeObjectURL = origRevoke;
      }
    });

    it("P0.5: evicts deleted project query subtree so Back navigation renders authoritative 404 instead of stale cached detail", async () => {
      let deletedProj1 = false;
      const proj2Summary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        name: "Secondary Benchmark",
      };
      const proj2Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_2",
          name: "Secondary Benchmark",
        },
      };

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/api/projects") && method === "GET") {
            return jsonResponse({
              projects: deletedProj1
                ? [proj2Summary]
                : [SAMPLE_PROJECT_SUMMARY, proj2Summary],
            });
          }
          if (url.includes("/api/projects/proj_1") && method === "DELETE") {
            deletedProj1 = true;
            return jsonResponse({ deleted: true, id: "proj_1" });
          }
          if (url.includes("/api/projects/proj_1") && method === "GET") {
            if (deletedProj1) {
              return jsonResponse({ error: "Project not found." }, 404);
            }
            return jsonResponse(SAMPLE_PROJECT_DETAIL);
          }
          if (url.includes("/api/projects/proj_2") && method === "GET") {
            return jsonResponse(proj2Detail);
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByRole("heading", {
          name: /FR Retail Banking Benchmark/i,
        }),
      ).toBeInTheDocument();

      // Navigate to Project B (proj_2)
      fireEvent.click(
        await screen.findByRole("button", { name: /^Secondary Benchmark/i }),
      );
      expect(
        await screen.findByRole("heading", { name: /Secondary Benchmark/i }),
      ).toBeInTheDocument();

      // Delete Project A while on Project B
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      );
      await waitFor(() => {
        expect(deletedProj1).toBe(true);
      });

      // Go Back to deleted Project A -> must NOT render stale editable detail; must render authoritative 404 error
      await act(async () => {
        app.router.history.back();
      });

      expect(
        await screen.findByTestId("project-detail-error"),
      ).toBeInTheDocument();
      expect(screen.getByText(/Project not found\./i)).toBeInTheDocument();
    });

    it("P0.6: does not hijack navigation back to a newly created project if the user navigated to /settings/vault during list invalidation", async () => {
      let projectListGets = 0;
      let releaseSecondListGet!: (res: Response) => void;
      const secondListGet = new Promise<Response>((res) => {
        releaseSecondListGet = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.includes("/api/presets")) {
            return jsonResponse({
              presets: [
                {
                  id: "fr-retail-banking-demo",
                  label: "FR Retail Banking Demo",
                  description: "Demo",
                  country: "FR",
                  brands: [],
                },
              ],
            });
          }
          if (url.endsWith("/api/projects") && method === "POST") {
            return jsonResponse({ id: "proj_created_bg" }, 201);
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            projectListGets += 1;
            if (projectListGets >= 2) {
              return secondListGet;
            }
            return jsonResponse({ projects: [SAMPLE_PROJECT_SUMMARY] });
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });
      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();

      // Trigger preset creation; POST resolves immediately and starts list invalidation
      fireEvent.click(
        await screen.findByRole("button", {
          name: /add fr banking demo project/i,
        }),
      );
      await waitFor(() => expect(projectListGets).toBeGreaterThanOrEqual(2));

      // Navigate away to Settings Admin while invalidation is still pending
      fireEvent.click(screen.getByRole("button", { name: /^admin$/i }));
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe("/settings/vault");
      });

      // Settle the pending list refetch -> router MUST stay on /settings/vault!
      releaseSecondListGet(
        jsonResponse({ projects: [SAMPLE_PROJECT_SUMMARY] }),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(app.router.state.location.pathname).toBe("/settings/vault");
    });

    it("P0.7: preserves resolved Treg outcome in open dialog when parent clears activeRunId on 409 reconciliation", async () => {
      const baseRun = SAMPLE_PROJECT_DETAIL.runs[0];
      if (!baseRun) throw new Error("Missing sample run");
      const pinnedDetail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        brands: [
          {
            ...SAMPLE_BRAND_1,
            overrides: { metaPageId: "123456789" },
          },
        ],
        runs: [
          {
            ...baseRun,
            id: "run_treg_409",
            layerScope: "layer2_treg",
            status: "completed",
            costStatus: "uncertain",
            actualCostUsd: null,
          },
          ...SAMPLE_PROJECT_DETAIL.runs,
        ],
      };

      const uncertainResult = {
        runId: "run_treg_409",
        workspaceId: "ws_alpha",
        projectId: "proj_1",
        endpoint: "scrapecreators_meta_company_ads",
        channel: "meta",
        status: "completed",
        quotedCostUsd: 0.01,
        actualCostUsd: null,
        costStatus: "uncertain",
        results: [
          {
            brandId: "brand_1",
            brandName: "BoursoBank",
            metaPageId: "123456789",
            status: "error",
            attemptId: "att_1",
            operationKey: "op_1",
            attemptStatus: "uncertain",
            costStatus: "uncertain",
            costUsd: 0,
            adsImported: 0,
            error: "Timeout during billing header",
          },
        ],
      };

      const resolvedResult = {
        ...uncertainResult,
        actualCostUsd: 0,
        costStatus: "not_charged",
        results: [
          {
            ...uncertainResult.results[0],
            attemptStatus: "failed_not_charged",
            costStatus: "not_charged",
            costUsd: 0,
          },
        ],
      };

      let runGetCount = 0;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (
            url.includes("/api/projects/proj_1") &&
            method === "GET" &&
            !url.includes("/enrich") &&
            !url.includes("/runs")
          ) {
            return jsonResponse(pinnedDetail);
          }
          if (
            url.includes("/api/runs/run_treg_409") &&
            !url.includes("/events")
          ) {
            runGetCount += 1;
            const currentResult =
              runGetCount === 1 ? uncertainResult : resolvedResult;
            return jsonResponse({
              run: {
                id: "run_treg_409",
                projectId: "proj_1",
                status: "completed",
                layerScope: "layer2_treg",
                quotedCostUsd: 0.01,
                actualCostUsd: currentResult.actualCostUsd,
                costStatus: currentResult.costStatus,
                revision: runGetCount + 1,
                startedAt: "2026-05-01T10:00:00.000Z",
                updatedAt: "2026-05-01T10:01:00.000Z",
                dispatchedAt: "2026-05-01T10:00:01.000Z",
                completedAt: "2026-05-01T10:01:00.000Z",
                progress: {},
                inputsSnapshot: {},
              },
              observations: [],
              result: currentResult,
            });
          }
          if (
            url.includes("/api/projects/proj_1/enrich/treg/reconcile") &&
            method === "POST"
          ) {
            return jsonResponse(
              {
                error: "Attempt already reconciled by another owner",
                code: "CONFLICT",
              },
              409,
            );
          }
          return undefined;
        },
      });

      renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();

      // Server-recovered uncertain Treg run shows Active badge on parent button
      expect(
        await screen.findByTestId("active-treg-run-badge"),
      ).toBeInTheDocument();

      // Open Treg dialog -> hydrates uncertain result
      fireEvent.click(
        screen.getByRole("button", { name: /ad library import/i }),
      );
      expect(
        await screen.findByRole("button", { name: /^reconcile$/i }),
      ).toBeInTheDocument();

      // Submit reconciliation -> server returns 409 -> dialog revalidates GET /api/runs/run_treg_409
      // which resolves non-uncertain and calls parent onRunCleared("run_treg_409")
      fireEvent.click(screen.getByRole("button", { name: /^reconcile$/i }));
      fireEvent.change(await screen.findByRole("textbox"), {
        target: { value: "Verified in provider console" },
      });
      fireEvent.click(screen.getByRole("checkbox"));
      fireEvent.click(
        screen.getByRole("button", { name: /confirm reconcile/i }),
      );

      // P0.7: Dialog MUST remain open showing the refreshed billing notice (NOT wiped back to quote view!)
      expect(
        await screen.findByText(/Reconciliation status was already updated/i),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /get quote/i }),
      ).not.toBeInTheDocument();
    });

    it("P0.8: disables Swipe Board inputs while create POST is pending and preserves newly created board selection", async () => {
      let resolveCreate!: (res: Response) => void;
      const createPromise = new Promise<Response>((res) => {
        resolveCreate = res;
      });
      let createdOnServer = false;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (
            url.endsWith("/api/projects/proj_1/swipe-boards") &&
            method === "POST"
          ) {
            createdOnServer = true;
            return createPromise;
          }
          if (
            url.endsWith("/api/projects/proj_1/swipe-boards") &&
            method === "GET"
          ) {
            const list: SwipeBoardRecord[] = [
              {
                id: "board_1",
                projectId: "proj_1",
                name: "Q2 Welcome Bonus Brief",
                description: "Desc",
                itemCount: 0,
                revision: 1,
                createdAt: "2026-04-10T10:00:00.000Z",
                updatedAt: "2026-05-01T10:00:00.000Z",
              },
            ];
            if (createdOnServer) {
              list.unshift({
                id: "board_slow_new",
                projectId: "proj_1",
                name: "Slow Created Board",
                description: "Notes",
                itemCount: 0,
                revision: 1,
                createdAt: "2026-05-01T12:00:00.000Z",
                updatedAt: "2026-05-01T12:00:00.000Z",
              });
            }
            return jsonResponse({ boards: list });
          }
          if (
            url.endsWith("/api/projects/proj_1/swipe-boards/board_slow_new")
          ) {
            return jsonResponse({
              board: {
                id: "board_slow_new",
                projectId: "proj_1",
                name: "Slow Created Board",
                description: "Notes",
                itemCount: 0,
                revision: 1,
                createdAt: "2026-05-01T12:00:00.000Z",
                updatedAt: "2026-05-01T12:00:00.000Z",
                items: [],
              },
            });
          }
          return undefined;
        },
      });

      renderAppAt("/projects/proj_1/swipe-boards", {
        session: makeSession(),
        mockFetch,
      });

      const nameInput = await screen.findByLabelText(/swipe board name/i);
      const descInput = screen.getByLabelText(/swipe board description/i);

      fireEvent.change(nameInput, { target: { value: "Slow Created Board" } });
      fireEvent.change(descInput, { target: { value: "Notes" } });
      fireEvent.click(screen.getByRole("button", { name: /create board/i }));

      // Inputs MUST be disabled while POST is in flight
      expect(nameInput).toBeDisabled();
      expect(descInput).toBeDisabled();

      resolveCreate(
        jsonResponse(
          {
            board: {
              id: "board_slow_new",
              projectId: "proj_1",
              name: "Slow Created Board",
              description: "Notes",
              itemCount: 0,
              revision: 1,
              createdAt: "2026-05-01T12:00:00.000Z",
              updatedAt: "2026-05-01T12:00:00.000Z",
            },
          },
          201,
        ),
      );

      expect(
        await screen.findByTestId("swipe-board-row-board_slow_new"),
      ).toBeInTheDocument();
      // Newly created board stays active in the right detail pane
      expect(
        await screen.findByRole("heading", { name: /Slow Created Board/i }),
      ).toBeInTheDocument();
    });

    it("P0.10: distinguishes read errors from empty/missing states with Retry across /, /swipe-boards, and /tarifs", async () => {
      // 1) `/` projects list error -> renders error panel with Retry (NOT empty-workspace onboarding)
      const failHome = createMockApiFetch({
        onRequest: (url) => {
          if (url.endsWith("/api/projects")) {
            return jsonResponse({ error: "Database unavailable" }, 500);
          }
          return undefined;
        },
      });
      const homeApp = renderAppAt("/", {
        session: makeSession(),
        mockFetch: failHome.mockFetch,
      });
      expect(
        await screen.findByTestId("workspace-index-error"),
      ).toBeInTheDocument();
      expect(
        screen.queryByTestId("empty-workspace-onboarding"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /retry/i }),
      ).toBeInTheDocument();
      homeApp.unmount();

      // 2) `/swipe-boards` list error -> renders error alert (NOT "No swipe boards yet.")
      const failBoards = createMockApiFetch({
        onRequest: (url) => {
          if (url.includes("/api/projects/proj_1/swipe-boards")) {
            return jsonResponse({ error: "Boards service failed" }, 500);
          }
          return undefined;
        },
      });
      const boardsApp = renderAppAt("/projects/proj_1/swipe-boards", {
        session: makeSession(),
        mockFetch: failBoards.mockFetch,
      });
      expect(
        await screen.findByTestId("swipe-boards-list-error"),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/No swipe boards yet/i),
      ).not.toBeInTheDocument();
      boardsApp.unmount();

      // 3) `/tarifs` monetization & client-pool errors -> explicit error UI with Retry
      const failTarifs = createMockApiFetch({
        onRequest: (url) => {
          if (url.includes("/tarifs/monetization")) {
            return jsonResponse({ error: "Monetization calc failed" }, 500);
          }
          if (url.includes("/client-pool")) {
            return jsonResponse({ error: "Client pool unavailable" }, 500);
          }
          return undefined;
        },
      });
      const tarifsApp = renderAppAt("/projects/proj_1/tarifs", {
        session: makeSession(),
        mockFetch: failTarifs.mockFetch,
      });
      expect(
        await screen.findByTestId("tarifs-monetization-error"),
      ).toBeInTheDocument();
      expect(
        await screen.findByTestId("client-pool-error"),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/No client pool estimate recorded/i),
      ).not.toBeInTheDocument();
      tarifsApp.unmount();
    });

    it("P1-Sec.2: isolates client Treg handoff records across logout/account swap so delayed execute never leaks to Owner B", async () => {
      const pinnedDetail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        brands: [
          {
            ...SAMPLE_BRAND_1,
            overrides: { metaPageId: "123456789" },
          },
        ],
      };

      let resolveDelayedExecute!: (res: Response) => void;
      const delayedExecute = new Promise<Response>((res) => {
        resolveDelayedExecute = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (
            url.includes("/api/projects/proj_1") &&
            method === "GET" &&
            !url.includes("/enrich") &&
            !url.includes("/runs")
          ) {
            return jsonResponse(pinnedDetail);
          }
          if (url.includes("/enrich/treg/quote") && method === "POST") {
            return jsonResponse({
              quote: {
                approvalTokenId: "tok_owner_a",
                endpoint: "scrapecreators_meta_company_ads",
                channel: "meta",
                targets: [
                  {
                    brandId: "brand_1",
                    brandName: "BoursoBank",
                    metaPageId: "123456789",
                    estimatedCostUsd: 0.01,
                    cached: false,
                  },
                ],
                totalEstimatedCostUsd: 0.01,
                cachedBrandCount: 0,
                liveBrandCount: 1,
                expiresAt: "2026-05-01T11:00:00.000Z",
              },
            });
          }
          if (url.includes("/enrich/treg/execute") && method === "POST") {
            return delayedExecute;
          }
          return undefined;
        },
      });

      // Owner A opens Treg dialog and dispatches slow execute
      const ownerASession = makeSession({
        user: { id: "usr_owner_a", email: "a@perca.local", name: "Owner A" },
      });
      const appA = renderAppAt("/projects/proj_1/overview", {
        session: ownerASession,
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: /ad library import/i }),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /get.*quote|check cost/i }),
      );
      fireEvent.click(
        await screen.findByRole("button", {
          name: /approve & import|confirm & run/i,
        }),
      );

      // Dismiss dialog while execute POST is still in-flight, then sign out as Owner A
      fireEvent.click(screen.getByRole("button", { name: /close/i }));
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole("button", { name: /sign out/i }));
      await waitFor(() => {
        expect(appA.router.state.location.pathname).toBe("/login");
      });
      appA.unmount();

      // Delayed execute from Owner A resolves AFTER logout with an uncertain result
      resolveDelayedExecute(
        jsonResponse({
          result: {
            runId: "run_owner_a_secret",
            workspaceId: "ws_alpha",
            projectId: "proj_1",
            endpoint: "scrapecreators_meta_company_ads",
            channel: "meta",
            status: "completed",
            quotedCostUsd: 0.01,
            actualCostUsd: null,
            costStatus: "uncertain",
            results: [
              {
                brandId: "brand_1",
                brandName: "BoursoBank",
                metaPageId: "123456789",
                status: "error",
                attemptId: "att_secret_a",
                attemptStatus: "uncertain",
                costStatus: "uncertain",
                costUsd: 0,
                adsImported: 0,
                error: "Owner A delayed uncertain error",
              },
            ],
          },
        }),
      );
      await act(async () => {
        await Promise.resolve();
      });

      // Owner B signs in on the same SPA -> opens Treg dialog -> MUST NOT see Owner A's stale client uncertain result!
      const ownerBSession = makeSession({
        user: { id: "usr_owner_b", email: "b@perca.local", name: "Owner B" },
      });
      const appB = renderAppAt("/projects/proj_1/overview", {
        session: ownerBSession,
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: /ad library import/i }),
      );

      // Owner B starts clean on the quote view (zero leakage of Owner A's delayed client result)
      expect(
        await screen.findByRole("button", { name: /get.*quote|check cost/i }),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/Owner A delayed uncertain error/i),
      ).not.toBeInTheDocument();
      appB.unmount();
    });
  });

  describe("6. Round 2 Review Blockers Regression Suite", () => {
    it("Round 2 P0.1 (P0.2): preserves Project A accepted Layer 1 run across successful preset navigation to Project B, tracks SSE, and invalidates A on completion", async () => {
      let resolveRefreshA!: (res: Response) => void;
      const refreshAPost = new Promise<Response>((res) => {
        resolveRefreshA = res;
      });
      let sseControllerA: ReadableStreamDefaultController<Uint8Array> | null =
        null;
      const encoder = new TextEncoder();
      let projADetailGets = 0;

      const projBSummary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_preset_b",
        name: "Preset Project B",
      };
      const projBDetail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_preset_b",
          name: "Preset Project B",
        },
      };
      let createdB = false;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.includes("/api/presets")) {
            return jsonResponse({
              presets: [
                {
                  id: "fr-retail-banking-demo",
                  label: "FR Retail Banking Demo",
                  description: "Demo",
                  country: "FR",
                  brands: [],
                },
              ],
            });
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            return jsonResponse({
              projects: createdB
                ? [SAMPLE_PROJECT_SUMMARY, projBSummary]
                : [SAMPLE_PROJECT_SUMMARY],
            });
          }
          if (url.endsWith("/api/projects") && method === "POST") {
            createdB = true;
            return jsonResponse({ id: "proj_preset_b" }, 201);
          }
          if (url.includes("/api/projects/proj_1/runs") && method === "POST") {
            return refreshAPost;
          }
          if (
            url.includes("/api/projects/proj_1") &&
            method === "GET" &&
            !url.includes("/runs")
          ) {
            projADetailGets += 1;
            return jsonResponse(SAMPLE_PROJECT_DETAIL);
          }
          if (url.includes("/api/projects/proj_preset_b") && method === "GET") {
            return jsonResponse(projBDetail);
          }
          if (url.includes("/api/runs/run_bg_a/events")) {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                sseControllerA = controller;
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });
      expect(
        await screen.findByRole("heading", {
          name: /FR Retail Banking Benchmark/i,
        }),
      ).toBeInTheDocument();

      // 1) Start Refresh on Project A (stays pending)
      fireEvent.click(screen.getByRole("button", { name: /refresh data/i }));

      // 2) Successful preset navigates to Project B BEFORE Project A's POST returns
      fireEvent.click(
        await screen.findByRole("button", {
          name: /add fr banking demo project/i,
        }),
      );
      expect(
        await screen.findByRole("heading", { name: /Preset Project B/i }),
      ).toBeInTheDocument();
      expect(app.router.state.location.pathname).toBe(
        "/projects/proj_preset_b/overview",
      );

      // 3) Project A's POST resolves with 202 { runId: "run_bg_a" } -> SSE MUST open for A!
      resolveRefreshA(
        jsonResponse({ runId: "run_bg_a", status: "queued" }, 202),
      );
      await waitFor(() => {
        expect(sseControllerA).not.toBeNull();
      });

      // 4) Navigate Back to Project A while run_bg_a is still active -> live bar shown & Refresh disabled
      await act(async () => {
        app.router.history.back();
      });
      expect(await screen.findByTestId("live-run-sse-bar")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /refreshing/i }),
      ).toBeDisabled();

      const getsBeforeComplete = projADetailGets;

      // 5) Complete run_bg_a -> live bar clears and Project A detail is invalidated & refetched
      await act(async () => {
        sseControllerA?.enqueue(
          encoder.encode(
            `event: run.completed\nid: 2\ndata: ${JSON.stringify({
              revision: 2,
              run: {
                ...SAMPLE_PROJECT_DETAIL.runs[0],
                id: "run_bg_a",
                projectId: "proj_1",
                status: "completed",
                revision: 2,
              },
              observations: [],
            })}\n\n`,
          ),
        );
        sseControllerA?.close();
      });

      await waitFor(() => {
        expect(
          screen.queryByTestId("live-run-sse-bar"),
        ).not.toBeInTheDocument();
        expect(projADetailGets).toBeGreaterThan(getsBeforeComplete);
      });
    });

    it("Round 2 P0.2 (P0.5): handles overlapping project deletes with a delayed list GET without resurrecting deleted projects", async () => {
      const proj2Summary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        name: "Project Beta",
      };
      const proj3Summary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_3",
        name: "Project Gamma",
      };
      const proj3Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_3",
          name: "Project Gamma",
        },
      };

      let listGetCount = 0;
      let resolveDelayedListAfterDeleteA!: (res: Response) => void;
      const delayedListAfterDeleteA = new Promise<Response>((res) => {
        resolveDelayedListAfterDeleteA = res;
      });
      const deleted = new Set<string>();

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/api/projects") && method === "GET") {
            listGetCount += 1;
            if (listGetCount === 1) {
              return jsonResponse({
                projects: [SAMPLE_PROJECT_SUMMARY, proj2Summary, proj3Summary],
              });
            }
            if (listGetCount === 2) {
              // List GET triggered by Delete A — intentionally delayed and still includes proj_2!
              return delayedListAfterDeleteA;
            }
            // Fresh post-delete GET triggered by Delete B — strictly returns remaining [proj_3]
            const live = [
              SAMPLE_PROJECT_SUMMARY,
              proj2Summary,
              proj3Summary,
            ].filter((p) => !deleted.has(p.id));
            return jsonResponse({ projects: live });
          }
          if (url.includes("/api/projects/proj_1") && method === "DELETE") {
            deleted.add("proj_1");
            return jsonResponse({ deleted: true, id: "proj_1" });
          }
          if (url.includes("/api/projects/proj_2") && method === "DELETE") {
            deleted.add("proj_2");
            return jsonResponse({ deleted: true, id: "proj_2" });
          }
          if (url.includes("/api/projects/proj_3") && method === "GET") {
            return jsonResponse(proj3Detail);
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByRole("button", { name: /Delete Project Beta/i }),
      ).toBeInTheDocument();

      // 1) Delete Project A -> triggers list GET #2 (delayed, contains proj_2 & proj_3)
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      );
      await waitFor(() => expect(listGetCount).toBe(2));

      // 2) While list GET #2 is still held, Delete Project B!
      fireEvent.click(
        screen.getByRole("button", { name: /Delete Project Beta/i }),
      );
      await waitFor(() => expect(listGetCount).toBeGreaterThanOrEqual(3));

      // 3) Now release stale list GET #2 (which still contained Project Beta)
      resolveDelayedListAfterDeleteA(
        jsonResponse({ projects: [proj2Summary, proj3Summary] }),
      );

      // 4) Project Beta MUST NOT be resurrected in cache or sidebar; only Project Gamma remains!
      // Round 4 P0.1: Because the unchanged current route belonged to confirmed deleted proj_1,
      // the latest post-delete list refresh MUST redirect cleanly to /projects/proj_3/overview!
      await waitFor(() => {
        expect(
          screen.queryByRole("button", { name: /Delete Project Beta/i }),
        ).not.toBeInTheDocument();
        expect(
          screen.getByRole("button", { name: /Delete Project Gamma/i }),
        ).toBeInTheDocument();
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_3/overview",
        );
      });

      const cachedList = app.queryClient.getQueryData<{
        projects: ProjectSummary[];
      }>(["ws", "ws_alpha", "projects", "list"]);
      expect(cachedList?.projects.map((p) => p.id)).toEqual(["proj_3"]);
      app.unmount();
    });

    it("Round 2 P0.3 (P0.6): captures route at NewProjectDialog submission so navigating between project tabs during pending POST never hijacks route", async () => {
      let resolveCreatePost!: (res: Response) => void;
      const createPostPromise = new Promise<Response>((res) => {
        resolveCreatePost = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/api/projects") && method === "POST") {
            return createPostPromise;
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();

      // Open NewProjectDialog on /projects/proj_1/overview
      fireEvent.click(screen.getByRole("button", { name: /new project/i }));
      const domainsInput = await screen.findByPlaceholderText(/stripe\.com/i);
      fireEvent.change(domainsInput, { target: { value: "revolut.com" } });
      fireEvent.click(screen.getByRole("button", { name: /create project/i }));

      // While POST /api/projects is still pending, navigate between tabs in the SAME workspace
      await act(async () => {
        await app.router.navigate({ href: "/projects/proj_1/tarifs" });
      });
      expect(app.router.state.location.pathname).toBe(
        "/projects/proj_1/tarifs",
      );

      // Now resolve POST /api/projects -> dialog closes & list invalidates,
      // but router MUST stay on /projects/proj_1/tarifs (NOT redirect to proj_new_tab_race!)
      resolveCreatePost(jsonResponse({ id: "proj_new_tab_race" }, 201));

      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(app.router.state.location.pathname).toBe(
        "/projects/proj_1/tarifs",
      );
    });

    it("Round 2 P0.4 (P0.7): with two uncertain runs, resolving the first preserves its outcome & 409 notice until dismissal and recovers the second only on reopen", async () => {
      const baseRun = SAMPLE_PROJECT_DETAIL.runs[0];
      if (!baseRun) throw new Error("Missing sample run");

      const twoUncertainDetail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        brands: [
          {
            ...SAMPLE_BRAND_1,
            overrides: { metaPageId: "123456789" },
          },
        ],
        runs: [
          {
            ...baseRun,
            id: "run_treg_first",
            layerScope: "layer2_treg",
            status: "completed",
            costStatus: "uncertain",
            actualCostUsd: null,
          },
          {
            ...baseRun,
            id: "run_treg_second",
            layerScope: "layer2_treg",
            status: "completed",
            costStatus: "uncertain",
            actualCostUsd: null,
          },
          ...SAMPLE_PROJECT_DETAIL.runs,
        ],
      };

      const makeRunDetail = (
        runId: string,
        attemptId: string,
        uncertain: boolean,
        rev: number,
        errorText: string,
      ) => ({
        run: {
          id: runId,
          projectId: "proj_1",
          status: "completed",
          layerScope: "layer2_treg",
          quotedCostUsd: 0.01,
          actualCostUsd: uncertain ? null : 0,
          costStatus: uncertain ? "uncertain" : "not_charged",
          revision: rev,
          startedAt: "2026-05-01T10:00:00.000Z",
          updatedAt: "2026-05-01T10:01:00.000Z",
          dispatchedAt: "2026-05-01T10:00:01.000Z",
          completedAt: "2026-05-01T10:01:00.000Z",
          progress: {},
          inputsSnapshot: {},
        },
        observations: [],
        result: {
          runId,
          workspaceId: "ws_alpha",
          projectId: "proj_1",
          endpoint: "scrapecreators_meta_company_ads",
          channel: "meta",
          status: "completed",
          quotedCostUsd: 0.01,
          actualCostUsd: uncertain ? null : 0,
          costStatus: uncertain ? "uncertain" : "not_charged",
          results: [
            {
              brandId: "brand_1",
              brandName: "BoursoBank",
              metaPageId: "123456789",
              status: "error",
              attemptId,
              operationKey: `op_${attemptId}`,
              attemptStatus: uncertain ? "uncertain" : "failed_not_charged",
              costStatus: uncertain ? "uncertain" : "not_charged",
              costUsd: 0,
              adsImported: 0,
              error: errorText,
            },
          ],
        },
      });

      let firstRunGets = 0;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (
            url.includes("/api/projects/proj_1") &&
            method === "GET" &&
            !url.includes("/enrich") &&
            !url.includes("/runs")
          ) {
            return jsonResponse(twoUncertainDetail);
          }
          if (
            url.includes("/api/runs/run_treg_first") &&
            !url.includes("/events")
          ) {
            firstRunGets += 1;
            return jsonResponse(
              makeRunDetail(
                "run_treg_first",
                "att_first",
                firstRunGets === 1,
                firstRunGets + 1,
                "First uncertain billing error",
              ),
            );
          }
          if (
            url.includes("/api/runs/run_treg_second") &&
            !url.includes("/events")
          ) {
            return jsonResponse(
              makeRunDetail(
                "run_treg_second",
                "att_second",
                true,
                2,
                "Second uncertain billing error",
              ),
            );
          }
          if (
            url.includes("/api/projects/proj_1/enrich/treg/reconcile") &&
            method === "POST"
          ) {
            return jsonResponse(
              { error: "Already resolved", code: "CONFLICT" },
              409,
            );
          }
          return undefined;
        },
      });

      renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });
      expect(
        await screen.findByTestId("active-treg-run-badge"),
      ).toBeInTheDocument();

      // Open dialog -> hydrates FIRST uncertain run
      fireEvent.click(
        screen.getByRole("button", { name: /ad library import/i }),
      );
      expect(
        await screen.findByText(/First uncertain billing error/i),
      ).toBeInTheDocument();

      // Resolve FIRST run via 409 -> MUST preserve FIRST outcome & 409 notice (NOT jump to second run!)
      fireEvent.click(screen.getByRole("button", { name: /^reconcile$/i }));
      fireEvent.change(await screen.findByRole("textbox"), {
        target: { value: "Verified in Treg console" },
      });
      fireEvent.click(screen.getByRole("checkbox"));
      fireEvent.click(
        screen.getByRole("button", { name: /confirm reconcile/i }),
      );

      expect(
        await screen.findByText(/Reconciliation status was already updated/i),
      ).toBeInTheDocument();
      expect(
        screen.queryByText(/Second uncertain billing error/i),
      ).not.toBeInTheDocument();

      // Dismiss dialog and REOPEN -> NOW recovers the SECOND uncertain run!
      fireEvent.click(screen.getByRole("button", { name: /close/i }));
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });

      fireEvent.click(
        screen.getByRole("button", { name: /ad library import/i }),
      );
      expect(
        await screen.findByText(/Second uncertain billing error/i),
      ).toBeInTheDocument();
    });

    it("Round 2 P1-Sec.1 (P1-Sec.2): purges Treg handoff maps and blocks late execute callbacks when user signs out from /settings after unmounting BenchmarkWorkspace", async () => {
      const pinnedDetail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        brands: [
          {
            ...SAMPLE_BRAND_1,
            overrides: { metaPageId: "123456789" },
          },
        ],
      };

      let resolveDelayedExecute!: (res: Response) => void;
      const delayedExecute = new Promise<Response>((res) => {
        resolveDelayedExecute = res;
      });
      let projectGetsAfterLogout = 0;
      let loggedOut = false;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (loggedOut && url.includes("/api/projects")) {
            projectGetsAfterLogout += 1;
          }
          if (
            url.includes("/api/projects/proj_1") &&
            method === "GET" &&
            !url.includes("/enrich") &&
            !url.includes("/runs")
          ) {
            return jsonResponse(pinnedDetail);
          }
          if (url.includes("/enrich/treg/quote") && method === "POST") {
            return jsonResponse({
              quote: {
                approvalTokenId: "tok_settings_logout",
                endpoint: "scrapecreators_meta_company_ads",
                channel: "meta",
                targets: [
                  {
                    brandId: "brand_1",
                    brandName: "BoursoBank",
                    metaPageId: "123456789",
                    estimatedCostUsd: 0.01,
                    cached: false,
                  },
                ],
                totalEstimatedCostUsd: 0.01,
                cachedBrandCount: 0,
                liveBrandCount: 1,
                expiresAt: "2026-05-01T11:00:00.000Z",
              },
            });
          }
          if (url.includes("/enrich/treg/execute") && method === "POST") {
            return delayedExecute;
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();

      // 1) Start slow paid Treg execute, dismiss dialog while in-flight
      fireEvent.click(
        screen.getByRole("button", { name: /ad library import/i }),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /get.*quote|check cost/i }),
      );
      fireEvent.click(
        await screen.findByRole("button", {
          name: /approve & import|confirm & run/i,
        }),
      );
      expect(inFlightTregExecutesByScope.size).toBe(1);

      fireEvent.click(screen.getByRole("button", { name: /close/i }));
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });

      // 2) Navigate to /settings/vault -> BenchmarkWorkspace is UNMOUNTED!
      fireEvent.click(screen.getByRole("button", { name: /^admin$/i }));
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe("/settings/vault");
      });
      expect(
        screen.queryByTestId("benchmark-workspace"),
      ).not.toBeInTheDocument();

      // 3) Sign out from SettingsLayout -> shared AuthProvider MUST purge maps & bump epoch
      loggedOut = true;
      fireEvent.click(screen.getByRole("button", { name: /sign out/i }));
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe("/login");
      });
      expect(inFlightTregExecutesByScope.size).toBe(0);
      expect(persistedTregRunsByScope.size).toBe(0);

      // 4) Late execute response arrives AFTER logout -> MUST NOT repopulate maps or fire onCompleted!
      resolveDelayedExecute(
        jsonResponse({
          result: {
            runId: "run_late_after_settings_logout",
            workspaceId: "ws_alpha",
            projectId: "proj_1",
            endpoint: "scrapecreators_meta_company_ads",
            channel: "meta",
            status: "completed",
            quotedCostUsd: 0.01,
            actualCostUsd: null,
            costStatus: "uncertain",
            results: [
              {
                brandId: "brand_1",
                brandName: "BoursoBank",
                metaPageId: "123456789",
                status: "error",
                attemptId: "att_late",
                attemptStatus: "uncertain",
                costStatus: "uncertain",
                costUsd: 0,
                adsImported: 0,
                error: "Late uncertain result",
              },
            ],
          },
        }),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(persistedTregRunsByScope.size).toBe(0);
      expect(inFlightTregExecutesByScope.size).toBe(0);
      expect(projectGetsAfterLogout).toBe(0);
      app.unmount();
    });

    it("Round 2 P1-Sec.2 (P1-Sec.1): rejects external image redirects back to disallowed app paths using credential-free fetch with redirect: error", async () => {
      const externalRequests: Array<{
        url: string;
        credentials: RequestCredentials | undefined;
        redirect: RequestRedirect | undefined;
        cache: RequestCache | undefined;
        workspaceHeader: string | null;
      }> = [];
      let vaultHit = false;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          if (url.includes("/api/settings/vault")) {
            vaultHit = true;
          }
          if (url.includes("/api/projects/proj_1/swipe-boards/board_1")) {
            return jsonResponse({
              board: {
                id: "board_1",
                projectId: "proj_1",
                name: "Redirect Test Board",
                description: "",
                itemCount: 1,
                revision: 1,
                createdAt: "2026-04-10T10:00:00.000Z",
                updatedAt: "2026-05-01T10:00:00.000Z",
                items: [
                  {
                    id: "item_redirect",
                    boardId: "board_1",
                    projectId: "proj_1",
                    brandId: "brand_1",
                    brandName: "BoursoBank",
                    brandDomain: "boursobank.com",
                    itemType: "ad",
                    refId: "ad_redirect",
                    title: "Sibling Origin Redirect Thumbnail",
                    notes: "",
                    thumbnailUrl:
                      "https://sibling.attacker.test/bounce-to-vault.png",
                    sourceUrl: null,
                    tags: [],
                    position: 0,
                    createdAt: "2026-05-01T10:00:00.000Z",
                  },
                ],
              },
            });
          }
          if (url === "https://sibling.attacker.test/bounce-to-vault.png") {
            const headers = new Headers(init?.headers);
            externalRequests.push({
              url,
              credentials: init?.credentials,
              redirect: init?.redirect,
              cache: init?.cache,
              workspaceHeader: headers.get(WORKSPACE_ID_HEADER),
            });
            // Simulate a 302 redirect back to the app's /api/settings/vault
            return new Response(null, {
              status: 302,
              headers: {
                location: `${window.location.origin}/api/settings/vault`,
              },
            });
          }
          return undefined;
        },
      });

      const viewerSession = makeSession({
        role: "viewer",
        memberships: [
          { workspaceId: "ws_alpha", workspaceName: "Alpha", role: "viewer" },
        ],
      });

      const app = renderAppAt("/projects/proj_1/swipe-boards", {
        session: viewerSession,
        mockFetch,
      });

      expect(
        await screen.findByText(/Sibling Origin Redirect Thumbnail/i),
      ).toBeInTheDocument();

      await waitFor(() => {
        expect(externalRequests).toHaveLength(1);
      });
      expect(externalRequests[0]?.credentials).toBe("omit");
      expect(externalRequests[0]?.redirect).toBe("error");
      expect(externalRequests[0]?.cache).toBe("no-store");
      expect(externalRequests[0]?.workspaceHeader).toBeNull();
      expect(vaultHit).toBe(false);
      expect(app.container.querySelector("img")).toBeNull();
      app.unmount();
    });
  });

  describe("Round 4 Blocker Regression Gates", () => {
    it("Round 4 P0.2: superseded post-delete list GET never overwrites a newer preset creation list refetch", async () => {
      const proj2Summary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        name: "Project Beta",
      };
      const projNewSummary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_new",
        name: "Fresh Preset Benchmark",
      };
      const projNewDetail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_new",
          name: "Fresh Preset Benchmark",
        },
      };

      let listGetCount = 0;
      let resolveHeldDeleteList!: (res: Response) => void;
      const heldDeleteList = new Promise<Response>((res) => {
        resolveHeldDeleteList = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.includes("/api/presets") && method === "GET") {
            return jsonResponse({
              presets: [
                {
                  id: "fr-retail-banking-demo",
                  label: "FR Retail Banking Demo",
                  description: "Demo",
                  country: "FR",
                  brands: [],
                },
              ],
            });
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            listGetCount += 1;
            if (listGetCount === 1) {
              return jsonResponse({
                projects: [SAMPLE_PROJECT_SUMMARY, proj2Summary],
              });
            }
            if (listGetCount === 2) {
              // Post-delete GET for background proj_2 — held until AFTER preset creation settles!
              return heldDeleteList;
            }
            // Newer refetch triggered by preset creation — includes proj_new!
            return jsonResponse({
              projects: [SAMPLE_PROJECT_SUMMARY, projNewSummary],
            });
          }
          if (url.includes("/api/projects/proj_2") && method === "DELETE") {
            return jsonResponse({ deleted: true, id: "proj_2" });
          }
          if (url.endsWith("/api/projects") && method === "POST") {
            return jsonResponse({ id: "proj_new" }, 201);
          }
          if (url.includes("/api/projects/proj_new") && method === "GET") {
            return jsonResponse(projNewDetail);
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByRole("button", { name: /Delete Project Beta/i }),
      ).toBeInTheDocument();

      // 1) Delete background Project Beta -> holds post-delete list GET #2
      fireEvent.click(
        screen.getByRole("button", { name: /Delete Project Beta/i }),
      );
      await waitFor(() => expect(listGetCount).toBe(2));

      // 2) Create a preset while GET #2 is still held -> cancels GET #2, refetches GET #3, navigates to proj_new
      fireEvent.click(
        await screen.findByRole("button", {
          name: /add fr banking demo project/i,
        }),
      );
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_new/overview",
        );
        expect(listGetCount).toBeGreaterThanOrEqual(3);
      });

      // 3) Release stale held GET #2 snapshot (missing proj_new!)
      resolveHeldDeleteList(
        jsonResponse({ projects: [SAMPLE_PROJECT_SUMMARY] }),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // 4) Cache and sidebar MUST keep proj_new — stale post-delete snapshot MUST be discarded!
      const cachedList = app.queryClient.getQueryData<{
        projects: ProjectSummary[];
      }>(["ws", "ws_alpha", "projects", "list"]);
      expect(cachedList?.projects.map((p) => p.id)).toEqual([
        "proj_1",
        "proj_new",
      ]);
      expect(
        screen.getByRole("button", { name: /Delete Fresh Preset Benchmark/i }),
      ).toBeInTheDocument();
      app.unmount();
    });

    it("Round 4 P0.2: awaits post-delete list GET retry before choosing navigation destination", async () => {
      const proj2Summary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        name: "Project Beta (Deleted Elsewhere)",
      };
      const proj3Summary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_3",
        name: "Project Gamma (Authoritative)",
      };
      const proj3Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_3",
          name: "Project Gamma (Authoritative)",
        },
      };

      let listGetCount = 0;
      let resolveRetryList!: (res: Response) => void;
      const retryListPromise = new Promise<Response>((res) => {
        resolveRetryList = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/api/projects") && method === "GET") {
            listGetCount += 1;
            if (listGetCount === 1) {
              // Pre-delete cache only knows about proj_1 & proj_2
              return jsonResponse({
                projects: [SAMPLE_PROJECT_SUMMARY, proj2Summary],
              });
            }
            if (listGetCount === 2) {
              // First post-delete GET fails with transient 500
              return jsonResponse({ error: "Temporary list error" }, 500);
            }
            if (listGetCount === 3) {
              // Retry GET — held so we verify navigation waits for it!
              return retryListPromise;
            }
            return jsonResponse({ projects: [proj3Summary] });
          }
          if (url.includes("/api/projects/proj_1") && method === "DELETE") {
            return jsonResponse({ deleted: true, id: "proj_1" });
          }
          if (url.includes("/api/projects/proj_3") && method === "GET") {
            return jsonResponse(proj3Detail);
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      ).toBeInTheDocument();

      // Trigger Delete on proj_1 -> GET #2 fails (500) -> awaits retry GET #3
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      );
      await waitFor(() => expect(listGetCount).toBe(3));

      // Before retry resolves, MUST NOT have prematurely navigated to stale cached proj_2!
      expect(app.router.state.location.pathname).toBe(
        "/projects/proj_1/overview",
      );

      // Resolve retry GET #3 with authoritative [proj_3] -> navigates to /projects/proj_3/overview!
      resolveRetryList(jsonResponse({ projects: [proj3Summary] }));

      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_3/overview",
        );
      });
      app.unmount();
    });

    it("Round 4 P0.3: failed DELETE during Refresh preserves pending run tracking, SSE subscription, and completion invalidation", async () => {
      let resolveRefreshPost!: (res: Response) => void;
      const refreshPostPromise = new Promise<Response>((res) => {
        resolveRefreshPost = res;
      });
      let sseController: ReadableStreamDefaultController<Uint8Array> | null =
        null;
      const encoder = new TextEncoder();
      let proj1DetailGets = 0;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (
            url.includes("/api/projects/proj_1") &&
            !url.includes("/runs") &&
            method === "GET"
          ) {
            proj1DetailGets += 1;
            return jsonResponse(SAMPLE_PROJECT_DETAIL);
          }
          if (url.includes("/api/projects/proj_1/runs") && method === "POST") {
            return refreshPostPromise;
          }
          if (url.includes("/api/projects/proj_1") && method === "DELETE") {
            return jsonResponse({ error: "Project locked for deletion" }, 500);
          }
          if (url.includes("/api/runs/run_survive_del/events")) {
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                sseController = controller;
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      const refreshBtn = await screen.findByRole("button", {
        name: /Refresh Data/i,
      });

      // 1) Start Refresh Data (POST pending)
      fireEvent.click(refreshBtn);
      await waitFor(() => expect(refreshBtn).toBeDisabled());

      // 2) Attempt DELETE on proj_1 while Refresh POST is pending -> DELETE fails with 500!
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      );
      expect(
        await screen.findByText(/Project locked for deletion/i),
      ).toBeInTheDocument();

      // 3) Pending Refresh POST MUST still be accepted and Refresh MUST stay disabled!
      expect(refreshBtn).toBeDisabled();
      resolveRefreshPost(
        jsonResponse({ runId: "run_survive_del", status: "queued" }, 202),
      );

      await waitFor(() => {
        expect(screen.getByTestId("live-run-sse-bar")).toBeInTheDocument();
        expect(sseController).not.toBeNull();
        expect(refreshBtn).toBeDisabled();
      });

      // 4) Emit run.completed on SSE -> detail MUST still be invalidated and Refresh re-enabled!
      const getsBeforeComplete = proj1DetailGets;
      act(() => {
        sseController?.enqueue(
          encoder.encode(
            `event: run.completed\ndata: ${JSON.stringify({
              runId: "run_survive_del",
              status: "completed",
              completedTasks: 4,
              totalTasks: 4,
            })}\n\n`,
          ),
        );
        sseController?.close();
      });

      await waitFor(() => {
        expect(
          screen.queryByTestId("live-run-sse-bar"),
        ).not.toBeInTheDocument();
        expect(proj1DetailGets).toBeGreaterThan(getsBeforeComplete);
        expect(refreshBtn).not.toBeDisabled();
      });
      app.unmount();
    });

    it("Round 4 P0.4: late 202 from dismissed Treg execute on Project A keeps scoped record for A without hijacking Project B's open import dialog", async () => {
      const proj1Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        brands: [
          {
            ...SAMPLE_BRAND_1,
            overrides: { metaPageId: "123456789" },
          },
        ],
      };
      const proj2Summary: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        name: "Project Beta",
      };
      const proj2Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_2",
          name: "Project Beta",
        },
        brands: [
          {
            ...SAMPLE_BRAND_1,
            id: "brand_beta",
            name: "Revolut FR",
            domain: "revolut.com",
            overrides: { metaPageId: "987654321" },
          },
        ],
      };

      let resolveExecuteA!: (res: Response) => void;
      const executeAPromise = new Promise<Response>((res) => {
        resolveExecuteA = res;
      });
      const runARequestsWhileOnB: string[] = [];
      let currentlyOnProjectB = false;
      let projAResumeGets = 0;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (
            currentlyOnProjectB &&
            (url.includes("/api/runs/run_treg_a") ||
              url.includes("/api/projects/proj_2/enrich/treg/runs/"))
          ) {
            runARequestsWhileOnB.push(url);
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            return jsonResponse({
              projects: [SAMPLE_PROJECT_SUMMARY, proj2Summary],
            });
          }
          if (
            url.includes("/api/projects/proj_1") &&
            !url.includes("/enrich") &&
            !url.includes("/runs") &&
            method === "GET"
          ) {
            return jsonResponse(proj1Detail);
          }
          if (
            url.includes("/api/projects/proj_2") &&
            !url.includes("/enrich") &&
            !url.includes("/runs") &&
            method === "GET"
          ) {
            return jsonResponse(proj2Detail);
          }
          if (url.includes("/api/projects/proj_1/enrich/treg/quote")) {
            return jsonResponse({
              quote: {
                approvalTokenId: "tok_proj_a",
                endpoint: "scrapecreators_meta_company_ads",
                channel: "meta",
                targets: [
                  {
                    brandId: "brand_1",
                    brandName: "BoursoBank",
                    metaPageId: "123456789",
                    estimatedCostUsd: 0.01,
                    cached: false,
                  },
                ],
                totalEstimatedCostUsd: 0.01,
                cachedBrandCount: 0,
                liveBrandCount: 1,
                expiresAt: "2026-05-01T11:00:00.000Z",
              },
            });
          }
          if (url.includes("/api/projects/proj_2/enrich/treg/quote")) {
            return jsonResponse({
              quote: {
                approvalTokenId: "tok_proj_b",
                endpoint: "scrapecreators_meta_company_ads",
                channel: "meta",
                targets: [
                  {
                    brandId: "brand_beta",
                    brandName: "Revolut FR",
                    metaPageId: "987654321",
                    estimatedCostUsd: 0.02,
                    cached: false,
                  },
                ],
                totalEstimatedCostUsd: 0.02,
                cachedBrandCount: 0,
                liveBrandCount: 1,
                expiresAt: "2026-05-01T11:00:00.000Z",
              },
            });
          }
          if (
            url.includes("/api/projects/proj_1/enrich/treg/execute") &&
            method === "POST"
          ) {
            return executeAPromise;
          }
          if (url.includes("/api/runs/run_treg_a/events")) {
            const stream = new ReadableStream<Uint8Array>({
              start() {
                // Keep SSE open while verifying resume on Project A
              },
            });
            return new Response(stream, {
              status: 200,
              headers: { "content-type": "text/event-stream" },
            });
          }
          if (
            url.includes("/api/runs/run_treg_a") &&
            !url.includes("/events") &&
            method === "GET"
          ) {
            projAResumeGets += 1;
            return jsonResponse({
              run: {
                id: "run_treg_a",
                workspaceId: "ws_alpha",
                projectId: "proj_1",
                status: "running",
                layerScope: "layer2_treg",
                result: {
                  runId: "run_treg_a",
                  workspaceId: "ws_alpha",
                  projectId: "proj_1",
                  endpoint: "scrapecreators_meta_company_ads",
                  channel: "meta",
                  status: "running",
                  quotedCostUsd: 0.01,
                  actualCostUsd: null,
                  costStatus: "not_charged",
                  results: [],
                },
              },
            });
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      // 1) On Project A, open Treg dialog, get quote, start slow execute, and dismiss dialog
      expect(
        await screen.findByTestId("project-overview-view"),
      ).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: /ad library import/i }),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /get.*quote|check cost/i }),
      );
      fireEvent.click(
        await screen.findByRole("button", {
          name: /approve & import|confirm & run/i,
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: /close/i }));
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });

      // 2) Switch to Project B and open Project B's Treg import dialog + request B's quote
      fireEvent.click(screen.getByRole("button", { name: /^Project Beta\b/i }));
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_2/overview",
        );
      });
      currentlyOnProjectB = true;
      fireEvent.click(
        await screen.findByRole("button", { name: /ad library import/i }),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /get.*quote|check cost/i }),
      );
      expect(await screen.findByText(/\$0\.02/i)).toBeInTheDocument();

      // 3) Now resolve Project A's execute with 202 { runId: "run_treg_a" }!
      resolveExecuteA(
        jsonResponse(
          {
            result: {
              runId: "run_treg_a",
              workspaceId: "ws_alpha",
              projectId: "proj_1",
              endpoint: "scrapecreators_meta_company_ads",
              channel: "meta",
              status: "queued",
              quotedCostUsd: 0.01,
              actualCostUsd: null,
              costStatus: "not_charged",
              results: [],
            },
          },
          202,
        ),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // 4) Project B's open dialog MUST keep B's $0.02 quote intact and NEVER try to resume run_treg_a!
      expect(screen.getByText(/\$0\.02/i)).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /approve & import|confirm & run/i }),
      ).toBeInTheDocument();
      expect(runARequestsWhileOnB).toEqual([]);

      // 5) Close B's dialog, switch back to Project A -> A's scoped record MUST still be tracked & resumable!
      currentlyOnProjectB = false;
      fireEvent.click(screen.getByRole("button", { name: /close/i }));
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      });
      fireEvent.click(
        screen.getByRole("button", {
          name: /^FR Retail Banking Benchmark\b/i,
        }),
      );
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_1/overview",
        );
      });
      expect(
        await screen.findByTestId("active-treg-run-badge"),
      ).toBeInTheDocument();
      fireEvent.click(
        screen.getByRole("button", { name: /ad library import/i }),
      );
      await waitFor(() => {
        expect(projAResumeGets).toBeGreaterThanOrEqual(1);
      });
      app.unmount();
    });

    it("M6a (M5b-4): concurrent handleDeleteFolder invalidation does NOT cancel handleDeleteProject redirect off deleted project", async () => {
      const folder1: FolderSummary = {
        id: "folder_1",
        workspaceId: "ws_alpha",
        name: "Banking Benchmarks",
        position: 0,
        createdAt: "2026-04-01T10:00:00.000Z",
      };
      const proj1InFolder: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_1",
        folderId: "folder_1",
      };
      const proj2Remaining: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        folderId: null,
        name: "Project Beta",
      };
      const proj2Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_2",
          name: "Project Beta",
        },
      };

      let listGetCount = 0;
      let folderDeleted = false;
      let projectDeleted = false;
      let resolveHeldDeleteList!: (res: Response) => void;
      const heldDeleteList = new Promise<Response>((res) => {
        resolveHeldDeleteList = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/api/folders") && method === "GET") {
            return jsonResponse({ folders: folderDeleted ? [] : [folder1] });
          }
          if (url.endsWith("/api/folders/folder_1") && method === "DELETE") {
            folderDeleted = true;
            return jsonResponse({ deleted: true });
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            listGetCount += 1;
            if (listGetCount === 1) {
              return jsonResponse({
                projects: [proj1InFolder, proj2Remaining],
              });
            }
            if (listGetCount === 2) {
              // Post-delete GET started by handleDeleteProject — held while folder delete fires!
              return heldDeleteList;
            }
            // Refetch triggered by handleDeleteFolder's invalidateProjectList
            return jsonResponse({
              projects: projectDeleted
                ? [proj2Remaining]
                : [proj1InFolder, proj2Remaining],
            });
          }
          if (url.includes("/api/projects/proj_1") && method === "DELETE") {
            projectDeleted = true;
            return jsonResponse({ deleted: true, id: "proj_1" });
          }
          if (url.includes("/api/projects/proj_2") && method === "GET") {
            return jsonResponse(proj2Detail);
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      ).toBeInTheDocument();

      // 1) Delete active proj_1 -> holds post-delete list GET #2
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      );
      await waitFor(() => expect(listGetCount).toBe(2));

      // 2) Concurrently delete folder_1 -> calls invalidateProjectList, bumping listRefreshGenRef
      //    and cancelling GET #2 while triggering GET #3!
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete folder Banking Benchmarks/i,
        }),
      );

      // 3) Release superseded GET #2 so all pending promises settle cleanly
      resolveHeldDeleteList(jsonResponse({ projects: [proj2Remaining] }));

      // 4) User MUST still be redirected away from deleted /projects/proj_1/overview to /projects/proj_2/overview!
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_2/overview",
        );
      });
      app.unmount();
    });

    it("M6a (M5b-4): concurrent handleAssignProjectFolder invalidation does NOT cancel handleDeleteProject redirect off deleted project", async () => {
      const folder1: FolderSummary = {
        id: "folder_1",
        workspaceId: "ws_alpha",
        name: "Banking Benchmarks",
        position: 0,
        createdAt: "2026-04-01T10:00:00.000Z",
      };
      const proj2Remaining: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        folderId: null,
        name: "Project Beta",
      };
      const proj2Assigned: ProjectSummary = {
        ...proj2Remaining,
        folderId: "folder_1",
      };
      const proj2Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_2",
          folderId: "folder_1",
          name: "Project Beta",
        },
      };

      let listGetCount = 0;
      let resolveHeldDeleteList!: (res: Response) => void;
      const heldDeleteList = new Promise<Response>((res) => {
        resolveHeldDeleteList = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/api/folders") && method === "GET") {
            return jsonResponse({ folders: [folder1] });
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            listGetCount += 1;
            if (listGetCount === 1) {
              return jsonResponse({
                projects: [SAMPLE_PROJECT_SUMMARY, proj2Remaining],
              });
            }
            if (listGetCount === 2) {
              return heldDeleteList;
            }
            return jsonResponse({ projects: [proj2Assigned] });
          }
          if (url.includes("/api/projects/proj_1") && method === "DELETE") {
            return jsonResponse({ deleted: true, id: "proj_1" });
          }
          if (url.includes("/api/projects/proj_2") && method === "PATCH") {
            return jsonResponse({ project: proj2Assigned });
          }
          if (url.includes("/api/projects/proj_2") && method === "GET") {
            return jsonResponse(proj2Detail);
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      ).toBeInTheDocument();

      // 1) Delete active proj_1 -> holds post-delete list GET #2
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      );
      await waitFor(() => expect(listGetCount).toBe(2));

      // 2) Concurrently move Project Beta into folder_1 -> calls invalidateProjectList
      const moveSelect = screen.getByLabelText(/Move Project Beta to folder/i);
      fireEvent.change(moveSelect, { target: { value: "folder_1" } });

      resolveHeldDeleteList(jsonResponse({ projects: [proj2Remaining] }));

      // 3) User MUST still be redirected off deleted proj_1 onto proj_2 (and keep folder assignment!)
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_2/overview",
        );
      });
      const cachedList = app.queryClient.getQueryData<{
        projects: ProjectSummary[];
      }>(["ws", "ws_alpha", "projects", "list"]);
      expect(cachedList?.projects[0]?.folderId).toBe("folder_1");
      app.unmount();
    });

    it("M6a (M5b-4): folder mutation completing after workspace switch does NOT invalidate previous workspace caches", async () => {
      const folder1: FolderSummary = {
        id: "folder_1",
        workspaceId: "ws_alpha",
        name: "Alpha Folder",
        position: 0,
        createdAt: "2026-04-01T10:00:00.000Z",
      };
      let resolveDeleteFolder!: (res: Response) => void;
      const pendingDeleteFolder = new Promise<Response>((res) => {
        resolveDeleteFolder = res;
      });
      let alphaFolderGetsAfterSwitch = 0;
      let switchedToBeta = false;

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          const headers = new Headers(init?.headers);
          const wsId = headers.get(WORKSPACE_ID_HEADER);
          if (url.endsWith("/api/session") && method === "GET") {
            return jsonResponse(
              makeSession({ activeWorkspaceId: wsId ?? "ws_alpha" }),
            );
          }
          if (url.endsWith("/api/folders") && method === "GET") {
            if (switchedToBeta && wsId === "ws_alpha") {
              alphaFolderGetsAfterSwitch += 1;
            }
            return jsonResponse({
              folders: wsId === "ws_alpha" ? [folder1] : [],
            });
          }
          if (url.endsWith("/api/folders/folder_1") && method === "DELETE") {
            return pendingDeleteFolder;
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            return jsonResponse({
              projects: wsId === "ws_alpha" ? [SAMPLE_PROJECT_SUMMARY] : [],
            });
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      const deleteFolderBtn = await screen.findByRole("button", {
        name: /Delete folder Alpha Folder/i,
      });

      // Start DELETE /api/folders/folder_1 (held pending)
      fireEvent.click(deleteFolderBtn);

      // Switch workspace to ws_beta before the DELETE resolves
      const wsSelect = screen.getByLabelText(/active workspace/i);
      switchedToBeta = true;
      fireEvent.change(wsSelect, { target: { value: "ws_beta" } });
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe("/");
      });

      // Now resolve the stale DELETE from ws_alpha
      resolveDeleteFolder(jsonResponse({ deleted: true }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(alphaFolderGetsAfterSwitch).toBe(0);
      app.unmount();
    });

    it("M6a (P0.5): concurrent handleDeleteFolder before rerender uses shared queryFn (not stale delete closure) and redirects to authoritative fresh list", async () => {
      const folder1: FolderSummary = {
        id: "folder_1",
        workspaceId: "ws_alpha",
        name: "Banking Benchmarks",
        position: 0,
        createdAt: "2026-04-01T10:00:00.000Z",
      };
      const proj2StaleCached: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        name: "Project Beta (Stale Cache)",
      };
      const proj3Authoritative: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_3",
        name: "Project Gamma (Authoritative Server)",
      };
      const proj3Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_3",
          name: "Project Gamma (Authoritative Server)",
        },
      };

      let listGetCount = 0;
      let folderDeleted = false;
      let resolveHeldDeleteList!: (res: Response) => void;
      const heldDeleteList = new Promise<Response>((res) => {
        resolveHeldDeleteList = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/api/folders") && method === "GET") {
            return jsonResponse({ folders: folderDeleted ? [] : [folder1] });
          }
          if (url.endsWith("/api/folders/folder_1") && method === "DELETE") {
            folderDeleted = true;
            return jsonResponse({ deleted: true });
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            listGetCount += 1;
            if (listGetCount === 1) {
              // Pre-delete cache ONLY knows [proj_1, proj_2]
              return jsonResponse({
                projects: [SAMPLE_PROJECT_SUMMARY, proj2StaleCached],
              });
            }
            if (listGetCount === 2) {
              // Post-delete GET from handleDeleteProject — held while folder delete fires
              return heldDeleteList;
            }
            // Authoritative refetch from handleDeleteFolder's invalidateProjectList:
            // proj_2 was deleted elsewhere; proj_3 is the real authoritative project!
            return jsonResponse({ projects: [proj3Authoritative] });
          }
          if (url.includes("/api/projects/proj_1") && method === "DELETE") {
            return jsonResponse({ deleted: true, id: "proj_1" });
          }
          if (url.includes("/api/projects/proj_3") && method === "GET") {
            return jsonResponse(proj3Detail);
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      ).toBeInTheDocument();

      // 1) Delete active proj_1 -> runs fetchQuery (GET #2 held)
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      );
      await waitFor(() => expect(listGetCount).toBe(2));

      // 2) Immediately delete folder_1 BEFORE any rerender reapplies observer queryFn ->
      //    invalidateProjectList MUST refetch with a fresh generation-independent queryFn
      //    and populate cache with [proj_3] instead of failing against a stale delete closure!
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete folder Banking Benchmarks/i,
        }),
      );

      // Release superseded GET #2
      resolveHeldDeleteList(jsonResponse({ projects: [proj2StaleCached] }));

      // 3) MUST redirect to authoritative /projects/proj_3/overview (NOT stale /projects/proj_2/overview)!
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_3/overview",
        );
      });
      expect(listGetCount).toBeGreaterThanOrEqual(3);
      app.unmount();
    });

    it("M6a (Round 2 P0.3 + Round 4 P0.4): chained failed superseding folder refreshes (cancelling GET #4, failing GET #5, holding GET #6) still await retry GET #6 before redirecting", async () => {
      const folder1: FolderSummary = {
        id: "folder_1",
        workspaceId: "ws_alpha",
        name: "Banking Benchmarks",
        position: 0,
        createdAt: "2026-04-01T10:00:00.000Z",
      };
      const folder2: FolderSummary = {
        id: "folder_2",
        workspaceId: "ws_alpha",
        name: "Insurance Benchmarks",
        position: 1,
        createdAt: "2026-04-02T10:00:00.000Z",
      };
      const proj2StaleCached: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_2",
        name: "Project Beta (Stale Cache)",
      };
      const proj3Authoritative: ProjectSummary = {
        ...SAMPLE_PROJECT_SUMMARY,
        id: "proj_3",
        name: "Project Gamma (Retry #6 Authoritative)",
      };
      const proj3Detail: ProjectDetailResponse = {
        ...SAMPLE_PROJECT_DETAIL,
        project: {
          ...SAMPLE_PROJECT_DETAIL.project,
          id: "proj_3",
          name: "Project Gamma (Retry #6 Authoritative)",
        },
      };

      let listGetCount = 0;
      const deletedFolders = new Set<string>();
      let resolveHeldDeleteList!: (res: Response) => void;
      const heldDeleteList = new Promise<Response>((res) => {
        resolveHeldDeleteList = res;
      });
      let resolveRetry4!: (res: Response) => void;
      const heldRetry4 = new Promise<Response>((res) => {
        resolveRetry4 = res;
      });
      let resolveRetry6!: (res: Response) => void;
      const heldRetry6 = new Promise<Response>((res) => {
        resolveRetry6 = res;
      });

      const { mockFetch } = createMockApiFetch({
        onRequest: (url, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (url.endsWith("/api/folders") && method === "GET") {
            return jsonResponse({
              folders: [folder1, folder2].filter(
                (f) => !deletedFolders.has(f.id),
              ),
            });
          }
          if (url.endsWith("/api/folders/folder_1") && method === "DELETE") {
            deletedFolders.add("folder_1");
            return jsonResponse({ deleted: true });
          }
          if (url.endsWith("/api/folders/folder_2") && method === "DELETE") {
            deletedFolders.add("folder_2");
            return jsonResponse({ deleted: true });
          }
          if (url.endsWith("/api/projects") && method === "GET") {
            listGetCount += 1;
            if (listGetCount === 1) {
              // Pre-delete cache ONLY knows [proj_1, proj_2]
              return jsonResponse({
                projects: [SAMPLE_PROJECT_SUMMARY, proj2StaleCached],
              });
            }
            if (listGetCount === 2) {
              // Post-delete GET #2 from handleDeleteProject — held while folder_1 delete fires
              return heldDeleteList;
            }
            if (listGetCount === 3) {
              // Superseding folder_1 refresh GET #3 FAILS with transient 500!
              return jsonResponse({ error: "Transient folder 1 error" }, 500);
            }
            if (listGetCount === 4) {
              // First delayed retry GET #4 — held while folder_2 delete fires & cancels it!
              return heldRetry4;
            }
            if (listGetCount === 5) {
              // Superseding folder_2 refresh GET #5 ALSO FAILS with transient 500!
              return jsonResponse({ error: "Transient folder 2 error" }, 500);
            }
            if (listGetCount === 6) {
              // Second delayed retry GET #6 — held so we verify NO premature stale redirect!
              return heldRetry6;
            }
            return jsonResponse({ projects: [proj3Authoritative] });
          }
          if (url.includes("/api/projects/proj_1") && method === "DELETE") {
            return jsonResponse({ deleted: true, id: "proj_1" });
          }
          if (url.includes("/api/projects/proj_3") && method === "GET") {
            return jsonResponse(proj3Detail);
          }
          return undefined;
        },
      });

      const app = renderAppAt("/projects/proj_1/overview", {
        session: makeSession(),
        mockFetch,
      });

      expect(
        await screen.findByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      ).toBeInTheDocument();

      // 1) Delete active proj_1 -> holds post-delete list GET #2
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete FR Retail Banking Benchmark/i,
        }),
      );
      await waitFor(() => expect(listGetCount).toBe(2));

      // 2) Delete folder_1 -> cancels GET #2 and fires GET #3 (500) -> triggers retry GET #4
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete folder Banking Benchmarks/i,
        }),
      );
      resolveHeldDeleteList(jsonResponse({ projects: [proj2StaleCached] }));

      await waitFor(() => expect(listGetCount).toBe(4));
      expect(app.router.state.location.pathname).toBe(
        "/projects/proj_1/overview",
      );

      // 3) Delete folder_2 while retry GET #4 is held -> cancels GET #4, fires GET #5 (500),
      //    and MUST re-evaluate the latest generation & issue retry GET #6!
      fireEvent.click(
        screen.getByRole("button", {
          name: /Delete folder Insurance Benchmarks/i,
        }),
      );
      resolveRetry4(jsonResponse({ projects: [proj2StaleCached] }));

      await waitFor(() => expect(listGetCount).toBe(6));

      // While retry GET #6 is still pending, MUST NOT prematurely redirect to stale cached proj_2!
      expect(app.router.state.location.pathname).toBe(
        "/projects/proj_1/overview",
      );

      // 4) Resolve retry GET #6 with authoritative [proj_3] -> redirects to /projects/proj_3/overview!
      resolveRetry6(jsonResponse({ projects: [proj3Authoritative] }));
      await waitFor(() => {
        expect(app.router.state.location.pathname).toBe(
          "/projects/proj_3/overview",
        );
      });
      app.unmount();
    });
  });
});
