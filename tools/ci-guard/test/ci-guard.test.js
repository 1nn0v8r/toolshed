// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG } from "../src/config.js";
import { scanWorkflowText } from "../src/rules.js";
import { parseWorkflowYaml } from "../src/yaml.js";
import { run } from "../src/main.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, "..", "src", "cli.js");
const VALID_SHA = "11bd71901bbe5b1630ceea73d27597364c9af683";

/**
 * Helper to invoke `run()` and capture stdout/stderr.
 * @param {string[]} args
 * @param {string} cwd
 */
async function execCli(args, cwd) {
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
 * Create a temporary repo with `.github/workflows`.
 */
function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-guard-test-"));
  fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  return dir;
}

describe("yaml parser", () => {
  it("parses folded scalars, flow arrays, block scripts with exact line numbers, and comments", () => {
    const yaml = [
      "name: test",
      "on: [push, pull_request]",
      "permissions: { contents: read }",
      "concurrency:",
      "  group: ${{ github.workflow }}-${{ github.ref }}",
      "  cancel-in-progress: true",
      "jobs:",
      "  build:",
      "    runs-on: [self-hosted, linux]",
      "    if: >-",
      "      github.event_name != 'pull_request' ||",
      "      github.event.pull_request.head.repo.full_name == github.repository",
      "    timeout-minutes: 10",
      "    steps:",
      `      - uses: actions/checkout@${VALID_SHA} # v4`,
      "      - name: Run script",
      "        run: |",
      "          echo ok # not a suppression",
      '          echo "${{ github.event.pull_request.title }}"',
    ].join("\n");

    const { root } = parseWorkflowYaml(yaml);
    const jobs = root.entries.get("jobs")?.value;
    assert.equal(jobs?.kind, "map");
    const build = jobs?.kind === "map" ? jobs.entries.get("build")?.value : undefined;
    assert.equal(build?.kind, "map");
    if (build?.kind === "map") {
      const steps = build.entries.get("steps")?.value;
      assert.equal(steps?.kind, "seq");
      if (steps?.kind === "seq") {
        const second = steps.items[1];
        assert.equal(second.kind, "map");
        if (second.kind === "map") {
          const runScalar = second.entries.get("run")?.value;
          assert.equal(runScalar?.kind, "scalar");
          if (runScalar?.kind === "scalar") {
            assert.equal(runScalar.blockLines?.[1].line, 19);
          }
        }
      }
    }

    // Also verify the whole workflow triggers only script-injection at line 19
    const findings = scanWorkflowText(".github/workflows/ci.yml", yaml, DEFAULT_CONFIG);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].ruleId, "ci.script-injection");
    assert.equal(findings[0].line, 19);
  });
});

