// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { analyzeJs, analyzePy } from "../src/rules.js";
import { analyzeRegexSafety } from "../src/redos.js";
import { tokenizeJs, tokenizePy } from "../src/lex.js";
import { run } from "../src/main.js";

/**
 * @param {string} src
 * @param {string} [file]
 */
function jsRuleIds(src, file = "app.js") {
  return analyzeJs(src, file).map((f) => f.ruleId);
}

/**
 * @param {string} src
 * @param {string} [file]
 */
function pyRuleIds(src, file = "app.py") {
  return analyzePy(src, file).map((f) => f.ruleId);
}

/**
 * Run the CLI in-process and capture stdout/stderr + exit code.
 * @param {string[]} argv
 * @param {string} cwd
 */
async function runCli(argv, cwd) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    cwd,
    out: (s) => {
      stdout += s;
    },
    err: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

describe("lexers", () => {
  it("skips comments, strings, and separates regex literals from division", () => {
    const code = `
      // fetch("https://commented.example")
      const s = "fetch('https://string.example')";
      const r = /(a+)+/g;
      const d = 10 / 2 / 5;
      const tpl = \`hello \${JSON.parse(raw)} world\`;
    `;
    const tokens = tokenizeJs(code);
    assert.ok(tokens.some((t) => t.type === "regex" && t.value === "(a+)+"));
    assert.ok(!tokens.some((t) => t.type === "ident" && t.value === "commented"));
    assert.ok(tokens.some((t) => t.type === "ident" && t.value === "JSON"));
  });

  it("tokenizes Python triple-quoted strings, raw strings, and logical indents", () => {
    const code = [
      "def fn():",
      '    """',
      "    requests.get('https://docstring.example')",
      '    """',
      "    pat = r'(a+)+'",
      "    return pat",
    ].join("\n");
    const tokens = tokenizePy(code);
    assert.ok(!tokens.some((t) => t.type === "ident" && t.value === "requests"));
    assert.ok(tokens.some((t) => t.type === "string" && t.value === "(a+)+"));
  });
});

describe("ReDoS analyzer", () => {
  it("flags nested quantifiers and overlapping quantified alternations", () => {
    assert.equal(analyzeRegexSafety("(a+)+").vulnerable, true);
    assert.equal(analyzeRegexSafety("([a-zA-Z]+)*").vulnerable, true);
    assert.equal(analyzeRegexSafety("(\\w+\\s*)+").vulnerable, true);
    assert.equal(analyzeRegexSafety("(a|ab)+").vulnerable, true);
    assert.equal(analyzeRegexSafety("(\\w|\\d)+").vulnerable, true);
  });

  it("allows safe linear regexes and escaped quantifiers", () => {
    assert.equal(analyzeRegexSafety("^[\\w.-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$").vulnerable, false);
    assert.equal(analyzeRegexSafety("(\\+)+").vulnerable, false);
    assert.equal(analyzeRegexSafety("(foo|bar)+").vulnerable, false);
    assert.equal(analyzeRegexSafety("^(?:https?|ftp)://[^\\s]+$").vulnerable, false);
  });
});

