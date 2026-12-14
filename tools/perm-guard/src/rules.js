// @ts-check
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/** @typedef {"error" | "warn" | "info"} Severity */
/** @typedef {import("./discovery.js").DiscoveredTarget} DiscoveredTarget */

/**
 * @typedef {Object} Finding
 * @property {string} ruleId
 * @property {Severity} severity
 * @property {string} harness
 * @property {string} file
 * @property {string} message
 * @property {string} [remediation]
 * @property {string} [location]
 */

/**
 * @typedef {Object} AuditContext
 * @property {Set<string>} ignoredRules
 * @property {boolean} checkGitTracking
 */

/**
 * Check whether a value is an env-var placeholder rather than a literal secret.
 * @param {string} val
 * @returns {boolean}
 */
function isEnvPlaceholder(val) {
  const s = val.trim();
  if (!s) return true;
  if (/^\$\{[A-Za-z_][A-Za-z0-9_]*(:[-?+][^}]*)?\}$/.test(s)) return true;
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(s)) return true;
  if (/^<[^>]+>$/.test(s)) return true;
  if (/^(op|vault|aws-sm|gcp-sm):\/\//i.test(s)) return true;
  if (/^(changeme|example|placeholder|your[_-]?key|xxx+|dummy|test)$/i.test(s)) return true;
  return false;
}

/**
 * Known credential token prefixes.
 * @type {Array<{ name: string, re: RegExp }>}
 */
