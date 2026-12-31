import type { SafeFetchPort, UrlValidatorPort } from "@perca/core";
import type { AppDb } from "@perca/core/db";
import type { MediaCacheRuntimeDeps } from "@perca/core/media";
import type {
  PaidBossProducer,
  TregPaidTransport,
  TregPriceFetcher,
} from "@perca/core/paid";
import type { StorageProvider } from "@perca/core/storage";
import type { VaultKeyProviderOptions } from "@perca/core/vault";
import { Hono } from "hono";
import type pg from "pg";
import type { AppEnv } from "../http/context.js";
import { createCapturesRouter } from "./captures.js";
import { createFoldersRouter } from "./folders.js";
import { createMediaRouter, type EnqueueMediaCacheInput } from "./media.js";
import { createPresetsRouter } from "./presets.js";
import { createProjectsRouter } from "./projects.js";
import {
  createRunsRouter,
  type Layer1RunEnqueueInput,
  type Layer1SyncOutcome,
} from "./runs.js";
import { createTregRouter } from "./treg.js";
import { createVaultRouter } from "./vault.js";

export interface GroupARouteDeps {
  getDb: () => AppDb;
  getPool?: () => pg.Pool;
  storage?: StorageProvider;
  mediaCache?: MediaCacheRuntimeDeps;
  vaultOptions?: VaultKeyProviderOptions;
  tregTransport?: TregPaidTransport;
  safeFetch?: SafeFetchPort;
  urlValidator?: UrlValidatorPort;
  boss?: PaidBossProducer;
  /** Optional explicit pg-boss schema name (validated via `assertPgIdentifier`). */
  pgBossSchema?: string;
  /** Optional Postgres `NOTIFY` channel for compact run events. */
  notifyChannel?: string;
  enqueueLayer1Run?: (
    input: Layer1RunEnqueueInput,
  ) => Promise<string> | Promise<void>;
  runLayer1Sync?: (
    input: Layer1RunEnqueueInput,
  ) => Promise<Layer1SyncOutcome> | Promise<void>;
  enqueueMediaCache?: (
    input: EnqueueMediaCacheInput,
  ) => Promise<{ jobId: string } | string>;
  /** Optional custom price fetcher for offline deterministic Treg quote/execute tests. */
  priceFetcher?: TregPriceFetcher;
  /** Optional clock override for deterministic Treg TTL/lease tests. */
  now?: () => Date;
}

/**
 * Chains all 8 Group A Hono routers (33 legacy HTTP handlers + owner Treg
 * reconcile endpoint) while preserving full Hono inferred route types.
 */
export function createGroupARouter(deps: GroupARouteDeps) {
  const storage = deps.storage ?? deps.mediaCache?.storage;

  return new Hono<AppEnv>()
    .route("/api/presets", createPresetsRouter())
    .route(
      "/api/folders",
      createFoldersRouter({
        getDb: deps.getDb,
      }),
    )
    .route(
      "/api/projects",
      createProjectsRouter({
        getDb: deps.getDb,
        vaultOptions: deps.vaultOptions,
        urlValidator: deps.urlValidator,
      }),
    )
    .route(
      "/api",
      createRunsRouter({
        getDb: deps.getDb,
        notifyChannel: deps.notifyChannel,
        enqueueLayer1Run: deps.enqueueLayer1Run,
        runLayer1Sync: deps.runLayer1Sync,
      }),
    )
    .route(
      "/api",
      createTregRouter({
        getDb: deps.getDb,
        getPool: deps.getPool,
        vaultOptions: deps.vaultOptions,
        tregTransport: deps.tregTransport,
        safeFetch: deps.safeFetch,
        priceFetcher: deps.priceFetcher,
        boss: deps.boss,
        pgBossSchema: deps.pgBossSchema,
        notifyChannel: deps.notifyChannel,
        now: deps.now,
      }),
    )
    .route(
      "/api",
      createMediaRouter({
        getDb: deps.getDb,
        storage,
        mediaCache: deps.mediaCache,
        safeFetch: deps.safeFetch,
        enqueueMediaCache: deps.enqueueMediaCache,
      }),
    )
    .route(
      "/api",
      createCapturesRouter({
        getDb: deps.getDb,
        storage,
      }),
    )
    .route(
      "/api/settings/vault",
      createVaultRouter({
        getDb: deps.getDb,
        vaultOptions: deps.vaultOptions,
      }),
    );
}

export type GroupARouter = ReturnType<typeof createGroupARouter>;

export {
  type CapturesRouteDeps,
  createCapturesRouter,
  MAX_CAPTURE_MULTIPART_ENVELOPE_BYTES,
} from "./captures.js";
export { createFoldersRouter, type FoldersRouteDeps } from "./folders.js";
export {
  createMediaRouter,
  type EnqueueMediaCacheInput,
  type MediaRouteDeps,
} from "./media.js";
export { createPresetsRouter } from "./presets.js";
export { createProjectsRouter, type ProjectsRouteDeps } from "./projects.js";
export {
  createRunsRouter,
  type Layer1RunEnqueueInput,
  type Layer1SyncOutcome,
  type RunsRouteDeps,
} from "./runs.js";
export { createTregRouter, type TregRouteDeps } from "./treg.js";
export { createVaultRouter, type VaultRouteDeps } from "./vault.js";
