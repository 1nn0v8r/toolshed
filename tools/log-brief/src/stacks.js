// @ts-check

/**
 * @typedef {{
 *   raw: string,
 *   lineNumber: number,
 *   isVendor: boolean,
 * }} StackFrame
 *
 * @typedef {{
 *   kind: "node" | "python" | "go" | "rust" | "java",
 *   header: string,
 *   startLine: number,
 *   endLine: number,
 *   section: string | null,
 *   frames: StackFrame[],
 *   trailer: string[],
 *   count: number,
 *   signature: string,
 *   renderedLines: string[],
 * }} StackTrace
 */

const VENDOR_PATTERNS = [
  /[/\\]node_modules[/\\]/i,
  /\bnode:internal\b/,
  /\binternal\/(?:modules|process|timers|streams|errors|async_hooks|fs)\b/,
  /[/\\]site-packages[/\\]/i,
  /[/\\]dist-packages[/\\]/i,
  /^\/usr\/(?:local\/)?lib\//,
  /[/\\]\.cargo[/\\]registry[/\\]/i,
  /[/\\]pkg[/\\]mod[/\\]/i,
  /^\s*at\s+(?:java|javax|jakarta|sun|jdk|org\.junit|org\.springframework|org\.apache)\./,
  /\(<anonymous>\)/,
  /\(node:[^)]+\)/,
  /^(?:runtime|testing|reflect|net\/http)\./,
];

/**
 * Determine whether a stack frame line belongs to vendor/stdlib/runtime internals.
 * @param {string} line
 * @returns {boolean}
 */
export function isVendorFrame(line) {
  return VENDOR_PATTERNS.some((re) => re.test(line));
}

/**
 * Fold consecutive vendor/internal frames while always keeping the first frame and every app frame.
 * @param {StackFrame[]} frames
 * @param {boolean} fold
 * @returns {string[]}
 */
export function foldStackFrames(frames, fold) {
  if (!fold || frames.length <= 2) {
    return frames.map((f) => f.raw);
  }

  /** @type {string[]} */
  const out = [];
  let i = 0;
  while (i < frames.length) {
    const frame = frames[i];
    // Always preserve the very first frame (throw site) and any application frame.
    if (i === 0 || !frame.isVendor) {
      out.push(frame.raw);
      i += 1;
      continue;
    }

    // Count consecutive vendor frames starting at i.
    let j = i;
    while (j < frames.length && frames[j].isVendor) {
      j += 1;
    }
    const runLen = j - i;
    if (runLen >= 2) {
      out.push(`    ... [${runLen} internal/vendor frames collapsed]`);
    } else {
      out.push(frame.raw);
    }
    i = j;
  }
  return out;
}

const JS_ERROR_HEADER_RE =
  /^(?:Uncaught\s+)?(?:[A-Z][A-Za-z0-9_$.]*(?:Error|Exception|Rejection)|Error|AggregateError)(?:\s*\[[^\]]+\])?:\s*.*$/;
const JS_FRAME_RE = /^\s+at\s+(?:async\s+)?(?:\S.*|\(<anonymous>\))$/;
const JS_CAUSE_RE = /^\s*\[?cause\]?:\s+|^\s*Caused by:\s+/;

const PY_TRACEBACK_RE = /^Traceback \(most recent call last\):$/;
const PY_FRAME_RE = /^\s+File "([^"]+)", line \d+/;
const PY_EXCEPTION_RE = /^[A-Z][A-Za-z0-9_.]*(?:Error|Exception|Warning|Exit|Interrupt)\b(?::.*)?$/;

const GO_PANIC_RE = /^(?:panic:|fatal error:)\s+/;
const GO_GOROUTINE_RE = /^goroutine \d+ \[[^\]]+\]:$/;
const GO_FILE_FRAME_RE = /^\s+\S+\.go:\d+(?:\s+\+0x[0-9a-f]+)?$/i;

const RUST_PANIC_RE = /^thread '[^']+' panicked at /;
const RUST_BACKTRACE_RE = /^stack backtrace:$/;
const RUST_FRAME_NUM_RE = /^\s+\d+:\s+(?:0x[0-9a-f]+\s+-\s+)?(.+)$/i;
const RUST_FRAME_AT_RE = /^\s+at\s+(.+:\d+(?::\d+)?)$/;

