import path from "node:path";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { readJson, writeJson, fileExists } from "./utils/io.mjs";
import {
  fetchTop300FromCmc,
  fillMissingMarketCapsFromCmc,
} from "./providers/cmc.mjs";
import {
  fetchCoingeckoMarkets,
  fetchCoingeckoByIds,
  fillMissingMarketCaps,
  mapMarketData,
} from "./providers/coingecko.mjs";
import { analyzeCoinWithXai } from "./providers/xai.mjs";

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
const SITE_DIR = path.join(root, "site");
const LOGO_DIR = path.join(SITE_DIR, "assets", "logos", "coins");
const DEFAULT_CONCURRENCY = 1;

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
  return 30;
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

function isUncheckedStatus(s) {
  if (!s) return true;
  if (!s.checkedAt) return true;
  return /No AI check yet/i.test(String(s.nore || ""));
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
  let concurrency = DEFAULT_CONCURRENCY;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--skip") {
      // Bare --skip / --skip=0: reuse coins.json (no CMC/CoinGecko), run all AI.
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
    }
  }
  return { skip, skipMarkets, forceTicker, concurrency };
}

function rowToAiCoin(row, forcedBySymbol) {
  const forced = forcedBySymbol.get(String(row.symbol || "").toLowerCase());
  return {
    source: row.source || (forced ? "forced" : "top300"),
    rank: row.rank ?? null,
    cmcId: typeof row.id === "number" ? row.id : null,
    coingeckoId: forced?.coingeckoId || null,
    symbol: row.symbol,
    name: row.name,
    cmcLogoUrl: null,
  };
}

function sortRows(rows) {
  return [...rows].sort((a, b) => {
    if (a.rank == null && b.rank == null) return a.symbol.localeCompare(b.symbol);
    if (a.rank == null) return 1;
    if (b.rank == null) return -1;
    return a.rank - b.rank;
  });
}

function statusesOrDefault(statuses) {
  if (statuses?.signatures && statuses?.addresses && statuses?.transactions) {
    return {
      signatures: statuses.signatures,
      addresses: statuses.addresses,
      transactions: statuses.transactions,
      lastCheckedAt: statuses.lastCheckedAt ?? null,
      lastForcedAt: statuses.lastForcedAt,
    };
  }
  return {
    signatures: defaultStatus(),
    addresses: defaultStatus(),
    transactions: defaultStatus(),
    lastCheckedAt: null,
  };
}

function buildCoinRow(coin, { cg = null, statuses = null, marketCapUpdatedAt = null } = {}) {
  const st = statusesOrDefault(statuses);
  const fromCg = cg?.market_cap;
  const fromCmc = coin.marketCapUsd;
  // Prefer CoinGecko; if no CG id / no CG market cap, fall back to CMC.
  const marketCapUsd = fromCg ?? fromCmc ?? null;
  const marketCapSource =
    fromCg != null ? "coingecko" : fromCmc != null ? "cmc" : "coingecko";
  return {
    id: coin.cmcId || cg?.id || coin.symbol,
    source: coin.source,
    rank: coin.rank,
    symbol: coin.symbol,
    name: coin.name,
    logoPath: `assets/logos/coins/${coin.symbol.toLowerCase()}.png`,
    marketCapUsd,
    marketCapSource,
    marketCapUpdatedAt,
    signatures: st.signatures,
    addresses: st.addresses,
    transactions: st.transactions,
    lastCheckedAt: st.lastCheckedAt,
  };
}

async function persistCoins(rows, note) {
  // Keep caller rows in merged order; only the file is rank-sorted.
  const sorted = sortRows(rows);
  await writeJson(paths.coins, sorted);
  await writeJson(paths.sources, {
    generatedAt: new Date().toISOString(),
    totalCoins: sorted.length,
    top300Count: sorted.filter((r) => r.source === "top300").length,
    forcedCount: sorted.filter((r) => r.source === "forced").length,
    notes: `Generated by scripts/update-data.mjs (${note})`,
  });
  console.log(`[coins] wrote ${sorted.length} (${note})`);
}

