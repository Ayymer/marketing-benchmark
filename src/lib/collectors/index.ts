import crypto from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { getDb, type AppDb } from "@/db";
import { observations, projectBrands, projects, runs } from "@/db/schema";
import { safeFetch, type SafeFetchOptions } from "../net/safe-fetch";
import { safeJsonParse } from "../utils";
import type {
  BrandInput,
  BrandOverrides,
  CollectorOutput,
  ConnectorAdapter,
  RunInputsSnapshot,
  RunProgress,
} from "../types";
import {
  homepageMessagingAdapter,
  resolveBrandEntryUrl,
} from "./homepage-messaging";
import { companyIdentityAdapter } from "./company-identity";
import { commsMarTechAdapter } from "./comms-martech";
import { mobileAppAdapter } from "./mobile-app";
import { offersPricingAdapter } from "./offers-pricing";
import { paidAdsDsaAdapter } from "./paid-ads-dsa";

export const LAYER1_ADAPTERS: ConnectorAdapter<unknown>[] = [
  homepageMessagingAdapter as ConnectorAdapter<unknown>,
  companyIdentityAdapter as ConnectorAdapter<unknown>,
  commsMarTechAdapter as ConnectorAdapter<unknown>,
  mobileAppAdapter as ConnectorAdapter<unknown>,
  offersPricingAdapter as ConnectorAdapter<unknown>,
  paidAdsDsaAdapter as ConnectorAdapter<unknown>,
];

export async function createQueuedLayer1Run(
  projectId: string,
  db: AppDb = getDb()
): Promise<{ runId: string; snapshot: RunInputsSnapshot; brands: BrandInput[] }> {
  const projectRows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  const project = projectRows[0];
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }

  const brandRows = await db
    .select()
    .from(projectBrands)
    .where(eq(projectBrands.projectId, projectId));
  brandRows.sort((a, b) => a.position - b.position);

  const brands: BrandInput[] = brandRows.map((b) => ({
    id: b.id,
    domain: b.domain,
    name: b.name,
    position: b.position,
    aliases: safeJsonParse<string[]>(b.aliasesJson, []),
    overrides: safeJsonParse<BrandOverrides>(b.overridesJson, {}),
  }));

  const now = new Date().toISOString();
  const snapshot: RunInputsSnapshot = {
    projectId: project.id,
    projectName: project.name,
    country: project.country,
    capturedAt: now,
    brands: brands.map((b) => ({
      id: b.id,
      domain: b.domain,
      name: b.name,
      aliases: b.aliases,
      overrides: b.overrides,
    })),
  };

  const runId = crypto.randomUUID();
  const initialProgress: RunProgress = {
    totalTasks: brands.length * LAYER1_ADAPTERS.length,
    completedTasks: 0,
    currentStep: "Queued",
  };

  await db.insert(runs).values({
    id: runId,
    projectId: project.id,
    status: "queued",
    layerScope: "layer1",
    inputsSnapshotJson: JSON.stringify(snapshot),
    quotedCostUsd: 0,
    actualCostUsd: 0,
    costStatus: "free",
    progressJson: JSON.stringify(initialProgress),
    startedAt: now,
    updatedAt: now,
    dispatchedAt: null,
    completedAt: null,
  });

  return { runId, snapshot, brands };
}

export async function persistObservation(
  runId: string,
  brandId: string,
  output: CollectorOutput<unknown>,
  db: AppDb = getDb()
): Promise<string> {
  const id = crypto.randomUUID();
  await db.insert(observations).values({
    id,
    runId,
    brandId,
    capability: output.capability,
    provider: output.provider,
    endpoint: output.endpoint,
    schemaVersion: output.schemaVersion,
    status: output.status,
    latencyMs: Math.round(output.latencyMs),
    cached: Boolean(output.cached),
    costUsd: output.costUsd ?? 0,
    evidenceJson: JSON.stringify(output.evidence ?? {}),
    typedValueJson: JSON.stringify(output.typedValue ?? {}),
    warningsJson: JSON.stringify(output.warnings ?? []),
    linksJson: JSON.stringify(output.links ?? []),
    errorJson: output.error ? JSON.stringify(output.error) : null,
    fetchedAt: output.fetchedAt,
  });
  return id;
}

