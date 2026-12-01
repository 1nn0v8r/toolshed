// @ts-check
import { normalizePackageName } from "./popular.js";

/**
 * @typedef {"npm" | "pypi" | "cargo" | "go"} Ecosystem
 *
 * @typedef {{
 *   status: "ok" | "not_found" | "error" | "skipped",
 *   ecosystem: Ecosystem,
 *   name: string,
 *   createdAt?: string | null,
 *   ageDays?: number | null,
 *   versionCount?: number | null,
 *   deprecated?: string | null,
 *   hasRepository?: boolean,
 *   error?: string,
 * }} RegistryResult
 */

/**
 * Return true if a dependency specifier points to a local workspace/path or remote URL
 * rather than a public registry package.
 * @param {string} name
 * @param {string} spec
 * @returns {boolean}
 */
export function isNonRegistrySpec(name, spec) {
  const s = (spec || "").trim().toLowerCase();
  const n = (name || "").trim().toLowerCase();
  if (/^(?:workspace:|file:|link:|portal:|patch:)/.test(s)) return true;
  if (/^(?:https?:\/\/|git\+|git:\/\/|ssh:\/\/|github:|gitlab:|bitbucket:)/.test(s)) return true;
  if (/^(?:https?:\/\/|git\+|git:\/\/|ssh:\/\/|github:|gitlab:|bitbucket:|file:)/.test(n)) return true;
  return false;
}

/**
 * Compute age in whole days between `isoDate` and `nowMs`.
 * @param {string | null | undefined} isoDate
 * @param {number} nowMs
 * @returns {number | null}
 */
function computeAgeDays(isoDate, nowMs) {
  if (!isoDate) return null;
  const parsed = Date.parse(isoDate);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(0, (nowMs - parsed) / 86_400_000);
}

/**
 * Fetch JSON with AbortController timeout.
 * @param {string} url
 * @param {Record<string, string>} headers
 * @param {number} timeoutMs
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<{ status: number, data: any }>}
 */
