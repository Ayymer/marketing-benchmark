import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { PERCA_MIGRATIONS_DIR, type QueryableClient } from "@perca/core/db";
import {
  type CacheRemoteMediaResult,
  cacheCampaignAdsMedia,
  cacheRemoteMediaAsset,
} from "@perca/core/media";
import { LocalStorageProvider, S3StorageProvider } from "@perca/core/storage";
import { createPgTestHarness, type PgTestHarness } from "@perca/core/testing";
import { hc, type InferResponseType } from "hono/client";
import type pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  expectTypeOf,
  it,
  vi,
} from "vitest";
import { type AppType, createApp } from "../src/app.js";
import { resolveAuthSecret } from "../src/auth/index.js";
import {
  ensureRequiredExtensions,
  runDatabaseMigrations,
} from "../src/cli/migrate.js";
import { seedOwner } from "../src/cli/seed-owner.js";
import {
  DEFAULT_CONTENT_SECURITY_POLICY,
  DEFAULT_HSTS_VALUE,
  DEFAULT_PERMISSIONS_POLICY,
} from "../src/http/security-headers.js";
import {
  assertImmutableStaticTree,
  resolveDefaultStaticDir,
} from "../src/http/static-spa.js";
import {
  type CloseableHttpServer,
  drainHttpServer,
  shutdownApiRuntime,
} from "../src/index.js";
import { resolveDatabaseUrl } from "../src/runtime/database-url.js";
import { isDirectExecution } from "../src/runtime/entrypoint.js";
import { resolveRuntimeStorage } from "../src/runtime/storage.js";
import { RunEventsHub } from "../src/sse/hub.js";
import {
  createWorkerVideoMediaCacheDelegate,
  type MediaCacheBossClient,
  QUEUE_MEDIA_CACHE,
  sanitizeWorkerErrorMessage,
} from "../src/worker/queues.js";

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setTreeReadOnly(rootDir: string): void {
  const dirs: string[] = [];
  const walk = (dir: string) => {
    dirs.push(dir);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        fs.chmodSync(fullPath, 0o444);
      }
    }
  };
  walk(rootDir);
  // Chmod directories bottom-up so child files remain reachable during walk
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    const dir = dirs[i];
    if (dir) {
      fs.chmodSync(dir, 0o555);
    }
  }
}

function makeTreeWritableForCleanup(rootDir: string): void {
  if (!fs.existsSync(rootDir)) return;
  const walk = (dir: string) => {
    try {
      fs.chmodSync(dir, 0o755);
    } catch {
      // ignore
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        try {
          fs.chmodSync(fullPath, 0o644);
        } catch {
          // ignore
        }
      }
    }
  };
  walk(rootDir);
}

