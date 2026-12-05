export async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchJsonWithRetry(url, options = {}, retries = 3) {
  let delayMs = 1200;
  for (let i = 0; i <= retries; i += 1) {
    const res = await fetch(url, options);
    if (res.ok) {
      return res.json();
    }
    if (i === retries) {
      const text = await res.text();
      throw new Error(`HTTP ${res.status} for ${url}: ${text}`);
    }
    // CoinGecko free tier: back off harder on rate limits.
    const wait = res.status === 429 ? Math.max(delayMs, 30000) : delayMs;
    await sleep(wait);
    delayMs *= 2;
  }
  throw new Error(`Failed to fetch ${url}`);
}
