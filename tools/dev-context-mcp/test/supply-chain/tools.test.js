// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkCommand,
  checkPackages,
  extractInstallTargets,
  formatReportText,
  scanProject,
} from "../../modules/supply-chain/api.js";
import { parseFileContent } from "../../modules/supply-chain/parsers.js";
import { TOOL_DEFINITIONS, handleTool } from "../../modules/supply-chain/tools.js";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "supply-chain-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("tool definitions are well formed and read-only", () => {
  assert.deepEqual(
    TOOL_DEFINITIONS.map((d) => d.name),
    ["check_packages", "check_install_command", "scan_dependencies"]
  );
  for (const d of TOOL_DEFINITIONS) {
    assert.equal(d.inputSchema.type, "object");
    assert.equal(d.annotations.readOnlyHint, true);
  }
});

test("extractInstallTargets finds packages across chained commands", () => {
  const r = extractInstallTargets("cd web && npm i -D vitest zod@3 && pip install 'requests>=2'");
  assert.deepEqual(r.deps.map((d) => `${d.ecosystem}:${d.name}`), ["npm:vitest", "npm:zod", "pypi:requests"]);
  assert.equal(extractInstallTargets("git status").deps.length, 0);
});

test("shell redirects and background jobs are not read as packages", () => {
  const names = (/** @type {string} */ c) => extractInstallTargets(c).deps.map((d) => d.name);
  assert.deepEqual(names("npm install zod --dry-run 2>&1 | tail -3"), ["zod"]);
  assert.deepEqual(names("pip install requests > out.log 2>/dev/null"), ["requests"]);
  assert.deepEqual(names("npm i zod &> log.txt && echo ok"), ["zod"]);
  assert.deepEqual(names("npm i zod >>log 2>&1 &"), ["zod"]);
  assert.deepEqual(names("yarn add lodash 1>&2"), ["lodash"]);
  assert.deepEqual(names("npm i x & npm i y"), ["x", "y"]);
  assert.deepEqual(names('npm i "a>b"'), ["a>b"]);
});

test("checkCommand verifies online with an injected registry", async () => {
  const r = await checkCommand("npm install express made-up-pkg-xyz", { fetchImpl: fakeFetch(["made-up-pkg-xyz"]), nowMs: NOW });
  assert.equal(r.ok, false);
  assert.equal(r.verifiedOnline, true);
  assert.deepEqual(r.findings.map((f) => f.ruleId), ["pkg.not-found"]);
  assert.match(formatReportText(r), /BLOCKED, 1 error/);
});

test("checkPackages validates input and supports ecosystems", async () => {
  await assert.rejects(checkPackages(["x"], /** @type {any} */ ("maven")), /Unsupported ecosystem/);
  await assert.rejects(checkPackages(["a; rm -rf /"], "npm"), /Invalid package spec/);
  await assert.rejects(checkPackages(["--registry=x"], "npm"), /Invalid package spec/);
  await assert.rejects(checkPackages([" "], "npm"), /No package names/);
  const r = await checkPackages(["serde@1", "tokio"], "cargo", { offline: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.packages.map((p) => p.name), ["serde", "tokio"]);
});

test("scanProject is offline by default and respects .pkg-guard.json", async (t) => {
  const root = tmpDir(t);
  fs.writeFileSync(path.join(root, "requirements.txt"), "reqeusts==2.0\nflask\n");
  const r = await scanProject({ cwd: root, paths: ["."] });
  assert.equal(r.verifiedOnline, false);
  assert.equal(r.summary.errors, 1);
  fs.writeFileSync(path.join(root, ".pkg-guard.json"), JSON.stringify({ allowPackages: ["reqeusts"] }));
  assert.equal((await scanProject({ cwd: root, paths: ["."] })).summary.errors, 0);
});

test("handleTool: check_packages flags typosquats and missing packages", async (t) => {
  const root = tmpDir(t);
  const r = await handleTool("check_packages", { packages: ["expresss", "ghost-pkg"] }, root, { fetchImpl: fakeFetch(["ghost-pkg"]), nowMs: NOW });
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /BLOCKED/);
  assert.match(r.content[0].text, /intended "express"/);
  assert.match(r.content[0].text, /ghost-pkg.*does not exist/);
});

