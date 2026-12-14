// @ts-check
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { extractClientCalls } from "./extract-clients.js";
import { extractOpenApiEndpoints } from "./extract-openapi.js";
import { extractBackendRoutes } from "./extract-routes.js";
import { editDistance, pathsMatch } from "./normalize.js";
import { globToRegex, matchesAnyGlob, scanProjectFiles } from "./scanner.js";

/**
 * @typedef {Object} Finding
 * @property {string} rule
 * @property {"error" | "warn" | "info"} severity
 * @property {string} file
 * @property {number} line
 * @property {string} method
 * @property {string} route
 * @property {string} message
 * @property {string} [suggestion]
 */

/**
 * @typedef {Object} ContractModel
 * @property {import("./extract-routes.js").BackendRoute[]} routes
 * @property {import("./extract-clients.js").ClientCall[]} calls
 * @property {import("./extract-openapi.js").SpecEndpoint[]} specs
 * @property {string[]} apiPrefixes
 * @property {number} scannedCodeFiles
 * @property {number} scannedSpecFiles
 */

/**
 * Check if a route matches any configured ignore-route glob pattern.
 * @param {string} routePath
 * @param {RegExp[]} ignorePatterns
 * @returns {boolean}
 */
function isIgnoredRoute(routePath, ignorePatterns) {
  if (ignorePatterns.length === 0) return false;
  return matchesAnyGlob(routePath.replace(/^\//, ""), ignorePatterns) ||
    matchesAnyGlob(routePath, ignorePatterns);
}

/**
 * Infer additional top-level API prefixes from backend routes (e.g. `/users` -> `/users`)
 * while avoiding `/` or static paths.
 * @param {string[]} basePrefixes
 * @param {import("./extract-routes.js").BackendRoute[]} routes
 * @param {import("./extract-openapi.js").SpecEndpoint[]} specs
 * @returns {string[]}
 */
function buildEffectiveApiPrefixes(basePrefixes, routes, specs) {
  /** @type {Set<string>} */
  const set = new Set(basePrefixes);
  const allPaths = [
    ...routes.map((r) => r.normalizedPath),
    ...specs.map((s) => s.normalizedPath),
  ];
  for (const p of allPaths) {
    if (!p || p === "/") continue;
    const firstSeg = p.split("/").filter(Boolean)[0];
    if (!firstSeg || firstSeg === ":param" || firstSeg === "*") continue;
    if (/\.(?:html|css|js|png|svg|ico)$/i.test(firstSeg)) continue;
    set.add("/" + firstSeg);
  }
  return Array.from(set);
}

/**
 * Check whether two HTTP methods are compatible (handling `ANY`).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function methodsMatch(a, b) {
  return a === b || a === "ANY" || b === "ANY";
}

/**
 * Suggest closest matching endpoint when a client call misses.
 * @param {string} method
 * @param {string} normPath
 * @param {Array<{ method: string, rawPath: string, normalizedPath: string }>} targets
 * @returns {string | undefined}
 */
function suggestClosestRoute(method, normPath, targets) {
  let bestScore = Infinity;
  /** @type {string | undefined} */
  let bestLabel;
  for (const t of targets) {
    const dist = editDistance(normPath, t.normalizedPath);
    const methodPenalty = methodsMatch(method, t.method) ? 0 : 1;
    const score = dist + methodPenalty;
    if (score < bestScore) {
      bestScore = score;
      bestLabel = `${t.method} ${t.rawPath}`;
    }
  }
  const threshold = Math.max(4, Math.floor(normPath.length * 0.45));
  return bestScore <= threshold ? bestLabel : undefined;
}

/**
 * Build a complete contract model from working-tree files.
 * @param {import("./config.js").ContractCheckOptions} options
 * @returns {ContractModel}
 */
export function buildWorkingModel(options) {
  const { codeFiles, specFiles } = scanProjectFiles(
    options.rootDir,
    options.ignoreFiles,
    options.specs
  );
  const routes = extractBackendRoutes(options.rootDir, codeFiles);
  const specs = extractOpenApiEndpoints(options.rootDir, specFiles);
  const apiPrefixes = buildEffectiveApiPrefixes(options.apiPrefixes, routes, specs);
  const calls = extractClientCalls(
    options.rootDir,
    codeFiles,
    apiPrefixes,
    options.baseUrls,
    options.clientWrappers
  );

  return {
    routes,
    calls,
    specs,
    apiPrefixes,
    scannedCodeFiles: codeFiles.length,
    scannedSpecFiles: specFiles.length,
  };
}

/**
 * Evaluate contract drift rules on a `ContractModel`.
 * @param {ContractModel} model
 * @param {import("./config.js").ContractCheckOptions} options
 * @returns {Finding[]}
 */
export function evaluateContractModel(model, options) {
  const ignoreRuleSet = new Set(options.ignoreRules);
  const ignoreRoutePatterns = options.ignoreRoutes.map(globToRegex);

  const routes = model.routes.filter((r) => !isIgnoredRoute(r.normalizedPath, ignoreRoutePatterns));
  const calls = model.calls.filter((c) => !isIgnoredRoute(c.normalizedPath, ignoreRoutePatterns));
  const specs = model.specs.filter((s) => !isIgnoredRoute(s.normalizedPath, ignoreRoutePatterns));

  /** @type {Finding[]} */
  const findings = [];

  const hasBackend = routes.length > 0;
  const hasSpecs = specs.length > 0;
  const authorityList = hasBackend
    ? routes.map((r) => ({ method: r.method, rawPath: r.rawPath, normalizedPath: r.normalizedPath }))
    : specs.map((s) => ({ method: s.method, rawPath: s.rawPath, normalizedPath: s.normalizedPath }));

  // 1. Client calls vs backend routes (or OpenAPI specs if repo is frontend-only)
  if (authorityList.length > 0) {
    for (const call of calls) {
      const pathMatches = authorityList.filter((t) =>
        pathsMatch(t.normalizedPath, call.normalizedPath)
      );

      if (pathMatches.length === 0) {
        if (!ignoreRuleSet.has("broken-client-call")) {
          const suggestion = suggestClosestRoute(call.method, call.normalizedPath, authorityList);
          findings.push({
            rule: "broken-client-call",
            severity: "error",
            file: call.file,
            line: call.line,
            method: call.method,
            route: call.rawPath,
            message: `Client call ${call.method} ${call.rawPath} (${call.client}) has no matching ${hasBackend ? "backend route" : "OpenAPI path"}.`,
            ...(suggestion ? { suggestion: `Did you mean ${suggestion}?` } : {}),
          });
        }
        continue;
      }

      const methodMatch = pathMatches.find((t) => methodsMatch(t.method, call.method));
      if (!methodMatch) {
        if (!ignoreRuleSet.has("method-mismatch")) {
          const allowed = Array.from(new Set(pathMatches.map((m) => m.method))).join(", ");
          findings.push({
            rule: "method-mismatch",
            severity: "error",
            file: call.file,
            line: call.line,
            method: call.method,
            route: call.rawPath,
            message: `Client calls ${call.method} ${call.rawPath}, but ${hasBackend ? "backend" : "OpenAPI"} only defines ${allowed}.`,
            suggestion: `Use ${allowed} ${pathMatches[0].rawPath} or update the handler.`,
          });
        }
        continue;
      }

      // Check payload drift against matching OpenAPI spec requiredRequestFields
      if (
        !ignoreRuleSet.has("payload-drift") &&
        hasSpecs &&
        !call.hasSpreadBody &&
        call.bodyKeys.length > 0
      ) {
        const specMatch = specs.find(
          (s) =>
            pathsMatch(s.normalizedPath, call.normalizedPath) &&
            methodsMatch(s.method, call.method)
        );
        if (specMatch && specMatch.requiredRequestFields.length > 0) {
          const sent = new Set(call.bodyKeys);
          const missing = specMatch.requiredRequestFields.filter((reqKey) => !sent.has(reqKey));
          if (missing.length > 0) {
            findings.push({
              rule: "payload-drift",
              severity: "warn",
              file: call.file,
              line: call.line,
              method: call.method,
              route: call.rawPath,
              message: `Request body for ${call.method} ${call.rawPath} omits OpenAPI required field(s): ${missing.join(", ")}.`,
              suggestion: `Include ${missing.join(", ")} in the request payload or update ${specMatch.file}.`,
            });
          }
        }
      }
    }
  }

  // 2. OpenAPI spec vs backend implementation drift
  if (hasBackend && hasSpecs) {
    if (!ignoreRuleSet.has("spec-missing-route")) {
      for (const spec of specs) {
        const impl = routes.find(
          (r) =>
            pathsMatch(r.normalizedPath, spec.normalizedPath) &&
            methodsMatch(r.method, spec.method)
        );
        if (!impl) {
          findings.push({
            rule: "spec-missing-route",
            severity: "warn",
            file: spec.file,
            line: 1,
            method: spec.method,
            route: spec.rawPath,
            message: `OpenAPI spec documents ${spec.method} ${spec.rawPath}, but no matching backend route was found.`,
          });
        }
      }
    }

    if (!ignoreRuleSet.has("undocumented-route")) {
      for (const route of routes) {
        const documented = specs.find(
          (s) =>
            pathsMatch(route.normalizedPath, s.normalizedPath) &&
            methodsMatch(route.method, s.method)
        );
        if (!documented) {
          findings.push({
            rule: "undocumented-route",
            severity: "warn",
            file: route.file,
            line: route.line,
            method: route.method,
            route: route.rawPath,
            message: `Backend route ${route.method} ${route.rawPath} is not documented in OpenAPI spec.`,
          });
        }
      }
    }
  }

  // 3. Dead / unreferenced backend routes (when client calls also exist in the repo)
  if (options.includeDeadRoutes && !ignoreRuleSet.has("dead-route") && hasBackend && calls.length > 0) {
    for (const route of routes) {
      if (/^\/(?:healthz?|readyz?|livez?|metrics|ping)$/i.test(route.normalizedPath)) {
        continue;
      }
      const called = calls.some(
        (c) =>
          pathsMatch(route.normalizedPath, c.normalizedPath) &&
          methodsMatch(route.method, c.method)
      );
      if (!called) {
        findings.push({
          rule: "dead-route",
          severity: "info",
          file: route.file,
          line: route.line,
          method: route.method,
          route: route.rawPath,
          message: `Backend route ${route.method} ${route.rawPath} has no client callers in this repository.`,
        });
      }
    }
  }

  return sortFindings(findings);
}

/**
 * Run a git command in `rootDir` and return stdout.
 * @param {string} rootDir
 * @param {string[]} args
 * @returns {string}
 */
function runGit(rootDir, args) {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Build a `ContractModel` from a git tree-ish (`HEAD`, `main`, or index `:`).
 * @param {import("./config.js").ContractCheckOptions} options
 * @param {string} refOrIndex   Git ref like `"HEAD"` / `"main"`, or `""` for staged index
 * @returns {ContractModel}
 */
function buildGitRefModel(options, refOrIndex) {
  const { codeFiles, specFiles } = scanGitTreeFiles(
    options.rootDir,
    refOrIndex,
    options.ignoreFiles,
    options.specs
  );

  /** @type {Map<string, string>} */
  const cache = new Map();
  /**
   * @param {string} relPath
   * @returns {string}
   */
  const readGitFile = (relPath) => {
    if (cache.has(relPath)) return cache.get(relPath) || "";
    const objectSpec = refOrIndex ? `${refOrIndex}:${relPath}` : `:${relPath}`;
    const content = runGit(options.rootDir, ["show", objectSpec]);
    cache.set(relPath, content);
    return content;
  };

  const routes = extractBackendRoutes(options.rootDir, codeFiles, readGitFile);
  const specs = extractOpenApiEndpoints(options.rootDir, specFiles, readGitFile);
  const apiPrefixes = buildEffectiveApiPrefixes(options.apiPrefixes, routes, specs);
  const calls = extractClientCalls(
    options.rootDir,
    codeFiles,
    apiPrefixes,
    options.baseUrls,
    options.clientWrappers,
    readGitFile
  );

  return {
    routes,
    calls,
    specs,
    apiPrefixes,
    scannedCodeFiles: codeFiles.length,
    scannedSpecFiles: specFiles.length,
  };
}

/**
 * List code and spec files at a git ref (or staged index when `refOrIndex === ""`).
 * @param {string} rootDir
 * @param {string} refOrIndex
 * @param {string[]} ignoreGlobs
 * @param {string[]} explicitSpecs
 * @returns {{ codeFiles: string[], specFiles: string[] }}
 */
function scanGitTreeFiles(rootDir, refOrIndex, ignoreGlobs, explicitSpecs) {
  const ignorePatterns = ignoreGlobs.map(globToRegex);
  const treeRef = refOrIndex || "HEAD";
  let rawList = "";
  try {
    rawList = runGit(rootDir, ["ls-tree", "-r", "--name-only", treeRef]);
  } catch {
    return { codeFiles: [], specFiles: [] };
  }

  const allPaths = rawList
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);

  const explicitSet = new Set(
    explicitSpecs.map((s) => path.posix.normalize(s.replace(/\\/g, "/")))
  );
  /** @type {string[]} */
  const codeFiles = [];
  /** @type {string[]} */
  const specFiles = [];

  for (const rel of allPaths) {
    if (matchesAnyGlob(rel, ignorePatterns)) continue;
    if (/(?:^|\/)(?:node_modules|dist|build|coverage|\.git)\//.test(rel)) continue;

    const base = path.posix.basename(rel).toLowerCase();
    if (
      explicitSet.has(rel) ||
      /^(?:openapi|swagger)[^/]*\.(?:json|ya?ml)$/i.test(base)
    ) {
      specFiles.push(rel);
      continue;
    }
    if (/\.(?:[jt]sx?|mjs|cjs|mts|cts|html?|vue|svelte|astro|py|go)$/i.test(base)) {
      codeFiles.push(rel);
    }
  }
  return { codeFiles, specFiles };
}

/**
 * Get changed file paths for `--base <ref>` or `--staged`.
 * @param {string} rootDir
 * @param {string | null} baseRef
 * @param {boolean} staged
 * @returns {Set<string>}
 */
function getChangedFileSet(rootDir, baseRef, staged) {
  const args = staged
    ? ["diff", "--cached", "--name-only"]
    : ["diff", "--name-only", `${baseRef || "HEAD"}`];
  const out = runGit(rootDir, args);
  return new Set(
    out
      .split(/\r?\n/)
      .map((s) => s.trim().replace(/\\/g, "/"))
      .filter(Boolean)
  );
}

/**
 * Analyze contract drift in `diff` mode: compares base ref (or HEAD for `--staged`)
 * against current working tree (or staged index) for breaking contract changes and
 * diff-introduced drift.
 * @param {import("./config.js").ContractCheckOptions} options
 * @returns {{
 *   model: ContractModel,
 *   findings: Finding[],
 *   changedFiles: string[],
 *   baseRefLabel: string
 * }}
 */
export function analyzeContractDiff(options) {
  try {
    runGit(options.rootDir, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    throw new Error(`Not a git repository: ${options.rootDir}`);
  }

  let baseRef = options.base || "HEAD";
  if (options.staged) {
    baseRef = "HEAD";
  }

  let hasBaseCommit = true;
  try {
    runGit(options.rootDir, ["rev-parse", "--verify", baseRef]);
  } catch {
    if (options.staged && baseRef === "HEAD") {
      hasBaseCommit = false;
    } else {
      throw new Error(`Git ref not found: ${baseRef}`);
    }
  }
  if (options.base && !options.staged) {
    // Where this branch left the ref, so routes added there later do not look removed here.
    try {
      baseRef = runGit(options.rootDir, ["merge-base", baseRef, "HEAD"]).trim() || baseRef;
    } catch {
      // Unrelated histories have no common commit: compare with the ref itself.
    }
  }

  const baseModel = hasBaseCommit
    ? buildGitRefModel(options, baseRef)
    : { routes: [], calls: [], specs: [], apiPrefixes: options.apiPrefixes, scannedCodeFiles: 0, scannedSpecFiles: 0 };

  const currentModel = options.staged
    ? buildStagedOrWorkingModel(options)
    : buildWorkingModel(options);

  const ignoreRuleSet = new Set(options.ignoreRules);
  const ignoreRoutePatterns = options.ignoreRoutes.map(globToRegex);
  const changedSet = hasBaseCommit
    ? getChangedFileSet(options.rootDir, baseRef, options.staged)
    : new Set([
        ...currentModel.routes.map((r) => r.file),
        ...currentModel.calls.map((c) => c.file),
        ...currentModel.specs.map((s) => s.file),
      ]);

  /** @type {Finding[]} */
  const diffFindings = [];

  if (!ignoreRuleSet.has("breaking-contract-change")) {
    const baseRoutes = baseModel.routes.filter(
      (r) => !isIgnoredRoute(r.normalizedPath, ignoreRoutePatterns)
    );
    const currRoutes = currentModel.routes.filter(
      (r) => !isIgnoredRoute(r.normalizedPath, ignoreRoutePatterns)
    );

    for (const prev of baseRoutes) {
      const exact = currRoutes.find(
        (c) => pathsMatch(c.normalizedPath, prev.normalizedPath) && methodsMatch(c.method, prev.method)
      );
      if (exact) continue;

      const samePath = currRoutes.filter((c) =>
        pathsMatch(c.normalizedPath, prev.normalizedPath)
      );
      if (samePath.length > 0) {
        const nowMethods = Array.from(new Set(samePath.map((s) => s.method))).join(", ");
        diffFindings.push({
          rule: "breaking-contract-change",
          severity: "error",
          file: samePath[0].file,
          line: samePath[0].line,
          method: prev.method,
          route: prev.rawPath,
          message: `Breaking change: ${prev.method} ${prev.rawPath} is gone. That path now only accepts ${nowMethods}.`,
        });
      } else {
        diffFindings.push({
          rule: "breaking-contract-change",
          severity: "error",
          file: prev.file,
          line: prev.line,
          method: prev.method,
          route: prev.rawPath,
          message: `Breaking change: backend route ${prev.method} ${prev.rawPath} was removed.`,
        });
      }
    }

    const baseSpecs = baseModel.specs.filter(
      (s) => !isIgnoredRoute(s.normalizedPath, ignoreRoutePatterns)
    );
    const currSpecs = currentModel.specs.filter(
      (s) => !isIgnoredRoute(s.normalizedPath, ignoreRoutePatterns)
    );

    for (const prevSpec of baseSpecs) {
      const currSpec = currSpecs.find(
        (s) =>
          pathsMatch(s.normalizedPath, prevSpec.normalizedPath) &&
          methodsMatch(s.method, prevSpec.method)
      );
      if (!currSpec) {
        // Avoid duplicate finding if already flagged as removed backend route
        const already = diffFindings.some(
          (f) => f.route === prevSpec.rawPath && f.method === prevSpec.method
        );
        if (!already) {
          diffFindings.push({
            rule: "breaking-contract-change",
            severity: "error",
            file: prevSpec.file,
            line: 1,
            method: prevSpec.method,
            route: prevSpec.rawPath,
            message: `Breaking OpenAPI change: operation ${prevSpec.method} ${prevSpec.rawPath} was removed.`,
          });
        }
        continue;
      }

      const prevReq = new Set(prevSpec.requiredRequestFields);
      const addedRequired = currSpec.requiredRequestFields.filter((f) => !prevReq.has(f));
      if (addedRequired.length > 0) {
        diffFindings.push({
          rule: "breaking-contract-change",
          severity: "error",
          file: currSpec.file,
          line: 1,
          method: currSpec.method,
          route: currSpec.rawPath,
          message: `Breaking OpenAPI change: ${currSpec.method} ${currSpec.rawPath} added required request field(s): ${addedRequired.join(", ")}.`,
        });
      }

      const currResp = new Set(currSpec.responseFields);
      const removedResp = prevSpec.responseFields.filter((f) => !currResp.has(f));
      if (removedResp.length > 0) {
        diffFindings.push({
          rule: "breaking-contract-change",
          severity: "error",
          file: currSpec.file,
          line: 1,
          method: currSpec.method,
          route: currSpec.rawPath,
          message: `Breaking OpenAPI change: ${currSpec.method} ${currSpec.rawPath} removed response field(s): ${removedResp.join(", ")}.`,
        });
      }
    }
  }

  // Scope standard findings to changed files or routes whose backend/spec changed
  const baseFindings = evaluateContractModel(baseModel, options);
  const baseKeys = new Set(
    baseFindings.map((f) => `${f.rule}|${f.method}|${f.route}|${f.file}`)
  );
  const currentFindings = evaluateContractModel(currentModel, options);

  for (const f of currentFindings) {
    const key = `${f.rule}|${f.method}|${f.route}|${f.file}`;
    if (changedSet.has(f.file) || !baseKeys.has(key)) {
      diffFindings.push(f);
    }
  }

  return {
    model: currentModel,
    findings: sortFindings(diffFindings),
    changedFiles: Array.from(changedSet).sort(),
    baseRefLabel: options.staged ? "HEAD (staged)" : baseRef,
  };
}

/**
 * Build a model reading staged file blobs when staged, falling back to working tree for unstaged paths.
 * @param {import("./config.js").ContractCheckOptions} options
 * @returns {ContractModel}
 */
function buildStagedOrWorkingModel(options) {
  const stagedFiles = getChangedFileSet(options.rootDir, null, true);
  const { codeFiles, specFiles } = scanProjectFiles(
    options.rootDir,
    options.ignoreFiles,
    options.specs
  );
  const readStagedOrDisk = (/** @type {string} */ relPath) => {
    if (stagedFiles.has(relPath)) {
      try {
        return runGit(options.rootDir, ["show", `:${relPath}`]);
      } catch {
        // deleted or unavailable in index
      }
    }
    return fs.readFileSync(path.join(options.rootDir, relPath), "utf8");
  };

  const routes = extractBackendRoutes(options.rootDir, codeFiles, readStagedOrDisk);
  const specs = extractOpenApiEndpoints(options.rootDir, specFiles, readStagedOrDisk);
  const apiPrefixes = buildEffectiveApiPrefixes(options.apiPrefixes, routes, specs);
  const calls = extractClientCalls(
    options.rootDir,
    codeFiles,
    apiPrefixes,
    options.baseUrls,
    options.clientWrappers,
    readStagedOrDisk
  );
  return {
    routes,
    calls,
    specs,
    apiPrefixes,
    scannedCodeFiles: codeFiles.length,
    scannedSpecFiles: specFiles.length,
  };
}

/**
 * Sort findings deterministically by severity, file, line, and rule.
 * @param {Finding[]} findings
 * @returns {Finding[]}
 */
function sortFindings(findings) {
  const rank = { error: 0, warn: 1, info: 2 };
  return [...findings].sort((a, b) => {
    const sr = rank[a.severity] - rank[b.severity];
    if (sr !== 0) return sr;
    const fc = a.file.localeCompare(b.file);
    if (fc !== 0) return fc;
    if (a.line !== b.line) return a.line - b.line;
    return a.rule.localeCompare(b.rule);
  });
}

/**
 * Summarize finding counts by severity and rule.
 * @param {Finding[]} findings
 * @returns {{ total: number, error: number, warn: number, info: number, byRule: Record<string, number> }}
 */
export function summarizeFindings(findings) {
  let error = 0;
  let warn = 0;
  let info = 0;
  /** @type {Record<string, number>} */
  const byRule = {};
  for (const f of findings) {
    if (f.severity === "error") error++;
    else if (f.severity === "warn") warn++;
    else info++;
    byRule[f.rule] = (byRule[f.rule] || 0) + 1;
  }
  return { total: findings.length, error, warn, info, byRule };
}
