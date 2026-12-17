// @ts-check
import { RULES } from "./validator.js";

/**
 * @typedef {import('./validator.js').ProbeReport} ProbeReport
 * @typedef {import('./validator.js').Finding} Finding
 */

/**
 * Format probe report as plain ASCII terminal text.
 * @param {ProbeReport} report
 * @param {{ quiet?: boolean, verbose?: boolean }} [opts]
 * @returns {string}
 */
export function formatHumanReport(report, opts = {}) {
  const quiet = Boolean(opts.quiet);
  const verbose = Boolean(opts.verbose);
  const lines = [];

  lines.push(`mcp-probe: ${report.source}`);
  lines.push("");

  for (const srv of report.servers) {
    const statusLabel = srv.ok ? "PASS" : "FAIL";
    const infoName = srv.serverInfo?.name
      ? `${srv.serverInfo.name}${srv.serverInfo.version ? `@${srv.serverInfo.version}` : ""}`
      : "unknown";
    const timing = srv.handshakeMs !== null ? `${srv.handshakeMs}ms` : "n/a";
    const proto = srv.protocolVersion ?? "n/a";

    lines.push(
      `Server: ${srv.name} [${statusLabel}] (${srv.transport}, handshake=${timing}, proto=${proto}, server=${infoName})`
    );
    lines.push(
      `  Capabilities: tools=${srv.toolCount}, resources=${srv.resourceCount}, prompts=${srv.promptCount}`
    );
    if (srv.transport === "stdio") {
      lines.push(
        `  Wire: stdoutPollution=${srv.wire.stdoutPollutionCount}, lspFraming=${srv.wire.lspFramingCount}, notificationReplies=${srv.wire.notificationReplyCount}, stderrLines=${srv.wire.stderrLineCount}`
      );
    }

    if (srv.checks.length > 0) {
      lines.push(`  Smoke checks (${srv.checks.length}):`);
      for (const chk of srv.checks) {
        const tag = chk.ok ? "[PASS]" : "[FAIL]";
        lines.push(`    ${tag} ${chk.name} (${chk.durationMs}ms) - ${chk.summary}`);
        if (!chk.ok && chk.failureReason) {
          lines.push(`           Reason: ${chk.failureReason}`);
        }
      }
    }

    const visibleFindings = srv.findings.filter((f) => {
      if (quiet) return f.severity === "error";
      if (!verbose && f.severity === "info") return false;
      return true;
    });

    if (visibleFindings.length > 0) {
      lines.push(`  Findings (${visibleFindings.length}):`);
      for (const f of visibleFindings) {
        const sev = f.severity.toUpperCase().padEnd(5);
        const subj = f.subject ? ` (${f.subject})` : "";
        lines.push(`    [${sev}] ${f.ruleId}${subj}: ${f.message}`);
        if (f.fix && f.severity !== "info") {
          lines.push(`            Fix: ${f.fix}`);
        }
      }
    }

    lines.push("");
  }

  lines.push(
    `Summary: ${report.counts.error} error(s), ${report.counts.warn} warning(s), ${report.counts.info} info`
  );
  lines.push(`Status: ${report.ok ? "PASSED" : "FAILED"}${report.strict ? " (strict)" : ""}`);
  return lines.join("\n") + "\n";
}

/**
 * Format probe report as GitHub-flavored Markdown.
 * @param {ProbeReport} report
 * @returns {string}
 */
export function formatMarkdownReport(report) {
  const lines = [];
  lines.push(`## mcp-probe report (${report.ok ? "PASSED" : "FAILED"})`);
  lines.push("");
  lines.push(`- **Source:** \`${report.source}\``);
  lines.push(
    `- **Findings:** ${report.counts.error} error(s), ${report.counts.warn} warning(s), ${report.counts.info} info`
  );
  lines.push("");
  lines.push("| Server | Transport | Status | Handshake | Tools | Resources | Prompts | Wire Pollution |");
  lines.push("|---|---|---|---|---|---|---|---|");

  for (const srv of report.servers) {
    const status = srv.ok ? "PASS" : "FAIL";
    const ms = srv.handshakeMs !== null ? `${srv.handshakeMs}ms` : "n/a";
    const pollution =
      srv.wire.stdoutPollutionCount + srv.wire.lspFramingCount + srv.wire.notificationReplyCount;
    lines.push(
      `| \`${srv.name}\` | ${srv.transport} | ${status} | ${ms} | ${srv.toolCount} | ${srv.resourceCount} | ${srv.promptCount} | ${pollution} |`
    );
  }

  const allChecks = report.servers.flatMap((s) => s.checks.map((c) => ({ server: s.name, ...c })));
  if (allChecks.length > 0) {
    lines.push("");
    lines.push("### Smoke checks");
    lines.push("");
    lines.push("| Server | Check | Status | Duration | Details |");
    lines.push("|---|---|---|---|---|");
    for (const c of allChecks) {
      const detail = (c.failureReason || c.summary).replace(/\|/g, "\\|");
      lines.push(
        `| \`${c.server}\` | ${c.name.replace(/\|/g, "\\|")} | ${c.ok ? "PASS" : "FAIL"} | ${c.durationMs}ms | ${detail} |`
      );
    }
  }

  const nonInfo = report.findings.filter((f) => f.severity !== "info");
  if (nonInfo.length > 0) {
    lines.push("");
    lines.push("### Findings");
    lines.push("");
    for (const f of nonInfo) {
      const subj = f.subject ? ` (\`${f.subject}\`)` : "";
      lines.push(`- **[${f.severity.toUpperCase()}]** \`${f.ruleId}\` on \`${f.server}\`${subj}: ${f.message}`);
    }
  }

  lines.push("");
  return lines.join("\n");
}

/**
 * Format list of available lint rules.
 * @returns {string}
 */
export function formatRulesList() {
  const lines = ["mcp-probe rules:", ""];
  for (const [id, meta] of Object.entries(RULES)) {
    lines.push(`  ${id.padEnd(30)} [${meta.severity.toUpperCase().padEnd(5)}] ${meta.title}`);
  }
  lines.push("");
  return lines.join("\n");
}
