// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { parseModule, maskSource } from "../src/parser.js";
import { parseArgs, globToRegExp } from "../src/config.js";
import { analyzeProject, computeBlastRadius } from "../src/graph.js";
import { run } from "../src/main.js";

/**
 * Create a temporary directory with files from a map.
 * @param {Record<string, string>} files
 * @returns {string}
 */
function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wire-check-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

/**
 * Run git command inside a temp directory.
 * @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, args) {
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("wire-check parser", () => {
  it("ignores imports/exports inside comments, strings, regexes, and templates", () => {
    const src = `
      // import { fake1 } from "./nope1.js";
      /*
         export const fake2 = 1;
         import { fake3 } from "./nope3.js";
      */
      const doc = "import { fake4 } from './nope4.js'";
      const re = /import ['"]from['"]/g;
      const tmpl = \`export function fake5() {}\`;
      const dyn = import(\`./plugins/\${name}.js\`);
      import { realA, type RealType, realB as aliasB } from "./real.js";
      export async function handleItem() {}
      export const { x, y: renamedY } = obj;
      export const [first, ...restItems] = arr;
    `;
    const parsed = parseModule(src);
    assert.equal(parsed.imports.length, 1);
    assert.equal(parsed.imports[0].specifier, "./real.js");
    assert.deepEqual(parsed.imports[0].names, ["realA", "RealType", "realB"]);
    assert.deepEqual(
      parsed.namedExports.map((e) => e.name),
      ["handleItem", "x", "renamedY", "first", "restItems"]
    );
  });

  it("preserves line numbers when masking multiline comments and strings", () => {
    const src = "/* line1\nline2\n*/\nimport { a } from './x.js';\n";
    const { masked, strings } = maskSource(src);
    assert.equal(strings[0].line, 4);
    assert.equal(masked.split("\n").length, src.split("\n").length);
  });

  it("parses re-exports, default imports, require, and mock calls", () => {
    const src = `
      import defVal, { namedOne } from "./a.js";
      import * as ns from "./b.js";
      export * from "./c.js";
      export { foo as bar, default as baz } from "./d.js";
      const cjs = require("./e.cjs");
      vi.mock("./f.js");
      export default function mainFn() {}
    `;
    const parsed = parseModule(src);
    assert.equal(parsed.hasDefault, true);
    assert.equal(parsed.reexports.length, 2);
    assert.equal(parsed.reexports[0].all, true);
    assert.deepEqual(parsed.reexports[1].items, [
      { local: "foo", exported: "bar" },
      { local: "default", exported: "baz" },
    ]);
    assert.equal(parsed.imports.find((i) => i.specifier === "./a.js")?.defaultImport, true);
    assert.equal(parsed.imports.find((i) => i.specifier === "./b.js")?.namespace, true);
    assert.equal(parsed.imports.find((i) => i.specifier === "./e.cjs")?.kind, "require");
    assert.equal(parsed.imports.find((i) => i.specifier === "./f.js")?.kind, "mock");
  });
});

