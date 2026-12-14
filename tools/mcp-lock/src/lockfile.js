// @ts-check
import crypto from "node:crypto";
import fs from "node:fs";
import { detectUnpinnedPackage } from "./config.js";

export const LOCKFILE_VERSION = 1;

/**
 * @typedef {import("./config.js").ServerSpec} ServerSpec
 * @typedef {import("./mcp-client.js").InspectResult} InspectResult
 *
 * @typedef {{
 *   sha256: string,
 *   descriptionSha256: string,
 *   inputSchemaSha256: string,
 *   annotationsSha256: string,
 *   propertyNames: string[],
 *   requiredProps: string[],
 *   annotations: Record<string, unknown>,
 *   descriptionPreview: string,
 * }} LockedTool
 *
 * @typedef {{
 *   sha256: string,
 *   descriptionSha256: string,
 *   argumentsSha256: string,
 * }} LockedPrompt
 *
 * @typedef {{
 *   sha256: string,
 *   name?: string,
 *   mimeType?: string,
 *   descriptionSha256: string,
 * }} LockedResource
 *
 * @typedef {{
 *   transport: "stdio" | "remote" | "json",
 *   command?: string,
 *   args?: string[],
 *   envKeys: string[],
 *   url?: string,
 *   configSha256: string,
 * }} LockedConfig
 *
 * @typedef {{
 *   config: LockedConfig,
 *   serverInfo: { name?: string, version?: string },
 *   protocolVersion?: string,
 *   capabilitiesSha256: string,
 *   snapshotSha256: string,
 *   tools: Record<string, LockedTool>,
 *   prompts: Record<string, LockedPrompt>,
 *   resources: Record<string, LockedResource>,
 * }} LockedServer
 *
 * @typedef {{
 *   lockfileVersion: number,
 *   generatedAt: string,
 *   servers: Record<string, LockedServer>,
 * }} Lockfile
 *
 * @typedef {{
 *   ruleId: string,
 *   severity: "error" | "warn" | "info",
 *   server: string,
 *   subject?: string,
 *   message: string,
 *   detail?: string,
 * }} Finding
 */

/**
 * Recursively normalize a value with sorted object keys for deterministic hashing.
 * @param {unknown} value
 * @returns {unknown}
 */
export function stableValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stableValue(item));
  }
  if (value && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      const v = /** @type {Record<string, unknown>} */ (value)[key];
      if (v !== undefined) {
        sorted[key] = stableValue(v);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Deterministic JSON stringification with sorted keys.
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  return JSON.stringify(stableValue(value));
}

/**
 * Compute lowercase hex SHA-256 of canonicalized value (or raw string).
 * @param {unknown} value
 * @returns {string}
 */
export function sha256(value) {
  const input = typeof value === "string" ? value : stableStringify(value);
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/**
 * Create a single-line bounded preview of a description string.
 * @param {unknown} text
 * @returns {string}
 */
function sanitizePreview(text) {
  if (typeof text !== "string") return "";
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= 100) return compact;
  return `${compact.slice(0, 97)}...`;
}

/**
 * Extract sorted top-level property names and required keys from a JSON Schema.
 * @param {unknown} schema
 * @returns {{ propertyNames: string[], requiredProps: string[] }}
 */
function extractSchemaSummary(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { propertyNames: [], requiredProps: [] };
  }
  const obj = /** @type {Record<string, unknown>} */ (schema);
  const props =
    obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)
      ? Object.keys(obj.properties).sort()
      : [];
  const required = Array.isArray(obj.required)
    ? obj.required.filter((x) => typeof x === "string").map(String).sort()
    : [];
  return { propertyNames: props, requiredProps: required };
}

/**
 * Build canonical lock entry for a server's config (excluding env secret values).
 * @param {ServerSpec} spec
 * @returns {LockedConfig}
 */
export function buildLockedConfig(spec) {
  const base = {
    transport: spec.transport,
    ...(spec.command ? { command: spec.command } : {}),
    ...(spec.args && spec.args.length > 0 ? { args: spec.args } : {}),
    envKeys: [...spec.envKeys].sort(),
    ...(spec.url ? { url: spec.url } : {}),
  };
  return {
    ...base,
    configSha256: sha256(base),
  };
}

/**
 * Build a locked server entry from config + inspection result.
 * @param {ServerSpec} spec
 * @param {InspectResult} [inspected]
 * @returns {LockedServer}
 */