describe("ci-guard security & reliability rules", () => {
  it("detects ci.pwn-request for checkout of PR head and gh pr checkout under pull_request_target", () => {
    const yml = [
      "on: pull_request_target",
      "permissions:",
      "  contents: read",
      "concurrency:",
      "  group: pr-${{ github.ref }}",
      "  cancel-in-progress: true",
      "jobs:",
      "  preview:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      `      - uses: actions/checkout@${VALID_SHA}`,
      "        with:",
      "          ref: ${{ github.event.pull_request.head.sha }}",
      "      - run: gh pr checkout ${{ github.event.pull_request.number }}",
    ].join("\n");

    const findings = scanWorkflowText(".github/workflows/pr.yml", yml, DEFAULT_CONFIG);
    const pwn = findings.filter((f) => f.ruleId === "ci.pwn-request");
    assert.equal(pwn.length, 2);
    assert.equal(pwn[0].line, 14);
    assert.equal(pwn[1].line, 15);
  });

  it("does not flag pull_request checkout or base checkout on pull_request_target", () => {
    const yml = [
      "on: pull_request_target",
      "permissions:",
      "  contents: read",
      "concurrency:",
      "  group: pr-${{ github.ref }}",
      "  cancel-in-progress: true",
      "jobs:",
      "  label:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 5",
      "    steps:",
      `      - uses: actions/checkout@${VALID_SHA}`,
    ].join("\n");

    const findings = scanWorkflowText(".github/workflows/label.yml", yml, DEFAULT_CONFIG);
    assert.equal(findings.length, 0);
  });

  it("detects ci.script-injection in run: and actions/github-script, while allowing env: binding", () => {
    const yml = [
      "on: pull_request",
      "permissions:",
      "  contents: read",
      "concurrency:",
      "  group: ci-${{ github.ref }}",
      "  cancel-in-progress: true",
      "jobs:",
      "  check:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      "      - name: Safe env binding",
      "        env:",
      "          PR_TITLE: ${{ github.event.pull_request.title }}",
      "        run: echo \"$PR_TITLE\" ${{ github.event.pull_request.number }}",
      "      - name: Unsafe run",
      "        run: echo '${{ github.head_ref }}'",
      "      - name: Unsafe github-script",
      `        uses: actions/github-script@${VALID_SHA}`,
      "        with:",
      "          script: |",
      "            const body = `${{ github.event.comment.body }}`;",
    ].join("\n");

    const findings = scanWorkflowText(".github/workflows/check.yml", yml, DEFAULT_CONFIG);
    const inj = findings.filter((f) => f.ruleId === "ci.script-injection");
    assert.equal(inj.length, 2);
    assert.equal(inj[0].line, 17);
    assert.equal(inj[1].line, 22);
  });

  it("detects ci.secrets-in-if on jobs and steps", () => {
    const yml = [
      "on: workflow_dispatch",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  deploy:",
      "    if: secrets.DEPLOY_TOKEN != ''",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      "      - if: ${{ secrets.SIGN_KEY != '' }}",
      "        run: echo sign",
    ].join("\n");

    const findings = scanWorkflowText(".github/workflows/deploy.yml", yml, DEFAULT_CONFIG);
    const sec = findings.filter((f) => f.ruleId === "ci.secrets-in-if");
    assert.equal(sec.length, 2);
    assert.equal(sec[0].line, 6);
    assert.equal(sec[1].line, 10);
  });

  it("detects ci.insecure-commands via env and ::set-env / ::add-path", () => {
    const yml = [
      "on: push",
      "permissions:",
      "  contents: read",
      "concurrency:",
      "  group: ci-${{ github.ref }}",
      "  cancel-in-progress: true",
      "env:",
      "  ACTIONS_ALLOW_UNSECURE_COMMANDS: true",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      "      - run: |",
      "          echo \"::set-env name=FOO::bar\"",
      "          echo \"::add-path::/usr/local/bin\"",
    ].join("\n");

    const findings = scanWorkflowText(".github/workflows/ci.yml", yml, DEFAULT_CONFIG);
    const ins = findings.filter((f) => f.ruleId === "ci.insecure-commands");
    assert.equal(ins.length, 3);
  });

  it("detects ci.self-hosted-pr unless guarded against forks", () => {
    const unsafe = [
      "on: pull_request",
      "permissions:",
      "  contents: read",
      "concurrency:",
      "  group: ci-${{ github.ref }}",
      "  cancel-in-progress: true",
      "jobs:",
      "  test:",
      "    runs-on: [self-hosted, linux]",
      "    timeout-minutes: 15",
      "    steps:",
      "      - run: npm test",
    ].join("\n");

    const safe = unsafe.replace(
      "    runs-on: [self-hosted, linux]",
      "    if: github.event.pull_request.head.repo.full_name == github.repository\n    runs-on: [self-hosted, linux]",
    );

    const unsafeFindings = scanWorkflowText(".github/workflows/sh.yml", unsafe, DEFAULT_CONFIG);
    assert.equal(unsafeFindings.filter((f) => f.ruleId === "ci.self-hosted-pr").length, 1);

    const safeFindings = scanWorkflowText(".github/workflows/sh.yml", safe, DEFAULT_CONFIG);
    assert.equal(safeFindings.filter((f) => f.ruleId === "ci.self-hosted-pr").length, 0);
  });

  it("detects ci.broad-permissions and ci.missing-permissions", () => {
    const writeAll = [
      "on: push",
      "permissions: write-all",
      "concurrency:",
      "  group: ci-${{ github.ref }}",
      "  cancel-in-progress: true",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      "      - run: echo ok",
    ].join("\n");

    const f1 = scanWorkflowText(".github/workflows/w.yml", writeAll, DEFAULT_CONFIG);
    assert.equal(f1.filter((f) => f.ruleId === "ci.broad-permissions").length, 1);

    const missingPerm = writeAll.replace("permissions: write-all\n", "");
    const f2 = scanWorkflowText(".github/workflows/m.yml", missingPerm, DEFAULT_CONFIG);
    assert.equal(f2.filter((f) => f.ruleId === "ci.missing-permissions").length, 1);
  });

  it("distinguishes ci.mutable-branch-ref (error) from ci.unpinned-action (warn) and respects trustedOwners", () => {
    const yml = [
      "on: workflow_dispatch",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  reusable:",
      "    uses: org/repo/.github/workflows/shared.yml@main",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - uses: thirdparty/tool@master",
      "      - uses: docker://alpine:latest",
      "      - uses: docker://node:20-alpine",
      `      - uses: actions/setup-node@${VALID_SHA}`,
      "      - uses: ./local-action",
    ].join("\n");

    const fAll = scanWorkflowText(".github/workflows/deps.yml", yml, DEFAULT_CONFIG);
    assert.equal(fAll.filter((f) => f.ruleId === "ci.mutable-branch-ref").length, 3);
    assert.equal(fAll.filter((f) => f.ruleId === "ci.unpinned-action").length, 2);

    const fTrusted = scanWorkflowText(".github/workflows/deps.yml", yml, {
      ...DEFAULT_CONFIG,
      trustedOwners: ["actions"],
    });
    assert.equal(fTrusted.filter((f) => f.ruleId === "ci.unpinned-action").length, 1);
  });

  it("detects ci.piped-shell-install, ci.missing-timeout, and ci.missing-concurrency", () => {
    const yml = [
      "on: pull_request",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  lint:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: curl -fsSL https://example.com/install.sh | bash",
    ].join("\n");

    const findings = scanWorkflowText(".github/workflows/lint.yml", yml, DEFAULT_CONFIG);
    const ids = new Set(findings.map((f) => f.ruleId));
    assert.ok(ids.has("ci.piped-shell-install"));
    assert.ok(ids.has("ci.missing-timeout"));
    assert.ok(ids.has("ci.missing-concurrency"));
  });

  it("does not trigger ci.missing-concurrency on tag-only release workflows", () => {
    const yml = [
      "on:",
      "  push:",
      "    tags:",
      '      - "v*"',
      "permissions:",
      "  contents: write",
      "jobs:",
      "  release:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 20",
      "    steps:",
      "      - run: echo release",
    ].join("\n");

    const findings = scanWorkflowText(".github/workflows/release.yml", yml, DEFAULT_CONFIG);
    assert.equal(findings.length, 0);
  });

  it("scans composite actions (.github/actions/*/action.yml) without workflow-only false positives", () => {
    const actionYml = [
      "name: Composite setup",
      "runs:",
      '  using: "composite"',
      "  steps:",
      "    - uses: thirdparty/setup@main",
      "      shell: bash",
    ].join("\n");

    const findings = scanWorkflowText(".github/actions/setup/action.yml", actionYml, DEFAULT_CONFIG);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].ruleId, "ci.mutable-branch-ref");
  });

  it("supports inline ci-guard-ignore suppressions on same or preceding line", () => {
    const yml = [
      "on: workflow_dispatch",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 10",
      "    steps:",
      "      # ci-guard-ignore ci.unpinned-action",
      "      - uses: actions/checkout@v4",
      "      - run: curl -fsSL https://example.com/a.sh | sh # ci-guard-ignore ci.piped-shell-install",
    ].join("\n");

    const findings = scanWorkflowText(".github/workflows/sup.yml", yml, DEFAULT_CONFIG);
    assert.equal(findings.length, 0);
  });
});

