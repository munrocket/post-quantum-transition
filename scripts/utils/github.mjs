/** Normalize a github.com URL down to https://github.com/org[/repo]. */
export function normalizeGithubUrl(raw) {
  if (!raw || typeof raw !== "string") return null;
  let url = raw.trim();
  if (!url) return null;
  if (url.startsWith("git@github.com:")) {
    url = `https://github.com/${url.slice("git@github.com:".length)}`;
  }
  if (url.startsWith("github.com/")) url = `https://${url}`;
  if (!/^https?:\/\/(www\.)?github\.com\//i.test(url)) return null;

  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length === 0) return null;
    const org = parts[0];
    if (!org || org === "orgs" || org === "settings") return null;
    if (parts.length === 1) return `https://github.com/${org}`;
    const repo = parts[1].replace(/\.git$/i, "");
    if (!repo) return `https://github.com/${org}`;
    return `https://github.com/${org}/${repo}`;
  } catch {
    return null;
  }
}

export function firstGithubUrl(urls) {
  if (!Array.isArray(urls)) return null;
  for (const raw of urls) {
    const n = normalizeGithubUrl(raw);
    if (n) return n;
  }
  return null;
}

/** Prefer coin.githubUrl, else first github link in AI status sources. */
export function githubUrlForCoin(coin) {
  const direct = normalizeGithubUrl(coin?.githubUrl);
  if (direct) return direct;
  const pooled = [
    ...(coin?.signatures?.sources || []),
    ...(coin?.addresses?.sources || []),
    ...(coin?.transactions?.sources || []),
  ];
  return firstGithubUrl(pooled);
}
