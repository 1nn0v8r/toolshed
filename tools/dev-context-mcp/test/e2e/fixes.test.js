// Focused cases behind bugs found by all-tools.test.js.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runShell } from "../../modules/shell.js";
import { runCommand } from "../../modules/diagnostics/runner.js";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const { envKeys, exportPattern, symbolPattern } = await tsImport("../../src/util.ts", import.meta.url);
const { isPrivateIp } = await tsImport("../../src/web.ts", import.meta.url);
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dcm-fix-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

test("envKeys: names only, for every multi-line and quoting style", () => {
  const cases = [
    ["A=1\nB=2\n", ["A", "B"]],
    ["A=1\r\nB=2\r\n", ["A", "B"]],
    ["﻿A=1", ["A"]],
    ["  # x=y\n#Z=1\nexport A = 1\n", ["A"]],
    ['A="one\nSECRET=inner\nthree"\nB=2', ["A", "B"]],
    ["A='one\nSECRET=inner'\nB=2", ["A", "B"]],
    ['A="esc \\" still\nSECRET=inner"\nB=2', ["A", "B"]],
    ['A="closed" # note\nB=2', ["A", "B"]],
    ["A=it's\nB=2", ["A", "B"]],
    ['A="never closed\nB=2', ["A", "B"]],
    ["K=-----BEGIN KEY-----\nMIIsecret==\nabc=\n-----END KEY-----\nB=2", ["K", "B"]],
    ['K="-----BEGIN KEY-----\nMIIsecret==\n', ["K"]],
    ["just some text\nMIIstray\n", []],
    ["dotted.name=1\nWITH-DASH=2", ["dotted.name", "WITH-DASH"]],
  ];
  for (const [raw, keys] of cases) assert.deepEqual(envKeys(raw), keys, JSON.stringify(raw));
});

test("exportPattern: matches real exports of exactly that name", () => {
  const re = new RegExp(exportPattern("clamp"), "i");
  for (const line of [
    "export function clamp(n) {", "export async function clamp() {", "export function* clamp() {", "export default function clamp() {",
    "export const clamp = 1;", "export  const   clamp=1", "export let clamp: number;", "export class clamp {", "export abstract class clamp {",
    "export type clamp = string;", "export interface clamp {", "export enum clamp {", "export const enum clamp {", "export declare const clamp: number;",
    "export { clamp };", "export { a, clamp, b } from './x';", "export { x as clamp };", "export type { clamp };", "export * as clamp from './x';",
    "export default clamp;", "export const { a, clamp } = obj;", "exports.clamp = 1;", "module.exports = { a, clamp };", "module.exports = clamp;", "  export const clamp = 1;",
  ]) assert.ok(re.test(line), `should match: ${line}`);
  for (const line of [
    "export const half = clamp(0.5, 0, 1);", "export function clampInt() {", "export const myclamp = 1;", "export const clamp$ = 1;", "export const $clamp = 1;",
    "export { a } from './clamp';", "export * from './clamp';", "import { clamp } from './x';", "const clamp = 1;", "// export later: clamp", "myexports.clamp = 1;",
  ]) assert.ok(!re.test(line), `should not match: ${line}`);
  assert.ok(new RegExp(exportPattern("$el")).test("export const $el = 1;"));
});

test("symbolPattern: whole identifiers, special characters taken literally", () => {
  const hit = (name, line) => new RegExp(symbolPattern(name)).test(line);
  assert.ok(hit("clamp", "clamp(1)") && hit("clamp", "x.clamp") && hit("clamp", "clamp"));
  assert.ok(!hit("clamp", "clampInt") && !hit("clamp", "reclamp") && !hit("clamp", "clamp_2"));
  assert.ok(hit("foo.bar(", "foo.bar(x)") && !hit("a.b", "axb") && hit("$x", "y = $x;"));
});

