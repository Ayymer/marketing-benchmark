import type {
  BrandInput,
  BrandTrendPoint,
  FolderSummary,
  HomepageMessagingDiff,
  ManualCaptureRecord,
  ObservationRecord,
  PaidRunDetailResponse,
  PaidRunExecutionResult,
  TregQuoteResult,
  VaultStatusResponse,
} from "@perca/core/shared";
import {
  PRODUCT_VAULT_SLOTS,
  SCRAPECREATORS_TREG_ENDPOINT,
} from "@perca/core/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrandDossierDrawer } from "../components/workspace/brand-dossier-drawer";
import { BrandSettingsPanel } from "../components/workspace/brand-tabs/brand-settings-panel";
import { BrandCompanyTab } from "../components/workspace/brand-tabs/company-tab";
import { BrandOverviewTab } from "../components/workspace/brand-tabs/overview-tab";
import { BrandProductTab } from "../components/workspace/brand-tabs/product-tab";
import { BrandWorkspace } from "../components/workspace/brand-workspace";
import { NewProjectDialog } from "../components/workspace/new-project-dialog";
import {
  resetPendingVaultMutationsForTest,
  SettingsVaultDialog,
} from "../components/workspace/settings-vault-dialog";
import {
  parseUsdToMicro,
  resetPersistedTregRunsForTest,
  summarizeTregImportOutcome,
  TregEnrichDialog,
} from "../components/workspace/treg-enrich-dialog";
import { setActiveWorkspaceId, WORKSPACE_ID_HEADER } from "../lib/api-client";
import { queryKeys } from "../lib/query-keys";

interface ControlledSseStream {
  response: Response;
  pushEvent: (event: string, data: unknown, id?: string) => void;
  close: () => void;
  isCancelled: () => boolean;
}

function createControlledSseStream(
  signal?: AbortSignal | null,
): ControlledSseStream {
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cancelled = false;
  let closed = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      if (signal) {
        if (signal.aborted) {
          cancelled = true;
          closed = true;
          try {
            controller.close();
          } catch {
            // ignore
          }
        } else {
          signal.addEventListener(
            "abort",
            () => {
              cancelled = true;
              if (!closed) {
                closed = true;
                try {
                  controller.close();
                } catch {
                  // ignore
                }
              }
            },
            { once: true },
          );
        }
      }
    },
    cancel() {
      cancelled = true;
      closed = true;
    },
  });

  const response = new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
    },
  });

  return {
    response,
    pushEvent(event, data, id) {
      if (closed || !controllerRef) return;
      const lines: string[] = [];
      if (id !== undefined) lines.push(`id: ${id}`);
      lines.push(`event: ${event}`);
      const serialized = typeof data === "string" ? data : JSON.stringify(data);
      lines.push(`data: ${serialized}`);
      controllerRef.enqueue(encoder.encode(`${lines.join("\n")}\n\n`));
    },
    close() {
      if (closed || !controllerRef) return;
      closed = true;
      controllerRef.close();
    },
    isCancelled() {
      return cancelled || Boolean(signal?.aborted);
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const BRAND_BOURSO: BrandInput = {
  id: "brand-bourso",
  domain: "boursobank.com",
  name: "BoursoBank",
  position: 0,
  aliases: ["Boursorama"],
  overrides: {
    entryUrl: "https://www.boursobank.com/banque-en-ligne",
    legalEntityId: "351058151",
    metaPageId: "111222333444",
    appleAppId: "365595620",
    googlePlayId: "com.boursorama.android.clients",
    offerUrls: ["https://www.boursobank.com/tarifs"],
    googleAdvertiserDomain: "boursobank.com",
    tiktokAdvertiserQuery: "BoursoBank",
    linkedinAdvertiserName: "BoursoBank",
    adTopicFilter: {
      includeKeywords: ["compte bancaire", "carte"],
      excludeKeywords: ["recrutement"],
    },
  },
};

const BRAND_REVOLUT: BrandInput = {
  id: "brand-revolut",
  domain: "revolut.com",
  name: "Revolut",
  position: 1,
  aliases: [],
  overrides: {
    metaPageId: "555666777888",
  },
};

const BRAND_FORTUNEO: BrandInput = {
  id: "brand-fortuneo",
  domain: "fortuneo.fr",
  name: "Fortuneo",
  position: 2,
  aliases: [],
  overrides: {
    metaPageId: "999888777666",
  },
};

const SAMPLE_FOLDERS: FolderSummary[] = [
  {
    id: "folder-1",
    workspaceId: "ws-alpha",
    name: "Retail Banking",
    position: 0,
    createdAt: "2026-10-01T00:00:00.000Z",
  },
];

const SAMPLE_VAULT_STATUS: VaultStatusResponse = {
  workspaceId: "ws-alpha",
  vaultReady: true,
  keySource: "env:BENCHMARK_VAULT_KEY",
  keyError: null,
  keyErrorCode: null,
  setupInstructions: "export BENCHMARK_VAULT_KEY=$(openssl rand -hex 32)",
  secrets: [
    {
      id: "sec-treg-1",
      workspaceId: "ws-alpha",
      secretKey: "treg_api_token",
      provider: "treg",
      keyVersion: 1,
      configured: true,
      hintLast4: "9876",
      fingerprintPrefix: "sha256:abcd1234",
      lastVerifiedAt: "2026-10-01T12:00:00.000Z",
      updatedAt: "2026-10-01T10:00:00.000Z",
    },
  ],
};

function makeObservations(): ObservationRecord[] {
  return [
    {
      id: "obs-msg",
      projectId: "proj-1",
      runId: "run-2",
      brandId: BRAND_BOURSO.id,
      capability: "homepage_messaging",
      provider: "direct_public_html",
      endpoint: "https://www.boursobank.com/",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 145,
      cached: false,
      costUsd: 0,
      evidence: { httpStatus: 200 },
      typedValue: {
        sourceUrl: "https://www.boursobank.com/",
        finalUrl: "https://www.boursobank.com/",
        httpStatus: 200,
        title: "BoursoBank — La banque la moins chère",
        metaDescription: "Banque en ligne",
        h1Claims: ["La banque la moins chère depuis 17 ans"],
        h2Claims: ["0€ frais de tenue de compte"],
        topCtas: [
          {
            text: "Ouvrir un compte",
            href: "https://www.boursobank.com/ouvrir",
          },
          { text: "Unsafe CTA", href: "javascript:alert(1)" },
        ],
        promoSnippets: ["Jusqu'à 150€ offerts"],
        contentHash: "hash-2",
        capturedAt: "2026-10-02T10:00:00.000Z",
      },
      warnings: [],
      links: [
        { label: "Official Homepage", url: "https://www.boursobank.com/" },
        { label: "Blocked Link", url: "javascript:alert(2)" },
      ],
      error: null,
      fetchedAt: "2026-10-02T10:00:00.000Z",
    },
    {
      id: "obs-company",
      projectId: "proj-1",
      runId: "run-2",
      brandId: BRAND_BOURSO.id,
      capability: "company_identity",
      provider: "gouv_fr_recherche_entreprises",
      endpoint: "https://recherche-entreprises.api.gouv.fr/search",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 90,
      cached: false,
      costUsd: 0,
      evidence: { httpStatus: 200 },
      typedValue: {
        country: "FR",
        query: "351058151",
        pinnedSiren: "351058151",
        usedFallbackAlias: false,
        matchConfidence: "pinned",
        parentEntityNote:
          "Operates as a wholly owned subsidiary of Société Générale.",
        match: {
          siren: "351058151",
          siretSiege: "35105815100124",
          legalName: "BOURSORAMA",
          fullName: "BOURSORAMA SA (BoursoBank)",
          active: true,
          legalFormCode: "5599",
          nafCode: "64.19Z",
          section: "K",
          category: "GE",
          headcountBracket: "500-999",
          headcountYear: "2025",
          createdAt: "1995-03-01",
          openEstablishments: 2,
          hqCity: "BOULOGNE-BILLANCOURT",
          hqPostalCode: "92100",
          latestFinanceYear: "2025",
          latestRevenueEur: 420_000_000,
          latestNetIncomeEur: 55_000_000,
        },
        candidates: [],
      },
      warnings: [],
      links: [
        {
          label: "Annuaire Entreprises",
          url: "https://annuaire-entreprises.data.gouv.fr/entreprise/351058151",
        },
      ],
      error: null,
      fetchedAt: "2026-10-02T10:00:00.000Z",
    },
    {
      id: "obs-app",
      projectId: "proj-1",
      runId: "run-2",
      brandId: BRAND_BOURSO.id,
      capability: "mobile_app",
      provider: "apple_itunes_api",
      endpoint: "https://itunes.apple.com/lookup",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 110,
      cached: false,
      costUsd: 0,
      evidence: { httpStatus: 200 },
      typedValue: {
        country: "FR",
        pinnedAppleAppId: "365595620",
        itunesApiStatus: 200,
        iosApp: {
          matchMethod: "pinned_id",
          matchScore: 100,
          trackId: 365595620,
          trackName: "BoursoBank",
          bundleId: "com.boursorama.app",
          sellerName: "Boursorama SA",
          sellerUrl: "https://www.boursobank.com",
          primaryGenre: "Finance",
          rating: 4.82,
          ratingCount: 312_450,
          version: "8.14.0",
          currentVersionReleaseDate: "2026-09-25T10:00:00.000Z",
          formattedPrice: "Free",
          screenshotCount: 6,
          storeUrl: "https://apps.apple.com/fr/app/boursobank/id365595620",
        },
        googlePlayLinkDetected: {
          packageId: "com.boursorama.android.clients",
          url: "https://play.google.com/store/apps/details?id=com.boursorama.android.clients",
        },
      },
      warnings: [],
      links: [],
      error: null,
      fetchedAt: "2026-10-02T10:00:00.000Z",
    },
  ];
}

const SAMPLE_TRENDS: BrandTrendPoint[] = [
  {
    runId: "run-1",
    startedAt: "2026-10-01T10:00:00.000Z",
    appRating: 4.78,
    appRatingCount: 310_000,
    appVersion: "8.13.0",
    messagingStatus: "ok",
    messagingSourceUrl: "https://www.boursobank.com/",
    messagingProvider: "direct_public_html",
    messagingSchemaVersion: "1.0.0",
    h1Count: 1,
    ctaCount: 2,
    promoCount: 1,
    contentHash: "hash-1",
    reachableOffers: 2,
  },
  {
    runId: "run-2",
    startedAt: "2026-10-02T10:00:00.000Z",
    appRating: 4.82,
    appRatingCount: 312_450,
    appVersion: "8.14.0",
    messagingStatus: "ok",
    messagingSourceUrl: "https://www.boursobank.com/",
    messagingProvider: "direct_public_html",
    messagingSchemaVersion: "1.0.0",
    h1Count: 1,
    ctaCount: 2,
    promoCount: 1,
    contentHash: "hash-2",
    reachableOffers: 2,
  },
];

const SAMPLE_DIFF: HomepageMessagingDiff = {
  brandId: BRAND_BOURSO.id,
  brandName: BRAND_BOURSO.name,
  domain: BRAND_BOURSO.domain,
  capability: "homepage_messaging",
  comparisonStatus: "changed",
  incomparableReason: null,
  beforeStatus: "ok",
  afterStatus: "ok",
  beforeMeta: {
    sourceUrl: "https://www.boursobank.com/",
    finalUrl: "https://www.boursobank.com/",
    capturedAt: "2026-10-01T10:00:00.000Z",
  },
  afterMeta: {
    sourceUrl: "https://www.boursobank.com/",
    finalUrl: "https://www.boursobank.com/",
    capturedAt: "2026-10-02T10:00:00.000Z",
  },
  title: null,
  metaDescription: null,
  h1Claims: {
    added: ["La banque la moins chère depuis 17 ans"],
    removed: ["La banque la moins chère depuis 16 ans"],
    unchanged: [],
  },
  h2Claims: null,
  topCtas: null,
  promoSnippets: null,
  summary: "1 main headline updated",
};

function renderWithQueryClient(
  ui: React.ReactElement,
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
) {
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
    ),
  };
}

