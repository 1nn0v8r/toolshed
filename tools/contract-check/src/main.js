// @ts-check
import fs from "node:fs";
import path from "node:path";
import {
  analyzeContractDiff,
  buildWorkingModel,
  evaluateContractModel,
  summarizeFindings,
} from "./analyzer.js";
import { parseArgs, VERSION } from "./config.js";
import {
  formatMarkdownReport,
  formatRoutesInventory,
  formatTextReport,
} from "./format.js";

/**
 * Print CLI usage instructions.
 * @returns {string}
 */
function getHelpText() {
  return `contract-check v${VERSION}
Catch API and schema contract drift between backend routes, frontend calls, and OpenAPI specs.

Usage:
  contract-check [check] [dir] [options]    Audit API contracts across the repository
  contract-check diff [options]             Compare against base ref or staged changes for breaking drift
  contract-check routes [dir] [options]     Print discovered backend routes, client calls, and OpenAPI ops
  contract-check init [dir]                 Write a starter .contract-check.json config file

Options:
  --path <dir>              Project directory to analyze (default: current directory)
  --base <ref>              Compare against git ref <ref> (activates diff mode)
  --staged                  Inspect staged git changes against HEAD (activates diff mode)
  --format <text|md|json>   Output format (default: text)
  --json                    Shortcut for --format json
  --md                      Shortcut for --format md
  --spec <file>             Explicit OpenAPI/Swagger JSON or YAML path (repeatable)
  --api-prefix <prefix>     API path prefix to check on client calls (repeatable)
  --base-url <url>          Strip matching base URL origin from client calls (repeatable)
  --ignore <glob>           Ignore matching relative file paths (repeatable)
  --ignore-route <glob>     Ignore matching route paths (repeatable)
  --ignore-rule <rule>      Suppress a rule (repeatable)
  --fail-on <rules>         Comma-separated failing rules, or "all" / "none"
  --strict                  Fail on spec-missing-route, undocumented-route, and payload-drift too
  --no-dead-routes          Skip info reports for unreferenced backend routes
  --config <path>           Path to .contract-check.json
  -h, --help                Show help
  -v, --version             Show version

Rules:
  broken-client-call        Frontend call points to missing backend route or OpenAPI path
  method-mismatch           Path exists, but HTTP method does not match
  spec-missing-route        OpenAPI spec defines endpoint missing from backend code
  undocumented-route        Backend route missing from OpenAPI spec
  payload-drift             Static request payload omits OpenAPI required field(s)
  dead-route                Backend route has no callers in the repository (info)
  breaking-contract-change  Removed route, method change, new required field, or removed response field

Exit codes:
  0  No failing rules triggered
  1  One or more failing rules triggered
  2  Invalid arguments or git/config error
`;
}

/**
 * Determine whether any finding triggers a configured `--fail-on` rule.
 * @param {import("./analyzer.js").Finding[]} findings
 * @param {string[]} failOn
 * @returns {boolean}
 */
function shouldFail(findings, failOn) {
  const failSet = new Set(failOn);
  return findings.some((f) => failSet.has(f.rule));
}

/**
 * Execute contract-check CLI with argv and optional output writers.
 * @param {string[]} argv
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void, cwd?: string }} [io]
 * @returns {Promise<number>}
 */
export async function run(argv, io = {}) {
  const stdout = io.stdout || ((s) => console.log(s));
  const stderr = io.stderr || ((s) => console.error(s));

  /** @type {import("./config.js").ContractCheckOptions} */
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
    if (options.command === "init") {
      const cfgFile = path.join(options.rootDir, ".contract-check.json");
      if (fs.existsSync(cfgFile)) {
        stderr(`.contract-check.json already exists at ${cfgFile}`);
        return 2;
      }
      const starter = {
        apiPrefixes: ["/api"],
        baseUrls: [],
        specs: [],
        ignoreFiles: [],
        ignoreRoutes: ["/health", "/healthz"],
        ignoreRules: [],
        clientWrappers: {},
        failOn: ["broken-client-call", "method-mismatch", "breaking-contract-change"],
      };
      fs.writeFileSync(cfgFile, JSON.stringify(starter, null, 2) + "\n", "utf8");
      stdout(`Created ${cfgFile}`);
      return 0;
    }

    if (options.command === "routes") {
      const model = buildWorkingModel(options);
      stdout(formatRoutesInventory(model, options.format));
      return 0;
    }

    if (options.command === "diff") {
      const diffRes = analyzeContractDiff(options);
      if (options.format === "json") {
        stdout(
          JSON.stringify(
            {
              ok: !shouldFail(diffRes.findings, options.failOn),
              mode: "diff",
              base: diffRes.baseRefLabel,
              changedFiles: diffRes.changedFiles,
              summary: summarizeFindings(diffRes.findings),
              inventory: {
                routes: diffRes.model.routes.length,
                calls: diffRes.model.calls.length,
                specs: diffRes.model.specs.length,
              },
              findings: diffRes.findings,
            },
            null,
            2
          )
        );
      } else if (options.format === "md") {
        stdout(formatMarkdownReport(diffRes));
      } else {
        stdout(formatTextReport(diffRes));
      }
      return shouldFail(diffRes.findings, options.failOn) ? 1 : 0;
    }

    const model = buildWorkingModel(options);
    const findings = evaluateContractModel(model, options);
    const report = { model, findings };

    if (options.format === "json") {
      stdout(
        JSON.stringify(
          {
            ok: !shouldFail(findings, options.failOn),
            mode: "check",
            summary: summarizeFindings(findings),
            inventory: {
              routes: model.routes.length,
              calls: model.calls.length,
              specs: model.specs.length,
            },
            findings,
          },
          null,
          2
        )
      );
    } else if (options.format === "md") {
      stdout(formatMarkdownReport(report));
    } else {
      stdout(formatTextReport(report));
    }

    return shouldFail(findings, options.failOn) ? 1 : 0;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 2;
  }
}
