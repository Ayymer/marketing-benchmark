import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { closeDbForTests, getDb, initDatabase, type AppDb } from "@/db";
import { cachedMediaAssets, campaigns } from "@/db/schema";
import { createProject, updateBrandOverrides } from "@/lib/projects/service";
import {
  cacheCampaignAdsMedia,
  cacheRemoteMediaAsset,
  getMediaSettingsWithStats,
  readCachedMediaAsset,
  resolveMediaCacheRoot,
  updateWorkspaceMediaSettings,
  verifyContainedMediaPath,
} from "@/lib/media/media-cache-service";
import { MediaCacheError } from "@/lib/media/media-cache-types";
import {
  ANYAPI_LINKEDIN_ADS_ENDPOINT,
  HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
  SCRAPECREATORS_GOOGLE_ADS_ENDPOINT,
  SCRAPECREATORS_TIKTOK_ADS_ENDPOINT,
  SCRAPECREATORS_TREG_ENDPOINT,
} from "@/lib/treg/endpoints";
import {
  executeTregAdsEnrichment,
  parseTregAdvertiserPayload,
  quoteTregAdsEnrichment,
} from "@/lib/treg/connector";
import { enrichCampaignEuReach } from "@/lib/treg/ad-details";
import { TregPolicyError } from "@/lib/treg/pricing";
import {
  saveConnectorSecret,
  TREG_PROVIDER,
  TREG_SECRET_KEY,
} from "@/lib/vault/store";
import {
  CampaignActivationError,
  createBrandCampaign,
  groupImportedAdsIntoCampaigns,
  ingestBrandActivations,
  listBrandCampaigns,
  queryProjectCampaigns,
  updateBrandCampaign,
} from "@/lib/workspace/campaigns-service";
import { GET as getMediaRoute } from "@/app/api/media/[assetId]/route";
import { POST as postMediaCacheRoute } from "@/app/api/media/cache/route";
import {
  GET as getMediaSettingsRoute,
  PATCH as patchMediaSettingsRoute,
} from "@/app/api/settings/media/route";
import { GET as getCrossBankCampaignsRoute } from "@/app/api/projects/[id]/campaigns/route";
import { POST as postDiscoverActivationsRoute } from "@/app/api/projects/[id]/brands/[brandId]/campaigns/discover-activations/route";
import { POST as postAgentDraftsRoute } from "@/app/api/agent/projects/[id]/brands/[brandId]/drafts/route";
// @ts-expect-error Untyped standalone ESM MCP server module
import { createMcpHandler } from "../mcp/server.mjs";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];
const privateLookup = async () => [{ address: "10.0.0.42", family: 4 }];

function makeBinaryResponse(
  bytes: Buffer,
  contentType: string,
  status = 200
): Response {
  return new Response(new Uint8Array(bytes), {
    status,
    headers: {
      "content-type": contentType,
      "content-length": String(bytes.byteLength),
    },
  });
}

