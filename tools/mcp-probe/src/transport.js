// @ts-check
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

/**
 * @typedef {import('./config.js').ServerSpec} ServerSpec
 *
 * @typedef {{
 *   lineNumber: number,
 *   text: string,
 *   reason: "non-json" | "non-jsonrpc" | "lsp-framing",
 * }} WireViolation
 *
 * @typedef {{
 *   jsonrpc?: string,
 *   id?: string | number | null,
 *   method?: string,
 *   params?: unknown,
 *   result?: unknown,
 *   error?: { code?: number, message?: string, data?: unknown },
 * }} JsonRpcMessage
 *
 * @typedef {{
 *   transport: "stdio" | "http",
 *   stdoutPollution: WireViolation[],
 *   lspFramingCount: number,
 *   notificationReplies: JsonRpcMessage[],
 *   unexpectedMessages: JsonRpcMessage[],
 *   serverNotifications: JsonRpcMessage[],
 *   stderrLines: string[],
 *   exitCode: number | null,
 *   signal: string | null,
 * }} WireCapture
 *
 * @typedef {{
 *   kind: "stdio" | "http",
 *   request: (method: string, params?: unknown) => Promise<{
 *     response: JsonRpcMessage,
 *     durationMs: number,
 *   }>,
 *   notify: (method: string, params?: unknown) => Promise<void>,
 *   waitQuiet: (ms?: number) => Promise<void>,
 *   getCapture: () => WireCapture,
 *   close: () => Promise<WireCapture>,
 * }} McpClientSession
 */

const MAX_STDERR_LINES = 200;
const MAX_VIOLATIONS = 50;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * Strip ANSI escape codes and cap string length for readable diagnostics.
 * @param {string} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
