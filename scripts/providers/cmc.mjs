import { fetchJsonWithRetry } from "../utils/rate-limit.mjs";

const CMC_API = "https://pro-api.coinmarketcap.com/v1/cryptocurrency/listings/latest";

export async function fetchTop300FromCmc(apiKey) {
  if (!apiKey) {
    throw new Error("CMC_API_KEY is required");
  }
  const url = new URL(CMC_API);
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
  }));
}
