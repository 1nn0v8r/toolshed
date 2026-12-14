// @ts-check
import fs from "node:fs";
import path from "node:path";
import {
  findMatchingDelim,
  lineNumberAt,
  splitTopLevelArgs,
  stripCommentsPreservingLines,
  unwrapStringLiteral,
} from "./lex.js";
import { joinRoutePaths, normalizeMethod, normalizeRoutePath } from "./normalize.js";

/**
 * @typedef {Object} BackendRoute
 * @property {string} method
 * @property {string} rawPath
 * @property {string} normalizedPath
 * @property {string} file
 * @property {number} line
 * @property {string} framework
 * @property {string[]} requestKeys
 * @property {string[]} responseKeys
 */

/**
 * @typedef {Object} RawFileRoute
 * @property {string} routerVar
 * @property {string} method
 * @property {string} rawPath
 * @property {number} line
 * @property {string} framework
 * @property {string[]} requestKeys
 * @property {string[]} responseKeys
 */

const TEST_FILE_RE =
  /(?:^|\/)(?:test|tests|__tests__|__mocks__|fixtures)\/|\.(?:test|spec)\.[^.]+$|_test\.go$|(?:^|\/)test_[^/]+\.py$/i;

/**
 * Return true if the relative POSIX path is a test or fixture file.
 * @param {string} relPath
 * @returns {boolean}
 */
export function isTestFile(relPath) {
  return TEST_FILE_RE.test(relPath.replace(/\\/g, "/"));
}

