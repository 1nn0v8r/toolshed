// Web / browse tools.
//
//   • fetch_url   , GET a URL, return readable text (HTML stripped) or raw body.
//   • web_search  , SearXNG (SEARXNG_URL) → Tavily (TAVILY_API_KEY) → Exa (keyless, MCP_EXA=0 turns it off) → DuckDuckGo → public APIs of developer sites.
//   • browse_page , render a JS page in the chosen browser and read text.
//   • screenshot  , screenshot in the chosen browser, to a file or inline image.
//
// All network egress is SSRF-guarded in hardened (HTTP) mode: only http(s),
// and private/loopback targets are blocked (checked across redirects + DNS).
// External content is wrapped as untrusted so the model treats it as data.

import dnsP from "node:dns/promises";
import net from "node:net";
import path from "node:path";
import { writeFile, mkdir } from "node:fs/promises";
import type { Tool, CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { untrusted, safePathIn } from "./util.js";
import { confineRoot, type Session } from "./security.js";
import { BROWSER_CHOICES, ExaLimitError, exaEnabled, exaSearch, freeSearch, noteRawOutput, readBrowserChoice, resolveBrowser } from "../modules/index.js";

type ToolResult = CallToolResult;

const WEB_TOOLS = new Set(["fetch_url", "web_search", "browse_page", "screenshot"]);
export function isWebTool(name: string): boolean {
  return WEB_TOOLS.has(name);
}

// ─── SSRF guard ────────────────────────────────────────────────────────────

const blocked = new net.BlockList();
for (const [ip, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) blocked.addSubnet(ip, bits, "ipv4");
for (const [ip, bits] of [["::", 127], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]] as const) {
  blocked.addSubnet(ip, bits, "ipv6");
}

// The eight 16-bit groups of an IPv6 address, or null if it cannot be parsed.
function ipv6Groups(ip: string): number[] | null {
  let host: string;
  try {
    host = new URL(`http://[${ip}]/`).hostname.slice(1, -1); // normalized, all hex
  } catch {
    return null;
  }
  const [head = "", tail] = host.split("::");
  const parse = (s: string) => (s ? s.split(":").map((g) => parseInt(g, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  return groups.length === 8 ? groups : null;
}

export function isPrivateIp(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (net.isIP(ip) === 4) return blocked.check(ip, "ipv4");
  const g = ipv6Groups(ip);
  if (!g) return true; // unparseable: refuse rather than guess
  if (blocked.check(ip, "ipv6")) return true;

  // IPv6 forms that carry an IPv4 address reach the same host, so check that too.
  const v4 = (hi: number, lo: number) => blocked.check(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, "ipv4");
  const zeros = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeros(6) || (zeros(5) && g[5] === 0xffff) || (zeros(4) && g[4] === 0xffff && g[5] === 0)) return v4(g[6]!, g[7]!);
  if (g[0] === 0x64 && g[1] === 0xff9b) return v4(g[6]!, g[7]!); // NAT64
  if (g[0] === 0x2002) return v4(g[1]!, g[2]!); // 6to4
  return false;
}

async function assertAllowed(rawUrl: string, session: Session): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("Only http(s) URLs are allowed.");
  }
  if (session.fullPower) return u; // local trust, no private-range block

  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error("Blocked by SSRF guard: private/loopback address.");
  } else {
    const addrs = await dnsP.lookup(host, { all: true });
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        throw new Error(`Blocked by SSRF guard: ${host} resolves to a private address.`);
      }
    }
  }
  return u;
}

// Fetch with a timeout, following redirects manually so each hop is re-validated.
async function safeFetch(
  rawUrl: string,
  session: Session,
  init: RequestInit = {},
  timeoutMs = 15_000
): Promise<Response> {
  let url = (await assertAllowed(rawUrl, session)).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let hop = 0; hop < 6; hop++) {
      const res = await fetch(url, {
        ...init,
        redirect: "manual",
        signal: controller.signal,
        headers: { "user-agent": "dev-context-mcp/3.0 (+mcp)", ...(init.headers ?? {}) },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        const next = new URL(res.headers.get("location")!, url).toString();
        url = (await assertAllowed(next, session)).toString();
        continue;
      }
      return res;
    }
    throw new Error("Too many redirects.");
  } finally {
    clearTimeout(timer);
  }
}