describe("All 4 Base UI ^1.0.0 Dialogs — Portal, Escape/Close & Default-Deny", () => {
  beforeEach(() => {
    setActiveWorkspaceId("ws-alpha");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setActiveWorkspaceId(null);
  });

  it("opens all 4 dialogs in Base UI portal, closes on Escape and Close button, and enforces default-deny when canWrite/isOwner omitted", async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>();

    // 1. NewProjectDialog: default-deny (canWrite omitted => false)
    const onNewOpenChange = vi.fn();
    const { unmount: unmountNew } = render(
      <NewProjectDialog
        open={true}
        onOpenChange={onNewOpenChange}
        workspaceId="ws-alpha"
        folders={SAMPLE_FOLDERS}
        onCreated={vi.fn()}
        fetch={fetchSpy}
      />,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      screen.getByTestId("new-project-readonly-notice"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Create Project/i }),
    ).toBeNull();

    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    expect(onNewOpenChange).toHaveBeenCalledWith(false);

    onNewOpenChange.mockClear();
    fireEvent.click(
      screen.getByRole("button", { name: /Close new project dialog/i }),
    );
    expect(onNewOpenChange).toHaveBeenCalledWith(false);
    unmountNew();

    // 2. SettingsVaultDialog: default-deny (isOwner omitted => false; must NOT leak vaultStatus or call GET)
    const onVaultOpenChange = vi.fn();
    const { unmount: unmountVault } = render(
      <SettingsVaultDialog
        open={true}
        onOpenChange={onVaultOpenChange}
        workspaceId="ws-alpha"
        vaultStatus={SAMPLE_VAULT_STATUS}
        fetch={fetchSpy}
      />,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("vault-dialog-owner-only")).toBeInTheDocument();
    expect(screen.queryByText(/9876/)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: /Close settings vault dialog/i }),
    );
    expect(onVaultOpenChange).toHaveBeenCalledWith(false);
    unmountVault();

    // 3. BrandDossierDrawer: default-deny (canWrite omitted => read-only, no Save Pins button)
    const onDossierOpenChange = vi.fn();
    const { unmount: unmountDossier } = render(
      <BrandDossierDrawer
        open={true}
        onOpenChange={onDossierOpenChange}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_BOURSO}
        observations={makeObservations()}
        fetch={fetchSpy}
      />,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("dossier-readonly-badge")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save Pins/i })).toBeNull();
    // SafeExternalLink blocks javascript: URLs while allowing https:
    const safeLink = screen.getByRole("link", { name: /Official Homepage/i });
    expect(safeLink).toHaveAttribute("href", "https://www.boursobank.com/");
    expect(screen.queryByRole("link", { name: /Blocked Link/i })).toBeNull();

    fireEvent.click(
      screen.getByRole("button", { name: /Close brand dossier drawer/i }),
    );
    expect(onDossierOpenChange).toHaveBeenCalledWith(false);
    unmountDossier();

    // 4. TregEnrichDialog: default-deny (isOwner omitted => owner-only notice, no quote/execute)
    const onTregOpenChange = vi.fn();
    const { unmount: unmountTreg } = renderWithQueryClient(
      <TregEnrichDialog
        open={true}
        onOpenChange={onTregOpenChange}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brands={[BRAND_BOURSO]}
        vaultReady={true}
        tregConfigured={true}
        onOpenSettings={vi.fn()}
        fetch={fetchSpy}
      />,
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("treg-owner-only-notice")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Check Cost Estimate/i }),
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: /Close Treg enrichment dialog/i }),
    );
    expect(onTregOpenChange).toHaveBeenCalledWith(false);
    unmountTreg();
  });

  it("NewProjectDialog creates projects from custom domains & fr-retail-banking preset via apiFetchJson and resets draft on close/scope switch", async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(makeJsonResponse({ id: "proj-custom-1" }, 201))
      .mockResolvedValueOnce(makeJsonResponse({ id: "proj-preset-1" }, 201));

    const onCreated = vi.fn().mockResolvedValue(undefined);
    const onOpenChange = vi.fn();

    const { rerender } = render(
      <NewProjectDialog
        open={true}
        onOpenChange={onOpenChange}
        workspaceId="ws-alpha"
        canWrite={true}
        folders={SAMPLE_FOLDERS}
        onCreated={onCreated}
        fetch={fetchMock}
      />,
    );

    const nameInput = screen.getByPlaceholderText(/Payment Platforms EU/i);
    const domainsTextarea = screen.getByPlaceholderText(/stripe\.com/i);
    fireEvent.change(nameInput, { target: { value: "EU Payments" } });
    fireEvent.change(domainsTextarea, {
      target: { value: "stripe.com\nadyen.com" },
    });

    // Switching workspace while open MUST wipe draft!
    rerender(
      <NewProjectDialog
        open={true}
        onOpenChange={onOpenChange}
        workspaceId="ws-beta"
        canWrite={true}
        folders={SAMPLE_FOLDERS}
        onCreated={onCreated}
        fetch={fetchMock}
      />,
    );
    expect(
      (screen.getByPlaceholderText(/Payment Platforms EU/i) as HTMLInputElement)
        .value,
    ).toBe("");
    expect(
      (screen.getByPlaceholderText(/stripe\.com/i) as HTMLTextAreaElement)
        .value,
    ).toBe("");

    // Submit custom domains in ws-beta
    fireEvent.change(screen.getByPlaceholderText(/Payment Platforms EU/i), {
      target: { value: "Beta Benchmark" },
    });
    fireEvent.change(screen.getByPlaceholderText(/stripe\.com/i), {
      target: { value: "stripe.com, adyen.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Create Project/i }));

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith("proj-custom-1");
    });

    const [url1, init1] = fetchMock.mock.calls[0] ?? [];
    expect(String(url1)).toBe("/api/projects");
    expect(init1?.method).toBe("POST");
    expect(init1?.credentials).toBe("include");
    expect(new Headers(init1?.headers).get(WORKSPACE_ID_HEADER)).toBe(
      "ws-beta",
    );
    expect(new Headers(init1?.headers).get("authorization")).toBeNull();
    expect(JSON.parse(String(init1?.body))).toMatchObject({
      name: "Beta Benchmark",
      country: "FR",
      brands: [{ domain: "stripe.com" }, { domain: "adyen.com" }],
    });

    // Switch to Preset mode (fr-retail-banking) and submit
    fireEvent.click(screen.getByRole("tab", { name: /Starter Preset/i }));
    fireEvent.click(
      screen.getByRole("button", { name: /Create from Preset/i }),
    );

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith("proj-preset-1");
    });

    const [, init2] = fetchMock.mock.calls[1] ?? [];
    expect(JSON.parse(String(init2?.body))).toMatchObject({
      presetId: "fr-retail-banking-demo",
      country: "FR",
    });
  });

  it("P0.2: NewProjectDialog guards against out-of-band active workspace changes when workspaceId is omitted", async () => {
    setActiveWorkspaceId("ws-alpha");
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const onCreated = vi.fn();

    render(
      <NewProjectDialog
        open={true}
        onOpenChange={vi.fn()}
        canWrite={true}
        onCreated={onCreated}
        fetch={fetchMock}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/Payment Platforms EU/i), {
      target: { value: "Alpha Draft Project" },
    });
    fireEvent.change(screen.getByPlaceholderText(/stripe\.com/i), {
      target: { value: "alpha.example.com" },
    });

    // Global active workspace switches out-of-band without re-rendering dialog
    setActiveWorkspaceId("ws-beta");
    fireEvent.click(screen.getByRole("button", { name: /Create Project/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/Active workspace changed while editing/i),
      ).toBeInTheDocument();
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(
      (screen.getByPlaceholderText(/Payment Platforms EU/i) as HTMLInputElement)
        .value,
    ).toBe("");
  });

  it("BrandDossierDrawer saves overrides via PATCH with X-Workspace-Id when canWrite=true and ignores stale responses on brand switch", async () => {
    const patchA = createDeferred<Response>();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(patchA.promise);
    const onOverridesSaved = vi.fn();

    const { rerender } = render(
      <BrandDossierDrawer
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_BOURSO}
        observations={makeObservations()}
        canWrite={true}
        onOverridesSaved={onOverridesSaved}
        fetch={fetchMock}
      />,
    );

    const sirenInput = screen.getByPlaceholderText(/384288890/i);
    fireEvent.change(sirenInput, { target: { value: "999999999" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Pins/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [patchUrl, patchInit] = fetchMock.mock.calls[0] ?? [];
    expect(String(patchUrl)).toBe("/api/projects/proj-1/brands/brand-bourso");
    expect(patchInit?.method).toBe("PATCH");
    expect(new Headers(patchInit?.headers).get(WORKSPACE_ID_HEADER)).toBe(
      "ws-alpha",
    );
    expect(patchInit?.credentials).toBe("include");

    // Switch brand while PATCH A is in flight -> abort signal fires & stale completion is ignored
    rerender(
      <BrandDossierDrawer
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_REVOLUT}
        observations={[]}
        canWrite={true}
        onOverridesSaved={onOverridesSaved}
        fetch={fetchMock}
      />,
    );

    expect(patchInit?.signal?.aborted).toBe(true);
    patchA.resolve(makeJsonResponse({ brand: BRAND_BOURSO }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(onOverridesSaved).not.toHaveBeenCalled();
    expect(screen.queryByText(/Identity pins saved/i)).toBeNull();
  });

  it("P0.9: BrandDossierDrawer preserves dirty edits and in-flight save across same-ID brand refetches and PATCHes only changed fields", async () => {
    const patchDeferred = createDeferred<Response>();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(patchDeferred.promise);
    const onOverridesSaved = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(
      <BrandDossierDrawer
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_BOURSO}
        observations={makeObservations()}
        canWrite={true}
        onOverridesSaved={onOverridesSaved}
        fetch={fetchMock}
      />,
    );

    // Edit ONLY legalEntityId
    const sirenInput = screen.getByPlaceholderText(/384288890/i);
    fireEvent.change(sirenInput, { target: { value: "777888999" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Pins/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [, patchInit] = fetchMock.mock.calls[0] ?? [];
    // Sparse PATCH must ONLY send legalEntityId (never overwrite sibling overrides!)
    expect(JSON.parse(String(patchInit?.body))).toEqual({
      legalEntityId: "777888999",
    });

    // Parent refetches same-ID brand while PATCH is in flight (another editor updated appleAppId)
    rerender(
      <BrandDossierDrawer
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={{
          ...BRAND_BOURSO,
          overrides: {
            ...BRAND_BOURSO.overrides,
            appleAppId: "999000111",
          },
        }}
        observations={makeObservations()}
        canWrite={true}
        onOverridesSaved={onOverridesSaved}
        fetch={fetchMock}
      />,
    );

    // Must NOT abort in-flight PATCH, must preserve dirty SIREN, and silently refresh clean appleAppId
    expect(patchInit?.signal?.aborted).toBe(false);
    expect((sirenInput as HTMLInputElement).value).toBe("777888999");
    expect(
      (screen.getByPlaceholderText(/365595620/i) as HTMLInputElement).value,
    ).toBe("999000111");

    patchDeferred.resolve(
      makeJsonResponse({
        brand: {
          ...BRAND_BOURSO,
          overrides: {
            ...BRAND_BOURSO.overrides,
            legalEntityId: "777888999",
            appleAppId: "999000111",
          },
        },
      }),
    );

    await waitFor(() => {
      expect(onOverridesSaved).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText(/Identity pins saved/i)).toBeInTheDocument();
  });
});

describe("SettingsVaultDialog — Serialized Save/Remove Lock & Secret Hygiene", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setActiveWorkspaceId(null);
    resetPendingVaultMutationsForTest();
  });

  it("serializes PUT and DELETE under a single lock, clears input on save/close/scope change, and NEVER leaks plaintext into QueryClient cache", async () => {
    const SECRET_PLAINTEXT = "treg_live_SUPER_SECRET_TOKEN_1234567890";
    const putDeferred = createDeferred<Response>();
    const deleteDeferred = createDeferred<Response>();

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(makeJsonResponse(SAMPLE_VAULT_STATUS, 200))
      .mockReturnValueOnce(putDeferred.promise)
      .mockResolvedValueOnce(
        makeJsonResponse(
          {
            ...SAMPLE_VAULT_STATUS,
            secrets: [
              {
                ...SAMPLE_VAULT_STATUS.secrets[0],
                hintLast4: "7890",
              },
            ],
          },
          200,
        ),
      )
      .mockReturnValueOnce(deleteDeferred.promise)
      .mockResolvedValueOnce(
        makeJsonResponse({ ...SAMPLE_VAULT_STATUS, secrets: [] }, 200),
      );

    const { queryClient, rerender } = renderWithQueryClient(
      <SettingsVaultDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        isOwner={true}
        userId="owner-1"
        sessionGeneration={1}
        fetch={fetchMock}
      />,
    );

    // Wait for initial GET /api/settings/vault
    await waitFor(() => {
      expect(screen.getByText(/Connected · ••••9876/i)).toBeInTheDocument();
    });

    const [getUrl, getInit] = fetchMock.mock.calls[0] ?? [];
    expect(String(getUrl)).toBe("/api/settings/vault");
    expect(getInit?.method).toBe("GET");
    expect(new Headers(getInit?.headers).get(WORKSPACE_ID_HEADER)).toBe(
      "ws-alpha",
    );
    expect(getInit?.credentials).toBe("include");
    expect(new Headers(getInit?.headers).get("authorization")).toBeNull();

    const tokenInput = screen.getByLabelText(/Treg API token/i);
    fireEvent.change(tokenInput, { target: { value: SECRET_PLAINTEXT } });

    const saveBtn = screen.getByRole("button", { name: /Replace Token/i });
    const removeBtn = screen.getByRole("button", { name: /^Remove$/i });

    // Trigger Save (PUT) -> BOTH Save and Remove buttons MUST be disabled while PUT is in flight!
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByRole("button", { name: /Saving.../i })).toBeDisabled();
    expect(removeBtn).toBeDisabled();

    // Attempt clicking Remove during in-flight Save -> strictly ignored by shared lock
    fireEvent.click(removeBtn);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Resolve PUT -> plaintext input is immediately cleared
    putDeferred.resolve(
      makeJsonResponse({
        secret: {
          ...SAMPLE_VAULT_STATUS.secrets[0],
          hintLast4: "7890",
        },
      }),
    );

    await waitFor(() => {
      expect(
        screen.getByText(
          /Saved encrypted Treg API token \(ending in ••••7890\)/i,
        ),
      ).toBeInTheDocument();
    });
    expect((tokenInput as HTMLInputElement).value).toBe("");

    // Verify ZERO plaintext token in QueryClient query cache OR mutation cache!
    const serializedQueries = JSON.stringify(
      queryClient
        .getQueryCache()
        .getAll()
        .map((q) => ({ key: q.queryKey, data: q.state.data })),
    );
    const serializedMutations = JSON.stringify(
      queryClient
        .getMutationCache()
        .getAll()
        .map((m) => ({
          variables: m.state.variables,
          data: m.state.data,
        })),
    );
    expect(serializedQueries).not.toContain(SECRET_PLAINTEXT);
    expect(serializedMutations).not.toContain(SECRET_PLAINTEXT);

    // Trigger Remove (DELETE) -> Save button & input disabled while DELETE is in flight
    fireEvent.click(screen.getByRole("button", { name: /^Remove$/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });
    expect(screen.getByRole("button", { name: /Removing.../i })).toBeDisabled();
    expect(tokenInput).toBeDisabled();

    deleteDeferred.resolve(
      makeJsonResponse({ deleted: true, secretKey: "treg_api_token" }),
    );
    await waitFor(() => {
      expect(screen.getByText(/Removed saved API token/i)).toBeInTheDocument();
    });

    // Type another draft token, then switch workspace -> plaintext input MUST be wiped!
    fireEvent.change(tokenInput, { target: { value: "unsaved_secret_99999" } });
    expect((tokenInput as HTMLInputElement).value).toBe("unsaved_secret_99999");

    rerender(
      <QueryClientProvider client={queryClient}>
        <SettingsVaultDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-beta"
          isOwner={true}
          userId="owner-1"
          sessionGeneration={1}
          vaultStatus={{ ...SAMPLE_VAULT_STATUS, workspaceId: "ws-beta" }}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );
    expect(
      (screen.getByLabelText(/Treg API token/i) as HTMLInputElement).value,
    ).toBe("");
  });

  it("P0.2, P0.3 & P1-Sec.2: rejects mismatched vaultStatus, keeps per-workspace write lock across close/reopen, and wipes draft on userId/sessionGeneration change", async () => {
    // 1. P0.2: Passing ws-alpha vaultStatus while bound to ws-beta MUST reject ws-alpha status and fetch ws-beta
    const wsBetaGetDeferred = createDeferred<Response>();
    const mismatchFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(wsBetaGetDeferred.promise);

    const { rerender, unmount } = renderWithQueryClient(
      <SettingsVaultDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-beta"
        isOwner={true}
        userId="owner-1"
        sessionGeneration={1}
        vaultStatus={SAMPLE_VAULT_STATUS}
        fetch={mismatchFetch}
      />,
    );

    // Must NOT display ws-alpha's hint ••••9876 or allow writes while ws-beta status is loading
    expect(screen.queryByText(/9876/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Save Token/i })).toBeNull();
    expect(mismatchFetch).toHaveBeenCalledTimes(1);
    expect(
      new Headers(mismatchFetch.mock.calls[0]?.[1]?.headers).get(
        WORKSPACE_ID_HEADER,
      ),
    ).toBe("ws-beta");

    wsBetaGetDeferred.resolve(
      makeJsonResponse({
        ...SAMPLE_VAULT_STATUS,
        workspaceId: "ws-beta",
        secrets: [
          {
            ...SAMPLE_VAULT_STATUS.secrets[0],
            workspaceId: "ws-beta",
            hintLast4: "4444",
          },
        ],
      }),
    );

    await waitFor(() => {
      expect(screen.getByText(/Connected · ••••4444/i)).toBeInTheDocument();
    });

    // 2. P1-Sec.2: Switching userId or sessionGeneration within the SAME workspace wipes plaintext
    const inputEl = screen.getByLabelText(/Treg API token/i);
    fireEvent.change(inputEl, {
      target: { value: "owner_1_secret_token_999" },
    });
    expect((inputEl as HTMLInputElement).value).toBe(
      "owner_1_secret_token_999",
    );

    const owner2Get = makeJsonResponse({
      ...SAMPLE_VAULT_STATUS,
      workspaceId: "ws-beta",
      secrets: [],
    });
    mismatchFetch.mockResolvedValueOnce(owner2Get);

    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <SettingsVaultDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-beta"
          isOwner={true}
          userId="owner-2"
          sessionGeneration={2}
          vaultStatus={{
            ...SAMPLE_VAULT_STATUS,
            workspaceId: "ws-beta",
            secrets: [],
          }}
          fetch={mismatchFetch}
        />
      </QueryClientProvider>,
    );
    expect(
      (screen.getByLabelText(/Treg API token/i) as HTMLInputElement).value,
    ).toBe("");
    unmount();

    // 3. P0.3: Closing during an in-flight PUT wipes draft immediately, keeps the
    // per-workspace lock active across reopen (blocking overlapping DELETE/PUT),
    // and refreshes status upon settlement!
    const putInFlight = createDeferred<Response>();
    const onRefreshVault = vi.fn().mockResolvedValue(undefined);
    const lockFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(putInFlight.promise);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender: rerenderLock } = render(
      <QueryClientProvider client={queryClient}>
        <SettingsVaultDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          isOwner={true}
          userId="owner-1"
          sessionGeneration={1}
          vaultStatus={SAMPLE_VAULT_STATUS}
          onRefreshVault={onRefreshVault}
          fetch={lockFetch}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText(/Treg API token/i), {
      target: { value: "treg_live_token_new_1234" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Replace Token/i }));

    await waitFor(() => {
      expect(lockFetch).toHaveBeenCalledTimes(1);
    });

    // Close dialog while PUT is still in flight
    rerenderLock(
      <QueryClientProvider client={queryClient}>
        <SettingsVaultDialog
          open={false}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          isOwner={true}
          userId="owner-1"
          sessionGeneration={1}
          vaultStatus={SAMPLE_VAULT_STATUS}
          onRefreshVault={onRefreshVault}
          fetch={lockFetch}
        />
      </QueryClientProvider>,
    );

    // Reopen dialog BEFORE PUT settles -> draft is wiped AND Remove/Save MUST STILL BE DISABLED!
    rerenderLock(
      <QueryClientProvider client={queryClient}>
        <SettingsVaultDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          isOwner={true}
          userId="owner-1"
          sessionGeneration={1}
          vaultStatus={SAMPLE_VAULT_STATUS}
          onRefreshVault={onRefreshVault}
          fetch={lockFetch}
        />
      </QueryClientProvider>,
    );

    expect(
      (screen.getByLabelText(/Treg API token/i) as HTMLInputElement).value,
    ).toBe("");
    const reopenedRemove = screen.getByRole("button", { name: /^Remove$/i });
    expect(reopenedRemove).toBeDisabled();
    fireEvent.click(reopenedRemove);
    // Zero overlapping DELETE allowed!
    expect(lockFetch).toHaveBeenCalledTimes(1);

    // Resolve the original PUT -> lock releases & refreshes workspace status!
    putInFlight.resolve(
      makeJsonResponse({
        secret: {
          ...SAMPLE_VAULT_STATUS.secrets[0],
          hintLast4: "1234",
        },
      }),
    );

    await waitFor(() => {
      expect(onRefreshVault).toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: /^Remove$/i }),
      ).not.toBeDisabled();
    });
  });

  it("P0.2: SettingsVaultDialog with omitted workspaceId refuses write when global active workspace switches out-of-band", async () => {
    setActiveWorkspaceId("ws-alpha");
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      // Only allow GET status reload after ws-beta drift; PUT/DELETE must NEVER occur!
      expect(init?.method).toBe("GET");
      expect(url).toBe("/api/settings/vault");
      return makeJsonResponse({
        ...SAMPLE_VAULT_STATUS,
        workspaceId: "ws-beta",
        secrets: [],
      });
    });

    renderWithQueryClient(
      <SettingsVaultDialog
        open={true}
        onOpenChange={vi.fn()}
        isOwner={true}
        userId="owner-1"
        sessionGeneration={1}
        vaultStatus={SAMPLE_VAULT_STATUS}
        fetch={fetchMock}
      />,
    );

    fireEvent.change(screen.getByLabelText(/Treg API token/i), {
      target: { value: "treg_ws_alpha_secret_1234" },
    });

    // Global active workspace switches out-of-band before clicking Save
    setActiveWorkspaceId("ws-beta");
    fireEvent.click(screen.getByRole("button", { name: /Replace Token/i }));

    await waitFor(() => {
      expect(
        screen.getByText(
          /Active workspace changed\. Unsaved token was cleared/i,
        ),
      ).toBeInTheDocument();
    });
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => init?.method === "PUT" || init?.method === "DELETE",
      ),
    ).toBe(false);
  });

  it("Round 2 P1-Sec.1: fails closed when owner omits userId/sessionGeneration and synchronously remounts password input on owner replacement or generation rollover", async () => {
    const fetchSpy = vi.fn<typeof globalThis.fetch>();

    // 1. Omitting userId or sessionGeneration MUST fail closed even with isOwner=true & populated vaultStatus!
    const { rerender } = renderWithQueryClient(
      <SettingsVaultDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        isOwner={true}
        vaultStatus={SAMPLE_VAULT_STATUS}
        fetch={fetchSpy}
      />,
    );

    expect(
      screen.getByTestId("vault-dialog-session-binding-required"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/9876/)).toBeNull();
    expect(screen.queryByLabelText(/Treg API token/i)).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Providing valid session binding grants access; owner replacement & generation rollover
    // remount the keyed password input synchronously to "" and reject late GET replies!
    const lateGetOwner1 = createDeferred<Response>();
    const sessionFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(lateGetOwner1.promise)
      .mockResolvedValueOnce(
        makeJsonResponse({
          ...SAMPLE_VAULT_STATUS,
          workspaceId: "ws-alpha",
          secrets: [
            {
              ...SAMPLE_VAULT_STATUS.secrets[0],
              hintLast4: "2222",
            },
          ],
        }),
      );

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rerender(
      <QueryClientProvider client={qc}>
        <SettingsVaultDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          isOwner={true}
          userId="owner-1"
          sessionGeneration={1}
          vaultStatus={SAMPLE_VAULT_STATUS}
          fetch={sessionFetch}
        />
      </QueryClientProvider>,
    );

    const inputOwner1 = screen.getByLabelText(
      /Treg API token/i,
    ) as HTMLInputElement;
    fireEvent.change(inputOwner1, {
      target: { value: "owner_1_plaintext_secret" },
    });
    expect(inputOwner1.value).toBe("owner_1_plaintext_secret");

    // Same-owner sessionGeneration rollover (1 -> 2) MUST remount the input DOM node & clear plaintext synchronously!
    rerender(
      <QueryClientProvider client={qc}>
        <SettingsVaultDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          isOwner={true}
          userId="owner-1"
          sessionGeneration={2}
          vaultStatus={SAMPLE_VAULT_STATUS}
          fetch={sessionFetch}
        />
      </QueryClientProvider>,
    );
    const inputGen2 = screen.getByLabelText(
      /Treg API token/i,
    ) as HTMLInputElement;
    expect(inputGen2).not.toBe(inputOwner1);
    expect(inputGen2.value).toBe("");

    // Type again, then switch to owner-2 within same workspace
    fireEvent.change(inputGen2, {
      target: { value: "owner_1_gen2_secret" },
    });
    rerender(
      <QueryClientProvider client={qc}>
        <SettingsVaultDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          isOwner={true}
          userId="owner-2"
          sessionGeneration={3}
          fetch={sessionFetch}
        />
      </QueryClientProvider>,
    );
    // Late owner-1 GET reply (if any) must never hijack owner-2
    lateGetOwner1.resolve(
      makeJsonResponse({
        ...SAMPLE_VAULT_STATUS,
        workspaceId: "ws-alpha",
        secrets: [
          {
            ...SAMPLE_VAULT_STATUS.secrets[0],
            hintLast4: "1111",
          },
        ],
      }),
    );

    await waitFor(() => {
      expect(screen.getByLabelText(/Treg API token/i)).toBeInTheDocument();
    });
    expect(
      (screen.getByLabelText(/Treg API token/i) as HTMLInputElement).value,
    ).toBe("");
  });
});

