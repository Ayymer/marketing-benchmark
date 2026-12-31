import type {
  BrandInput,
  BrandTrendPoint,
  CapabilityMatrix,
  FolderSummary,
  HomepageMessagingDiff,
  ManualCaptureRecord,
  ObservationRecord,
  PresetDefinition,
  ProjectSummary,
  VaultStatusResponse,
} from "@perca/core/shared";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NotraButton,
  NotraEmpty,
  NotraFramedTable,
  NotraProgress,
  NotraSeparator,
  NotraSkeleton,
  NotraSpinner,
  NotraStatusBadge,
} from "../components/notra/primitives";
import {
  asCommsMarTech,
  asCompanyIdentity,
  asHomepageMessaging,
  asMobileApp,
  asOffersPricing,
  asPaidAds,
  getPaidAdsDisplaySummary,
} from "../components/workspace/brand-tabs/adapters";
import { ManualCaptureSlotCard } from "../components/workspace/brand-tabs/manual-capture-slot";
import {
  PlannedFeatureCard,
  SafeExternalLink,
} from "../components/workspace/brand-tabs/shared";
import { CapabilityMatrixView } from "../components/workspace/capability-matrix";
import { MessagingDiffView } from "../components/workspace/messaging-diff-view";
import {
  normalizePriceChartMetricKey,
  ProjectPriceChart,
  resetPendingPriceChartWritesForTest,
} from "../components/workspace/project-price-chart";
import { SidebarTree } from "../components/workspace/sidebar-tree";
import {
  BrandEvolutionChart,
  ProjectTrendsPreview,
} from "../components/workspace/trend-charts";
import { setActiveWorkspaceId } from "../lib/api-client";

const SAMPLE_BRAND: BrandInput = {
  id: "brand-1",
  domain: "boursobank.com",
  name: "BoursoBank",
  aliases: ["Boursorama"],
  position: 0,
  overrides: {
    entryUrl: "https://www.boursobank.com/banque-en-ligne",
    legalEntityId: "351058151",
  },
};

