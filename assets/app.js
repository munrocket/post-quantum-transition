const PAGE_SIZE = 100;
const GITHUB_REPO = "munrocket/post-quantum-transition";
const SORT_KEYS = new Set([
  "coin",
  "marketCap",
  "signatures",
  "addresses",
  "transactions",
  "github",
  "lastChecked",
]);

const state = {
  coins: [],
  exchanges: {},
  search: "",
  filter: "all",
  sortKey: "signatures",
  sortDir: "asc",
  page: 1,
};

function pageRangeLabel(page) {
  const start = (page - 1) * PAGE_SIZE + 1;
  const end = page * PAGE_SIZE;
  return `${start}-${end}`;
}

function pageFromRangeLabel(label) {
  const m = String(label || "").match(/^(\d+)-(\d+)$/);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 1 || end !== start + PAGE_SIZE - 1) return null;
  if ((start - 1) % PAGE_SIZE !== 0) return null;
  return (start - 1) / PAGE_SIZE + 1;
}

function defaultSortDir(key) {
  if (key === "coin" || key === "lastChecked") return "asc";
  if (key === "signatures" || key === "addresses" || key === "transactions") {
    return "asc";
  }
  if (key === "github") return "desc";
  return "desc";
}

function readUrlState() {
  const params = new URLSearchParams(window.location.search);
  const sort = params.get("sort");
  if (SORT_KEYS.has(sort)) state.sortKey = sort;

  const dir = params.get("dir");
  if (dir === "asc" || dir === "desc") state.sortDir = dir;
  else state.sortDir = defaultSortDir(state.sortKey);

  const page = pageFromRangeLabel(params.get("page"));
  if (page) state.page = page;
}

function writeUrlState() {
  const params = new URLSearchParams(window.location.search);
  params.set("page", pageRangeLabel(state.page));
  params.set("sort", state.sortKey);
  params.set("dir", state.sortDir);

  const next = `${window.location.pathname}?${params.toString()}${window.location.hash}`;
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (next !== current) {
    history.replaceState(null, "", next);
  }
}

function formatCap(value) {
  if (value == null) return "n/a";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

function marketsFor(coin) {
  return Array.isArray(coin?.markets) ? coin.markets.filter(Boolean).slice(0, 10) : [];
}

function exchangeLabel(shortname) {
  return state.exchanges[shortname]?.name || shortname;
}

function exchangeUrl(shortname) {
  return state.exchanges[shortname]?.url || null;
}

function marketsHint(coin) {
  const list = marketsFor(coin);
  if (!list.length) return "No buy markets listed yet.";
  const lines = ["Buy on:"];
  for (const slug of list) {
    lines.push(`• ${exchangeLabel(slug)}`);
  }
  lines.push(`Click → open ${exchangeLabel(list[0])}`);
  return lines.join("\n");
}

function forceIssueUrl(coin) {
  const sym = String(coin.symbol || "").toUpperCase();
  const title = `Force recheck: ${sym}`;
  const body = [
    `Please re-run the AI check for **${sym}** (${coin.name}).`,
    "",
    "```bash",
    `node scripts/update-data.mjs --force=${sym}`,
    "```",
    "",
    "Reason:",
    "- <fill gap>",
    "- <fill gap>",
    "- <fill gap>",
    "",
  ].join("\n");
  const params = new URLSearchParams({ title, body });
  return `https://github.com/${GITHUB_REPO}/issues/new?${params.toString()}`;
}

function forceHint(coin) {
  const sym = String(coin.symbol || "").toUpperCase();
  return [
    "Click to open a GitHub issue with:",
    `node scripts/update-data.mjs --force=${sym}`,
  ].join("\n");
}

function formatDate(value) {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) {
    const raw = String(value);
    return raw.length >= 10 ? raw.slice(0, 10) : raw;
  }
  return d.toISOString().slice(0, 10);
}

function formatDateShort(value) {
  const full = formatDate(value);
  if (!full || full === "-") return "-";
  // YYYY-MM-DD or YYYY-MM → MM/YY
  const m = full.match(/^(\d{2})(\d{2})-(\d{2})/);
  if (m) return `${m[3]}/${m[2]}`;
  return full;
}

function dualText(full, short) {
  return `<span class="txt-full">${full}</span><span class="txt-short">${short}</span>`;
}

function isUnchecked(statusObj) {
  if (!statusObj) return true;
  return /No AI check yet/i.test(String(statusObj.nore || ""));
}

