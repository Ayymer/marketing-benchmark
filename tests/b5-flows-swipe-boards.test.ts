import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeDbForTests,
  getDb,
  getRawSqlite,
  initDatabase,
  runVersionedMigrations,
} from "@/db";
import { manualCaptures, observations, projectBrands, runs } from "@/db/schema";
import { createProject } from "@/lib/projects/service";
import { createBrandCampaign } from "@/lib/workspace/campaigns-service";
import {
  listBrandManualCaptures,
  MAX_CAPTURE_BYTES,
  resolveContainedUploadPath,
} from "@/lib/workspace/captures-service";
import {
  GET as getCapturesRoute,
  POST as postCapturesRoute,
} from "@/app/api/projects/[id]/brands/[brandId]/captures/route";
import {
  DELETE as deleteCaptureByIdRoute,
  GET as getCaptureByIdRoute,
  PATCH as patchCaptureByIdRoute,
} from "@/app/api/projects/[id]/brands/[brandId]/captures/[captureId]/route";
import { GET as getCaptureFileRoute } from "@/app/api/captures/[captureId]/file/route";
import { GET as getProjectFlowsRoute } from "@/app/api/projects/[id]/flows/route";
import {
  GET as listSwipeBoardsRoute,
  POST as createSwipeBoardRoute,
} from "@/app/api/projects/[id]/swipe-boards/route";
import {
  DELETE as deleteSwipeBoardRoute,
  GET as getSwipeBoardRoute,
  PATCH as patchSwipeBoardRoute,
} from "@/app/api/projects/[id]/swipe-boards/[boardId]/route";
import {
  GET as listSwipeBoardItemsRoute,
  POST as addSwipeBoardItemRoute,
} from "@/app/api/projects/[id]/swipe-boards/[boardId]/items/route";
import {
  DELETE as deleteSwipeBoardItemRoute,
  GET as getSwipeBoardItemRoute,
  PATCH as patchSwipeBoardItemRoute,
} from "@/app/api/projects/[id]/swipe-boards/[boardId]/items/[itemId]/route";

function makePngBytes(label = "png"): Uint8Array {
  return new TextEncoder().encode(`\x89PNG\r\n\x1a\n${label}`);
}

function makeUploadRequest(
  url: string,
  fields: Record<string, string | undefined>,
  file: { name: string; type: string; content: Uint8Array | string }
): Request {
  const form = new FormData();
  const blobPart =
    typeof file.content === "string"
      ? file.content
      : new Uint8Array(file.content);
  form.append("file", new File([blobPart], file.name, { type: file.type }));
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined) form.append(k, v);
  }
  return new Request(url, { method: "POST", body: form });
}

function makeJsonRequest(url: string, method: string, body?: unknown): Request {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

async function seedPaidAdsSnapshot(
  projectId: string,
  brandId: string,
  adArchiveIds: string[]
): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();
  const runId = `run-${brandId}-${Math.random().toString(36).slice(2, 8)}`;
  await db.insert(runs).values({
    id: runId,
    projectId,
    status: "completed",
    layerScope: "layer2_treg",
    inputsSnapshotJson: "{}",
    quotedCostUsd: 0.01,
    actualCostUsd: 0.01,
    costStatus: "confirmed",
    progressJson: "{}",
    startedAt: now,
    updatedAt: now,
    dispatchedAt: now,
    completedAt: now,
  });
  await db.insert(observations).values({
    id: `obs-${runId}`,
    runId,
    brandId,
    capability: "paid_ads",
    provider: "treg_meta_ads",
    endpoint: "virloai.meta-ads.library.advertiser",
    schemaVersion: "1.0.0",
    status: "ok",
    latencyMs: 120,
    cached: false,
    costUsd: 0.01,
    evidenceJson: "{}",
    typedValueJson: JSON.stringify({
      mode: "advertiser_snapshot",
      activeAdCount: adArchiveIds.length,
      adsReturned: adArchiveIds.length,
      sampleAds: adArchiveIds.map((adArchiveId) => ({
        adArchiveId,
        headline: `Headline ${adArchiveId}`,
        body: `Body ${adArchiveId}`,
        ctaText: "Ouvrir",
        platforms: ["facebook"],
        startDate: now,
        snapshotUrl: `https://www.facebook.com/ads/library/?id=${adArchiveId}`,
      })),
    }),
    warningsJson: "[]",
    linksJson: "[]",
    errorJson: null,
    fetchedAt: now,
  });
}

