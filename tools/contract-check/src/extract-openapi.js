// @ts-check
import fs from "node:fs";
import path from "node:path";
import { HTTP_METHODS, joinRoutePaths, normalizeMethod, normalizeRoutePath } from "./normalize.js";

/**
 * @typedef {Object} SpecEndpoint
 * @property {string} method
 * @property {string} rawPath
 * @property {string} normalizedPath
 * @property {string} file
 * @property {string} operationId
 * @property {boolean} deprecated
 * @property {string[]} requiredRequestFields
 * @property {string[]} responseFields
 */

/**
 * Strip unquoted YAML comments (`# ...`).
 * @param {string} line
 * @returns {string}
 */
function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle && line[i - 1] !== "\\") inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Parse a YAML scalar or inline `[a, b]` value.
 * @param {string} raw
 * @returns {unknown}
 */
function parseYamlScalar(raw) {
  const s = raw.trim();
  if (!s || s === "~" || s === "null") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "{}") return {};
  if (s === "[]") return [];
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  if (s.startsWith("[") && s.endsWith("]")) {
    return s
      .slice(1, -1)
      .split(",")
      .map((part) => parseYamlScalar(part))
      .filter((v) => v !== null && v !== "");
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

/**
 * Split a `key: value` YAML line respecting quotes around the key.
 * @param {string} trimmed
 * @returns {{ key: string, valuePart: string } | null}
 */
function splitYamlKeyValue(trimmed) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      const next = trimmed[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        const rawKey = trimmed.slice(0, i).trim();
        const key = String(parseYamlScalar(rawKey) ?? rawKey);
        const valuePart = trimmed.slice(i + 1).trim();
        return { key, valuePart };
      }
    }
  }
  return null;
}

/**
 * Minimal zero-dependency YAML parser covering OpenAPI 3.x & Swagger 2.0 documents.
 * @param {string} yamlText
 * @returns {unknown}
 */
