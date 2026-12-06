import path from "node:path";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { readJson, writeJson, fileExists } from "./utils/io.mjs";
import {
  fetchTop300FromCmc,
  fillMissingMarketCapsFromCmc,
  fillMissingGithubFromCmc,
  PRICE_BASELINE_DATE,
  isMissingMarketCap,
} from "./providers/cmc.mjs";
import { fillMissingGithubFromCoingecko } from "./providers/coingecko.mjs";
import {
  appendMissingExchanges,
  fillMissingCoinMarkets,
  fillBaselinePricesFromCmcChart,
} from "./providers/cmc-web.mjs";
import { analyzeCoinWithXai } from "./providers/xai.mjs";
import {
  faviconNeedsMonthlyRefresh,
  writeFaviconAssets,
} from "./providers/favicon.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, "..");

async function loadDotEnv() {
  const envPath = path.join(root, ".env");
  if (!(await fileExists(envPath))) return;
  const text = await readFile(envPath, "utf8");
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] == null || process.env[key] === "") {
      process.env[key] = value;
    }
  }
}

function isFatalAiAuthError(err) {
  const msg = String(err?.message || err);
  return /Incorrect API key|No credentials|unauthenticated|401|403/i.test(msg);
}

const DATA_DIR = path.join(root, "data");
const LOGO_DIR = path.join(root, "assets", "logos", "coins");
const DEFAULT_CONCURRENCY = 1;

const paths = {
  coins: path.join(DATA_DIR, "coins.json"),
  cache: path.join(DATA_DIR, "ai-cache.json"),
  sources: path.join(DATA_DIR, "sources.json"),
  forced: path.join(DATA_DIR, "coins-forced.json"),
  exchanges: path.join(DATA_DIR, "exchanges.json"),
  stats: path.join(DATA_DIR, "stats.json"),
};

/**
 * AI refresh TTL by CMC rank:
 *   forced (nForced) → Infinity (never age-stale)
 *   rank ≤ 50        → 7 days
 *   rank ≤ 200       → 30 days
 *   else             → Infinity
 */
