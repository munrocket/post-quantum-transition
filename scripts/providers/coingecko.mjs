import { fetchJsonWithRetry, sleep } from "../utils/rate-limit.mjs";
import { firstGithubUrl } from "../utils/github.mjs";

const CG_BASE = "https://api.coingecko.com/api/v3";
const HEADERS = { Accept: "application/json" };
// Keyless ~5–10/min; be conservative after CMC already covered most coins.
const DETAIL_GAP_MS = 20000;
const MARKETS_GAP_MS = 15000;

async function fetchCoingeckoCoinList() {
  console.log("[coingecko] fetching coins/list to resolve ids");
  const url = new URL(`${CG_BASE}/coins/list`);
  return fetchJsonWithRetry(url, { headers: HEADERS });
}

function pickIdFromList(coin, list) {
  const symbol = String(coin.symbol || "").toLowerCase();
  const name = String(coin.name || "").toLowerCase();
  const bySymbol = list.filter((c) => c.symbol.toLowerCase() === symbol);
  if (bySymbol.length === 0) return null;
  const exact = bySymbol.find((c) => c.name.toLowerCase() === name);
  if (exact) return exact.id;
  const fuzzy = bySymbol.find((c) => {
    const n = c.name.toLowerCase();
    return n.includes(name) || name.includes(n);
  });
  return (fuzzy || bySymbol[0]).id;
}

/**
 * For coins still missing githubUrl after CMC: pull links.repos_url.github
 * from CoinGecko coin detail. Slow + stops after repeated 429s.
 */
export async function fillMissingGithubFromCoingecko(coins) {
  const missing = coins.filter((c) => !c.githubUrl);
  if (missing.length === 0) return 0;

  const needList = missing.some((c) => !c.coingeckoId);
  let list = null;
  if (needList) {
    try {
      list = await fetchCoingeckoCoinList();
      console.log(`[coingecko] coins/list: ${list.length} ids`);
    } catch (err) {
      console.warn(`[coingecko] coins/list failed: ${err.message}`);
    }
  }

  for (const coin of missing) {
    if (coin.coingeckoId) continue;
    if (!list) break;
    const id = pickIdFromList(coin, list);
    if (id) coin.coingeckoId = id;
  }

  const toFetch = missing.filter((c) => c.coingeckoId);
  if (toFetch.length === 0) {
    console.log("[coingecko] github: no ids to fetch");
    return 0;
  }

  const total = toFetch.length;
  const etaMin = Math.ceil(((total - 1) * DETAIL_GAP_MS) / 60000);
  console.log(
    `[coingecko] github: fetching details for ${total} coins (~${etaMin}m at ${DETAIL_GAP_MS / 1000}s gap)`
  );
  let filled = 0;
  let missed = 0;
  let consecutive429 = 0;
  for (let i = 0; i < toFetch.length; i += 1) {
    const coin = toFetch[i];
    const n = `${i + 1}/${total}`;
    if (i > 0) {
      console.log(`[coingecko] github ${n} waiting ${DETAIL_GAP_MS / 1000}s…`);
      await sleep(DETAIL_GAP_MS);
    }
    const url = new URL(`${CG_BASE}/coins/${encodeURIComponent(coin.coingeckoId)}`);
    url.searchParams.set("localization", "false");
    url.searchParams.set("tickers", "false");
    url.searchParams.set("market_data", "false");
    url.searchParams.set("community_data", "false");
    url.searchParams.set("developer_data", "false");
    url.searchParams.set("sparkline", "false");
    console.log(`[coingecko] github ${n} ${coin.symbol} (${coin.coingeckoId})…`);
    try {
      const body = await fetchJsonWithRetry(url, { headers: HEADERS }, 2);
      consecutive429 = 0;
      const gh = firstGithubUrl(body?.links?.repos_url?.github || []);
      if (!gh) {
        missed += 1;
        console.log(`[coingecko] github ${n} ${coin.symbol} no repo`);
        continue;
      }
      coin.githubUrl = gh;
      filled += 1;
      console.log(`[coingecko] github ${n} ${coin.symbol} ok → ${gh}`);
    } catch (err) {
      const msg = String(err.message || err);
      console.warn(`[coingecko] github ${n} ${coin.symbol} failed: ${msg}`);
      if (/HTTP 429/.test(msg)) {
        consecutive429 += 1;
        if (consecutive429 >= 3) {
          console.warn(
            `[coingecko] github: stopping after ${consecutive429} consecutive 429s (${filled} filled)`
          );
          break;
        }
        console.log("[coingecko] github: cooling down 60s after 429…");
        await sleep(60000);
      }
    }
  }
  console.log(
    `[coingecko] github: done filled=${filled} no_repo=${missed} of ${total}`
  );
  return filled;
}