describe("wire-check graph analysis", () => {
  it("detects broken imports, missing exports, test-only modules, orphans, unused exports, and cycles", () => {
    const dir = makeTempProject({
      "package.json": JSON.stringify({
        name: "sample-app",
        type: "module",
        bin: { app: "src/cli.js" },
      }),
      "src/cli.js": `#!/usr/bin/env node
import { greet, missingFn } from "./greet.js";
import "./missing-file.js";
import { a } from "./cycle-a.js";
console.log(greet(), a);
`,
      "src/greet.js": `
export function greet() { return "hi"; }
export function unusedHelper() { return 42; }
`,
      "src/cycle-a.js": `
import { b } from "./cycle-b.js";
export const a = b + 1;
`,
      "src/cycle-b.js": `
import { a } from "./cycle-a.js";
export const b = 1;
export function useA() { return a; }
`,
      "src/unwired.js": `
export function onlyTested() { return 99; }
`,
      "src/orphan.js": `
export function nobodyUsesMe() { return 0; }
`,
      "test/unwired.test.js": `
import { onlyTested } from "../src/unwired.js";
console.log(onlyTested());
`,
    });

    try {
      const opts = parseArgs(["scan", "--path", dir]);
      const res = analyzeProject(opts);
      const rules = res.findings.map((f) => `${f.rule}:${f.file}:${f.symbol || f.target || ""}`);

      assert.ok(rules.includes("broken-import:src/cli.js:./missing-file.js"));
      assert.ok(rules.includes("missing-export:src/cli.js:missingFn"));
      assert.ok(rules.includes("test-only-module:src/unwired.js:"));
      assert.ok(rules.includes("orphan-file:src/orphan.js:"));
      assert.ok(rules.includes("unused-export:src/greet.js:unusedHelper"));
      assert.ok(res.findings.some((f) => f.rule === "circular-import"));
      // `greet` is imported by cli.js -> must NOT be flagged as unused-export
      assert.ok(!rules.includes("unused-export:src/greet.js:greet"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports TypeScript ESM .js -> .ts mapping, tsconfig paths, #imports, barrel re-exports, and sibling .d.ts", () => {
    const dir = makeTempProject({
      "package.json": JSON.stringify({
        name: "@demo/ts-app",
        main: "dist/index.js",
        imports: {
          "#config": "./src/config.ts",
        },
      }),
      "tsconfig.json": `{
        // JSONC comment
        "compilerOptions": {
          "baseUrl": ".",
          "outDir": "dist",
          "rootDir": "src",
          "paths": {
            "@/*": ["src/*"]
          },
        },
      }`,
      "src/index.ts": `
import { loadCfg } from "#config";
import { helper, type ExtraType } from "@/barrel.js";
import type { CycleBType } from "./type-cycle-b.js";
export function main(x: CycleBType): ExtraType {
  return { val: loadCfg() + helper() + x.id };
}
`,
      "src/config.ts": `export function loadCfg() { return 1; }\n`,
      "src/barrel.js": `export { helper } from "./impl.js";\n`,
      "src/barrel.d.ts": `export interface ExtraType { val: number; }\n`,
      "src/impl.ts": `export function helper() { return 2; }\n`,
      "src/type-cycle-a.ts": `import type { CycleBType } from "./type-cycle-b.js";\nexport interface CycleAType { b?: CycleBType }\n`,
      "src/type-cycle-b.ts": `import type { CycleAType } from "./type-cycle-a.js";\nexport interface CycleBType { id: number; a?: CycleAType }\n`,
    });

    try {
      const opts = parseArgs(["scan", "--path", dir]);
      const res = analyzeProject(opts);
      assert.equal(res.findings.length, 0, JSON.stringify(res.findings, null, 2));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags broken package.json entrypoints when target is missing", () => {
    const dir = makeTempProject({
      "package.json": JSON.stringify({
        name: "broken-pkg",
        main: "src/does-not-exist.js",
        bin: { mybin: "bin/missing.js" },
      }),
      "src/index.js": `export const ok = 1;\n`,
    });

    try {
      const opts = parseArgs(["scan", "--path", dir]);
      const res = analyzeProject(opts);
      const brokenEntries = res.findings.filter((f) => f.rule === "broken-entrypoint");
      assert.equal(brokenEntries.length, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("wire-check diff and impact modes", () => {
  it("scopes diff findings to changed files and computes blast radius", async () => {
    const dir = makeTempProject({
      "package.json": JSON.stringify({ name: "git-app", main: "src/app.js" }),
      "src/app.js": `import { coreFn } from "./core.js";\nconsole.log(coreFn());\n`,
      "src/core.js": `export function coreFn() { return 1; }\n`,
      "src/legacy-orphan.js": `export const old = 1;\n`,
      "test/core.test.js": `import { coreFn } from "../src/core.js";\nconsole.log(coreFn());\n`,
    });

    try {
      git(dir, ["init", "-b", "main"]);
      git(dir, ["config", "user.email", "test@example.com"]);
      git(dir, ["config", "user.name", "Test"]);
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "init"]);

      git(dir, ["checkout", "-b", "feature"]);
      // Add an unwired new module and touch core.js
      fs.writeFileSync(
        path.join(dir, "src/core.js"),
        `export function coreFn() { return 2; }\nexport function newUnused() { return 3; }\n`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(dir, "src/new-feature.js"),
        `export function feature() { return 5; }\n`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(dir, "test/new-feature.test.js"),
        `import { feature } from "../src/new-feature.js";\nconsole.log(feature());\n`,
        "utf8"
      );
      git(dir, ["add", "."]);
      git(dir, ["commit", "-m", "feat"]);

      /** @type {string[]} */
      const out = [];
      const code = await run(["diff", "--base", "main", "--json", "--path", dir], {
        stdout: (s) => out.push(s),
      });
      assert.equal(code, 0);
      const report = JSON.parse(out.join("\n"));

      // Legacy orphan must NOT appear in diff-scoped findings
      assert.ok(
        !report.findings.some((/** @type {{ file: string }} */ f) => f.file === "src/legacy-orphan.js")
      );
      // New test-only-module and new unused-export MUST appear
      assert.ok(
        report.findings.some(
          (/** @type {{ rule: string, file: string }} */ f) =>
            f.rule === "test-only-module" && f.file === "src/new-feature.js"
        )
      );
      assert.ok(
        report.findings.some(
          (/** @type {{ rule: string, symbol?: string }} */ f) =>
            f.rule === "unused-export" && f.symbol === "newUnused"
        )
      );

      // Impact analysis on src/core.js
      const analysis = analyzeProject(parseArgs(["scan", "--path", dir]));
      const blast = computeBlastRadius(analysis, ["src/core.js"]);
      assert.deepEqual(blast.directDependents, ["src/app.js", "test/core.test.js"]);
      assert.deepEqual(blast.impactedEntrypoints, ["src/app.js"]);
      assert.deepEqual(blast.coveringTests, ["test/core.test.js"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("wire-check CLI and config", () => {
  it("supports .wirecheckrc.json, --strict exit 1, --format md, --help, --version", async () => {
    const dir = makeTempProject({
      "package.json": JSON.stringify({ name: "cfg-app", main: "src/index.js" }),
      ".wirecheckrc.json": JSON.stringify({
        ignoreExports: ["src/lib.js:keptForApi"],
      }),
      "src/index.js": `import { used } from "./lib.js";\nconsole.log(used());\n`,
      "src/lib.js": `export function used() { return 1; }\nexport function keptForApi() { return 2; }\nexport function deadFn() { return 3; }\n`,
    });

    try {
      /** @type {string[]} */
      const mdOut = [];
      const codeOk = await run(["scan", "--md", "--path", dir], {
        stdout: (s) => mdOut.push(s),
      });
      assert.equal(codeOk, 0);
      assert.ok(mdOut.join("\n").includes("## wire-check scan"));
      assert.ok(!mdOut.join("\n").includes("keptForApi"));
      assert.ok(mdOut.join("\n").includes("deadFn"));

      const strictCode = await run(["scan", "--strict", "--path", dir], {
        stdout: () => {},
      });
      assert.equal(strictCode, 1);

      /** @type {string[]} */
      const helpOut = [];
      assert.equal(await run(["--help"], { stdout: (s) => helpOut.push(s) }), 0);
      assert.ok(helpOut.join("\n").includes("wire-check"));

      /** @type {string[]} */
      const verOut = [];
      assert.equal(await run(["--version"], { stdout: (s) => verOut.push(s) }), 0);
      assert.equal(verOut[0], "0.1.0");

      const badCode = await run(["--unknown-flag"], { stderr: () => {} });
      assert.equal(badCode, 2);

      // Glob helper sanity check
      assert.equal(globToRegExp("src/**/*.ts").test("src/a/b.ts"), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("executes src/cli.js directly via node", () => {
    const cliPath = path.resolve(import.meta.dirname, "..", "src", "cli.js");
    const res = spawnSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), "0.1.0");
  });
});
