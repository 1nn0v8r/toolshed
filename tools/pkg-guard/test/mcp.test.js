// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkCommand, checkPackages, extractInstallTargets, formatReportText, scanProject } from "../src/api.js";
import { createHandler } from "../src/mcp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const NOW = Date.parse("2026-12-01T00:00:00Z");

/** @param {string[]} missing @returns {typeof fetch} */
function fakeFetch(missing = []) {
  /** @type {any} */
  const impl = async (/** @type {any} */ url) => {
    const name = decodeURIComponent(String(url).replace(/\/json$/, "").split("/").pop() || "");
    if (missing.includes(name)) return new Response("nf", { status: 404 });
    const created = new Date(NOW - 900 * 86_400_000).toISOString();
    return Response.json({
      name,
      time: { created },
      versions: { "1.0.0": {}, "2.0.0": {} },
      "dist-tags": { latest: "2.0.0" },
      repository: { url: "https://github.com/x/y" },
    });
  };
  return impl;
}

/** @param {import("node:test").TestContext} t */
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-guard-mcp-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("api: extractInstallTargets finds packages across chained commands", () => {
  const r = extractInstallTargets("cd web && npm i -D vitest zod@3 && pip install 'requests>=2'");
  assert.deepEqual(
    r.deps.map((d) => `${d.ecosystem}:${d.name}`),
    ["npm:vitest", "npm:zod", "pypi:requests"]
  );
  assert.equal(extractInstallTargets("git status").deps.length, 0);
});

test("api: shell redirects and background jobs are not read as packages", () => {
  const names = (/** @type {string} */ c) => extractInstallTargets(c).deps.map((d) => d.name);
  assert.deepEqual(names("npm install zod --dry-run 2>&1 | tail -3"), ["zod"]);
  assert.deepEqual(names("pip install requests > out.log 2>/dev/null"), ["requests"]);
  assert.deepEqual(names("npm i zod &> log.txt && echo ok"), ["zod"]);
  assert.deepEqual(names("npm i zod >>log 2>&1 &"), ["zod"]);
  assert.deepEqual(names("yarn add lodash 1>&2"), ["lodash"]);
  assert.deepEqual(names("npm i x & npm i y"), ["x", "y"]);
  assert.deepEqual(names('npm i "a>b"'), ["a>b"]);
});

test("api: checkCommand verifies online with an injected registry", async () => {
  const r = await checkCommand("npm install express made-up-pkg-xyz", { fetchImpl: fakeFetch(["made-up-pkg-xyz"]), nowMs: NOW });
  assert.equal(r.ok, false);
  assert.equal(r.verifiedOnline, true);
  assert.deepEqual(r.findings.map((f) => f.ruleId), ["pkg.not-found"]);
  assert.match(formatReportText(r), /BLOCKED, 1 error/);
});

test("api: checkPackages validates input and supports ecosystems", async () => {
  await assert.rejects(checkPackages(["x"], /** @type {any} */ ("maven")), /Unsupported ecosystem/);
  await assert.rejects(checkPackages(["a; rm -rf /"], "npm"), /Invalid package spec/);
  await assert.rejects(checkPackages(["--registry=x"], "npm"), /Invalid package spec/);
  await assert.rejects(checkPackages([" "], "npm"), /No package names/);
  const r = await checkPackages(["serde@1", "tokio"], "cargo", { offline: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.packages.map((p) => p.name), ["serde", "tokio"]);
});

test("api: scanProject is offline by default and respects .pkg-guard.json", async (t) => {
  const root = tmpDir(t);
  fs.writeFileSync(path.join(root, "requirements.txt"), "reqeusts==2.0\nflask\n");
  const r = await scanProject({ cwd: root, paths: ["."] });
  assert.equal(r.verifiedOnline, false);
  assert.equal(r.summary.errors, 1);
  fs.writeFileSync(path.join(root, ".pkg-guard.json"), JSON.stringify({ allowPackages: ["reqeusts"] }));
  assert.equal((await scanProject({ cwd: root, paths: ["."] })).summary.errors, 0);
});

test("mcp: initialize, list, call, and protocol errors", async (t) => {
  const handle = createHandler({ root: tmpDir(t), fetchImpl: fakeFetch(["ghost-pkg"]), nowMs: NOW });
  const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "pkg-guard");
  const old = await handle({ jsonrpc: "2.0", id: 9, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  assert.equal(old.result.protocolVersion, "2025-11-25");
  assert.equal(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  const list = await handle({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(list.result.tools.length, 3);
  const call = await handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check_packages", arguments: { packages: ["ghost-pkg"] } } });
  assert.match(call.result.content[0].text, /ghost-pkg.*does not exist/);
  const unknown = await handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope" } });
  assert.equal(unknown.error.code, -32602);
  const missing = await handle({ jsonrpc: "2.0", id: 5, method: "resources/list" });
  assert.equal(missing.error.code, -32601);
  assert.equal((await handle({ jsonrpc: "2.0", id: 6, method: "ping" })).result !== undefined, true);
});

test("mcp: stdio server answers over a real process", () => {
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map((m) => JSON.stringify(m)).join("\n") + "\nnot json\n";
  const r = spawnSync(process.execPath, [path.join(here, "..", "src", "mcp.js")], { input, encoding: "utf8", timeout: 30000 });
  const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.find((l) => l.id === 1).result.serverInfo.name, "pkg-guard");
  assert.equal(lines.find((l) => l.id === 2).result.tools.length, 3);
  assert.equal(lines.find((l) => l.error && l.error.code === -32700).id, null);
});
