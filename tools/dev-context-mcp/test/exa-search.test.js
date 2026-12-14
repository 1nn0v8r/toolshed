// @ts-check
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

const names = ["SEARXNG_URL", "TAVILY_API_KEY", "EXA_API_KEY", "MCP_EXA"];
const saved = { fetch: globalThis.fetch, env: names.map((n) => process.env[n]) };
const clear = () => names.forEach((n) => delete process.env[n]);
clear();
afterEach(() => {
  globalThis.fetch = saved.fetch;
  clear();
});
process.on("exit", () => names.forEach((n, i) => { if (saved.env[i] !== undefined) process.env[n] = saved.env[i]; }));

const entry = (/** @type {string} */ title, /** @type {string} */ url, body = "Some text") =>
  `Title: ${title}\nURL: ${url}\nPublished: 2026-12-09T00:00:00.000Z\nAuthor: N/A\nHighlights:\n${body}`;
const event = (/** @type {unknown} */ result) => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
const answer = (/** @type {string} */ text, isError = false) => new Response(event({ content: [{ type: "text", text }], isError }));

/** A fresh copy each time, because reaching the limit is remembered. */
let copy = 0;
const fresh = async () => /** @type {typeof import("../modules/exa-search.js")} */ (await import(`../modules/exa-search.js?copy=${copy++}`));
const fake = (/** @type {() => Response} */ reply) => {
  /** @type {any[]} */
  const calls = [];
  const fetchFn = /** @type {any} */ (async (/** @type {any} */ url, /** @type {any} */ init) => (calls.push({ url, init }), reply()));
  return { calls, fetchFn };
};

test("reads results, keeps page separators inside a result and drops unsafe links", async () => {
  const { exaSearch } = await fresh();
  const text = [
    entry("First", "https://a.test/1", "## Heading\n\none\n\n---\n\ntwo\n\n...\n\n```js\ncode\n```"),
    entry("Bad", "javascript:alert(1)"),
    entry("N/A", "https://a.test/2", "word ".repeat(200)),
  ].join("\n\n---\n\n");
  const { calls, fetchFn } = fake(() => answer(text));
  const hits = await exaSearch("q", 5, fetchFn);
  assert.deepEqual(hits[0], { title: "First", url: "https://a.test/1", snippet: "2026-12-09: Heading one --- two code" });
  assert.deepEqual(hits.map((h) => h.url), ["https://a.test/1", "https://a.test/2"]);
  assert.equal(hits[1]?.title, "https://a.test/2");
  assert.ok((hits[1]?.snippet.length ?? 999) <= 312);
  assert.deepEqual(JSON.parse(calls[0].init.body).params, { name: "web_search_exa", arguments: { query: "q", objective: "q", numResults: 5 } });
  assert.equal(calls[0].init.headers["x-api-key"], undefined);
  assert.equal((await exaSearch("q", 1, fetchFn)).length, 1);
});

test("sends the user's own key only when one is set", async () => {
  const { exaSearch } = await fresh();
  process.env.EXA_API_KEY = "test-value";
  const { calls, fetchFn } = fake(() => answer(entry("A", "https://a.test")));
  await exaSearch("q", 1, fetchFn);
  assert.equal(calls[0].init.headers["x-api-key"], "test-value");
});

test("reaching the limit pauses Exa, other failures do not", async () => {
  for (const [reply, callsMade] of /** @type {[() => Response, number][]} */ ([
    [() => new Response("", { status: 429, headers: { "retry-after": "60" } }), 1],
    [() => answer("web_search_exa error (429): rate limit", true), 1],
    [() => new Response(event({ _meta: { "ai.exa/rateLimited": true }, content: [{ type: "text", text: "Slow down" }], isError: true })), 1],
    [() => new Response("", { status: 500 }), 2],
    [() => answer("something else"), 2],
    [() => new Response("<html>"), 2],
  ])) {
    const { exaSearch } = await fresh();
    const { calls, fetchFn } = fake(reply);
    await assert.rejects(exaSearch("q", 1, fetchFn));
    await assert.rejects(exaSearch("q", 1, fetchFn), callsMade === 1 ? /free search limit was reached.*EXA_API_KEY/ : /Exa s/);
    assert.equal(calls.length, callsMade);
  }
  const { exaSearch } = await fresh();
  assert.deepEqual(await exaSearch("q", 1, fake(() => answer("No search results found.")).fetchFn), []);
});

test("web_search uses Exa first, then DuckDuckGo, and MCP_EXA=0 never contacts Exa", async () => {
  const { handleWebTool } = await import("../dist/web.js");
  const run = async (/** @type {boolean} */ exaWorks) => {
    /** @type {string[]} */
    const hosts = [];
    globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url) => {
      const { hostname } = new URL(String(url));
      hosts.push(hostname);
      if (hostname === "mcp.exa.ai") return exaWorks ? answer(entry("From Exa", "https://a.test")) : new Response("", { status: 500 });
      return new Response('<a class="result__a" href="https://b.test">From Duck</a>');
    });
    const r = await handleWebTool("web_search", { query: "q" }, /** @type {any} */ ({}));
    return { hosts, text: /** @type {any} */ (r.content[0]).text };
  };
  const ok = await run(true);
  assert.deepEqual(ok.hosts, ["mcp.exa.ai"]);
  assert.match(ok.text, /UNTRUSTED[\s\S]*provider: exa[\s\S]*1\. From Exa\n\s+https:\/\/a\.test/);
  const down = await run(false);
  assert.deepEqual(down.hosts, ["mcp.exa.ai", "html.duckduckgo.com"]);
  assert.match(down.text, /provider: duckduckgo[\s\S]*From Duck/);
  process.env.MCP_EXA = "0";
  assert.deepEqual((await run(true)).hosts, ["html.duckduckgo.com"]);
  delete process.env.MCP_EXA;

  globalThis.fetch = /** @type {any} */ (async (/** @type {any} */ url) => {
    const { hostname } = new URL(String(url));
    return hostname === "mcp.exa.ai" ? new Response("", { status: 429 }) : hostname.endsWith("duckduckgo.com") ? new Response("", { status: 500 }) : new Response("{}");
  });
  const limited = await handleWebTool("web_search", { query: "q" }, /** @type {any} */ ({}));
  assert.match(/** @type {any} */ (limited.content[0]).text, /free search limit was reached[\s\S]*not a full web search/);
});