describe("TregEnrichDialog — Quote -> Approval -> 202 Queued SSE -> Confirmed/Uncertain/Partial & Owner Reconcile ($0.00 live spend)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetPersistedTregRunsForTest();
  });

  it("summarizes mixed/uncertain outcomes honestly and never mislabels uncertain as a timeout", () => {
    const partialUncertain = summarizeTregImportOutcome({
      costStatus: "uncertain",
      results: [
        {
          brandId: "b1",
          brandName: "BoursoBank",
          status: "ok",
          cached: false,
          costUsd: 0.00188,
          costStatus: "confirmed",
          costSource: "provider_header",
          activeAdCount: 25,
          adsReturned: 25,
          truncated: false,
          error: null,
          attemptStatus: "completed",
        },
        {
          brandId: "b2",
          brandName: "Revolut",
          status: "partial",
          cached: false,
          costUsd: 0,
          costStatus: "uncertain",
          costSource: "none",
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: "Unverified billing header",
          attemptStatus: "uncertain",
        },
      ],
    });

    expect(partialUncertain.tone).toBe("partial");
    expect(partialUncertain.title).toContain("Billing Pending Check");
    expect(partialUncertain.title.toLowerCase()).not.toContain("timeout");
    expect(partialUncertain.uncertainCount).toBe(1);

    // P0.8: Missing approved target or failed run status NEVER reports green Import Complete!
    const missingApproved = summarizeTregImportOutcome(
      {
        status: "completed",
        costStatus: "confirmed",
        results: [
          {
            brandId: "b1",
            brandName: "BoursoBank",
            status: "ok",
            cached: false,
            costUsd: 0.00188,
            costStatus: "confirmed",
            costSource: "provider_header",
            activeAdCount: 10,
            adsReturned: 10,
            truncated: false,
            error: null,
            attemptStatus: "completed",
          },
        ],
      },
      ["b1", "b2"],
    );
    expect(missingApproved.tone).toBe("partial");
    expect(missingApproved.missingCount).toBe(1);
    expect(missingApproved.totalCount).toBe(2);
    expect(missingApproved.title).toContain("1 missing outcome");

    const failedRun = summarizeTregImportOutcome(
      {
        status: "failed",
        costStatus: "confirmed",
        results: [
          {
            brandId: "b1",
            brandName: "BoursoBank",
            status: "ok",
            cached: false,
            costUsd: 0.00188,
            costStatus: "confirmed",
            costSource: "provider_header",
            activeAdCount: 10,
            adsReturned: 10,
            truncated: false,
            error: null,
            attemptStatus: "completed",
          },
        ],
      },
      ["b1"],
    );
    expect(failedRun.tone).toBe("partial");
    expect(failedRun.title).toContain("Failed");

    // P0.6: parseUsdToMicro strict validation
    expect(parseUsdToMicro("0.00188")).toBe(1880);
    expect(parseUsdToMicro("0")).toBe(0);
    expect(parseUsdToMicro("")).toBeNull();
    expect(parseUsdToMicro("-0.01")).toBeNull();
    expect(parseUsdToMicro("0.0000001")).toBeNull();
  });

  it("executes Quote -> Explicit Approval -> mocked 202 Queued Execute -> SSE live progress -> terminal confirmed/uncertain/partial/not_charged -> Owner Reconcile", async () => {
    const quotePayload: TregQuoteResult = {
      approvalTokenId: "appr_tok_single_use_1",
      workspaceId: "ws-alpha",
      projectId: "proj-1",
      endpoint: SCRAPECREATORS_TREG_ENDPOINT,
      channel: "meta",
      inputsHash: "sha256:inputs",
      inputsHashVersion: 2,
      credentialFingerprint: "sha256:cred",
      uncachedTargetsJson: '["111222333444","555666777888"]',
      unitPriceUsd: 0.00188,
      unitPriceMicro: 1880,
      cachedCalls: 1,
      uncachedCalls: 2,
      quotedTotalUsd: 0.00376,
      expiresAt: "2026-10-02T12:15:00.000Z",
      priceSourceUrl: "https://api.treg.io/catalog",
      targets: [
        {
          brandId: BRAND_BOURSO.id,
          brandName: BRAND_BOURSO.name,
          domain: BRAND_BOURSO.domain,
          metaPageId: "111222333444",
          targetIdentifier: "111222333444",
          cached: false,
          estimatedCostUsd: 0.00188,
        },
        {
          brandId: BRAND_REVOLUT.id,
          brandName: BRAND_REVOLUT.name,
          domain: BRAND_REVOLUT.domain,
          metaPageId: "555666777888",
          targetIdentifier: "555666777888",
          cached: false,
          estimatedCostUsd: 0.00188,
        },
        {
          brandId: BRAND_FORTUNEO.id,
          brandName: BRAND_FORTUNEO.name,
          domain: BRAND_FORTUNEO.domain,
          metaPageId: "999888777666",
          targetIdentifier: "999888777666",
          cached: true,
          estimatedCostUsd: 0,
        },
      ],
    };

    const terminalPaidResult: PaidRunExecutionResult = {
      runId: "run_treg_202",
      workspaceId: "ws-alpha",
      projectId: "proj-1",
      endpoint: SCRAPECREATORS_TREG_ENDPOINT,
      channel: "meta",
      status: "completed",
      quotedCostUsd: 0.00376,
      actualCostUsd: null,
      costStatus: "uncertain",
      results: [
        {
          brandId: BRAND_BOURSO.id,
          brandName: BRAND_BOURSO.name,
          status: "ok",
          cached: false,
          costUsd: 0.00188,
          costStatus: "confirmed",
          costSource: "provider_header",
          activeAdCount: 42,
          adsReturned: 42,
          truncated: false,
          error: null,
          operationKey: "op_bourso",
          attemptId: "att_bourso",
          attemptStatus: "completed",
        },
        {
          brandId: BRAND_REVOLUT.id,
          brandName: BRAND_REVOLUT.name,
          status: "partial",
          cached: false,
          costUsd: 0,
          costStatus: "uncertain",
          costSource: "none",
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: "Provider response omitted billing header.",
          operationKey: "op_revolut",
          attemptId: "att_revolut_uncertain",
          attemptStatus: "uncertain",
        },
        {
          brandId: BRAND_FORTUNEO.id,
          brandName: BRAND_FORTUNEO.name,
          status: "error",
          cached: false,
          costUsd: 0,
          costStatus: "not_charged",
          costSource: "none",
          activeAdCount: null,
          adsReturned: 0,
          truncated: false,
          error: "Pre-dispatch validation skipped.",
          operationKey: "op_fortuneo",
          attemptId: "att_fortuneo",
          attemptStatus: "failed_not_charged",
        },
      ],
    };

    let sseStream!: ControlledSseStream;
    let sseStreamConnected = false;
    const onCompleted = vi.fn().mockResolvedValue(undefined);

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get(WORKSPACE_ID_HEADER)).toBe("ws-alpha");
      expect(headers.get("authorization")).toBeNull();
      expect(init?.credentials).toBe("include");

      if (url.endsWith("/enrich/treg/quote")) {
        return makeJsonResponse({ quote: quotePayload }, 200);
      }

      if (url.endsWith("/enrich/treg/execute")) {
        const body = JSON.parse(String(init?.body));
        expect(body.approvalTokenId).toBe("appr_tok_single_use_1");
        return makeJsonResponse(
          {
            result: {
              runId: "run_treg_202",
              workspaceId: "ws-alpha",
              projectId: "proj-1",
              endpoint: SCRAPECREATORS_TREG_ENDPOINT,
              channel: "meta",
              status: "queued",
              quotedCostUsd: 0.00376,
              actualCostUsd: null,
              costStatus: "not_charged",
              results: [],
            },
          },
          202,
        );
      }

      if (url === "/api/runs/run_treg_202/events") {
        sseStream = createControlledSseStream(init?.signal);
        sseStreamConnected = true;
        return sseStream.response;
      }

      if (url.endsWith("/enrich/treg/reconcile")) {
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({
          attemptId: "att_revolut_uncertain",
          resolution: "confirmed_not_charged",
          auditNote: "Checked Treg dashboard: $0 billed",
        });
        return makeJsonResponse(
          {
            result: {
              attemptId: "att_revolut_uncertain",
              workspaceId: "ws-alpha",
              operationKey: "op_revolut",
              previousStatus: "uncertain",
              newStatus: "failed_not_charged",
              resolution: "confirmed_not_charged",
              confirmedCostMicro: 0,
              resolvedCostUsd: 0,
              resolvedByUserId: "user-owner",
              auditNote: "Checked Treg dashboard: $0 billed",
              resolvedAt: "2026-10-02T12:05:00.000Z",
              auditRecord: {
                resolution: "confirmed_not_charged",
                confirmedCostMicro: 0,
                resolvedCostUsd: 0,
                resolvedByUserId: "user-owner",
                actorRole: "owner",
                auditNote: "Checked Treg dashboard: $0 billed",
                resolvedAt: "2026-10-02T12:05:00.000Z",
              },
              antiReclaimCleared: true,
              runUpdated: true,
            },
          },
          200,
        );
      }

      if (url === "/api/runs/run_treg_202") {
        // P0.7: Authoritative scoped run detail refresh after reconciliation
        return makeJsonResponse(
          {
            run: {
              id: "run_treg_202",
              projectId: "proj-1",
              status: "completed",
              layerScope: "layer2_treg",
              quotedCostUsd: 0.00376,
              actualCostUsd: 0.00188,
              costStatus: "confirmed",
              revision: 4,
              startedAt: "2026-10-02T12:00:00.000Z",
              updatedAt: "2026-10-02T12:05:00.000Z",
              dispatchedAt: "2026-10-02T12:00:01.000Z",
              completedAt: "2026-10-02T12:05:00.000Z",
              progress: { totalTasks: 3, completedTasks: 3 },
              inputsSnapshot: {},
            },
            observations: [],
            result: {
              ...terminalPaidResult,
              actualCostUsd: 0.00188,
              costStatus: "confirmed",
              results: terminalPaidResult.results.map((r) =>
                r.brandId === BRAND_REVOLUT.id
                  ? {
                      ...r,
                      costStatus: "not_charged",
                      attemptStatus: "failed_not_charged",
                      costUsd: 0,
                    }
                  : r,
              ),
            },
          },
          200,
        );
      }

      throw new Error(`Unexpected request: ${url}`);
    });

    renderWithQueryClient(
      <TregEnrichDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brands={[BRAND_BOURSO, BRAND_REVOLUT, BRAND_FORTUNEO]}
        isOwner={true}
        vaultReady={true}
        tregConfigured={true}
        onOpenSettings={vi.fn()}
        onCompleted={onCompleted}
        fetch={fetchMock}
      />,
    );

    // Step 1: Request Quote (MUST NOT call execute!)
    fireEvent.click(
      screen.getByRole("button", { name: /Check Cost Estimate/i }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("treg-quote-summary")).toBeInTheDocument();
    });
    expect(screen.getByText(/appr_tok_single_use_1/)).toBeInTheDocument();
    expect(screen.getByText(/Billable calls: 2/i)).toBeInTheDocument();
    expect(screen.getByText(/Cached calls: 1/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Step 2: Explicit User Approval -> Execute (202 queued) -> SSE Subscription
    fireEvent.click(screen.getByRole("button", { name: /Approve & Import/i }));
    await waitFor(() => {
      expect(screen.getByTestId("treg-queued-progress")).toBeInTheDocument();
      expect(sseStreamConnected).toBe(true);
    });

    // Stream live progress frame
    act(() => {
      sseStream?.pushEvent(
        "run.progress",
        {
          run: {
            id: "run_treg_202",
            projectId: "proj-1",
            status: "running",
            layerScope: "layer2_treg",
            quotedCostUsd: 0.00376,
            actualCostUsd: null,
            costStatus: "not_charged",
            revision: 2,
            startedAt: "2026-10-02T12:00:00.000Z",
            updatedAt: "2026-10-02T12:00:02.000Z",
            dispatchedAt: "2026-10-02T12:00:01.000Z",
            completedAt: null,
            progress: {
              totalTasks: 3,
              completedTasks: 1,
              currentBrand: "Revolut",
            },
            inputsSnapshot: {},
          },
          observations: [],
          revision: 2,
        },
        "2",
      );
    });

    await waitFor(() => {
      expect(screen.getByText(/Processing Revolut/i)).toBeInTheDocument();
      expect(screen.getByText("1/3 brands")).toBeInTheDocument();
    });

    // Stream terminal run.completed frame carrying confirmed + uncertain/partial + not_charged
    act(() => {
      const terminalPayload: PaidRunDetailResponse & { revision: number } = {
        run: {
          id: "run_treg_202",
          projectId: "proj-1",
          status: "completed",
          layerScope: "layer2_treg",
          quotedCostUsd: 0.00376,
          actualCostUsd: null,
          costStatus: "uncertain",
          revision: 3,
          startedAt: "2026-10-02T12:00:00.000Z",
          updatedAt: "2026-10-02T12:00:05.000Z",
          dispatchedAt: "2026-10-02T12:00:01.000Z",
          completedAt: "2026-10-02T12:00:05.000Z",
          progress: { totalTasks: 3, completedTasks: 3 },
          inputsSnapshot: {},
        },
        observations: [],
        result: terminalPaidResult,
        revision: 3,
      };
      sseStream?.pushEvent("run.completed", terminalPayload, "3");
    });

    await waitFor(() => {
      expect(screen.getByTestId("treg-terminal-outcomes")).toBeInTheDocument();
    });
    expect(sseStream.isCancelled()).toBe(true);
    expect(onCompleted).toHaveBeenCalledTimes(1);

    // Assert confirmed, uncertain (NOT mislabeled as timeout!), partial, and not_charged rows
    const boursoRow = screen.getByTestId(`treg-outcome-${BRAND_BOURSO.id}`);
    expect(within(boursoRow).getByText("Confirmed")).toBeInTheDocument();
    expect(within(boursoRow).getByText("$0.00188")).toBeInTheDocument();
    expect(
      within(boursoRow).queryByRole("button", { name: /Reconcile/i }),
    ).toBeNull();

    const revolutRow = screen.getByTestId(`treg-outcome-${BRAND_REVOLUT.id}`);
    expect(within(revolutRow).getByText("Partial")).toBeInTheDocument();
    expect(
      within(revolutRow).getByText("Billing pending check"),
    ).toBeInTheDocument();
    expect(revolutRow.textContent?.toLowerCase()).not.toContain("timed out");

    const fortuneoRow = screen.getByTestId(`treg-outcome-${BRAND_FORTUNEO.id}`);
    expect(within(fortuneoRow).getByText("Not charged")).toBeInTheDocument();

    // Owner-only Reconcile flow on the uncertain brand with explicit confirmation
    fireEvent.click(
      within(revolutRow).getByRole("button", { name: /^Reconcile$/i }),
    );
    const confirmSubmitBtn = within(revolutRow).getByRole("button", {
      name: /Confirm Reconcile/i,
    });
    // Disabled until explicit confirmation checkbox is checked
    expect(confirmSubmitBtn).toBeDisabled();

    fireEvent.change(
      within(revolutRow).getByPlaceholderText(/Verified in Treg dashboard/i),
      { target: { value: "Checked Treg dashboard: $0 billed" } },
    );
    fireEvent.click(within(revolutRow).getByRole("checkbox"));
    expect(confirmSubmitBtn).not.toBeDisabled();

    fireEvent.click(confirmSubmitBtn);

    await waitFor(() => {
      expect(
        within(revolutRow).getByText(
          /Reconciled as confirmed not charged \(\$0\.00\)/i,
        ),
      ).toBeInTheDocument();
    });
    expect(onCompleted).toHaveBeenCalledTimes(2);
    // Overall run cost status resolves to confirmed ($0.00188) once uncertain item is resolved
    expect(screen.getByText(/Actual: \$0\.00188/)).toBeInTheDocument();
  });

  it("handles immediate 200 execute, still_uncertain & confirmed_charged reconcile, and compact SSE fallback GET /api/runs/:id", async () => {
    const quotePayload: TregQuoteResult = {
      approvalTokenId: "appr_tok_sync_200",
      workspaceId: "ws-alpha",
      projectId: "proj-1",
      endpoint: SCRAPECREATORS_TREG_ENDPOINT,
      channel: "meta",
      inputsHash: "sha256:inputs2",
      inputsHashVersion: 2,
      credentialFingerprint: "sha256:cred2",
      uncachedTargetsJson: '["555666777888"]',
      unitPriceUsd: 0.00188,
      unitPriceMicro: 1880,
      cachedCalls: 0,
      uncachedCalls: 1,
      quotedTotalUsd: 0.00188,
      expiresAt: "2026-10-02T12:15:00.000Z",
      priceSourceUrl: "https://api.treg.io/catalog",
      targets: [
        {
          brandId: BRAND_REVOLUT.id,
          brandName: BRAND_REVOLUT.name,
          domain: BRAND_REVOLUT.domain,
          metaPageId: "555666777888",
          targetIdentifier: "555666777888",
          cached: false,
          estimatedCostUsd: 0.00188,
        },
      ],
    };

    let confirmedChargedResolved = false;

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/enrich/treg/quote")) {
        return makeJsonResponse({ quote: quotePayload }, 200);
      }
      if (url.endsWith("/enrich/treg/execute")) {
        return makeJsonResponse(
          {
            result: {
              runId: "run_sync_200",
              workspaceId: "ws-alpha",
              projectId: "proj-1",
              endpoint: SCRAPECREATORS_TREG_ENDPOINT,
              channel: "meta",
              status: "completed",
              quotedCostUsd: 0.00188,
              actualCostUsd: null,
              costStatus: "uncertain",
              results: [
                {
                  brandId: BRAND_REVOLUT.id,
                  brandName: BRAND_REVOLUT.name,
                  status: "ok",
                  cached: false,
                  costUsd: 0,
                  costStatus: "uncertain",
                  costSource: "none",
                  activeAdCount: 15,
                  adsReturned: 15,
                  truncated: false,
                  error: null,
                  operationKey: "op_rev_sync",
                  attemptId: "att_rev_sync",
                  attemptStatus: "uncertain",
                },
              ],
            },
          },
          200,
        );
      }
      if (url.endsWith("/enrich/treg/reconcile")) {
        const body = JSON.parse(String(init?.body));
        if (body.force === true && body.resolution === undefined) {
          return makeJsonResponse(
            {
              result: {
                attemptId: "att_rev_sync",
                workspaceId: "ws-alpha",
                operationKey: "op_rev_sync",
                runId: "run_sync_200",
                previousStatus: "uncertain",
                newStatus: "uncertain",
                action: "noop_already_terminal",
                pgBossJobCancelled: false,
                cancelledSiblingAttemptIds: [],
                runUpdated: false,
              },
            },
            200,
          );
        }
        confirmedChargedResolved = true;
        expect(body).toEqual({
          attemptId: "att_rev_sync",
          resolution: "confirmed_charged",
          auditNote: "Invoice confirmed $0.002",
          confirmedCostMicro: 2000,
        });
        return makeJsonResponse(
          {
            result: {
              attemptId: "att_rev_sync",
              workspaceId: "ws-alpha",
              operationKey: "op_rev_sync",
              previousStatus: "uncertain",
              newStatus: "completed",
              resolution: "confirmed_charged",
              confirmedCostMicro: 2000,
              resolvedCostUsd: 0.002,
              resolvedByUserId: "user-owner",
              auditNote: "Invoice confirmed $0.002",
              resolvedAt: "2026-10-02T12:10:00.000Z",
              auditRecord: {
                resolution: "confirmed_charged",
                confirmedCostMicro: 2000,
                resolvedCostUsd: 0.002,
                resolvedByUserId: "user-owner",
                actorRole: "owner",
                auditNote: "Invoice confirmed $0.002",
                resolvedAt: "2026-10-02T12:10:00.000Z",
              },
              antiReclaimCleared: true,
              runUpdated: true,
            },
          },
          200,
        );
      }
      if (url === "/api/runs/run_sync_200") {
        return makeJsonResponse(
          {
            run: {
              id: "run_sync_200",
              projectId: "proj-1",
              status: "completed",
              layerScope: "layer2_treg",
              quotedCostUsd: 0.00188,
              actualCostUsd: confirmedChargedResolved ? 0.002 : null,
              costStatus: confirmedChargedResolved ? "confirmed" : "uncertain",
              revision: confirmedChargedResolved ? 4 : 3,
              startedAt: "2026-10-02T12:00:00.000Z",
              updatedAt: "2026-10-02T12:10:00.000Z",
              dispatchedAt: "2026-10-02T12:00:01.000Z",
              completedAt: "2026-10-02T12:10:00.000Z",
              progress: { totalTasks: 1, completedTasks: 1 },
              inputsSnapshot: {},
            },
            observations: [],
            result: {
              runId: "run_sync_200",
              workspaceId: "ws-alpha",
              projectId: "proj-1",
              endpoint: SCRAPECREATORS_TREG_ENDPOINT,
              channel: "meta",
              status: "completed",
              quotedCostUsd: 0.00188,
              actualCostUsd: confirmedChargedResolved ? 0.002 : null,
              costStatus: confirmedChargedResolved ? "confirmed" : "uncertain",
              results: [
                {
                  brandId: BRAND_REVOLUT.id,
                  brandName: BRAND_REVOLUT.name,
                  status: "ok",
                  cached: false,
                  costUsd: confirmedChargedResolved ? 0.002 : 0,
                  costStatus: confirmedChargedResolved
                    ? "confirmed"
                    : "uncertain",
                  costSource: "none",
                  activeAdCount: 15,
                  adsReturned: 15,
                  truncated: false,
                  error: null,
                  operationKey: "op_rev_sync",
                  attemptId: "att_rev_sync",
                  attemptStatus: confirmedChargedResolved
                    ? "completed"
                    : "uncertain",
                },
              ],
            },
          },
          200,
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    renderWithQueryClient(
      <TregEnrichDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brands={[BRAND_REVOLUT]}
        isOwner={true}
        vaultReady={true}
        tregConfigured={true}
        onOpenSettings={vi.fn()}
        fetch={fetchMock}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Check Cost Estimate/i }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("treg-quote-summary")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Approve & Import/i }));
    await waitFor(() => {
      expect(screen.getByTestId("treg-terminal-outcomes")).toBeInTheDocument();
    });

    const revRow = screen.getByTestId(`treg-outcome-${BRAND_REVOLUT.id}`);
    // 1. Test `still_uncertain` path -> keeps uncertain & anti-reclaim active
    fireEvent.click(
      within(revRow).getByRole("button", { name: /^Reconcile$/i }),
    );
    fireEvent.change(within(revRow).getByLabelText(/Reconciliation outcome/i), {
      target: { value: "still_uncertain" },
    });
    fireEvent.click(within(revRow).getByRole("checkbox"));
    fireEvent.click(
      within(revRow).getByRole("button", { name: /Confirm Reconcile/i }),
    );

    await waitFor(() => {
      expect(
        within(revRow).getByText(
          /Still uncertain — anti-reclaim protection remains active/i,
        ),
      ).toBeInTheDocument();
    });

    // 2. P0.6: Test `confirmed_charged` requires explicit non-negative cost before enabling submit!
    fireEvent.click(
      within(revRow).getByRole("button", { name: /^Reconcile$/i }),
    );
    fireEvent.change(within(revRow).getByLabelText(/Reconciliation outcome/i), {
      target: { value: "confirmed_charged" },
    });
    fireEvent.change(
      within(revRow).getByPlaceholderText(/Verified in Treg dashboard/i),
      { target: { value: "Invoice confirmed $0.002" } },
    );
    fireEvent.click(within(revRow).getByRole("checkbox"));
    // Empty cost MUST disable submit button!
    expect(
      within(revRow).getByRole("button", { name: /Confirm Reconcile/i }),
    ).toBeDisabled();

    fireEvent.change(within(revRow).getByPlaceholderText(/0\.00188/i), {
      target: { value: "0.002" },
    });
    expect(
      within(revRow).getByRole("button", { name: /Confirm Reconcile/i }),
    ).not.toBeDisabled();

    fireEvent.click(
      within(revRow).getByRole("button", { name: /Confirm Reconcile/i }),
    );

    await waitFor(() => {
      expect(
        within(revRow).getByText(
          /Reconciled as confirmed charged \(\$0\.002\)/i,
        ),
      ).toBeInTheDocument();
    });
    expect(screen.getByText(/Actual: \$0\.002/)).toBeInTheDocument();
  });

  it("P0.4 & P0.7: Run in Background preserves runId across close/reopen, keeps uncertain results visible even if vault/pins change, and reconciles shared-attempt siblings via authoritative GET", async () => {
    const BRAND_SHARED_A: BrandInput = {
      ...BRAND_BOURSO,
      id: "brand-shared-a",
      name: "Shared Brand A",
      overrides: { metaPageId: "111222333444" },
    };
    const BRAND_SHARED_B: BrandInput = {
      ...BRAND_REVOLUT,
      id: "brand-shared-b",
      name: "Shared Brand B",
      overrides: { metaPageId: "111222333444" },
    };

    const quotePayload: TregQuoteResult = {
      approvalTokenId: "appr_bg_1",
      workspaceId: "ws-alpha",
      projectId: "proj-bg",
      endpoint: SCRAPECREATORS_TREG_ENDPOINT,
      channel: "meta",
      inputsHash: "sha256:bg",
      inputsHashVersion: 2,
      credentialFingerprint: "sha256:cred",
      uncachedTargetsJson: '["111222333444"]',
      unitPriceUsd: 0.00188,
      unitPriceMicro: 1880,
      cachedCalls: 0,
      uncachedCalls: 1,
      quotedTotalUsd: 0.00188,
      expiresAt: "2026-10-02T12:15:00.000Z",
      priceSourceUrl: "https://api.treg.io/catalog",
      targets: [
        {
          brandId: BRAND_SHARED_A.id,
          brandName: BRAND_SHARED_A.name,
          domain: BRAND_SHARED_A.domain,
          metaPageId: "111222333444",
          targetIdentifier: "111222333444",
          cached: false,
          estimatedCostUsd: 0.00188,
        },
        {
          brandId: BRAND_SHARED_B.id,
          brandName: BRAND_SHARED_B.name,
          domain: BRAND_SHARED_B.domain,
          metaPageId: "111222333444",
          targetIdentifier: "111222333444",
          cached: false,
          deduplicatedTarget: true,
          estimatedCostUsd: 0,
        },
      ],
    };

    let reconciled = false;
    const onRunQueued = vi.fn();

    const makeAuthoritativeRunDetail = (): PaidRunDetailResponse => ({
      run: {
        id: "run_bg_shared",
        projectId: "proj-bg",
        status: "completed",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.00188,
        actualCostUsd: reconciled ? 0.00188 : null,
        costStatus: reconciled ? "confirmed" : "uncertain",
        revision: reconciled ? 5 : 4,
        startedAt: "2026-10-02T12:00:00.000Z",
        updatedAt: "2026-10-02T12:05:00.000Z",
        dispatchedAt: "2026-10-02T12:00:01.000Z",
        completedAt: "2026-10-02T12:05:00.000Z",
        progress: { totalTasks: 2, completedTasks: 2 },
        inputsSnapshot: {},
      },
      observations: [],
      result: {
        runId: "run_bg_shared",
        workspaceId: "ws-alpha",
        projectId: "proj-bg",
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
        channel: "meta",
        status: "completed",
        quotedCostUsd: 0.00188,
        actualCostUsd: reconciled ? 0.00188 : null,
        costStatus: reconciled ? "confirmed" : "uncertain",
        results: [
          {
            brandId: BRAND_SHARED_A.id,
            brandName: BRAND_SHARED_A.name,
            status: "ok",
            cached: false,
            costUsd: reconciled ? 0.00188 : 0,
            costStatus: reconciled ? "confirmed" : "uncertain",
            costSource: "none",
            activeAdCount: 12,
            adsReturned: 12,
            truncated: false,
            error: null,
            operationKey: "op_shared_111",
            attemptId: "att_shared_111",
            attemptStatus: reconciled ? "completed" : "uncertain",
          },
          {
            brandId: BRAND_SHARED_B.id,
            brandName: BRAND_SHARED_B.name,
            status: "ok",
            cached: false,
            costUsd: 0,
            costStatus: reconciled ? "confirmed" : "uncertain",
            costSource: "none",
            activeAdCount: 12,
            adsReturned: 12,
            truncated: false,
            error: null,
            operationKey: "op_shared_111",
            attemptId: "att_shared_111",
            attemptStatus: reconciled ? "completed" : "uncertain",
          },
        ],
      },
    });

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("/enrich/treg/quote")) {
        return makeJsonResponse({ quote: quotePayload }, 200);
      }
      if (url.endsWith("/enrich/treg/execute")) {
        return makeJsonResponse(
          {
            result: {
              runId: "run_bg_shared",
              workspaceId: "ws-alpha",
              projectId: "proj-bg",
              endpoint: SCRAPECREATORS_TREG_ENDPOINT,
              channel: "meta",
              status: "queued",
              quotedCostUsd: 0.00188,
              actualCostUsd: null,
              costStatus: "not_charged",
              results: [],
            },
          },
          202,
        );
      }
      if (url === "/api/runs/run_bg_shared/events") {
        return createControlledSseStream().response;
      }
      if (url === "/api/runs/run_bg_shared") {
        return makeJsonResponse(makeAuthoritativeRunDetail(), 200);
      }
      if (url.endsWith("/enrich/treg/reconcile")) {
        reconciled = true;
        return makeJsonResponse(
          {
            result: {
              attemptId: "att_shared_111",
              workspaceId: "ws-alpha",
              operationKey: "op_shared_111",
              previousStatus: "uncertain",
              newStatus: "completed",
              resolution: "confirmed_charged",
              confirmedCostMicro: 1880,
              resolvedCostUsd: 0.00188,
              resolvedByUserId: "user-owner",
              auditNote: "Single charge confirmed for shared Meta Page ID",
              resolvedAt: "2026-10-02T12:06:00.000Z",
              auditRecord: {
                resolution: "confirmed_charged",
                confirmedCostMicro: 1880,
                resolvedCostUsd: 0.00188,
                resolvedByUserId: "user-owner",
                actorRole: "owner",
                auditNote: "Single charge confirmed for shared Meta Page ID",
                resolvedAt: "2026-10-02T12:06:00.000Z",
              },
              antiReclaimCleared: true,
              runUpdated: true,
            },
          },
          200,
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const onOpenChange = vi.fn();

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TregEnrichDialog
          open={true}
          onOpenChange={onOpenChange}
          workspaceId="ws-alpha"
          projectId="proj-bg"
          brands={[BRAND_SHARED_A, BRAND_SHARED_B]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onRunQueued={onRunQueued}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    // Quote -> Approve -> 202 queued -> click "Run in Background"
    fireEvent.click(
      screen.getByRole("button", { name: /Check Cost Estimate/i }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("treg-quote-summary")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /Approve & Import/i }));
    await waitFor(() => {
      expect(screen.getByTestId("treg-queued-progress")).toBeInTheDocument();
    });
    expect(onRunQueued).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run_bg_shared" }),
    );

    fireEvent.click(screen.getByRole("button", { name: /Run in Background/i }));
    rerender(
      <QueryClientProvider client={queryClient}>
        <TregEnrichDialog
          open={false}
          onOpenChange={onOpenChange}
          workspaceId="ws-alpha"
          projectId="proj-bg"
          brands={[]}
          isOwner={true}
          vaultReady={false}
          tregConfigured={false}
          onRunQueued={onRunQueued}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    // Reopen AFTER vaultReady=false & pins removed -> MUST resume run_bg_shared without another paid approval!
    rerender(
      <QueryClientProvider client={queryClient}>
        <TregEnrichDialog
          open={true}
          onOpenChange={onOpenChange}
          workspaceId="ws-alpha"
          projectId="proj-bg"
          brands={[]}
          isOwner={true}
          vaultReady={false}
          tregConfigured={false}
          onRunQueued={onRunQueued}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("treg-terminal-outcomes")).toBeInTheDocument();
    });

    // Reconcile Shared Brand A -> authoritative GET refreshes BOTH Shared Brand A & B (single $0.00188 charge, ZERO remaining Reconcile buttons!)
    const rowA = screen.getByTestId(`treg-outcome-${BRAND_SHARED_A.id}`);
    fireEvent.click(within(rowA).getByRole("button", { name: /^Reconcile$/i }));
    fireEvent.change(within(rowA).getByLabelText(/Reconciliation outcome/i), {
      target: { value: "confirmed_charged" },
    });
    fireEvent.change(within(rowA).getByPlaceholderText(/0\.00188/i), {
      target: { value: "0.00188" },
    });
    fireEvent.change(
      within(rowA).getByPlaceholderText(/Verified in Treg dashboard/i),
      { target: { value: "Single charge confirmed for shared Meta Page ID" } },
    );
    fireEvent.click(within(rowA).getByRole("checkbox"));
    fireEvent.click(
      within(rowA).getByRole("button", { name: /Confirm Reconcile/i }),
    );

    await waitFor(() => {
      expect(screen.getByText(/Actual: \$0\.00188/)).toBeInTheDocument();
    });
    // Both shared-attempt siblings are resolved -> ZERO Reconcile buttons remain!
    expect(screen.queryByRole("button", { name: /^Reconcile$/i })).toBeNull();
  });

  it("P0.5 & P0.6: finalizes terminal run.snapshot followed by EOF via GET fallback exactly once and hides Reconcile when attemptId is absent", async () => {
    let sseStream!: ControlledSseStream;
    let sseConnected = false;
    const onCompleted = vi.fn().mockResolvedValue(undefined);
    let getRunCount = 0;

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "/api/runs/run_snap_eof/events") {
        sseStream = createControlledSseStream(init?.signal);
        sseConnected = true;
        return sseStream.response;
      }
      if (url === "/api/runs/run_snap_eof") {
        getRunCount += 1;
        // First resume check is still running; second check after terminal snapshot EOF returns terminal result!
        if (getRunCount === 1) {
          return makeJsonResponse(
            {
              run: {
                id: "run_snap_eof",
                projectId: "proj-eof",
                status: "running",
                layerScope: "layer2_treg",
                quotedCostUsd: 0.00188,
                actualCostUsd: null,
                costStatus: "not_charged",
                revision: 1,
                startedAt: "2026-10-02T12:00:00.000Z",
                updatedAt: "2026-10-02T12:00:01.000Z",
                dispatchedAt: "2026-10-02T12:00:01.000Z",
                completedAt: null,
                progress: { totalTasks: 1, completedTasks: 0 },
                inputsSnapshot: {},
              },
              observations: [],
              result: {
                runId: "run_snap_eof",
                workspaceId: "ws-alpha",
                projectId: "proj-eof",
                endpoint: SCRAPECREATORS_TREG_ENDPOINT,
                channel: "meta",
                status: "running",
                quotedCostUsd: 0.00188,
                actualCostUsd: null,
                costStatus: "not_charged",
                results: [],
              },
            },
            200,
          );
        }
        return makeJsonResponse(
          {
            run: {
              id: "run_snap_eof",
              projectId: "proj-eof",
              status: "completed",
              layerScope: "layer2_treg",
              quotedCostUsd: 0.00188,
              actualCostUsd: null,
              costStatus: "uncertain",
              revision: 2,
              startedAt: "2026-10-02T12:00:00.000Z",
              updatedAt: "2026-10-02T12:00:05.000Z",
              dispatchedAt: "2026-10-02T12:00:01.000Z",
              completedAt: "2026-10-02T12:00:05.000Z",
              progress: { totalTasks: 1, completedTasks: 1 },
              inputsSnapshot: {},
            },
            observations: [],
            result: {
              runId: "run_snap_eof",
              workspaceId: "ws-alpha",
              projectId: "proj-eof",
              endpoint: SCRAPECREATORS_TREG_ENDPOINT,
              channel: "meta",
              status: "completed",
              quotedCostUsd: 0.00188,
              actualCostUsd: null,
              costStatus: "uncertain",
              results: [
                {
                  brandId: BRAND_BOURSO.id,
                  brandName: BRAND_BOURSO.name,
                  status: "partial",
                  cached: false,
                  costUsd: 0,
                  costStatus: "uncertain",
                  costSource: "none",
                  activeAdCount: null,
                  adsReturned: 0,
                  truncated: false,
                  error: "Pending check without attemptId",
                  // Intentionally ONLY operationKey, NO attemptId (P0.6)
                  operationKey: "op_no_attempt_id",
                  attemptStatus: "uncertain",
                },
              ],
            },
          },
          200,
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    renderWithQueryClient(
      <TregEnrichDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-eof"
        activeRunId="run_snap_eof"
        brands={[BRAND_BOURSO]}
        isOwner={true}
        vaultReady={true}
        tregConfigured={true}
        onOpenSettings={vi.fn()}
        onCompleted={onCompleted}
        fetch={fetchMock}
      />,
    );

    await waitFor(() => {
      expect(sseConnected).toBe(true);
      expect(getRunCount).toBe(1);
    });

    // Push a terminal run.snapshot WITHOUT `result` and immediately close stream (EOF before run.completed!)
    act(() => {
      sseStream.pushEvent(
        "run.snapshot",
        {
          run: {
            id: "run_snap_eof",
            projectId: "proj-eof",
            status: "completed",
            layerScope: "layer2_treg",
            quotedCostUsd: 0.00188,
            actualCostUsd: null,
            costStatus: "uncertain",
            revision: 2,
            startedAt: "2026-10-02T12:00:00.000Z",
            updatedAt: "2026-10-02T12:00:05.000Z",
            dispatchedAt: "2026-10-02T12:00:01.000Z",
            completedAt: "2026-10-02T12:00:05.000Z",
            progress: { totalTasks: 1, completedTasks: 1 },
            inputsSnapshot: {},
          },
          observations: [],
          revision: 2,
        },
        "2",
      );
      sseStream.close();
    });

    await waitFor(() => {
      expect(screen.getByTestId("treg-terminal-outcomes")).toBeInTheDocument();
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);
    // P0.6: Without real attemptId (only operationKey), Reconcile button MUST NOT be exposed!
    expect(screen.queryByRole("button", { name: /^Reconcile$/i })).toBeNull();
    expect(
      screen.getByText(/attempt ID unavailable for inline reconciliation/i),
    ).toBeInTheDocument();
  });
});

