// @ts-check
import { detectSquatCandidate, normalizePackageName } from "./popular.js";
import { isNonRegistrySpec } from "./registry.js";

/**
 * @typedef {import("./parsers.js").ExtractedDep} ExtractedDep
 * @typedef {import("./parsers.js").ExtractedMeta} ExtractedMeta
 * @typedef {import("./registry.js").RegistryResult} RegistryResult
 *
 * @typedef {{
 *   ruleId: string,
 *   severity: "error" | "warning",
 *   ecosystem: string,
 *   package: string,
 *   file: string,
 *   line: number,
 *   column: number,
 *   message: string,
 *   fix: string,
 *   snippet?: string,
 * }} Finding
 */

export const RULES = {
  "pkg.typosquat-suspect": {
    severity: "error",
    description: "Package name closely resembles a high-frequency popular package (typosquatting risk).",
  },
  "pkg.affix-hallucination": {
    severity: "warning",
    description: "Package appends/prepends common AI-hallucinated affixes (-js, -py, -sdk, -pro) to a popular package.",
  },
  "pkg.not-found": {
    severity: "error",
    description: "Package does not exist on the public registry (hallucinated or slopsquatting candidate).",
  },
  "pkg.slopsquat-new-package": {
    severity: "warning",
    description: "Package was published very recently (< minAgeDays), matching common slopsquatting registrations.",
  },
  "pkg.slopsquat-low-maturity": {
    severity: "warning",
    description: "Package is young (< 90 days), has only 1 published release, and lacks a repository/homepage URL.",
  },
  "pkg.deprecated": {
    severity: "warning",
    description: "Package or release is marked deprecated or yanked on the registry.",
  },
  "pkg.remote-tarball-or-git": {
    severity: "error",
    description: "Dependency points to an insecure or remote tarball/git URL bypassing registry integrity checks.",
  },
  "pkg.unpinned-specifier": {
    severity: "warning",
    description: "Dependency uses an unpinned wildcard (*) or latest tag.",
  },
  "pkg.custom-registry": {
    severity: "warning",
    description: "Manifest or install command overrides the default package registry or index URL.",
  },
  "pkg.lifecycle-script": {
    severity: "warning",
    description: "package.json defines an install lifecycle script (preinstall/install/postinstall).",
  },
  "pkg.registry-error": {
    severity: "warning",
    description: "Live registry verification could not complete (offline, timeout, or HTTP error).",
  },
};

/**
 * Match a package name against an allowlist entry (exact or trailing `*` prefix).
 * @param {string} name
 * @param {string[]} allowlist
 * @returns {boolean}
 */