function statusVisual(statusObj) {
  if (isUnchecked(statusObj)) {
    return {
      cls: "status-gray",
      text: "unchecked",
      short: "—",
      kind: "unchecked",
    };
  }
  if (statusObj.status === "yes") {
    return {
      cls: "status-green",
      text: "post-quantum",
      short: "PQ",
      kind: "post-quantum",
    };
  }
  if (statusObj.status === "no" && statusObj.plannedDate) {
    const full = statusObj.plannedDate;
    return {
      cls: "status-yellow",
      text: full,
      short: formatDateShort(full),
      kind: "planned",
    };
  }
  return {
    cls: "status-red",
    text: "vulnerable",
    short: "no-PQ",
    kind: "vulnerable",
  };
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function statusHint(label, statusObj) {
  if (isUnchecked(statusObj)) return `${label}: No AI check yet.`;
  const vis = statusVisual(statusObj);
  const lines = [`${label}`];
  if (vis.kind === "post-quantum") {
    lines.push("Result: post-quantum in production.");
  } else if (vis.kind === "planned") {
    lines.push(`Result: not post-quantum yet; planned ${statusObj.plannedDate}.`);
  } else {
    lines.push("Result: not post-quantum yet.");
  }
  if (statusObj.nore) lines.push(`Why: ${statusObj.nore}`);
  const sources = (statusObj.sources || []).filter(Boolean);
  if (sources.length) lines.push(`Sources: ${sources.join(" · ")}`);
  if (statusObj.checkedAt) lines.push(`Checked: ${formatDate(statusObj.checkedAt)}`);
  return lines.join("\n");
}

function fieldKinds(coin) {
  return [coin.signatures, coin.addresses, coin.transactions].map(
    (s) => statusVisual(s).kind
  );
}

function isFullyGreen(coin) {
  return fieldKinds(coin).every((k) => k === "post-quantum");
}

function isPartiallyGreen(coin) {
  const kinds = fieldKinds(coin);
  const pq = kinds.filter((k) => k === "post-quantum").length;
  return pq > 0 && pq < 3;
}

const STATUS_RANK = {
  "post-quantum": 0,
  planned: 1,
  vulnerable: 2,
  unchecked: 3,
};

function statusRank(statusObj) {
  return STATUS_RANK[statusVisual(statusObj).kind] ?? 99;
}

function rowMatch(coin, search, filterValue) {
  const text = `${coin.name} ${coin.symbol}`.toLowerCase();
  if (!text.includes(search)) return false;
  if (filterValue === "all") return true;

  const kinds = fieldKinds(coin);
  if (filterValue === "post-quantum") {
    return isFullyGreen(coin);
  }
  if (filterValue === "planned") {
    // Planned dates and/or partially post-quantum (not fully PQ).
    return (
      !isFullyGreen(coin) &&
      (kinds.includes("planned") || isPartiallyGreen(coin))
    );
  }
  if (filterValue === "vulnerable") {
    return kinds.some((k) => k === "vulnerable");
  }
  return kinds.some((k) => k === filterValue);
}

function marketCapCmp(a, b) {
  return (b.marketCapUsd ?? -1) - (a.marketCapUsd ?? -1);
}

function compareCoins(a, b, sortKey, sortDir) {
  const dir = sortDir === "asc" ? 1 : -1;
  const statusKeys = new Set(["signatures", "addresses", "transactions"]);

  // Primary key, then always market cap (high → low) as the stable secondary sort.
  let cmp = 0;
  if (statusKeys.has(sortKey)) {
    const aFull = isFullyGreen(a) ? 0 : 1;
    const bFull = isFullyGreen(b) ? 0 : 1;
    if (aFull !== bFull) cmp = aFull - bFull;
    else cmp = (statusRank(a[sortKey]) - statusRank(b[sortKey])) * dir;
  } else if (sortKey === "coin") {
    cmp =
      String(a.name || "").localeCompare(String(b.name || ""), undefined, {
        sensitivity: "base",
      }) * dir;
  } else if (sortKey === "marketCap") {
    cmp = marketCapCmp(a, b) * (sortDir === "asc" ? -1 : 1);
  } else if (sortKey === "github") {
    const aFull = isFullyGreen(a) ? 0 : 1;
    const bFull = isFullyGreen(b) ? 0 : 1;
    if (aFull !== bFull) cmp = aFull - bFull;
    else cmp = ((a.githubUrl ? 1 : 0) - (b.githubUrl ? 1 : 0)) * dir;
  } else if (sortKey === "lastChecked") {
    const at = a.lastCheckedAt ? Date.parse(a.lastCheckedAt) : 0;
    const bt = b.lastCheckedAt ? Date.parse(b.lastCheckedAt) : 0;
    cmp = (at - bt) * dir;
  }

  if (cmp !== 0) return cmp;
  return marketCapCmp(a, b);
}

function getVisibleCoins() {
  const search = state.search.trim().toLowerCase();
  const filtered = state.coins.filter((coin) =>
    rowMatch(coin, search, state.filter)
  );
  filtered.sort((a, b) => compareCoins(a, b, state.sortKey, state.sortDir));
  return filtered;
}

function updateSortHeaders() {
  for (const th of document.querySelectorAll("th.sortable")) {
    const key = th.dataset.sort;
    th.classList.toggle("sorted", key === state.sortKey);
    th.dataset.dir = key === state.sortKey ? state.sortDir : "";
    const arrow =
      key === state.sortKey ? (state.sortDir === "asc" ? " ▲" : " ▼") : " ↕";
    let marker = th.querySelector(".sort-marker");
    if (!marker) {
      marker = document.createElement("span");
      marker.className = "sort-marker";
      th.appendChild(marker);
    }
    marker.textContent = arrow;
  }
}

function renderPager(total, pageCount) {
  const pager = document.getElementById("pager");
  if (!pager) return;
  if (pageCount <= 1) {
    pager.innerHTML = total
      ? `<span class="meta">${total} coins</span>`
      : `<span class="meta">No coins match</span>`;
    return;
  }
  const from = (state.page - 1) * PAGE_SIZE + 1;
  const to = Math.min(state.page * PAGE_SIZE, total);
  pager.innerHTML = `
    <button type="button" id="prevPage" ${state.page <= 1 ? "disabled" : ""}>Prev</button>
    <span class="meta">${from}–${to} of ${total}</span>
    <button type="button" id="nextPage" ${state.page >= pageCount ? "disabled" : ""}>Next</button>
  `;
  document.getElementById("prevPage")?.addEventListener("click", () => {
    state.page -= 1;
    render();
  });
  document.getElementById("nextPage")?.addEventListener("click", () => {
    state.page += 1;
    render();
  });
}

function render() {
  const body = document.getElementById("coinsBody");
  body.innerHTML = "";

  const visible = getVisibleCoins();
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  if (state.page > pageCount) state.page = pageCount;
  if (state.page < 1) state.page = 1;

  const start = (state.page - 1) * PAGE_SIZE;
  const pageCoins = visible.slice(start, start + PAGE_SIZE);

  writeUrlState();
  updateSortHeaders();
  renderPager(visible.length, pageCount);

  for (const coin of pageCoins) {
    const tr = document.createElement("tr");
    const sig = statusVisual(coin.signatures);
    const addr = statusVisual(coin.addresses);
    const tx = statusVisual(coin.transactions);
    if (isFullyGreen(coin)) tr.classList.add("fully-pq");

    const logo = coin.logoPath || "assets/logo.svg";
    const gh = coin.githubUrl;
    const ghCell = gh
      ? `<a class="repo-star tippable" href="${escapeAttr(gh)}" target="_blank" rel="noreferrer noopener" data-tip="${escapeAttr(gh)}" aria-label="GitHub repository">★</a>`
      : `<span class="meta">—</span>`;
    const buyMarkets = marketsFor(coin);
    const firstBuyUrl = buyMarkets.length ? exchangeUrl(buyMarkets[0]) : null;
    const buyCls = buyMarkets.length ? "tippable market-buy" : "tippable";
    const buyAttrs = firstBuyUrl
      ? ` data-buy-url="${escapeAttr(firstBuyUrl)}" data-tip="${escapeAttr(marketsHint(coin))}" role="link" tabindex="0"`
      : ` data-tip="${escapeAttr(marketsHint(coin))}"`;
    const sym = String(coin.symbol || "").toUpperCase();
    const checkedFull = formatDate(coin.lastCheckedAt);
    const checkedShort = formatDateShort(coin.lastCheckedAt);
    tr.innerHTML = `
      <td>
        <span class="coin-cell">
          <img class="logo" src="${logo}" alt="" loading="lazy">
          <span class="coin-name ${buyCls}"${buyAttrs}>${dualText(
            `${coin.name} <small>(${sym})</small>`,
            sym
          )}</span>
        </span>
      </td>
      <td><span class="market-cap ${buyCls}"${buyAttrs}>${formatCap(coin.marketCapUsd)}</span></td>
      <td><span class="status tippable ${sig.cls}" data-tip="${escapeAttr(statusHint("Signatures", coin.signatures))}">${dualText(sig.text, sig.short)}</span></td>
      <td><span class="status tippable ${addr.cls}" data-tip="${escapeAttr(statusHint("Addresses", coin.addresses))}">${dualText(addr.text, addr.short)}</span></td>
      <td><span class="status tippable ${tx.cls}" data-tip="${escapeAttr(statusHint("Transactions", coin.transactions))}">${dualText(tx.text, tx.short)}</span></td>
      <td class="github-cell">${ghCell}</td>
      <td><a class="checked-link tippable" href="${escapeAttr(forceIssueUrl(coin))}" target="_blank" rel="noreferrer noopener" data-tip="${escapeAttr(forceHint(coin))}">${dualText(checkedFull, checkedShort)}</a></td>
    `;
    body.appendChild(tr);
  }
}

const TIP_SHOW_MS = 80;
let tipTimer = null;

function hideTip() {
  clearTimeout(tipTimer);
  tipTimer = null;
  const tip = document.getElementById("tip");
  if (!tip) return;
  tip.hidden = true;
  tip.textContent = "";
}

function placeTip(tip, clientX, clientY) {
  const pad = 12;
  tip.hidden = false;
  const rect = tip.getBoundingClientRect();
  let left = clientX + pad;
  let top = clientY + pad;
  if (left + rect.width > window.innerWidth - 8) {
    left = clientX - rect.width - pad;
  }
  if (top + rect.height > window.innerHeight - 8) {
    top = clientY - rect.height - pad;
  }
  tip.style.left = `${Math.max(8, left)}px`;
  tip.style.top = `${Math.max(8, top)}px`;
}

function showTipFor(el, clientX, clientY) {
  const tip = document.getElementById("tip");
  if (!tip || !el) return;
  const text = el.getAttribute("data-tip");
  if (!text) return;
  clearTimeout(tipTimer);
  tipTimer = setTimeout(() => {
    tip.textContent = text;
    placeTip(tip, clientX, clientY);
  }, TIP_SHOW_MS);
}

function bindFastTips() {
  const tip = document.getElementById("tip");
  if (!tip) return;

  const canHover = window.matchMedia("(hover: hover) and (pointer: fine)");

  // Desktop: hover tips
  document.addEventListener("pointerover", (e) => {
    if (!canHover.matches) return;
    const el = e.target.closest?.(".tippable");
    if (!el) return;
    showTipFor(el, e.clientX, e.clientY);
  });

  document.addEventListener("pointermove", (e) => {
    if (!canHover.matches || tip.hidden) return;
    const el = e.target.closest?.(".tippable");
    if (!el) return;
    placeTip(tip, e.clientX, e.clientY);
  });

  document.addEventListener("pointerout", (e) => {
    if (!canHover.matches) return;
    const el = e.target.closest?.(".tippable");
    if (!el) return;
    const next = e.relatedTarget?.closest?.(".tippable");
    if (next === el) return;
    hideTip();
  });

  // Mobile: tap to show hint (no text selection)
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (canHover.matches) return;
      if (e.pointerType && e.pointerType !== "touch" && e.pointerType !== "pen") {
        return;
      }
      const el = e.target.closest?.(".tippable");
      if (!el) {
        hideTip();
        return;
      }
      showTipFor(el, e.clientX, e.clientY);
    },
    { passive: true }
  );

  document.addEventListener(
    "contextmenu",
    (e) => {
      if (e.target.closest?.(".tippable, td, th")) e.preventDefault();
    },
    true
  );

  document.addEventListener("scroll", hideTip, true);
}

