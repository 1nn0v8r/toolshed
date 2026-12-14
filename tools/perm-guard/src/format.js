// @ts-check

/** @typedef {import("./rules.js").Finding} Finding */

/**
 * @typedef {Object} ScannedFileSummary
 * @property {string} harness
 * @property {string} scope
 * @property {string} file
 * @property {number} errors
 * @property {number} warnings
 * @property {number} info
 * @property {"PASS" | "WARN" | "FAIL"} status
 */

/**
 * @typedef {Object} AuditReport
 * @property {string} version
 * @property {ScannedFileSummary[]} files
 * @property {Finding[]} findings
 * @property {{ files: number, errors: number, warnings: number, info: number, status: "PASS" | "WARN" | "FAIL" }} summary
 */

/**
 * Format an audit report as human-readable terminal text.
 * @param {AuditReport} report
 * @param {boolean} verbose
 * @returns {string}
 */
export function formatTextReport(report, verbose) {
  const lines = [];
  if (report.files.length === 0) {
    lines.push("perm-guard: no AI harness permission, hook, or MCP config files found.");
    lines.push("Tip: pass --user to inspect ~/.claude, ~/.cursor, ~/.codex, and ~/.gemini, or run `perm-guard init` to generate a hardened baseline.");
    return lines.join("\n") + "\n";
  }

  lines.push(`perm-guard: audited ${report.files.length} config file(s)`);
  lines.push("");
  lines.push("Configs:");
  lines.push("  status  err  warn  info  harness    scope    file");
  for (const f of report.files) {
    lines.push(
      `  ${f.status.padEnd(6)}  ${String(f.errors).padStart(3)}  ${String(f.warnings).padStart(4)}  ${String(f.info).padStart(4)}  ${f.harness.padEnd(9)}  ${f.scope.padEnd(7)}  ${f.file}`
    );
  }

  const visible = verbose
    ? report.findings
    : report.findings.filter((item) => item.severity !== "info");

  if (visible.length > 0) {
    lines.push("");
    lines.push(`Findings (${visible.length}):`);
    for (const item of visible) {
      const tag = item.severity === "error" ? "[ERROR]" : item.severity === "warn" ? "[WARN] " : "[INFO] ";
      const loc = item.location ? ` (${item.file} -> ${item.location})` : ` (${item.file})`;
      lines.push(`  ${tag} ${item.ruleId}${loc}: ${item.message}`);
      if (item.remediation) {
        lines.push(`          Fix: ${item.remediation}`);
      }
    }
  }

  const hiddenInfo = verbose ? 0 : report.summary.info;
  const infoNote = hiddenInfo > 0 ? ` (${hiddenInfo} info hidden; pass --verbose to show)` : "";
  lines.push("");
  lines.push(`Summary: ${report.summary.errors} errors, ${report.summary.warnings} warnings, ${report.summary.info} info${infoNote}`);
  lines.push(`Status: ${report.summary.status}`);
  return lines.join("\n") + "\n";
}

/**
 * Format an audit report as SARIF 2.1.0 JSON for CI code scanning.
 * @param {AuditReport} report
 * @returns {string}
 */
export function formatSarifReport(report) {
  /** @type {Map<string, { id: string, shortDescription: { text: string } }>} */
  const rulesMap = new Map();
  for (const f of report.findings) {
    if (!rulesMap.has(f.ruleId)) {
      rulesMap.set(f.ruleId, {
        id: f.ruleId,
        shortDescription: { text: f.remediation || f.message },
      });
    }
  }

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "perm-guard",
            version: report.version,
            rules: Array.from(rulesMap.values()),
          },
        },
        results: report.findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === "error" ? "error" : f.severity === "warn" ? "warning" : "note",
          message: {
            text: f.remediation ? `${f.message} Fix: ${f.remediation}` : f.message,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: {
                  uri: f.file.replace(/\\/g, "/"),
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
