// @ts-check
import { summarizeFindings } from "./analyzer.js";

/**
 * Format contract check results as compact plain text.
 * @param {{
 *   model: import("./analyzer.js").ContractModel,
 *   findings: import("./analyzer.js").Finding[],
 *   baseRefLabel?: string
 * }} result
 * @returns {string}
 */
export function formatTextReport(result) {
  const { model, findings, baseRefLabel } = result;
  const summary = summarizeFindings(findings);
  const lines = [];

  const header = baseRefLabel
    ? `contract-check diff (${baseRefLabel})`
    : "contract-check";
  lines.push(
    `${header}: ${model.routes.length} route(s), ${model.calls.length} client call(s), ${model.specs.length} OpenAPI op(s)`
  );

  if (findings.length === 0) {
    lines.push("OK: no contract drift detected.");
    return lines.join("\n");
  }

  lines.push("");
  for (const f of findings) {
    const tag = f.severity.toUpperCase().padEnd(5);
    const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
    lines.push(`[${tag}] ${f.rule}  ${loc}  ${f.message}`);
    if (f.suggestion) {
      lines.push(`        hint: ${f.suggestion}`);
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${summary.error} error(s), ${summary.warn} warning(s), ${summary.info} info`
  );
  return lines.join("\n");
}

/**
 * Format contract check results as compact Markdown.
 * @param {{
 *   model: import("./analyzer.js").ContractModel,
 *   findings: import("./analyzer.js").Finding[],
 *   baseRefLabel?: string
 * }} result
 * @returns {string}
 */
export function formatMarkdownReport(result) {
  const { model, findings, baseRefLabel } = result;
  const summary = summarizeFindings(findings);
  const lines = [];

  lines.push(baseRefLabel ? `## contract-check diff (${baseRefLabel})` : "## contract-check");
  lines.push("");
  lines.push(
    `- Scanned: ${model.scannedCodeFiles} code file(s), ${model.scannedSpecFiles} spec file(s)`
  );
  lines.push(
    `- Inventory: ${model.routes.length} backend route(s), ${model.calls.length} client call(s), ${model.specs.length} OpenAPI op(s)`
  );
  lines.push(
    `- Findings: ${summary.error} error(s), ${summary.warn} warning(s), ${summary.info} info`
  );

  if (findings.length === 0) {
    lines.push("");
    lines.push("No contract drift detected.");
    return lines.join("\n");
  }

  lines.push("");
  lines.push("| Severity | Rule | Location | Message |");
  lines.push("|---|---|---|---|");
  for (const f of findings) {
    const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
    const msg = f.suggestion ? `${f.message} (${f.suggestion})` : f.message;
    lines.push(`| ${f.severity} | \`${f.rule}\` | \`${loc}\` | ${msg.replace(/\|/g, "\\|")} |`);
  }

  return lines.join("\n");
}

/**
 * Format the `routes` inventory table in text, md, or json.
 * @param {import("./analyzer.js").ContractModel} model
 * @param {"text" | "md" | "json"} format
 * @returns {string}
 */
export function formatRoutesInventory(model, format) {
  if (format === "json") {
    return JSON.stringify(
      {
        routes: model.routes,
        calls: model.calls,
        specs: model.specs,
      },
      null,
      2
    );
  }

  if (format === "md") {
    const lines = [
      "## API Contract Inventory",
      "",
      `Backend routes: ${model.routes.length} | Client calls: ${model.calls.length} | OpenAPI ops: ${model.specs.length}`,
      "",
      "### Backend Routes",
      "| Method | Path | Framework | Location |",
      "|---|---|---|---|",
    ];
    for (const r of model.routes) {
      lines.push(`| ${r.method} | \`${r.rawPath}\` | ${r.framework} | \`${r.file}:${r.line}\` |`);
    }
    if (model.calls.length > 0) {
      lines.push("");
      lines.push("### Client Calls");
      lines.push("| Method | Path | Client | Location |");
      lines.push("|---|---|---|---|");
      for (const c of model.calls) {
        lines.push(`| ${c.method} | \`${c.rawPath}\` | ${c.client} | \`${c.file}:${c.line}\` |`);
      }
    }
    return lines.join("\n");
  }

  const lines = [
    `API Inventory: ${model.routes.length} route(s), ${model.calls.length} client call(s), ${model.specs.length} OpenAPI op(s)`,
  ];
  if (model.routes.length > 0) {
    lines.push("\nBackend routes:");
    for (const r of model.routes) {
      lines.push(`  ${r.method.padEnd(7)} ${r.rawPath.padEnd(32)} [${r.framework}] ${r.file}:${r.line}`);
    }
  }
  if (model.calls.length > 0) {
    lines.push("\nClient calls:");
    for (const c of model.calls) {
      lines.push(`  ${c.method.padEnd(7)} ${c.rawPath.padEnd(32)} [${c.client}] ${c.file}:${c.line}`);
    }
  }
  if (model.specs.length > 0) {
    lines.push("\nOpenAPI operations:");
    for (const s of model.specs) {
      lines.push(`  ${s.method.padEnd(7)} ${s.rawPath.padEnd(32)} ${s.file}`);
    }
  }
  return lines.join("\n");
}
