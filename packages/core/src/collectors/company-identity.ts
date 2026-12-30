import type { BrandInput, CompanyIdentityValue } from "../shared/types.js";
import {
  type CollectorOutput,
  type ConnectorAdapter,
  type ConnectorContext,
  collectorSafeFetch,
  resolveContextSignal,
  sanitizeCollectorText,
  throwIfAborted,
} from "./homepage-messaging.js";

const ENDPOINT = "https://recherche-entreprises.api.gouv.fr/search";

export interface FrRegistryItem {
  siren?: string;
  nom_complet?: string;
  nom_raison_sociale?: string;
  etat_administratif?: string;
  nature_juridique?: string;
  activite_principale?: string;
  section_activite_principale?: string;
  categorie_entreprise?: string;
  tranche_effectif_salarie?: string;
  annee_tranche_effectif_salarie?: string;
  date_creation?: string;
  nombre_etablissements_ouverts?: number;
  siege?: {
    siret?: string;
    libelle_commune?: string;
    code_postal?: string;
  };
  finances?: Record<
    string,
    { ca?: number | null; resultat_net?: number | null }
  >;
}

/**
 * Legal categories starting with "9" are associations / works councils (CE/CSE) / syndicates.
 */
export function isNonCommercialEntity(item: FrRegistryItem): boolean {
  const nj = String(item.nature_juridique || "");
  const name = String(item.nom_complet || "").toUpperCase();
  return (
    nj.startsWith("9") ||
    /^(CE|CSE|COMITE\s+D.?ENTREPRISE|COMITE\s+SOCIAL)\b/.test(name)
  );
}

/**
 * Operating-entity scorer: ranks active commercial enterprises above works councils (CE/CSE),
 * associations, dissolved entities, and civil property holdings (SCI 65xx).
 */
