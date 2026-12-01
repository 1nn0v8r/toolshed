// @ts-check
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decide, evaluate, loadHookOptions, toOutput } from "../src/hook.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(here, "..", "src", "hook.js");
const NOW = Date.parse("2026-12-01T00:00:00Z");
const DAY = 86_400_000;

/**
 * Fake registry: names in `missing` 404, names in `fresh` were published 2
 * days ago, everything else is a mature package with a repository.
 * @param {{ missing?: string[], fresh?: string[], fail?: boolean }} [spec]
 * @returns {typeof fetch}
 */
function fakeFetch(spec = {}) {
  const missing = new Set(spec.missing || []);
  const fresh = new Set(spec.fresh || []);
  /** @type {any} */
  const impl = async (/** @type {any} */ url) => {
    if (spec.fail) throw new Error("network down");
    const u = String(url);
    const name = decodeURIComponent(u.replace(/\/json$/, "").split("/").filter(Boolean).pop() || "");
    if (missing.has(name)) return new Response("not found", { status: 404 });
    const created = new Date(NOW - (fresh.has(name) ? 2 : 900) * DAY).toISOString();
    if (u.includes("pypi")) {
      return Response.json({
        info: { name, project_urls: { Source: "https://github.com/x/y" }, home_page: "https://x" },
        releases: { "1.0.0": [{ upload_time_iso_8601: created }], "1.1.0": [{ upload_time_iso_8601: created }] },
      });
    }
    return Response.json({
      name,
      time: { created, modified: created, "1.0.0": created, "1.1.0": created },
      versions: { "1.0.0": {}, "1.1.0": {} },
      "dist-tags": { latest: "1.1.0" },
      repository: { url: "https://github.com/x/y" },
    });
  };
  return impl;
}

/** @param {import("node:test").TestContext} t */
function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-guard-hook-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** @param {string} command @param {string} [cwd] */
function payload(command, cwd) {
  return { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: cwd || os.tmpdir() };
}

/**
 * @param {string} command
 * @param {import("../src/hook.js").HookOptions} [options]
 * @param {Parameters<typeof fakeFetch>[0]} [reg]
 * @param {string} [cwd]
 */
async function run(command, options = {}, reg = {}, cwd) {
  return evaluate(payload(command, cwd), { fetchImpl: fakeFetch(reg), nowMs: NOW, options });
}

test("allows commands that install nothing, with no network", async () => {
  const noNet = /** @type {any} */ (() => {
    throw new Error("network must not be used");
  });
  for (const command of ["ls -la", "git status", "node build.js", "npmx foo", "", "echo npm install foo | cat"]) {
    const r = await evaluate(payload(command), { fetchImpl: noNet, options: {} });
    assert.equal(r.decision, "pass", command);
  }
  assert.equal((await evaluate({ tool_input: {} })).decision, "pass");
  assert.equal((await evaluate(null)).decision, "pass");
});

test("allows installs with no package arguments", async () => {
  for (const command of ["npm install", "npm ci", "pip install -r requirements.txt", "pnpm i", "cargo build"]) {
    assert.equal((await run(command)).decision, "pass", command);
  }
});

test("redirects such as 2>&1 do not trip the check", async () => {
  assert.equal((await run("npm install zod --dry-run 2>&1 | tail -3")).decision, "pass");
  assert.equal((await run("pip install requests --dry-run > out.log 2>&1")).decision, "pass");
});

test("denies a package that does not exist on the registry", async () => {
  const r = await run("npm install express react-super-auth-helper", {}, { missing: ["react-super-auth-helper"] });
  assert.equal(r.decision, "deny");
  assert.match(r.reason, /react-super-auth-helper/);
  assert.match(r.reason, /pkg\.not-found/);
  assert.ok(!r.reason.includes(".."), r.reason);
});

test("denies typosquats offline too and names the intended package", async () => {
  const r = await run("cd app && pip install reqeusts", { offline: true });
  assert.equal(r.decision, "deny");
  assert.match(r.reason, /pkg\.typosquat-suspect/);
  assert.match(r.reason, /intended "requests"/);
});

test("asks on brand-new packages, honors warnings mode", async () => {
  const reg = { fresh: ["shiny-new-lib"] };
  assert.equal((await run("yarn add shiny-new-lib", {}, reg)).decision, "ask");
  assert.equal((await run("yarn add shiny-new-lib", { warnings: "allow" }, reg)).decision, "pass");
  assert.equal((await run("yarn add shiny-new-lib", { warnings: "deny" }, reg)).decision, "deny");
});