function ttlDays(coin) {
  if (coin.source === "forced") return Infinity;
  const rank = Number(coin.rank);
  if (!Number.isFinite(rank) || rank <= 0) return Infinity;
  if (rank <= 50) return 7;
  if (rank <= 200) return 30;
  return Infinity;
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
  if (!Number.isFinite(days) || days === Infinity) return false;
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

function isUncheckedStatus(s) {
  if (!s) return true;
  if (!s.checkedAt) return true;
  return /No AI check yet/i.test(String(s.nore || ""));
}

/** Match site legend: green / yellow / red / other (unchecked). */
function fieldKind(statusObj) {
  if (isUncheckedStatus(statusObj)) return "unchecked";
  if (statusObj?.status === "yes") return "post-quantum";
  if (statusObj?.status === "no" && statusObj?.plannedDate) return "planned";
  return "vulnerable";
}

function coinColorBucket(coin) {
  const kinds = [
    fieldKind(coin.signatures),
    fieldKind(coin.addresses),
    fieldKind(coin.transactions),
  ];
  const pqCount = kinds.filter((k) => k === "post-quantum").length;
  // green = fully PQ; blue = partial PQ; yellow = planned; red = vulnerable
  if (pqCount === 3) return "green";
  if (pqCount > 0) return "blue";
  if (kinds.includes("planned")) return "yellow";
  if (kinds.some((k) => k === "vulnerable")) return "red";
  return "other";
}

/**
 * Market-cap weighted readiness mix. Run after markets scrape, before CoinGecko.
 */
async function writeCapitalizationDistribution(rows) {
  let total = 0;
  let green = 0;
  let blue = 0;
  let yellow = 0;
  let red = 0;
  let other = 0;
  let counted = 0;

  for (const coin of rows) {
    const mcap = Number(coin.marketCapUsd);
    if (!Number.isFinite(mcap) || mcap <= 0) continue;
    counted += 1;
    total += mcap;
    const bucket = coinColorBucket(coin);
    if (bucket === "green") green += mcap;
    else if (bucket === "blue") blue += mcap;
    else if (bucket === "yellow") yellow += mcap;
    else if (bucket === "red") red += mcap;
    else other += mcap;
  }

  const pct = (part) => (total > 0 ? (part / total) * 100 : 0);
  const stats = {
    generatedAt: new Date().toISOString(),
    title: "Capitalization distribution",
    totalMarketCapUsd: total,
    coinsWithMarketCap: counted,
    greenUsd: green,
    blueUsd: blue,
    yellowUsd: yellow,
    redUsd: red,
    otherUsd: other,
    greenPct: pct(green),
    bluePct: pct(blue),
    yellowPct: pct(yellow),
    redPct: pct(red),
    otherPct: pct(other),
  };

  await writeJson(paths.stats, stats);
  console.log(
    `[stats] capitalization distribution: ` +
      `total=$${Math.round(total).toLocaleString("en-US")} ` +
      `green=${stats.greenPct.toFixed(2)}% ` +
      `blue=${stats.bluePct.toFixed(2)}% ` +
      `yellow=${stats.yellowPct.toFixed(2)}% ` +
      `red=${stats.redPct.toFixed(2)}% ` +
      `other=${stats.otherPct.toFixed(2)}%`
  );
  return stats;
}

function needsFirstAiCheck(statuses) {
  if (!statuses) return true;
  return (
    isUncheckedStatus(statuses.signatures) ||
    isUncheckedStatus(statuses.addresses) ||
    isUncheckedStatus(statuses.transactions)
  );
}

function formatPlannedDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function formatStatusLog(label, s) {
  const status = s?.status ?? "?";
  if (status === "no") {
    const planned = formatPlannedDate(s?.plannedDate);
    return planned ? `${label}=${planned}` : `${label}=no`;
  }
  return `${label}=${status}`;
}

function unwrapArgValue(raw) {
  if (raw == null) return "";
  let value = String(raw).trim();
  if (
    (value.startsWith("'") && value.endsWith("'")) ||
    (value.startsWith('"') && value.endsWith('"'))
  ) {
    value = value.slice(1, -1);
  }
  return value.trim();
}

function parseCliArgs(argv) {
  let skip = 0;
  let skipMarkets = false;
  let forceTicker = null;
  let noAi = false;
  let onlyCoingecko = false;
  let updateFavicon = false;
  let concurrency = DEFAULT_CONCURRENCY;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--update-favicon") {
      updateFavicon = true;
      continue;
    }
    if (arg === "--only-coingecko") {
      onlyCoingecko = true;
      continue;
    }
    if (arg === "--no-ai") {
      noAi = true;
      continue;
    }
    if (arg === "--skip") {
      // Bare --skip / --skip=0: reuse coins.json list (still refresh CMC caps/GitHub).
      // --skip N: also skip AI for the first N coins in aiOrder.
      skipMarkets = true;
      const raw = argv[i + 1];
      const n = Number(raw);
      if (raw != null && !String(raw).startsWith("-") && Number.isInteger(n) && n >= 0) {
        skip = n;
        i += 1;
      } else {
        skip = 0;
      }
      continue;
    }
    if (arg.startsWith("--skip=")) {
      skipMarkets = true;
      const raw = arg.slice("--skip=".length);
      const n = Number(raw === "" ? 0 : raw);
      if (!Number.isInteger(n) || n < 0) {
        throw new Error(`Invalid ${arg}`);
      }
      skip = n;
      continue;
    }
    if (arg === "--force") {
      const raw = unwrapArgValue(argv[i + 1]);
      if (!raw) throw new Error("Invalid --force value: (empty)");
      forceTicker = raw.toUpperCase();
      skipMarkets = true;
      i += 1;
      continue;
    }
    if (arg.startsWith("--force=")) {
      const raw = unwrapArgValue(arg.slice("--force=".length));
      if (!raw) throw new Error(`Invalid ${arg}`);
      forceTicker = raw.toUpperCase();
      skipMarkets = true;
      continue;
    }
    if (arg === "--concurrency" || arg === "--jobs") {
      const raw = argv[i + 1];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid ${arg} value: ${raw}`);
      }
      concurrency = n;
      i += 1;
      continue;
    }
    if (arg.startsWith("--concurrency=") || arg.startsWith("--jobs=")) {
      const n = Number(arg.slice(arg.indexOf("=") + 1));
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid ${arg}`);
      }
      concurrency = n;
      continue;
    }
  }
  return {
    skip,
    skipMarkets,
    forceTicker,
    noAi,
    onlyCoingecko,
    updateFavicon,
    concurrency,
  };
}

