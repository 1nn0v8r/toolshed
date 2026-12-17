// @ts-check
import { performance } from "node:perf_hooks";
import { DEFAULT_PROTOCOL_VERSION, DEFAULT_TIMEOUT_MS } from "./config.js";
import { openMcpSession } from "./transport.js";

/**
 * @typedef {import('./config.js').ServerSpec} ServerSpec
 * @typedef {import('./config.js').SmokeCheckSpec} SmokeCheckSpec
 * @typedef {import('./transport.js').JsonRpcMessage} JsonRpcMessage
 * @typedef {import('./transport.js').WireCapture} WireCapture
 * @typedef {import('./transport.js').McpClientSession} McpClientSession
 *
 * @typedef {"error" | "warn" | "info"} Severity
 *
 * @typedef {{
 *   ruleId: string,
 *   severity: Severity,
 *   server: string,
 *   subject?: string,
 *   message: string,
 *   fix?: string,
 * }} Finding
 *
 * @typedef {{
 *   name: string,
 *   kind: "tool" | "resource" | "prompt",
 *   target: string,
 *   ok: boolean,
 *   durationMs: number,
 *   expectError: boolean,
 *   actualIsError: boolean,
 *   summary: string,
 *   failureReason?: string,
 * }} CheckResult
 *
 * @typedef {{
 *   name: string,
 *   transport: "stdio" | "http",
 *   ok: boolean,
 *   error?: string,
 *   handshakeMs: number | null,
 *   protocolVersion?: string,
 *   serverInfo?: { name?: string, version?: string },
 *   capabilities?: Record<string, unknown>,
 *   toolCount: number,
 *   resourceCount: number,
 *   promptCount: number,
 *   tools: Array<Record<string, unknown>>,
 *   checks: CheckResult[],
 *   findings: Finding[],
 *   wire: {
 *     stdoutPollutionCount: number,
 *     lspFramingCount: number,
 *     notificationReplyCount: number,
 *     stderrLineCount: number,
 *     stderrSample: string[],
 *   },
 * }} ServerProbeResult
 *
 * @typedef {{
 *   protocolVersion: string,
 *   timeoutMs: number,
 *   maxHandshakeMs: number | null,
 *   strict: boolean,
 *   negativeChecks: boolean,
 *   probeUnknownTool: boolean,
 *   ignoreRules: string[],
 *   expectTools: string[],
 *   checks: SmokeCheckSpec[],
 * }} ProbeOptions
 *
 * @typedef {{
 *   source: string,
 *   strict: boolean,
 *   ok: boolean,
 *   counts: { error: number, warn: number, info: number },
 *   servers: ServerProbeResult[],
 *   findings: Finding[],
 * }} ProbeReport
 */

const VALID_JSON_SCHEMA_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
  "null",
]);

const TOOL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MAX_PAGES = 50;

/**
 * Catalog of built-in probe rules.
 * @type {Record<string, { severity: Severity, title: string, fix: string }>}
 */