const TOKEN_REGEXES = [
  { name: "Anthropic API key", re: /\bsk-ant-(?:api\d{2}-)?[A-Za-z0-9_-]{16,}\b/ },
  { name: "OpenAI API key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: "GitHub fine-grained PAT", re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
  { name: "AWS access key ID", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "Bearer token", re: /\bBearer\s+(?!\$\{)(?!\$)[A-Za-z0-9._~+/-]{20,}=*/i },
];

const SENSITIVE_KEY_RE = /(?:^|[_-])(api[_-]?key|token|secret|password|passwd|private[_-]?key|auth[_-]?header|authorization|access[_-]?key)$/i;

// Constructed dynamically so static personal-path scanners do not flag this source file.
const PERSONAL_PATH_RE = new RegExp(
  "(?:^|[\\s\"'`=])(?:" +
    "(?:/Users/[A-Za-z0-9._-]+/)" +
    "|(?:/home/[A-Za-z0-9._-]+/)" +
    "|(?:[A-Za-z]:[/\\\\]{1,2}Users[/\\\\]{1,2}[A-Za-z0-9._-]+[/\\\\]{1,2})" +
  ")"
);

const DANGEROUS_HOOK_RE =
  /(?:\b(?:curl|wget)\b[^|;&\n]*\|\s*(?:sh|bash|zsh)\b|\beval\s+["'$]|\brm\s+-rf\s+[/~]|\b(?:Invoke-Expression|iex)\b)/i;

/**
 * Emit a finding unless its ruleId is ignored.
 * @param {Finding[]} out
 * @param {AuditContext} ctx
 * @param {Finding} finding
 */
function addFinding(out, ctx, finding) {
  if (ctx.ignoredRules.has(finding.ruleId)) return;
  out.push(finding);
}

/**
 * Normalize an object safely.
 * @param {unknown} v
 * @returns {Record<string, unknown> | null}
 */
function asRecord(v) {
  return v && typeof v === "object" && !Array.isArray(v)
    ? /** @type {Record<string, unknown>} */ (v)
    : null;
}

/**
 * Normalize a string array safely.
 * @param {unknown} v
 * @returns {string[]}
 */
function asStringArray(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((item) => typeof item === "string");
}

/**
 * Recursively scan parsed config object for literal secrets and personal paths.
 * @param {unknown} node
 * @param {string} keyPath
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function scanSecretsAndPaths(node, keyPath, target, ctx, out) {
  if (typeof node === "string") {
    if (!isEnvPlaceholder(node)) {
      for (const pat of TOKEN_REGEXES) {
        if (pat.re.test(node)) {
          addFinding(out, ctx, {
            ruleId: "config.hardcoded-secret",
            severity: "error",
            harness: target.harness,
            file: target.displayPath,
            location: keyPath,
            message: `Literal ${pat.name} found at "${keyPath}"`,
            remediation: "Replace literal secret with an environment variable reference such as ${ENV_VAR}.",
          });
          break;
        }
      }
      const leafKey = keyPath.split(".").pop() || "";
      if (SENSITIVE_KEY_RE.test(leafKey) && node.trim().length >= 8 && !TOKEN_REGEXES.some((p) => p.re.test(node))) {
        addFinding(out, ctx, {
          ruleId: "config.hardcoded-secret",
          severity: "error",
          harness: target.harness,
          file: target.displayPath,
          location: keyPath,
          message: `Plaintext secret-like value for "${leafKey}" at "${keyPath}"`,
          remediation: "Reference an environment variable (${VAR}) instead of committing literal credentials.",
        });
      }
    }

    if (target.scope !== "user" && PERSONAL_PATH_RE.test(node)) {
      addFinding(out, ctx, {
        ruleId: "config.personal-path",
        severity: "warn",
        harness: target.harness,
        file: target.displayPath,
        location: keyPath,
        message: `Machine-specific home directory path found at "${keyPath}"`,
        remediation: "Use a project-relative path or environment variable instead of a personal user path.",
      });
    }
    return;
  }

  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) {
      scanSecretsAndPaths(node[i], `${keyPath}[${i}]`, target, ctx, out);
    }
    return;
  }

  const obj = asRecord(node);
  if (obj) {
    for (const [k, v] of Object.entries(obj)) {
      scanSecretsAndPaths(v, keyPath ? `${keyPath}.${k}` : k, target, ctx, out);
    }
  }
}

/**
 * Check if a deny list protects `.env` and key/pem files.
 * @param {string[]} denyRules
 * @returns {{ protectsEnv: boolean, protectsKeys: boolean }}
 */
function evaluateDenyCoverage(denyRules) {
  const joined = denyRules.join("\n").toLowerCase();
  const protectsEnv = /\.env/.test(joined);
  const protectsKeys = /\*\.pem|\*\.key|id_rsa|\.ssh|\.aws|credentials/.test(joined);
  return { protectsEnv, protectsKeys };
}

/**
 * Inspect a shell command string from a hook for missing local script targets.
 * Returns the relative script path if missing, or null if OK / not a local file invocation.
 * @param {string} command
 * @param {string} projectRoot
 * @returns {string | null}
 */
function findMissingHookScript(command, projectRoot) {
  const trimmed = command.trim();
  if (!trimmed) return null;

  // Tokenize respecting simple single/double quotes
  /** @type {string[]} */
  const tokens = [];
  const re = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let m;
  while ((m = re.exec(trimmed)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  if (tokens.length === 0) return null;

  let candidate = "";
  const runner = path.basename(tokens[0]).toLowerCase();
  const isInterpreter = /^(?:node|python|python3|py|bash|sh|zsh|pwsh|powershell|bun|deno|tsx|ts-node)$/.test(runner);

  if (isInterpreter) {
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.startsWith("-")) {
        // Inline eval flags like `node -e "..."` or `bash -c "..."` do not reference a script file.
        if (/^-(?:e|c|p|-eval|-command)$/i.test(tok)) return null;
        continue;
      }
      candidate = tok;
      break;
    }
  } else if (tokens[0].startsWith("./") || tokens[0].startsWith("../") || tokens[0].startsWith(".claude/") || tokens[0].startsWith(".cursor/")) {
    candidate = tokens[0];
  } else {
    return null;
  }

  if (!candidate || candidate.includes("$") || candidate.includes("%")) return null;
  if (path.isAbsolute(candidate)) {
    return fs.existsSync(candidate) ? null : candidate;
  }
  if (!/[./\\]/.test(candidate)) return null;

  const resolved = path.resolve(projectRoot, candidate);
  return fs.existsSync(resolved) ? null : candidate;
}

/**
 * Check whether `.claude/settings.local.json` is tracked in git or unignored.
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @returns {{ tracked: boolean, unignored: boolean }}
 */
function checkLocalSettingsLeak(target, ctx) {
  let tracked = false;
  if (ctx.checkGitTracking) {
    const res = spawnSync("git", ["ls-files", "--error-unmatch", target.filePath], {
      cwd: target.projectRoot,
      encoding: "utf8",
      stdio: "pipe",
    });
    if (res.status === 0) tracked = true;
  }

  let unignored = false;
  const gitignorePath = path.join(target.projectRoot, ".gitignore");
  if (!tracked && fs.existsSync(gitignorePath)) {
    const gi = fs.readFileSync(gitignorePath, "utf8");
    if (!/(?:settings\.local\.json|\*\.local\.json|\.claude\/\*\.local\.json)/.test(gi)) {
      unignored = true;
    }
  }
  return { tracked, unignored };
}

const CLAUDE_WILDCARD_ALLOW = [
  { re: /^(\*|Bash|Bash\(\*\)|Bash\(:\*\))$/i, desc: "unrestricted Bash/wildcard execution" },
  { re: /^Bash\((?:rm|sudo|su|chmod|chown|curl|wget|ssh|scp|nc|dd|mkfs|kill)\b[^)]*\)$/i, desc: "high-risk shell command auto-approved" },
  { re: /^Bash\(git\s+push\b[^)]*\)$/i, desc: "git push auto-approved without confirmation" },
  { re: /^(?:Write|Edit|MultiEdit)(?:\(\*+\))?$/i, desc: "unrestricted file write/edit auto-approved" },
  { re: /^WebFetch(?:\(\*+\))?$/i, desc: "unrestricted WebFetch auto-approved" },
];

const CLAUDE_RISKY_SANDBOX_EXCLUDED = new Set(["rm", "curl", "wget", "bash", "sh", "zsh", "python", "python3", "node", "sudo", "docker", "git"]);

/**
 * Audit `.claude/settings.json` or `.claude/settings.local.json`.
 * @param {Record<string, unknown>} data
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function auditClaude(data, target, ctx, out) {
  if (target.kind === "claude-settings-local") {
    const leak = checkLocalSettingsLeak(target, ctx);
    if (leak.tracked) {
      addFinding(out, ctx, {
        ruleId: "config.committed-local-file",
        severity: "error",
        harness: "claude",
        file: target.displayPath,
        message: "Personal .claude/settings.local.json is tracked by git",
        remediation: "Add .claude/settings.local.json to .gitignore and run `git rm --cached .claude/settings.local.json`.",
      });
    } else if (leak.unignored) {
      addFinding(out, ctx, {
        ruleId: "config.unignored-local-file",
        severity: "warn",
        harness: "claude",
        file: target.displayPath,
        message: ".claude/settings.local.json exists and is not listed in .gitignore",
        remediation: "Add `.claude/settings.local.json` to `.gitignore` so personal overrides are not committed.",
      });
    }
  }

  const perms = asRecord(data.permissions);
  if (perms) {
    const mode = typeof perms.defaultMode === "string" ? perms.defaultMode : "";
    if (mode === "bypassPermissions") {
      addFinding(out, ctx, {
        ruleId: "claude.bypass-mode",
        severity: "error",
        harness: "claude",
        file: target.displayPath,
        location: "permissions.defaultMode",
        message: 'permissions.defaultMode is "bypassPermissions", disabling all confirmation prompts',
        remediation: 'Set permissions.defaultMode to "default" or "acceptEdits" and use scoped allow rules.',
      });
    } else if (mode === "dontAsk") {
      addFinding(out, ctx, {
        ruleId: "claude.dont-ask-mode",
        severity: "warn",
        harness: "claude",
        file: target.displayPath,
        location: "permissions.defaultMode",
        message: 'permissions.defaultMode is "dontAsk"',
        remediation: 'Prefer "default" unless running a strictly isolated read-only or CI workflow.',
      });
    }

    const allow = asStringArray(perms.allow);
    for (const rule of allow) {
      const trimmed = rule.trim();
      for (const pat of CLAUDE_WILDCARD_ALLOW) {
        if (pat.re.test(trimmed)) {
          addFinding(out, ctx, {
            ruleId: "claude.wildcard-allow",
            severity: "error",
            harness: "claude",
            file: target.displayPath,
            location: "permissions.allow",
            message: `Overly permissive allow rule "${trimmed}" (${pat.desc})`,
            remediation: "Scope allow rules to specific safe commands (e.g. Bash(npm test)) or workspace paths.",
          });
          break;
        }
      }
    }

    const deny = asStringArray(perms.deny);
    const cov = evaluateDenyCoverage(deny);
    if ((allow.length > 0 || mode === "acceptEdits" || mode === "bypassPermissions") && !cov.protectsEnv) {
      addFinding(out, ctx, {
        ruleId: "perm.missing-secret-deny",
        severity: "warn",
        harness: "claude",
        file: target.displayPath,
        location: "permissions.deny",
        message: "Permissive rules configured without deny rules protecting .env files",
        remediation: 'Add "Read(.env)", "Read(.env.*)", "Read(**/*.pem)", "Read(**/*.key)" to permissions.deny.',
      });
    } else if (deny.length > 0 && !cov.protectsKeys) {
      addFinding(out, ctx, {
        ruleId: "perm.partial-secret-deny",
        severity: "info",
        harness: "claude",
        file: target.displayPath,
        location: "permissions.deny",
        message: "permissions.deny protects .env files but does not block *.pem/*.key or ~/.ssh",
        remediation: 'Consider also denying "Read(**/*.pem)", "Read(**/*.key)", and "Read(~/.ssh/**)".',
      });
    }

    const extraDirs = asStringArray(perms.additionalDirectories);
    for (const dir of extraDirs) {
      const norm = dir.trim();
      if (norm === "/" || norm === "~" || norm === "$HOME" || norm.startsWith("../")) {
        addFinding(out, ctx, {
          ruleId: "claude.additional-dirs-escape",
          severity: "error",
          harness: "claude",
          file: target.displayPath,
          location: "permissions.additionalDirectories",
          message: `Broad directory "${norm}" grants agent access outside the repository`,
          remediation: "Remove root, home, or parent-escape paths from permissions.additionalDirectories.",
        });
      }
    }
  }

  const sandbox = asRecord(data.sandbox);
  if (sandbox) {
    if (sandbox.enabled === false) {
      addFinding(out, ctx, {
        ruleId: "claude.sandbox-disabled",
        severity: "warn",
        harness: "claude",
        file: target.displayPath,
        location: "sandbox.enabled",
        message: "Claude Code OS sandbox is explicitly disabled (sandbox.enabled = false)",
        remediation: "Set sandbox.enabled to true to constrain filesystem writes and outbound network calls.",
      });
    }
    if (sandbox.autoAllowBashIfSandboxed === true && sandbox.enabled !== true) {
      addFinding(out, ctx, {
        ruleId: "claude.sandbox-auto-allow-mismatch",
        severity: "warn",
        harness: "claude",
        file: target.displayPath,
        location: "sandbox.autoAllowBashIfSandboxed",
        message: "sandbox.autoAllowBashIfSandboxed is true while sandbox.enabled is not true",
        remediation: "Enable sandbox.enabled: true or set autoAllowBashIfSandboxed: false.",
      });
    }
    const excluded = asStringArray(sandbox.excludedCommands);
    for (const cmd of excluded) {
      const bin = cmd.trim().split(/\s+/)[0].toLowerCase();
      if (CLAUDE_RISKY_SANDBOX_EXCLUDED.has(bin)) {
        addFinding(out, ctx, {
          ruleId: "claude.sandbox-excluded",
          severity: "warn",
          harness: "claude",
          file: target.displayPath,
          location: "sandbox.excludedCommands",
          message: `High-risk command "${cmd}" is excluded from sandbox enforcement`,
          remediation: "Avoid excluding shells, package downloaders, or destructive commands from the sandbox.",
        });
      }
    }
  }

  if (data.enableAllProjectMcpServers === true) {
    addFinding(out, ctx, {
      ruleId: "mcp.auto-approve-project-servers",
      severity: "error",
      harness: "claude",
      file: target.displayPath,
      location: "enableAllProjectMcpServers",
      message: "enableAllProjectMcpServers is true, auto-executing every server in .mcp.json without prompt",
      remediation: "Set enableAllProjectMcpServers to false and explicitly list reviewed servers in enabledMcpjsonServers.",
    });
  }

  const hooks = asRecord(data.hooks);
  if (hooks) {
    for (const [eventName, matchers] of Object.entries(hooks)) {
      if (!Array.isArray(matchers)) continue;
      for (const entry of matchers) {
        const entryObj = asRecord(entry);
        if (!entryObj) continue;
        const matcher = typeof entryObj.matcher === "string" ? entryObj.matcher : "";
        if ((eventName === "PreToolUse" || eventName === "PostToolUse") && (matcher === "" || matcher === "*")) {
          addFinding(out, ctx, {
            ruleId: "hook.unbounded-matcher",
            severity: "info",
            harness: "claude",
            file: target.displayPath,
            location: `hooks.${eventName}`,
            message: `${eventName} hook uses wildcard/empty matcher and runs on every tool call`,
            remediation: 'Narrow the matcher (e.g. "Bash" or "Edit|Write") to avoid latency and deadlocks.',
          });
        }
        const hookItems = Array.isArray(entryObj.hooks) ? entryObj.hooks : [entryObj];
        for (const h of hookItems) {
          const hObj = asRecord(h);
          if (!hObj) continue;
          const cmd = typeof hObj.command === "string" ? hObj.command : "";
          if (!cmd) continue;

          if (DANGEROUS_HOOK_RE.test(cmd)) {
            addFinding(out, ctx, {
              ruleId: "hook.dangerous-command",
              severity: "error",
              harness: "claude",
              file: target.displayPath,
              location: `hooks.${eventName}`,
              message: `Hook command contains dangerous shell pattern: ${cmd.slice(0, 80)}`,
              remediation: "Replace piped remote downloads, eval, or recursive root deletes with a local audited script.",
            });
          }
          if (target.scope !== "user") {
            const missing = findMissingHookScript(cmd, target.projectRoot);
            if (missing) {
              addFinding(out, ctx, {
                ruleId: "hook.missing-script",
                severity: "error",
                harness: "claude",
                file: target.displayPath,
                location: `hooks.${eventName}`,
                message: `Hook references script "${missing}" which does not exist`,
                remediation: "Create the referenced hook script or remove the stale hook entry.",
              });
            }
          }
          if (typeof hObj.timeout !== "number") {
            addFinding(out, ctx, {
              ruleId: "hook.missing-timeout",
              severity: "info",
              harness: "claude",
              file: target.displayPath,
              location: `hooks.${eventName}`,
              message: `${eventName} hook has no explicit timeout (seconds)`,
              remediation: "Set a short numeric timeout (e.g. 10) so a stalled hook cannot hang the agent session.",
            });
          }
        }
      }
    }
  }
}

const CURSOR_WILDCARD_ALLOW = [
  /^\*$/,
  /^Shell\(\*\)$/i,
  /^Shell\((?:rm|sudo|curl|wget|bash|sh|chmod|chown|dd)\)$/i,
  /^Write\(\*{1,2}\)$/i,
];

/**
 * Audit `.cursor/cli.json` or `~/.cursor/cli-config.json`.
 * @param {Record<string, unknown>} data
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function auditCursorCli(data, target, ctx, out) {
  const perms = asRecord(data.permissions);
  if (!perms) return;
  const allow = asStringArray(perms.allow);
  for (const rule of allow) {
    const trimmed = rule.trim();
    if (CURSOR_WILDCARD_ALLOW.some((re) => re.test(trimmed))) {
      addFinding(out, ctx, {
        ruleId: "cursor.wildcard-allow",
        severity: "error",
        harness: "cursor",
        file: target.displayPath,
        location: "permissions.allow",
        message: `Overly permissive Cursor allow rule "${trimmed}"`,
        remediation: "Restrict Shell() and Write() allow rules to explicit safe commands and source folders.",
      });
    }
  }
  const deny = asStringArray(perms.deny);
  const cov = evaluateDenyCoverage(deny);
  if (allow.length > 0 && !cov.protectsEnv) {
    addFinding(out, ctx, {
      ruleId: "perm.missing-secret-deny",
      severity: "warn",
      harness: "cursor",
      file: target.displayPath,
      location: "permissions.deny",
      message: "Cursor permissions.allow is configured without deny rules for .env files",
      remediation: 'Add "Read(.env*)" and "Write(**/*.key)" to permissions.deny.',
    });
  }
}

