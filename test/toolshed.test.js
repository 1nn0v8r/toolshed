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
  detectClientStatuses,
  disconnectClient,
} from "../cli/clients.js";
import { createUiServer } from "../cli/ui/server.js";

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
