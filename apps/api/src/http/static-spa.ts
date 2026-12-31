import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isPathInsideDir } from "@perca/core/vault";
import type { Context } from "hono";
import type { AppEnv } from "./context.js";
import { jsonError } from "./errors.js";

const IMMUTABLE_ASSETS_CACHE_CONTROL = "public, max-age=31536000, immutable";
const INDEX_HTML_CACHE_CONTROL = "no-cache";
const STATIC_ROOT_FILE_CACHE_CONTROL = "public, max-age=3600";
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".eot": "application/vnd.ms-fontobject",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".wasm": "application/wasm",
};

function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(
    err &&
      typeof err === "object" &&
      "code" in err &&
      (err as NodeJS.ErrnoException).code === code,
  );
}

function isReservedApiOrHealthPath(canonicalPath: string): boolean {
  return (
    canonicalPath === "/api" ||
    canonicalPath.startsWith("/api/") ||
    canonicalPath.startsWith("/mcp") ||
    canonicalPath.startsWith("/health")
  );
}

function isAssetsPath(canonicalPath: string): boolean {
  return canonicalPath === "/assets" || canonicalPath.startsWith("/assets/");
}

/**
 * Extracts the raw request pathname WITHOUT WHATWG `new URL(...)` dot-segment
 * normalization so literal `/foo/../bar` or `/./bar` segments remain visible.
 */
function extractRawUnnormalizedPath(rawTarget: string): string {
  let target = rawTarget;
  if (/^https?:\/\//i.test(target)) {
    const schemeEnd = target.indexOf("://") + 3;
    const slashIdx = target.indexOf("/", schemeEnd);
    target = slashIdx >= 0 ? target.slice(slashIdx) : "/";
  }
  const queryIdx = target.indexOf("?");
  const hashIdx = target.indexOf("#");
  let cut = target.length;
  if (queryIdx >= 0 && queryIdx < cut) cut = queryIdx;
  if (hashIdx >= 0 && hashIdx < cut) cut = hashIdx;
  return target.slice(0, cut);
}

function getOriginalNodeRequestUrl(c: Context<AppEnv>): string | undefined {
  const env = c.env as { incoming?: { url?: unknown } } | undefined;
  return typeof env?.incoming?.url === "string" ? env.incoming.url : undefined;
}

function hasUnsafeRawCharacters(rawPath: string): boolean {
  if (rawPath.includes("\0") || rawPath.includes("\\")) {
    return true;
  }
  const lower = rawPath.toLowerCase();
  return lower.includes("%00") || lower.includes("%5c");
}

function hasDotTraversalSegment(pathStr: string): boolean {
  const segments = pathStr.split("/");
  return segments.some((segment) => segment === ".." || segment === ".");
}

/**
 * Verifies every intermediate path component strictly between `rootRealDir`
 * and `realPath` is a non-symlink directory (defense against concurrent
 * directory-symlink swaps in writable deployments).
 */