describe("M6a — Same-Origin Static SPA Serving, Security Headers & Runtime Wiring", () => {
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = createTempDir(prefix);
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        makeTreeWritableForCleanup(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  /**
   * Simulates the hardened Docker runtime UID (non-root UID 1000 distinct from
   * the deploy-UID fixture owner) and trusted `0o755` system ancestor modes
   * above `os.tmpdir()` (so Linux `TMPDIR=/tmp` `0o1777` does not fail routing
   * tests) while keeping every fixture directory/file mode real.
   * Security rejection tests below run WITHOUT this helper against real UIDs.
   */
  function simulateNonOwnerRuntimeUid(): void {
    const currentUid =
      typeof process.geteuid === "function" ? process.geteuid() : 501;
    const simulatedRuntimeUid = currentUid === 1000 ? 1001 : 1000;
    if (typeof process.geteuid === "function") {
      vi.spyOn(
        process as NodeJS.Process & { geteuid: () => number },
        "geteuid",
      ).mockReturnValue(simulatedRuntimeUid);
    }
    const realOsTmpDir = fs.realpathSync(os.tmpdir());
    const realLstat = fs.lstatSync.bind(fs);
    vi.spyOn(fs, "lstatSync").mockImplementation(((
      target: fs.PathLike,
      options?: fs.StatSyncOptions,
    ) => {
      const st = realLstat(target, options as never);
      if (st && typeof target === "string") {
        const normalized = path.resolve(target);
        const isHostTmpOrAbove =
          normalized === realOsTmpDir ||
          realOsTmpDir.startsWith(
            normalized === path.sep ? normalized : `${normalized}${path.sep}`,
          );
        if (isHostTmpOrAbove && typeof st.mode === "number") {
          return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
            mode: (st.mode & ~0o7777) | 0o755,
          });
        }
      }
      return st;
    }) as typeof fs.lstatSync);
    const realAccess = fs.accessSync.bind(fs);
    vi.spyOn(fs, "accessSync").mockImplementation((target, mode) => {
      if (mode === fs.constants.W_OK) {
        const err = new Error(
          "EACCES: permission denied",
        ) as NodeJS.ErrnoException;
        err.code = "EACCES";
        throw err;
      }
      return realAccess(target, mode);
    });
  }

  describe("1. Static SPA serving & path/symlink containment", () => {
    function buildStaticFixture() {
      const sandbox = makeTempDir("perca-m6a-spa-");
      const staticDir = path.join(sandbox, "dist");
      const assetsDir = path.join(staticDir, "assets");
      const outsideDir = path.join(sandbox, "outside");

      fs.mkdirSync(assetsDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const indexHtml =
        "<!doctype html><html><body><div id='root'>Perca SPA</div></body></html>";
      const mainJs = "console.log('perca-app');";
      const stylesCss = "body { color: black; }";
      const favicon = Buffer.from([0x00, 0x00, 0x01, 0x00]);
      const secretText = "TOP_SECRET_OUTSIDE_FILE";

      fs.writeFileSync(path.join(staticDir, "index.html"), indexHtml, "utf8");
      fs.writeFileSync(path.join(assetsDir, "main-abc123.js"), mainJs, "utf8");
      fs.writeFileSync(
        path.join(assetsDir, "style-def456.css"),
        stylesCss,
        "utf8",
      );
      fs.writeFileSync(path.join(staticDir, "favicon.ico"), favicon);
      fs.writeFileSync(path.join(outsideDir, "secret.txt"), secretText, "utf8");

      // Symlink escaping staticDir (leaf + intermediate directory)
      fs.symlinkSync(
        path.join(outsideDir, "secret.txt"),
        path.join(staticDir, "escape.txt"),
      );
      fs.symlinkSync(
        path.join(outsideDir, "secret.txt"),
        path.join(assetsDir, "escape.js"),
      );
      fs.symlinkSync(outsideDir, path.join(staticDir, "linked-outside"));

      // Safe internal symlink inside staticDir
      fs.symlinkSync(
        path.join(assetsDir, "main-abc123.js"),
        path.join(assetsDir, "alias.js"),
      );

      // Harden staticDir read-only (P1-Sec.2 / P1-Sec.4)
      setTreeReadOnly(staticDir);

      return { sandbox, staticDir, outsideDir, indexHtml, mainJs, secretText };
    }

    it("serves /assets/* with immutable caching, index.html with no-cache, and SPA fallback for client routes", async () => {
      const { staticDir, indexHtml, mainJs } = buildStaticFixture();
      simulateNonOwnerRuntimeUid();
      const app = createApp({ staticDir });

      // Root `/` -> index.html with no-cache
      const rootRes = await app.request("/");
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(rootRes.headers.get("cache-control")).toBe("no-cache");
      expect(await rootRes.text()).toBe(indexHtml);

      // Deep SPA route -> history fallback to index.html
      const spaRes = await app.request("/projects/proj_1/brands/b_1/overview");
      expect(spaRes.status).toBe(200);
      expect(spaRes.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(spaRes.headers.get("cache-control")).toBe("no-cache");
      expect(await spaRes.text()).toBe(indexHtml);

      // HEAD on SPA route returns headers without body
      const headRes = await app.request("/settings/api-keys", {
        method: "HEAD",
      });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("cache-control")).toBe("no-cache");
      expect(Number(headRes.headers.get("content-length"))).toBe(
        Buffer.byteLength(indexHtml, "utf8"),
      );
      expect(await headRes.text()).toBe("");

      // Hashed /assets/* file -> immutable Cache-Control
      const jsRes = await app.request("/assets/main-abc123.js");
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toBe(
        "text/javascript; charset=utf-8",
      );
      expect(jsRes.headers.get("cache-control")).toBe(
        "public, max-age=31536000, immutable",
      );
      expect(await jsRes.text()).toBe(mainJs);

      // Internal symlink staying strictly inside staticDir is allowed
      const aliasRes = await app.request("/assets/alias.js");
      expect(aliasRes.status).toBe(200);
      expect(await aliasRes.text()).toBe(mainJs);

      // Root static asset (favicon.ico)
      const icoRes = await app.request("/favicon.ico");
      expect(icoRes.status).toBe(200);
      expect(icoRes.headers.get("content-type")).toBe("image/x-icon");
    });

    it("preserves JSON 404 for /api/*, /health*, non-existent /assets/*, non-GET/HEAD methods, and 405 on /mcp", async () => {
      const { staticDir } = buildStaticFixture();
      simulateNonOwnerRuntimeUid();
      const app = createApp({
        staticDir,
        registerRoutes: (base) => {
          base.get("/api/ping-test", (c) => c.json({ ok: true }));
        },
      });

      // Missing /assets/* MUST NOT fall back to index.html
      const missingAsset = await app.request("/assets/does-not-exist.js");
      expect(missingAsset.status).toBe(404);
      expect(missingAsset.headers.get("content-type")).toContain(
        "application/json",
      );
      await expect(missingAsset.json()).resolves.toMatchObject({
        code: "NOT_FOUND",
      });

      // Missing /health/* MUST NOT fall back to index.html
      const missingHealth = await app.request("/health/unknown");
      expect(missingHealth.status).toBe(404);
      await expect(missingHealth.json()).resolves.toMatchObject({
        code: "NOT_FOUND",
      });

      // Unauthenticated /api/* never falls back to index.html (returns JSON error)
      const unauthApi = await app.request("/api/does-not-exist");
      expect([401, 503]).toContain(unauthApi.status);
      expect(unauthApi.headers.get("content-type")).toContain(
        "application/json",
      );

      // Authenticated unknown /api/* route preserves JSON 404 NOT_FOUND (never SPA HTML)
      const authedApp = createApp({
        staticDir,
        pool: {
          query: vi.fn().mockResolvedValue({ rows: [] }),
        } as unknown as pg.Pool,
        auth: {
          api: {
            getSession: vi.fn().mockResolvedValue(null),
          },
          handler: vi.fn(),
        } as never,
      });
      const unauthApiWithAuth = await authedApp.request("/api/does-not-exist");
      expect(unauthApiWithAuth.status).toBe(401);
      expect(unauthApiWithAuth.headers.get("content-type")).toContain(
        "application/json",
      );

      // POST to an unknown non-API route MUST NOT fall back to index.html
      const postUnknown = await app.request("/projects/proj_1/overview", {
        method: "POST",
      });
      expect(postUnknown.status).toBe(404);
      await expect(postUnknown.json()).resolves.toMatchObject({
        code: "NOT_FOUND",
      });

      // /mcp GET still goes through auth/MCP routing (never returns index.html)
      const mcpGet = await authedApp.request("/mcp", { method: "GET" });
      expect([401, 405]).toContain(mcpGet.status);
      expect(mcpGet.headers.get("content-type")).toContain("application/json");

      // /mcp/unknown returns JSON (401/404), never HTML
      const mcpSub = await authedApp.request("/mcp/unknown", { method: "GET" });
      expect([401, 404]).toContain(mcpSub.status);
      expect(mcpSub.headers.get("content-type")).toContain("application/json");

      // Existing /health remains JSON 200
      const health = await app.request("/health");
      expect(health.status).toBe(200);
      await expect(health.json()).resolves.toEqual({
        ok: true,
        service: "perca-api",
      });
    });

    it("rejects path traversal (..), null bytes, backslashes, and symlink escapes without SPA fallback", async () => {
      const { staticDir, outsideDir, secretText } = buildStaticFixture();
      simulateNonOwnerRuntimeUid();
      const app = createApp({ staticDir });

      // Encoded dot-dot + slash traversal (survives WHATWG URL normalization)
      const traversalRes = await app.request(
        "/assets/..%2f..%2foutside/secret.txt",
      );
      expect(traversalRes.status).toBe(400);
      expect(await traversalRes.text()).not.toContain(secretText);

      // Encoded `%2e%2e%2f` segment at root
      const traversalRootRes = await app.request(
        "/%2e%2e%2foutside/secret.txt",
      );
      expect(traversalRootRes.status).toBe(400);
      expect(await traversalRootRes.text()).not.toContain(secretText);

      // WHATWG-normalized dot-dot attempt never leaks files outside staticDir
      const normalizedAttempt = await app.request(
        "/assets/%2e%2e/%2e%2e/outside/secret.txt",
      );
      expect(await normalizedAttempt.text()).not.toContain(secretText);

      // Null byte injection
      const nullByteRes = await app.request("/assets/main-abc123.js%00.png");
      expect(nullByteRes.status).toBe(400);

      // Backslash traversal
      const backslashRes = await app.request("/assets/%5c..%5csecret.txt");
      expect(backslashRes.status).toBe(400);

      // Leaf symlink escaping staticDir at root
      const leafEscapeRes = await app.request("/escape.txt");
      expect(leafEscapeRes.status).toBe(403);
      expect(await leafEscapeRes.text()).not.toContain(secretText);

      // Leaf symlink escaping staticDir under /assets
      const assetEscapeRes = await app.request("/assets/escape.js");
      expect(assetEscapeRes.status).toBe(403);
      expect(await assetEscapeRes.text()).not.toContain(secretText);

      // Directory symlink escaping staticDir (both existing and non-existing leaf)
      const dirEscapeRes = await app.request("/linked-outside/secret.txt");
      expect(dirEscapeRes.status).toBe(403);
      expect(await dirEscapeRes.text()).not.toContain(secretText);

      const dirEscapeMissingRes = await app.request(
        "/linked-outside/does-not-exist",
      );
      expect(dirEscapeMissingRes.status).toBe(403);

      // Symlinked index.html pointing outside staticDir MUST fail closed
      const evilDist = makeTempDir("perca-m6a-evil-index-");
      fs.symlinkSync(
        path.join(outsideDir, "secret.txt"),
        path.join(evilDist, "index.html"),
      );
      setTreeReadOnly(evilDist);
      const evilApp = createApp({ staticDir: evilDist });
      const evilIndexRes = await evilApp.request("/");
      expect(evilIndexRes.status).toBe(403);
      expect(await evilIndexRes.text()).not.toContain(secretText);
    });

    it("P1-Sec.2 + P1-Sec.3: rejects writable staticDir trees, read-only trees under writable/group-writable ancestors, and runtime-owned 0555 trees", () => {
      // 1. REAL (unmocked) read-only 0555 dist under a writable parent owned by runtime UID -> REJECTED!
      const realSandbox = makeTempDir("perca-m6a-ro-under-writable-parent-");
      const realDist = path.join(realSandbox, "dist");
      fs.mkdirSync(realDist, { recursive: true });
      fs.writeFileSync(path.join(realDist, "index.html"), "<html></html>");
      setTreeReadOnly(realDist);
      expect(() => createApp({ staticDir: realDist })).toThrow(
        /runtime-owned ancestor|writable by runtime UID|untrusted runtime-owned/i,
      );

      const isInside = (candidate: string, base: string): boolean =>
        candidate === base || candidate.startsWith(`${base}${path.sep}`);

      // 2. Read-only 0555 dist under a group/world-writable ancestor (mode 0775) -> REJECTED even with separate UID!
      const groupWritableParent = makeTempDir("perca-m6a-group-writable-");
      const gwDist = path.join(groupWritableParent, "dist");
      fs.mkdirSync(gwDist, { recursive: true });
      fs.writeFileSync(path.join(gwDist, "index.html"), "<html></html>");
      setTreeReadOnly(gwDist);
      fs.chmodSync(groupWritableParent, 0o775);
      const realGwParent = fs.realpathSync(groupWritableParent);
      expect(() =>
        assertImmutableStaticTree(fs.realpathSync(gwDist), {
          euid: 1000,
          lstatSync: (p) => {
            const st = fs.lstatSync(p);
            return {
              mode: isInside(p, realGwParent)
                ? st.mode
                : (st.mode & ~0o7777) | 0o755,
              uid: 0,
              isSymbolicLink: () => st.isSymbolicLink(),
              isDirectory: () => st.isDirectory(),
              isFile: () => st.isFile(),
            };
          },
          accessSync: () => {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          },
        }),
      ).toThrow(/group\/world-writable ancestor/i);

      // 3. Read-only 0555 dist owned by runtime UID 1000 under root-owned 0755 ancestors -> REJECTED!
      const runtimeOwnedSandbox = makeTempDir("perca-m6a-runtime-owned-");
      const roDist = path.join(runtimeOwnedSandbox, "dist");
      fs.mkdirSync(roDist, { recursive: true });
      fs.writeFileSync(path.join(roDist, "index.html"), "<html></html>");
      setTreeReadOnly(roDist);
      const realRoDist = fs.realpathSync(roDist);
      expect(() =>
        assertImmutableStaticTree(realRoDist, {
          euid: 1000,
          lstatSync: (p) => {
            const st = fs.lstatSync(p);
            return {
              mode: isInside(p, realRoDist)
                ? st.mode
                : (st.mode & ~0o7777) | 0o755,
              uid: isInside(p, realRoDist) ? 1000 : 0,
              isSymbolicLink: () => st.isSymbolicLink(),
              isDirectory: () => st.isDirectory(),
              isFile: () => st.isFile(),
            };
          },
          accessSync: () => {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          },
        }),
      ).toThrow(/untrusted runtime-owned/i);

      // 4. Read-only 0555 dist under a parent writable via ACL/W_OK by runtime UID 1000 -> REJECTED!
      const realParent = path.dirname(realRoDist);
      expect(() =>
        assertImmutableStaticTree(realRoDist, {
          euid: 1000,
          lstatSync: (p) => {
            const st = fs.lstatSync(p);
            return {
              mode: isInside(p, realRoDist)
                ? st.mode
                : (st.mode & ~0o7777) | 0o755,
              uid: 0,
              isSymbolicLink: () => st.isSymbolicLink(),
              isDirectory: () => st.isDirectory(),
              isFile: () => st.isFile(),
            };
          },
          accessSync: (p, mode) => {
            if (p === realParent && mode === fs.constants.W_OK) {
              return; // parent writable by runtime UID
            }
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          },
        }),
      ).toThrow(/ancestor directory.*writable by runtime UID 1000/i);

      // 5. Hardened Docker layout (uid=0 ancestors 0755, uid=0 tree 0555/0444, runtime euid=1000) -> ACCEPTED!
      expect(() =>
        assertImmutableStaticTree(realRoDist, {
          euid: 1000,
          lstatSync: (p) => {
            const st = fs.lstatSync(p);
            return {
              mode: isInside(p, realRoDist)
                ? st.mode
                : (st.mode & ~0o7777) | 0o755,
              uid: 0,
              isSymbolicLink: () => st.isSymbolicLink(),
              isDirectory: () => st.isDirectory(),
              isFile: () => st.isFile(),
            };
          },
          accessSync: () => {
            throw Object.assign(new Error("EACCES"), { code: "EACCES" });
          },
        }),
      ).not.toThrow();

      // 6. Writable root, writable subdirectory, and writable file -> REJECTED even under separate UID!
      simulateNonOwnerRuntimeUid();
      const writableRoot = makeTempDir("perca-m6a-writable-root-");
      fs.writeFileSync(path.join(writableRoot, "index.html"), "<html></html>");
      expect(() => createApp({ staticDir: writableRoot })).toThrow(
        /writable directory tree/i,
      );

      const writableSub = makeTempDir("perca-m6a-writable-sub-");
      const subAssets = path.join(writableSub, "assets");
      fs.mkdirSync(subAssets, { recursive: true });
      fs.writeFileSync(path.join(writableSub, "index.html"), "<html></html>");
      fs.chmodSync(path.join(writableSub, "index.html"), 0o444);
      fs.chmodSync(writableSub, 0o555);
      expect(() => createApp({ staticDir: writableSub })).toThrow(
        /writable directory tree/i,
      );

      const writableFile = makeTempDir("perca-m6a-writable-file-");
      fs.writeFileSync(path.join(writableFile, "index.html"), "<html></html>");
      fs.chmodSync(path.join(writableFile, "index.html"), 0o644);
      fs.chmodSync(writableFile, 0o555);
      expect(() => createApp({ staticDir: writableFile })).toThrow(
        /writable directory tree/i,
      );
    });

    it("resolves staticDir via explicit override or PERCA_WEB_DIST_DIR", () => {
      const dir = makeTempDir("perca-m6a-static-resolve-");
      expect(resolveDefaultStaticDir(dir, {})).toBe(path.resolve(dir));
      expect(
        resolveDefaultStaticDir(undefined, { PERCA_WEB_DIST_DIR: dir }),
      ).toBe(path.resolve(dir));
    });
  });

  describe("2. Global security headers middleware", () => {
    it("sets security headers on all responses, conditionally emits HSTS for HTTPS, and never clobbers route headers", async () => {
      const app = createApp({
        registerRoutes: (base) => {
          base.get("/test-sse-headers", () => {
            return new Response("data: ok\n\n", {
              status: 200,
              headers: {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                "X-Accel-Buffering": "no",
              },
            });
          });
          base.get("/test-media-headers", () => {
            return new Response("binary", {
              status: 200,
              headers: {
                "Content-Type": "image/png",
                "Cache-Control": "private, max-age=300, must-revalidate",
                "X-Content-Type-Options": "nosniff",
              },
            });
          });
        },
      });

      // Plain HTTP -> base security headers present, HSTS absent
      const httpRes = await app.request("http://localhost:3001/health");
      expect(httpRes.status).toBe(200);
      expect(httpRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(httpRes.headers.get("x-frame-options")).toBe("DENY");
      expect(httpRes.headers.get("referrer-policy")).toBe(
        "strict-origin-when-cross-origin",
      );
      expect(httpRes.headers.get("permissions-policy")).toBe(
        DEFAULT_PERMISSIONS_POLICY,
      );
      expect(httpRes.headers.get("content-security-policy")).toBe(
        DEFAULT_CONTENT_SECURITY_POLICY,
      );
      expect(httpRes.headers.get("strict-transport-security")).toBeNull();

      // HTTPS via X-Forwarded-Proto -> HSTS emitted
      const forwardedHttpsRes = await app.request(
        "http://127.0.0.1:3001/health",
        {
          headers: { "x-forwarded-proto": "https" },
        },
      );
      expect(forwardedHttpsRes.headers.get("strict-transport-security")).toBe(
        DEFAULT_HSTS_VALUE,
      );

      // Direct https:// URL -> HSTS emitted
      const directHttpsRes = await app.request(
        "https://perca.example.com/health",
      );
      expect(directHttpsRes.headers.get("strict-transport-security")).toBe(
        DEFAULT_HSTS_VALUE,
      );

      // SSE route-specific headers preserved alongside security headers
      const sseRes = await app.request(
        "http://localhost:3001/test-sse-headers",
      );
      expect(sseRes.headers.get("x-accel-buffering")).toBe("no");
      expect(sseRes.headers.get("cache-control")).toBe(
        "no-cache, no-transform",
      );
      expect(sseRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(sseRes.headers.get("x-frame-options")).toBe("DENY");

      // Media route-specific Cache-Control preserved
      const mediaRes = await app.request(
        "http://localhost:3001/test-media-headers",
      );
      expect(mediaRes.headers.get("cache-control")).toBe(
        "private, max-age=300, must-revalidate",
      );
      expect(mediaRes.headers.get("x-frame-options")).toBe("DENY");
    });
  });

  describe("3. GET /health/ready Postgres probe", () => {
    it("returns 200 with Cache-Control: no-store when SELECT 1 succeeds, and 503 when DB fails", async () => {
      const healthyPool = {
        query: vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] }),
      } as unknown as pg.Pool;
      const healthyApp = createApp({ pool: healthyPool });

      const okRes = await healthyApp.request("/health/ready");
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("cache-control")).toBe("no-store");
      await expect(okRes.json()).resolves.toEqual({
        ok: true,
        service: "perca-api",
        db: "ready",
      });
      expect(healthyPool.query).toHaveBeenCalledWith("SELECT 1");

      // Failing pool returns 503 without leaking credentials or raw error text
      const failingPool = {
        query: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "connect ECONNREFUSED postgres://secret:pass@db:5432/app",
            ),
          ),
      } as unknown as pg.Pool;
      const failingApp = createApp({ pool: failingPool });

      const failRes = await failingApp.request("/health/ready");
      expect(failRes.status).toBe(503);
      expect(failRes.headers.get("cache-control")).toBe("no-store");
      const failBody = await failRes.json();
      expect(failBody).toEqual({
        ok: false,
        service: "perca-api",
        db: "unavailable",
        error: "Database readiness probe failed.",
      });
      expect(JSON.stringify(failBody)).not.toContain("secret:pass");

      // Fast liveness /health stays 200 even while DB is down
      const livenessRes = await failingApp.request("/health");
      expect(livenessRes.status).toBe(200);
    });
  });

  describe("4. Shared storage factory (resolveRuntimeStorage)", () => {
    it("resolves S3StorageProvider when S3_BUCKET is set and LocalStorageProvider otherwise", () => {
      const s3Provider = resolveRuntimeStorage({
        env: {
          S3_BUCKET: "perca-prod-bucket",
          S3_ENDPOINT: "https://s3.fr-par.scw.cloud",
          S3_REGION: "fr-par",
          S3_ACCESS_KEY_ID: "ak_test",
          S3_SECRET_ACCESS_KEY: "sk_test",
          S3_FORCE_PATH_STYLE: "true",
          S3_KEY_PREFIX: "prod/media",
        },
      });
      expect(s3Provider).toBeInstanceOf(S3StorageProvider);
      expect((s3Provider as S3StorageProvider).config).toEqual({
        bucket: "perca-prod-bucket",
        endpoint: "https://s3.fr-par.scw.cloud",
        region: "fr-par",
        forcePathStyle: true,
        keyPrefix: "prod/media/",
      });

      const customDir = makeTempDir("perca-m6a-storage-");
      const localExplicit = resolveRuntimeStorage({
        env: { PERCA_STORAGE_DIR: customDir },
      });
      expect(localExplicit).toBeInstanceOf(LocalStorageProvider);
      expect((localExplicit as LocalStorageProvider).rootDir).toBe(
        path.resolve(customDir),
      );

      const fallbackCwd = makeTempDir("perca-m6a-cwd-");
      const localFallback = resolveRuntimeStorage({
        env: {},
        cwd: fallbackCwd,
      });
      expect(localFallback).toBeInstanceOf(LocalStorageProvider);
      expect((localFallback as LocalStorageProvider).rootDir).toBe(
        path.join(path.resolve(fallbackCwd), "data/storage"),
      );
    });
  });

  describe("5. Deferred M4/M5 P1 fixes (channel mismatch, closeAllConnections, symlink isDirectExecution)", () => {
    it("fails fast in createApp when deps.runEventsChannel and deps.runEventsHub.channel disagree", () => {
      const hub = new RunEventsHub({ channel: "perca_hub_channel" });

      expect(() =>
        createApp({
          runEventsHub: hub,
          runEventsChannel: "perca_other_channel",
        }),
      ).toThrow(/Mismatched runEventsChannel/i);

      // Matching channels succeed cleanly
      expect(() =>
        createApp({
          runEventsHub: hub,
          runEventsChannel: "perca_hub_channel",
        }),
      ).not.toThrow();
    });

    it("calls server.closeAllConnections() when shutdownTimeoutMs expires and skips it on clean close", async () => {
      // Case A: Server closes cleanly before timeout
      const cleanServer: CloseableHttpServer = {
        close: vi.fn(),
        closeIdleConnections: vi.fn(),
        closeAllConnections: vi.fn(),
      };
      const cleanResult = await drainHttpServer(
        cleanServer,
        Promise.resolve(),
        500,
      );
      expect(cleanResult.timedOut).toBe(false);
      expect(cleanServer.closeIdleConnections).toHaveBeenCalledTimes(1);
      expect(cleanServer.closeAllConnections).not.toHaveBeenCalled();

      // Case B: Server hangs past shutdownTimeoutMs -> calls closeAllConnections()
      let resolveServerClosed!: () => void;
      const hungServerClosed = new Promise<void>((resolve) => {
        resolveServerClosed = resolve;
      });
      const hungServer: CloseableHttpServer = {
        close: vi.fn(),
        closeIdleConnections: vi.fn(),
        closeAllConnections: vi.fn(() => {
          resolveServerClosed();
        }),
      };

      const timedOutResult = await drainHttpServer(
        hungServer,
        hungServerClosed,
        25,
      );
      expect(timedOutResult.timedOut).toBe(true);
      expect(hungServer.closeIdleConnections).toHaveBeenCalledTimes(1);
      expect(hungServer.closeAllConnections).toHaveBeenCalledTimes(1);
    });

    it("resolves symlinked CLI entrypoints in isDirectExecution with safe fallback", () => {
      const tmp = makeTempDir("perca-m6a-entry-");
      const targetFile = path.join(tmp, "index.js");
      const symlinkFile = path.join(tmp, "perca-api-bin");
      const otherFile = path.join(tmp, "other.js");
      fs.writeFileSync(targetFile, "// entry", "utf8");
      fs.writeFileSync(otherFile, "// other", "utf8");
      fs.symlinkSync(targetFile, symlinkFile);

      const metaUrl = pathToFileURL(targetFile).href;
      expect(isDirectExecution(metaUrl, targetFile)).toBe(true);
      expect(isDirectExecution(metaUrl, symlinkFile)).toBe(true);
      expect(isDirectExecution(metaUrl, otherFile)).toBe(false);
      expect(isDirectExecution(metaUrl, undefined)).toBe(false);
      // Non-existent path falls back safely without throwing
      expect(
        isDirectExecution(
          pathToFileURL(path.join(tmp, "missing.js")).href,
          path.join(tmp, "missing.js"),
        ),
      ).toBe(true);
    });

    it("preserves full Hono AppType RPC type inference with /health/ready and staticDir support", () => {
      const client = hc<AppType>("http://localhost:3001");
      type HealthGet = InferResponseType<typeof client.health.$get>;
      expectTypeOf<HealthGet>().toEqualTypeOf<{
        ok: true;
        service: "perca-api";
      }>();
    });
  });

  describe("6. Idempotent Drizzle Postgres migration CLI", () => {
    let harness: PgTestHarness;

    beforeAll(async () => {
      harness = await createPgTestHarness();
    });

    afterAll(async () => {
      await harness.teardown();
    });

    it("skips DDL when extensions are already installed and runs DDL when missing", async () => {
      const queriesExisting: string[] = [];
      const existingClient: QueryableClient = {
        async query(text: string) {
          queriesExisting.push(text);
          return {
            rows: [{ extname: "pg_trgm" }, { extname: "unaccent" }],
            command: "SELECT",
            rowCount: 2,
            oid: 0,
            fields: [],
          } as never;
        },
      };
      expect(await ensureRequiredExtensions(existingClient)).toBe(false);
      expect(queriesExisting).toHaveLength(1);

      const queriesMissing: string[] = [];
      const missingClient: QueryableClient = {
        async query(text: string) {
          queriesMissing.push(text);
          return {
            rows: [],
            command: "SELECT",
            rowCount: 0,
            oid: 0,
            fields: [],
          } as never;
        },
      };
      expect(await ensureRequiredExtensions(missingClient)).toBe(true);
      expect(queriesMissing).toHaveLength(4);
      expect(queriesMissing[1]).toContain(
        'CREATE SCHEMA IF NOT EXISTS "extensions"',
      );
      expect(queriesMissing[2]).toContain("pg_trgm");
      expect(queriesMissing[3]).toContain("unaccent");
    });

    it("runs Drizzle migrations idempotently twice against an isolated Postgres schema", async () => {
      const first = await runDatabaseMigrations({
        databaseUrl: harness.connectionString,
        migrationsFolder: PERCA_MIGRATIONS_DIR,
        migrationsSchema: harness.migrationsConfig.migrationsSchema,
        migrationsTable: harness.migrationsConfig.migrationsTable,
        searchPath: harness.searchPath,
      });
      expect(first.ok).toBe(true);

      const second = await runDatabaseMigrations({
        databaseUrl: harness.connectionString,
        migrationsFolder: PERCA_MIGRATIONS_DIR,
        migrationsSchema: harness.migrationsConfig.migrationsSchema,
        migrationsTable: harness.migrationsConfig.migrationsTable,
        searchPath: harness.searchPath,
      });
      expect(second.ok).toBe(true);
    });
  });

  describe("7. Round 1 Review Blocker Regression Gates (P0.1, P0.4, P0.6, P0.7, P1-Sec.2/5/6)", () => {
    async function sendRawNodeHttpRequest(
      server: http.Server,
      rawPath: string,
      headers: Record<string, string> = {},
    ): Promise<{
      status: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }> {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Server not bound to TCP port");
      }
      return await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: address.port,
            method: "GET",
            path: rawPath,
            headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", reject);
        req.end();
      });
    }

    it("P0.1 + P0.6: emits all security headers through @hono/node-server getRequestListener and blocks raw dot-segments & encoded-slash namespace bypasses", async () => {
      const sandbox = makeTempDir("perca-m6a-node-adapter-");
      const staticDir = path.join(sandbox, "dist");
      fs.mkdirSync(path.join(staticDir, "assets"), { recursive: true });
      fs.writeFileSync(
        path.join(staticDir, "index.html"),
        "<!doctype html><html><body>SPA</body></html>",
        "utf8",
      );
      setTreeReadOnly(staticDir);
      simulateNonOwnerRuntimeUid();

      const healthyPool = {
        query: vi.fn().mockResolvedValue({ rows: [{ "?column?": 1 }] }),
      } as unknown as pg.Pool;

      const app = createApp({
        staticDir,
        pool: healthyPool,
        registerRoutes: (base) => {
          base.get("/sse-node-check", () => {
            return new Response("data: ok\n\n", {
              status: 200,
              headers: {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                "X-Accel-Buffering": "no",
              },
            });
          });
        },
      });

      // Test BOTH default overrideGlobalObjects (true) and production (false)
      for (const overrideGlobalObjects of [true, false]) {
        const listener = getRequestListener(app.fetch, {
          overrideGlobalObjects,
        });
        const server = http.createServer(listener);
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", () => resolve()),
        );

        try {
          const httpsHeaders = { "x-forwarded-proto": "https" };
          for (const target of [
            { path: "/", expectedStatus: 200 },
            { path: "/health", expectedStatus: 200 },
            { path: "/health/ready", expectedStatus: 200 },
            { path: "/assets/missing.js", expectedStatus: 404 },
            { path: "/sse-node-check", expectedStatus: 200 },
          ]) {
            const res = await sendRawNodeHttpRequest(
              server,
              target.path,
              httpsHeaders,
            );
            expect(res.status).toBe(target.expectedStatus);
            expect(res.headers["content-security-policy"]).toBe(
              DEFAULT_CONTENT_SECURITY_POLICY,
            );
            expect(res.headers["strict-transport-security"]).toBe(
              DEFAULT_HSTS_VALUE,
            );
            expect(res.headers["x-frame-options"]).toBe("DENY");
            expect(res.headers["x-content-type-options"]).toBe("nosniff");
            expect(res.headers["referrer-policy"]).toBe(
              "strict-origin-when-cross-origin",
            );
            expect(res.headers["permissions-policy"]).toBe(
              DEFAULT_PERMISSIONS_POLICY,
            );
            if (target.path === "/sse-node-check") {
              expect(res.headers["x-accel-buffering"]).toBe("no");
              expect(res.headers["cache-control"]).toBe(
                "no-cache, no-transform",
              );
            }
          }

          // P0.6: Raw dot segments & encoded-slash namespace bypasses MUST NOT fall back to index.html
          const dotDotRes = await sendRawNodeHttpRequest(
            server,
            "/foo/../dashboard",
          );
          expect(dotDotRes.status).toBe(400);
          expect(dotDotRes.body).not.toContain("<!doctype html>");

          const dotRes = await sendRawNodeHttpRequest(
            server,
            "/foo/./dashboard",
          );
          expect(dotRes.status).toBe(400);
          expect(dotRes.body).not.toContain("<!doctype html>");

          const encodedApiRes = await sendRawNodeHttpRequest(
            server,
            "/%2fapi/unknown",
          );
          expect(encodedApiRes.status).toBe(404);
          expect(encodedApiRes.headers["content-type"]).toContain(
            "application/json",
          );
          expect(encodedApiRes.body).not.toContain("<!doctype html>");

          const encodedAssetRes = await sendRawNodeHttpRequest(
            server,
            "/%2fassets/unknown.js",
          );
          expect(encodedAssetRes.status).toBe(404);
          expect(encodedAssetRes.headers["content-type"]).toContain(
            "application/json",
          );
          expect(encodedAssetRes.body).not.toContain("<!doctype html>");

          const doubleSlashHealth = await sendRawNodeHttpRequest(
            server,
            "//health/unknown",
          );
          expect(doubleSlashHealth.status).toBe(404);
          expect(doubleSlashHealth.body).not.toContain("<!doctype html>");
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    });

    it("P0.4: offloads synchronous video caching and campaign auto-caching to the worker via pg-boss without invoking ffprobe/ffmpeg in API", async () => {
      const storage = new LocalStorageProvider({
        rootDir: makeTempDir("perca-m6a-video-offload-"),
      });
      const probeVideoSpy = vi.fn();
      const scaleVideoSpy = vi.fn();

      const workerOutput: CacheRemoteMediaResult = {
        asset: {
          id: "asset_vid_worker_1",
          workspaceId: "ws_1",
          contentSha256: "a".repeat(64),
          sourceUrl: "https://cdn.example.com/ad-1080p.mp4",
          localRelPath: "media/ws_1/asset_vid_worker_1.mp4",
          mimeType: "video/mp4",
          mediaKind: "video",
          width: 1280,
          height: 720,
          durationSec: 12,
          sizeBytes: 4096,
          resolutionCap: "720p",
          status: "cached",
          refCount: 1,
          createdAt: "2026-05-01T00:00:00.000Z",
          localUrl: "/api/media/asset_vid_worker_1",
        },
        deduplicated: false,
        reusedByUrl: false,
      };

      let pollCount = 0;
      const sendSpy = vi.fn().mockResolvedValue("job_vid_1");
      const getJobByIdSpy = vi.fn().mockImplementation(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return { id: "job_vid_1", state: "active", output: null };
        }
        return { id: "job_vid_1", state: "completed", output: workerOutput };
      });
      const mockBoss: MediaCacheBossClient = {
        send: sendSpy,
        getJobById: getJobByIdSpy,
      };

      const delegate = createWorkerVideoMediaCacheDelegate(mockBoss, {
        pollIntervalMs: 10,
        timeoutMs: 2_000,
      });

      // Mock DB with no pre-existing cached video asset and default media settings
      const mockDb = {
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: () => ({
                limit: async () => [],
              }),
              limit: async () => [],
            }),
          }),
        }),
        insert: () => ({
          values: () => ({
            onConflictDoNothing: async () => undefined,
            returning: async () => [],
          }),
        }),
      } as never;

      // 1. Default synchronous cacheRemoteMediaAsset(mediaKind: "video") -> offloaded to worker
      const syncResult = await cacheRemoteMediaAsset(
        mockDb,
        "ws_1",
        {
          sourceUrl: "https://cdn.example.com/ad-1080p.mp4",
          mediaKind: "video",
          declaredHeight: 1080,
          throwOnError: true,
        },
        {
          storage,
          disallowInProcessVideo: true,
          cacheVideoViaWorker: delegate,
          probeVideo: probeVideoSpy,
          scaleVideoTo720p: scaleVideoSpy,
        },
      );
      expect(syncResult).toEqual(workerOutput);
      expect(sendSpy).toHaveBeenCalledWith(
        QUEUE_MEDIA_CACHE,
        expect.objectContaining({
          workspaceId: "ws_1",
          sourceUrl: "https://cdn.example.com/ad-1080p.mp4",
          mediaKind: "video",
        }),
        expect.any(Object),
      );
      expect(probeVideoSpy).not.toHaveBeenCalled();
      expect(scaleVideoSpy).not.toHaveBeenCalled();

      // 2. Campaign auto-caching (`cacheCampaignAdsMedia`) also offloads videos to worker
      pollCount = 0;
      const campaignRes = await cacheCampaignAdsMedia(
        mockDb,
        {
          workspaceId: "ws_1",
          channel: "meta",
          forceVideoDownload: true,
          ads: [
            {
              id: "ad_1",
              channel: "meta",
              imageUrls: [],
              videoHdUrl: "https://cdn.example.com/ad-1080p.mp4",
            } as never,
          ],
        },
        {
          storage,
          disallowInProcessVideo: true,
          cacheVideoViaWorker: delegate,
          probeVideo: probeVideoSpy,
          scaleVideoTo720p: scaleVideoSpy,
        },
      );
      expect(campaignRes.cachedVideos).toBe(1);
      expect(campaignRes.ads[0]?.cachedVideoAssetId).toBe("asset_vid_worker_1");
      expect(probeVideoSpy).not.toHaveBeenCalled();
      expect(scaleVideoSpy).not.toHaveBeenCalled();

      // 3. disallowInProcessVideo without worker delegate fails closed with 503
      await expect(
        cacheRemoteMediaAsset(
          mockDb,
          "ws_1",
          {
            sourceUrl: "https://cdn.example.com/ad-1080p.mp4",
            mediaKind: "video",
            throwOnError: true,
          },
          {
            storage,
            disallowInProcessVideo: true,
            probeVideo: probeVideoSpy,
            scaleVideoTo720p: scaleVideoSpy,
          },
        ),
      ).rejects.toMatchObject({
        code: "VIDEO_WORKER_REQUIRED",
        httpStatus: 503,
      });
      expect(probeVideoSpy).not.toHaveBeenCalled();
      expect(scaleVideoSpy).not.toHaveBeenCalled();
    });

    it("P0.7: percent-encodes Postgres passwords containing '/', '+', '@', '?', '#' in resolveDatabaseUrl", () => {
      const url = resolveDatabaseUrl({
        env: {
          PERCA_PG_HOST: "postgres",
          PERCA_PG_PORT: "5432",
          PERCA_PG_USER: "perca",
          PERCA_PG_PASSWORD: "abc/def+ghi=123@?#",
          PERCA_PG_DB: "perca",
        },
      });
      const parsed = new URL(url);
      expect(parsed.hostname).toBe("postgres");
      expect(parsed.pathname).toBe("/perca");
      expect(decodeURIComponent(parsed.password)).toBe("abc/def+ghi=123@?#");
    });

    it("P1-Sec.2: rejects placeholder credentials containing CHANGE_ME in seedOwner and resolveAuthSecret", async () => {
      await expect(
        seedOwner({} as never, {
          email: "owner@perca.local",
          password: "CHANGE_ME_OWNER_PASSWORD_MIN_8_CHARS",
          databaseUrl: "postgres://perca:pass@127.0.0.1:5432/perca",
        }),
      ).rejects.toThrow(/placeholder/i);

      expect(() =>
        resolveAuthSecret(
          "CHANGE_ME_GENERATE_WITH_OPENSSL_RAND_HEX_32",
          "postgres://perca:pass@127.0.0.1:5432/perca",
          {} as never,
        ),
      ).toThrow(/placeholder/i);
    });

    it("P1-Sec.5: handles idle pg.Pool error events without crashing and recovers /health/ready from 503 -> 200", async () => {
      const emitterPool = new EventEmitter() as EventEmitter & {
        query: ReturnType<typeof vi.fn>;
      };
      let dbUp = true;
      emitterPool.query = vi.fn().mockImplementation(async () => {
        if (!dbUp) {
          throw new Error(
            "terminating connection due to administrator command",
          );
        }
        return { rows: [{ "?column?": 1 }] };
      });

      const loggedErrors: string[] = [];
      emitterPool.on("error", (err: Error) => {
        loggedErrors.push(sanitizeWorkerErrorMessage(err));
      });

      const app = createApp({ pool: emitterPool as unknown as pg.Pool });

      // Healthy before restart
      expect((await app.request("/health/ready")).status).toBe(200);

      // Simulate Postgres restart: idle client disconnect emits 'error' on pool
      dbUp = false;
      expect(() => {
        emitterPool.emit(
          "error",
          new Error(
            "Connection terminated unexpectedly postgres://perca:supersecret@db:5432/perca",
          ),
        );
      }).not.toThrow();
      expect(loggedErrors).toHaveLength(1);
      expect(loggedErrors[0]).not.toContain("supersecret");

      // Liveness stays 200 while readiness reports 503
      expect((await app.request("/health")).status).toBe(200);
      expect((await app.request("/health/ready")).status).toBe(503);

      // Postgres comes back -> readiness recovers to 200
      dbUp = true;
      expect((await app.request("/health/ready")).status).toBe(200);
    });

    it("P1-Sec.6: anchors shutdown deadline at server.close so a stalled RunEventsHub UNLISTEN cannot delay closeAllConnections", async () => {
      let resolveServerClosed!: () => void;
      const closeAllSpy = vi.fn(() => {
        resolveServerClosed();
      });
      const server: CloseableHttpServer = {
        close: vi.fn((cb?: () => void) => {
          void new Promise<void>((resolve) => {
            resolveServerClosed = () => {
              cb?.();
              resolve();
            };
          });
        }),
        closeIdleConnections: vi.fn(),
        closeAllConnections: closeAllSpy,
      };

      // Permanently stalled RunEventsHub.close() (simulating hung Postgres UNLISTEN)
      const stalledHub = {
        close: vi.fn(() => new Promise<void>(() => {})),
      };
      const mockBoss = {
        off: vi.fn(),
        stop: vi.fn().mockResolvedValue(undefined),
      };
      const mockPool = {
        end: vi.fn().mockResolvedValue(undefined),
      };

      const start = Date.now();
      const result = await shutdownApiRuntime({
        server,
        runEventsHub: stalledHub,
        boss: mockBoss as never,
        pool: mockPool as never,
        shutdownTimeoutMs: 40,
        teardownTimeoutMs: 80,
      });
      const elapsedMs = Date.now() - start;

      expect(result.httpTimedOut).toBe(true);
      expect(stalledHub.close).toHaveBeenCalledTimes(1);
      expect(closeAllSpy).toHaveBeenCalledTimes(1);
      expect(mockBoss.stop).toHaveBeenCalledTimes(1);
      expect(mockPool.end).toHaveBeenCalledTimes(1);
      // Must finish swiftly within bounded teardown (not hang on UNLISTEN)
      expect(elapsedMs).toBeLessThan(1_000);
    });
  });
});
