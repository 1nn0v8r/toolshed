// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { BROWSERS, findBrowsers, findDefaultBrowser, readBrowserChoice, resolveBrowser } from "../tools/dev-context-mcp/modules/browsers.js";
import { MCP_DIR, MCP_ENTRY, MCP_MODULES, REPO_ROOT } from "./catalog.js";

/**
 * Resolve the local usage ledger path (~/.toolshed/usage.jsonl or TOOLSHED_USAGE_FILE).
 * @param {string} [overridePath]
 */
export function getUsageFilePath(overridePath) {
  if (overridePath && overridePath.trim()) return path.resolve(overridePath.trim());
  const envPath = (process.env.TOOLSHED_USAGE_FILE || "").trim();
  if (envPath) return path.resolve(envPath);
  return path.join(os.homedir(), ".toolshed", "usage.jsonl");
}

/**
 * Read the real version of tools/dev-context-mcp from its package.json.
 */
export function getMcpPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(MCP_DIR, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "4.3.0";
  } catch {
    return "4.3.0";
  }
}

/** Version of the installed toolshed app, or null if its package.json cannot be read. */
export function getToolshedVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

/** Whether browse_page and screenshot can load Playwright from this install. */
export function hasPlaywright() {
  const { resolve } = createRequire(MCP_ENTRY);
  return ["playwright", "playwright-core"].some((name) => {
    try {
      resolve(name);
      return true;
    } catch {
      return false;
    }
  });
}

/** Whether Playwright's own Chromium has been downloaded. */
function hasBundledBrowser() {
  const require = createRequire(MCP_ENTRY);
  for (const name of ["playwright", "playwright-core"]) {
    try {
      return fs.existsSync(require(name).chromium.executablePath());
    } catch {
      // Try the next one.
    }
  }
  return false;
}

/**
 * What the dashboard needs to show and change the browser choice.
 * @param {NodeJS.ProcessEnv} [env]
 */
