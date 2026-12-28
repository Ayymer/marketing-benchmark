#!/usr/bin/env node
/**
 * Marketing Benchmark — Zero-Key Open-Data Feasibility Spike Runner
 *
 * Usage:
 *   node spike/run-spike.mjs --preset spike/presets/fr-retail-banking.json --out spike/results/fr-retail-banking.json
 *   node spike/run-spike.mjs --domains example.com --out spike/results/example-com.json
 *   node spike/run-spike.mjs --domains stripe.com,adyen.com --country FR
 */

import fs from "node:fs/promises";
import path from "node:path";
import { normalizeBrandInput } from "./lib/schema.mjs";
import { collectFrRegistry } from "./collectors/fr-registry.mjs";
import { collectDnsAndMarTech } from "./collectors/dns-martech.mjs";
import { collectEuAdLibraries, probeAdLibraryApisOnce } from "./collectors/eu-ad-libraries.mjs";
import { collectAppAndOffers } from "./collectors/app-and-offers.mjs";

function parseArgs(argv) {
  const args = { preset: null, domains: null, country: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--preset") args.preset = argv[++i];
    else if (a === "--domains") args.domains = argv[++i];
    else if (a === "--country") args.country = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Marketing Benchmark Feasibility Spike (Zero-Key Open Data)",
          "",
          "Options:",
          "  --preset <path>       JSON preset file (e.g. spike/presets/fr-retail-banking.json)",
          "  --domains <d1,d2,...> Comma-separated domains (sector-agnostic)",
          "  --country <code>      Country code for regional collectors (default: FR or preset country)",
          "  --out <path>          Optional path to write full JSON report",
        ].join("\n")
      );
      process.exit(0);
    }
  }
  return args;
}

async function loadInput(args) {
  if (args.preset) {
    const raw = await fs.readFile(path.resolve(args.preset), "utf8");
    const preset = JSON.parse(raw);
    return {
      runLabel: preset.label || path.basename(args.preset),
      country: (args.country || preset.country || "FR").toUpperCase(),
      brands: (preset.brands || []).map(normalizeBrandInput),
    };
  }
  if (args.domains) {
    const domains = args.domains
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return {
      runLabel: `Custom domains (${domains.join(", ")})`,
      country: (args.country || "FR").toUpperCase(),
      brands: domains.map(normalizeBrandInput),
    };
  }
  // Default to demo preset if nothing specified
  const defaultPreset = path.resolve("spike/presets/fr-retail-banking.json");
  const raw = await fs.readFile(defaultPreset, "utf8");
  const preset = JSON.parse(raw);
  return {
    runLabel: preset.label,
    country: (args.country || preset.country || "FR").toUpperCase(),
    brands: preset.brands.map(normalizeBrandInput),
  };
}

function pad(str, len) {
  const s = String(str ?? "");
  return s.length >= len ? s.slice(0, len - 1) + "…" : s.padEnd(len);
}

function printSummary(report) {
  console.log(`\n=== Feasibility Spike: ${report.runLabel} (country=${report.country}) ===`);
  console.log(`Started: ${report.startedAt} | Duration: ${report.totalDurationMs}ms | Zero API keys | Zero paid calls\n`);

  const header =
    pad("Domain", 18) +
    pad("FR Registry", 14) +
    pad("DNS/MarTech", 14) +
    pad("EU Ad Libs", 14) +
    pad("App/Offers", 14);
  console.log(header);
  console.log("-".repeat(header.length));

  for (const dossier of report.dossiers) {
    const c = dossier.collectors;
    console.log(
      pad(dossier.brand.domain, 18) +
        pad(`${c.fr_company_registry.status} (${c.fr_company_registry.latencyMs}ms)`, 14) +
        pad(`${c.dns_and_martech.status} (${c.dns_and_martech.latencyMs}ms)`, 14) +
        pad(`${c.eu_dsa_ad_libraries.status} (${c.eu_dsa_ad_libraries.latencyMs}ms)`, 14) +
        pad(`${c.app_and_offers.status} (${c.app_and_offers.latencyMs}ms)`, 14)
    );
  }

  console.log("\n--- Per-Brand Highlights ---");
  for (const dossier of report.dossiers) {
    console.log(`\n[${dossier.brand.name} — ${dossier.brand.domain}]`);
    for (const [id, res] of Object.entries(dossier.collectors)) {
      console.log(`  • ${id} [${res.status}] (${res.latencyMs}ms): ${res.summary}`);
      for (const w of res.warnings.slice(0, 2)) {
        console.log(`      ⚠ ${w}`);
      }
    }
  }
  console.log("");
}

async function runBrand(brand, sharedContext) {
  const t0 = performance.now();

  // Run independent collectors first; app_and_offers uses homepage links from dns_and_martech.
  const [frRegistry, dnsMarTech, euAdLibs] = await Promise.all([
    collectFrRegistry(brand, sharedContext),
    collectDnsAndMarTech(brand, sharedContext),
    collectEuAdLibraries(brand, sharedContext),
  ]);

  const appAndOffers = await collectAppAndOffers(brand, {
    ...sharedContext,
    dnsMarTechData: dnsMarTech.data,
  });

  return {
    brand,
    durationMs: Math.round(performance.now() - t0),
    collectors: {
      fr_company_registry: frRegistry,
      dns_and_martech: dnsMarTech,
      eu_dsa_ad_libraries: euAdLibs,
      app_and_offers: appAndOffers,
    },
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const input = await loadInput(args);
  const runT0 = performance.now();
  const startedAt = new Date().toISOString();

  // Run one-time unauthenticated API capability check for Meta/TikTok
  const adLibraryApiCapabilities = await probeAdLibraryApisOnce();
  const sharedContext = {
    country: input.country,
    adLibraryApiCapabilities,
  };

  // Run brands sequentially to remain polite to shared public APIs (gouv.fr, iTunes, Ad Libraries)
  const dossiers = [];
  for (const brand of input.brands) {
    const dossier = await runBrand(brand, sharedContext);
    dossiers.push(dossier);
  }

  const report = {
    schemaVersion: "0.1.0",
    runLabel: input.runLabel,
    country: input.country,
    startedAt,
    totalDurationMs: Math.round(performance.now() - runT0),
    zeroKeyRun: true,
    sharedApiProbes: adLibraryApiCapabilities,
    dossiers,
  };

  printSummary(report);

  if (args.out) {
    const outPath = path.resolve(args.out);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`Saved full JSON report to: ${outPath}`);
  }
}

main().catch((err) => {
  console.error("Spike runner failed:", err);
  process.exit(1);
});
