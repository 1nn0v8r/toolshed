// @ts-check
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { matchesAnyGlob } from "./config.js";
import { parseModule } from "./parser.js";
import { CODE_EXTENSIONS, joinPosix, scanProject, toPosix } from "./scanner.js";

const DEFAULT_TEST_PATTERNS = [
  "**/*.test.*",
  "**/*.spec.*",
  "test/**",
  "tests/**",
  "**/test/**",
  "**/tests/**",
  "**/__tests__/**",
  "**/__mocks__/**",
];

const DEFAULT_CONFIG_PATTERNS = [
  "*.config.*",
  "**/*.config.*",
  "**/eslint.config.*",
  "**/jest.config.*",
  "**/vitest.config.*",
  "**/vite.config.*",
  "**/next.config.*",
  "**/playwright.config.*",
  "**/tailwind.config.*",
  "**/postcss.config.*",
  "**/prettier.config.*",
];

const FRAMEWORK_ENTRY_PATTERNS = [
  "app/**/{page,layout,loading,error,not-found,template,default,route,middleware,instrumentation}.*",
  "src/app/**/{page,layout,loading,error,not-found,template,default,route,middleware,instrumentation}.*",
  "pages/**",
  "src/pages/**",
  "bin/**",
  "scripts/**",
  "**/bin/**",
];

const CONVENTIONAL_ENTRY_BASENAMES = [
  "index",
  "main",
  "cli",
  "server",
  "app",
];

const TS_TO_SOURCE_MAP = {
  ".js": [".ts", ".tsx", ".d.ts"],
  ".jsx": [".tsx"],
  ".mjs": [".mts", ".d.mts"],
  ".cjs": [".cts", ".d.cts"],
};

const EXT_PROBES = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".d.ts",
  ".json",
  ".node",
];

const INDEX_PROBES = [
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.cjs",
  "index.d.ts",
];

/**
 * @typedef {object} Finding
 * @property {import("./config.js").RuleId} rule
 * @property {"error" | "warn"} severity
 * @property {string} file
 * @property {number | undefined} [line]
 * @property {string} message
 * @property {string | undefined} [target]
 * @property {string | undefined} [symbol]
 *
 * @typedef {object} EdgeRecord
 * @property {string} from
 * @property {string} to
 * @property {string} specifier
 * @property {string} kind
 * @property {string[]} names
 * @property {boolean} defaultImport
 * @property {boolean} namespace
 * @property {boolean} typeOnly
 * @property {number} line
 *
 * @typedef {object} BlastRadiusReport
 * @property {string[]} targetFiles
 * @property {string[]} directDependencies
 * @property {string[]} directDependents
 * @property {string[]} transitiveDependents
 * @property {string[]} impactedEntrypoints
 * @property {string[]} coveringTests
 * @property {string[]} uncoveredSourceFiles
 *
 * @typedef {object} AnalysisResult
 * @property {string} rootDir
 * @property {number} totalFiles
 * @property {string[]} prodEntrypoints
 * @property {string[]} testEntrypoints
 * @property {Finding[]} findings
 * @property {{ total: number, errors: number, warnings: number, byRule: Record<string, number> }} summary
 * @property {Map<string, Set<string>>} forwardDeps
 * @property {Map<string, Set<string>>} reverseDeps
 * @property {Set<string>} prodReachable
 * @property {Set<string>} testReachable
 * @property {Set<string>} testFiles
 * @property {Set<string>} prodEntrySet
 * @property {Set<string>} declarationFiles
 */

/**
 * Check if a file is a TypeScript declaration file.
 * @param {string} relPath
 * @returns {boolean}
 */
function isDeclarationFile(relPath) {
  return (
    relPath.endsWith(".d.ts") ||
    relPath.endsWith(".d.mts") ||
    relPath.endsWith(".d.cts")
  );
}

/**
 * Find the nearest ancestor item (by `dir`) for a given relative file path.
 * @template {{ dir: string }} T
 * @param {string} filePath
 * @param {T[]} items
 * @returns {T | null}
 */
function findNearestConfig(filePath, items) {
  const dir = path.posix.dirname(filePath) === "." ? "" : path.posix.dirname(filePath);
  /** @type {T | null} */
  let best = null;
  let bestLen = -1;
  for (const item of items) {
    if (
      item.dir === "" ||
      dir === item.dir ||
      dir.startsWith(`${item.dir}/`)
    ) {
      if (item.dir.length > bestLen) {
        best = item;
        bestLen = item.dir.length;
      }
    }
  }
  return best;
}

/**
 * Resolve a candidate POSIX path against `allFiles`, applying TS `.js` -> `.ts` and index fallbacks.
 * @param {string} candidatePosix
 * @param {Set<string>} allFiles
 * @returns {string | null}
 */