export function scoreFrRegistryCandidate(
  item: FrRegistryItem,
  queries: string[],
): number {
  let score = 0;
  const fullName = String(item.nom_complet || "").toLowerCase();
  const legalName = String(item.nom_raison_sociale || "").toLowerCase();
  const nj = String(item.nature_juridique || "");

  if (item.etat_administratif === "A") score += 40;
  else score -= 40;

  if (!isNonCommercialEntity(item)) score += 30;
  else score -= 50;
  if (nj.startsWith("65")) score -= 25; // SCI / civil property holding

  const uniqueQueries = [
    ...new Set(
      queries
        .map((q) =>
          String(q || "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ];
  let bestNameScore = 0;
  for (const nq of uniqueQueries) {
    if (legalName === nq || fullName === nq)
      bestNameScore = Math.max(bestNameScore, 40);
    else if (fullName.includes(nq)) bestNameScore = Math.max(bestNameScore, 25);
  }
  score += bestNameScore;

  if (item.categorie_entreprise === "GE") score += 20;
  else if (item.categorie_entreprise === "ETI") score += 15;
  else if (item.categorie_entreprise === "PME") score += 8;
  if (item.tranche_effectif_salarie && item.tranche_effectif_salarie !== "NN") {
    score += 15;
  }
  if (item.finances && Object.keys(item.finances).length > 0) score += 10;
  if ((item.nombre_etablissements_ouverts || 0) > 1) score += 8;

  return score;
}

function summarizeEntity(
  item: FrRegistryItem,
): NonNullable<CompanyIdentityValue["match"]> {
  const financeYears = item.finances
    ? Object.keys(item.finances).sort().reverse()
    : [];
  const latestYear = financeYears[0] || null;
  const latestFinance = latestYear ? item.finances?.[latestYear] : null;

  return {
    siren: item.siren || null,
    siretSiege: item.siege?.siret || null,
    legalName: item.nom_raison_sociale || null,
    fullName: item.nom_complet || null,
    active: item.etat_administratif === "A",
    legalFormCode: item.nature_juridique || null,
    nafCode: item.activite_principale || null,
    section: item.section_activite_principale || null,
    category: item.categorie_entreprise || null,
    headcountBracket: item.tranche_effectif_salarie || null,
    headcountYear: item.annee_tranche_effectif_salarie || null,
    createdAt: item.date_creation || null,
    openEstablishments: item.nombre_etablissements_ouverts ?? null,
    hqCity: item.siege?.libelle_commune || null,
    hqPostalCode: item.siege?.code_postal || null,
    latestFinanceYear: latestYear,
    latestRevenueEur: latestFinance?.ca ?? null,
    latestNetIncomeEur: latestFinance?.resultat_net ?? null,
  };
}

function detectParentEntityNote(
  brand: BrandInput,
  entity: NonNullable<CompanyIdentityValue["match"]>,
): string | null {
  const apex = (brand.domain.split(".")[0] || "").toLowerCase();
  const brandLower = brand.name.toLowerCase();
  const legalLower = String(
    entity.fullName || entity.legalName || "",
  ).toLowerCase();
  if (
    legalLower &&
    !legalLower.includes(apex) &&
    !legalLower.includes(brandLower)
  ) {
    return `Operating under parent/legal entity "${entity.fullName || entity.legalName}" (brand "${brand.name}" is a trade name).`;
  }
  return null;
}

export const companyIdentityAdapter: ConnectorAdapter<CompanyIdentityValue> = {
  id: "fr_company_registry",
  capability: "company_identity",
  provider: "gouv_fr_recherche_entreprises",
  endpoint: ENDPOINT,
  schemaVersion: "1.0.0",
  layer: 1,

  async collect(
    brand: BrandInput,
    context: ConnectorContext,
  ): Promise<CollectorOutput<CompanyIdentityValue>> {
    const t0 = performance.now();
    const signal = resolveContextSignal(context);
    throwIfAborted(signal);

    const fetchedAt = new Date().toISOString();
    const country = (context.country || "FR").toUpperCase();
    const pinnedSiren =
      brand.overrides?.legalEntityId?.replace(/\s+/g, "") || null;

    if (country !== "FR" && !pinnedSiren) {
      return {
        capability: "company_identity",
        provider: this.provider,
        endpoint: this.endpoint,
        schemaVersion: this.schemaVersion,
        status: "unavailable",
        latencyMs: Math.round(performance.now() - t0),
        evidence: {
          sourceUrl: ENDPOINT,
          capturedAt: fetchedAt,
          notes: [`Skipped for country=${country}`],
        },
        typedValue: {
          country,
          query: brand.name,
          pinnedSiren: null,
          usedFallbackAlias: false,
          matchConfidence: "none",
          parentEntityNote: null,
          match: null,
          candidates: [],
        },
        warnings: [
          `French company registry only applies to FR scope (project country is ${country}).`,
        ],
        links: [],
        error: null,
        fetchedAt,
      };
    }

    // 1. Pinned SIREN override takes strict precedence (requires exact 9-digit SIREN equality)
    if (pinnedSiren) {
      if (!/^\d{9}$/.test(pinnedSiren)) {
        const msg = `Invalid pinned SIREN "${pinnedSiren}": French SIREN must be exactly 9 digits.`;
        return {
          capability: "company_identity",
          provider: this.provider,
          endpoint: this.endpoint,
          schemaVersion: this.schemaVersion,
          status: "error",
          latencyMs: Math.round(performance.now() - t0),
          evidence: {
            sourceUrl: ENDPOINT,
            capturedAt: fetchedAt,
            method: "pinned_siren",
          },
          typedValue: {
            country,
            query: pinnedSiren,
            pinnedSiren,
            usedFallbackAlias: false,
            matchConfidence: "none",
            parentEntityNote: null,
            match: null,
            candidates: [],
          },
          warnings: [msg],
          links: [],
          error: { code: "INVALID_PINNED_SIREN", message: msg },
          fetchedAt,
        };
      }

      const pinUrl = `${ENDPOINT}?q=${encodeURIComponent(pinnedSiren)}&per_page=10`;
      const res = await collectorSafeFetch(pinUrl, context, {
        timeoutMs: 8_000,
      });
      if (res.error || !res.ok) {
        const safeErr = sanitizeCollectorText(
          res.error || `HTTP ${res.status}`,
        );
        return {
          capability: "company_identity",
          provider: this.provider,
          endpoint: this.endpoint,
          schemaVersion: this.schemaVersion,
          status: res.status === 429 ? "blocked" : "error",
          latencyMs: Math.round(res.latencyMs || performance.now() - t0),
          evidence: {
            sourceUrl: pinUrl,
            httpStatus: res.status,
            capturedAt: fetchedAt,
          },
          typedValue: {
            country,
            query: pinnedSiren,
            pinnedSiren,
            usedFallbackAlias: false,
            matchConfidence: "none",
            parentEntityNote: null,
            match: null,
            candidates: [],
          },
          warnings: [`Pinned SIREN lookup failed: ${safeErr}`],
          links: [
            {
              label: `Annuaire des Entreprises (${pinnedSiren})`,
              url: `https://annuaire-entreprises.data.gouv.fr/entreprise/${encodeURIComponent(pinnedSiren)}`,
            },
          ],
          error: {
            code: "REGISTRY_ERROR",
            message: safeErr,
          },
          fetchedAt,
        };
      }

      try {
        const payload = JSON.parse(res.text) as { results?: FrRegistryItem[] };
        const items = Array.isArray(payload.results) ? payload.results : [];
        const exact =
          items.find(
            (i) => String(i.siren || "").replace(/\s+/g, "") === pinnedSiren,
          ) || null;
        if (!exact) {
          const reason = `Pinned SIREN ${pinnedSiren} did not match any exact company in the French registry (returned ${items.length} unrelated result${items.length === 1 ? "" : "s"}).`;
          return {
            capability: "company_identity",
            provider: this.provider,
            endpoint: this.endpoint,
            schemaVersion: this.schemaVersion,
            status: "partial",
            latencyMs: Math.round(performance.now() - t0),
            evidence: {
              sourceUrl: pinUrl,
              httpStatus: res.status,
              capturedAt: fetchedAt,
              method: "pinned_siren",
            },
            typedValue: {
              country,
              query: pinnedSiren,
              pinnedSiren,
              usedFallbackAlias: false,
              matchConfidence: "none",
              parentEntityNote: null,
              match: null,
              candidates: items.slice(0, 3).map((item) => ({
                siren: item.siren || null,
                fullName: item.nom_complet || null,
                nafCode: item.activite_principale || null,
                legalFormCode: item.nature_juridique || null,
              })),
            },
            warnings: [reason],
            links: [
              {
                label: `Annuaire des Entreprises (${pinnedSiren})`,
                url: `https://annuaire-entreprises.data.gouv.fr/entreprise/${encodeURIComponent(pinnedSiren)}`,
              },
            ],
            error: null,
            fetchedAt,
          };
        }

        const entity = summarizeEntity(exact);
        const parentEntityNote = detectParentEntityNote(brand, entity);
        const warnings: string[] = [];
        if (parentEntityNote) warnings.push(parentEntityNote);
        if (entity.latestRevenueEur === null) {
          warnings.push(
            "Public revenue/net income not disclosed in open API (requires Pappers/INPI BYOK).",
          );
        }
        return {
          capability: "company_identity",
          provider: this.provider,
          endpoint: this.endpoint,
          schemaVersion: this.schemaVersion,
          status: "ok",
          latencyMs: Math.round(performance.now() - t0),
          evidence: {
            sourceUrl: pinUrl,
            httpStatus: res.status,
            capturedAt: fetchedAt,
            method: "pinned_siren",
          },
          typedValue: {
            country,
            query: pinnedSiren,
            pinnedSiren,
            usedFallbackAlias: false,
            matchConfidence: "pinned",
            parentEntityNote,
            match: entity,
            candidates: [],
          },
          warnings,
          links: [
            {
              label: `Annuaire des Entreprises (${entity.siren})`,
              url: `https://annuaire-entreprises.data.gouv.fr/entreprise/${encodeURIComponent(entity.siren || pinnedSiren)}`,
            },
          ],
          error: null,
          fetchedAt,
        };
      } catch (e) {
        return {
          capability: "company_identity",
          provider: this.provider,
          endpoint: this.endpoint,
          schemaVersion: this.schemaVersion,
          status: "error",
          latencyMs: Math.round(performance.now() - t0),
          evidence: {
            sourceUrl: pinUrl,
            httpStatus: res.status,
            capturedAt: fetchedAt,
          },
          typedValue: {
            country,
            query: pinnedSiren,
            pinnedSiren,
            usedFallbackAlias: false,
            matchConfidence: "none",
            parentEntityNote: null,
            match: null,
            candidates: [],
          },
          warnings: ["Invalid JSON returned from FR registry API."],
          links: [],
          error: { code: "INVALID_JSON", message: sanitizeCollectorText(e) },
          fetchedAt,
        };
      }
    }

    // 2. Standard name search + operating-entity scoring
    const primaryQuery = brand.name;
    const queryUrl = `${ENDPOINT}?q=${encodeURIComponent(primaryQuery)}&etat_administratif=A&per_page=5`;
    const res = await collectorSafeFetch(queryUrl, context, {
      timeoutMs: 8_000,
    });

    if (res.error || !res.ok) {
      const safeErr = sanitizeCollectorText(res.error || `HTTP ${res.status}`);
      return {
        capability: "company_identity",
        provider: this.provider,
        endpoint: this.endpoint,
        schemaVersion: this.schemaVersion,
        status: res.status === 429 ? "blocked" : "error",
        latencyMs: Math.round(res.latencyMs || performance.now() - t0),
        evidence: {
          sourceUrl: queryUrl,
          httpStatus: res.status,
          capturedAt: fetchedAt,
        },
        typedValue: {
          country,
          query: primaryQuery,
          pinnedSiren: null,
          usedFallbackAlias: false,
          matchConfidence: "none",
          parentEntityNote: null,
          match: null,
          candidates: [],
        },
        warnings: [`Registry request failed: ${safeErr}`],
        links: [
          {
            label: "Search Annuaire des Entreprises",
            url: `https://annuaire-entreprises.data.gouv.fr/rechercher?terme=${encodeURIComponent(primaryQuery)}`,
          },
        ],
        error: {
          code: res.status === 429 ? "RATE_LIMITED" : "REGISTRY_ERROR",
          message: safeErr,
        },
        fetchedAt,
      };
    }

    let payload: { results?: FrRegistryItem[]; total_results?: number };
    try {
      payload = JSON.parse(res.text) as {
        results?: FrRegistryItem[];
        total_results?: number;
      };
    } catch (e) {
      return {
        capability: "company_identity",
        provider: this.provider,
        endpoint: this.endpoint,
        schemaVersion: this.schemaVersion,
        status: "error",
        latencyMs: Math.round(performance.now() - t0),
        evidence: {
          sourceUrl: queryUrl,
          httpStatus: res.status,
          capturedAt: fetchedAt,
        },
        typedValue: {
          country,
          query: primaryQuery,
          pinnedSiren: null,
          usedFallbackAlias: false,
          matchConfidence: "none",
          parentEntityNote: null,
          match: null,
          candidates: [],
        },
        warnings: ["Invalid JSON from registry API"],
        links: [],
        error: { code: "INVALID_JSON", message: sanitizeCollectorText(e) },
        fetchedAt,
      };
    }

    const rawResults = Array.isArray(payload.results) ? payload.results : [];
    const apexToken = (brand.domain.split(".")[0] || "").toLowerCase();
    const searchTerms = [brand.name, apexToken, ...(brand.aliases || [])];
    const scored = rawResults
      .map((item) => ({
        item,
        score: scoreFrRegistryCandidate(item, searchTerms),
      }))
      .sort((a, b) => b.score - a.score);

    const warnings: string[] = [];
    let top = scored[0] || null;
    let usedFallbackAlias = false;

    const topNameNorm = String(top?.item?.nom_complet || "").toLowerCase();
    const topMatchesQuery = Boolean(
      top &&
        !isNonCommercialEntity(top.item) &&
        (topNameNorm.includes(apexToken) ||
          topNameNorm.includes(brand.name.toLowerCase()) ||
          (brand.aliases || []).some((a) =>
            topNameNorm.includes(a.toLowerCase()),
          )),
    );

    const firstAlias = brand.aliases?.[0];
    if (!topMatchesQuery && firstAlias) {
      const aliasUrl = `${ENDPOINT}?q=${encodeURIComponent(firstAlias)}&etat_administratif=A&per_page=3`;
      const aliasRes = await collectorSafeFetch(aliasUrl, context, {
        timeoutMs: 8_000,
      });
      if (aliasRes.ok) {
        try {
          const aliasJson = JSON.parse(aliasRes.text) as {
            results?: FrRegistryItem[];
          };
          const aliasScored = (aliasJson.results || [])
            .map((item) => ({
              item,
              score: scoreFrRegistryCandidate(item, searchTerms),
            }))
            .sort((a, b) => b.score - a.score);
          const bestAlias = aliasScored[0];
          if (bestAlias && !isNonCommercialEntity(bestAlias.item)) {
            top = bestAlias;
            usedFallbackAlias = true;
            warnings.push(
              `Primary brand name "${brand.name}" had no direct commercial FR match; matched via alias "${firstAlias}".`,
            );
          }
        } catch {
          // ignore parse failure on fallback
        }
      }
    }

    if (!top || (!topMatchesQuery && !usedFallbackAlias)) {
      const reason =
        rawResults.length === 0
          ? `No active French entity found for "${primaryQuery}".`
          : `Top candidate "${top?.item?.nom_complet || "n/a"}" does not confidently match commercial brand "${brand.name}". Use Pin SIREN in the Brand Dossier if this brand operates under a parent entity.`;
      warnings.push(reason);

      return {
        capability: "company_identity",
        provider: this.provider,
        endpoint: this.endpoint,
        schemaVersion: this.schemaVersion,
        status: "partial",
        latencyMs: Math.round(performance.now() - t0),
        evidence: {
          sourceUrl: queryUrl,
          httpStatus: res.status,
          capturedAt: fetchedAt,
          totalResults: payload.total_results ?? rawResults.length,
        },
        typedValue: {
          country,
          query: primaryQuery,
          pinnedSiren: null,
          usedFallbackAlias: false,
          matchConfidence: "low",
          parentEntityNote: null,
          match: null,
          candidates: scored.slice(0, 3).map((s) => ({
            siren: s.item.siren || null,
            fullName: s.item.nom_complet || null,
            nafCode: s.item.activite_principale || null,
            legalFormCode: s.item.nature_juridique || null,
            score: s.score,
          })),
        },
        warnings,
        links: [
          {
            label: "Search Annuaire des Entreprises",
            url: `https://annuaire-entreprises.data.gouv.fr/rechercher?terme=${encodeURIComponent(primaryQuery)}`,
          },
        ],
        error: null,
        fetchedAt,
      };
    }

    const entity = summarizeEntity(top.item);
    const parentEntityNote = detectParentEntityNote(brand, entity);
    if (parentEntityNote) warnings.push(parentEntityNote);
    if (entity.latestRevenueEur === null) {
      warnings.push(
        "Public revenue/net income not disclosed in open API (may require Pappers/INPI BYOK).",
      );
    }
    if (scored.length > 1) {
      warnings.push(
        `Multiple FR registry matches (${payload.total_results ?? scored.length}); selected SIREN ${entity.siren} (${entity.fullName}). You can pin an exact SIREN in the Brand Dossier.`,
      );
    }

    return {
      capability: "company_identity",
      provider: this.provider,
      endpoint: this.endpoint,
      schemaVersion: this.schemaVersion,
      status: "ok",
      latencyMs: Math.round(performance.now() - t0),
      evidence: {
        sourceUrl: queryUrl,
        httpStatus: res.status,
        capturedAt: fetchedAt,
        totalResults: payload.total_results ?? rawResults.length,
        usedFallbackAlias,
      },
      typedValue: {
        country,
        query: usedFallbackAlias && firstAlias ? firstAlias : primaryQuery,
        pinnedSiren: null,
        usedFallbackAlias,
        matchConfidence: usedFallbackAlias ? "medium" : "high",
        parentEntityNote,
        match: entity,
        candidates: scored.slice(1, 3).map((s) => ({
          siren: s.item.siren || null,
          fullName: s.item.nom_complet || null,
          nafCode: s.item.activite_principale || null,
          legalFormCode: s.item.nature_juridique || null,
          score: s.score,
        })),
      },
      warnings,
      links: [
        {
          label: `Annuaire des Entreprises (${entity.siren})`,
          url: `https://annuaire-entreprises.data.gouv.fr/entreprise/${entity.siren}`,
        },
      ],
      error: null,
      fetchedAt,
    };
  },
};
