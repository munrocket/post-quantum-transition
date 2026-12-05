import { fetchJsonWithRetry, sleep } from "../utils/rate-limit.mjs";

// Keyless public CoinGecko API (no API key).
const CG_BASE = "https://api.coingecko.com/api/v3";
const HEADERS = { Accept: "application/json" };

// Keyless pool is ~5 calls/min; keep polite gaps between pages.
const GAP_MS = 15000;

async function fetchMarketsPage(page, perPage = 250) {
  const url = new URL(`${CG_BASE}/coins/markets`);
  url.searchParams.set("vs_currency", "usd");
  url.searchParams.set("order", "market_cap_desc");
  url.searchParams.set("per_page", String(perPage));
  url.searchParams.set("page", String(page));
  return fetchJsonWithRetry(url, { headers: HEADERS });
}

export async function fetchCoingeckoMarkets() {
  const first = await fetchMarketsPage(1);
  await sleep(GAP_MS);
  const second = await fetchMarketsPage(2);
  return [...first, ...second];
}

export async function fetchCoingeckoByIds(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return [];

  const out = [];
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const url = new URL(`${CG_BASE}/coins/markets`);
    url.searchParams.set("vs_currency", "usd");
    url.searchParams.set("ids", chunk.join(","));
    url.searchParams.set("per_page", String(chunk.length));
    url.searchParams.set("page", "1");
    if (i > 0) await sleep(GAP_MS);
    const rows = await fetchJsonWithRetry(url, { headers: HEADERS });
    out.push(...rows);
  }
  return out;
}

export function mapMarketData(coin, cgCoins) {
  if (coin.coingeckoId) {
    const direct = cgCoins.find((c) => c.id === coin.coingeckoId);
    if (direct) return direct;
  }

  const symbol = coin.symbol.toLowerCase();
  const name = coin.name.toLowerCase();
  const candidates = cgCoins.filter((c) => c.symbol.toLowerCase() === symbol);
  if (candidates.length === 0) return null;
  const exact = candidates.find((c) => c.name.toLowerCase() === name);
  return exact || candidates[0];
}