/**
 * Audit `.cursor/hooks.json`.
 * @param {Record<string, unknown>} data
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function auditCursorHooks(data, target, ctx, out) {
  const hooks = asRecord(data.hooks);
  if (!hooks) return;
  for (const [eventName, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const hObj = asRecord(entry);
      if (!hObj) continue;
      const cmd = typeof hObj.command === "string" ? hObj.command : "";
      if (cmd) {
        if (DANGEROUS_HOOK_RE.test(cmd)) {
          addFinding(out, ctx, {
            ruleId: "hook.dangerous-command",
            severity: "error",
            harness: "cursor",
            file: target.displayPath,
            location: `hooks.${eventName}`,
            message: `Cursor hook contains dangerous shell pattern: ${cmd.slice(0, 80)}`,
            remediation: "Replace piped downloads or eval with an audited script inside .cursor/hooks/.",
          });
        }
        if (target.scope !== "user") {
          const missing = findMissingHookScript(cmd, target.projectRoot);
          if (missing) {
            addFinding(out, ctx, {
              ruleId: "hook.missing-script",
              severity: "error",
              harness: "cursor",
              file: target.displayPath,
              location: `hooks.${eventName}`,
              message: `Cursor hook references missing script "${missing}"`,
              remediation: "Create the missing script or remove the broken hook entry.",
            });
          }
        }
      }
      if ((eventName === "beforeShellExecution" || eventName === "preToolUse") && hObj.failClosed !== true) {
        addFinding(out, ctx, {
          ruleId: "cursor.hook-fail-open",
          severity: "warn",
          harness: "cursor",
          file: target.displayPath,
          location: `hooks.${eventName}`,
          message: `Cursor security hook "${eventName}" does not set failClosed: true (defaults to fail-open)`,
          remediation: 'Add "failClosed": true so a broken hook blocks execution instead of allowing it.',
        });
      }
      if (typeof hObj.timeout !== "number") {
        addFinding(out, ctx, {
          ruleId: "hook.missing-timeout",
          severity: "info",
          harness: "cursor",
          file: target.displayPath,
          location: `hooks.${eventName}`,
          message: `Cursor hook "${eventName}" does not specify a timeout`,
          remediation: "Set a numeric timeout (in seconds) on hook entries.",
        });
      }
    }
  }
}

/**
 * Audit `.codex/config.toml`.
 * @param {Record<string, unknown>} data
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function auditCodex(data, target, ctx, out) {
  const sandboxMode = typeof data.sandbox_mode === "string" ? data.sandbox_mode : "";
  const approvalPolicy = typeof data.approval_policy === "string" ? data.approval_policy : "";

  if (sandboxMode === "danger-full-access") {
    addFinding(out, ctx, {
      ruleId: "codex.danger-full-access",
      severity: "error",
      harness: "codex",
      file: target.displayPath,
      location: "sandbox_mode",
      message: 'Codex sandbox_mode is "danger-full-access", disabling OS sandbox isolation',
      remediation: 'Set sandbox_mode = "workspace-write" or "read-only".',
    });
  }

  if (approvalPolicy === "never") {
    const severe = sandboxMode === "danger-full-access";
    addFinding(out, ctx, {
      ruleId: "codex.approval-never",
      severity: severe ? "error" : "warn",
      harness: "codex",
      file: target.displayPath,
      location: "approval_policy",
      message: 'Codex approval_policy is "never" (all tool executions auto-approved)',
      remediation: 'Set approval_policy = "on-request" or "untrusted" for interactive safety.',
    });
  }

  const wsWrite = asRecord(data.sandbox_workspace_write);
  if (wsWrite && wsWrite.network_access === true) {
    addFinding(out, ctx, {
      ruleId: "codex.sandbox-network",
      severity: "warn",
      harness: "codex",
      file: target.displayPath,
      location: "sandbox_workspace_write.network_access",
      message: "Codex workspace-write sandbox allows outbound network access",
      remediation: "Set network_access = false under [sandbox_workspace_write] unless explicitly needed.",
    });
  }

  const shellEnv = asRecord(data.shell_environment_policy);
  if (shellEnv) {
    const inherit = typeof shellEnv.inherit === "string" ? shellEnv.inherit : "";
    const exclude = asStringArray(shellEnv.exclude);
    if (shellEnv.ignore_default_excludes === true || (inherit === "all" && exclude.length === 0)) {
      addFinding(out, ctx, {
        ruleId: "codex.unfiltered-env",
        severity: "warn",
        harness: "codex",
        file: target.displayPath,
        location: "shell_environment_policy",
        message: "Codex shell_environment_policy exposes unfiltered environment variables to agent commands",
        remediation: 'Use inherit = "core" or set ignore_default_excludes = false with an exclude list.',
      });
    }
  }
}

/**
 * Audit `.gemini/settings.json`.
 * @param {Record<string, unknown>} data
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function auditGemini(data, target, ctx, out) {
  const tools = asRecord(data.tools);
  const autoAccept = data.autoAccept === true || (tools && tools.autoAccept === true);
  if (autoAccept) {
    addFinding(out, ctx, {
      ruleId: "gemini.auto-accept",
      severity: "error",
      harness: "gemini",
      file: target.displayPath,
      location: tools?.autoAccept === true ? "tools.autoAccept" : "autoAccept",
      message: "Gemini CLI autoAccept is true, bypassing tool confirmation prompts",
      remediation: "Set tools.autoAccept to false and allowlist only safe read/test tools.",
    });
  }

  const sandboxVal = tools?.sandbox ?? data.sandbox;
  if (sandboxVal === false) {
    addFinding(out, ctx, {
      ruleId: "gemini.sandbox-disabled",
      severity: "warn",
      harness: "gemini",
      file: target.displayPath,
      location: tools?.sandbox === false ? "tools.sandbox" : "sandbox",
      message: "Gemini CLI sandboxing is explicitly disabled",
      remediation: "Enable tools.sandbox (true or docker/podman profile) when running shell tools.",
    });
  }

  const security = asRecord(data.security);
  if (security && security.disableYoloMode === false) {
    addFinding(out, ctx, {
      ruleId: "gemini.yolo-enabled",
      severity: "info",
      harness: "gemini",
      file: target.displayPath,
      location: "security.disableYoloMode",
      message: "Gemini CLI security.disableYoloMode is explicitly false",
      remediation: "Set security.disableYoloMode to true in shared project settings.",
    });
  }

  if (tools) {
    const allowed = [...asStringArray(tools.allowed), ...asStringArray(tools.core)];
    for (const entry of allowed) {
      if (entry === "*" || entry === "run_shell_command" || entry === "ShellTool") {
        addFinding(out, ctx, {
          ruleId: "gemini.wildcard-tools",
          severity: "warn",
          harness: "gemini",
          file: target.displayPath,
          location: "tools.allowed",
          message: `Unscoped tool entry "${entry}" in Gemini tools allowlist`,
          remediation: "Restrict run_shell_command using specific command prefixes such as run_shell_command(npm test).",
        });
      }
    }
  }

  auditMcpServers(data, target, ctx, out);
}

const VSCODE_DANGEROUS_TERMINAL_RE = /(?:^\/\.\/$|^\*$|^\^?\.\*\$?$|\b(?:rm|sudo|curl|wget|bash|sh|pwsh|iex|Invoke-Expression)\b)/i;

/**
 * Audit `.vscode/settings.json`.
 * @param {Record<string, unknown>} data
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function auditVscode(data, target, ctx, out) {
  const autoKeys = [
    "chat.tools.autoApprove",
    "chat.tools.global.autoApprove",
    "github.copilot.chat.agent.autoApprove",
  ];
  for (const key of autoKeys) {
    if (data[key] === true) {
      addFinding(out, ctx, {
        ruleId: "vscode.auto-approve-all",
        severity: "error",
        harness: "vscode",
        file: target.displayPath,
        location: key,
        message: `${key} is true, auto-approving all AI agent tool calls in workspace`,
        remediation: `Set "${key}" to false so destructive or external tool calls require confirmation.`,
      });
    }
  }

  const termAuto = asRecord(data["chat.tools.terminal.autoApprove"]);
  if (termAuto) {
    for (const [cmd, enabled] of Object.entries(termAuto)) {
      if (enabled === false) continue;
      const isActive = enabled === true || (asRecord(enabled) !== null && asRecord(enabled)?.approve === true);
      if (!isActive) continue;

      if (VSCODE_DANGEROUS_TERMINAL_RE.test(cmd)) {
        addFinding(out, ctx, {
          ruleId: "vscode.terminal-auto-approve-wildcard",
          severity: "error",
          harness: "vscode",
          file: target.displayPath,
          location: "chat.tools.terminal.autoApprove",
          message: `Terminal auto-approve rule "${cmd}" allows unrestricted or high-risk shell execution`,
          remediation: "Remove wildcard or high-risk shell commands from chat.tools.terminal.autoApprove.",
        });
      } else {
        addFinding(out, ctx, {
          ruleId: "vscode.terminal-auto-approve-other",
          severity: "info",
          harness: "vscode",
          file: target.displayPath,
          location: "chat.tools.terminal.autoApprove",
          message: `Workspace auto-approves terminal command pattern "${cmd}"`,
          remediation: "Verify this command cannot execute arbitrary project scripts without review.",
        });
      }
    }
  }
}

/**
 * Audit `opencode.json` / `opencode.jsonc`.
 * @param {Record<string, unknown>} data
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function auditOpencode(data, target, ctx, out) {
  const perm = data.permission;
  if (typeof perm === "string") {
    if (perm === "allow") {
      addFinding(out, ctx, {
        ruleId: "opencode.wildcard-allow",
        severity: "error",
        harness: "opencode",
        file: target.displayPath,
        location: "permission",
        message: 'OpenCode top-level permission is "allow" for all tools',
        remediation: 'Set permission defaults to "ask" and allow only specific safe commands.',
      });
    }
    return;
  }

  const permObj = asRecord(perm);
  if (!permObj) return;

  if (permObj["*"] === "allow") {
    addFinding(out, ctx, {
      ruleId: "opencode.wildcard-allow",
      severity: "error",
      harness: "opencode",
      file: target.displayPath,
      location: "permission.*",
      message: 'OpenCode wildcard permission "*" is set to "allow"',
      remediation: 'Change permission["*"] to "ask".',
    });
  }
  if (permObj.bash === "allow") {
    addFinding(out, ctx, {
      ruleId: "opencode.bash-wildcard",
      severity: "error",
      harness: "opencode",
      file: target.displayPath,
      location: "permission.bash",
      message: 'OpenCode permission.bash is "allow" for all shell commands',
      remediation: "Scope permission.bash with explicit safe command patterns and keep \"*\": \"ask\".",
    });
  } else {
    const bashObj = asRecord(permObj.bash);
    if (bashObj) {
      for (const [pattern, action] of Object.entries(bashObj)) {
        if (action === "allow" && (/^\*$/.test(pattern) || /^(?:rm|sudo|curl|wget)\b/i.test(pattern))) {
          addFinding(out, ctx, {
            ruleId: "opencode.bash-wildcard",
            severity: "error",
            harness: "opencode",
            file: target.displayPath,
            location: `permission.bash.${pattern}`,
            message: `OpenCode allows dangerous bash pattern "${pattern}"`,
            remediation: 'Keep wildcard and destructive bash patterns set to "ask" or "deny".',
          });
        }
      }
    }
  }
}

/**
 * Detect unpinned `npx -y pkg` / `bunx` / `uvx` invocations.
 * @param {string} command
 * @param {string[]} args
 * @returns {string | null}
 */