const JS_ROUTE_METHOD_RE =
  /\b([A-Za-z_$][A-Za-z0-9_$]*)\.(get|post|put|patch|delete|del|options|head|all)\s*\(/gi;

const JS_CHAIN_ROUTE_RE =
  /\b([A-Za-z_$][A-Za-z0-9_$]*)\.route\s*\(\s*(['"`][^'"`]+['"`])\s*\)/g;

const JS_MOUNT_RE =
  /\b([A-Za-z_$][A-Za-z0-9_$]*)\.(?:use|route)\s*\(/g;

const FASTIFY_REGISTER_RE =
  /\b([A-Za-z_$][A-Za-z0-9_$]*)\.register\s*\(/g;

const FASTIFY_ROUTE_OBJ_RE =
  /\b([A-Za-z_$][A-Za-z0-9_$]*)\.route\s*\(\s*\{/g;

/**
 * Parse local imports (`import X from "./foo"`) and CommonJS requires (`const X = require("./foo")`)
 * to map local identifier -> relative target file.
 * @param {string} cleanSrc
 * @param {string} relFile
 * @param {Set<string>} fileSet
 * @returns {Map<string, string>}
 */
function parseLocalImports(cleanSrc, relFile, fileSet) {
  /** @type {Map<string, string>} */
  const map = new Map();
  const dir = path.posix.dirname(relFile);

  const esmRe = /\bimport\s+(?:([A-Za-z_$][A-Za-z0-9_$]*)|\{\s*default\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\})\s+from\s+(['"])([^'"]+)\3/g;
  for (const m of cleanSrc.matchAll(esmRe)) {
    const ident = m[1] || m[2];
    const spec = m[4];
    if (ident && spec.startsWith(".")) {
      const resolved = resolveRelativeModule(dir, spec, fileSet);
      if (resolved) map.set(ident, resolved);
    }
  }

  const cjsRe = /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*require\s*\(\s*(['"])([^'"]+)\2\s*\)/g;
  for (const m of cleanSrc.matchAll(cjsRe)) {
    const ident = m[1];
    const spec = m[3];
    if (ident && spec.startsWith(".")) {
      const resolved = resolveRelativeModule(dir, spec, fileSet);
      if (resolved) map.set(ident, resolved);
    }
  }

  return map;
}

/**
 * Resolve a relative JS/TS import specifier against known project files.
 * @param {string} fromDir
 * @param {string} spec
 * @param {Set<string>} fileSet
 * @returns {string | null}
 */
function resolveRelativeModule(fromDir, spec, fileSet) {
  const joined = path.posix.normalize(path.posix.join(fromDir, spec));
  if (fileSet.has(joined)) return joined;

  const exts = [".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"];
  const stem = joined.replace(/\.(?:js|mjs|cjs|jsx)$/i, "");
  for (const ext of exts) {
    if (fileSet.has(stem + ext)) return stem + ext;
    if (fileSet.has(joined + ext)) return joined + ext;
  }
  for (const ext of exts) {
    if (fileSet.has(joined + "/index" + ext)) return joined + "/index" + ext;
  }
  return null;
}

/**
 * Extract req.body / res.json keys from a nearby handler slice.
 * @param {string} slice
 * @returns {{ requestKeys: string[], responseKeys: string[] }}
 */
function extractHandlerPayloadKeys(slice) {
  /** @type {Set<string>} */
  const reqKeys = new Set();
  /** @type {Set<string>} */
  const resKeys = new Set();

  const destructRe =
    /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*(?:req\.body|request\.body|await\s+(?:req|request)\.json\(\)|body)/g;
  for (const m of slice.matchAll(destructRe)) {
    for (const part of m[1].split(",")) {
      const clean = part.split(":")[0].split("=")[0].trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) {
        reqKeys.add(clean);
      }
    }
  }

  const resJsonRe =
    /(?:res\.json|NextResponse\.json|Response\.json|c\.json|reply\.send|sendJson)\s*\((?:[^,{}]*,)*\s*\{([^}]{1,400})\}/g;
  for (const m of slice.matchAll(resJsonRe)) {
    for (const part of m[1].split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("...")) continue;
      const key = trimmed.split(":")[0].trim().replace(/^['"]|['"]$/g, "");
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
        resKeys.add(key);
      }
    }
  }

  return {
    requestKeys: Array.from(reqKeys),
    responseKeys: Array.from(resKeys),
  };
}

/**
 * Parse routes, local mounts, and cross-file mounts from a JS/TS file.
 * @param {string} relFile
 * @param {string} src
 * @param {Set<string>} fileSet
 * @returns {{
 *   routes: RawFileRoute[],
 *   localMounts: Array<{ targetVar: string, prefix: string }>,
 *   fileMounts: Array<{ targetFile: string, prefix: string }>,
 *   nodeRoutes: BackendRoute[]
 * }}
 */
function parseJsTsFile(relFile, src, fileSet) {
  const clean = stripCommentsPreservingLines(src, "js");
  const imports = parseLocalImports(clean, relFile, fileSet);
  /** @type {RawFileRoute[]} */
  const routes = [];
  /** @type {Array<{ targetVar: string, prefix: string }>} */
  const localMounts = [];
  /** @type {Array<{ targetFile: string, prefix: string }>} */
  const fileMounts = [];
  /** @type {BackendRoute[]} */
  const nodeRoutes = [];

  // 1. Standard router/app HTTP method calls: app.get("/api/x", handler)
  for (const m of clean.matchAll(JS_ROUTE_METHOD_RE)) {
    const varName = m[1];
    const methodName = m[2];
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const closeIdx = findMatchingDelim(clean, openIdx, "(", ")");
    if (closeIdx === -1) continue;

    // Skip client libraries like axios.get / ky.post / fetch / api.get when clearly not a route handler
    const argStr = clean.slice(openIdx + 1, closeIdx);
    const args = splitTopLevelArgs(argStr);
    if (args.length < 2) continue; // Route registration always takes (path, handler...)

    const rawPath = unwrapStringLiteral(args[0]);
    if (!rawPath || !rawPath.startsWith("/")) continue;

    // Avoid false positives on client calls like `axios.get("/api/x", { headers })` or `api.post("/api/x", { id })`
    const restArgs = args.slice(1).join(",").trim();
    const looksLikeClientOpts =
      args.length === 2 &&
      (/^\s*\{/.test(args[1]) || /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(args[1].trim())) &&
      !/=>|\bfunction\b/.test(restArgs) &&
      !/router|app|server|fastify|hono|apiRouter|v\d+Router/i.test(varName);
    if (looksLikeClientOpts && /^(?:axios|ky|http|api|client|request)$/i.test(varName)) {
      continue;
    }
    // Also skip obvious HTTP client methods like `axios.get(url, { params })`
    if (/^(?:axios|ky|got|superagent)$/i.test(varName)) continue;

    const line = lineNumberAt(clean, m.index ?? 0);
    const handlerSlice = clean.slice(openIdx, Math.min(clean.length, closeIdx + 1200));
    const keys = extractHandlerPayloadKeys(handlerSlice);

    routes.push({
      routerVar: varName,
      method: normalizeMethod(methodName),
      rawPath,
      line,
      framework: "express-style",
      requestKeys: keys.requestKeys,
      responseKeys: keys.responseKeys,
    });
  }

  // 2. Chained app.route("/api/users").get(...).post(...)
  for (const m of clean.matchAll(JS_CHAIN_ROUTE_RE)) {
    const rawPath = unwrapStringLiteral(m[2]);
    if (!rawPath || !rawPath.startsWith("/")) continue;
    const startAfter = (m.index ?? 0) + m[0].length;
    const chainWindow = clean.slice(startAfter, Math.min(clean.length, startAfter + 1200));
    const chainRe = /^\s*\.(get|post|put|patch|delete|options|head|all)\s*\(/i;
    let pos = 0;
    while (pos < chainWindow.length) {
      const sub = chainWindow.slice(pos);
      const cm = sub.match(chainRe);
      if (!cm) break;
      const openIdx = pos + cm[0].length - 1;
      const closeIdx = findMatchingDelim(chainWindow, openIdx, "(", ")");
      if (closeIdx === -1) break;
      const line = lineNumberAt(clean, startAfter + pos);
      const keys = extractHandlerPayloadKeys(chainWindow.slice(openIdx, closeIdx + 400));
      routes.push({
        routerVar: m[1],
        method: normalizeMethod(cm[1]),
        rawPath,
        line,
        framework: "express-style",
        requestKeys: keys.requestKeys,
        responseKeys: keys.responseKeys,
      });
      pos = closeIdx + 1;
    }
  }

  // 3. Fastify object route: fastify.route({ method: "POST", url: "/api/x", ... })
  for (const m of clean.matchAll(FASTIFY_ROUTE_OBJ_RE)) {
    const openBrace = (m.index ?? 0) + m[0].length - 1;
    const closeBrace = findMatchingDelim(clean, openBrace, "{", "}");
    if (closeBrace === -1) continue;
    const objBody = clean.slice(openBrace + 1, closeBrace);
    const urlMatch = objBody.match(/\b(?:url|path)\s*:\s*(['"`][^'"`]+['"`])/);
    if (!urlMatch) continue;
    const rawPath = unwrapStringLiteral(urlMatch[1]);
    if (!rawPath || !rawPath.startsWith("/")) continue;

    /** @type {string[]} */
    const methods = [];
    const arrMatch = objBody.match(/\bmethod\s*:\s*\[([^\]]+)\]/);
    if (arrMatch) {
      for (const item of arrMatch[1].split(",")) {
        const u = unwrapStringLiteral(item);
        if (u) methods.push(normalizeMethod(u));
      }
    } else {
      const singleMatch = objBody.match(/\bmethod\s*:\s*(['"`][^'"`]+['"`])/);
      if (singleMatch) {
        const u = unwrapStringLiteral(singleMatch[1]);
        if (u) methods.push(normalizeMethod(u));
      }
    }
    if (methods.length === 0) methods.push("GET");

    const line = lineNumberAt(clean, m.index ?? 0);
    const keys = extractHandlerPayloadKeys(objBody);
    for (const method of methods) {
      routes.push({
        routerVar: m[1],
        method,
        rawPath,
        line,
        framework: "fastify",
        requestKeys: keys.requestKeys,
        responseKeys: keys.responseKeys,
      });
    }
  }

  // 4. Mounts: app.use("/api/users", usersRouter) / app.route("/api/users", usersRouter)
  for (const m of clean.matchAll(JS_MOUNT_RE)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const closeIdx = findMatchingDelim(clean, openIdx, "(", ")");
    if (closeIdx === -1) continue;
    const args = splitTopLevelArgs(clean.slice(openIdx + 1, closeIdx));
    if (args.length < 2) continue;
    const prefix = unwrapStringLiteral(args[0]);
    if (!prefix || !prefix.startsWith("/")) continue;
    for (let i = 1; i < args.length; i++) {
      const arg = args[i].trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(arg)) {
        const imported = imports.get(arg);
        if (imported) {
          fileMounts.push({ targetFile: imported, prefix });
        } else {
          localMounts.push({ targetVar: arg, prefix });
        }
      }
    }
  }

  // 5. Fastify register: fastify.register(usersPlugin, { prefix: "/api/users" })
  for (const m of clean.matchAll(FASTIFY_REGISTER_RE)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const closeIdx = findMatchingDelim(clean, openIdx, "(", ")");
    if (closeIdx === -1) continue;
    const args = splitTopLevelArgs(clean.slice(openIdx + 1, closeIdx));
    if (args.length < 2) continue;
    const pluginVar = args[0].trim();
    const prefixMatch = args[1].match(/\bprefix\s*:\s*(['"`][^'"`]+['"`])/);
    if (!prefixMatch) continue;
    const prefix = unwrapStringLiteral(prefixMatch[1]);
    if (!prefix || !prefix.startsWith("/")) continue;
    const imported = imports.get(pluginVar);
    if (imported) fileMounts.push({ targetFile: imported, prefix });
    else localMounts.push({ targetVar: pluginVar, prefix });
  }

  // 6. Raw Node http server routing: `if (method === "POST" && url.pathname === "/api/connect")`
  //    or `if (url.pathname.startsWith("/api/items/"))`
  const nodeUrlRe =
    /\b(?:url\.pathname|pathname|req\.url)\s*(?:===|==)\s*(['"`])(\/[^'"`\s?]+)\1/g;
  for (const m of clean.matchAll(nodeUrlRe)) {
    const rawPath = m[2];
    if (!rawPath || rawPath === "/" || rawPath === "/index.html") continue;
    const idx = m.index ?? 0;
    const line = lineNumberAt(clean, idx);
    const backStart = Math.max(0, idx - 200);
    const backSlice = clean.slice(backStart, idx);
    const lastIfIdx = backSlice.lastIndexOf("if");
    const lastSemiIdx = Math.max(backSlice.lastIndexOf(";"), backSlice.lastIndexOf("{"));
    const condStart = backStart + Math.max(lastIfIdx !== -1 ? lastIfIdx : 0, lastSemiIdx + 1);
    const fwdSlice = clean.slice(idx + m[0].length, Math.min(clean.length, idx + m[0].length + 120));
    const fwdStop = fwdSlice.search(/[\n;{]/);
    const condEnd = idx + m[0].length + (fwdStop === -1 ? fwdSlice.length : fwdStop);
    const condText = clean.slice(condStart, condEnd);
    const methodMatches = [...condText.matchAll(/\b(?:req\.method|method)\s*(?:===|==)\s*(['"`])([A-Za-z]+)\1/g)];
    const methods =
      methodMatches.length > 0
        ? Array.from(new Set(methodMatches.map((mm) => normalizeMethod(mm[2]))))
        : ["ANY"];

    const bodyWindow = clean.slice(idx, Math.min(clean.length, idx + 800));
    const keys = extractHandlerPayloadKeys(bodyWindow);
    const norm = normalizeRoutePath(rawPath);
    for (const method of methods) {
      nodeRoutes.push({
        method,
        rawPath: norm.rawPath,
        normalizedPath: norm.normalizedPath,
        file: relFile,
        line,
        framework: "node-http",
        requestKeys: keys.requestKeys,
        responseKeys: keys.responseKeys,
      });
    }
  }

  return { routes, localMounts, fileMounts, nodeRoutes };
}

/**
 * Convert a Next.js / SvelteKit file path segment list into an API route path.
 * Strips `(group)` folders and converts `[id]` / `[...slug]`.
 * @param {string[]} dirParts
 * @returns {string}
 */
function fileSegmentsToRoutePath(dirParts) {
  const filtered = dirParts.filter((seg) => seg && !/^\([^)]+\)$/.test(seg));
  return "/" + filtered.join("/");
}

/**
 * Extract Next.js App Router, Pages API, and SvelteKit file-based routes.
 * @param {string} relFile
 * @param {string} src
 * @returns {BackendRoute[]}
 */
function parseFileBasedRoutes(relFile, src) {
  const norm = relFile.replace(/\\/g, "/");
  /** @type {BackendRoute[]} */
  const out = [];
  const clean = stripCommentsPreservingLines(src, "js");

  // Next.js App Router: (src/)?app/.../route.(ts|tsx|js|jsx|mjs|mts)
  const appMatch = norm.match(/^(?:src\/)?app\/(.*\/)?route\.(?:[jt]sx?|mjs|mts)$/i);
  if (appMatch) {
    const sub = (appMatch[1] || "").split("/").filter(Boolean);
    const rawPath = fileSegmentsToRoutePath(sub);
    const routeNorm = normalizeRoutePath(rawPath);
    const exportRe =
      /\bexport\s+(?:async\s+)?(?:function|const|let|var)\s+(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b/g;
    for (const m of clean.matchAll(exportRe)) {
      const line = lineNumberAt(clean, m.index ?? 0);
      const keys = extractHandlerPayloadKeys(clean.slice(m.index ?? 0, (m.index ?? 0) + 1200));
      out.push({
        method: m[1],
        rawPath: routeNorm.rawPath,
        normalizedPath: routeNorm.normalizedPath,
        file: relFile,
        line,
        framework: "nextjs-app",
        requestKeys: keys.requestKeys,
        responseKeys: keys.responseKeys,
      });
    }
    return out;
  }

  // SvelteKit: (src/)?routes/.../+server.(ts|js|mjs|mts)
  const skMatch = norm.match(/^(?:src\/)?routes\/(.*\/)?\+server\.(?:[jt]s|mjs|mts)$/i);
  if (skMatch) {
    const sub = (skMatch[1] || "").split("/").filter(Boolean);
    const rawPath = fileSegmentsToRoutePath(sub);
    const routeNorm = normalizeRoutePath(rawPath);
    const exportRe =
      /\bexport\s+(?:async\s+)?(?:function|const|let|var)\s+(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)\b/g;
    for (const m of clean.matchAll(exportRe)) {
      const line = lineNumberAt(clean, m.index ?? 0);
      out.push({
        method: m[1],
        rawPath: routeNorm.rawPath,
        normalizedPath: routeNorm.normalizedPath,
        file: relFile,
        line,
        framework: "sveltekit",
        requestKeys: [],
        responseKeys: [],
      });
    }
    return out;
  }

  // Next.js Pages API: (src/)?pages/api/...
  const pagesMatch = norm.match(/^(?:src\/)?pages\/(api(?:\/.*)?)\.(?:[jt]sx?|mjs|mts)$/i);
  if (pagesMatch) {
    let subPath = pagesMatch[1];
    subPath = subPath.replace(/\/index$/, "");
    const rawPath = "/" + subPath;
    const routeNorm = normalizeRoutePath(rawPath);
    const methodChecks = [
      ...clean.matchAll(/\breq\.method\s*(?:===|==)\s*(['"])([A-Za-z]+)\1/g),
    ];
    const methods =
      methodChecks.length > 0
        ? Array.from(new Set(methodChecks.map((m) => normalizeMethod(m[2]))))
        : ["ANY"];
    for (const method of methods) {
      out.push({
        method,
        rawPath: routeNorm.rawPath,
        normalizedPath: routeNorm.normalizedPath,
        file: relFile,
        line: 1,
        framework: "nextjs-pages",
        requestKeys: [],
        responseKeys: [],
      });
    }
  }

  return out;
}

/**
 * Extract FastAPI / Flask routes from a Python file.
 * @param {string} relFile
 * @param {string} src
 * @returns {BackendRoute[]}
 */
function parsePythonRoutes(relFile, src) {
  const clean = stripCommentsPreservingLines(src, "py");
  /** @type {Map<string, string>} */
  const routerPrefixes = new Map();

  for (const m of clean.matchAll(
    /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*APIRouter\s*\(([^)]*)\)/g
  )) {
    const prefixM = m[2].match(/\bprefix\s*=\s*(['"])([^'"]+)\1/);
    if (prefixM) routerPrefixes.set(m[1], prefixM[2]);
  }

  for (const m of clean.matchAll(
    /\b([A-Za-z_][A-Za-z0-9_]*)\s*=\s*Blueprint\s*\(([^)]*)\)/g
  )) {
    const prefixM = m[2].match(/\burl_prefix\s*=\s*(['"])([^'"]+)\1/);
    if (prefixM) routerPrefixes.set(m[1], prefixM[2]);
  }

  /** @type {BackendRoute[]} */
  const out = [];

  // @app.get("/...") / @router.post("/...")
  const decMethodRe =
    /@([A-Za-z_][A-Za-z0-9_]*)\.(get|post|put|patch|delete|options|head)\s*\(\s*(['"])(\/[^'"]*)\3/gi;
  for (const m of clean.matchAll(decMethodRe)) {
    const varName = m[1];
    const prefix = routerPrefixes.get(varName) || "";
    const full = joinRoutePaths(prefix, m[4]);
    const norm = normalizeRoutePath(full);
    out.push({
      method: normalizeMethod(m[2]),
      rawPath: norm.rawPath,
      normalizedPath: norm.normalizedPath,
      file: relFile,
      line: lineNumberAt(clean, m.index ?? 0),
      framework: "fastapi",
      requestKeys: [],
      responseKeys: [],
    });
  }

  // @app.route("/...", methods=["GET", "POST"]) or @app.api_route(...)
  const decRouteRe =
    /@([A-Za-z_][A-Za-z0-9_]*)\.(?:route|api_route)\s*\(\s*(['"])(\/[^'"]*)\2([^)]*)\)/gi;
  for (const m of clean.matchAll(decRouteRe)) {
    const varName = m[1];
    const prefix = routerPrefixes.get(varName) || "";
    const full = joinRoutePaths(prefix, m[3]);
    const norm = normalizeRoutePath(full);
    const methodsArg = m[4].match(/\bmethods\s*=\s*\[([^\]]+)\]/);
    /** @type {string[]} */
    const methods = [];
    if (methodsArg) {
      for (const item of methodsArg[1].split(",")) {
        const u = unwrapStringLiteral(item);
        if (u) methods.push(normalizeMethod(u));
      }
    }
    if (methods.length === 0) methods.push("GET");
    const line = lineNumberAt(clean, m.index ?? 0);
    for (const method of methods) {
      out.push({
        method,
        rawPath: norm.rawPath,
        normalizedPath: norm.normalizedPath,
        file: relFile,
        line,
        framework: "flask",
        requestKeys: [],
        responseKeys: [],
      });
    }
  }

  return out;
}

/**
 * Extract Go net/http, Gin, Echo, and Chi routes.
 * @param {string} relFile
 * @param {string} src
 * @returns {BackendRoute[]}
 */
function parseGoRoutes(relFile, src) {
  const clean = stripCommentsPreservingLines(src, "go");
  /** @type {Map<string, string>} */
  const groups = new Map();

  for (const m of clean.matchAll(
    /\b([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*[A-Za-z_][A-Za-z0-9_]*\.Group\s*\(\s*"(\/[^"]*)"/g
  )) {
    groups.set(m[1], m[2]);
  }

  /** @type {BackendRoute[]} */
  const out = [];

  // http.HandleFunc("/api/x", ...) or mux.Handle("POST /api/x", ...)
  for (const m of clean.matchAll(
    /\b[A-Za-z_][A-Za-z0-9_]*\.(?:HandleFunc|Handle)\s*\(\s*"(?:(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+)?(\/[^"]*)"/g
  )) {
    const norm = normalizeRoutePath(m[2]);
    out.push({
      method: m[1] ? normalizeMethod(m[1]) : "ANY",
      rawPath: norm.rawPath,
      normalizedPath: norm.normalizedPath,
      file: relFile,
      line: lineNumberAt(clean, m.index ?? 0),
      framework: "go",
      requestKeys: [],
      responseKeys: [],
    });
  }

  // Gin/Echo/Chi: r.GET("/users/:id", ...) / r.Get("/users/{id}", ...)
  for (const m of clean.matchAll(
    /\b([A-Za-z_][A-Za-z0-9_]*)\.(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD|Get|Post|Put|Patch|Delete)\s*\(\s*"(\/[^"]*)"/g
  )) {
    const prefix = groups.get(m[1]) || "";
    const norm = normalizeRoutePath(joinRoutePaths(prefix, m[3]));
    out.push({
      method: normalizeMethod(m[2]),
      rawPath: norm.rawPath,
      normalizedPath: norm.normalizedPath,
      file: relFile,
      line: lineNumberAt(clean, m.index ?? 0),
      framework: "go",
      requestKeys: [],
      responseKeys: [],
    });
  }

  return out;
}

/**
 * Extract all backend HTTP routes across the scanned project files.
 * @param {string} rootDir
 * @param {string[]} codeFiles
 * @param {(relPath: string) => string} [readFileFn]
 * @returns {BackendRoute[]}
 */
export function extractBackendRoutes(rootDir, codeFiles, readFileFn) {
  const reader =
    readFileFn || ((rel) => fs.readFileSync(path.join(rootDir, rel), "utf8"));
  const prodFiles = codeFiles.filter((f) => !isTestFile(f));
  const fileSet = new Set(prodFiles);

  /** @type {BackendRoute[]} */
  const allRoutes = [];
  /** @type {Map<string, ReturnType<typeof parseJsTsFile>>} */
  const jsParsedByFile = new Map();
  /** @type {Map<string, string[]>} */
  const fileMountPrefixes = new Map();

  for (const relFile of prodFiles) {
    let src;
    try {
      src = reader(relFile);
    } catch {
      continue;
    }

    const ext = path.extname(relFile).toLowerCase();
    if (ext === ".py") {
      allRoutes.push(...parsePythonRoutes(relFile, src));
      continue;
    }
    if (ext === ".go") {
      allRoutes.push(...parseGoRoutes(relFile, src));
      continue;
    }

    if (
      ext === ".js" ||
      ext === ".mjs" ||
      ext === ".cjs" ||
      ext === ".jsx" ||
      ext === ".ts" ||
      ext === ".mts" ||
      ext === ".cts" ||
      ext === ".tsx"
    ) {
      const fileRoutes = parseFileBasedRoutes(relFile, src);
      allRoutes.push(...fileRoutes);

      // Only parse imperative Express/Fastify/Node routes when not a Next.js App/SvelteKit file-route
      if (fileRoutes.length === 0) {
        const parsed = parseJsTsFile(relFile, src, fileSet);
        jsParsedByFile.set(relFile, parsed);
        allRoutes.push(...parsed.nodeRoutes);
        for (const fm of parsed.fileMounts) {
          const list = fileMountPrefixes.get(fm.targetFile) || [];
          list.push(fm.prefix);
          fileMountPrefixes.set(fm.targetFile, list);
        }
      }
    }
  }

  // Resolve local + cross-file router mounts for JS/TS files
  for (const [relFile, parsed] of jsParsedByFile.entries()) {
    /** @type {Map<string, string[]>} */
    const localVarPrefixes = new Map();
    for (const lm of parsed.localMounts) {
      const list = localVarPrefixes.get(lm.targetVar) || [];
      list.push(lm.prefix);
      localVarPrefixes.set(lm.targetVar, list);
    }
    const crossPrefixes = fileMountPrefixes.get(relFile) || [];

    for (const r of parsed.routes) {
      const varPrefixes = localVarPrefixes.get(r.routerVar) || [];
      const effectivePrefixes =
        varPrefixes.length > 0
          ? varPrefixes
          : crossPrefixes.length > 0
            ? crossPrefixes
            : [""];

      for (const prefix of effectivePrefixes) {
        const joined = joinRoutePaths(prefix, r.rawPath);
        const norm = normalizeRoutePath(joined);
        allRoutes.push({
          method: r.method,
          rawPath: norm.rawPath,
          normalizedPath: norm.normalizedPath,
          file: relFile,
          line: r.line,
          framework: r.framework,
          requestKeys: r.requestKeys,
          responseKeys: r.responseKeys,
        });
      }
    }
  }

  return deduplicateRoutes(allRoutes);
}

/**
 * Deduplicate identical method + normalizedPath + file + line entries.
 * @param {BackendRoute[]} routes
 * @returns {BackendRoute[]}
 */
function deduplicateRoutes(routes) {
  /** @type {Map<string, BackendRoute>} */
  const seen = new Map();
  for (const r of routes) {
    const key = `${r.method}|${r.normalizedPath}|${r.file}|${r.line}`;
    if (!seen.has(key)) seen.set(key, r);
  }
  return Array.from(seen.values());
}