function resolveFileCandidate(candidatePosix, allFiles) {
  const clean = path.posix.normalize(candidatePosix).replace(/^\.\//, "");
  if (clean.startsWith("../") || clean === "..") return null;

  if (allFiles.has(clean)) return clean;

  // TypeScript NodeNext resolution: `./foo.js` -> `./foo.ts` / `./foo.tsx`
  const ext = path.posix.extname(clean).toLowerCase();
  const mappedExts = TS_TO_SOURCE_MAP[/** @type {keyof typeof TS_TO_SOURCE_MAP} */ (ext)];
  if (mappedExts) {
    const stem = clean.slice(0, -ext.length);
    for (const altExt of mappedExts) {
      const alt = `${stem}${altExt}`;
      if (allFiles.has(alt)) return alt;
    }
  }

  // Extensionless file probes
  for (const probeExt of EXT_PROBES) {
    const withExt = `${clean}${probeExt}`;
    if (allFiles.has(withExt)) return withExt;
  }

  // Directory index probes
  const dirBase = clean.replace(/\/$/, "");
  for (const idx of INDEX_PROBES) {
    const withIdx = dirBase ? `${dirBase}/${idx}` : idx;
    if (allFiles.has(withIdx)) return withIdx;
  }

  return null;
}

/**
 * Resolve a package.json `exports` or `imports` target value (string or conditional object).
 * @param {unknown} node
 * @returns {string[]}
 */
function collectTargetStrings(node) {
  /** @type {string[]} */
  const out = [];
  if (typeof node === "string") {
    out.push(node);
  } else if (Array.isArray(node)) {
    for (const item of node) {
      out.push(...collectTargetStrings(item));
    }
  } else if (node && typeof node === "object") {
    for (const val of Object.values(node)) {
      out.push(...collectTargetStrings(val));
    }
  }
  return out;
}

/**
 * Match a subpath pattern like `#utils/*` -> `./src/utils/*`.
 * @param {string} specifier
 * @param {Record<string, unknown>} mapObj
 * @returns {string[]}
 */
function matchSubpathMap(specifier, mapObj) {
  if (Object.prototype.hasOwnProperty.call(mapObj, specifier)) {
    return collectTargetStrings(mapObj[specifier]);
  }
  for (const [pattern, target] of Object.entries(mapObj)) {
    const starIdx = pattern.indexOf("*");
    if (starIdx === -1) continue;
    const prefix = pattern.slice(0, starIdx);
    const suffix = pattern.slice(starIdx + 1);
    if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
      const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
      return collectTargetStrings(target).map((t) => t.replace(/\*/g, matched));
    }
  }
  return [];
}

/**
 * Check if a specifier points to an unbuilt TypeScript `outDir` file whose source exists.
 * @param {string} targetRel
 * @param {import("./scanner.js").TsConfigInfo | null} tsCfg
 * @param {Set<string>} allFiles
 * @returns {string | null}
 */