export function isAllowedPackage(name, allowlist) {
  const lower = name.toLowerCase();
  for (const pat of allowlist) {
    const p = pat.trim().toLowerCase();
    if (!p) continue;
    if (p.endsWith("*")) {
      if (lower.startsWith(p.slice(0, -1))) return true;
    } else if (lower === p) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate static + optional registry rules over extracted dependencies and metadata.
 * @param {ExtractedDep[]} deps
 * @param {ExtractedMeta[]} meta
 * @param {Map<string, RegistryResult>} registryMap
 * @param {{
 *   allowPackages: string[],
 *   ignoreRules: string[],
 *   minAgeDays: number,
 *   requireNetwork?: boolean,
 * }} opts
 * @returns {Finding[]}
 */
export function evaluateFindings(deps, meta, registryMap, opts) {
  const ignored = new Set(opts.ignoreRules);
  /** @type {Finding[]} */
  const findings = [];

  /**
   * Push a finding unless suppressed by config or inline ignore comment.
   * @param {Finding} finding
   * @param {boolean} inlineIgnore
   */
  function pushFinding(finding, inlineIgnore) {
    if (inlineIgnore) return;
    if (ignored.has(finding.ruleId)) return;
    findings.push(finding);
  }

  for (const dep of deps) {
    if (isAllowedPackage(dep.name, opts.allowPackages)) continue;

    const spec = (dep.spec || "").trim();
    const specLower = spec.toLowerCase();
    const nameLower = dep.name.toLowerCase();

    // 1. Remote tarball / git / insecure HTTP URL
    const isRemote =
      /^(?:https?:\/\/|git\+|git:\/\/|ssh:\/\/|github:|gitlab:|bitbucket:)/.test(specLower) ||
      /^(?:https?:\/\/|git\+|git:\/\/|ssh:\/\/)/.test(nameLower) ||
      /\.(?:tgz|tar\.gz|whl|zip)(?:$|[?#])/.test(specLower);

    if (isRemote) {
      const insecureHttp = specLower.startsWith("http://") || specLower.startsWith("git+http://") || nameLower.startsWith("http://");
      pushFinding(
        {
          ruleId: "pkg.remote-tarball-or-git",
          severity: insecureHttp ? "error" : "warning",
          ecosystem: dep.ecosystem,
          package: dep.name,
          file: dep.file,
          line: dep.line,
          column: 1,
          message: insecureHttp
            ? `Insecure unencrypted URL dependency "${dep.name}" (${spec || dep.name}).`
            : `Remote git/tarball dependency "${dep.name}" (${spec || dep.name}) bypasses registry integrity checks.`,
          fix: "Pin a published version from the official package registry instead of a raw URL or git branch.",
          snippet: dep.rawLine.trim(),
        },
        dep.ignoreComment,
      );
      continue;
    }

    if (isNonRegistrySpec(dep.name, dep.spec)) continue;

    // 2. Unpinned wildcard / latest
    if (specLower === "*" || specLower === "latest" || specLower === "x") {
      pushFinding(
        {
          ruleId: "pkg.unpinned-specifier",
          severity: "warning",
          ecosystem: dep.ecosystem,
          package: dep.name,
          file: dep.file,
          line: dep.line,
          column: 1,
          message: `Unpinned specifier "${spec}" for "${dep.name}" pulls arbitrary future releases.`,
          fix: "Pin a specific semver range or exact version.",
          snippet: dep.rawLine.trim(),
        },
        dep.ignoreComment,
      );
    }

    // 3. Offline typosquatting and AI-affix check
    const squat = detectSquatCandidate(dep.name, dep.ecosystem);
    if (squat) {
      const ruleId = squat.kind === "typosquat" ? "pkg.typosquat-suspect" : "pkg.affix-hallucination";
      pushFinding(
        {
          ruleId,
          severity: squat.kind === "typosquat" ? "error" : "warning",
          ecosystem: dep.ecosystem,
          package: dep.name,
          file: dep.file,
          line: dep.line,
          column: 1,
          message: `Suspicious ${dep.ecosystem} package "${dep.name}": ${squat.reason}.`,
          fix: `Verify whether you intended "${squat.target}". If "${dep.name}" is intentional, add it to allowPackages in .pkg-guard.json.`,
          snippet: dep.rawLine.trim(),
        },
        dep.ignoreComment,
      );
    }

    // 4. Online registry check results (when verification ran)
    const regKey = `${dep.ecosystem}:${normalizePackageName(dep.name, dep.ecosystem)}`;
    const reg = registryMap.get(regKey);
    if (!reg || reg.status === "skipped") continue;

    if (reg.status === "not_found") {
      pushFinding(
        {
          ruleId: "pkg.not-found",
          severity: "error",
          ecosystem: dep.ecosystem,
          package: dep.name,
          file: dep.file,
          line: dep.line,
          column: 1,
          message: `Package "${dep.name}" does not exist on ${dep.ecosystem} (HTTP 404) - likely AI hallucination or slopsquatting risk.`,
          fix: "Do NOT install or trust unverified suggestions. Confirm the official package name before proceeding.",
          snippet: dep.rawLine.trim(),
        },
        dep.ignoreComment,
      );
      continue;
    }

    if (reg.status === "error") {
      pushFinding(
        {
          ruleId: "pkg.registry-error",
          severity: opts.requireNetwork ? "error" : "warning",
          ecosystem: dep.ecosystem,
          package: dep.name,
          file: dep.file,
          line: dep.line,
          column: 1,
          message: `Could not verify "${dep.name}" on ${dep.ecosystem}: ${reg.error}`,
          fix: "Check network connectivity or rerun with --offline for static checks only.",
          snippet: dep.rawLine.trim(),
        },
        dep.ignoreComment,
      );
      continue;
    }

    if (reg.deprecated) {
      pushFinding(
        {
          ruleId: "pkg.deprecated",
          severity: "warning",
          ecosystem: dep.ecosystem,
          package: dep.name,
          file: dep.file,
          line: dep.line,
          column: 1,
          message: `Package "${dep.name}" is deprecated/yanked on ${dep.ecosystem}: ${reg.deprecated}`,
          fix: "Migrate to the recommended replacement or a supported release.",
          snippet: dep.rawLine.trim(),
        },
        dep.ignoreComment,
      );
    }

    if (typeof reg.ageDays === "number" && reg.ageDays < opts.minAgeDays) {
      pushFinding(
        {
          ruleId: "pkg.slopsquat-new-package",
          severity: "warning",
          ecosystem: dep.ecosystem,
          package: dep.name,
          file: dep.file,
          line: dep.line,
          column: 1,
          message: `Package "${dep.name}" was first published ${Math.floor(reg.ageDays)} day(s) ago (< ${opts.minAgeDays}d threshold) - inspect carefully for slopsquatting.`,
          fix: "Verify the package author, source repository, and download history before installing.",
          snippet: dep.rawLine.trim(),
        },
        dep.ignoreComment,
      );
    } else if (
      typeof reg.ageDays === "number" &&
      reg.ageDays < 90 &&
      reg.versionCount === 1 &&
      reg.hasRepository === false
    ) {
      pushFinding(
        {
          ruleId: "pkg.slopsquat-low-maturity",
          severity: "warning",
          ecosystem: dep.ecosystem,
          package: dep.name,
          file: dep.file,
          line: dep.line,
          column: 1,
          message: `Package "${dep.name}" is ${Math.floor(reg.ageDays)}d old, has only 1 release, and links no source repository.`,
          fix: "Audit the published archive and confirm maintainer provenance before trusting.",
          snippet: dep.rawLine.trim(),
        },
        dep.ignoreComment,
      );
    }
  }

  for (const m of meta) {
    if (m.kind === "custom-registry") {
      const insecure = m.value.toLowerCase().startsWith("http://");
      pushFinding(
        {
          ruleId: "pkg.custom-registry",
          severity: insecure ? "error" : "warning",
          ecosystem: m.ecosystem,
          package: m.name,
          file: m.file,
          line: m.line,
          column: 1,
          message: insecure
            ? `Insecure HTTP registry override "${m.name}": ${m.value}`
            : `Custom registry override "${m.name}": ${m.value}`,
          fix: "Use HTTPS and verify custom registries belong to your trusted organization.",
          snippet: m.rawLine.trim(),
        },
        m.ignoreComment,
      );
    } else if (m.kind === "lifecycle-script") {
      const riskyCmd = /(?:curl|wget|powershell|iwr|invoke-webrequest|bash\s+-c|sh\s+-c|eval\(|base64)/i.test(
        m.value,
      );
      pushFinding(
        {
          ruleId: "pkg.lifecycle-script",
          severity: riskyCmd ? "error" : "warning",
          ecosystem: m.ecosystem,
          package: m.name,
          file: m.file,
          line: m.line,
          column: 1,
          message: riskyCmd
            ? `Lifecycle script "${m.name}" executes remote/obfuscated shell payload: ${m.value}`
            : `package.json defines "${m.name}" lifecycle script (${m.value}), which runs automatically on install.`,
          fix: "Remove unnecessary install scripts or verify the command and suppress with pkg-guard-ignore if intended.",
          snippet: m.rawLine.trim(),
        },
        m.ignoreComment,
      );
    }
  }

  return findings;
}