/** Cap-distribution pie → favicon.svg + favicon.ico */
async function updateFaviconFromStats(stats, reason) {
  if (!stats || typeof stats !== "object") {
    console.log("[favicon] no stats — skip");
    return false;
  }
  console.log(`[favicon] updating from capitalization distribution (${reason})`);
  const written = await writeFaviconAssets(stats);
  console.log(
    `[favicon] wrote ${path.relative(root, written.svg)}, ` +
      `${path.relative(root, written.ico)} (cache bust v=${written.version})`
  );
  return true;
}

function rowToAiCoin(row, forcedBySymbol) {
  const forced = forcedBySymbol.get(String(row.symbol || "").toLowerCase());
  return {
    source: row.source || (forced ? "forced" : "top300"),
    rank: row.rank ?? null,
    cmcId: typeof row.id === "number" ? row.id : null,
    symbol: row.symbol,
    name: row.name,
    cmcLogoUrl: null,
  };
}

function sortRows(rows) {
  return [...rows].sort((a, b) => {
    const aCap = a.marketCapUsd ?? -1;
    const bCap = b.marketCapUsd ?? -1;
    if (aCap !== bCap) return bCap - aCap;
    return String(a.symbol || "").localeCompare(String(b.symbol || ""));
  });
}

function statusesOrDefault(statuses) {
  if (statuses?.signatures && statuses?.addresses && statuses?.transactions) {
    return {
      signatures: statuses.signatures,
      addresses: statuses.addresses,
      transactions: statuses.transactions,
      lastCheckedAt: statuses.lastCheckedAt ?? null,
    };
  }
  return {
    signatures: defaultStatus(),
    addresses: defaultStatus(),
    transactions: defaultStatus(),
    lastCheckedAt: null,
  };
}

function buildCoinRow(coin, { statuses = null, marketCapUpdatedAt = null } = {}) {
  const st = statusesOrDefault(statuses);
  const marketCapUsd = !isMissingMarketCap(coin.marketCapUsd)
    ? coin.marketCapUsd
    : null;
  const markets =
    Array.isArray(coin.markets) && coin.markets.length > 0
      ? coin.markets.slice(0, 10)
      : undefined;
  return orderCoinRow({
    id: coin.cmcId || coin.symbol,
    source: coin.source,
    symbol: coin.symbol,
    name: coin.name,
    logoPath: `assets/logos/coins/${coin.symbol.toLowerCase()}.png`,
    githubUrl: coin.githubUrl || undefined,
    marketCapUsd,
    marketCapUpdatedAt,
    signatures: st.signatures,
    addresses: st.addresses,
    transactions: st.transactions,
    markets,
    lastCheckedAt: st.lastCheckedAt,
  });
}

/** Stable key order: markets always right after transactions. */
function orderCoinRow(row) {
  const markets =
    Array.isArray(row.markets) && row.markets.length > 0
      ? row.markets.slice(0, 10)
      : undefined;
  const out = {
    id: row.id,
    source: row.source,
    symbol: row.symbol,
    name: row.name,
    logoPath: row.logoPath,
  };
  if (row.githubUrl) out.githubUrl = row.githubUrl;
  out.marketCapUsd = row.marketCapUsd ?? null;
  if (row.marketCapUpdatedAt != null) out.marketCapUpdatedAt = row.marketCapUpdatedAt;
  if (row.priceUsd != null) out.priceUsd = row.priceUsd;
  if (row.priceBaselineUsd != null) out.priceBaselineUsd = row.priceBaselineUsd;
  if (row.priceBaselineDate) out.priceBaselineDate = row.priceBaselineDate;
  out.signatures = row.signatures;
  out.addresses = row.addresses;
  out.transactions = row.transactions;
  if (markets) out.markets = markets;
  out.lastCheckedAt = row.lastCheckedAt ?? null;
  return out;
}