// ─── HTML → text ─────────────────────────────────────────────────────────────

function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|header|footer)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ─── fetch_url ─────────────────────────────────────────────────────────────

async function fetchUrl(args: Record<string, unknown>, session: Session): Promise<ToolResult> {
  const url = String(args.url ?? "").trim();
  if (!url) throw new Error("url is required.");
  const maxChars = Math.min(Number(args.maxChars ?? 15_000) || 15_000, 50_000);
  const raw = Boolean(args.raw);

  const res = await safeFetch(url, session);
  const contentType = res.headers.get("content-type") ?? "";
  const body = await res.text();

  const isHtml = /html/i.test(contentType) || /^\s*<(?:!doctype|html)/i.test(body);
  const text = !raw && isHtml ? htmlToText(body) : body;
  // Count readable text only: crediting stripped markup would let one page swamp the ledger.
  noteRawOutput(text.length);
  const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]` : text;

  const header = `URL: ${res.url || url}\nStatus: ${res.status}\nContent-Type: ${contentType || "unknown"}\n\n`;
  return { content: [{ type: "text", text: untrusted(header + clipped) }] };
}

// ─── web_search ───────────────────────────────────────────────────────────

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

async function searxngSearch(query: string, count: number, baseUrl: string): Promise<SearchHit[]> {
  const root = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const u = new URL("search", root);
  u.searchParams.set("q", query);
  u.searchParams.set("format", "json");
  const res = await fetch(u, { headers: { accept: "application/json", "user-agent": "dev-context-mcp/3.0" }, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(
      `SearXNG search failed: ${res.status}` +
        (res.status === 403 ? ", enable the JSON format in your instance's settings.yml (search.formats: [html, json])." : "")
    );
  }
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? []).slice(0, count).map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: r.content ?? "",
  }));
}

async function tavilySearch(query: string, count: number, key: string): Promise<SearchHit[]> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ api_key: key, query, max_results: count }),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Tavily search failed: ${res.status}`);
  const data = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  return (data.results ?? []).slice(0, count).map((r) => ({
    title: r.title ?? "",
    url: r.url ?? "",
    snippet: r.content ?? "",
  }));
}

// A search site that never answers must not hang the tool.
const SEARCH_TIMEOUT_MS = 10_000;

// After a bot check, leave DuckDuckGo alone for an hour.
let duckBlockedUntil = 0;