function bindMarketBuyClicks() {
  document.addEventListener("click", (e) => {
    const el = e.target.closest?.(".market-buy[data-buy-url]");
    if (!el) return;
    const url = el.getAttribute("data-buy-url");
    if (!url) return;
    e.preventDefault();
    window.open(url, "_blank", "noopener,noreferrer");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const el = e.target.closest?.(".market-buy[data-buy-url]");
    if (!el) return;
    const url = el.getAttribute("data-buy-url");
    if (!url) return;
    e.preventDefault();
    window.open(url, "_blank", "noopener,noreferrer");
  });
}

function setSort(key) {
  if (state.sortKey === key) {
    state.sortDir = state.sortDir === "asc" ? "desc" : "asc";
  } else {
    state.sortKey = key;
    state.sortDir = defaultSortDir(key);
  }
  state.page = 1;
  render();
}

async function main() {
  readUrlState();

  const coinsRes = await fetch("data/coins.json", { cache: "no-store" });
  if (!coinsRes.ok) throw new Error(`HTTP ${coinsRes.status} for data/coins.json`);
  state.coins = await coinsRes.json();

  try {
    const exRes = await fetch("data/exchanges.json", { cache: "no-store" });
    if (exRes.ok) state.exchanges = await exRes.json();
  } catch {
    state.exchanges = {};
  }

  const searchInput = document.getElementById("searchInput");
  const statusFilter = document.getElementById("statusFilter");
  searchInput.addEventListener("input", () => {
    state.search = searchInput.value;
    state.page = 1;
    render();
  });
  statusFilter.addEventListener("change", () => {
    state.filter = statusFilter.value;
    state.page = 1;
    render();
  });

  for (const th of document.querySelectorAll("th.sortable")) {
    th.addEventListener("click", () => setSort(th.dataset.sort));
  }

  window.addEventListener("popstate", () => {
    readUrlState();
    render();
  });

  bindFastTips();
  bindMarketBuyClicks();
  render();
}

main().catch((err) => {
  const pager = document.getElementById("pager");
  if (pager) pager.textContent = `Failed to load data: ${err.message}`;
  console.error(err);
});
