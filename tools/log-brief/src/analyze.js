// @ts-check
import { normalizeRawLog } from "./sanitize.js";
import { extractStackTraces } from "./stacks.js";

/**
 * @typedef {"fatal" | "error" | "warning" | "info" | "noise"} LineLevel
 *
 * @typedef {{
 *   level: "fatal" | "error" | "warning",
 *   fingerprint: string,
 *   sample: string,
 *   count: number,
 *   firstLine: number,
 *   lastLine: number,
 *   section: string | null,
 * }} DiagnosticCluster
 *
 * @typedef {{
 *   lineNumber: number,
 *   text: string,
 * }} ContextLine
 *
 * @typedef {{
 *   rawLineCount: number,
 *   rawChars: number,
 *   rawTokens: number,
 *   cleanedLineCount: number,
 *   collapsedProgressLines: number,
 *   redactedCount: number,
 *   exitCode: number | null,
 *   sections: string[],
 *   failingSection: string | null,
 *   traces: import("./stacks.js").StackTrace[],
 *   errors: DiagnosticCluster[],
 *   warnings: DiagnosticCluster[],
 *   context: ContextLine[],
 *   tail: ContextLine[],
 *   hasFailures: boolean,
 * }} LogAnalysis
 */

/**
 * Track CI/build section names per 0-based line index.
 * @param {string[]} lines
 * @returns {{ sectionByLine: Array<string | null>, sections: string[] }}
 */
