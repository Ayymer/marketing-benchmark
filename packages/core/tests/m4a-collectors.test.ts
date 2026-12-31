import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type AppDb,
  type BrandInput,
  type CollectorSafeFetchFn,
  type ConnectorAdapter,
  commsMarTechAdapter,
  companyIdentityAdapter,
  createAppDb,
  createProject,
  createRun,
  type DnsResolverDeps,
  executeLayer1Run,
  getRunDetail,
  homepageMessagingAdapter,
  isAbortError,
  LAYER1_ADAPTERS,
  Layer1RunError,
  mobileAppAdapter,
  notifyRunEvent,
  observations,
  offersPricingAdapter,
  PERCA_MIGRATIONS_DIR,
  paidAdsDsaAdapter,
  reconcileAllStaleRuns,
  reconcileStaleRuns,
  resolveRunEventsChannel,
  runs,
  type SafeFetchResult,
  updateLayer1RunProgressMonotonic,
  updateRunProgress,
  upsertObservation,
} from "../src/index.js";
import {
  createPgTestHarness,
  type PgTestHarness,
} from "../src/testing/pg-harness.js";
import {
  must,
  seedBenchmarkProject,
  seedWorkspaces,
  WS_ALPHA,
  WS_BETA,
} from "./helpers/m2a-fixtures.js";

const SAMPLE_HTML = `<!doctype html>
<html lang="fr">
<head>
  <title>AlphaBank — La banque en ligne 0 €</title>
  <meta name="description" content="Ouvrez votre compte bancaire gratuit avec jusqu'à 80 € offerts." />
  <script src="https://www.googletagmanager.com/gtm.js?id=GTM-ALPHA123"></script>
  <script src="https://sdk.privacy-center.org/didomi.js"></script>
</head>
<body>
  <h1>La banque la moins chère de France</h1>
  <h2>Carte gratuite et 80 € offerts de bienvenue</h2>
  <a class="btn primary" href="/ouvrir-un-compte">Ouvrir un compte</a>
  <a href="/tarifs">Voir les tarifs et cartes</a>
  <a href="https://apps.apple.com/fr/app/alphabank/id123456789">App Store</a>
  <a href="https://play.google.com/store/apps/details?id=fr.alphabank.mobile">Google Play</a>
</body>
</html>`;

const SAMPLE_OFFER_HTML = `<!doctype html>
<html>
<head><title>Tarifs AlphaBank</title></head>
<body><h1>Nos offres</h1><p>Carte Welcome : 0 €/mois gratuit</p></body>
</html>`;