function sanitizeSnippet(raw, maxLen = 200) {
  const clean = raw.replace(ANSI_RE, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}...` : clean;
}

/**
 * Merge env variables onto process.env.
 * @param {Record<string, string> | undefined} envConfig
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildChildEnv(envConfig, baseEnv = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const merged = { ...baseEnv };
  if (!envConfig) return merged;
  for (const [k, v] of Object.entries(envConfig)) {
    merged[k] = v;
  }
  return merged;
}

/**
 * On Windows, resolve bare commands (e.g. `npx`, `uvx`) via PATH/PATHEXT so `.cmd`/`.bat`
 * wrappers run without `shell: true` (avoids Node DEP0190 warnings and argument-splitting bugs).
 * @param {string} command
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ command: string, args: string[] }}
 */
export function resolveCommand(command, args, env = process.env) {
  if (process.platform !== "win32") {
    return { command, args };
  }

  let resolved = command;
  const hasSep = command.includes("\\") || command.includes("/");
  const hasExt = path.extname(command) !== "";

  if (!hasSep && !hasExt) {
    const pathDirs = (env.PATH ?? env.Path ?? "").split(path.delimiter).filter(Boolean);
    const pathext = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
    outer: for (const dir of pathDirs) {
      for (const ext of pathext) {
        const candidateLower = path.join(dir, `${command}${ext.toLowerCase()}`);
        const candidateOrig = path.join(dir, `${command}${ext}`);
        if (existsSync(candidateLower)) {
          resolved = candidateLower;
          break outer;
        }
        if (existsSync(candidateOrig)) {
          resolved = candidateOrig;
          break outer;
        }
      }
    }
  }

  const lower = resolved.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const comspec = env.ComSpec ?? "cmd.exe";
    return { command: comspec, args: ["/d", "/c", resolved, ...args] };
  }
  return { command: resolved, args };
}

/**
 * Connect to an MCP server over stdio and capture all stdout/stderr wire behavior.
 * @param {ServerSpec} spec
 * @param {number} defaultTimeoutMs
 * @returns {Promise<McpClientSession>}
 */
export function createStdioSession(spec, defaultTimeoutMs) {
  if (!spec.command) {
    return Promise.reject(new Error("Stdio session requires a command"));
  }

  const childEnv = buildChildEnv(spec.env);
  const resolved = resolveCommand(spec.command, spec.args ?? [], childEnv);
  const child = spawn(resolved.command, resolved.args, {
    cwd: spec.cwd || process.cwd(),
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  /** @type {WireCapture} */
  const capture = {
    transport: "stdio",
    stdoutPollution: [],
    lspFramingCount: 0,
    notificationReplies: [],
    unexpectedMessages: [],
    serverNotifications: [],
    stderrLines: [],
    exitCode: null,
    signal: null,
  };

  /** @type {Map<string | number, {
   *   resolve: (val: { response: JsonRpcMessage, durationMs: number }) => void,
   *   reject: (err: Error) => void,
   *   timer: NodeJS.Timeout,
   *   startedAt: number,
   * }>} */
  const pending = new Map();

  let nextId = 1;
  let lineNumber = 0;
  let stdoutRemainder = "";
  let stderrRemainder = "";
  let closed = false;
  let exited = false;
  let spawnError = /** @type {Error | null} */ (null);
  let notificationWindowUntil = 0;

  /** @param {string} reason */
  const rejectAllPending = (reason) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      pending.delete(id);
      entry.reject(new Error(reason));
    }
  };

  /** @param {string} line */
  const handleStdoutLine = (line) => {
    lineNumber += 1;
    if (!line.trim()) return;

    if (/^Content-Length:\s*\d+/i.test(line)) {
      capture.lspFramingCount += 1;
      if (capture.stdoutPollution.length < MAX_VIOLATIONS) {
        capture.stdoutPollution.push({
          lineNumber,
          text: sanitizeSnippet(line),
          reason: "lsp-framing",
        });
      }
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (capture.stdoutPollution.length < MAX_VIOLATIONS) {
        capture.stdoutPollution.push({
          lineNumber,
          text: sanitizeSnippet(line),
          reason: "non-json",
        });
      }
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      if (capture.stdoutPollution.length < MAX_VIOLATIONS) {
        capture.stdoutPollution.push({
          lineNumber,
          text: sanitizeSnippet(line),
          reason: "non-jsonrpc",
        });
      }
      return;
    }

    const msg = /** @type {JsonRpcMessage} */ (parsed);
    const hasJsonRpc = msg.jsonrpc === "2.0";
    const hasId = msg.id !== undefined && msg.id !== null;
    const isMethod = typeof msg.method === "string";

    if (!hasJsonRpc || (!hasId && !isMethod && msg.error === undefined && msg.result === undefined)) {
      if (capture.stdoutPollution.length < MAX_VIOLATIONS) {
        capture.stdoutPollution.push({
          lineNumber,
          text: sanitizeSnippet(line),
          reason: "non-jsonrpc",
        });
      }
      return;
    }

    // Response to a pending request
    if (hasId && pending.has(/** @type {string | number} */ (msg.id))) {
      const idKey = /** @type {string | number} */ (msg.id);
      const entry = pending.get(idKey);
      if (entry) {
        clearTimeout(entry.timer);
        pending.delete(idKey);
        entry.resolve({
          response: msg,
          durationMs: Math.round((performance.now() - entry.startedAt) * 100) / 100,
        });
      }
      return;
    }

    // Server-to-client notification (no id, has method)
    if (!hasId && isMethod) {
      if (capture.serverNotifications.length < MAX_VIOLATIONS) {
        capture.serverNotifications.push(msg);
      }
      return;
    }

    // Response with null/unmatched id right after sending a notification
    if (
      (msg.result !== undefined || msg.error !== undefined) &&
      performance.now() <= notificationWindowUntil
    ) {
      if (capture.notificationReplies.length < MAX_VIOLATIONS) {
        capture.notificationReplies.push(msg);
      }
      return;
    }

    if (capture.unexpectedMessages.length < MAX_VIOLATIONS) {
      capture.unexpectedMessages.push(msg);
    }
  };

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => {
    stdoutRemainder += chunk;
    let idx;
    while ((idx = stdoutRemainder.indexOf("\n")) !== -1) {
      const line = stdoutRemainder.slice(0, idx).replace(/\r$/, "");
      stdoutRemainder = stdoutRemainder.slice(idx + 1);
      handleStdoutLine(line);
    }
  });

  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk) => {
    stderrRemainder += chunk;
    let idx;
    while ((idx = stderrRemainder.indexOf("\n")) !== -1) {
      const line = stderrRemainder.slice(0, idx).replace(/\r$/, "");
      stderrRemainder = stderrRemainder.slice(idx + 1);
      if (line.trim() && capture.stderrLines.length < MAX_STDERR_LINES) {
        capture.stderrLines.push(sanitizeSnippet(line, 300));
      }
    }
  });

  /** @type {Promise<void>} */
  const exitPromise = new Promise((resolve) => {
    child.on("error", (err) => {
      spawnError = err;
      exited = true;
      rejectAllPending(`Failed to start MCP server "${spec.command}": ${err.message}`);
      resolve();
    });

    child.on("exit", (code, signal) => {
      exited = true;
      capture.exitCode = code;
      capture.signal = signal;
      if (stdoutRemainder.trim()) {
        handleStdoutLine(stdoutRemainder.replace(/\r$/, ""));
        stdoutRemainder = "";
      }
      if (stderrRemainder.trim() && capture.stderrLines.length < MAX_STDERR_LINES) {
        capture.stderrLines.push(sanitizeSnippet(stderrRemainder.replace(/\r$/, ""), 300));
        stderrRemainder = "";
      }
      if (!closed && pending.size > 0) {
        const stderrTail = capture.stderrLines.slice(-5).join(" | ");
        const extra = stderrTail ? ` (stderr: ${stderrTail})` : "";
        rejectAllPending(
          `MCP server exited prematurely (code=${code ?? "null"}, signal=${signal ?? "none"})${extra}`
        );
      }
      resolve();
    });
  });

  /** @type {McpClientSession} */
  const session = {
    kind: "stdio",
    async request(method, params) {
      if (spawnError) throw spawnError;
      if (exited || closed) {
        throw new Error(`Cannot send "${method}": MCP server process is not running`);
      }
      const id = nextId++;
      const payload =
        params === undefined
          ? { jsonrpc: "2.0", id, method }
          : { jsonrpc: "2.0", id, method, params };
      const line = JSON.stringify(payload) + "\n";

      return new Promise((resolve, reject) => {
        const startedAt = performance.now();
        const timer = setTimeout(() => {
          pending.delete(id);
          const stderrTail = capture.stderrLines.slice(-4).join(" | ");
          const suffix = stderrTail ? ` (stderr: ${stderrTail})` : "";
          reject(new Error(`Timeout after ${defaultTimeoutMs}ms waiting for "${method}"${suffix}`));
        }, defaultTimeoutMs);
        timer.unref?.();

        pending.set(id, { resolve, reject, timer, startedAt });
        try {
          child.stdin?.write(line);
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },

    async notify(method, params) {
      if (spawnError || exited || closed) return;
      const payload =
        params === undefined
          ? { jsonrpc: "2.0", method }
          : { jsonrpc: "2.0", method, params };
      notificationWindowUntil = performance.now() + 150;
      child.stdin?.write(JSON.stringify(payload) + "\n");
    },

    async waitQuiet(ms = 60) {
      await new Promise((r) => setTimeout(r, ms));
    },

    getCapture() {
      return {
        ...capture,
        stdoutPollution: [...capture.stdoutPollution],
        notificationReplies: [...capture.notificationReplies],
        unexpectedMessages: [...capture.unexpectedMessages],
        serverNotifications: [...capture.serverNotifications],
        stderrLines: [...capture.stderrLines],
      };
    },

    async close() {
      if (!closed) {
        closed = true;
        rejectAllPending("MCP client session closed");
        try {
          child.stdin?.end();
        } catch {
          // ignore
        }
        if (!exited) {
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 250))]);
        }
        if (!exited) {
          try {
            child.kill();
          } catch {
            // ignore
          }
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 400))]);
        }
        if (!exited && process.platform !== "win32") {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 200))]);
        }
      }
      return session.getCapture();
    },
  };

  return Promise.resolve(session);
}

/**
 * Parse SSE response text into JSON-RPC messages.
 * @param {string} text
 * @returns {{ messages: JsonRpcMessage[], invalidFrames: string[] }}
 */
export function parseSsePayload(text) {
  /** @type {JsonRpcMessage[]} */
  const messages = [];
  /** @type {string[]} */
  const invalidFrames = [];

  const blocks = text.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const dataStr = dataLines.join("\n").trim();
    if (!dataStr || dataStr === "[DONE]") continue;
    try {
      const parsed = JSON.parse(dataStr);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        messages.push(/** @type {JsonRpcMessage} */ (parsed));
      } else {
        invalidFrames.push(sanitizeSnippet(dataStr));
      }
    } catch {
      invalidFrames.push(sanitizeSnippet(dataStr));
    }
  }
  return { messages, invalidFrames };
}

/**
 * Connect to a Streamable HTTP MCP endpoint.
 * @param {ServerSpec} spec
 * @param {number} defaultTimeoutMs
 * @returns {Promise<McpClientSession>}
 */
export function createHttpSession(spec, defaultTimeoutMs) {
  const url = spec.url;
  if (!url) {
    return Promise.reject(new Error("HTTP session requires a URL"));
  }

  let nextId = 1;
  let sessionId = /** @type {string | null} */ (null);

  /** @type {WireCapture} */
  const capture = {
    transport: "http",
    stdoutPollution: [],
    lspFramingCount: 0,
    notificationReplies: [],
    unexpectedMessages: [],
    serverNotifications: [],
    stderrLines: [],
    exitCode: null,
    signal: null,
  };

  /** @param {Record<string, string> | undefined} base */
  const buildHeaders = (base) => {
    /** @type {Record<string, string>} */
    const headers = {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    };
    if (base) {
      for (const [k, v] of Object.entries(base)) {
        headers[k] = v;
      }
    }
    if (sessionId) {
      headers["Mcp-Session-Id"] = sessionId;
    }
    return headers;
  };

  /** @type {McpClientSession} */
  const session = {
    kind: "http",
    async request(method, params) {
      const id = nextId++;
      const payload =
        params === undefined
          ? { jsonrpc: "2.0", id, method }
          : { jsonrpc: "2.0", id, method, params };
      const startedAt = performance.now();
      const res = await fetch(url, {
        method: "POST",
        headers: buildHeaders(spec.headers),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(defaultTimeoutMs),
      });
      const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

      const sid = res.headers.get("mcp-session-id");
      if (sid) sessionId = sid;

      const contentType = (res.headers.get("content-type") || "").toLowerCase();
      const bodyText = await res.text();

      if (!res.ok) {
        // Some servers return JSON-RPC errors with HTTP 400/404/500; inspect body first
        try {
          const errJson = JSON.parse(bodyText);
          if (errJson && typeof errJson === "object" && errJson.jsonrpc === "2.0") {
            return { response: /** @type {JsonRpcMessage} */ (errJson), durationMs };
          }
        } catch {
          // fall through to HTTP error
        }
        throw new Error(`HTTP ${res.status} ${res.statusText} for "${method}": ${sanitizeSnippet(bodyText)}`);
      }

      if (contentType.includes("text/event-stream")) {
        const sse = parseSsePayload(bodyText);
        for (const bad of sse.invalidFrames) {
          capture.stdoutPollution.push({ lineNumber: 0, text: bad, reason: "non-json" });
        }
        const match = sse.messages.find((m) => m.id === id) ?? sse.messages[0];
        if (!match) {
          throw new Error(`SSE response for "${method}" contained no JSON-RPC message`);
        }
        return { response: match, durationMs };
      }

      let parsed;
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        throw new Error(`Non-JSON HTTP response for "${method}": ${sanitizeSnippet(bodyText)}`);
      }
      if (Array.isArray(parsed)) {
        const match = parsed.find((m) => m && m.id === id) ?? parsed[0];
        return { response: /** @type {JsonRpcMessage} */ (match), durationMs };
      }
      return { response: /** @type {JsonRpcMessage} */ (parsed), durationMs };
    },

    async notify(method, params) {
      const payload =
        params === undefined
          ? { jsonrpc: "2.0", method }
          : { jsonrpc: "2.0", method, params };
      const res = await fetch(url, {
        method: "POST",
        headers: buildHeaders(spec.headers),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(defaultTimeoutMs),
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) sessionId = sid;
      const body = await res.text();
      if (body.trim()) {
        try {
          const parsed = JSON.parse(body);
          if (parsed && typeof parsed === "object" && (parsed.result !== undefined || parsed.error !== undefined)) {
            capture.notificationReplies.push(/** @type {JsonRpcMessage} */ (parsed));
          }
        } catch {
          // 202 empty or non-json ignored
        }
      }
    },

    async waitQuiet() {
      // No-op for HTTP request/response transport
    },

    getCapture() {
      return { ...capture };
    },

    async close() {
      if (sessionId) {
        try {
          await fetch(url, {
            method: "DELETE",
            headers: buildHeaders(spec.headers),
            signal: AbortSignal.timeout(1500),
          });
        } catch {
          // best-effort session teardown
        }
      }
      return session.getCapture();
    },
  };

  return Promise.resolve(session);
}

/**
 * Open either a stdio or HTTP MCP client session from a ServerSpec.
 * @param {ServerSpec} spec
 * @param {number} defaultTimeoutMs
 * @returns {Promise<McpClientSession>}
 */
export function openMcpSession(spec, defaultTimeoutMs) {
  if (spec.url) return createHttpSession(spec, defaultTimeoutMs);
  return createStdioSession(spec, defaultTimeoutMs);
}
