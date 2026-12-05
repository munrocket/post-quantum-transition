import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { readJson, writeJson, fileExists } from "./utils/io.mjs";
import { fetchTop300FromCmc } from "./providers/cmc.mjs";
import {
  fetchCoingeckoMarkets,
  fetchCoingeckoByIds,
  mapMarketData,
} from "./providers/coingecko.mjs";
import { analyzeCoinWithXai } from "./providers/xai.mjs";
import { sleep } from "./utils/rate-limit.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, "..");

const DATA_DIR = path.join(root, "data");
const SITE_DIR = path.join(root, "site");
const LOGO_DIR = path.join(SITE_DIR, "assets", "logos", "coins");

const paths = {
  coins: path.join(DATA_DIR, "coins.json"),
  cache: path.join(DATA_DIR, "ai-cache.json"),
  sources: path.join(DATA_DIR, "sources.json"),
  forced: path.join(DATA_DIR, "coins-forced.json"),
};

function ttlDays(coin) {
  if (coin.source === "forced") return 7;
  const rank = coin.rank ?? 9999;
  if (rank <= 100) return 7;
  if (rank <= 200) return 14;
  return 21;
}

function normalizeDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function nearPlannedDate(coinStatuses) {
  const statuses = [coinStatuses?.signatures, coinStatuses?.addresses, coinStatuses?.transactions];
  const now = Date.now();
  return statuses.some((s) => {
    if (!s || s.status !== "no" || !s.plannedDate) return false;
    const d = normalizeDate(s.plannedDate);
    if (!d) return false;
    const diffDays = (d.getTime() - now) / (1000 * 60 * 60 * 24);
    return diffDays >= 0 && diffDays <= 60;
  });
}

function isStale(lastCheckedAt, days) {
  if (!lastCheckedAt) return true;
  const checked = new Date(lastCheckedAt);
  if (Number.isNaN(checked.getTime())) return true;
  const diffMs = Date.now() - checked.getTime();
  return diffMs > days * 24 * 60 * 60 * 1000;
}

function mergeCoins(top300, forcedCoins) {
  const merged = [...top300];
  const seen = new Set(top300.map((c) => c.symbol.toLowerCase()));
  for (const extra of forcedCoins) {
    const key = extra.symbol.toLowerCase();
    if (seen.has(key)) continue;
    merged.push({
      source: "forced",
      rank: null,
      cmcId: null,
      coingeckoId: extra.coingeckoId || null,
      symbol: extra.symbol,
      name: extra.name,
      cmcLogoUrl: null,
    });
  }
  return merged;
}

async function downloadLogoIfMissing(url, outPath) {
  if (!url) return;
  if (await fileExists(outPath)) return;
  const res = await fetch(url);
  if (!res.ok) return;
  await mkdir(path.dirname(outPath), { recursive: true });
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(outPath, buf);
}

function defaultStatus() {
  return {
    status: "no",
    nore: "No AI check yet.",
    checkedAt: null,
    sources: [],
  };
}

async function main() {
  const CMC_API_KEY = process.env.CMC_API_KEY;
  const XAI_API_KEY = process.env.XAI_API_KEY;
  if (!CMC_API_KEY || !XAI_API_KEY) {
    throw new Error("Missing one or more secrets: CMC_API_KEY, XAI_API_KEY");
  }

  await mkdir(LOGO_DIR, { recursive: true });

  const previousCoins = await readJson(paths.coins, []);
  const previousSet = new Set(previousCoins.map((c) => c.symbol.toLowerCase()));
  const cache = await readJson(paths.cache, {});
  const forcedList = await readJson(paths.forced, { coins: [] });

  const top300 = await fetchTop300FromCmc(CMC_API_KEY);
  const merged = mergeCoins(top300, forcedList.coins || []);

  // CoinGecko keyless public API (market caps); no API key.
  const cgTop = await fetchCoingeckoMarkets();
  const missingIds = merged
    .filter((c) => c.coingeckoId && !cgTop.some((g) => g.id === c.coingeckoId))
    .map((c) => c.coingeckoId);
  const cgForced = await fetchCoingeckoByIds(missingIds);
  const cgMarkets = [...cgTop, ...cgForced];

  const todayIso = new Date().toISOString().slice(0, 10);
  const rows = [];

  for (const coin of merged) {
    const key = coin.symbol.toLowerCase();
    const wasPresentBefore = previousSet.has(key);
    const cached = cache[key];
    const ttl = ttlDays(coin);

    // Forced list: AI check on first appearance, then once per 30 days.
    const monthlyDue = coin.source === "forced" && isStale(cached?.lastForcedAt, 30);

    const stale = isStale(cached?.lastCheckedAt, ttl);
    const plannedSoon = nearPlannedDate(cached);
    const needAi = !wasPresentBefore || stale || plannedSoon || monthlyDue;

    let statuses = cached;
    if (needAi) {
      try {
        statuses = await analyzeCoinWithXai(XAI_API_KEY, coin, todayIso);
        if (monthlyDue) statuses.lastForcedAt = new Date().toISOString();
        cache[key] = statuses;
        await sleep(1200);
      } catch (err) {
        if (!statuses) {
          statuses = {
            signatures: { ...defaultStatus(), nore: `AI check failed: ${err.message}` },
            addresses: { ...defaultStatus(), nore: `AI check failed: ${err.message}` },
            transactions: { ...defaultStatus(), nore: `AI check failed: ${err.message}` },
            lastCheckedAt: new Date().toISOString(),
          };
        }
      }
    }

    if (!statuses) {
      statuses = {
        signatures: defaultStatus(),
        addresses: defaultStatus(),
        transactions: defaultStatus(),
        lastCheckedAt: null,
      };
    }

    const cg = mapMarketData(coin, cgMarkets);
    const marketCapUsd = cg?.market_cap ?? null;
    const logoPath = `assets/logos/coins/${coin.symbol.toLowerCase()}.png`;
    await downloadLogoIfMissing(coin.cmcLogoUrl || cg?.image, path.join(LOGO_DIR, `${coin.symbol.toLowerCase()}.png`));

    rows.push({
      id: coin.cmcId || cg?.id || coin.symbol,
      source: coin.source,
      rank: coin.rank,
      symbol: coin.symbol,
      name: coin.name,
      logoPath,
      marketCapUsd,
      marketCapSource: "coingecko",
      marketCapUpdatedAt: new Date().toISOString(),
      signatures: statuses.signatures,
      addresses: statuses.addresses,
      transactions: statuses.transactions,
      lastCheckedAt: statuses.lastCheckedAt,
    });
  }

  rows.sort((a, b) => {
    if (a.rank == null && b.rank == null) return a.symbol.localeCompare(b.symbol);
    if (a.rank == null) return 1;
    if (b.rank == null) return -1;
    return a.rank - b.rank;
  });

  await writeJson(paths.coins, rows);
  await writeJson(paths.cache, cache);
  await writeJson(paths.sources, {
    generatedAt: new Date().toISOString(),
    totalCoins: rows.length,
    top300Count: rows.filter((r) => r.source === "top300").length,
    forcedCount: rows.filter((r) => r.source === "forced").length,
    notes: "Generated by scripts/update-data.mjs",
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
