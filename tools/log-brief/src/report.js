// @ts-check
import { estimateTokens } from "./sanitize.js";

/**
 * @typedef {{
 *   maxTokens?: number,
 *   includeWarnings?: boolean,
 *   quietPass?: boolean,
 *   sourceLabel?: string,
 * }} ReportOptions
 */

/**
 * Format a compact single-line summary for passing runs (--quiet-pass).
 * @param {import("./analyze.js").LogAnalysis} analysis
 * @param {ReportOptions} [opts]
 * @returns {string}
 */
export function formatQuietPass(analysis, opts = {}) {
  const label = opts.sourceLabel ? `${opts.sourceLabel}: ` : "";
  const warnNote = analysis.warnings.length > 0 ? `, ${analysis.warnings.length} unique warning(s)` : "";
  return `${label}PASS (exit ${analysis.exitCode ?? 0}, ${analysis.rawLineCount} lines, ~${analysis.rawTokens} tokens${warnNote})\n`;
}

/**
 * Build prioritized output blocks under a strict token budget.
 * @param {import("./analyze.js").LogAnalysis} analysis
 * @param {ReportOptions} opts
 * @returns {{
 *   summaryLines: string[],
 *   traceBlocks: string[][],
 *   errorLines: string[],
 *   contextLines: string[],
 *   warningLines: string[],
 *   tailLines: string[],
 *   omitted: { traces: number, errors: number, warnings: number, context: number },
 * }}
 */
function packUnderBudget(analysis, opts) {
  const maxTokens = typeof opts.maxTokens === "number" ? opts.maxTokens : 1500;
  const includeWarnings = opts.includeWarnings !== false;

  const statusTag = analysis.hasFailures ? "FAIL" : "OK";
  const exitPart = analysis.exitCode !== null ? `exit ${analysis.exitCode}` : "exit unknown";
  const sectionPart = analysis.failingSection ? ` | section: ${analysis.failingSection}` : "";
  const redactPart = analysis.redactedCount > 0 ? ` | redacted: ${analysis.redactedCount} secret(s)` : "";

  const summaryLines = [
    `Status: ${statusTag} (${exitPart})${sectionPart}${redactPart}`,
    `Input: ${analysis.rawLineCount} lines (~${analysis.rawTokens} tokens) | traces: ${analysis.traces.length} | unique errors: ${analysis.errors.length} | unique warnings: ${analysis.warnings.length}`,
  ];

  const omitted = { traces: 0, errors: 0, warnings: 0, context: 0 };
  if (maxTokens === 0) {
    omitted.traces = analysis.traces.length;
    omitted.errors = analysis.errors.length;
    omitted.warnings = includeWarnings ? analysis.warnings.length : 0;
    return {
      summaryLines,
      traceBlocks: [],
      errorLines: [],
      contextLines: [],
      warningLines: [],
      tailLines: [],
      omitted,
    };
  }

  let usedTokens = estimateTokens(summaryLines.join("\n")) + 30; // reserve small margin for headings/footer

  /** @param {string} block */
  const canFit = (block) => usedTokens + estimateTokens(block) <= maxTokens;
  /** @param {string} block */
  const consume = (block) => {
    usedTokens += estimateTokens(block);
  };

  /** @type {string[][]} */
  const traceBlocks = [];
  for (const t of analysis.traces) {
    const countSuffix = t.count > 1 ? ` (x${t.count})` : "";
    const secSuffix = t.section ? ` [${t.section}]` : "";
    const head = `L${t.startLine}-L${t.endLine}${secSuffix}${countSuffix}:`;
    const bodyLines = t.renderedLines.slice(0, 28);
    if (t.renderedLines.length > 28) {
      bodyLines.push(`    ... [${t.renderedLines.length - 28} more lines trimmed]`);
    }
    const block = [head, ...bodyLines];
    const joined = block.join("\n");
    if (canFit(joined)) {
      traceBlocks.push(block);
      consume(joined);
    } else {
      omitted.traces += 1;
    }
  }

  /** @type {string[]} */
  const errorLines = [];
  for (const e of analysis.errors) {
    const countTag = e.count > 1 ? ` (x${e.count})` : "";
    const lineTag = e.firstLine === e.lastLine ? `L${e.firstLine}` : `L${e.firstLine}-L${e.lastLine}`;
    const secTag = e.section ? ` [${e.section}]` : "";
    const row = `- [${e.level.toUpperCase()}] ${lineTag}${secTag}${countTag}: ${e.sample}`;
    if (canFit(row)) {
      errorLines.push(row);
      consume(row);
    } else {
      omitted.errors += 1;
    }
  }

  /** @type {string[]} */
  const contextLines = [];
  for (const c of analysis.context) {
    const row = `  L${c.lineNumber}: ${c.text}`;
    if (canFit(row)) {
      contextLines.push(row);
      consume(row);
    } else {
      omitted.context += 1;
    }
  }

  /** @type {string[]} */
  const warningLines = [];
  if (includeWarnings) {
    for (const w of analysis.warnings) {
      const countTag = w.count > 1 ? ` (x${w.count})` : "";
      const lineTag = w.firstLine === w.lastLine ? `L${w.firstLine}` : `L${w.firstLine}-L${w.lastLine}`;
      const row = `- [WARN] ${lineTag}${countTag}: ${w.sample}`;
      if (canFit(row)) {
        warningLines.push(row);
        consume(row);
      } else {
        omitted.warnings += 1;
      }
    }
  }

  /** @type {string[]} */
  const tailLines = [];
  if (!analysis.hasFailures && traceBlocks.length === 0 && errorLines.length === 0) {
    for (const t of analysis.tail) {
      const row = `  L${t.lineNumber}: ${t.text}`;
      if (canFit(row)) {
        tailLines.push(row);
        consume(row);
      }
    }
  }

  return {
    summaryLines,
    traceBlocks,
    errorLines,
    contextLines,
    warningLines,
    tailLines,
    omitted,
  };
}