test(".pkg-guard.json allowPackages and hook options are honored", async (t) => {
  const dir = tmpDir(t);
  const reg = { missing: ["internal-private-pkg"], fresh: ["shiny-new-lib"] };
  fs.writeFileSync(
    path.join(dir, ".pkg-guard.json"),
    JSON.stringify({ allowPackages: ["internal-*"], hook: { warnings: "allow", timeoutMs: 1234, bogus: 1 } })
  );
  assert.deepEqual(loadHookOptions(dir), { warnings: "allow", timeoutMs: 1234 });
  const input = (/** @type {string} */ c) => payload(c, dir);
  const deps = { fetchImpl: fakeFetch(reg), nowMs: NOW };
  assert.equal((await evaluate(input("npm i internal-private-pkg"), deps)).decision, "pass");
  assert.equal((await evaluate(input("npm i shiny-new-lib"), deps)).decision, "pass");
});

test("loadHookOptions tolerates missing and broken config", (t) => {
  const dir = tmpDir(t);
  assert.deepEqual(loadHookOptions(dir), {});
  fs.writeFileSync(path.join(dir, ".pkg-guard.json"), "{not json");
  assert.deepEqual(loadHookOptions(dir), {});
  fs.writeFileSync(path.join(dir, ".pkg-guard.json"), JSON.stringify({ hook: { warnings: "maybe", timeoutMs: 5 } }));
  assert.deepEqual(loadHookOptions(dir), {});
});

test("network failures never block by default, but can with requireNetwork", async () => {
  assert.equal((await run("npm i left-pad-plus-ultra", {}, { fail: true })).decision, "pass");
  assert.equal((await run("npm i left-pad-plus-ultra", { requireNetwork: true }, { fail: true })).decision, "deny");
});

test("npx: warnings ignored, missing packages denied, local bins skipped", async (t) => {
  assert.equal((await run("npx tsc --noEmit", {}, { fresh: ["tsc"] })).decision, "pass");
  assert.equal((await run("npx create-hallucinated-app", {}, { missing: ["create-hallucinated-app"] })).decision, "deny");
  const dir = tmpDir(t);
  fs.mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", ".bin", "my-local-tool"), "");
  assert.equal((await run("npx my-local-tool", {}, { missing: ["my-local-tool"] }, dir)).decision, "pass");
});

test("insecure http registry override is denied", async () => {
  const r = await run("npm install lodash --registry http://evil.example.com", { offline: true });
  assert.equal(r.decision, "deny");
  assert.match(r.reason, /pkg\.custom-registry/);
});

test("decide: errors outrank warnings and lists are capped", () => {
  const f = (/** @type {string} */ name) => ({
    ruleId: "pkg.not-found", severity: "error", ecosystem: "npm", package: name, file: "<command>", line: 1, column: 1, message: "m.", fix: "x",
  });
  const report = /** @type {any} */ ({ findings: Array.from({ length: 7 }, (_, i) => f(`p${i}`)), summary: {} });
  const r = decide(report, new Set());
  assert.equal(r.decision, "deny");
  assert.match(r.reason, /and 2 more/);
  assert.equal(toOutput(r).hookSpecificOutput.permissionDecision, "deny");
  assert.match(toOutput(r).hookSpecificOutput.permissionDecisionReason, /^\[pkg-guard\] /);
});

test("toOutput can only deny or ask, never approve", () => {
  for (const decision of ["deny", "ask", "pass", "allow", "approve"]) {
    const out = toOutput(/** @type {any} */ ({ decision, reason: "x" })).hookSpecificOutput.permissionDecision;
    assert.ok(out === "deny" || out === "ask", `${decision} -> ${out}`);
  }
});

test("e2e: hook process denies a typosquat and stays silent otherwise", (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, ".pkg-guard.json"), JSON.stringify({ hook: { offline: true } }));
  const spawn = (/** @type {string} */ input) =>
    spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", timeout: 30000 });
  const deny = spawn(JSON.stringify(payload("npm install expresss", dir)));
  assert.equal(deny.status, 0);
  const out = JSON.parse(deny.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, "deny");
  assert.equal(out.hookEventName, "PreToolUse");
  const ok = spawn(JSON.stringify(payload("git status", dir)));
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, "");
  const bad = spawn("not json");
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, "");
  assert.match(bad.stderr, /no decision/);
});