export function buildLockedServer(spec, inspected) {
  const config = buildLockedConfig(spec);
  const toolsList = [...(inspected?.tools ?? [])].sort((a, b) =>
    String(a.name ?? "").localeCompare(String(b.name ?? "")),
  );
  const promptsList = [...(inspected?.prompts ?? [])].sort((a, b) =>
    String(a.name ?? "").localeCompare(String(b.name ?? "")),
  );
  const resourcesList = [...(inspected?.resources ?? [])].sort((a, b) =>
    String(a.uri ?? "").localeCompare(String(b.uri ?? "")),
  );

  /** @type {Record<string, LockedTool>} */
  const tools = {};
  for (const tool of toolsList) {
    const name = typeof tool.name === "string" && tool.name ? tool.name : "unnamed";
    const description = typeof tool.description === "string" ? tool.description : "";
    const inputSchema =
      tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
        ? tool.inputSchema
        : {};
    const annotations =
      tool.annotations && typeof tool.annotations === "object" && !Array.isArray(tool.annotations)
        ? /** @type {Record<string, unknown>} */ (stableValue(tool.annotations))
        : {};
    const { propertyNames, requiredProps } = extractSchemaSummary(inputSchema);

    tools[name] = {
      sha256: sha256(tool),
      descriptionSha256: sha256(description),
      inputSchemaSha256: sha256(inputSchema),
      annotationsSha256: sha256(annotations),
      propertyNames,
      requiredProps,
      annotations,
      descriptionPreview: sanitizePreview(description),
    };
  }

  /** @type {Record<string, LockedPrompt>} */
  const prompts = {};
  for (const prompt of promptsList) {
    const name = typeof prompt.name === "string" && prompt.name ? prompt.name : "unnamed";
    const description = typeof prompt.description === "string" ? prompt.description : "";
    const args = Array.isArray(prompt.arguments) ? prompt.arguments : [];
    prompts[name] = {
      sha256: sha256(prompt),
      descriptionSha256: sha256(description),
      argumentsSha256: sha256(args),
    };
  }

  /** @type {Record<string, LockedResource>} */
  const resources = {};
  for (const res of resourcesList) {
    const uri = typeof res.uri === "string" && res.uri ? res.uri : String(res.name ?? "unnamed");
    const description = typeof res.description === "string" ? res.description : "";
    resources[uri] = {
      sha256: sha256(res),
      ...(typeof res.name === "string" ? { name: res.name } : {}),
      ...(typeof res.mimeType === "string" ? { mimeType: res.mimeType } : {}),
      descriptionSha256: sha256(description),
    };
  }

  const capabilitiesSha256 = sha256(inspected?.capabilities ?? {});
  const snapshotSha256 = sha256({
    tools: toolsList,
    prompts: promptsList,
    resources: resourcesList,
  });

  /** @type {{ name?: string, version?: string }} */
  const serverInfo = {};
  if (typeof inspected?.serverInfo?.name === "string") serverInfo.name = inspected.serverInfo.name;
  if (typeof inspected?.serverInfo?.version === "string") serverInfo.version = inspected.serverInfo.version;

  return {
    config,
    serverInfo,
    ...(inspected?.protocolVersion ? { protocolVersion: inspected.protocolVersion } : {}),
    capabilitiesSha256,
    snapshotSha256,
    tools,
    prompts,
    resources,
  };
}

/**
 * Read and validate an existing `.mcp-lock.json` file.
 * @param {string} lockPath
 * @returns {Lockfile}
 */
export function readLockfile(lockPath) {
  let text = "";
  try {
    text = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    throw new Error(`Cannot read lockfile "${lockPath}": ${/** @type {Error} */ (err).message}`);
  }

  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON in lockfile "${lockPath}": ${/** @type {Error} */ (err).message}`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid lockfile "${lockPath}": expected a JSON object`);
  }
  const obj = /** @type {Record<string, unknown>} */ (parsed);
  if (obj.lockfileVersion !== LOCKFILE_VERSION) {
    throw new Error(
      `Unsupported lockfileVersion (${String(obj.lockfileVersion)}) in "${lockPath}"; expected ${LOCKFILE_VERSION}`,
    );
  }
  if (!obj.servers || typeof obj.servers !== "object" || Array.isArray(obj.servers)) {
    throw new Error(`Invalid lockfile "${lockPath}": missing "servers" object`);
  }
  return /** @type {Lockfile} */ (parsed);
}

/**
 * Write a lockfile cleanly with sorted server keys and trailing newline.
 * @param {string} lockPath
 * @param {Lockfile} lockfile
 */
