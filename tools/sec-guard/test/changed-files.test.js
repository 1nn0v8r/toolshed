// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

/**
 * Run the CLI in a throwaway git repository: `base` is committed on main, `later` is added to main
 * after the branch was cut, and `work` stays uncommitted on the branch.
 * @param {{ base: Record<string, string>, later?: Record<string, string>, work: Record<string, string>, stage?: boolean }} files
 * @param {string[]} args
 */
function runOnBranch(files, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "changed-files-"));
  /** @param {string[]} a */
  const git = (...a) => {
    const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  /** @param {Record<string, string>} set */
  const write = (set) => {
    for (const [rel, text] of Object.entries(set)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
  };
  try {
    git("init", "-q", "-b", "main");
    write(files.base);
    git("add", "-A");
    git("commit", "-qm", "base");
    git("branch", "work");
    if (files.later) {
      write(files.later);
      git("add", "-A");
      git("commit", "-qm", "later");
    }
    git("checkout", "-q", "work");
    write(files.work);
    if (files.stage) git("add", "-A");
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8" });
    return { code: r.status, out: r.stdout + r.stderr };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const BAD = 'import { exec } from "node:child_process";\nexport const run = (d) => exec(`ls ${d}`);\n';
const LATER = { "src/later.js": BAD };
for (const stage of [false, true]) {
  test(`--diff and --changed see ${stage ? "staged" : "new untracked"} files, and not newer work on main`, () => {
    for (const args of [["--diff", "main"], ["--changed"]]) {
      const r = runOnBranch({ base: { "src/a.js": "export const a = 1;\n" }, later: LATER, work: { "src/b.js": BAD }, stage }, args);
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /src\/b\.js/);
      assert.doesNotMatch(r.out, /later\.js/);
    }
  });
}

test("a database helper named exec is not a shell call, and bundles are skipped", () => {
  const bundle = "var a=1;" + "if(a){new Function(a)();}".repeat(400);
  const r = runOnBranch({ base: { "README.md": "x" }, work: {
    "src/db.js": "const exec = (conn, sql) => conn.run(sql);\nexport const go = (c, n) => exec(c, `SET x = ${n}`);\n",
    "dist2/out.js": bundle,
  } }, []);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Skipped 1 bundled/);
});
