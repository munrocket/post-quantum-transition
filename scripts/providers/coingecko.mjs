import { fetchJsonWithRetry, sleep } from "../utils/rate-limit.mjs";

// Keyless public CoinGecko API (no API key).
const CG_BASE = "https://api.coingecko.com/api/v3";
const HEADERS = { Accept: "application/json" };

// Keyless pool is ~5 calls/min; keep polite gaps between pages.
const GAP_MS = 15000;

async function fetchMarketsPage(page, perPage = 250) {
  console.log(`[coingecko] fetching markets page ${page} (per_page=${perPage})`);
  const url = new URL(`${CG_BASE}/coins/markets`);
  url.searchParams.set("vs_currency", "usd");
  url.searchParams.set("order", "market_cap_desc");
  url.searchParams.set("per_page", String(perPage));
  url.searchParams.set("page", String(page));
  const rows = await fetchJsonWithRetry(url, { headers: HEADERS });
  console.log(`[coingecko] page ${page}: ${rows.length} coins`);
  return rows;
}

export async function fetchCoingeckoMarkets() {
  console.log("[coingecko] fetching top markets (2 pages)");
  const first = await fetchMarketsPage(1);
  console.log(`[coingecko] waiting ${GAP_MS / 1000}s before next page`);
  await sleep(GAP_MS);
  const second = await fetchMarketsPage(2);
  const combined = [...first, ...second];
  console.log(`[coingecko] markets done: ${combined.length} coins`);
  return combined;
}

export async function fetchCoingeckoByIds(ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) {
    console.log("[coingecko] fetchByIds: nothing to fetch");
    return [];
  }

  const chunks = Math.ceil(unique.length / 50);
  console.log(`[coingecko] fetchByIds: ${unique.length} ids in ${chunks} chunk(s)`);

  const out = [];
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const chunkIndex = Math.floor(i / 50) + 1;
    const url = new URL(`${CG_BASE}/coins/markets`);
    url.searchParams.set("vs_currency", "usd");
    url.searchParams.set("ids", chunk.join(","));
    url.searchParams.set("per_page", String(chunk.length));
    url.searchParams.set("page", "1");
    if (i > 0) {
      console.log(`[coingecko] waiting ${GAP_MS / 1000}s before chunk ${chunkIndex}`);
      await sleep(GAP_MS);
    }
    console.log(`[coingecko] fetching chunk ${chunkIndex}/${chunks} (${chunk.length} ids)`);
    const rows = await fetchJsonWithRetry(url, { headers: HEADERS });
    console.log(`[coingecko] chunk ${chunkIndex}: ${rows.length} coins`);
    out.push(...rows);
  }
  console.log(`[coingecko] fetchByIds done: ${out.length} coins`);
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

function slugifyName(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Resolve a CoinGecko id from /coins/list by symbol, name, then slug. */
function pickIdFromList(coin, list) {
  const symbol = String(coin.symbol || "").toLowerCase();
  const name = String(coin.name || "").toLowerCase();
  const slug = slugifyName(coin.name);

  const bySymbol = list.filter((c) => c.symbol.toLowerCase() === symbol);
  if (bySymbol.length > 0) {
    const exactName = bySymbol.find((c) => c.name.toLowerCase() === name);
    if (exactName) return exactName.id;
    const fuzzyName = bySymbol.find((c) => {
      const n = c.name.toLowerCase();
      return n.includes(name) || name.includes(n);
    });
    if (fuzzyName) return fuzzyName.id;
    const slugMatch = bySymbol.find(
      (c) => c.id === slug || c.id.includes(slug) || slug.includes(c.id)
    );
    if (slugMatch) return slugMatch.id;
    return bySymbol[0].id;
  }

  if (slug) {
    const bySlug = list.find((c) => c.id === slug);
    if (bySlug) return bySlug.id;
  }

  const byName = list.filter((c) => c.name.toLowerCase() === name);
  if (byName.length === 1) return byName[0].id;
  return null;
}

async function fetchCoingeckoCoinList() {
  console.log("[coingecko] fetching coins/list to resolve missing ids");
  const url = new URL(`${CG_BASE}/coins/list`);
  const list = await fetchJsonWithRetry(url, { headers: HEADERS });
  console.log(`[coingecko] coins/list: ${list.length} ids`);
  return list;
}

/** Re-fetch market data for coins still missing market_cap. */
export async function fillMissingMarketCaps(coins, cgMarkets) {
  const byId = new Map(cgMarkets.filter((c) => c?.id).map((c) => [c.id, c]));

  const missing = [];
  for (const coin of coins) {
    const cg = mapMarketData(coin, cgMarkets);
    if (cg?.market_cap != null) continue;
    missing.push({ coin, cg });
  }

  if (missing.length === 0) {
    console.log("[coingecko] all coins have market_cap; no retry");
    return cgMarkets;
  }

  console.log(`[coingecko] ${missing.length} coins missing market_cap; retrying`);

  const ids = new Set();
  let needList = false;
  for (const { coin, cg } of missing) {
    if (cg?.id) ids.add(cg.id);
    else if (coin.coingeckoId) ids.add(coin.coingeckoId);
    else needList = true;
  }

  if (needList) {
    console.log(`[coingecko] waiting ${GAP_MS / 1000}s before coins/list`);
    await sleep(GAP_MS);
    const list = await fetchCoingeckoCoinList();
    for (const { coin, cg } of missing) {
      if (cg?.id || coin.coingeckoId) continue;
      const id = pickIdFromList(coin, list);
      if (id) ids.add(id);
      else {
        console.log(
          `[coingecko] no id for ${coin.symbol} (${coin.name}) — CMC market_cap fallback if available`
        );
      }
    }
  }

  if (ids.size === 0) {
    console.log("[coingecko] retry: no ids to fetch");
    return cgMarkets;
  }

  console.log(`[coingecko] waiting ${GAP_MS / 1000}s before market_cap retry`);
  await sleep(GAP_MS);
  const rows = await fetchCoingeckoByIds([...ids]);
  for (const row of rows) {
    if (row?.id) byId.set(row.id, row);
  }

  const filled = [...byId.values()];
  let stillMissing = 0;
  for (const coin of coins) {
    const cg = mapMarketData(coin, filled);
    if (cg?.market_cap == null) stillMissing += 1;
  }
  console.log(
    `[coingecko] retry done: fetched=${rows.length} still_missing_mc=${stillMissing}`
  );
  return filled;
}