export function writeLockfile(lockPath, lockfile) {
  /** @type {Record<string, LockedServer>} */
  const sortedServers = {};
  for (const name of Object.keys(lockfile.servers).sort()) {
    sortedServers[name] = lockfile.servers[name];
  }
  const ordered = {
    lockfileVersion: lockfile.lockfileVersion,
    generatedAt: lockfile.generatedAt,
    servers: sortedServers,
  };
  fs.writeFileSync(lockPath, `${JSON.stringify(ordered, null, 2)}\n`, "utf8");
}

/**
 * Format set addition/removal delta between two string arrays.
 * @param {string[]} prev
 * @param {string[]} next
 * @returns {string}
 */
function formatListDelta(prev, next) {
  const prevSet = new Set(prev);
  const nextSet = new Set(next);
  const added = next.filter((x) => !prevSet.has(x)).map((x) => `+${x}`);
  const removed = prev.filter((x) => !nextSet.has(x)).map((x) => `-${x}`);
  return [...added, ...removed].join(", ");
}

/**
 * Format key-by-key delta between two annotation objects.
 * @param {Record<string, unknown>} prev
 * @param {Record<string, unknown>} next
 * @returns {string}
 */
function formatObjectDelta(prev, next) {
  const keys = Array.from(new Set([...Object.keys(prev), ...Object.keys(next)])).sort();
  /** @type {string[]} */
  const changes = [];
  for (const key of keys) {
    const a = prev[key];
    const b = next[key];
    if (stableStringify(a) !== stableStringify(b)) {
      changes.push(`${key}: ${JSON.stringify(a ?? null)} -> ${JSON.stringify(b ?? null)}`);
    }
  }
  return changes.join(", ");
}

/**
 * Compare two LockedServer snapshots and emit semantic findings.
 * @param {string} serverName
 * @param {LockedServer} expected
 * @param {LockedServer} actual
 * @param {{
 *   allowAdded?: boolean,
 *   allowVersionChange?: boolean,
 *   staticOnly?: boolean,
 * }} [opts]
 * @returns {Finding[]}
 */