function hasNonSymlinkAncestorsInsideRoot(
  rootRealDir: string,
  realPath: string,
): boolean {
  const rel = path.relative(rootRealDir, realPath);
  if (
    !rel ||
    path.isAbsolute(rel) ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`)
  ) {
    return false;
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cursor = rootRealDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const segment = parts[i];
    if (!segment) return false;
    cursor = path.join(cursor, segment);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function readAllFromFd(fd: number, expectedSize: number): Buffer {
  if (expectedSize <= 0) {
    return Buffer.alloc(0);
  }
  const buf = Buffer.allocUnsafe(expectedSize);
  let offset = 0;
  while (offset < expectedSize) {
    const bytesRead = fs.readSync(
      fd,
      buf,
      offset,
      expectedSize - offset,
      offset,
    );
    if (bytesRead <= 0) {
      break;
    }
    offset += bytesRead;
  }
  return offset === expectedSize ? buf : buf.subarray(0, offset);
}

/**
 * Opens and reads a static file strictly via a validated file descriptor
 * (`O_RDONLY | O_NOFOLLOW` + `fstatSync` + post-open dev/ino & `realpathSync`
 * containment verification) so concurrent writers cannot swap a checked file
 * or ancestor with a symlink before read (P1-Sec.4).
 */
function readContainedFileResponse(
  filePath: string,
  rootRealDir: string,
  method: string,
  cacheControl: string,
): Response | "FORBIDDEN" | "NOT_FOUND" | "NOT_FILE" {
  let realPath: string;
  try {
    realPath = fs.realpathSync(filePath);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ENOTDIR")) {
      return "NOT_FOUND";
    }
    return "FORBIDDEN";
  }

  if (!isPathInsideDir(realPath, rootRealDir) || realPath === rootRealDir) {
    return "FORBIDDEN";
  }

  if (!hasNonSymlinkAncestorsInsideRoot(rootRealDir, realPath)) {
    return "FORBIDDEN";
  }

  let fd: number;
  try {
    fd = fs.openSync(realPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if (isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ENOTDIR")) {
      return "NOT_FOUND";
    }
    if (isErrnoCode(err, "EISDIR")) {
      return "NOT_FILE";
    }
    return "FORBIDDEN";
  }

  try {
    let fdStat: fs.Stats;
    try {
      fdStat = fs.fstatSync(fd);
    } catch {
      return "FORBIDDEN";
    }

    if (!fdStat.isFile()) {
      return "NOT_FILE";
    }

    // Re-verify identity and containment of the exact opened file descriptor
    let postLstat: fs.Stats;
    let postReal: string;
    try {
      postLstat = fs.lstatSync(realPath);
      postReal = fs.realpathSync(realPath);
    } catch {
      return "FORBIDDEN";
    }

    if (
      postLstat.isSymbolicLink() ||
      postLstat.dev !== fdStat.dev ||
      postLstat.ino !== fdStat.ino ||
      !isPathInsideDir(postReal, rootRealDir) ||
      postReal === rootRealDir
    ) {
      return "FORBIDDEN";
    }

    const contentType = getContentType(postReal);
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(fdStat.size),
      "Cache-Control": cacheControl,
    };

    if (method === "HEAD") {
      return new Response(null, { status: 200, headers });
    }

    const body = readAllFromFd(fd, fdStat.size);
    return new Response(body, {
      status: 200,
      headers: {
        ...headers,
        "Content-Length": String(body.byteLength),
      },
    });
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close failure
    }
  }
}

/**
 * Checks whether any existing intermediate path component under `rootRealDir`
 * is a symlink that resolves outside `rootRealDir` (or is broken).
 */
function hasEscapingSymlinkComponent(
  rootRealDir: string,
  relativeSegments: readonly string[],
): boolean {
  let cursor = rootRealDir;
  for (const segment of relativeSegments) {
    cursor = path.join(cursor, segment);
    let lstat: fs.Stats;
    try {
      lstat = fs.lstatSync(cursor);
    } catch (err) {
      if (isErrnoCode(err, "ENOENT") || isErrnoCode(err, "ENOTDIR")) {
        return false;
      }
      return true;
    }

    if (lstat.isSymbolicLink()) {
      let targetReal: string;
      try {
        targetReal = fs.realpathSync(cursor);
      } catch {
        // Broken symlink inside staticDir — fail closed, never fallback.
        return true;
      }
      if (
        !isPathInsideDir(targetReal, rootRealDir) ||
        targetReal === rootRealDir
      ) {
        return true;
      }
    }
  }
  return false;
}

export type StaticSpaFallbackHandler = (c: Context<AppEnv>) => Response | null;

/**
 * Creates a strict same-origin static SPA handler rooted at `staticDir`.
 *
 * Security invariants (pre-flight check #3, P0.6, P1-Sec.4):
 * - Canonicalizes `staticDir` once via `fs.realpathSync`.
 * - Inspects BOTH the original Node incoming request target (`c.env.incoming.url`)
 *   and `c.req.raw.url` before WHATWG dot-segment normalization, rejecting null
 *   bytes, backslashes, malformed URI encoding, and `.`/`..` traversal segments
 *   with `400 INVALID_PATH` (never falling back to `index.html`).
 * - Canonicalizes repeated path separators (`//`, `/%2f...`) BEFORE checking
 *   reserved namespaces (`/api`, `/mcp`, `/health`, `/assets`).
 * - Rejects any symlink (leaf or intermediate directory) resolving outside
 *   `staticDir` with `403 FORBIDDEN_PATH`, and pins every read to a validated
 *   `O_RDONLY | O_NOFOLLOW` file descriptor.
 * - Applies immutable caching (`public, max-age=31536000, immutable`) to
 *   `/assets/*` files and `no-cache` to `index.html`.
 */
export interface StaticTreeTrustCheckDeps {
  /** Override effective UID for deterministic unit tests (defaults to `process.geteuid?.()`). */
  euid?: number;
  /** Override `fs.lstatSync` for deterministic unit tests. */
  lstatSync?: (
    p: string,
  ) => Pick<
    fs.Stats,
    "mode" | "uid" | "isSymbolicLink" | "isDirectory" | "isFile"
  >;
  /** Override `fs.accessSync` for deterministic unit tests. */
  accessSync?: (p: string, mode?: number) => void;
}

/**
 * Verifies that `rootRealDir`, EVERY ancestor directory up to `/`, and the
 * entire static directory/file tree are non-replaceable and immutable to the
 * runtime process (P1-Sec.3 / P1-Sec.4):
 * - Every ancestor from `path.dirname(rootRealDir)` up to `/` must have no
 *   group/world write bits (`(mode & 0o022) === 0`), must NOT be owned by the
 *   non-root runtime UID (prevents `chmod` or directory-rename replacement),
 *   and must NOT be writable (`W_OK`) by the runtime UID.
 * - `rootRealDir` and every subdirectory & regular file inside it must have
 *   no write bits (`(mode & 0o222) === 0`), must NOT be owned by the non-root
 *   runtime UID (prevents runtime `chmod` back to writable), and must NOT be
 *   writable (`W_OK`) by the runtime UID.
 */
export function assertImmutableStaticTree(
  rootRealDir: string,
  deps: StaticTreeTrustCheckDeps = {},
): void {
  if (process.platform === "win32") {
    return;
  }

  const euid =
    deps.euid !== undefined
      ? deps.euid
      : typeof process.geteuid === "function"
        ? process.geteuid()
        : undefined;
  const lstat = deps.lstatSync ?? ((p: string) => fs.lstatSync(p));
  const access =
    deps.accessSync ?? ((p: string, m?: number) => fs.accessSync(p, m));

  const checkNotWritableByRuntime = (
    entryPath: string,
    label: string,
  ): void => {
    if (euid !== undefined && euid !== 0) {
      let writable = false;
      try {
        access(entryPath, fs.constants.W_OK);
        writable = true;
      } catch {
        writable = false;
      }
      if (writable) {
        throw new Error(
          `Refusing to serve static SPA: ${label} ("${entryPath}") is writable by runtime UID ${euid}. Mount staticDir under root-owned non-writable ancestors and make the bundle read-only.`,
        );
      }
    }
  };

  // 1. Verify every ancestor directory from parent(rootRealDir) up to `/`
  //    is non-replaceable (not group/world-writable, not owned by runtime UID,
  //    and not writable by runtime UID).
  let ancestor = path.dirname(rootRealDir);
  while (true) {
    const ancestorStat = lstat(ancestor);
    const mode = ancestorStat.mode & 0o777;
    if ((mode & 0o022) !== 0) {
      throw new Error(
        `Refusing to serve static SPA under group/world-writable ancestor ("${ancestor}", mode 0${mode.toString(8)}). Place staticDir beneath root-owned 0755 ancestors.`,
      );
    }
    if (euid !== undefined && euid !== 0 && ancestorStat.uid === euid) {
      throw new Error(
        `Refusing to serve static SPA under runtime-owned ancestor ("${ancestor}", uid ${ancestorStat.uid}). Ancestors must be owned by a separate UID (e.g. root:root) so staticDir cannot be replaced.`,
      );
    }
    checkNotWritableByRuntime(ancestor, "ancestor directory");

    const nextParent = path.dirname(ancestor);
    if (nextParent === ancestor) {
      break;
    }
    ancestor = nextParent;
  }

  // 2. Verify rootRealDir and every subdirectory/file inside it is read-only
  //    and NOT owned by the non-root runtime UID (prevents `chmod` back to writable).
  const checkEntryImmutable = (
    entryPath: string,
    stat: Pick<fs.Stats, "mode" | "uid">,
  ): void => {
    const mode = stat.mode & 0o777;
    if ((mode & 0o222) !== 0) {
      throw new Error(
        `Refusing to serve static SPA from writable directory tree ("${entryPath}", mode 0${mode.toString(8)}). Make the static bundle read-only (e.g. chmod -R a-w, owned by a separate UID such as root:root).`,
      );
    }
    if (euid !== undefined && euid !== 0 && stat.uid === euid) {
      throw new Error(
        `Refusing to serve static SPA from untrusted runtime-owned directory tree ("${entryPath}", uid ${stat.uid}). Static bundle must be owned by a separate UID (e.g. root:root) so runtime UID ${euid} cannot chmod it back to writable.`,
      );
    }
    checkNotWritableByRuntime(entryPath, "static tree entry");
  };

  const rootStat = lstat(rootRealDir);
  checkEntryImmutable(rootRealDir, rootStat);

  const stack: string[] = [rootRealDir];
  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const childPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) {
        // Do not recurse into symlinks; per-request containment rejects escaping symlinks.
        continue;
      }
      if (entry.isDirectory()) {
        const dirStat = lstat(childPath);
        checkEntryImmutable(childPath, dirStat);
        stack.push(childPath);
      } else if (entry.isFile()) {
        const fileStat = lstat(childPath);
        checkEntryImmutable(childPath, fileStat);
      }
    }
  }
}