const JAVA_HEADER_RE = /^(?:Exception in thread "[^"]+"\s+|Caused by:\s+|[a-z0-9_.]+\.[A-Z][A-Za-z0-9_$]*(?:Error|Exception)\b.*)/;
const JAVA_FRAME_RE = /^\s+at\s+[a-zA-Z0-9_$.]+\([^)]*\)$/;
const JAVA_MORE_RE = /^\s+\.\.\.\s+\d+\s+more$/;

/**
 * Extract and fold multi-line stack traces from cleaned log lines.
 * Returns extracted traces and the set of 0-based line indices consumed by traces.
 *
 * @param {string[]} lines
 * @param {{ foldVendor?: boolean, sectionByLine?: Array<string | null> }} [opts]
 * @returns {{ traces: StackTrace[], consumed: Set<number> }}
 */
export function extractStackTraces(lines, opts = {}) {
  const foldVendor = opts.foldVendor !== false;
  const sectionByLine = opts.sectionByLine || [];
  /** @type {StackTrace[]} */
  const rawTraces = [];
  /** @type {Set<number>} */
  const consumed = new Set();

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 1. Python Traceback
    if (PY_TRACEBACK_RE.test(line)) {
      const start = i;
      const frames = /** @type {StackFrame[]} */ ([]);
      const trailer = /** @type {string[]} */ ([]);
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        const fm = cur.match(PY_FRAME_RE);
        if (fm) {
          const codeLine = i + 1 < lines.length && /^\s{4,}\S/.test(lines[i + 1]) ? lines[i + 1] : null;
          const rawFrame = codeLine ? `${cur}\n${codeLine}` : cur;
          frames.push({
            raw: rawFrame,
            lineNumber: i + 1,
            isVendor: isVendorFrame(fm[1]),
          });
          i += codeLine ? 2 : 1;
          continue;
        }
        if (/^\s+\^+\s*$/.test(cur) || /^\s+~+\^~*\s*$/.test(cur)) {
          if (frames.length > 0) {
            frames[frames.length - 1].raw += `\n${cur}`;
          }
          i += 1;
          continue;
        }
        if (PY_EXCEPTION_RE.test(cur)) {
          trailer.push(cur);
          i += 1;
          break;
        }
        if (cur.trim() === "") break;
        trailer.push(cur);
        i += 1;
      }
      if (frames.length > 0 || trailer.length > 0) {
        const end = i - 1;
        for (let k = start; k <= end; k++) consumed.add(k);
        const header = trailer[0] || line;
        const renderedLines = [line, ...foldStackFrames(frames, foldVendor), ...trailer];
        rawTraces.push({
          kind: "python",
          header,
          startLine: start + 1,
          endLine: end + 1,
          section: sectionByLine[start] ?? null,
          frames,
          trailer,
          count: 1,
          signature: `py:${header}|${frames.slice(0, 3).map((f) => f.raw).join("|")}`,
          renderedLines,
        });
        continue;
      }
    }

    // 2. Node.js / V8 or Java stack trace
    if (
      (JS_ERROR_HEADER_RE.test(line) || JAVA_HEADER_RE.test(line)) &&
      i + 1 < lines.length &&
      (JS_FRAME_RE.test(lines[i + 1]) || JAVA_FRAME_RE.test(lines[i + 1]))
    ) {
      const start = i;
      const isJava = JAVA_FRAME_RE.test(lines[i + 1]) && !/[/\\]/.test(lines[i + 1]);
      /** @type {StackFrame[]} */
      const frames = [];
      /** @type {string[]} */
      const trailer = [];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (JS_FRAME_RE.test(cur) || JAVA_FRAME_RE.test(cur)) {
          frames.push({
            raw: cur,
            lineNumber: i + 1,
            isVendor: isVendorFrame(cur),
          });
          i += 1;
          continue;
        }
        if (JAVA_MORE_RE.test(cur)) {
          trailer.push(cur);
          i += 1;
          continue;
        }
        if (JS_CAUSE_RE.test(cur)) {
          // Include cause header + its frames in trailer/frames
          trailer.push(cur);
          i += 1;
          continue;
        }
        break;
      }
      const end = i - 1;
      for (let k = start; k <= end; k++) consumed.add(k);
      const renderedLines = [line, ...foldStackFrames(frames, foldVendor), ...trailer];
      rawTraces.push({
        kind: isJava ? "java" : "node",
        header: line,
        startLine: start + 1,
        endLine: end + 1,
        section: sectionByLine[start] ?? null,
        frames,
        trailer,
        count: 1,
        signature: `${isJava ? "java" : "node"}:${line}|${frames.slice(0, 3).map((f) => f.raw).join("|")}`,
        renderedLines,
      });
      continue;
    }

    // 3. Go panic / goroutine stack
    if (GO_PANIC_RE.test(line) || GO_GOROUTINE_RE.test(line)) {
      const start = i;
      /** @type {StackFrame[]} */
      const frames = [];
      const header = line;
      i += 1;
      while (i < lines.length) {
        const cur = lines[i];
        if (cur.trim() === "") break;
        if (GO_GOROUTINE_RE.test(cur)) {
          i += 1;
          continue;
        }
        if (i + 1 < lines.length && GO_FILE_FRAME_RE.test(lines[i + 1])) {
          const pair = `${cur}\n${lines[i + 1]}`;
          frames.push({
            raw: pair,
            lineNumber: i + 1,
            isVendor: isVendorFrame(cur) || isVendorFrame(lines[i + 1]),
          });
          i += 2;
          continue;
        }
        if (frames.length === 0) {
          // Part of panic message before goroutine frames
          i += 1;
          continue;
        }
        break;
      }
      if (frames.length > 0) {
        const end = i - 1;
        for (let k = start; k <= end; k++) consumed.add(k);
        const renderedLines = [header, ...foldStackFrames(frames, foldVendor)];
        rawTraces.push({
          kind: "go",
          header,
          startLine: start + 1,
          endLine: end + 1,
          section: sectionByLine[start] ?? null,
          frames,
          trailer: [],
          count: 1,
          signature: `go:${header}|${frames.slice(0, 3).map((f) => f.raw).join("|")}`,
          renderedLines,
        });
        continue;
      }
      i = start + 1;
      continue;
    }

    // 4. Rust panic + optional backtrace
    if (RUST_PANIC_RE.test(line)) {
      const start = i;
      const header = line;
      /** @type {StackFrame[]} */
      const frames = [];
      /** @type {string[]} */
      const trailer = [];
      i += 1;
      // Optional "note: ..." or "stack backtrace:"
      while (i < lines.length) {
        const cur = lines[i];
        if (RUST_BACKTRACE_RE.test(cur)) {
          i += 1;
          while (i < lines.length) {
            const bt = lines[i];
            if (RUST_FRAME_NUM_RE.test(bt)) {
              const atLine = i + 1 < lines.length && RUST_FRAME_AT_RE.test(lines[i + 1]) ? lines[i + 1] : null;
              const rawFrame = atLine ? `${bt}\n${atLine}` : bt;
              frames.push({
                raw: rawFrame,
                lineNumber: i + 1,
                isVendor: isVendorFrame(bt) || (atLine ? isVendorFrame(atLine) : false) || /^\s+\d+:\s+(?:std|core|alloc)::/i.test(bt),
              });
              i += atLine ? 2 : 1;
              continue;
            }
            if (bt.trim() === "") break;
            if (/^\s*note:/.test(bt)) {
              trailer.push(bt);
              i += 1;
              continue;
            }
            break;
          }
          break;
        }
        if (/^\s*note:/.test(cur)) {
          trailer.push(cur);
          i += 1;
          continue;
        }
        break;
      }
      if (frames.length > 0 || trailer.length > 0) {
        const end = i - 1;
        for (let k = start; k <= end; k++) consumed.add(k);
        const renderedLines = [header, ...foldStackFrames(frames, foldVendor), ...trailer];
        rawTraces.push({
          kind: "rust",
          header,
          startLine: start + 1,
          endLine: end + 1,
          section: sectionByLine[start] ?? null,
          frames,
          trailer,
          count: 1,
          signature: `rust:${header}|${frames.slice(0, 3).map((f) => f.raw).join("|")}`,
          renderedLines,
        });
        continue;
      }
    }

    i += 1;
  }

  // Deduplicate identical stack traces while preserving first-seen order.
  /** @type {Map<string, StackTrace>} */
  const deduped = new Map();
  for (const trace of rawTraces) {
    const existing = deduped.get(trace.signature);
    if (existing) {
      existing.count += 1;
    } else {
      deduped.set(trace.signature, trace);
    }
  }

  return { traces: Array.from(deduped.values()), consumed };
}