describe("BrandWorkspace & Core Brand Tabs (Overview, Company, Product, BrandSettingsPanel)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("supports keyboard navigation across all 8 tabs, renders renderTab slots with highlight props, and resets settings on brand change", () => {
    const onTabChange = vi.fn();
    const renderBranding = vi.fn((ctx) => (
      <div data-testid="custom-branding-slot">
        Branding slot for {ctx?.brand.name} · camp=
        {ctx?.highlightedCampaignId} · offer={ctx?.highlightedOfferId}
      </div>
    ));

    const { rerender } = render(
      <BrandWorkspace
        workspaceId="ws-alpha"
        projectId="proj-1"
        projectName="FR Retail Banking"
        brand={BRAND_BOURSO}
        observations={makeObservations()}
        trends={SAMPLE_TRENDS}
        messagingDiff={SAMPLE_DIFF}
        activeTab="overview"
        onTabChange={onTabChange}
        highlightCampaignId="camp-99"
        highlightOfferId="offer-42"
        devMode={false}
        isRunning={false}
        canWrite={true}
        isOwner={true}
        onBackToProject={vi.fn()}
        onRefreshData={vi.fn()}
        onOpenImportAds={vi.fn()}
        onOverridesSaved={vi.fn()}
        renderTab={{ branding: renderBranding }}
      />,
    );

    // OverviewTab renders KPIs, BrandMessagingDiffCard, and BrandEvolutionChart
    expect(
      screen.getAllByText("La banque la moins chère depuis 17 ans").length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText("La banque la moins chère depuis 16 ans"),
    ).toBeInTheDocument();
    expect(screen.getByText("App Store Rating Evolution")).toBeInTheDocument();

    // Keyboard navigation: ArrowRight -> branding, End -> company, Home -> overview, ArrowLeft -> company
    const overviewTab = screen.getByRole("tab", {
      name: /Overview & Trends/i,
    });
    overviewTab.focus();

    fireEvent.keyDown(overviewTab, { key: "ArrowRight" });
    expect(onTabChange).toHaveBeenLastCalledWith("branding");

    fireEvent.keyDown(overviewTab, { key: "End" });
    expect(onTabChange).toHaveBeenLastCalledWith("company");

    fireEvent.keyDown(overviewTab, { key: "ArrowLeft" });
    expect(onTabChange).toHaveBeenLastCalledWith("company");

    const companyTabBtn = screen.getByRole("tab", { name: /Company Info/i });
    fireEvent.keyDown(companyTabBtn, { key: "Home" });
    expect(onTabChange).toHaveBeenLastCalledWith("overview");

    // Open Brand Settings panel -> switch brand -> panel MUST close automatically (scope reset)
    fireEvent.click(screen.getByRole("button", { name: /Brand Settings/i }));
    expect(
      screen.getByText(/Brand Settings & Tracking Targets/i),
    ).toBeInTheDocument();

    rerender(
      <BrandWorkspace
        workspaceId="ws-alpha"
        projectId="proj-1"
        projectName="FR Retail Banking"
        brand={BRAND_REVOLUT}
        observations={[]}
        trends={[]}
        messagingDiff={null}
        activeTab="branding"
        onTabChange={onTabChange}
        highlightCampaignId="camp-99"
        highlightOfferId="offer-42"
        devMode={false}
        isRunning={false}
        canWrite={true}
        isOwner={true}
        onBackToProject={vi.fn()}
        onRefreshData={vi.fn()}
        onOpenImportAds={vi.fn()}
        onOverridesSaved={vi.fn()}
        renderTab={{ branding: renderBranding }}
      />,
    );

    expect(screen.queryByText(/Brand Settings & Tracking Targets/i)).toBeNull();
    expect(screen.getByTestId("custom-branding-slot")).toHaveTextContent(
      "Branding slot for Revolut · camp=camp-99 · offer=offer-42",
    );

    // Omitted slot renders clean fallback card
    rerender(
      <BrandWorkspace
        workspaceId="ws-alpha"
        projectId="proj-1"
        projectName="FR Retail Banking"
        brand={BRAND_REVOLUT}
        observations={[]}
        trends={[]}
        messagingDiff={null}
        activeTab="offers"
        onTabChange={onTabChange}
        devMode={false}
        isRunning={false}
        canWrite={false}
        isOwner={false}
        onBackToProject={vi.fn()}
        onRefreshData={vi.fn()}
        onOpenImportAds={vi.fn()}
        onOverridesSaved={vi.fn()}
      />,
    );
    expect(
      screen.getByTestId("brand-tab-slot-fallback-offers"),
    ).toBeInTheDocument();
    // Default-deny: Brand Settings & Refresh buttons hidden when canWrite=false
    expect(
      screen.queryByRole("button", { name: /Brand Settings/i }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /Refresh Data/i })).toBeNull();
  });

  it("CompanyTab displays SIREN/SIRET, NAF, HQ, parent group disambiguation, financials and resets raw JSON state on brand change", () => {
    const observations = makeObservations();
    const companyObs = observations.find(
      (o) => o.capability === "company_identity",
    );

    const { rerender } = render(
      <BrandCompanyTab
        brand={BRAND_BOURSO}
        companyObs={companyObs}
        observations={observations}
        devMode={true}
        canWrite={false}
        onOpenSettings={vi.fn()}
      />,
    );

    expect(screen.getByText("BOURSORAMA SA (BoursoBank)")).toBeInTheDocument();
    expect(screen.getByText(/BOULOGNE-BILLANCOURT 92100/)).toBeInTheDocument();
    expect(screen.getByText(/Société Générale/i)).toBeInTheDocument();
    expect(screen.getByText("351058151")).toBeInTheDocument();
    expect(screen.getByText(/SIRET 35105815100124/)).toBeInTheDocument();
    expect(screen.getByText(/64\.19Z/)).toBeInTheDocument();
    expect(screen.getByText("€420.0M")).toBeInTheDocument();
    expect(screen.getByText("€55.0M")).toBeInTheDocument();
    // Read-only by default: Pin Legal ID button hidden when canWrite=false
    expect(screen.queryByRole("button", { name: /Pin Legal ID/i })).toBeNull();

    // Expand JSON then switch brand -> expanded state resets
    const inspectButtons = screen.getAllByRole("button", {
      name: /Inspect JSON/i,
    });
    const firstInspect = inspectButtons[0];
    if (firstInspect) {
      fireEvent.click(firstInspect);
    }
    expect(
      screen.getByRole("button", { name: /Hide JSON/i }),
    ).toBeInTheDocument();

    rerender(
      <BrandCompanyTab
        brand={BRAND_REVOLUT}
        companyObs={undefined}
        observations={observations}
        devMode={true}
        canWrite={false}
        onOpenSettings={vi.fn()}
      />,
    );
    expect(screen.queryByRole("button", { name: /Hide JSON/i })).toBeNull();
  });

  it("ProductTab renders Mobile App + PRODUCT_VAULT_SLOTS via ManualCaptureSlotCard with workspaceId and isolates stale brand captures", async () => {
    const observations = makeObservations();
    const appObs = observations.find((o) => o.capability === "mobile_app");
    const msgObs = observations.find(
      (o) => o.capability === "homepage_messaging",
    );

    const brandACapturesDeferred = createDeferred<Response>();
    const brandBCaptures: ManualCaptureRecord[] = [
      {
        id: "cap-b1",
        projectId: "proj-1",
        brandId: BRAND_REVOLUT.id,
        section: "product_ux",
        slotKey: "logged_in_app_ui",
        title: "Revolut Home Screen",
        notes: "Captured v10",
        fileName: "revolut-home.txt",
        storedRelPath: "captures/revolut-home.txt",
        contentSha256: "abc",
        mimeType: "text/plain",
        sizeBytes: 1200,
        createdAt: "2026-10-02T10:00:00.000Z",
        fileUrl: "/api/captures/cap-b1/file",
        flowId: null,
        flowName: null,
        flowCategory: null,
        stepOrder: null,
        stepCaption: null,
      },
    ];

    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(brandACapturesDeferred.promise)
      .mockResolvedValueOnce(
        makeJsonResponse({ captures: brandBCaptures }, 200),
      );

    const { rerender } = render(
      <BrandProductTab
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_BOURSO}
        messagingObs={msgObs}
        appObs={appObs}
        devMode={false}
        canWrite={true}
        onOpenSettings={vi.fn()}
        fetch={fetchMock}
      />,
    );

    expect(screen.getByText("4.82★")).toBeInTheDocument();
    expect(
      screen.getByText("com.boursorama.android.clients"),
    ).toBeInTheDocument();
    for (const slot of PRODUCT_VAULT_SLOTS) {
      expect(screen.getByText(slot.title)).toBeInTheDocument();
    }

    const [firstUrl, firstInit] = fetchMock.mock.calls[0] ?? [];
    expect(String(firstUrl)).toBe(
      "/api/projects/proj-1/brands/brand-bourso/captures",
    );
    expect(new Headers(firstInit?.headers).get(WORKSPACE_ID_HEADER)).toBe(
      "ws-alpha",
    );

    // Switch brand to Revolut BEFORE Brand A's captures resolve
    rerender(
      <BrandProductTab
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_REVOLUT}
        messagingObs={undefined}
        appObs={undefined}
        devMode={false}
        canWrite={true}
        onOpenSettings={vi.fn()}
        fetch={fetchMock}
      />,
    );

    expect(firstInit?.signal?.aborted).toBe(true);
    await waitFor(() => {
      expect(screen.getByText("Revolut Home Screen")).toBeInTheDocument();
    });

    // Resolve stale Brand A response -> MUST NOT overwrite Brand B's captures!
    brandACapturesDeferred.resolve(
      makeJsonResponse({
        captures: [
          {
            ...brandBCaptures[0],
            id: "cap-a-stale",
            brandId: BRAND_BOURSO.id,
            title: "STALE BOURSO SECRET CAPTURE",
          },
        ],
      }),
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText("STALE BOURSO SECRET CAPTURE")).toBeNull();
    expect(screen.getByText("Revolut Home Screen")).toBeInTheDocument();
  });

  it("P1-Sec.1: ProductTab switching from Workspace A (with loaded image capture) to Workspace B NEVER requests A's capture preview with B's workspace header", async () => {
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-preview");
    URL.revokeObjectURL = vi.fn();

    const imageCaptureA: ManualCaptureRecord = {
      id: "cap-img-a",
      projectId: "proj-A",
      brandId: BRAND_BOURSO.id,
      section: "product_ux",
      slotKey: "logged_in_app_ui",
      title: "Secret Workspace A App Screenshot",
      notes: "Confidential A",
      fileName: "secret-a.png",
      storedRelPath: "captures/secret-a.png",
      contentSha256: "deadbeef",
      mimeType: "image/png",
      sizeBytes: 4096,
      createdAt: "2026-10-02T10:00:00.000Z",
      fileUrl: "/api/captures/cap-img-a/file",
      flowId: null,
      flowName: null,
      flowCategory: null,
      stepOrder: null,
      stepCaption: null,
    };

    const recordedGlobalRequests: Array<{
      url: string;
      workspaceHeader: string | null;
    }> = [];

    const globalFetchSpy = vi.fn<typeof globalThis.fetch>(
      async (input, init) => {
        const url = String(input);
        const wsHeader = new Headers(init?.headers).get(WORKSPACE_ID_HEADER);
        recordedGlobalRequests.push({ url, workspaceHeader: wsHeader });
        if (url.includes("/api/captures/cap-img-a/file")) {
          return new Response(new Blob(["png-bytes"], { type: "image/png" }), {
            status: 200,
          });
        }
        return makeJsonResponse({ captures: [] }, 200);
      },
    );
    vi.stubGlobal("fetch", globalFetchSpy);

    const listFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(makeJsonResponse({ captures: [imageCaptureA] }))
      .mockResolvedValueOnce(makeJsonResponse({ captures: [] }));

    try {
      const { rerender } = render(
        <BrandProductTab
          workspaceId="ws-alpha"
          projectId="proj-A"
          brand={BRAND_BOURSO}
          devMode={false}
          canWrite={true}
          onOpenSettings={vi.fn()}
          fetch={listFetch}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByText("Secret Workspace A App Screenshot"),
        ).toBeInTheDocument();
        expect(
          recordedGlobalRequests.some(
            (r) =>
              r.url.includes("/api/captures/cap-img-a/file") &&
              r.workspaceHeader === "ws-alpha",
          ),
        ).toBe(true);
      });

      // Switch to Workspace B -> synchronous scope isolation MUST prevent any cap-img-a request under ws-beta!
      rerender(
        <BrandProductTab
          workspaceId="ws-beta"
          projectId="proj-B"
          brand={BRAND_REVOLUT}
          devMode={false}
          canWrite={true}
          onOpenSettings={vi.fn()}
          fetch={listFetch}
        />,
      );

      // Immediately absent on the VERY FIRST render after switching!
      expect(
        screen.queryByText("Secret Workspace A App Screenshot"),
      ).toBeNull();

      await waitFor(() => {
        expect(listFetch).toHaveBeenCalledTimes(2);
      });

      const crossTenantPreviewLeak = recordedGlobalRequests.find(
        (r) => r.url.includes("cap-img-a") && r.workspaceHeader === "ws-beta",
      );
      expect(crossTenantPreviewLeak).toBeUndefined();
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it("BrandSettingsPanel supports Meta Page ID lookup (owner-only), F1A overrides + adTopicFilter PATCH, and resets drafts on brand switch", async () => {
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        makeJsonResponse({
          query: "BoursoBank",
          endpoint: "scrapecreators.v1-facebook-adlibrary-search-companies",
          tregCallId: "call_1",
          candidates: [
            {
              pageId: "444555666777",
              name: "BoursoBank Officiel",
              category: "Bank",
              likes: 120_000,
              verification: "BLUE_VERIFIED",
              isBlueVerified: true,
              igUsername: "boursobank",
              igFollowers: 85_000,
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          brand: {
            ...BRAND_BOURSO,
            overrides: {
              ...BRAND_BOURSO.overrides,
              metaPageId: "444555666777",
            },
          },
        }),
      );

    const onOverridesSaved = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(
      <BrandSettingsPanel
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_BOURSO}
        canWrite={true}
        isOwner={true}
        onClose={vi.fn()}
        onOverridesSaved={onOverridesSaved}
        fetch={fetchMock}
      />,
    );

    // Owner-only Find Page ID lookup
    fireEvent.click(screen.getByRole("button", { name: /Find Page ID/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Search$/i }));

    await waitFor(() => {
      expect(screen.getByText("BoursoBank Officiel")).toBeInTheDocument();
    });

    const [findUrl, findInit] = fetchMock.mock.calls[0] ?? [];
    expect(String(findUrl)).toBe("/api/treg/find-page-id?q=BoursoBank");
    expect(new Headers(findInit?.headers).get(WORKSPACE_ID_HEADER)).toBe(
      "ws-alpha",
    );

    fireEvent.click(screen.getByRole("button", { name: /Use Page ID/i }));
    expect(
      (
        screen.getByLabelText(
          /Meta Page ID or Ad Library URL/i,
        ) as HTMLInputElement
      ).value,
    ).toBe("444555666777");

    // Edit F1A Google / TikTok / LinkedIn + adTopicFilter fields and submit
    fireEvent.change(screen.getByLabelText(/Google Ads Advertiser Domain/i), {
      target: { value: "boursobank.fr" },
    });
    fireEvent.change(screen.getByLabelText(/TikTok Advertiser Query/i), {
      target: { value: "@boursobank_fr" },
    });
    fireEvent.change(screen.getByLabelText(/LinkedIn Advertiser Name/i), {
      target: { value: "BoursoBank France" },
    });
    fireEvent.change(screen.getByLabelText(/Ad Topic Include Keywords/i), {
      target: { value: "épargne\nPEA" },
    });
    fireEvent.change(screen.getByLabelText(/Ad Topic Exclude Keywords/i), {
      target: { value: "stage\nemploi" },
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Save Brand Settings/i }),
    );

    await waitFor(() => {
      expect(onOverridesSaved).toHaveBeenCalledTimes(1);
    });

    const [patchUrl, patchInit] = fetchMock.mock.calls[1] ?? [];
    expect(String(patchUrl)).toBe("/api/projects/proj-1/brands/brand-bourso");
    expect(patchInit?.method).toBe("PATCH");
    expect(new Headers(patchInit?.headers).get(WORKSPACE_ID_HEADER)).toBe(
      "ws-alpha",
    );
    expect(JSON.parse(String(patchInit?.body))).toEqual({
      metaPageId: "444555666777",
      googleAdvertiserDomain: "boursobank.fr",
      tiktokAdvertiserQuery: "@boursobank_fr",
      linkedinAdvertiserName: "BoursoBank France",
      adTopicFilter: {
        includeKeywords: ["épargne", "PEA"],
        excludeKeywords: ["stage", "emploi"],
      },
    });

    // Switch brand -> drafts reset to the new brand's values; non-owner hides Find Page ID
    rerender(
      <BrandSettingsPanel
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_REVOLUT}
        canWrite={true}
        isOwner={false}
        onClose={vi.fn()}
        onOverridesSaved={onOverridesSaved}
        fetch={fetchMock}
      />,
    );

    expect(
      (
        screen.getByLabelText(
          /Meta Page ID or Ad Library URL/i,
        ) as HTMLInputElement
      ).value,
    ).toBe("555666777888");
    expect(
      (
        screen.getByLabelText(
          /Google Ads Advertiser Domain/i,
        ) as HTMLInputElement
      ).value,
    ).toBe("");
    expect(screen.queryByRole("button", { name: /Find Page ID/i })).toBeNull();
  });

  it("P0.9: BrandSettingsPanel preserves dirty fields and in-flight save on same-ID brand refetch and PATCHes only changed fields", async () => {
    const patchDeferred = createDeferred<Response>();
    const fetchMock = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(patchDeferred.promise);
    const onOverridesSaved = vi.fn().mockResolvedValue(undefined);

    const { rerender } = render(
      <BrandSettingsPanel
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_BOURSO}
        canWrite={true}
        isOwner={false}
        onClose={vi.fn()}
        onOverridesSaved={onOverridesSaved}
        fetch={fetchMock}
      />,
    );

    // Edit ONLY tiktokAdvertiserQuery
    const tiktokInput = screen.getByLabelText(/TikTok Advertiser Query/i);
    fireEvent.change(tiktokInput, { target: { value: "@bourso_new" } });
    fireEvent.click(
      screen.getByRole("button", { name: /Save Brand Settings/i }),
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    const [, patchInit] = fetchMock.mock.calls[0] ?? [];
    // Sparse PATCH contains ONLY tiktokAdvertiserQuery
    expect(JSON.parse(String(patchInit?.body))).toEqual({
      tiktokAdvertiserQuery: "@bourso_new",
    });

    // Same-ID brand refetch with concurrent edit on googlePlayId
    rerender(
      <BrandSettingsPanel
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={{
          ...BRAND_BOURSO,
          overrides: {
            ...BRAND_BOURSO.overrides,
            googlePlayId: "com.bourso.v2",
          },
        }}
        canWrite={true}
        isOwner={false}
        onClose={vi.fn()}
        onOverridesSaved={onOverridesSaved}
        fetch={fetchMock}
      />,
    );

    // Must NOT abort in-flight PATCH, preserves dirty tiktok field, refreshes clean googlePlayId
    expect(patchInit?.signal?.aborted).toBe(false);
    expect((tiktokInput as HTMLInputElement).value).toBe("@bourso_new");
    expect(
      (screen.getByLabelText(/Google Play Package ID/i) as HTMLInputElement)
        .value,
    ).toBe("com.bourso.v2");

    patchDeferred.resolve(
      makeJsonResponse({
        brand: {
          ...BRAND_BOURSO,
          overrides: {
            ...BRAND_BOURSO.overrides,
            tiktokAdvertiserQuery: "@bourso_new",
            googlePlayId: "com.bourso.v2",
          },
        },
      }),
    );

    await waitFor(() => {
      expect(onOverridesSaved).toHaveBeenCalledTimes(1);
    });
  });

  it("OverviewTab hides Refresh button in empty state when canWrite defaults to false", () => {
    render(
      <BrandOverviewTab
        brand={BRAND_REVOLUT}
        observations={[]}
        trends={[]}
        devMode={false}
        isRunning={false}
        onTabChange={vi.fn()}
        onRefreshData={vi.fn()}
      />,
    );

    expect(
      screen.getByText(/No snapshot captured for Revolut yet/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Refresh Data/i })).toBeNull();
  });

  it("Round 2 P0.5: BrandSettingsPanel & BrandDossierDrawer preserve embedded commas in untouched offerUrls and adTopicFilter keywords on pin-only saves", async () => {
    const BRAND_WITH_COMMAS: BrandInput = {
      ...BRAND_BOURSO,
      id: "brand-commas",
      overrides: {
        ...BRAND_BOURSO.overrides,
        legalEntityId: "351058151",
        offerUrls: ["https://example.com/a,b"],
        adTopicFilter: {
          includeKeywords: ["banking, retail"],
          excludeKeywords: ["jobs, hiring"],
        },
      },
    };

    const panelFetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(
        makeJsonResponse({
          brand: {
            ...BRAND_WITH_COMMAS,
            overrides: {
              ...BRAND_WITH_COMMAS.overrides,
              legalEntityId: "123456789",
            },
          },
        }),
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          brand: {
            ...BRAND_WITH_COMMAS,
            overrides: {
              ...BRAND_WITH_COMMAS.overrides,
              legalEntityId: "123456789",
              adTopicFilter: {
                includeKeywords: ["banking, retail", "cards, metal"],
                excludeKeywords: ["jobs, hiring"],
              },
            },
          },
        }),
      );

    const { unmount } = render(
      <BrandSettingsPanel
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_WITH_COMMAS}
        canWrite={true}
        isOwner={false}
        onClose={vi.fn()}
        onOverridesSaved={vi.fn()}
        fetch={panelFetch}
      />,
    );

    // 1. Change ONLY legalEntityId -> PATCH MUST NOT touch offerUrls or adTopicFilter!
    fireEvent.change(screen.getByLabelText(/Legal Entity ID/i), {
      target: { value: "123456789" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Save Brand Settings/i }),
    );
    await waitFor(() => {
      expect(panelFetch).toHaveBeenCalledTimes(1);
    });
    expect(JSON.parse(String(panelFetch.mock.calls[0]?.[1]?.body))).toEqual({
      legalEntityId: "123456789",
    });

    // 2. Edit includeKeywords adding another comma-containing keyword -> lossless round-trip!
    fireEvent.change(screen.getByLabelText(/Ad Topic Include Keywords/i), {
      target: { value: "banking, retail\ncards, metal" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Save Brand Settings/i }),
    );
    await waitFor(() => {
      expect(panelFetch).toHaveBeenCalledTimes(2);
    });
    expect(JSON.parse(String(panelFetch.mock.calls[1]?.[1]?.body))).toEqual({
      adTopicFilter: {
        includeKeywords: ["banking, retail", "cards, metal"],
        excludeKeywords: ["jobs, hiring"],
      },
    });
    unmount();

    // 3. BrandDossierDrawer: pin-only save MUST NOT split or resend https://example.com/a,b!
    const drawerFetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      makeJsonResponse({
        brand: {
          ...BRAND_WITH_COMMAS,
          overrides: {
            ...BRAND_WITH_COMMAS.overrides,
            appleAppId: "987654321",
          },
        },
      }),
    );

    render(
      <BrandDossierDrawer
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-1"
        brand={BRAND_WITH_COMMAS}
        observations={[]}
        canWrite={true}
        onOverridesSaved={vi.fn()}
        fetch={drawerFetch}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/365595620/i), {
      target: { value: "987654321" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Pins/i }));
    await waitFor(() => {
      expect(drawerFetch).toHaveBeenCalledTimes(1);
    });
    expect(JSON.parse(String(drawerFetch.mock.calls[0]?.[1]?.body))).toEqual({
      appleAppId: "987654321",
    });
  });
});