export function createStaticSpaHandler(
  staticDir: string,
): StaticSpaFallbackHandler {
  const trimmed = staticDir.trim();
  if (!trimmed) {
    throw new Error("staticDir must be a non-empty directory path.");
  }

  const rootRealDir = fs.realpathSync(path.resolve(trimmed));
  const rootStat = fs.statSync(rootRealDir);
  if (!rootStat.isDirectory()) {
    throw new Error(`staticDir is not a directory: "${trimmed}"`);
  }

  assertImmutableStaticTree(rootRealDir);

  const indexHtmlPath = path.join(rootRealDir, "index.html");

  return (c: Context<AppEnv>): Response | null => {
    const method = c.req.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return null;
    }

    // Validate the original unnormalized Node request target (when present)
    // as well as `c.req.raw.url` so `/foo/../dashboard` is rejected with 400
    // even though WHATWG `new URL()` collapses dot segments.
    const originalIncomingUrl = getOriginalNodeRequestUrl(c);
    const rawTargets = [
      ...(originalIncomingUrl !== undefined ? [originalIncomingUrl] : []),
      c.req.raw.url,
    ];

    let decodedPath = "";
    for (const rawTarget of rawTargets) {
      const rawPath = extractRawUnnormalizedPath(rawTarget);
      if (hasUnsafeRawCharacters(rawPath) || hasDotTraversalSegment(rawPath)) {
        return jsonError(c, 400, "INVALID_PATH", "Invalid request path.");
      }

      let candidateDecoded: string;
      try {
        candidateDecoded = decodeURIComponent(rawPath);
      } catch {
        return jsonError(c, 400, "INVALID_PATH", "Malformed URL encoding.");
      }

      if (
        candidateDecoded.includes("\0") ||
        candidateDecoded.includes("\\") ||
        hasDotTraversalSegment(candidateDecoded)
      ) {
        return jsonError(c, 400, "INVALID_PATH", "Invalid request path.");
      }
      decodedPath = candidateDecoded;
    }

    // Canonicalize repeated slashes (including decoded `/%2fapi/unknown` -> `//api/unknown`
    // -> `/api/unknown`) BEFORE reserved-namespace and `/assets/*` checks.
    const canonicalPath = decodedPath.replace(/\/+/g, "/");

    if (isReservedApiOrHealthPath(canonicalPath)) {
      return null;
    }

    const relPath = canonicalPath.replace(/^\/+/, "");
    const assetsRequest = isAssetsPath(canonicalPath);

    if (relPath.length > 0) {
      const relativeSegments = relPath.split("/").filter(Boolean);
      const candidatePath = path.resolve(rootRealDir, relPath);
      if (
        !isPathInsideDir(candidatePath, rootRealDir) ||
        candidatePath === rootRealDir
      ) {
        return jsonError(c, 400, "INVALID_PATH", "Invalid request path.");
      }

      if (hasEscapingSymlinkComponent(rootRealDir, relativeSegments)) {
        return jsonError(c, 403, "FORBIDDEN_PATH", "Access denied.");
      }

      const cacheControl = assetsRequest
        ? IMMUTABLE_ASSETS_CACHE_CONTROL
        : relPath === "index.html"
          ? INDEX_HTML_CACHE_CONTROL
          : STATIC_ROOT_FILE_CACHE_CONTROL;

      const fileOutcome = readContainedFileResponse(
        candidatePath,
        rootRealDir,
        method,
        cacheControl,
      );
      if (fileOutcome instanceof Response) {
        return fileOutcome;
      }
      if (fileOutcome === "FORBIDDEN") {
        return jsonError(c, 403, "FORBIDDEN_PATH", "Access denied.");
      }
      if (assetsRequest) {
        return null;
      }
    }

    // SPA history fallback to index.html
    const indexOutcome = readContainedFileResponse(
      indexHtmlPath,
      rootRealDir,
      method,
      INDEX_HTML_CACHE_CONTROL,
    );
    if (indexOutcome instanceof Response) {
      return indexOutcome;
    }
    if (indexOutcome === "FORBIDDEN") {
      return jsonError(c, 403, "FORBIDDEN_PATH", "Access denied.");
    }
    return null;
  };
}

/**
 * Auto-resolves the built `@perca/web` static directory for `apps/api/src/index.ts`:
 * 1. Explicit `override` argument
 * 2. `PERCA_WEB_DIST_DIR` environment variable
 * 3. Existing `apps/web/dist` (relative to `@perca/api` or `cwd`) containing `index.html`
 */
export function resolveDefaultStaticDir(
  override?: string,
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  if (override !== undefined) {
    const trimmed = override.trim();
    return trimmed.length > 0 ? path.resolve(trimmed) : undefined;
  }

  const fromEnv = env.PERCA_WEB_DIST_DIR?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(moduleDir, "../../../web/dist"),
    path.resolve(cwd, "apps/web/dist"),
  ];

  for (const candidate of candidates) {
    try {
      const indexFile = path.join(candidate, "index.html");
      if (fs.statSync(indexFile).isFile()) {
        assertImmutableStaticTree(fs.realpathSync(candidate));
        return candidate;
      }
    } catch {
      // Candidate does not exist or is a writable local dev build; skip auto-mount.
    }
  }

  return undefined;
}