function createOfflineMockSafeFetch(): CollectorSafeFetchFn {
  return async (url, options): Promise<SafeFetchResult> => {
    if (options?.signal?.aborted) {
      return {
        ok: false,
        status: 0,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: null,
        headers: {},
        byteLength: 0,
        truncated: false,
        text: "",
        isBinary: false,
        wafSignals: [],
        latencyMs: 1,
        ssrfBlocked: false,
        errorCode: "ABORTED",
        error: "Request aborted",
      };
    }

    if (url.includes("recherche-entreprises.api.gouv.fr")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/json",
        headers: { "content-type": "application/json" },
        byteLength: 200,
        truncated: false,
        text: JSON.stringify({
          total_results: 2,
          results: [
            {
              siren: "999999999",
              nom_complet: "CE ALPHABANK",
              etat_administratif: "A",
              nature_juridique: "9220",
            },
            {
              siren: "419572984",
              nom_complet: "ALPHABANK SA",
              nom_raison_sociale: "ALPHABANK SA",
              etat_administratif: "A",
              nature_juridique: "5599",
              activite_principale: "64.19Z",
              categorie_entreprise: "GE",
              tranche_effectif_salarie: "42",
              nombre_etablissements_ouverts: 5,
              siege: {
                siret: "41957298400011",
                libelle_commune: "BOULOGNE-BILLANCOURT",
                code_postal: "92100",
              },
              finances: {
                "2025": { ca: 150000000, resultat_net: 25000000 },
              },
            },
          ],
        }),
        isBinary: false,
        wafSignals: [],
        latencyMs: 4,
        ssrfBlocked: false,
      };
    }

    if (url.includes("itunes.apple.com")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/json",
        headers: { "content-type": "application/json" },
        byteLength: 200,
        truncated: false,
        text: JSON.stringify({
          resultCount: 1,
          results: [
            {
              trackId: 123456789,
              trackName: "AlphaBank Mobile",
              bundleId: "fr.alphabank.ios",
              sellerName: "AlphaBank SA",
              sellerUrl: "https://alphabank.fr",
              primaryGenreName: "Finance",
              averageUserRating: 4.82,
              userRatingCount: 125000,
              version: "7.4.0",
              formattedPrice: "Free",
              screenshotUrls: ["https://cdn.example/1.png"],
              trackViewUrl:
                "https://apps.apple.com/fr/app/alphabank/id123456789",
            },
          ],
        }),
        isBinary: false,
        wafSignals: [],
        latencyMs: 3,
        ssrfBlocked: false,
      };
    }

    if (url.endsWith("/robots.txt")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "text/plain",
        headers: { "content-type": "text/plain" },
        byteLength: 80,
        truncated: false,
        text: "User-agent: GPTBot\nDisallow: /private\nSitemap: https://alphabank.fr/sitemap.xml\n",
        isBinary: false,
        wafSignals: [],
        latencyMs: 2,
        ssrfBlocked: false,
      };
    }

    if (url.endsWith("/sitemap.xml")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/xml",
        headers: { "content-type": "application/xml" },
        byteLength: 100,
        truncated: false,
        text: "<urlset><url><loc>https://alphabank.fr/</loc></url><url><loc>https://alphabank.fr/tarifs</loc></url></urlset>",
        isBinary: false,
        wafSignals: [],
        latencyMs: 2,
        ssrfBlocked: false,
      };
    }

    if (url.includes("/tarifs") || url.includes("/pricing")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "text/html; charset=utf-8",
        headers: { "content-type": "text/html; charset=utf-8" },
        byteLength: SAMPLE_OFFER_HTML.length,
        truncated: false,
        text: SAMPLE_OFFER_HTML,
        isBinary: false,
        wafSignals: [],
        latencyMs: 5,
        ssrfBlocked: false,
      };
    }

    if (url.includes("cloudflare-dns.com/dns-query")) {
      return {
        ok: true,
        status: 200,
        finalUrl: url,
        redirected: false,
        redirectChain: [],
        contentType: "application/dns-json",
        headers: { "content-type": "application/dns-json" },
        byteLength: 100,
        truncated: false,
        text: JSON.stringify({
          Status: 0,
          Answer: [
            {
              type: 16,
              data: '"v=spf1 include:_spf.google.com include:spf.brevo.com -all"',
            },
          ],
        }),
        isBinary: false,
        wafSignals: [],
        latencyMs: 3,
        ssrfBlocked: false,
      };
    }

    return {
      ok: true,
      status: 200,
      finalUrl: url,
      redirected: false,
      redirectChain: [],
      contentType: "text/html; charset=utf-8",
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cf-ray": "123456-CDG",
      },
      byteLength: SAMPLE_HTML.length,
      truncated: false,
      text: SAMPLE_HTML,
      isBinary: false,
      wafSignals: [],
      latencyMs: 6,
      ssrfBlocked: false,
    };
  };
}

function createOfflineDnsResolver(): DnsResolverDeps {
  return {
    async resolveTxt(hostname) {
      if (hostname.startsWith("_dmarc.")) {
        return [["v=DMARC1; p=reject; rua=mailto:dmarc@alphabank.fr"]];
      }
      if (hostname.startsWith("google._domainkey.")) {
        return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCg"]];
      }
      if (hostname.startsWith("default._domainkey.")) {
        // RFC 7505 null DKIM key must be ignored
        return [["v=DKIM1; p="]];
      }
      if (hostname.includes("._domainkey.")) {
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      }
      return [
        ["v=spf1 include:_spf.google.com include:spf.brevo.com -all"],
        ["google-site-verification=abc123"],
      ];
    },
    async resolveMx() {
      return [{ exchange: "aspmx.l.google.com", priority: 1 }];
    },
    async resolveNs() {
      return ["ns1.cloudflare.com", "ns2.cloudflare.com"];
    },
    async resolveCname() {
      throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
    },
  };
}