export const RULES = {
  "wire.stdout-pollution": {
    severity: "error",
    title: "Non-JSON-RPC output written to stdout",
    fix: "Route all debug logs to stderr (e.g. console.error) instead of stdout.",
  },
  "wire.lsp-framing": {
    severity: "error",
    title: "LSP Content-Length framing emitted on stdio",
    fix: "Use newline-delimited JSON-RPC frames per the MCP stdio transport specification.",
  },
  "wire.notification-reply": {
    severity: "error",
    title: "Server replied to a JSON-RPC notification",
    fix: "Do not send a response for messages without an \"id\" (such as notifications/initialized).",
  },
  "wire.stderr-output": {
    severity: "info",
    title: "Server wrote diagnostic lines to stderr",
    fix: "Keep startup stderr concise so client logs stay readable.",
  },
  "proto.handshake-failed": {
    severity: "error",
    title: "MCP initialize handshake failed",
    fix: "Ensure the server starts cleanly and returns a valid initialize result.",
  },
  "proto.missing-protocol-version": {
    severity: "error",
    title: "Missing protocolVersion in initialize result",
    fix: "Return a valid MCP protocolVersion string (e.g. \"2025-06-18\") in initialize.",
  },
  "proto.missing-server-info": {
    severity: "warn",
    title: "Missing serverInfo.name or serverInfo.version",
    fix: "Include serverInfo: { name, version } in the initialize response.",
  },
  "proto.capabilities-mismatch": {
    severity: "warn",
    title: "Advertised capability failed list request",
    fix: "Implement the corresponding */list handler or omit the capability from initialize.",
  },
  "proto.cursor-cycle": {
    severity: "error",
    title: "Pagination nextCursor repeated in a cycle",
    fix: "Advance or clear nextCursor when all pages have been returned.",
  },
  "proto.method-not-found": {
    severity: "warn",
    title: "Unknown method did not return JSON-RPC -32601",
    fix: "Return JSON-RPC error code -32601 (Method not found) for unknown methods.",
  },
  "schema.duplicate-tool": {
    severity: "error",
    title: "Duplicate tool name returned by tools/list",
    fix: "Give every registered tool a unique name.",
  },
  "schema.invalid-tool-name": {
    severity: "warn",
    title: "Tool name has characters unsupported by some LLM clients",
    fix: "Use 1-64 characters matching [A-Za-z0-9_.-].",
  },
  "schema.missing-description": {
    severity: "warn",
    title: "Tool or prompt is missing a description",
    fix: "Add a clear, concise description so models know when to call it.",
  },
  "schema.invalid-input-schema": {
    severity: "error",
    title: "Tool inputSchema is missing or not a JSON Schema object",
    fix: "Provide inputSchema with { \"type\": \"object\", \"properties\": { ... } }.",
  },
  "schema.missing-required-prop": {
    severity: "error",
    title: "required[] references a property absent from properties",
    fix: "Define every required property in properties or remove stale required entries.",
  },
  "schema.top-level-combinator": {
    severity: "warn",
    title: "Root inputSchema uses oneOf/anyOf/allOf",
    fix: "Move unions inside nested properties; several LLM APIs reject root combinators.",
  },
  "schema.invalid-prop-type": {
    severity: "error",
    title: "Property schema declares an unknown JSON Schema type",
    fix: "Use valid JSON Schema types: string, number, integer, boolean, object, array, null.",
  },
  "schema.missing-prop-description": {
    severity: "info",
    title: "Input property is missing a description",
    fix: "Add descriptions to input parameters so agents supply accurate values.",
  },
  "smoke.handshake-slow": {
    severity: "error",
    title: "Handshake exceeded maxHandshakeMs threshold",
    fix: "Defer heavy initialization work until first tool call or reduce startup latency.",
  },
  "smoke.missing-expected-tool": {
    severity: "error",
    title: "Expected tool missing from tools/list",
    fix: "Register the expected tool or update expectTools in mcp-probe.json.",
  },
  "smoke.check-failed": {
    severity: "error",
    title: "Smoke check failed",
    fix: "Inspect the failure reason and fix the server handler or expectation.",
  },
};

/**
 * Recursively check if `actual` satisfies every key/element present in `expected`.
 * @param {unknown} actual
 * @param {unknown} expected
 * @returns {{ ok: boolean, reason?: string }}
 */
export function matchesJsonSubset(actual, expected) {
  if (expected === null || typeof expected !== "object") {
    return Object.is(actual, expected)
      ? { ok: true }
      : { ok: false, reason: `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}` };
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) {
      return { ok: false, reason: `expected array, got ${typeof actual}` };
    }
    if (actual.length < expected.length) {
      return { ok: false, reason: `expected array length >= ${expected.length}, got ${actual.length}` };
    }
    for (let i = 0; i < expected.length; i++) {
      const sub = matchesJsonSubset(actual[i], expected[i]);
      if (!sub.ok) return { ok: false, reason: `at [${i}]: ${sub.reason}` };
    }
    return { ok: true };
  }

  if (!actual || typeof actual !== "object" || Array.isArray(actual)) {
    return { ok: false, reason: `expected object, got ${actual === null ? "null" : typeof actual}` };
  }

  const actualObj = /** @type {Record<string, unknown>} */ (actual);
  const expectedObj = /** @type {Record<string, unknown>} */ (expected);
  for (const [key, expVal] of Object.entries(expectedObj)) {
    if (!(key in actualObj)) {
      return { ok: false, reason: `missing key "${key}"` };
    }
    const sub = matchesJsonSubset(actualObj[key], expVal);
    if (!sub.ok) {
      return { ok: false, reason: `at "${key}": ${sub.reason}` };
    }
  }
  return { ok: true };
}

/**
 * Validate a tool's JSON Schema recursively for contract errors and client-compatibility pitfalls.
 * @param {string} serverName
 * @param {string} toolName
 * @param {unknown} schema
 * @param {(f: Finding) => void} addFinding
 * @param {boolean} isRoot
 * @param {string} [propPath]
 * @param {Set<object>} [seen]
 */
