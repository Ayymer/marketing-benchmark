import path from "node:path";
import {
  createLocalStorageProvider,
  createS3StorageConfigFromEnv,
  createS3StorageProvider,
  type StorageProvider,
} from "@perca/core/storage";

export interface ResolveRuntimeStorageOptions {
  /** Environment map to read storage configuration from (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Base working directory for the default local storage fallback (`data/storage`). */
  cwd?: string;
}

/**
 * Resolves the shared `StorageProvider` used identically by `@perca/api` and its
 * background `worker` process:
 * - If `S3_BUCKET` is non-empty, builds an `S3StorageProvider` from `S3_BUCKET`,
 *   `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
 *   `S3_FORCE_PATH_STYLE`, and `S3_KEY_PREFIX`.
 * - Otherwise, falls back to `LocalStorageProvider` rooted at `PERCA_STORAGE_DIR`
 *   (or `<cwd>/data/storage` when unset).
 */
export function resolveRuntimeStorage(
  options: ResolveRuntimeStorageOptions = {},
): StorageProvider {
  const env = options.env ?? process.env;
  const hasS3Bucket = Boolean(env.S3_BUCKET?.trim());
  if (hasS3Bucket) {
    const config = createS3StorageConfigFromEnv(env);
    return createS3StorageProvider(config);
  }
  const cwd = options.cwd ?? process.cwd();
  const rootDir =
    env.PERCA_STORAGE_DIR?.trim() || path.resolve(cwd, "data/storage");
  return createLocalStorageProvider({ rootDir });
}