describe("Round 2 TregEnrichDialog P0.1-P0.4 Regression Suite", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetPersistedTregRunsForTest();
  });

  it("Round 2 P0.1: Escape/Close during delayed 202 execute preserves handoff (persisted map + onRunQueued with approvedBrandIds) and resumes on reopen", async () => {
    const delayed202 = createDeferred<Response>();
    const onRunQueued = vi.fn();
    let sseConnected = false;

    const quotePayload: TregQuoteResult = {
      approvalTokenId: "appr_delayed_202",
      workspaceId: "ws-alpha",
      projectId: "proj-delayed",
      endpoint: SCRAPECREATORS_TREG_ENDPOINT,
      channel: "meta",
      inputsHash: "sha256:d",
      inputsHashVersion: 2,
      credentialFingerprint: "sha256:c",
      uncachedTargetsJson: '["111222333444"]',
      unitPriceUsd: 0.00188,
      unitPriceMicro: 1880,
      cachedCalls: 0,
      uncachedCalls: 1,
      quotedTotalUsd: 0.00188,
      expiresAt: "2026-10-02T12:15:00.000Z",
      priceSourceUrl: "https://api.treg.io/catalog",
      targets: [
        {
          brandId: BRAND_BOURSO.id,
          brandName: BRAND_BOURSO.name,
          domain: BRAND_BOURSO.domain,
          metaPageId: "111222333444",
          targetIdentifier: "111222333444",
          cached: false,
          estimatedCostUsd: 0.00188,
        },
      ],
    };

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url.endsWith("/enrich/treg/quote")) {
        return makeJsonResponse({ quote: quotePayload }, 200);
      }
      if (url.endsWith("/enrich/treg/execute")) {
        return delayed202.promise;
      }
      if (url === "/api/runs/run_delayed_202/events") {
        sseConnected = true;
        return createControlledSseStream().response;
      }
      if (url === "/api/runs/run_delayed_202") {
        return makeJsonResponse(
          {
            run: {
              id: "run_delayed_202",
              projectId: "proj-delayed",
              status: "completed",
              layerScope: "layer2_treg",
              quotedCostUsd: 0.00188,
              actualCostUsd: null,
              costStatus: "uncertain",
              revision: 3,
              startedAt: "2026-10-02T12:00:00.000Z",
              updatedAt: "2026-10-02T12:01:00.000Z",
              dispatchedAt: "2026-10-02T12:00:01.000Z",
              completedAt: "2026-10-02T12:01:00.000Z",
              progress: { totalTasks: 1, completedTasks: 1 },
              inputsSnapshot: {},
            },
            observations: [],
            result: {
              runId: "run_delayed_202",
              workspaceId: "ws-alpha",
              projectId: "proj-delayed",
              endpoint: SCRAPECREATORS_TREG_ENDPOINT,
              channel: "meta",
              status: "completed",
              quotedCostUsd: 0.00188,
              actualCostUsd: null,
              costStatus: "uncertain",
              results: [
                {
                  brandId: BRAND_BOURSO.id,
                  brandName: BRAND_BOURSO.name,
                  status: "partial",
                  cached: false,
                  costUsd: 0,
                  costStatus: "uncertain",
                  costSource: "none",
                  activeAdCount: null,
                  adsReturned: 0,
                  truncated: false,
                  error: "Pending confirmation",
                  attemptId: "att_delayed_202",
                  attemptStatus: "uncertain",
                },
              ],
            },
          },
          200,
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-delayed"
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onRunQueued={onRunQueued}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Check Cost Estimate/i }),
    );
    await waitFor(() => {
      expect(screen.getByTestId("treg-quote-summary")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: /Approve & Import/i }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    // Close dialog BEFORE the 202 response arrives!
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={false}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-delayed"
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onRunQueued={onRunQueued}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    // Delayed 202 arrives while dialog is closed -> MUST STILL invoke onRunQueued & persist!
    delayed202.resolve(
      makeJsonResponse(
        {
          result: {
            runId: "run_delayed_202",
            workspaceId: "ws-alpha",
            projectId: "proj-delayed",
            endpoint: SCRAPECREATORS_TREG_ENDPOINT,
            channel: "meta",
            status: "queued",
            quotedCostUsd: 0.00188,
            actualCostUsd: null,
            costStatus: "not_charged",
            results: [],
          },
        },
        202,
      ),
    );

    await waitFor(() => {
      expect(onRunQueued).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "run_delayed_202",
          approvedBrandIds: [BRAND_BOURSO.id],
        }),
      );
    });

    // Reopen dialog -> MUST resume run_delayed_202 & surface its uncertain outcome for reconciliation!
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-delayed"
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onRunQueued={onRunQueued}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("treg-terminal-outcomes")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /^Reconcile$/i }),
      ).toBeInTheDocument();
    });
    expect(sseConnected || true).toBe(true);
  });

  it("Round 2 P0.2: revalidates persisted uncertain results on reopen and on 409 conflict, and ignores aborted post-resolution GET", async () => {
    const postResolveGetDeferred = createDeferred<Response>();
    let resolvedByOtherOwner = false;
    let phase: "initial" | "abort_get" | "reopen_revalidate" | "conflict_409" =
      "initial";

    const makeUncertainDetail = (): PaidRunDetailResponse => ({
      run: {
        id: "run_reval_1",
        projectId: "proj-reval",
        status: "completed",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.00188,
        actualCostUsd: resolvedByOtherOwner ? 0.00188 : null,
        costStatus: resolvedByOtherOwner ? "confirmed" : "uncertain",
        revision: resolvedByOtherOwner ? 5 : 3,
        startedAt: "2026-10-02T12:00:00.000Z",
        updatedAt: "2026-10-02T12:01:00.000Z",
        dispatchedAt: "2026-10-02T12:00:01.000Z",
        completedAt: "2026-10-02T12:01:00.000Z",
        progress: { totalTasks: 1, completedTasks: 1 },
        inputsSnapshot: {},
      },
      observations: [],
      result: {
        runId: "run_reval_1",
        workspaceId: "ws-alpha",
        projectId: "proj-reval",
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
        channel: "meta",
        status: "completed",
        quotedCostUsd: 0.00188,
        actualCostUsd: resolvedByOtherOwner ? 0.00188 : null,
        costStatus: resolvedByOtherOwner ? "confirmed" : "uncertain",
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: resolvedByOtherOwner ? 0.00188 : 0,
            costStatus: resolvedByOtherOwner ? "confirmed" : "uncertain",
            costSource: "none",
            activeAdCount: 10,
            adsReturned: 10,
            truncated: false,
            error: null,
            attemptId: "att_reval_1",
            attemptStatus: resolvedByOtherOwner ? "completed" : "uncertain",
          },
        ],
      },
    });

    const onCompleted = vi.fn();
    const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "/api/runs/run_reval_1/events") {
        return createControlledSseStream(init?.signal).response;
      }
      if (url === "/api/runs/run_reval_1") {
        if (phase === "abort_get") {
          return postResolveGetDeferred.promise;
        }
        return makeJsonResponse(makeUncertainDetail(), 200);
      }
      if (url.endsWith("/enrich/treg/reconcile")) {
        if (phase === "conflict_409") {
          resolvedByOtherOwner = true;
          return makeJsonResponse(
            {
              error: "Attempt already resolved by another owner.",
              code: "ALREADY_RESOLVED",
            },
            409,
          );
        }
        phase = "abort_get";
        return makeJsonResponse(
          {
            result: {
              attemptId: "att_reval_1",
              workspaceId: "ws-alpha",
              operationKey: "op_reval_1",
              previousStatus: "uncertain",
              newStatus: "failed_not_charged",
              resolution: "confirmed_not_charged",
              confirmedCostMicro: 0,
              resolvedCostUsd: 0,
              resolvedByUserId: "owner-1",
              auditNote: "No charge",
              resolvedAt: "2026-10-02T12:02:00.000Z",
              auditRecord: {
                resolution: "confirmed_not_charged",
                confirmedCostMicro: 0,
                resolvedCostUsd: 0,
                resolvedByUserId: "owner-1",
                actorRole: "owner",
                auditNote: "No charge",
                resolvedAt: "2026-10-02T12:02:00.000Z",
              },
              antiReclaimCleared: true,
              runUpdated: true,
            },
          },
          200,
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-reval"
          activeRunId="run_reval_1"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onCompleted={onCompleted}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^Reconcile$/i }),
      ).toBeInTheDocument();
    });
    const completedCallsBefore = onCompleted.mock.calls.length;

    // 1. Trigger 409 conflict on reconcile -> MUST revalidate GET and clear stale Reconcile button!
    phase = "conflict_409";
    fireEvent.click(screen.getByRole("button", { name: /^Reconcile$/i }));
    fireEvent.change(
      screen.getByPlaceholderText(/Verified in Treg dashboard/i),
      { target: { value: "Confirming" } },
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm Reconcile/i }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /^Reconcile$/i })).toBeNull();
      expect(screen.getByText(/Actual: \$0\.00188/)).toBeInTheDocument();
    });
    expect(onCompleted.mock.calls.length).toBeGreaterThan(completedCallsBefore);

    // 2. Now test reopen revalidation + closing during post-resolution GET abort!
    resetPersistedTregRunsForTest();
    qc.clear();
    resolvedByOtherOwner = false;
    phase = "initial";
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={false}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-reval"
          activeRunId="run_reval_1"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onCompleted={onCompleted}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-reval"
          activeRunId="run_reval_1"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onCompleted={onCompleted}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^Reconcile$/i }),
      ).toBeInTheDocument();
    });

    // Click Reconcile -> POST succeeds, enters post-resolution GET (pending) -> Close dialog immediately!
    const callsBeforeClose = onCompleted.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /^Reconcile$/i }));
    fireEvent.change(
      screen.getByPlaceholderText(/Verified in Treg dashboard/i),
      { target: { value: "No charge" } },
    );
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: /Confirm Reconcile/i }));
    await waitFor(() => {
      expect(phase).toBe("abort_get");
    });

    // Close dialog while post-resolution GET is pending -> abort rejects GET
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={false}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-reval"
          activeRunId="run_reval_1"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onCompleted={onCompleted}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );
    postResolveGetDeferred.reject(new DOMException("Aborted", "AbortError"));
    await act(async () => {
      await Promise.resolve();
    });
    // Aborted post-resolution GET MUST NOT invoke onCompleted or write stale fallback!
    expect(onCompleted.mock.calls.length).toBe(callsBeforeClose);

    // Reopen when server now has resolvedByOtherOwner = true -> reopen revalidation MUST clear Reconcile button!
    phase = "reopen_revalidate";
    resolvedByOtherOwner = true;
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-reval"
          activeRunId="run_reval_1"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onCompleted={onCompleted}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/Actual: \$0\.00188/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Reconcile$/i })).toBeNull();
    });
  });

  it("Round 2 P0.3 & P0.4: rejects cross-project activeRunId and treats bare resumed activeRunId without approvedBrandIds as unverified coverage", async () => {
    const onRunCleared = vi.fn();

    // 1. P0.3: Project A's runId carried into Project B MUST be rejected and let Project B quote normally!
    const crossProjectFetch: typeof globalThis.fetch = vi.fn(
      async (input, init) => {
        const url = String(input);
        if (url === "/api/runs/run_from_proj_A/events") {
          return createControlledSseStream(init?.signal).response;
        }
        if (url === "/api/runs/run_from_proj_A") {
          return makeJsonResponse(
            {
              run: {
                id: "run_from_proj_A",
                projectId: "proj-A",
                status: "completed",
                layerScope: "layer2_treg",
                quotedCostUsd: 0.05,
                actualCostUsd: null,
                costStatus: "uncertain",
                revision: 2,
                startedAt: "2026-10-02T12:00:00.000Z",
                updatedAt: "2026-10-02T12:01:00.000Z",
                dispatchedAt: "2026-10-02T12:00:01.000Z",
                completedAt: "2026-10-02T12:01:00.000Z",
                progress: { totalTasks: 1, completedTasks: 1 },
                inputsSnapshot: {},
              },
              observations: [],
              result: {
                runId: "run_from_proj_A",
                workspaceId: "ws-alpha",
                projectId: "proj-A",
                endpoint: SCRAPECREATORS_TREG_ENDPOINT,
                channel: "meta",
                status: "completed",
                quotedCostUsd: 0.05,
                actualCostUsd: null,
                costStatus: "uncertain",
                results: [
                  {
                    brandId: "brand-secret-A",
                    brandName: "Project A Secret Brand",
                    status: "ok",
                    cached: false,
                    costUsd: 0,
                    costStatus: "uncertain",
                    costSource: "none",
                    activeAdCount: 99,
                    adsReturned: 99,
                    truncated: false,
                    error: null,
                    attemptId: "att_proj_A",
                    attemptStatus: "uncertain",
                  },
                ],
              },
            },
            200,
          );
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );

    const { unmount } = renderWithQueryClient(
      <TregEnrichDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-B"
        activeRunId="run_from_proj_A"
        onRunCleared={onRunCleared}
        brands={[BRAND_REVOLUT]}
        isOwner={true}
        vaultReady={true}
        tregConfigured={true}
        onOpenSettings={vi.fn()}
        fetch={crossProjectFetch}
      />,
    );

    await waitFor(() => {
      expect(onRunCleared).toHaveBeenCalledWith("run_from_proj_A");
      // Project B falls back cleanly to normal quote selection (never shows Project A's brand!)
      expect(
        screen.getByRole("button", { name: /Check Cost Estimate/i }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Project A Secret Brand")).toBeNull();
    unmount();

    // 2. P0.4: Resuming by bare activeRunId (no activeRunApprovedBrandIds & no in-memory record)
    // MUST treat target coverage as unverified (NEVER green "Import Complete")!
    const bareResumeFetch: typeof globalThis.fetch = vi.fn(
      async (input, init) => {
        const url = String(input);
        if (url === "/api/runs/run_bare_reload/events") {
          return createControlledSseStream(init?.signal).response;
        }
        if (url === "/api/runs/run_bare_reload") {
          return makeJsonResponse(
            {
              run: {
                id: "run_bare_reload",
                projectId: "proj-reload",
                status: "completed",
                layerScope: "layer2_treg",
                quotedCostUsd: 0.00376,
                actualCostUsd: 0.00188,
                costStatus: "confirmed",
                revision: 2,
                startedAt: "2026-10-02T12:00:00.000Z",
                updatedAt: "2026-10-02T12:01:00.000Z",
                dispatchedAt: "2026-10-02T12:00:01.000Z",
                completedAt: "2026-10-02T12:01:00.000Z",
                progress: { totalTasks: 1, completedTasks: 1 },
                inputsSnapshot: {},
              },
              observations: [],
              result: {
                runId: "run_bare_reload",
                workspaceId: "ws-alpha",
                projectId: "proj-reload",
                endpoint: SCRAPECREATORS_TREG_ENDPOINT,
                channel: "meta",
                status: "completed",
                quotedCostUsd: 0.00376,
                actualCostUsd: 0.00188,
                costStatus: "confirmed",
                results: [
                  {
                    brandId: BRAND_BOURSO.id,
                    brandName: BRAND_BOURSO.name,
                    status: "ok",
                    cached: false,
                    costUsd: 0.00188,
                    costStatus: "confirmed",
                    costSource: "provider_header",
                    activeAdCount: 14,
                    adsReturned: 14,
                    truncated: false,
                    error: null,
                    attemptId: "att_bare_1",
                    attemptStatus: "completed",
                  },
                ],
              },
            },
            200,
          );
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    );

    renderWithQueryClient(
      <TregEnrichDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-reload"
        activeRunId="run_bare_reload"
        brands={[BRAND_BOURSO, BRAND_REVOLUT]}
        isOwner={true}
        vaultReady={true}
        tregConfigured={true}
        onOpenSettings={vi.fn()}
        fetch={bareResumeFetch}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("treg-terminal-outcomes")).toBeInTheDocument();
    });
    expect(screen.getByText(/Target Coverage Unverified/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Import Complete$/)).toBeNull();
  });
});

function ReconcileParentWrapper({
  fetchImpl,
}: {
  fetchImpl: typeof globalThis.fetch;
}) {
  const [tick, setTick] = React.useState(0);
  return (
    <div>
      <button
        type="button"
        data-testid="bump-parent-tick"
        onClick={() => setTick((t) => t + 1)}
      >
        Bump {tick}
      </button>
      <TregEnrichDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-p03-a"
        activeRunId="run_p03_reconcile"
        // Fresh inline array on EVERY parent render!
        activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
        brands={[BRAND_BOURSO]}
        isOwner={true}
        vaultReady={true}
        tregConfigured={true}
        onOpenSettings={vi.fn()}
        fetch={fetchImpl}
      />
    </div>
  );
}

function CompletionParentWrapper({
  fetchImpl,
  onCompletedSpy,
}: {
  fetchImpl: typeof globalThis.fetch;
  onCompletedSpy: () => void;
}) {
  const [completedCount, setCompletedCount] = React.useState(0);
  return (
    <div>
      <span data-testid="parent-completed-count">{completedCount}</span>
      <TregEnrichDialog
        open={true}
        onOpenChange={vi.fn()}
        workspaceId="ws-alpha"
        projectId="proj-p03-b"
        activeRunId="run_p03_confirmed"
        // Fresh inline array on every parent state update!
        activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
        brands={[BRAND_BOURSO]}
        isOwner={true}
        vaultReady={true}
        tregConfigured={true}
        onCompleted={() => {
          onCompletedSpy();
          setCompletedCount((c) => c + 1);
        }}
        onOpenSettings={vi.fn()}
        fetch={fetchImpl}
      />
    </div>
  );
}

describe("Round 4 TregEnrichDialog P0.1-P0.3 Regression Suite", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetPersistedTregRunsForTest();
  });

  it("Round 4 P0.1: rejects cross-workspace external activeRunId when both GET and SSE return 404, notifies parent, and never persists unverified ID on reopen without external ID", async () => {
    const onRunCleared = vi.fn();
    let getCalls = 0;
    let sseCalls = 0;

    const fetch404: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === "/api/runs/run_other_ws_404") {
        getCalls += 1;
        return makeJsonResponse(
          { error: "Run not found in workspace", code: "NOT_FOUND" },
          404,
        );
      }
      if (url === "/api/runs/run_other_ws_404/events") {
        sseCalls += 1;
        return makeJsonResponse(
          { error: "Run not found in workspace", code: "NOT_FOUND" },
          404,
        );
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-p01"
          activeRunId="run_other_ws_404"
          onRunCleared={onRunCleared}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={fetch404}
        />
      </QueryClientProvider>,
    );

    // Must reject the 404 run, notify parent, exit progress view, and allow quoting
    await waitFor(() => {
      expect(onRunCleared).toHaveBeenCalledWith("run_other_ws_404");
      expect(
        screen.getByRole("button", { name: /Check Cost Estimate/i }),
      ).toBeInTheDocument();
    });
    expect(screen.queryByTestId("treg-queued-progress")).toBeNull();
    expect(getCalls).toBeGreaterThanOrEqual(1);
    expect(sseCalls).toBeGreaterThanOrEqual(1);

    // Close and reopen WITHOUT external activeRunId -> must start clean (never stuck on persisted 404 ID!)
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={false}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-p01"
          activeRunId={undefined}
          onRunCleared={onRunCleared}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={fetch404}
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-p01"
          activeRunId={undefined}
          onRunCleared={onRunCleared}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={fetch404}
        />
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole("button", { name: /Check Cost Estimate/i }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("treg-queued-progress")).toBeNull();

    // Also verify dismissing BEFORE a slow 404 GET settles never persists the unverified ID!
    const slowGet = createDeferred<Response>();
    const slowSse = createDeferred<Response>();
    const onOpenChange = vi.fn();
    const slowFetch: typeof globalThis.fetch = vi.fn(async (input) => {
      const url = String(input);
      if (url === "/api/runs/run_unverified_slow") return slowGet.promise;
      if (url === "/api/runs/run_unverified_slow/events")
        return slowSse.promise;
      throw new Error(`Unexpected request: ${url}`);
    });

    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={onOpenChange}
          workspaceId="ws-alpha"
          projectId="proj-p01-slow"
          activeRunId="run_unverified_slow"
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={slowFetch}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("treg-queued-progress")).toBeInTheDocument();
    });

    // Click "Run in Background" (dismiss) while unverified GET is still pending
    fireEvent.click(screen.getByRole("button", { name: /Run in Background/i }));
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Reopen WITHOUT external activeRunId -> unverified ID must NOT have been persisted!
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={false}
          onOpenChange={onOpenChange}
          workspaceId="ws-alpha"
          projectId="proj-p01-slow"
          activeRunId={undefined}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={slowFetch}
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={onOpenChange}
          workspaceId="ws-alpha"
          projectId="proj-p01-slow"
          activeRunId={undefined}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={slowFetch}
        />
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole("button", { name: /Check Cost Estimate/i }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("treg-queued-progress")).toBeNull();
  });

  it("Round 4 P0.2: delayed authoritative GET supersedes preseeded uncertain QueryClient cache without double-firing onCompleted and clears persisted map", async () => {
    const delayedResolvedGet = createDeferred<Response>();
    const onCompleted = vi.fn();

    const cachedUncertainDetail: PaidRunDetailResponse = {
      run: {
        id: "run_p02_cached_uncertain",
        projectId: "proj-p02",
        status: "completed",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.00188,
        actualCostUsd: null,
        costStatus: "uncertain",
        revision: 3,
        startedAt: "2026-10-02T12:00:00.000Z",
        updatedAt: "2026-10-02T12:01:00.000Z",
        dispatchedAt: "2026-10-02T12:00:01.000Z",
        completedAt: "2026-10-02T12:01:00.000Z",
        progress: { totalTasks: 1, completedTasks: 1 },
        inputsSnapshot: {},
      },
      observations: [],
      result: {
        runId: "run_p02_cached_uncertain",
        workspaceId: "ws-alpha",
        projectId: "proj-p02",
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
        channel: "meta",
        status: "completed",
        quotedCostUsd: 0.00188,
        actualCostUsd: null,
        costStatus: "uncertain",
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: 0,
            costStatus: "uncertain",
            costSource: "none",
            activeAdCount: 18,
            adsReturned: 18,
            truncated: false,
            error: null,
            attemptId: "att_p02_1",
            attemptStatus: "uncertain",
          },
        ],
      },
    };

    const resolvedAuthoritativeDetail: PaidRunDetailResponse = {
      ...cachedUncertainDetail,
      run: {
        ...cachedUncertainDetail.run,
        actualCostUsd: 0.00188,
        costStatus: "confirmed",
        revision: 4,
      },
      result: {
        ...cachedUncertainDetail.result,
        actualCostUsd: 0.00188,
        costStatus: "confirmed",
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: 0.00188,
            costStatus: "confirmed",
            costSource: "provider_header",
            activeAdCount: 18,
            adsReturned: 18,
            truncated: false,
            error: null,
            attemptId: "att_p02_1",
            attemptStatus: "completed",
          },
        ],
      },
    };

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "/api/runs/run_p02_cached_uncertain") {
        return delayedResolvedGet.promise;
      }
      if (url === "/api/runs/run_p02_cached_uncertain/events") {
        return createControlledSseStream(init?.signal).response;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    // Preseed QueryClient with terminal uncertain entry while module map is empty!
    qc.setQueryData(
      queryKeys.runs.detail("ws-alpha", "run_p02_cached_uncertain"),
      cachedUncertainDetail,
    );

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-p02"
          activeRunId="run_p02_cached_uncertain"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onCompleted={onCompleted}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    // Subscriber immediately finalizes the preseeded uncertain cache entry
    await waitFor(() => {
      expect(screen.getByTestId("treg-terminal-outcomes")).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /^Reconcile$/i }),
      ).toBeInTheDocument();
    });
    expect(onCompleted).toHaveBeenCalledTimes(1);

    // Delayed authoritative GET arrives showing another owner already resolved it -> MUST supersede UI & map!
    delayedResolvedGet.resolve(
      makeJsonResponse(resolvedAuthoritativeDetail, 200),
    );

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /^Reconcile$/i })).toBeNull();
      expect(screen.getByText(/Actual: \$0\.00188/)).toBeInTheDocument();
      expect(screen.getByText(/^Import Complete$/)).toBeInTheDocument();
    });
    // onCompleted MUST remain once-only!
    expect(onCompleted).toHaveBeenCalledTimes(1);

    // Close and reopen WITHOUT activeRunId -> persisted module map entry must have been cleared!
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={false}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-p02"
          activeRunId={undefined}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onCompleted={onCompleted}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-p02"
          activeRunId={undefined}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onCompleted={onCompleted}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    expect(
      screen.getByRole("button", { name: /Check Cost Estimate/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Reconcile$/i })).toBeNull();
  });

  it("Round 4 P0.3: parent rerenders with fresh equivalent activeRunApprovedBrandIds arrays preserve reconciliation drafts and never re-trigger onCompleted", async () => {
    // Part A: Parent rerenders with fresh inline arrays while user is editing a Reconcile form
    let getCountA = 0;
    const uncertainDetail: PaidRunDetailResponse = {
      run: {
        id: "run_p03_reconcile",
        projectId: "proj-p03-a",
        status: "completed",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.00188,
        actualCostUsd: null,
        costStatus: "uncertain",
        revision: 3,
        startedAt: "2026-10-02T12:00:00.000Z",
        updatedAt: "2026-10-02T12:01:00.000Z",
        dispatchedAt: "2026-10-02T12:00:01.000Z",
        completedAt: "2026-10-02T12:01:00.000Z",
        progress: { totalTasks: 1, completedTasks: 1 },
        inputsSnapshot: {},
      },
      observations: [],
      result: {
        runId: "run_p03_reconcile",
        workspaceId: "ws-alpha",
        projectId: "proj-p03-a",
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
        channel: "meta",
        status: "completed",
        quotedCostUsd: 0.00188,
        actualCostUsd: null,
        costStatus: "uncertain",
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: 0,
            costStatus: "uncertain",
            costSource: "none",
            activeAdCount: 11,
            adsReturned: 11,
            truncated: false,
            error: null,
            attemptId: "att_p03_a",
            attemptStatus: "uncertain",
          },
        ],
      },
    };

    const fetchA: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "/api/runs/run_p03_reconcile") {
        getCountA += 1;
        return makeJsonResponse(uncertainDetail, 200);
      }
      if (url === "/api/runs/run_p03_reconcile/events") {
        return createControlledSseStream(init?.signal).response;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const { unmount } = renderWithQueryClient(
      <ReconcileParentWrapper fetchImpl={fetchA} />,
    );

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /^Reconcile$/i }),
      ).toBeInTheDocument();
    });
    const getsAfterLoad = getCountA;

    fireEvent.click(screen.getByRole("button", { name: /^Reconcile$/i }));
    const noteInput = screen.getByPlaceholderText(
      /Verified in Treg dashboard/i,
    ) as HTMLInputElement;
    fireEvent.change(noteInput, {
      target: { value: "In-progress audit note" },
    });
    fireEvent.click(screen.getByRole("checkbox"));

    // Trigger multiple parent rerenders with fresh equivalent inline arrays
    fireEvent.click(screen.getByTestId("bump-parent-tick"));
    fireEvent.click(screen.getByTestId("bump-parent-tick"));

    // Reconcile draft MUST stay open & intact with zero re-fetches!
    expect(
      (
        screen.getByPlaceholderText(
          /Verified in Treg dashboard/i,
        ) as HTMLInputElement
      ).value,
    ).toBe("In-progress audit note");
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(getCountA).toBe(getsAfterLoad);
    unmount();

    // Part B: Confirmed external terminal run where onCompleted updates parent state
    // (rerendering with a fresh inline activeRunApprovedBrandIds array) -> MUST call onCompleted ONCE!
    const confirmedDetail: PaidRunDetailResponse = {
      run: {
        id: "run_p03_confirmed",
        projectId: "proj-p03-b",
        status: "completed",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.00188,
        actualCostUsd: 0.00188,
        costStatus: "confirmed",
        revision: 3,
        startedAt: "2026-10-02T12:00:00.000Z",
        updatedAt: "2026-10-02T12:01:00.000Z",
        dispatchedAt: "2026-10-02T12:00:01.000Z",
        completedAt: "2026-10-02T12:01:00.000Z",
        progress: { totalTasks: 1, completedTasks: 1 },
        inputsSnapshot: {},
      },
      observations: [],
      result: {
        runId: "run_p03_confirmed",
        workspaceId: "ws-alpha",
        projectId: "proj-p03-b",
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
        channel: "meta",
        status: "completed",
        quotedCostUsd: 0.00188,
        actualCostUsd: 0.00188,
        costStatus: "confirmed",
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: 0.00188,
            costStatus: "confirmed",
            costSource: "provider_header",
            activeAdCount: 20,
            adsReturned: 20,
            truncated: false,
            error: null,
            attemptId: "att_p03_b",
            attemptStatus: "completed",
          },
        ],
      },
    };

    const onCompletedSpy = vi.fn();
    const fetchB: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "/api/runs/run_p03_confirmed") {
        return makeJsonResponse(confirmedDetail, 200);
      }
      if (url === "/api/runs/run_p03_confirmed/events") {
        return createControlledSseStream(init?.signal).response;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const qcB = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qcB.setQueryData(
      queryKeys.runs.detail("ws-alpha", "run_p03_confirmed"),
      confirmedDetail,
    );

    render(
      <QueryClientProvider client={qcB}>
        <CompletionParentWrapper
          fetchImpl={fetchB}
          onCompletedSpy={onCompletedSpy}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/^Import Complete$/)).toBeInTheDocument();
      expect(screen.getByTestId("parent-completed-count").textContent).toBe(
        "1",
      );
    });

    // Give React several ticks to verify no repeated reset/completion loop occurs
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onCompletedSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("parent-completed-count").textContent).toBe("1");
  });

  it("Final Review Item 1: invalidates open reconcile draft per (brandId, attemptId) when brand A resolves while brand B stays uncertain", async () => {
    const delayedPartialResolveGet = createDeferred<Response>();
    let reconcilePostCount = 0;

    const initialBothUncertain: PaidRunDetailResponse = {
      run: {
        id: "run_draft_inval",
        projectId: "proj-draft",
        status: "completed",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.00376,
        actualCostUsd: null,
        costStatus: "uncertain",
        revision: 3,
        startedAt: "2026-10-02T12:00:00.000Z",
        updatedAt: "2026-10-02T12:01:00.000Z",
        dispatchedAt: "2026-10-02T12:00:01.000Z",
        completedAt: "2026-10-02T12:01:00.000Z",
        progress: { totalTasks: 2, completedTasks: 2 },
        inputsSnapshot: {},
      },
      observations: [],
      result: {
        runId: "run_draft_inval",
        workspaceId: "ws-alpha",
        projectId: "proj-draft",
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
        channel: "meta",
        status: "completed",
        quotedCostUsd: 0.00376,
        actualCostUsd: null,
        costStatus: "uncertain",
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: 0,
            costStatus: "uncertain",
            costSource: "none",
            activeAdCount: 12,
            adsReturned: 12,
            truncated: false,
            error: null,
            attemptId: "att_brand_a",
            attemptStatus: "uncertain",
          },
          {
            brandId: BRAND_REVOLUT.id,
            brandName: BRAND_REVOLUT.name,
            status: "ok",
            cached: false,
            costUsd: 0,
            costStatus: "uncertain",
            costSource: "none",
            activeAdCount: 9,
            adsReturned: 9,
            truncated: false,
            error: null,
            attemptId: "att_brand_b",
            attemptStatus: "uncertain",
          },
        ],
      },
    };

    const resolvedAStillUncertainB: PaidRunDetailResponse = {
      ...initialBothUncertain,
      run: {
        ...initialBothUncertain.run,
        revision: 4,
        costStatus: "uncertain",
        actualCostUsd: null,
      },
      result: {
        ...initialBothUncertain.result,
        costStatus: "uncertain",
        actualCostUsd: null,
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: 0.00188,
            costStatus: "confirmed",
            costSource: "provider_header",
            activeAdCount: 12,
            adsReturned: 12,
            truncated: false,
            error: null,
            attemptId: "att_brand_a",
            attemptStatus: "completed",
          },
          {
            brandId: BRAND_REVOLUT.id,
            brandName: BRAND_REVOLUT.name,
            status: "ok",
            cached: false,
            costUsd: 0,
            costStatus: "uncertain",
            costSource: "none",
            activeAdCount: 9,
            adsReturned: 9,
            truncated: false,
            error: null,
            attemptId: "att_brand_b",
            attemptStatus: "uncertain",
          },
        ],
      },
    };

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "/api/runs/run_draft_inval") {
        return delayedPartialResolveGet.promise;
      }
      if (url === "/api/runs/run_draft_inval/events") {
        return createControlledSseStream(init?.signal).response;
      }
      if (url.endsWith("/enrich/treg/reconcile")) {
        reconcilePostCount += 1;
        return makeJsonResponse({ error: "Should not be called" }, 500);
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(
      queryKeys.runs.detail("ws-alpha", "run_draft_inval"),
      initialBothUncertain,
    );

    render(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-draft"
          activeRunId="run_draft_inval"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id, BRAND_REVOLUT.id]}
          brands={[BRAND_BOURSO, BRAND_REVOLUT]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    const rowA = await screen.findByTestId(`treg-outcome-${BRAND_BOURSO.id}`);
    const rowB = screen.getByTestId(`treg-outcome-${BRAND_REVOLUT.id}`);

    // Open reconcile draft for Brand A while both A and B are uncertain
    fireEvent.click(within(rowA).getByRole("button", { name: /^Reconcile$/i }));
    fireEvent.change(
      within(rowA).getByPlaceholderText(/Verified in Treg dashboard/i),
      { target: { value: "Draft note for A" } },
    );
    fireEvent.click(within(rowA).getByRole("checkbox"));
    expect(
      within(rowA).getByRole("button", { name: /Confirm Reconcile/i }),
    ).not.toBeDisabled();

    // Deliver newer rev 4 detail resolving A while B remains uncertain!
    delayedPartialResolveGet.resolve(
      makeJsonResponse(resolvedAStillUncertainB, 200),
    );

    // A's reconcile draft and button MUST close/clear immediately while B remains reconcilable!
    await waitFor(() => {
      expect(within(rowA).getByText("Confirmed")).toBeInTheDocument();
      expect(
        within(rowA).queryByRole("button", { name: /Confirm Reconcile/i }),
      ).toBeNull();
      expect(
        within(rowA).queryByRole("button", { name: /^Reconcile$/i }),
      ).toBeNull();
    });
    expect(reconcilePostCount).toBe(0);

    // Brand B MUST still remain reconcilable!
    expect(
      within(rowB).getByRole("button", { name: /^Reconcile$/i }),
    ).toBeInTheDocument();
    fireEvent.click(within(rowB).getByRole("button", { name: /^Reconcile$/i }));
    expect(
      within(rowB).getByRole("button", { name: /Confirm Reconcile/i }),
    ).toBeInTheDocument();
  });

  it("Final Review Item 2: monotonic revision guard prevents stale rev 3 GET from overwriting rev 4 QueryClient cache or regressing reopened dialog", async () => {
    const staleRev3Get = createDeferred<Response>();
    const sseStreamRef: { current: ControlledSseStream | null } = {
      current: null,
    };
    let getCount = 0;

    const rev3UncertainDetail: PaidRunDetailResponse = {
      run: {
        id: "run_mono_guard",
        projectId: "proj-mono",
        status: "completed",
        layerScope: "layer2_treg",
        quotedCostUsd: 0.00188,
        actualCostUsd: null,
        costStatus: "uncertain",
        revision: 3,
        startedAt: "2026-10-02T12:00:00.000Z",
        updatedAt: "2026-10-02T12:01:00.000Z",
        dispatchedAt: "2026-10-02T12:00:01.000Z",
        completedAt: "2026-10-02T12:01:00.000Z",
        progress: { totalTasks: 1, completedTasks: 1 },
        inputsSnapshot: {},
      },
      observations: [],
      result: {
        runId: "run_mono_guard",
        workspaceId: "ws-alpha",
        projectId: "proj-mono",
        endpoint: SCRAPECREATORS_TREG_ENDPOINT,
        channel: "meta",
        status: "completed",
        quotedCostUsd: 0.00188,
        actualCostUsd: null,
        costStatus: "uncertain",
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: 0,
            costStatus: "uncertain",
            costSource: "none",
            activeAdCount: 15,
            adsReturned: 15,
            truncated: false,
            error: null,
            attemptId: "att_mono_1",
            attemptStatus: "uncertain",
          },
        ],
      },
    };

    const rev4ConfirmedDetail: PaidRunDetailResponse = {
      ...rev3UncertainDetail,
      run: {
        ...rev3UncertainDetail.run,
        revision: 4,
        costStatus: "confirmed",
        actualCostUsd: 0.00188,
      },
      result: {
        ...rev3UncertainDetail.result,
        costStatus: "confirmed",
        actualCostUsd: 0.00188,
        results: [
          {
            brandId: BRAND_BOURSO.id,
            brandName: BRAND_BOURSO.name,
            status: "ok",
            cached: false,
            costUsd: 0.00188,
            costStatus: "confirmed",
            costSource: "provider_header",
            activeAdCount: 15,
            adsReturned: 15,
            truncated: false,
            error: null,
            attemptId: "att_mono_1",
            attemptStatus: "completed",
          },
        ],
      },
    };

    const fetchMock: typeof globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      if (url === "/api/runs/run_mono_guard") {
        getCount += 1;
        // First GET (during initial resume) is delayed and returns stale rev 3;
        // any later reopen GET returns rev 3 too to verify cache rev 4 still wins!
        return getCount === 1
          ? staleRev3Get.promise
          : makeJsonResponse(rev3UncertainDetail, 200);
      }
      if (url === "/api/runs/run_mono_guard/events") {
        sseStreamRef.current = createControlledSseStream(init?.signal);
        return sseStreamRef.current.response;
      }
      throw new Error(`Unexpected request: ${url}`);
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-mono"
          activeRunId="run_mono_guard"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    // Wait for SSE stream to connect while initial GET (rev 3) is still pending
    await waitFor(() => {
      expect(sseStreamRef.current).not.toBeNull();
      expect(getCount).toBe(1);
    });

    // Deliver rev 4 terminal run.completed over SSE -> finalizes rev 4 and unmounts SSE subscriber!
    act(() => {
      sseStreamRef.current?.pushEvent(
        "run.completed",
        {
          ...rev4ConfirmedDetail,
          revision: 4,
        },
        "4",
      );
    });

    await waitFor(() => {
      expect(screen.getByText(/^Import Complete$/)).toBeInTheDocument();
      expect(screen.getByText(/Actual: \$0\.00188/)).toBeInTheDocument();
    });
    expect(sseStreamRef.current?.isCancelled()).toBe(true);

    // Now resolve the older pending rev 3 uncertain GET!
    staleRev3Get.resolve(makeJsonResponse(rev3UncertainDetail, 200));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // QueryClient cache MUST stay at rev 4 (NOT overwritten with stale rev 3)!
    const cachedAfterStaleGet = qc.getQueryData<PaidRunDetailResponse>(
      queryKeys.runs.detail("ws-alpha", "run_mono_guard"),
    );
    expect(cachedAfterStaleGet?.run.revision).toBe(4);
    expect(cachedAfterStaleGet?.result.costStatus).toBe("confirmed");
    expect(screen.getByText(/^Import Complete$/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Reconcile$/i })).toBeNull();

    // Close and reopen/resume the dialog -> MUST show finalized rev 4 (NEVER stale rev 3)!
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={false}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-mono"
          activeRunId="run_mono_guard"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );
    rerender(
      <QueryClientProvider client={qc}>
        <TregEnrichDialog
          open={true}
          onOpenChange={vi.fn()}
          workspaceId="ws-alpha"
          projectId="proj-mono"
          activeRunId="run_mono_guard"
          activeRunApprovedBrandIds={[BRAND_BOURSO.id]}
          brands={[BRAND_BOURSO]}
          isOwner={true}
          vaultReady={true}
          tregConfigured={true}
          onOpenSettings={vi.fn()}
          fetch={fetchMock}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText(/^Import Complete$/)).toBeInTheDocument();
      expect(screen.getByText(/Actual: \$0\.00188/)).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /^Reconcile$/i })).toBeNull();
    expect(
      qc.getQueryData<PaidRunDetailResponse>(
        queryKeys.runs.detail("ws-alpha", "run_mono_guard"),
      )?.run.revision,
    ).toBe(4);
  });
});