function validateSchemaNode(
  serverName,
  toolName,
  schema,
  addFinding,
  isRoot,
  propPath = "",
  seen = new Set()
) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    if (isRoot) {
      addFinding({
        ruleId: "schema.invalid-input-schema",
        severity: "error",
        server: serverName,
        subject: toolName,
        message: `Tool "${toolName}" has missing or non-object inputSchema`,
        fix: RULES["schema.invalid-input-schema"].fix,
      });
    }
    return;
  }

  if (seen.has(schema)) return;
  seen.add(schema);

  const obj = /** @type {Record<string, unknown>} */ (schema);

  if (isRoot) {
    if (obj.type !== "object") {
      addFinding({
        ruleId: "schema.invalid-input-schema",
        severity: "error",
        server: serverName,
        subject: toolName,
        message: `Tool "${toolName}" root inputSchema.type must be "object" (got ${JSON.stringify(obj.type)})`,
        fix: RULES["schema.invalid-input-schema"].fix,
      });
    }
    if (Array.isArray(obj.oneOf) || Array.isArray(obj.anyOf) || Array.isArray(obj.allOf)) {
      addFinding({
        ruleId: "schema.top-level-combinator",
        severity: "warn",
        server: serverName,
        subject: toolName,
        message: `Tool "${toolName}" uses top-level oneOf/anyOf/allOf, which some LLM clients reject`,
        fix: RULES["schema.top-level-combinator"].fix,
      });
    }
  }

  if (obj.type !== undefined) {
    const types = Array.isArray(obj.type) ? obj.type : [obj.type];
    for (const t of types) {
      if (typeof t !== "string" || !VALID_JSON_SCHEMA_TYPES.has(t)) {
        addFinding({
          ruleId: "schema.invalid-prop-type",
          severity: "error",
          server: serverName,
          subject: propPath ? `${toolName}.${propPath}` : toolName,
          message: `Invalid JSON Schema type ${JSON.stringify(t)} at ${propPath || "<root>"}`,
          fix: RULES["schema.invalid-prop-type"].fix,
        });
      }
    }
  }

  const props =
    obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)
      ? /** @type {Record<string, unknown>} */ (obj.properties)
      : null;

  if (Array.isArray(obj.required)) {
    for (const reqKey of obj.required) {
      if (typeof reqKey !== "string") continue;
      if (!props || !(reqKey in props)) {
        addFinding({
          ruleId: "schema.missing-required-prop",
          severity: "error",
          server: serverName,
          subject: propPath ? `${toolName}.${propPath}` : toolName,
          message: `Tool "${toolName}" lists "${reqKey}" in required[], but it is missing from properties`,
          fix: RULES["schema.missing-required-prop"].fix,
        });
      }
    }
  }

  if (props) {
    for (const [key, child] of Object.entries(props)) {
      const nextPath = propPath ? `${propPath}.${key}` : key;
      if (child && typeof child === "object" && !Array.isArray(child)) {
        const childObj = /** @type {Record<string, unknown>} */ (child);
        if (typeof childObj.description !== "string" || !childObj.description.trim()) {
          addFinding({
            ruleId: "schema.missing-prop-description",
            severity: "info",
            server: serverName,
            subject: `${toolName}.${nextPath}`,
            message: `Parameter "${toolName}.${nextPath}" has no description`,
            fix: RULES["schema.missing-prop-description"].fix,
          });
        }
      }
      validateSchemaNode(serverName, toolName, child, addFinding, false, nextPath, seen);
    }
  }

  if (obj.items) {
    if (Array.isArray(obj.items)) {
      for (const item of obj.items) {
        validateSchemaNode(serverName, toolName, item, addFinding, false, `${propPath}[]`, seen);
      }
    } else {
      validateSchemaNode(serverName, toolName, obj.items, addFinding, false, `${propPath}[]`, seen);
    }
  }
}

/**
 * Paginate through a list endpoint (`tools/list`, `resources/list`, `prompts/list`).
 * @param {McpClientSession} session
 * @param {string} method
 * @param {string} arrayKey
 * @returns {Promise<{ items: Array<Record<string, unknown>>, error?: string, cursorCycle: boolean }>}
 */
async function collectPaginatedList(session, method, arrayKey) {
  /** @type {Array<Record<string, unknown>>} */
  const items = [];
  const seenCursors = new Set();
  /** @type {string | undefined} */
  let cursor;

  for (let page = 0; page < MAX_PAGES; page++) {
    const params = cursor === undefined ? {} : { cursor };
    const { response } = await session.request(method, params);
    if (response.error) {
      return {
        items,
        error: `${response.error.message ?? "JSON-RPC error"} (code ${response.error.code ?? "?"})`,
        cursorCycle: false,
      };
    }
    const res =
      response.result && typeof response.result === "object"
        ? /** @type {Record<string, unknown>} */ (response.result)
        : {};
    const batch = Array.isArray(res[arrayKey]) ? res[arrayKey] : [];
    for (const item of batch) {
      if (item && typeof item === "object") {
        items.push(/** @type {Record<string, unknown>} */ (item));
      }
    }
    const next = typeof res.nextCursor === "string" && res.nextCursor.length > 0 ? res.nextCursor : null;
    if (!next) break;
    if (seenCursors.has(next)) {
      return { items, cursorCycle: true };
    }
    seenCursors.add(next);
    cursor = next;
  }

  return { items, cursorCycle: false };
}

