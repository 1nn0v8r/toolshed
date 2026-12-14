// @ts-check
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** @typedef {"claude" | "cursor" | "codex" | "gemini" | "vscode" | "opencode" | "mcp"} HarnessId */
/** @typedef {"project" | "local" | "user"} ConfigScope */
/** @typedef {"json" | "jsonc" | "toml"} ConfigFormat */

/**
 * @typedef {Object} DiscoveredTarget
 * @property {HarnessId} harness
 * @property {string} kind
 * @property {ConfigScope} scope
 * @property {ConfigFormat} format
 * @property {string} filePath
 * @property {string} displayPath
 * @property {string} projectRoot
 */

/** @type {HarnessId[]} */
export const ALL_HARNESSES = ["claude", "cursor", "codex", "gemini", "vscode", "opencode", "mcp"];

/**
 * Project-level config candidates relative to a repo/workspace root.
 * @type {Array<{ harness: HarnessId, kind: string, scope: ConfigScope, format: ConfigFormat, relPath: string }>}
 */
const PROJECT_CANDIDATES = [
  { harness: "claude", kind: "claude-settings", scope: "project", format: "json", relPath: ".claude/settings.json" },
  { harness: "claude", kind: "claude-settings-local", scope: "local", format: "json", relPath: ".claude/settings.local.json" },
  { harness: "cursor", kind: "cursor-cli", scope: "project", format: "json", relPath: ".cursor/cli.json" },
  { harness: "cursor", kind: "cursor-hooks", scope: "project", format: "json", relPath: ".cursor/hooks.json" },
  { harness: "cursor", kind: "cursor-mcp", scope: "project", format: "json", relPath: ".cursor/mcp.json" },
  { harness: "codex", kind: "codex-config", scope: "project", format: "toml", relPath: ".codex/config.toml" },
  { harness: "gemini", kind: "gemini-settings", scope: "project", format: "json", relPath: ".gemini/settings.json" },
  { harness: "vscode", kind: "vscode-settings", scope: "project", format: "jsonc", relPath: ".vscode/settings.json" },
  { harness: "vscode", kind: "vscode-mcp", scope: "project", format: "jsonc", relPath: ".vscode/mcp.json" },
  { harness: "opencode", kind: "opencode-config", scope: "project", format: "jsonc", relPath: "opencode.json" },
  { harness: "opencode", kind: "opencode-config", scope: "project", format: "jsonc", relPath: "opencode.jsonc" },
  { harness: "opencode", kind: "opencode-config", scope: "project", format: "jsonc", relPath: ".opencode/opencode.json" },
  { harness: "mcp", kind: "mcp-config", scope: "project", format: "json", relPath: ".mcp.json" },
];

/**
 * User-level config candidates relative to home directory (checked with `--user`).
 * @type {Array<{ harness: HarnessId, kind: string, scope: ConfigScope, format: ConfigFormat, relPath: string }>}
 */
const USER_CANDIDATES = [
  { harness: "claude", kind: "claude-settings", scope: "user", format: "json", relPath: ".claude/settings.json" },
  { harness: "cursor", kind: "cursor-cli", scope: "user", format: "json", relPath: ".cursor/cli-config.json" },
  { harness: "cursor", kind: "cursor-hooks", scope: "user", format: "json", relPath: ".cursor/hooks.json" },
  { harness: "cursor", kind: "cursor-mcp", scope: "user", format: "json", relPath: ".cursor/mcp.json" },
  { harness: "codex", kind: "codex-config", scope: "user", format: "toml", relPath: ".codex/config.toml" },
  { harness: "gemini", kind: "gemini-settings", scope: "user", format: "json", relPath: ".gemini/settings.json" },
];

/**
 * Infer harness, kind, and format for an explicitly passed file path.
 * @param {string} absPath
 * @param {string} cwd
 * @returns {DiscoveredTarget | null}
 */
