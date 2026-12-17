// @ts-check
import { summarizeFindings } from "./graph.js";

/**
 * Format findings grouped by rule for text or Markdown output.
 * @param {import("./graph.js").Finding[]} findings
 * @param {string} modeLabel
 * @param {{ totalFiles: number, prodEntrypoints: number, testEntrypoints: number }} meta
 * @param {{ rangeLabel?: string, blast?: import("./graph.js").BlastRadiusReport }} [extra]
 * @returns {string}
 */
export function formatTextReport(findings, modeLabel, meta, extra = {}) {
  const summary = summarizeFindings(findings);
  /** @type {string[]} */
  const lines = [];

  const headerExtra = extra.rangeLabel ? ` (${extra.rangeLabel})` : "";
  lines.push(
    `wire-check ${modeLabel}${headerExtra}: ${summary.errors} error(s), ${summary.warnings} warning(s) across ${meta.totalFiles} file(s)`
  );
  lines.push(
    `Entrypoints: ${meta.prodEntrypoints} production, ${meta.testEntrypoints} test`
  );

  if (findings.length === 0) {
    lines.push("No wiring issues found.");
  } else {
    /** @type {Map<string, import("./graph.js").Finding[]>} */
    const grouped = new Map();
    for (const f of findings) {
      const list = grouped.get(f.rule) || [];
      list.push(f);
      grouped.set(f.rule, list);
    }

    for (const [rule, items] of grouped.entries()) {
      lines.push("");
      lines.push(`[${rule}] (${items.length})`);
      for (const item of items) {
        const loc = item.line ? `${item.file}:${item.line}` : item.file;
        lines.push(`  - ${loc}: ${item.message}`);
      }
    }
  }

  if (extra.blast && extra.blast.targetFiles.length > 0) {
    lines.push("");
    lines.push("Blast radius:");
    lines.push(`  Changed/target files: ${extra.blast.targetFiles.length}`);
    lines.push(`  Direct dependents:    ${extra.blast.directDependents.length}`);
    lines.push(`  Transitive impact:    ${extra.blast.transitiveDependents.length} file(s)`);
    lines.push(`  Impacted entrypoints: ${extra.blast.impactedEntrypoints.length}`);
    lines.push(`  Covering test files:  ${extra.blast.coveringTests.length}`);
    if (extra.blast.uncoveredSourceFiles.length > 0) {
      lines.push(
        `  Uncovered changed source files (${extra.blast.uncoveredSourceFiles.length}): ${extra.blast.uncoveredSourceFiles.join(", ")}`
      );
    }
  }

  return lines.join("\n");
}

/**
 * Format findings and optional blast radius as PR-ready Markdown.
 * @param {import("./graph.js").Finding[]} findings
 * @param {string} modeLabel
 * @param {{ totalFiles: number, prodEntrypoints: number, testEntrypoints: number }} meta
 * @param {{ rangeLabel?: string, blast?: import("./graph.js").BlastRadiusReport }} [extra]
 * @returns {string}
 */
