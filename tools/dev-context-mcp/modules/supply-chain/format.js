// @ts-check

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
