# Open-Data Feasibility Spike (`spike/`)

Zero-dependency, zero-API-key Node.js runner that verifies live open-data accessibility, response shapes, latency, and real-world blockers across 4 Layer 1 collectors.

## Requirements

- Node.js 18+ (tested on Node 25.2.1; uses native `fetch`, `AbortSignal.timeout`, and `node:dns/promises`)
- Zero `npm install`, zero API keys, zero paid calls

## How to Run

### 1. Demo preset (4 French retail banking domains)
```bash
node spike/run-spike.mjs \
  --preset spike/presets/fr-retail-banking.json \
  --out spike/results/fr-retail-banking.json
```

### 2. Arbitrary domains (sector-agnostic)
```bash
node spike/run-spike.mjs \
  --domains example.com \
  --out spike/results/example-com.json
```

```bash
node spike/run-spike.mjs \
  --domains stripe.com,adyen.com \
  --country FR
```

## Collectors Tested

1. `fr_company_registry` (`spike/collectors/fr-registry.mjs`): DINUM / INSEE `recherche-entreprises.api.gouv.fr`
2. `dns_and_martech` (`spike/collectors/dns-martech.mjs`): DNS (SPF, DMARC, MX, NS, common DKIM selectors, TXT domain verifications) + public homepage HTML/headers/MarTech/CMP hints + `robots.txt` + `sitemap.xml`
3. `eu_dsa_ad_libraries` (`spike/collectors/eu-ad-libraries.mjs`): Meta Ad Library, Google Ads Transparency Center, TikTok Commercial Content Library (single-request reachability + verified deep links)
4. `app_and_offers` (`spike/collectors/app-and-offers.mjs`): Apple iTunes Search/Lookup API + public pricing/offer page reachability

## Invariants

- Respectful single-request checks only; never attempts to bypass WAF, JS challenges, CAPTCHAs, or login gates.
- Partial failures never crash a brand dossier; each collector returns a normalized `{ status, latencyMs, summary, data, warnings, links, error }` object.
- Banking preset lives solely in `spike/presets/fr-retail-banking.json` as demo input data, never hardcoded into core collectors or schema.
