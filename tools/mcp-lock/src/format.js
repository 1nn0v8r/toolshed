// @ts-check

/**
 * @typedef {import("./lockfile.js").Finding} Finding
 * @typedef {import("./lockfile.js").Lockfile} Lockfile
 *
 * @typedef {{
 *   name: string,
 *   transport: "stdio" | "remote" | "json",
 *   status: "locked" | "verified" | "drifted" | "added" | "removed" | "skipped" | "failed" | "static-ok",
 *   tools: number,
 *   prompts: number,
 *   resources: number,
 *   snapshotSha256?: string,
 *   error?: string,
 * }} ServerReportRow
 *
 * @typedef {{
 *   command: string,
 *   sourceLabel: string,
 *   lockfilePath: string,
 *   servers: ServerReportRow[],
 *   findings: Finding[],
 *   summary: {
 *     errors: number,
 *     warnings: number,
 *     info: number,
 *   },
 *   ok: boolean,
 *   dryRun?: boolean,
 * }} LockReport
 */

/**
 * Summarize finding counts.
 * @param {Finding[]} findings
 * @returns {{ errors: number, warnings: number, info: number }}
 */
export function summarizeFindings(findings) {
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const f of findings) {
    if (f.severity === "error") errors++;
    else if (f.severity === "warn") warnings++;
    else info++;
  }
  return { errors, warnings, info };
}

/**
 * Format a report for terminal output.
 * @param {LockReport} report
 * @param {{ verbose?: boolean }} [opts]
 * @returns {string}
 */
export function formatTextReport(report, opts = {}) {
  const lines = [];
  const dryTag = report.dryRun ? " [dry-run]" : "";
  lines.push(`mcp-lock (${report.command})${dryTag}: ${report.sourceLabel} -> ${report.lockfilePath}`);
  lines.push("");

  if (report.servers.length > 0) {
    lines.push("Servers:");
    lines.push("  status      tools  prompts  resources  hash          server");
    for (const row of report.servers) {
      const hash = row.snapshotSha256 ? row.snapshotSha256.slice(0, 12) : "-";
      lines.push(
        `  ${row.status.padEnd(10)}  ${String(row.tools).padStart(5)}  ${String(row.prompts).padStart(7)}  ${String(row.resources).padStart(9)}  ${hash.padEnd(12)}  ${row.name}`,
      );
    }
    lines.push("");
  }

  const visibleFindings = opts.verbose
    ? report.findings
    : report.findings.filter((f) => f.severity !== "info");

  if (visibleFindings.length > 0) {
    lines.push(`Findings (${visibleFindings.length}):`);
    for (const f of visibleFindings) {
      const tag = f.severity === "error" ? "[ERROR]" : f.severity === "warn" ? "[WARN] " : "[INFO] ";
      const target = f.subject ? `${f.server}/${f.subject}` : f.server;
      lines.push(`  ${tag} ${f.ruleId} (${target}): ${f.message}`);
      if (f.detail) {
        lines.push(`          ${f.detail}`);
      }
    }
    lines.push("");
  }

  const hiddenInfo = opts.verbose ? 0 : report.summary.info;
  const hiddenNote = hiddenInfo > 0 ? ` (${hiddenInfo} info hidden; pass --verbose to show)` : "";
  lines.push(
    `Summary: ${report.summary.errors} errors, ${report.summary.warnings} warnings, ${report.summary.info} info${hiddenNote}`,
  );
  lines.push(`Status: ${report.ok ? "OK" : "FAILED"}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Format lockfile status summary.
 * @param {{
 *   lockfilePath: string,
 *   lockfile: Lockfile,
 *   configLabel: string | null,
 *   configServers: string[],
 *   findings: Finding[],
 * }} data
 * @returns {string}
 */
export function formatStatusReport(data) {
  const lines = [];
  const serverNames = Object.keys(data.lockfile.servers).sort();
  lines.push(`mcp-lock (status): ${data.lockfilePath}`);
  lines.push(`Generated: ${data.lockfile.generatedAt}`);
  if (data.configLabel) {
    lines.push(`Config:    ${data.configLabel} (${data.configServers.length} active server(s))`);
  }
  lines.push("");

  if (serverNames.length === 0) {
    lines.push("No servers recorded in lockfile.");
  } else {
    lines.push("Locked servers:");
    lines.push("  transport  tools  prompts  resources  hash          server");
    for (const name of serverNames) {
      const srv = data.lockfile.servers[name];
      const toolCount = Object.keys(srv.tools ?? {}).length;
      const promptCount = Object.keys(srv.prompts ?? {}).length;
      const resCount = Object.keys(srv.resources ?? {}).length;
      const hash = srv.snapshotSha256 ? srv.snapshotSha256.slice(0, 12) : "-";
      lines.push(
        `  ${srv.config.transport.padEnd(9)}  ${String(toolCount).padStart(5)}  ${String(promptCount).padStart(7)}  ${String(resCount).padStart(9)}  ${hash.padEnd(12)}  ${name}`,
      );
    }
  }

  if (data.findings.length > 0) {
    lines.push("");
    lines.push(`Notes (${data.findings.length}):`);
    for (const f of data.findings) {
      const tag = f.severity === "error" ? "[ERROR]" : f.severity === "warn" ? "[WARN] " : "[INFO] ";
      lines.push(`  ${tag} ${f.ruleId} (${f.server}): ${f.message}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
