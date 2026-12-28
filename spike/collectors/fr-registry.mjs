/**
 * Collector 1: French Public Company Registry (recherche-entreprises.api.gouv.fr)
 * Zero-key open data API (DINUM / INSEE / RNE).
 *
 * Sector-agnostic behavior:
 * - Only queries when country === "FR" (otherwise returns status "unavailable").
 * - Ranks active commercial entities above works councils (CSE/CE) or dissolved entities.
 * - Surfaces disambiguation warnings when the brand is a trade name of a parent entity.
 */

import { safeFetch } from "../lib/http.mjs";
import { COLLECTOR_STATUS, makeCollectorResult } from "../lib/schema.mjs";

const ENDPOINT = "https://recherche-entreprises.api.gouv.fr/search";

// Legal categories starting with "9" are associations / works councils (CE/CSE) / syndicates.
function isNonCommercialEntity(item) {
  const nj = String(item.nature_juridique || "");
  const name = String(item.nom_complet || "").toUpperCase();
  return (
    nj.startsWith("9") ||
    /^(CE|CSE|COMITE\s+D.?ENTREPRISE|COMITE\s+SOCIAL)\b/.test(name)
  );
}

function scoreCandidate(item, queries) {
  let score = 0;
  const fullName = String(item.nom_complet || "").toLowerCase();
  const legalName = String(item.nom_raison_sociale || "").toLowerCase();
  const nj = String(item.nature_juridique || "");

  // Active entity strongly preferred
  if (item.etat_administratif === "A") score += 40;
  else score -= 40;

  // Commercial operating legal form preferred over associations/CE/CSE and real-estate SCIs (65xx)
  if (!isNonCommercialEntity(item)) score += 30;
  else score -= 50;
  if (nj.startsWith("65")) score -= 25; // SCI / civil property holding

  // Deduplicated name match strength
  const uniqueQueries = [...new Set(queries.map((q) => String(q || "").trim().toLowerCase()).filter(Boolean))];
  let bestNameScore = 0;
  for (const nq of uniqueQueries) {
    if (legalName === nq || fullName === nq) bestNameScore = Math.max(bestNameScore, 40);
    else if (fullName.includes(nq)) bestNameScore = Math.max(bestNameScore, 25);
  }
  score += bestNameScore;

  // Prefer operating enterprises with headcount, category (GE/ETI/PME), or disclosed finances
  if (item.categorie_entreprise === "GE") score += 20;
  else if (item.categorie_entreprise === "ETI") score += 15;
  else if (item.categorie_entreprise === "PME") score += 8;
  if (item.tranche_effectif_salarie && item.tranche_effectif_salarie !== "NN") score += 15;
  if (item.finances && Object.keys(item.finances).length > 0) score += 10;
  if ((item.nombre_etablissements_ouverts || 0) > 1) score += 8;

  return score;
}