describe("M4a-1 Layer 1 Collectors, Retry-Safe Runner & pg_notify Run Events", () => {
  let harness: PgTestHarness;
  let db: AppDb;

  beforeAll(async () => {
    harness = await createPgTestHarness();
    await harness.runMigrations(PERCA_MIGRATIONS_DIR);
    db = createAppDb(harness.pool);
  });

  beforeEach(async () => {
    await harness.resetTables();
    await seedWorkspaces(db);
  });

  afterAll(async () => {
    await harness.teardown();
  });

  it("collects all 6 Layer 1 adapters offline with injected safeFetch & dnsResolver", async () => {
    const mockFetch = createOfflineMockSafeFetch();
    const mockDns = createOfflineDnsResolver();
    const brand: BrandInput = {
      id: "brand-alpha",
      domain: "alphabank.fr",
      name: "AlphaBank",
      position: 0,
      aliases: ["Alpha Bank"],
      overrides: { metaPageId: "1234567890" },
    };

    const homepageRes = await mockFetch("https://alphabank.fr/");
    const context = {
      country: "FR",
      safeFetch: mockFetch,
      shared: {
        homepageRes,
        homepageSourceUrl: "https://alphabank.fr/",
        dnsResolver: mockDns,
      },
    };

    const [msg, identity, martech, mobile, offers, ads] = await Promise.all([
      homepageMessagingAdapter.collect(brand, context),
      companyIdentityAdapter.collect(brand, context),
      commsMarTechAdapter.collect(brand, context),
      mobileAppAdapter.collect(brand, context),
      offersPricingAdapter.collect(brand, context),
      paidAdsDsaAdapter.collect(brand, context),
    ]);

    expect(msg.status).toBe("ok");
    expect(msg.typedValue.h1Claims).toContain(
      "La banque la moins chère de France",
    );
    expect(msg.typedValue.topCtas.length).toBeGreaterThan(0);
    expect(msg.typedValue.contentHash).toBeTruthy();

    expect(identity.status).toBe("ok");
    expect(identity.typedValue.match?.siren).toBe("419572984");
    expect(identity.typedValue.match?.fullName).toBe("ALPHABANK SA");

    expect(martech.status).toBe("ok");
    expect(martech.typedValue.dns.spfPresent).toBe(true);
    expect(martech.typedValue.dns.dmarcPolicy).toBe("reject");
    expect(martech.typedValue.dns.dkimCommonSelectorsFound).toEqual(["google"]);
    expect(martech.typedValue.martechDetected.map((m) => m.name)).toEqual(
      expect.arrayContaining(["Google Tag Manager", "Didomi"]),
    );

    expect(mobile.status).toBe("ok");
    expect(mobile.typedValue.iosApp?.trackId).toBe(123456789);
    expect(mobile.typedValue.googlePlayLinkDetected?.packageId).toBe(
      "fr.alphabank.mobile",
    );

    expect(offers.status).toBe("partial");
    expect(offers.typedValue.anyReachable).toBe(true);
    expect(offers.typedValue.offerPages[0]?.hasStaticPriceTokens).toBe(true);

    expect(ads.status).toBe("link_only");
    expect(ads.typedValue.metaPageId).toBe("1234567890");
    expect(ads.links).toHaveLength(3);
  });

  it("enforces bounded inner concurrency (<=3), retry idempotency (zero duplicate observations), monotonic progress, and compact pg_notify", async () => {
    const project = await createProject(db, WS_ALPHA, {
      name: "Retry Concurrency Project",
      country: "FR",
      brands: [{ domain: "alphabank.fr", name: "AlphaBank" }],
    });
    const run = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
        status: "queued",
      }),
      "run",
    );

    const channel = harness.channel("run_events");
    const listenClient = await harness.createListenClient();
    const notifications: Array<{
      runId: string;
      revision: number;
      status: string;
      rawBytes: number;
    }> = [];
    listenClient.on("notification", (msg) => {
      if (msg.channel === channel && msg.payload) {
        const parsed = JSON.parse(msg.payload) as {
          runId: string;
          revision: number;
          status: string;
        };
        notifications.push({
          ...parsed,
          rawBytes: Buffer.byteLength(msg.payload, "utf8"),
        });
      }
    });
    await listenClient.query(`LISTEN "${channel}"`);

    let activeCount = 0;
    let maxObservedConcurrency = 0;
    let attemptNumber = 0;
    const observedProgressValues: number[] = [];

    const mockFetch = createOfflineMockSafeFetch();
    const mockDns = createOfflineDnsResolver();

    // Wrap the 6 real adapters to measure concurrency and inject a transient
    // retryable network failure on adapter #4 during attempt 1.
    const wrappedAdapters: ConnectorAdapter<unknown>[] = LAYER1_ADAPTERS.map(
      (adapter, idx) => ({
        ...adapter,
        async collect(brand, ctx) {
          activeCount += 1;
          maxObservedConcurrency = Math.max(
            maxObservedConcurrency,
            activeCount,
          );
          try {
            await new Promise((r) => setTimeout(r, 15));
            if (attemptNumber === 1 && idx === 3) {
              throw Object.assign(
                new Error(
                  "Transient socket reset with secret prc_pat_secretTokenValue1234567890",
                ),
                { code: "ECONNRESET", retryable: true },
              );
            }
            return await adapter.collect(brand, ctx);
          } finally {
            activeCount -= 1;
          }
        },
      }),
    );

    // Attempt 1: fails mid-run with a retryable error -> keeps run `running`
    attemptNumber = 1;
    await expect(
      executeLayer1Run(
        db,
        { workspaceId: WS_ALPHA, projectId: project.id, runId: run.id },
        {
          safeFetch: mockFetch,
          dnsResolver: mockDns,
          adapters: wrappedAdapters,
          concurrency: 3,
          notifyChannel: channel,
          markFailedOnError: false,
          onTaskComplete({ completedTasks }) {
            observedProgressValues.push(completedTasks);
          },
        },
      ),
    ).rejects.toThrow(/Transient socket reset/);

    expect(maxObservedConcurrency).toBeLessThanOrEqual(3);

    const midDetail = must(await getRunDetail(db, WS_ALPHA, run.id), "mid");
    expect(midDetail.run.status).toBe("running");
    expect(midDetail.run.progress.completedTasks).toBeGreaterThanOrEqual(1);
    expect(midDetail.run.progress.currentStep).not.toContain(
      "prc_pat_secretTokenValue1234567890",
    );
    expect(midDetail.run.progress.currentStep).toContain("[REDACTED]");
    const midCompleted = midDetail.run.progress.completedTasks;

    // Attempt 2: resumes and finishes cleanly with ZERO duplicate observations
    attemptNumber = 2;
    const finalResult = await executeLayer1Run(
      db,
      { workspaceId: WS_ALPHA, projectId: project.id, runId: run.id },
      {
        safeFetch: mockFetch,
        dnsResolver: mockDns,
        adapters: wrappedAdapters,
        concurrency: 3,
        notifyChannel: channel,
        markFailedOnError: true,
        onTaskComplete({ completedTasks }) {
          observedProgressValues.push(completedTasks);
        },
      },
    );

    expect(finalResult.status).toBe("completed");
    expect(finalResult.totalTasks).toBe(6);
    expect(finalResult.completedTasks).toBe(6);

    // Monotonic progress check across both attempts
    for (let i = 1; i < observedProgressValues.length; i += 1) {
      expect(observedProgressValues[i]).toBeGreaterThanOrEqual(
        observedProgressValues[i - 1] ?? 0,
      );
    }
    expect(finalResult.completedTasks).toBeGreaterThanOrEqual(midCompleted);

    // Zero duplicate observations in DB
    const dbObs = await db
      .select()
      .from(observations)
      .where(
        and(
          eq(observations.projectId, project.id),
          eq(observations.runId, run.id),
        ),
      );
    expect(dbObs).toHaveLength(6);

    // Verify compact <8 KB pg_notify payloads arrived with strictly increasing revisions
    await new Promise((r) => setTimeout(r, 50));
    expect(notifications.length).toBeGreaterThanOrEqual(8);
    for (const n of notifications) {
      expect(n.runId).toBe(run.id);
      expect(n.rawBytes).toBeLessThan(8192);
    }
    for (let i = 1; i < notifications.length; i += 1) {
      expect(notifications[i]?.revision).toBeGreaterThan(
        notifications[i - 1]?.revision ?? 0,
      );
    }
    expect(notifications.at(-1)?.status).toBe("completed");
  });

  it("propagates AbortSignal to cancel in-flight collector requests cleanly", async () => {
    const project = await createProject(db, WS_ALPHA, {
      name: "Abort Project",
      country: "FR",
      brands: [{ domain: "slowbank.fr", name: "SlowBank" }],
    });
    const run = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
        status: "queued",
      }),
      "run",
    );

    let fetchAborted = false;
    const slowSafeFetch: CollectorSafeFetchFn = (_url, options) =>
      new Promise((resolve, reject) => {
        const onAbort = () => {
          fetchAborted = true;
          reject(
            Object.assign(new Error("Aborted fetch"), { name: "AbortError" }),
          );
        };
        if (options?.signal?.aborted) {
          onAbort();
          return;
        }
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        setTimeout(() => {
          options?.signal?.removeEventListener("abort", onAbort);
          resolve({
            ok: true,
            status: 200,
            headers: {},
            contentType: "text/html",
            text: "<html></html>",
            byteLength: 13,
            isBinary: false,
            truncated: false,
          });
        }, 10_000);
      });

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("Timeout abort")), 40);

    const err = await executeLayer1Run(
      db,
      { workspaceId: WS_ALPHA, projectId: project.id, runId: run.id },
      {
        safeFetch: slowSafeFetch,
        signal: controller.signal,
        markFailedOnError: true,
      },
    ).catch((e: unknown) => e);

    expect(isAbortError(err)).toBe(true);
    expect(fetchAborted).toBe(true);

    const detail = must(await getRunDetail(db, WS_ALPHA, run.id), "detail");
    expect(detail.run.status).toBe("failed");
  });

  it("sanitizes secrets in adapter error observations and validates pg_notify channel identifiers", async () => {
    expect(() => resolveRunEventsChannel("valid_channel_1")).not.toThrow();
    expect(() => resolveRunEventsChannel("bad; DROP TABLE runs;")).toThrow(
      /Invalid Postgres NOTIFY channel/,
    );

    const project = await createProject(db, WS_ALPHA, {
      name: "Sanitize Project",
      country: "FR",
      brands: [{ domain: "leakbank.fr", name: "LeakBank" }],
    });
    const run = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
        status: "queued",
      }),
      "run",
    );

    const throwingAdapter: ConnectorAdapter<unknown> = {
      id: "non_retryable_leak",
      capability: "homepage_messaging",
      provider: "test_provider",
      endpoint: "GET https://leakbank.fr/",
      schemaVersion: "1.0.0",
      layer: 1,
      async collect() {
        throw new Error(
          "Parse failed using postgres://admin:s3cr3t@10.0.0.5:5432/prod and prc_pat_LeakSecret1234567890",
        );
      },
    };

    const res = await executeLayer1Run(
      db,
      { workspaceId: WS_ALPHA, projectId: project.id, runId: run.id },
      {
        safeFetch: createOfflineMockSafeFetch(),
        adapters: [throwingAdapter],
      },
    );

    expect(res.status).toBe("completed");
    const detail = must(await getRunDetail(db, WS_ALPHA, run.id), "detail");
    const obs = detail.observations[0];
    expect(obs?.status).toBe("error");
    expect(obs?.error?.message).not.toContain("s3cr3t");
    expect(obs?.error?.message).not.toContain("prc_pat_LeakSecret1234567890");
    expect(obs?.error?.message).toContain("[REDACTED]");
  });

  it("emits pg_notify from updateRunProgress, upsertObservation, reconcileStaleRuns, and cross-workspace reconcileAllStaleRuns", async () => {
    const { project: projA, brandA } = await seedBenchmarkProject(db, WS_ALPHA);
    const { project: projB } = await seedBenchmarkProject(db, WS_BETA);

    const staleTime = new Date(Date.now() - 30 * 60 * 1000);
    const runA = must(
      await createRun(db, WS_ALPHA, projA.id, {
        layerScope: "layer1",
        status: "running",
        startedAt: staleTime,
      }),
      "runA",
    );
    const runB = must(
      await createRun(db, WS_BETA, projB.id, {
        layerScope: "layer1",
        status: "queued",
        startedAt: staleTime,
      }),
      "runB",
    );

    const channel = harness.channel("notify_all");
    const listenClient = await harness.createListenClient();
    const events: Array<{ runId: string; revision: number; status: string }> =
      [];
    listenClient.on("notification", (msg) => {
      if (msg.channel === channel && msg.payload) {
        events.push(JSON.parse(msg.payload));
      }
    });
    await listenClient.query(`LISTEN "${channel}"`);

    // 1. Direct notifyRunEvent helper
    await notifyRunEvent(
      harness.pool,
      { runId: runA.id, revision: 0, status: "running" },
      channel,
    );

    // 2. updateRunProgress
    await updateRunProgress(
      db,
      WS_ALPHA,
      projA.id,
      runA.id,
      { status: "running", progress: { totalTasks: 6, completedTasks: 1 } },
      { notifyChannel: channel },
    );

    // 3. upsertObservation
    await upsertObservation(
      db,
      WS_ALPHA,
      projA.id,
      {
        runId: runA.id,
        brandId: brandA.id,
        capability: "paid_ads",
        provider: "eu_dsa_deep_links",
        endpoint: "EU DSA",
        schemaVersion: "1.0.0",
        status: "link_only",
      },
      { notifyChannel: channel },
    );

    // Reset updated_at to stale so reconcilers pick up both runs
    await db
      .update(runs)
      .set({ updatedAt: staleTime })
      .where(eq(runs.id, runA.id));
    await db
      .update(runs)
      .set({ updatedAt: staleTime })
      .where(eq(runs.id, runB.id));

    // 4. Workspace-scoped reconcileStaleRuns (reconciles only runA)
    const countA = await reconcileStaleRuns(db, WS_ALPHA, {
      staleThresholdMs: 10 * 60 * 1000,
      notifyChannel: channel,
    });
    expect(countA).toBe(1);

    // 5. Cross-workspace reconcileAllStaleRuns (reconciles remaining runB)
    const resAll = await reconcileAllStaleRuns(db, {
      staleThresholdMs: 10 * 60 * 1000,
      notifyChannel: channel,
    });
    expect(resAll.reconciledCount).toBe(1);
    expect(resAll.reconciledRunIds).toEqual([runB.id]);

    await new Promise((r) => setTimeout(r, 50));
    expect(
      events.some((e) => e.runId === runA.id && e.status === "failed"),
    ).toBe(true);
    expect(
      events.some((e) => e.runId === runB.id && e.status === "failed"),
    ).toBe(true);
  });

  it("P1-Sec.1: reconcileAllStaleRuns(limit) skips locked rows and never overwrites concurrently completed or heartbeated runs", async () => {
    const { project } = await seedBenchmarkProject(db, WS_ALPHA);
    const staleTime = new Date(Date.now() - 30 * 60 * 1000);

    const runCompleting = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
        status: "running",
        startedAt: staleTime,
      }),
      "runCompleting",
    );
    const runOtherStale = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
        status: "running",
        startedAt: staleTime,
      }),
      "runOtherStale",
    );
    const runHeartbeated = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer1",
        status: "running",
        startedAt: staleTime,
      }),
      "runHeartbeated",
    );

    await db
      .update(runs)
      .set({ updatedAt: staleTime })
      .where(eq(runs.projectId, project.id));

    // Connection 1 locks runCompleting & runHeartbeated as an active worker transaction
    const workerClient = await harness.pool.connect();
    try {
      await workerClient.query("BEGIN");
      await workerClient.query(
        "SELECT id FROM runs WHERE id = ANY($1::text[]) FOR UPDATE",
        [[runCompleting.id, runHeartbeated.id]],
      );

      // Connection 2 runs reconcileAllStaleRuns with limit: 1 while worker holds locks.
      // FOR UPDATE SKIP LOCKED skips the locked runs and reconciles runOtherStale cleanly.
      const res1 = await reconcileAllStaleRuns(db, {
        staleThresholdMs: 10 * 60 * 1000,
        limit: 1,
      });
      expect(res1.reconciledCount).toBe(1);
      expect(res1.reconciledRunIds).toEqual([runOtherStale.id]);

      // Worker completes runCompleting and heartbeats runHeartbeated, then commits
      const now = new Date();
      await workerClient.query(
        "UPDATE runs SET status = 'completed', completed_at = $1, updated_at = $1, revision = revision + 1 WHERE id = $2",
        [now, runCompleting.id],
      );
      await workerClient.query(
        "UPDATE runs SET updated_at = $1, revision = revision + 1 WHERE id = $2",
        [now, runHeartbeated.id],
      );
      await workerClient.query("COMMIT");
    } catch (err) {
      await workerClient.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      workerClient.release();
    }

    // Re-running reconcileAllStaleRuns with limit MUST leave completed & heartbeated runs untouched
    const res2 = await reconcileAllStaleRuns(db, {
      staleThresholdMs: 10 * 60 * 1000,
      limit: 5,
    });
    expect(res2.reconciledCount).toBe(0);
    expect(res2.reconciledRunIds).toEqual([]);

    const [completedRow] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, runCompleting.id));
    const [heartbeatedRow] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, runHeartbeated.id));
    const [failedOtherRow] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, runOtherStale.id));

    expect(completedRow?.status).toBe("completed");
    expect(completedRow?.completedAt).not.toBeNull();
    expect(heartbeatedRow?.status).toBe("running");
    expect(failedOtherRow?.status).toBe("failed");
  });

  it("P1-Sec.2: executeLayer1Run and updateLayer1RunProgressMonotonic reject layer2_treg runs non-retryably with RUN_LAYER_MISMATCH without mutating paid state or audit JSON", async () => {
    const project = await createProject(db, WS_ALPHA, {
      name: "Layer Guard Project",
      country: "FR",
      brands: [{ domain: "paidguard.fr", name: "PaidGuard" }],
    });

    const paidRun = must(
      await createRun(db, WS_ALPHA, project.id, {
        layerScope: "layer2_treg",
        status: "running",
        quotedCostUsd: 0.05,
        actualCostUsd: null,
        costStatus: "uncertain",
      }),
      "paidRun",
    );

    const auditPayload = {
      totalTasks: 1,
      completedTasks: 0,
      currentStep: "Awaiting Treg response",
      reconciliationAudit: [
        { attemptId: "att-keep-me", resolution: "pending" },
      ],
    };
    await db
      .update(runs)
      .set({ progressJson: auditPayload })
      .where(eq(runs.id, paidRun.id));

    let fetchCalls = 0;
    const guardedFetch: CollectorSafeFetchFn = async (url, opts) => {
      fetchCalls += 1;
      return createOfflineMockSafeFetch()(url, opts);
    };

    const execErr = await executeLayer1Run(
      db,
      { workspaceId: WS_ALPHA, projectId: project.id, runId: paidRun.id },
      { safeFetch: guardedFetch, markFailedOnError: true },
    ).catch((e: unknown) => e);

    expect(execErr).toBeInstanceOf(Layer1RunError);
    expect((execErr as Layer1RunError).code).toBe("RUN_LAYER_MISMATCH");
    expect((execErr as Layer1RunError).retryable).toBe(false);
    expect(fetchCalls).toBe(0);

    const progressErr = await updateLayer1RunProgressMonotonic(
      db,
      WS_ALPHA,
      project.id,
      paidRun.id,
      { status: "completed", totalTasks: 6, currentStep: "Should not write" },
    ).catch((e: unknown) => e);

    expect(progressErr).toBeInstanceOf(Layer1RunError);
    expect((progressErr as Layer1RunError).code).toBe("RUN_LAYER_MISMATCH");
    expect((progressErr as Layer1RunError).retryable).toBe(false);

    // Verify paid run row & audit JSON are 100% untouched and 0 observations written
    const [afterRow] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, paidRun.id));
    expect(afterRow?.layerScope).toBe("layer2_treg");
    expect(afterRow?.status).toBe("running");
    expect(afterRow?.costStatus).toBe("uncertain");
    expect(afterRow?.actualCostUsd).toBeNull();
    expect(afterRow?.revision).toBe(0);
    expect(afterRow?.progressJson).toEqual(auditPayload);

    const obsRows = await db
      .select()
      .from(observations)
      .where(eq(observations.runId, paidRun.id));
    expect(obsRows).toHaveLength(0);
  });
});
