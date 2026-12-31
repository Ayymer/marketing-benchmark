import type { SafeFetchPort } from "@perca/core";
import type { SafeFetchOptions } from "@perca/core/net";
import {
  executePaidRunJob,
  type PaidBossProducer,
  type PaidExecutionHooks,
  type TregPaidJobPayload,
  type TregPaidTransport,
  type TregPriceFetcher,
} from "@perca/core/paid";
import type { VaultKeyProviderOptions } from "@perca/core/vault";
import type pg from "pg";
import type PgBoss from "pg-boss";
import { sanitizeWorkerError } from "../queues.js";

export interface TregPaidHandlerDeps {
  pool: pg.Pool;
  boss: PaidBossProducer;
  notifyChannel?: string;
  transport?: TregPaidTransport;
  safeFetch?: SafeFetchPort;
  fetchOptions?: SafeFetchOptions;
  priceFetcher?: TregPriceFetcher;
  vaultOptions?: VaultKeyProviderOptions;
  verifyRuntimePrice?: boolean;
  leaseMs?: number;
  cacheTtlMs?: number;
  httpTimeoutMs?: number;
  now?: () => Date;
  hooks?: PaidExecutionHooks;
}

export interface TregPaidHandlerContext {
  job: PgBoss.JobWithMetadata<TregPaidJobPayload>;
  signal: AbortSignal;
}

/**
 * Serialized worker handler for `treg.execute-paid` (`workers: 1`, **HARD ZERO**
 * `retryLimit: 0`).
 *
 * ### Craft ADR Carry-Over — Treg Provider-Side Idempotency Semantics
 * Before enabling live paid cutover (or ever considering non-zero retries):
 * 1. **Unverified Provider Idempotency TTL & Billing Semantics:** Every outbound
 *    Treg request carries a deterministic `Idempotency-Key` derived from
 *    `(workspaceId, operationKey)`, but upstream provider-side retention windows
 *    and whether replayed keys return cached responses at `$0.00` without
 *    double-billing are NOT contractually verified across all Treg endpoints
 *    (Meta, Google, TikTok, LinkedIn).
 * 2. **Hard-Zero Auto-Retry Policy:** Consequently, `treg.execute-paid` MUST
 *    remain pinned at `retryLimit: 0` with `retryBackoff: false`. Once an
 *    attempt commits `status = 'dispatching'` (`dispatched_at = NOW()`), any
 *    worker crash, timeout (`AbortSignal`), 5xx, network drop, or missing
 *    confirmed billing header transitions the attempt and `paid_operations` row
 *    to `uncertain` (`actual_cost_usd = NULL`), blocking auto-reclaim until an
 *    explicit workspace `owner` reconciliation (`resolveUncertainPaidAttempt`).
 * 3. **Pre-Cutover Verification Checklist:** Prior to live paid cutover, verify
 *    Treg's documented `Idempotency-Key` retention duration (must exceed the
 *    5-minute attempt lease), confirm zero-charge replay behavior with Treg
 *    support/contract, and keep `retryLimit: 0` unless an ADR explicitly
 *    ratifies verified replay guarantees.
 */
export function createTregPaidHandler(deps: TregPaidHandlerDeps) {
  return async function handleTregPaidJob({
    job,
    signal,
  }: TregPaidHandlerContext) {
    try {
      return await executePaidRunJob(deps.pool, job.data, {
        boss: deps.boss,
        expectedJobId: job.id,
        signal,
        notifyChannel: deps.notifyChannel,
        transport: deps.transport,
        safeFetch: deps.safeFetch,
        fetchOptions: deps.fetchOptions,
        priceFetcher: deps.priceFetcher,
        vaultOptions: deps.vaultOptions,
        verifyRuntimePrice: deps.verifyRuntimePrice,
        leaseMs: deps.leaseMs,
        cacheTtlMs: deps.cacheTtlMs,
        httpTimeoutMs: deps.httpTimeoutMs,
        now: deps.now,
        hooks: deps.hooks,
      });
    } catch (err) {
      throw sanitizeWorkerError(err);
    }
  };
}
