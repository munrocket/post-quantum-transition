# Post-Quantum Transition Tracker

`post-quantum-transition.dev` is a static GitHub Pages website that tracks blockchain post-quantum transition readiness.

It shows:
- top 300 coins from CoinMarketCap,
- manually curated PQ-claim coins from `data/coins-forced.json` (projects outside top 300),
- status columns for `Signatures`, `Addresses`, `Transactions`.

Status rendering:
- green cell text: `post-quantum`
- yellow cell text: planned transition date
- red cell text: `vulnerable`
- full row light green when all three statuses are post-quantum

## How updates work

A daily GitHub Action runs `scripts/update-data.mjs` and updates generated artifacts:
- `data/coins.json`
- `data/ai-cache.json`
- `data/sources.json`
- `site/assets/logos/coins/*` (only missing logos are downloaded)

Data pipeline:
1. Fetch top 300 from CoinMarketCap API.
2. Merge forced PQ list from `data/coins-forced.json` (skip if already in top 300).
3. Enrich market cap from CoinGecko keyless public API (no key).
4. Decide which coins need xAI refresh:
   - newly detected by script diff (not AI),
   - stale cache by rank TTL,
   - planned transitions nearing date,
   - forced-list coins (first appearance + monthly).
5. Run xAI checks and save cache.

TTL rules:
- top 1-100 + forced list: 7 days
- top 101-200: 14 days
- top 201-300: 21 days

## Repository layout

- `site/` - static UI (design stays independent from data updates)
- `data/` - generated data + `coins-forced.json`
- `scripts/` - update pipeline
- `.github/workflows/` - daily update and Pages deployment

## Contributor quick start

1. Add repo secrets in GitHub:
   - `Settings` -> `Secrets and variables` -> `Actions` -> `New repository secret`
   - Add:
     - `CMC_API_KEY`
     - `XAI_API_KEY`
2. Enable Pages:
   - `Settings` -> `Pages` -> Source: `GitHub Actions`
3. Trigger first run:
   - `Actions` -> `Daily Data Update` -> `Run workflow`
4. Deploy happens from `Deploy Pages` workflow after push/update.

## Domain setup (`post-quantum-transition.dev`)

In GitHub:
- `Settings` -> `Pages` -> set custom domain `post-quantum-transition.dev`

In DNS provider:
- Apex `@`: GitHub Pages `A` records
- `www`: `CNAME` to `<username>.github.io` (not a repository URL)

After propagation:
- Enable `Enforce HTTPS` in `Settings` -> `Pages`

## Contribution rules

- Keep UI code simple and readable.
- Do not hardcode API keys anywhere.
- Do not commit secrets or logs containing credentials.
- Extend `data/coins-forced.json` for PQ-claim coins outside CMC top 300.
- Generated files may change daily; review PRs accordingly.