export function getBrowserState(env = process.env) {
  const installed = findBrowsers();
  const def = findDefaultBrowser();
  const { choice, source } = readBrowserChoice(env);
  let using = null;
  let error = null;
  try {
    using = resolveBrowser(choice).targets[0]?.name ?? null;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  return {
    choice,
    source,
    defaultName: def ? BROWSERS.find((b) => b.id === def.id)?.name ?? def.name : null,
    bundled: hasBundledBrowser(),
    installed: installed.map(({ id, name }) => ({ id, name })),
    using,
    error,
  };
}

/**
 * Modules switched on in at least one connected client, from their real configs.
 * @param {Array<{ connected: boolean, configuredModules: string[] | null, hasDatabaseUrl: boolean }>} clients
 * @returns {string[]}
 */
export function getActiveModules(clients) {
  const on = new Set();
  for (const c of clients) {
    if (!c.connected) continue;
    const ids = c.configuredModules ?? MCP_MODULES.filter((m) => m.defaultEnabled || (m.id === "db" && c.hasDatabaseUrl)).map((m) => m.id);
    for (const id of ids.includes("all") ? MCP_MODULES.map((m) => m.id) : ids) on.add(id);
  }
  return MCP_MODULES.filter((m) => on.has(m.id)).map((m) => m.id);
}

const MAX_SERIES_DAYS = 30;

/**
 * Group calls into local-time buckets with no gaps: hours for 24h, otherwise days.
 * @param {Array<{ ts: string, tokensSpent: number, tokensSaved: number }>} entries
 * @param {string} range
 * @param {number} now
 */
export function buildUsageSeries(entries, range, now) {
  const hourly = range === "24h";
  /** @param {number} ms */
  const startOf = (ms) => {
    const d = new Date(ms);
    d.setMinutes(0, 0, 0);
    if (!hourly) d.setHours(0);
    return d;
  };
  const times = entries.map((e) => Date.parse(e.ts)).filter(Number.isFinite);
  // A rolling 24 hours touches 25 clock hours, and 7 days touch 8 dates.
  let count = hourly ? 25 : range === "7d" ? 8 : 7;
  if (range === "all" && times.length) {
    const first = startOf(times.reduce((a, b) => Math.min(a, b)));
    const days = Math.round((startOf(now).getTime() - first.getTime()) / 86_400_000) + 1;
    count = Math.min(MAX_SERIES_DAYS, Math.max(7, days));
  }

  /** @type {Map<number, { start: string, calls: number, tokensSpent: number, tokensSaved: number }>} */
  const buckets = new Map();
  for (let i = count - 1; i >= 0; i--) {
    const d = startOf(now);
    if (hourly) d.setTime(d.getTime() - i * 3_600_000);
    else d.setDate(d.getDate() - i);
    buckets.set(d.getTime(), { start: d.toISOString(), calls: 0, tokensSpent: 0, tokensSaved: 0 });
  }
  for (const e of entries) {
    const b = buckets.get(startOf(Date.parse(e.ts)).getTime());
    if (!b) continue;
    b.calls += 1;
    b.tokensSpent += e.tokensSpent;
    b.tokensSaved += e.tokensSaved;
  }
  return { bucket: hourly ? "hour" : "day", points: [...buckets.values()] };
}

/**
 * Measure exact per-module JSON schema token counts from the compiled dev-context-mcp
 * tool definitions (ceil(JSON.stringify(tool).length / 4)), falling back to estimate if unbuilt.
 * @returns {Promise<{ measured: boolean, perModule: Record<string, number> }>}
 */
export async function measureModuleSchemaTokens() {
  const toolsDistPath = path.join(MCP_DIR, "dist", "tools.js");
  /** @type {Record<string, number>} */
  const fallback = {};
  for (const m of MCP_MODULES) {
    fallback[m.id] = m.toolCount * 95;
  }
  if (!fs.existsSync(toolsDistPath)) {
    return { measured: false, perModule: fallback };
  }

  try {
    const mod = await import(pathToFileURL(toolsDistPath).href);
    if (typeof mod.getToolDefinitions !== "function") {
      return { measured: false, perModule: fallback };
    }
    /** @type {Record<string, number>} */
    const perModule = {};
    for (const m of MCP_MODULES) {
      const defs = mod.getToolDefinitions(new Set([m.id]));
      let chars = 0;
      for (const def of defs) {
        chars += JSON.stringify(def).length;
      }
      perModule[m.id] = Math.ceil(chars / 4);
    }
    return { measured: true, perModule };
  } catch {
    return { measured: false, perModule: fallback };
  }
}

/**
 * Read and aggregate token usage & savings from the local JSONL ledger.
 * @param {{ filePath?: string, range?: string }} [opts]
 */
export function getUsageSummary(opts = {}) {
  const filePath = getUsageFilePath(opts.filePath);
  const range = opts.range === "24h" || opts.range === "7d" ? opts.range : "all";
  const now = Date.now();
  const cutoff =
    range === "24h"
      ? now - 24 * 60 * 60 * 1000
      : range === "7d"
        ? now - 7 * 24 * 60 * 60 * 1000
        : 0;

  /** @type {Array<{ ts: string, tool: string, module: string, tokensSpent: number, baselineTokens: number, tokensSaved: number, durationMs: number, isError: boolean }>} */
  const entries = [];

  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== "object") continue;
        const tsMs = Date.parse(String(parsed.ts || ""));
        if (cutoff > 0 && (!Number.isFinite(tsMs) || tsMs < cutoff)) continue;
        entries.push({
          ts: String(parsed.ts || ""),
          tool: String(parsed.tool || "unknown"),
          module: String(parsed.module || "core"),
          tokensSpent: Math.max(0, Number(parsed.tokensSpent) || 0),
          baselineTokens: Math.max(0, Number(parsed.baselineTokens) || 0),
          tokensSaved: Math.max(0, Number(parsed.tokensSaved) || 0),
          durationMs: Math.max(0, Number(parsed.durationMs) || 0),
          isError: Boolean(parsed.isError),
        });
      } catch {
        // Skip malformed lines safely
      }
    }
  }

  let tokensSpent = 0;
  let baselineTokens = 0;
  let tokensSaved = 0;
  /** @type {Map<string, { tool: string, module: string, calls: number, tokensSpent: number, tokensSaved: number, lastTs: string }>} */
  const toolMap = new Map();
  /** @type {Map<string, { module: string, calls: number, tokensSpent: number, tokensSaved: number }>} */
  const modMap = new Map();

  for (const e of entries) {
    tokensSpent += e.tokensSpent;
    baselineTokens += e.baselineTokens;
    tokensSaved += e.tokensSaved;

    const t = toolMap.get(e.tool) ?? { tool: e.tool, module: e.module, calls: 0, tokensSpent: 0, tokensSaved: 0, lastTs: "" };
    t.calls += 1;
    if (e.ts > t.lastTs) t.lastTs = e.ts;
    t.tokensSpent += e.tokensSpent;
    t.tokensSaved += e.tokensSaved;
    toolMap.set(e.tool, t);

    const m = modMap.get(e.module) ?? { module: e.module, calls: 0, tokensSpent: 0, tokensSaved: 0 };
    m.calls += 1;
    m.tokensSpent += e.tokensSpent;
    m.tokensSaved += e.tokensSaved;
    modMap.set(e.module, m);
  }

  const savingsPct = baselineTokens > 0 ? Math.round((tokensSaved / baselineTokens) * 1000) / 10 : 0;

  const byTool = [...toolMap.values()].sort(
    (a, b) => b.tokensSaved - a.tokensSaved || b.tokensSpent - a.tokensSpent || b.calls - a.calls
  );
  const byModule = [...modMap.values()].sort(
    (a, b) => b.tokensSaved - a.tokensSaved || b.tokensSpent - a.tokensSpent
  );
  const recent = entries.slice(-20).reverse();

  const home = os.homedir();
  const displayFile =
    home && filePath.toLowerCase().startsWith(home.toLowerCase())
      ? "~" + filePath.slice(home.length).replace(/\\/g, "/")
      : filePath.replace(/\\/g, "/");

  return {
    range,
    usageFile: displayFile,
    totalCalls: entries.length,
    tokensSpent,
    baselineTokens,
    tokensSaved,
    savingsPct,
    byTool,
    byModule,
    series: buildUsageSeries(entries, range, now),
    recent,
  };
}

/**
 * Reset (delete) the local usage ledger.
 * @param {string} [overridePath]
 */
export function resetUsage(overridePath) {
  const filePath = getUsageFilePath(overridePath);
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
  return { cleared: true, usageFile: filePath };
}