/**
 * Extract readable text and optional JSON from a tool/resource/prompt MCP result.
 * @param {"tool" | "resource" | "prompt"} kind
 * @param {Record<string, unknown>} result
 * @returns {{ text: string, jsonPayload: unknown, hasJsonPayload: boolean, shapeError?: string }}
 */
function extractCheckPayload(kind, result) {
  if (kind === "tool") {
    const content = result.content;
    const hasStructured = result.structuredContent !== undefined;
    if (!Array.isArray(content) && !hasStructured) {
      return {
        text: "",
        jsonPayload: undefined,
        hasJsonPayload: false,
        shapeError: "tools/call result missing content[] array",
      };
    }
    const textParts = [];
    if (Array.isArray(content)) {
      for (const item of content) {
        if (item && typeof item === "object" && typeof item.text === "string") {
          textParts.push(item.text);
        }
      }
    }
    const text = textParts.join("\n");
    if (hasStructured) {
      return { text, jsonPayload: result.structuredContent, hasJsonPayload: true };
    }
    if (text.trim()) {
      try {
        return { text, jsonPayload: JSON.parse(text), hasJsonPayload: true };
      } catch {
        // plain text response
      }
    }
    return { text, jsonPayload: undefined, hasJsonPayload: false };
  }

  if (kind === "resource") {
    const contents = result.contents;
    if (!Array.isArray(contents)) {
      return {
        text: "",
        jsonPayload: undefined,
        hasJsonPayload: false,
        shapeError: "resources/read result missing contents[] array",
      };
    }
    const textParts = [];
    for (const item of contents) {
      if (item && typeof item === "object" && typeof item.text === "string") {
        textParts.push(item.text);
      }
    }
    const text = textParts.join("\n");
    if (text.trim()) {
      try {
        return { text, jsonPayload: JSON.parse(text), hasJsonPayload: true };
      } catch {
        // plain text
      }
    }
    return { text, jsonPayload: undefined, hasJsonPayload: false };
  }

  // prompt
  const messages = result.messages;
  if (!Array.isArray(messages)) {
    return {
      text: "",
      jsonPayload: undefined,
      hasJsonPayload: false,
      shapeError: "prompts/get result missing messages[] array",
    };
  }
  const textParts = [];
  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    const content = /** @type {Record<string, unknown>} */ (msg).content;
    if (content && typeof content === "object" && typeof /** @type {Record<string, unknown>} */ (content).text === "string") {
      textParts.push(String(/** @type {Record<string, unknown>} */ (content).text));
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object" && typeof block.text === "string") {
          textParts.push(block.text);
        }
      }
    }
  }
  const text = textParts.join("\n");
  return { text, jsonPayload: undefined, hasJsonPayload: false };
}

/**
 * Execute a single smoke check against an active MCP session.
 * @param {McpClientSession} session
 * @param {SmokeCheckSpec} check
 * @returns {Promise<CheckResult>}
 */
