// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { CLI_TOOLS, MCP_MODULES, MCP_ENTRY, REPO_ROOT } from "../cli/catalog.js";
import {
  buildServerEntry,
  connectClient,
  describeServer,
  detectClientStatuses,
  disconnectClient,
} from "../cli/clients.js";
import { createUiServer } from "../cli/ui/server.js";
import { buildUsageSeries, getActiveModules } from "../cli/usage.js";

describe("toolshed catalog", () => {
  it("points every CLI tool entry to an existing file", () => {
    assert.ok(CLI_TOOLS.length >= 10);
    for (const tool of CLI_TOOLS) {
      assert.ok(fs.existsSync(tool.entry), `Missing CLI entry for ${tool.id}: ${tool.entry}`);
    }
  });

  it("defines all 7 consolidated MCP modules", () => {
    const ids = MCP_MODULES.map((m) => m.id);
    assert.deepEqual(ids, ["core", "git-history", "diagnostics", "test-report", "web", "db", "supply-chain"]);
  });
});

describe("client config manager", () => {
  it("connects and disconnects clients while preserving existing servers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toolshed-clients-"));
    try {
      const homeDir = path.join(tmp, "home");
      const cwd = path.join(tmp, "workspace");
      fs.mkdirSync(path.join(homeDir, ".cursor"), { recursive: true });
      fs.mkdirSync(cwd, { recursive: true });

      // Pre-populate an existing server that must be preserved.
      const cursorPath = path.join(homeDir, ".cursor", "mcp.json");
      fs.writeFileSync(
        cursorPath,
        JSON.stringify({ mcpServers: { existing: { command: "echo", args: ["hi"] } }, customKey: 42 }, null, 2),
        "utf8"
      );

      const res = connectClient("cursor", {
        homeDir,
        cwd,
        modules: ["core", "git-history", "diagnostics"],
      });
      assert.equal(res.configPath, cursorPath);

      const saved = JSON.parse(fs.readFileSync(cursorPath, "utf8"));
      assert.equal(saved.customKey, 42);
      assert.deepEqual(saved.mcpServers.existing, { command: "echo", args: ["hi"] });
      assert.equal(saved.mcpServers["dev-context"].command, "node");
      assert.equal(saved.mcpServers["dev-context"].env.MCP_MODULES, "core,git-history,diagnostics");

      // VS Code uses "servers" root key and type: "stdio"
      const vs = connectClient("vscode", { homeDir, cwd, modules: ["core", "db"], databaseUrl: "postgres://u:p@localhost/db" });
      const vsJson = JSON.parse(fs.readFileSync(vs.configPath, "utf8"));
      assert.equal(vsJson.servers["dev-context"].type, "stdio");
      assert.equal(vsJson.servers["dev-context"].env.DATABASE_URL, "postgres://u:p@localhost/db");

      // Status detection reflects connected state
      const statuses = detectClientStatuses({ homeDir, cwd });
      const cursorStatus = statuses.find((s) => s.id === "cursor");
      assert.ok(cursorStatus?.connected);
      assert.deepEqual(cursorStatus?.configuredModules, ["core", "git-history", "diagnostics"]);

      // Disconnect removes only dev-context
      const disc = disconnectClient("cursor", { homeDir, cwd });
      assert.equal(disc.removed, true);
      const after = JSON.parse(fs.readFileSync(cursorPath, "utf8"));
      assert.equal(after.mcpServers["dev-context"], undefined);
      assert.deepEqual(after.mcpServers.existing, { command: "echo", args: ["hi"] });

      // Antigravity writes ~/.gemini/config/mcp_config.json
      const agy = connectClient("antigravity", { homeDir, cwd, modules: ["core", "git-history"] });
      assert.ok(agy.configPath.endsWith(path.join(".gemini", "config", "mcp_config.json")));
      const agyJson = JSON.parse(fs.readFileSync(agy.configPath, "utf8"));
      assert.equal(agyJson.mcpServers["dev-context"].env.MCP_MODULES, "core,git-history");

      // Codex CLI writes & disconnects TOML while preserving other TOML sections
      const codexPath = path.join(homeDir, ".codex", "config.toml");
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      fs.writeFileSync(codexPath, 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "echo"\n', "utf8");
      connectClient("codex", { homeDir, cwd, modules: ["core", "diagnostics"] });
      const codexRaw = fs.readFileSync(codexPath, "utf8");
      assert.ok(codexRaw.includes('model = "gpt-5"'));
      assert.ok(codexRaw.includes("[mcp_servers.other]"));
      assert.ok(codexRaw.includes("[mcp_servers.dev-context]"));
      assert.ok(codexRaw.includes('MCP_MODULES = "core,diagnostics"'));
      const codexStatus = detectClientStatuses({ homeDir, cwd }).find((s) => s.id === "codex");
      assert.equal(codexStatus?.connected, true);
      assert.deepEqual(codexStatus?.configuredModules, ["core", "diagnostics"]);
      disconnectClient("codex", { homeDir, cwd });
      const codexAfter = fs.readFileSync(codexPath, "utf8");
      assert.ok(!codexAfter.includes("[mcp_servers.dev-context]"));
      assert.ok(codexAfter.includes("[mcp_servers.other]"));

      // Zed uses context_servers with source: "custom"
      const zed = connectClient("zed", { homeDir, cwd, modules: ["core"] });
      const zedJson = JSON.parse(fs.readFileSync(zed.configPath, "utf8"));
      assert.equal(zedJson.context_servers["dev-context"].source, "custom");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("builds forward-slash paths in server entries", () => {
    const entry = buildServerEntry({ modules: ["core"], entryPath: MCP_ENTRY });
    assert.ok(!String(entry.args[0]).includes("\\"));
    assert.equal(entry.command, "node");
  });

  it("uses bundled node binary when nodePath or TOOLSHED_BUNDLED_NODE is provided", () => {
    const entry = buildServerEntry({
      modules: ["core"],
      entryPath: MCP_ENTRY,
      nodePath: path.join(REPO_ROOT, "runtime", "node.exe"),
    });
    assert.ok(String(entry.command).endsWith("/runtime/node.exe"));
    assert.ok(!String(entry.command).includes("\\"));
  });
});

describe("toolshed Web UI server", () => {
  it("serves HTML, state, preview, and connect/disconnect APIs on 127.0.0.1", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toolshed-ui-"));
    const homeDir = path.join(tmp, "home");
    const cwd = path.join(tmp, "repo");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const server = createUiServer({ homeDir, cwd });
    await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("toolshed"));

      const stateRes = await fetch(`${base}/api/state`);
      assert.equal(stateRes.status, 200);
      const state = await stateRes.json();
      assert.equal(state.ok, true);
      assert.equal(state.modules.length, 7);
      assert.ok(state.clients.length >= 5);

      const previewRes = await fetch(`${base}/api/preview-config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modules: ["core", "test-report"] }),
      });
      const preview = await previewRes.json();
      assert.equal(preview.ok, true);
      assert.equal(preview.snippet.mcpServers["dev-context"].env.MCP_MODULES, "core,test-report");

      const connectRes = await fetch(`${base}/api/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId: "cursor", modules: ["core", "diagnostics"] }),
      });
      const connected = await connectRes.json();
      assert.equal(connected.ok, true);
      assert.ok(connected.clients.find((c) => c.id === "cursor").connected);

      const discRes = await fetch(`${base}/api/disconnect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId: "cursor" }),
      });
      const disconnected = await discRes.json();
      assert.equal(disconnected.ok, true);
      assert.equal(disconnected.clients.find((c) => c.id === "cursor").connected, false);

      // Origin guard rejects foreign origins
      const evilRes = await fetch(`${base}/api/state`, {
        headers: { Origin: "https://evil.example" },
      });
      assert.equal(evilRes.status, 403);
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks container-local connect/disconnect and returns HTTP MCP snippet in container mode", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toolshed-ui-docker-"));
    const homeDir = path.join(tmp, "home");
    const cwd = path.join(tmp, "repo");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const server = createUiServer({
      homeDir,
      cwd,
      inContainer: true,
      mcpHttpUrl: "http://127.0.0.1:4318/mcp",
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const stateRes = await fetch(`${base}/api/state`);
      const state = await stateRes.json();
      assert.equal(state.inContainer, true);
      assert.equal(state.mcpHttpUrl, "http://127.0.0.1:4318/mcp");

      const previewRes = await fetch(`${base}/api/preview-config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ modules: ["core"] }),
      });
      const preview = await previewRes.json();
      assert.equal(preview.ok, true);
      assert.equal(preview.transport, "http");
      assert.equal(preview.snippet.mcpServers["dev-context"].url, "http://127.0.0.1:4318/mcp");

      const connectRes = await fetch(`${base}/api/connect`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ clientId: "antigravity", modules: ["core"] }),
      });
      assert.equal(connectRes.status, 400);
      const connectErr = await connectRes.json();
      assert.equal(connectErr.ok, false);
      assert.match(connectErr.error, /Docker container/i);
      assert.equal(fs.existsSync(path.join(homeDir, ".gemini", "config", "mcp_config.json")), false);
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("measures real module schema tokens and serves /api/usage and /api/usage/reset", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "toolshed-usage-"));
    const homeDir = path.join(tmp, "home");
    const cwd = path.join(tmp, "repo");
    const usageFile = path.join(tmp, "usage.jsonl");
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });

    const nowIso = new Date().toISOString();
    fs.writeFileSync(
      usageFile,
      [
        JSON.stringify({ ts: nowIso, source: "mcp", tool: "read_file_range", module: "core", tokensSpent: 300, baselineTokens: 1500, tokensSaved: 1200, durationMs: 12, isError: false }),
        JSON.stringify({ ts: nowIso, source: "mcp", tool: "get_git_status", module: "core", tokensSpent: 100, baselineTokens: 100, tokensSaved: 0, durationMs: 25, isError: false }),
      ].join("\n") + "\n",
      "utf8"
    );

    const server = createUiServer({ homeDir, cwd, usageFile });
    await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const state = await (await fetch(`${base}/api/state`)).json();
      assert.equal(state.ok, true);
      assert.ok(typeof state.mcpVersion === "string" && state.mcpVersion.length > 0);
      assert.ok(state.modules.every((m) => typeof m.schemaTokens === "number" && m.schemaTokens > 0));

      const usage = await (await fetch(`${base}/api/usage?range=24h`)).json();
      assert.equal(usage.ok, true);
      assert.equal(usage.totalCalls, 2);
      assert.equal(usage.tokensSpent, 400);
      assert.equal(usage.baselineTokens, 1600);
      assert.equal(usage.tokensSaved, 1200);
      assert.equal(usage.savingsPct, 75);
      assert.equal(usage.byTool[0].tool, "read_file_range");

      const reset = await (await fetch(`${base}/api/usage/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
      assert.equal(reset.ok, true);
      assert.equal(reset.totalCalls, 0);
    } finally {
      server.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("overview data", () => {
  /** @param {(dir: string) => void | Promise<void>} fn */
  const inTmp = async (fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "toolshed-overview-"));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  /** @param {string} dir @param {string} version */
  const fakeServer = (dir, version) => {
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "dev-context-mcp", version }));
    fs.writeFileSync(path.join(dir, "dist", "server.js"), "");
    return path.join(dir, "dist", "server.js");
  };

  it("describes which dev-context copy a client runs", () => inTmp((dir) => {
    const old = describeServer({ command: "node", args: [fakeServer(dir, "3.0.0")], env: { TAVILY_API_KEY: "k" } });
    assert.equal(old.serverVersion, "3.0.0");
    assert.equal(old.usesThisInstall, false);
    assert.equal(old.serverMissing, false);
    assert.equal(old.hasSearchProvider, true);
    assert.equal(describeServer({ args: [path.join(dir, "gone", "dist", "server.js")] }).serverMissing, true);
    assert.equal(describeServer({ args: [MCP_ENTRY] }).usesThisInstall, true);
    for (const entry of [null, {}, { url: "http://127.0.0.1:4318/mcp" }, { args: "bad" }, { args: ["server.js"] }]) {
      const d = describeServer(/** @type {any} */ (entry));
      assert.deepEqual([d.serverPath, d.serverMissing, d.serverVersion], [null, false, null]);
    }
  }));

  it("reads the real state of JSON and TOML clients and never returns their keys", () => inTmp(async (dir) => {
    const script = fakeServer(path.join(dir, "old"), "4.0.0");
    fs.mkdirSync(path.join(dir, ".codex"));
    fs.writeFileSync(path.join(dir, ".codex", "config.toml"), `[mcp_servers.other]\nargs = ["/x/other.js"]\n\n[mcp_servers.dev-context]\ncommand = "node"\nargs = [${JSON.stringify(script)}]\n\n[mcp_servers.dev-context.env]\nTAVILY_API_KEY = "toml-secret"\n`);
    fs.mkdirSync(path.join(dir, ".cursor"));
    fs.writeFileSync(path.join(dir, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { "dev-context": { command: "node", args: [script], env: { MCP_MODULES: "core,db", SEARXNG_URL: "json-secret", DATABASE_URL: "db-secret" } } } }));
    const server = createUiServer({ homeDir: dir, cwd: dir, inContainer: false });
    await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
    try {
      const addr = /** @type {import("node:net").AddressInfo} */ (server.address());
      const text = await (await fetch(`http://127.0.0.1:${addr.port}/api/state`)).text();
      assert.doesNotMatch(text, /-secret/);
      const state = JSON.parse(text);
      for (const id of ["codex", "cursor"]) {
        const c = state.clients.find((x) => x.id === id);
        assert.deepEqual([c.connected, c.serverVersion, c.hasSearchProvider], [true, "4.0.0", true], id);
      }
      assert.equal(typeof state.toolshedVersion, "string");
      assert.equal(typeof state.playwrightInstalled, "boolean");
      assert.ok(state.activeModules.includes("db") && state.activeModules.includes("git-history"));
    } finally {
      server.close();
    }
  }));

  it("saves the browser choice and rejects anything that is not a browser", () => inTmp(async (dir) => {
    const settingsFile = path.join(dir, "settings.json");
    fs.writeFileSync(settingsFile, '{"other":1}');
    const server = createUiServer({ homeDir: dir, cwd: dir, inContainer: false, settingsFile });
    await new Promise((r) => server.listen(0, "127.0.0.1", () => r(undefined)));
    try {
      const base = `http://127.0.0.1:${/** @type {import("node:net").AddressInfo} */ (server.address()).port}`;
      /** @param {unknown} browser @param {Record<string, string>} [headers] */
      const post = (browser, headers = {}) => fetch(`${base}/api/browser`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ browser }) });
      const before = (await (await fetch(`${base}/api/state`)).json()).browser;
      assert.deepEqual([before.choice, before.source], ["default", "default"]);
      assert.ok(Array.isArray(before.installed));

      const saved = await (await post("firefox")).json();
      assert.deepEqual([saved.browser.choice, saved.browser.source], ["firefox", "settings"]);
      for (const bad of ["C:\\evil.exe", "/bin/sh", "", null, { a: 1 }]) assert.equal((await post(bad)).status, 400);
      assert.equal((await post("edge", { origin: "https://evil.example" })).status, 403);
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, "utf8")), { other: 1, browser: "firefox" });
    } finally {
      server.close();
    }
  }));

  it("keeps a client's own settings when it is updated", () => inTmp((dir) => {
    const opts = { homeDir: dir, cwd: dir, entryPath: "/new/dist/server.js" };
    const file = path.join(dir, ".cursor", "mcp.json");
    const write = (entry, indent = 2) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ other: 1, mcpServers: { a: { command: "x" }, "dev-context": entry } }, null, indent));
    };
    const update = (extra = {}) => {
      connectClient("cursor", { ...opts, ...extra });
      const d = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.deepEqual([d.other, d.mcpServers.a], [1, { command: "x" }]);
      return d.mcpServers["dev-context"];
    };

    write({ command: "npx", args: ["tsx", "/old/src/server.ts", "--flag"], env: [], alwaysAllow: ["grep"], disabled: false, timeout: 60 }, "\t");
    const roo = update();
    assert.match(roo.args[0], /new\/dist\/server\.js$/);
    assert.deepEqual(roo.args.slice(1), ["--flag"]);
    assert.notEqual(roo.command, "npx");
    assert.deepEqual([roo.alwaysAllow, roo.disabled, roo.timeout, roo.env], [["grep"], false, 60, []]);
    assert.match(fs.readFileSync(file, "utf8"), /^\{\n\t"other"/);

    const env = { TAVILY_API_KEY: "k", DATABASE_URL: "postgres://x", REPO_ROOT: "/mine", MCP_MODULES: "core,db" };
    write({ command: "node", args: ["/old/dist/server.js"], env });
    assert.deepEqual(update().env, env);
    assert.deepEqual(update({ modules: ["core"] }).env, { ...env, MCP_MODULES: "core" });

    write({ type: "http", url: "http://127.0.0.1:4318/mcp", headers: { Authorization: "x" } });
    assert.deepEqual(Object.keys(update()).sort(), ["args", "command"]);
    assert.deepEqual(update(), update(), "updating twice changes nothing");
  }));

  it("keeps Codex TOML settings when it is updated", () => inTmp((dir) => {
    const file = path.join(dir, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(file));
    const opts = { homeDir: dir, cwd: dir, entryPath: "/new/dist/server.js" };
    fs.writeFileSync(file, 'model = "m"\n\n[mcp_servers.dev-context]\ncommand = "npx"\nargs = [\n  "tsx",\n  "/old/server.ts",\n]\nstartup_timeout_sec = 30 # slow disk\n\n[mcp_servers.dev-context.env]\nTAVILY_API_KEY = "k"\nMCP_MODULES = "core,db"\n\n[tui]\ntheme = "dark"\n');
    connectClient("codex", opts);
    const t = fs.readFileSync(file, "utf8");
    for (const keep of ['model = "m"', "startup_timeout_sec = 30 # slow disk", 'TAVILY_API_KEY = "k"', 'MCP_MODULES = "core,db"', '[tui]\ntheme = "dark"']) assert.ok(t.includes(keep), keep);
    assert.ok(!t.includes("tsx") && !t.includes("/old/"));
    assert.equal(t.split("[mcp_servers.dev-context]").length, 2);
    assert.equal(t.split("[mcp_servers.dev-context.env]").length, 2);
    connectClient("codex", { ...opts, modules: ["core"] });
    const again = fs.readFileSync(file, "utf8");
    assert.equal(again.match(/MCP_MODULES/g)?.length, 1);
    assert.ok(again.includes('MCP_MODULES = "core"') && again.includes("startup_timeout_sec = 30"));

    fs.writeFileSync(file, '[mcp_servers.dev-context]\ncommand = "node"\nargs = ["/old/server.js"]\nenv = { TAVILY_API_KEY = "k" }\n');
    connectClient("codex", opts);
    const inline = fs.readFileSync(file, "utf8");
    assert.ok(!/^env = /m.test(inline) && inline.includes('TAVILY_API_KEY = "k"'));
  }));

  it("counts only modules that connected clients have on", () => {
    const c = (over) => ({ connected: true, configuredModules: null, hasDatabaseUrl: false, ...over });
    assert.deepEqual(getActiveModules([]), []);
    assert.deepEqual(getActiveModules([c({ connected: false })]), []);
    assert.deepEqual(getActiveModules([c({ configuredModules: ["web", "core"] })]), ["core", "web"]);
    assert.ok(!getActiveModules([c({})]).includes("db"));
    assert.ok(getActiveModules([c({ hasDatabaseUrl: true })]).includes("db"));
    assert.equal(getActiveModules([c({ configuredModules: ["all"] })]).length, 7);
  });

  it("groups usage into periods without gaps and loses no call in range", () => {
    const now = new Date(2026, 11, 13, 22, 30).getTime();
    const at = (d, h) => ({ ts: new Date(2026, 11, d, h).toISOString(), tokensSpent: 10, tokensSaved: 5 });
    const entries = [at(10, 0), at(10, 23), at(12, 9), at(13, 22)];
    const all = buildUsageSeries(entries, "all", now);
    assert.equal(all.bucket, "day");
    assert.deepEqual(all.points.map((p) => p.calls), [0, 0, 0, 2, 0, 1, 1]);
    assert.equal(all.points.reduce((n, p) => n + p.tokensSpent, 0), 40);
    const day = buildUsageSeries([at(13, 22), at(13, 1)], "24h", now);
    assert.deepEqual([day.bucket, day.points.length, day.points[24].calls, day.points[3].calls], ["hour", 25, 1, 1]);
    // The oldest call each rolling range can contain still gets a bar.
    for (const [range, ms] of /** @type {Array<[string, number]>} */ ([["24h", 86_400_000], ["7d", 7 * 86_400_000]])) {
      const oldest = { ts: new Date(now - ms + 1000).toISOString(), tokensSpent: 1, tokensSaved: 0 };
      assert.equal(buildUsageSeries([oldest], range, now).points[0].calls, 1, range);
    }
    assert.equal(buildUsageSeries([at(1, 5), { ts: new Date(2025, 0, 1).toISOString(), tokensSpent: 1, tokensSaved: 0 }], "all", now).points.length, 30);
    assert.equal(buildUsageSeries([], "all", now).points.length, 7);
    assert.equal(buildUsageSeries([{ ts: "bad", tokensSpent: 1, tokensSaved: 0 }], "all", now).points.length, 7);
  });
});

describe("toolshed CLI binary", () => {
  const binPath = path.join(REPO_ROOT, "bin", "toolshed.js");

  it("prints help and status", () => {
    const help = spawnSync(process.execPath, [binPath, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes("toolshed ui"));
    assert.ok(help.stdout.includes("toolshed setup"));

    const status = spawnSync(process.execPath, [binPath, "status"], { encoding: "utf8" });
    assert.equal(status.status, 0);
    assert.ok(status.stdout.includes("dev-context-mcp"));
  });

  it("dispatches to bundled CLI tools (diff-brief, diagnostics)", () => {
    const db = spawnSync(process.execPath, [binPath, "diff-brief", "--help"], { encoding: "utf8" });
    assert.equal(db.status, 0);
    assert.ok((db.stdout + db.stderr).toLowerCase().includes("diff"));

    const diag = spawnSync(process.execPath, [binPath, "diagnostics", "--help"], { encoding: "utf8" });
    assert.equal(diag.status, 0);
  });
});
