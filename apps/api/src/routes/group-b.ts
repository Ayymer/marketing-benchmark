import type {
  MediaCachePort,
  SafeFetchPort,
  TregPaidTransport,
  UrlValidatorPort,
  VaultKeyProviderOptions,
} from "@perca/core";
import type { AppDb } from "@perca/core/db";
import { Hono } from "hono";
import type { AppEnv } from "../http/context.js";
import { createAgentRouter } from "./agent.js";
import { createBrandingRouter } from "./branding.js";
import { createCampaignsRouter } from "./campaigns.js";
import { createFeedFlowsRouter } from "./feed-flows.js";
import { createLibrariesRouter } from "./libraries.js";
import { createOffersRouter } from "./offers.js";
import { createSwipeBoardsRouter } from "./swipe-boards.js";
import { createTarifsRouter } from "./tarifs.js";

export interface GroupBRouteDeps {
  getDb: () => AppDb;
  mediaCache?: MediaCachePort;
  vaultOptions?: VaultKeyProviderOptions;
  safeFetch?: SafeFetchPort;
  urlValidator?: UrlValidatorPort;
  tregTransport?: TregPaidTransport;
}

/**
 * Composes all 8 Group B Hono routers (66 legacy handlers + new
 * `GET /api/agent/projects/:id/brands/:brandId/libraries/:library`) while
 * preserving full chained Hono RPC return types.
 */
export function createGroupBRouter(deps: GroupBRouteDeps) {
  return new Hono<AppEnv>()
    .route("/", createBrandingRouter(deps))
    .route("/", createCampaignsRouter(deps))
    .route("/", createOffersRouter(deps))
    .route("/", createLibrariesRouter(deps))
    .route("/", createFeedFlowsRouter(deps))
    .route("/", createSwipeBoardsRouter(deps))
    .route("/", createTarifsRouter(deps))
    .route("/", createAgentRouter(deps));
}

export type GroupBRouterType = ReturnType<typeof createGroupBRouter>;
