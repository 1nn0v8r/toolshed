// @ts-check
import assert from "node:assert/strict";
import { test } from "node:test";
import { freeSearch } from "../modules/free-search.js";

/** Fake APIs by host. A number is an error status. @param {Record<string, unknown>} byHost */
const site = (byHost) => {
  /** @type {string[]} */
  const asked = [];
  const fetchFn = /** @type {any} */ (async (/** @type {any} */ url) => {
    const host = new URL(String(url)).hostname;
    asked.push(host);
    const answer = byHost[host];
    return typeof answer === "number" ? new Response("", { status: answer }) : new Response(JSON.stringify(answer ?? {}));
  });
  return { fetchFn, asked };
};
const SO = "api.stackexchange.com", MDN = "developer.mozilla.org", GH = "api.github.com", HN = "hn.algolia.com", WIKI = "en.wikipedia.org", DDG = "html.duckduckgo.com";
const question = (/** @type {string} */ title, n = 1) => ({ title, link: `https://stackoverflow.com/q/${encodeURIComponent(title)}`, answer_count: n, tags: ["js"] });

test("merges the sites, puts the closest match first and drops unrelated results", async () => {
  const { fetchFn, asked } = site({
    [SO]: { items: [question("Trouble with css container queries in React"), question("How to cook rice")] },
    [MDN]: { documents: [{ title: "CSS container queries", mdn_url: "/en-US/docs/x", summary: "Style by <mark>size</mark> &amp; more" }] },
    [WIKI]: { query: { search: [{ title: "Elon Musk", snippet: "container" }] } },
    [HN]: { hits: [{ title: "CSS container queries are here", url: "javascript:alert(1)", created_at: "2022-01-01" }] },
  });
  const r = await freeSearch("css container queries", 6, fetchFn);
  assert.deepEqual(r.hits, [
    { title: "CSS container queries", url: "https://developer.mozilla.org/en-US/docs/x", snippet: "MDN: Style by size & more" },
    { title: "Trouble with css container queries in React", url: "https://stackoverflow.com/q/Trouble%20with%20css%20container%20queries%20in%20React", snippet: "Stack Overflow, 1 answer. Tags: js" },
  ]);
  assert.deepEqual([r.searched.length, r.failed, asked.length], [5, [], 5]);
});

test("one site cannot fill the list while others have results, and answered questions go first", async () => {
  const items = [question("alpha beta", 0), ...[1, 2, 3, 4, 5].map((i) => question(`alpha beta ${i}x`))];
  const hits = { hits: [{ title: "alpha beta story one two three", objectID: "7", created_at: "2026-01-01" }] };
  const mixed = (await freeSearch("alpha beta", 4, site({ [SO]: { items }, [HN]: hits }).fetchFn)).hits.map((h) => h.url);
  assert.equal(mixed.filter((u) => u.includes("stackoverflow")).length, 3);
  assert.equal(mixed[2], "https://news.ycombinator.com/item?id=7");
  assert.equal((await freeSearch("alpha beta", 4, site({ [SO]: { items } }).fetchFn)).hits.length, 4);
  const pair = { items: [question("gamma delta", 0), { ...question("gamma delta", 2), link: "https://stackoverflow.com/q/answered" }] };
  assert.match((await freeSearch("gamma delta", 2, site({ [SO]: pair }).fetchFn)).hits[0]?.url ?? "", /answered/);
});

test("a site that fails or sends nonsense does not stop the others", async () => {
  const r = await freeSearch("alpha beta", 5, site({ [GH]: 403, [MDN]: 500, [WIKI]: [], [HN]: { hits: "x" }, [SO]: { items: [question("alpha beta")] } }).fetchFn);
  assert.deepEqual([r.hits.length, r.failed], [1, ["MDN", "GitHub"]]);
  const down = await freeSearch("alpha", 5, /** @type {any} */ (async () => { throw new Error("offline"); }));
  assert.deepEqual([down.hits, down.searched], [[], []]);
});

test("waits when Stack Exchange asks for a pause", async () => {
  await freeSearch("alpha beta", 5, site({ [SO]: { items: [], backoff: 60 } }).fetchFn);
  const { fetchFn, asked } = site({});
  assert.deepEqual((await freeSearch("alpha beta", 5, fetchFn)).failed, ["Stack Overflow"]);
  assert.ok(!asked.includes(SO));
});

test("web_search falls back after a bot check, says so, and leaves DuckDuckGo alone", async () => {
  const saved = { fetch: globalThis.fetch, key: process.env.TAVILY_API_KEY, url: process.env.SEARXNG_URL };
  delete process.env.TAVILY_API_KEY;
  delete process.env.SEARXNG_URL;
  const { fetchFn, asked } = site({ [DDG]: "<div class='anomaly-modal'></div>", [GH]: 403, [MDN]: { documents: [{ title: "Fetch API", mdn_url: "/f", summary: "s" }] } });
  globalThis.fetch = fetchFn;
  try {
    const { handleWebTool } = await import("../dist/web.js");
    const search = async (/** @type {string} */ query) => handleWebTool("web_search", { query }, /** @type {any} */ ({}));
    const first = await search("fetch api");
    const text = /** @type {any} */ (first.content[0]).text;
    assert.ok(!first.isError);
    assert.match(text, /not a full web search/);
    assert.match(text, /No answer from: .*GitHub/);
    assert.match(text, /1\. Fetch API\n\s+https:\/\/developer\.mozilla\.org\/f/);
    assert.match(/** @type {any} */ ((await search("zzz yyy")).content[0]).text, /^No results for "zzz yyy"\. No general search engine answered/);
    assert.equal(asked.filter((h) => h === DDG).length, 1);

    globalThis.fetch = /** @type {any} */ (async () => { throw new Error("offline"); });
    const offline = await search("fetch api");
    assert.ok(offline.isError);
    assert.match(/** @type {any} */ (offline.content[0]).text, /Check the internet connection/);
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.key !== undefined) process.env.TAVILY_API_KEY = saved.key;
    if (saved.url !== undefined) process.env.SEARXNG_URL = saved.url;
  }
});
