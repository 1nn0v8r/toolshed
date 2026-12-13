import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { junitTextChars } from "../../modules/test-report/runner.js";
import { noteRawOutput, trackRawOutput } from "../../modules/raw-output.js";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dcm-usage-"));
const repo = path.join(tmp, "repo");
const ledger = path.join(tmp, "usage.jsonl");
/** @type {Client} */
let client;

const write = (rel, text) => {
  const file = path.join(repo, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

before(async () => {
  write("package.json", JSON.stringify({ name: "fixture", version: "1.0.0" }));
  write(".claude/audits/api.md", "# API audit\n\nFinding: missing rate limit on login.\n");
  write("src/bundle.js", `${"x".repeat(20_000)} TODO needle ${"y".repeat(20_000)}\n`);
  write("src/many.js", Array.from({ length: 80 }, (_, i) => `const common${i} = ${i};`).join("\n"));
  write("src/huge.js", Array.from({ length: 5000 }, (_, i) => `const massive${i} = "some value here";`).join("\n"));
  write("print.cjs", 'console.log("z".repeat(60000));\n');
  const git = (...a) => assert.equal(spawnSync("git", a, { cwd: repo }).status, 0, `git ${a[0]}`);
  git("init", "-q");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init");

  const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === "string"));
  for (const k of ["MCP_MODULES", "MCP_DISABLED_MODULES", "DATABASE_URL", "NODE_TEST_CONTEXT"]) delete env[k];
  client = new Client({ name: "usage-test", version: "1.0.0" }, { capabilities: {} });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(pkgDir, "node_modules", "tsx", "dist", "cli.mjs"), path.join(pkgDir, "src", "server.ts")],
    cwd: repo,
    env: { ...env, REPO_ROOT: repo, TOOLSHED_USAGE_FILE: ledger, TOOLSHED_TRACK_USAGE: "1" },
    stderr: "ignore",
  }));
});

after(async () => {
  await client?.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const entries = () => (fs.existsSync(ledger) ? fs.readFileSync(ledger, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

/** Call a tool and return its text plus the ledger row it produced. */
async function call(name, args = {}) {
  const seen = entries().length;
  const res = await client.callTool({ name, arguments: args });
  for (let i = 0; i < 100 && entries().length === seen; i++) await new Promise((r) => setTimeout(r, 20));
  const row = entries().at(-1);
  assert.equal(row.tool, name);
  return { text: res.content.map((c) => c.text ?? "").join(""), row };
}

test("run_command records the output it clipped", async () => {
  const { text, row } = await call("run_command", { command: "node print.cjs" });
  assert.match(text, /chars omitted/);
  assert.equal(row.baselineTokens, 7_500, "counts at most what a shell tool would have shown");
  assert.ok(row.tokensSaved > 5_000, `saved ${row.tokensSaved}`);
});

test("untrimmed output records no savings", async () => {
  const { row } = await call("run_command", { command: "echo hello" });
  assert.equal(row.tokensSaved, 0);
});

test("grep records matches dropped by maxResults, without crediting long lines", async () => {
  const capped = await call("grep", { pattern: "const common", glob: "**/*.js", maxResults: 5 });
  assert.equal(capped.text.match(/const common/g).length, 5);
  const long = await call("grep", { pattern: "needle", glob: "**/*.js" });
  assert.ok(long.row.tokensSaved < 60, `saved ${long.row.tokensSaved}`);
  assert.ok(capped.row.tokensSaved > 100, `saved ${capped.row.tokensSaved}`);
  const huge = await call("grep", { pattern: "massive", glob: "**/*.js", maxResults: 5 });
  assert.equal(huge.row.baselineTokens, 7_500, "a broad search cannot claim every match in the repo");
});

test("git-history tools record raw git output", async () => {
  const { row } = await call("commit_details", { sha: "HEAD" });
  assert.ok(row.baselineTokens >= row.tokensSpent);
  const churn = await call("churn", { limit: 1 });
  assert.equal(churn.row.module, "git-history");
});

test("check_diagnostics records the raw compiler output", async () => {
  const line = "src/a.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.";
  write("diag.cjs", `for (let i = 0; i < 60; i++) console.log(${JSON.stringify(line)});\n`);
  const { row } = await call("check_diagnostics", { command: "node diag.cjs", includeSnippets: false });
  assert.ok(row.tokensSaved > 500, `saved ${row.tokensSaved}`);
});

test("trim_diagnostics claims nothing: the assistant already sent the full text", async () => {
  const { row } = await call("trim_diagnostics", { text: "src/a.ts(1,1): error TS2322: bad.\n".repeat(60), includeSnippets: false });
  assert.equal(row.tokensSaved, 0);
});

test("search_audits finds matches inside .claude", async () => {
  const { text } = await call("search_audits", { query: "rate limit" });
  assert.match(text, /api\.md/);
  assert.match(text, /missing rate limit/);
});

test("find_todos caps minified lines but keeps the match visible", async () => {
  const { text } = await call("find_todos");
  assert.match(text, /TODO needle/);
  assert.ok(text.length < 2_000, `returned ${text.length} chars`);
});

test("parallel calls keep separate totals", async () => {
  const run = async (n) => {
    let total = 0;
    await trackRawOutput((c) => { total += c; }, async () => {
      noteRawOutput(n);
      await new Promise((r) => setTimeout(r, 5));
      noteRawOutput(n);
    });
    return total;
  };
  assert.deepEqual(await Promise.all([run(1), run(10)]), [2, 20]);
  assert.doesNotThrow(() => noteRawOutput(5));
});

test("junitTextChars counts names and failure text, not markup", () => {
  const xml = '<testsuite name="s"><testcase name="adds" classname="t"/><testcase name="fails"><failure type="x">boom</failure></testcase></testsuite>';
  assert.equal(junitTextChars(xml), "boom".length + "adds".length + 1 + "fails".length + 1);
});