async function persistCoins(rows, note) {
  // Normalize key order (markets after transactions); file is rank-sorted.
  for (let i = 0; i < rows.length; i += 1) {
    rows[i] = orderCoinRow(rows[i]);
  }
  const sorted = sortRows(rows);
  const sourcesPayload = {
    generatedAt: new Date().toISOString(),
    totalCoins: sorted.length,
    top300Count: sorted.filter((r) => r.source === "top300").length,
    forcedCount: sorted.filter((r) => r.source === "forced").length,
    notes: `Generated by scripts/update-data.mjs (${note})`,
  };
  await writeJson(paths.coins, sorted);
  await writeJson(paths.sources, sourcesPayload);
  console.log(`[coins] wrote ${sorted.length} (${note})`);
}

/**
 * Refresh all market caps from CMC quotes → coins.json (independent of --skip).
 * CMC chart baselines are skipped when skipBaseline is true (--skip / --force).
 */
async function refreshRowMarketCaps(apiKey, rows, { skipBaseline = false } = {}) {
  const stubs = rows.map((r) => ({
    symbol: r.symbol,
    name: r.name,
    cmcId: typeof r.id === "number" ? r.id : null,
    marketCapUsd: null, // force a fresh CMC quote for every coin
    cmcLogoUrl: null,
  }));

  console.log(`[market] refreshing market caps from CMC for ${stubs.length} coins`);
  await fillMissingMarketCapsFromCmc(apiKey, stubs);

  const updatedAt = new Date().toISOString();
  let filled = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const s = stubs[i];
    const mc = isMissingMarketCap(s.marketCapUsd) ? null : s.marketCapUsd;
    const price = Number(s.priceUsd);
    if (mc != null) filled += 1;
    rows[i] = {
      ...rows[i],
      marketCapUsd: mc,
      marketCapUpdatedAt: updatedAt,
      priceUsd: Number.isFinite(price) && price > 0 ? price : rows[i].priceUsd ?? null,
      id: s.cmcId ?? rows[i].id,
    };
    delete rows[i].rank;
    delete rows[i].marketCapSource;
    delete rows[i].marketCapUnverified;
    delete rows[i].coingeckoId;
  }

  if (skipBaseline) {
    console.log(`[market] skipping cmc-chart baselines (--skip/--force)`);
  } else {
    // Baseline day price (00:00 UTC): smallest CMC chart of 7d→1m→1y→all, then lerp.
    const baselineStubs = rows.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      cmcId: typeof r.id === "number" ? r.id : null,
      id: r.id,
      priceBaselineUsd: null,
      priceBaselineDate: null,
    }));
    await fillBaselinePricesFromCmcChart(baselineStubs, {
      date: PRICE_BASELINE_DATE,
      force: true,
    });
    let baselineFilled = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const b = baselineStubs[i];
      if (b.priceBaselineUsd != null) {
        rows[i].priceBaselineUsd = b.priceBaselineUsd;
        rows[i].priceBaselineDate = b.priceBaselineDate || PRICE_BASELINE_DATE;
        baselineFilled += 1;
      } else {
        delete rows[i].priceBaselineUsd;
        delete rows[i].priceBaselineDate;
      }
    }
    console.log(
      `[market] baselines ${PRICE_BASELINE_DATE}: ${baselineFilled}/${rows.length}`
    );
  }

  console.log(
    `[market] CMC caps written=${filled} missing=${stubs.length - filled}`
  );
  await persistCoins(rows, "after marketcap refresh");
  return filled;
}

function githubWorkItems(rows, forcedBySymbol) {
  return rows.map((r) => {
    const forced = forcedBySymbol?.get(String(r.symbol || "").toLowerCase());
    return {
      symbol: r.symbol,
      name: r.name,
      cmcId: typeof r.id === "number" ? r.id : null,
      id: typeof r.id === "number" ? r.id : null,
      coingeckoId: forced?.coingeckoId || null,
      githubUrl: r.githubUrl || null,
    };
  });
}

function applyGithubWork(rows, work) {
  let filled = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const gh = work[i]?.githubUrl;
    if (!gh || rows[i].githubUrl === gh) continue;
    rows[i] = {
      ...rows[i],
      githubUrl: gh,
      id: work[i].cmcId ?? rows[i].id,
    };
    filled += 1;
  }
  return filled;
}

