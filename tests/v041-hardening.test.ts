import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  AXA_BANQUE_ENTRY_URL,
  initDatabase,
  reconcileStaleRuns,
  type AppDb,
} from "@/db";
import {
  approvalTokens,
  collectorCache,
  observations,
  paidOperations,
  runs,
} from "@/db/schema";
import {
  createPinnedLookup,
  SsrfBlockedError,
  validatePublicUrl,
} from "@/lib/net/ssrf";
import {
  executePinnedNodeRequest,
  safeFetch,
} from "@/lib/net/safe-fetch";
import {
  escapeMarkdownText,
  escapeMarkdownUrl,
  sanitizeHttpUrl,
} from "@/lib/net/url-sanitize";
import {
  resolveVaultMasterKey,
  VaultUnavailableError,
} from "@/lib/vault/key-provider";
import {
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";
import {
  redactAndTruncate,
  redactSecretValue,
} from "@/lib/vault/crypto";
import {
  ALLOWLISTED_TREG_ENDPOINT,
  parseFixedPriceFromCatalogPayload,
  TregPolicyError,
  verifyFreshTregPrice,
} from "@/lib/treg/pricing";
import {
  executeTregMetaAdsEnrichment,
  makeTregCacheKey,
  parseTregAdvertiserPayload,
  quoteTregMetaAdsEnrichment,
} from "@/lib/treg/connector";
import { homepageMessagingAdapter } from "@/lib/collectors/homepage-messaging";
import { companyIdentityAdapter } from "@/lib/collectors/company-identity";
import {
  createQueuedLayer1Run,
  executeLayer1Run,
} from "@/lib/collectors";
import {
  compareCapabilityObservations,
  compareHomepageMessaging,
} from "@/lib/diff/engine";
import {
  createFolder,
  createProject,
  deleteFolder,
  getProjectDetail,
  hasEquivalentMessagingChange,
  renderProjectMarkdownExport,
  updateBrandOverrides,
} from "@/lib/projects/service";
import {
  asCommsMarTech,
  asHomepageMessaging,
  asOffersPricing,
  getPaidAdsDisplaySummary,
} from "@/components/workspace/brand-tabs/adapters";
import { formatUsd } from "@/lib/utils";
import type { BrandInput, ObservationRecord, PaidAdsValue } from "@/lib/types";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

const fixedPrice001 = async () => ({
  endpoint: ALLOWLISTED_TREG_ENDPOINT,
  unitPriceUsd: 0.01,
  pricingModel: "fixed_per_call" as const,
  sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
  verifiedAt: new Date().toISOString(),
});

describe("v0.4.1 Foundation Hardening Regression Suite (B1–B11 & P1)", () => {
  let tmpDir: string;
  let dataDir: string;
  let dbPath: string;
  let db: AppDb;
  let sqlite: Database.Database;
  let validMasterKeyHex: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-v041-test-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    dbPath = path.join(dataDir, "benchmark.db");
    const initialized = initDatabase(dbPath);
    db = initialized.db;
    sqlite = initialized.sqlite;
    validMasterKeyHex = crypto.randomBytes(32).toString("hex");
  });

  afterEach(() => {
    try {
      sqlite.close();
    } catch {
      // ignore
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // B1: Socket-level DNS pinning across initial request & redirects
  // =========================================================================
  it("B1: pins socket DNS lookup to validated IPs even if DNS rebinds between validation and connect, and across redirects", async () => {
    // 1. Real socket test against a local HTTP server using a synthetic non-existent hostname
    const receivedHosts: string[] = [];
    const server = http.createServer((req, res) => {
      receivedHosts.push(String(req.headers.host || ""));
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };

    try {
      const pinnedRes = await executePinnedNodeRequest({
        parsedUrl: new URL(`http://rebind-host.invalid:${addr.port}/probe`),
        hostname: "rebind-host.invalid",
        resolvedAddresses: [{ address: "127.0.0.1", family: 4 }],
        method: "GET",
        headers: {},
        timeoutMs: 5000,
        maxBytes: 10_000,
      });
      expect(pinnedRes.status).toBe(200);
      expect(pinnedRes.text).toBe("pinned-ok");
      // Original hostname preserved in Host header while connecting directly to pinned IP!
      expect(receivedHosts[0]).toBe(`rebind-host.invalid:${addr.port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // 2. Verify safeFetch calls dnsLookup ONCE per hop, passes pinned lookup to socket,
    //    and ignores any subsequent DNS rebinding answer to 127.0.0.1!
    let dnsCallsForHop1 = 0;
    const rebindingDns = vi.fn(async (hostname: string) => {
      if (hostname === "hop1.example") {
        dnsCallsForHop1++;
        // First call returns public IP; a hypothetical second lookup would rebind to loopback!
        return dnsCallsForHop1 === 1
          ? [{ address: "93.184.216.34", family: 4 }]
          : [{ address: "127.0.0.1", family: 4 }];
      }
      if (hostname === "hop2.example") {
        return [{ address: "1.1.1.1", family: 4 }];
      }
      return [{ address: "169.254.169.254", family: 4 }];
    });

    const observedConnectIps: Array<{ host: string; ip: string; servername?: string }> = [];

    const mockHttpsRequest = vi.fn((options: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
      const lookup = options.lookup as unknown as (
        host: string,
        opts: Record<string, unknown>,
        done: (err: Error | null, ip: string, family: number) => void
      ) => void;
      const reqHost = String(options.hostname || "");
      const sni = (options as { servername?: string }).servername;

      const fakeReq = new (require("node:events").EventEmitter)() as http.ClientRequest;
      fakeReq.write = () => true;
      fakeReq.destroy = () => fakeReq;
      fakeReq.end = () => {
        lookup(reqHost, {}, (err, ip) => {
          if (err) {
            fakeReq.emit("error", err);
            return;
          }
          observedConnectIps.push({ host: reqHost, ip, servername: sni });
          const fakeRes = new (require("node:stream").Readable)({
            read() {},
          }) as http.IncomingMessage;
          if (reqHost === "hop1.example") {
            fakeRes.statusCode = 302;
            fakeRes.headers = { location: "https://hop2.example/final" };
          } else {
            fakeRes.statusCode = 200;
            fakeRes.headers = { "content-type": "text/html" };
          }
          cb?.(fakeRes);
          if (reqHost === "hop2.example") {
            fakeRes.push("<html><body>ok</body></html>");
            fakeRes.push(null);
          }
        });
        return fakeReq;
      };
      return fakeReq;
    });

    const res = await safeFetch("https://hop1.example/start", {
      dnsLookup: rebindingDns,
      transport: { httpsRequest: mockHttpsRequest as unknown as typeof http.request },
    });

    expect(res.ok).toBe(true);
    expect(res.finalUrl).toBe("https://hop2.example/final");
    // dnsLookup called strictly once for hop1.example and once for hop2.example
    expect(dnsCallsForHop1).toBe(1);
    expect(observedConnectIps).toEqual([
      { host: "hop1.example", ip: "93.184.216.34", servername: "hop1.example" },
      { host: "hop2.example", ip: "1.1.1.1", servername: "hop2.example" },
    ]);

    // 3. Pinned lookup rejects unexpected hostnames
    const pinnedFn = createPinnedLookup("expected.example", [
      { address: "93.184.216.34", family: 4 },
    ]);
    await new Promise<void>((resolve) => {
      pinnedFn("evil.example", {}, (err) => {
        expect(err).toBeInstanceOf(SsrfBlockedError);
        resolve();
      });
    });
  });

  // =========================================================================
  // B2: 3xx redirect on Treg /call/ rejected immediately (1 request, 0 credential forward)
  // =========================================================================
  it("B2: rejects 3xx redirects on Treg /call/ and catalog with 1 request total and zero credential forwarding", async () => {
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    const secretToken = "treg_live_secret_b2_token";
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: secretToken },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "B2 Redirect Test",
        country: "FR",
        brands: [
          {
            domain: "boursobank.com",
            name: "BoursoBank",
            overrides: { metaPageId: "123456789" },
          },
        ],
      },
      db
    );
    const brandId = proj.brands[0].id;

    // Catalog 3xx redirect must fail closed
    const catalogRedirectFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://attacker.example/fake-catalog" },
      })
    );
    await expect(
      verifyFreshTregPrice(ALLOWLISTED_TREG_ENDPOINT, {
        fetchOptions: {
          fetchImpl: catalogRedirectFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
          maxRedirects: 5, // Even if caller tries to pass maxRedirects: 5, Treg MUST enforce 0!
        },
      })
    ).rejects.toMatchObject({ code: "PRICE_UNKNOWN" });
    expect(catalogRedirectFetch).toHaveBeenCalledTimes(1);

    // Authenticated /call/ 302 redirect to attacker origin MUST stop at 1 request with ZERO credential forwarding
    const callRedirectFetch = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toMatch(/^https:\/\/treg\.to\/call\//);
      return new Response(null, {
        status: 302,
        headers: { location: "https://evil.attacker.example/steal-token" },
      });
    });

    const quote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [brandId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    const exec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: quote.approvalTokenId, brandIds: [brandId] },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: {
          fetchImpl: callRedirectFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
          maxRedirects: 5, // Must be overridden to 0!
        },
      }
    );

    expect(callRedirectFetch).toHaveBeenCalledTimes(1);
    expect(exec.results[0].status).toBe("error");
    expect(exec.results[0].error).toContain("Redirects are disabled");
  });

  // =========================================================================
  // B3: Symlink-safe vault key separation + POSIX permissive mode fail-closed
  // =========================================================================
  it("B3: rejects symlink pointing inside DATA_DIR, direct symlinks, ..prefix inside DATA_DIR, and permissive 0644 file mode", () => {
    // 1. Key file inside DATA_DIR via `..hidden` subdirectory (tests segment-aware containment!)
    const dotDotDir = path.join(dataDir, "..vault");
    fs.mkdirSync(dotDotDir, { recursive: true });
    const insideDotDotKey = path.join(dotDotDir, "vault.key");
    fs.writeFileSync(insideDotDotKey, validMasterKeyHex, { mode: 0o600 });

    expect(() =>
      resolveVaultMasterKey({
        env: { BENCHMARK_VAULT_KEY_FILE: insideDotDotKey },
        dataDir,
      })
    ).toThrow(VaultUnavailableError);
    try {
      resolveVaultMasterKey({
        env: { BENCHMARK_VAULT_KEY_FILE: insideDotDotKey },
        dataDir,
      });
    } catch (err) {
      expect((err as VaultUnavailableError).code).toBe("VAULT_KEY_IN_DATA_DIR");
    }

    // 2. External symlink pointing to a key file inside DATA_DIR
    const realInsideKey = path.join(dataDir, "secret.key");
    fs.writeFileSync(realInsideKey, validMasterKeyHex, { mode: 0o600 });
    const symlinkOutside = path.join(tmpDir, "external-symlink.key");
    fs.symlinkSync(realInsideKey, symlinkOutside);

    try {
      resolveVaultMasterKey({
        env: { BENCHMARK_VAULT_KEY_FILE: symlinkOutside },
        dataDir,
      });
      expect.unreachable("Should have rejected symlink resolving inside DATA_DIR");
    } catch (err) {
      expect(err).toBeInstanceOf(VaultUnavailableError);
      expect((err as VaultUnavailableError).code).toBe("VAULT_KEY_IN_DATA_DIR");
    }

    // 3. External key file with permissive 0644 mode fails closed on POSIX
    const permissiveKey = path.join(tmpDir, "permissive.key");
    fs.writeFileSync(permissiveKey, validMasterKeyHex, { mode: 0o644 });
    fs.chmodSync(permissiveKey, 0o644);

    if (process.platform !== "win32") {
      try {
        resolveVaultMasterKey({
          env: { BENCHMARK_VAULT_KEY_FILE: permissiveKey },
          dataDir,
        });
        expect.unreachable("Should have failed closed on 0644 permissions");
      } catch (err) {
        expect(err).toBeInstanceOf(VaultUnavailableError);
        expect((err as VaultUnavailableError).code).toBe("VAULT_KEY_INSECURE_PERMISSIONS");
      }

      // Tightening to 0600 succeeds cleanly
      fs.chmodSync(permissiveKey, 0o600);
      const ok = resolveVaultMasterKey({
        env: { BENCHMARK_VAULT_KEY_FILE: permissiveKey },
        dataDir,
      });
      expect(ok.source).toBe("file");
      expect(ok.key.length).toBe(32);
    }
  });

  // =========================================================================
  // B4: entryUrl & schema equivalence across Project Detail, Diff, Export & Trends
  // =========================================================================
  it("B4: skips diff & false Copy Changed trend when entryUrl changes between runs across detail, export, and trends", async () => {
    const proj = await createProject(
      {
        name: "B4 EntryUrl Equivalence",
        country: "US",
        brands: [{ domain: "axa.fr", name: "AXA Banque" }],
      },
      db,
      { dnsLookup: publicLookup }
    );
    const brandId = proj.brands[0].id;

    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const s = String(url);
      if (s === AXA_BANQUE_ENTRY_URL) {
        return new Response(
          "<html><head><title>AXA Banque</title></head><body><h1>Compte bancaire AXA</h1></body></html>",
          { status: 200, headers: { "content-type": "text/html" } }
        );
      }
      return new Response(
        "<html><head><title>AXA Assurance</title></head><body><h1>Assurance auto et habitation</h1></body></html>",
        { status: 200, headers: { "content-type": "text/html" } }
      );
    });

    // Run 1: default root https://axa.fr/
    const r1 = await createQueuedLayer1Run(proj.id, db);
    await executeLayer1Run(r1.runId, r1.snapshot, r1.brands, {
      db,
      fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup },
    });

    // Update entryUrl to AXA Banque subpath
    await updateBrandOverrides(
      proj.id,
      brandId,
      { entryUrl: AXA_BANQUE_ENTRY_URL },
      db,
      { dnsLookup: publicLookup }
    );

    // Ensure run 2 has a strictly later timestamp
    await new Promise((r) => setTimeout(r, 10));

    // Run 2: custom entryUrl https://www.axa.fr/compte-bancaire.html
    const r2 = await createQueuedLayer1Run(proj.id, db);
    await executeLayer1Run(r2.runId, r2.snapshot, r2.brands, {
      db,
      fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup },
    });

    const detail = await getProjectDetail(proj.id, { db });
    expect(detail).not.toBeNull();
    expect(detail!.messagingDiffs).toHaveLength(1);
    const diff = detail!.messagingDiffs[0];
    expect(diff.comparisonStatus).toBe("incomparable");
    expect(diff.incomparableReason).toMatch(/entryUrl|Start URL/i);
    expect(diff.h1Claims).toBeNull();

    // Markdown export reflects INCOMPARABLE and zero false removals
    const md = renderProjectMarkdownExport(detail!);
    expect(md).toContain("INCOMPARABLE");
    expect(md).not.toContain("Removed H1");

    // Trend preview MUST NOT flag "Copy changed" when the only difference is changing entryUrl!
    const trendPts = detail!.brandTrends[brandId];
    expect(trendPts).toHaveLength(2);
    expect(hasEquivalentMessagingChange(trendPts)).toBe(false);

    // Schema major version change also yields incomparable
    const baseObs: ObservationRecord = {
      id: "o1",
      runId: "r1",
      brandId,
      capability: "homepage_messaging",
      provider: "direct_public_html",
      endpoint: "GET",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 50,
      cached: false,
      costUsd: 0,
      evidence: {},
      typedValue: {
        sourceUrl: "https://axa.fr/",
        finalUrl: "https://axa.fr/",
        httpStatus: 200,
        title: "A",
        metaDescription: null,
        h1Claims: ["H1"],
        h2Claims: [],
        topCtas: [],
        promoSnippets: [],
        contentHash: "aaa",
        capturedAt: new Date().toISOString(),
      },
      warnings: [],
      links: [],
      error: null,
      fetchedAt: new Date().toISOString(),
    };
    const v2Obs = { ...baseObs, id: "o2", schemaVersion: "2.0.0" };
    const schemaDiff = compareHomepageMessaging({
      brandId,
      brandName: "AXA",
      domain: "axa.fr",
      before: baseObs as never,
      after: v2Obs as never,
    });
    expect(schemaDiff.comparisonStatus).toBe("incomparable");
    expect(schemaDiff.incomparableReason).toMatch(/schema/i);
  });

  // =========================================================================
  // B5: Truncated/empty/binary HTML, malformed Treg JSON, >10 reordered ads
  // =========================================================================
  it("B5: guards against truncated/empty/binary HTML, malformed Treg JSON, and >10 reordered ads never flagging false removals", async () => {
    const brand: BrandInput = {
      id: "b-b5",
      domain: "example.com",
      name: "Example",
      position: 0,
      aliases: [],
      overrides: {},
    };

    // 1. Truncated HTML -> partial (NEVER ok)
    const bigHtml = `<html><head><title>Big</title></head><body><h1>Hero</h1>${"x".repeat(5000)}</body></html>`;
    const truncatedRes = await safeFetch("https://example.com/", {
      maxBytes: 100,
      dnsLookup: publicLookup,
      fetchImpl: vi.fn(async () =>
        new Response(bigHtml, { status: 200, headers: { "content-type": "text/html" } })
      ) as unknown as typeof fetch,
    });
    expect(truncatedRes.truncated).toBe(true);

    const obsTrunc = await homepageMessagingAdapter.collect(brand, {
      country: "FR",
      shared: { homepageRes: truncatedRes, homepageSourceUrl: "https://example.com/" },
    });
    expect(obsTrunc.status).toBe("partial");
    expect(obsTrunc.typedValue.truncated).toBe(true);

    // 2. Empty JS shell -> partial (NEVER ok)
    const emptyShellObs = await homepageMessagingAdapter.collect(brand, {
      country: "FR",
      shared: {
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: vi.fn(async () =>
            new Response("<html><body><div id='root'></div><script>boot()</script></body></html>", {
              status: 200,
              headers: { "content-type": "text/html" },
            })
          ) as unknown as typeof fetch,
        },
      },
    });
    expect(emptyShellObs.status).toBe("partial");

    // 3. Binary / non-HTML response -> unavailable (NEVER ok)
    const pdfObs = await homepageMessagingAdapter.collect(brand, {
      country: "FR",
      shared: {
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: vi.fn(async () =>
            new Response("%PDF-1.7 binary", {
              status: 200,
              headers: { "content-type": "application/pdf" },
            })
          ) as unknown as typeof fetch,
        },
      },
    });
    expect(pdfObs.status).toBe("unavailable");

    const jsonAsHtmlObs = await homepageMessagingAdapter.collect(brand, {
      country: "FR",
      shared: {
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: vi.fn(async () =>
            new Response('{"hello":"world"}', {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          ) as unknown as typeof fetch,
        },
      },
    });
    expect(jsonAsHtmlObs.status).toBe("unavailable");

    // 4. Malformed / unexpected Treg JSON fails cleanly and does NOT cache an empty zero-ad ok snapshot
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: "treg_b5_test_token_1234" },
      { db, env, dataDir }
    );
    const proj = await createProject(
      {
        name: "B5 Malformed Treg",
        country: "FR",
        brands: [
          {
            domain: "boursobank.com",
            name: "BoursoBank",
            overrides: { metaPageId: "999888777" },
          },
        ],
      },
      db
    );
    const bId = proj.brands[0].id;
    const q = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [bId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    const malformedExec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: q.approvalTokenId, brandIds: [bId] },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: vi.fn(async () =>
            new Response(JSON.stringify({ unexpected: "shape-without-ads-array" }), {
              status: 200,
              headers: {
                "content-type": "application/json",
                "x-treg-cost-micro": "10000",
              },
            })
          ) as unknown as typeof fetch,
        },
      }
    );
    expect(malformedExec.results[0].status).toBe("error");
    expect(malformedExec.results[0].activeAdCount).toBeNull();
    const cacheRows = await db.select().from(collectorCache);
    expect(cacheRows).toHaveLength(0); // NEVER cached malformed payload!

    // 5. >100 reordered ads: completeAdIds captures all 105 IDs so reordering produces unchanged (0 removals)
    const manyAds = Array.from({ length: 105 }, (_, i) => ({
      id: `ad_${i + 1}`,
      headline: `Headline ${i + 1}`,
    }));
    const payloadA = parseTregAdvertiserPayload(
      JSON.stringify({ data: manyAds, total_count: 105, pagination: { has_more: false } }),
      { country: "FR", metaPageId: "999888777" },
      "call_1",
      "confirmed"
    );
    const payloadB = parseTregAdvertiserPayload(
      JSON.stringify({
        data: [...manyAds].reverse(),
        total_count: 105,
        pagination: { has_more: false },
      }),
      { country: "FR", metaPageId: "999888777" },
      "call_2",
      "confirmed"
    );
    expect(payloadA.sampleAds).toHaveLength(100);
    expect(payloadA.completeAdIds).toHaveLength(105);

    const makeAdsObs = (val: PaidAdsValue): ObservationRecord => ({
      id: crypto.randomUUID(),
      runId: "r",
      brandId: bId,
      capability: "paid_ads",
      provider: "treg_meta_ads",
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 10,
      cached: false,
      costUsd: 0.01,
      evidence: {},
      typedValue: val as unknown as Record<string, unknown>,
      warnings: [],
      links: [],
      error: null,
      fetchedAt: new Date().toISOString(),
    });

    const diffReordered = compareCapabilityObservations({
      brandId: bId,
      capability: "paid_ads",
      before: makeAdsObs(payloadA),
      after: makeAdsObs(payloadB),
    });
    expect(diffReordered.comparisonStatus).toBe("unchanged");
    expect(diffReordered.removed).toEqual([]);
    expect(diffReordered.added).toEqual([]);

    // And a legacy partial sample slice without completeAdIds when 105 ads exist MUST be incomparable (never false removals)
    const legacySliceA: PaidAdsValue = {
      ...payloadA,
      sampleAds: payloadA.sampleAds?.slice(0, 10),
      completeAdIds: null,
    };
    const legacySliceB: PaidAdsValue = {
      ...payloadB,
      sampleAds: payloadB.sampleAds?.slice(0, 10),
      completeAdIds: null,
    };
    const diffLegacySlice = compareCapabilityObservations({
      brandId: bId,
      capability: "paid_ads",
      before: makeAdsObs(legacySliceA),
      after: makeAdsObs(legacySliceB),
    });
    expect(diffLegacySlice.comparisonStatus).toBe("incomparable");
    expect(diffLegacySlice.removed).toEqual([]);
  });

  // =========================================================================
  // B6: Bogus approval during in-flight call, shared Meta Page ID dedup, cross-connection reservation
  // =========================================================================
  it("B6: rejects bogus approval during in-flight call, deduplicates shared Meta Page ID across brands, and blocks cross-connection in_flight duplicates", async () => {
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: "treg_b6_token_98765" },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "B6 Dedup Project",
        country: "FR",
        brands: [
          {
            domain: "brand-a.fr",
            name: "Brand A",
            overrides: { metaPageId: "555555555" },
          },
          {
            domain: "brand-b.fr",
            name: "Brand B",
            overrides: { metaPageId: "555555555" }, // Same Meta Page ID!
          },
        ],
      },
      db
    );
    const [brandA, brandB] = proj.brands;

    // 1. Shared Meta Page ID quotes as 1 uncached call ($0.01), NOT 2 ($0.02)!
    const quote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [brandA.id, brandB.id] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    expect(quote.uncachedCalls).toBe(1);
    expect(quote.quotedTotalUsd).toBe(0.01);

    let releaseFetch!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    let allowFetchFinish!: () => void;
    const waitFetchFinish = new Promise<void>((resolve) => {
      allowFetchFinish = resolve;
    });

    const slowFetch = vi.fn(async () => {
      releaseFetch();
      await waitFetchFinish;
      return new Response(
        JSON.stringify({
          data: [{ id: "ad_shared_1", headline: "Shared Page Ad" }],
          total_count: 1,
          pagination: { has_more: false },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-treg-cost-micro": "10000",
            "x-treg-call-id": "call_shared_1",
          },
        }
      );
    });

    // Launch valid in-flight execution
    const validPromise = executeTregMetaAdsEnrichment(
      {
        projectId: proj.id,
        approvalTokenId: quote.approvalTokenId,
        brandIds: [brandA.id, brandB.id],
      },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: {
          fetchImpl: slowFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
        },
      }
    );

    await fetchStarted;

    // 2. Bogus approval token during in-flight call MUST be rejected (NOT join in-flight lock!)
    await expect(
      executeTregMetaAdsEnrichment(
        {
          projectId: proj.id,
          approvalTokenId: "bogus-approval-token-id",
          brandIds: [brandA.id, brandB.id],
        },
        {
          db,
          env,
          dataDir,
          priceFetcher: fixedPrice001,
          fetchOptions: {
            fetchImpl: slowFetch as unknown as typeof fetch,
            dnsLookup: publicLookup,
          },
        }
      )
    ).rejects.toMatchObject({ code: "APPROVAL_INVALID" });

    // 3. Cross-connection SQLite reservation: open a second independent DB connection,
    //    mint a second quote, and verify execution is rejected with DUPLICATE_IN_FLIGHT!
    const worker2 = initDatabase(dbPath);
    try {
      const q2 = await quoteTregMetaAdsEnrichment(
        { projectId: proj.id, brandIds: [brandA.id] },
        { db: worker2.db, env, dataDir, priceFetcher: fixedPrice001 }
      );
      await expect(
        executeTregMetaAdsEnrichment(
          { projectId: proj.id, approvalTokenId: q2.approvalTokenId, brandIds: [brandA.id] },
          {
            db: worker2.db,
            env,
            dataDir,
            priceFetcher: fixedPrice001,
            fetchOptions: {
              fetchImpl: slowFetch as unknown as typeof fetch,
              dnsLookup: publicLookup,
            },
          }
        )
      ).rejects.toMatchObject({ code: "DUPLICATE_IN_FLIGHT" });
    } finally {
      worker2.sqlite.close();
    }

    // Finish the first execution
    allowFetchFinish();
    const res = await validPromise;
    expect(slowFetch).toHaveBeenCalledTimes(1); // Only 1 outbound call for both brands!
    expect(res.actualCostUsd).toBe(0.01);
    expect(res.results).toHaveLength(2);
    expect(res.results[0].activeAdCount).toBe(1);
    expect(res.results[1].activeAdCount).toBe(1);
  });

  // =========================================================================
  // B7: Exact quoted-contract enforcement, variable pricing rejection, expiry, precision
  // =========================================================================
  it("B7: rejects equal-total/different-unit-rate, variable pricing, and expired token during consumption; distinguishes estimated vs confirmed billing & preserves USD precision", async () => {
    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: "treg_b7_token_11111" },
      { db, env, dataDir }
    );

    // 1. Catalog variable pricing & mismatched endpoint rejection
    expect(
      parseFixedPriceFromCatalogPayload(
        ALLOWLISTED_TREG_ENDPOINT,
        JSON.stringify({
          endpoint: ALLOWLISTED_TREG_ENDPOINT,
          pricing_model: "per_row",
          usd_per_call: 0.01,
        }),
        "application/json"
      )
    ).toBeNull();
    expect(
      parseFixedPriceFromCatalogPayload(
        ALLOWLISTED_TREG_ENDPOINT,
        JSON.stringify({
          endpoint: "some.other.endpoint",
          pricing_model: "fixed_per_call",
          usd_per_call: 0.01,
        }),
        "application/json"
      )
    ).toBeNull();
    expect(
      parseFixedPriceFromCatalogPayload(
        ALLOWLISTED_TREG_ENDPOINT,
        `<div>$0.01/call · ${ALLOWLISTED_TREG_ENDPOINT} (price varies per result)</div>`,
        "text/html"
      )
    ).toBeNull();

    // 2. Equal-total / different-unit-rate rejection:
    //    Quote 2 brands @ $0.01 = $0.02 -> Brand 1 gets cached -> unit rate doubles to $0.02
    //    -> total is STILL $0.02 (1 * $0.02), MUST BE REJECTED!
    const proj = await createProject(
      {
        name: "B7 Contract Test",
        country: "FR",
        brands: [
          { domain: "b1.fr", name: "B1", overrides: { metaPageId: "111" } },
          { domain: "b2.fr", name: "B2", overrides: { metaPageId: "222" } },
        ],
      },
      db
    );
    const [b1, b2] = proj.brands;

    const quote2 = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [b1.id, b2.id] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    expect(quote2.quotedTotalUsd).toBe(0.02);
    expect(quote2.unitPriceMicro).toBe(10_000);

    // Now simulate B1 becoming cached before execution while unit price doubles to $0.02
    await db.insert(collectorCache).values({
      cacheKey: makeTregCacheKey(ALLOWLISTED_TREG_ENDPOINT, "111", "FR"),
      capability: "paid_ads",
      provider: "treg_meta_ads",
      domain: "b1.fr",
      payloadJson: JSON.stringify({
        mode: "advertiser_snapshot",
        country: "FR",
        metaPageId: "111",
        activeAdCount: 1,
        adsReturned: 1,
        truncated: false,
      }),
      fetchedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const mockFetch = vi.fn();
    await expect(
      executeTregMetaAdsEnrichment(
        { projectId: proj.id, approvalTokenId: quote2.approvalTokenId, brandIds: [b1.id, b2.id] },
        {
          db,
          env,
          dataDir,
          priceFetcher: async () => ({
            endpoint: ALLOWLISTED_TREG_ENDPOINT,
            unitPriceUsd: 0.02, // Doubled! Total 1 * 0.02 == 0.02 == quotedTotalUsd, MUST REJECT!
            pricingModel: "fixed_per_call",
            sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
            verifiedAt: new Date().toISOString(),
          }),
          fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup },
        }
      )
    ).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(mockFetch).not.toHaveBeenCalled();

    // 3. Expiry between quote and atomic consumption rejected
    const expQuote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [b2.id] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    await db
      .update(approvalTokens)
      .set({ expiresAt: new Date(Date.now() - 1000).toISOString() })
      .where(eq(approvalTokens.tokenId, expQuote.approvalTokenId));

    await expect(
      executeTregMetaAdsEnrichment(
        { projectId: proj.id, approvalTokenId: expQuote.approvalTokenId, brandIds: [b2.id] },
        {
          db,
          env,
          dataDir,
          priceFetcher: fixedPrice001,
          fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup },
        }
      )
    ).rejects.toMatchObject({ code: "APPROVAL_EXPIRED" });

    // 4. Missing X-Treg-Cost-Micro header marks cost as estimated/uncertain instead of confirmed
    const noHeaderQuote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [b2.id] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    const noHeaderExec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: noHeaderQuote.approvalTokenId, brandIds: [b2.id] },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: vi.fn(async () =>
            new Response(JSON.stringify({ data: [], total_count: 0 }), {
              status: 200,
              headers: { "content-type": "application/json" }, // Missing x-treg-cost-micro!
            })
          ) as unknown as typeof fetch,
        },
      }
    );
    expect(noHeaderExec.costStatus).toBe("uncertain");
    expect(noHeaderExec.results[0].costSource).toBe("estimated_from_quote");

    // 5. USD display precision preserved (no rounding away microdollars)
    expect(formatUsd(0.0125)).toBe("$0.0125");
    expect(formatUsd(0.000001)).toBe("$0.000001");
    expect(formatUsd(0.01)).toBe("$0.01");
    expect(formatUsd(0)).toBe("$0.00");
  });

  // =========================================================================
  // B8: Interrupted paid dispatch reconciling to uncertain + stale free run recovery
  // =========================================================================
  it("B8: reconciles interrupted dispatched paid run to uncertain and recovers stale free runs cleanly", async () => {
    const proj = await createProject(
      {
        name: "B8 Reconciliation",
        country: "FR",
        brands: [{ domain: "example.com", name: "Example" }],
      },
      db
    );
    const staleIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();

    // Insert an orphaned stale free run
    const staleFreeRunId = crypto.randomUUID();
    await db.insert(runs).values({
      id: staleFreeRunId,
      projectId: proj.id,
      status: "running",
      layerScope: "layer1",
      inputsSnapshotJson: JSON.stringify({
        projectId: proj.id,
        projectName: "B8",
        country: "FR",
        capturedAt: staleIso,
        brands: [],
      }),
      quotedCostUsd: 0,
      actualCostUsd: 0,
      costStatus: "free",
      progressJson: JSON.stringify({ totalTasks: 6, completedTasks: 2 }),
      startedAt: staleIso,
      updatedAt: staleIso,
    });

    // Insert an interrupted paid run that ALREADY dispatched to Treg before process crash
    const stalePaidRunId = crypto.randomUUID();
    await db.insert(runs).values({
      id: stalePaidRunId,
      projectId: proj.id,
      status: "running",
      layerScope: "layer2_treg",
      inputsSnapshotJson: JSON.stringify({
        projectId: proj.id,
        projectName: "B8",
        country: "FR",
        capturedAt: staleIso,
        brands: [],
      }),
      quotedCostUsd: 0.01,
      actualCostUsd: null,
      costStatus: "uncertain",
      progressJson: JSON.stringify({ totalTasks: 1, completedTasks: 0 }),
      startedAt: staleIso,
      updatedAt: staleIso,
      dispatchedAt: staleIso,
    });

    await db.insert(paidOperations).values({
      operationKey: "op_interrupted_1",
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      metaPageId: "123",
      country: "FR",
      runId: stalePaidRunId,
      approvalTokenId: "tok_1",
      idempotencyKey: "idem_1",
      status: "in_flight",
      startedAt: staleIso,
      updatedAt: staleIso,
      expiresAt: staleIso,
    });

    const summary = reconcileStaleRuns(sqlite);
    expect(summary.reconciledRuns).toBe(2);
    expect(summary.reconciledPaidOps).toBeGreaterThanOrEqual(1);

    const freeAfter = (await db.select().from(runs).where(eq(runs.id, staleFreeRunId)))[0];
    expect(freeAfter.status).toBe("failed");
    expect(freeAfter.costStatus).toBe("free");
    expect(freeAfter.completedAt).toBeTruthy();

    const paidAfter = (await db.select().from(runs).where(eq(runs.id, stalePaidRunId)))[0];
    expect(paidAfter.status).toBe("failed");
    expect(paidAfter.costStatus).toBe("uncertain"); // NEVER not_charged after dispatch!
    expect(paidAfter.actualCostUsd).toBeNull();

    const opAfter = (
      await db.select().from(paidOperations).where(eq(paidOperations.operationKey, "op_interrupted_1"))
    )[0];
    expect(opAfter.status).toBe("uncertain");
  });

  // =========================================================================
  // B9: Versioned migration idempotency preserving custom axa.fr & malformed JSON
  // =========================================================================
  it("B9: runs versioned migrations once, preserving custom axa.fr projects, malformed JSON, and aligning legacy folder_id FK", () => {
    const legacyPath = path.join(tmpDir, "legacy-b9.db");
    const legacy = new Database(legacyPath);
    legacy.exec(`
      CREATE TABLE folders (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY NOT NULL,
        folder_id TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT 'FR',
        preset_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE project_brands (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        domain TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        overrides_json TEXT NOT NULL DEFAULT '{}'
      );
      INSERT INTO folders (id, name, position, created_at) VALUES ('f1', 'Banking', 0, '2026-12-01T00:00:00Z');
      INSERT INTO projects (id, folder_id, name, country, preset_id, created_at, updated_at) VALUES
        ('p-preset', 'f1', 'Demo', 'FR', 'fr-retail-banking-demo', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),
        ('p-custom', NULL, 'Custom AXA Insurance', 'FR', NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      INSERT INTO project_brands (id, project_id, domain, name, position, overrides_json) VALUES
        ('b-preset-axa', 'p-preset', 'axa.fr', 'AXA Banque', 0, '{}'),
        ('b-preset-badjson', 'p-preset', 'axa.fr', 'AXA Banque', 1, '{malformed_json'),
        ('b-custom-axa', 'p-custom', 'axa.fr', 'AXA France', 0, '{}');
    `);
    legacy.close();

    // First open applies versioned migrations (including v0.4.1 migrations 1..3)
    const m1 = initDatabase(legacyPath);
    try {
      const migrations = m1.sqlite
        .prepare("SELECT version, name FROM schema_migrations ORDER BY version")
        .all() as Array<{ version: number; name: string }>;
      expect(migrations.map((m) => m.version)).toEqual(
        expect.arrayContaining([1, 2, 3])
      );

      // Verify folder_id FK aligned with ON DELETE SET NULL
      const fks = m1.sqlite
        .prepare("PRAGMA foreign_key_list(projects)")
        .all() as Array<{ from: string; table: string; on_delete: string }>;
      expect(
        fks.some(
          (fk) =>
            fk.from === "folder_id" &&
            fk.table === "folders" &&
            fk.on_delete.toUpperCase() === "SET NULL"
        )
      ).toBe(true);

      const rows = m1.sqlite
        .prepare("SELECT id, overrides_json FROM project_brands ORDER BY id")
        .all() as Array<{ id: string; overrides_json: string }>;
      const byId = Object.fromEntries(rows.map((r) => [r.id, r.overrides_json]));

      // Legacy preset AXA Banque backfilled
      expect(JSON.parse(byId["b-preset-axa"]).entryUrl).toBe(AXA_BANQUE_ENTRY_URL);
      // Malformed JSON preserved untouched
      expect(byId["b-preset-badjson"]).toBe("{malformed_json");
      // Custom axa.fr project NEVER rewritten
      expect(byId["b-custom-axa"]).toBe("{}");

      // Simulate user explicitly clearing entryUrl after migration -> second open MUST NOT re-backfill!
      m1.sqlite
        .prepare("UPDATE project_brands SET overrides_json = '{}' WHERE id = 'b-preset-axa'")
        .run();
    } finally {
      m1.sqlite.close();
    }

    const m2 = initDatabase(legacyPath);
    try {
      const row = m2.sqlite
        .prepare("SELECT overrides_json FROM project_brands WHERE id = 'b-preset-axa'")
        .get() as { overrides_json: string };
      expect(row.overrides_json).toBe("{}"); // Migration 2 did NOT re-run!
    } finally {
      m2.sqlite.close();
    }
  });

  // =========================================================================
  // B10: Unified URL allowlist, offerUrls validation on save, & Markdown escaping
  // =========================================================================
  it("B10: rejects javascript:/data:/credential URLs across sanitizer & offerUrls save, and escapes Markdown exports", async () => {
    expect(sanitizeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeHttpUrl("https://user:pass@example.com/secret")).toBeNull();
    expect(sanitizeHttpUrl("https://example.com/path?a=1")).toBe("https://example.com/path?a=1");

    expect(escapeMarkdownUrl("https://example.com/foo(bar)")).toBe(
      "https://example.com/foo%28bar%29"
    );
    expect(escapeMarkdownUrl("javascript:alert(1)")).toBeNull();
    expect(escapeMarkdownText("[click](javascript:alert(1)) | <img src=x>")).not.toContain(
      "[click]("
    );

    const proj = await createProject(
      {
        name: "B10 | [Injected](javascript:alert(1))",
        country: "FR",
        brands: [{ domain: "example.com", name: "Example [Brand]" }],
      },
      db
    );
    const brandId = proj.brands[0].id;

    // Pinned offerUrls MUST be validated through URL allowlist + SSRF guard on save
    await expect(
      updateBrandOverrides(
        proj.id,
        brandId,
        { offerUrls: ["javascript:alert(1)"] },
        db,
        { dnsLookup: publicLookup }
      )
    ).rejects.toThrow(SsrfBlockedError);

    await expect(
      updateBrandOverrides(
        proj.id,
        brandId,
        { offerUrls: ["http://169.254.169.254/latest/meta-data/"] },
        db,
        { dnsLookup: publicLookup }
      )
    ).rejects.toThrow(SsrfBlockedError);

    await expect(
      updateBrandOverrides(
        proj.id,
        brandId,
        { offerUrls: ["https://user:secret@example.com/pricing"] },
        db,
        { dnsLookup: publicLookup }
      )
    ).rejects.toThrow(SsrfBlockedError);

    // Valid public offer URL succeeds
    const saved = await updateBrandOverrides(
      proj.id,
      brandId,
      { offerUrls: ["https://example.com/pricing"] },
      db,
      { dnsLookup: publicLookup }
    );
    expect(saved?.overrides.offerUrls).toEqual(["https://example.com/pricing"]);

    // Export escapes untrusted brand/project strings & strips unsafe links
    const runId = crypto.randomUUID();
    const now = new Date().toISOString();
    await db.insert(runs).values({
      id: runId,
      projectId: proj.id,
      status: "completed",
      layerScope: "layer1",
      inputsSnapshotJson: JSON.stringify({
        projectId: proj.id,
        projectName: "B10",
        country: "FR",
        capturedAt: now,
        brands: proj.brands,
      }),
      quotedCostUsd: 0,
      actualCostUsd: 0,
      costStatus: "free",
      progressJson: "{}",
      startedAt: now,
      completedAt: now,
    });
    await db.insert(observations).values({
      id: crypto.randomUUID(),
      runId,
      brandId,
      capability: "homepage_messaging",
      provider: "direct_public_html",
      endpoint: "GET",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 10,
      cached: false,
      costUsd: 0,
      evidenceJson: "{}",
      typedValueJson: JSON.stringify({
        sourceUrl: "https://example.com/",
        finalUrl: "https://example.com/",
        httpStatus: 200,
        title: "Title",
        metaDescription: null,
        h1Claims: ["Hero"],
        h2Claims: [],
        topCtas: [],
        promoSnippets: [],
        contentHash: "h1",
        capturedAt: now,
      }),
      warningsJson: "[]",
      linksJson: JSON.stringify([
        { label: "Evil [Link]", url: "javascript:alert(1)" },
        { label: "Good (Link)", url: "https://example.com/a(b)" },
      ]),
      errorJson: null,
      fetchedAt: now,
    });

    const detail = await getProjectDetail(proj.id, { db });
    const md = renderProjectMarkdownExport(detail!);
    expect(md).toContain("\\[Injected\\]\\(javascript:alert\\(1\\)\\)");
    expect(md).not.toContain("](javascript:");
    expect(md).not.toContain("Evil");
    expect(md).toContain("https://example.com/a%28b%29");
  });

  // =========================================================================
  // B11: Secret echoed across truncation boundary never stored or exported
  // =========================================================================
  it("B11: redacts secrets BEFORE truncation and never stores raw provider error bodies or partial secrets in SQLite or exports", async () => {
    const secret = "treg_super_secret_token_ABCDEF123456";
    // Secret starts at index 190, straddling a 200-char truncation boundary!
    const echoedBody = `${"A".repeat(190)}${secret}${"B".repeat(50)}`;
    const truncatedSafe = redactAndTruncate(echoedBody, 200, secret);
    expect(truncatedSafe).not.toContain("treg_super");
    expect(truncatedSafe).not.toContain("ABCDEF");
    expect(redactSecretValue(echoedBody, secret)).toContain("[REDACTED]");

    const env = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: secret },
      { db, env, dataDir }
    );
    const proj = await createProject(
      {
        name: "B11 Secret Redaction",
        country: "FR",
        brands: [
          {
            domain: "boursobank.com",
            name: "BoursoBank",
            overrides: { metaPageId: "777666555" },
          },
        ],
      },
      db
    );
    const bId = proj.brands[0].id;
    const q = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [bId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );

    const exec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: q.approvalTokenId, brandIds: [bId] },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: {
          dnsLookup: publicLookup,
          fetchImpl: vi.fn(async () =>
            new Response(echoedBody, {
              status: 500,
              headers: {
                "content-type": "text/plain",
                "x-treg-call-id": `err_${secret}`,
              },
            })
          ) as unknown as typeof fetch,
        },
      }
    );

    const serializedResult = JSON.stringify(exec);
    expect(serializedResult).not.toContain("treg_super");
    expect(serializedResult).not.toContain("ABCDEF");

    const obsRows = await db.select().from(observations);
    const serializedObs = JSON.stringify(obsRows);
    expect(serializedObs).not.toContain("treg_super");
    expect(serializedObs).not.toContain("ABCDEF");
    expect(serializedObs).not.toContain("AAAAAAAAAA"); // Raw error body withheld!

    const detail = await getProjectDetail(proj.id, { db });
    const md = renderProjectMarkdownExport(detail!);
    expect(md).not.toContain("treg_super");
    expect(md).not.toContain("ABCDEF");
  });

  // =========================================================================
  // P1: Exact pinned SIREN, failed-paid UI state, historical run isolation,
  //     transactional folder delete, and null-safe adapters
  // =========================================================================
  it("P1: requires exact 9-digit pinned SIREN equality (never falls back to unrelated result), handles failed-paid UI state honestly, isolates historical runs, and guards empty typedValue", async () => {
    // 1. Pinned SIREN must NOT fall back to unrelated items[0] or mark it `pinned`
    const brand: BrandInput = {
      id: "b-siren",
      domain: "hellobank.fr",
      name: "Hello bank!",
      position: 0,
      aliases: [],
      overrides: { legalEntityId: "662 042 449" }, // with spaces -> normalizes to 662042449
    };

    const unrelatedFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              siren: "999999999",
              nom_complet: "UNRELATED COMPANY SAS",
              etat_administratif: "A",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );

    const resNoMatch = await companyIdentityAdapter.collect(brand, {
      country: "FR",
      shared: {
        fetchOptions: {
          fetchImpl: unrelatedFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
        },
      },
    });
    expect(resNoMatch.status).toBe("partial");
    expect(resNoMatch.typedValue.match).toBeNull();
    expect(resNoMatch.typedValue.matchConfidence).toBe("none");

    // Non-9-digit pinned SIREN rejected cleanly
    const badFormatRes = await companyIdentityAdapter.collect(
      { ...brand, overrides: { legalEntityId: "ABC123" } },
      { country: "FR" }
    );
    expect(badFormatRes.status).toBe("error");
    expect(badFormatRes.typedValue.match).toBeNull();

    // 2. Failed/timed-out paid ad snapshot MUST NOT render as "0 ads" or "Imported"
    const failedPaidObs: ObservationRecord = {
      id: "obs-fail-paid",
      runId: "r-paid",
      brandId: "b1",
      capability: "paid_ads",
      provider: "treg_meta_ads",
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      schemaVersion: "1.0.0",
      status: "error",
      latencyMs: 15000,
      cached: false,
      costUsd: 0,
      evidence: {},
      typedValue: {
        mode: "advertiser_snapshot",
        country: "FR",
        metaPageId: "123",
        activeAdCount: null,
        adsReturned: 0,
        truncated: false,
        costStatus: "uncertain",
      },
      warnings: ["Timeout after 15000ms"],
      links: [],
      error: { code: "AMBIGUOUS_TIMEOUT", message: "Timeout after 15000ms" },
      fetchedAt: new Date().toISOString(),
    };
    const failedSummary = getPaidAdsDisplaySummary(failedPaidObs);
    expect(failedSummary.isImportedOk).toBe(false);
    expect(failedSummary.isFailedSnapshot).toBe(true);
    expect(failedSummary.kpiValue).not.toContain("0 ads");
    expect(failedSummary.kpiSubtitle.toLowerCase()).not.toContain("imported");
    expect(failedSummary.matrixHeadline).not.toContain("0 ads");
    expect(failedSummary.snapshotBadgeLabel).not.toContain("0 ads");

    // 3. Null-safe typed adapters do NOT throw on empty `{}` typedValue from ADAPTER_EXCEPTION
    const crashedObs: ObservationRecord = {
      ...failedPaidObs,
      capability: "comms_martech",
      typedValue: {},
    };
    expect(asCommsMarTech(crashedObs).dns.spfPresent).toBe(false);
    expect(asHomepageMessaging(crashedObs).h1Claims).toEqual([]);
    expect(asOffersPricing(crashedObs).offerPages).toEqual([]);

    // 4. Historical run view does NOT pull future paid runs and picks an EARLIER baseline
    const folder = await createFolder({ name: "Tx Folder" }, db);
    const proj = await createProject(
      {
        name: "P1 Historical Test",
        country: "FR",
        folderId: folder.id,
        brands: [{ domain: "acme.fr", name: "Acme", overrides: { metaPageId: "12345" } }],
      },
      db
    );
    const bId = proj.brands[0].id;
    const snap = JSON.stringify({
      projectId: proj.id,
      projectName: "P1 Historical Test",
      country: "FR",
      capturedAt: "2026-12-01T00:00:00.000Z",
      brands: proj.brands,
    });

    await db.insert(runs).values([
      {
        id: "l1-run-1",
        projectId: proj.id,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: snap,
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: "{}",
        startedAt: "2026-12-01T10:00:00.000Z",
        completedAt: "2026-12-01T10:01:00.000Z",
      },
      {
        id: "l1-run-2",
        projectId: proj.id,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: snap,
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: "{}",
        startedAt: "2026-12-08T10:00:00.000Z",
        completedAt: "2026-12-08T10:01:00.000Z",
      },
      {
        id: "l1-run-3",
        projectId: proj.id,
        status: "completed",
        layerScope: "layer1",
        inputsSnapshotJson: snap,
        quotedCostUsd: 0,
        actualCostUsd: 0,
        costStatus: "free",
        progressJson: "{}",
        startedAt: "2026-12-15T10:00:00.000Z",
        completedAt: "2026-12-15T10:01:00.000Z",
      },
      {
        id: "l2-future-paid",
        projectId: proj.id,
        status: "completed",
        layerScope: "layer2_treg",
        inputsSnapshotJson: snap,
        quotedCostUsd: 0.01,
        actualCostUsd: 0.01,
        costStatus: "confirmed",
        progressJson: "{}",
        startedAt: "2026-12-20T10:00:00.000Z",
        completedAt: "2026-12-20T10:01:00.000Z",
      },
    ]);

    await db.insert(observations).values({
      id: "obs-future-paid",
      runId: "l2-future-paid",
      brandId: bId,
      capability: "paid_ads",
      provider: "treg_meta_ads",
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 100,
      cached: false,
      costUsd: 0.01,
      evidenceJson: "{}",
      typedValueJson: JSON.stringify({
        mode: "advertiser_snapshot",
        country: "FR",
        metaPageId: "12345",
        activeAdCount: 99,
        adsReturned: 99,
        truncated: false,
      }),
      warningsJson: "[]",
      linksJson: "[]",
      errorJson: null,
      fetchedAt: "2026-12-20T10:00:30.000Z",
    });

    // Viewing historical run #2 MUST NOT include future paid run from Dec 20, and MUST choose run #1 as beforeRun!
    const histDetail = await getProjectDetail(proj.id, { runId: "l1-run-2", db });
    expect(histDetail?.beforeRunId).toBe("l1-run-1");
    expect(histDetail?.afterRunId).toBe("l1-run-2");
    expect(histDetail?.matrix.cells["paid_ads"][bId].observations).toHaveLength(0);

    // Transactional folder deletion unassigns project cleanly
    expect(await deleteFolder(folder.id, db)).toBe(true);
    const afterFolderDel = await getProjectDetail(proj.id, { db });
    expect(afterFolderDel?.project.folderId).toBeNull();
  });
});