describe("JS/TS rules", () => {
  it("detects missing HTTP timeouts on fetch, axios, and http.request", () => {
    assert.ok(jsRuleIds(`await fetch("https://api.example.com");`).includes("resilience.missing-http-timeout"));
    assert.ok(
      jsRuleIds(`await fetch(url, { method: "POST", body: "{}" });`).includes("resilience.missing-http-timeout"),
    );
    assert.ok(jsRuleIds(`await fetch(url, { signal: null });`).includes("resilience.missing-http-timeout"));
    assert.ok(jsRuleIds(`await axios.get("https://api.example.com");`).includes("resilience.missing-http-timeout"));
    assert.ok(
      jsRuleIds(`await axios.post("https://api.example.com", { a: 1 });`).includes("resilience.missing-http-timeout"),
    );
    assert.ok(
      jsRuleIds(`import https from "node:https";\nhttps.request({ host: "example.com" });`).includes(
        "resilience.missing-http-timeout",
      ),
    );

    // Safe cases
    assert.equal(
      jsRuleIds(`const res = await fetch(url, { signal: AbortSignal.timeout(5000) }); if (!res.ok) throw new Error("bad"); await res.json();`).length,
      0,
    );
    assert.equal(
      jsRuleIds(`await axios.post(url, body, { timeout: 3000 });`).length,
      0,
    );
    assert.equal(jsRuleIds(`await fetch(url, customOptsWithSpread);`).length, 0);
    assert.equal(jsRuleIds(`await fetch(url, { ...baseOpts, method: "POST" });`).length, 0);
  });

  it("detects unchecked HTTP status before .json()/.text()", () => {
    assert.ok(jsRuleIds(`const data = await (await fetch(url, { signal })).json();`).includes("resilience.unchecked-http-status"));
    assert.ok(
      jsRuleIds(`const data = await fetch(url, { signal }).then(r => r.json());`).includes("resilience.unchecked-http-status"),
    );
    assert.ok(
      jsRuleIds(`async function f() { const res = await fetch(url, { signal }); return await res.json(); }`).includes(
        "resilience.unchecked-http-status",
      ),
    );

    // Safe when status is checked
    assert.equal(
      jsRuleIds(`async function f() { const res = await fetch(url, { signal }); if (!res.ok) throw new Error("fail"); return await res.json(); }`).length,
      0,
    );
  });

  it("detects retry loops without backoff or bounds", () => {
    const badRetry = `
      async function load() {
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            return await fetch(url, { signal: AbortSignal.timeout(1000) });
          } catch (err) {
            console.error(err);
          }
        }
      }
    `;
    assert.ok(jsRuleIds(badRetry).includes("resilience.retry-without-backoff"));

    const infiniteLoop = `
      async function poll() {
        while (true) {
          await fetch(url, { signal: AbortSignal.timeout(1000) });
        }
      }
    `;
    assert.ok(jsRuleIds(infiniteLoop).includes("resilience.retry-without-backoff"));

    const goodRetry = `
      async function load() {
        for (let attempt = 0; attempt < 5; attempt++) {
          try {
            return await fetch(url, { signal: AbortSignal.timeout(1000) });
          } catch (err) {
            await new Promise((r) => setTimeout(r, 100 * 2 ** attempt));
          }
        }
      }
    `;
    assert.equal(jsRuleIds(goodRetry).includes("resilience.retry-without-backoff"), false);
  });

  it("detects unbounded Promise.all concurrency", () => {
    assert.ok(
      jsRuleIds(`await Promise.all(users.map((u) => fetchUser(u)));`).includes("resilience.unbounded-concurrency"),
    );
    assert.equal(
      jsRuleIds(`await Promise.all([fetchA(), fetchB()]);`).includes("resilience.unbounded-concurrency"),
      false,
    );
    assert.equal(
      jsRuleIds(`import pLimit from "p-limit"; const limit = pLimit(5); await Promise.all(users.map((u) => limit(() => fetchUser(u))));`).includes(
        "resilience.unbounded-concurrency",
      ),
      false,
    );
  });

  it("detects sync blocking I/O inside async functions", () => {
    assert.ok(
      jsRuleIds(`async function readCfg() { return fs.readFileSync("a.json", "utf8"); }`).includes(
        "resilience.sync-io-in-async",
      ),
    );
    assert.ok(
      jsRuleIds(`const runIt = async () => execSync("ls");`).includes("resilience.sync-io-in-async"),
    );
    assert.equal(
      jsRuleIds(`function startupSync() { return fs.readFileSync("a.json", "utf8"); }`).includes(
        "resilience.sync-io-in-async",
      ),
      false,
    );
  });

  it("detects DB/cache clients instantiated inside request handlers without cleanup", () => {
    assert.ok(
      jsRuleIds(`export async function handleReq() { const pool = new Pool(); return pool.query("SELECT 1"); }`).includes(
        "resilience.client-in-function",
      ),
    );
    assert.equal(
      jsRuleIds(`export async function handleReq() { const pool = new Pool(); try { return await pool.query("SELECT 1"); } finally { await pool.end(); } }`).includes(
        "resilience.client-in-function",
      ),
      false,
    );
    assert.equal(
      jsRuleIds(`export function createDbPool() { return new Pool(); }`).includes("resilience.client-in-function"),
      false,
    );
  });

  it("detects TLS verification disabled, unguarded JSON.parse, untracked setInterval, and ReDoS", () => {
    assert.ok(jsRuleIds(`const agent = new https.Agent({ rejectUnauthorized: false });`).includes("resilience.tls-verification-disabled"));
    assert.ok(jsRuleIds(`process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";`).includes("resilience.tls-verification-disabled"));
    assert.ok(jsRuleIds(`const payload = JSON.parse(rawBody);`).includes("resilience.unguarded-json-parse"));
    assert.equal(jsRuleIds(`try { const p = JSON.parse(rawBody); } catch {}`).includes("resilience.unguarded-json-parse"), false);
    assert.equal(jsRuleIds(`const staticObj = JSON.parse('{"ok":true}');`).includes("resilience.unguarded-json-parse"), false);

    assert.ok(jsRuleIds(`setInterval(() => refresh(), 1000);`).includes("resilience.untracked-interval"));
    assert.equal(jsRuleIds(`const timer = setInterval(() => refresh(), 1000);`).includes("resilience.untracked-interval"), false);
    assert.equal(jsRuleIds(`setInterval(() => refresh(), 1000).unref();`).includes("resilience.untracked-interval"), false);

    assert.ok(jsRuleIds(`const re = /(a+)+/;`).includes("resilience.redos-pattern"));
    assert.ok(jsRuleIds(`const re = new RegExp(userInput);`).includes("resilience.redos-pattern"));
    assert.equal(jsRuleIds(`const re = new RegExp(escapeRegExp(userInput));`).includes("resilience.redos-pattern"), false);
  });
});