async function duckSearch(query: string, count: number): Promise<SearchHit[]> {
  const u = new URL("https://html.duckduckgo.com/html/");
  u.searchParams.set("q", query);
  const res = await fetch(u, { headers: { "user-agent": "Mozilla/5.0 dev-context-mcp" }, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`DuckDuckGo search failed: ${res.status}`);
  const html = await res.text();
  // A bot check is served with a success status; it is not an empty result list.
  if (!/class="result__a"/.test(html) && (res.status === 202 || /anomaly-modal|anomaly\.js|challenge-form/i.test(html))) {
    duckBlockedUntil = Date.now() + 60 * 60_000;
    throw new Error("DuckDuckGo blocked this request with a bot check");
  }

  const hits: SearchHit[] = [];
  const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets: string[] = [];
  let sm: RegExpExecArray | null;
  while ((sm = snippetRe.exec(html))) snippets.push(htmlToText(sm[1] ?? ""));

  let lm: RegExpExecArray | null;
  let i = 0;
  while ((lm = linkRe.exec(html)) && hits.length < count) {
    let href = lm[1] ?? "";
    // DDG wraps links as /l/?uddg=<encoded-target>
    const uddg = href.match(/[?&]uddg=([^&]+)/);
    if (uddg) href = decodeURIComponent(uddg[1] ?? "");
    hits.push({ title: htmlToText(lm[2] ?? ""), url: href, snippet: snippets[i] ?? "" });
    i++;
  }
  return hits;
}

/** Used when no general search engine answers. Says plainly what was and was not searched. */
async function developerSearch(query: string, count: number, reason = ""): Promise<ToolResult> {
  const { hits, searched, failed } = await freeSearch(query, count);
  if (!searched.length) {
    return { content: [{ type: "text", text: "Search failed: no search engine answered, and neither did the developer sites. Check the internet connection." }], isError: true };
  }
  const scope =
    (reason ? `${reason} ` : "") +
    `No general search engine answered, so these sites were searched instead: ${searched.join(", ")}.` +
    (failed.length ? ` No answer from: ${failed.join(", ")}.` : "") +
    " This is not a full web search. It suits programming questions; news and general topics can be missing or old.";
  if (!hits.length) return { content: [{ type: "text", text: `No results for "${query}". ${scope}` }] };
  return { content: [{ type: "text", text: untrusted(`Search results for "${query}".\n${scope}\n\n${formatHits(hits)}`) }] };
}

const formatHits = (hits: SearchHit[]): string =>
  hits.map((h, n) => `${n + 1}. ${h.title}\n   ${h.url}\n   ${h.snippet}`.trim()).join("\n\n");

async function webSearch(args: Record<string, unknown>): Promise<ToolResult> {
  const query = String(args.query ?? "").trim();
  if (!query) throw new Error("query is required.");
  const count = Math.min(Number(args.count ?? 6) || 6, 15);

  const searxng = process.env.SEARXNG_URL;
  const tavily = process.env.TAVILY_API_KEY;

  let hits: SearchHit[];
  let provider: string;
  try {
    if (searxng) {
      provider = "searxng";
      hits = await searxngSearch(query, count, searxng);
    } else if (tavily) {
      provider = "tavily";
      hits = await tavilySearch(query, count, tavily);
    } else {
      let limit = "";
      const exa = exaEnabled()
        ? await exaSearch(query, count).catch((e: unknown) => {
            if (e instanceof ExaLimitError) limit = e.message;
            return null;
          })
        : null;
      const duck = exa || Date.now() < duckBlockedUntil ? null : await duckSearch(query, count).catch(() => null);
      const found = exa ?? duck;
      if (!found) return await developerSearch(query, count, limit);
      provider = exa ? "exa" : "duckduckgo (keyless)";
      hits = found;
    }
  } catch (e) {
    return { content: [{ type: "text", text: `Search failed: ${(e as Error).message}` }], isError: true };
  }

  if (hits.length === 0) {
    return { content: [{ type: "text", text: `No results for "${query}" (provider: ${provider}).` }] };
  }
  return { content: [{ type: "text", text: untrusted(`Search results for "${query}" (provider: ${provider}):\n\n${formatHits(hits)}`) }] };
}

// ─── browser (the system default, or the one the user picked) ────────────────

const PLAYWRIGHT_HINT =
  "Playwright is not installed, so browser tools are disabled. To enable them, run:\n" +
  "  npm install playwright-core\n" +
  "It drives a browser you already have. Until then, use fetch_url for static pages.";

type Launcher = { launch: (o: unknown) => Promise<any> };

async function loadPlaywright(): Promise<{ chromium: Launcher; firefox: Launcher } | null> {
  // The full package also knows its own bundled Chromium, so it goes first.
  // Indirect specifiers so tsc doesn't statically resolve them.
  for (const spec of ["playwright", "playwright-core"]) {
    try {
      const pw = await import(spec);
      return pw.default ?? pw;
    } catch {
      // Try the next one.
    }
  }
  return null;
}

/**
 * Start the browser headless with an empty temporary profile, so pages never
 * see the user's logins, cookies or history.
 */
async function openBrowser(args: Record<string, unknown>): Promise<{ browser: any; label: string } | null> {
  const asked = String(args.browser ?? "").trim().toLowerCase();
  // Tool input may only name a browser. A path is the user's to set, in MCP_BROWSER.
  if (asked && !BROWSER_CHOICES.includes(asked)) {
    throw new Error(`Unknown browser: ${asked}. Use one of: ${BROWSER_CHOICES.join(", ")}.`);
  }
  const pw = await loadPlaywright();
  if (!pw) return null;

  const { targets, wanted } = resolveBrowser(asked || readBrowserChoice().choice);
  const failures: string[] = [];
  for (const t of targets) {
    const launchArgs: string[] = [];
    // Chromium can't use its setuid sandbox as a non-root user inside a container;
    // MCP_CHROMIUM_NO_SANDBOX=1 (set in the Docker browser image) drops it. The
    // container itself provides the isolation.
    if (t.engine === "chromium" && process.env.MCP_CHROMIUM_NO_SANDBOX) launchArgs.push("--no-sandbox", "--disable-setuid-sandbox");
    try {
      const browser = await pw[t.engine].launch({
        headless: true,
        args: launchArgs,
        timeout: 30_000,
        ...(t.path ? { executablePath: t.path } : {}),
        // Playwright's own protocol needs its patched Firefox; this channel drives a normal one.
        ...(t.engine === "firefox" ? { channel: "moz-firefox" } : {}),
      });
      const instead = wanted && wanted !== t.name ? ` (the default, ${wanted}, could not be used)` : "";
      return { browser, label: `${t.name} ${browser.version()}${instead}` };
    } catch (e) {
      const reason = (e as Error).message.split("\n").find((l) => l.trim()) ?? "unknown error";
      failures.push(`${t.name}: ${/Executable doesn't exist/.test(reason) ? "not installed" : reason.slice(0, 200)}`);
    }
  }
  throw new Error(
    `no browser could be started.\n${failures.join("\n")}\n` +
      "Install Chrome, Edge or Firefox, or pick another browser in Toolshed UI or with MCP_BROWSER."
  );
}

async function browsePage(args: Record<string, unknown>, session: Session): Promise<ToolResult> {
  const url = String(args.url ?? "").trim();
  if (!url) throw new Error("url is required.");
  await assertAllowed(url, session);

  const waitMs = Math.min(Number(args.waitMs ?? 0) || 0, 15_000);
  const selector = String(args.selector ?? "").trim();
  const maxChars = Math.min(Number(args.maxChars ?? 15_000) || 15_000, 50_000);

  const opened = await openBrowser(args);
  if (!opened) return { content: [{ type: "text", text: PLAYWRIGHT_HINT }], isError: true };
  const { browser, label } = opened;
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (waitMs) await page.waitForTimeout(waitMs);
    const text: string = selector
      ? await page.locator(selector).first().innerText()
      : await page.evaluate(() => (globalThis as any).document.body.innerText);
    noteRawOutput(text.length);
    const clipped = text.length > maxChars ? `${text.slice(0, maxChars)}\n... [truncated]` : text;
    return { content: [{ type: "text", text: untrusted(`URL: ${url}\nBrowser: ${label}\n\n${clipped}`) }] };
  } finally {
    await browser.close();
  }
}