async function executeSmokeCheck(session, check) {
  const kind = check.tool ? "tool" : check.resource ? "resource" : "prompt";
  const target = check.tool || check.resource || check.prompt || "unknown";
  const name = check.name || `${kind}:${target}`;
  const expectError = Boolean(check.expectError);
  const startedAt = performance.now();

  try {
    let response;
    if (kind === "tool") {
      ({ response } = await session.request("tools/call", {
        name: target,
        arguments: check.args ?? {},
      }));
    } else if (kind === "resource") {
      ({ response } = await session.request("resources/read", {
        uri: target,
      }));
    } else {
      /** @type {Record<string, string>} */
      const stringArgs = {};
      for (const [k, v] of Object.entries(check.args ?? {})) {
        stringArgs[k] = typeof v === "string" ? v : JSON.stringify(v);
      }
      ({ response } = await session.request("prompts/get", {
        name: target,
        arguments: stringArgs,
      }));
    }

    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;

    if (response.error) {
      const errMsg = `${response.error.message ?? "JSON-RPC error"} (code ${response.error.code ?? "?"})`;
      if (!expectError) {
        return {
          name,
          kind,
          target,
          ok: false,
          durationMs,
          expectError,
          actualIsError: true,
          summary: errMsg,
          failureReason: `Unexpected JSON-RPC error: ${errMsg}`,
        };
      }
      if (check.expectText !== undefined && !errMsg.includes(check.expectText)) {
        return {
          name,
          kind,
          target,
          ok: false,
          durationMs,
          expectError,
          actualIsError: true,
          summary: errMsg,
          failureReason: `Error message did not include ${JSON.stringify(check.expectText)}`,
        };
      }
      if (check.expectRegex !== undefined && !new RegExp(check.expectRegex).test(errMsg)) {
        return {
          name,
          kind,
          target,
          ok: false,
          durationMs,
          expectError,
          actualIsError: true,
          summary: errMsg,
          failureReason: `Error message did not match /${check.expectRegex}/`,
        };
      }
      if (check.maxMs !== undefined && durationMs > check.maxMs) {
        return {
          name,
          kind,
          target,
          ok: false,
          durationMs,
          expectError,
          actualIsError: true,
          summary: errMsg,
          failureReason: `Duration ${durationMs}ms exceeded maxMs ${check.maxMs}ms`,
        };
      }
      return {
        name,
        kind,
        target,
        ok: true,
        durationMs,
        expectError,
        actualIsError: true,
        summary: errMsg,
      };
    }

    const result =
      response.result && typeof response.result === "object"
        ? /** @type {Record<string, unknown>} */ (response.result)
        : {};
    const actualIsError = kind === "tool" ? Boolean(result.isError) : false;
    const extracted = extractCheckPayload(kind, result);

    if (extracted.shapeError) {
      return {
        name,
        kind,
        target,
        ok: false,
        durationMs,
        expectError,
        actualIsError,
        summary: extracted.shapeError,
        failureReason: extracted.shapeError,
      };
    }

    if (actualIsError !== expectError) {
      return {
        name,
        kind,
        target,
        ok: false,
        durationMs,
        expectError,
        actualIsError,
        summary: extracted.text.slice(0, 140) || "(empty)",
        failureReason: expectError
          ? "Expected error response, but call succeeded"
          : `Tool returned isError=true: ${extracted.text.slice(0, 160)}`,
      };
    }

    if (check.expectText !== undefined && !extracted.text.includes(check.expectText)) {
      return {
        name,
        kind,
        target,
        ok: false,
        durationMs,
        expectError,
        actualIsError,
        summary: extracted.text.slice(0, 140) || "(empty)",
        failureReason: `Output text did not include ${JSON.stringify(check.expectText)}`,
      };
    }

    if (check.expectRegex !== undefined && !new RegExp(check.expectRegex).test(extracted.text)) {
      return {
        name,
        kind,
        target,
        ok: false,
        durationMs,
        expectError,
        actualIsError,
        summary: extracted.text.slice(0, 140) || "(empty)",
        failureReason: `Output text did not match /${check.expectRegex}/`,
      };
    }

    if (check.expectJson !== undefined) {
      if (!extracted.hasJsonPayload) {
        return {
          name,
          kind,
          target,
          ok: false,
          durationMs,
          expectError,
          actualIsError,
          summary: extracted.text.slice(0, 140) || "(empty)",
          failureReason: "Response is neither structuredContent nor valid JSON text",
        };
      }
      const match = matchesJsonSubset(extracted.jsonPayload, check.expectJson);
      if (!match.ok) {
        return {
          name,
          kind,
          target,
          ok: false,
          durationMs,
          expectError,
          actualIsError,
          summary: extracted.text.slice(0, 140) || "(empty)",
          failureReason: `expectJson mismatch: ${match.reason}`,
        };
      }
    }

    if (check.maxMs !== undefined && durationMs > check.maxMs) {
      return {
        name,
        kind,
        target,
        ok: false,
        durationMs,
        expectError,
        actualIsError,
        summary: extracted.text.slice(0, 140) || "(empty)",
        failureReason: `Duration ${durationMs}ms exceeded maxMs ${check.maxMs}ms`,
      };
    }

    const summaryText = extracted.text.replace(/\s+/g, " ").trim();
    return {
      name,
      kind,
      target,
      ok: true,
      durationMs,
      expectError,
      actualIsError,
      summary: summaryText.length > 100 ? `${summaryText.slice(0, 100)}...` : summaryText || "(ok)",
    };
  } catch (err) {
    const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
    const msg = err instanceof Error ? err.message : String(err);
    return {
      name,
      kind,
      target,
      ok: false,
      durationMs,
      expectError,
      actualIsError: true,
      summary: msg,
      failureReason: msg,
    };
  }
}

/**
 * Probe a single MCP server end-to-end.
 * @param {string} serverName
 * @param {ServerSpec} spec
 * @param {Partial<ProbeOptions>} [rawOptions]
 * @returns {Promise<ServerProbeResult>}
 */
