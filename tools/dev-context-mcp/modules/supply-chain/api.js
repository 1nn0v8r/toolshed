// @ts-check
// supply-chain module: checks package names, install commands and dependency
// manifests for AI-hallucinated (slopsquatted), typosquatted, brand-new and
// deprecated packages. Never writes output; every function returns a report.
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { parseDiffAdditions, parseFileContent, parseInstallCommand } from "./parsers.js";
import { isNonRegistrySpec, verifyPackages } from "./registry.js";
import { evaluateFindings, RULES } from "./rules.js";
import { collectTargetFiles, getGitDiff } from "./scanner.js";
import { summarizeFindings } from "./format.js";

export { RULES };

/**
 * @typedef {import("./rules.js").Finding} Finding
 * @typedef {import("./parsers.js").ExtractedDep} ExtractedDep
 * @typedef {import("./parsers.js").ExtractedMeta} ExtractedMeta
 * @typedef {"npm" | "pypi" | "cargo" | "go"} Ecosystem
 *
 * @typedef {{
 *   cwd?: string,
 *   offline?: boolean,
 *   allow?: string[],
 *   ignoreRules?: string[],
 *   minAgeDays?: number,
 *   timeoutMs?: number,
 *   requireNetwork?: boolean,
 *   fetchImpl?: typeof fetch,
 *   nowMs?: number,
 * }} CheckOptions
 *
 * @typedef {{
 *   ok: boolean,
 *   mode: string,
 *   verifiedOnline: boolean,
 *   checkedPackages: number,
 *   scannedFiles: number,
 *   packages: Array<{ ecosystem: string, name: string, spec: string, section: string }>,
 *   summary: { total: number, errors: number, warnings: number },
 *   findings: Finding[],
 * }} Report
 */

/** Ecosystem to the install command used to reuse the shell parser. */
const INSTALL_PREFIX = {
  npm: "npm install",
  pypi: "pip install",
  cargo: "cargo add",
  go: "go get",
};

/** Characters allowed in a package spec passed through `checkPackages`. */
const SAFE_SPEC = /^[A-Za-z0-9@/._~^<>=!,:+*\-[\]]+$/;

/**
 * Load `.pkg-guard.json` from `cwd`, tolerating a broken file.
 * @param {string} cwd
 */
function configFor(cwd) {
  try {
    return loadConfig(cwd, undefined).config;
  } catch {
    return loadConfig(path.join(cwd, "__pkg_guard_no_config__"), undefined).config;
  }
}

/**
 * Evaluate extracted deps with optional live registry verification.
 * @param {ExtractedDep[]} deps
 * @param {ExtractedMeta[]} meta
 * @param {boolean} verify
 * @param {CheckOptions} opts
 * @param {{ mode: string, scannedFiles: number }} info
 * @returns {Promise<Report>}
 */
async function evaluate(deps, meta, verify, opts, info) {
  const cwd = opts.cwd || process.cwd();
  const config = configFor(cwd);
  const requireNetwork = opts.requireNetwork ?? config.requireNetwork;

  /** @type {Map<string, import("./registry.js").RegistryResult>} */
  let registryMap = new Map();
  if (verify) {
    const toCheck = deps.filter((d) => !isNonRegistrySpec(d.name, d.spec));
    if (toCheck.length > 0) {
      registryMap = await verifyPackages(
        toCheck.map((d) => ({ ecosystem: d.ecosystem, name: d.name })),
        {
          registries: config.registries,
          timeoutMs: opts.timeoutMs ?? config.timeoutMs,
          fetchImpl: opts.fetchImpl,
          nowMs: opts.nowMs,
        },
      );
    }
  }

  const findings = evaluateFindings(deps, meta, registryMap, {
    allowPackages: [...config.allowPackages, ...(opts.allow || [])],
    ignoreRules: [...config.ignoreRules, ...(opts.ignoreRules || [])],
    minAgeDays: opts.minAgeDays ?? config.minAgeDays,
    requireNetwork,
  });
  const summary = summarizeFindings(findings);
  return {
    ok: summary.errors === 0,
    mode: info.mode,
    verifiedOnline: verify,
    checkedPackages: deps.length,
    scannedFiles: info.scannedFiles,
    packages: deps.map((d) => ({ ecosystem: d.ecosystem, name: d.name, spec: d.spec || "", section: d.section })),
    summary,
    findings,
  };
}

/**
 * Extract the packages a shell command would install, without network access.
 * Returns an empty list for commands that install nothing.
 * @param {string} command
 */
export function extractInstallTargets(command) {
  return parseInstallCommand(command, "<command>", 1, false);
}

/**
 * Check a shell command (npm/pnpm/yarn/bun/npx, pip/uv/poetry/pipx, cargo, go)
 * before it runs. Verifies online unless `offline` is set.
 * @param {string} command
 * @param {CheckOptions} [opts]
 * @returns {Promise<Report>}
 */
