// @ts-check
import { parseArgs, VERSION } from "./config.js";
import {
  formatImpactMarkdown,
  formatImpactText,
  formatMarkdownReport,
  formatTextReport,
} from "./format.js";
import {
  analyzeProject,
  computeBlastRadius,
  getGitChangedFiles,
  scopeFindingsToDiff,
  summarizeFindings,
} from "./graph.js";

/**
 * Print CLI usage instructions.
 * @returns {string}
 */
function getHelpText() {
  return `wire-check v${VERSION}
Audit internal imports, missing exports, orphan files, test-only modules, and diff blast radius.

Usage:
  wire-check [scan] [dir] [options]        Scan the full repository module graph
  wire-check diff [options]                Scope findings to changed files and show blast radius
  wire-check impact <file|dir...> [opts]   Inspect dependents, entrypoints, and covering tests

Options:
  --path <dir>              Project directory to analyze (default: current directory)
  --base <ref>              Compare current branch against <ref> (diff mode)
  --staged                  Inspect staged git changes (diff mode)
  --format <text|md|json>   Output format (default: text)
  --json                    Shortcut for --format json
  --md                      Shortcut for --format md
  --ignore <glob>           Ignore matching relative paths (repeatable)
  --entry <glob>            Mark matching files as production entrypoints (repeatable)
  --test <glob>             Mark matching files as test roots (repeatable)
  --ignore-export <pat>     Skip unused-export checks for file or file:symbol (repeatable)
  --ignore-rule <rule>      Suppress a rule (repeatable)
  --fail-on <rules>         Comma-separated rules that fail with exit 1, or "all" / "none"
  --strict                  Fail on all rules (broken-import, missing-export, orphan-file, etc.)
  --no-cycles               Skip circular import detection
  --no-unused-exports       Skip unused export detection
  -h, --help                Show help
  -v, --version             Show version

Rules:
  broken-import             Relative, #subpath, tsconfig alias, or workspace import missing target
  missing-export            Named or default import missing from target module exports
  broken-entrypoint         package.json main/bin/exports pointing to missing file
  test-only-module          Source module imported by tests but unreachable from prod entrypoints
  orphan-file               Source file unreachable from both production entrypoints and tests
  unused-export             Exported symbol never imported anywhere in the project
  circular-import           Runtime import cycle between modules

Exit codes:
  0  No failing rules triggered
  1  One or more failing rules triggered
  2  Invalid arguments or git/config error
`;
}

/**
 * Check whether findings trigger any configured `--fail-on` rule.
 * @param {import("./graph.js").Finding[]} findings
 * @param {string[]} failOn
 * @returns {boolean}
 */
function shouldFail(findings, failOn) {
  const failSet = new Set(failOn);
  return findings.some((f) => failSet.has(f.rule));
}

/**
 * Execute wire-check CLI with argv and optional output writers.
 * @param {string[]} argv
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void, cwd?: string }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const stdout = io.stdout || ((s) => console.log(s));
  const stderr = io.stderr || ((s) => console.error(s));

  /** @type {import("./config.js").WireCheckOptions} */
  let options;
  try {
    options = parseArgs(argv, io.cwd);
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (options.help) {
    stdout(getHelpText());
    return 0;
  }
  if (options.version) {
    stdout(VERSION);
    return 0;
  }

  try {
    const analysis = analyzeProject(options);
    const meta = {
      totalFiles: analysis.totalFiles,
      prodEntrypoints: analysis.prodEntrypoints.length,
      testEntrypoints: analysis.testEntrypoints.length,
    };

    if (options.command === "impact") {
      if (options.targets.length === 0) {
        stderr("wire-check impact requires at least one target file or directory.");
        return 2;
      }
      const blast = computeBlastRadius(analysis, options.targets);
      if (blast.targetFiles.length === 0) {
        stderr(`No matching code files found for: ${options.targets.join(", ")}`);
        return 2;
      }
      if (options.format === "json") {
        stdout(JSON.stringify({ ok: true, command: "impact", ...blast }, null, 2));
      } else if (options.format === "md") {
        stdout(formatImpactMarkdown(blast));
      } else {
        stdout(formatImpactText(blast));
      }
      return 0;
    }

    if (options.command === "diff") {
      const diffInfo = getGitChangedFiles(options.rootDir, {
        base: options.base,
        staged: options.staged,
      });
      const scopedFindings = scopeFindingsToDiff(
        analysis,
        diffInfo.changed,
        diffInfo.deleted
      );
      const changedList = [...diffInfo.changed].filter((f) =>
        analysis.forwardDeps.has(f)
      );
      const blast = computeBlastRadius(analysis, changedList);
      const summary = summarizeFindings(scopedFindings);
      const failed = shouldFail(scopedFindings, options.failOn);

      if (options.format === "json") {
        stdout(
          JSON.stringify(
            {
              ok: !failed,
              command: "diff",
              range: diffInfo.rangeLabel,
              changedFiles: [...diffInfo.changed].sort(),
              deletedFiles: [...diffInfo.deleted].sort(),
              summary,
              findings: scopedFindings,
              blastRadius: blast,
            },
            null,
            2
          )
        );
      } else if (options.format === "md") {
        stdout(
          formatMarkdownReport(scopedFindings, "diff", meta, {
            rangeLabel: diffInfo.rangeLabel,
            blast,
          })
        );
      } else {
        stdout(
          formatTextReport(scopedFindings, "diff", meta, {
            rangeLabel: diffInfo.rangeLabel,
            blast,
          })
        );
      }
      return failed ? 1 : 0;
    }

    // Default: `scan`
    const summary = analysis.summary;
    const failed = shouldFail(analysis.findings, options.failOn);

    if (options.format === "json") {
      stdout(
        JSON.stringify(
          {
            ok: !failed,
            command: "scan",
            rootDir: analysis.rootDir,
            totalFiles: analysis.totalFiles,
            prodEntrypoints: analysis.prodEntrypoints,
            testEntrypoints: analysis.testEntrypoints,
            summary,
            findings: analysis.findings,
          },
          null,
          2
        )
      );
    } else if (options.format === "md") {
      stdout(formatMarkdownReport(analysis.findings, "scan", meta));
    } else {
      stdout(formatTextReport(analysis.findings, "scan", meta));
    }

    return failed ? 1 : 0;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }
}
