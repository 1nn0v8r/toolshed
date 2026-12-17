// End-to-end checks for every non-database tool, driven through the real MCP
// server against a fixture repo whose contents and git history are known, so
// each assertion compares with an exact expected answer. The whole suite runs
// twice: with ripgrep and with the JS search fallback.
// Database tools are covered by test/db-schema/integration.test.js.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BROWSERS, findBrowsers } from "../../modules/browsers.js";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
const hasRgIn = (dir) => ["rg", "rg.exe", "rg.cmd", "rg.bat"].some((f) => fs.existsSync(path.join(dir, f)));
const rgInstalled = pathDirs.some(hasRgIn);
const bundled = await import("playwright-core").then((m) => fs.existsSync(m.default.chromium.executablePath()), () => false);
const installed = findBrowsers();
const PEM_BODY = "MIIfixture" + "Zm9vYmFy".repeat(4);

const MATH_V1 = "export function clamp(n: number, lo: number, hi: number): number {\n  return n;\n}\n\nexport function clampInt(n: number): number {\n  return Math.trunc(n);\n}\n";
const MATH_V2 = MATH_V1.replace("  return n;", "  return Math.min(hi, Math.max(lo, n));");

function makeRepo(repo) {
  const write = (rel, text) => {
    const file = path.join(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const git = (args, who = "Alice", date = "2026-01-01T10:00:00Z") => {
    const r = spawnSync("git", ["-c", `user.name=${who}`, "-c", `user.email=${who.toLowerCase()}@example.test`, "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], {
      cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (msg, who, date) => {
    git(["add", "-A"], who, date);
    git(["commit", "-qm", msg], who, date);
    return git(["rev-parse", "HEAD"]);
  };
  const shas = [];
  fs.mkdirSync(repo, { recursive: true });
  git(["init", "-q", "-b", "main"]);

  write("package.json", JSON.stringify({
    name: "fixture-app", version: "2.3.4", description: "Fixture", type: "module",
    scripts: { test: "node --test", typecheck: "node fake-tsc.cjs", hello: "node hello.cjs", boom: "node boom.cjs" },
    dependencies: { express: "^4.0.0" }, devDependencies: { typescript: "^5.0.0" },
  }, null, 2));
  write(".gitignore", "node_modules\n.env*\nout\n");
  write("src/math.ts", MATH_V1);
  write("src/use.ts", 'import { clamp } from "./math";\nexport const half = clamp(0.5, 0, 1);\n');
  write("src/old-name.ts", "export const keep = 1;\nexport const second = 2;\nexport const third = 3;\n");
  write("src/routes/users.ts", 'app.get("/users", list);\napp.post("/users", create);\n');
  write("prisma/schema.prisma", "model User {\n  id Int @id\n}\n\nmodel Invoice {\n  id Int @id\n  total Int\n}\n");
  shas.push(commit("feat: first commit", "Alice", "2026-01-01T10:00:00Z"));

  write("src/math.ts", MATH_V2);
  shas.push(commit("fix: clamp to range", "Bob", "2026-02-01T10:00:00Z"));
  git(["mv", "src/old-name.ts", "src/new-name.ts"]);
  shas.push(commit("refactor: rename module", "Alice", "2026-03-01T10:00:00Z"));

  write("docs/guide.md", `# Guide\n\nInstall step: run setup.\n${Array.from({ length: 200 }, (_, i) => `guide line ${i + 4}`).join("\n")}\n`);
  write("docs/adr/0001-queue.md", "# Use a queue\n\nWe process jobs in a queue.\n\n- Jobs must be idempotent\n- Colour is blue\n");
  write("big.txt", `${Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
  write("crlf.txt", "one\r\ntwo\r\nthree\r\n");
  write("src/todo.ts", "// TODO: finish this\n// FIXME broken\n// HACK around it\n// NOTE: remember\nconst photodocument = 1;\n");
  write("hello.cjs", 'console.log("hello " + process.argv.length);\n');
  write("boom.cjs", 'console.log("partial out"); console.error("bad thing"); process.exit(3);\n');
  write("fake-tsc.cjs", "console.log(\"src/use.ts(2,14): error TS2322: Type 'string' is not assignable to type 'number'.\"); process.exit(2);\n");
  write("test/sample.test.js", 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("adds", () => assert.equal(1 + 1, 2));\ntest("subtracts badly", () => assert.equal(5 - 3, 1));\n');
  shas.push(commit("docs: add guide and tests", "Alice", "2026-04-01T10:00:00Z"));

  write(".claude/audits/api.md", "# API audit\n\n[HIGH] Missing rate limit on login.\n");
  write(".claude/audits/web.md", `# Web audit\n\n${"detail\n".repeat(150)}`);
  write(".claude/notes/plan.md", "Plan: ship on Friday\n");
  write("notes.txt", "Remember the milk\n");
  shas.push(commit("chore: audits", "Carol", "2026-05-01T10:00:00Z"));

  write("node_modules/dep/index.js", "export const clamp = 'SHOULD_NOT_APPEAR';\n");
  write(".env", `# comment\nAPI_URL=http://localhost\nexport TOKEN_NAME=abc123value\n\n  # indented comment secretish\nPEM="-----BEGIN KEY-----\n${PEM_BODY}\n-----END KEY-----"\nLAST=zzz9\n`);
  write(".env.example", "API_URL=\n");
  write("report.xml", '<testsuites><testsuite name="s"><testcase name="good" classname="c"/><testcase name="bad one" classname="c"><failure message="expected 1 got 2">at sum (src/math.js:3:1)</failure></testcase></testsuite></testsuites>');
  return { write, git, shas };
}

function startWeb() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const html = (body) => { res.setHeader("content-type", "text/html"); res.end(body); };
    if (u.pathname === "/page") return html("<!doctype html><title>T</title><style>.hid{}</style><script>var secretScript=1</script><h1>Hello page</h1><p>a &lt; b &amp;&amp; c</p><div id=x>Pick me</div><p id=js></p><script>document.getElementById('js').textContent='rendered by js'</script>");
    if (u.pathname === "/big") { res.setHeader("content-type", "text/plain"); return res.end("q".repeat(40_000)); }
    if (u.pathname === "/redirect") { res.statusCode = 302; res.setHeader("location", "/page"); return res.end(); }
    if (u.pathname === "/loop") { res.statusCode = 302; res.setHeader("location", "/loop"); return res.end(); }
    if (u.pathname === "/search") {
      res.setHeader("content-type", "application/json");
      if (u.searchParams.get("q") === "nothing") return res.end('{"results":[]}');
      return res.end(JSON.stringify({ results: Array.from({ length: 8 }, (_, i) => ({ title: `Result ${i + 1}`, url: `https://example.test/${i + 1}`, content: `about ${u.searchParams.get("q")}` })) }));
    }
    res.statusCode = 404; res.setHeader("content-type", "text/plain"); res.end("missing page");
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

function suite(label, useRg) {
  describe(`all tools, ${label}`, { skip: useRg && !rgInstalled ? "ripgrep is not installed" : false }, () => {
    let tmp, repo, fx, client, web;
    const called = new Set();

    /** Call a tool; protocol errors and tool errors both come back as isError. */
    const call = async (name, args = {}) => {
      called.add(name);
      try {
        const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 110_000 });
        return { text: r.content.map((c) => c.text ?? "").join(""), isError: Boolean(r.isError), content: r.content };
      } catch (e) {
        return { text: String(e.message), isError: true, content: [] };
      }
    };
    const ok = async (name, args) => {
      const r = await call(name, args);
      assert.equal(r.isError, false, `${name} failed: ${r.text.slice(0, 400)}`);
      return r.text;
    };
    const fails = async (name, args, re) => {
      const r = await call(name, args);
      assert.equal(r.isError, true, `${name} should fail, got: ${r.text.slice(0, 300)}`);
      assert.match(r.text, re);
    };
    const slash = (s) => s.replace(/\\/g, "/");
    /** Files named in search output, in order. */
    const filesIn = (s) => [...slash(s).matchAll(/^File: (.+)$/gm)].map((m) => m[1]);

    before(async () => {
      tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dcm-e2e-")));
      repo = path.join(tmp, "repo");
      fx = makeRepo(repo);
      web = await startWeb();
      const env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => typeof v === "string"));
      for (const k of Object.keys(env)) if (/^(MCP_|DATABASE_URL$|NODE_TEST_CONTEXT$|TAVILY_API_KEY$|PATH$)/i.test(k)) delete env[k];
      env.PATH = pathDirs.join(path.delimiter);
      // Point at a program that rejects rg's options, so every search takes the fallback. Removing
      // rg from PATH is not an option on Linux, where it shares /usr/bin with git.
      if (!useRg) env.MCP_RIPGREP_PATH = process.execPath;
      client = new Client({ name: "e2e", version: "1.0.0" }, { capabilities: {} });
      await client.connect(new StdioClientTransport({
        command: process.execPath,
        args: [path.join(pkgDir, "node_modules", "tsx", "dist", "cli.mjs"), path.join(pkgDir, "src", "server.ts")],
        cwd: repo,
        env: { ...env, REPO_ROOT: repo, SEARXNG_URL: web.base, TOOLSHED_USAGE_FILE: path.join(tmp, "usage.jsonl"), TOOLSHED_SETTINGS_FILE: path.join(tmp, "settings.json") },
        stderr: "ignore",
      }));
    });
    after(async () => {
      await client?.close();
      web?.server.closeAllConnections();
      web?.server.close();
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    // ── shell and root ──
    test("run_command: output, stderr, exit code, cwd, timeout, sandboxed cwd", async () => {
      assert.match(await ok("run_command", { command: "node hello.cjs" }), /\$ node hello\.cjs\n\nhello 2$/);
      const boom = await ok("run_command", { command: "node boom.cjs" });
      assert.match(boom, /\[exit 3\]/);
      assert.match(boom, /partial out/);
      assert.equal(boom.match(/bad thing/g).length, 1);
      assert.match(await ok("run_command", { command: 'node -p "process.cwd()"', cwd: "src" }), /repo[\\/]src$/);
      await fails("run_command", { command: "" }, /command is required/);
      await fails("run_command", { command: "echo hi", cwd: "../.." }, /outside repo root/);
    });

    test("run_command: trims long output and can read the hidden lines back without re-running", async () => {
      fx.write("out/long.cjs", 'require("fs").appendFileSync("out/runs.txt","x"); for (let i = 1; i <= 3000; i++) console.log(i === 1500 ? "ERROR: the real problem" : "row " + i + " " + String.fromCharCode(97 + (i * 7) % 26).repeat(5));');
      const t = await ok("run_command", { command: "node out/long.cjs" });
      assert.ok(t.length < 9000, String(t.length));
      assert.ok(t.includes("row 1 ") && t.includes("row 3000 ") && t.includes("ERROR: the real problem"));
      const id = t.match(/"output": "(\d+):/)[1];
      const back = await ok("run_command", { output: `${id}:1400-1402` });
      assert.match(back, /lines 1400-1402 of 3000:\n\nrow 1400 \w+\nrow 1401 \w+\nrow 1402 \w+$/);
      assert.equal(fs.readFileSync(path.join(repo, "out/runs.txt"), "utf8"), "x", "must not run again");
      assert.ok((await ok("run_command", { command: "node out/long.cjs", maxChars: 30000 })).length > 25000);
      await fails("run_command", { output: "999:1-2" }, /no longer stored/);
      await fails("run_command", { output: "junk" }, /must look like/);
      await fails("run_command", {}, /command is required/);
      fs.rmSync(path.join(repo, "out"), { recursive: true });
    });

    test("run_command: a timed-out command is really stopped", async () => {
      fx.write("late.cjs", 'setTimeout(() => require("fs").writeFileSync("late.txt", "still running"), 3000);\n');
      const t = await ok("run_command", { command: "node late.cjs", timeoutMs: 700 });
      assert.match(t, /likely timeout/);
      await new Promise((r) => setTimeout(r, 4500));
      const survived = fs.existsSync(path.join(repo, "late.txt"));
      fs.rmSync(path.join(repo, "late.cjs"));
      assert.equal(survived, false, "the process kept running after the timeout");
    });

    test("set_repo_root: switches, and rejects missing paths and files", async () => {
      const other = path.join(tmp, "other");
      fs.mkdirSync(other, { recursive: true });
      fs.writeFileSync(path.join(other, "only-here.txt"), "x");
      await ok("set_repo_root", { path: other });
      assert.match(await ok("list_directory"), /only-here\.txt/);
      assert.match(await ok("list_directory", { repoRoot: repo }), /package\.json/);
      await fails("set_repo_root", { path: path.join(tmp, "nope") }, /does not exist/);
      await fails("set_repo_root", { path: path.join(repo, "package.json") }, /Not a directory/);
      await fails("set_repo_root", { path: "" }, /path is required/);
      await ok("set_repo_root", { path: repo });
      assert.match(await ok("list_directory"), /package\.json/);
    });

    // ── listing ──
    test("list_directory: directories first, hides node_modules and .git", async () => {
      const lines = (await ok("list_directory")).split("\n").slice(2);
      const dirs = lines.filter((l) => l.endsWith("/"));
      assert.deepEqual(lines.slice(0, dirs.length), dirs);
      assert.deepEqual(dirs, [".claude/", "docs/", "prisma/", "src/", "test/"]);
      assert.ok(lines.includes("big.txt"));
      await fails("list_directory", { path: "../" }, /outside repo root/);
      await fails("list_directory", { path: "missing" }, /ENOENT/);
    });

    test("find_files: exact matches, limit and no matches", async () => {
      const t = slash(await ok("find_files", { pattern: "src/**/*.ts" }));
      assert.deepEqual(t.split("\n").slice(2), ["src/math.ts", "src/new-name.ts", "src/routes/users.ts", "src/todo.ts", "src/use.ts"]);
      const capped = await ok("find_files", { pattern: "src/**/*.ts", limit: 2 });
      assert.match(capped, /^5 file\(s\).*showing 2/);
      assert.equal(capped.split("\n").slice(2).length, 2);
      assert.match(await ok("find_files", { pattern: "**/*.zzz" }), /^0 file\(s\)[\s\S]*\(none\)/);
      assert.match(await ok("find_files", { pattern: "**/dep/*.js" }), /\(none\)/);
      await fails("find_files", { pattern: "" }, /pattern is required/);
    });

    test("get_project_tree: respects depth and excludes node_modules", async () => {
      const one = slash(await ok("get_project_tree", { depth: 1 }));
      assert.ok(one.includes("package.json"));
      assert.ok(!one.includes("src/math.ts"));
      const three = slash(await ok("get_project_tree", { depth: 3 }));
      assert.ok(three.includes("src/routes/users.ts"));
      assert.ok(!three.includes("node_modules"));
    });

    test("get_package_summary and get_project_manifest report package.json exactly", async () => {
      const s = JSON.parse(await ok("get_package_summary"));
      assert.equal(s.name, "fixture-app");
      assert.equal(s.version, "2.3.4");
      assert.deepEqual(s.dependencies, ["express"]);
      assert.deepEqual(s.devDependencies, ["typescript"]);
      await fails("get_package_summary", { module: "src" }, /ENOENT|package\.json/);
      const m = JSON.parse(await ok("get_project_manifest"));
      assert.equal(m.name, "fixture-app");
      assert.deepEqual(m.stack.sort(), ["Express", "TypeScript"]);
      assert.deepEqual(m.scripts, ["test", "typecheck", "hello", "boom"]);
    });

    // ── reading ──
    test("read_file_range: exact lines, cap, CRLF, past the end, traversal", async () => {
      const t = await ok("read_file_range", { path: "big.txt", startLine: 10, endLine: 12 });
      assert.match(t, /Lines: 10-12 of \d+\n\nline 10\nline 11\nline 12\n\.\.\. \(/);
      const capped = await ok("read_file_range", { path: "big.txt", startLine: 1, endLine: 900 });
      assert.ok(capped.includes("\nline 300\n") && !capped.includes("\nline 301\n"));
      assert.match(await ok("read_file_range", { path: "big.txt", startLine: 5000 }), /has only \d+ lines/);
      assert.match(await ok("read_file_range", { path: "crlf.txt" }), /one\ntwo\nthree/);
      await fails("read_file_range", { path: "../other/only-here.txt" }, /outside repo root/);
      await fails("read_file_range", { path: "missing.txt" }, /ENOENT/);
    });

    test("read_multiple_files: several files, missing file, truncation, max five", async () => {
      const t = await ok("read_multiple_files", { paths: ["src/use.ts", "nope.ts", "big.txt"], maxLinesEach: 3 });
      assert.ok(t.includes("export const half = clamp(0.5, 0, 1);"));
      assert.match(t, /File: nope\.ts\n\[NOT FOUND\]/);
      assert.match(t, /line 3\n\.\.\. \(\d+ more lines\)/);
      assert.ok(!t.includes("line 4"));
      await fails("read_multiple_files", { paths: ["a", "b", "c", "d", "e", "f"] }, /Maximum 5/);
      await fails("read_multiple_files", { paths: ["../x"] }, /outside repo root/);
    });

    test("read_doc: reads docs, says when it cut the file, rejects code files", async () => {
      const t = await ok("read_doc", { path: "docs/guide.md", maxLines: 5 });
      assert.ok(t.includes("Install step: run setup.") && t.includes("guide line 5"));
      assert.ok(!t.includes("guide line 6"));
      await fails("read_doc", { path: "src/math.ts" }, /supports \.md/);
    });

    test("read_doc says when it cut the file short", async () => {
      assert.match(await ok("read_doc", { path: "docs/guide.md", maxLines: 5 }), /more lines/);
    });

    // ── searching ──
    test("grep: exact lines, case, glob, cap, invalid regex, excludes node_modules", async () => {
      const t = slash(await ok("grep", { pattern: "clamp\\(", glob: "**/*.ts" }));
      assert.deepEqual(t.split("\n").slice(2).sort(), [
        "src/math.ts:1: export function clamp(n: number, lo: number, hi: number): number {",
        "src/use.ts:2: export const half = clamp(0.5, 0, 1);",
      ]);
      assert.match(await ok("grep", { pattern: "CLAMP\\(", ignoreCase: false }), /^No matches/);
      assert.equal((await ok("grep", { pattern: "^line \\d+$", glob: "*.txt", maxResults: 7 })).split("\n").filter((l) => /^big\.txt:\d+: /.test(l)).length, 7);
      assert.ok(!(await ok("grep", { pattern: "SHOULD_NOT_APPEAR" })).includes("node_modules"));
      await fails("grep", { pattern: "(" }, /Invalid regex/);
      await fails("grep", { pattern: "" }, /pattern is required/);
    });

    test("search_code and search_docs: right files, plain text, no false hits", async () => {
      assert.deepEqual(filesIn(await ok("search_code", { query: "Math.trunc(" })), ["src/math.ts"]);
      assert.match(await ok("search_code", { query: "Math.trunc[" }), /^No code matches/);
      assert.deepEqual(filesIn(await ok("search_docs", { query: "install STEP" })), ["docs/guide.md"]);
      assert.match(await ok("search_docs", { query: "clampInt" }), /^No documentation/);
      assert.match(await ok("search_code", { query: " " }), /provide a search query/);
    });

    test("find_references: finds every use", async () => {
      const t = await ok("find_references", { symbol: "clamp" });
      assert.deepEqual([...new Set(filesIn(t))].sort(), ["src/math.ts", "src/use.ts"]);
      assert.ok(filesIn(t).length >= 3);
      assert.match(await ok("find_references", { symbol: "doesNotExist" }), /^No references/);
    });

    test("find_references does not count longer names such as clampInt", async () => {
      assert.equal(filesIn(await ok("find_references", { symbol: "clamp" })).length, 3);
    });

    test("find_exports: finds the named export", async () => {
      assert.ok(filesIn(await ok("find_exports", { name: "clampInt" })).includes("src/math.ts"));
      assert.match(await ok("find_exports", { name: "doesNotExist" }), /^No exports/);
    });

    test("find_exports does not report a file that only uses the name", async () => {
      assert.deepEqual(filesIn(await ok("find_exports", { name: "clamp" })), ["src/math.ts"]);
    });

    test("find_exports does not match part of a name", async () => {
      assert.match(await ok("find_exports", { name: "lamp" }), /^No exports/);
    });

    test("find_exports treats the name as text, not a regex", async () => {
      assert.match(await ok("find_exports", { name: "cl.mp" }), /^No exports/);
    });

    test("find_api_endpoint and find_schema: exact hits", async () => {
      const r = await ok("find_api_endpoint", { query: "app.post" });
      assert.deepEqual(filesIn(r), ["src/routes/users.ts"]);
      assert.ok(r.includes('app.post("/users", create);'));
      const s = await ok("find_schema", { query: "model Invoice" });
      assert.deepEqual(filesIn(s), ["prisma/schema.prisma"]);
      assert.ok(s.includes("total Int"));
      assert.match(await ok("find_schema", { query: "Nonexistent" }), /^No schema/);
    });

    test("searches never hide results silently", async () => {
      const many = path.join(tmp, "many");
      const put = (rel, text) => { const f = path.join(many, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
      const pad = (i) => String(i).padStart(2, "0");
      const names = (dir, ext, n = 30) => Array.from({ length: n }, (_, i) => `${dir}/m${pad(i)}.${ext}`);
      for (const f of names("src", "ts")) put(f, "widgetFn(1);\nexport const shared = 1;\n// TODO: later\n");
      for (const f of names("docs", "md")) put(f, "kettle manual\n");
      for (const f of names(".claude/audits", "md")) put(f, "kettle finding\n");
      for (const f of names("types", "ts")) put(f, "export interface KettleRow { id: string }\n");
      for (const f of names("routes", "js")) put(f, "app.get('/kettle', h);\n");
      put("one/twice.ts", `onlyTwice(1);\n${"//\n".repeat(40)}onlyTwice(2);\n`);
      put("huge/data.json", `{"a":"${"x".repeat(300_000)}",\n"hugeKey":1}\n`);
      const R = { repoRoot: many };
      const mentions = (t, files) => files.filter((f) => !slash(t).includes(f));

      for (const [tool, args, files] of [
        ["search_code", { query: "widgetFn" }, names("src", "ts")],
        ["find_references", { symbol: "widgetFn" }, names("src", "ts")],
        ["find_exports", { name: "shared" }, names("src", "ts")],
        ["search_docs", { query: "kettle manual" }, names("docs", "md")],
        ["search_audits", { query: "kettle finding" }, names(".claude/audits", "md")],
        ["find_schema", { query: "KettleRow" }, names("types", "ts")],
        ["find_api_endpoint", { query: "/kettle" }, names("routes", "js")],
        ["find_todos", {}, names("src", "ts")],
      ]) {
        const t = await ok(tool, { ...args, ...R });
        assert.deepEqual(mentions(t, files), [], `${tool} left files out`);
        assert.match(t, /Not all matches are shown/, tool);
      }

      const g = await ok("grep", { pattern: "widgetFn", maxResults: 10, ...R });
      assert.match(g, /Showing 10 of 30 matches/);
      assert.doesNotMatch(await ok("grep", { pattern: "widgetFn", maxResults: 30, ...R }), /Showing/);
      assert.match(await ok("grep", { pattern: "hugeKey", ...R }), /huge.data\.json:2:/);
      assert.match(await ok("search_code", { query: "onlyTwice", ...R }), /1 more match\(es\) in the files above/);
      assert.match(await ok("search_code", { query: "hugeKey", ...R }), /huge.data\.json \(too large to show\)/);
      assert.doesNotMatch(await ok("find_references", { symbol: "onlyTwice", ...R }), /Not all matches/);
      assert.match(await ok("get_project_tree", { depth: 1, ...R }), /\d+ file\(s\) below depth 1 not listed/);
    });

    test("find_api_endpoint and find_schema search every language and folder", async () => {
      const multi = path.join(tmp, "multi");
      const put = (rel, text) => { const f = path.join(multi, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
      put("a/client.ts", "fetch('/api/items');\n");
      put("server/items.js", "app.get('/api/items', h);\n");
      put("server/items.py", "@app.get('/api/items')\ndef items(): ...\n");
      put("server/items.go", 'r.GET("/api/items", h)\n');
      put("src/user.ts", "import x from 'y';\nexport interface UserRow { id: string }\n");
      put("src/uses.ts", "const a: UserRow = load();\nfunction f(u: UserRow) {}\n");
      put("lib/order.py", "class OrderModel(Base):\n    pass\n");
      put("lib/cart.mjs", "export const cartShape = z.object({ id: z.string() });\n");
      put("lib/item.go", "type ItemRecord struct {\n}\n");
      put("db/init.sql", "CREATE TABLE invoices (id INT);\n");
      put("lib/pub.mjs", "export const onlyMjs = 1;\n");
      const R = { repoRoot: multi };
      const api = filesIn(await ok("find_api_endpoint", { query: "/api/items", ...R }));
      assert.deepEqual(api, ["server/items.go", "server/items.js", "server/items.py", "a/client.ts"]);
      for (const [query, file] of [["UserRow", "src/user.ts"], ["OrderModel", "lib/order.py"], ["cartShape", "lib/cart.mjs"], ["ItemRecord", "lib/item.go"], ["invoices", "db/init.sql"]]) {
        assert.deepEqual(filesIn(await ok("find_schema", { query, ...R })), [file], query);
      }
      assert.deepEqual(filesIn(await ok("find_exports", { name: "onlyMjs", ...R })), ["lib/pub.mjs"]);
    });

    test("find_todos: one hit per marker, ignores lookalike words", async () => {
      const t = await ok("find_todos");
      for (const [m, s] of [["TODO", "finish this"], ["FIXME", "broken"], ["HACK", "around it"], ["NOTE", "remember"]]) {
        const section = t.split(`## ${m}\n`)[1].split("\n## ")[0];
        assert.ok(section.includes(s), `${m}: ${section}`);
        assert.deepEqual(filesIn(section), ["src/todo.ts"]);
      }
    });

    // ── project knowledge ──
    test("audits, architecture docs and project notes", async () => {
      const all = slash(await ok("get_audit_summaries", { maxLinesEach: 10 }));
      assert.ok(all.includes("Audit: .claude/audits/api.md") && all.includes("Audit: .claude/audits/web.md"));
      assert.match(all, /more lines, use read_file_range/);
      assert.ok(!(await ok("get_audit_summaries", { module: "api" })).includes("Web audit"));
      assert.match(await ok("get_audit_summaries", { module: "zzz" }), /No audit files found matching/);
      assert.deepEqual(filesIn(await ok("search_audits", { query: "RATE limit" })), [".claude/audits/api.md"]);
      assert.match(await ok("search_audits", { query: "zzz" }), /^No audit findings/);

      const idx = JSON.parse(await ok("get_architecture_docs"));
      assert.equal(idx.documents.length, 1);
      assert.equal(idx.documents[0].title, "Use a queue");
      assert.equal(idx.documents[0].type, "adr");
      assert.ok(idx.documents[0].summary.startsWith("We process jobs in a queue."));
      assert.deepEqual(idx.documents[0].keyRules, ["Jobs must be idempotent"]);
      assert.ok(JSON.parse(await ok("get_architecture_docs", { path: "docs/adr/0001-queue.md" })).content.includes("Colour is blue"));
      await fails("get_architecture_docs", { path: "docs/guide.md" }, /not in a curated/);
      await fails("get_architecture_docs", { path: "docs/adr/none.md" }, /not found/);

      const ctx = await ok("get_project_context");
      assert.ok(ctx.includes("Remember the milk") && ctx.includes("Plan: ship on Friday"));
    });

    test("get_architecture_docs cannot be steered outside the docs folders", async () => {
      await fails("get_architecture_docs", { path: "docs/adr/../../package.json" }, /not in a curated/);
    });

    test("get_env_vars: lists names and hides ordinary values", async () => {
      const t = await ok("get_env_vars");
      for (const k of ["API_URL", "PEM", "LAST"]) assert.match(t, new RegExp(`^${k}$`, "m"), k);
      for (const v of ["abc123value", "zzz9", "localhost", "BEGIN KEY"]) assert.ok(!t.includes(v), `leaked: ${v}`);
    });

    test("get_env_vars never prints the inside of a multi-line secret", async () => {
      const t = await ok("get_env_vars");
      assert.ok(!t.includes(PEM_BODY), "leaked the private key body");
      assert.ok(!t.includes("END KEY"));
    });

    test("get_env_vars strips export and indented comments", async () => {
      const t = await ok("get_env_vars");
      assert.match(t, /^TOKEN_NAME$/m);
      assert.ok(!t.includes("secretish"));
    });

    // ── git ──
    test("get_git_status: branch, commits, changes and staged diff", async () => {
      fx.write("src/dirty.ts", "export const dirty = 1;\n");
      fx.git(["add", "src/dirty.ts"]);
      const t = await ok("get_git_status", { commits: 2, includeDiff: true });
      assert.match(t, /^Branch: main/);
      assert.match(t, /A  src\/dirty\.ts/);
      assert.match(t, /chore: audits/);
      assert.ok(!t.includes("refactor: rename module"));
      assert.match(t, /\+export const dirty = 1;/);
      fx.git(["rm", "-qf", "src/dirty.ts"]);
    });

    test("get_recent_changes: right commits and stats", async () => {
      const t = await ok("get_recent_changes", { commits: 2 });
      assert.ok(t.includes("chore: audits") && t.includes("docs: add guide"));
      assert.ok(!t.includes("refactor: rename module"));
      assert.match(t, /notes\.txt\s+\|/);
    });

    test("get_recent_changes works when the repo has fewer commits than asked for", async () => {
      const all = await ok("get_recent_changes", { commits: 10 });
      assert.ok(all.includes("feat: first commit"));
      assert.ok(!/fatal:|unknown revision/.test(all), all.slice(-300));
    });

    test("file_history: follows renames, caps, unknown file", async () => {
      const t = await ok("file_history", { path: "src/new-name.ts" });
      assert.ok(t.includes("refactor: rename module") && t.includes("feat: first commit"));
      assert.ok(!(await ok("file_history", { path: "src/new-name.ts", follow: false })).includes("feat: first commit"));
      const m = await ok("file_history", { path: "src/math.ts" });
      assert.match(m, new RegExp(`${fx.shas[1].slice(0, 7)}  2026-02-01  Bob  fix: clamp to range  \\+1/-1`));
      assert.match(await ok("file_history", { path: "src/math.ts", limit: 1 }), /capped at 1/);
      assert.match(await ok("file_history", { path: "never.ts" }), /No history found/);
      await fails("file_history", { path: "../x" }, /escapes the repo root/);
    });

    test("blame_range and line_origin: correct commit per line", async () => {
      const t = await ok("blame_range", { path: "src/math.ts", startLine: 1, endLine: 3 });
      assert.deepEqual(t.split("\n").map((l) => l.split("  ").slice(0, 2)), [
        ["L1", fx.shas[0].slice(0, 7)], ["L2", fx.shas[1].slice(0, 7)], ["L3", fx.shas[0].slice(0, 7)],
      ]);
      assert.ok((await ok("blame_range", { path: "src/math.ts", startLine: 2, endLine: 2, includeCode: true })).includes("Math.min(hi"));
      await fails("blame_range", { path: "src/math.ts", startLine: 3, endLine: 1 }, /endLine must be/);
      const o = await ok("line_origin", { path: "src/math.ts", line: 2 });
      assert.match(o, /Last changed by: .*Bob.*fix: clamp to range/);
      assert.match(o, /Previously changed by: .*Alice/);
      await fails("line_origin", { path: "src/math.ts", line: 9999 }, /line/i);
    });

    test("commit_details: exact stats, patch, unknown and unsafe revisions", async () => {
      const t = await ok("commit_details", { sha: fx.shas[1] });
      assert.ok(t.includes(`commit ${fx.shas[1]}`) && t.includes("author  Bob"));
      assert.match(t, /1 file\(s\) changed, \+1\/-1\n  \+1\/-1  src\/math\.ts/);
      assert.ok(!t.includes("@example.test"), "emails must be redacted");
      assert.match(await ok("commit_details", { sha: fx.shas[1], includePatch: true }), /^-  return n;$/m);
      await fails("commit_details", { sha: "deadbeef" }, /Unknown commit/);
      await fails("commit_details", { sha: "--output=x" }, /Invalid revision/);
    });

    test("search_commits: message, author, dates, pickaxe", async () => {
      const subjects = (s) => s.split("\n").map((l) => l.split("  ").slice(3).join("  "));
      assert.deepEqual(subjects(await ok("search_commits", { query: "CLAMP" })), ["fix: clamp to range"]);
      assert.deepEqual(subjects(await ok("search_commits", { author: "carol" })), ["chore: audits"]);
      assert.deepEqual(subjects(await ok("search_commits", { since: "2026-01-15", until: "2026-03-15" })), ["refactor: rename module", "fix: clamp to range"]);
      assert.deepEqual(subjects(await ok("search_commits", { query: "Math.max", pickaxe: true })), ["fix: clamp to range"]);
      assert.equal(await ok("search_commits", { query: "zzz" }), "No matching commits.");
    });

    test("churn and contributors: exact counts", async () => {
      const t = await ok("churn", { since: "2025-12-01", path: "src/math.ts" });
      assert.match(t, /^\s+2\s+9\s+src\/math\.ts$/m);
      const c = await ok("contributors");
      assert.deepEqual(c.split("\n").map((l) => l.trim().split(/\s+/)), [["3", "Alice"], ["1", "Bob"], ["1", "Carol"]]);
      assert.deepEqual((await ok("contributors", { path: "src/math.ts" })).split("\n").length, 2);
    });

    // ── quality ──
    test("get_typecheck_errors, run_script and get_test_failures", async () => {
      const t = await ok("get_typecheck_errors");
      assert.match(t, /Command: npm run typecheck/);
      assert.match(t, /src\/use\.ts\(2,14\): error TS2322/);
      assert.match(await ok("run_script", { script: "hello" }), /hello 2/);
      assert.match(await ok("run_script", { script: "boom" }), /\[exit 3\][\s\S]*partial out/);
      assert.match(await ok("run_script", { script: "nope" }), /not found[\s\S]*Available scripts: test, typecheck, hello, boom/);
      assert.match(await ok("get_test_failures"), /subtracts badly/);
    });

    test("run_script rejects names that are not scripts, such as toString", async () => {
      assert.match(await ok("run_script", { script: "toString" }), /Script "toString" not found/);
    });

    test("check_diagnostics and trim_diagnostics: parse errors", async () => {
      const c = await call("check_diagnostics", { command: "npm run typecheck" });
      assert.match(c.text, /^Diagnostics: 1 error, 0 warnings/);
      assert.match(c.text, /\[TS2322\] src\/use\.ts:2:14/);
      assert.match(c.text, /half = clamp/, "snippet should show the source line");
      const good = await call("check_diagnostics", { command: "node hello.cjs" });
      assert.equal(good.isError, false);
      assert.match(good.text, /clean/);
    });

    test("check_diagnostics never calls a failed command clean", async () => {
      const crashed = await call("check_diagnostics", { command: "node boom.cjs" });
      assert.equal(crashed.isError, true);
      assert.doesNotMatch(crashed.text, /clean/, "exit 3 with unparsed output is not clean");
      assert.match(crashed.text, /bad thing/, "must show why the command failed");

    });

    test("trim_diagnostics: removes duplicates", async () => {
      const line = "src/use.ts(2,14): error TS2322: Type 'string' is not assignable to type 'number'.";
      const t = await call("trim_diagnostics", { text: `${line}\n${line}\n${line}` });
      assert.match(t.text, /^Diagnostics: 1 error/);
      assert.match((await call("trim_diagnostics", { text: "all fine" })).text, /clean/);
    });

    test("test-report tools: detect, run, cache, parse", async () => {
      assert.match(await ok("detect_test_runner"), /1\. node:test .*\[default\]/);
      assert.match(await ok("list_failures_from_last_run"), /No run_tests has been executed/);
      const r = await ok("run_tests");
      assert.match(r, /subtracts badly/);
      assert.match(r, /1 passed/);
      assert.match(r, /1 failed/);
      assert.match(r, /sample\.test\.js:4/);
      assert.ok((await ok("list_failures_from_last_run")).includes("subtracts badly"));
      const only = await ok("run_tests", { filter: "adds" });
      assert.ok(!only.includes("subtracts badly"), only);
      await fails("run_tests", { runner: "bogus" }, /Unknown runner/);
      const p = await ok("parse_report", { path: "report.xml" });
      assert.ok(p.includes("bad one") && p.includes("expected 1 got 2") && !/\bgood\b/.test(p), p);
      await fails("parse_report", { path: "none.xml" }, /not found/);
    });

    // ── writing ──
    test("write_file: creates folders, exact bytes, stays in the repo", async () => {
      await ok("write_file", { path: "out/a/b.txt", content: "héllo\nworld" });
      assert.equal(fs.readFileSync(path.join(repo, "out/a/b.txt"), "utf8"), "héllo\nworld");
      await fails("write_file", { path: "../evil.txt", content: "x" }, /outside repo root/);
      assert.ok(!fs.existsSync(path.join(tmp, "evil.txt")));
    });

    test("edit_file: literal replacement, uniqueness, deletion", async () => {
      const file = path.join(repo, "out/edit.txt");
      const reset = (s) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, s); };
      reset("alpha beta gamma");
      await ok("edit_file", { path: "out/edit.txt", oldStr: "beta", newStr: "BETA" });
      assert.equal(fs.readFileSync(file, "utf8"), "alpha BETA gamma");
      reset("x x");
      assert.match((await call("edit_file", { path: "out/edit.txt", oldStr: "x", newStr: "y" })).text, /matched 2 times/);
      assert.match((await call("edit_file", { path: "out/edit.txt", oldStr: "zzz", newStr: "y" })).text, /not found/);
      assert.equal(fs.readFileSync(file, "utf8"), "x x");
      reset("keep drop");
      await ok("edit_file", { path: "out/edit.txt", oldStr: " drop", newStr: "" });
      assert.equal(fs.readFileSync(file, "utf8"), "keep");
      await fails("edit_file", { path: "../x", oldStr: "a", newStr: "b" }, /outside repo root/);
    });

    test("edit_file writes $ sequences literally", async () => {
      const file = path.join(repo, "out/dollar.txt");
      fx.write("out/dollar.txt", "alpha beta gamma");
      await ok("edit_file", { path: "out/dollar.txt", oldStr: "beta", newStr: "cost $$5 $& $1 $`" });
      assert.equal(fs.readFileSync(file, "utf8"), "alpha cost $$5 $& $1 $` gamma");
    });

    test("delete_file: needs confirm, deletes once, stays in the repo", async () => {
      fx.write("out/del.txt", "x");
      assert.match((await call("delete_file", { path: "out/del.txt", confirm: false })).text, /refused/);
      assert.ok(fs.existsSync(path.join(repo, "out/del.txt")));
      await ok("delete_file", { path: "out/del.txt", confirm: true });
      assert.ok(!fs.existsSync(path.join(repo, "out/del.txt")));
      assert.match((await call("delete_file", { path: "out/del.txt", confirm: true })).text, /not found/);
      await fails("delete_file", { path: "../repo2", confirm: true }, /outside repo root/);
    });

    // ── supply chain (offline rules; registry lookups have their own tests) ──
    test("supply-chain tools: flag typosquats, pass good packages", async () => {
      assert.match(await ok("check_packages", { packages: ["express"], offline: true }), /OK/);
      assert.match(await ok("check_packages", { packages: ["expresss"], offline: true }), /typosquat/);
      await fails("check_packages", { packages: [] }, /at least one/);
      assert.match(await ok("check_install_command", { command: "npm install expresss", offline: true }), /typosquat/);
      assert.match(await ok("check_install_command", { command: "echo hi", offline: true }), /installs no registry packages/);
      fx.write("out/bad/package.json", '{"dependencies":{"expresss":"1.0.0"}}');
      assert.match(await ok("scan_dependencies", { paths: ["out/bad/package.json"] }), /expresss/);
      await fails("scan_dependencies", { paths: ["../x"] }, /outside repo root/);
      await fails("scan_dependencies", { diffRef: "--bad" }, /Invalid git ref/);
    });

    // ── web ──
    test("fetch_url: text extraction, raw, redirect, loop, cap, 404, bad scheme", async () => {
      const t = await ok("fetch_url", { url: `${web.base}/page` });
      assert.ok(t.includes("Hello page") && t.includes("a < b && c"));
      assert.ok(!t.includes("secretScript") && !t.includes("<h1>"));
      assert.ok((await ok("fetch_url", { url: `${web.base}/page`, raw: true })).includes("<h1>Hello page</h1>"));
      assert.match(await ok("fetch_url", { url: `${web.base}/redirect` }), /Hello page/);
      await fails("fetch_url", { url: `${web.base}/loop` }, /Too many redirects/);
      const big = await ok("fetch_url", { url: `${web.base}/big`, maxChars: 100 });
      assert.match(big, /\[truncated 39900 chars\]/);
      assert.match(await ok("fetch_url", { url: `${web.base}/none` }), /Status: 404/);
      await fails("fetch_url", { url: "file:///etc/hosts" }, /Only http/);
      await fails("fetch_url", { url: "not a url" }, /Invalid URL/);
    });

    test("web_search: results, count, none, empty query (SearXNG stand-in)", async () => {
      const t = await ok("web_search", { query: "cats", count: 3 });
      assert.match(t, /provider: searxng/);
      assert.match(t, /1\. Result 1\n\s+https:\/\/example\.test\/1\n\s+about cats/);
      assert.ok(t.includes("3. Result 3") && !t.includes("Result 4"));
      assert.match(await ok("web_search", { query: "nothing" }), /^No results/);
      await fails("web_search", { query: "" }, /query is required/);
    });

    test("browse_page and screenshot: real browser, or a clear message without one", async (t) => {
      await fails("browse_page", { url: `${web.base}/page`, browser: path.resolve("some.exe") }, /Unknown browser/);
      const absent = BROWSERS.find((b) => !installed.some((i) => i.id === b.id));
      if (absent) await fails("browse_page", { url: `${web.base}/page`, browser: absent.id }, /is not installed here/);
      if (!installed.length && !bundled) {
        await fails("browse_page", { url: `${web.base}/page` }, /no browser could be started/);
        await fails("screenshot", { url: `${web.base}/page` }, /no browser could be started/);
        return;
      }
      for (const b of installed) {
        const text = await ok("browse_page", { url: `${web.base}/page`, browser: b.id });
        assert.ok(text.includes(`Browser: ${b.name} `) && text.includes("rendered by js"), text);
      }
      const used = /Browser: (.*)/.exec(await ok("browse_page", { url: `${web.base}/page` }))?.[1];
      t.diagnostic(`opened pages with: ${installed.map((b) => b.id).join(", ") || "bundled"}; default: ${used}`);
      assert.match(await ok("browse_page", { url: `${web.base}/page` }), /rendered by js/);
      const one = await ok("browse_page", { url: `${web.base}/page`, selector: "#x" });
      assert.ok(one.includes("Pick me") && !one.includes("Hello page"));
      assert.match(await ok("screenshot", { url: `${web.base}/page`, path: "out/shot.png" }), /saved to out\/shot\.png/);
      assert.deepEqual([...fs.readFileSync(path.join(repo, "out/shot.png")).subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
      const inline = await call("screenshot", { url: `${web.base}/page` });
      assert.equal(inline.content[1].mimeType, "image/png");
      await fails("screenshot", { url: `${web.base}/page`, path: "../evil.png" }, /outside repo root/);
    });

    test("grep records what it left out", async () => {
      const rows = () => fs.readFileSync(path.join(tmp, "usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      // Rows are written in the background, so an earlier call's row can land late: wait for grep's own.
      const greps = () => rows().filter((r) => r.tool === "grep");
      const n = greps().length;
      await ok("grep", { pattern: "^line \\d+$", glob: "*.txt", maxResults: 5 });
      for (let i = 0; i < 250 && greps().length === n; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(greps().length, n + 1);
      assert.ok(greps().at(-1).tokensSaved > 1000, JSON.stringify(greps().at(-1)));
    });

    test("every registered tool was exercised", async () => {
      const names = (await client.listTools()).tools.map((t) => t.name);
      assert.deepEqual(names.filter((n) => !called.has(n)), []);
    });
  });
}

suite("with ripgrep", true);
suite("without ripgrep", false);

describe("hardened HTTP mode", () => {
  let tmp, proc, web, client;
  const token = "t".repeat(32);
  before(async () => {
    tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "dcm-http-")));
    fs.writeFileSync(path.join(tmp, "package.json"), "{}");
    web = await startWeb();
    const probe = http.createServer();
    const port = await new Promise((r) => probe.listen(0, "127.0.0.1", () => { const p = probe.address().port; probe.close(() => r(p)); }));
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(MCP_|DATABASE_URL$|NODE_TEST_CONTEXT$)/i.test(k)) delete env[k];
    proc = spawn(process.execPath, [path.join(pkgDir, "node_modules", "tsx", "dist", "cli.mjs"), path.join(pkgDir, "src", "server.ts"), "--http"], {
      cwd: tmp, stdio: "ignore",
      env: { ...env, MCP_HTTP_PORT: String(port), MCP_AUTH_TOKEN: token, REPO_ROOT: tmp, TOOLSHED_USAGE_FILE: path.join(tmp, "usage.jsonl") },
    });
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.ok, () => false)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    client = new Client({ name: "e2e-http", version: "1.0.0" }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  });
  after(async () => {
    await client?.close();
    // Windows keeps the folder locked until the server has exited.
    if (proc && proc.exitCode === null && proc.kill()) await once(proc, "exit");
    web?.server.closeAllConnections();
    web?.server.close();
    // The sync version does not retry a locked folder on Node 20.
    await fs.promises.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  test("write and shell tools are neither listed nor callable", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["run_command", "run_script", "write_file", "edit_file", "delete_file", "set_repo_root"]) {
      assert.ok(!names.includes(n), n);
      const r = await client.callTool({ name: n, arguments: { command: "echo hi", script: "x", path: "x", content: "x", oldStr: "a", newStr: "b", confirm: true } });
      assert.equal(r.isError, true, n);
    }
  });

  test("tools that run project code are blocked too", async () => {
    for (const [name, args] of [["check_diagnostics", { command: "echo ran-a-command" }], ["run_tests", {}], ["get_typecheck_errors", {}], ["get_test_failures", {}]]) {
      const r = await client.callTool({ name, arguments: args });
      assert.equal(r.isError, true, name);
      assert.match(r.content[0].text, /capability/, name);
    }
  });

  test("fetch_url refuses local and private addresses", async () => {
    const port = new URL(web.base).port;
    for (const url of [web.base, `http://localhost:${port}/page`, `http://[::1]:${port}/`, `http://[::ffff:127.0.0.1]:${port}/page`, `http://2130706433:${port}/page`, `http://0.0.0.0:${port}/page`, "http://169.254.169.254/latest", "http://10.0.0.1/", "http://192.168.0.1/"]) {
      const r = await client.callTool({ name: "fetch_url", arguments: { url } });
      assert.equal(r.isError, true, url);
      assert.ok(!r.content[0].text.includes("Hello page"), url);
    }
  });
});