export async function checkCommand(command, opts = {}) {
  const { deps, meta } = parseInstallCommand(command, "<command>", 1, false);
  return evaluate(deps, meta, opts.offline !== true && deps.length > 0, opts, { mode: "command", scannedFiles: 0 });
}

/**
 * Check package names for one ecosystem before suggesting or adding them.
 * Specs may carry versions (`express@4`, `requests==2.32.0`, `serde@1`).
 * @param {string[]} packages
 * @param {Ecosystem} [ecosystem]
 * @param {CheckOptions} [opts]
 * @returns {Promise<Report>}
 */
export async function checkPackages(packages, ecosystem = "npm", opts = {}) {
  if (!Object.prototype.hasOwnProperty.call(INSTALL_PREFIX, ecosystem)) {
    throw new Error(`Unsupported ecosystem "${ecosystem}". Use npm, pypi, cargo, or go.`);
  }
  const clean = [];
  for (const raw of packages) {
    const p = String(raw).trim();
    if (!p) continue;
    if (!SAFE_SPEC.test(p) || p.startsWith("-")) {
      throw new Error(`Invalid package spec "${p}".`);
    }
    clean.push(p);
  }
  if (clean.length === 0) throw new Error("No package names given.");
  const prefix = INSTALL_PREFIX[/** @type {Ecosystem} */ (ecosystem)];
  const quoted = clean.map((p) => `'${p}'`).join(" ");
  const { deps, meta } = parseInstallCommand(`${prefix} ${quoted}`, "<packages>", 1, false);
  return evaluate(deps, meta, opts.offline !== true, opts, { mode: "packages", scannedFiles: 0 });
}

/**
 * Scan dependency manifests (package.json, requirements*.txt, pyproject.toml,
 * Cargo.toml, go.mod), Dockerfiles, shell scripts and CI workflows under `cwd`.
 * With `diffRef`, `staged` or `changed`, only newly added dependencies count.
 * Offline by default for full scans; pass `verify: true` for registry checks.
 * @param {CheckOptions & {
 *   paths?: string[],
 *   diffRef?: string,
 *   staged?: boolean,
 *   changed?: boolean,
 *   verify?: boolean,
 * }} [opts]
 * @returns {Promise<Report>}
 */
export async function scanProject(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const config = configFor(cwd);
  const maxBytes = config.maxFileSizeKB * 1024;
  /** @type {ExtractedDep[]} */
  const deps = [];
  /** @type {ExtractedMeta[]} */
  const meta = [];
  let scannedFiles = 0;
  let mode = "scan";

  if (opts.staged || opts.changed || opts.diffRef) {
    const diff = getGitDiff(cwd, { staged: opts.staged, changed: opts.changed, diffRef: opts.diffRef });
    mode = diff.modeLabel;
    const parsed = parseDiffAdditions(diff.diffText, (relPath) => {
      const abs = path.join(cwd, relPath);
      try {
        if (fs.statSync(abs).size > maxBytes) return null;
        return fs.readFileSync(abs, "utf8");
      } catch {
        return null;
      }
    });
    deps.push(...parsed.result.deps);
    meta.push(...parsed.result.meta);
    scannedFiles = parsed.scannedFiles.length;
  } else {
    const collected = collectTargetFiles(cwd, opts.paths || [], config.ignoreFiles);
    mode = collected.modeLabel;
    scannedFiles = collected.files.length;
    for (const rel of collected.files) {
      const abs = path.resolve(cwd, rel);
      if (fs.statSync(abs).size > maxBytes) continue;
      const parsed = parseFileContent(rel, fs.readFileSync(abs, "utf8"));
      deps.push(...parsed.deps);
      meta.push(...parsed.meta);
    }
  }

  const verify = opts.offline === true ? false : (opts.verify ?? config.verify);
  return evaluate(deps, meta, verify, opts, { mode, scannedFiles });
}

/**
 * Render a report as compact text for an AI assistant: one line per finding
 * with the fix, capped at `maxFindings`.
 * @param {Report} report
 * @param {number} [maxFindings]
 */
export function formatReportText(report, maxFindings = 25) {
  const lines = [];
  const where = report.verifiedOnline ? "registry-verified" : "offline checks only";
  const head = report.ok
    ? report.summary.warnings > 0
      ? `Package check: no blocking problems, ${report.summary.warnings} warning(s)`
      : "Package check: OK, no problems found"
    : `Package check: BLOCKED, ${report.summary.errors} error(s), ${report.summary.warnings} warning(s)`;
  lines.push(`${head} (${report.checkedPackages} package(s), ${where}, mode: ${report.mode}).`);
  const shown = report.findings.slice(0, maxFindings);
  for (const f of shown) {
    const loc = f.file && !f.file.startsWith("<") ? ` [${f.file}:${f.line}]` : "";
    lines.push(`- ${f.severity.toUpperCase()} ${f.ruleId} ${f.ecosystem}:${f.package}${loc}: ${f.message} Fix: ${f.fix}`);
  }
  if (report.findings.length > shown.length) {
    lines.push(`- and ${report.findings.length - shown.length} more finding(s).`);
  }
  return lines.join("\n");
}