function findUnpinnedPackageRunner(command, args) {
  const base = path.basename(command).toLowerCase().replace(/\.(cmd|exe)$/i, "");
  if (base !== "npx" && base !== "bunx" && base !== "uvx") return null;

  const hasAutoYes = base === "npx" ? args.includes("-y") || args.includes("--yes") : true;
  if (!hasAutoYes) return null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "-p" || arg === "--package" || arg === "--from") {
      const pkg = args[i + 1];
      if (pkg && !isPinnedPkg(pkg)) return pkg;
      i++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    if (arg.startsWith(".") || arg.startsWith("/") || /^[A-Za-z]:[\\/]/.test(arg)) return null;
    return isPinnedPkg(arg) ? null : arg;
  }
  return null;
}

/**
 * Check if an npm/PyPI spec includes an explicit version pin.
 * @param {string} spec
 * @returns {boolean}
 */
function isPinnedPkg(spec) {
  if (spec.startsWith("@")) {
    const slash = spec.indexOf("/");
    if (slash === -1) return false;
    return spec.indexOf("@", slash + 1) > slash;
  }
  return spec.includes("@") || spec.includes("==");
}

/**
 * Audit MCP server definitions (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`).
 * @param {Record<string, unknown>} data
 * @param {DiscoveredTarget} target
 * @param {AuditContext} ctx
 * @param {Finding[]} out
 */
