// @ts-check
import fs from "node:fs";
import path from "node:path";

/**
 * @typedef {"claude" | "cursor" | "codex" | "gemini" | "vscode"} InitHarness
 */

/** @type {Record<InitHarness, { relPath: string, content: string }>} */
const BASELINES = {
  claude: {
    relPath: ".claude/settings.json",
    content:
      JSON.stringify(
        {
          permissions: {
            defaultMode: "default",
            allow: ["Bash(npm test)", "Bash(git status)", "Bash(git diff *)"],
            deny: [
              "Read(.env)",
              "Read(.env.*)",
              "Read(**/.env*)",
              "Read(**/*.pem)",
              "Read(**/*.key)",
              "Read(~/.ssh/**)",
              "Read(~/.aws/**)",
              "Edit(.env*)",
              "Bash(rm -rf *)",
              "Bash(curl *)",
              "Bash(git push --force *)",
            ],
          },
          sandbox: {
            enabled: true,
            autoAllowBashIfSandboxed: false,
          },
          enableAllProjectMcpServers: false,
        },
        null,
        2
      ) + "\n",
  },
  cursor: {
    relPath: ".cursor/cli.json",
    content:
      JSON.stringify(
        {
          permissions: {
            allow: ["Read(src/**)", "Shell(git status)", "Shell(npm test)"],
            deny: [
              "Read(.env*)",
              "Read(**/*.pem)",
              "Read(**/*.key)",
              "Write(**/*.key)",
              "Shell(rm)",
              "Shell(curl)",
            ],
          },
        },
        null,
        2
      ) + "\n",
  },
  codex: {
    relPath: ".codex/config.toml",
    content: [
      'approval_policy = "on-request"',
      'sandbox_mode = "workspace-write"',
      "",
      "[sandbox_workspace_write]",
      "network_access = false",
      "",
      "[shell_environment_policy]",
      'inherit = "core"',
      "ignore_default_excludes = false",
      "",
    ].join("\n"),
  },
  gemini: {
    relPath: ".gemini/settings.json",
    content:
      JSON.stringify(
        {
          tools: {
            autoAccept: false,
            sandbox: true,
          },
          security: {
            disableYoloMode: true,
          },
        },
        null,
        2
      ) + "\n",
  },
  vscode: {
    relPath: ".vscode/settings.json",
    content:
      JSON.stringify(
        {
          "chat.tools.autoApprove": false,
          "chat.tools.global.autoApprove": false,
        },
        null,
        2
      ) + "\n",
  },
};

/**
 * Validate whether a harness ID supports `init`.
 * @param {string} id
 * @returns {id is InitHarness}
 */
export function isInitHarness(id) {
  return Object.prototype.hasOwnProperty.call(BASELINES, id);
}

/**
 * Render or write a hardened baseline configuration for the given harness.
 * @param {Object} opts
 * @param {InitHarness} opts.harness
 * @param {string} opts.cwd
 * @param {boolean} opts.write
 * @param {boolean} opts.force
 * @returns {{ ok: boolean, relPath: string, absPath: string, content: string, written: boolean, error?: string }}
 */
export function runInit(opts) {
  const tmpl = BASELINES[opts.harness];
  const absPath = path.join(opts.cwd, tmpl.relPath);
  if (!opts.write) {
    return {
      ok: true,
      relPath: tmpl.relPath,
      absPath,
      content: tmpl.content,
      written: false,
    };
  }

  if (fs.existsSync(absPath) && !opts.force) {
    return {
      ok: false,
      relPath: tmpl.relPath,
      absPath,
      content: tmpl.content,
      written: false,
      error: `Refusing to overwrite existing file ${tmpl.relPath} (pass --force to overwrite)`,
    };
  }

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, tmpl.content, "utf8");
  return {
    ok: true,
    relPath: tmpl.relPath,
    absPath,
    content: tmpl.content,
    written: true,
  };
}