async function fetchJson(url, headers, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (res.status === 404 || res.status === 410) {
      return { status: 404, data: null };
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    const data = await res.json();
    return { status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Query npm registry for package existence, age, deprecation, and repository metadata.
 * @param {string} name
 * @param {string} baseUrl
 * @param {number} timeoutMs
 * @param {number} nowMs
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<RegistryResult>}
 */
async function checkNpm(name, baseUrl, timeoutMs, nowMs, fetchImpl) {
  const encoded = name.startsWith("@")
    ? `@${encodeURIComponent(name.slice(1))}`
    : encodeURIComponent(name);
  const url = `${baseUrl}/${encoded}`;
  const { status, data } = await fetchJson(
    url,
    { Accept: "application/json" },
    timeoutMs,
    fetchImpl,
  );
  if (status === 404) {
    return { status: "not_found", ecosystem: "npm", name };
  }
  const timeObj = data?.time && typeof data.time === "object" ? data.time : {};
  let createdAt = typeof timeObj.created === "string" ? timeObj.created : null;
  if (!createdAt) {
    const times = Object.entries(timeObj)
      .filter(([k, v]) => k !== "created" && k !== "modified" && typeof v === "string")
      .map(([, v]) => String(v))
      .sort();
    createdAt = times[0] ?? null;
  }

  const versions = data?.versions && typeof data.versions === "object" ? data.versions : {};
  const versionKeys = Object.keys(versions);
  const latestTag = data?.["dist-tags"]?.latest;
  const latestMeta = latestTag ? versions[latestTag] : null;
  const deprecated =
    typeof latestMeta?.deprecated === "string"
      ? latestMeta.deprecated
      : typeof data?.deprecated === "string"
        ? data.deprecated
        : null;
  const hasRepository = Boolean(
    data?.repository || data?.homepage || latestMeta?.repository || latestMeta?.homepage,
  );

  return {
    status: "ok",
    ecosystem: "npm",
    name,
    createdAt,
    ageDays: computeAgeDays(createdAt, nowMs),
    versionCount: versionKeys.length,
    deprecated,
    hasRepository,
  };
}

/**
 * Query PyPI JSON API for package existence, age, yanked status, and project URLs.
 * @param {string} name
 * @param {string} baseUrl
 * @param {number} timeoutMs
 * @param {number} nowMs
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<RegistryResult>}
 */
async function checkPypi(name, baseUrl, timeoutMs, nowMs, fetchImpl) {
  const url = `${baseUrl}/pypi/${encodeURIComponent(name)}/json`;
  const { status, data } = await fetchJson(
    url,
    { Accept: "application/json" },
    timeoutMs,
    fetchImpl,
  );
  if (status === 404) {
    return { status: "not_found", ecosystem: "pypi", name };
  }
  const info = data?.info && typeof data.info === "object" ? data.info : {};
  const releases = data?.releases && typeof data.releases === "object" ? data.releases : {};

  /** @type {string | null} */
  let earliest = null;
  for (const files of Object.values(releases)) {
    if (!Array.isArray(files)) continue;
    for (const file of files) {
      const ts = file?.upload_time_iso_8601;
      if (typeof ts === "string" && (!earliest || ts < earliest)) {
        earliest = ts;
      }
    }
  }

  const hasUrls = Boolean(
    info.home_page ||
      info.project_url ||
      (info.project_urls && typeof info.project_urls === "object" && Object.keys(info.project_urls).length > 0),
  );

  return {
    status: "ok",
    ecosystem: "pypi",
    name,
    createdAt: earliest,
    ageDays: computeAgeDays(earliest, nowMs),
    versionCount: Object.keys(releases).length,
    deprecated: info.yanked === true ? String(info.yanked_reason || "yanked on PyPI") : null,
    hasRepository: hasUrls,
  };
}

/**
 * Query crates.io API for crate existence, age, yanked status, and repository metadata.
 * @param {string} name
 * @param {string} baseUrl
 * @param {number} timeoutMs
 * @param {number} nowMs
 * @param {typeof fetch} fetchImpl
 * @returns {Promise<RegistryResult>}
 */
async function checkCargo(name, baseUrl, timeoutMs, nowMs, fetchImpl) {
  const url = `${baseUrl}/api/v1/crates/${encodeURIComponent(name)}`;
  const { status, data } = await fetchJson(
    url,
    {
      Accept: "application/json",
      "User-Agent": "toolshed-dev-context-mcp (https://github.com/1nn0v8r/toolshed)",
    },
    timeoutMs,
    fetchImpl,
  );
  if (status === 404) {
    return { status: "not_found", ecosystem: "cargo", name };
  }
  const crate = data?.crate && typeof data.crate === "object" ? data.crate : {};
  const versions = Array.isArray(data?.versions) ? data.versions : [];
  const createdAt = typeof crate.created_at === "string" ? crate.created_at : null;
  const allYanked = versions.length > 0 && versions.every((/** @type {any} */ v) => v?.yanked === true);

  return {
    status: "ok",
    ecosystem: "cargo",
    name,
    createdAt,
    ageDays: computeAgeDays(createdAt, nowMs),
    versionCount: versions.length,
    deprecated: allYanked ? "all versions yanked on crates.io" : null,
    hasRepository: Boolean(crate.repository || crate.homepage || crate.documentation),
  };
}

/**
 * Verify a batch of `(ecosystem, name)` pairs concurrently with caching.
 * @param {Array<{ ecosystem: Ecosystem, name: string }>} items
 * @param {{
 *   registries: { npm: string, pypi: string, cargo: string },
 *   timeoutMs: number,
 *   concurrency?: number,
 *   nowMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} opts
 * @returns {Promise<Map<string, RegistryResult>>}
 */
export async function verifyPackages(items, opts) {
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const concurrency = Math.max(1, opts.concurrency ?? 6);
  /** @type {Map<string, RegistryResult>} */
  const cache = new Map();

  /** @type {Array<{ key: string, ecosystem: Ecosystem, name: string }>} */
  const queue = [];
  for (const item of items) {
    const key = `${item.ecosystem}:${normalizePackageName(item.name, item.ecosystem)}`;
    if (cache.has(key)) continue;
    if (item.ecosystem === "go") {
      cache.set(key, { status: "skipped", ecosystem: "go", name: item.name });
      continue;
    }
    cache.set(key, { status: "skipped", ecosystem: item.ecosystem, name: item.name });
    queue.push({ key, ecosystem: item.ecosystem, name: item.name });
  }

  let cursor = 0;
  async function worker() {
    while (cursor < queue.length) {
      const idx = cursor++;
      const job = queue[idx];
      try {
        /** @type {RegistryResult} */
        let res;
        if (job.ecosystem === "npm") {
          res = await checkNpm(job.name, opts.registries.npm, opts.timeoutMs, nowMs, fetchImpl);
        } else if (job.ecosystem === "pypi") {
          res = await checkPypi(job.name, opts.registries.pypi, opts.timeoutMs, nowMs, fetchImpl);
        } else {
          res = await checkCargo(job.name, opts.registries.cargo, opts.timeoutMs, nowMs, fetchImpl);
        }
        cache.set(job.key, res);
      } catch (err) {
        const msg =
          err instanceof Error && err.name === "AbortError"
            ? `timed out after ${opts.timeoutMs}ms`
            : err instanceof Error
              ? err.message
              : String(err);
        cache.set(job.key, {
          status: "error",
          ecosystem: job.ecosystem,
          name: job.name,
          error: msg,
        });
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return cache;
}
