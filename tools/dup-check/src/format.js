// @ts-check

/** Text output lists the largest clones first and stops here, so a big repo stays readable. */
const MAX_TEXT_CLONES = 30;

/**
 * @typedef {import("./detector.js").CloneFinding} CloneFinding
 * @typedef {import("./detector.js").DetectionReport} DetectionReport
 * @typedef {import("./config.js").DupCheckConfig} DupCheckConfig
 */

export const RULES = [
  {
    id: "DUP001",
    name: "exact-clone",
    shortDescription: "Exact duplicated code block",
    help: "Identical token sequences repeated modulo comments and whitespace. Extract a shared helper.",
  },
  {
    id: "DUP002",
    name: "structural-clone",
    shortDescription: "Structural code clone with renamed identifiers or literals",
    help: "Same control flow and syntax with renamed variables or changed constants. Parameterize and reuse.",
  },
  {
    id: "DUP003",
    name: "near-clone-function",
    shortDescription: "Near-clone function / AI micro-reinvention",
    help: "Functions sharing high n-gram structural similarity despite minor edits. Consolidate into one helper.",
  },
];

/**
 * Summarize clone counts and threshold evaluation.
 * @param {DetectionReport} report
 * @param {{ strict?: boolean, failOnDup?: boolean, maxClones?: number | null, maxDuplicationPct?: number | null }} opts
 * @returns {{ total: number, errors: number, warnings: number, blocked: boolean, reasons: string[] }}
 */
export function evaluateReport(report, opts) {
  let errors = 0;
  let warnings = 0;
  for (const c of report.clones) {
    if (c.severity === "error") errors += 1;
    else warnings += 1;
  }

  /** @type {string[]} */
  const reasons = [];
  if (errors > 0) reasons.push(`${errors} error-severity clone(s)`);
  if (opts.strict && warnings > 0) reasons.push(`${warnings} warning(s) under --strict`);
  if (opts.failOnDup && report.clones.length > 0 && errors === 0 && !opts.strict) {
    reasons.push(`${report.clones.length} clone(s) under --fail-on-dup`);
  }
  if (
    typeof opts.maxClones === "number" &&
    report.clones.length > opts.maxClones
  ) {
    reasons.push(`clones ${report.clones.length} > maxClones ${opts.maxClones}`);
  }
  if (
    typeof opts.maxDuplicationPct === "number" &&
    report.duplicationPct > opts.maxDuplicationPct
  ) {
    reasons.push(`duplication ${report.duplicationPct}% > maxDuplicationPct ${opts.maxDuplicationPct}%`);
  }

  return {
    total: report.clones.length,
    errors,
    warnings,
    blocked: reasons.length > 0,
    reasons,
  };
}

/**
 * Format clone location with optional enclosing symbol.
 * @param {{ file: string, startLine: number, endLine: number, symbol: string | null }} loc
 * @returns {string}
 */
function formatLoc(loc) {
  const sym = loc.symbol ? ` (${loc.symbol})` : "";
  return `${loc.file}:${loc.startLine}-${loc.endLine}${sym}`;
}

/**
 * Format report for human terminal output.
 * @param {DetectionReport} report
 * @param {{ strict?: boolean, failOnDup?: boolean, maxClones?: number | null, maxDuplicationPct?: number | null, quiet?: boolean }} opts
 * @returns {string}
 */