export function classifyExplicitFile(absPath, cwd) {
  const norm = absPath.replace(/\\/g, "/").toLowerCase();
  const base = path.basename(norm);
  const parent = path.basename(path.dirname(norm));
  const displayPath = path.relative(cwd, absPath).replace(/\\/g, "/") || path.basename(absPath);

  if (parent === ".claude" && base === "settings.local.json") {
    return {
      harness: "claude",
      kind: "claude-settings-local",
      scope: "local",
      format: "json",
      filePath: absPath,
      displayPath,
      projectRoot: path.dirname(path.dirname(absPath)),
    };
  }
  if (parent === ".claude" && base === "settings.json") {
    return {
      harness: "claude",
      kind: "claude-settings",
      scope: "project",
      format: "json",
      filePath: absPath,
      displayPath,
      projectRoot: path.dirname(path.dirname(absPath)),
    };
  }
  if (parent === ".cursor" && (base === "cli.json" || base === "cli-config.json")) {
    return {
      harness: "cursor",
      kind: "cursor-cli",
      scope: base === "cli-config.json" ? "user" : "project",
      format: "json",
      filePath: absPath,
      displayPath,
      projectRoot: path.dirname(path.dirname(absPath)),
    };
  }
  if (base === "hooks.json") {
    return {
      harness: "cursor",
      kind: "cursor-hooks",
      scope: "project",
      format: "json",
      filePath: absPath,
      displayPath,
      projectRoot: parent === ".cursor" ? path.dirname(path.dirname(absPath)) : path.dirname(absPath),
    };
  }
  if (base === "config.toml" || norm.endsWith(".toml")) {
    return {
      harness: "codex",
      kind: "codex-config",
      scope: "project",
      format: "toml",
      filePath: absPath,
      displayPath,
      projectRoot: parent === ".codex" ? path.dirname(path.dirname(absPath)) : path.dirname(absPath),
    };
  }
  if (parent === ".gemini" && base === "settings.json") {
    return {
      harness: "gemini",
      kind: "gemini-settings",
      scope: "project",
      format: "json",
      filePath: absPath,
      displayPath,
      projectRoot: path.dirname(path.dirname(absPath)),
    };
  }
  if (parent === ".vscode" && base === "settings.json") {
    return {
      harness: "vscode",
      kind: "vscode-settings",
      scope: "project",
      format: "jsonc",
      filePath: absPath,
      displayPath,
      projectRoot: path.dirname(path.dirname(absPath)),
    };
  }
  if (base === "opencode.json" || base === "opencode.jsonc") {
    return {
      harness: "opencode",
      kind: "opencode-config",
      scope: "project",
      format: "jsonc",
      filePath: absPath,
      displayPath,
      projectRoot: parent === ".opencode" ? path.dirname(path.dirname(absPath)) : path.dirname(absPath),
    };
  }
  if (base === ".mcp.json" || base === "mcp.json") {
    /** @type {HarnessId} */
    const harness = parent === ".cursor" ? "cursor" : parent === ".vscode" ? "vscode" : "mcp";
    return {
      harness,
      kind: parent === ".cursor" ? "cursor-mcp" : parent === ".vscode" ? "vscode-mcp" : "mcp-config",
      scope: "project",
      format: parent === ".vscode" ? "jsonc" : "json",
      filePath: absPath,
      displayPath,
      projectRoot: parent === ".cursor" || parent === ".vscode" ? path.dirname(path.dirname(absPath)) : path.dirname(absPath),
    };
  }
  if (base === "settings.json") {
    return {
      harness: "claude",
      kind: "claude-settings",
      scope: "project",
      format: "json",
      filePath: absPath,
      displayPath,
      projectRoot: path.dirname(absPath),
    };
  }
  return null;
}

/**
 * Discover all AI harness configuration files to audit.
 * @param {Object} opts
 * @param {string} opts.cwd
 * @param {string[]} opts.paths
 * @param {boolean} opts.includeUser
 * @param {string} [opts.homeDir]
 * @param {Set<HarnessId> | null} [opts.harnesses]
 * @returns {{ targets: DiscoveredTarget[], missingPaths: string[] }}
 */
export function discoverConfigs(opts) {
  /** @type {DiscoveredTarget[]} */
  const targets = [];
  /** @type {string[]} */
  const missingPaths = [];
  /** @type {Set<string>} */
  const seen = new Set();

  /** @param {DiscoveredTarget} target */
  const pushUnique = (target) => {
    if (opts.harnesses && !opts.harnesses.has(target.harness)) return;
    const key = path.resolve(target.filePath);
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(target);
  };

  const inputs = opts.paths.length > 0 ? opts.paths : [opts.cwd];

  for (const input of inputs) {
    const abs = path.resolve(opts.cwd, input);
    if (!fs.existsSync(abs)) {
      missingPaths.push(input);
      continue;
    }
    const stat = fs.statSync(abs);
    if (stat.isFile()) {
      const classified = classifyExplicitFile(abs, opts.cwd);
      if (classified) {
        pushUnique(classified);
      } else {
        missingPaths.push(input);
      }
      continue;
    }
    if (stat.isDirectory()) {
      for (const c of PROJECT_CANDIDATES) {
        const candidatePath = path.join(abs, c.relPath);
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
          const relFromCwd = path.relative(opts.cwd, candidatePath).replace(/\\/g, "/");
          pushUnique({
            harness: c.harness,
            kind: c.kind,
            scope: c.scope,
            format: c.format,
            filePath: candidatePath,
            displayPath: relFromCwd && !relFromCwd.startsWith("..") ? relFromCwd : c.relPath,
            projectRoot: abs,
          });
        }
      }
    }
  }

  if (opts.includeUser) {
    const home = opts.homeDir ?? os.homedir();
    for (const c of USER_CANDIDATES) {
      const candidatePath = path.join(home, c.relPath);
      if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
        pushUnique({
          harness: c.harness,
          kind: c.kind,
          scope: c.scope,
          format: c.format,
          filePath: candidatePath,
          displayPath: `~/${c.relPath}`,
          projectRoot: home,
        });
      }
    }
  }

  return { targets, missingPaths };
}