test("handleTool: commands that install nothing are reported as such", async (t) => {
  const r = await handleTool("check_install_command", { command: "npm test", offline: true }, tmpDir(t));
  assert.match(r.content[0].text, /installs no registry packages/);
});

test("handleTool: scan_dependencies stays inside the repo root", async (t) => {
  const root = tmpDir(t);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { lodahs: "^4.0.0" } }));
  assert.match((await handleTool("scan_dependencies", {}, root)).content[0].text, /lodahs/);
  assert.equal((await handleTool("scan_dependencies", { paths: ["../.."] }, root)).isError, true);
  assert.equal((await handleTool("scan_dependencies", { diffRef: "--output=x" }, root)).isError, true);
});

test("handleTool: bad input is an error result, never a throw", async (t) => {
  const root = tmpDir(t);
  assert.equal((await handleTool("check_packages", { packages: "express" }, root)).isError, true);
  assert.equal((await handleTool("check_packages", { packages: ["--evil"] }, root)).isError, true);
  assert.equal((await handleTool("check_packages", { packages: ["x"], ecosystem: "maven" }, root)).isError, true);
  assert.equal((await handleTool("check_install_command", {}, root)).isError, true);
  assert.equal((await handleTool("nope", {}, root)).isError, true);
});

/** @param {string} file @param {string[]} lines */
const found = (file, lines) => parseFileContent(file, lines.join("\n")).deps.map((d) => `${d.line}:${d.name}`);

test("commands continued with a backslash: every package is found, on its own line", () => {
  assert.deepEqual(found("Dockerfile", ["RUN npm install playwright@^1 \\", "    && npx playwright install --with-deps chromium \\", "    && chmod -R a+rx /x"]), ["1:playwright", "2:playwright"]);
  assert.deepEqual(found("Dockerfile", ["RUN pip install \\", "    requests==2.0 \\", "    # a comment", "    flask", "RUN echo done"]), ["2:requests", "4:flask"]);
  assert.deepEqual(found("setup.sh", ["npm install -D \\", "  left \\", "  right", "npm install other"]), ["2:left", "3:right", "4:other"]);
  assert.deepEqual(found("setup.sh", ["if true; then \\", "  npm install inner; \\", "fi"]), ["2:inner"]);
  assert.deepEqual(found("setup.sh", ["npm install last \\"]), ["1:last"]);
  assert.deepEqual(parseFileContent("setup.sh", "npm install \\\r\n  crlf\r\n").deps.map((d) => d.name), ["crlf"]);
  assert.deepEqual(extractInstallTargets("npm install \\\n  one \\\n  two").deps.map((d) => d.name), ["one", "two"]);
});

test("scan_dependencies checks a package added on a continued line", async (t) => {
  const root = tmpDir(t);
  const git = (/** @type {string[]} */ ...args) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "pipe" });
  git("init", "-q");
  fs.writeFileSync(path.join(root, "Dockerfile"), "RUN npm install \\\n  express\n");
  git("add", "-A");
  git("commit", "-qm", "one");
  fs.writeFileSync(path.join(root, "Dockerfile"), "RUN npm install \\\n  express \\\n  ghost-pkg\n");
  const opts = { fetchImpl: fakeFetch(["ghost-pkg", "\\"]), nowMs: NOW };
  for (const args of [{ verify: true }, { verify: true, diffRef: "HEAD" }]) {
    const text = (await handleTool("scan_dependencies", args, root, opts)).content[0].text;
    assert.match(text, /Dockerfile:3\]: Package "ghost-pkg" does not exist/);
    assert.match(text, /1 error/);
  }
});
