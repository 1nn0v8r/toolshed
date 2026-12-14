// @ts-check
import { RULES } from "./rules.js";

/**
 * @typedef {import("./rules.js").Finding} Finding
 */

/**
 * Summarize static findings counts.
 * @param {Finding[]} findings
 * @returns {{ total: number, errors: number, warnings: number }}
 */
export function summarizeFindings(findings) {
  let errors = 0;
  let warnings = 0;
  for (const f of findings) {
    if (f.severity === "error") errors += 1;
    else warnings += 1;
  }
  return { total: findings.length, errors, warnings };
}

/**
 * Format scan findings for terminal output.
 * @param {Finding[]} findings
 * @param {{
 *   scannedFiles: number,
 *   skippedLarge?: string[],
 *   strict?: boolean,
 *   quiet?: boolean,
 *   modeLabel?: string,
 * }} meta
 * @returns {string}
 */
export function formatHumanScan(findings, meta) {
  const counts = summarizeFindings(findings);
  const blocked = counts.errors > 0 || (Boolean(meta.strict) && counts.warnings > 0);
  if (meta.quiet && !blocked) return "";

  const lines = [];
  const mode = meta.modeLabel ? ` (${meta.modeLabel})` : "";
  lines.push(`ci-guard: scanned ${meta.scannedFiles} workflow file(s)${mode}`);

  if (meta.skippedLarge && meta.skippedLarge.length > 0) {
    lines.push(`Skipped ${meta.skippedLarge.length} oversized file(s) (> maxFileSizeKB).`);
  }

  if (findings.length > 0) {
    lines.push("");
    lines.push(`Findings (${findings.length}):`);
    for (const f of findings) {
      const tag = f.severity === "error" ? "[ERROR]" : "[WARN] ";
      lines.push(`  ${tag} ${f.ruleId} (${f.file}:${f.line}:${f.column}): ${f.message}`);
      if (f.snippet) {
        lines.push(`          ${f.snippet}`);
      }
      lines.push(`          Fix: ${f.fix}`);
    }
  }

  lines.push("");
  lines.push(`Summary: ${counts.errors} error(s), ${counts.warnings} warning(s)`);
  lines.push(`Status: ${blocked ? "FAILED" : "OK"}`);
  return lines.join("\n") + "\n";
}

/**
 * Format scan report as JSON.
 * @param {Finding[]} findings
 * @param {{
 *   scannedFiles: number,
 *   skippedLarge?: string[],
 *   strict?: boolean,
 *   version: string,
 * }} meta
 * @returns {string}
 */
export function formatJsonScan(findings, meta) {
  const summary = summarizeFindings(findings);
  const ok = summary.errors === 0 && (!meta.strict || summary.warnings === 0);
  return (
    JSON.stringify(
      {
        tool: "ci-guard",
        version: meta.version,
        ok,
        strict: Boolean(meta.strict),
        scannedFiles: meta.scannedFiles,
        skippedLarge: meta.skippedLarge ?? [],
        summary,
        findings,
      },
      null,
      2,
    ) + "\n"
  );
}

/**
 * Format scan report as compact Markdown for PR comments or AI context.
 * @param {Finding[]} findings
 * @param {{
 *   scannedFiles: number,
 *   strict?: boolean,
 * }} meta
 * @returns {string}
 */
export function formatMarkdownScan(findings, meta) {
  const summary = summarizeFindings(findings);
  const blocked = summary.errors > 0 || (Boolean(meta.strict) && summary.warnings > 0);
  const lines = [
    `## ci-guard scan (${blocked ? "FAILED" : "OK"})`,
    "",
    `- **Workflow files scanned:** ${meta.scannedFiles}`,
    `- **Findings:** ${summary.errors} error(s), ${summary.warnings} warning(s)`,
  ];

  if (findings.length > 0) {
    lines.push("", "| Severity | Rule | Location | Message |", "|---|---|---|---|");
    for (const f of findings) {
      const msg = f.message.replace(/\|/g, "\\|");
      lines.push(`| ${f.severity} | \`${f.ruleId}\` | \`${f.file}:${f.line}\` | ${msg} |`);
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Format scan report as SARIF 2.1.0.
 * @param {Finding[]} findings
 * @param {{ version: string }} meta
 * @returns {string}
 */
export function formatSarifScan(findings, meta) {
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "ci-guard",
            version: meta.version,
            informationUri: "https://github.com/1nn0v8r/toolshed/tree/main/tools/ci-guard",
            rules: RULES.map((r) => ({
              id: r.id,
              shortDescription: { text: r.title },
              fullDescription: { text: r.description },
              help: { text: r.fix },
              defaultConfiguration: {
                level: r.severity === "error" ? "error" : "warning",
              },
            })),
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === "error" ? "error" : "warning",
          message: { text: `${f.message} Fix: ${f.fix}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: {
                  startLine: f.line,
                  startColumn: f.column,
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
 * Format the built-in rule list for terminal or JSON output.
 * @param {{ ignoreRules: string[], json?: boolean }} opts
 * @returns {string}
 */
export function formatRulesList(opts) {
  const ignored = new Set(opts.ignoreRules);
  if (opts.json) {
    return (
      JSON.stringify(
        RULES.map((r) => ({
          ...r,
          enabled: !ignored.has(r.id),
        })),
        null,
        2,
      ) + "\n"
    );
  }

  const lines = ["ci-guard built-in rules:", ""];
  for (const r of RULES) {
    const state = ignored.has(r.id) ? "disabled" : "enabled";
    lines.push(`  ${r.id.padEnd(24)} [${r.severity.padEnd(5)}] (${state})  ${r.title}`);
  }
  lines.push("");
  return lines.join("\n") + "\n";
}