export function parseSimpleYaml(yamlText) {
  const rawLines = yamlText.split(/\r?\n/);
  /** @type {Array<{ indent: number, content: string }>} */
  const lines = [];

  for (const raw of rawLines) {
    const cleaned = stripYamlComment(raw).replace(/\t/g, "  ");
    const trimmed = cleaned.trim();
    if (!trimmed || trimmed === "---" || trimmed === "...") continue;
    const indent = cleaned.search(/\S/);
    lines.push({ indent, content: trimmed });
  }

  let cursor = 0;

  /**
   * @param {number} minIndent
   * @returns {unknown}
   */
  function parseBlock(minIndent) {
    if (cursor >= lines.length) return {};
    if (lines[cursor].content.startsWith("- ") || lines[cursor].content === "-") {
      return parseSeq(lines[cursor].indent);
    }
    return parseMap(minIndent);
  }

  /**
   * @param {number} seqIndent
   * @returns {unknown[]}
   */
  function parseSeq(seqIndent) {
    /** @type {unknown[]} */
    const arr = [];
    while (cursor < lines.length) {
      const cur = lines[cursor];
      if (cur.indent < seqIndent) break;
      if (cur.indent > seqIndent) break;
      if (!cur.content.startsWith("- ") && cur.content !== "-") break;

      const afterDash = cur.content === "-" ? "" : cur.content.slice(2).trim();
      cursor++;

      if (!afterDash) {
        if (cursor < lines.length && lines[cursor].indent > seqIndent) {
          arr.push(parseBlock(lines[cursor].indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      const kv = splitYamlKeyValue(afterDash);
      if (kv) {
        /** @type {Record<string, unknown>} */
        const itemObj = {};
        if (kv.valuePart) {
          itemObj[kv.key] = parseYamlScalar(kv.valuePart);
        } else if (cursor < lines.length && lines[cursor].indent > seqIndent) {
          itemObj[kv.key] = parseBlock(lines[cursor].indent);
        } else {
          itemObj[kv.key] = {};
        }
        // Parse additional keys indented under this sequence item
        if (cursor < lines.length && lines[cursor].indent > seqIndent) {
          const rest = parseMap(lines[cursor].indent);
          if (rest && typeof rest === "object" && !Array.isArray(rest)) {
            Object.assign(itemObj, rest);
          }
        }
        arr.push(itemObj);
      } else {
        arr.push(parseYamlScalar(afterDash));
      }
    }
    return arr;
  }

  /**
   * @param {number} mapIndent
   * @returns {Record<string, unknown>}
   */
  function parseMap(mapIndent) {
    /** @type {Record<string, unknown>} */
    const obj = {};
    while (cursor < lines.length) {
      const cur = lines[cursor];
      if (cur.indent < mapIndent) break;
      if (cur.content.startsWith("- ")) break;

      const kv = splitYamlKeyValue(cur.content);
      if (!kv) {
        cursor++;
        continue;
      }
      cursor++;
      if (kv.valuePart) {
        obj[kv.key] = parseYamlScalar(kv.valuePart);
      } else if (cursor < lines.length && lines[cursor].indent > cur.indent) {
        obj[kv.key] = parseBlock(lines[cursor].indent);
      } else {
        obj[kv.key] = {};
      }
    }
    return obj;
  }

  if (lines.length === 0) return {};
  return parseBlock(lines[0].indent);
}

/**
 * Resolve a local JSON pointer like `#/components/schemas/User`.
 * @param {Record<string, unknown>} doc
 * @param {unknown} node
 * @param {Set<string>} [seen]
 * @returns {Record<string, unknown> | null}
 */
function resolveSchemaNode(doc, node, seen = new Set()) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return null;
  const obj = /** @type {Record<string, unknown>} */ (node);
  if (typeof obj.$ref === "string") {
    const ref = obj.$ref;
    if (!ref.startsWith("#/") || seen.has(ref)) return null;
    seen.add(ref);
    const parts = ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
    /** @type {unknown} */
    let cur = doc;
    for (const part of parts) {
      if (!cur || typeof cur !== "object" || Array.isArray(cur)) return null;
      cur = /** @type {Record<string, unknown>} */ (cur)[part];
    }
    return resolveSchemaNode(doc, cur, seen);
  }
  return obj;
}

/**
 * Extract property names and required field names from an OpenAPI schema object.
 * @param {Record<string, unknown>} doc
 * @param {unknown} schemaNode
 * @returns {{ required: string[], properties: string[] }}
 */
function extractSchemaFields(doc, schemaNode) {
  const resolved = resolveSchemaNode(doc, schemaNode);
  if (!resolved) return { required: [], properties: [] };

  /** @type {Set<string>} */
  const required = new Set();
  /** @type {Set<string>} */
  const properties = new Set();

  if (Array.isArray(resolved.required)) {
    for (const r of resolved.required) {
      if (typeof r === "string") required.add(r);
    }
  }
  if (resolved.properties && typeof resolved.properties === "object" && !Array.isArray(resolved.properties)) {
    for (const k of Object.keys(resolved.properties)) {
      properties.add(k);
    }
  }
  if (Array.isArray(resolved.allOf)) {
    for (const sub of resolved.allOf) {
      const subRes = extractSchemaFields(doc, sub);
      for (const r of subRes.required) required.add(r);
      for (const p of subRes.properties) properties.add(p);
    }
  }

  return {
    required: Array.from(required),
    properties: Array.from(properties),
  };
}

/**
 * Extract base path prefix from OpenAPI `servers[0].url` or Swagger 2.0 `basePath`.
 * @param {Record<string, unknown>} doc
 * @returns {string}
 */
function extractSpecBasePath(doc) {
  if (typeof doc.basePath === "string" && doc.basePath.startsWith("/")) {
    return doc.basePath;
  }
  if (Array.isArray(doc.servers) && doc.servers.length > 0) {
    const first = doc.servers[0];
    if (first && typeof first === "object" && !Array.isArray(first)) {
      const url = /** @type {Record<string, unknown>} */ (first).url;
      if (typeof url === "string") {
        if (url.startsWith("/")) return url;
        try {
          const parsed = new URL(url);
          if (parsed.pathname && parsed.pathname !== "/") return parsed.pathname;
        } catch {
          // ignore templated server URLs
        }
      }
    }
  }
  return "";
}

/**
 * Parse a single OpenAPI/Swagger file content into normalized `SpecEndpoint[]`.
 * @param {string} relFile
 * @param {string} rawText
 * @returns {SpecEndpoint[]}
 */
export function parseOpenApiText(relFile, rawText) {
  /** @type {unknown} */
  let parsed;
  if (relFile.toLowerCase().endsWith(".json")) {
    parsed = JSON.parse(rawText);
  } else {
    parsed = parseSimpleYaml(rawText);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const doc = /** @type {Record<string, unknown>} */ (parsed);
  if (!doc.openapi && !doc.swagger && !doc.paths) return [];
  if (!doc.paths || typeof doc.paths !== "object" || Array.isArray(doc.paths)) return [];

  const basePath = extractSpecBasePath(doc);
  /** @type {SpecEndpoint[]} */
  const endpoints = [];

  for (const [rawRoute, pathItem] of Object.entries(doc.paths)) {
    if (!pathItem || typeof pathItem !== "object" || Array.isArray(pathItem)) continue;
    const itemObj = /** @type {Record<string, unknown>} */ (pathItem);
    const fullRaw = joinRoutePaths(basePath, rawRoute);
    const norm = normalizeRoutePath(fullRaw);

    for (const [key, opVal] of Object.entries(itemObj)) {
      const method = normalizeMethod(key);
      if (!HTTP_METHODS.has(method)) continue;
      if (!opVal || typeof opVal !== "object" || Array.isArray(opVal)) continue;
      const op = /** @type {Record<string, unknown>} */ (opVal);

      // OpenAPI 3 requestBody -> content -> application/json -> schema
      /** @type {unknown} */
      let reqSchema = null;
      if (op.requestBody && typeof op.requestBody === "object" && !Array.isArray(op.requestBody)) {
        const rb = resolveSchemaNode(doc, op.requestBody) || /** @type {Record<string, unknown>} */ (op.requestBody);
        const content = rb.content;
        if (content && typeof content === "object" && !Array.isArray(content)) {
          const jsonMedia = /** @type {Record<string, unknown>} */ (content)["application/json"];
          if (jsonMedia && typeof jsonMedia === "object" && !Array.isArray(jsonMedia)) {
            reqSchema = /** @type {Record<string, unknown>} */ (jsonMedia).schema;
          }
        }
      } else if (Array.isArray(op.parameters)) {
        // Swagger 2.0 body parameter
        for (const p of op.parameters) {
          if (p && typeof p === "object" && !Array.isArray(p)) {
            const param = /** @type {Record<string, unknown>} */ (p);
            if (param.in === "body" && param.schema) {
              reqSchema = param.schema;
              break;
            }
          }
        }
      }
      const reqFields = extractSchemaFields(doc, reqSchema);

      // Response 200 or 201 schema properties
      /** @type {string[]} */
      let responseFields = [];
      if (op.responses && typeof op.responses === "object" && !Array.isArray(op.responses)) {
        const resps = /** @type {Record<string, unknown>} */ (op.responses);
        const okResp = resps["200"] || resps["201"] || resps["default"];
        if (okResp && typeof okResp === "object" && !Array.isArray(okResp)) {
          const rObj = resolveSchemaNode(doc, okResp) || /** @type {Record<string, unknown>} */ (okResp);
          /** @type {unknown} */
          let resSchema = rObj.schema || null;
          if (!resSchema && rObj.content && typeof rObj.content === "object" && !Array.isArray(rObj.content)) {
            const jsonMedia = /** @type {Record<string, unknown>} */ (rObj.content)["application/json"];
            if (jsonMedia && typeof jsonMedia === "object" && !Array.isArray(jsonMedia)) {
              resSchema = /** @type {Record<string, unknown>} */ (jsonMedia).schema;
            }
          }
          responseFields = extractSchemaFields(doc, resSchema).properties;
        }
      }

      endpoints.push({
        method,
        rawPath: norm.rawPath,
        normalizedPath: norm.normalizedPath,
        file: relFile,
        operationId: typeof op.operationId === "string" ? op.operationId : "",
        deprecated: op.deprecated === true,
        requiredRequestFields: reqFields.required,
        responseFields,
      });
    }
  }

  return endpoints;
}

/**
 * Load and parse all discovered OpenAPI/Swagger spec files.
 * @param {string} rootDir
 * @param {string[]} specFiles
 * @param {(relPath: string) => string} [readFileFn]
 * @returns {SpecEndpoint[]}
 */
export function extractOpenApiEndpoints(rootDir, specFiles, readFileFn) {
  const reader =
    readFileFn || ((rel) => fs.readFileSync(path.join(rootDir, rel), "utf8"));
  /** @type {SpecEndpoint[]} */
  const all = [];
  for (const relFile of specFiles) {
    try {
      const raw = reader(relFile);
      all.push(...parseOpenApiText(relFile, raw));
    } catch {
      // Skip malformed non-OpenAPI JSON/YAML files gracefully
    }
  }
  return all;
}
