function formatCap(value) {
  if (value == null) return "n/a";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    maximumFractionDigits: 2,
  }).format(value);
}

function formatDate(value) {
  if (!value) return "-";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function statusVisual(statusObj) {
  if (!statusObj) return { cls: "status-red", text: "vulnerable", kind: "vulnerable" };
  if (statusObj.status === "yes") return { cls: "status-green", text: "post-quantum", kind: "post-quantum" };
  if (statusObj.status === "no" && statusObj.plannedDate) {
    return { cls: "status-yellow", text: statusObj.plannedDate, kind: "planned" };
  }
  return { cls: "status-red", text: "vulnerable", kind: "vulnerable" };
}

function escapeAttr(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function statusHint(label, statusObj) {
  if (!statusObj) return `${label}: no AI data yet.`;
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

function rowMatch(coin, search, filterValue) {
  const text = `${coin.name} ${coin.symbol}`.toLowerCase();
  const searchOk = text.includes(search);
  if (!searchOk) return false;
  if (filterValue === "all") return true;
  const fields = [coin.signatures, coin.addresses, coin.transactions].map(statusVisual);
  return fields.some((f) => f.kind === filterValue);
}

function renderTable(coins, search = "", filter = "all") {
  const body = document.getElementById("coinsBody");
  body.innerHTML = "";
  const normalizedSearch = search.trim().toLowerCase();

  const filtered = coins.filter((coin) => rowMatch(coin, normalizedSearch, filter));
  for (const coin of filtered) {
    const tr = document.createElement("tr");
    const sig = statusVisual(coin.signatures);
    const addr = statusVisual(coin.addresses);
    const tx = statusVisual(coin.transactions);
    if (sig.kind === "post-quantum" && addr.kind === "post-quantum" && tx.kind === "post-quantum") {
      tr.classList.add("fully-pq");
    }

    tr.innerHTML = `
      <td><img class="logo" src="${coin.logoPath || "assets/logo.svg"}" alt="${coin.symbol}" loading="lazy"></td>
      <td>${coin.name} <small>(${coin.symbol})</small></td>
      <td>${formatCap(coin.marketCapUsd)}</td>
      <td><span class="status ${sig.cls}" title="${escapeAttr(statusHint("Signatures", coin.signatures))}">${sig.text}</span></td>
      <td><span class="status ${addr.cls}" title="${escapeAttr(statusHint("Addresses", coin.addresses))}">${addr.text}</span></td>
      <td><span class="status ${tx.cls}" title="${escapeAttr(statusHint("Transactions", coin.transactions))}">${tx.text}</span></td>
      <td>${formatDate(coin.lastCheckedAt)}</td>
    `;
    body.appendChild(tr);
  }
}

async function main() {
  const res = await fetch("data/coins.json", { cache: "no-store" });
  const coins = await res.json();
  const srcRes = await fetch("data/sources.json", { cache: "no-store" });
  const sources = await srcRes.json();
  document.getElementById("lastUpdated").textContent = `Updated: ${formatDate(sources.generatedAt)}`;

  const searchInput = document.getElementById("searchInput");
  const statusFilter = document.getElementById("statusFilter");
  const rerender = () => renderTable(coins, searchInput.value, statusFilter.value);
  searchInput.addEventListener("input", rerender);
  statusFilter.addEventListener("change", rerender);
  rerender();
}

main().catch((err) => {
  const meta = document.getElementById("lastUpdated");
  meta.textContent = `Failed to load data: ${err.message}`;
});