function makeObservation(
  overrides: Partial<ObservationRecord>,
): ObservationRecord {
  return {
    id: "obs-1",
    runId: "run-1",
    projectId: "proj-1",
    brandId: "brand-1",
    capability: "homepage_messaging",
    provider: "direct_public_html",
    endpoint: "https://www.boursobank.com/",
    status: "ok",
    fetchedAt: "2026-10-01T10:00:00.000Z",
    schemaVersion: "1.0.0",
    typedValue: {
      sourceUrl: "https://www.boursobank.com/",
      finalUrl: "https://www.boursobank.com/",
      httpStatus: 200,
      title: "BoursoBank — La banque la moins chère",
      h1Claims: ["La banque la moins chère depuis 17 ans"],
      topCtas: [{ text: "Ouvrir un compte", href: "/ouvrir" }],
      promoSnippets: ["Jusqu'à 150€ offerts"],
    },
    links: [{ label: "Homepage", url: "https://www.boursobank.com/" }],
    evidence: {
      sourceUrl: "https://www.boursobank.com/",
      finalUrl: "https://www.boursobank.com/",
      httpStatus: 200,
    },
    costUsd: 0,
    cached: false,
    latencyMs: 120,
    warnings: [],
    error: null,
    ...overrides,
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

describe("Notra Primitives (@base-ui/react ^1.0.0)", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders NotraProgress with clamped value, label, and Base UI progressbar role", () => {
    render(
      <NotraProgress
        value={142}
        label="Capturing Layer 1"
        detail="5 / 5 brands"
        variant="warning"
      />,
    );

    const progressbar = screen.getByRole("progressbar");
    expect(progressbar).toHaveAttribute("aria-valuenow", "100");
    expect(screen.getByText("Capturing Layer 1")).toBeInTheDocument();
    expect(screen.getByText("5 / 5 brands")).toBeInTheDocument();
  });

  it("renders NotraSeparator with Base UI separator role and orientation", () => {
    render(
      <NotraSeparator
        orientation="vertical"
        variant="dashed"
        data-testid="sep"
      />,
    );

    const separator = screen.getByRole("separator");
    expect(separator).toHaveAttribute("aria-orientation", "vertical");
    expect(separator).toHaveAttribute("data-orientation", "vertical");
  });

  it("renders NotraStatusBadge, NotraFramedTable, NotraButton, NotraSpinner, NotraSkeleton, and NotraEmpty", () => {
    const onClick = vi.fn();
    render(
      <div>
        <NotraSpinner data-testid="spinner" tone="primary" />
        <NotraSkeleton data-testid="skeleton" radius="lg" tone="subtle" />
        <NotraStatusBadge status="ok" label="Available" />
        <NotraFramedTable>
          <table>
            <tbody>
              <tr>
                <td>Cell A</td>
              </tr>
            </tbody>
          </table>
        </NotraFramedTable>
        <NotraButton variant="primary" size="sm" onClick={onClick}>
          Run Scan
        </NotraButton>
        <NotraEmpty title="Nothing yet" description="Start a benchmark." />
      </div>,
    );

    expect(screen.getByTestId("spinner")).toHaveAttribute(
      "data-slot",
      "spinner",
    );
    expect(screen.getByTestId("skeleton")).toHaveAttribute(
      "data-slot",
      "skeleton",
    );
    expect(screen.getByText("Available")).toBeInTheDocument();
    expect(screen.getByText("Cell A")).toBeInTheDocument();
    expect(screen.getByText("Nothing yet")).toBeInTheDocument();

    const button = screen.getByRole("button", { name: "Run Scan" });
    expect(button).toHaveAttribute("type", "button");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("SidebarTree", () => {
  afterEach(() => {
    cleanup();
  });

  const folders: FolderSummary[] = [
    {
      id: "folder-1",
      workspaceId: "ws-1",
      name: "Retail Banking",
      position: 0,
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  ];

  const projects: ProjectSummary[] = [
    {
      id: "proj-1",
      workspaceId: "ws-1",
      folderId: "folder-1",
      name: "FR Online Banks",
      description: "French neobank benchmark",
      country: "FR",
      presetId: null,
      brandCount: 1,
      brands: [
        {
          id: "brand-1",
          domain: "boursobank.com",
          name: "BoursoBank",
          position: 0,
          entryUrl: "https://www.boursobank.com/",
        },
      ],
      runCount: 2,
      lastRunAt: "2026-10-02T00:00:00.000Z",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
    },
  ];

  const presets: PresetDefinition[] = [
    {
      id: "fr-banking",
      label: "FR Banking Demo",
      description: "Demo",
      country: "FR",
      brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
    },
  ];

  const vaultStatus: VaultStatusResponse = {
    workspaceId: "ws-1",
    vaultReady: true,
    keySource: "env",
    keyError: null,
    keyErrorCode: null,
    setupInstructions: "",
    secrets: [
      {
        id: "sec-1",
        workspaceId: "ws-1",
        secretKey: "treg_api_token",
        provider: "treg",
        keyVersion: 1,
        configured: true,
        hintLast4: "1234",
        fingerprintPrefix: "abcd",
        lastVerifiedAt: null,
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
    ],
  };

  it("renders folders, projects, brands, and fires CRUD/navigation callbacks for owners", async () => {
    const onSelectProject = vi.fn();
    const onSelectBrand = vi.fn();
    const onCreateProject = vi.fn();
    const onCreateFolder = vi.fn().mockResolvedValue(undefined);
    const onDeleteProject = vi.fn();
    const onOpenSettings = vi.fn();

    render(
      <SidebarTree
        folders={folders}
        projects={projects}
        presets={presets}
        activeProjectId="proj-1"
        activeBrandId={null}
        loadingPreset={false}
        vaultStatus={vaultStatus}
        devMode={false}
        canWrite={true}
        isOwner={true}
        onSelectProject={onSelectProject}
        onSelectBrand={onSelectBrand}
        onCreateProject={onCreateProject}
        onLoadPreset={vi.fn()}
        onDeleteProject={onDeleteProject}
        onAssignProjectFolder={vi.fn().mockResolvedValue(undefined)}
        onCreateFolder={onCreateFolder}
        onRenameFolder={vi.fn().mockResolvedValue(undefined)}
        onDeleteFolder={vi.fn().mockResolvedValue(undefined)}
        onOpenSettings={onOpenSettings}
      />,
    );

    expect(
      screen.getByRole("button", { name: /^Retail Banking \(1\)$/i }),
    ).toBeInTheDocument();
    expect(screen.getByText("Connected")).toBeInTheDocument();

    fireEvent.click(screen.getByText("FR Online Banks"));
    expect(onSelectProject).toHaveBeenCalledWith("proj-1");

    fireEvent.click(screen.getByText("BoursoBank"));
    expect(onSelectBrand).toHaveBeenCalledWith("proj-1", "brand-1");

    fireEvent.click(screen.getByRole("button", { name: /^New Project$/i }));
    expect(onCreateProject).toHaveBeenCalledWith(null);

    fireEvent.click(screen.getByRole("button", { name: /New Folder/i }));
    const folderInput = screen.getByPlaceholderText(/Folder name/i);
    fireEvent.change(folderInput, { target: { value: "Insurtech" } });
    fireEvent.click(screen.getByRole("button", { name: "Save folder" }));
    await waitFor(() => {
      expect(onCreateFolder).toHaveBeenCalledWith("Insurtech");
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Delete FR Online Banks/i }),
    );
    expect(onDeleteProject).toHaveBeenCalledWith("proj-1");

    fireEvent.click(screen.getByRole("button", { name: /Settings/i }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("P1-Sec.1: defaults to deny and gates vault status + onOpenSettings on explicit ownership", () => {
    const onOpenSettings = vi.fn();
    const onOpenGeneralSettings = vi.fn();

    // Omitted canWrite/isOwner must default to deny even with a populated vaultStatus fixture.
    const { rerender } = render(
      <SidebarTree
        folders={folders}
        projects={projects}
        presets={presets}
        activeProjectId="proj-1"
        activeBrandId={null}
        loadingPreset={false}
        vaultStatus={vaultStatus}
        devMode={false}
        onSelectProject={vi.fn()}
        onSelectBrand={vi.fn()}
        onCreateProject={vi.fn()}
        onLoadPreset={vi.fn()}
        onDeleteProject={vi.fn()}
        onAssignProjectFolder={vi.fn().mockResolvedValue(undefined)}
        onCreateFolder={vi.fn().mockResolvedValue(undefined)}
        onRenameFolder={vi.fn().mockResolvedValue(undefined)}
        onDeleteFolder={vi.fn().mockResolvedValue(undefined)}
        onOpenSettings={onOpenSettings}
      />,
    );

    expect(screen.queryByRole("button", { name: /^New Project$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /New Folder/i })).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Delete FR Online Banks/i }),
    ).toBeNull();
    expect(screen.queryByText("Connected")).toBeNull();
    expect(screen.queryByRole("button", { name: /Settings/i })).toBeNull();
    expect(screen.getByText("Owner only")).toBeInTheDocument();
    expect(onOpenSettings).not.toHaveBeenCalled();

    // Non-owner with optional general settings callback gets general settings, never vault status or onOpenSettings.
    rerender(
      <SidebarTree
        folders={folders}
        projects={projects}
        presets={presets}
        activeProjectId="proj-1"
        activeBrandId={null}
        loadingPreset={false}
        vaultStatus={vaultStatus}
        devMode={false}
        canWrite={false}
        isOwner={false}
        onSelectProject={vi.fn()}
        onSelectBrand={vi.fn()}
        onCreateProject={vi.fn()}
        onLoadPreset={vi.fn()}
        onDeleteProject={vi.fn()}
        onAssignProjectFolder={vi.fn().mockResolvedValue(undefined)}
        onCreateFolder={vi.fn().mockResolvedValue(undefined)}
        onRenameFolder={vi.fn().mockResolvedValue(undefined)}
        onDeleteFolder={vi.fn().mockResolvedValue(undefined)}
        onOpenSettings={onOpenSettings}
        onOpenGeneralSettings={onOpenGeneralSettings}
      />,
    );

    expect(screen.queryByText("Connected")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: /Workspace Settings/i }),
    );
    expect(onOpenGeneralSettings).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).not.toHaveBeenCalled();
  });
});

describe("CapabilityMatrixView & MessagingDiffView", () => {
  afterEach(() => {
    cleanup();
  });

  it("renders CapabilityMatrixView cells and triggers brand selection and dossier drawer", () => {
    const obs = makeObservation({});
    const matrix: CapabilityMatrix = {
      capabilities: ["homepage_messaging"],
      brands: [SAMPLE_BRAND],
      cells: {
        homepage_messaging: {
          "brand-1": {
            brandId: "brand-1",
            capability: "homepage_messaging",
            observations: [obs],
            primaryStatus: "ok",
            providers: ["direct_public_html"],
            totalCostUsd: 0,
          },
        },
      },
    };
    const onSelectBrand = vi.fn();
    const onOpenDossier = vi.fn();

    render(
      <CapabilityMatrixView
        matrix={matrix}
        onSelectBrand={onSelectBrand}
        onOpenDossier={onOpenDossier}
        hasRuns={true}
        onRunRefresh={vi.fn()}
        isRunning={false}
      />,
    );

    expect(
      screen.getByText("La banque la moins chère depuis 17 ans"),
    ).toBeInTheDocument();
    expect(screen.getByText("Available")).toBeInTheDocument();

    fireEvent.click(screen.getByText("La banque la moins chère depuis 17 ans"));
    expect(onSelectBrand).toHaveBeenCalledWith(
      SAMPLE_BRAND,
      "homepage_messaging",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open dossier for BoursoBank" }),
    );
    expect(onOpenDossier).toHaveBeenCalledWith(SAMPLE_BRAND);
  });

  it("P0.6: surfaces uncertain billing in normal mode even behind link_only and on status='ok'", () => {
    const linkOnlyObs = makeObservation({
      id: "obs-link",
      capability: "paid_ads",
      provider: "eu_dsa_links",
      status: "link_only",
      typedValue: { mode: "link_only" },
    });
    const failedUncertainObs = makeObservation({
      id: "obs-failed-uncertain",
      capability: "paid_ads",
      provider: "treg_google_ads",
      status: "error",
      typedValue: {
        mode: "advertiser_snapshot",
        channel: "google_youtube",
        targetIdentifier: "boursobank.com",
        costStatus: "uncertain",
      },
    });
    const okUncertainObs = makeObservation({
      id: "obs-ok-uncertain",
      capability: "paid_ads",
      provider: "treg_google_ads",
      status: "ok",
      typedValue: {
        mode: "advertiser_snapshot",
        channel: "google_youtube",
        targetIdentifier: "boursobank.com",
        activeAdCount: 24,
        costStatus: "uncertain",
      },
    });

    const matrix: CapabilityMatrix = {
      capabilities: ["paid_ads"],
      brands: [SAMPLE_BRAND],
      cells: {
        paid_ads: {
          "brand-1": {
            brandId: "brand-1",
            capability: "paid_ads",
            // Service sorts link_only ahead of error
            observations: [linkOnlyObs, failedUncertainObs, okUncertainObs],
            primaryStatus: "link_only",
            providers: ["eu_dsa_links", "treg_google_ads"],
            totalCostUsd: 0,
          },
        },
      },
    };

    render(
      <CapabilityMatrixView
        matrix={matrix}
        onSelectBrand={vi.fn()}
        hasRuns={true}
        onRunRefresh={vi.fn()}
        isRunning={false}
        devMode={false}
      />,
    );

    expect(
      screen.getAllByText("Billing pending check").length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.getByText(/24 active Google \/ YouTube ads/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Google Ads Transparency import incomplete \(billing pending confirmation\)/i,
      ),
    ).toBeInTheDocument();
    // Should NOT assume every uncertain outcome was a timeout
    expect(screen.queryByText(/timed out/i)).toBeNull();
  });

  it("renders MessagingDiffView additions, removals, and brand click", () => {
    const onOpenBrand = vi.fn();
    const diffs: HomepageMessagingDiff[] = [
      {
        brandId: "brand-1",
        brandName: "BoursoBank",
        domain: "boursobank.com",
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
        title: { before: "Old Title", after: "New Title", changed: true },
        metaDescription: null,
        h1Claims: {
          added: ["New Headline"],
          removed: ["Old Headline"],
          unchanged: [],
        },
        h2Claims: null,
        topCtas: null,
        promoSnippets: null,
        summary: "1 headline updated",
      },
    ];

    render(
      <MessagingDiffView
        diffs={diffs}
        beforeRunId="run-11111111"
        afterRunId="run-22222222"
        layer1RunCount={2}
        onRunSecond={vi.fn()}
        isRunning={false}
        onOpenBrand={onOpenBrand}
      />,
    );

    expect(screen.getByText("New Headline")).toBeInTheDocument();
    expect(screen.getByText("Old Headline")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "BoursoBank" }));
    expect(onOpenBrand).toHaveBeenCalledWith("brand-1");
  });
});

