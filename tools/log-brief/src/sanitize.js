// @ts-check

/**
 * Rough token estimate matching toolshed's token-count / diff-brief convention (~4 chars/token).
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

/**
 * Strip ANSI/VT escape sequences (CSI, OSC, and 2-byte ESC sequences) and control chars.
 * @param {string} text
 * @returns {string}
 */
export function stripAnsi(text) {
  // OSC sequences: ESC ] ... BEL or ESC \
  // CSI sequences: ESC [ ... final byte
  // Single ESC sequences: ESC [@-Z\\-_]
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
}

/**
 * Resolve carriage-return overwrites (\r) so progress bars and spinners collapse to their final state.
 * @param {string} rawLine
 * @returns {string}
 */
export function resolveCarriageReturns(rawLine) {
  if (!rawLine.includes("\r")) return rawLine;
  const segments = rawLine.split("\r");
  let buf = "";
  for (const seg of segments) {
    if (seg.length === 0) continue;
    if (seg.length >= buf.length) {
      buf = seg;
    } else {
      buf = seg + buf.slice(seg.length);
    }
  }
  return buf;
}

/**
 * Strip common CI / runner / logger timestamp prefixes from the start of a line.
 * Preserves the line content while returning whether a timestamp was stripped.
 * @param {string} line
 * @returns {{ line: string, hadTimestamp: boolean }}
 */
export function stripTimestampPrefix(line) {
  // GitHub Actions / Docker / ISO-8601 UTC timestamps: 2026-12-06T08:00:00.1234567Z
  const iso = line.match(
    /^(\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?\s+)/
  );
  if (iso) {
    return { line: line.slice(iso[1].length), hadTimestamp: true };
  }

  // Bracketed or bare time-only prefix: [08:00:00.123] or 08:00:00.123
  const timeOnly = line.match(/^(\[\d{2}:\d{2}:\d{2}(?:\.\d{3,6})?\]\s+|\d{2}:\d{2}:\d{2}(?:\.\d{3,6})?\s+)/);
  if (timeOnly) {
    return { line: line.slice(timeOnly[1].length), hadTimestamp: true };
  }

  // Syslog prefix: Dec  6 08:00:00
  const syslog = line.match(/^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+)/);
  if (syslog) {
    return { line: line.slice(syslog[1].length), hadTimestamp: true };
  }

  return { line, hadTimestamp: false };
}

/** @type {Array<{ name: string, pattern: RegExp, replacer: (match: string, ...groups: string[]) => string }>} */
const SECRET_RULES = [
  {
    name: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    replacer: () => "[REDACTED:github-token]",
  },
  {
    name: "aws-access-key",
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacer: () => "[REDACTED:aws-key]",
  },
  {
    name: "api-key-prefix",
    pattern: /\b(?:sk-(?:ant|proj|live|test)?-?[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{10,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/g,
    replacer: () => "[REDACTED:api-key]",
  },
  {
    name: "bearer-token",
    pattern: /(Authorization:\s*Bearer\s+|Bearer\s+)([A-Za-z0-9\-._~+/]+=*)/gi,
    replacer: (_m, prefix, token) => {
      if (token.length < 12 || /^\[?REDACTED/i.test(token)) return _m;
      return `${prefix}[REDACTED:bearer]`;
    },
  },
  {
    name: "url-credentials",
    pattern: /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:\s/@]+):([^@\s/]+)@/g,
    replacer: (_m, proto, user) => `${proto}${user}:[REDACTED:password]@`,
  },
  {
    name: "env-secret-assignment",
    pattern: /(\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY|AUTH_KEY)\b\s*[:=]\s*["']?)([^\s"']{8,})(["']?)/g,
    replacer: (_m, lhs, val, rhs) => {
      if (/^(?:\*+|x+|<[^>]+>|\[REDACTED|true|false|null|undefined|\$\{[^}]+\}|\$[A-Z0-9_]+)$/i.test(val)) {
        return _m;
      }
      return `${lhs}[REDACTED:secret]${rhs}`;
    },
  },
  {
    name: "private-key-block",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacer: () => "[REDACTED:private-key]",
  },
];

/**
 * Redact common secrets/credentials from log text before output.
 * @param {string} text
 * @returns {{ text: string, redactedCount: number }}
 */
export function redactSecrets(text) {
  let out = text;
  let count = 0;
  for (const rule of SECRET_RULES) {
    out = out.replace(rule.pattern, (...args) => {
      const match = args[0];
      const groups = args.slice(1, -2);
      const replaced = rule.replacer(match, ...groups);
      if (replaced !== match) count += 1;
      return replaced;
    });
  }
  return { text: out, redactedCount: count };
}

/**
 * Normalize raw log text into clean lines with optional secret redaction.
 * @param {string} raw
 * @param {{ redact?: boolean, stripTimestamps?: boolean }} [opts]
 * @returns {{
 *   lines: string[],
 *   rawLineCount: number,
 *   rawChars: number,
 *   rawTokens: number,
 *   redactedCount: number,
 *   collapsedProgressLines: number
 * }}
 */
export function normalizeRawLog(raw, opts = {}) {
  const shouldRedact = opts.redact !== false;
  const shouldStripTs = opts.stripTimestamps !== false;

  const unified = raw.replace(/\r\n/g, "\n");
  const rawSplit = unified.split("\n");
  const rawLineCount = rawSplit.length;
  const rawChars = raw.length;
  const rawTokens = estimateTokens(raw);

  let collapsedProgressLines = 0;
  const cleanedLines = [];

  for (const rawLine of rawSplit) {
    const crCount = (rawLine.match(/\r/g) || []).length;
    if (crCount > 0) collapsedProgressLines += crCount;
    let line = resolveCarriageReturns(stripAnsi(rawLine)).replace(/\s+$/, "");
    if (shouldStripTs && line.length > 0) {
      // `gh run view --log` puts the job and step names before each timestamp.
      line = line.replace(/^[^\t]*\t[^\t]*\t\uFEFF?(?=\d{4}-\d{2}-\d{2}T)/, "");
      line = stripTimestampPrefix(line).line;
    }
    cleanedLines.push(line);
  }

  let redactedCount = 0;
  let finalLines = cleanedLines;
  if (shouldRedact) {
    const joined = cleanedLines.join("\n");
    const res = redactSecrets(joined);
    redactedCount = res.redactedCount;
    finalLines = res.text.split("\n");
  }

  return {
    lines: finalLines,
    rawLineCount,
    rawChars,
    rawTokens,
    redactedCount,
    collapsedProgressLines,
  };
}