/** Fast CMC GitHub fill (batched). */
async function backfillGithubFromCmc(apiKey, rows, forcedBySymbol) {
  const work = githubWorkItems(rows, forcedBySymbol);
  await fillMissingGithubFromCmc(apiKey, work);
  const filled = applyGithubWork(rows, work);
  const withGh = rows.filter((r) => r.githubUrl).length;
  console.log(
    `[github] CMC wrote ${filled} new links; ${withGh}/${rows.length} coins have GitHub`
  );
  await persistCoins(rows, "after cmc github");
  return withGh;
}

/**
 * Script-generated market data:
 * - data/exchanges.json — shortname → { name, url } from CMC rankings
 * - coins[].markets — up to 10 CEX shortnames (append-only when missing)
 */
async function appendMissingBuyMarkets(rows) {
  const existingExchanges = await readJson(paths.exchanges, {});
  const exchanges = await appendMissingExchanges(existingExchanges);
  await writeJson(paths.exchanges, exchanges);
  console.log(
    `[exchanges] wrote data/exchanges.json (${Object.keys(exchanges).length})`
  );

  const filled = await fillMissingCoinMarkets(rows);
  if (filled > 0) {
    await persistCoins(rows, "after coin markets");
  }
  const withMarkets = rows.filter(
    (r) => Array.isArray(r.markets) && r.markets.length > 0
  ).length;
  console.log(
    `[markets] coins with markets=${withMarkets}/${rows.length} (filled=${filled})`
  );
}

/** Slow CoinGecko GitHub fill — run last, after market-cap sort is written. */
async function backfillGithubFromCoingecko(rows, forcedBySymbol) {
  const work = githubWorkItems(rows, forcedBySymbol);
  const missing = work.filter((c) => !c.githubUrl).length;
  if (missing === 0) {
    console.log("[github] CoinGecko: nothing left to fill");
    return 0;
  }
  console.log(`[github] CoinGecko fallback for ${missing} coins (after sort)`);
  await fillMissingGithubFromCoingecko(work);
  const filled = applyGithubWork(rows, work);
  const withGh = rows.filter((r) => r.githubUrl).length;
  console.log(
    `[github] CoinGecko wrote ${filled} new links; ${withGh}/${rows.length} coins have GitHub`
  );
  await persistCoins(rows, "after coingecko github");
  return filled;
}

