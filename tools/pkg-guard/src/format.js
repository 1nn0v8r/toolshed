// @ts-check
import { RULES } from "./rules.js";

/**
 * @typedef {import("./rules.js").Finding} Finding
 */

/**
 * Summarize findings by severity.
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
 * Format findings for human terminal output.
 * @param {Finding[]} findings
 * @param {{
 *   scannedFiles: number,
 *   checkedPackages: number,
 *   skippedLarge?: string[],
 *   strict?: boolean,
 *   quiet?: boolean,
 *   verifiedOnline?: boolean,
 *   modeLabel?: string,
 * }} meta
 * @returns {string}
 */
export function formatHuman(findings, meta) {
  const counts = summarizeFindings(findings);
  const blocked = counts.errors > 0 || (Boolean(meta.strict) && counts.warnings > 0);
  if (meta.quiet && !blocked) return "";

  const lines = [];
  const mode = meta.modeLabel ? ` (${meta.modeLabel})` : "";
  const verifyTag = meta.verifiedOnline ? "online registry + static" : "offline static";
  lines.push(
    `pkg-guard: checked ${meta.checkedPackages} package(s) across ${meta.scannedFiles} file(s)${mode} [${verifyTag}]`,
  );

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
 * Format findings as machine-readable JSON.
 * @param {Finding[]} findings
 * @param {{
 *   scannedFiles: number,
 *   checkedPackages: number,
 *   skippedLarge?: string[],
 *   strict?: boolean,
 *   verifiedOnline?: boolean,
 *   modeLabel?: string,
 *   version: string,
 * }} meta
 * @returns {string}
 */
export function formatJson(findings, meta) {
  const summary = summarizeFindings(findings);
  const ok = summary.errors === 0 && (!meta.strict || summary.warnings === 0);
  return (
    JSON.stringify(
      {
        tool: "pkg-guard",
        version: meta.version,
        ok,
        strict: Boolean(meta.strict),
        verifiedOnline: Boolean(meta.verifiedOnline),
        mode: meta.modeLabel ?? "scan",
        scannedFiles: meta.scannedFiles,
        checkedPackages: meta.checkedPackages,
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
 * Format findings as Markdown suitable for PR review comments.
 * @param {Finding[]} findings
 * @param {{
 *   scannedFiles: number,
 *   checkedPackages: number,
 *   strict?: boolean,
 *   verifiedOnline?: boolean,
 * }} meta
 * @returns {string}
 */
export function formatMarkdown(findings, meta) {
  const summary = summarizeFindings(findings);
  const blocked = summary.errors > 0 || (Boolean(meta.strict) && summary.warnings > 0);
  const lines = [
    `## pkg-guard Report`,
    "",
    `- **Status:** ${blocked ? "FAILED" : "OK"}`,
    `- **Scope:** ${meta.checkedPackages} package(s) across ${meta.scannedFiles} file(s)`,
    `- **Verification:** ${meta.verifiedOnline ? "Online registry + static" : "Offline static"}`,
    `- **Summary:** ${summary.errors} error(s), ${summary.warnings} warning(s)`,
  ];

  if (findings.length > 0) {
    lines.push("");
    lines.push("| Severity | Rule | Ecosystem | Package | Location | Message |");
    lines.push("|---|---|---|---|---|---|");
    for (const f of findings) {
      const msg = f.message.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
      const pkg = f.package.replace(/\|/g, "\\|");
      lines.push(
        `| ${f.severity} | \`${f.ruleId}\` | ${f.ecosystem} | \`${pkg}\` | \`${f.file}:${f.line}\` | ${msg} |`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Format findings as SARIF 2.1.0 for GitHub Code Scanning.
 * @param {Finding[]} findings
 * @param {string} version
 * @returns {string}
 */
export function formatSarif(findings, version) {
  const rules = Object.entries(RULES).map(([id, def]) => ({
    id,
    shortDescription: { text: def.description },
    defaultConfiguration: { level: def.severity === "error" ? "error" : "warning" },
  }));

  const results = findings.map((f) => ({
    ruleId: f.ruleId,
    level: f.severity === "error" ? "error" : "warning",
    message: { text: `${f.message} Fix: ${f.fix}` },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri: f.file.replace(/\\/g, "/") },
          region: { startLine: f.line, startColumn: f.column },
        },
      },
    ],
  }));

  return (
    JSON.stringify(
      {
        $schema: "https://json.schemastore.org/sarif-2.1.0.json",
        version: "2.1.0",
        runs: [
          {
            tool: {
              driver: {
                name: "pkg-guard",
                version,
                rules,
              },
            },
            results,
          },
        ],
      },
      null,
      2,
    ) + "\n"
  );
}