/**
 * Format savings footer string.
 * @param {import("./analyze.js").LogAnalysis} analysis
 * @param {string} bodyWithoutFooter
 * @param {{ traces: number, errors: number, warnings: number, context: number }} omitted
 * @returns {string}
 */
function buildSavingsLine(analysis, bodyWithoutFooter, omitted) {
  const outTokens = estimateTokens(bodyWithoutFooter);
  const outLines = bodyWithoutFooter.split("\n").length;
  const pct =
    analysis.rawTokens > 0
      ? Math.max(0, ((analysis.rawTokens - outTokens) / analysis.rawTokens) * 100).toFixed(1)
      : "0.0";
  const omitParts = [];
  if (omitted.traces > 0) omitParts.push(`${omitted.traces} trace(s)`);
  if (omitted.errors > 0) omitParts.push(`${omitted.errors} error(s)`);
  if (omitted.warnings > 0) omitParts.push(`${omitted.warnings} warning(s)`);
  if (omitted.context > 0) omitParts.push(`${omitted.context} context line(s)`);
  const omitNote = omitParts.length > 0 ? ` | omitted for budget: ${omitParts.join(", ")}` : "";
  return `Saved: ${analysis.rawLineCount} -> ${outLines} lines (~${analysis.rawTokens} -> ~${outTokens} tokens, ${pct}% smaller)${omitNote}`;
}

/**
 * Render plain-text report.
 * @param {import("./analyze.js").LogAnalysis} analysis
 * @param {ReportOptions} [opts]
 * @returns {string}
 */
export function formatText(analysis, opts = {}) {
  const packed = packUnderBudget(analysis, opts);
  /** @type {string[]} */
  const out = [`log-brief${opts.sourceLabel ? ` (${opts.sourceLabel})` : ""}`, ...packed.summaryLines];

  if (packed.traceBlocks.length > 0) {
    out.push("", "Stack traces:");
    for (const block of packed.traceBlocks) {
      out.push(...block, "");
    }
    if (out[out.length - 1] === "") out.pop();
  }

  if (packed.errorLines.length > 0) {
    out.push("", "Unique errors:", ...packed.errorLines);
  }

  if (packed.contextLines.length > 0) {
    out.push("", "Failure context:", ...packed.contextLines);
  }

  if (packed.warningLines.length > 0) {
    out.push("", "Warnings:", ...packed.warningLines);
  }

  if (packed.tailLines.length > 0) {
    out.push("", "Log tail:", ...packed.tailLines);
  }

  const body = out.join("\n");
  const footer = buildSavingsLine(analysis, body, packed.omitted);
  return `${body}\n\n${footer}\n`;
}

/**
 * Render Markdown report suitable for AI prompts or GitHub issues.
 * @param {import("./analyze.js").LogAnalysis} analysis
 * @param {ReportOptions} [opts]
 * @returns {string}
 */
export function formatMarkdown(analysis, opts = {}) {
  const packed = packUnderBudget(analysis, opts);
  /** @type {string[]} */
  const out = [
    `## log-brief${opts.sourceLabel ? `: \`${opts.sourceLabel}\`` : ""}`,
    "",
    ...packed.summaryLines.map((l) => `- ${l}`),
  ];

  if (packed.traceBlocks.length > 0) {
    out.push("", "### Stack traces");
    for (const block of packed.traceBlocks) {
      out.push("", "```text", ...block, "```");
    }
  }

  if (packed.errorLines.length > 0) {
    out.push("", "### Unique errors", "", ...packed.errorLines);
  }

  if (packed.contextLines.length > 0) {
    out.push("", "### Failure context", "", "```text", ...packed.contextLines, "```");
  }

  if (packed.warningLines.length > 0) {
    out.push("", "### Warnings", "", ...packed.warningLines);
  }

  if (packed.tailLines.length > 0) {
    out.push("", "### Log tail", "", "```text", ...packed.tailLines, "```");
  }

  const body = out.join("\n");
  const footer = buildSavingsLine(analysis, body, packed.omitted);
  return `${body}\n\n_${footer}_\n`;
}

/**
 * Render structured JSON report.
 * @param {import("./analyze.js").LogAnalysis} analysis
 * @param {ReportOptions} [opts]
 * @returns {string}
 */
export function formatJson(analysis, opts = {}) {
  const packed = packUnderBudget(analysis, opts);
  const payload = {
    source: opts.sourceLabel ?? null,
    status: analysis.hasFailures ? "fail" : "ok",
    exitCode: analysis.exitCode,
    failingSection: analysis.failingSection,
    sections: analysis.sections,
    stats: {
      rawLineCount: analysis.rawLineCount,
      rawTokens: analysis.rawTokens,
      cleanedLineCount: analysis.cleanedLineCount,
      collapsedProgressLines: analysis.collapsedProgressLines,
      redactedCount: analysis.redactedCount,
      traceCount: analysis.traces.length,
      uniqueErrorCount: analysis.errors.length,
      uniqueWarningCount: analysis.warnings.length,
    },
    traces: analysis.traces.map((t) => ({
      kind: t.kind,
      header: t.header,
      startLine: t.startLine,
      endLine: t.endLine,
      section: t.section,
      count: t.count,
      rendered: t.renderedLines.join("\n"),
    })),
    errors: analysis.errors,
    warnings: opts.includeWarnings !== false ? analysis.warnings : [],
    context: analysis.context,
    tail: analysis.tail,
    omitted: packed.omitted,
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}