export function detectSections(lines) {
  /** @type {Array<string | null>} */
  const sectionByLine = new Array(lines.length).fill(null);
  /** @type {string[]} */
  const sections = [];
  /** @type {string[]} */
  const stack = [];

  /** @param {string} name */
  const pushSection = (name) => {
    const clean = name.trim();
    if (!clean) return;
    stack.push(clean);
    if (!sections.includes(clean)) sections.push(clean);
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const ghGroup = line.match(/^(?:##\[group\]|::group::)(.+)$/);
    if (ghGroup) {
      pushSection(ghGroup[1]);
      sectionByLine[i] = stack[stack.length - 1] ?? null;
      continue;
    }

    if (/^(?:##\[endgroup\]|::endgroup::)/.test(line)) {
      sectionByLine[i] = stack[stack.length - 1] ?? null;
      if (stack.length > 0) stack.pop();
      continue;
    }

    const glStart = line.match(/^section_start:\d+:([^\r\n]+)/);
    if (glStart) {
      pushSection(glStart[1]);
      sectionByLine[i] = stack[stack.length - 1] ?? null;
      continue;
    }

    const glEnd = line.match(/^section_end:\d+:([^\r\n]+)/);
    if (glEnd) {
      sectionByLine[i] = stack[stack.length - 1] ?? null;
      if (stack.length > 0) stack.pop();
      continue;
    }

    const dockerBuildKit = line.match(/^#\d+\s+\[([^\]]+)\]\s*(.*)$/);
    if (dockerBuildKit) {
      const label = dockerBuildKit[2] ? `${dockerBuildKit[1]} ${dockerBuildKit[2]}` : dockerBuildKit[1];
      stack.length = 0;
      pushSection(label);
      sectionByLine[i] = stack[stack.length - 1] ?? null;
      continue;
    }

    const dockerStep = line.match(/^(Step\s+\d+\/\d+\s*:\s*.+)$/);
    if (dockerStep) {
      stack.length = 0;
      pushSection(dockerStep[1]);
      sectionByLine[i] = stack[stack.length - 1] ?? null;
      continue;
    }

    const npmScript = line.match(/^>\s+([^\s]+@[^\s]+\s+\S.*)$/);
    if (npmScript) {
      stack.length = 0;
      pushSection(npmScript[1]);
      sectionByLine[i] = stack[stack.length - 1] ?? null;
      continue;
    }

    const banner = line.match(/^(?:==+>\s+|---\s+)(.+?)(?:\s+---)?$/);
    if (banner && banner[1].length <= 80) {
      stack.length = 0;
      pushSection(banner[1]);
      sectionByLine[i] = stack[stack.length - 1] ?? null;
      continue;
    }

    sectionByLine[i] = stack[stack.length - 1] ?? null;
  }

  return { sectionByLine, sections };
}

const NOISE_PATTERNS = [
  /^\s*$/,
  /^[-=*_~]{4,}\s*$/,
  // Passing tests and test titles often name an error ("ok 29 - exit code 2 when ...").
  /^\s*(?:ok\s+\d+\b|# Subtest:|[\u2713\u2714\u221a]\s|PASS\s)/,
  /^(?:##\[endgroup\]|::endgroup::|##\[group\]|::group::)/,
  /^section_(?:start|end):\d+:/,
  /^(?:Get|Hit|Ign):\d+\s+https?:\/\//i,
  /^(?:Downloading|Fetching|Resolving|Extracting|Unpacking|Preparing|Reading database|Setting up)\b/i,
  /^\s*(?:Compiling|Checking|Fresh)\s+[a-z0-9_-]+\s+v\d+\.\d+/i,
  /^added\s+\d+\s+packages?(?:,\s+and\s+removed\s+\d+\s+packages?)?\s+in\s+/i,
  /^up to date, audited \d+ packages/i,
  /^\d+\s+packages?\s+are\s+looking\s+for\s+funding/i,
  /^Run `npm audit` for details\.?$/i,
  /^(?:\[[^\]]+\]\s*)?\d{1,3}%\s*(?:\||\[|$)/,
];

const FATAL_PATTERNS = [
  /^##\[error\]Process completed with exit code\s+[1-9]\d*/i,
  /\b(?:FATAL|PANIC)\b(?::|\s)/,
  /^(?:panic|fatal error):/i,
  /\b(?:Segmentation fault|OutOfMemoryError|SIGKILL|Killed)\b/,
  /\bnpm ERR!\b/,
  /\bELIFECYCLE\b/,
  /^(?:FAIL|FAILED)\s+(?:\S+|---)/,
  /\bCommand failed with exit code\s+[1-9]\d*/i,
];

const ERROR_PATTERNS = [
  /^##\[error\]/i,
  /^::error(?:\s|::)/i,
  /^(?:error|err)(?:\[[^\]]+\])?:/i,
  /\berror\s+TS\d+:/,
  /^\s*(?:SyntaxError|ReferenceError|TypeError|RangeError|AssertionError|ModuleNotFoundError|ImportError|ValueError|KeyError|RuntimeError|OSError):/,
  /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOENT|EACCES|EPERM|EADDRINUSE)\b/,
  /\b(?:Cannot find module|Cannot resolve|Module not found|undefined reference to|failed to compile|Build failed)\b/i,
  /^\s*not ok\s+\d+/i,
  // The reason under a failed TAP test.
  /^\s+error:\s*\S/,
  /^\s*x\s+.+\(\d+(?:\.\d+)?ms\)/i,
  /\bexited with (?:status|code)\s+[1-9]\d*/i,
  /\bexit code\s+[1-9]\d*/i,
  /\b[1-9]\d*\s+failed\b/i,
];

const WARNING_PATTERNS = [
  /^##\[warning\]/i,
  /^::warning(?:\s|::)/i,
  /^(?:warn|warning)(?:\[[^\]]+\])?:/i,
  /\bnpm warn\b/i,
  /\bDeprecationWarning\b/,
  /\bwarning\s+TS\d+:/,
];

/**
 * Classify a single cleaned log line.
 * @param {string} line
 * @param {RegExp[]} ignoreRegexes
 * @returns {LineLevel}
 */
export function classifyLine(line, ignoreRegexes = []) {
  if (ignoreRegexes.some((re) => re.test(line))) return "noise";
  if (NOISE_PATTERNS.some((re) => re.test(line))) return "noise";
  if (FATAL_PATTERNS.some((re) => re.test(line))) return "fatal";
  if (ERROR_PATTERNS.some((re) => re.test(line))) return "error";
  if (WARNING_PATTERNS.some((re) => re.test(line))) return "warning";
  return "info";
}

/**
 * Create a structural fingerprint for deduplicating similar diagnostic lines.
 * @param {string} line
 * @returns {string}
 */
export function fingerprintLine(line) {
  return line
    .trim()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b0x[0-9a-f]+\b/gi, "<hex>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "<ip>")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<ts>")
    .replace(/\b(?:tmp|temp)[-_][A-Za-z0-9_-]{4,}\b/gi, "tmp-<id>")
    .replace(/\b\d+\b/g, "<num>")
    .replace(/\s+/g, " ");
}

/**
 * Detect an explicit exit code mentioned in log lines if not supplied by runner.
 * @param {string[]} lines
 * @returns {number | null}
 */
export function detectExitCode(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const m = line.match(/(?:Process completed with exit code|exited with (?:status|code)|exit code|Command failed with exit code)\s+(\d+)/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return null;
}

/**
 * Analyze raw log text into structured traces, deduplicated error/warning clusters, and failure context.
 * @param {string} raw
 * @param {{
 *   redact?: boolean,
 *   stripTimestamps?: boolean,
 *   foldVendor?: boolean,
 *   includeWarnings?: boolean,
 *   contextLines?: number,
 *   ignorePatterns?: string[],
 *   exitCode?: number | null,
 * }} [opts]
 * @returns {LogAnalysis}
 */
export function analyzeLog(raw, opts = {}) {
  const norm = normalizeRawLog(raw, {
    redact: opts.redact !== false,
    stripTimestamps: opts.stripTimestamps !== false,
  });

  const ignoreRegexes = (opts.ignorePatterns || []).flatMap((pat) => {
    try {
      return [new RegExp(pat, "i")];
    } catch {
      return [];
    }
  });

  const { sectionByLine, sections } = detectSections(norm.lines);
  const { traces, consumed } = extractStackTraces(norm.lines, {
    foldVendor: opts.foldVendor !== false,
    sectionByLine,
  });

  /** @type {LineLevel[]} */
  const levels = norm.lines.map((line, idx) =>
    consumed.has(idx) ? "info" : classifyLine(line, ignoreRegexes)
  );

  /** @type {Map<string, DiagnosticCluster>} */
  const errorMap = new Map();
  /** @type {Map<string, DiagnosticCluster>} */
  const warningMap = new Map();

  let firstFailureIdx = -1;
  let firstErrorIdx = -1;

  for (let i = 0; i < norm.lines.length; i++) {
    if (consumed.has(i)) continue;
    const level = levels[i];
    const line = norm.lines[i];

    if (level === "fatal" || level === "error") {
      if (level === "fatal" && firstFailureIdx === -1) firstFailureIdx = i;
      if (firstErrorIdx === -1) firstErrorIdx = i;

      const fp = `${level}:${fingerprintLine(line)}`;
      const existing = errorMap.get(fp);
      if (existing) {
        existing.count += 1;
        existing.lastLine = i + 1;
      } else {
        errorMap.set(fp, {
          level,
          fingerprint: fp,
          sample: line.trim(),
          count: 1,
          firstLine: i + 1,
          lastLine: i + 1,
          section: sectionByLine[i] ?? null,
        });
      }
    } else if (level === "warning" && opts.includeWarnings !== false) {
      const fp = `warning:${fingerprintLine(line)}`;
      const existing = warningMap.get(fp);
      if (existing) {
        existing.count += 1;
        existing.lastLine = i + 1;
      } else {
        warningMap.set(fp, {
          level: "warning",
          fingerprint: fp,
          sample: line.trim(),
          count: 1,
          firstLine: i + 1,
          lastLine: i + 1,
          section: sectionByLine[i] ?? null,
        });
      }
    }
  }

  // Sort errors: fatal first, then by first appearance.
  const errors = Array.from(errorMap.values()).sort((a, b) => {
    if (a.level !== b.level) return a.level === "fatal" ? -1 : 1;
    return a.firstLine - b.firstLine;
  });

  const warnings = Array.from(warningMap.values()).sort((a, b) => a.firstLine - b.firstLine);

  const detectedExit = opts.exitCode !== undefined && opts.exitCode !== null ? opts.exitCode : detectExitCode(norm.lines);

  const anchorIdx =
    firstFailureIdx !== -1
      ? firstFailureIdx
      : traces.length > 0
      ? traces[0].startLine - 1
      : firstErrorIdx;

  const ctxRadius = typeof opts.contextLines === "number" ? opts.contextLines : 3;
  /** @type {ContextLine[]} */
  const context = [];
  if (anchorIdx !== -1 && ctxRadius > 0) {
    const start = Math.max(0, anchorIdx - ctxRadius);
    const end = Math.min(norm.lines.length - 1, anchorIdx + ctxRadius);
    for (let i = start; i <= end; i++) {
      if (consumed.has(i)) continue;
      if (levels[i] === "noise") continue;
      if (norm.lines[i].trim() === "") continue;
      context.push({ lineNumber: i + 1, text: norm.lines[i] });
    }
  }

  // Useful tail for logs with no explicit failures (or as fallback context).
  /** @type {ContextLine[]} */
  const tail = [];
  for (let i = norm.lines.length - 1; i >= 0 && tail.length < 10; i--) {
    if (levels[i] === "noise" || norm.lines[i].trim() === "") continue;
    tail.unshift({ lineNumber: i + 1, text: norm.lines[i] });
  }

  const failingSection =
    (traces[0] && traces[0].section) ||
    (errors[0] && errors[0].section) ||
    null;

  const hasFailures =
    traces.length > 0 ||
    errors.length > 0 ||
    (detectedExit !== null && detectedExit !== 0);

  return {
    rawLineCount: norm.rawLineCount,
    rawChars: norm.rawChars,
    rawTokens: norm.rawTokens,
    cleanedLineCount: norm.lines.length,
    collapsedProgressLines: norm.collapsedProgressLines,
    redactedCount: norm.redactedCount,
    exitCode: detectedExit,
    sections,
    failingSection,
    traces,
    errors,
    warnings,
    context,
    tail,
    hasFailures,
  };
}