function mapOutDirToSource(targetRel, tsCfg, allFiles) {
  const pkgDir = tsCfg ? tsCfg.dir : "";
  const outDir = tsCfg?.outDir || (pkgDir ? `${pkgDir}/dist` : "dist");
  const rootDir = tsCfg?.rootDir || (pkgDir ? `${pkgDir}/src` : "src");

  const prefix = `${outDir}/`;
  if (targetRel.startsWith(prefix)) {
    const inside = targetRel.slice(prefix.length);
    const candidate = rootDir ? `${rootDir}/${inside}` : inside;
    const resolved = resolveFileCandidate(candidate, allFiles);
    if (resolved) return resolved;
  }

  // Fallback: common `dist/foo.js` -> `src/foo.ts` or `lib/foo.ts`
  if (/(^|\/)(?:dist|build)\//.test(targetRel)) {
    for (const srcFolder of ["src", "lib"]) {
      const swapped = targetRel.replace(/(^|\/)(?:dist|build)\//, `$1${srcFolder}/`);
      const resolved = resolveFileCandidate(swapped, allFiles);
      if (resolved) return resolved;
    }
  }

  return null;
}

/**
 * Resolve an import specifier from `fromFile`.
 * @param {string} fromFile
 * @param {string} specifier
 * @param {import("./scanner.js").ScannedProject} scanned
 * @returns {{ internal: boolean, resolved: string | null }}
 */
function resolveImport(fromFile, specifier, scanned) {
  if (!specifier || specifier.startsWith("node:") || specifier.startsWith("data:") || specifier.startsWith("http:") || specifier.startsWith("https:")) {
    return { internal: false, resolved: null };
  }

  // Strip query/hash fragments like `./foo.svg?raw` without clobbering leading `#subpath`
  const qIdx = specifier.indexOf("?");
  let cleanSpec = qIdx !== -1 ? specifier.slice(0, qIdx) : specifier;
  const hIdx = cleanSpec.indexOf("#", cleanSpec.startsWith("#") ? 1 : 0);
  if (hIdx !== -1) cleanSpec = cleanSpec.slice(0, hIdx);
  const fromDir = path.posix.dirname(fromFile) === "." ? "" : path.posix.dirname(fromFile);

  // 1. Relative import
  if (cleanSpec.startsWith("./") || cleanSpec.startsWith("../") || cleanSpec === "." || cleanSpec === "..") {
    const joined = joinPosix(fromDir, cleanSpec);
    const resolved =
      resolveFileCandidate(joined, scanned.allFiles) ||
      mapOutDirToSource(joined, findNearestConfig(fromFile, scanned.tsConfigs), scanned.allFiles);
    // Build output and other skipped folders are not scanned, but an import into them still works.
    if (!resolved && fs.existsSync(path.join(scanned.rootDir, joined))) {
      return { internal: false, resolved: null };
    }
    return { internal: true, resolved };
  }

  // 2. Package `#imports` subpath import
  if (specifier.startsWith("#")) {
    const pkg = findNearestConfig(fromFile, scanned.packages);
    if (pkg && pkg.data.imports && typeof pkg.data.imports === "object") {
      const targets = matchSubpathMap(
        cleanSpec,
        /** @type {Record<string, unknown>} */ (pkg.data.imports)
      );
      for (const t of targets) {
        if (t.startsWith("./") || t.startsWith("../")) {
          const resolved = resolveFileCandidate(joinPosix(pkg.dir, t), scanned.allFiles);
          if (resolved) return { internal: true, resolved };
        }
      }
      return { internal: true, resolved: null };
    }
    return { internal: false, resolved: null };
  }

  // 3. tsconfig / jsconfig `paths` and `baseUrl`
  const tsCfg = findNearestConfig(fromFile, scanned.tsConfigs);
  if (tsCfg) {
    if (Object.keys(tsCfg.paths).length > 0) {
      const matchedTargets = matchSubpathMap(cleanSpec, tsCfg.paths);
      if (matchedTargets.length > 0) {
        const base = tsCfg.baseUrl ?? tsCfg.dir;
        for (const t of matchedTargets) {
          const resolved = resolveFileCandidate(joinPosix(base, t), scanned.allFiles);
          if (resolved) return { internal: true, resolved };
        }
        return { internal: true, resolved: null };
      }
    }
    if (tsCfg.baseUrl !== undefined) {
      const baseCandidate = joinPosix(tsCfg.baseUrl, cleanSpec);
      const resolved = resolveFileCandidate(baseCandidate, scanned.allFiles);
      if (resolved) return { internal: true, resolved };
    }
  }

  // 4. Workspace / self-package import (e.g. `@myorg/core` or `@myorg/core/utils`)
  for (const pkg of scanned.packages) {
    const pkgName = typeof pkg.data.name === "string" ? pkg.data.name : "";
    if (!pkgName) continue;
    if (cleanSpec === pkgName || cleanSpec.startsWith(`${pkgName}/`)) {
      const subpath = cleanSpec === pkgName ? "." : `./${cleanSpec.slice(pkgName.length + 1)}`;
      if (pkg.data.exports && typeof pkg.data.exports === "object") {
        const targets = matchSubpathMap(
          subpath,
          /** @type {Record<string, unknown>} */ (pkg.data.exports)
        );
        for (const t of targets) {
          const joined = joinPosix(pkg.dir, t);
          const resolved =
            resolveFileCandidate(joined, scanned.allFiles) ||
            mapOutDirToSource(joined, findNearestConfig(pkg.file, scanned.tsConfigs), scanned.allFiles);
          if (resolved) return { internal: true, resolved };
        }
      }
      if (subpath === "." && typeof pkg.data.main === "string") {
        const joined = joinPosix(pkg.dir, pkg.data.main);
        const resolved =
          resolveFileCandidate(joined, scanned.allFiles) ||
          mapOutDirToSource(joined, findNearestConfig(pkg.file, scanned.tsConfigs), scanned.allFiles);
        if (resolved) return { internal: true, resolved };
      }
      return { internal: true, resolved: null };
    }
  }

  return { internal: false, resolved: null };
}

/**
 * Extract script file references from command strings like `node tools/foo/src/cli.js`.
 * @param {string} cmdText
 * @param {string} baseDir
 * @param {Set<string>} allFiles
 * @returns {string[]}
 */
function extractCommandScriptPaths(cmdText, baseDir, allFiles) {
  /** @type {string[]} */
  const found = [];
  const re = /\b(?:node|tsx|ts-node|bun)\s+(?:--[^\s]+\s+)*(["']?)([^\s"'|;&>]+)\1/g;
  for (const m of cmdText.matchAll(re)) {
    const rawTarget = m[2];
    if (!rawTarget || rawTarget.startsWith("-")) continue;
    const joined = joinPosix(baseDir, rawTarget);
    const resolved =
      resolveFileCandidate(joined, allFiles) ||
      resolveFileCandidate(rawTarget, allFiles);
    if (resolved) found.push(resolved);
  }
  return found;
}

/**
 * Analyze a repository's internal wiring, exports, reachability, and cycles.
 * @param {import("./config.js").WireCheckOptions} options
 * @returns {AnalysisResult}
 */
export function analyzeProject(options) {
  const scanned = scanProject(options.rootDir, options.ignore);
  const codeFileSet = new Set(scanned.codeFiles);
  const declarationFiles = new Set(scanned.codeFiles.filter(isDeclarationFile));

  /** @type {Map<string, import("./parser.js").ParsedModule>} */
  const parsedMap = new Map();
  for (const file of scanned.codeFiles) {
    const absPath = path.join(options.rootDir, file);
    try {
      const content = fs.readFileSync(absPath, "utf8");
      parsedMap.set(file, parseModule(content));
    } catch {
      parsedMap.set(file, {
        imports: [],
        namedExports: [],
        hasDefault: false,
        defaultLine: null,
        reexports: [],
        isCommonJs: false,
        hasShebang: false,
      });
    }
  }

  /** @type {Finding[]} */
  const findings = [];
  const ignoredRules = new Set(options.ignoreRules);

  /**
   * Add a finding if its rule is not ignored.
   * @param {Finding} finding
   */
  function addFinding(finding) {
    if (ignoredRules.has(finding.rule)) return;
    findings.push(finding);
  }

  // Classify test files & production entrypoints
  const testPatterns = [...DEFAULT_TEST_PATTERNS, ...options.testPatterns];
  /** @type {Set<string>} */
  const testFiles = new Set();
  /** @type {Set<string>} */
  const prodEntrySet = new Set();

  for (const file of scanned.codeFiles) {
    if (matchesAnyGlob(file, testPatterns)) {
      testFiles.add(file);
    }
  }

  // Package.json entrypoints & broken-entrypoint checks
  for (const pkg of scanned.packages) {
    const tsCfg = findNearestConfig(pkg.file, scanned.tsConfigs);
    let hasExplicitPkgEntry = false;

    /**
     * Register a package.json entrypoint string and check if missing.
     * @param {string} field
     * @param {string} rawTarget
     */
    function checkAndAddEntry(field, rawTarget) {
      if (!rawTarget || rawTarget.includes("*")) return;
      hasExplicitPkgEntry = true;
      const joined = joinPosix(pkg.dir, rawTarget);
      const direct = resolveFileCandidate(joined, scanned.allFiles);
      if (direct) {
        if (codeFileSet.has(direct)) prodEntrySet.add(direct);
        return;
      }
      const mapped = mapOutDirToSource(joined, tsCfg, scanned.allFiles);
      if (mapped) {
        if (codeFileSet.has(mapped)) prodEntrySet.add(mapped);
        return;
      }
      // If it points into dist/ or build/ (likely not built yet), only flag if no source file at all
      if (!/(^|\/)(?:dist|build)\//.test(joined)) {
        addFinding({
          rule: "broken-entrypoint",
          severity: "error",
          file: pkg.file,
          target: rawTarget,
          message: `package.json "${field}" points to missing file "${rawTarget}".`,
        });
      }
    }

    for (const field of ["main", "module", "types", "typings", "browser"]) {
      const val = pkg.data[field];
      if (typeof val === "string") checkAndAddEntry(field, val);
    }

    if (typeof pkg.data.bin === "string") {
      checkAndAddEntry("bin", pkg.data.bin);
    } else if (pkg.data.bin && typeof pkg.data.bin === "object") {
      for (const [binName, binTarget] of Object.entries(pkg.data.bin)) {
        if (typeof binTarget === "string") {
          checkAndAddEntry(`bin.${binName}`, binTarget);
        }
      }
    }

    if (typeof pkg.data.exports === "string") {
      checkAndAddEntry("exports", pkg.data.exports);
    } else if (pkg.data.exports && typeof pkg.data.exports === "object") {
      for (const target of collectTargetStrings(pkg.data.exports)) {
        checkAndAddEntry("exports", target);
      }
    }

    if (pkg.data.scripts && typeof pkg.data.scripts === "object") {
      for (const scriptVal of Object.values(pkg.data.scripts)) {
        if (typeof scriptVal !== "string") continue;
        for (const ref of extractCommandScriptPaths(scriptVal, pkg.dir, scanned.allFiles)) {
          if (codeFileSet.has(ref) && !testFiles.has(ref)) {
            prodEntrySet.add(ref);
          }
        }
      }
    }

    // If a package has no explicit entrypoints, check conventional entry filenames inside pkg.dir
    if (!hasExplicitPkgEntry) {
      for (const file of scanned.codeFiles) {
        if (testFiles.has(file)) continue;
        const inPkg =
          pkg.dir === "" ? !file.includes("/") || file.startsWith("src/") : file.startsWith(`${pkg.dir}/`);
        if (!inPkg) continue;
        const relToPkg = pkg.dir ? file.slice(pkg.dir.length + 1) : file;
        const ext = path.posix.extname(relToPkg);
        const stem = relToPkg.slice(0, -ext.length);
        if (
          CONVENTIONAL_ENTRY_BASENAMES.includes(stem) ||
          CONVENTIONAL_ENTRY_BASENAMES.some((b) => stem === `src/${b}`)
        ) {
          prodEntrySet.add(file);
        }
      }
    }
  }

  // Workflow CI script references -> prod roots
  for (const wf of scanned.workflowFiles) {
    try {
      const content = fs.readFileSync(path.join(options.rootDir, wf), "utf8");
      for (const ref of extractCommandScriptPaths(content, "", scanned.allFiles)) {
        if (codeFileSet.has(ref) && !testFiles.has(ref)) {
          prodEntrySet.add(ref);
        }
      }
    } catch {
      // Ignore unreadable workflow
    }
  }

  // MCP config manifests (.mcp.json / mcp.json) script references -> prod roots
  for (const mcpCfg of scanned.mcpConfigFiles) {
    const mcpDir = path.posix.dirname(mcpCfg) === "." ? "" : path.posix.dirname(mcpCfg);
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(options.rootDir, mcpCfg), "utf8"));
      for (const val of collectTargetStrings(raw)) {
        const cleaned = val.replace(/^\$\{[^}]+\}\/?/, "");
        if (!cleaned || cleaned.startsWith("-")) continue;
        const resolved =
          resolveFileCandidate(joinPosix(mcpDir, cleaned), scanned.allFiles) ||
          resolveFileCandidate(cleaned, scanned.allFiles);
        if (resolved && codeFileSet.has(resolved) && !testFiles.has(resolved)) {
          prodEntrySet.add(resolved);
        }
      }
    } catch {
      // Ignore malformed MCP config
    }
  }

  // Executable shebang scripts (`#!/usr/bin/env node`), config files, framework conventions, and `--entry` globs
  for (const file of scanned.codeFiles) {
    if (testFiles.has(file)) continue;
    const parsed = parsedMap.get(file);
    if (
      parsed?.hasShebang ||
      matchesAnyGlob(file, DEFAULT_CONFIG_PATTERNS) ||
      matchesAnyGlob(file, FRAMEWORK_ENTRY_PATTERNS) ||
      matchesAnyGlob(file, options.entryPoints)
    ) {
      prodEntrySet.add(file);
    }
  }

  // If no package.json existed at all, treat top-level conventional entrypoints as roots
  if (scanned.packages.length === 0) {
    for (const file of scanned.codeFiles) {
      if (testFiles.has(file)) continue;
      const ext = path.posix.extname(file);
      const stem = file.slice(0, -ext.length);
      if (
        CONVENTIONAL_ENTRY_BASENAMES.includes(stem) ||
        CONVENTIONAL_ENTRY_BASENAMES.some((b) => stem === `src/${b}`)
      ) {
        prodEntrySet.add(file);
      }
    }
  }

  // Build import/export graph
  /** @type {Map<string, Set<string>>} */
  const forwardDeps = new Map();
  /** @type {Map<string, Set<string>>} */
  const runtimeForwardDeps = new Map();
  /** @type {Map<string, Set<string>>} */
  const reverseDeps = new Map();
  /** @type {EdgeRecord[]} */
  const edges = [];

  for (const file of scanned.codeFiles) {
    forwardDeps.set(file, new Set());
    runtimeForwardDeps.set(file, new Set());
    reverseDeps.set(file, new Set());
  }

  /** @type {Map<string, boolean>} */
  const hasExternalReexportMap = new Map();

  for (const file of scanned.codeFiles) {
    const parsed = parsedMap.get(file);
    if (!parsed) continue;

    for (const re of parsed.reexports) {
      const res = resolveImport(file, re.specifier, scanned);
      if (!res.internal) {
        hasExternalReexportMap.set(file, true);
      }
    }

    for (const imp of parsed.imports) {
      const res = resolveImport(file, imp.specifier, scanned);
      if (!res.internal) continue;
      if (!res.resolved) {
        addFinding({
          rule: "broken-import",
          severity: "error",
          file,
          line: imp.line,
          target: imp.specifier,
          message: `Cannot resolve internal import "${imp.specifier}".`,
        });
        continue;
      }

      if (codeFileSet.has(res.resolved)) {
        forwardDeps.get(file)?.add(res.resolved);
        reverseDeps.get(res.resolved)?.add(file);
        if (!imp.typeOnly && imp.kind !== "mock") {
          runtimeForwardDeps.get(file)?.add(res.resolved);
        }
        edges.push({
          from: file,
          to: res.resolved,
          specifier: imp.specifier,
          kind: imp.kind,
          names: imp.names,
          defaultImport: imp.defaultImport,
          namespace: imp.namespace,
          typeOnly: imp.typeOnly,
          line: imp.line,
        });
      }
    }
  }

  /**
   * Resolve all exported symbols of a module, following `export *` and named re-exports.
   * @param {string} file
   * @param {Set<string>} [visited]
   * @returns {{
   *   named: Map<string, { originFile: string, originName: string }>,
   *   hasDefault: boolean,
   *   defaultOrigin: { originFile: string, originName: string } | null,
   *   hasExternalReexport: boolean,
   *   isCommonJs: boolean
   * }}
   */
  function resolveExports(file, visited = new Set()) {
    /** @type {Map<string, { originFile: string, originName: string }>} */
    const named = new Map();
    let hasDefault = false;
    /** @type {{ originFile: string, originName: string } | null} */
    let defaultOrigin = null;
    let hasExternalReexport = Boolean(hasExternalReexportMap.get(file));
    const parsed = parsedMap.get(file);
    if (!parsed || visited.has(file)) {
      return {
        named,
        hasDefault,
        defaultOrigin,
        hasExternalReexport,
        isCommonJs: Boolean(parsed?.isCommonJs),
      };
    }
    visited.add(file);

    for (const exp of parsed.namedExports) {
      named.set(exp.name, { originFile: file, originName: exp.name });
    }
    if (parsed.hasDefault) {
      hasDefault = true;
      defaultOrigin = { originFile: file, originName: "default" };
    }

    // Merge sibling TypeScript declaration file (e.g. `index.js` + `index.d.ts`)
    const fileExt = path.posix.extname(file).toLowerCase();
    const sibExts = TS_TO_SOURCE_MAP[/** @type {keyof typeof TS_TO_SOURCE_MAP} */ (fileExt)];
    if (sibExts) {
      const stem = file.slice(0, -fileExt.length);
      for (const sibExt of sibExts) {
        if (!sibExt.startsWith(".d.")) continue;
        const sibPath = `${stem}${sibExt}`;
        if (codeFileSet.has(sibPath) && !visited.has(sibPath)) {
          const sibExports = resolveExports(sibPath, visited);
          for (const [sym, origin] of sibExports.named.entries()) {
            if (!named.has(sym)) named.set(sym, origin);
          }
          if (sibExports.hasDefault && !hasDefault) {
            hasDefault = true;
            defaultOrigin = sibExports.defaultOrigin;
          }
        }
      }
    }

    for (const re of parsed.reexports) {
      const res = resolveImport(file, re.specifier, scanned);
      if (!res.internal) {
        hasExternalReexport = true;
        continue;
      }
      if (!res.resolved || !codeFileSet.has(res.resolved)) continue;
      const targetExports = resolveExports(res.resolved, visited);
      if (targetExports.hasExternalReexport) hasExternalReexport = true;

      if (re.all) {
        for (const [sym, origin] of targetExports.named.entries()) {
          if (!named.has(sym)) named.set(sym, origin);
        }
      } else {
        for (const item of re.items) {
          if (item.local === "*") {
            named.set(item.exported, { originFile: res.resolved, originName: "*" });
          } else if (item.local === "default") {
            const origin = targetExports.defaultOrigin || {
              originFile: res.resolved,
              originName: "default",
            };
            if (item.exported === "default") {
              hasDefault = true;
              defaultOrigin = origin;
            } else {
              named.set(item.exported, origin);
            }
          } else {
            const origin = targetExports.named.get(item.local) || {
              originFile: res.resolved,
              originName: item.local,
            };
            if (item.exported === "default") {
              hasDefault = true;
              defaultOrigin = origin;
            } else {
              named.set(item.exported, origin);
            }
          }
        }
      }
    }

    return {
      named,
      hasDefault,
      defaultOrigin,
      hasExternalReexport,
      isCommonJs: parsed.isCommonJs,
    };
  }

  /** @type {Map<string, ReturnType<typeof resolveExports>>} */
  const resolvedExportsCache = new Map();
  for (const file of scanned.codeFiles) {
    resolvedExportsCache.set(file, resolveExports(file));
  }

  // Track used exports: key `${originFile}::${originName}`
  /** @type {Set<string>} */
  const usedExports = new Set();
  /** @type {Set<string>} */
  const namespaceUsedFiles = new Set();

  /**
   * Mark a symbol and its underlying origin as used.
   * @param {string} targetFile
   * @param {string} symbol
   */
  function markExportUsed(targetFile, symbol) {
    usedExports.add(`${targetFile}::${symbol}`);
    const expInfo = resolvedExportsCache.get(targetFile);
    if (!expInfo) return;
    if (symbol === "default" && expInfo.defaultOrigin) {
      usedExports.add(`${expInfo.defaultOrigin.originFile}::${expInfo.defaultOrigin.originName}`);
    } else {
      const origin = expInfo.named.get(symbol);
      if (origin) {
        usedExports.add(`${origin.originFile}::${origin.originName}`);
        if (origin.originName === "*") {
          namespaceUsedFiles.add(origin.originFile);
        }
      }
    }
  }

  // Validate named/default imports & mark export consumption
  for (const edge of edges) {
    const targetExports = resolvedExportsCache.get(edge.to);
    if (!targetExports) continue;

    if (edge.namespace || edge.kind === "side-effect" || edge.kind === "require" || edge.kind === "dynamic" || edge.kind === "mock") {
      if (edge.namespace) {
        namespaceUsedFiles.add(edge.to);
        // Also mark re-exported origins from target as used when namespace-imported
        for (const origin of targetExports.named.values()) {
          usedExports.add(`${origin.originFile}::${origin.originName}`);
        }
        if (targetExports.defaultOrigin) {
          usedExports.add(`${targetExports.defaultOrigin.originFile}::${targetExports.defaultOrigin.originName}`);
        }
      }
      continue;
    }

    // Re-export edge from `edge.from`: don't blindly mark origin used unless `edge.from` is an entrypoint or imported;
    // instead, `markExportUsed` propagates through `resolvedExportsCache` when consumers import from `edge.from`.
    if (edge.kind === "reexport") {
      if (edge.defaultImport && !targetExports.hasDefault && !targetExports.isCommonJs && !targetExports.hasExternalReexport && !isDeclarationFile(edge.to)) {
        addFinding({
          rule: "missing-export",
          severity: "error",
          file: edge.from,
          line: edge.line,
          target: edge.to,
          symbol: "default",
          message: `Re-exports missing default export from "${edge.to}".`,
        });
      }
      for (const name of edge.names) {
        if (!targetExports.named.has(name) && !targetExports.isCommonJs && !targetExports.hasExternalReexport && !isDeclarationFile(edge.to)) {
          addFinding({
            rule: "missing-export",
            severity: "error",
            file: edge.from,
            line: edge.line,
            target: edge.to,
            symbol: name,
            message: `Re-exports "${name}", which is not exported by "${edge.to}".`,
          });
        }
      }
      continue;
    }

    if (edge.defaultImport) {
      if (
        !targetExports.hasDefault &&
        !targetExports.isCommonJs &&
        !targetExports.hasExternalReexport &&
        !isDeclarationFile(edge.to)
      ) {
        addFinding({
          rule: "missing-export",
          severity: "error",
          file: edge.from,
          line: edge.line,
          target: edge.to,
          symbol: "default",
          message: `Imports default export from "${edge.to}", which has no default export.`,
        });
      } else {
        markExportUsed(edge.to, "default");
      }
    }

    for (const name of edge.names) {
      if (
        !targetExports.named.has(name) &&
        !targetExports.isCommonJs &&
        !targetExports.hasExternalReexport &&
        !isDeclarationFile(edge.to)
      ) {
        addFinding({
          rule: "missing-export",
          severity: "error",
          file: edge.from,
          line: edge.line,
          target: edge.to,
          symbol: name,
          message: `Imports "${name}" from "${edge.to}", which does not export "${name}".`,
        });
      } else {
        markExportUsed(edge.to, name);
      }
    }
  }

  // All exports of production entrypoints are public API -> mark them and their origins used
  for (const entry of prodEntrySet) {
    namespaceUsedFiles.add(entry);
    const expInfo = resolvedExportsCache.get(entry);
    if (!expInfo) continue;
    for (const sym of expInfo.named.keys()) {
      markExportUsed(entry, sym);
    }
    if (expInfo.hasDefault) {
      markExportUsed(entry, "default");
    }
  }

  // BFS reachability from prod roots and test roots
  /** @type {Set<string>} */
  const prodReachable = new Set();
  /** @type {string[]} */
  const prodQueue = [...prodEntrySet];
  while (prodQueue.length > 0) {
    const cur = /** @type {string} */ (prodQueue.shift());
    if (prodReachable.has(cur)) continue;
    prodReachable.add(cur);
    for (const next of forwardDeps.get(cur) || []) {
      if (!prodReachable.has(next)) prodQueue.push(next);
    }
  }

  /** @type {Set<string>} */
  const testReachable = new Set();
  /** @type {string[]} */
  const testQueue = [...testFiles];
  while (testQueue.length > 0) {
    const cur = /** @type {string} */ (testQueue.shift());
    if (testReachable.has(cur)) continue;
    testReachable.add(cur);
    for (const next of forwardDeps.get(cur) || []) {
      if (!testReachable.has(next)) testQueue.push(next);
    }
  }

  // Flag orphan files & test-only unwired modules
  for (const file of scanned.codeFiles) {
    if (prodEntrySet.has(file) || testFiles.has(file) || declarationFiles.has(file)) {
      continue;
    }
    if (!prodReachable.has(file)) {
      if (testReachable.has(file)) {
        addFinding({
          rule: "test-only-module",
          severity: "warn",
          file,
          message: `Module "${file}" is imported by tests but never wired into any production entrypoint.`,
        });
      } else {
        addFinding({
          rule: "orphan-file",
          severity: "warn",
          file,
          message: `Orphan file "${file}" is not imported by any entrypoint or test.`,
        });
      }
    }
  }

  // Flag unused exports (on non-entrypoint, non-test, non-declaration files)
  if (options.includeUnusedExports) {
    for (const file of scanned.codeFiles) {
      if (prodEntrySet.has(file) || testFiles.has(file) || declarationFiles.has(file)) {
        continue;
      }
      if (namespaceUsedFiles.has(file)) continue;
      // Don't double-spam unused exports on completely orphan files
      if (!prodReachable.has(file) && !testReachable.has(file)) continue;

      const parsed = parsedMap.get(file);
      if (!parsed || parsed.isCommonJs) continue;

      for (const exp of parsed.namedExports) {
        const exportKey = `${file}::${exp.name}`;
        if (
          matchesAnyGlob(file, options.ignoreExports) ||
          options.ignoreExports.includes(exp.name) ||
          options.ignoreExports.includes(`${file}:${exp.name}`)
        ) {
          continue;
        }
        if (!usedExports.has(exportKey)) {
          addFinding({
            rule: "unused-export",
            severity: "warn",
            file,
            line: exp.line,
            symbol: exp.name,
            message: `Exported symbol "${exp.name}" is never imported anywhere in the project.`,
          });
        }
      }

      if (
        parsed.hasDefault &&
        !usedExports.has(`${file}::default`) &&
        !matchesAnyGlob(file, options.ignoreExports) &&
        !options.ignoreExports.includes("default") &&
        !options.ignoreExports.includes(`${file}:default`)
      ) {
        addFinding({
          rule: "unused-export",
          severity: "warn",
          file,
          line: parsed.defaultLine ?? undefined,
          symbol: "default",
          message: `Default export in "${file}" is never imported anywhere in the project.`,
        });
      }
    }
  }

  // Circular runtime import detection
  if (options.checkCycles) {
    const cycles = detectCycles(scanned.codeFiles, runtimeForwardDeps);
    for (const cycle of cycles) {
      addFinding({
        rule: "circular-import",
        severity: "warn",
        file: cycle[0],
        message: `Circular import detected: ${cycle.join(" -> ")}`,
      });
    }
  }

  return {
    rootDir: options.rootDir,
    totalFiles: scanned.codeFiles.length,
    prodEntrypoints: [...prodEntrySet].sort(),
    testEntrypoints: [...testFiles].sort(),
    findings,
    summary: summarizeFindings(findings),
    forwardDeps,
    reverseDeps,
    prodReachable,
    testReachable,
    testFiles,
    prodEntrySet,
    declarationFiles,
  };
}

