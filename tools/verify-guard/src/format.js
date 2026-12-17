// @ts-check
import { RULES } from "./rules.js";

/**
 * Summarize finding counts and pass/fail status.
 * @param {import("./rules.js").Finding[]} findings
 * @param {boolean} strict
 */
export function summarizeFindings(findings, strict) {
  let errors = 0;
  let warnings = 0;
  for (const f of findings) {
    if (f.severity === "error") errors++;
    else warnings++;
  }
  const failed = errors > 0 || (strict && warnings > 0);
  return {
    errors,
    warnings,
    total: findings.length,
    status: failed ? "FAILED" : "OK",
    exitCode: failed ? 1 : 0,
  };
}

/**
 * Format scan result for human terminal output.
 * @param {{
 *   mode: string,
 *   diffRef?: string,
 *   filesScanned: number,
 *   skippedGenerated: number,
 *   findings: import("./rules.js").Finding[],
 * }} result
 * @param {boolean} strict
 * @param {{ color?: boolean }} [opts]
 * @returns {string}
 */
export function formatHumanScan(result, strict, opts = {}) {
  const useColor = Boolean(opts.color);
  const c = {
    reset: useColor ? "\x1b[0m" : "",
    bold: useColor ? "\x1b[1m" : "",
    dim: useColor ? "\x1b[2m" : "",
    red: useColor ? "\x1b[31m" : "",
    yellow: useColor ? "\x1b[33m" : "",
    green: useColor ? "\x1b[32m" : "",
    cyan: useColor ? "\x1b[36m" : "",
  };

  const summary = summarizeFindings(result.findings, strict);
  const scopeLabel =
    result.mode === "diff"
      ? `diff vs ${result.diffRef || "main"}`
      : result.mode === "staged"
        ? "staged diff"
        : result.mode === "changed"
          ? "working tree diff"
          : result.mode === "paths"
            ? "targeted paths"
            : "repo scan";

  const lines = [
    `${c.bold}verify-guard${c.reset}: scanned ${result.filesScanned} file(s) (${scopeLabel})${result.skippedGenerated ? `, skipped ${result.skippedGenerated} bundled or minified` : ""}`,
  ];

  if (result.findings.length === 0) {
    lines.push(`${c.green}Status: OK (0 verification theater issues found)${c.reset}`);
    return lines.join("\n") + "\n";
  }

  lines.push("");
  lines.push(`Findings (${result.findings.length}):`);
  for (const f of result.findings) {
    const badge =
      f.severity === "error"
        ? `${c.red}[ERROR]${c.reset}`
        : `${c.yellow}[WARN] ${c.reset}`;
    lines.push(
      `  ${badge} ${c.cyan}${f.ruleId}${c.reset} (${f.file}:${f.line}:${f.col}): ${f.message}`,
    );
    if (f.snippet) {
      lines.push(`          ${c.dim}${f.snippet}${c.reset}`);
    }
    if (f.fix) {
      lines.push(`          Fix: ${f.fix}`);
    }
  }

  lines.push("");
  lines.push(`Summary: ${summary.errors} error(s), ${summary.warnings} warning(s)`);
  const statusColor = summary.status === "FAILED" ? c.red : c.green;
  lines.push(`${statusColor}Status: ${summary.status}${c.reset}`);
  return lines.join("\n") + "\n";
}

/**
 * Format scan result as JSON.
 * @param {{
 *   mode: string,
 *   diffRef?: string,
 *   filesScanned: number,
 *   skippedGenerated: number,
 *   findings: import("./rules.js").Finding[],
 * }} result
 * @param {boolean} strict
 * @param {string} version
 * @returns {string}
 */
export function formatJsonScan(result, strict, version) {
  const summary = summarizeFindings(result.findings, strict);
  return (
    JSON.stringify(
      {
        tool: "verify-guard",
        version,
        mode: result.mode,
        ...(result.diffRef ? { diffRef: result.diffRef } : {}),
        filesScanned: result.filesScanned,
        skippedGenerated: result.skippedGenerated,
        strict,
        summary,
        findings: result.findings,
      },
      null,
      2,
    ) + "\n"
  );
}

/**
 * Format scan result as Markdown for PR comments or agent summaries.
 * @param {{
 *   mode: string,
 *   diffRef?: string,
 *   filesScanned: number,
 *   skippedGenerated: number,
 *   findings: import("./rules.js").Finding[],
 * }} result
 * @param {boolean} strict
 * @returns {string}
 */
export function formatMarkdownScan(result, strict) {
  const summary = summarizeFindings(result.findings, strict);
  const lines = [
    `## verify-guard (${summary.status})`,
    "",
    `- **Files scanned:** ${result.filesScanned}`,
    `- **Errors:** ${summary.errors}`,
    `- **Warnings:** ${summary.warnings}`,
  ];

  if (result.findings.length === 0) {
    lines.push("", "No verification theater issues found.");
    return lines.join("\n") + "\n";
  }

  lines.push("", "| Severity | Rule | Location | Message |", "|---|---|---|---|");
  for (const f of result.findings) {
    const loc = `\`${f.file}:${f.line}:${f.col}\``;
    const msg = f.message.replace(/\|/g, "\\|");
    lines.push(`| ${f.severity.toUpperCase()} | \`${f.ruleId}\` | ${loc} | ${msg} |`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Format scan result as SARIF 2.1.0 JSON.
 * @param {{
 *   findings: import("./rules.js").Finding[],
 * }} result
 * @param {string} version
 * @returns {string}
 */
export function formatSarifScan(result, version) {
  const sarif = {
    $schema: "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "verify-guard",
            version,
            informationUri: "https://github.com/1nn0v8r/toolshed/tree/main/tools/verify-guard",
            rules: RULES.map((r) => ({
              id: r.id,
              name: r.id,
              shortDescription: { text: r.description },
              help: { text: r.fix },
              defaultConfiguration: {
                level: r.defaultSeverity === "error" ? "error" : "warning",
              },
            })),
          },
        },
        results: result.findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === "error" ? "error" : "warning",
          message: { text: f.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: {
                  startLine: f.line,
                  startColumn: f.col,
                  ...(f.endLine ? { endLine: f.endLine } : {}),
                },
              },
            },
          ],
        })),
      },
    ],
  };
  return JSON.stringify(sarif, null, 2) + "\n";
}

/**
 * Format list of built-in rules and their effective severity.
 * @param {import("./config.js").VerifyGuardConfig} config
 * @returns {string}
 */
export function formatRulesList(config) {
  const ignored = new Set(config.ignoreRules.map((r) => r.toLowerCase()));
  const lines = ["verify-guard built-in rules:", ""];
  for (const r of RULES) {
    const override = config.rules[r.id] ?? config.rules[r.id.toLowerCase()];
    const status = ignored.has(r.id.toLowerCase()) || override === "off"
      ? "off"
      : (override ?? r.defaultSeverity);
    lines.push(`  ${r.id.padEnd(28)} [${status.toUpperCase().padEnd(5)}] (${r.category}) ${r.description}`);
  }
  lines.push("");
  return lines.join("\n");
}