async function screenshot(args: Record<string, unknown>, session: Session): Promise<ToolResult> {
  const url = String(args.url ?? "").trim();
  if (!url) throw new Error("url is required.");
  await assertAllowed(url, session);

  const fullPage = Boolean(args.fullPage);
  const outPath = String(args.path ?? "").trim();

  const opened = await openBrowser(args);
  if (!opened) return { content: [{ type: "text", text: PLAYWRIGHT_HINT }], isError: true };
  const { browser, label } = opened;
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "networkidle", timeout: 30_000 });
    const buf: Buffer = await page.screenshot({ fullPage });

    if (outPath) {
      const override = String(args.repoRoot ?? "").trim();
      const root = override ? confineRoot(session, path.resolve(override)) : session.root;
      const dest = safePathIn(root, outPath);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, buf);
      return { content: [{ type: "text", text: `Screenshot of ${url} saved to ${outPath} (${buf.length} bytes, ${label}).` }] };
    }
    return {
      content: [
        { type: "text", text: `Screenshot of ${url} (${buf.length} bytes, ${label}):` },
        { type: "image", data: buf.toString("base64"), mimeType: "image/png" },
      ],
    };
  } finally {
    await browser.close();
  }
}

// ─── dispatch + definitions ───────────────────────────────────────────────────