test("isPrivateIp: blocks every spelling of local addresses, allows public ones", () => {
  for (const ip of [
    "127.0.0.1", "0.0.0.0", "10.1.2.3", "100.64.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "224.0.0.1", "255.255.255.255",
    "::1", "::", "[::1]", "fc00::1", "fd12::1", "fe80::1", "fe80::1%eth0", "febf::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "[::ffff:a00:1]", "::ffff:169.254.169.254",
    "::127.0.0.1", "64:ff9b::7f00:1", "2002:7f00:1::", "2002:c0a8:101::1", "::ffff:0:127.0.0.1", "garbage",
  ]) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.15.0.1", "172.32.0.1", "100.128.0.1", "192.167.1.1", "2606:4700:4700::1111", "2001:4860:4860::8888", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1"]) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test("runShell: output, failure details, output limit, unknown folder", async () => {
  const o = { cwd: tmp, timeout: 20_000, maxBuffer: 1024 * 1024 };
  fs.writeFileSync(path.join(tmp, "out.cjs"), 'process.stdout.write("é".repeat(50000)); process.stderr.write("warn");');
  const r = await runShell("node out.cjs", o);
  assert.equal(r.stdout, "é".repeat(50000));
  assert.equal(r.stderr, "warn");
  fs.writeFileSync(path.join(tmp, "bad.cjs"), 'console.log("o"); console.error("e"); process.exit(4);');
  await assert.rejects(runShell("node bad.cjs", o), (e) => e.code === 4 && e.killed === false && e.stdout.trim() === "o" && e.stderr.trim() === "e");
  fs.writeFileSync(path.join(tmp, "flood.cjs"), 'setInterval(() => console.log("x".repeat(10000)), 1);');
  const started = Date.now();
  await assert.rejects(runShell("node flood.cjs", { ...o, maxBuffer: 50_000 }), /output exceeded 50000/);
  assert.ok(Date.now() - started < 10_000);
  await assert.rejects(runShell("echo hi", { ...o, cwd: path.join(tmp, "missing") }));
});

test("diagnostics runner: a timeout stops the process and is reported", async () => {
  fs.writeFileSync(path.join(tmp, "slow.cjs"), 'console.log("started"); setTimeout(() => require("fs").writeFileSync("slow.txt", ""), 3000);');
  const r = await runCommand("node slow.cjs", tmp, 1000);
  assert.equal(r.timedOut, true);
  assert.equal(r.exitCode, 124);
  assert.match(r.output, /started/);
  await new Promise((res) => setTimeout(res, 3500));
  assert.equal(fs.existsSync(path.join(tmp, "slow.txt")), false);
});

describe("web_search with DuckDuckGo", () => {
  /** A fresh server each time, because a bot check is remembered for an hour. */
  const searchAll = async (...queries) => {
    const stub = path.join(tmp, "stub.mjs");
    fs.writeFileSync(stub, `globalThis.fetch = async (u) => {
      const url = new URL(u), q = url.searchParams.get("q");
      if (url.hostname === "developer.mozilla.org") return new Response(JSON.stringify({ documents: [{ title: "Blocked blocked200 page", mdn_url: "/m", summary: "s" }] }));
      if (url.hostname !== "html.duckduckgo.com") return new Response("{}");
      if (q === "blocked") return new Response('<form id="challenge-form">', { status: 202 });
      if (q === "blocked200") return new Response('<div class="anomaly-modal">', { status: 200 });
      if (q === "empty") return new Response('<div class="no-results">No results.</div>', { status: 200 });
      return new Response('<a rel="x" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.test%2Fa">A <b>hit</b></a><a class="result__snippet" href="#">challenge text</a>', { status: 200 });
    };`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => typeof v === "string" && !/^(SEARXNG_URL|TAVILY_API_KEY|EXA_API_KEY|MCP_|NODE_TEST_CONTEXT|DATABASE_URL)/i.test(k)));
    const client = new Client({ name: "ddg", version: "1.0.0" }, { capabilities: {} });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.join(pkgDir, "node_modules", "tsx", "dist", "cli.mjs"), path.join(pkgDir, "src", "server.ts")],
      cwd: tmp, stderr: "ignore",
      env: { ...env, REPO_ROOT: tmp, TOOLSHED_USAGE_FILE: path.join(tmp, "usage.jsonl"), NODE_OPTIONS: `--import=${pathToFileURL(stub).href}` },
    }));
    try {
      const out = [];
      for (const query of queries) out.push(await client.callTool({ name: "web_search", arguments: { query } }));
      return out;
    } finally {
      await client.close();
    }
  };

  test("a bot check leads to the developer sites, and the result says so", async () => {
    for (const q of ["blocked", "blocked200"]) {
      const [r] = await searchAll(q);
      assert.ok(!r.isError, q);
      assert.match(r.content[0].text, /not a full web search[\s\S]*1\. Blocked blocked200 page/);
    }
  });
  test("real results and real empty results still work", async () => {
    const [cats, empty] = await searchAll("cats", "empty");
    assert.match(cats.content[0].text, /1\. A hit\n\s+https:\/\/example\.test\/a\n\s+challenge text/);
    assert.match(empty.content[0].text, /^No results/);
    assert.doesNotMatch(empty.content[0].text, /developer sites|not a full web search/);
  });
});
