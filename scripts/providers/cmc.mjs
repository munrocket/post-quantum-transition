import { fetchJsonWithRetry } from "../utils/rate-limit.mjs";

const CMC_LISTINGS = "https://pro-api.coinmarketcap.com/v1/cryptocurrency/listings/latest";
const CMC_QUOTES = "https://pro-api.coinmarketcap.com/v1/cryptocurrency/quotes/latest";

export async function fetchTop300FromCmc(apiKey) {
  if (!apiKey) {
    throw new Error("CMC_API_KEY is required");
  }
  const url = new URL(CMC_LISTINGS);
  url.searchParams.set("start", "1");
  url.searchParams.set("limit", "300");
  url.searchParams.set("convert", "USD");
  const body = await fetchJsonWithRetry(url, {
    headers: {
      Accept: "application/json",
      "X-CMC_PRO_API_KEY": apiKey,
    },
  });

  return (body.data || []).map((coin) => ({
    source: "top300",
    cmcId: coin.id,
    name: coin.name,
    symbol: coin.symbol,
    rank: coin.cmc_rank,
    cmcLogoUrl: `https://s2.coinmarketcap.com/static/img/coins/64x64/${coin.id}.png`,
    marketCapUsd: coin.quote?.USD?.market_cap ?? null,
  }));
}

function pickQuoteForCoin(coin, dataBySymbol, dataById) {
  if (coin.cmcId != null && dataById[String(coin.cmcId)]) {
    return dataById[String(coin.cmcId)];
  }
  const sym = String(coin.symbol || "").toUpperCase();
  let items = dataBySymbol[sym];
  if (!items) return null;
  if (!Array.isArray(items)) items = [items];
  const name = String(coin.name || "").toLowerCase();
  const exact = items.find((i) => String(i.name || "").toLowerCase() === name);
  if (exact) return exact;
  const fuzzy = items.find((i) => {
    const n = String(i.name || "").toLowerCase();
    return n.includes(name) || name.includes(n);
  });
  if (fuzzy) return fuzzy;
  return items.length === 1 ? items[0] : null;
}

/** Fill marketCapUsd from CMC quotes for coins still missing a cap. */
export async function fillMissingMarketCapsFromCmc(apiKey, coins) {
  if (!apiKey) return 0;
  const missing = coins.filter((c) => c.marketCapUsd == null);
  if (missing.length === 0) return 0;

  const ids = [
    ...new Set(missing.map((c) => c.cmcId).filter((id) => id != null)),
  ];
  const symbols = [
    ...new Set(
      missing
        .filter((c) => c.cmcId == null)
        .map((c) => String(c.symbol || "").toUpperCase())
        .filter(Boolean)
    ),
  ];

  const headers = {
    Accept: "application/json",
    "X-CMC_PRO_API_KEY": apiKey,
  };
  let dataById = {};
  let dataBySymbol = {};

  if (ids.length > 0) {
    const url = new URL(CMC_QUOTES);
    url.searchParams.set("id", ids.join(","));
    url.searchParams.set("convert", "USD");
    const body = await fetchJsonWithRetry(url, { headers });
    dataById = body.data || {};
  }
  if (symbols.length > 0) {
    const url = new URL(CMC_QUOTES);
    url.searchParams.set("symbol", symbols.join(","));
    url.searchParams.set("convert", "USD");
    const body = await fetchJsonWithRetry(url, { headers });
    dataBySymbol = body.data || {};
  }

  let filled = 0;
  for (const coin of missing) {
    const quote = pickQuoteForCoin(coin, dataBySymbol, dataById);
    const mc = quote?.quote?.USD?.market_cap;
    if (mc == null) continue;
    coin.marketCapUsd = mc;
    if (coin.cmcId == null && quote.id != null) coin.cmcId = quote.id;
    if (!coin.cmcLogoUrl && quote.id != null) {
      coin.cmcLogoUrl = `https://s2.coinmarketcap.com/static/img/coins/64x64/${quote.id}.png`;
    }
    filled += 1;
  }
  console.log(
    `[cmc] quotes fallback: filled=${filled} still_missing=${missing.length - filled}`
  );
  return filled;
}
