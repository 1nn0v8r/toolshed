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

test("--base main finds a copy in a file that is not committed yet", () => {
  /** @param {string} n */
  const fn = (n) => `export function ${n}(items, rate) {\n  let sum = 0;\n  for (const item of items) {\n    if (item.active && item.price > 0) {\n      sum += item.price * item.qty;\n    }\n  }\n  const tax = sum * rate;\n  const fee = sum > 100 ? 0 : 5;\n  return Math.round((sum + tax + fee) * 100) / 100;\n}\n`;
  const r = runOnBranch({ base: { "src/a.js": fn("one") }, work: { "src/b.js": fn("two") } }, ["check", "--base", "main"]);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /src\/b\.js/);
});
