// @ts-check

export const HTTP_METHODS = new Set([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "HEAD",
]);

const STATIC_ASSET_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".scss",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".ico",
  ".webp",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".map",
  ".wasm",
  ".txt",
  ".xml",
  ".pdf",
  ".zip",
]);

/**
 * Normalize HTTP method string to uppercase, defaulting to "GET".
 * @param {string | undefined | null} method
 * @returns {string}
 */
export function normalizeMethod(method) {
  if (!method) return "GET";
  const upper = String(method).trim().toUpperCase();
  if (upper === "DEL") return "DELETE";
  if (upper === "ALL" || upper === "*") return "ANY";
  return HTTP_METHODS.has(upper) ? upper : upper;
}

/**
 * Strip URL origin if it matches a configured `baseUrls` entry or localhost,
 * and return `null` for external third-party URLs.
 * @param {string} rawUrl
 * @param {string[]} baseUrls
 * @returns {string | null}
 */
export function extractLocalPath(rawUrl, baseUrls = []) {
  let s = rawUrl.trim();
  if (!s) return null;

  // Handle template expressions at start like `${API_BASE}/api/users`
  if (s.startsWith("${")) {
    const closeIdx = s.indexOf("}");
    if (closeIdx === -1) return null;
    const after = s.slice(closeIdx + 1);
    if (!after.startsWith("/")) return null;
    s = after;
  }

  if (/^(?:https?:|wss?:)?\/\//i.test(s)) {
    let matchedBase = false;
    for (const base of baseUrls) {
      const cleanBase = base.replace(/\/+$/, "");
      if (cleanBase && s.startsWith(cleanBase)) {
        s = s.slice(cleanBase.length) || "/";
        matchedBase = true;
        break;
      }
    }
    if (!matchedBase) {
      try {
        const parsed = new URL(s.startsWith("//") ? `http:${s}` : s);
        const host = parsed.hostname.toLowerCase();
        if (host === "localhost" || host === "127.0.0.1" || host === "0.0.0.0") {
          s = parsed.pathname + parsed.search;
        } else {
          return null;
        }
      } catch {
        return null;
      }
    }
  }

  if (!s.startsWith("/")) return null;
  return s;
}

/**
 * Normalize a route path into canonical segments for cross-framework matching.
 * Dynamic segments (`:id`, `{id}`, `[id]`, `${expr}`) become `:param`.
 * Catch-all segments (`*`, `[...slug]`, `[[...slug]]`) become `*`.
 * @param {string} rawPath
 * @returns {{ rawPath: string, normalizedPath: string, segments: string[], hasWildcard: boolean }}
 */
export function normalizeRoutePath(rawPath) {
  let clean = rawPath.trim();
  const qIdx = clean.indexOf("?");
  if (qIdx !== -1) clean = clean.slice(0, qIdx);
  const hashIdx = clean.indexOf("#");
  if (hashIdx !== -1) clean = clean.slice(0, hashIdx);

  // Strip trailing dynamic query template e.g. `/api/users${query}`
  clean = clean.replace(/\$\{[^}]*(?:query|params|search|qs)[^}]*\}/gi, "");

  if (!clean.startsWith("/")) clean = "/" + clean;
  if (clean.length > 1) clean = clean.replace(/\/+$/, "");

  const rawParts = clean === "/" ? [] : clean.slice(1).split("/").filter(Boolean);
  let hasWildcard = false;

  const normParts = rawParts.map((seg) => {
    // Strip regex suffix on Express/Fastify params like `:id(\\d+)` or `{id:int}`
    if (seg === "*" || seg === "**" || /^\[\[\.\.\.[^\]]+\]\]$/.test(seg) || /^\[\.\.\.[^\]]+\]$/.test(seg)) {
      hasWildcard = true;
      return "*";
    }
    if (
      seg.startsWith(":") ||
      /^\{[^}]+\}$/.test(seg) ||
      /^\[[^\]]+\]$/.test(seg) ||
      /^\$\{[^}]+\}$/.test(seg)
    ) {
      return ":param";
    }
    // Embedded interpolation inside a segment like `item-${id}`
    if (/\$\{[^}]+\}/.test(seg) || /\{[^}]+\}/.test(seg)) {
      return ":param";
    }
    return seg;
  });

  const normalizedPath = "/" + normParts.join("/");
  return {
    rawPath: clean,
    normalizedPath,
    segments: normParts,
    hasWildcard,
  };
}

/**
 * Join a mount prefix and a sub-path into a single clean path.
 * @param {string} prefix
 * @param {string} subPath
 * @returns {string}
 */
export function joinRoutePaths(prefix, subPath) {
  const p = prefix ? prefix.trim().replace(/\/+$/, "") : "";
  const s = subPath ? subPath.trim() : "/";
  if (!p || p === "/") return s.startsWith("/") ? s : "/" + s;
  if (!s || s === "/") return p.startsWith("/") ? p : "/" + p;
  const cleanP = p.startsWith("/") ? p : "/" + p;
  const cleanS = s.startsWith("/") ? s : "/" + s;
  return `${cleanP}${cleanS}`;
}

/**
 * Check whether two normalized paths match (handling `:param` and trailing `*` wildcards).
 * @param {string} routeNorm
 * @param {string} callNorm
 * @returns {boolean}
 */
export function pathsMatch(routeNorm, callNorm) {
  if (routeNorm === callNorm) return true;
  const rSegs = routeNorm === "/" ? [] : routeNorm.slice(1).split("/");
  const cSegs = callNorm === "/" ? [] : callNorm.slice(1).split("/");

  const maxLen = Math.max(rSegs.length, cSegs.length);
  for (let i = 0; i < maxLen; i++) {
    const r = rSegs[i];
    const c = cSegs[i];
    if (r === "*" || c === "*") return true;
    if (r === undefined || c === undefined) return false;
    if (r === c) continue;
    if (r === ":param" || c === ":param") continue;
    return false;
  }
  return true;
}

/**
 * Determine whether a local path looks like an API endpoint call rather than a page or static asset.
 * @param {string} localPath
 * @param {string[]} apiPrefixes
 * @returns {boolean}
 */
export function isApiCallPath(localPath, apiPrefixes) {
  const clean = localPath.split("?")[0].split("#")[0];
  if (!clean || clean === "/") return false;

  const lower = clean.toLowerCase();
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx > lower.lastIndexOf("/")) {
    const ext = lower.slice(dotIdx);
    if (STATIC_ASSET_EXTENSIONS.has(ext) && !apiPrefixes.some((p) => lower.startsWith(p.toLowerCase()))) {
      return false;
    }
    if (ext === ".json" && !apiPrefixes.some((p) => lower.startsWith(p.toLowerCase()))) {
      return false;
    }
  }

  for (const prefix of apiPrefixes) {
    const p = prefix.replace(/\/+$/, "");
    if (!p || p === "/") continue;
    if (clean === p || clean.startsWith(p + "/")) {
      return true;
    }
  }
  return false;
}

/**
 * Compute Levenshtein edit distance for fuzzy endpoint suggestions.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  /** @type {number[]} */
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}
