import { fetchJsonWithRetry, sleep } from "../utils/rate-limit.mjs";

const CMC_DATA = "https://api.coinmarketcap.com/data-api/v3";
const CMC_EXCHANGES_RANKING = "https://coinmarketcap.com/rankings/exchanges/";
const HEADERS = {
  Accept: "application/json",
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
};
const HTML_HEADERS = {
  Accept: "text/html,application/xhtml+xml",
  "User-Agent": HEADERS["User-Agent"],
  "Accept-Language": "en-US,en;q=0.9",
};
const MARKET_LIMIT = 10;
const MARKET_GAP_MS = 300;

/** DEX / meme launchpads to skip (keep CEX spot venues). */
const SKIP_EXCHANGE_RE =
  /swap|pump.?fun|pumpfun|uniswap|pancakeswap|sushiswap|raydium|jupiter|orca|curve|balancer|1inch|dex|serum|photon|bullx|gmgn|moonshot|letsbonk/i;

function shortnameFromExchangePath(pathOrUrl) {
  const m = String(pathOrUrl || "").match(/\/exchanges\/([a-z0-9-]+)\/?/i);
  return m ? m[1].toLowerCase() : null;
}

function isSkippedExchange(slug, name) {
  return SKIP_EXCHANGE_RE.test(String(slug || "")) || SKIP_EXCHANGE_RE.test(String(name || ""));
}

function needsWebsiteUrl(entry) {
  if (!entry?.url) return true;
  return /coinmarketcap\.com/i.test(String(entry.url));
}

async function fetchExchangeWebsite(slug) {
  const url = new URL(`${CMC_DATA}/exchange/detail`);
  url.searchParams.set("slug", slug);
  url.searchParams.set("langCode", "en");
  const body = await fetchJsonWithRetry(url, { headers: HEADERS });
  const website = body?.data?.urls?.website?.[0] || null;
  const name = body?.data?.name || null;
  return { website, name };
}

/**
 * Spot exchanges from https://coinmarketcap.com/rankings/exchanges/
 * Append-only by shortname: { shortname, name, url } where url is the
 * exchange's own website (from CMC detail), not the CMC page.
 */
export async function appendMissingExchanges(existing = {}) {
  const store = existing && typeof existing === "object" ? existing : {};
  const res = await fetch(CMC_EXCHANGES_RANKING, { headers: HTML_HEADERS });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} for ${CMC_EXCHANGES_RANKING}`);
  }
  const html = await res.text();
  const bySlug = new Map();

  for (const m of html.matchAll(
    /"@type":"ListItem"[^}]*?"name":"([^"]+)"[^}]*?"item":\{[^}]*?"url":"(https:\/\/coinmarketcap\.com\/exchanges\/[^"]+)"/g
  )) {
    const name = m[1];
    const pageUrl = m[2];
    const shortname = shortnameFromExchangePath(pageUrl);
    if (!shortname || isSkippedExchange(shortname, name)) continue;
    bySlug.set(shortname, { shortname, name });
  }

  for (const m of html.matchAll(/href="(\/exchanges\/[a-z0-9-]+\/)"/gi)) {
    const shortname = shortnameFromExchangePath(m[1]);
    if (!shortname || bySlug.has(shortname) || isSkippedExchange(shortname, shortname)) {
      continue;
    }
    bySlug.set(shortname, { shortname, name: shortname });
  }

  let added = 0;
  let fixed = 0;
  const todo = [];
  for (const [shortname, meta] of bySlug) {
    const cur = store[shortname];
    if (!cur) {
      todo.push({ shortname, name: meta.name, mode: "add" });
    } else if (needsWebsiteUrl(cur)) {
      todo.push({ shortname, name: cur.name || meta.name, mode: "fix" });
    }
  }
  // Also fix any stored exchanges still pointing at CMC pages.
  for (const [shortname, cur] of Object.entries(store)) {
    if (bySlug.has(shortname)) continue;
    if (needsWebsiteUrl(cur)) {
      todo.push({ shortname, name: cur.name || shortname, mode: "fix" });
    }
  }

  console.log(
    `[cmc-web] exchanges: resolving website urls for ${todo.length} (rankings=${bySlug.size})`
  );
  for (let i = 0; i < todo.length; i += 1) {
    const { shortname, name, mode } = todo[i];
    const n = `${i + 1}/${todo.length}`;
    if (i > 0) await sleep(200);
    try {
      const detail = await fetchExchangeWebsite(shortname);
      const website = detail.website;
      if (!website) {
        console.log(`[cmc-web] exchanges ${n} ${shortname} no website`);
        if (mode === "add") {
          store[shortname] = {
            shortname,
            name: detail.name || name,
            url: `https://coinmarketcap.com/exchanges/${shortname}/`,
          };
          added += 1;
        }
        continue;
      }
      store[shortname] = {
        shortname,
        name: detail.name || name,
        url: website,
      };
      if (mode === "add") added += 1;
      else fixed += 1;
      console.log(`[cmc-web] exchanges ${n} ${shortname} → ${website}`);
    } catch (err) {
      console.warn(`[cmc-web] exchanges ${n} ${shortname} failed: ${err.message}`);
      if (mode === "add" && !store[shortname]) {
        store[shortname] = {
          shortname,
          name,
          url: `https://coinmarketcap.com/exchanges/${shortname}/`,
        };
        added += 1;
      }
    }
  }

  console.log(
    `[cmc-web] exchanges: appended=${added} fixed_urls=${fixed} total=${Object.keys(store).length}`
  );
  return store;
}