export function formatHuman(report, opts) {
  const evalRes = evaluateReport(report, opts);
  if (opts.quiet && !evalRes.blocked) return "";

  const lines = [];
  lines.push(
    `dup-check: scanned ${report.scannedFiles} file(s), ${report.totalLines} lines (~${report.totalTokens} tokens) [${report.modeLabel}]`,
  );
  if (report.ignoredFiles > 0) {
    lines.push(`Ignored ${report.ignoredFiles} file(s) via dup-check-ignore-file.`);
  }
  if (report.skippedLarge.length > 0) {
    lines.push(`Skipped ${report.skippedLarge.length} oversized file(s) (> maxFileSizeKB).`);
  }
  if (report.skippedGenerated > 0) {
    lines.push(`Skipped ${report.skippedGenerated} bundled or minified file(s).`);
  }

  if (report.clones.length > 0) {
    lines.push("");
    lines.push(`Clones (${report.clones.length}):`);
    for (const c of report.clones.slice(0, MAX_TEXT_CLONES)) {
      const tag = c.severity === "error" ? "[ERROR]" : "[WARN] ";
      const pct =
        c.ruleId === "DUP002"
          ? `${c.similarityPct}% structural, ${c.exactSimilarityPct}% exact`
          : `${c.similarityPct}% match`;
      lines.push(
        `  ${tag} ${c.ruleId} (${c.lines} lines, ${c.tokens} tokens, ~${c.approxContextTokens} ctx tokens, ${pct})`,
      );
      lines.push(`          A: ${formatLoc(c.a)}`);
      lines.push(`          B: ${formatLoc(c.b)}`);
      if (c.snippet) lines.push(`          > ${c.snippet}`);
      lines.push(`          Fix: ${c.fix}`);
    }
    if (report.clones.length > MAX_TEXT_CLONES) {
      lines.push(`  ${report.clones.length - MAX_TEXT_CLONES} smaller clone(s) not shown. Use --json for the full list.`);
    }
  }

  if (report.hotspots.length > 0) {
    lines.push("");
    lines.push("Top duplication hotspots:");
    for (const h of report.hotspots.slice(0, 5)) {
      lines.push(
        `  ${h.file}: ${h.duplicatedLines}/${h.totalLines} lines (${h.duplicationPct}%, ${h.cloneCount} clone(s))`,
      );
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${evalRes.total} clone(s) (${evalRes.errors} error, ${evalRes.warnings} warn) | Duplication: ${report.duplicatedLines}/${report.totalLines} lines (${report.duplicationPct}%) | Wasted context: ~${report.wastedContextTokens} tokens`,
  );
  lines.push(
    `Status: ${evalRes.blocked ? `FAILED (${evalRes.reasons.join("; ")})` : "OK"}`,
  );
  return lines.join("\n") + "\n";
}

/**
 * Format report as machine-readable JSON.
 * @param {DetectionReport} report
 * @param {{ version: string, strict?: boolean, failOnDup?: boolean, maxClones?: number | null, maxDuplicationPct?: number | null }} opts
 * @returns {string}
 */
export function formatJson(report, opts) {
  const evalRes = evaluateReport(report, opts);
  return (
    JSON.stringify(
      {
        tool: "dup-check",
        version: opts.version,
        ok: !evalRes.blocked,
        modeLabel: report.modeLabel,
        summary: {
          scannedFiles: report.scannedFiles,
          ignoredFiles: report.ignoredFiles,
          skippedLarge: report.skippedLarge,
          skippedGenerated: report.skippedGenerated,
          totalLines: report.totalLines,
          totalTokens: report.totalTokens,
          duplicatedLines: report.duplicatedLines,
          duplicationPct: report.duplicationPct,
          wastedContextTokens: report.wastedContextTokens,
          clones: evalRes.total,
          errors: evalRes.errors,
          warnings: evalRes.warnings,
          reasons: evalRes.reasons,
        },
        hotspots: report.hotspots,
        clones: report.clones,
      },
      null,
      2,
    ) + "\n"
  );
}

/**
 * Format report as compact Markdown for PR comments or AI context.
 * @param {DetectionReport} report
 * @param {{ strict?: boolean, failOnDup?: boolean, maxClones?: number | null, maxDuplicationPct?: number | null }} opts
 * @returns {string}
 */
export function formatMarkdown(report, opts) {
  const evalRes = evaluateReport(report, opts);
  const lines = [
    `## dup-check (${evalRes.blocked ? "FAILED" : "OK"})`,
    "",
    `- **Scope:** ${report.modeLabel}`,
    `- **Files scanned:** ${report.scannedFiles} (${report.totalLines} lines, ~${report.totalTokens} tokens)`,
    `- **Duplication:** ${report.duplicatedLines} lines (${report.duplicationPct}%), ~${report.wastedContextTokens} wasted context tokens`,
    `- **Clones:** ${evalRes.total} (${evalRes.errors} error, ${evalRes.warnings} warn)`,
  ];

  if (report.clones.length > 0) {
    lines.push("");
    lines.push("| Rule | Severity | Location A | Location B | Size | Match |");
    lines.push("|---|---|---|---|---|---|");
    for (const c of report.clones) {
      lines.push(
        `| \`${c.ruleId}\` | ${c.severity} | \`${formatLoc(c.a)}\` | \`${formatLoc(c.b)}\` | ${c.lines}L / ${c.tokens}T | ${c.similarityPct}% |`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Format report as SARIF 2.1.0 for GitHub Code Scanning.
 * @param {DetectionReport} report
 * @param {{ version: string }} opts
 * @returns {string}
 */
export function formatSarif(report, opts) {
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "dup-check",
            version: opts.version,
            informationUri: "https://github.com/1nn0v8r/toolshed/tree/main/tools/dup-check",
            rules: RULES.map((r) => ({
              id: r.id,
              name: r.name,
              shortDescription: { text: r.shortDescription },
              help: { text: r.help },
            })),
          },
        },
        results: report.clones.map((c) => ({
          ruleId: c.ruleId,
          level: c.severity === "error" ? "error" : "warning",
          message: {
            text: `${c.ruleId}: ${c.lines} lines (${c.tokens} tokens, ${c.similarityPct}% match) duplicated between ${formatLoc(c.a)} and ${formatLoc(c.b)}. ${c.fix}`,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: c.a.file },
                region: {
                  startLine: c.a.startLine,
                  endLine: c.a.endLine,
                },
              },
            },
          ],
          relatedLocations: [
            {
              id: 1,
              message: { text: `Duplicate counterpart: ${formatLoc(c.b)}` },
              physicalLocation: {
                artifactLocation: { uri: c.b.file },
                region: {
                  startLine: c.b.startLine,
                  endLine: c.b.endLine,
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
 * List built-in rules for `dup-check rules`.
 * @param {DupCheckConfig} config
 * @returns {string}
 */
export function formatRules(config) {
  const ignored = new Set(config.ignoreRules);
  const lines = ["Built-in dup-check rules:", ""];
  for (const r of RULES) {
    const status = ignored.has(r.id) ? "DISABLED" : "enabled ";
    lines.push(`  [${status}] ${r.id} (${r.name}) - ${r.shortDescription}`);
    lines.push(`             ${r.help}`);
  }
  return lines.join("\n") + "\n";
}