describe("ci-guard CLI & output formats", () => {
  it("supports init, rules, --json, --md, --sarif, --strict, and --quiet", async () => {
    const dir = makeTempRepo();
    try {
      const wfPath = path.join(dir, ".github", "workflows", "ci.yml");
      fs.writeFileSync(
        wfPath,
        [
          "on: pull_request",
          "permissions:",
          "  contents: read",
          "concurrency:",
          "  group: ci-${{ github.ref }}",
          "  cancel-in-progress: true",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    timeout-minutes: 10",
          "    steps:",
          "      - uses: actions/checkout@v4",
        ].join("\n"),
        "utf8",
      );

      // init
      const init1 = await execCli(["init"], dir);
      assert.equal(init1.code, 0);
      assert.ok(fs.existsSync(path.join(dir, ".ci-guard.json")));

      const init2 = await execCli(["init"], dir);
      assert.equal(init2.code, 2);

      // rules
      const rulesRes = await execCli(["rules", "--json"], dir);
      assert.equal(rulesRes.code, 0);
      const rulesJson = JSON.parse(rulesRes.stdout);
      assert.equal(rulesJson.length, 12);

      // non-strict exits 0 on warning-only
      const jsonRes = await execCli(["--json"], dir);
      assert.equal(jsonRes.code, 0);
      const report = JSON.parse(jsonRes.stdout);
      assert.equal(report.ok, true);
      assert.equal(report.summary.warnings, 1);

      // --strict exits 1 on warning-only
      const strictRes = await execCli(["--strict", "--md"], dir);
      assert.equal(strictRes.code, 1);
      assert.ok(strictRes.stdout.includes("## ci-guard scan (FAILED)"));

      // --sarif emits valid SARIF 2.1.0
      const sarifRes = await execCli(["--sarif"], dir);
      assert.equal(sarifRes.code, 0);
      const sarif = JSON.parse(sarifRes.stdout);
      assert.equal(sarif.version, "2.1.0");
      assert.equal(sarif.runs[0].results.length, 1);
      assert.equal(sarif.runs[0].results[0].ruleId, "ci.unpinned-action");

      // --quiet suppresses output when status is OK
      const quietRes = await execCli(["--quiet"], dir);
      assert.equal(quietRes.code, 0);
      assert.equal(quietRes.stdout, "");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports --staged and --changed in a git repository", async () => {
    const dir = makeTempRepo();
    try {
      /** @param {string[]} args */
      const git = (args) => {
        const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
        assert.equal(res.status, 0, res.stderr || res.stdout);
      };
      git(["init"]);
      git(["config", "user.email", "test@example.com"]);
      git(["config", "user.name", "Test User"]);

      const wfPath = path.join(dir, ".github", "workflows", "bad.yml");
      fs.writeFileSync(
        wfPath,
        [
          "on: pull_request_target",
          "permissions: write-all",
          "jobs:",
          "  pwn:",
          "    runs-on: ubuntu-latest",
          "    timeout-minutes: 10",
          "    steps:",
          `      - uses: actions/checkout@${VALID_SHA}`,
          "        with:",
          "          ref: ${{ github.head_ref }}",
        ].join("\n"),
        "utf8",
      );

      // Untracked file caught by --changed
      const changed = await execCli(["--changed", "--json"], dir);
      assert.equal(changed.code, 1);
      assert.equal(JSON.parse(changed.stdout).scannedFiles, 1);

      // Not staged yet
      const stagedBefore = await execCli(["--staged", "--json"], dir);
      assert.equal(stagedBefore.code, 0);
      assert.equal(JSON.parse(stagedBefore.stdout).scannedFiles, 0);

      // Staged file caught by --staged
      git(["add", ".github/workflows/bad.yml"]);
      const stagedAfter = await execCli(["--staged", "--json"], dir);
      assert.equal(stagedAfter.code, 1);
      assert.equal(JSON.parse(stagedAfter.stdout).scannedFiles, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("executes cleanly via cli.js subprocess (--help and --version)", () => {
    const help = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes("ci-guard"));

    const ver = spawnSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
    assert.equal(ver.status, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });
});