async function fetchMarketPairsById(cmcId) {
  const url = new URL(`${CMC_DATA}/cryptocurrency/market-pairs/latest`);
  url.searchParams.set("id", String(cmcId));
  url.searchParams.set("start", "1");
  url.searchParams.set("limit", "40");
  url.searchParams.set("category", "spot");
  url.searchParams.set("centerType", "cex");
  url.searchParams.set("sort", "cmc_rank_advanced");
  const body = await fetchJsonWithRetry(url, { headers: HEADERS });
  return body?.data || null;
}

async function resolveCmcId(coin) {
  if (coin.cmcId != null) return coin.cmcId;
  if (typeof coin.id === "number") return coin.id;
  const symbol = String(coin.symbol || "").toUpperCase();
  if (!symbol) return null;
  const search = new URL(`${CMC_DATA}/search`);
  search.searchParams.set("q", symbol);
  search.searchParams.set("limit", "10");
  try {
    const body = await fetchJsonWithRetry(search, { headers: HEADERS });
    const coins = body?.data?.cryptoCurrencyList || body?.data?.currencies || [];
    const name = String(coin.name || "").toLowerCase();
    const exactSym = coins.find(
      (c) => String(c.symbol || "").toUpperCase() === symbol
    );
    if (exactSym && name) {
      const byName = coins.find(
        (c) =>
          String(c.symbol || "").toUpperCase() === symbol &&
          String(c.name || "").toLowerCase() === name
      );
      if (byName?.id != null) return byName.id;
    }
    if (exactSym?.id != null) return exactSym.id;
    const fuzzy = coins.find((c) => {
      const n = String(c.name || "").toLowerCase();
      return (
        String(c.symbol || "").toUpperCase() === symbol &&
        (n.includes(name) || name.includes(n))
      );
    });
    return fuzzy?.id ?? null;
  } catch {
    return null;
  }
}

/** Unique CEX shortnames, max 10; skips swaps / pumpfun / DEX. */
export function shortnamesFromMarketPairs(data, limit = MARKET_LIMIT) {
  const pairs = data?.marketPairs || [];
  const out = [];
  const seen = new Set();
  for (const p of pairs) {
    if (p.category && p.category !== "spot") continue;
    if (p.type && p.type !== "cex") continue;
    const slug = String(p.exchangeSlug || "").toLowerCase();
    const name = p.exchangeName || "";
    if (!slug || seen.has(slug) || isSkippedExchange(slug, name)) continue;
    seen.add(slug);
    out.push(slug);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Mutates coin rows in place: set `markets: ['binance', …]` when missing.
 * Append-only — coins that already have a non-empty markets array are skipped.
 */
export async function fillMissingCoinMarkets(coins) {
  const todo = coins.filter((c) => {
    if (!c?.symbol) return false;
    return !Array.isArray(c.markets) || c.markets.length === 0;
  });
  if (todo.length === 0) {
    console.log("[cmc-web] coin markets: nothing new to fill");
    return 0;
  }

  console.log(`[cmc-web] coin markets: filling ${todo.length} coins (append-only)`);
  let filled = 0;
  let empty = 0;
  for (let i = 0; i < todo.length; i += 1) {
    const coin = todo[i];
    const sym = String(coin.symbol).toUpperCase();
    const n = `${i + 1}/${todo.length}`;
    if (i > 0) await sleep(MARKET_GAP_MS);
    try {
      let cmcId = coin.cmcId ?? (typeof coin.id === "number" ? coin.id : null);
      if (cmcId == null) {
        cmcId = await resolveCmcId(coin);
        await sleep(150);
      }
      if (cmcId == null) {
        empty += 1;
        console.log(`[cmc-web] markets ${n} ${sym} no cmc id`);
        continue;
      }
      const data = await fetchMarketPairsById(cmcId);
      const markets = shortnamesFromMarketPairs(data);
      if (markets.length === 0) {
        empty += 1;
        console.log(`[cmc-web] markets ${n} ${sym} none`);
        continue;
      }
      coin.markets = markets;
      filled += 1;
      console.log(
        `[cmc-web] markets ${n} ${sym} → [${markets.join(", ")}]`
      );
    } catch (err) {
      console.warn(`[cmc-web] markets ${n} ${sym} failed: ${err.message}`);
    }
  }
  console.log(
    `[cmc-web] coin markets: filled=${filled} empty=${empty}`
  );
  return filled;
}
