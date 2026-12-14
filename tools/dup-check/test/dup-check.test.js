// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { run } from "../src/main.js";
import { tokenizeSource } from "../src/tokenizer.js";
import { extractSymbols } from "../src/symbols.js";

/**
 * Helper to run `dup-check` capturing stdout/stderr.
 * @param {string[]} args
 * @param {string} cwd
 */
async function invoke(args, cwd) {
  let stdout = "";
  let stderr = "";
  const code = await run(args, {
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

/**
 * Create a temporary directory and clean it up after `fn`.
 * @param {(dir: string) => Promise<void> | void} fn
 */
async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dup-check-test-"));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run git inside a temp test repo.
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

describe("dup-check tokenizer and symbols", () => {
  it("strips comments, imports, and handles regex literals without crashing", () => {
    const src = [
      'import fs from "node:fs";',
      'import { join } from "node:path";',
      "// leading comment",
      "export function matchPath(input) {",
      "  const rx = /^src\\/[a-z]+\\/index\\.js$/i;",
      "  /* block comment */",
      "  return rx.test(input);",
      "}",
    ].join("\n");

    const tok = tokenizeSource(src, "src/example.js", { ignoreImports: true });
    assert.equal(tok.ignoredFile, false);
    const active = tok.tokens.filter((t) => !t.ignored);
    assert.ok(active.length > 0);
    assert.equal(active[0].exact, "export");
    assert.equal(active[0].line, 4);

    const syms = extractSymbols(src, "src/example.js");
    assert.equal(syms.length, 1);
    assert.equal(syms[0].name, "matchPath");
    assert.equal(syms[0].startLine, 4);
    assert.equal(syms[0].endLine, 8);
  });

  it("extracts Python function spans by indentation", () => {
    const py = [
      "import os",
      "",
      "def first_fn(items):",
      "    total = 0",
      "    for item in items:",
      "        total += item",
      "    return total",
      "",
      "def second_fn():",
      "    return 42",
    ].join("\n");

    const syms = extractSymbols(py, "app.py");
    assert.equal(syms.length, 2);
    assert.equal(syms[0].name, "first_fn");
    assert.equal(syms[0].startLine, 3);
    assert.equal(syms[0].endLine, 7);
    assert.equal(syms[1].name, "second_fn");
  });
});

describe("dup-check clone detection", () => {
  it("detects exact (DUP001) and structural renamed (DUP002) clones across files", async () => {
    await withTempDir(async (dir) => {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src", "a.js"),
        `export function retryFetch(fn, maxAttempts) {
  let attempt = 0;
  let lastErr = null;
  while (attempt < maxAttempts) {
    try {
      return fn(attempt);
    } catch (err) {
      lastErr = err;
      attempt += 1;
    }
  }
  throw lastErr;
}
`,
      );
      fs.writeFileSync(
        path.join(dir, "src", "b.js"),
        `export function runWithRetries(callback, limit) {
  let step = 0;
  let failure = null;
  while (step < limit) {
    try {
      return callback(step);
    } catch (boom) {
      failure = boom;
      step += 1;
    }
  }
  throw failure;
}
`,
      );

      const res = await invoke(["scan", "--min-tokens", "35", "--min-lines", "6", "--json"], dir);
      assert.equal(res.code, 0);
      const report = JSON.parse(res.stdout);
      assert.equal(report.summary.scannedFiles, 2);
      assert.equal(report.clones.length, 1);
      assert.equal(report.clones[0].ruleId, "DUP002");
      assert.equal(report.clones[0].a.symbol, "retryFetch");
      assert.equal(report.clones[0].b.symbol, "runWithRetries");

      const exactMode = await invoke(
        ["check", "--mode", "exact", "--min-tokens", "35", "--min-lines", "6", "--json"],
        dir,
      );
      assert.equal(exactMode.code, 0);
      assert.equal(JSON.parse(exactMode.stdout).clones.length, 0);
    });
  });

  it("detects exact clones (DUP001) and fails with check / --fail-on-dup", async () => {
    await withTempDir(async (dir) => {
      const block = `export function normalizeSlug(raw) {
  if (!raw || typeof raw !== "string") {
    return "";
  }
  const cleaned = raw.trim().toLowerCase();
  const dashed = cleaned.replace(/[^a-z0-9]+/g, "-");
  return dashed.replace(/^-+|-+$/g, "");
}
`;
      fs.writeFileSync(path.join(dir, "one.js"), block);
      fs.writeFileSync(path.join(dir, "two.js"), block);

      const res = await invoke(["check", "--min-tokens", "30", "--min-lines", "6", "--json"], dir);
      assert.equal(res.code, 1);
      const report = JSON.parse(res.stdout);
      assert.equal(report.ok, false);
      assert.equal(report.clones[0].ruleId, "DUP001");
      assert.equal(report.clones[0].exactSimilarityPct, 100);
    });
  });

  it("detects near-clone functions (DUP003) when --near is enabled", async () => {
    await withTempDir(async (dir) => {
      fs.writeFileSync(
        path.join(dir, "orig.js"),
        `export function parseHeaders(lines) {
  const result = {};
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const val = line.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}
`,
      );
      fs.writeFileSync(
        path.join(dir, "copy.js"),
        `export function extractHeaders(rows) {
  const out = {};
  for (const row of rows) {
    if (!row) continue;
    const pos = row.indexOf(":");
    if (pos === -1) continue;
    const name = row.slice(0, pos).trim().toLowerCase();
    const value = row.slice(pos + 1).trim();
    if (name && value) out[name] = value;
  }
  return out;
}
`,
      );

      const res = await invoke(
        ["scan", "--near", "--threshold", "65", "--min-tokens", "55", "--min-lines", "6", "--json"],
        dir,
      );
      const report = JSON.parse(res.stdout);
      assert.ok(report.clones.length >= 1);
      assert.equal(report.clones[0].ruleId, "DUP003");
      assert.ok(report.clones[0].similarityPct >= 65);
    });
  });

  it("ignores repetitive static data arrays to avoid false positives", async () => {
    await withTempDir(async (dir) => {
      /** @param {number} offset */
      const makeTable = (offset) =>
        `export const ROWS_${offset} = [\n` +
        Array.from({ length: 12 }, (_, i) => `  { id: ${i + offset}, code: "ITEM_${i}", label: "Item ${i}" },`).join("\n") +
        `\n];\n`;

      fs.writeFileSync(path.join(dir, "t1.js"), makeTable(1));
      fs.writeFileSync(path.join(dir, "t2.js"), makeTable(100));

      const res = await invoke(["check", "--min-tokens", "30", "--min-lines", "6", "--json"], dir);
      assert.equal(res.code, 0);
      assert.equal(JSON.parse(res.stdout).clones.length, 0);
    });
  });

  it("supports inline dup-check-ignore-file and dup-check-ignore suppressions", async () => {
    await withTempDir(async (dir) => {
      const fn = `export function computeTax(amount, rate) {
  if (amount <= 0) return 0;
  const base = amount * rate;
  const fee = base > 100 ? 5 : 1;
  return Math.round((base + fee) * 100) / 100;
}
`;
      fs.writeFileSync(path.join(dir, "a.js"), fn);
      fs.writeFileSync(path.join(dir, "b.js"), "// dup-check-ignore-file\n" + fn);

      const res = await invoke(["check", "--min-tokens", "30", "--min-lines", "5", "--json"], dir);
      assert.equal(res.code, 0);
      const report = JSON.parse(res.stdout);
      assert.equal(report.summary.ignoredFiles, 1);
      assert.equal(report.clones.length, 0);
    });
  });

  it("supports git diff scoping (--base and --staged) against repo corpus", async () => {
    await withTempDir(async (dir) => {
      git(dir, ["init"]);
      git(dir, ["config", "user.email", "test@example.com"]);
      git(dir, ["config", "user.name", "Test User"]);

      const helperA = `export function formatDuration(ms) {
  if (ms < 1000) return ms + "ms";
  const sec = ms / 1000;
  if (sec < 60) return sec.toFixed(1) + "s";
  const min = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return min + "m " + rem + "s";
}
`;
      fs.writeFileSync(path.join(dir, "existing.js"), helperA);
      fs.writeFileSync(path.join(dir, "unrelated.js"), "export const ok = true;\n");
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "init"]);

      // Stage a duplicate in a new file
      const helperB = `export function renderElapsed(millis) {
  if (millis < 1000) return millis + "ms";
  const seconds = millis / 1000;
  if (seconds < 60) return seconds.toFixed(1) + "s";
  const mins = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return mins + "m " + rest + "s";
}
`;
      fs.writeFileSync(path.join(dir, "added.js"), helperB);
      git(dir, ["add", "added.js"]);

      const stagedRes = await invoke(
        ["check", "--staged", "--min-tokens", "35", "--min-lines", "6", "--json"],
        dir,
      );
      assert.equal(stagedRes.code, 1);
      const report = JSON.parse(stagedRes.stdout);
      assert.equal(report.modeLabel, "staged diff");
      assert.equal(report.clones.length, 1);
      assert.ok(
        report.clones[0].a.file === "added.js" || report.clones[0].b.file === "added.js",
      );
    });
  });

  it("supports init, rules, --md, --sarif, and exit code 2 on invalid args", async () => {
    await withTempDir(async (dir) => {
      const initRes = await invoke(["init"], dir);
      assert.equal(initRes.code, 0);
      assert.ok(fs.existsSync(path.join(dir, ".dup-check.json")));

      const initAgain = await invoke(["init"], dir);
      assert.equal(initAgain.code, 2);

      const rulesRes = await invoke(["rules"], dir);
      assert.equal(rulesRes.code, 0);
      assert.ok(rulesRes.stdout.includes("DUP001"));
      assert.ok(rulesRes.stdout.includes("DUP002"));
      assert.ok(rulesRes.stdout.includes("DUP003"));

      const badRes = await invoke(["--min-lines", "abc"], dir);
      assert.equal(badRes.code, 2);

      const sarifRes = await invoke(["scan", "--sarif"], dir);
      assert.equal(sarifRes.code, 0);
      const sarif = JSON.parse(sarifRes.stdout);
      assert.equal(sarif.version, "2.1.0");
      assert.equal(sarif.runs[0].tool.driver.name, "dup-check");

      const mdRes = await invoke(["scan", "--md"], dir);
      assert.equal(mdRes.code, 0);
      assert.ok(mdRes.stdout.includes("## dup-check"));
    });
  });
});