async function main() {
  await loadDotEnv();
  const { skip, skipMarkets, forceTicker, concurrency } = parseCliArgs(
    process.argv.slice(2)
  );
  const CMC_API_KEY = process.env.CMC_API_KEY;
  const XAI_API_KEY = process.env.XAI_API_KEY;
  if (!XAI_API_KEY) {
    throw new Error("Missing secret: XAI_API_KEY");
  }
  if (!skipMarkets && !CMC_API_KEY) {
    throw new Error("Missing secret: CMC_API_KEY (or pass --skip/--force to reuse coins.json)");
  }
  console.log(
    `[env] XAI_API_KEY loaded (${XAI_API_KEY.slice(0, 8)}… len=${XAI_API_KEY.length})`
  );
  if (forceTicker) {
    console.log(`[force] AI-only recheck for ${forceTicker} (no CMC / CoinGecko)`);
  } else if (skipMarkets) {
    console.log(
      skip > 0
        ? `[skip] --skip=${skip}: reusing coins.json (no CMC / CoinGecko); AI skip first ${skip}`
        : `[skip] --skip=0: reusing coins.json (no CMC / CoinGecko); AI for all due coins`
    );
  }
  console.log(`[ai] concurrency=${concurrency}`);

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
  const forcedList = await readJson(paths.forced, { coins: [] });
  const forcedBySymbol = new Map(
    (forcedList.coins || [])
      .filter((c) => c?.symbol)
      .map((c) => [String(c.symbol).toLowerCase(), c])
  );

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
        coingeckoId: extra.coingeckoId || null,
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
    console.log("[cmc] fetching top 300");
    const top300 = await fetchTop300FromCmc(CMC_API_KEY);
    console.log(`[cmc] got ${top300.length} coins`);
    merged = mergeCoins(top300, forcedList.coins || []);
    console.log(`[merge] ${merged.length} coins (${top300.length} top300 + forced)`);

    // Snapshot right after CMC so the site has the coin list even if later steps abort.
    rows = merged.map((coin) =>
      buildCoinRow(coin, { statuses: cache[coin.symbol.toLowerCase()] || null })
    );
    await persistCoins(rows, "after cmc");

    // CoinGecko keyless public API (market caps); no API key.
    const cgTop = await fetchCoingeckoMarkets();
    const missingIds = merged
      .filter((c) => c.coingeckoId && !cgTop.some((g) => g.id === c.coingeckoId))
      .map((c) => c.coingeckoId);
    const cgForced = await fetchCoingeckoByIds(missingIds);
    const cgMarkets = await fillMissingMarketCaps(merged, [...cgTop, ...cgForced]);

    // Coins with no CoinGecko id/mc (CET, some forced PQ names, …): pull CMC quotes.
    for (const coin of merged) {
      const cg = mapMarketData(coin, cgMarkets);
      if (cg?.market_cap != null) {
        coin.marketCapUsd = cg.market_cap;
      }
    }
    await fillMissingMarketCapsFromCmc(CMC_API_KEY, merged);

    const marketCapUpdatedAt = new Date().toISOString();
    let cmcMcFallback = 0;
    for (let i = 0; i < merged.length; i += 1) {
      const coin = merged[i];
      const cg = mapMarketData(coin, cgMarkets);
      const key = coin.symbol.toLowerCase();
      rows[i] = buildCoinRow(coin, {
        cg,
        statuses: cache[key] || null,
        marketCapUpdatedAt,
      });
      if (rows[i].marketCapSource === "cmc") cmcMcFallback += 1;
      await downloadLogoIfMissing(
        coin.cmcLogoUrl || cg?.image,
        path.join(LOGO_DIR, `${coin.symbol.toLowerCase()}.png`)
      );
    }
    if (cmcMcFallback > 0) {
      console.log(`[cmc] market_cap fallback used for ${cmcMcFallback} coins (no CoinGecko mc)`);
    }
    await persistCoins(rows, "after coingecko");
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
  for (let step = 0; step < aiOrder.length; step += 1) {
    const { coin, index: i } = aiOrder[step];
    const n = `${step + 1}/${aiOrder.length}`;
    const key = coin.symbol.toLowerCase();
    const wasPresentBefore = previousSet.has(key);
    const cached = cache[key];
    const ttl = ttlDays(coin);

    const monthlyDue =
      (coin.source === "forced" || forcedKeys.has(key)) &&
      isStale(cached?.lastForcedAt, 30);

    const stale = isStale(cached?.lastCheckedAt, ttl);
    const plannedSoon = nearPlannedDate(cached);
    const unchecked =
      needsFirstAiCheck(cached) || needsFirstAiCheck(rows[i]);
    const needAi = forceTicker
      ? true
      : unchecked || !wasPresentBefore || stale || plannedSoon || monthlyDue;
    // --skip never bypasses coins that still say "No AI check yet."
    const skipByFlag = !forceTicker && !unchecked && step < skip;

    if (needAi && !skipByFlag) {
      jobs.push({ coin, i, n, key, monthlyDue });
      continue;
    }

    aiSkipped += 1;
    const reason = skipByFlag ? `--skip` : "cache fresh";
    if (aiSkipped <= concurrency || aiSkipped % (concurrency * 10) === 0) {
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

  const batchSize = concurrency;
  const batchCount = Math.ceil(jobs.length / batchSize) || 0;
  console.log(
    `[ai] queue=${jobs.length} batchSize=${Math.min(batchSize, jobs.length || 1)} batches=${batchCount}`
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
        const { coin, i, n, key, monthlyDue } = job;
        console.log(`[ai] ${n} ${coin.symbol} checking…`);
        let statuses = cache[key];
        try {
          statuses = await analyzeCoinWithXai(XAI_API_KEY, coin, todayIso, {
            logExchange: Boolean(forceTicker),
          });
          if (monthlyDue || forceTicker) {
            if (coin.source === "forced" || forcedKeys.has(key)) {
              statuses.lastForcedAt = new Date().toISOString();
            }
          }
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
  console.log(`[done] ${rows.length} coins`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
