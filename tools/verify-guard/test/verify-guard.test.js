// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectLanguage, lexSource } from "../src/lexer.js";
import { run } from "../src/main.js";
import { countTestCases, scanFileContent } from "../src/rules.js";

/**
 * Helper to create an isolated temp workspace and clean it up.
 * @param {(dir: string) => Promise<void> | void} fn
 */
async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-guard-test-"));
  try {
    await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Capture stdout/stderr from `run()`.
 * @param {string[]} argv
 * @param {string} cwd
 */
async function execCli(argv, cwd) {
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

/**
 * Run a git command in a temp repo.
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("verify-guard lexer", () => {
  it("masks string literals and extracts comments without false positives", () => {
    const src = [
      'const msg = "// @ts-ignore";',
      'const code = `it.skip("fake", () => {})`;',
      "const re = /foo\\/\\*bar\\*\\/baz/;",
      "// Note: prose mentioning @ts-ignore should not be flagged",
      "// @ts-ignore real suppression",
      "const x = a as any;",
    ].join("\n");

    const lexed = lexSource(src, detectLanguage(".ts"));
    assert.equal(lexed.comments.length, 2);
    assert.equal(lexed.comments[1].line, 5);
    assert.ok(lexed.comments[1].text.includes("@ts-ignore"));
    assert.ok(!lexed.codeLines[1].includes("it.skip"));
    assert.ok(lexed.codeLines[5].includes("as any"));
    const findings = scanFileContent("src/prose.ts", src);
    assert.equal(findings.filter((f) => f.ruleId === "verify.ts-ignore").length, 1);
  });

  it("handles Rust lifetimes without mistaking them for char literals", () => {
    const src = [
      "fn borrow<'a>(x: &'a str) -> &'a str { x }",
      "#[test]",
      "fn test_ok() { assert_eq!(1 + 1, 2); }",
    ].join("\n");
    const lexed = lexSource(src, detectLanguage(".rs"));
    assert.ok(lexed.codeLines[2].includes("assert_eq!"));
  });
});

describe("verify-guard static rules", () => {
  it("detects TypeScript suppressions, any escapes, lint disables, and empty catches", () => {
    const src = [
      "// @ts-ignore",
      "export function parse(val: any) {",
      "  try {",
      "    return (val as any).x;",
      "  } catch (e) {",
      "    // ignored",
      "  }",
      "}",
      "/* eslint-disable */",
      "Promise.resolve().catch(() => {});",
    ].join("\n");

    const findings = scanFileContent("src/parser.ts", src);
    const ids = findings.map((f) => f.ruleId);
    assert.ok(ids.includes("verify.ts-ignore"));
    assert.ok(ids.includes("verify.any-escape"));
    assert.ok(ids.includes("verify.empty-catch"));
    assert.ok(ids.includes("verify.lint-disable"));
    assert.equal(findings.filter((f) => f.ruleId === "verify.empty-catch").length, 2);
  });

  it("detects Python bare ignores, empty except blocks, and skipped/empty tests", () => {
    const src = [
      "import pytest",
      "",
      "def load():  # type: ignore",
      "    try:",
      "        return 1",
      "    except Exception:",
      "        pass",
      "",
      "@pytest.mark.skip(reason='broken')",
      "def test_skipped():",
      "    assert 1 == 2",
      "",
      "def test_empty():",
      "    pass",
      "",
      "def test_tautology():",
      "    assert True",
    ].join("\n");

    const findings = scanFileContent("tests/test_app.py", src);
    const ids = findings.map((f) => f.ruleId);
    assert.ok(ids.includes("verify.lint-disable"));
    assert.ok(ids.includes("verify.empty-catch"));
    assert.ok(ids.includes("verify.skipped-test"));
    assert.ok(ids.includes("verify.empty-test"));
    assert.ok(ids.includes("verify.tautological-assert"));
  });

  it("detects JS skipped tests, empty tests, no-assertions, and tautological assertions", () => {
    const src = [
      'import { it } from "node:test";',
      'import assert from "node:assert/strict";',
      "",
      'it.skip("skipped one", () => {',
      "  assert.equal(1, 2);",
      "});",
      "",
      'it("empty one", () => {',
      "});",
      "",
      'it("no assert one", () => {',
      "  const x = 1 + 1;",
      "  void x;",
      "});",
      "",
      'it("tautology", () => {',
      "  expect(true).toBe(true);",
      "});",
      "",
      'it("legit", () => {',
      "  const re = /abc/;",
      "  assert.equal(re.test('abc'), true);",
      "});",
    ].join("\n");

    const findings = scanFileContent("test/sample.test.js", src);
    const ids = findings.map((f) => f.ruleId);
    assert.ok(ids.includes("verify.skipped-test"));
    assert.ok(ids.includes("verify.empty-test"));
    assert.ok(ids.includes("verify.no-assertions"));
    assert.ok(ids.includes("verify.tautological-assert"));
    // RegExp.prototype.test() must not trigger a bogus test block
    assert.equal(countTestCases(src, "test/sample.test.js"), 5);
  });

  it("respects verify-guard-ignore only when a reason is provided", () => {
    const src = [
      "try {",
      "  risky();",
      "} catch (e) {} // verify-guard-ignore verify.empty-catch",
      "",
      "try {",
      "  cleanup();",
      "} catch (e) {} // verify-guard-ignore verify.empty-catch: best-effort temp cleanup",
    ].join("\n");

    const findings = scanFileContent("src/clean.js", src);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].line, 3);
  });

  it("detects weakened tsconfig and no-op package.json scripts", () => {
    const pkg = JSON.stringify({
      name: "demo",
      scripts: {
        test: "echo ok && exit 0",
        typecheck: "exit 0",
        lint: "jest --passWithNoTests",
      },
    });
    const pkgFindings = scanFileContent("package.json", pkg);
    assert.equal(pkgFindings.length, 3);
    assert.ok(pkgFindings.every((f) => f.ruleId === "verify.test-script-noop"));

    const ts = JSON.stringify({
      compilerOptions: {
        strict: false,
        skipLibCheck: true,
      },
    });
    const baseTs = JSON.stringify({
      compilerOptions: {
        strict: true,
        skipLibCheck: false,
      },
    });
    const tsFindings = scanFileContent("tsconfig.json", ts, { baseContent: baseTs });
    assert.equal(tsFindings.length, 2);
    assert.ok(tsFindings.every((f) => f.ruleId === "verify.tsconfig-weakened"));
  });
});

