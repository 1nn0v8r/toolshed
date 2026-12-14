// @ts-check
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeLog } from "../src/analyze.js";
import { formatText } from "../src/report.js";

test("a GitHub Actions log reports the failed test and its reason, not passing tests that mention errors", () => {
  const at = "tests / windows / Node 20\tRun tests\t2026-12-13T19:28:14.9619265Z ";
  const raw = [
    "# Subtest: exit code 2 when the address is missing",
    "ok 29 - exit code 2 when the address is missing",
    "\u2714 reports ENOENT for a missing file (2ms)",
    "# Subtest: hardened mode",
    "not ok 52 - hardened mode",
    "  ---",
    "  error: \"EBUSY: resource busy or locked\"",
    "  ...",
    "##[error]Process completed with exit code 1.",
  ].map((l) => at + l).join("\n");
  const out = formatText(analyzeLog(raw));
  assert.match(out, /\[ERROR\] L5: not ok 52 - hardened mode/);
  assert.match(out, /EBUSY: resource busy/);
  assert.doesNotMatch(out, /\[ERROR\] L[123]:/);
  assert.doesNotMatch(out, /tests \/ windows/);
});