describe("Python rules", () => {
  it("detects missing timeout, unchecked status, sync I/O in async, TLS verify=False, client leaks, unguarded json.loads, and ReDoS", () => {
    assert.ok(pyRuleIds(`r = requests.get("https://example.com")`).includes("resilience.missing-http-timeout"));
    assert.ok(pyRuleIds(`r = httpx.get("https://example.com", timeout=None)`).includes("resilience.missing-http-timeout"));
    assert.ok(pyRuleIds(`data = requests.get("https://example.com", timeout=5).json()`).includes("resilience.unchecked-http-status"));
    assert.equal(
      pyRuleIds(`r = requests.get("https://example.com", timeout=5)\nr.raise_for_status()\ndata = r.json()`).length,
      0,
    );

    assert.ok(
      pyRuleIds(`async def fetch_all():\n    time.sleep(1)\n    return requests.get("https://x", timeout=2)`).includes(
        "resilience.sync-io-in-async",
      ),
    );
    assert.ok(
      pyRuleIds(`async def gather_all(urls):\n    return await asyncio.gather(*[fetch(u) for u in urls])`).includes(
        "resilience.unbounded-concurrency",
      ),
    );
    assert.ok(
      pyRuleIds(`def query_db():\n    conn = psycopg2.connect(dsn)\n    return conn.cursor()`).includes(
        "resilience.client-in-function",
      ),
    );
    assert.equal(
      pyRuleIds(`def query_db():\n    with psycopg2.connect(dsn) as conn:\n        return conn`).includes(
        "resilience.client-in-function",
      ),
      false,
    );

    assert.ok(pyRuleIds(`requests.get(url, timeout=5, verify=False)`).includes("resilience.tls-verification-disabled"));
    assert.ok(pyRuleIds(`data = json.loads(raw_body)`).includes("resilience.unguarded-json-parse"));
    assert.ok(pyRuleIds(`pat = re.compile(r"(a+)+")`).includes("resilience.redos-pattern"));
    assert.ok(pyRuleIds(`pat = re.compile(user_pattern)`).includes("resilience.redos-pattern"));
    assert.equal(pyRuleIds(`pat = re.compile(re.escape(user_pattern))`).includes("resilience.redos-pattern"), false);
  });
});

