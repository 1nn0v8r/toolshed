// @ts-check
import { RULES } from "./rules.js";

/**
 * @typedef {import("./rules.js").Finding} Finding
 */

/**
 * Summarize findings counts.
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
 *   skippedGenerated?: number,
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
  lines.push(`sec-guard: scanned ${meta.scannedFiles} source file(s)${mode}`);

  if (meta.skippedLarge && meta.skippedLarge.length > 0) {
    lines.push(`Skipped ${meta.skippedLarge.length} oversized file(s) (> maxFileSizeKB).`);
  }
  if (meta.skippedGenerated) {
    lines.push(`Skipped ${meta.skippedGenerated} bundled or minified file(s).`);
  }

  if (findings.length > 0) {
    lines.push("");
    lines.push(`Findings (${findings.length}):`);
    for (const f of findings) {
      const tag = f.severity === "error" ? "[ERROR]" : "[WARN] ";
      lines.push(`  ${tag} ${f.ruleId} [${f.cwe}] (${f.file}:${f.line}:${f.column}): ${f.message}`);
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
 *   skippedGenerated?: number,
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
        tool: "sec-guard",
        version: meta.version,
        ok,
        strict: Boolean(meta.strict),
        scannedFiles: meta.scannedFiles,
        skippedLarge: meta.skippedLarge ?? [],
        skippedGenerated: meta.skippedGenerated ?? 0,
        summary,
        findings,
      },
      null,
      2
    ) + "\n"
  );
}

/**
 * Format scan report as compact Markdown for PR comments or AI review.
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
    `## sec-guard security scan (${blocked ? "FAILED" : "OK"})`,
    "",
    `- **Source files scanned:** ${meta.scannedFiles}`,
    `- **Findings:** ${summary.errors} error(s), ${summary.warnings} warning(s)`,
  ];

  if (findings.length > 0) {
    lines.push("", "| Severity | Rule | CWE | Location | Message |", "|---|---|---|---|---|");
    for (const f of findings) {
      const msg = f.message.replace(/\|/g, "\\|");
      lines.push(`| ${f.severity} | \`${f.ruleId}\` | ${f.cwe} | \`${f.file}:${f.line}\` | ${msg} |`);
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Format scan report as SARIF 2.1.0 for GitHub Code Scanning.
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
            name: "sec-guard",
            version: meta.version,
            informationUri: "https://github.com/1nn0v8r/toolshed/tree/main/tools/sec-guard",
            rules: RULES.map((r) => ({
              id: r.id,
              shortDescription: { text: r.title },
              fullDescription: { text: r.description },
              properties: { tags: ["security", r.cwe] },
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
 * Format list of built-in rules and their active status.
 * @param {Set<string>} ignoredRules
 * @returns {string}
 */
export function formatRulesList(ignoredRules) {
  const lines = ["sec-guard built-in security rules:", ""];
  for (const r of RULES) {
    const state = ignoredRules.has(r.id) ? "disabled" : r.severity;
    lines.push(`  ${r.id.padEnd(30)} ${r.cwe.padEnd(8)} [${state}] ${r.title}`);
    lines.push(`    ${r.description} (languages: ${r.languages.join(", ")})`);
  }
  return lines.join("\n") + "\n";
}