async function main() {
  await loadDotEnv();
  const {
    skip,
    skipMarkets,
    forceTicker,
    noAi,
    onlyCoingecko,
    updateFavicon,
    concurrency,
  } = parseCliArgs(process.argv.slice(2));
  if (onlyCoingecko && (forceTicker || skipMarkets || noAi)) {
    throw new Error("Cannot combine --only-coingecko with --force / --skip / --no-ai");
  }
  if (noAi && forceTicker) {
    throw new Error("Cannot combine --no-ai with --force");
  }

  // Favicon refresh runs at the start (forced or once/month by mtime).
  const faviconStale = await faviconNeedsMonthlyRefresh();
  const needFavicon = updateFavicon || faviconStale;
  if (needFavicon) {
    const reason = updateFavicon ? "--update-favicon" : "mtime older than 30 days";
    await updateFaviconFromStats(await readJson(paths.stats, null), reason);
  } else {
    console.log("[favicon] up to date (< 30 days), skip");
  }
  // Bare --update-favicon: regenerate icons and exit (no API keys).
  if (updateFavicon && process.argv.slice(2).every((a) => a === "--update-favicon")) {
    console.log("[done] favicon only");
    return;
  }

  const forcedList = await readJson(paths.forced, { coins: [] });
  const forcedBySymbol = new Map(
    (forcedList.coins || [])
      .filter((c) => c?.symbol)
      .map((c) => [String(c.symbol).toLowerCase(), c])
  );

  if (onlyCoingecko) {
    const rows = await readJson(paths.coins, []);
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error("--only-coingecko requires a non-empty data/coins.json");
    }
    console.log(
      `[coingecko] --only-coingecko: GitHub backfill for ${rows.length} coins (no CMC/AI/markets)`
    );
    await backfillGithubFromCoingecko(rows, forcedBySymbol);
    console.log(`[done] ${rows.length} coins (coingecko only)`);
    return;
  }

  const CMC_API_KEY = process.env.CMC_API_KEY;
  const XAI_API_KEY = process.env.XAI_API_KEY;
  if (!noAi && !XAI_API_KEY) {
    throw new Error("Missing secret: XAI_API_KEY (or pass --no-ai)");
  }
  if (!CMC_API_KEY) {
    throw new Error("Missing secret: CMC_API_KEY (needed for market-cap fallback)");
  }
  if (XAI_API_KEY) {
    console.log(
      `[env] XAI_API_KEY loaded (${XAI_API_KEY.slice(0, 8)}… len=${XAI_API_KEY.length})`
    );
  }
  if (noAi) {
    console.log("[ai] --no-ai: skipping all AI checks");
  } else if (forceTicker) {
    console.log(`[force] AI-only recheck for ${forceTicker} (reuse coins.json markets)`);
  } else if (skipMarkets) {
    console.log(
      skip > 0
        ? `[skip] --skip=${skip}: reusing coins.json markets; AI skip first ${skip}`
        : `[skip] --skip=0: reusing coins.json markets; AI for all due coins`
    );
  }
  if (!noAi) console.log(`[ai] concurrency=${concurrency}`);

  await mkdir(LOGO_DIR, { recursive: true });

  const previousCoins = await readJson(paths.coins, []);
  const previousSet = new Set(previousCoins.map((c) => c.symbol.toLowerCase()));
  const cache = await readJson(paths.cache, {});
  // Recover AI results from coins.json when cache is empty (e.g. after Ctrl+C
  // before the final write). Never hydrate failed / never-checked rows — those must re-run.
  let hydrated = 0;
  for (const coin of previousCoins) {
    const key = String(coin.symbol || "").toLowerCase();
    if (!key || cache[key]) continue;
    const nore = coin.signatures?.nore || "";
    if (/AI check failed/i.test(nore)) continue;
    if (!coin.signatures || !coin.addresses || !coin.transactions) continue;
    if (needsFirstAiCheck(coin)) continue;
    cache[key] = {
      signatures: coin.signatures,
      addresses: coin.addresses,
      transactions: coin.transactions,
      lastCheckedAt: coin.lastCheckedAt || null,
    };
    hydrated += 1;
  }
  if (hydrated > 0) {
    console.log(`[ai] hydrated ${hydrated} cache entries from coins.json`);
  }

  let merged;
  let rows;

  if (skipMarkets) {
    if (!Array.isArray(previousCoins) || previousCoins.length === 0) {
      throw new Error(
        "--skip/--force requires a non-empty data/coins.json (run once without --skip)"
      );
    }
    rows = previousCoins.map((row) => ({ ...row }));
    // Ensure newly added forced coins appear even when markets are skipped.
    const seen = new Set(rows.map((r) => String(r.symbol || "").toLowerCase()));
    for (const extra of forcedList.coins || []) {
      const key = String(extra.symbol || "").toLowerCase();
      if (!key || seen.has(key)) continue;
      const coin = {
        source: "forced",
        rank: null,
        cmcId: null,
        symbol: extra.symbol,
        name: extra.name,
        cmcLogoUrl: null,
      };
      rows.push(
        buildCoinRow(coin, { statuses: cache[key] || null, marketCapUpdatedAt: null })
      );
      seen.add(key);
    }
    merged = rows.map((row) => rowToAiCoin(row, forcedBySymbol));
    console.log(`[skip] loaded ${merged.length} coins from coins.json (+ forced gaps)`);
  } else {
    const nForced = (forcedList.coins || []).length;
    const listingLimit = Math.max(1, 800 - nForced + 1);
    console.log(
      `[cmc] fetching top ${listingLimit} (800 − ${nForced} forced + 1)`
    );
    const top300 = await fetchTop300FromCmc(CMC_API_KEY, {
      limit: listingLimit,
    });
    console.log(`[cmc] got ${top300.length} coins`);
    merged = mergeCoins(top300, forcedList.coins || []);
    console.log(`[merge] ${merged.length} coins (${top300.length} listings + forced)`);

    const prevBySymbol = new Map(
      previousCoins
        .filter((c) => c?.symbol)
        .map((c) => [String(c.symbol).toLowerCase(), c])
    );
    // Snapshot right after CMC so the site has the coin list even if later steps abort.
    rows = merged.map((coin) => {
      const prev = prevBySymbol.get(String(coin.symbol).toLowerCase());
      return buildCoinRow(
        { ...coin, markets: prev?.markets },
        { statuses: cache[coin.symbol.toLowerCase()] || null }
      );
    });
    await persistCoins(rows, "after cmc");

    for (let i = 0; i < merged.length; i += 1) {
      const coin = merged[i];
      const key = coin.symbol.toLowerCase();
      const prev = prevBySymbol.get(key);
      rows[i] = buildCoinRow(
        { ...coin, markets: rows[i]?.markets || prev?.markets },
        { statuses: cache[key] || null }
      );
      await downloadLogoIfMissing(
        coin.cmcLogoUrl,
        path.join(LOGO_DIR, `${coin.symbol.toLowerCase()}.png`)
      );
    }
    await persistCoins(rows, "after logos");
  }

  // Always: CMC market caps + CMC GitHub — independent of --skip.
  // CMC chart baselines only on a full run (not --skip / --force).
  await refreshRowMarketCaps(CMC_API_KEY, rows, { skipBaseline: skipMarkets });
  await backfillGithubFromCmc(CMC_API_KEY, rows, forcedBySymbol);
  // --skip / --force: reuse coins.json markets; do not scrape exchanges.
  if (!skipMarkets) {
    await appendMissingBuyMarkets(rows);
  } else {
    console.log(`[skip] skipping cmc-web exchanges/markets fill`);
  }

  if (noAi) {
    await writeJson(paths.cache, cache);
    await persistCoins(rows, "final (--no-ai)");
    // After market scrape, before CoinGecko github backfill.
    await writeCapitalizationDistribution(rows);
    await backfillGithubFromCoingecko(rows, forcedBySymbol);
    console.log(`[done] ${rows.length} coins (markets only, no AI)`);
    return;
  }

  const todayIso = new Date().toISOString();
  let aiDone = 0;
  let aiSkipped = 0;
  let aiFailed = 0;

  // AI order: coins from coins-forced.json first, then the rest.
  const forcedKeys = new Set(forcedBySymbol.keys());
  const withIndex = merged.map((coin, index) => ({ coin, index }));
  const forcedFirst = withIndex.filter(({ coin }) =>
    forcedKeys.has(coin.symbol.toLowerCase())
  );
  let aiOrder = [
    ...forcedFirst,
    ...withIndex.filter(({ coin }) => !forcedKeys.has(coin.symbol.toLowerCase())),
  ];

  if (forceTicker) {
    aiOrder = aiOrder.filter(
      ({ coin }) => coin.symbol.toUpperCase() === forceTicker
    );
    if (aiOrder.length === 0) {
      throw new Error(
        `--force=${forceTicker} not found in coins.json / forced list`
      );
    }
    console.log(`[ai] force-checking ${forceTicker} only`);
  } else {
    console.log(
      `[ai] starting checks for ${aiOrder.length} coins (forced first: ${forcedFirst.length})`
    );
  }

  const jobs = [];
  let skippedByFlag = 0;
  let skippedFresh = 0;
  for (let step = 0; step < aiOrder.length; step += 1) {
    const { coin, index: i } = aiOrder[step];
    const n = `${step + 1}/${aiOrder.length}`;
    const key = coin.symbol.toLowerCase();
    const wasPresentBefore = previousSet.has(key);
    const cached = cache[key];
    const ttl = ttlDays(coin);

    const stale = isStale(cached?.lastCheckedAt, ttl);
    const plannedSoon = nearPlannedDate(cached);
    const unchecked =
      needsFirstAiCheck(cached) || needsFirstAiCheck(rows[i]);
    const needAi = forceTicker
      ? true
      : unchecked || !wasPresentBefore || stale || plannedSoon;
    // --skip never bypasses coins that still say "No AI check yet."
    const skipByFlag = !forceTicker && !unchecked && step < skip;

    if (needAi && !skipByFlag) {
      jobs.push({ coin, i, n, key });
      continue;
    }

    aiSkipped += 1;
    if (skipByFlag) skippedByFlag += 1;
    else skippedFresh += 1;
    const reason = skipByFlag ? "--skip" : "cache fresh";
    // Progress every `--jobs` skips (never a hardcoded ×10).
    if (aiSkipped === 1 || aiSkipped % concurrency === 0) {
      console.log(`[ai] ${n} ${coin.symbol} skip (${reason})`);
    }
    const st = statusesOrDefault(cached);
    rows[i] = {
      ...rows[i],
      signatures: st.signatures,
      addresses: st.addresses,
      transactions: st.transactions,
      lastCheckedAt: st.lastCheckedAt,
    };
  }

  const batchSize = Math.max(1, concurrency);
  const batchCount = Math.ceil(jobs.length / batchSize) || 0;
  console.log(
    `[ai] skipped=${aiSkipped} (--skip=${skippedByFlag}, cache fresh=${skippedFresh}); ` +
      `queue=${jobs.length} jobs=${batchSize} batches=${batchCount}`
  );

  const applyStatuses = (i, key, statuses, saveToCache) => {
    if (saveToCache) cache[key] = statuses;
    const st = statusesOrDefault(statuses);
    rows[i] = {
      ...rows[i],
      signatures: st.signatures,
      addresses: st.addresses,
      transactions: st.transactions,
      lastCheckedAt: st.lastCheckedAt,
    };
  };

  let fatalAiError = null;
  let flushBatch = 0;
  for (let offset = 0; offset < jobs.length; offset += batchSize) {
    if (fatalAiError) break;
    const batch = jobs.slice(offset, offset + batchSize);
    console.log(
      `[ai] batch ${flushBatch + 1}/${batchCount} starting ${batch.length} chats`
    );

    await Promise.all(
      batch.map(async (job) => {
        if (fatalAiError) return;
        const { coin, i, n, key } = job;
        console.log(`[ai] ${n} ${coin.symbol} checking…`);
        let statuses = cache[key];
        try {
          statuses = await analyzeCoinWithXai(XAI_API_KEY, coin, todayIso, {
            logExchange: Boolean(forceTicker),
          });
          applyStatuses(i, key, statuses, true);
          aiDone += 1;
          console.log(
            `[ai] ${n} ${coin.symbol} done ` +
              `${formatStatusLog("sig", statuses.signatures)} ` +
              `${formatStatusLog("addr", statuses.addresses)} ` +
              `${formatStatusLog("tx", statuses.transactions)}`
          );
        } catch (err) {
          console.error(`[ai] ${n} ${coin.symbol} failed: ${err.message}`);
          if (isFatalAiAuthError(err)) {
            fatalAiError = new Error(
              `xAI auth failed — fix XAI_API_KEY in .env (console.x.ai). Stopping so we don't burn all ${merged.length} coins. Last error: ${err.message}`
            );
            return;
          }
          if (!statuses) {
            statuses = {
              signatures: {
                ...defaultStatus(),
                nore: `AI check failed: ${err.message}`,
              },
              addresses: {
                ...defaultStatus(),
                nore: `AI check failed: ${err.message}`,
              },
              transactions: {
                ...defaultStatus(),
                nore: `AI check failed: ${err.message}`,
              },
              lastCheckedAt: new Date().toISOString(),
            };
          }
          applyStatuses(i, key, statuses, false);
          aiFailed += 1;
        }
      })
    );

    flushBatch += 1;
    await writeJson(paths.cache, cache);
    await persistCoins(rows, `after ai batch ${flushBatch} (n=${batch.length})`);
  }

  if (fatalAiError) throw fatalAiError;

  console.log(`[ai] finished: checked=${aiDone} skipped=${aiSkipped} failed=${aiFailed}`);
  await writeJson(paths.cache, cache);
  await persistCoins(rows, "final");
  // After market scrape (+ AI), before CoinGecko github backfill.
  const stats = await writeCapitalizationDistribution(rows);
  // Refresh favicon again with fresh stats when this run requested/needed it.
  if (needFavicon) {
    await updateFaviconFromStats(stats, "fresh stats");
  }
  // Slow CG github last — skip on --force (AI-only).
  if (!forceTicker) {
    await backfillGithubFromCoingecko(rows, forcedBySymbol);
  } else {
    console.log(`[force] skipping CoinGecko github backfill`);
  }
  console.log(`[done] ${rows.length} coins`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