describe("CLI, config, suppressions, and git diff modes", () => {
  it("supports init, rules, json, md, sarif, inline suppressions with reason, and strict mode", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resilience-guard-"));
    try {
      const initRes = await runCli(["init"], tmp);
      assert.equal(initRes.code, 0);
      assert.ok(fs.existsSync(path.join(tmp, ".resilience-guard.json")));

      const initFail = await runCli(["init"], tmp);
      assert.equal(initFail.code, 2);

      const rulesRes = await runCli(["rules", "--json"], tmp);
      assert.equal(rulesRes.code, 0);
      const parsedRules = JSON.parse(rulesRes.stdout);
      assert.equal(parsedRules.rules.length, 10);

      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "test"), { recursive: true });
      // Test file should be skipped by default
      fs.writeFileSync(path.join(tmp, "test", "app.test.js"), `await fetch("https://test.example");\n`, "utf8");
      // Source file with 1 warning + 1 suppressed error + 1 unsuppressed error (bare ignore must NOT suppress)
      fs.writeFileSync(
        path.join(tmp, "src", "app.js"),
        [
          `export async function ok(url) {`,
          `  // resilience-guard-ignore resilience.missing-http-timeout: local health probe exits fast`,
          `  const r = await fetch(url);`,
          `  if (!r.ok) throw new Error("bad");`,
          `  return await r.json();`,
          `}`,
          `export function bad(raw) {`,
          `  // resilience-guard-ignore resilience.unguarded-json-parse`,
          `  return JSON.parse(raw);`,
          `}`,
        ].join("\n"),
        "utf8",
      );

      // Default scan: 1 warning (unguarded-json-parse because bare ignore lacked reason), 0 errors -> exit 0
      const scanRes = await runCli(["scan", "--json"], tmp);
      assert.equal(scanRes.code, 0);
      const jsonReport = JSON.parse(scanRes.stdout);
      assert.equal(jsonReport.scannedFiles, 1);
      assert.equal(jsonReport.summary.warnings, 1);
      assert.equal(jsonReport.findings[0].ruleId, "resilience.unguarded-json-parse");

      // --strict turns warning into exit 1
      const strictRes = await runCli(["scan", "--strict", "--md"], tmp);
      assert.equal(strictRes.code, 1);
      assert.ok(strictRes.stdout.includes("FAILED"));

      // --sarif outputs valid SARIF 2.1.0
      const sarifRes = await runCli(["scan", "--sarif"], tmp);
      assert.equal(sarifRes.code, 0);
      const sarif = JSON.parse(sarifRes.stdout);
      assert.equal(sarif.version, "2.1.0");
      assert.equal(sarif.runs[0].results.length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports --staged and --diff in a git repository", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "resilience-guard-git-"));
    try {
      /** @param {string[]} args */
      const git = (args) =>
        spawnSync("git", args, { cwd: tmp, encoding: "utf8" });

      assert.equal(git(["init"]).status, 0);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test User"]);

      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "src", "clean.js"), `export const x = 1;\n`, "utf8");
      assert.equal(git(["add", "."]).status, 0);
      assert.equal(git(["commit", "-m", "init"]).status, 0);

      fs.writeFileSync(path.join(tmp, "src", "leaky.js"), `await fetch("https://example.com");\n`, "utf8");
      const changedRes = await runCli(["scan", "--changed", "--json"], tmp);
      assert.equal(changedRes.code, 1);
      assert.equal(JSON.parse(changedRes.stdout).findings[0].ruleId, "resilience.missing-http-timeout");

      assert.equal(git(["add", "src/leaky.js"]).status, 0);
      const stagedRes = await runCli(["scan", "--staged", "--json"], tmp);
      assert.equal(stagedRes.code, 1);
      assert.equal(JSON.parse(stagedRes.stdout).scannedFiles, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
