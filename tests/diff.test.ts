import { describe, expect, it } from "vitest";
import {
  compareCapabilityObservations,
  compareHomepageMessaging,
} from "@/lib/diff/engine";
import type {
  HomepageMessagingValue,
  ObservationRecord,
  PaidAdsValue,
  RunInputsSnapshot,
} from "@/lib/types";

function makeMessagingObs(
  overrides: Partial<ObservationRecord<HomepageMessagingValue>> = {},
  valueOverrides: Partial<HomepageMessagingValue> = {}
): ObservationRecord<HomepageMessagingValue> {
  return {
    id: "obs-1",
    runId: "run-1",
    brandId: "brand-1",
    capability: "homepage_messaging",
    provider: "direct_public_html",
    endpoint: "GET https://{domain}/",
    schemaVersion: "1.0.0",
    status: "ok",
    latencyMs: 120,
    cached: false,
    costUsd: 0,
    evidence: { sourceUrl: "https://acme.fr/", finalUrl: "https://acme.fr/", httpStatus: 200 },
    typedValue: {
      sourceUrl: "https://acme.fr/",
      finalUrl: "https://acme.fr/",
      httpStatus: 200,
      title: "Acme Bank",
      metaDescription: "Compte gratuit",
      h1Claims: ["La banque la moins chère"],
      h2Claims: ["Carte gratuite"],
      topCtas: [{ text: "Ouvrir un compte", href: "https://acme.fr/open" }],
      promoSnippets: ["Jusqu'à 100 € offerts"],
      contentHash: "abc",
      capturedAt: "2026-12-21T10:00:00.000Z",
      ...valueOverrides,
    },
    warnings: [],
    links: [{ label: "Homepage", url: "https://acme.fr/" }],
    error: null,
    fetchedAt: "2026-12-21T10:00:00.000Z",
    ...overrides,
  };
}

describe("Equivalent-only diff engine", () => {
  it("reports genuine added/removed claims and promo changes when both captures succeeded", () => {
    const before = makeMessagingObs();
    const after = makeMessagingObs(
      { id: "obs-2", runId: "run-2", fetchedAt: "2026-12-28T10:00:00.000Z" },
      {
        h1Claims: ["La banque n°1 en France"],
        promoSnippets: ["Jusqu'à 150 € offerts"],
        capturedAt: "2026-12-28T10:00:00.000Z",
      }
    );

    const diff = compareHomepageMessaging({
      brandId: "brand-1",
      brandName: "Acme",
      domain: "acme.fr",
      before,
      after,
    });

    expect(diff.comparisonStatus).toBe("changed");
    expect(diff.h1Claims?.added).toEqual(["La banque n°1 en France"]);
    expect(diff.h1Claims?.removed).toEqual(["La banque la moins chère"]);
    expect(diff.promoSnippets?.added).toEqual(["Jusqu'à 150 € offerts"]);
    expect(diff.promoSnippets?.removed).toEqual(["Jusqu'à 100 € offerts"]);
    expect(diff.afterMeta.finalUrl).toBe("https://acme.fr/");
  });

  it("NEVER flags removals when the second run is blocked (HTTP 403 WAF) or errors/times out", () => {
    const before = makeMessagingObs();
    const blockedAfter = makeMessagingObs(
      { status: "blocked" },
      { httpStatus: 403, h1Claims: [], promoSnippets: [], topCtas: [] }
    );

    const diffBlocked = compareHomepageMessaging({
      brandId: "brand-1",
      brandName: "Revolut",
      domain: "revolut.com",
      before,
      after: blockedAfter,
    });
    expect(diffBlocked.comparisonStatus).toBe("incomparable");
    expect(diffBlocked.h1Claims).toBeNull();
    expect(diffBlocked.promoSnippets).toBeNull();

    const capDiffTimeout = compareCapabilityObservations({
      brandId: "brand-1",
      capability: "homepage_messaging",
      before: before as unknown as ObservationRecord,
      after: makeMessagingObs({ status: "error" }) as unknown as ObservationRecord,
    });
    expect(capDiffTimeout.comparisonStatus).toBe("incomparable");
    expect(capDiffTimeout.removed).toEqual([]);
  });

  it("NEVER flags removals when a pinned identity override changes between runs", () => {
    const snap1: RunInputsSnapshot = {
      projectId: "p1",
      projectName: "Test",
      country: "FR",
      capturedAt: "2026-12-21T10:00:00.000Z",
      brands: [
        {
          id: "brand-1",
          domain: "fortuneo.fr",
          name: "Fortuneo",
          aliases: [],
          overrides: { legalEntityId: "111111111" },
        },
      ],
    };
    const snap2: RunInputsSnapshot = {
      ...snap1,
      capturedAt: "2026-12-28T10:00:00.000Z",
      brands: [
        {
          ...snap1.brands[0],
          overrides: { legalEntityId: "384288890" },
        },
      ],
    };

    const beforeObs: ObservationRecord = {
      ...makeMessagingObs(),
      capability: "company_identity",
      typedValue: { siren: "111111111" },
    };
    const afterObs: ObservationRecord = {
      ...makeMessagingObs(),
      capability: "company_identity",
      typedValue: { siren: "384288890" },
    };

    const res = compareCapabilityObservations({
      brandId: "brand-1",
      capability: "company_identity",
      before: beforeObs,
      after: afterObs,
      beforeSnapshot: snap1,
      afterSnapshot: snap2,
    });

    expect(res.comparisonStatus).toBe("incomparable");
    expect(res.incomparableReason).toContain("Pinned SIREN");
    expect(res.removed).toEqual([]);
  });

  it("NEVER flags removed ads when an ad snapshot page is truncated (has nextCursor/truncated)", () => {
    const makeAdsObs = (
      truncated: boolean,
      ids: string[]
    ): ObservationRecord<PaidAdsValue> => ({
      id: "ads-1",
      runId: "run-ads",
      brandId: "brand-1",
      capability: "paid_ads",
      provider: "treg_meta_ads",
      endpoint: "virloai.meta-ads.library.advertiser",
      schemaVersion: "1.0.0",
      status: "ok",
      latencyMs: 300,
      cached: false,
      costUsd: 0.01,
      evidence: {},
      typedValue: {
        mode: "advertiser_snapshot",
        country: "FR",
        metaPageId: "12345",
        activeAdCount: 50,
        adsReturned: ids.length,
        truncated,
        nextCursor: truncated ? "cursor_page_2" : null,
        sampleAds: ids.map((id) => ({ adArchiveId: id })),
      },
      warnings: [],
      links: [],
      error: null,
      fetchedAt: "2026-12-28T10:00:00.000Z",
    });

    const diffTruncated = compareCapabilityObservations({
      brandId: "brand-1",
      capability: "paid_ads",
      before: makeAdsObs(true, ["ad-1", "ad-2"]) as unknown as ObservationRecord,
      after: makeAdsObs(true, ["ad-1"]) as unknown as ObservationRecord,
    });

    expect(diffTruncated.comparisonStatus).toBe("incomparable");
    expect(diffTruncated.incomparableReason).toContain("Truncated");
    expect(diffTruncated.removed).toEqual([]);
  });
});
