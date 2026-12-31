import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppDb } from "@perca/core/db";
import { LocalStorageProvider } from "@perca/core/storage";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAuthSecret } from "../src/auth/index.js";
import { seedOwner } from "../src/cli/seed-owner.js";
import { resolveRuntimeStorage } from "../src/runtime/storage.js";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

interface RootPackageJson {
  scripts: Record<string, string>;
}

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function parseRootPackageJson(): RootPackageJson {
  return JSON.parse(readRepoFile("package.json")) as RootPackageJson;
}

describe("Slice M6b — Legacy Retirement & Packaging Regression Gates", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAuthSecret = process.env.BETTER_AUTH_SECRET;
  const originalOwnerPassword = process.env.PERCA_OWNER_PASSWORD;

  afterEach(() => {
    if (originalNodeEnv === undefined) {
      delete process.env.NODE_ENV;
    } else {
      process.env.NODE_ENV = originalNodeEnv;
    }
    if (originalAuthSecret === undefined) {
      delete process.env.BETTER_AUTH_SECRET;
    } else {
      process.env.BETTER_AUTH_SECRET = originalAuthSecret;
    }
    if (originalOwnerPassword === undefined) {
      delete process.env.PERCA_OWNER_PASSWORD;
    } else {
      process.env.PERCA_OWNER_PASSWORD = originalOwnerPassword;
    }
  });

  it("P0.1: README quick start exports NODE_ENV=development before seeding/dev and documents seeded local login while production guards stay intact", async () => {
    const readme = readRepoFile("README.md");

    const exportIdx = readme.indexOf("export NODE_ENV=development");
    const seedIdx = readme.indexOf("pnpm --filter @perca/api run seed:owner");
    const devIdx = readme.indexOf("\npnpm dev");

    expect(exportIdx).toBeGreaterThan(-1);
    expect(seedIdx).toBeGreaterThan(exportIdx);
    expect(devIdx).toBeGreaterThan(seedIdx);
    expect(readme).toContain("owner@perca.local");
    expect(readme).toContain("perca-dev-owner-password");

    // Verify production guards remain strict when NODE_ENV is unset.
    delete process.env.NODE_ENV;
    delete process.env.BETTER_AUTH_SECRET;
    delete process.env.PERCA_OWNER_PASSWORD;

    const loopbackDbUrl =
      "postgres://perca:perca_dev_password@127.0.0.1:5432/perca_dev";
    const loopbackDb = {
      $client: { options: { connectionString: loopbackDbUrl } },
    } as unknown as AppDb;

    expect(() =>
      resolveAuthSecret(undefined, loopbackDbUrl, loopbackDb),
    ).toThrow(/BETTER_AUTH_SECRET must be explicitly set/);
    await expect(
      seedOwner(loopbackDb, { databaseUrl: loopbackDbUrl }),
    ).rejects.toThrow(/PERCA_OWNER_PASSWORD must be explicitly provided/);

    // Explicit NODE_ENV=development on loopback enables the dev fallback secret.
    process.env.NODE_ENV = "development";
    expect(
      resolveAuthSecret(undefined, loopbackDbUrl, loopbackDb).length,
    ).toBeGreaterThanOrEqual(32);

    // Non-loopback DB still rejects fallback even under NODE_ENV=development.
    const remoteDbUrl =
      "postgres://perca:secret@db.internal.example:5432/perca_prod";
    const remoteDb = {
      $client: { options: { connectionString: remoteDbUrl } },
    } as unknown as AppDb;
    expect(() => resolveAuthSecret(undefined, remoteDbUrl, remoteDb)).toThrow(
      /BETTER_AUTH_SECRET must be explicitly set/,
    );
  });

  it("P0.2: pnpm dev builds @perca/core and starts API, worker, and Vite web in one command with explicit concurrency >= 3", () => {
    const pkg = parseRootPackageJson();
    const devScript = pkg.scripts.dev ?? "";

    const match = devScript.match(
      /^pnpm --filter @perca\/core run build && pnpm run --workspace-concurrency=(\d+) ['"]\/(.+)\/['"]$/,
    );
    expect(match).not.toBeNull();

    const concurrency = Number(match?.[1]);
    expect(Number.isSafeInteger(concurrency)).toBe(true);
    expect(concurrency).toBeGreaterThanOrEqual(3);

    const pattern = match?.[2] ?? "";
    expect(pattern).toBeTruthy();
    const regex = new RegExp(pattern);

    const matchedScripts = Object.keys(pkg.scripts)
      .filter((name) => regex.test(name))
      .sort();
    expect(matchedScripts).toEqual(["dev:api", "dev:web", "dev:worker"]);
    expect(concurrency).toBeGreaterThanOrEqual(matchedScripts.length);

    const readme = readRepoFile("README.md");
    expect(readme).not.toMatch(/second terminal.*dev:worker/i);
    expect(readme).toContain("pnpm dev:api");
    expect(readme).toContain("pnpm dev:worker");
    expect(readme).toContain("pnpm dev:web");
  });

  it("P0.3: pnpm test and pnpm v2:test build @perca/core before running workspace Vitest suites", () => {
    const pkg = parseRootPackageJson();
    expect(pkg.scripts.test).toBe("pnpm v2:test");

    const v2Test = pkg.scripts["v2:test"] ?? "";
    const coreBuildIdx = v2Test.indexOf("pnpm --filter @perca/core run build");
    const filterTestIdx = v2Test.indexOf("pnpm --filter '@perca/*' run test");

    expect(coreBuildIdx).toBeGreaterThanOrEqual(0);
    expect(filterTestIdx).toBeGreaterThan(coreBuildIdx);
  });

  it("P1-Sec.1: apps/api/data/ and root data/ are excluded from both git staging and Docker build contexts", () => {
    // 1. Default local storage under apps/api resolves into apps/api/data/storage.
    const apiDir = path.join(REPO_ROOT, "apps/api");
    const storage = resolveRuntimeStorage({ env: {}, cwd: apiDir });
    expect(storage).toBeInstanceOf(LocalStorageProvider);
    expect((storage as LocalStorageProvider).rootDir).toBe(
      path.join(apiDir, "data/storage"),
    );

    // 2. git check-ignore must ignore private capture files under BOTH apps/api/data/ and data/.
    for (const relPath of [
      "apps/api/data/storage/captures/private-fee-schedule.pdf",
      "data/storage/captures/private-fee-schedule.pdf",
    ]) {
      const ignored = execFileSync("git", ["check-ignore", relPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim();
      expect(ignored).toBe(relPath);
    }

    // 3. .dockerignore must explicitly exclude apps/api/data/ and data/ before Dockerfile COPY apps/api.
    const dockerignoreLines = readRepoFile(".dockerignore")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));

    expect(dockerignoreLines).toContain("data/");
    expect(dockerignoreLines).toContain("apps/api/data/");
    expect(dockerignoreLines).toContain("**/data/");
  });
});