/**
 * Summarize findings counts by severity and rule.
 * @param {Finding[]} findings
 * @returns {{ total: number, errors: number, warnings: number, byRule: Record<string, number> }}
 */
export function summarizeFindings(findings) {
  /** @type {Record<string, number>} */
  const byRule = {};
  let errors = 0;
  let warnings = 0;
  for (const f of findings) {
    if (f.severity === "error") errors += 1;
    else warnings += 1;
    byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  }
  return {
    total: findings.length,
    errors,
    warnings,
    byRule,
  };
}

/**
 * Detect elementary runtime import cycles, deduplicated by canonical rotation.
 * @param {string[]} nodes
 * @param {Map<string, Set<string>>} adj
 * @returns {string[][]}
 */
function detectCycles(nodes, adj) {
  /** @type {Map<string, number>} */
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  /** @type {string[]} */
  const stack = [];
  /** @type {Set<string>} */
  const seenKeys = new Set();
  /** @type {string[][]} */
  const cycles = [];

  /**
   * DFS traversal.
   * @param {string} u
   */
  function dfs(u) {
    state.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) || []) {
      const st = state.get(v) || 0;
      if (st === 1) {
        const idx = stack.indexOf(v);
        if (idx !== -1) {
          const ring = stack.slice(idx);
          let minIdx = 0;
          for (let i = 1; i < ring.length; i++) {
            if (ring[i] < ring[minIdx]) minIdx = i;
          }
          const canonical = [...ring.slice(minIdx), ...ring.slice(0, minIdx)];
          const key = canonical.join("|");
          if (!seenKeys.has(key)) {
            seenKeys.add(key);
            cycles.push([...canonical, canonical[0]]);
          }
        }
      } else if (st === 0) {
        dfs(v);
      }
    }
    stack.pop();
    state.set(u, 2);
  }

  for (const node of nodes) {
    if ((state.get(node) || 0) === 0) {
      dfs(node);
    }
  }
  return cycles;
}

