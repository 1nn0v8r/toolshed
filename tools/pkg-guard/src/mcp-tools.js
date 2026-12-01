// @ts-check
// MCP tool definitions and handler for pkg-guard, served by the
// zero-dependency stdio server in src/mcp.js.
import path from "node:path";
import { checkCommand, checkPackages, formatReportText, scanProject } from "./api.js";

const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

/** MCP tool definitions. */
export const TOOL_DEFINITIONS = [
  {
    name: "check_packages",
    description:
      "Verify package names BEFORE suggesting, adding or installing them. Catches AI-hallucinated packages that do not exist (slopsquatting), typosquats of popular packages, brand-new or single-release packages, and deprecated ones by querying npm, PyPI or crates.io. Specs may include versions (express@4, requests==2.32.0).",
    inputSchema: {
      type: "object",
      properties: {
        packages: { type: "array", items: { type: "string" }, description: "Package names or specs, max 50." },
        ecosystem: { type: "string", enum: ["npm", "pypi", "cargo", "go"], description: "Registry (default npm)." },
        offline: { type: "boolean", description: "Skip registry lookups and run static typosquat checks only." },
      },
      required: ["packages"],
    },
    annotations: { ...annotations, title: "Check packages" },
  },
  {
    name: "check_install_command",
    description:
      "Check a shell install command (npm/pnpm/yarn/bun/npx, pip/uv/poetry/pipx, cargo add, go get) before running it. Reports every package it would add plus insecure registry overrides and URL installs.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The full shell command." },
        offline: { type: "boolean", description: "Skip registry lookups." },
      },
      required: ["command"],
    },
    annotations: { ...annotations, title: "Check install command" },
  },
  {
    name: "scan_dependencies",
    description:
      "Scan the repo's dependency manifests (package.json, requirements*.txt, pyproject.toml, Cargo.toml, go.mod), Dockerfiles, shell scripts and CI workflows for supply-chain risks. Use diffRef (e.g. main) or staged to check only newly added dependencies. Offline unless verify is true.",
    inputSchema: {
      type: "object",
      properties: {
        paths: { type: "array", items: { type: "string" }, description: "Files or folders relative to the repo root (default: whole repo)." },
        diffRef: { type: "string", description: "Only dependencies added since this git ref." },
        staged: { type: "boolean", description: "Only dependencies added in staged changes." },
        verify: { type: "boolean", description: "Also query the registries (slower, catches 404s and new packages)." },
      },
    },
    annotations: { ...annotations, title: "Scan dependencies" },
  },
];

export const TOOL_NAMES = TOOL_DEFINITIONS.map((t) => t.name);

/**
 * @param {string} text
 * @param {boolean} [isError]
 */
function result(text, isError = false) {
  return isError ? { content: [{ type: /** @type {const} */ ("text"), text }], isError: true } : { content: [{ type: /** @type {const} */ ("text"), text }] };
}

/**
 * @param {unknown} v
 * @param {string} name
 * @returns {string[]}
 */
function stringArray(v, name) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new Error(`"${name}" must be an array of strings.`);
  return v;
}

/**
 * Run one pkg-guard tool. Never throws.
 * @param {string} name
 * @param {Record<string, unknown>} args
 * @param {string} root repo root for config lookup and scans
 * @param {{ fetchImpl?: typeof fetch, nowMs?: number }} [io]
 * @returns {Promise<{ content: { type: "text", text: string }[], isError?: boolean }>}
 */
export async function handleTool(name, args, root, io = {}) {
  const a = args || {};
  const base = { cwd: root, fetchImpl: io.fetchImpl, nowMs: io.nowMs };
  try {
    if (name === "check_packages") {
      const packages = stringArray(a.packages, "packages");
      if (packages.length === 0) return result('"packages" needs at least one name.', true);
      if (packages.length > 50) return result("At most 50 packages per call.", true);
      const eco = typeof a.ecosystem === "string" ? a.ecosystem : "npm";
      const report = await checkPackages(packages, /** @type {any} */ (eco), { ...base, offline: a.offline === true });
      return result(formatReportText(report));
    }
    if (name === "check_install_command") {
      if (typeof a.command !== "string" || !a.command.trim()) return result('"command" is required.', true);
      if (a.command.length > 8000) return result('"command" is too long.', true);
      const report = await checkCommand(a.command, { ...base, offline: a.offline === true });
      if (report.checkedPackages === 0 && report.findings.length === 0) {
        return result("pkg-guard: this command installs no registry packages.");
      }
      return result(formatReportText(report));
    }
    if (name === "scan_dependencies") {
      const paths = stringArray(a.paths, "paths");
      const rootAbs = path.resolve(root);
      for (const p of paths) {
        const abs = path.resolve(rootAbs, p);
        const rel = path.relative(rootAbs, abs);
        if (rel.startsWith("..") || path.isAbsolute(rel)) return result(`Path "${p}" is outside repo root.`, true);
      }
      const diffRef = typeof a.diffRef === "string" && a.diffRef.trim() ? a.diffRef.trim() : undefined;
      if (diffRef && (diffRef.startsWith("-") || /\s/.test(diffRef))) return result(`Invalid git ref "${diffRef}".`, true);
      const report = await scanProject({
        ...base,
        paths,
        diffRef,
        staged: a.staged === true,
        verify: a.verify === true,
      });
      return result(formatReportText(report, 40) + (report.scannedFiles === 0 ? "\nNo dependency manifests found." : ""));
    }
    return result(`Unknown tool: ${name}`, true);
  } catch (e) {
    return result(`pkg-guard error: ${e instanceof Error ? e.message : String(e)}`, true);
  }
}
