import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function resolveCanonicalPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Determines whether the current ES module (`metaUrl`) is being executed
 * directly as the Node entrypoint (`process.argv[1]`), canonicalizing symlinks
 * via `fs.realpathSync` with a safe `path.resolve` fallback.
 */
export function isDirectExecution(
  metaUrl: string,
  entryArg: string | undefined = process.argv[1],
): boolean {
  if (!entryArg) return false;
  try {
    const selfPath = fileURLToPath(metaUrl);
    return resolveCanonicalPath(entryArg) === resolveCanonicalPath(selfPath);
  } catch {
    return false;
  }
}