/**
 * Compute forward & reverse blast radius for one or more target files/dirs.
 * @param {AnalysisResult} analysis
 * @param {string[]} targetSpecs
 * @returns {BlastRadiusReport}
 */
export function computeBlastRadius(analysis, targetSpecs) {
  const allCode = [...analysis.forwardDeps.keys()];
  /** @type {Set<string>} */
  const targetSet = new Set();

  for (const raw of targetSpecs) {
    const norm = toPosix(raw).replace(/^\.\//, "").replace(/\/$/, "");
    if (!norm) continue;
    if (analysis.forwardDeps.has(norm)) {
      targetSet.add(norm);
    } else {
      for (const f of allCode) {
        if (f === norm || f.startsWith(`${norm}/`)) {
          targetSet.add(f);
        }
      }
    }
  }

  /** @type {Set<string>} */
  const directDeps = new Set();
  /** @type {Set<string>} */
  const directImporters = new Set();
  /** @type {Set<string>} */
  const transitiveImporters = new Set();
  /** @type {string[]} */
  const queue = [];

  for (const t of targetSet) {
    for (const dep of analysis.forwardDeps.get(t) || []) {
      if (!targetSet.has(dep)) directDeps.add(dep);
    }
    for (const imp of analysis.reverseDeps.get(t) || []) {
      if (!targetSet.has(imp)) {
        directImporters.add(imp);
        queue.push(imp);
      }
    }
  }

  while (queue.length > 0) {
    const cur = /** @type {string} */ (queue.shift());
    if (transitiveImporters.has(cur)) continue;
    transitiveImporters.add(cur);
    for (const imp of analysis.reverseDeps.get(cur) || []) {
      if (!targetSet.has(imp) && !transitiveImporters.has(imp)) {
        queue.push(imp);
      }
    }
  }

  /** @type {string[]} */
  const impactedEntrypoints = [];
  /** @type {string[]} */
  const coveringTests = [];

  for (const t of targetSet) {
    if (analysis.prodEntrySet.has(t)) impactedEntrypoints.push(t);
    if (analysis.testFiles.has(t)) coveringTests.push(t);
  }
  for (const f of transitiveImporters) {
    if (analysis.prodEntrySet.has(f) && !impactedEntrypoints.includes(f)) {
      impactedEntrypoints.push(f);
    }
    if (analysis.testFiles.has(f) && !coveringTests.includes(f)) {
      coveringTests.push(f);
    }
  }

  /** @type {string[]} */
  const uncoveredSourceFiles = [];
  for (const t of targetSet) {
    if (analysis.testFiles.has(t) || analysis.declarationFiles.has(t)) continue;
    // Check if any test file directly or transitively imports `t`
    let covered = false;
    /** @type {Set<string>} */
    const seen = new Set();
    const q = [t];
    while (q.length > 0) {
      const cur = /** @type {string} */ (q.shift());
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (analysis.testFiles.has(cur)) {
        covered = true;
        break;
      }
      for (const imp of analysis.reverseDeps.get(cur) || []) {
        if (!seen.has(imp)) q.push(imp);
      }
    }
    if (!covered) uncoveredSourceFiles.push(t);
  }

  return {
    targetFiles: [...targetSet].sort(),
    directDependencies: [...directDeps].sort(),
    directDependents: [...directImporters].sort(),
    transitiveDependents: [...transitiveImporters].sort(),
    impactedEntrypoints: impactedEntrypoints.sort(),
    coveringTests: coveringTests.sort(),
    uncoveredSourceFiles: uncoveredSourceFiles.sort(),
  };
}

/**
 * Run a git command safely inside `rootDir`.
 * @param {string} rootDir
 * @param {string[]} args
 * @returns {string}
 */
function runGit(rootDir, args) {
  return execFileSync("git", ["-c", "core.quotepath=off", ...args], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/**
 * Collect changed, added, and deleted files from git for `diff` mode.
 * @param {string} rootDir
 * @param {{ base?: string, staged?: boolean }} opts
 * @returns {{ rangeLabel: string, changed: Set<string>, deleted: Set<string> }}
 */
export function getGitChangedFiles(rootDir, opts) {
  try {
    runGit(rootDir, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    throw new Error(`Not inside a git repository: ${rootDir}`);
  }

  /** @type {Set<string>} */
  const changed = new Set();
  /** @type {Set<string>} */
  const deleted = new Set();
  let rangeLabel = "working-tree";

  /**
   * Parse `git diff --name-status` output lines.
   * @param {string} output
   */
  function parseNameStatus(output) {
    if (!output) return;
    for (const line of output.split(/\r?\n/)) {
      const parts = line.split("\t");
      if (parts.length < 2) continue;
      const status = parts[0];
      if (status.startsWith("D")) {
        deleted.add(toPosix(parts[1]));
      } else if (status.startsWith("R") && parts[2]) {
        deleted.add(toPosix(parts[1]));
        changed.add(toPosix(parts[2]));
      } else {
        changed.add(toPosix(parts[1]));
      }
    }
  }

  /** Files git does not track yet. */
  function addUntracked() {
    for (const f of runGit(rootDir, ["ls-files", "--others", "--exclude-standard"]).split(/\r?\n/)) {
      if (f.trim()) changed.add(toPosix(f.trim()));
    }
  }

  if (opts.staged) {
    rangeLabel = "staged";
    parseNameStatus(runGit(rootDir, ["diff", "--relative", "--cached", "--name-status"]));
  } else if (opts.base) {
    const mb = runGit(rootDir, ["merge-base", opts.base, "HEAD"]);
    rangeLabel = `changes since ${opts.base}`;
    // Without a second commit git compares the files on disk, so uncommitted work counts.
    parseNameStatus(runGit(rootDir, ["diff", "--relative", "--name-status", mb]));
    addUntracked();
  } else {
    const statusOut = runGit(rootDir, ["status", "--porcelain"]);
    if (statusOut) {
      rangeLabel = "working-tree";
      parseNameStatus(runGit(rootDir, ["diff", "--relative", "--name-status", "HEAD"]));
      addUntracked();
    } else {
      // Clean working tree: compare current branch to main/master or HEAD~1
      let detectedBase = "";
      for (const candidate of ["main", "master"]) {
        try {
          runGit(rootDir, ["rev-parse", "--verify", candidate]);
          const cur = runGit(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
          if (cur !== candidate) {
            detectedBase = candidate;
            break;
          }
        } catch {
          // try next
        }
      }
      if (detectedBase) {
        const mb = runGit(rootDir, ["merge-base", detectedBase, "HEAD"]);
        rangeLabel = `${detectedBase}...HEAD`;
        parseNameStatus(runGit(rootDir, ["diff", "--relative", "--name-status", mb, "HEAD"]));
      } else {
        try {
          runGit(rootDir, ["rev-parse", "--verify", "HEAD~1"]);
          rangeLabel = "HEAD~1..HEAD";
          parseNameStatus(runGit(rootDir, ["diff", "--relative", "--name-status", "HEAD~1", "HEAD"]));
        } catch {
          rangeLabel = "HEAD";
        }
      }
    }
  }

  return { rangeLabel, changed, deleted };
}

/**
 * Filter analysis findings to those caused by or located in changed/deleted diff files.
 * @param {AnalysisResult} analysis
 * @param {Set<string>} changed
 * @param {Set<string>} deleted
 * @returns {Finding[]}
 */
export function scopeFindingsToDiff(analysis, changed, deleted) {
  return analysis.findings.filter((f) => {
    if (changed.has(f.file)) return true;
    if (f.target && (changed.has(f.target) || deleted.has(f.target))) return true;
    if (f.rule === "broken-import" && f.target) {
      // Check if a deleted file's basename matches the broken specifier
      const base = path.posix.basename(f.target).replace(/\.[^.]+$/, "");
      for (const d of deleted) {
        const delBase = path.posix.basename(d).replace(/\.[^.]+$/, "");
        if (base && delBase === base) return true;
      }
    }
    return false;
  });
}
