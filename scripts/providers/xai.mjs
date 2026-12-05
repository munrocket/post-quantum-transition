import { fetchJsonWithRetry } from "../utils/rate-limit.mjs";

const XAI_API = "https://api.x.ai/v1/chat/completions";

function extractJson(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < 0 || end <= start) {
    throw new Error("xAI response did not contain JSON object");
  }
  return JSON.parse(text.slice(start, end + 1));
}

export async function analyzeCoinWithXai(apiKey, coin, todayIso) {
  if (!apiKey) throw new Error("XAI_API_KEY is required");

  const prompt = `
You are evaluating blockchain post-quantum transition readiness for ${coin.name} (${coin.symbol}).
Return JSON only. No markdown.

Schema:
{
  "signatures": { "status": "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] },
  "addresses": { "status": "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] },
  "transactions": { "status": "yes" | "no", "plannedDate": "YYYY-MM-DD or null", "nore": "short reason", "sources": ["url1", "url2"] }
}

Rules:
- Use recent public information and include source URLs for each field.
- If you find an announced migration date, set plannedDate.
- status yes means already post-quantum in production for this field.
- status no means not post-quantum yet.
- Keep nore concise and factual.
- Today is ${todayIso}.
`;

  const body = await fetchJsonWithRetry(
    XAI_API,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: "grok-3-latest",
        messages: [{ role: "user", content: prompt }],
        temperature: 0.1,
        search_parameters: {
          mode: "auto",
          return_citations: true,
          max_search_results: 8,
          sources: [{ type: "web" }, { type: "news" }],
        },
      }),
    },
    1
  );

  const content = body?.choices?.[0]?.message?.content;
  if (!content) throw new Error("Missing xAI message content");
  const parsed = extractJson(content);
  const checkedAt = new Date().toISOString();

  const shape = (v) => ({
    status: v?.status === "yes" ? "yes" : "no",
    plannedDate: v?.plannedDate || undefined,
    nore: v?.nore || "No clear public claim found.",
    checkedAt,
    sources: Array.isArray(v?.sources) ? v.sources.slice(0, 6) : [],
  });

  return {
    signatures: shape(parsed.signatures),
    addresses: shape(parsed.addresses),
    transactions: shape(parsed.transactions),
    lastCheckedAt: checkedAt,
  };
}