export async function handleWebTool(
  toolName: string,
  args: Record<string, unknown>,
  session: Session
): Promise<ToolResult> {
  try {
    switch (toolName) {
      case "fetch_url":
        return await fetchUrl(args, session);
      case "web_search":
        return await webSearch(args);
      case "browse_page":
        return await browsePage(args, session);
      case "screenshot":
        return await screenshot(args, session);
      default:
        throw new Error(`Unknown web tool: ${toolName}`);
    }
  } catch (e) {
    // Surface expected failures (SSRF block, bad URL, network/timeout) as a tool
    // result the model can react to, not a hard protocol error.
    return { content: [{ type: "text", text: `${toolName} failed: ${(e as Error).message}` }], isError: true };
  }
}

export function getWebToolDefinitions(): Tool[] {
  return [
    {
      name: "fetch_url",
      description:
        "Fetch a URL over http(s) and return readable text (HTML is stripped to text) or the raw body. " +
        "Use for reading docs, API responses, or static pages. For JS-heavy pages use browse_page.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Absolute http(s) URL." },
          raw: { type: "boolean", description: "Return the raw body instead of stripping HTML. Default false." },
          maxChars: { type: "number", description: "Max characters to return. Default 15000, max 50000." },
        },
        required: ["url"],
      },
    },
    {
      name: "web_search",
      description:
        "Search the web and return a ranked list of {title, url, snippet}. Uses a self-hosted SearXNG instance " +
        "(if SEARXNG_URL set), else Tavily (if TAVILY_API_KEY set), else Exa, else DuckDuckGo, else developer sites " +
        "(Stack Overflow, MDN, GitHub, Hacker News, Wikipedia). Short keyword queries work best. " +
        "Follow up with fetch_url to read a result.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query." },
          count: { type: "number", description: "Number of results. Default 6, max 15." },
        },
        required: ["query"],
      },
    },
    {
      name: "browse_page",
      description:
        "Render a JavaScript-heavy page in the user's default or chosen browser and return its text. " +
        "Runs hidden, without the user's logins. Use fetch_url for static pages.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Absolute http(s) URL." },
          selector: { type: "string", description: "Optional CSS selector to extract text from (else whole body)." },
          waitMs: { type: "number", description: "Extra wait after load, ms (max 15000)." },
          maxChars: { type: "number", description: "Max characters to return. Default 15000, max 50000." },
          browser: { type: "string", enum: BROWSER_CHOICES, description: "Only if the user names a browser. Omit to use theirs." },
        },
        required: ["url"],
      },
    },
    {
      name: "screenshot",
      description:
        "Screenshot a page in the user's default or chosen browser. Saves to `path` (relative to repo root) if given, " +
        "otherwise returns an inline PNG.",
      inputSchema: {
        type: "object",
        properties: {
          url: { type: "string", description: "Absolute http(s) URL." },
          fullPage: { type: "boolean", description: "Capture the full scrollable page. Default false." },
          path: { type: "string", description: "Optional repo-relative path to save the PNG to." },
          browser: { type: "string", enum: BROWSER_CHOICES, description: "Only if the user names a browser. Omit to use theirs." },
        },
        required: ["url"],
      },
    },
  ];
}