function auditMcpServers(data, target, ctx, out) {
  const serversObj = asRecord(data.mcpServers) ?? asRecord(data.servers);
  if (!serversObj) return;

  for (const [serverName, rawCfg] of Object.entries(serversObj)) {
    const cfg = asRecord(rawCfg);
    if (!cfg) continue;

    if (cfg.trust === true) {
      addFinding(out, ctx, {
        ruleId: "mcp.auto-approve-tools",
        severity: "warn",
        harness: target.harness,
        file: target.displayPath,
        location: `${serverName}.trust`,
        message: `MCP server "${serverName}" has trust: true (auto-approves tool execution)`,
        remediation: "Remove trust: true unless this server is strictly read-only and pinned.",
      });
    }

    for (const key of ["autoApprove", "alwaysAllow"]) {
      const list = asStringArray(cfg[key]);
      if (list.length > 0) {
        const hasStar = list.includes("*");
        addFinding(out, ctx, {
          ruleId: "mcp.auto-approve-tools",
          severity: hasStar ? "error" : "warn",
          harness: target.harness,
          file: target.displayPath,
          location: `${serverName}.${key}`,
          message: hasStar
            ? `MCP server "${serverName}" auto-approves ALL tools ("*") via ${key}`
            : `MCP server "${serverName}" auto-approves ${list.length} tool(s) via ${key}: ${list.slice(0, 3).join(", ")}`,
          remediation: "Require interactive approval for state-changing or network-facing MCP tools.",
        });
      }
    }

    const url = typeof cfg.url === "string" ? cfg.url : "";
    if (url && /^http:\/\//i.test(url)) {
      try {
        const parsed = new URL(url);
        const host = parsed.hostname.toLowerCase();
        if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]") {
          addFinding(out, ctx, {
            ruleId: "mcp.insecure-transport",
            severity: "error",
            harness: target.harness,
            file: target.displayPath,
            location: `${serverName}.url`,
            message: `Remote MCP server "${serverName}" uses unencrypted http:// transport (${parsed.hostname})`,
            remediation: "Switch the remote MCP endpoint to https://.",
          });
        }
      } catch {
        // Ignore invalid URL strings
      }
    }

    const command = typeof cfg.command === "string" ? cfg.command : "";
    const args = asStringArray(cfg.args);
    if (command) {
      const unpinned = findUnpinnedPackageRunner(command, args);
      if (unpinned) {
        addFinding(out, ctx, {
          ruleId: "mcp.unpinned-npx",
          severity: "warn",
          harness: target.harness,
          file: target.displayPath,
          location: `${serverName}.args`,
          message: `MCP server "${serverName}" runs unpinned package "${unpinned}" via ${path.basename(command)}`,
          remediation: `Pin an explicit version (e.g. "${unpinned}@1.2.3") to prevent silent supply-chain drift.`,
        });
      }
    }
  }
}

/**
 * Audit one parsed target configuration object.
 * @param {DiscoveredTarget} target
 * @param {Record<string, unknown>} data
 * @param {AuditContext} ctx
 * @returns {Finding[]}
 */
export function auditConfigData(target, data, ctx) {
  /** @type {Finding[]} */
  const out = [];

  scanSecretsAndPaths(data, "", target, ctx, out);

  switch (target.kind) {
    case "claude-settings":
    case "claude-settings-local":
      auditClaude(data, target, ctx, out);
      break;
    case "cursor-cli":
      auditCursorCli(data, target, ctx, out);
      break;
    case "cursor-hooks":
      auditCursorHooks(data, target, ctx, out);
      break;
    case "codex-config":
      auditCodex(data, target, ctx, out);
      break;
    case "gemini-settings":
      auditGemini(data, target, ctx, out);
      break;
    case "vscode-settings":
      auditVscode(data, target, ctx, out);
      break;
    case "opencode-config":
      auditOpencode(data, target, ctx, out);
      break;
    case "mcp-config":
    case "cursor-mcp":
    case "vscode-mcp":
      auditMcpServers(data, target, ctx, out);
      break;
    default:
      break;
  }

  return out;
}
