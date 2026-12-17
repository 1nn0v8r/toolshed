// @ts-check
import fs from "node:fs";
import path from "node:path";
import {
  extractObjectKeys,
  findMatchingDelim,
  lineNumberAt,
  splitTopLevelArgs,
  stripCommentsPreservingLines,
  unwrapStringLiteral,
} from "./lex.js";
import {
  extractLocalPath,
  isApiCallPath,
  normalizeMethod,
  normalizeRoutePath,
} from "./normalize.js";
import { isTestFile } from "./extract-routes.js";

/**
 * @typedef {Object} ClientCall
 * @property {string} method
 * @property {string} rawPath
 * @property {string} normalizedPath
 * @property {string} file
 * @property {number} line
 * @property {string} client
 * @property {string[]} bodyKeys
 * @property {boolean} hasSpreadBody
 */

/**
 * Extract script blocks from HTML/Vue/Svelte/Astro while preserving exact line numbers.
 * @param {string} src
 * @returns {string}
 */
function extractEmbeddedScripts(src) {
  const lines = src.split("\n");
  /** @type {string[]} */
  const out = new Array(lines.length).fill("");
  let inScript = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!inScript) {
      const openMatch = line.match(/<script\b[^>]*>/i);
      if (openMatch) {
        const afterOpen = line.slice((openMatch.index ?? 0) + openMatch[0].length);
        const closeIdx = afterOpen.search(/<\/script>/i);
        if (closeIdx !== -1) {
          out[idx] = afterOpen.slice(0, closeIdx);
        } else {
          out[idx] = afterOpen;
          inScript = true;
        }
      }
    } else {
      const closeIdx = line.search(/<\/script>/i);
      if (closeIdx !== -1) {
        out[idx] = line.slice(0, closeIdx);
        inScript = false;
      } else {
        out[idx] = line;
      }
    }
  }
  return out.join("\n");
}

/**
 * Detect local fetch wrapper functions in a file, such as:
 * `async function api(path, body) { const res = await fetch(path, body ? { method: "POST", ... } : undefined); }`
 * @param {string} cleanSrc
 * @returns {Map<string, "body-post-or-get" | "options-or-get">}
 */