describe("Feature F1A: Multi-Channel Backend, Pond-Style 720p Local Media Cache & Brand Activations", () => {
  let tmpDir: string;
  let dataDir: string;
  let db: AppDb;
  let closeSqlite: () => void;
  let validMasterKeyHex: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-f1a-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const initialized = initDatabase(path.join(dataDir, "benchmark.db"));
    db = initialized.db;
    closeSqlite = () => initialized.sqlite.close();
    validMasterKeyHex = crypto.randomBytes(32).toString("hex");
  });

  afterEach(() => {
    closeDbForTests();
    closeSqlite();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. Migration 8 Upgrade on Pre-Existing DB Rows
  // =========================================================================

  it("upgrades an existing pre-migration-8 database cleanly with backward-compatible campaign defaults, media cache tables, and default settings", async () => {
    const legacyPath = path.join(tmpDir, "legacy-v7.db");
    const raw = new Database(legacyPath);
    try {
      raw.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY NOT NULL, name TEXT NOT NULL, applied_at TEXT NOT NULL);
        CREATE TABLE folders (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
        CREATE TABLE projects (id TEXT PRIMARY KEY NOT NULL, folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT 'FR', preset_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE project_brands (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, domain TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0, aliases_json TEXT NOT NULL DEFAULT '[]', overrides_json TEXT NOT NULL DEFAULT '{}');
        CREATE TABLE campaigns (
          id TEXT PRIMARY KEY NOT NULL,
          brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          objective TEXT NOT NULL DEFAULT '',
          target_audience TEXT NOT NULL DEFAULT '',
          key_message TEXT NOT NULL DEFAULT '',
          cta_text TEXT NOT NULL DEFAULT '',
          landing_url TEXT,
          start_date TEXT,
          end_date TEXT,
          estimated_reach TEXT,
          source_type TEXT NOT NULL DEFAULT 'manual',
          ads_json TEXT NOT NULL DEFAULT '[]',
          locked_fields_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);

      const ts = "2026-12-01T00:00:00.000Z";
      for (let v = 1; v <= 7; v++) {
        raw
          .prepare(
            "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"
          )
          .run(v, `00${v}_legacy`, ts);
      }
      raw
        .prepare(
          "INSERT INTO projects (id, name, country, created_at, updated_at) VALUES ('p-legacy', 'Legacy Bank Benchmark', 'FR', ?, ?)"
        )
        .run(ts, ts);
      raw
        .prepare(
          "INSERT INTO project_brands (id, project_id, domain, name, position) VALUES ('b-legacy', 'p-legacy', 'boursobank.com', 'BoursoBank', 0)"
        )
        .run();
      raw
        .prepare(
          `INSERT INTO campaigns (id, brand_id, name, status, source_type, created_at, updated_at)
           VALUES ('c-legacy', 'b-legacy', 'Legacy Meta Campaign', 'active', 'treg_meta_ads', ?, ?)`
        )
        .run(ts, ts);
    } finally {
      raw.close();
    }

    // Run upgrade via initDatabase
    const upgraded = initDatabase(legacyPath);
    try {
      const migVersions = (
        upgraded.sqlite
          .prepare("SELECT version FROM schema_migrations ORDER BY version")
          .all() as Array<{ version: number }>
      ).map((r) => r.version);
      expect(migVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);

      const listed = await listBrandCampaigns(
        "p-legacy",
        "b-legacy",
        upgraded.db
      );
      expect(listed).toHaveLength(1);
      expect(listed![0]).toMatchObject({
        id: "c-legacy",
        name: "Legacy Meta Campaign",
        sourceType: "treg_meta_ads",
        channel: "meta",
        country: "FR",
        format: "image",
        theme: "other",
        targetSegment: "general_brand",
        provenance: "observed",
        confidenceScore: null,
        sourceCitations: [],
      });

      const { settings } = await getMediaSettingsWithStats({ db: upgraded.db });
      expect(settings.maxCacheMb).toBe(2048);
      expect(settings.channelVideoPolicies).toMatchObject({
        meta: true,
        tiktok: true,
        linkedin: true,
        google_youtube: false,
        tv_cinema: false,
      });

      // Verify cached_media_assets indexes exist
      const idxNames = (
        upgraded.sqlite
          .prepare("PRAGMA index_list(cached_media_assets)")
          .all() as Array<{ name: string }>
      ).map((i) => i.name);
      expect(idxNames).toEqual(
        expect.arrayContaining([
          "idx_cached_media_assets_sha256",
          "idx_cached_media_assets_source_url",
        ])
      );
    } finally {
      upgraded.sqlite.close();
    }

    // Idempotent second init
    const second = initDatabase(legacyPath);
    try {
      const migVersions = (
        second.sqlite
          .prepare("SELECT version FROM schema_migrations ORDER BY version")
          .all() as Array<{ version: number }>
      ).map((r) => r.version);
      expect(migVersions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    } finally {
      second.sqlite.close();
    }
  });

  // =========================================================================
  // 2. Multi-Channel Treg Quoting, Single-Use Approval & Normalization
  // =========================================================================

  it("supports live quoting, single-use approval, execution, and normalized campaign grouping across Meta, Google/YouTube, TikTok, and LinkedIn", async () => {
    const proj = await createProject(
      {
        name: "Multi-Channel EU Banks",
        country: "FR",
        brands: [{ domain: "boursobank.com", name: "BoursoBank" }],
      },
      db
    );
    const brandId = proj.brands[0].id;
    await updateBrandOverrides(
      proj.id,
      brandId,
      { metaPageId: "132746953466063" },
      db
    );

    const vaultDeps = {
      db,
      dataDir,
      env: { BENCHMARK_VAULT_KEY: validMasterKeyHex },
    };
    await saveConnectorSecret(
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: "treg_live_synthetic_token_987654321",
      },
      vaultDeps
    );

    // Reject non-allowlisted endpoint (strict no-silent-spend invariant)
    await expect(
      quoteTregAdsEnrichment(
        { projectId: proj.id, endpoint: "evil.unapproved.endpoint" },
        vaultDeps
      )
    ).rejects.toThrow(TregPolicyError);

    const priceFetcher = async (endpoint: string) => ({
      endpoint,
      unitPriceUsd: 0.002,
      unitPriceMicro: 2000,
      pricingModel: "fixed_per_call" as const,
      sourceUrl: `https://treg.to/catalog/${endpoint}`,
      verifiedAt: new Date().toISOString(),
    });

    const calledUrls: string[] = [];
    const mockTregFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calledUrls.push(url);

      if (url.includes(SCRAPECREATORS_TREG_ENDPOINT)) {
        return new Response(
          JSON.stringify({
            results: [
              {
                ad_archive_id: "meta-101",
                start_date_string: "2026-11-10T00:00:00.000Z",
                publisher_platforms: ["facebook", "instagram"],
                is_aaa_eligible: true,
                snapshot: {
                  title: "Carte Ultim Metal 0€",
                  body: { text: "Payez sans frais à l'étranger avec la carte Metal." },
                  cta_text: "Ouvrir un compte",
                  display_format: "VIDEO",
                  link_url: "https://www.boursobank.com/banque/carte-metal",
                  videos: [
                    {
                      video_preview_image_url: "https://cdn.example.com/meta-poster.jpg",
                      video_hd_url: "https://cdn.example.com/meta-720p.mp4",
                      video_sd_url: "https://cdn.example.com/meta-480p.mp4",
                      height: 720,
                    },
                  ],
                },
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-treg-cost-micro": "2000",
              "x-treg-call-id": "call-meta",
            },
          }
        );
      }

      if (url.includes(SCRAPECREATORS_GOOGLE_ADS_ENDPOINT)) {
        return new Response(
          JSON.stringify({
            ads: [
              {
                creativeId: "goog-201",
                format: "VIDEO",
                headline: "Épargne PEA BoursoBank",
                description: "Investissez en bourse sans frais cachés sur votre PEA.",
                ctaText: "Découvrir",
                firstShown: "2026-11-01T00:00:00.000Z",
                thumbnailUrl: "https://cdn.example.com/yt-thumb.jpg",
                videoUrl: "https://cdn.example.com/yt-1080p.mp4",
                destinationUrl: "https://www.boursobank.com/bourse/pea",
                url: "https://adstransparency.google.com/advertiser/AR1/creative/goog-201",
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-treg-cost-micro": "2000",
              "x-treg-call-id": "call-google",
            },
          }
        );
      }

      if (url.includes(SCRAPECREATORS_TIKTOK_ADS_ENDPOINT)) {
        return new Response(
          JSON.stringify({
            results: [
              {
                ad_id: "tt-301",
                title: "Compte Jeune Freedom",
                caption: "La carte gratuite pour les étudiants 18-25 ans !",
                cta: "Télécharger l'app",
                first_shown_date: "2026-12-01T00:00:00.000Z",
                cover_image: "https://cdn.example.com/tt-cover.jpg",
                video_sd_url: "https://cdn.example.com/tt-540p.mp4",
                landing_page_url: "https://www.boursobank.com/banque/offre-jeunes",
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-treg-cost-micro": "2000",
              "x-treg-call-id": "call-tiktok",
            },
          }
        );
      }

      if (
        url.includes(ANYAPI_LINKEDIN_ADS_ENDPOINT) ||
        url.includes(HARVESTAPI_LINKEDIN_ADS_ENDPOINT)
      ) {
        return new Response(
          JSON.stringify({
            elements: [
              {
                adId: "li-401",
                headline: "Compte Pro Indépendants",
                commentary: "Gérez la trésorerie de votre entreprise et PME en ligne.",
                callToAction: "Ouvrir un compte Pro",
                firstImpressionAt: "2026-11-15T00:00:00.000Z",
                imageUrl: "https://cdn.example.com/li-card.png",
                destinationUrl: "https://www.boursobank.com/pro",
                adLibraryUrl: "https://www.linkedin.com/ad-library/detail/li-401",
              },
            ],
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-treg-cost-micro": "2000",
              "x-treg-call-id": "call-linkedin",
            },
          }
        );
      }

      return new Response("Not found", { status: 404 });
    });

    const tregDeps = {
      ...vaultDeps,
      priceFetcher,
      fetchOptions: {
        fetchImpl: mockTregFetch as unknown as typeof fetch,
        dnsLookup: publicLookup,
      },
    };

    // Execute across all 4 channels (including both LinkedIn endpoints)
    const endpointsToRun = [
      { endpoint: SCRAPECREATORS_TREG_ENDPOINT, expectedChannel: "meta" as const },
      { endpoint: SCRAPECREATORS_GOOGLE_ADS_ENDPOINT, expectedChannel: "google_youtube" as const },
      { endpoint: SCRAPECREATORS_TIKTOK_ADS_ENDPOINT, expectedChannel: "tiktok" as const },
      { endpoint: ANYAPI_LINKEDIN_ADS_ENDPOINT, expectedChannel: "linkedin" as const },
    ];

    for (const { endpoint, expectedChannel } of endpointsToRun) {
      const quote = await quoteTregAdsEnrichment(
        { projectId: proj.id, brandIds: [brandId], endpoint },
        tregDeps
      );
      expect(quote.channel).toBe(expectedChannel);
      expect(quote.uncachedCalls).toBe(1);
      expect(quote.quotedTotalUsd).toBe(0.002);

      const exec = await executeTregAdsEnrichment(
        {
          projectId: proj.id,
          brandIds: [brandId],
          endpoint,
          approvalTokenId: quote.approvalTokenId,
        },
        tregDeps
      );
      expect(exec.channel).toBe(expectedChannel);
      expect(exec.costStatus).toBe("confirmed");
      expect(exec.results[0].adsReturned).toBe(1);

      // Single-use approval token replay MUST fail
      await expect(
        executeTregAdsEnrichment(
          {
            projectId: proj.id,
            brandIds: [brandId],
            endpoint,
            approvalTokenId: quote.approvalTokenId,
          },
          tregDeps
        )
      ).rejects.toThrow(TregPolicyError);

      // Group imported ads for this channel
      const grouped = await groupImportedAdsIntoCampaigns(proj.id, brandId, db, {
        channel: expectedChannel,
        autoCacheMedia: false,
      });
      expect(grouped!.hadImportedAds).toBe(true);
    }

    // Verify HarvestAPI LinkedIn endpoint is also allowlisted and callable
    const harvestQuote = await quoteTregAdsEnrichment(
      { projectId: proj.id, brandIds: [brandId], endpoint: HARVESTAPI_LINKEDIN_ADS_ENDPOINT },
      tregDeps
    );
    expect(harvestQuote.channel).toBe("linkedin");
    const harvestExec = await executeTregAdsEnrichment(
      {
        projectId: proj.id,
        brandIds: [brandId],
        endpoint: HARVESTAPI_LINKEDIN_ADS_ENDPOINT,
        approvalTokenId: harvestQuote.approvalTokenId,
      },
      tregDeps
    );
    expect(harvestExec.results[0].status).toBe("ok");

    // Verify query parameter shapes sent to Treg
    expect(calledUrls.some((u) => u.includes("v1-google-company-ads?domain=boursobank.com"))).toBe(true);
    expect(calledUrls.some((u) => u.includes("v1-tiktok-ad-library-search?query=BoursoBank"))).toBe(true);
    expect(calledUrls.some((u) => u.includes("anyapi.linkedin.ads_search?query=BoursoBank"))).toBe(true);
    expect(calledUrls.some((u) => u.includes("harvestapi.linkedin.ads.search?query=BoursoBank"))).toBe(true);

    // Verify all 4 normalized campaigns exist with distinct channels, formats, themes, segments
    const allCampaigns = (await listBrandCampaigns(proj.id, brandId, db))!;
    expect(allCampaigns).toHaveLength(4);
    expect(allCampaigns.map((c) => c.channel).sort()).toEqual([
      "google_youtube",
      "linkedin",
      "meta",
      "tiktok",
    ]);

    const metaCamp = allCampaigns.find((c) => c.channel === "meta")!;
    expect(metaCamp.format).toBe("video");
    expect(metaCamp.ads[0].videoHdUrl).toBe("https://cdn.example.com/meta-720p.mp4");
    expect(metaCamp.ads[0].videoSdUrl).toBe("https://cdn.example.com/meta-480p.mp4");

    const googleCamp = allCampaigns.find((c) => c.channel === "google_youtube")!;
    expect(googleCamp.sourceType).toBe("treg_google_ads");
    expect(googleCamp.theme).toBe("savings_investing");

    const tiktokCamp = allCampaigns.find((c) => c.channel === "tiktok")!;
    expect(tiktokCamp.sourceType).toBe("treg_tiktok_ads");
    expect(tiktokCamp.targetSegment).toBe("youth_student");

    const linkedinCamp = allCampaigns.find((c) => c.channel === "linkedin")!;
    expect(linkedinCamp.sourceType).toBe("treg_linkedin_ads");
    expect(linkedinCamp.targetSegment).toBe("pro_sme");
  });

  // =========================================================================
  // 3. Pond-Style Per-Channel 720p Toggle, SHA-256 Dedup & Optional ffmpeg
  // =========================================================================

  it("enforces Pond-style per-channel 720p video policy, auto-caches images/thumbnails, deduplicates by SHA-256, and handles optional 720p scaling gracefully", async () => {
    const imgBytes = Buffer.from("FAKE_JPEG_IMAGE_PAYLOAD_1234567890");
    const thumbBytes = Buffer.from("FAKE_THUMBNAIL_PAYLOAD_ABCDEFGHIJ");
    const video720Bytes = Buffer.from("FAKE_MP4_VIDEO_720P_STREAM_BYTES_0123456789");
    const video1080Bytes = Buffer.from("FAKE_MP4_VIDEO_1080P_OVERSIZED_STREAM");
    const scaled720Bytes = Buffer.from("SCALED_MP4_720P_OUTPUT");

    const fetchedUrls: string[] = [];
    const mockMediaFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes("img-a") || url.includes("img-duplicate")) {
        return makeBinaryResponse(imgBytes, "image/jpeg");
      }
      if (url.includes("thumb")) {
        return makeBinaryResponse(thumbBytes, "image/png");
      }
      if (url.includes("video-1080p")) {
        return makeBinaryResponse(video1080Bytes, "video/mp4");
      }
      if (url.includes("video-")) {
        return makeBinaryResponse(video720Bytes, "video/mp4");
      }
      return new Response("Not found", { status: 404 });
    });

    const mediaDeps = {
      db,
      dataDir,
      fetchImpl: mockMediaFetch as unknown as typeof fetch,
      dnsLookup: publicLookup,
      probeVideo: () => ({ width: 1280, height: 720, durationSec: 15.2 }),
    };

    // A. Meta (video auto-download ON by default): downloads image, thumbnail, AND <=720p video
    const metaResult = await cacheCampaignAdsMedia(
      {
        channel: "meta",
        ads: [
          {
            imageUrls: [
              "https://cdn.example.com/img-a.jpg",
              "https://cdn.example.com/img-duplicate.jpg",
            ],
            videoPreviewUrl: "https://cdn.example.com/thumb-meta.png",
            videoHdUrl: "https://cdn.example.com/video-meta-hd.mp4",
            videoSdUrl: "https://cdn.example.com/video-meta-sd.mp4",
            videoHeight: 720,
          },
        ],
      },
      mediaDeps
    );

    expect(metaResult.cachedImages).toBe(2);
    expect(metaResult.cachedThumbnails).toBe(1);
    expect(metaResult.cachedVideos).toBe(1);
    expect(metaResult.skippedVideosByPolicy).toBe(0);
    expect(metaResult.ads[0].cachedImageUrls).toHaveLength(2);
    expect(metaResult.ads[0].cachedThumbnailUrl).toMatch(/^\/api\/media\//);
    expect(metaResult.ads[0].cachedVideoUrl).toMatch(/^\/api\/media\//);

    // Verify SHA-256 deduplication: img-a and img-duplicate share the same localRelPath on disk
    const imgRows = await db
      .select()
      .from(cachedMediaAssets)
      .where(eq(cachedMediaAssets.mediaKind, "image"));
    expect(imgRows).toHaveLength(2);
    expect(imgRows[0].contentSha256).toBe(imgRows[1].contentSha256);
    expect(imgRows[0].localRelPath).toBe(imgRows[1].localRelPath);

    const { stats: statsAfterMeta } = await getMediaSettingsWithStats({ db });
    // 3 unique files on disk (1 deduped image + 1 thumb + 1 video), NOT 4!
    expect(statsAfterMeta.uniqueFiles).toBe(3);
    expect(statsAfterMeta.totalBytes).toBe(
      imgBytes.byteLength + thumbBytes.byteLength + video720Bytes.byteLength
    );

    // B. Google/YouTube (video auto-download OFF by default): caches poster thumbnail, SKIPS video stream
    const ytResult = await cacheCampaignAdsMedia(
      {
        channel: "google_youtube",
        ads: [
          {
            videoPreviewUrl: "https://cdn.example.com/thumb-yt.png",
            videoUrl: "https://cdn.example.com/video-yt.mp4",
          },
        ],
      },
      mediaDeps
    );

    expect(ytResult.cachedThumbnails).toBe(1);
    expect(ytResult.cachedVideos).toBe(0);
    expect(ytResult.skippedVideosByPolicy).toBe(1);
    expect(ytResult.ads[0].cachedThumbnailUrl).toMatch(/^\/api\/media\//);
    expect(ytResult.ads[0].cachedVideoUrl).toBeUndefined();
    expect(fetchedUrls.includes("https://cdn.example.com/video-yt.mp4")).toBe(false);

    // C. Toggle google_youtube ON via settings -> now auto-downloads YouTube video!
    await updateWorkspaceMediaSettings(
      { channelVideoPolicies: { google_youtube: true } },
      { db }
    );
    const ytAfterToggle = await cacheCampaignAdsMedia(
      {
        channel: "google_youtube",
        ads: [
          {
            videoPreviewUrl: "https://cdn.example.com/thumb-yt.png",
            videoUrl: "https://cdn.example.com/video-yt.mp4",
          },
        ],
      },
      mediaDeps
    );
    expect(ytAfterToggle.cachedVideos).toBe(1);
    expect(ytAfterToggle.ads[0].cachedVideoUrl).toMatch(/^\/api\/media\//);

    // D. Oversized 1080p stream: uses ffmpeg downscale when available, never fails when absent
    const scaledRes = await cacheRemoteMediaAsset(
      {
        sourceUrl: "https://cdn.example.com/video-1080p-scaled.mp4",
        mediaKind: "video",
        throwOnError: true,
      },
      {
        ...mediaDeps,
        probeVideo: () => ({ width: 1920, height: 1080, durationSec: 20 }),
        scaleVideoTo720p: (_inPath, outPath) => {
          fs.writeFileSync(outPath, scaled720Bytes);
          return true;
        },
      }
    );
    expect(scaledRes.asset.resolutionCap).toBe("720p");
    expect(scaledRes.asset.height).toBe(720);
    expect(scaledRes.asset.sizeBytes).toBe(scaled720Bytes.byteLength);

    // When ffmpeg is unavailable (returns false), falls back cleanly to original stream
    const noFfmpegRes = await cacheRemoteMediaAsset(
      {
        sourceUrl: "https://cdn.example.com/video-1080p-nofmpeg.mp4",
        mediaKind: "video",
        throwOnError: true,
      },
      {
        ...mediaDeps,
        probeVideo: () => ({ width: 1920, height: 1080, durationSec: 20 }),
        scaleVideoTo720p: () => false,
      }
    );
    expect(noFfmpegRes.asset.status).toBe("cached");
    expect(noFfmpegRes.asset.resolutionCap).toBe("original");
    expect(noFfmpegRes.asset.sizeBytes).toBe(video1080Bytes.byteLength);
  });

  // =========================================================================
  // 4. GET /api/media/[assetId] with HTTP Range + Settings/Cache API Routes
  // =========================================================================

  it("serves cached media safely via GET /api/media/[assetId] with HTTP Range (200, 206, 416) and exposes GET/PATCH /api/settings/media", async () => {
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    closeDbForTests();

    try {
      const routeDb = getDb();
      const payload = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"); // 36 bytes
      const cached = await cacheRemoteMediaAsset(
        {
          sourceUrl: "https://cdn.example.com/range-video.mp4",
          mediaKind: "video",
          throwOnError: true,
        },
        {
          db: routeDb,
          dataDir,
          fetchImpl: (async () =>
            makeBinaryResponse(payload, "video/mp4")) as unknown as typeof fetch,
          dnsLookup: publicLookup,
          probeVideo: () => null,
        }
      );

      // 1. Full 200 response
      const fullRes = await getMediaRoute(
        new Request(`http://localhost/api/media/${cached.asset.id}`),
        { params: Promise.resolve({ assetId: cached.asset.id }) }
      );
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("content-type")).toBe("video/mp4");
      expect(fullRes.headers.get("accept-ranges")).toBe("bytes");
      expect(fullRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await fullRes.arrayBuffer()).toString("utf8")).toBe(
        payload.toString("utf8")
      );

      // 2. Partial 206 response: bytes=0-9
      const range1 = await getMediaRoute(
        new Request(`http://localhost/api/media/${cached.asset.id}`, {
          headers: { range: "bytes=0-9" },
        }),
        { params: Promise.resolve({ assetId: cached.asset.id }) }
      );
      expect(range1.status).toBe(206);
      expect(range1.headers.get("content-range")).toBe("bytes 0-9/36");
      expect(range1.headers.get("content-length")).toBe("10");
      expect(Buffer.from(await range1.arrayBuffer()).toString("utf8")).toBe(
        "0123456789"
      );

      // 3. Suffix range: bytes=-6
      const rangeSuffix = await getMediaRoute(
        new Request(`http://localhost/api/media/${cached.asset.id}`, {
          headers: { range: "bytes=-6" },
        }),
        { params: Promise.resolve({ assetId: cached.asset.id }) }
      );
      expect(rangeSuffix.status).toBe(206);
      expect(rangeSuffix.headers.get("content-range")).toBe("bytes 30-35/36");
      expect(Buffer.from(await rangeSuffix.arrayBuffer()).toString("utf8")).toBe(
        "UVWXYZ"
      );

      // 4. Out-of-bounds range: 416
      const rangeInvalid = await getMediaRoute(
        new Request(`http://localhost/api/media/${cached.asset.id}`, {
          headers: { range: "bytes=100-200" },
        }),
        { params: Promise.resolve({ assetId: cached.asset.id }) }
      );
      expect(rangeInvalid.status).toBe(416);
      expect(rangeInvalid.headers.get("content-range")).toBe("bytes */36");

      // 5. GET & PATCH /api/settings/media
      const getSettingsRes = await getMediaSettingsRoute();
      expect(getSettingsRes.status).toBe(200);
      const initialJson = await getSettingsRes.json();
      expect(initialJson.settings.maxCacheMb).toBe(2048);
      expect(initialJson.stats.cachedAssets).toBe(1);
      expect(initialJson.stats.byKind.video).toBe(1);

      const patchSettingsRes = await patchMediaSettingsRoute(
        new Request("http://localhost/api/settings/media", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            channelVideoPolicies: { tiktok: false, tv_cinema: true },
            maxCacheMb: 4096,
          }),
        })
      );
      expect(patchSettingsRes.status).toBe(200);
      const patchedJson = await patchSettingsRes.json();
      expect(patchedJson.settings.maxCacheMb).toBe(4096);
      expect(patchedJson.settings.channelVideoPolicies.tiktok).toBe(false);
      expect(patchedJson.settings.channelVideoPolicies.tv_cinema).toBe(true);
      expect(patchedJson.settings.channelVideoPolicies.meta).toBe(true);

      // 6. POST /api/media/cache SSRF rejection via route
      const ssrfRouteRes = await postMediaCacheRoute(
        new Request("http://localhost/api/media/cache", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            url: "http://169.254.169.254/latest/meta-data/",
            mediaKind: "image",
          }),
        })
      );
      expect(ssrfRouteRes.status).toBe(403);
      const ssrfBody = await ssrfRouteRes.json();
      expect(ssrfBody.code).toBe("SSRF_BLOCKED");
    } finally {
      closeDbForTests();
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
    }
  });

  // =========================================================================
  // 5. Cross-Bank GET /api/projects/[id]/campaigns Filtering & Local Media Refs
  // =========================================================================

  it("filters cross-bank campaigns across brands, channels, themes, segments, formats, countries, statuses, minDaysLive, and preserves metrics + cached media refs", async () => {
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    closeDbForTests();

    try {
      const routeDb = getDb();
      const proj = await createProject(
        {
          name: "FR Banking Mobbin Gallery",
          country: "FR",
          brands: [
            { domain: "boursobank.com", name: "BoursoBank" },
            { domain: "revolut.com", name: "Revolut" },
          ],
        },
        routeDb
      );
      const [bourso, revolut] = proj.brands;

      const mediaDeps = {
        db: routeDb,
        dataDir,
        fetchImpl: (async () =>
          makeBinaryResponse(
            Buffer.from("FAKE_PNG_IMAGE_BYTES"),
            "image/png"
          )) as unknown as typeof fetch,
        dnsLookup: publicLookup,
      };

      // Campaign 1: BoursoBank Meta Metal Card (active, 60 days live, EU reach 120k)
      await createBrandCampaign(
        proj.id,
        bourso.id,
        {
          name: "Bourso Ultim Metal",
          status: "active",
          channel: "meta",
          country: "FR",
          format: "image",
          theme: "premium_metal",
          targetSegment: "premium_affluent",
          startDate: "2026-10-15T00:00:00.000Z",
          ads: [
            {
              adArchiveId: "cb-1",
              headline: "Carte Metal",
              body: "Avantages premium et voyage",
              ctaText: "Ouvrir",
              platforms: ["facebook", "instagram"],
              startDate: "2026-10-15T00:00:00.000Z",
              snapshotUrl: null,
              imageUrls: ["https://cdn.example.com/metal-card.png"],
              euTotalReach: 120_000,
            },
          ],
        },
        routeDb,
        { mediaCache: mediaDeps }
      );

      // Campaign 2: Revolut TikTok Travel (active, 10 days live, UK country)
      await createBrandCampaign(
        proj.id,
        revolut.id,
        {
          name: "Revolut Travel FX",
          status: "active",
          channel: "tiktok",
          country: "GB",
          format: "video",
          theme: "travel",
          targetSegment: "travelers",
          startDate: "2026-12-20T00:00:00.000Z",
          ads: [
            {
              adArchiveId: "cb-2",
              headline: "Zero FX Fees",
              body: "Spend abroad like a local",
              ctaText: "Get App",
              platforms: ["tiktok"],
              startDate: "2026-12-20T00:00:00.000Z",
              snapshotUrl: null,
              videoPreviewUrl: "https://cdn.example.com/rev-thumb.png",
            },
          ],
        },
        routeDb,
        { mediaCache: mediaDeps }
      );

      // Campaign 3: BoursoBank Sponsoring Draft (inferred)
      await ingestBrandActivations(
        proj.id,
        bourso.id,
        [
          {
            name: "BoursoBank Roland-Garros Activation",
            channel: "sponsoring",
            theme: "brand_sponsoring",
            targetSegment: "general_brand",
            keyMessage: "Partenaire officiel du tournoi",
            confidenceScore: 88,
            sourceCitations: [
              {
                label: "Press release",
                url: "https://www.boursobank.com/presse/roland-garros",
              },
            ],
          },
        ],
        { db: routeDb, autoCacheMedia: false }
      );

      // Full unfiltered cross-bank route call
      const allRes = await getCrossBankCampaignsRoute(
        new Request(`http://localhost/api/projects/${proj.id}/campaigns?sortBy=eu_reach`),
        { params: Promise.resolve({ id: proj.id }) }
      );
      expect(allRes.status).toBe(200);
      const allJson = await allRes.json();
      expect(allJson.totalCount).toBe(3);
      expect(allJson.portfolioSummary.totalEuReach).toBe(120_000);
      expect(allJson.campaigns[0].campaign.name).toBe("Bourso Ultim Metal");
      expect(allJson.campaigns[0].brandName).toBe("BoursoBank");
      expect(allJson.campaigns[0].cachedMedia).toHaveLength(1);
      expect(allJson.campaigns[0].cachedMedia[0].localUrl).toMatch(/^\/api\/media\//);
      expect(allJson.campaigns[0].investmentEstimate).not.toBeNull();

      // Filter by channel=tiktok + country=GB
      const ttRes = await getCrossBankCampaignsRoute(
        new Request(
          `http://localhost/api/projects/${proj.id}/campaigns?channel=tiktok&country=GB&format=video`
        ),
        { params: Promise.resolve({ id: proj.id }) }
      );
      const ttJson = await ttRes.json();
      expect(ttJson.totalCount).toBe(1);
      expect(ttJson.campaigns[0].brandName).toBe("Revolut");
      expect(ttJson.campaigns[0].cachedMedia[0].mediaKind).toBe("thumbnail");

      // Filter by theme=premium_metal & minDaysLive=30 (using deterministic `now` via service)
      const longRunning = await queryProjectCampaigns(
        proj.id,
        { theme: "premium_metal", minDaysLive: 30, status: "active" },
        { db: routeDb, now: new Date("2026-12-30T12:00:00.000Z") }
      );
      expect(longRunning!.totalCount).toBe(1);
      expect(longRunning!.campaigns[0].longevity.daysLive).toBeGreaterThanOrEqual(70);

      // Filter by brandId + status=draft + channel=sponsoring
      const draftRes = await getCrossBankCampaignsRoute(
        new Request(
          `http://localhost/api/projects/${proj.id}/campaigns?brandId=${bourso.id}&status=draft&channel=sponsoring`
        ),
        { params: Promise.resolve({ id: proj.id }) }
      );
      const draftJson = await draftRes.json();
      expect(draftJson.totalCount).toBe(1);
      expect(draftJson.campaigns[0].campaign.provenance).toBe("inferred");
      expect(draftJson.campaigns[0].campaign.confidenceScore).toBe(88);
    } finally {
      closeDbForTests();
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
    }
  });

  // =========================================================================
  // 6. Cited Inferred Brand Activations + Agent Drafts + MCP + Human-Lock Protection
  // =========================================================================

  it("ingests cited inferred brand activations via discover-activations, /api/agent drafts, and MCP, while strictly protecting human-locked campaigns", async () => {
    const prevDataDir = process.env.DATA_DIR;
    process.env.DATA_DIR = dataDir;
    closeDbForTests();

    try {
      const routeDb = getDb();
      const proj = await createProject(
        {
          name: "Activations Governance Test",
          country: "FR",
          brands: [{ domain: "fortuneo.fr", name: "Fortuneo" }],
        },
        routeDb
      );
      const brandId = proj.brands[0].id;

      // 1. Discover-activations route creates draft + inferred + citations + confidenceScore
      const createRes = await postDiscoverActivationsRoute(
        new Request(
          `http://localhost/api/projects/${proj.id}/brands/${brandId}/campaigns/discover-activations`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              activations: [
                {
                  name: "Fortuneo TV Spot Printemps 2026",
                  channel: "tv_cinema",
                  theme: "everyday_banking",
                  targetSegment: "mass_market",
                  keyMessage: "La banque en ligne préférée des Français",
                  confidenceScore: 82,
                  sourceCitations: [
                    {
                      label: "CB News Campaign Brief",
                      url: "https://www.cbnews.fr/fortuneo-tv-2026",
                      quote: "Nouvelle vague TV nationale en avril",
                    },
                  ],
                },
                {
                  name: "Fortuneo Affichage Métro Paris",
                  channel: "ooh_print",
                  confidenceScore: 76,
                  sourceCitations: [
                    {
                      label: "Stratégies OOH",
                      url: "https://www.strategies.fr/fortuneo-metro",
                    },
                  ],
                },
              ],
            }),
          }
        ),
        { params: Promise.resolve({ id: proj.id, brandId }) }
      );
      expect(createRes.status).toBe(201);
      const createJson = await createRes.json();
      expect(createJson.created).toHaveLength(2);
      expect(createJson.created[0]).toMatchObject({
        status: "draft",
        provenance: "inferred",
        channel: "tv_cinema",
        format: "video",
        confidenceScore: 82,
        sourceType: "agent_activation",
      });
      expect(createJson.created[1]).toMatchObject({
        status: "draft",
        provenance: "inferred",
        channel: "ooh_print",
        format: "print_ooh",
      });

      // 2. Reject missing citations or non-activation channel (400)
      const missingCitationRes = await postDiscoverActivationsRoute(
        new Request(
          `http://localhost/api/projects/${proj.id}/brands/${brandId}/campaigns/discover-activations`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "Uncited Event",
              channel: "events",
              confidenceScore: 90,
              sourceCitations: [],
            }),
          }
        ),
        { params: Promise.resolve({ id: proj.id, brandId }) }
      );
      expect(missingCitationRes.status).toBe(400);

      const badChannelRes = await postDiscoverActivationsRoute(
        new Request(
          `http://localhost/api/projects/${proj.id}/brands/${brandId}/campaigns/discover-activations`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "Meta Ad Misrouted",
              channel: "meta",
              confidenceScore: 90,
              sourceCitations: [{ label: "Src", url: "https://example.com" }],
            }),
          }
        ),
        { params: Promise.resolve({ id: proj.id, brandId }) }
      );
      expect(badChannelRes.status).toBe(400);

      // 3. Human-locked protection: create a manual/locked campaign, then attempt overwrite -> 409 HUMAN_LOCKED
      const lockedCampaign = (await createBrandCampaign(
        proj.id,
        brandId,
        {
          name: "Fortuneo Partenariat Voile",
          status: "active",
          channel: "partnerships",
          keyMessage: "Curated human message DO NOT TOUCH",
        },
        routeDb,
        { autoCacheMedia: false }
      ))!;

      const overwriteAttempt = await postDiscoverActivationsRoute(
        new Request(
          `http://localhost/api/projects/${proj.id}/brands/${brandId}/campaigns/discover-activations`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: "Fortuneo Partenariat Voile",
              channel: "partnerships",
              keyMessage: "Agent attempt to overwrite",
              confidenceScore: 95,
              sourceCitations: [
                { label: "Article", url: "https://example.com/voile" },
              ],
            }),
          }
        ),
        { params: Promise.resolve({ id: proj.id, brandId }) }
      );
      expect(overwriteAttempt.status).toBe(409);
      const overwriteJson = await overwriteAttempt.json();
      expect(overwriteJson.code).toBe("HUMAN_LOCKED");

      // Also lock a draft campaign by human edit -> attempting explicit campaignId update fails 409 HUMAN_LOCKED
      const tvDraftId = createJson.created[0].id;
      await updateBrandCampaign(
        proj.id,
        brandId,
        tvDraftId,
        { keyMessage: "Human edited key message" },
        routeDb
      );
      await expect(
        ingestBrandActivations(
          proj.id,
          brandId,
          [
            {
              campaignId: tvDraftId,
              name: "Fortuneo TV Spot Printemps 2026",
              channel: "tv_cinema",
              keyMessage: "Overwritten by agent",
              confidenceScore: 70,
              sourceCitations: [{ label: "Src", url: "https://example.com/tv" }],
            },
          ],
          { db: routeDb, autoCacheMedia: false }
        )
      ).rejects.toThrow(CampaignActivationError);

      // Verify untouched human data
      const afterCheck = (await listBrandCampaigns(proj.id, brandId, routeDb))!;
      expect(
        afterCheck.find((c) => c.id === lockedCampaign.id)?.keyMessage
      ).toBe("Curated human message DO NOT TOUCH");
      expect(afterCheck.find((c) => c.id === tvDraftId)?.keyMessage).toBe(
        "Human edited key message"
      );

      // 4. Unified /api/agent drafts route & MCP submit_cited_draft with target: "brand_activation"
      const agentDraftRes = await postAgentDraftsRoute(
        new Request(
          `http://localhost/api/agent/projects/${proj.id}/brands/${brandId}/drafts`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              target: "brand_activation",
              sourceAgent: "f1a-test-agent",
              payload: {
                name: "Fortuneo Press Launch Epargne",
                channel: "press",
                confidenceScore: 84,
                keyMessage: "Communiqué presse nouveau livret",
              },
              citations: [
                {
                  label: "Les Echos",
                  url: "https://www.lesechos.fr/fortuneo-epargne",
                },
              ],
            }),
          }
        ),
        { params: Promise.resolve({ id: proj.id, brandId }) }
      );
      expect(agentDraftRes.status).toBe(201);
      const agentDraftJson = await agentDraftRes.json();
      expect(agentDraftJson.target).toBe("brand_activation");
      expect(agentDraftJson.draft.status).toBe("draft");
      expect(agentDraftJson.draft.provenance).toBe("inferred");

      // MCP server round-trip for submit_cited_draft targeting brand_activation
      const mcpFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/drafts")) {
          return postAgentDraftsRoute(
            new Request(url.href, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: init?.body,
            }),
            { params: Promise.resolve({ id: proj.id, brandId }) }
          );
        }
        return new Response("Not found", { status: 404 });
      });

      const mcp = createMcpHandler({
        apiUrl: "http://127.0.0.1:3000",
        fetchImpl: mcpFetch as unknown as typeof fetch,
      });
      const mcpResp = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: {
          name: "submit_cited_draft",
          arguments: {
            projectId: proj.id,
            brandId,
            target: "brand_activation",
            payload: {
              name: "Fortuneo Festival Sponsoring",
              channel: "events",
              confidenceScore: 79,
            },
            citations: [
              { label: "Event site", url: "https://example.com/festival" },
            ],
          },
        },
      })) as { result?: { isError?: boolean; structuredContent?: { draft?: { channel?: string; provenance?: string } } } };

      expect(mcpResp.result?.isError).toBe(false);
      expect(mcpResp.result?.structuredContent?.draft?.channel).toBe("events");
      expect(mcpResp.result?.structuredContent?.draft?.provenance).toBe("inferred");
    } finally {
      closeDbForTests();
      if (prevDataDir === undefined) delete process.env.DATA_DIR;
      else process.env.DATA_DIR = prevDataDir;
    }
  });

  // =========================================================================
  // 7. Edge Cases: SSRF, Symlink/Traversal, Oversize & Cache-Cap, Non-EU Reach
  // =========================================================================

  it("rejects SSRF/private-IP URLs, disallowed MIME types, symlinks, path traversal, oversize media, and cache-cap violations", async () => {
    const fetchShouldNotBeCalled = vi.fn(async () =>
      makeBinaryResponse(Buffer.from("SHOULD_NOT_RUN"), "image/png")
    );

    // 7a. SSRF: private IP literal (loopback, RFC1918, AWS metadata) & private DNS resolution
    for (const badUrl of [
      "http://127.0.0.1/secret.png",
      "http://10.0.0.1/internal.jpg",
      "http://169.254.169.254/latest/meta-data/",
      "http://localhost:8080/admin.png",
    ]) {
      await expect(
        cacheRemoteMediaAsset(
          { sourceUrl: badUrl, mediaKind: "image", throwOnError: true },
          {
            db,
            dataDir,
            fetchImpl: fetchShouldNotBeCalled as unknown as typeof fetch,
            dnsLookup: publicLookup,
          }
        )
      ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
    }

    await expect(
      cacheRemoteMediaAsset(
        {
          sourceUrl: "https://internal.corp.example/logo.png",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          db,
          dataDir,
          fetchImpl: fetchShouldNotBeCalled as unknown as typeof fetch,
          dnsLookup: privateLookup,
        }
      )
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });
    expect(fetchShouldNotBeCalled).not.toHaveBeenCalled();

    // 7b. SSRF via redirect hop to loopback
    const redirectFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/private.png" },
      })
    );
    await expect(
      cacheRemoteMediaAsset(
        {
          sourceUrl: "https://cdn.example.com/redir.png",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          db,
          dataDir,
          fetchImpl: redirectFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
        }
      )
    ).rejects.toMatchObject({ code: "SSRF_BLOCKED" });

    // 7c. Disallowed MIME type (SVG / HTML) rejected
    await expect(
      cacheRemoteMediaAsset(
        {
          sourceUrl: "https://cdn.example.com/xss.svg",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          db,
          dataDir,
          fetchImpl: (async () =>
            makeBinaryResponse(
              Buffer.from("<svg onload=alert(1)/>"),
              "image/svg+xml"
            )) as unknown as typeof fetch,
          dnsLookup: publicLookup,
        }
      )
    ).rejects.toMatchObject({ code: "UNSUPPORTED_MIME" });

    // 7d. Oversize media rejected with MEDIA_TOO_LARGE (413)
    const bigBuf = Buffer.alloc(2048, 0x41);
    await expect(
      cacheRemoteMediaAsset(
        {
          sourceUrl: "https://cdn.example.com/too-big.png",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          db,
          dataDir,
          maxImageBytes: 1024,
          fetchImpl: (async () =>
            makeBinaryResponse(bigBuf, "image/png")) as unknown as typeof fetch,
          dnsLookup: publicLookup,
        }
      )
    ).rejects.toMatchObject({ code: "MEDIA_TOO_LARGE", httpStatus: 413 });

    // 7e. Cache cap enforcement (maxCacheBytesOverride = 500 bytes)
    const firstFile = Buffer.alloc(350, 0x42);
    const secondFile = Buffer.alloc(300, 0x43);
    const firstOk = await cacheRemoteMediaAsset(
      {
        sourceUrl: "https://cdn.example.com/cap-1.png",
        mediaKind: "image",
        throwOnError: true,
      },
      {
        db,
        dataDir,
        maxCacheBytesOverride: 500,
        fetchImpl: (async () =>
          makeBinaryResponse(firstFile, "image/png")) as unknown as typeof fetch,
        dnsLookup: publicLookup,
      }
    );
    expect(firstOk.asset.status).toBe("cached");

    // Second unique file pushes total to 650 > 500 -> rejected (throwOnError) and recorded as skipped
    await expect(
      cacheRemoteMediaAsset(
        {
          sourceUrl: "https://cdn.example.com/cap-2.png",
          mediaKind: "image",
          throwOnError: true,
        },
        {
          db,
          dataDir,
          maxCacheBytesOverride: 500,
          fetchImpl: (async () =>
            makeBinaryResponse(secondFile, "image/png")) as unknown as typeof fetch,
          dnsLookup: publicLookup,
        }
      )
    ).rejects.toMatchObject({ code: "CACHE_CAP_EXCEEDED", httpStatus: 413 });

    const skippedRows = await db
      .select()
      .from(cachedMediaAssets)
      .where(eq(cachedMediaAssets.sourceUrl, "https://cdn.example.com/cap-2.png"));
    expect(skippedRows).toHaveLength(1);
    expect(skippedRows[0].status).toBe("skipped");

    // 7f. Path traversal & symlink rejection
    expect(() =>
      verifyContainedMediaPath("../benchmark.db", { dataDir })
    ).toThrow(MediaCacheError);
    expect(() =>
      verifyContainedMediaPath("/etc/passwd", { dataDir })
    ).toThrow(MediaCacheError);

    // Plant a symlink inside media-cache pointing to an external file
    const outsideFile = path.join(tmpDir, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "TOP_SECRET_DATA");
    const mediaRoot = resolveMediaCacheRoot(dataDir);
    const symlinkShard = path.join(mediaRoot, "zz");
    fs.mkdirSync(symlinkShard, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(symlinkShard, "evil.png"));

    const symAssetId = crypto.randomUUID();
    await db.insert(cachedMediaAssets).values({
      id: symAssetId,
      contentSha256: "zz".repeat(32),
      sourceUrl: "https://cdn.example.com/evil.png",
      localRelPath: "zz/evil.png",
      mimeType: "image/png",
      mediaKind: "image",
      sizeBytes: 15,
      status: "cached",
      createdAt: new Date().toISOString(),
    });

    await expect(
      readCachedMediaAsset(symAssetId, { db, dataDir })
    ).rejects.toMatchObject({ code: "PATH_TRAVERSAL" });
  });

  it("handles non-EU ads with missing EU DSA reach gracefully without throwing errors", async () => {
    // 1. US advertiser payload with is_aaa_eligible=false and no EU reach
    const parsedNonEu = parseTregAdvertiserPayload(
      JSON.stringify({
        results: [
          {
            ad_archive_id: "us-ad-901",
            is_aaa_eligible: false,
            publisher_platforms: ["facebook"],
            snapshot: {
              title: "US Checking Promo",
              body: { text: "Open a US checking account." },
              cta_text: "Sign Up",
            },
          },
        ],
      }),
      { country: "US", metaPageId: "999888777" },
      "call-us",
      "confirmed",
      { endpoint: SCRAPECREATORS_TREG_ENDPOINT }
    );

    expect(parsedNonEu.country).toBe("US");
    expect(parsedNonEu.sampleAds).toHaveLength(1);
    expect(parsedNonEu.sampleAds![0].isEuDsaEligible).toBe(false);
    expect(parsedNonEu.sampleAds![0].euTotalReach).toBeUndefined();

    // 2. Free EU DSA reach enrichment for a non-EU ad (missing aaa_info) succeeds cleanly with null reach
    const proj = await createProject(
      {
        name: "Non-EU Fallback Test",
        country: "US",
        brands: [{ domain: "chase.com", name: "Chase" }],
      },
      db
    );
    const brandId = proj.brands[0].id;
    const camp = (await createBrandCampaign(
      proj.id,
      brandId,
      {
        name: "US Checking Promo",
        country: "US",
        channel: "meta",
        sourceType: "treg_meta_ads",
        ads: [
          {
            adArchiveId: "us-ad-901",
            headline: "US Checking Promo",
            body: "Open a US checking account.",
            ctaText: "Sign Up",
            platforms: ["facebook"],
            startDate: "2026-12-01T00:00:00.000Z",
            snapshotUrl: null,
            isEuDsaEligible: false,
          },
        ],
      },
      db,
      { autoCacheMedia: false }
    ))!;

    const usVaultDeps = {
      db,
      dataDir,
      env: { BENCHMARK_VAULT_KEY: validMasterKeyHex },
    };
    await saveConnectorSecret(
      {
        secretKey: TREG_SECRET_KEY,
        provider: TREG_PROVIDER,
        token: "treg_live_synthetic_token_us_test",
      },
      usVaultDeps
    );

    const enrichRes = await enrichCampaignEuReach(proj.id, brandId, camp.id, {
      ...usVaultDeps,
      fetchOptions: {
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              body: {
                snapshot: { display_format: "IMAGE", images: [] },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          )) as unknown as typeof fetch,
        dnsLookup: publicLookup,
      },
    });

    expect(enrichRes).not.toBeNull();
    expect(enrichRes!.failedCount).toBe(0);
    expect(enrichRes!.unavailableCount).toBe(1);
    expect(enrichRes!.campaign.estimatedReach).toBeNull();
    expect(enrichRes!.campaign.ads[0].euTotalReach).toBeUndefined();
  });
});