export function formatMarkdownReport(findings, modeLabel, meta, extra = {}) {
  const summary = summarizeFindings(findings);
  /** @type {string[]} */
  const lines = [];

  const titleExtra = extra.rangeLabel ? ` (${extra.rangeLabel})` : "";
  lines.push(`## wire-check ${modeLabel}${titleExtra}`);
  lines.push("");
  lines.push(
    `- **Files scanned:** ${meta.totalFiles} (${meta.prodEntrypoints} production entrypoints, ${meta.testEntrypoints} test files)`
  );
  lines.push(`- **Findings:** ${summary.errors} error(s), ${summary.warnings} warning(s)`);

  if (findings.length === 0) {
    lines.push("");
    lines.push("All checked imports, exports, and module wiring look clean.");
  } else {
    lines.push("");
    lines.push("| Severity | Rule | Location | Message |");
    lines.push("|---|---|---|---|");
    for (const f of findings) {
      const loc = f.line ? `\`${f.file}:${f.line}\`` : `\`${f.file}\``;
      const msg = f.message.replace(/\|/g, "\\|");
      lines.push(`| ${f.severity} | \`${f.rule}\` | ${loc} | ${msg} |`);
    }
  }

  if (extra.blast && extra.blast.targetFiles.length > 0) {
    lines.push("");
    lines.push("### Blast radius");
    lines.push("");
    lines.push(`- **Target files:** ${extra.blast.targetFiles.map((f) => `\`${f}\``).join(", ")}`);
    lines.push(`- **Direct dependents (${extra.blast.directDependents.length}):** ${extra.blast.directDependents.map((f) => `\`${f}\``).join(", ") || "none"}`);
    lines.push(`- **Impacted entrypoints (${extra.blast.impactedEntrypoints.length}):** ${extra.blast.impactedEntrypoints.map((f) => `\`${f}\``).join(", ") || "none"}`);
    lines.push(`- **Covering tests (${extra.blast.coveringTests.length}):** ${extra.blast.coveringTests.map((f) => `\`${f}\``).join(", ") || "none"}`);
    if (extra.blast.uncoveredSourceFiles.length > 0) {
      lines.push(
        `- **Uncovered source files (${extra.blast.uncoveredSourceFiles.length}):** ${extra.blast.uncoveredSourceFiles.map((f) => `\`${f}\``).join(", ")}`
      );
    }
  }

  return lines.join("\n");
}

/**
 * Format `impact` command output as plain text.
 * @param {import("./graph.js").BlastRadiusReport} blast
 * @returns {string}
 */
export function formatImpactText(blast) {
  /** @type {string[]} */
  const lines = [];
  lines.push(`wire-check impact (${blast.targetFiles.length} target file(s))`);
  lines.push("");
  lines.push(`Targets:`);
  for (const f of blast.targetFiles) lines.push(`  - ${f}`);

  lines.push("");
  lines.push(`Direct dependencies (${blast.directDependencies.length}):`);
  if (blast.directDependencies.length === 0) lines.push("  (none)");
  for (const f of blast.directDependencies) lines.push(`  - ${f}`);

  lines.push("");
  lines.push(`Direct dependents (${blast.directDependents.length}):`);
  if (blast.directDependents.length === 0) lines.push("  (none)");
  for (const f of blast.directDependents) lines.push(`  - ${f}`);

  lines.push("");
  lines.push(`Transitive dependents (${blast.transitiveDependents.length}):`);
  if (blast.transitiveDependents.length === 0) lines.push("  (none)");
  for (const f of blast.transitiveDependents) lines.push(`  - ${f}`);

  lines.push("");
  lines.push(`Impacted production entrypoints (${blast.impactedEntrypoints.length}):`);
  if (blast.impactedEntrypoints.length === 0) lines.push("  (none)");
  for (const f of blast.impactedEntrypoints) lines.push(`  - ${f}`);

  lines.push("");
  lines.push(`Covering tests (${blast.coveringTests.length}):`);
  if (blast.coveringTests.length === 0) lines.push("  (none)");
  for (const f of blast.coveringTests) lines.push(`  - ${f}`);

  if (blast.uncoveredSourceFiles.length > 0) {
    lines.push("");
    lines.push(`Uncovered source files (${blast.uncoveredSourceFiles.length}):`);
    for (const f of blast.uncoveredSourceFiles) lines.push(`  - ${f}`);
  }

  return lines.join("\n");
}

/**
 * Format `impact` command output as Markdown.
 * @param {import("./graph.js").BlastRadiusReport} blast
 * @returns {string}
 */
export function formatImpactMarkdown(blast) {
  /** @type {string[]} */
  const lines = [];
  lines.push(`## wire-check impact (${blast.targetFiles.length} target file(s))`);
  lines.push("");
  lines.push(`- **Targets:** ${blast.targetFiles.map((f) => `\`${f}\``).join(", ")}`);
  lines.push(`- **Direct dependencies (${blast.directDependencies.length}):** ${blast.directDependencies.map((f) => `\`${f}\``).join(", ") || "none"}`);
  lines.push(`- **Direct dependents (${blast.directDependents.length}):** ${blast.directDependents.map((f) => `\`${f}\``).join(", ") || "none"}`);
  lines.push(`- **Transitive dependents (${blast.transitiveDependents.length}):** ${blast.transitiveDependents.map((f) => `\`${f}\``).join(", ") || "none"}`);
  lines.push(`- **Impacted entrypoints (${blast.impactedEntrypoints.length}):** ${blast.impactedEntrypoints.map((f) => `\`${f}\``).join(", ") || "none"}`);
  lines.push(`- **Covering tests (${blast.coveringTests.length}):** ${blast.coveringTests.map((f) => `\`${f}\``).join(", ") || "none"}`);
  if (blast.uncoveredSourceFiles.length > 0) {
    lines.push(`- **Uncovered source files:** ${blast.uncoveredSourceFiles.map((f) => `\`${f}\``).join(", ")}`);
  }
  return lines.join("\n");
}