/**
 * Guarded run-state transition helper:
 * Terminal runs (`completed` | `failed`) can NEVER transition back to `running`.
 */
async function guardedTransitionRun(
  db: AppDb,
  runId: string,
  nextStatus: "running" | "completed" | "failed",
  progress: RunProgress
): Promise<boolean> {
  const now = new Date().toISOString();
  const updated = await db
    .update(runs)
    .set({
      status: nextStatus,
      progressJson: JSON.stringify(progress),
      updatedAt: now,
      ...(nextStatus === "completed" || nextStatus === "failed"
        ? { completedAt: now }
        : {}),
    })
    .where(and(eq(runs.id, runId), inArray(runs.status, ["queued", "running"])))
    .returning({ id: runs.id });

  return updated.length > 0;
}

export async function executeLayer1Run(
  runId: string,
  snapshot: RunInputsSnapshot,
  brands: BrandInput[],
  options: { db?: AppDb; fetchOptions?: SafeFetchOptions } = {}
): Promise<{ status: "completed" | "failed" }> {
  const db = options.db || getDb();
  const totalTasks = brands.length * LAYER1_ADAPTERS.length;
  let completedTasks = 0;

  const updateProgress = async (currentBrand?: string, currentStep?: string) => {
    await guardedTransitionRun(db, runId, "running", {
      totalTasks,
      completedTasks,
      currentBrand,
      currentStep,
    });
  };

  try {
    const started = await guardedTransitionRun(db, runId, "running", {
      totalTasks,
      completedTasks,
      currentStep: "Starting Layer 1 collectors",
    });
    if (!started) {
      const existing = await db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.id, runId))
        .limit(1);
      return {
        status: existing[0]?.status === "completed" ? "completed" : "failed",
      };
    }

    for (const brand of brands) {
      const entryUrl = resolveBrandEntryUrl(brand);
      await updateProgress(brand.name, `Fetching website for ${brand.name}`);
      const homepageRes = await safeFetch(entryUrl, {
        timeoutMs: 10000,
        maxBytes: 400_000,
        ...(options.fetchOptions || {}),
      });

      const sharedContext = {
        country: snapshot.country,
        shared: {
          homepageRes,
          homepageSourceUrl: entryUrl,
          fetchOptions: options.fetchOptions,
        },
      };

      await Promise.all(
        LAYER1_ADAPTERS.map(async (adapter) => {
          try {
            const output = await adapter.collect(brand, sharedContext);
            await persistObservation(runId, brand.id, output, db);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await persistObservation(
              runId,
              brand.id,
              {
                capability: adapter.capability,
                provider: adapter.provider,
                endpoint: adapter.endpoint,
                schemaVersion: adapter.schemaVersion,
                status: "error",
                latencyMs: 0,
                evidence: { capturedAt: new Date().toISOString() },
                typedValue: {},
                warnings: [`Collector crashed safely: ${msg}`],
                links: [],
                error: { code: "ADAPTER_EXCEPTION", message: msg },
                fetchedAt: new Date().toISOString(),
              },
              db
            );
          } finally {
            completedTasks++;
            await updateProgress(brand.name, `${adapter.capability} complete`);
          }
        })
      );
    }

    await guardedTransitionRun(db, runId, "completed", {
      totalTasks,
      completedTasks: totalTasks,
      currentStep: "Completed",
    });

    const finalRows = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1);
    return { status: finalRows[0]?.status === "completed" ? "completed" : "failed" };
  } catch (err) {
    await guardedTransitionRun(db, runId, "failed", {
      totalTasks,
      completedTasks,
      currentStep: err instanceof Error ? err.message : "Run failed",
    });
    return { status: "failed" };
  }
}