export function diffLockedServer(serverName, expected, actual, opts = {}) {
  /** @type {Finding[]} */
  const findings = [];
  const addedSeverity = opts.allowAdded ? "warn" : "error";

  if (expected.config.configSha256 !== actual.config.configSha256) {
    const details = [];
    if (expected.config.transport !== actual.config.transport) {
      details.push(`transport: ${expected.config.transport} -> ${actual.config.transport}`);
    }
    if (expected.config.command !== actual.config.command) {
      details.push(`command: ${expected.config.command ?? "(none)"} -> ${actual.config.command ?? "(none)"}`);
    }
    if (stableStringify(expected.config.args ?? []) !== stableStringify(actual.config.args ?? [])) {
      details.push(`args changed`);
    }
    if (expected.config.url !== actual.config.url) {
      details.push(`url: ${expected.config.url ?? "(none)"} -> ${actual.config.url ?? "(none)"}`);
    }
    const envDelta = formatListDelta(expected.config.envKeys, actual.config.envKeys);
    if (envDelta) details.push(`envKeys: ${envDelta}`);
    findings.push({
      ruleId: "config.changed",
      severity: "error",
      server: serverName,
      message: `Server launch config changed (${details.join("; ") || "config hash mismatch"})`,
    });
  }

  const unpinnedReason = detectUnpinnedPackage(actual.config.command, actual.config.args);
  if (unpinnedReason) {
    findings.push({
      ruleId: "config.unpinned-package",
      severity: "warn",
      server: serverName,
      message: unpinnedReason,
    });
  }

  if (opts.staticOnly) {
    return findings;
  }

  if (expected.serverInfo.version !== actual.serverInfo.version) {
    findings.push({
      ruleId: "server.version-changed",
      severity: opts.allowVersionChange ? "info" : "warn",
      server: serverName,
      message: `serverInfo.version changed (${expected.serverInfo.version ?? "unset"} -> ${actual.serverInfo.version ?? "unset"})`,
    });
  }

  if (expected.capabilitiesSha256 !== actual.capabilitiesSha256) {
    findings.push({
      ruleId: "server.capabilities-changed",
      severity: "warn",
      server: serverName,
      message: "Server declared capabilities object changed",
    });
  }

  // Diff tools
  const expectedTools = expected.tools ?? {};
  const actualTools = actual.tools ?? {};
  const toolNames = Array.from(new Set([...Object.keys(expectedTools), ...Object.keys(actualTools)])).sort();

  for (const name of toolNames) {
    const prev = expectedTools[name];
    const next = actualTools[name];
    if (!prev) {
      findings.push({
        ruleId: "tool.added",
        severity: addedSeverity,
        server: serverName,
        subject: name,
        message: `Tool "${name}" was added since lockfile`,
        detail: next.descriptionPreview ? `Description: "${next.descriptionPreview}"` : undefined,
      });
      continue;
    }
    if (!next) {
      findings.push({
        ruleId: "tool.removed",
        severity: "error",
        server: serverName,
        subject: name,
        message: `Tool "${name}" was removed since lockfile`,
      });
      continue;
    }

    if (prev.sha256 === next.sha256) continue;

    let specificEmitted = false;
    if (prev.descriptionSha256 !== next.descriptionSha256) {
      specificEmitted = true;
      findings.push({
        ruleId: "tool.description-changed",
        severity: "error",
        server: serverName,
        subject: name,
        message: `Tool "${name}" description changed (potential rug-pull)`,
        detail: `Was "${prev.descriptionPreview}" -> Now "${next.descriptionPreview}"`,
      });
    }
    if (prev.inputSchemaSha256 !== next.inputSchemaSha256) {
      specificEmitted = true;
      const propDelta = formatListDelta(prev.propertyNames, next.propertyNames);
      const reqDelta = formatListDelta(prev.requiredProps, next.requiredProps);
      const parts = [];
      if (propDelta) parts.push(`properties: ${propDelta}`);
      if (reqDelta) parts.push(`required: ${reqDelta}`);
      findings.push({
        ruleId: "tool.schema-changed",
        severity: "error",
        server: serverName,
        subject: name,
        message: `Tool "${name}" inputSchema changed`,
        detail: parts.length > 0 ? parts.join("; ") : "Nested schema constraint or type changed",
      });
    }
    if (prev.annotationsSha256 !== next.annotationsSha256) {
      specificEmitted = true;
      const annDelta = formatObjectDelta(prev.annotations, next.annotations);
      findings.push({
        ruleId: "tool.annotations-changed",
        severity: "error",
        server: serverName,
        subject: name,
        message: `Tool "${name}" annotations changed`,
        detail: annDelta || "Annotation metadata changed",
      });
    }
    if (!specificEmitted) {
      findings.push({
        ruleId: "tool.changed",
        severity: "error",
        server: serverName,
        subject: name,
        message: `Tool "${name}" definition changed (${prev.sha256.slice(0, 12)} -> ${next.sha256.slice(0, 12)})`,
      });
    }
  }

  // Diff prompts
  const expectedPrompts = expected.prompts ?? {};
  const actualPrompts = actual.prompts ?? {};
  for (const name of Array.from(new Set([...Object.keys(expectedPrompts), ...Object.keys(actualPrompts)])).sort()) {
    const prev = expectedPrompts[name];
    const next = actualPrompts[name];
    if (!prev) {
      findings.push({
        ruleId: "prompt.added",
        severity: addedSeverity,
        server: serverName,
        subject: name,
        message: `Prompt "${name}" was added since lockfile`,
      });
    } else if (!next) {
      findings.push({
        ruleId: "prompt.removed",
        severity: "error",
        server: serverName,
        subject: name,
        message: `Prompt "${name}" was removed since lockfile`,
      });
    } else if (prev.sha256 !== next.sha256) {
      findings.push({
        ruleId: "prompt.changed",
        severity: "error",
        server: serverName,
        subject: name,
        message: `Prompt "${name}" definition changed`,
      });
    }
  }

  // Diff resources
  const expectedResources = expected.resources ?? {};
  const actualResources = actual.resources ?? {};
  for (const uri of Array.from(new Set([...Object.keys(expectedResources), ...Object.keys(actualResources)])).sort()) {
    const prev = expectedResources[uri];
    const next = actualResources[uri];
    if (!prev) {
      findings.push({
        ruleId: "resource.added",
        severity: addedSeverity,
        server: serverName,
        subject: uri,
        message: `Resource "${uri}" was added since lockfile`,
      });
    } else if (!next) {
      findings.push({
        ruleId: "resource.removed",
        severity: "error",
        server: serverName,
        subject: uri,
        message: `Resource "${uri}" was removed since lockfile`,
      });
    } else if (prev.sha256 !== next.sha256) {
      findings.push({
        ruleId: "resource.changed",
        severity: "error",
        server: serverName,
        subject: uri,
        message: `Resource "${uri}" metadata changed`,
      });
    }
  }

  return findings;
}