function summarizeEntity(item) {
  const financeYears = item.finances ? Object.keys(item.finances).sort().reverse() : [];
  const latestYear = financeYears[0] || null;
  const latestFinance = latestYear ? item.finances[latestYear] : null;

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

export async function collectFrRegistry(brand, context) {
  const t0 = performance.now();
  const country = (context.country || "FR").toUpperCase();

  if (country !== "FR") {
    return makeCollectorResult({
      collectorId: "fr_company_registry",
      status: COLLECTOR_STATUS.UNAVAILABLE,
      latencyMs: performance.now() - t0,
      summary: `Skipped: French registry collector only applies to FR scope (got ${country}).`,
      data: { country, match: null },
      warnings: ["Configure a country-appropriate registry connector for non-FR scopes."],
    });
  }

  const primaryQuery = brand.name;
  const queryUrl = `${ENDPOINT}?q=${encodeURIComponent(primaryQuery)}&etat_administratif=A&per_page=5`;
  const res = await safeFetch(queryUrl, { timeoutMs: 8000 });

  if (res.error) {
    return makeCollectorResult({
      collectorId: "fr_company_registry",
      status: COLLECTOR_STATUS.ERROR,
      latencyMs: res.latencyMs,
      summary: `Registry request failed: ${res.error}`,
      error: res.error,
      links: [{ label: "Annuaire des Entreprises", url: `https://annuaire-entreprises.data.gouv.fr/rechercher?terme=${encodeURIComponent(primaryQuery)}` }],
    });
  }

  if (!res.ok) {
    return makeCollectorResult({
      collectorId: "fr_company_registry",
      status: res.status === 429 ? COLLECTOR_STATUS.BLOCKED : COLLECTOR_STATUS.ERROR,
      latencyMs: res.latencyMs,
      summary: `Registry API returned HTTP ${res.status}`,
      error: `HTTP ${res.status}`,
    });
  }

  let payload;
  try {
    payload = JSON.parse(res.text);
  } catch (e) {
    return makeCollectorResult({
      collectorId: "fr_company_registry",
      status: COLLECTOR_STATUS.ERROR,
      latencyMs: res.latencyMs,
      summary: "Invalid JSON from registry API",
      error: String(e.message),
    });
  }

  const rawResults = Array.isArray(payload.results) ? payload.results : [];
  const searchTerms = [brand.name, brand.domain.split(".")[0], ...(brand.aliases || [])];
  const scored = rawResults
    .map((item) => ({ item, score: scoreCandidate(item, searchTerms) }))
    .sort((a, b) => b.score - a.score);

  const warnings = [];
  let top = scored[0] || null;
  let usedFallbackAlias = false;

  // Check if top candidate looks weak (e.g., works council or unrelated match when brand is a trade name)
  const apexToken = brand.domain.split(".")[0].toLowerCase();
  const topNameNorm = String(top?.item?.nom_complet || "").toLowerCase();
  const topMatchesQuery =
    top &&
    !isNonCommercialEntity(top.item) &&
    (topNameNorm.includes(apexToken) ||
      topNameNorm.includes(brand.name.toLowerCase()) ||
      (brand.aliases || []).some((a) => topNameNorm.includes(a.toLowerCase())));

  // Optional single alias fallback ONLY if primary returned no commercial match AND preset supplied an alias
  if (!topMatchesQuery && brand.aliases?.length > 0) {
    const alias = brand.aliases[0];
    const aliasUrl = `${ENDPOINT}?q=${encodeURIComponent(alias)}&etat_administratif=A&per_page=3`;
    const aliasRes = await safeFetch(aliasUrl, { timeoutMs: 8000 });
    if (aliasRes.ok) {
      try {
        const aliasJson = JSON.parse(aliasRes.text);
        const aliasScored = (aliasJson.results || [])
          .map((item) => ({ item, score: scoreCandidate(item, searchTerms) }))
          .sort((a, b) => b.score - a.score);
        if (aliasScored[0] && !isNonCommercialEntity(aliasScored[0].item)) {
          top = aliasScored[0];
          usedFallbackAlias = true;
          warnings.push(
            `Primary brand name "${brand.name}" had no direct commercial FR match; matched via alias "${alias}".`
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
        : `Top candidate "${top?.item?.nom_complet || "n/a"}" does not confidently match commercial brand "${brand.name}" (domain may be non-French or a trade name of a parent entity).`;
    warnings.push(reason);

    return makeCollectorResult({
      collectorId: "fr_company_registry",
      status: COLLECTOR_STATUS.PARTIAL,
      latencyMs: performance.now() - t0,
      summary: `Unverified/no commercial FR match for "${brand.name}" (${rawResults.length} raw hits).`,
      data: {
        query: primaryQuery,
        totalResults: payload.total_results ?? rawResults.length,
        matchConfidence: "low",
        match: null,
        candidates: scored.slice(0, 3).map((s) => ({
          siren: s.item.siren,
          fullName: s.item.nom_complet,
          nafCode: s.item.activite_principale,
          legalFormCode: s.item.nature_juridique,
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
    });
  }

  const entity = summarizeEntity(top.item);
  if (entity.latestRevenueEur === null) {
    warnings.push("Public revenue/net income not disclosed in open API (may require Pappers/INPI BYOK connector).");
  }
  if (scored.length > 1) {
    warnings.push(
      `Disambiguation note: ${payload.total_results ?? scored.length} total hits; selected SIREN ${entity.siren} (${entity.fullName}). Allow manual SIREN override in UI.`
    );
  }

  return makeCollectorResult({
    collectorId: "fr_company_registry",
    status: COLLECTOR_STATUS.OK,
    latencyMs: performance.now() - t0,
    summary: `Matched ${entity.fullName} (SIREN ${entity.siren}, NAF ${entity.nafCode || "n/a"})`,
    data: {
      query: usedFallbackAlias ? brand.aliases[0] : primaryQuery,
      usedFallbackAlias,
      totalResults: payload.total_results ?? rawResults.length,
      matchConfidence: usedFallbackAlias ? "medium" : "high",
      match: entity,
      otherCandidates: scored.slice(1, 3).map((s) => ({
        siren: s.item.siren,
        fullName: s.item.nom_complet,
        nafCode: s.item.activite_principale,
      })),
    },
    warnings,
    links: [
      {
        label: `Annuaire des Entreprises (${entity.siren})`,
        url: `https://annuaire-entreprises.data.gouv.fr/entreprise/${entity.siren}`,
      },
    ],
  });
}