function detectLocalFetchWrappers(cleanSrc) {
  /** @type {Map<string, "body-post-or-get" | "options-or-get">} */
  const wrappers = new Map();
  const fnRe = /\b(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)\s*\{/g;
  for (const m of cleanSrc.matchAll(fnRe)) {
    const fnName = m[1];
    const params = m[2].split(",").map((p) => p.trim()).filter(Boolean);
    if (params.length === 0) continue;
    const openBrace = (m.index ?? 0) + m[0].length - 1;
    const closeBrace = findMatchingDelim(cleanSrc, openBrace, "{", "}");
    if (closeBrace === -1) continue;
    const body = cleanSrc.slice(openBrace + 1, closeBrace);
    if (!/\bfetch\s*\(/.test(body)) continue;

    // Check if the wrapper defaults to POST when a second payload argument is passed
    if (
      params.length >= 2 &&
      /\?\s*\{\s*[^}]*\bmethod\s*:\s*['"]POST['"]/i.test(body)
    ) {
      wrappers.set(fnName, "body-post-or-get");
    } else {
      wrappers.set(fnName, "options-or-get");
    }
  }
  return wrappers;
}

/**
 * Parse `{ method: "POST", body: JSON.stringify({ ... }) }` options object.
 * @param {string} optArg
 * @returns {{ method: string | null, bodyKeys: string[], hasSpreadBody: boolean }}
 */
function parseFetchOptions(optArg) {
  const trimmed = optArg.trim();
  if (!trimmed.startsWith("{")) {
    return { method: null, bodyKeys: [], hasSpreadBody: true };
  }

  let method = null;
  const methodMatch = trimmed.match(/\bmethod\s*:\s*(['"`])([A-Za-z]+)\1/);
  if (methodMatch) {
    method = normalizeMethod(methodMatch[2]);
  }

  /** @type {string[]} */
  let bodyKeys = [];
  let hasSpreadBody = false;

  const jsonBodyMatch = trimmed.match(/\bbody\s*:\s*JSON\.stringify\s*\(\s*(\{[\s\S]*\})\s*\)/);
  if (jsonBodyMatch) {
    const closeIdx = findMatchingDelim(jsonBodyMatch[1], 0, "{", "}");
    if (closeIdx !== -1) {
      const parsed = extractObjectKeys(jsonBodyMatch[1].slice(0, closeIdx + 1));
      if (parsed) {
        bodyKeys = parsed.keys;
        hasSpreadBody = parsed.hasSpread;
      }
    }
  } else if (/\bbody\s*:/.test(trimmed)) {
    hasSpreadBody = true;
  }

  return { method, bodyKeys, hasSpreadBody };
}

/**
 * Parse JS/TS/HTML client calls from `cleanSrc`.
 * @param {string} relFile
 * @param {string} cleanSrc
 * @param {string[]} apiPrefixes
 * @param {string[]} baseUrls
 * @param {Record<string, string>} configWrappers
 * @returns {ClientCall[]}
 */
function parseJsClientCalls(relFile, cleanSrc, apiPrefixes, baseUrls, configWrappers) {
  /** @type {ClientCall[]} */
  const calls = [];
  const localWrappers = detectLocalFetchWrappers(cleanSrc);

  /**
   * @param {string} rawUrlExpr
   * @param {string} method
   * @param {number} idx
   * @param {string} client
   * @param {string[]} bodyKeys
   * @param {boolean} hasSpreadBody
   */
  const record = (rawUrlExpr, method, idx, client, bodyKeys, hasSpreadBody) => {
    const unwrapped = unwrapStringLiteral(rawUrlExpr);
    if (!unwrapped) return;
    const local = extractLocalPath(unwrapped, baseUrls);
    if (!local) return;
    if (!isApiCallPath(local, apiPrefixes)) return;
    const norm = normalizeRoutePath(local);
    calls.push({
      method: normalizeMethod(method),
      rawPath: norm.rawPath,
      normalizedPath: norm.normalizedPath,
      file: relFile,
      line: lineNumberAt(cleanSrc, idx),
      client,
      bodyKeys,
      hasSpreadBody,
    });
  };

  // 1. fetch(url, opts) and $fetch(url, opts)
  for (const m of cleanSrc.matchAll(/(?<![.\w$])(\$?fetch)\s*\(/g)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const closeIdx = findMatchingDelim(cleanSrc, openIdx, "(", ")");
    if (closeIdx === -1) continue;
    const args = splitTopLevelArgs(cleanSrc.slice(openIdx + 1, closeIdx));
    if (args.length === 0) continue;

    let method = "GET";
    /** @type {string[]} */
    let bodyKeys = [];
    let hasSpreadBody = false;
    if (args[1]) {
      const parsedOpts = parseFetchOptions(args[1]);
      if (parsedOpts.method) method = parsedOpts.method;
      bodyKeys = parsedOpts.bodyKeys;
      hasSpreadBody = parsedOpts.hasSpreadBody;
    }
    record(args[0], method, m.index ?? 0, m[1], bodyKeys, hasSpreadBody);
  }

  // 2. axios.get/post/put/patch/delete(url, ...) and ky.get/post/...(url, ...)
  for (const m of cleanSrc.matchAll(
    /\b(axios|ky|\$?http|apiClient)\.(get|post|put|patch|delete|head|options)\s*(?:<[^>]+>)?\s*\(/gi
  )) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const closeIdx = findMatchingDelim(cleanSrc, openIdx, "(", ")");
    if (closeIdx === -1) continue;
    const args = splitTopLevelArgs(cleanSrc.slice(openIdx + 1, closeIdx));
    if (args.length === 0) continue;

    const method = normalizeMethod(m[2]);
    /** @type {string[]} */
    let bodyKeys = [];
    let hasSpreadBody = false;
    if ((method === "POST" || method === "PUT" || method === "PATCH") && args[1]) {
      const arg1 = args[1].trim();
      if (arg1.startsWith("{")) {
        const parsed = extractObjectKeys(arg1);
        if (parsed) {
          bodyKeys = parsed.keys;
          hasSpreadBody = parsed.hasSpread;
        }
      } else {
        hasSpreadBody = true;
      }
    }
    record(args[0], method, m.index ?? 0, `${m[1]}.${m[2].toLowerCase()}`, bodyKeys, hasSpreadBody);
  }

  // 3. axios({ method: "POST", url: "/api/..." })
  for (const m of cleanSrc.matchAll(/\baxios\s*\(\s*\{/g)) {
    const openBrace = (m.index ?? 0) + m[0].length - 1;
    const closeBrace = findMatchingDelim(cleanSrc, openBrace, "{", "}");
    if (closeBrace === -1) continue;
    const objBody = cleanSrc.slice(openBrace + 1, closeBrace);
    const urlMatch = objBody.match(/\burl\s*:\s*(['"`][^'"`]+['"`])/);
    if (!urlMatch) continue;
    const methodMatch = objBody.match(/\bmethod\s*:\s*(['"`])([A-Za-z]+)\1/);
    const method = methodMatch ? normalizeMethod(methodMatch[2]) : "GET";
    /** @type {string[]} */
    let bodyKeys = [];
    let hasSpreadBody = false;
    const dataMatch = objBody.match(/\bdata\s*:\s*(\{[\s\S]*\})/);
    if (dataMatch) {
      const closeData = findMatchingDelim(dataMatch[1], 0, "{", "}");
      if (closeData !== -1) {
        const parsed = extractObjectKeys(dataMatch[1].slice(0, closeData + 1));
        if (parsed) {
          bodyKeys = parsed.keys;
          hasSpreadBody = parsed.hasSpread;
        }
      }
    }
    record(urlMatch[1], method, m.index ?? 0, "axios()", bodyKeys, hasSpreadBody);
  }

  // 4. Local detected fetch wrappers + user-configured clientWrappers
  const allWrapperNames = new Set([
    ...localWrappers.keys(),
    ...Object.keys(configWrappers),
  ]);
  for (const fnName of allWrapperNames) {
    const escaped = fnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const callRe = new RegExp(`(?<![.\\w$])${escaped}\\s*\\(`, "g");
    for (const m of cleanSrc.matchAll(callRe)) {
      // Skip function declaration itself
      const before = cleanSrc.slice(Math.max(0, (m.index ?? 0) - 24), m.index ?? 0);
      if (/\bfunction\s+$/.test(before)) continue;

      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const closeIdx = findMatchingDelim(cleanSrc, openIdx, "(", ")");
      if (closeIdx === -1) continue;
      const args = splitTopLevelArgs(cleanSrc.slice(openIdx + 1, closeIdx));
      if (args.length === 0) continue;

      let method = configWrappers[fnName] || "GET";
      /** @type {string[]} */
      let bodyKeys = [];
      let hasSpreadBody = false;

      const localKind = localWrappers.get(fnName);
      if (!configWrappers[fnName] && localKind === "body-post-or-get") {
        if (args.length >= 2 && args[1] !== "undefined" && args[1] !== "null") {
          method = "POST";
          const arg1 = args[1].trim();
          if (arg1.startsWith("{")) {
            const parsed = extractObjectKeys(arg1);
            if (parsed) {
              bodyKeys = parsed.keys;
              hasSpreadBody = parsed.hasSpread;
            }
          } else {
            hasSpreadBody = true;
          }
        } else {
          method = "GET";
        }
      } else if (!configWrappers[fnName] && args[1]) {
        const parsedOpts = parseFetchOptions(args[1]);
        if (parsedOpts.method) method = parsedOpts.method;
        bodyKeys = parsedOpts.bodyKeys;
        hasSpreadBody = parsedOpts.hasSpreadBody;
      }

      record(args[0], method, m.index ?? 0, fnName, bodyKeys, hasSpreadBody);
    }
  }

  return calls;
}

/**
 * Parse Python `requests` / `httpx` client calls.
 * @param {string} relFile
 * @param {string} cleanSrc
 * @param {string[]} apiPrefixes
 * @param {string[]} baseUrls
 * @returns {ClientCall[]}
 */
function parsePythonClientCalls(relFile, cleanSrc, apiPrefixes, baseUrls) {
  /** @type {ClientCall[]} */
  const calls = [];
  for (const m of cleanSrc.matchAll(
    /\b(requests|httpx)\.(get|post|put|patch|delete|head|options)\s*\(/gi
  )) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const closeIdx = findMatchingDelim(cleanSrc, openIdx, "(", ")");
    if (closeIdx === -1) continue;
    const args = splitTopLevelArgs(cleanSrc.slice(openIdx + 1, closeIdx));
    if (args.length === 0) continue;
    const unwrapped = unwrapStringLiteral(args[0]);
    if (!unwrapped) continue;
    const local = extractLocalPath(unwrapped, baseUrls);
    if (!local || !isApiCallPath(local, apiPrefixes)) continue;
    const norm = normalizeRoutePath(local);
    calls.push({
      method: normalizeMethod(m[2]),
      rawPath: norm.rawPath,
      normalizedPath: norm.normalizedPath,
      file: relFile,
      line: lineNumberAt(cleanSrc, m.index ?? 0),
      client: `${m[1]}.${m[2].toLowerCase()}`,
      bodyKeys: [],
      hasSpreadBody: false,
    });
  }
  return calls;
}

/**
 * Extract all client API call sites across scanned project files.
 * @param {string} rootDir
 * @param {string[]} codeFiles
 * @param {string[]} apiPrefixes
 * @param {string[]} baseUrls
 * @param {Record<string, string>} configWrappers
 * @param {(relPath: string) => string} [readFileFn]
 * @returns {ClientCall[]}
 */
export function extractClientCalls(
  rootDir,
  codeFiles,
  apiPrefixes,
  baseUrls,
  configWrappers,
  readFileFn
) {
  const reader =
    readFileFn || ((rel) => fs.readFileSync(path.join(rootDir, rel), "utf8"));
  const prodFiles = codeFiles.filter((f) => !isTestFile(f));
  /** @type {ClientCall[]} */
  const allCalls = [];

  for (const relFile of prodFiles) {
    let src;
    try {
      src = reader(relFile);
    } catch {
      continue;
    }

    const ext = path.extname(relFile).toLowerCase();
    if (ext === ".py") {
      const cleanPy = stripCommentsPreservingLines(src, "py");
      allCalls.push(...parsePythonClientCalls(relFile, cleanPy, apiPrefixes, baseUrls));
      continue;
    }

    let jsLike = src;
    if (ext === ".html" || ext === ".htm" || ext === ".vue" || ext === ".svelte" || ext === ".astro") {
      jsLike = extractEmbeddedScripts(src);
      if (!jsLike.trim()) continue;
    } else if (
      ext !== ".js" &&
      ext !== ".mjs" &&
      ext !== ".cjs" &&
      ext !== ".jsx" &&
      ext !== ".ts" &&
      ext !== ".mts" &&
      ext !== ".cts" &&
      ext !== ".tsx"
    ) {
      continue;
    }

    const cleanJs = stripCommentsPreservingLines(jsLike, "js");
    allCalls.push(
      ...parseJsClientCalls(relFile, cleanJs, apiPrefixes, baseUrls, configWrappers)
    );
  }

  return allCalls;
}