describe("ProjectPriceChart", () => {
  beforeEach(() => {
    setActiveWorkspaceId("ws-default");
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setActiveWorkspaceId(null);
    resetPendingPriceChartWritesForTest();
  });

  it("loads, edits, and deletes rows via apiFetchJson with X-Workspace-Id", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "card_fee",
                metricLabel: "Standard Card Fee",
                valueText: "€0/mo",
                notes: "1 tx/mo",
                sourceUrl: "https://www.boursobank.com/tarifs",
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ item: { id: "pc-1" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "card_fee",
                metricLabel: "Standard Card Fee",
                valueText: "€2/mo",
                notes: "1 tx/mo",
                sourceUrl: "https://www.boursobank.com/tarifs",
                updatedAt: "2026-10-02T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProjectPriceChart
        projectId="proj-1"
        workspaceId="ws-chart"
        brands={[SAMPLE_BRAND]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Standard Card Fee")).toBeInTheDocument();
    });

    const firstCallInit = fetchMock.mock.calls[0]?.[1];
    expect(new Headers(firstCallInit?.headers).get("X-Workspace-Id")).toBe(
      "ws-chart",
    );
    expect(firstCallInit?.credentials).toBe("include");

    fireEvent.click(screen.getByText("€0/mo"));
    const priceInput = screen.getByPlaceholderText(/€0\/mo/i);
    fireEvent.change(priceInput, { target: { value: "€2/mo" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Cell/i }));

    await waitFor(() => {
      expect(screen.getByText("€2/mo")).toBeInTheDocument();
    });

    const postCallInit = fetchMock.mock.calls[1]?.[1];
    expect(postCallInit?.method).toBe("POST");
    expect(new Headers(postCallInit?.headers).get("X-Workspace-Id")).toBe(
      "ws-chart",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Remove Standard Card Fee row" }),
    );
    await waitFor(() => {
      expect(screen.getByText(/No price chart rows yet/i)).toBeInTheDocument();
    });

    const deleteCallUrl = String(fetchMock.mock.calls[3]?.[0]);
    const deleteCallInit = fetchMock.mock.calls[3]?.[1];
    expect(deleteCallUrl).toContain("metricKey=card_fee");
    expect(deleteCallInit?.method).toBe("DELETE");
    expect(new Headers(deleteCallInit?.headers).get("X-Workspace-Id")).toBe(
      "ws-chart",
    );
  });

  it("P0.1: resets rows on scope change and discards obsolete GET responses and failed loads", async () => {
    const getA = createDeferred<Response>();
    const getB = createDeferred<Response>();
    const getC = createDeferred<Response>();

    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockReturnValueOnce(getA.promise)
      .mockReturnValueOnce(getB.promise)
      .mockReturnValueOnce(getC.promise);
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <ProjectPriceChart
        projectId="proj-A"
        workspaceId="ws-A"
        brands={[SAMPLE_BRAND]}
      />,
    );

    // Switch to B before A resolves
    rerender(
      <ProjectPriceChart
        projectId="proj-B"
        workspaceId="ws-B"
        brands={[SAMPLE_BRAND]}
      />,
    );

    // Resolve B first
    getB.resolve(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "b-1",
              projectId: "proj-B",
              brandId: "brand-1",
              metricKey: "b_only",
              metricLabel: "Workspace B Metric",
              valueText: "€5",
              notes: "",
              sourceUrl: null,
              updatedAt: "2026-10-01T00:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("Workspace B Metric")).toBeInTheDocument();
    });

    // Now resolve stale A response: MUST NOT overwrite B's table!
    getA.resolve(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "a-1",
              projectId: "proj-A",
              brandId: "brand-1",
              metricKey: "a_only",
              metricLabel: "Workspace A Secret Metric",
              valueText: "€99",
              notes: "",
              sourceUrl: null,
              updatedAt: "2026-10-01T00:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText("Workspace A Secret Metric")).toBeNull();
    expect(screen.getByText("Workspace B Metric")).toBeInTheDocument();

    // Switch to C and fail C's GET: MUST NOT retain B's items!
    rerender(
      <ProjectPriceChart
        projectId="proj-C"
        workspaceId="ws-C"
        brands={[SAMPLE_BRAND]}
      />,
    );

    getC.resolve(
      new Response(JSON.stringify({ error: "Forbidden", code: "FORBIDDEN" }), {
        status: 403,
        headers: { "content-type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByText("Forbidden")).toBeInTheDocument();
    });
    expect(screen.queryByText("Workspace B Metric")).toBeNull();
  });

  it("P0.4 & R2-P0.1: uses atomic create_metric_row, enforces idempotent 64-char metric keys, and surfaces 409 conflicts", async () => {
    const sixtyThreeAs = "a".repeat(63);
    expect(normalizePriceChartMetricKey(`${sixtyThreeAs} b`)).toBe(
      sixtyThreeAs,
    );
    expect(
      normalizePriceChartMetricKey(
        normalizePriceChartMetricKey(`${sixtyThreeAs} b`),
      ),
    ).toBe(sixtyThreeAs);

    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "account_fee",
                metricLabel: "Account fee",
                valueText: "€0/mo",
                notes: "No conditions",
                sourceUrl: "https://www.boursobank.com/tarifs",
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'Metric "Overdraft fee" already exists.',
            code: "METRIC_KEY_CONFLICT",
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "account_fee",
                metricLabel: "Account fee",
                valueText: "€0/mo",
                notes: "No conditions",
                sourceUrl: "https://www.boursobank.com/tarifs",
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
              {
                id: "pc-2",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "overdraft_fee",
                metricLabel: "Overdraft Fee",
                valueText: "€8/op",
                notes: "Concurrent",
                sourceUrl: null,
                updatedAt: "2026-10-02T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProjectPriceChart
        projectId="proj-1"
        workspaceId="ws-1"
        brands={[SAMPLE_BRAND]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Account fee")).toBeInTheDocument();
    });

    const input = screen.getByPlaceholderText(/Add custom row/i);
    fireEvent.change(input, { target: { value: "  ACCOUNT  FEE! " } });
    fireEvent.click(screen.getByRole("button", { name: /Add Custom Metric/i }));
    expect(screen.getByText(/already exists/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: "Overdraft fee" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Custom Metric/i }));
    await waitFor(() => {
      expect(screen.getByText("€8/op")).toBeInTheDocument();
    });
    expect(screen.getByText(/already exists/i)).toBeInTheDocument();

    const postCall = fetchMock.mock.calls.find(
      (c) => (c[1]?.method ?? "GET") === "POST",
    );
    expect(postCall).toBeDefined();
    const postBody = JSON.parse(String(postCall?.[1]?.body));
    expect(postBody.action).toBe("create_metric_row");
    expect(postBody.valueText).toBeUndefined();
  });

  it("R2-P0.2 & R2-P0.3: disables seed/add while loading and invalidates A->B->A revisit mutation completions", async () => {
    const getA1 = createDeferred<Response>();
    const seedA1 = createDeferred<Response>();
    const getB = createDeferred<Response>();
    const getA2 = createDeferred<Response>();

    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockReturnValueOnce(getA1.promise)
      .mockReturnValueOnce(seedA1.promise)
      .mockReturnValueOnce(getB.promise)
      .mockReturnValueOnce(getA2.promise);
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <ProjectPriceChart
        projectId="proj-A"
        workspaceId="ws-A"
        brands={[SAMPLE_BRAND]}
      />,
    );

    expect(
      screen.getByRole("button", { name: /Add Banking Fee Rows/i }),
    ).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText(/Add custom row/i), {
      target: { value: "New Metric" },
    });
    expect(
      screen.getByRole("button", { name: /Add Custom Metric/i }),
    ).toBeDisabled();

    getA1.resolve(
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await waitFor(() => {
      expect(
        screen.getAllByRole("button", { name: /Add Banking Fee Rows/i })[0],
      ).not.toBeDisabled();
    });

    const seedBtn = screen.getAllByRole("button", {
      name: /Add Banking Fee Rows/i,
    })[0];
    if (seedBtn) fireEvent.click(seedBtn);

    // Wait until the seed POST is genuinely in flight before switching A -> B -> A
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    rerender(
      <ProjectPriceChart
        projectId="proj-B"
        workspaceId="ws-B"
        brands={[SAMPLE_BRAND]}
      />,
    );
    getB.resolve(
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    rerender(
      <ProjectPriceChart
        projectId="proj-A"
        workspaceId="ws-A"
        brands={[SAMPLE_BRAND]}
      />,
    );

    // Resolve stale seed from A1 first: its response MUST be ignored by lifetime,
    // and only then does returning A2's GET proceed to load Fresh A2 Metric.
    seedA1.resolve(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "stale-seed-a1",
              projectId: "proj-A",
              brandId: "brand-1",
              metricKey: "stale_seed",
              metricLabel: "Stale A1 Seed Row",
              valueText: "",
              notes: "",
              sourceUrl: null,
              updatedAt: "2026-10-01T00:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    getA2.resolve(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "fresh-a2",
              projectId: "proj-A",
              brandId: "brand-1",
              metricKey: "fresh_metric",
              metricLabel: "Fresh A2 Metric",
              valueText: "€12",
              notes: "",
              sourceUrl: null,
              updatedAt: "2026-10-05T00:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("Fresh A2 Metric")).toBeInTheDocument();
    });
    expect(screen.queryByText("Stale A1 Seed Row")).toBeNull();
  });

  it("R2-P0.5 & R2-P0.6: preserves edits made during a pending save and keeps row removed if refresh fails after DELETE", async () => {
    const saveDeferred = createDeferred<Response>();
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_1",
                metricLabel: "Fee One",
                valueText: "€1",
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockReturnValueOnce(saveDeferred.promise)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_1",
                metricLabel: "Fee One",
                valueText: "€10",
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-02T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Temporary outage" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProjectPriceChart
        projectId="proj-1"
        workspaceId="ws-1"
        brands={[SAMPLE_BRAND]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Fee One")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByText("€1"));
    const priceInput = screen.getByPlaceholderText(/€0\/mo/i);
    fireEvent.change(priceInput, { target: { value: "€10" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Cell/i }));

    fireEvent.change(priceInput, { target: { value: "€15-newer-edit" } });

    saveDeferred.resolve(
      new Response(JSON.stringify({ item: { id: "pc-1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByText("€10")).toBeInTheDocument();
    });
    expect(screen.getByDisplayValue("€15-newer-edit")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Remove Fee One row" }));
    await waitFor(() => {
      expect(
        screen.getByText(/Row deleted, but refresh failed/i),
      ).toBeInTheDocument();
    });
    expect(screen.queryByText("Fee One")).toBeNull();
    expect(screen.queryByRole("button", { name: /Save Cell/i })).toBeNull();
  });

  it("R4-P0.1: detects collision against legacy persisted 63-char + trailing '_' metric key", async () => {
    const legacyKey = `${"a".repeat(63)}_`;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          items: [
            {
              id: "pc-legacy",
              projectId: "proj-1",
              brandId: "brand-1",
              metricKey: legacyKey,
              metricLabel: `${"a".repeat(63)} b`,
              valueText: "€42",
              notes: "Legacy row",
              sourceUrl: "https://example.com/legacy",
              updatedAt: "2026-10-01T00:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProjectPriceChart
        projectId="proj-1"
        workspaceId="ws-1"
        brands={[SAMPLE_BRAND]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("€42")).toBeInTheDocument();
    });

    // Adding canonical 63-char spelling collides with legacy 64-char trailing-'_' row -> 0 POSTs
    fireEvent.change(screen.getByPlaceholderText(/Add custom row/i), {
      target: { value: "a".repeat(63) },
    });
    fireEvent.click(screen.getByRole("button", { name: /Add Custom Metric/i }));
    expect(screen.getByText(/already exists/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("R4-P0.2: returning A -> B -> A while DELETE is in flight waits for DELETE before issuing returning GET", async () => {
    const deleteADeferred = createDeferred<Response>();
    let aGetCount = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/proj-A/") && method === "DELETE") {
        return deleteADeferred.promise;
      }
      if (url.includes("/proj-B/")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      // First GET for proj-A returns the row; second GET (after DELETE settles) returns []
      aGetCount += 1;
      return new Response(
        JSON.stringify({
          items:
            aGetCount === 1
              ? [
                  {
                    id: "pc-a1",
                    projectId: "proj-A",
                    brandId: "brand-1",
                    metricKey: "card_fee",
                    metricLabel: "Card Fee",
                    valueText: "€5",
                    notes: "",
                    sourceUrl: null,
                    updatedAt: "2026-10-01T00:00:00.000Z",
                  },
                ]
              : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const { rerender } = render(
      <ProjectPriceChart
        projectId="proj-A"
        workspaceId="ws-A"
        brands={[SAMPLE_BRAND]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Card Fee")).toBeInTheDocument();
    });

    // Start DELETE in A (in flight)
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Card Fee row" }),
    );
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          (c) => String(c[0]).includes("/proj-A/") && c[1]?.method === "DELETE",
        ),
      ).toBe(true);
    });

    // Switch A -> B -> A BEFORE DELETE commits
    rerender(
      <ProjectPriceChart
        projectId="proj-B"
        workspaceId="ws-B"
        brands={[SAMPLE_BRAND]}
      />,
    );
    rerender(
      <ProjectPriceChart
        projectId="proj-A"
        workspaceId="ws-A"
        brands={[SAMPLE_BRAND]}
      />,
    );

    // Returning GET for A must NOT have fired yet while DELETE is pending
    await act(async () => {
      await Promise.resolve();
    });
    const aGetsBeforeDeleteResolves = fetchMock.mock.calls.filter(
      (c) =>
        String(c[0]).includes("/proj-A/") && (c[1]?.method ?? "GET") === "GET",
    );
    expect(aGetsBeforeDeleteResolves).toHaveLength(1);

    // Now resolve DELETE -> returning GET runs and sees post-delete empty list
    deleteADeferred.resolve(
      new Response(JSON.stringify({ deleted: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByText(/No price chart rows yet/i)).toBeInTheDocument();
    });
    expect(screen.queryByText("Card Fee")).toBeNull();
  });

  it("R4-P0.3 & R4-P0.4: merges saved item locally before refresh, disables same cell during POST, and disables custom metric input during create", async () => {
    const savePostDeferred = createDeferred<Response>();
    const refreshAfterSaveDeferred = createDeferred<Response>();
    const createPostDeferred = createDeferred<Response>();

    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      // Initial GET
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_1",
                metricLabel: "Fee One",
                valueText: "€1",
                notes: "old note",
                sourceUrl: null,
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
              {
                id: "pc-2",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_2",
                metricLabel: "Fee Two",
                valueText: "€2",
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      // Delayed save POST for fee_1
      .mockReturnValueOnce(savePostDeferred.promise)
      // Delayed/failing refresh GET after save
      .mockReturnValueOnce(refreshAfterSaveDeferred.promise)
      // Delayed create_metric_row POST
      .mockReturnValueOnce(createPostDeferred.promise)
      // Refresh GET after create
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProjectPriceChart
        projectId="proj-1"
        workspaceId="ws-1"
        brands={[SAMPLE_BRAND]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("€1")).toBeInTheDocument();
    });

    // Open fee_1 and submit save
    fireEvent.click(screen.getByText("€1"));
    fireEvent.change(screen.getByPlaceholderText(/€0\/mo/i), {
      target: { value: "€10" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Cell/i }));

    // While save POST is in flight, fee_1 cell button is disabled, while fee_2 remains clickable
    expect(screen.getByText("€1").closest("button")).toBeDisabled();
    expect(screen.getByText("€2").closest("button")).not.toBeDisabled();

    // Resolve save POST (refresh GET is still pending!)
    savePostDeferred.resolve(
      new Response(
        JSON.stringify({
          item: {
            id: "pc-1",
            projectId: "proj-1",
            brandId: "brand-1",
            metricKey: "fee_1",
            metricLabel: "Fee One",
            valueText: "€10",
            notes: "old note",
            sourceUrl: null,
            updatedAt: "2026-10-02T00:00:00.000Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    // Even before refresh GET resolves, confirmed value €10 is merged locally!
    await waitFor(() => {
      expect(screen.getByText("€10")).toBeInTheDocument();
    });

    // Reopening fee_1 while refresh GET is still pending initializes from confirmed "€10", NOT stale "€1"
    fireEvent.click(screen.getByText("€10"));
    expect(screen.getByDisplayValue("€10")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Cancel/i }));

    // Fail the refresh GET -> confirmed "€10" stays intact
    refreshAfterSaveDeferred.resolve(
      new Response(JSON.stringify({ error: "Flaky refresh" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText("€10")).toBeInTheDocument();

    // R4-P0.4: Custom metric input is disabled while create_metric_row POST is pending
    const customInput = screen.getByPlaceholderText(/Add custom row/i);
    fireEvent.change(customInput, { target: { value: "Wire Transfer" } });
    fireEvent.click(screen.getByRole("button", { name: /Add Custom Metric/i }));
    expect(customInput).toBeDisabled();

    createPostDeferred.resolve(
      new Response(
        JSON.stringify({
          item: {
            id: "pc-wire",
            projectId: "proj-1",
            brandId: "brand-1",
            metricKey: "wire_transfer",
            metricLabel: "Wire Transfer",
            valueText: "",
            notes: "",
            sourceUrl: null,
            updatedAt: "2026-10-02T00:00:00.000Z",
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      ),
    );

    await waitFor(() => {
      expect(customInput).not.toBeDisabled();
      expect(customInput).toHaveValue("");
    });
  });

  it("R4-Final: unifies 2-brand legacy K_ rows, disables Remove during cell save, handles {deleted:false}, and survives unmount/remount", async () => {
    const brandB: BrandInput = {
      id: "brand-2",
      domain: "revolut.com",
      name: "Revolut",
      aliases: [],
      position: 1,
      overrides: {},
    };
    const canonicalKey = "c".repeat(63);
    const legacyKey = `${canonicalKey}_`;
    const saveADeferred = createDeferred<Response>();

    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      // Initial GET: both Brand A and Brand B on legacy K_
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "row-a",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: legacyKey,
                metricLabel: "Legacy Long Metric",
                valueText: "€5",
                notes: "A note",
                sourceUrl: "https://example.com/a",
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
              {
                id: "row-b",
                projectId: "proj-1",
                brandId: "brand-2",
                metricKey: legacyKey,
                metricLabel: "Legacy Long Metric",
                valueText: "€12",
                notes: "B note",
                sourceUrl: "https://example.com/b",
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      // Deferred save POST for Brand A (returns reconciled canonical key K)
      .mockReturnValueOnce(saveADeferred.promise)
      // Refresh GET after Brand A save (even if B were still K_, canonical grouping keeps 1 unified row)
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "row-a",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: canonicalKey,
                metricLabel: "Legacy Long Metric",
                valueText: "€7",
                notes: "A note",
                sourceUrl: "https://example.com/a",
                updatedAt: "2026-10-02T00:00:00.000Z",
              },
              {
                id: "row-b",
                projectId: "proj-1",
                brandId: "brand-2",
                metricKey: legacyKey,
                metricLabel: "Legacy Long Metric",
                valueText: "€12",
                notes: "B note",
                sourceUrl: "https://example.com/b",
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      // DELETE returning { deleted: false } -> MUST NOT hide row!
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ deleted: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      // Refresh GET after { deleted: false }
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "row-a",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: canonicalKey,
                metricLabel: "Legacy Long Metric",
                valueText: "€7",
                notes: "A note",
                sourceUrl: "https://example.com/a",
                updatedAt: "2026-10-02T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProjectPriceChart
        projectId="proj-1"
        workspaceId="ws-1"
        brands={[SAMPLE_BRAND, brandB]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("€5")).toBeInTheDocument();
      expect(screen.getByText("€12")).toBeInTheDocument();
    });

    // Save Brand A (deferred) -> Remove button on that row MUST be disabled while POST is pending
    fireEvent.click(screen.getByText("€5"));
    fireEvent.change(screen.getByPlaceholderText(/€0\/mo/i), {
      target: { value: "€7" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Cell/i }));

    expect(
      screen.getByRole("button", { name: "Remove Legacy Long Metric row" }),
    ).toBeDisabled();

    saveADeferred.resolve(
      new Response(
        JSON.stringify({
          item: {
            id: "row-a",
            projectId: "proj-1",
            brandId: "brand-1",
            metricKey: canonicalKey,
            metricLabel: "Legacy Long Metric",
            valueText: "€7",
            notes: "A note",
            sourceUrl: "https://example.com/a",
            updatedAt: "2026-10-02T00:00:00.000Z",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );

    await waitFor(() => {
      expect(screen.getByText("€7")).toBeInTheDocument();
    });

    // Still ONE unified row (not 2!), and clicking Brand B initializes with B's existing notes & sourceUrl
    expect(screen.getAllByText("Legacy Long Metric")).toHaveLength(1);
    fireEvent.click(screen.getByText("€12"));
    expect(screen.getByDisplayValue("B note")).toBeInTheDocument();
    expect(
      screen.getByDisplayValue("https://example.com/b"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Cancel/i }));

    // DELETE returning { deleted: false } surfaces an error and keeps the row visible
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Legacy Long Metric row" }),
    );
    await waitFor(() => {
      expect(screen.getByText(/Could not delete row/i)).toBeInTheDocument();
    });
    expect(screen.getByText("Legacy Long Metric")).toBeInTheDocument();
  });

  it("R4-Final: module-scoped pendingWritesByScope coordinates unmount -> B -> remount A while DELETE is in flight", async () => {
    const deleteADeferred = createDeferred<Response>();
    let aGetCalls = 0;

    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/proj-A/") && method === "DELETE") {
        return deleteADeferred.promise;
      }
      if (url.includes("/proj-B/")) {
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      aGetCalls += 1;
      return new Response(
        JSON.stringify({
          items:
            aGetCalls === 1
              ? [
                  {
                    id: "pc-u1",
                    projectId: "proj-A",
                    brandId: "brand-1",
                    metricKey: "card_fee",
                    metricLabel: "Card Fee",
                    valueText: "€5",
                    notes: "",
                    sourceUrl: null,
                    updatedAt: "2026-10-01T00:00:00.000Z",
                  },
                ]
              : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    // Mount instance 1 for A
    const firstA = render(
      <ProjectPriceChart
        projectId="proj-A"
        workspaceId="ws-A"
        brands={[SAMPLE_BRAND]}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText("Card Fee")).toBeInTheDocument();
    });

    // Start DELETE in A and unmount A before DELETE commits
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Card Fee row" }),
    );
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(
          (c) => String(c[0]).includes("/proj-A/") && c[1]?.method === "DELETE",
        ),
      ).toBe(true);
    });
    firstA.unmount();

    // Mount B, then unmount B
    const instB = render(
      <ProjectPriceChart
        projectId="proj-B"
        workspaceId="ws-B"
        brands={[SAMPLE_BRAND]}
      />,
    );
    await waitFor(() => {
      expect(screen.getByText(/No price chart rows yet/i)).toBeInTheDocument();
    });
    instB.unmount();

    // Remount a brand-new instance for A BEFORE DELETE resolves
    render(
      <ProjectPriceChart
        projectId="proj-A"
        workspaceId="ws-A"
        brands={[SAMPLE_BRAND]}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    // Fresh A MUST wait for A's in-flight DELETE before issuing its second GET!
    expect(aGetCalls).toBe(1);

    // Resolve DELETE -> fresh A now issues GET #2 and renders empty state (never pre-delete Card Fee)
    deleteADeferred.resolve(
      new Response(JSON.stringify({ deleted: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByText(/No price chart rows yet/i)).toBeInTheDocument();
    });
    expect(aGetCalls).toBe(2);
    expect(screen.queryByText("Card Fee")).toBeNull();
  });

  it("P0.5: delayed save for cell 1 preserves new draft for cell 2 and deleting a row closes its editor", async () => {
    const saveCell1Deferred = createDeferred<Response>();
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    fetchMock
      // Initial GET with 2 rows
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_1",
                metricLabel: "Fee One",
                valueText: "€1",
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
              {
                id: "pc-2",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_2",
                metricLabel: "Fee Two",
                valueText: "€2",
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      // Delayed POST for cell 1
      .mockReturnValueOnce(saveCell1Deferred.promise)
      // Refresh GET after cell 1 save
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_1",
                metricLabel: "Fee One",
                valueText: "€10",
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-02T00:00:00.000Z",
              },
              {
                id: "pc-2",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_2",
                metricLabel: "Fee Two",
                valueText: "€2",
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-01T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      )
      // DELETE for fee_2
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ deleted: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      // Refresh GET after delete
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pc-1",
                projectId: "proj-1",
                brandId: "brand-1",
                metricKey: "fee_1",
                metricLabel: "Fee One",
                valueText: "€10",
                notes: "",
                sourceUrl: null,
                updatedAt: "2026-10-02T00:00:00.000Z",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

    vi.stubGlobal("fetch", fetchMock);

    render(
      <ProjectPriceChart
        projectId="proj-1"
        workspaceId="ws-1"
        brands={[SAMPLE_BRAND]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Fee One")).toBeInTheDocument();
    });

    // Open cell 1 and submit delayed save
    fireEvent.click(screen.getByText("€1"));
    fireEvent.change(screen.getByPlaceholderText(/€0\/mo/i), {
      target: { value: "€10" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Cell/i }));

    // While cell 1 save is in flight, switch to editing cell 2
    fireEvent.click(screen.getByText("€2"));
    fireEvent.change(screen.getByPlaceholderText(/€0\/mo/i), {
      target: { value: "€20-draft" },
    });

    // Resolve cell 1 save: cell 2's draft MUST stay open and intact!
    saveCell1Deferred.resolve(
      new Response(JSON.stringify({ item: { id: "pc-1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(screen.getByText("€10")).toBeInTheDocument();
    });
    expect(screen.getByDisplayValue("€20-draft")).toBeInTheDocument();

    // Deleting Fee Two while its editor is open immediately closes/invalidates the editor
    fireEvent.click(screen.getByRole("button", { name: "Remove Fee Two row" }));
    expect(screen.queryByDisplayValue("€20-draft")).toBeNull();
    expect(screen.queryByRole("button", { name: /Save Cell/i })).toBeNull();
  });
});

describe("TrendCharts", () => {
  afterEach(() => {
    cleanup();
  });

  const points: BrandTrendPoint[] = [
    {
      runId: "run-1",
      startedAt: "2026-10-01T10:00:00.000Z",
      appRating: 4.5,
      appRatingCount: 12000,
      appVersion: "5.1.0",
      messagingStatus: "ok",
      messagingSourceUrl: "https://www.boursobank.com/",
      messagingProvider: "direct_public_html",
      messagingSchemaVersion: "1.0.0",
      h1Count: 2,
      ctaCount: 3,
      promoCount: 1,
      contentHash: "hash-a",
      reachableOffers: 2,
    },
    {
      runId: "run-2",
      startedAt: "2026-10-02T10:00:00.000Z",
      appRating: 4.7,
      appRatingCount: 12500,
      appVersion: "5.2.0",
      messagingStatus: "ok",
      messagingSourceUrl: "https://www.boursobank.com/",
      messagingProvider: "direct_public_html",
      messagingSchemaVersion: "1.0.0",
      h1Count: 2,
      ctaCount: 4,
      promoCount: 2,
      contentHash: "hash-b",
      reachableOffers: 3,
    },
  ];

  it("renders ProjectTrendsPreview and BrandEvolutionChart SVGs for multi-run series", () => {
    const onSelectBrand = vi.fn();
    render(
      <div>
        <ProjectTrendsPreview
          brands={[SAMPLE_BRAND]}
          brandTrends={{ "brand-1": points }}
          runCount={2}
          onSelectBrand={onSelectBrand}
          onRefresh={vi.fn()}
          isRunning={false}
        />
        <BrandEvolutionChart
          brandName="BoursoBank"
          points={points}
          onRefresh={vi.fn()}
          isRunning={false}
        />
      </div>,
    );

    expect(screen.getByText("Multi-Run Trend Preview")).toBeInTheDocument();
    expect(screen.getByText("Copy changed")).toBeInTheDocument();
    expect(screen.getByText("App Store Rating Evolution")).toBeInTheDocument();
    expect(screen.getByText("Review Volume Evolution")).toBeInTheDocument();
    expect(
      screen.getAllByRole("img", { name: "BoursoBank trend chart" }),
    ).toHaveLength(2);

    fireEvent.click(screen.getByText("BoursoBank"));
    expect(onSelectBrand).toHaveBeenCalledWith("brand-1");
  });
});

describe("Shared Brand-Tab Helpers, Adapters & ManualCaptureSlotCard", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setActiveWorkspaceId(null);
    resetPendingPriceChartWritesForTest();
  });

  it("SafeExternalLink blocks javascript: and data: URLs and allows valid https:// URLs", () => {
    const unsafeJsUrl = ["javascript", "alert(1)"].join(":");
    render(
      <div>
        <SafeExternalLink href={unsafeJsUrl}>Evil Link</SafeExternalLink>
        <SafeExternalLink href="data:text/html,<script>alert(1)</script>">
          Data Link
        </SafeExternalLink>
        <SafeExternalLink href="https://example.com/pricing">
          Valid Link
        </SafeExternalLink>
        <PlannedFeatureCard
          version="v0.6"
          title="PR & External Comms"
          description="Planned monitoring."
          items={[{ title: "Press", detail: "Press releases" }]}
        />
      </div>,
    );

    expect(screen.queryByRole("link", { name: "Evil Link" })).toBeNull();
    expect(screen.getByText("Evil Link").tagName).toBe("SPAN");

    expect(screen.queryByRole("link", { name: "Data Link" })).toBeNull();
    expect(screen.getByText("Data Link").tagName).toBe("SPAN");

    const validLink = screen.getByRole("link", { name: "Valid Link" });
    expect(validLink).toHaveAttribute("href", "https://example.com/pricing");
    expect(validLink).toHaveAttribute("rel", "noreferrer");
    expect(screen.getByText("Planned for v0.6")).toBeInTheDocument();
  });

  it("P0.7: preserves channel/targetIdentifier and derives provider-specific Paid Ads labels", () => {
    expect(asHomepageMessaging(undefined).h1Claims).toEqual([]);
    expect(asCompanyIdentity(undefined).matchConfidence).toBe("none");
    expect(asMobileApp(undefined).iosApp).toBeNull();
    expect(asCommsMarTech(undefined).dns.spfPresent).toBe(false);
    expect(asOffersPricing(undefined).offerPages).toEqual([]);
    expect(asPaidAds(undefined).mode).toBe("link_only");

    const googleObs = makeObservation({
      capability: "paid_ads",
      provider: "treg_google_ads",
      status: "ok",
      typedValue: {
        mode: "advertiser_snapshot",
        channel: "google_youtube",
        targetIdentifier: "boursobank.com",
        activeAdCount: 24,
        costStatus: "confirmed",
      },
    });
    const parsedGoogle = asPaidAds(googleObs);
    expect(parsedGoogle.channel).toBe("google_youtube");
    expect(parsedGoogle.targetIdentifier).toBe("boursobank.com");
    const googleSummary = getPaidAdsDisplaySummary(googleObs);
    expect(googleSummary.matrixHeadline).toBe("24 active Google / YouTube ads");
    expect(googleSummary.kpiSubtitle).toBe(
      "Imported from Google Ads Transparency",
    );

    const tiktokFailed = makeObservation({
      capability: "paid_ads",
      provider: "treg_tiktok_ads",
      status: "error",
      typedValue: {
        mode: "advertiser_snapshot",
        channel: "tiktok",
        targetIdentifier: "boursobank",
        costStatus: "not_charged",
      },
    });
    expect(getPaidAdsDisplaySummary(tiktokFailed).matrixHeadline).toBe(
      "TikTok Ad Library import failed (no snapshot captured)",
    );

    const linkedinUncertain = makeObservation({
      capability: "paid_ads",
      provider: "treg_linkedin_ads",
      status: "error",
      typedValue: {
        mode: "advertiser_snapshot",
        channel: "linkedin",
        targetIdentifier: "BoursoBank",
        costStatus: "uncertain",
      },
    });
    const linkedinSummary = getPaidAdsDisplaySummary(linkedinUncertain);
    expect(linkedinSummary.isUncertainBilling).toBe(true);
    expect(linkedinSummary.matrixHeadline).toBe(
      "LinkedIn Ad Library import incomplete (billing pending confirmation)",
    );
  });

  it("P0.2 & P0.3: resets capture form on scope change and loads/downloads previews via scoped binary fetch", async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectURL = vi.fn(() => "blob:scoped-capture");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      value: createObjectURL,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    });
    try {
      const uploadADeferred = createDeferred<Response>();
      const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const url = String(input);
        const wsHeader = new Headers(init?.headers).get("X-Workspace-Id");
        if (!wsHeader) {
          return new Response(
            JSON.stringify({
              error: "Workspace selection required",
              code: "WORKSPACE_SELECTION_REQUIRED",
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/captures/cap-1/file")) {
          return new Response(
            new Blob(["image-bytes"], { type: "image/png" }),
            {
              status: 200,
              headers: { "content-type": "image/png" },
            },
          );
        }
        if (
          url === "/api/projects/proj-A/brands/brand-A/captures" &&
          init?.method === "POST"
        ) {
          return uploadADeferred.promise;
        }
        if (
          url === "/api/projects/proj-A/brands/brand-A/captures/cap-1" &&
          init?.method === "DELETE"
        ) {
          return new Response(JSON.stringify({ deleted: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", fetchMock);

      const onChanged = vi.fn().mockResolvedValue(undefined);
      const existingCapture: ManualCaptureRecord = {
        id: "cap-1",
        projectId: "proj-A",
        brandId: "brand-A",
        section: "product_ux",
        slotKey: "logged_in_app_ui",
        title: "Home Screen",
        notes: "iOS capture",
        fileName: "home.png",
        storedRelPath: "ws-A/cap-1.png",
        contentSha256: null,
        mimeType: "image/png",
        sizeBytes: 2048,
        createdAt: "2026-10-01T10:00:00.000Z",
        fileUrl: "/api/captures/cap-1/file",
        flowId: null,
        flowName: null,
        flowCategory: null,
        stepOrder: null,
        stepCaption: null,
      };

      const slot = {
        section: "product_ux",
        slotKey: "logged_in_app_ui",
        title: "Logged-in App UI",
        description: "Upload screenshots.",
        tag: "Screenshots",
      };

      const { rerender, unmount } = render(
        <ManualCaptureSlotCard
          projectId="proj-A"
          brandId="brand-A"
          workspaceId="ws-A"
          slot={slot}
          captures={[existingCapture]}
          onChanged={onChanged}
        />,
      );

      // P0.3: Image preview uses scoped fetch -> blob: URL (never raw /api/captures/... in img[src])
      await waitFor(() => {
        const img = screen.getByAltText("Home Screen");
        expect(img).toHaveAttribute("src", "blob:scoped-capture");
      });
      const previewFetch = fetchMock.mock.calls.find((c) =>
        String(c[0]).includes("/api/captures/cap-1/file?inline=1"),
      );
      expect(previewFetch).toBeDefined();
      expect(
        new Headers(previewFetch?.[1]?.headers).get("X-Workspace-Id"),
      ).toBe("ws-A");
      expect(previewFetch?.[1]?.credentials).toBe("include");

      // P0.3: Download button fetches via scoped binary client with X-Workspace-Id
      fireEvent.click(
        screen.getByRole("button", { name: "Download capture Home Screen" }),
      );
      await waitFor(() => {
        const downloadFetch = fetchMock.mock.calls.find(
          (c) => String(c[0]) === "/api/captures/cap-1/file",
        );
        expect(downloadFetch).toBeDefined();
        expect(
          new Headers(downloadFetch?.[1]?.headers).get("X-Workspace-Id"),
        ).toBe("ws-A");
      });

      // P0.2: Select private-A.png in A, start upload, then switch to B before upload completes
      fireEvent.click(screen.getByRole("button", { name: /Upload/i }));
      const fileInput = screen.getByLabelText(/File \(max 20 MB/i);
      const fileA = new File(["secret-a"], "private-A.png", {
        type: "image/png",
      });
      fireEvent.change(fileInput, { target: { files: [fileA] } });
      fireEvent.change(screen.getByPlaceholderText(/Title/i), {
        target: { value: "Private A Title" },
      });
      fireEvent.click(screen.getByRole("button", { name: /Save Capture/i }));

      // Rerender the same card for workspace B / project B / brand B
      rerender(
        <ManualCaptureSlotCard
          projectId="proj-B"
          brandId="brand-B"
          workspaceId="ws-B"
          slot={slot}
          captures={[]}
          onChanged={onChanged}
        />,
      );

      // Form must be closed & reset for B; opening it must have empty title & no file from A
      fireEvent.click(screen.getByRole("button", { name: /Upload/i }));
      expect(screen.getByPlaceholderText(/Title/i)).toHaveValue("");
      const fileInputB = screen.getByLabelText(
        /File \(max 20 MB/i,
      ) as HTMLInputElement;
      expect(fileInputB.files?.length ?? 0).toBe(0);

      // Revisit A -> B -> A and verify the original A upload is STILL rejected by lifetime!
      rerender(
        <ManualCaptureSlotCard
          projectId="proj-A"
          brandId="brand-A"
          workspaceId="ws-A"
          slot={slot}
          captures={[existingCapture]}
          onChanged={onChanged}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: /Upload/i }));
      fireEvent.change(screen.getByPlaceholderText(/Title/i), {
        target: { value: "New Draft A2" },
      });

      uploadADeferred.resolve(
        new Response(JSON.stringify({ capture: { id: "cap-a-new" } }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
      expect(onChanged).not.toHaveBeenCalled();
      expect(screen.getByPlaceholderText(/Title/i)).toHaveValue("New Draft A2");

      // Object URLs revoked on scope change / unmount
      unmount();
      expect(createObjectURL).toHaveBeenCalled();
      expect(revokeObjectURL).toHaveBeenCalled();
    } finally {
      Object.defineProperty(URL, "createObjectURL", {
        value: origCreateObjectURL,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(URL, "revokeObjectURL", {
        value: origRevokeObjectURL,
        configurable: true,
        writable: true,
      });
    }
  });

  it("R2-P0.4: preserves replacement file/title edited during in-flight upload and ignores callbacks after unmount", async () => {
    const uploadDeferred = createDeferred<Response>();
    const deleteDeferred = createDeferred<Response>();
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST") return uploadDeferred.promise;
      if (init?.method === "DELETE") return deleteDeferred.promise;
      if (url.includes("/api/captures/")) {
        return new Response(new Blob(["img"]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const onChanged = vi.fn().mockResolvedValue(undefined);
    const slot = {
      section: "product_ux",
      slotKey: "logged_in_app_ui",
      title: "Logged-in App UI",
      description: "Upload screenshots.",
      tag: "Screenshots",
    };

    const { unmount } = render(
      <ManualCaptureSlotCard
        projectId="proj-1"
        brandId="brand-1"
        workspaceId="ws-1"
        slot={slot}
        captures={[
          {
            id: "cap-del",
            projectId: "proj-1",
            brandId: "brand-1",
            section: "product_ux",
            slotKey: "logged_in_app_ui",
            title: "Old Capture",
            notes: "",
            fileName: "old.txt",
            storedRelPath: "ws-1/old.txt",
            contentSha256: null,
            mimeType: "text/plain",
            sizeBytes: 12,
            createdAt: "2026-10-01T00:00:00.000Z",
            fileUrl: "/api/captures/cap-del/file",
            flowId: null,
            flowName: null,
            flowCategory: null,
            stepOrder: null,
            stepCaption: null,
          },
        ]}
        onChanged={onChanged}
      />,
    );

    // Start upload with file 1
    fireEvent.click(screen.getByRole("button", { name: /Upload/i }));
    const fileInput = screen.getByLabelText(/File \(max 20 MB/i);
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["first"], "first.png", { type: "image/png" })],
      },
    });
    fireEvent.change(screen.getByPlaceholderText(/Title/i), {
      target: { value: "First Upload" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Capture/i }));

    // While upload 1 is in flight, replace file & title in the same form
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["second"], "second.png", { type: "image/png" })],
      },
    });
    fireEvent.change(screen.getByPlaceholderText(/Title/i), {
      target: { value: "Replacement Draft" },
    });

    // Resolve upload 1 -> must NOT clear Replacement Draft or close form
    uploadDeferred.resolve(
      new Response(JSON.stringify({ capture: { id: "cap-1" } }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    await waitFor(() => {
      expect(onChanged).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByPlaceholderText(/Title/i)).toHaveValue(
      "Replacement Draft",
    );

    // Start delete then unmount before it resolves -> onChanged must NOT be called again
    fireEvent.click(
      screen.getByRole("button", { name: "Delete capture Old Capture" }),
    );
    unmount();
    deleteDeferred.resolve(
      new Response(JSON.stringify({ deleted: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(onChanged).toHaveBeenCalledTimes(1);
  });
});
