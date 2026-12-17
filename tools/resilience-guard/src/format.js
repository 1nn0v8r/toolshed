// @ts-check
import { RULES } from "./rules.js";

/**
 * @param {import("./rules.js").Finding[]} findings
 * @returns {{ errors: number, warnings: number, total: number }}
 */
export function summarizeFindings(findings) {
  let errors = 0;
  let warnings = 0;
  for (const f of findings) {
    if (f.severity === "error") errors++;
    else warnings++;
  }
  return { errors, warnings, total: findings.length };
}

/**
 * Format findings for terminal output.
 * @param {import("./rules.js").Finding[]} findings
 * @param {{
 *   scannedFiles: number,
 *   skippedLarge: number,
 *   skippedGenerated: number,
 *   strict: boolean,
 *   quiet: boolean,
 *   modeLabel: string,
 * }} opts
 * @returns {string}
 */
export function formatHumanScan(findings, opts) {
  const counts = summarizeFindings(findings);
  const blocked = counts.errors > 0 || (opts.strict && counts.warnings > 0);
  if (opts.quiet && !blocked && counts.total === 0) {
    return "";
  }

  const lines = [];
  lines.push(`resilience-guard: scanned ${opts.scannedFiles} file(s) (${opts.modeLabel})`);
  if (opts.skippedLarge > 0) {
    lines.push(`Skipped ${opts.skippedLarge} file(s) exceeding maxFileSizeKB.`);
  }
  if (opts.skippedGenerated > 0) {
    lines.push(`Skipped ${opts.skippedGenerated} bundled or minified file(s).`);
  }

  if (findings.length === 0) {
    lines.push("");
    lines.push("No resilience hazards detected.");
    lines.push("Status: OK");
    return `${lines.join("\n")}\n`;
  }

  lines.push("");
  lines.push(`Findings (${findings.length}):`);
  for (const f of findings) {
    const tag = f.severity === "error" ? "[ERROR]" : "[WARN] ";
    lines.push(`  ${tag} ${f.ruleId} (${f.file}:${f.line}:${f.col}): ${f.message}`);
    if (f.snippet) {
      lines.push(`          ${f.snippet}`);
    }
    if (f.fix) {
      lines.push(`          Fix: ${f.fix}`);
    }
  }

  lines.push("");
  lines.push(`Summary: ${counts.errors} error(s), ${counts.warnings} warning(s)`);
  lines.push(`Status: ${blocked ? "FAILED" : "PASSED (warnings only)"}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Format findings as JSON.
 * @param {import("./rules.js").Finding[]} findings
 * @param {{
 *   scannedFiles: number,
 *   skippedLarge: number,
 *   skippedGenerated: number,
 *   strict: boolean,
 *   version: string,
 * }} opts
 * @returns {string}
 */
export function formatJsonScan(findings, opts) {
  const counts = summarizeFindings(findings);
  const ok = !(counts.errors > 0 || (opts.strict && counts.warnings > 0));
  return `${JSON.stringify(
    {
      tool: "resilience-guard",
      version: opts.version,
      ok,
      strict: opts.strict,
      scannedFiles: opts.scannedFiles,
      skippedLarge: opts.skippedLarge,
      skippedGenerated: opts.skippedGenerated,
      summary: counts,
      findings,
    },
    null,
    2,
  )}\n`;
}

/**
 * Format findings as Markdown suitable for PR comments.
 * @param {import("./rules.js").Finding[]} findings
 * @param {{ scannedFiles: number, strict: boolean }} opts
 * @returns {string}
 */
export function formatMarkdownScan(findings, opts) {
  const counts = summarizeFindings(findings);
  const blocked = counts.errors > 0 || (opts.strict && counts.warnings > 0);
  const lines = [];
  lines.push("## resilience-guard report");
  lines.push("");
  lines.push(
    `- **Status:** ${blocked ? "FAILED" : "OK"} (${counts.errors} error(s), ${counts.warnings} warning(s) across ${opts.scannedFiles} file(s))`,
  );
  if (findings.length === 0) {
    lines.push("");
    lines.push("No resilience hazards detected.");
    return `${lines.join("\n")}\n`;
  }
  lines.push("");
  lines.push("| Severity | Rule | Location | Message |");
  lines.push("|---|---|---|---|");
  for (const f of findings) {
    const msg = f.message.replace(/\|/g, "\\|");
    lines.push(`| \`${f.severity}\` | \`${f.ruleId}\` | \`${f.file}:${f.line}:${f.col}\` | ${msg} |`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Format findings as SARIF 2.1.0 JSON for GitHub Code Scanning.
 * @param {import("./rules.js").Finding[]} findings
 * @param {{ version: string }} opts
 * @returns {string}
 */
export function formatSarifScan(findings, opts) {
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "resilience-guard",
            version: opts.version,
            informationUri: "https://github.com/1nn0v8r/toolshed/tree/main/tools/resilience-guard",
            rules: RULES.map((r) => ({
              id: r.id,
              name: r.title,
              shortDescription: { text: r.title },
              fullDescription: { text: r.description },
              help: { text: r.fix },
              defaultConfiguration: {
                level: r.defaultSeverity === "error" ? "error" : "warning",
              },
            })),
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.severity === "error" ? "error" : "warning",
          message: { text: `${f.message}${f.fix ? ` Fix: ${f.fix}` : ""}` },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.file },
                region: {
                  startLine: f.line,
                  startColumn: f.col,
                },
              },
            },
          ],
        })),
      },
    ],
  };
  return `${JSON.stringify(sarif, null, 2)}\n`;
}

/**
 * Format built-in rules list.
 * @param {{
 *   rulesConfig: Record<string, "error" | "warn" | "off">,
 *   ignoreRules: string[],
 *   json: boolean,
 * }} opts
 * @returns {string}
 */
export function formatRulesList(opts) {
  const ignored = new Set(opts.ignoreRules);
  const enriched = RULES.map((r) => {
    const override = opts.rulesConfig[r.id];
    const effective = ignored.has(r.id) ? "off" : override ?? r.defaultSeverity;
    return {
      ...r,
      effectiveSeverity: effective,
      enabled: effective !== "off",
    };
  });

  if (opts.json) {
    return `${JSON.stringify({ rules: enriched }, null, 2)}\n`;
  }

  const lines = ["resilience-guard built-in rules:", ""];
  for (const r of enriched) {
    const status = r.enabled ? r.effectiveSeverity.toUpperCase().padEnd(5) : "OFF  ";
    lines.push(`  [${status}] ${r.id.padEnd(36)} (${r.category}) - ${r.title}`);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}
