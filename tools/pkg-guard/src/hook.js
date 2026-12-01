#!/usr/bin/env node
// @ts-check
// Claude Code PreToolUse hook for Bash. Checks every package an install
// command would add (npm/pnpm/yarn/bun/npx, pip/uv/poetry/pipx, cargo, go)
// before it runs. Hallucinated (404), typosquatted and insecure-URL packages
// are denied; brand-new, low-maturity or deprecated packages ask first.
//
// Options come from the optional "hook" section of .pkg-guard.json:
//   { "allowPackages": [...], "hook": { "warnings": "ask", "offline": false,
//     "timeoutMs": 5000, "requireNetwork": false } }
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCommand, extractInstallTargets } from "./api.js";

/** Cheap prefilter so ordinary commands never parse or touch the network. */
const INSTALLER_HINT =
  /(?:^|[\s;&|(`'"])(?:sudo\s+)?(?:npm|pnpm|yarn|bun|bunx|npx|pip|pip3(?:\.\d+)?|python3?|py|uv|poetry|pipx|cargo|go)(?:\.exe|\.cmd)?\s/i;

/** Rules that are noise when gating an interactive install command. */
const DEFAULT_IGNORED_RULES = ["pkg.unpinned-specifier"];

/**
 * @typedef {import("./rules.js").Finding} Finding
 * @typedef {import("./api.js").Report} Report
 * @typedef {{ decision: "pass" | "deny" | "ask", reason: string }} Decision
 *   "pass" means the hook makes no decision and prints nothing, so Claude
 *   Code's normal permission flow applies. The hook never approves a call.
 * @typedef {{
 *   warnings?: "ask" | "allow" | "deny",
 *   offline?: boolean,
 *   timeoutMs?: number,
 *   requireNetwork?: boolean,
 *   minAgeDays?: number,
 * }} HookOptions
 */

/** @type {Decision} */
const PASS = { decision: "pass", reason: "" };

/**
 * Read the "hook" section of `<cwd>/.pkg-guard.json`. Invalid or missing files
 * give defaults.
 * @param {string} cwd
 * @returns {HookOptions}
 */
export function loadHookOptions(cwd) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(cwd, ".pkg-guard.json"), "utf8").replace(/^﻿/, ""));
    const h = data && typeof data.hook === "object" && !Array.isArray(data.hook) ? data.hook : {};
    /** @type {HookOptions} */
    const out = {};
    if (h.warnings === "ask" || h.warnings === "allow" || h.warnings === "deny") out.warnings = h.warnings;
    if (typeof h.offline === "boolean") out.offline = h.offline;
    if (typeof h.requireNetwork === "boolean") out.requireNetwork = h.requireNetwork;
    if (typeof h.timeoutMs === "number" && h.timeoutMs >= 200) out.timeoutMs = h.timeoutMs;
    if (typeof h.minAgeDays === "number" && h.minAgeDays >= 0) out.minAgeDays = h.minAgeDays;
    return out;
  } catch {
    return {};
  }
}

/**
 * True when `name` is a binary already installed in the project, so `npx name`
 * runs local code rather than downloading a package.
 * @param {string} cwd
 * @param {string} name
 */
function isLocalBin(cwd, name) {
  const base = name.startsWith("@") ? name.split("/")[1] || name : name;
  const bin = path.join(cwd, "node_modules", ".bin");
  return [base, `${base}.cmd`, `${base}.ps1`].some((f) => fs.existsSync(path.join(bin, f)));
}

/**
 * Turn a pkg-guard report into a hook decision.
 * @param {Report} report
 * @param {Set<string>} execNames packages run through npx/bunx/dlx
 * @param {HookOptions} [opts]
 * @returns {Decision}
 */
export function decide(report, execNames, opts = {}) {
  const warnMode = opts.warnings || "ask";
  /** @type {Finding[]} */
  const errors = [];
  /** @type {Finding[]} */
  const warnings = [];
  for (const f of report.findings) {
    if (f.ruleId === "pkg.registry-error" && f.severity !== "error") continue;
    if (f.severity === "error") errors.push(f);
    else if (!execNames.has(f.package)) warnings.push(f);
  }
  /** @param {Finding[]} list */
  const describe = (list) =>
    list
      .slice(0, 5)
      .map((f) => `${f.ecosystem}:${f.package} (${f.ruleId}) ${f.message.replace(/\.+$/, "")}`)
      .join("; ") + (list.length > 5 ? `; and ${list.length - 5} more` : "");
  const allowHint = 'If a package is intentional, add it to "allowPackages" in .pkg-guard.json.';
  if (errors.length > 0) {
    const typo = errors.find((f) => f.ruleId === "pkg.typosquat-suspect");
    const nameHint = typo ? ` ${typo.fix.split(". ")[0].replace(/\.+$/, "")}.` : "";
    return {
      decision: "deny",
      reason: `Blocked install: ${describe(errors)}.${nameHint} Do not install it; confirm the exact package name on the registry first. ${allowHint}`,
    };
  }
  if (warnings.length > 0 && warnMode !== "allow") {
    return { decision: warnMode, reason: `Risky install: ${describe(warnings)}. ${allowHint}` };
  }
  return PASS;
}

/**
 * Evaluate a PreToolUse payload.
 * @param {any} input hook payload
 * @param {{ fetchImpl?: typeof fetch, nowMs?: number, options?: HookOptions }} [deps]
 * @returns {Promise<Decision>}
 */
export async function evaluate(input, deps = {}) {
  const ti = input && input.tool_input;
  const command = ti && typeof ti.command === "string" ? ti.command : "";
  if (!command.trim() || !INSTALLER_HINT.test(` ${command} `)) return PASS;

  const extracted = extractInstallTargets(command);
  if (extracted.deps.length === 0 && extracted.meta.length === 0) return PASS;

  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  const opts = deps.options || loadHookOptions(cwd);
  const execNames = new Set(extracted.deps.filter((d) => d.section === "exec").map((d) => d.name));
  const localBins = [...execNames].filter((n) => isLocalBin(cwd, n));
  for (const n of localBins) execNames.delete(n);

  const report = await checkCommand(command, {
    cwd,
    offline: opts.offline === true,
    allow: localBins,
    ignoreRules: DEFAULT_IGNORED_RULES,
    minAgeDays: opts.minAgeDays,
    timeoutMs: opts.timeoutMs ?? 5000,
    requireNetwork: opts.requireNetwork === true,
    fetchImpl: deps.fetchImpl,
    nowMs: deps.nowMs,
  });
  return decide(report, execNames, opts);
}

/**
 * Hook stdout payload for a non-allow decision.
 * @param {Decision} d
 */
export function toOutput(d) {
  // Only "deny" or "ask" is ever emitted; the hook cannot approve a tool call.
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: d.decision === "deny" ? "deny" : "ask",
      permissionDecisionReason: `[pkg-guard] ${d.reason}`,
    },
  };
}

/** Read stdin, decide, print. Never blocks on its own failure. */
async function main() {
  let text = "";
  try {
    for await (const chunk of process.stdin) text += chunk;
  } catch (e) {
    process.stderr.write(`pkg-guard hook: could not read stdin, no decision: ${String(e)}\n`);
    return;
  }
  let input;
  try {
    input = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    process.stderr.write("pkg-guard hook: input is not JSON, no decision\n");
    return;
  }
  try {
    const d = await evaluate(input);
    if (d.decision === "deny" || d.decision === "ask") process.stdout.write(JSON.stringify(toOutput(d)) + "\n");
  } catch (e) {
    process.stderr.write(`pkg-guard hook: internal error, no decision: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  process.exitCode = 0;
  await main();
}