describe("B5 Backend Slice: Mobbin-Lite UX Flow Sequences & Foreplay-Lite Swipe Boards", () => {
  let tmpDir: string;
  let dataDir: string;
  let prevDataDir: string | undefined;

  beforeEach(() => {
    prevDataDir = process.env.DATA_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mb-b5-test-"));
    dataDir = path.join(tmpDir, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    process.env.DATA_DIR = dataDir;
    closeDbForTests();
  });

  afterEach(() => {
    closeDbForTests();
    if (prevDataDir === undefined) {
      delete process.env.DATA_DIR;
    } else {
      process.env.DATA_DIR = prevDataDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // =========================================================================
  // 1. Idempotent Migration 007 on Populated Pre-B5 DB + Indexes + Cascade FKs
  // =========================================================================

  it("applies migration 007_b5_flows_swipe_boards idempotently on a populated pre-B5 DB with intact captures, indexes, and cascading FKs", () => {
    const legacyDbPath = path.join(tmpDir, "pre-b5.db");
    const legacy = new Database(legacyDbPath);
    legacy.pragma("foreign_keys = ON");

    legacy.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      CREATE TABLE folders (
        id TEXT PRIMARY KEY NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE projects (
        id TEXT PRIMARY KEY NOT NULL,
        folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL,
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
      CREATE TABLE manual_captures (
        id TEXT PRIMARY KEY NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        brand_id TEXT NOT NULL REFERENCES project_brands(id) ON DELETE CASCADE,
        section TEXT NOT NULL,
        slot_key TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL,
        stored_rel_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, name, applied_at) VALUES
        (1, '001_projects_folder_id_fk', '2026-12-01T00:00:00.000Z'),
        (2, '002_legacy_preset_axa_entry_url', '2026-12-01T00:00:00.000Z'),
        (3, '003_v041_hardening_columns_and_paid_ops', '2026-12-01T00:00:00.000Z'),
        (4, '004_v05_core_marketing_workspace', '2026-12-01T00:00:00.000Z'),
        (5, '005_v06_branding_redesign', '2026-12-01T00:00:00.000Z'),
        (6, '006_b2_libraries', '2026-12-01T00:00:00.000Z');
      INSERT INTO projects (id, name, description, country, created_at, updated_at) VALUES
        ('proj-1', 'FR Retail Banks', 'Pre-B5 project', 'FR', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      INSERT INTO project_brands (id, project_id, domain, name, position) VALUES
        ('brand-1', 'proj-1', 'boursobank.com', 'BoursoBank', 0),
        ('brand-2', 'proj-1', 'fortuneo.fr', 'Fortuneo', 1);
      INSERT INTO manual_captures (
        id, project_id, brand_id, section, slot_key, title, notes,
        file_name, stored_rel_path, mime_type, size_bytes, created_at
      ) VALUES (
        'cap-legacy-1', 'proj-1', 'brand-1', 'branding', 'brand_guidelines',
        'Legacy Brand Guide', 'Existing capture before B5',
        'guide.pdf', 'proj-1/brand-1/cap-legacy-1.pdf', 'application/pdf', 2048,
        '2026-12-10T10:00:00.000Z'
      );
    `);
    legacy.close();

    // First init -> runs migration 7
    const { sqlite } = initDatabase(legacyDbPath);
    try {
      const mig7 = sqlite
        .prepare("SELECT version, name FROM schema_migrations WHERE version = 7")
        .get() as { version: number; name: string } | undefined;
      expect(mig7).toEqual({ version: 7, name: "007_b5_flows_swipe_boards" });

      // 5 nullable flow columns added to manual_captures
      const capCols = (
        sqlite.prepare("PRAGMA table_info(manual_captures)").all() as Array<{
          name: string;
          notnull: number;
        }>
      ).reduce<Record<string, number>>((acc, c) => {
        acc[c.name] = c.notnull;
        return acc;
      }, {});
      for (const col of [
        "flow_id",
        "flow_name",
        "flow_category",
        "step_order",
        "step_caption",
      ]) {
        expect(capCols[col]).toBe(0); // nullable
      }

      // Existing capture row preserved 100% intact
      const preserved = sqlite
        .prepare(
          "SELECT id, title, section, flow_id, flow_name, flow_category, step_order, step_caption FROM manual_captures WHERE id = 'cap-legacy-1'"
        )
        .get() as Record<string, unknown>;
      expect(preserved).toEqual({
        id: "cap-legacy-1",
        title: "Legacy Brand Guide",
        section: "branding",
        flow_id: null,
        flow_name: null,
        flow_category: null,
        step_order: null,
        step_caption: null,
      });

      // Verify required indexes exist (including unique pin index)
      const indexNames = (
        sqlite
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all() as Array<{ name: string }>
      ).map((r) => r.name);
      expect(indexNames).toContain("idx_manual_captures_flow_steps");
      expect(indexNames).toContain("idx_swipe_boards_project_updated");
      expect(indexNames).toContain("idx_swipe_board_items_board_position");
      expect(indexNames).toContain("idx_swipe_board_items_unique_pin");

      // Verify cascading FKs on swipe_boards and swipe_board_items
      const boardFks = sqlite
        .prepare("PRAGMA foreign_key_list(swipe_boards)")
        .all() as Array<{ table: string; from: string; on_delete: string }>;
      expect(
        boardFks.some(
          (fk) =>
            fk.from === "project_id" &&
            fk.table === "projects" &&
            fk.on_delete.toUpperCase() === "CASCADE"
        )
      ).toBe(true);

      const itemFks = sqlite
        .prepare("PRAGMA foreign_key_list(swipe_board_items)")
        .all() as Array<{ table: string; from: string; on_delete: string }>;
      expect(
        itemFks.some(
          (fk) =>
            fk.from === "board_id" &&
            fk.table === "swipe_boards" &&
            fk.on_delete.toUpperCase() === "CASCADE"
        )
      ).toBe(true);
      expect(
        itemFks.some(
          (fk) =>
            fk.from === "brand_id" &&
            fk.table === "project_brands" &&
            fk.on_delete.toUpperCase() === "CASCADE"
        )
      ).toBe(true);

      // Verify live cascade behavior:
      // 1) Deleting a brand cascades its swipe_board_items
      sqlite.exec(`
        INSERT INTO swipe_boards (id, project_id, name, description, created_at, updated_at)
        VALUES ('sb-1', 'proj-1', 'Onboarding Inspirations', '', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z');
        INSERT INTO swipe_board_items (id, board_id, project_id, brand_id, item_type, ref_id, title, position, created_at)
        VALUES
          ('sbi-1', 'sb-1', 'proj-1', 'brand-1', 'ad', 'ad-1', 'Bourso Ad', 0, '2026-12-20T00:00:00.000Z'),
          ('sbi-2', 'sb-1', 'proj-1', 'brand-2', 'ad', 'ad-2', 'Fortuneo Ad', 1, '2026-12-20T00:00:00.000Z');
      `);
      sqlite.prepare("DELETE FROM project_brands WHERE id = 'brand-2'").run();
      const remainingAfterBrandDelete = sqlite
        .prepare("SELECT id FROM swipe_board_items")
        .all() as Array<{ id: string }>;
      expect(remainingAfterBrandDelete.map((r) => r.id)).toEqual(["sbi-1"]);

      // 2) Deleting the board cascades remaining items
      sqlite.prepare("DELETE FROM swipe_boards WHERE id = 'sb-1'").run();
      const remainingAfterBoardDelete = sqlite
        .prepare("SELECT id FROM swipe_board_items")
        .all() as Array<{ id: string }>;
      expect(remainingAfterBoardDelete).toHaveLength(0);

      // 3) Deleting the project cascades boards and items
      sqlite.exec(`
        INSERT INTO swipe_boards (id, project_id, name, description, created_at, updated_at)
        VALUES ('sb-2', 'proj-1', 'Cards Board', '', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z');
        INSERT INTO swipe_board_items (id, board_id, project_id, brand_id, item_type, ref_id, title, position, created_at)
        VALUES ('sbi-3', 'sb-2', 'proj-1', 'brand-1', 'capture', 'cap-legacy-1', 'Legacy Guide', 0, '2026-12-20T00:00:00.000Z');
      `);
      sqlite.prepare("DELETE FROM projects WHERE id = 'proj-1'").run();
      expect(
        sqlite.prepare("SELECT COUNT(*) AS cnt FROM swipe_boards").get()
      ).toEqual({ cnt: 0 });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS cnt FROM swipe_board_items").get()
      ).toEqual({ cnt: 0 });

      // Idempotent re-run
      runVersionedMigrations(sqlite);
      expect(
        sqlite
          .prepare("SELECT COUNT(*) AS cnt FROM schema_migrations WHERE version = 7")
          .get()
      ).toEqual({ cnt: 1 });
    } finally {
      sqlite.close();
    }

    // Re-open via initDatabase -> strictly idempotent
    const second = initDatabase(legacyDbPath);
    try {
      expect(
        second.sqlite
          .prepare("SELECT COUNT(*) AS cnt FROM schema_migrations WHERE version = 7")
          .get()
      ).toEqual({ cnt: 1 });
    } finally {
      second.sqlite.close();
    }
  });

  // =========================================================================
  // 2. Mobbin-Lite Flow Captures: Upload, Patch, Delete, Security & Isolation
  // =========================================================================

  it("uploads, patches, orders, serves safely, and deletes flow captures while keeping branding counts isolated", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "FR Retail UX Benchmark",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "Fortuneo", domain: "fortuneo.fr" },
        ],
      },
      db
    );
    const b1 = project.brands[0].id;
    const b2 = project.brands[1].id;

    // Upload a branding capture to ensure section="branding" stays strictly isolated
    const brandingRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        {
          section: "branding",
          slotKey: "brand_guidelines",
          title: "Brand Book 2026",
        },
        { name: "brand-book.png", type: "image/png", content: makePngBytes("brand") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    expect(brandingRes.status).toBe(201);

    // Upload flow step 2 first, then step 1
    const step2Res = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        {
          section: "product_ux",
          slotKey: "onboarding_step",
          title: "KYC ID Scan",
          flowId: "bourso-onboarding-2026",
          flowName: "Account Onboarding",
          flowCategory: "onboarding",
          stepOrder: "2",
          stepCaption: "User scans national ID card with live liveness check",
        },
        { name: "step-2.png", type: "image/png", content: makePngBytes("step2") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    expect(step2Res.status).toBe(201);
    const step2Body = await step2Res.json();
    expect(step2Body.capture.flowId).toBe("bourso-onboarding-2026");
    expect(step2Body.capture.flowCategory).toBe("onboarding");
    expect(step2Body.capture.stepOrder).toBe(2);
    expect(step2Body.capture.stepCaption).toContain("national ID card");

    // Upload step 1
    const step1Res = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        {
          section: "product_ux",
          slotKey: "onboarding_step",
          title: "Welcome & Offer Picker",
          flowId: "bourso-onboarding-2026",
          flowName: "Account Onboarding",
          flowCategory: "onboarding",
          stepOrder: "1",
          stepCaption: "Select Welcome vs Ultim card tier",
        },
        { name: "step-1.png", type: "image/png", content: makePngBytes("step1") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    expect(step1Res.status).toBe(201);
    const step1Body = await step1Res.json();

    // Verify branding capture count is STILL 1 (isolated from product_ux flow captures)
    const brandingOnly = await listBrandManualCaptures(project.id, b1, {
      section: "branding",
      db,
      dataDir,
    });
    expect(brandingOnly).toHaveLength(1);
    expect(brandingOnly![0].title).toBe("Brand Book 2026");

    // Verify file serving still sends nosniff header
    const fileRes = await getCaptureFileRoute(
      new Request(`http://localhost/api/captures/${step1Body.capture.id}/file?inline=1`),
      { params: Promise.resolve({ captureId: step1Body.capture.id }) }
    );
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fileRes.headers.get("content-type")).toBe("image/png");

    // Reject disallowed file type (.svg) and invalid flowCategory / stepOrder
    const svgRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        { flowId: "bad-svg", flowCategory: "onboarding", stepOrder: "1" },
        { name: "evil.svg", type: "image/svg+xml", content: "<svg/>" }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    expect(svgRes.status).toBe(400);

    const badCatRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        { flowId: "bad-cat", flowCategory: "crypto_hype", stepOrder: "1" },
        { name: "ok.png", type: "image/png", content: makePngBytes("ok") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    expect(badCatRes.status).toBe(400);

    const badStepRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        { flowId: "bad-step", flowCategory: "onboarding", stepOrder: "-3" },
        { name: "ok.png", type: "image/png", content: makePngBytes("ok") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    expect(badStepRes.status).toBe(400);

    // Reject >20 MB upload cleanly
    const hugeRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        { flowId: "huge", flowCategory: "onboarding", stepOrder: "1" },
        {
          name: "huge.txt",
          type: "text/plain",
          content: new Uint8Array(MAX_CAPTURE_BYTES + 1),
        }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    expect(hugeRes.status).toBe(413);

    // GET single capture via [captureId] route
    const singleGetRes = await getCaptureByIdRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${step2Body.capture.id}`
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: step2Body.capture.id,
        }),
      }
    );
    expect(singleGetRes.status).toBe(200);
    expect((await singleGetRes.json()).capture.id).toBe(step2Body.capture.id);

    // PATCH capture flow metadata via [captureId] route
    const patchRes = await patchCaptureByIdRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${step2Body.capture.id}`,
        "PATCH",
        {
          stepOrder: 0,
          stepCaption: "Moved KYC before offer selection",
          flowCategory: "kyc",
        }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: step2Body.capture.id,
        }),
      }
    );
    expect(patchRes.status).toBe(200);
    const patchedBody = await patchRes.json();
    expect(patchedBody.capture.stepOrder).toBe(0);
    expect(patchedBody.capture.flowCategory).toBe("kyc");
    expect(patchedBody.capture.stepCaption).toBe("Moved KYC before offer selection");

    // Cross-brand PATCH attempt returns 404
    const wrongBrandPatch = await patchCaptureByIdRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${b2}/captures/${step2Body.capture.id}`,
        "PATCH",
        { stepOrder: 5 }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b2,
          captureId: step2Body.capture.id,
        }),
      }
    );
    expect(wrongBrandPatch.status).toBe(404);

    // Filter captures by flowId on brand captures GET route
    const filteredListRes = await getCapturesRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures?flowId=bourso-onboarding-2026`
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    expect(filteredListRes.status).toBe(200);
    expect((await filteredListRes.json()).captures).toHaveLength(2);

    // DELETE capture via [captureId] route removes BOTH DB row and local disk file inside DATA_DIR/uploads
    const diskPath = resolveContainedUploadPath(
      step2Body.capture.storedRelPath,
      dataDir
    );
    expect(fs.existsSync(diskPath)).toBe(true);

    const delRes = await deleteCaptureByIdRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${step2Body.capture.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: step2Body.capture.id,
        }),
      }
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true });
    expect(fs.existsSync(diskPath)).toBe(false);

    // Second delete -> 404
    const delAgain = await deleteCaptureByIdRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${step2Body.capture.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: step2Body.capture.id,
        }),
      }
    );
    expect(delAgain.status).toBe(404);
  });

  // =========================================================================
  // 2b. B1 Regression: DELETE Rejects Symlinks & Unsafe Paths Before DB/Disk Mutation
  // =========================================================================

  it("B1 regression: rejects deleting a capture via symlink to another capture, tampered hierarchy, or symlinked dir while handling genuine ENOENT cleanly", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Symlink Security Project",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "Fortuneo", domain: "fortuneo.fr" },
        ],
      },
      db
    );
    const b1 = project.brands[0].id;
    const b2 = project.brands[1].id;

    // Upload victim capture (capA) and attacker/target capture (capB) under b1
    const capARes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        { section: "product_ux", title: "Victim Capture" },
        { name: "victim.png", type: "image/png", content: makePngBytes("victim") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    const capA = (await capARes.json()).capture;
    const capADiskPath = resolveContainedUploadPath(capA.storedRelPath, dataDir);

    const capBRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        { section: "product_ux", title: "Symlinked Capture" },
        { name: "target.png", type: "image/png", content: makePngBytes("target") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    const capB = (await capBRes.json()).capture;
    const capBDiskPath = resolveContainedUploadPath(capB.storedRelPath, dataDir);

    // Replace capB's disk file with a symlink pointing directly to capA inside the same uploads dir
    fs.unlinkSync(capBDiskPath);
    fs.symlinkSync(capADiskPath, capBDiskPath);

    // DELETE capB MUST fail with 400 PATH_TRAVERSAL, NOT unlink capA, and NOT delete capB's DB row
    const symDelRes = await deleteCaptureByIdRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${capB.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: capB.id,
        }),
      }
    );
    expect(symDelRes.status).toBe(400);
    expect((await symDelRes.json()).code).toBe("PATH_TRAVERSAL");
    expect(fs.existsSync(capADiskPath)).toBe(true);
    expect(fs.lstatSync(capBDiskPath).isSymbolicLink()).toBe(true);

    const capBRowStillExists = await db
      .select({ id: manualCaptures.id })
      .from(manualCaptures)
      .where(eq(manualCaptures.id, capB.id));
    expect(capBRowStillExists).toHaveLength(1);

    // Also verify tampered stored_rel_path pointing to another brand's file fails 400 without deleting DB row or victim
    const capB2Res = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b2}/captures`,
        { section: "product_ux", title: "Brand 2 Capture" },
        { name: "b2.png", type: "image/png", content: makePngBytes("b2") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b2 }) }
    );
    const capB2 = (await capB2Res.json()).capture;

    await db
      .update(manualCaptures)
      .set({ storedRelPath: capA.storedRelPath })
      .where(eq(manualCaptures.id, capB2.id));

    const wrongHierarchyDel = await deleteCaptureByIdRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${b2}/captures/${capB2.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b2,
          captureId: capB2.id,
        }),
      }
    );
    expect(wrongHierarchyDel.status).toBe(400);
    expect((await wrongHierarchyDel.json()).code).toBe("PATH_TRAVERSAL");
    expect(fs.existsSync(capADiskPath)).toBe(true);
    expect(
      await db
        .select({ id: manualCaptures.id })
        .from(manualCaptures)
        .where(eq(manualCaptures.id, capB2.id))
    ).toHaveLength(1);

    // Remove the symlink cleanly so capB's file is genuinely missing (ENOENT) -> DELETE succeeds 200 and deletes DB row
    fs.unlinkSync(capBDiskPath);
    const enoentDelRes = await deleteCaptureByIdRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${capB.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: capB.id,
        }),
      }
    );
    expect(enoentDelRes.status).toBe(200);
    expect(await enoentDelRes.json()).toEqual({ deleted: true });
    expect(
      await db
        .select({ id: manualCaptures.id })
        .from(manualCaptures)
        .where(eq(manualCaptures.id, capB.id))
    ).toHaveLength(0);
    // Victim capture A remains completely untouched
    expect(fs.existsSync(capADiskPath)).toBe(true);

    // Symlinked intermediate <brandId> directory MUST also be rejected with 400 before DB deletion
    const capSymDirRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b2}/captures`,
        { section: "product_ux", title: "Brand 2 Dir Symlink" },
        { name: "dirsym.png", type: "image/png", content: makePngBytes("dirsym") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b2 }) }
    );
    const capSymDir = (await capSymDirRes.json()).capture;
    const b2Dir = path.join(dataDir, "uploads", project.id, b2);
    const decoyDir = path.join(tmpDir, "decoy-brand-dir");
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.rmSync(b2Dir, { recursive: true, force: true });
    fs.symlinkSync(decoyDir, b2Dir);

    const symDirDelRes = await deleteCaptureByIdRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/brands/${b2}/captures/${capSymDir.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b2,
          captureId: capSymDir.id,
        }),
      }
    );
    expect(symDirDelRes.status).toBe(400);
    expect((await symDirDelRes.json()).code).toBe("PATH_TRAVERSAL");
    expect(
      await db
        .select({ id: manualCaptures.id })
        .from(manualCaptures)
        .where(eq(manualCaptures.id, capSymDir.id))
    ).toHaveLength(1);
  });

  // =========================================================================
  // 2c. P1.2 Regression: Clearing flowId: null Persists Across Subsequent PATCHes
  // =========================================================================

  it("P1.2 regression: keeps flowId: null across subsequent unrelated PATCH edits and derives flowId only when flowName is explicitly patched", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "FlowId Null Persistence",
        country: "FR",
        brands: [{ name: "BoursoBank", domain: "boursobank.com" }],
      },
      db
    );
    const b1 = project.brands[0].id;

    const uploadRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        {
          section: "product_ux",
          title: "Step 1",
          flowId: "onb-1",
          flowName: "Account Onboarding",
          flowCategory: "onboarding",
          stepOrder: "1",
        },
        { name: "s1.png", type: "image/png", content: makePngBytes("s1") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    const cap = (await uploadRes.json()).capture;
    expect(cap.flowId).toBe("onb-1");

    // 1. Explicitly clear flowId to null (flowName still stored on row)
    const clearRes = await patchCaptureByIdRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${cap.id}`,
        "PATCH",
        { flowId: null }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: cap.id,
        }),
      }
    );
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()).capture;
    expect(cleared.flowId).toBeNull();
    expect(cleared.flowName).toBe("Account Onboarding");

    // 2. Subsequent unrelated PATCH (editing notes only) MUST NOT resurrect flowId
    const noteEditRes = await patchCaptureByIdRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${cap.id}`,
        "PATCH",
        { notes: "Standalone UX screenshot now" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: cap.id,
        }),
      }
    );
    expect(noteEditRes.status).toBe(200);
    const afterNoteEdit = (await noteEditRes.json()).capture;
    expect(afterNoteEdit.notes).toBe("Standalone UX screenshot now");
    expect(afterNoteEdit.flowId).toBeNull();

    // 3. Explicit PATCH supplying a non-empty flowName (omitting flowId) derives flowId cleanly
    const reattachRes = await patchCaptureByIdRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures/${cap.id}`,
        "PATCH",
        { flowName: "Card Freeze Flow" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          brandId: b1,
          captureId: cap.id,
        }),
      }
    );
    expect(reattachRes.status).toBe(200);
    const reattached = (await reattachRes.json()).capture;
    expect(reattached.flowId).toBe("card-freeze-flow");
    expect(reattached.flowName).toBe("Card Freeze Flow");
  });

  // =========================================================================
  // 3. GET /api/projects/[id]/flows Side-by-Side Comparison, Filtering & P1.1
  // =========================================================================

  it("returns ordered side-by-side UX flow sequences and preserves partial-step + uncategorized 'other' flows when filtering by flowCategory", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Peer Flow Comparison",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "Fortuneo", domain: "fortuneo.fr" },
        ],
      },
      db
    );
    const b1 = project.brands[0].id;
    const b2 = project.brands[1].id;

    // Upload non-flow capture (must NOT appear in /flows)
    await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        { section: "offers_pricing", title: "Fee PDF" },
        { name: "fees.png", type: "image/png", content: makePngBytes("fees") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );

    const uploads = [
      // BoursoBank onboarding steps uploaded out-of-order:
      // Note step 2 deliberately omits flowCategory (null) -> P1.1 must still include step 2 under flowCategory=onboarding!
      {
        brandId: b1,
        flowId: "onb-main",
        flowName: "Mobile Onboarding",
        flowCategory: "onboarding",
        stepOrder: "3",
        title: "Step 3 - First Deposit",
      },
      {
        brandId: b1,
        flowId: "onb-main",
        flowName: "Mobile Onboarding",
        flowCategory: undefined,
        stepOrder: undefined,
        title: "Bonus Screen (Unordered)",
      },
      {
        brandId: b1,
        flowId: "onb-main",
        flowName: "Mobile Onboarding",
        flowCategory: "onboarding",
        stepOrder: "1",
        title: "Step 1 - Welcome",
      },
      {
        brandId: b1,
        flowId: "onb-main",
        flowName: "Mobile Onboarding",
        flowCategory: undefined, // uncategorized step inside an onboarding flow
        stepOrder: "2",
        title: "Step 2 - Identity",
      },
      // BoursoBank card flow (auto-derived flowId from flowName!)
      {
        brandId: b1,
        flowId: undefined,
        flowName: "Virtual Card Freeze",
        flowCategory: "card",
        stepOrder: "1",
        title: "Freeze Toggle",
      },
      // Uncategorized flow (flowCategory=null on all steps) -> must resolve to "other" AND match ?flowCategory=other!
      {
        brandId: b1,
        flowId: "misc-settings",
        flowName: "Account Settings",
        flowCategory: undefined,
        stepOrder: "1",
        title: "Settings Overview",
      },
      {
        brandId: b1,
        flowId: "misc-settings",
        flowName: "Account Settings",
        flowCategory: undefined,
        stepOrder: "2",
        title: "Notification Preferences",
      },
      // Fortuneo onboarding flow for side-by-side peer comparison
      {
        brandId: b2,
        flowId: "fort-onb",
        flowName: "Fosfo Onboarding",
        flowCategory: "onboarding",
        stepOrder: "2",
        title: "Fortuneo Step 2",
      },
      {
        brandId: b2,
        flowId: "fort-onb",
        flowName: "Fosfo Onboarding",
        flowCategory: "onboarding",
        stepOrder: "1",
        title: "Fortuneo Step 1",
      },
    ];

    for (let i = 0; i < uploads.length; i++) {
      const u = uploads[i];
      const res = await postCapturesRoute(
        makeUploadRequest(
          `http://localhost/api/projects/${project.id}/brands/${u.brandId}/captures`,
          {
            section: "product_ux",
            title: u.title,
            flowId: u.flowId,
            flowName: u.flowName,
            flowCategory: u.flowCategory,
            stepOrder: u.stepOrder,
          },
          {
            name: `cap-${i}.png`,
            type: "image/png",
            content: makePngBytes(`cap-${i}`),
          }
        ),
        { params: Promise.resolve({ id: project.id, brandId: u.brandId }) }
      );
      expect(res.status).toBe(201);
    }

    // 1. All project flows
    const allRes = await getProjectFlowsRoute(
      new Request(`http://localhost/api/projects/${project.id}/flows`),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(allRes.status).toBe(200);
    const allBody = await allRes.json();
    expect(allBody.totalFlows).toBe(4);
    expect(allBody.totalSteps).toBe(9);

    // BoursoBank onboarding steps sorted strictly: 1, 2, 3, null (nulls last)
    const boursoOnb = allBody.flows.find(
      (f: { brandId: string; flowId: string }) =>
        f.brandId === b1 && f.flowId === "onb-main"
    );
    expect(boursoOnb).toBeDefined();
    expect(boursoOnb.brandName).toBe("BoursoBank");
    expect(boursoOnb.steps.map((s: { title: string }) => s.title)).toEqual([
      "Step 1 - Welcome",
      "Step 2 - Identity",
      "Step 3 - First Deposit",
      "Bonus Screen (Unordered)",
    ]);
    // Never leaks storedRelPath
    expect(boursoOnb.steps[0].storedRelPath).toBeUndefined();

    // Auto-derived flowId works
    const boursoCard = allBody.flows.find(
      (f: { brandId: string; flowCategory: string }) =>
        f.brandId === b1 && f.flowCategory === "card"
    );
    expect(boursoCard.flowId).toBe("virtual-card-freeze");

    // 2. P1.1: Filter by flowCategory=onboarding -> returns BOTH peers AND retains ALL 4 steps of BoursoBank (including the 2 null-category steps!)
    const onbRes = await getProjectFlowsRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/flows?flowCategory=onboarding`
      ),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(onbRes.status).toBe(200);
    const onbBody = await onbRes.json();
    expect(onbBody.totalFlows).toBe(2);
    expect(onbBody.totalSteps).toBe(6);
    expect(onbBody.flows.map((f: { brandName: string }) => f.brandName)).toEqual([
      "BoursoBank",
      "Fortuneo",
    ]);
    expect(onbBody.flows[0].steps.map((s: { title: string }) => s.title)).toEqual([
      "Step 1 - Welcome",
      "Step 2 - Identity",
      "Step 3 - First Deposit",
      "Bonus Screen (Unordered)",
    ]);
    expect(onbBody.flows[1].steps.map((s: { title: string }) => s.title)).toEqual([
      "Fortuneo Step 1",
      "Fortuneo Step 2",
    ]);

    // 3. P1.1: Filter by flowCategory=other -> returns uncategorized flow with resolved category "other" and both steps!
    const otherRes = await getProjectFlowsRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/flows?flowCategory=other`
      ),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(otherRes.status).toBe(200);
    const otherBody = await otherRes.json();
    expect(otherBody.totalFlows).toBe(1);
    expect(otherBody.totalSteps).toBe(2);
    expect(otherBody.flows[0].flowId).toBe("misc-settings");
    expect(otherBody.flows[0].flowCategory).toBe("other");
    expect(otherBody.flows[0].steps.map((s: { title: string }) => s.title)).toEqual([
      "Settings Overview",
      "Notification Preferences",
    ]);

    // 4. Filter by brandId + flowCategory
    const b2Res = await getProjectFlowsRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/flows?brandId=${b2}&flowCategory=onboarding`
      ),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(b2Res.status).toBe(200);
    const b2Body = await b2Res.json();
    expect(b2Body.totalFlows).toBe(1);
    expect(b2Body.flows[0].brandId).toBe(b2);

    // 5. Invalid flowCategory -> 400; missing project -> 404
    const badCat = await getProjectFlowsRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/flows?flowCategory=not_a_category`
      ),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(badCat.status).toBe(400);

    const missingProj = await getProjectFlowsRoute(
      new Request("http://localhost/api/projects/does-not-exist/flows"),
      { params: Promise.resolve({ id: "does-not-exist" }) }
    );
    expect(missingProj.status).toBe(404);
  });

  // =========================================================================
  // 4. Foreplay-Lite Swipe Boards CRUD, Pinning, Deduplication & Reordering
  // =========================================================================

  it("supports Swipe Board CRUD, cross-brand pinning, transactional deduplication, tag normalization, gap compaction, and contiguous reordering", async () => {
    const db = getDb();
    const project = await createProject(
      {
        name: "Q4 Creative Swipe",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "Fortuneo", domain: "fortuneo.fr" },
          { name: "Hello bank!", domain: "hellobank.fr" },
        ],
      },
      db
    );
    const b1 = project.brands[0].id;
    const b2 = project.brands[1].id;
    const b3 = project.brands[2].id;

    // Seed real imported ads, a capture, and campaigns for positive reference ownership
    await seedPaidAdsSnapshot(project.id, b1, ["meta-ad-9001", "meta-ad-9002"]);
    await seedPaidAdsSnapshot(project.id, b3, ["meta-ad-hb-1"]);

    const capRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${project.id}/brands/${b1}/captures`,
        { section: "product_ux", title: "Ultim Card Hero" },
        { name: "ultim.png", type: "image/png", content: makePngBytes("ultim") }
      ),
      { params: Promise.resolve({ id: project.id, brandId: b1 }) }
    );
    const capId = (await capRes.json()).capture.id as string;

    const camp = await createBrandCampaign(
      project.id,
      b2,
      {
        name: "Fosfo Summer Bonus",
        objective: "Acquisition",
        ads: [
          {
            adArchiveId: "camp-ad-fort-1",
            headline: "Fosfo 130 EUR",
            body: "No fees",
            ctaText: "Apply",
            platforms: ["instagram"],
            startDate: new Date().toISOString(),
            snapshotUrl: "https://www.facebook.com/ads/library/?id=camp-ad-fort-1",
          },
        ],
      },
      db
    );
    expect(camp).not.toBeNull();

    // Create swipe board
    const createRes = await createSwipeBoardRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/swipe-boards`,
        "POST",
        {
          name: "Welcome Bonus Hooks",
          description: "Best acquisition hooks across FR online banks",
        }
      ),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(createRes.status).toBe(201);
    const board = (await createRes.json()).board;
    expect(board.name).toBe("Welcome Bonus Hooks");
    expect(board.itemCount).toBe(0);

    // Concurrent duplicate pins for item 0: Meta Ad (BoursoBank)
    const [pin0A, pin0B] = await Promise.all([
      addSwipeBoardItemRoute(
        makeJsonRequest(
          `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items`,
          "POST",
          {
            brandId: b1,
            itemType: "ad",
            refId: "meta-ad-9001",
            title: "Pink Weekend 150 EUR",
            notes: "Strong urgency headline",
            thumbnailUrl: "https://cdn.example.com/thumbs/ad-9001.jpg",
            sourceUrl: "https://www.facebook.com/ads/library/?id=9001",
            tags: ["  Bonus ", "urgency", "BONUS", "Video"],
          }
        ),
        { params: Promise.resolve({ id: project.id, boardId: board.id }) }
      ),
      addSwipeBoardItemRoute(
        makeJsonRequest(
          `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items`,
          "POST",
          {
            brandId: b1,
            itemType: "ad",
            refId: "meta-ad-9001",
            title: "Pink Weekend 150 EUR",
            notes: "Strong urgency headline",
            thumbnailUrl: "https://cdn.example.com/thumbs/ad-9001.jpg",
            sourceUrl: "https://www.facebook.com/ads/library/?id=9001",
            tags: ["  Bonus ", "urgency", "BONUS", "Video"],
          }
        ),
        { params: Promise.resolve({ id: project.id, boardId: board.id }) }
      ),
    ]);
    const statuses = [pin0A.status, pin0B.status].sort();
    expect(statuses).toEqual([200, 201]);
    const bodyA = await pin0A.json();
    const bodyB = await pin0B.json();
    expect(bodyA.item.id).toBe(bodyB.item.id);
    expect([bodyA.deduplicated, bodyB.deduplicated].sort()).toEqual([false, true]);
    const pin0 = bodyA.item;
    expect(pin0.position).toBe(0);
    expect(pin0.tags).toEqual(["Bonus", "urgency", "Video"]);
    expect(pin0.brandName).toBe("BoursoBank");

    // Pin item 1: Capture (BoursoBank)
    const pin1Res = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items`,
        "POST",
        {
          brandId: b1,
          itemType: "capture",
          refId: capId,
          title: "Ultim Card Hero Screen",
          tags: ["UX", "Card"],
        }
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(pin1Res.status).toBe(201);
    const pin1 = (await pin1Res.json()).item;
    expect(pin1.position).toBe(1);

    // Pin item 2: Campaign (Fortuneo)
    const pin2Res = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items`,
        "POST",
        {
          brandId: b2,
          itemType: "campaign",
          refId: camp!.id,
          title: "Fosfo Summer Bonus",
          sourceUrl: "https://www.fortuneo.fr/compte-bancaire",
          tags: ["Campaign"],
        }
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(pin2Res.status).toBe(201);
    const pin2 = (await pin2Res.json()).item;
    expect(pin2.position).toBe(2);
    expect(pin2.brandName).toBe("Fortuneo");

    // Also verify pinning an ad stored inside campaigns.adsJson succeeds
    const campAdRes = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items`,
        "POST",
        {
          brandId: b2,
          itemType: "ad",
          refId: "camp-ad-fort-1",
          title: "Fosfo Campaign Ad",
        }
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(campAdRes.status).toBe(201);
    const campAdItem = (await campAdRes.json()).item;
    expect(campAdItem.position).toBe(3);

    // Delete campAdItem so we have [pin0, pin1, pin2] for reorder test
    expect(
      (
        await deleteSwipeBoardItemRoute(
          new Request(
            `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items/${campAdItem.id}`,
            { method: "DELETE" }
          ),
          {
            params: Promise.resolve({
              id: project.id,
              boardId: board.id,
              itemId: campAdItem.id,
            }),
          }
        )
      ).status
    ).toBe(200);

    // Reorder: move item 2 (Fortuneo) to position 0 + update notes & tags
    const reorderRes = await patchSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items/${pin2.id}`,
        "PATCH",
        {
          position: 0,
          notes: "Top benchmark reference for Q4",
          tags: ["Top Pick", "Campaign"],
        }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          boardId: board.id,
          itemId: pin2.id,
        }),
      }
    );
    expect(reorderRes.status).toBe(200);
    const reordered = (await reorderRes.json()).item;
    expect(reordered.position).toBe(0);
    expect(reordered.notes).toBe("Top benchmark reference for Q4");
    expect(reordered.tags).toEqual(["Top Pick", "Campaign"]);

    // Verify full board order is contiguous [pin2, pin0, pin1] with positions [0, 1, 2]
    const detailRes = await getSwipeBoardRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}`
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()).board;
    expect(detail.itemCount).toBe(3);
    expect(detail.items.map((i: { id: string; position: number }) => [i.id, i.position])).toEqual([
      [pin2.id, 0],
      [pin0.id, 1],
      [pin1.id, 2],
    ]);

    // Test gap compaction on append after cascading brand deletion:
    // Pin a b3 item at position 1 (order: pin2[0], pinB3[1], pin0[2], pin1[3])
    const pinB3Res = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items`,
        "POST",
        {
          brandId: b3,
          itemType: "ad",
          refId: "meta-ad-hb-1",
          title: "Hello bank Ad",
          position: 1,
        }
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(pinB3Res.status).toBe(201);

    // Delete brand b3 directly -> ON DELETE CASCADE leaves a position gap [0, 2, 3]!
    await db.delete(projectBrands).where(eq(projectBrands.id, b3));
    const rawPositionsBeforeAppend = (
      getRawSqlite()
        .prepare(
          "SELECT position FROM swipe_board_items WHERE board_id = ? ORDER BY position ASC"
        )
        .all(board.id) as Array<{ position: number }>
    ).map((r) => r.position);
    expect(rawPositionsBeforeAppend).toEqual([0, 2, 3]);

    // Append meta-ad-9002 -> MUST compact existing gaps so positions become [0, 1, 2, 3] with zero duplicates!
    const appendAfterGapRes = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items`,
        "POST",
        {
          brandId: b1,
          itemType: "ad",
          refId: "meta-ad-9002",
          title: "Appended After Cascade Gap",
        }
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(appendAfterGapRes.status).toBe(201);
    const compactedItemsRes = await listSwipeBoardItemsRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items`
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    const compactedItems = (await compactedItemsRes.json()).items;
    expect(compactedItems.map((i: { position: number }) => i.position)).toEqual([
      0, 1, 2, 3,
    ]);

    // Delete middle item (pin0) -> remaining items compact cleanly to [0, 1, 2]
    const delItemRes = await deleteSwipeBoardItemRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items/${pin0.id}`,
        { method: "DELETE" }
      ),
      {
        params: Promise.resolve({
          id: project.id,
          boardId: board.id,
          itemId: pin0.id,
        }),
      }
    );
    expect(delItemRes.status).toBe(200);
    expect(await delItemRes.json()).toEqual({ deleted: true });

    // GET single item
    const getItemRes = await getSwipeBoardItemRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}/items/${pin1.id}`
      ),
      {
        params: Promise.resolve({
          id: project.id,
          boardId: board.id,
          itemId: pin1.id,
        }),
      }
    );
    expect(getItemRes.status).toBe(200);
    expect((await getItemRes.json()).item.position).toBe(1);

    // PATCH board name/description & list boards
    const patchBoardRes = await patchSwipeBoardRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}`,
        "PATCH",
        { name: "Q4 Acquisition Swipes", description: "Updated board desc" }
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(patchBoardRes.status).toBe(200);
    expect((await patchBoardRes.json()).board).toMatchObject({
      name: "Q4 Acquisition Swipes",
      description: "Updated board desc",
      itemCount: 3,
    });

    const listRes = await listSwipeBoardsRoute(
      new Request(`http://localhost/api/projects/${project.id}/swipe-boards`),
      { params: Promise.resolve({ id: project.id }) }
    );
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).boards).toHaveLength(1);

    // DELETE board
    const delBoardRes = await deleteSwipeBoardRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}`,
        { method: "DELETE" }
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(delBoardRes.status).toBe(200);
    expect(await delBoardRes.json()).toEqual({ deleted: true });

    const afterBoardDel = await getSwipeBoardRoute(
      new Request(
        `http://localhost/api/projects/${project.id}/swipe-boards/${board.id}`
      ),
      { params: Promise.resolve({ id: project.id, boardId: board.id }) }
    );
    expect(afterBoardDel.status).toBe(404);
  });

  // =========================================================================
  // 5. P1.3 Positive Reference Ownership, Cross-Project Mismatch & Unsafe URLs
  // =========================================================================

  it("P1.3 regression: enforces positive scoped ownership for capture/campaign/ad pins, rejects cross-project mismatches, and rejects unsafe URLs", async () => {
    const db = getDb();
    const projectA = await createProject(
      {
        name: "Project A",
        country: "FR",
        brands: [
          { name: "BoursoBank", domain: "boursobank.com" },
          { name: "Fortuneo", domain: "fortuneo.fr" },
        ],
      },
      db
    );
    const projectB = await createProject(
      {
        name: "Project B",
        country: "FR",
        brands: [{ name: "Revolut", domain: "revolut.com" }],
      },
      db
    );
    const brandA1 = projectA.brands[0].id;
    const brandA2 = projectA.brands[1].id;
    const brandB = projectB.brands[0].id;

    // Seed real ads for brandA1, brandA2, and brandB
    await seedPaidAdsSnapshot(projectA.id, brandA1, ["valid-ad-a1"]);
    await seedPaidAdsSnapshot(projectA.id, brandA2, ["foreign-same-project-ad-a2"]);
    await seedPaidAdsSnapshot(projectB.id, brandB, ["foreign-cross-project-ad-b"]);

    // Create a board in Project A
    const boardRes = await createSwipeBoardRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${projectA.id}/swipe-boards`,
        "POST",
        { name: "Project A Board" }
      ),
      { params: Promise.resolve({ id: projectA.id }) }
    );
    const boardA = (await boardRes.json()).board;

    // Create a real capture and campaign in Project A (brandA1) and in Project B (brandB)
    const capA1Res = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${projectA.id}/brands/${brandA1}/captures`,
        { section: "product_ux", title: "Bourso Screen" },
        { name: "b.png", type: "image/png", content: makePngBytes("b") }
      ),
      { params: Promise.resolve({ id: projectA.id, brandId: brandA1 }) }
    );
    const capA1Id = (await capA1Res.json()).capture.id as string;
    const campA1 = await createBrandCampaign(
      projectA.id,
      brandA1,
      { name: "Bourso Campaign" },
      db
    );

    const capBRes = await postCapturesRoute(
      makeUploadRequest(
        `http://localhost/api/projects/${projectB.id}/brands/${brandB}/captures`,
        { section: "product_ux", title: "Revolut Screen" },
        { name: "rev.png", type: "image/png", content: makePngBytes("rev") }
      ),
      { params: Promise.resolve({ id: projectB.id, brandId: brandB }) }
    );
    const capBId = (await capBRes.json()).capture.id as string;
    const campB = await createBrandCampaign(
      projectB.id,
      brandB,
      { name: "Revolut Metal Campaign" },
      db
    );

    // 1. Reject pinning Project B's brand onto Project A's board
    const crossBrandRes = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items`,
        "POST",
        {
          brandId: brandB,
          itemType: "ad",
          refId: "foreign-cross-project-ad-b",
          title: "Cross-project brand pin",
        }
      ),
      { params: Promise.resolve({ id: projectA.id, boardId: boardA.id }) }
    );
    expect(crossBrandRes.status).toBe(400);
    expect((await crossBrandRes.json()).code).toBe("BRAND_PROJECT_MISMATCH");

    // 2. Reject nonexistent capture / campaign / ad refIds
    for (const [itemType, refId] of [
      ["capture", "nonexistent-capture-id"],
      ["campaign", "nonexistent-campaign-id"],
      ["ad", "nonexistent-ad-archive-id"],
    ] as const) {
      const res = await addSwipeBoardItemRoute(
        makeJsonRequest(
          `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items`,
          "POST",
          {
            brandId: brandA1,
            itemType,
            refId,
            title: `Nonexistent ${itemType}`,
          }
        ),
        { params: Promise.resolve({ id: projectA.id, boardId: boardA.id }) }
      );
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("BRAND_PROJECT_MISMATCH");
    }

    // 3. Reject mismatched itemType (campaign ID passed as capture, capture ID passed as campaign)
    const wrongTypeCap = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items`,
        "POST",
        {
          brandId: brandA1,
          itemType: "capture",
          refId: campA1!.id,
          title: "Campaign ID passed as capture",
        }
      ),
      { params: Promise.resolve({ id: projectA.id, boardId: boardA.id }) }
    );
    expect(wrongTypeCap.status).toBe(400);
    expect((await wrongTypeCap.json()).code).toBe("BRAND_PROJECT_MISMATCH");

    const wrongTypeCamp = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items`,
        "POST",
        {
          brandId: brandA1,
          itemType: "campaign",
          refId: capA1Id,
          title: "Capture ID passed as campaign",
        }
      ),
      { params: Promise.resolve({ id: projectA.id, boardId: boardA.id }) }
    );
    expect(wrongTypeCamp.status).toBe(400);
    expect((await wrongTypeCamp.json()).code).toBe("BRAND_PROJECT_MISMATCH");

    // 4. Reject pinning foreign capture, campaign, and ad (both same-project other-brand and cross-project)
    for (const payload of [
      {
        brandId: brandA1,
        itemType: "capture",
        refId: capBId,
        title: "Cross-project capture",
      },
      {
        brandId: brandA1,
        itemType: "campaign",
        refId: campB!.id,
        title: "Cross-project campaign",
      },
      {
        brandId: brandA1,
        itemType: "ad",
        refId: "foreign-same-project-ad-a2",
        title: "Other brand ad in same project",
      },
      {
        brandId: brandA1,
        itemType: "ad",
        refId: "foreign-cross-project-ad-b",
        title: "Other project ad",
      },
    ]) {
      const res = await addSwipeBoardItemRoute(
        makeJsonRequest(
          `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items`,
          "POST",
          payload
        ),
        { params: Promise.resolve({ id: projectA.id, boardId: boardA.id }) }
      );
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("BRAND_PROJECT_MISMATCH");
    }

    // 5. Reject accessing Project A's board via Project B's route
    const crossGetBoard = await getSwipeBoardRoute(
      new Request(
        `http://localhost/api/projects/${projectB.id}/swipe-boards/${boardA.id}`
      ),
      { params: Promise.resolve({ id: projectB.id, boardId: boardA.id }) }
    );
    expect(crossGetBoard.status).toBe(404);

    // 6. Reject unsafe URLs (javascript:, data:, embedded credentials, file:) on POST
    const unsafeUrls = [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "data:text/html,<script>alert(1)</script>",
      "data:image/png;base64,iVBORw0KGgo=",
      "https://user:secret@example.com/ad.png",
      "http://token@example.com/page",
      "file:///etc/passwd",
      "ftp://example.com/file.png",
      "/relative/path/not-http.png",
    ];

    for (const badUrl of unsafeUrls) {
      const badSource = await addSwipeBoardItemRoute(
        makeJsonRequest(
          `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items`,
          "POST",
          {
            brandId: brandA1,
            itemType: "ad",
            refId: "valid-ad-a1",
            title: "Bad source URL",
            sourceUrl: badUrl,
          }
        ),
        { params: Promise.resolve({ id: projectA.id, boardId: boardA.id }) }
      );
      expect(badSource.status).toBe(400);
      expect((await badSource.json()).code).toBe("INVALID_URL");

      const badThumb = await addSwipeBoardItemRoute(
        makeJsonRequest(
          `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items`,
          "POST",
          {
            brandId: brandA1,
            itemType: "ad",
            refId: "valid-ad-a1",
            title: "Bad thumb URL",
            thumbnailUrl: badUrl,
          }
        ),
        { params: Promise.resolve({ id: projectA.id, boardId: boardA.id }) }
      );
      expect(badThumb.status).toBe(400);
      expect((await badThumb.json()).code).toBe("INVALID_URL");
    }

    // 7. Also reject unsafe URLs on PATCH of an existing valid item
    const validRes = await addSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items`,
        "POST",
        {
          brandId: brandA1,
          itemType: "ad",
          refId: "valid-ad-a1",
          title: "Safe Ad",
          thumbnailUrl: "https://cdn.example.com/safe.png",
          sourceUrl: "https://www.boursobank.com/offre",
        }
      ),
      { params: Promise.resolve({ id: projectA.id, boardId: boardA.id }) }
    );
    expect(validRes.status).toBe(201);
    const validItem = (await validRes.json()).item;

    for (const badUrl of [
      "javascript:alert(1)",
      "data:image/svg+xml,<svg/>",
      "https://admin:pass@example.com/x.png",
    ]) {
      const badPatchThumb = await patchSwipeBoardItemRoute(
        makeJsonRequest(
          `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items/${validItem.id}`,
          "PATCH",
          { thumbnailUrl: badUrl }
        ),
        {
          params: Promise.resolve({
            id: projectA.id,
            boardId: boardA.id,
            itemId: validItem.id,
          }),
        }
      );
      expect(badPatchThumb.status).toBe(400);
      expect((await badPatchThumb.json()).code).toBe("INVALID_URL");

      const badPatchSource = await patchSwipeBoardItemRoute(
        makeJsonRequest(
          `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items/${validItem.id}`,
          "PATCH",
          { sourceUrl: badUrl }
        ),
        {
          params: Promise.resolve({
            id: projectA.id,
            boardId: boardA.id,
            itemId: validItem.id,
          }),
        }
      );
      expect(badPatchSource.status).toBe(400);
      expect((await badPatchSource.json()).code).toBe("INVALID_URL");
    }

    // Valid PATCH clearing URLs with null succeeds
    const clearUrlPatch = await patchSwipeBoardItemRoute(
      makeJsonRequest(
        `http://localhost/api/projects/${projectA.id}/swipe-boards/${boardA.id}/items/${validItem.id}`,
        "PATCH",
        { thumbnailUrl: null, sourceUrl: null }
      ),
      {
        params: Promise.resolve({
          id: projectA.id,
          boardId: boardA.id,
          itemId: validItem.id,
        }),
      }
    );
    expect(clearUrlPatch.status).toBe(200);
    const cleared = (await clearUrlPatch.json()).item;
    expect(cleared.thumbnailUrl).toBeNull();
    expect(cleared.sourceUrl).toBeNull();
  });
});