export async function probeServer(serverName, spec, rawOptions = {}) {
  /** @type {ProbeOptions} */
  const options = {
    protocolVersion: rawOptions.protocolVersion || DEFAULT_PROTOCOL_VERSION,
    timeoutMs: rawOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxHandshakeMs: rawOptions.maxHandshakeMs ?? null,
    strict: Boolean(rawOptions.strict),
    negativeChecks: rawOptions.negativeChecks !== false,
    probeUnknownTool: Boolean(rawOptions.probeUnknownTool),
    ignoreRules: rawOptions.ignoreRules ?? [],
    expectTools: rawOptions.expectTools ?? [],
    checks: rawOptions.checks ?? [],
  };

  const ignored = new Set(options.ignoreRules);
  /** @type {Finding[]} */
  const findings = [];
  /** @param {Finding} finding */
  const addFinding = (finding) => {
    if (!ignored.has(finding.ruleId)) {
      findings.push(finding);
    }
  };

  const transport = spec.url ? "http" : "stdio";
  /** @type {ServerProbeResult} */
  const result = {
    name: serverName,
    transport,
    ok: false,
    handshakeMs: null,
    toolCount: 0,
    resourceCount: 0,
    promptCount: 0,
    tools: [],
    checks: [],
    findings,
    wire: {
      stdoutPollutionCount: 0,
      lspFramingCount: 0,
      notificationReplyCount: 0,
      stderrLineCount: 0,
      stderrSample: [],
    },
  };

  /** @type {McpClientSession | null} */
  let session = null;
  /** @type {WireCapture | null} */
  let wire = null;

  try {
    session = await openMcpSession(spec, options.timeoutMs);

    // 1. Initialize handshake
    const initRes = await session.request("initialize", {
      protocolVersion: options.protocolVersion,
      capabilities: {},
      clientInfo: { name: "mcp-probe", version: "0.1.0" },
    });
    result.handshakeMs = initRes.durationMs;

    if (initRes.response.error) {
      const msg = initRes.response.error.message || "initialize returned error";
      addFinding({
        ruleId: "proto.handshake-failed",
        severity: "error",
        server: serverName,
        message: `initialize failed: ${msg} (code ${initRes.response.error.code ?? "?"})`,
        fix: RULES["proto.handshake-failed"].fix,
      });
      result.error = msg;
      return finalizeServerResult(result, findings, await session.close(), addFinding, options.strict);
    }

    const initObj =
      initRes.response.result && typeof initRes.response.result === "object"
        ? /** @type {Record<string, unknown>} */ (initRes.response.result)
        : {};

    if (typeof initObj.protocolVersion === "string" && initObj.protocolVersion.trim()) {
      result.protocolVersion = initObj.protocolVersion;
    } else {
      addFinding({
        ruleId: "proto.missing-protocol-version",
        severity: "error",
        server: serverName,
        message: "initialize response is missing protocolVersion",
        fix: RULES["proto.missing-protocol-version"].fix,
      });
    }

    if (initObj.serverInfo && typeof initObj.serverInfo === "object") {
      const info = /** @type {{ name?: string, version?: string }} */ (initObj.serverInfo);
      result.serverInfo = info;
      if (!info.name || !info.version) {
        addFinding({
          ruleId: "proto.missing-server-info",
          severity: "warn",
          server: serverName,
          message: "initialize serverInfo should include both name and version",
          fix: RULES["proto.missing-server-info"].fix,
        });
      }
    } else {
      addFinding({
        ruleId: "proto.missing-server-info",
        severity: "warn",
        server: serverName,
        message: "initialize response is missing serverInfo",
        fix: RULES["proto.missing-server-info"].fix,
      });
    }

    if (options.maxHandshakeMs !== null && result.handshakeMs > options.maxHandshakeMs) {
      addFinding({
        ruleId: "smoke.handshake-slow",
        severity: "error",
        server: serverName,
        message: `Handshake took ${result.handshakeMs}ms (maxHandshakeMs=${options.maxHandshakeMs}ms)`,
        fix: RULES["smoke.handshake-slow"].fix,
      });
    }

    const caps =
      initObj.capabilities && typeof initObj.capabilities === "object"
        ? /** @type {Record<string, unknown>} */ (initObj.capabilities)
        : {};
    result.capabilities = caps;

    // 2. Send notifications/initialized
    await session.notify("notifications/initialized", {});
    await session.waitQuiet(50);

    // 3. List tools / resources / prompts
    if (caps.tools !== undefined) {
      const listed = await collectPaginatedList(session, "tools/list", "tools");
      if (listed.error) {
        addFinding({
          ruleId: "proto.capabilities-mismatch",
          severity: "warn",
          server: serverName,
          subject: "tools/list",
          message: `Server advertised tools capability, but tools/list failed: ${listed.error}`,
          fix: RULES["proto.capabilities-mismatch"].fix,
        });
      }
      if (listed.cursorCycle) {
        addFinding({
          ruleId: "proto.cursor-cycle",
          severity: "error",
          server: serverName,
          subject: "tools/list",
          message: "tools/list pagination returned a duplicate nextCursor",
          fix: RULES["proto.cursor-cycle"].fix,
        });
      }
      result.tools = listed.items;
      result.toolCount = listed.items.length;

      const seenTools = new Set();
      for (const tool of listed.items) {
        const tName = typeof tool.name === "string" ? tool.name : "";
        if (!tName) {
          addFinding({
            ruleId: "schema.invalid-tool-name",
            severity: "warn",
            server: serverName,
            message: "Tool entry in tools/list is missing a valid name",
            fix: RULES["schema.invalid-tool-name"].fix,
          });
          continue;
        }
        if (seenTools.has(tName)) {
          addFinding({
            ruleId: "schema.duplicate-tool",
            severity: "error",
            server: serverName,
            subject: tName,
            message: `Duplicate tool name "${tName}" in tools/list`,
            fix: RULES["schema.duplicate-tool"].fix,
          });
        }
        seenTools.add(tName);

        if (!TOOL_NAME_RE.test(tName)) {
          addFinding({
            ruleId: "schema.invalid-tool-name",
            severity: "warn",
            server: serverName,
            subject: tName,
            message: `Tool name "${tName}" does not match [A-Za-z0-9_.-]{1,64}`,
            fix: RULES["schema.invalid-tool-name"].fix,
          });
        }

        if (typeof tool.description !== "string" || !tool.description.trim()) {
          addFinding({
            ruleId: "schema.missing-description",
            severity: "warn",
            server: serverName,
            subject: tName,
            message: `Tool "${tName}" has an empty or missing description`,
            fix: RULES["schema.missing-description"].fix,
          });
        }

        validateSchemaNode(serverName, tName, tool.inputSchema, addFinding, true);
      }

      for (const expected of options.expectTools) {
        if (!seenTools.has(expected)) {
          addFinding({
            ruleId: "smoke.missing-expected-tool",
            severity: "error",
            server: serverName,
            subject: expected,
            message: `Expected tool "${expected}" was not returned by tools/list`,
            fix: RULES["smoke.missing-expected-tool"].fix,
          });
        }
      }
    } else if (options.expectTools.length > 0) {
      for (const expected of options.expectTools) {
        addFinding({
          ruleId: "smoke.missing-expected-tool",
          severity: "error",
          server: serverName,
          subject: expected,
          message: `Expected tool "${expected}" missing (server did not advertise tools capability)`,
          fix: RULES["smoke.missing-expected-tool"].fix,
        });
      }
    }

    if (caps.resources !== undefined) {
      const listed = await collectPaginatedList(session, "resources/list", "resources");
      if (listed.error) {
        addFinding({
          ruleId: "proto.capabilities-mismatch",
          severity: "warn",
          server: serverName,
          subject: "resources/list",
          message: `Server advertised resources capability, but resources/list failed: ${listed.error}`,
          fix: RULES["proto.capabilities-mismatch"].fix,
        });
      }
      if (listed.cursorCycle) {
        addFinding({
          ruleId: "proto.cursor-cycle",
          severity: "error",
          server: serverName,
          subject: "resources/list",
          message: "resources/list pagination returned a duplicate nextCursor",
          fix: RULES["proto.cursor-cycle"].fix,
        });
      }
      result.resourceCount = listed.items.length;
    }

    if (caps.prompts !== undefined) {
      const listed = await collectPaginatedList(session, "prompts/list", "prompts");
      if (listed.error) {
        addFinding({
          ruleId: "proto.capabilities-mismatch",
          severity: "warn",
          server: serverName,
          subject: "prompts/list",
          message: `Server advertised prompts capability, but prompts/list failed: ${listed.error}`,
          fix: RULES["proto.capabilities-mismatch"].fix,
        });
      }
      if (listed.cursorCycle) {
        addFinding({
          ruleId: "proto.cursor-cycle",
          severity: "error",
          server: serverName,
          subject: "prompts/list",
          message: "prompts/list pagination returned a duplicate nextCursor",
          fix: RULES["proto.cursor-cycle"].fix,
        });
      }
      result.promptCount = listed.items.length;
      for (const prompt of listed.items) {
        const pName = typeof prompt.name === "string" ? prompt.name : "<unnamed>";
        if (typeof prompt.description !== "string" || !prompt.description.trim()) {
          addFinding({
            ruleId: "schema.missing-description",
            severity: "warn",
            server: serverName,
            subject: pName,
            message: `Prompt "${pName}" has an empty or missing description`,
            fix: RULES["schema.missing-description"].fix,
          });
        }
      }
    }

    // 4. Negative protocol check
    if (options.negativeChecks) {
      try {
        const neg = await session.request("mcp_probe/nonexistent_method_check", {});
        if (!neg.response.error) {
          addFinding({
            ruleId: "proto.method-not-found",
            severity: "warn",
            server: serverName,
            message: "Server did not return a JSON-RPC error for an unknown method",
            fix: RULES["proto.method-not-found"].fix,
          });
        } else if (neg.response.error.code !== -32601) {
          addFinding({
            ruleId: "proto.method-not-found",
            severity: "warn",
            server: serverName,
            message: `Unknown method returned JSON-RPC code ${neg.response.error.code ?? "?"} instead of -32601`,
            fix: RULES["proto.method-not-found"].fix,
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        addFinding({
          ruleId: "proto.method-not-found",
          severity: "warn",
          server: serverName,
          message: `Unknown method check failed: ${msg}`,
          fix: RULES["proto.method-not-found"].fix,
        });
      }
    }

    if (options.probeUnknownTool && caps.tools !== undefined) {
      const checkRes = await executeSmokeCheck(session, {
        name: "unknown tool returns error",
        tool: "__mcp_probe_nonexistent_tool__",
        args: {},
        expectError: true,
      });
      result.checks.push(checkRes);
      if (!checkRes.ok) {
        addFinding({
          ruleId: "smoke.check-failed",
          severity: "error",
          server: serverName,
          subject: checkRes.name,
          message: `Unknown tool probe failed: ${checkRes.failureReason}`,
          fix: RULES["smoke.check-failed"].fix,
        });
      }
    }

    // 5. Declarative / CLI smoke checks
    for (const check of options.checks) {
      const checkRes = await executeSmokeCheck(session, check);
      result.checks.push(checkRes);
      if (!checkRes.ok) {
        addFinding({
          ruleId: "smoke.check-failed",
          severity: "error",
          server: serverName,
          subject: checkRes.name,
          message: `Check "${checkRes.name}" failed: ${checkRes.failureReason}`,
          fix: RULES["smoke.check-failed"].fix,
        });
      }
    }

    wire = await session.close();
    return finalizeServerResult(result, findings, wire, addFinding, options.strict);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    result.error = msg;
    addFinding({
      ruleId: "proto.handshake-failed",
      severity: "error",
      server: serverName,
      message: msg,
      fix: RULES["proto.handshake-failed"].fix,
    });
    if (session) {
      try {
        wire = await session.close();
      } catch {
        wire = session.getCapture();
      }
    }
    return finalizeServerResult(result, findings, wire, addFinding, options.strict);
  }
}

/**
 * Convert captured wire issues into findings and compute final pass/fail status.
 * @param {ServerProbeResult} result
 * @param {Finding[]} findings
 * @param {WireCapture | null} wire
 * @param {(f: Finding) => void} addFinding
 * @param {boolean} strict
 * @returns {ServerProbeResult}
 */
function finalizeServerResult(result, findings, wire, addFinding, strict) {
  if (wire) {
    result.wire = {
      stdoutPollutionCount: wire.stdoutPollution.length,
      lspFramingCount: wire.lspFramingCount,
      notificationReplyCount: wire.notificationReplies.length,
      stderrLineCount: wire.stderrLines.length,
      stderrSample: wire.stderrLines.slice(0, 8),
    };

    if (wire.lspFramingCount > 0) {
      addFinding({
        ruleId: "wire.lsp-framing",
        severity: "error",
        server: result.name,
        message: `Detected ${wire.lspFramingCount} LSP Content-Length header line(s) on stdout`,
        fix: RULES["wire.lsp-framing"].fix,
      });
    }

    const nonLspPollution = wire.stdoutPollution.filter((v) => v.reason !== "lsp-framing");
    if (nonLspPollution.length > 0) {
      const sample = nonLspPollution[0];
      addFinding({
        ruleId: "wire.stdout-pollution",
        severity: "error",
        server: result.name,
        message: `Detected ${nonLspPollution.length} non-JSON-RPC line(s) on stdout (line ${sample.lineNumber}: ${JSON.stringify(sample.text)})`,
        fix: RULES["wire.stdout-pollution"].fix,
      });
    }

    if (wire.notificationReplies.length > 0) {
      addFinding({
        ruleId: "wire.notification-reply",
        severity: "error",
        server: result.name,
        message: `Server emitted ${wire.notificationReplies.length} JSON-RPC response(s) to a notification`,
        fix: RULES["wire.notification-reply"].fix,
      });
    }

    if (wire.stderrLines.length > 0) {
      addFinding({
        ruleId: "wire.stderr-output",
        severity: "info",
        server: result.name,
        message: `Server wrote ${wire.stderrLines.length} line(s) to stderr (first: ${JSON.stringify(wire.stderrLines[0])})`,
        fix: RULES["wire.stderr-output"].fix,
      });
    }
  }

  const hasFailure = findings.some(
    (f) => f.severity === "error" || (strict && f.severity === "warn")
  );
  const failedChecks = result.checks.some((c) => !c.ok);
  result.ok = !result.error && !hasFailure && !failedChecks;
  return result;
}

/**
 * Aggregate multiple server probe results into a single report.
 * @param {string} source
 * @param {ServerProbeResult[]} servers
 * @param {boolean} strict
 * @returns {ProbeReport}
 */
export function buildReport(source, servers, strict) {
  /** @type {Finding[]} */
  const allFindings = [];
  const counts = { error: 0, warn: 0, info: 0 };

  for (const srv of servers) {
    for (const f of srv.findings) {
      allFindings.push(f);
      counts[f.severity] += 1;
    }
  }

  const ok =
    servers.length > 0 &&
    servers.every((s) => s.ok) &&
    counts.error === 0 &&
    (!strict || counts.warn === 0);

  return {
    source,
    strict,
    ok,
    counts,
    servers,
    findings: allFindings,
  };
}
