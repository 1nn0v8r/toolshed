// @ts-check
// Full web search through Exa's hosted MCP server, which answers a limited
// number of searches without a key. Only the query is sent, plus the user's
// own EXA_API_KEY when they set one.

const ENDPOINT = "https://mcp.exa.ai/mcp";
// The keyless limit resets within about a minute.
const DEFAULT_PAUSE_MS = 60_000;
const MAX_PAUSE_MS = 60 * 60_000;

/** @typedef {{ title: string, url: string, snippet: string }} Hit */

// After Exa reports its limit, leave it alone for a while.
let pausedUntil = 0;

/** Thrown when Exa refuses a search because too many were made. */
export class ExaLimitError extends Error {}
const limitError = () =>
  new ExaLimitError(`Exa's ${process.env.EXA_API_KEY?.trim() ? "" : "free "}search limit was reached. Try again in a minute${process.env.EXA_API_KEY?.trim() ? "" : ", or set EXA_API_KEY to use your own Exa account"}.`);

/** False when the user switched Exa off with MCP_EXA=0. @param {NodeJS.ProcessEnv} [env] */
export function exaEnabled(env = process.env) {
  return !/^(?:0|false|off|no)$/i.test((env.MCP_EXA ?? "").trim());
}

/** The JSON-RPC reply, sent either as plain JSON or as a server-sent event. @param {string} body */
function readReply(body) {
  for (const line of [body, ...body.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5))]) {
    try {
      const reply = JSON.parse(line);
      if (reply?.result || reply?.error) return reply;
    } catch {
      // Not the reply; try the next line.
    }
  }
  throw new Error("Exa sent an answer that could not be read");
}

/** @param {string} text */
function snippetOf(text) {
  const line = text.replace(/```\w*/g, " ").replace(/(^|\n)\s*(?:#+|\.\.\.)(?=\s)/g, " ").replace(/\s+/g, " ").trim();
  return line.length > 300 ? line.slice(0, 300).replace(/\s+\S*$/, "") : line;
}

/** @param {string} text @returns {Hit[]} */
function parseHits(text) {
  return text.split(/\n+---\n+(?=Title: )/).flatMap((block) => {
    const title = block.match(/^Title: (.*)$/m)?.[1]?.trim();
    const url = block.match(/^URL: (https?:\/\/\S+)\s*$/m)?.[1];
    if (!url) return [];
    const date = block.match(/^Published: (\d{4}-\d{2}-\d{2})/m)?.[1];
    const body = snippetOf(block.split(/^(?:Highlights|Text):/m).slice(1).join(" "));
    return [{ title: title && title !== "N/A" ? title : url, url, snippet: [date, body].filter(Boolean).join(": ") }];
  });
}

/**
 * @param {string} query
 * @param {number} count
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<Hit[]>}
 */
export async function exaSearch(query, count, fetchFn = fetch) {
  if (Date.now() < pausedUntil) throw limitError();
  const key = process.env.EXA_API_KEY?.trim();
  const res = await fetchFn(ENDPOINT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "dev-context-mcp",
      ...(key ? { "x-api-key": key } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "web_search_exa", arguments: { query, objective: query, numResults: Math.max(1, Math.floor(count)) } },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const limited = () => {
    const wait = Number(res.headers.get("retry-after")) * 1000;
    pausedUntil = Date.now() + Math.min(wait > 0 ? wait : DEFAULT_PAUSE_MS, MAX_PAUSE_MS);
    return limitError();
  };
  if (!res.ok) {
    if (res.status === 429) throw limited();
    throw new Error(`Exa search failed: ${res.status}`);
  }
  const { result, error } = readReply(await res.text());
  const text = (Array.isArray(result?.content) ? result.content : []).map((/** @type {any} */ c) => c?.text ?? "").join("\n");
  if (error || result?.isError) {
    if (result?._meta?.["ai.exa/rateLimited"] || /\b429\b|rate.?limit/i.test(`${error?.message ?? ""} ${text}`)) throw limited();
    throw new Error("Exa search failed");
  }
  const hits = parseHits(text).slice(0, count);
  if (!hits.length && !/\bno (?:\w+ )?results\b/i.test(text)) throw new Error("Exa sent no readable results");
  return hits;
}
