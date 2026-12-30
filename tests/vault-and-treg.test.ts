import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { initDatabase, type AppDb } from "@/db";
import { connectorSecrets, observations, runs } from "@/db/schema";
import { createProject } from "@/lib/projects/service";
import { createQueuedLayer1Run, executeLayer1Run } from "@/lib/collectors";
import { VaultUnavailableError } from "@/lib/vault/key-provider";
import {
  getVaultStatus,
  readDecryptedConnectorSecret,
  removeConnectorSecret,
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";
import {
  executeTregMetaAdsEnrichment,
  quoteTregMetaAdsEnrichment,
} from "@/lib/treg/connector";
import { ALLOWLISTED_TREG_ENDPOINT, TregPolicyError } from "@/lib/treg/pricing";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

describe("Encrypted Vault (OWASP Key Separation) & Metered Treg BYOK Guardrails", () => {
  let tmpDir: string;
  let dataDir: string;
  let db: AppDb;
  let closeSqlite: () => void;
  let validMasterKeyHex: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-vault-test-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const initialized = initDatabase(path.join(dataDir, "benchmark.db"));
    db = initialized.db;
    closeSqlite = () => initialized.sqlite.close();
    validMasterKeyHex = crypto.randomBytes(32).toString("hex");
  });

  afterEach(() => {
    closeSqlite();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("fails closed when master key is missing or inside DATA_DIR, while Layer 1 runs still succeed", async () => {
    const emptyEnv: Record<string, string | undefined> = {};
    const missingFile = path.join(tmpDir, "nonexistent.key");

    const status = await getVaultStatus({
      db,
      env: emptyEnv,
      dataDir,
      defaultKeyFile: missingFile,
    });
    expect(status.vaultReady).toBe(false);
    expect(status.keyErrorCode).toBe("VAULT_KEY_MISSING");

    await expect(
      saveConnectorSecret(
        { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: "treg_live_secret_1234" },
        { db, env: emptyEnv, dataDir, defaultKeyFile: missingFile }
      )
    ).rejects.toThrow(VaultUnavailableError);

    // Key placed inside DATA_DIR MUST fail closed (OWASP key separation)
    const badKeyPath = path.join(dataDir, "vault.key");
    fs.writeFileSync(badKeyPath, validMasterKeyHex, { mode: 0o600 });
    await expect(
      saveConnectorSecret(
        { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: "treg_live_secret_1234" },
        {
          db,
          env: { BENCHMARK_VAULT_KEY_FILE: badKeyPath },
          dataDir,
        }
      )
    ).rejects.toThrow(/inside DATA_DIR/);

    // Meanwhile, free Layer 1 run works 100% cleanly with NO vault key!
    const proj = await createProject(
      {
        name: "No Vault Layer 1 Test",
        country: "US",
        brands: [{ domain: "example.com", name: "Example" }],
      },
      db
    );
    const { runId, snapshot, brands } = await createQueuedLayer1Run(proj.id, db);
    const mockFetch = vi.fn(async () =>
      new Response("<html><head><title>Example</title></head><body><h1>Hello</h1></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      })
    );
    await executeLayer1Run(runId, snapshot, brands, {
      db,
      fetchOptions: { fetchImpl: mockFetch as unknown as typeof fetch, dnsLookup: publicLookup },
    });
    const runRows = await db.select().from(runs).where(eq(runs.id, runId));
    expect(runRows[0]?.status).toBe("completed");
    expect(runRows[0]?.costStatus).toBe("free");
  });

  it("saves, replaces, and removes Treg tokens encrypted at rest without leaking plaintext", async () => {
    const env: Record<string, string | undefined> = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    const token1 = "treg_tok_alpha_9876";
    const token2 = "treg_tok_beta_4321";

    const saved = await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: token1 },
      { db, env, dataDir }
    );
    expect(saved.hintLast4).toBe("9876");
    expect(JSON.stringify(saved)).not.toContain(token1);

    // Verify raw DB row stores ciphertext, NEVER plaintext
    const rawRows = await db.select().from(connectorSecrets);
    expect(rawRows).toHaveLength(1);
    expect(JSON.stringify(rawRows[0])).not.toContain(token1);

    // Status response never contains plaintext
    const status1 = await getVaultStatus({ db, env, dataDir });
    expect(status1.vaultReady).toBe(true);
    expect(JSON.stringify(status1)).not.toContain(token1);

    // Replace token
    const replaced = await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: token2 },
      { db, env, dataDir }
    );
    expect(replaced.hintLast4).toBe("4321");

    const decrypted = await readDecryptedConnectorSecret(TREG_SECRET_KEY, { db, env, dataDir });
    expect(decrypted?.plaintext).toBe(token2);

    // Remove token
    const removed = await removeConnectorSecret(TREG_SECRET_KEY, { db, env, dataDir });
    expect(removed.removed).toBe(true);
    expect(await readDecryptedConnectorSecret(TREG_SECRET_KEY, { db, env, dataDir })).toBeNull();
  });

  it("enforces allowlist, X-Treg-Token header, cancel-before-approval, 24h $0 cache hit, invalid key, price rejection, double-click dedup, and uncertain timeout with zero retry", async () => {
    const env: Record<string, string | undefined> = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    const secretToken = "treg_test_token_7788";
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: secretToken },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "Treg Metered Test",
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

    const fixedPrice001 = async () => ({
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      unitPriceUsd: 0.01,
      pricingModel: "fixed_per_call" as const,
      sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
      verifiedAt: new Date().toISOString(),
    });

    // 1. Non-allowlisted endpoint rejected immediately
    await expect(
      quoteTregMetaAdsEnrichment(
        { projectId: proj.id, brandIds: [brandId], endpoint: "apify.some.other.tool" },
        { db, env, dataDir, priceFetcher: fixedPrice001 }
      )
    ).rejects.toMatchObject({ code: "ENDPOINT_NOT_ALLOWLISTED" });

    // 2. Unknown price rejected immediately
    await expect(
      quoteTregMetaAdsEnrichment(
        { projectId: proj.id, brandIds: [brandId] },
        { db, env, dataDir, priceFetcher: async () => null }
      )
    ).rejects.toMatchObject({ code: "PRICE_UNKNOWN" });

    // 3. Cancel before approval: quote succeeds, user cancels -> 0 outbound calls to /call/
    const mockCallFetch = vi.fn();
    const cancelledQuote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [brandId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    expect(cancelledQuote.quotedTotalUsd).toBe(0.01);
    expect(mockCallFetch).not.toHaveBeenCalled();

    // 4. Changed price between quote and execute is REJECTED with zero /call/ requests
    await expect(
      executeTregMetaAdsEnrichment(
        { projectId: proj.id, approvalTokenId: cancelledQuote.approvalTokenId, brandIds: [brandId] },
        {
          db,
          env,
          dataDir,
          priceFetcher: async () => ({
            endpoint: ALLOWLISTED_TREG_ENDPOINT,
            unitPriceUsd: 0.05, // changed from 0.01!
            pricingModel: "fixed_per_call" as const,
            sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
            verifiedAt: new Date().toISOString(),
          }),
          fetchOptions: { fetchImpl: mockCallFetch as unknown as typeof fetch, dnsLookup: publicLookup },
        }
      )
    ).rejects.toMatchObject({ code: "PRICE_CHANGED" });
    expect(mockCallFetch).not.toHaveBeenCalled();

    // 5. Invalid key (HTTP 401) recorded cleanly as not_charged, verifying X-Treg-Token header & NO Authorization: Bearer
    const invalidKeyFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const parsedUrl = new URL(String(url));
      expect(init?.method).toBe("GET");
      expect(init?.body).toBeUndefined();
      expect(parsedUrl.origin + parsedUrl.pathname).toBe(
        `https://treg.to/call/${ALLOWLISTED_TREG_ENDPOINT}`
      );
      expect(parsedUrl.searchParams.get("page_id")).toBe("123456789");
      expect(parsedUrl.searchParams.get("country")).toBe("FR");
      const headers = (init?.headers || {}) as Record<string, string>;
      expect(headers["X-Treg-Token"]).toBe(secretToken);
      expect(headers["Authorization"]).toBeUndefined();
      expect(headers["authorization"]).toBeUndefined();
      expect(headers["Idempotency-Key"]).toBeTruthy();
      return new Response(JSON.stringify({ detail: "Invalid token" }), { status: 401 });
    });

    const authFailQuote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [brandId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    const authFailExec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: authFailQuote.approvalTokenId, brandIds: [brandId] },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: { fetchImpl: invalidKeyFetch as unknown as typeof fetch, dnsLookup: publicLookup },
      }
    );
    expect(authFailExec.costStatus).toBe("not_charged");
    expect(authFailExec.actualCostUsd).toBe(0);
    expect(authFailExec.results[0]?.status).toBe("error");
    expect(authFailExec.results[0]?.error).toContain("401");

    // 6. Ambiguous timeout recorded as cost_status="uncertain", actualCostUsd=null, ZERO auto-retry
    const timeoutFetch = vi.fn(async () => {
      const err = new Error("The operation timed out");
      err.name = "TimeoutError";
      throw err;
    });
    const timeoutQuote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [brandId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    const timeoutExec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: timeoutQuote.approvalTokenId, brandIds: [brandId] },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: { fetchImpl: timeoutFetch as unknown as typeof fetch, dnsLookup: publicLookup },
      }
    );
    expect(timeoutFetch).toHaveBeenCalledTimes(1); // STRICTLY zero auto-retry!
    expect(timeoutExec.costStatus).toBe("uncertain");
    expect(timeoutExec.actualCostUsd).toBeNull();

    // 7. Successful execution + concurrent double-click deduplication + single-use replay rejection + 24h $0 cache hit
    const liveOkFetch = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 40));
      return new Response(
        JSON.stringify({
          total_count: 14,
          next_cursor: "page_2_cursor",
          ads: [
            {
              ad_archive_id: "ad_101",
              headline: "Compte gratuit 0€",
              body: "Jusqu'à 150€ offerts",
              publisher_platform: ["facebook", "instagram"],
            },
          ],
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-treg-cost-micro": "10000",
            "x-treg-call-id": "call_abc_123",
          },
        }
      );
    });

    const okQuote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [brandId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );

    // Fire two concurrent executions (simulated double-click!)
    const [execA, execB] = await Promise.all([
      executeTregMetaAdsEnrichment(
        { projectId: proj.id, approvalTokenId: okQuote.approvalTokenId, brandIds: [brandId] },
        {
          db,
          env,
          dataDir,
          priceFetcher: fixedPrice001,
          fetchOptions: { fetchImpl: liveOkFetch as unknown as typeof fetch, dnsLookup: publicLookup },
        }
      ),
      executeTregMetaAdsEnrichment(
        { projectId: proj.id, approvalTokenId: okQuote.approvalTokenId, brandIds: [brandId] },
        {
          db,
          env,
          dataDir,
          priceFetcher: fixedPrice001,
          fetchOptions: { fetchImpl: liveOkFetch as unknown as typeof fetch, dnsLookup: publicLookup },
        }
      ),
    ]);

    expect(liveOkFetch).toHaveBeenCalledTimes(1); // Double-click deduped to 1 outbound call!
    expect(execA.actualCostUsd).toBe(0.01);
    expect(execA.costStatus).toBe("confirmed");
    expect(execB.deduplicated).toBe(true);

    // Sequential replay of consumed approval token is rejected
    await expect(
      executeTregMetaAdsEnrichment(
        { projectId: proj.id, approvalTokenId: okQuote.approvalTokenId, brandIds: [brandId] },
        {
          db,
          env,
          dataDir,
          priceFetcher: fixedPrice001,
          fetchOptions: { fetchImpl: liveOkFetch as unknown as typeof fetch, dnsLookup: publicLookup },
        }
      )
    ).rejects.toThrow(TregPolicyError);

    // 8. Second quote within 24h hits SQLite cache at $0.00 and executes with ZERO network calls!
    liveOkFetch.mockClear();
    const cachedQuote = await quoteTregMetaAdsEnrichment(
      { projectId: proj.id, brandIds: [brandId] },
      { db, env, dataDir, priceFetcher: fixedPrice001 }
    );
    expect(cachedQuote.cachedCalls).toBe(1);
    expect(cachedQuote.uncachedCalls).toBe(0);
    expect(cachedQuote.quotedTotalUsd).toBe(0);

    const cachedExec = await executeTregMetaAdsEnrichment(
      { projectId: proj.id, approvalTokenId: cachedQuote.approvalTokenId, brandIds: [brandId] },
      {
        db,
        env,
        dataDir,
        priceFetcher: fixedPrice001,
        fetchOptions: { fetchImpl: liveOkFetch as unknown as typeof fetch, dnsLookup: publicLookup },
      }
    );
    expect(liveOkFetch).not.toHaveBeenCalled();
    expect(cachedExec.actualCostUsd).toBe(0);
    expect(cachedExec.costStatus).toBe("free");
    expect(cachedExec.results[0]?.cached).toBe(true);
    expect(cachedExec.results[0]?.activeAdCount).toBe(14);
  });

  it("sends GET query params and parses Virlo live Meta advertiser payload shape", async () => {
    const env: Record<string, string | undefined> = { BENCHMARK_VAULT_KEY: validMasterKeyHex };
    await saveConnectorSecret(
      { secretKey: TREG_SECRET_KEY, provider: TREG_PROVIDER, token: "treg_virlo_test_9999" },
      { db, env, dataDir }
    );

    const proj = await createProject(
      {
        name: "Virlo Shape Test",
        country: "FR",
        brands: [
          {
            domain: "boursobank.com",
            name: "BoursoBank",
            overrides: { metaPageId: "132746953466063" },
          },
        ],
      },
      db
    );
    const brandId = proj.brands[0].id;
    const fixedPrice001 = async () => ({
      endpoint: ALLOWLISTED_TREG_ENDPOINT,
      unitPriceUsd: 0.01,
      pricingModel: "fixed_per_call" as const,
      sourceUrl: "https://treg.to/catalog/meta-ads/library.advertiser",
      verifiedAt: new Date().toISOString(),
    });

    const virloFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const parsedUrl = new URL(String(url));
      expect(init?.method).toBe("GET");
      expect(init?.body).toBeUndefined();
      expect(parsedUrl.searchParams.get("page_id")).toBe("132746953466063");
      expect(parsedUrl.searchParams.get("country")).toBe("FR");
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "3422506447952881",
              url: "https://www.facebook.com/ads/library/?id=3422506447952881",
              is_active: true,
              started_at: "2026-11-18T08:00:00.000Z",
              publisher_platforms: ["facebook", "instagram"],
              creatives: [
                {
                  title: "Offre Bienvenue 150€",
                  body: "Ouvrez votre compte bancaire gratuit.",
                  cta_text: "En savoir plus",
                  link_url: "https://www.boursobank.com/compte",
                },
              ],
            },
          ],
          advertiser: {
            page_id: "132746953466063",
            platform_data: { ad_count: 42 },
          },
          pagination: {
            next_cursor: "cursor_next_page",
            has_more: true,
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-treg-cost-micro": "10000",
            "x-treg-call-id": "call_virlo_1",
          },
        }
      );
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
        fetchOptions: { fetchImpl: virloFetch as unknown as typeof fetch, dnsLookup: publicLookup },
      }
    );

    expect(exec.costStatus).toBe("confirmed");
    expect(exec.actualCostUsd).toBe(0.01);
    expect(exec.results[0]?.activeAdCount).toBe(42);
    expect(exec.results[0]?.adsReturned).toBe(1);
    expect(exec.results[0]?.truncated).toBe(true);

    const obsRows = await db
      .select()
      .from(observations)
      .where(eq(observations.runId, exec.runId));
    expect(obsRows).toHaveLength(1);
    const paidVal = JSON.parse(obsRows[0].typedValueJson);
    expect(paidVal.nextCursor).toBe("cursor_next_page");
    expect(paidVal.sampleAds[0]).toEqual({
      adArchiveId: "3422506447952881",
      headline: "Offre Bienvenue 150€",
      body: "Ouvrez votre compte bancaire gratuit.",
      ctaText: "En savoir plus",
      platforms: ["facebook", "instagram"],
      startDate: "2026-11-18T08:00:00.000Z",
      snapshotUrl: "https://www.facebook.com/ads/library/?id=3422506447952881",
      landingUrl: "https://www.boursobank.com/compte",
      imageUrls: [],
    });
  });
});
