// @ts-check
// Search across sites whose public APIs allow programs without a key. Used by
// web_search when no general search engine answers. It covers programming well
// and general topics poorly, so callers must say it is not a full web search.

/**
 * @typedef {{ title: string, url: string, snippet: string, unanswered?: boolean }} Hit
 * @typedef {(url: string) => Promise<any>} GetJson
 * @typedef {{ name: string, search: (query: string, get: GetJson) => Promise<Hit[]> }} Source
 */

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** HTML fragment to one line of plain text. @param {unknown} html */
function plain(html) {
  return String(html ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(\w+));/gi, (all, dec, hex, name) => {
      if (name) return ENTITIES[/** @type {keyof typeof ENTITIES} */ (name.toLowerCase())] ?? all;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : all;
    })
    .replace(/\s+/g, " ")
    .trim();
}
/** @param {string} text */
const short = (text) => (text.length > 220 ? text.slice(0, 220).replace(/\s+\S*$/, "") : text);
const list = (/** @type {unknown} */ v) => (Array.isArray(v) ? v : []);
const q = encodeURIComponent;

// Stack Exchange asks callers to wait when it sends "backoff".
let stackPausedUntil = 0;

/** In order of preference when results match equally well. @type {Source[]} */
export const SOURCES = [
  {
    name: "Stack Overflow",
    async search(query, get) {
      if (Date.now() < stackPausedUntil) throw new Error("paused");
      const d = await get(`https://api.stackexchange.com/2.3/similar?order=desc&sort=relevance&site=stackoverflow&pagesize=10&title=${q(query)}`);
      if (d.backoff) stackPausedUntil = Date.now() + Number(d.backoff) * 1000;
      return list(d.items).map((x) => ({
        title: plain(x.title),
        url: x.link,
        unanswered: !x.answer_count,
        snippet: `Stack Overflow, ${x.answer_count} answer${x.answer_count === 1 ? "" : "s"}${x.accepted_answer_id ? ", one accepted" : ""}. Tags: ${list(x.tags).join(", ")}`,
      }));
    },
  },
  {
    name: "MDN",
    async search(query, get) {
      const d = await get(`https://developer.mozilla.org/api/v1/search?locale=en-US&q=${q(query)}`);
      return list(d.documents).map((x) => ({ title: plain(x.title), url: `https://developer.mozilla.org${x.mdn_url}`, snippet: `MDN: ${plain(x.summary)}` }));
    },
  },
  {
    name: "GitHub",
    async search(query, get) {
      const d = await get(`https://api.github.com/search/issues?per_page=10&q=${q(`${query} is:issue`)}`);
      return list(d.items).map((x) => ({
        title: plain(x.title),
        url: x.html_url,
        snippet: `GitHub issue in ${String(x.html_url).split("/").slice(3, 5).join("/")}, ${x.state}, ${String(x.created_at).slice(0, 10)}`,
      }));
    },
  },
  {
    name: "Hacker News",
    async search(query, get) {
      const d = await get(`https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=10&query=${q(query)}&optionalWords=${q(query)}`);
      return list(d.hits).map((x) => ({
        title: plain(x.title),
        url: x.url || `https://news.ycombinator.com/item?id=${x.objectID}`,
        snippet: `Hacker News story, ${String(x.created_at).slice(0, 10)}, ${x.points ?? 0} points`,
      }));
    },
  },
  {
    name: "Wikipedia",
    async search(query, get) {
      const d = await get(`https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=10&srsearch=${q(query)}`);
      return list(d.query?.search).map((x) => ({
        title: plain(x.title),
        url: `https://en.wikipedia.org/wiki/${q(String(x.title).replace(/ /g, "_"))}`,
        snippet: `Wikipedia: ${plain(x.snippet)}`,
      }));
    },
  },
];

const FILLER = new Set("a an and are as at be by can do does for from how i in is it my not of on or the to what when where which why will with you your".split(" "));

/** Words that carry the meaning of a query. @param {string} text */
function wordsOf(text) {
  const all = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.+#_-]*/gu) ?? [];
  const trimmed = [...new Set(all.map((w) => w.replace(/[._-]+$/, "")))];
  const useful = trimmed.filter((w) => !FILLER.has(w));
  return useful.length ? useful : trimmed;
}

/**
 * How well a result matches, or 0 when it shares too few words to be
 * about the same thing.
 * @param {string[]} words
 * @param {Hit} hit
 */
function relevance(words, hit) {
  const has = (/** @type {string[]} */ text, /** @type {string} */ w) =>
    text.some((t) => t === w || (w.length > 3 && t.startsWith(w)) || (t.length > 3 && w.startsWith(t)));
  const title = wordsOf(hit.title);
  const all = [...title, ...wordsOf(hit.snippet)];
  const inTitle = words.filter((w) => has(title, w)).length;
  const inAll = words.filter((w) => has(all, w)).length;
  if (!inTitle || inAll < Math.min(2, words.length) || inAll / words.length < 0.5) return 0;
  // A title that is little more than the query is usually the main page on it.
  const focus = inTitle / title.length;
  return (0.7 * inTitle + 0.3 * inAll) / words.length + 0.3 * focus - (hit.unanswered ? 0.25 : 0);
}

/**
 * @param {string} query
 * @param {number} count
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{ hits: Hit[], searched: string[], failed: string[] }>}
 */
export async function freeSearch(query, count, fetchFn = fetch) {
  /** @type {GetJson} */
  const get = async (url) => {
    const res = await fetchFn(url, { headers: { accept: "application/json", "user-agent": "dev-context-mcp" }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(String(res.status));
    return res.json();
  };
  const answers = await Promise.allSettled(SOURCES.map((s) => s.search(query, get)));
  const words = wordsOf(query);
  const seen = new Set();
  const ranked = answers
    .flatMap((a, source) => (a.status === "fulfilled" ? a.value.map((h) => ({ ...h, source })) : []))
    .filter((h) => /^https?:\/\//.test(h.url ?? ""))
    .map((h) => ({ h, score: relevance(words, h) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.h)
    .filter((h) => !seen.has(h.url) && seen.add(h.url));
  // Up to half from one site, unless the others have too little.
  const perSource = Math.ceil(count / 2);
  /** @type {typeof ranked} */
  const extra = [];
  const main = ranked.filter((h, i) => ranked.slice(0, i).filter((x) => x.source === h.source).length < perSource || (extra.push(h), false));
  const hits = [...main, ...extra].slice(0, count).map(({ title, url, snippet }) => ({ title, url, snippet: short(snippet) }));
  const names = (/** @type {string} */ status) => SOURCES.filter((_, i) => answers[i]?.status === status).map((s) => s.name);
  return { hits, searched: names("fulfilled"), failed: names("rejected") };
}