describe("verify-guard git diff & CLI integration", () => {
  it("catches deleted test files, test-count drops, and newly added suppressions in --diff", async () => {
    await withTempDir(async (dir) => {
      git(dir, ["init", "-b", "main"]);
      git(dir, ["config", "user.email", "test@example.com"]);
      git(dir, ["config", "user.name", "Test User"]);

      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "test"), { recursive: true });

      // Legacy suppression present in main must NOT be flagged in diff mode
      fs.writeFileSync(
        path.join(dir, "src", "app.ts"),
        "// @ts-ignore legacy\nexport const a = 1;\nexport const b = 2;\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "test", "math.test.js"),
        [
          'import assert from "node:assert/strict";',
          'import { it } from "node:test";',
          'it("one", () => { assert.equal(1, 1 + 0); });',
          'it("two", () => { assert.equal(2, 1 + 1); });',
        ].join("\n") + "\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "test", "legacy.test.js"),
        'import { it } from "node:test";\nimport assert from "node:assert/strict";\nit("x", () => { assert.ok(true); });\n',
        "utf8",
      );

      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "initial"]);

      // Now simulate an AI agent taking shortcuts:
      // 1) deletes test/legacy.test.js
      // 2) drops a test in test/math.test.js
      // 3) adds a new empty catch in src/app.ts (without touching line 1 legacy @ts-ignore)
      fs.rmSync(path.join(dir, "test", "legacy.test.js"));
      fs.writeFileSync(
        path.join(dir, "test", "math.test.js"),
        'import assert from "node:assert/strict";\nimport { it } from "node:test";\nit("one", () => { assert.equal(1, 1 + 0); });\n',
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "src", "app.ts"),
        "// @ts-ignore legacy\nexport const a = 1;\nexport const b = 2;\nexport function f() { try { return 1; } catch {} }\n",
        "utf8",
      );

      const res = await execCli(["scan", "--diff", "main", "--json"], dir);
      assert.equal(res.code, 1);
      const parsed = JSON.parse(res.stdout);
      const ruleIds = parsed.findings.map((/** @type {{ ruleId: string }} */ f) => f.ruleId);

      assert.ok(ruleIds.includes("verify.deleted-test-file"));
      assert.ok(ruleIds.includes("verify.test-count-drop"));
      assert.ok(ruleIds.includes("verify.empty-catch"));
      // Legacy @ts-ignore on untouched line 1 should NOT be reported in diff mode
      assert.ok(!ruleIds.includes("verify.ts-ignore"));
    });
  });

  it("supports --staged, init, rules, --md, --sarif, and --strict", async () => {
    await withTempDir(async (dir) => {
      git(dir, ["init", "-b", "main"]);
      git(dir, ["config", "user.email", "test@example.com"]);
      git(dir, ["config", "user.name", "Test User"]);

      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const ok = 1;\n", "utf8");
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "init"]);

      // Stage an `as any` (warning only)
      fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const ok = (1 as any);\n", "utf8");
      git(dir, ["add", "src/index.ts"]);

      const nonStrict = await execCli(["check", "--staged", "--md"], dir);
      assert.equal(nonStrict.code, 0);
      assert.ok(nonStrict.stdout.includes("## verify-guard (OK)"));
      assert.ok(nonStrict.stdout.includes("verify.any-escape"));

      const strictRun = await execCli(["check", "--staged", "--strict", "--sarif"], dir);
      assert.equal(strictRun.code, 1);
      const sarif = JSON.parse(strictRun.stdout);
      assert.equal(sarif.version, "2.1.0");
      assert.equal(sarif.runs[0].results[0].ruleId, "verify.any-escape");

      const initRes = await execCli(["init"], dir);
      assert.equal(initRes.code, 0);
      assert.ok(fs.existsSync(path.join(dir, ".verify-guard.json")));

      const rulesRes = await execCli(["rules"], dir);
      assert.equal(rulesRes.code, 0);
      assert.ok(rulesRes.stdout.includes("verify.deleted-test-file"));
    });
  });
});
