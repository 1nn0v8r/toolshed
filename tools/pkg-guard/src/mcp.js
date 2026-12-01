#!/usr/bin/env node
// @ts-check
// Zero-dependency MCP server (stdio, newline-delimited JSON-RPC 2.0) exposing
// pkg-guard's check_packages, check_install_command and scan_dependencies.
// Runs straight from a git checkout or a Claude Code plugin: no npm install.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { TOOL_DEFINITIONS, handleTool } from "./mcp-tools.js";

const SUPPORTED_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const VERSION = (() => {
  try {
    const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return JSON.parse(fs.readFileSync(pkg, "utf8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

const INSTRUCTIONS =
  "pkg-guard catches hallucinated, typosquatted and risky packages. Call check_packages before you suggest or add any dependency you have not verified in this repo, and check_install_command before running an install. Treat ERROR findings as blocking: do not install, find the correct package name instead.";

/**
 * Create a JSON-RPC message handler. Exposed for tests.
 * @param {{ root?: string, fetchImpl?: typeof fetch, nowMs?: number }} [opts]
 * @returns {(msg: any) => Promise<any | null>} returns the response, or null for notifications
 */
export function createHandler(opts = {}) {
  const root = opts.root || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  return async function handle(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return msg && msg.id !== undefined ? error(msg.id ?? null, -32600, "Invalid Request") : null;
    }
    const isNotification = msg.id === undefined || msg.id === null;
    const id = msg.id;
    const params = msg.params && typeof msg.params === "object" ? msg.params : {};

    switch (msg.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return ok(id, {
          protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "pkg-guard", title: "pkg-guard supply-chain checks", version: VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case "ping":
        return isNotification ? null : ok(id, {});
      case "tools/list":
        return ok(id, { tools: TOOL_DEFINITIONS });
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
        if (!TOOL_DEFINITIONS.some((t) => t.name === name)) return error(id, -32602, `Unknown tool: ${name}`);
        return ok(id, await handleTool(name, args, root, { fetchImpl: opts.fetchImpl, nowMs: opts.nowMs }));
      }
      default:
        if (isNotification) return null;
        return error(id, -32601, `Method not found: ${msg.method}`);
    }
  };
}

/** @param {any} id @param {any} res */
function ok(id, res) {
  return { jsonrpc: "2.0", id, result: res };
}

/** @param {any} id @param {number} code @param {string} message */
function error(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

/** Serve over stdin/stdout until stdin closes. */
export function serve() {
  const handle = createHandler();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  /** @param {any} m */
  const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
  rl.on("line", async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send(error(null, -32700, "Parse error"));
      return;
    }
    const batch = Array.isArray(msg) ? msg : [msg];
    for (const m of batch) {
      try {
        const res = await handle(m);
        if (res) send(res);
      } catch (e) {
        if (m && m.id !== undefined) send(error(m.id, -32603, e instanceof Error ? e.message : String(e)));
      }
    }
  });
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

if (isMain()) serve();
