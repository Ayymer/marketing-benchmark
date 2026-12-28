import { describe, expect, it, vi } from "vitest";
import {
  companyIdentityAdapter,
  scoreFrRegistryCandidate,
} from "@/lib/collectors/company-identity";
import {
  isActiveDkimTxtRecord,
  resolveTxtWithDohFallback,
  type DnsResolverDeps,
} from "@/lib/collectors/comms-martech";
import { matchItunesApp } from "@/lib/collectors/mobile-app";
import {
  extractHomepageMessaging,
  homepageMessagingAdapter,
} from "@/lib/collectors/homepage-messaging";
import type { BrandInput } from "@/lib/types";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

describe("Layer 1 collectors — normal & edge paths", () => {
  it("scores active FR commercial entity above works council (CE/CSE) and SCI", () => {
    const worksCouncil = {
      siren: "111111111",
      nom_complet: "CSE FORTUNEO",
      nom_raison_sociale: "CSE FORTUNEO",
      etat_administratif: "A",
      nature_juridique: "9220", // Association / CE
    };
    const sci = {
      siren: "222222222",
      nom_complet: "SCI FORTUNEO IMMOBILIER",
      nom_raison_sociale: "SCI FORTUNEO IMMOBILIER",
      etat_administratif: "A",
      nature_juridique: "6540", // SCI
    };
    const operatingBank = {
      siren: "384288890",
      nom_complet: "ARKEA DIRECT BANK (FORTUNEO)",
      nom_raison_sociale: "ARKEA DIRECT BANK",
      etat_administratif: "A",
      nature_juridique: "5710",
      categorie_entreprise: "ETI",
      tranche_effectif_salarie: "32",
      nombre_etablissements_ouverts: 3,
    };

    const queries = ["Fortuneo", "fortuneo", "Arkea Direct Bank"];
    const sBank = scoreFrRegistryCandidate(operatingBank, queries);
    const sSci = scoreFrRegistryCandidate(sci, queries);
    const sCse = scoreFrRegistryCandidate(worksCouncil, queries);

    expect(sBank).toBeGreaterThan(sSci);
    expect(sBank).toBeGreaterThan(sCse);
    expect(sCse).toBeLessThan(20);
  });

  it("supports Pin SIREN override and returns unavailable for non-FR scope", async () => {
    const brand: BrandInput = {
      id: "b1",
      domain: "example.com",
      name: "Example",
      position: 0,
      aliases: [],
      overrides: {},
    };

    const nonFr = await companyIdentityAdapter.collect(brand, { country: "US" });
    expect(nonFr.status).toBe("unavailable");

    const pinnedBrand: BrandInput = {
      ...brand,
      domain: "hellobank.fr",
      name: "Hello bank!",
      overrides: { legalEntityId: "662042449" },
    };

    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          results: [
            {
              siren: "662042449",
              nom_complet: "BNP PARIBAS",
              nom_raison_sociale: "BNP PARIBAS",
              etat_administratif: "A",
              nature_juridique: "5599",
              activite_principale: "64.19Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )
    );

    const pinnedRes = await companyIdentityAdapter.collect(pinnedBrand, {
      country: "FR",
      shared: {
        fetchOptions: {
          fetchImpl: mockFetch as unknown as typeof fetch,
          dnsLookup: publicLookup,
        },
      },
    });
    expect(pinnedRes.status).toBe("ok");
    expect(pinnedRes.typedValue.matchConfidence).toBe("pinned");
    expect(pinnedRes.typedValue.match?.siren).toBe("662042449");
    expect(pinnedRes.typedValue.parentEntityNote).toContain("BNP PARIBAS");
  });

  it("ignores RFC 7505 null DKIM records (`v=DKIM1; p=`) and accepts real DKIM keys", () => {
    expect(isActiveDkimTxtRecord("v=DKIM1; p=")).toBe(false);
    expect(isActiveDkimTxtRecord("v=DKIM1; p= ;")).toBe(false);
    expect(
      isActiveDkimTxtRecord("v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC8")
    ).toBe(true);
  });

  it("falls back to Cloudflare DoH when local UDP DNS TXT returns EREFUSED or ETIMEOUT", async () => {
    const failingDns: DnsResolverDeps = {
      resolveTxt: vi.fn(async () => {
        const err = new Error("queryTxt EREFUSED revolut.com") as NodeJS.ErrnoException;
        err.code = "EREFUSED";
        throw err;
      }),
      resolveMx: vi.fn(async () => []),
      resolveNs: vi.fn(async () => []),
      resolveCname: vi.fn(async () => []),
    };

    const mockDohFetch = vi.fn(async (input: string | URL | Request) => {
      expect(String(input)).toContain("https://cloudflare-dns.com/dns-query");
      return new Response(
        JSON.stringify({
          Status: 0,
          Answer: [
            { type: 16, data: '"v=spf1 include:_spf.google.com ~all"' },
            { type: 16, data: '"google-site-verification=abc123"' },
          ],
        }),
        { status: 200, headers: { "content-type": "application/dns-json" } }
      );
    });

    const result = await resolveTxtWithDohFallback("revolut.com", {
      dnsResolver: failingDns,
      fetchOptions: {
        fetchImpl: mockDohFetch as unknown as typeof fetch,
        dnsLookup: publicLookup,
      },
    });

    expect(result.ok).toBe(true);
    expect(result.usedDoh).toBe(true);
    expect(result.records).toContain("v=spf1 include:_spf.google.com ~all");
    expect(mockDohFetch).toHaveBeenCalledTimes(1);
  });

  it("guards against iTunes Search API false positives for generic domains like example.com", () => {
    const falsePositiveHit = matchItunesApp(
      [
        {
          trackId: 99999,
          trackName: "Random Study App",
          bundleId: "com.random.study",
          sellerName: "Random Dev LLC",
          sellerUrl: "https://randomdev.io",
          userRatingCount: 5,
        },
      ],
      { domain: "example.com", name: "Example", aliases: [] }
    );
    expect(falsePositiveHit).toBeNull();

    const verifiedHit = matchItunesApp(
      [
        {
          trackId: 365595620,
          trackName: "BoursoBank",
          bundleId: "com.boursorama.iphone",
          sellerName: "BoursoBank",
          sellerUrl: "https://www.boursobank.com",
          averageUserRating: 4.82,
          userRatingCount: 450000,
        },
      ],
      { domain: "boursobank.com", name: "BoursoBank", aliases: ["Boursorama"] }
    );
    expect(verifiedHit).not.toBeNull();
    expect(verifiedHit?.app.trackId).toBe(365595620);
  });

  it("extracts homepage H1/H2 claims, meta description, CTAs, and promo snippets, and degrades honestly on WAF 403", async () => {
    const html = `
      <!doctype html>
      <html lang="fr">
        <head>
          <title>Acme Bank — Banque en ligne 0€</title>
          <meta name="description" content="Ouvrez votre compte bancaire sans frais avec jusqu'à 150€ offerts." />
        </head>
        <body>
          <h1>La banque en ligne pensée pour votre quotidien</h1>
          <h2>Carte bancaire gratuite sans condition de revenus</h2>
          <p class="promo-banner">Offre de bienvenue : jusqu'à 150 € offerts pour toute première ouverture</p>
          <a href="/ouvrir-compte" class="btn-primary">Ouvrir un compte</a>
          <a href="/tarifs">Voir les tarifs</a>
        </body>
      </html>
    `;

    const extracted = extractHomepageMessaging(
      html,
      "https://acme.fr/",
      "https://www.acme.fr/",
      200,
      "2026-12-28T10:00:00.000Z"
    );
    expect(extracted.title).toContain("Acme Bank");
    expect(extracted.metaDescription).toContain("150€ offerts");
    expect(extracted.h1Claims).toContain("La banque en ligne pensée pour votre quotidien");
    expect(extracted.h2Claims).toContain("Carte bancaire gratuite sans condition de revenus");
    expect(extracted.topCtas.map((c) => c.text)).toContain("Ouvrir un compte");
    expect(extracted.promoSnippets.some((s) => s.includes("150 € offerts"))).toBe(true);
    expect(extracted.contentHash).toBeTruthy();

    // WAF 403 degradation check (e.g. revolut.com)
    const blockedFetch = vi.fn(async () =>
      new Response("<html><body>cf-mitigated challenge</body></html>", {
        status: 403,
        headers: { server: "cloudflare", "cf-mitigated": "challenge" },
      })
    );
    const blockedObs = await homepageMessagingAdapter.collect(
      {
        id: "b-rev",
        domain: "revolut.com",
        name: "Revolut",
        position: 0,
        aliases: [],
        overrides: {},
      },
      {
        country: "FR",
        shared: {
          fetchOptions: {
            fetchImpl: blockedFetch as unknown as typeof fetch,
            dnsLookup: publicLookup,
          },
        },
      }
    );
    expect(blockedObs.status).toBe("blocked");
    expect(blockedObs.evidence.wafSignals).toContain("Cloudflare Challenge");
    expect(blockedObs.typedValue.h1Claims).toEqual([]);
  });
});
