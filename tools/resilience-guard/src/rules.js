// @ts-check
import { tokenizeJs, tokenizePy } from "./lex.js";
import { analyzeRegexSafety } from "./redos.js";

/**
 * @typedef {{
 *   id: string,
 *   defaultSeverity: "error" | "warn",
 *   category: string,
 *   title: string,
 *   description: string,
 *   fix: string,
 * }} RuleDef
 */

/**
 * @typedef {{
 *   ruleId: string,
 *   severity: "error" | "warn",
 *   file: string,
 *   line: number,
 *   col: number,
 *   message: string,
 *   snippet: string,
 *   fix: string,
 * }} Finding
 */

/** @type {RuleDef[]} */
export const RULES = [
  {
    id: "resilience.missing-http-timeout",
    defaultSeverity: "error",
    category: "Network & Timeouts",
    title: "HTTP call without timeout",
    description:
      "Outbound HTTP client calls (fetch, axios, http.request, requests, urlopen) without a timeout or AbortSignal can hang indefinitely.",
    fix: "Pass `signal: AbortSignal.timeout(ms)` for fetch, `timeout: ms` for axios/http.request, or `timeout=seconds` for Python requests/urlopen.",
  },
  {
    id: "resilience.unchecked-http-status",
    defaultSeverity: "warn",
    category: "Network & Timeouts",
    title: "HTTP response body parsed without status check",
    description:
      "Calling `.json()` or `.text()` on an HTTP response without checking `res.ok` / `res.status` / `raise_for_status()` silently turns 4xx/5xx error pages into parse crashes or corrupt data.",
    fix: "Check `if (!res.ok) throw new Error(...)` (JS/TS) or `resp.raise_for_status()` (Python) before reading the response body.",
  },
  {
    id: "resilience.retry-without-backoff",
    defaultSeverity: "error",
    category: "Retry & Backoff",
    title: "Retry loop without backoff delay",
    description:
      "Retrying failed network or I/O operations in a tight loop without sleep/exponential backoff amplifies transient hiccups into retry storms.",
    fix: "Wait with exponential backoff and jitter between attempts, and enforce a bounded `maxAttempts` limit.",
  },
  {
    id: "resilience.unbounded-concurrency",
    defaultSeverity: "warn",
    category: "Concurrency & Event Loop",
    title: "Unbounded fan-out concurrency",
    description:
      "`Promise.all(items.map(...))` or `asyncio.gather(*[...])` over dynamic collections fires all tasks at once, exhausting sockets, memory, or rate limits.",
    fix: "Bound concurrency with a pool/semaphore (`p-limit`, `asyncio.Semaphore`) or process items in fixed-size batches.",
  },
  {
    id: "resilience.sync-io-in-async",
    defaultSeverity: "error",
    category: "Concurrency & Event Loop",
    title: "Blocking synchronous I/O inside async function",
    description:
      "Calling blocking sync APIs (`readFileSync`, `execSync`, `time.sleep`, `requests.get`) inside an `async` function stalls the entire event loop.",
    fix: "Use the async equivalent (`fs/promises`, `execFile`, `await asyncio.sleep()`, `httpx.AsyncClient`).",
  },
  {
    id: "resilience.client-in-function",
    defaultSeverity: "error",
    category: "Resource Lifecycle",
    title: "Database or cache client instantiated per call",
    description:
      "Creating a connection pool or client (`Pool`, `PrismaClient`, `Redis`, `MongoClient`, `psycopg2.connect`) inside a function without closing it leaks sockets under traffic.",
    fix: "Hoist shared clients/pools to module scope for reuse, or close them reliably in a `finally` / `using` / `with` block.",
  },
  {
    id: "resilience.tls-verification-disabled",
    defaultSeverity: "error",
    category: "Transport Security",
    title: "TLS certificate verification disabled",
    description:
      "Disabling certificate validation (`rejectUnauthorized: false`, `verify=False`, `NODE_TLS_REJECT_UNAUTHORIZED=0`) exposes connections to MITM interception.",
    fix: "Remove the TLS bypass and configure the proper CA certificate or trust store instead.",
  },
  {
    id: "resilience.unguarded-json-parse",
    defaultSeverity: "warn",
    category: "Input & Parsing",
    title: "Unguarded JSON.parse / json.loads",
    description:
      "Parsing dynamic strings with `JSON.parse` or `json.loads` outside a `try` block crashes the handler on malformed payloads.",
    fix: "Wrap dynamic JSON parsing in a `try/catch` (or `try/except`) block and handle malformed input gracefully.",
  },
  {
    id: "resilience.untracked-interval",
    defaultSeverity: "warn",
    category: "Resource Lifecycle",
    title: "Untracked setInterval handle",
    description:
      "Calling `setInterval(...)` without capturing its timer ID or calling `.unref()` prevents clean shutdown and leaks background timers.",
    fix: "Store the returned timer handle for `clearInterval(...)` on teardown, or call `.unref()` if it should not keep the process alive.",
  },
  {
    id: "resilience.redos-pattern",
    defaultSeverity: "error",
    category: "Input & Parsing",
    title: "Catastrophic backtracking (ReDoS) or unescaped dynamic RegExp",
    description:
      "Nested quantifiers like `(a+)+` or compiling unescaped dynamic strings into `RegExp` / `re.compile` can freeze the thread or throw runtime syntax errors.",
    fix: "Rewrite nested quantifiers into linear non-ambiguous patterns, and escape dynamic input before passing it to `RegExp` / `re.compile`.",
  },
];

const RULE_MAP = new Map(RULES.map((r) => [r.id, r]));

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"]);
const PY_EXTENSIONS = new Set([".py"]);

const SYNC_BLOCKING_JS = new Set([
  "readFileSync",
  "writeFileSync",
  "appendFileSync",
  "copyFileSync",
  "mkdirSync",
  "rmSync",
  "readdirSync",
  "statSync",
  "lstatSync",
  "execSync",
  "execFileSync",
  "spawnSync",
  "pbkdf2Sync",
  "scryptSync",
  "gzipSync",
  "gunzipSync",
  "deflateSync",
  "brotliCompressSync",
]);

const HTTP_METHODS = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "request",
]);

const AXIOS_ONE_ARG_METHODS = new Set(["get", "delete", "head", "options"]);
const AXIOS_TWO_ARG_METHODS = new Set(["post", "put", "patch"]);

const HEAVY_CLIENT_CTORS = new Set([
  "Pool",
  "PrismaClient",
  "MongoClient",
  "Redis",
  "IORedis",
]);

const HEAVY_CLIENT_FACTORIES = new Set(["createPool", "createClient"]);

const FACTORY_NAME_RE =
  /^(?:create|init|connect|get|make|build|setup|open|new)[A-Z_]|^(?:create|init|connect|get|make|build|setup|open)_/i;

const LIMITER_IDENT_RE =
  /^(?:pLimit|pMap|limit|limiter|semaphore|Semaphore|BoundedSemaphore|chunk|chunks|chunked|batch|batched|batches|pool|throttle)$/i;

const SLEEP_IDENT_RE =
  /^(?:sleep|delay|backoff|wait|pause|setTimeout|retryDelay|sleepMs)$/i;

const ESCAPE_REGEX_RE =
  /^(?:escapeRegExp|escapeRegex|escapeRe|quoteMeta|sanitizeRegex|escape)$/i;

/**
 * @param {string} ext
 * @returns {"js" | "py" | null}
 */
export function detectLanguage(ext) {
  const lower = ext.toLowerCase();
  if (JS_EXTENSIONS.has(lower)) return "js";
  if (PY_EXTENSIONS.has(lower)) return "py";
  return null;
}

/**
 * @param {string[]} lines
 * @param {number} line
 * @returns {string}
 */
function lineSnippet(lines, line) {
  const raw = lines[line - 1] ?? "";
  const trimmed = raw.trim();
  return trimmed.length > 140 ? `${trimmed.slice(0, 137)}...` : trimmed;
}

/**
 * @param {string} ruleId
 * @param {string} file
 * @param {number} line
 * @param {number} col
 * @param {string} message
 * @param {string[]} lines
 * @returns {Finding}
 */
function makeFinding(ruleId, file, line, col, message, lines) {
  const def = RULE_MAP.get(ruleId);
  return {
    ruleId,
    severity: def ? def.defaultSeverity : "warn",
    file,
    line,
    col,
    message,
    snippet: lineSnippet(lines, line),
    fix: def ? def.fix : "",
  };
}

/**
 * Compute matching bracket indices for `(`, `[`, `{`.
 * @param {import("./lex.js").Token[]} tokens
 * @returns {Int32Array}
 */
function computeMatches(tokens) {
  const matches = new Int32Array(tokens.length).fill(-1);
  /** @type {number[]} */
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")) {
      stack.push(i);
    } else if (t.type === "punct" && (t.value === ")" || t.value === "]" || t.value === "}")) {
      const open = stack.pop();
      if (open !== undefined) {
        matches[open] = i;
        matches[i] = open;
      }
    }
  }
  return matches;
}

/**
 * Split top-level comma-separated argument token ranges inside `(` ... `)`.
 * @param {import("./lex.js").Token[]} tokens
 * @param {Int32Array} matches
 * @param {number} openParenIdx
 * @returns {Array<{ start: number, end: number }>}
 */
function splitArgs(tokens, matches, openParenIdx) {
  const closeParenIdx = matches[openParenIdx];
  if (closeParenIdx === -1 || closeParenIdx <= openParenIdx + 1) return [];
  /** @type {Array<{ start: number, end: number }>} */
  const args = [];
  let argStart = openParenIdx + 1;
  let i = openParenIdx + 1;
  while (i < closeParenIdx) {
    const t = tokens[i];
    if (t.type === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")) {
      const m = matches[i];
      if (m !== -1 && m < closeParenIdx) {
        i = m + 1;
        continue;
      }
    }
    if (t.type === "punct" && t.value === ",") {
      if (i > argStart) args.push({ start: argStart, end: i });
      argStart = i + 1;
    }
    i++;
  }
  if (closeParenIdx > argStart) {
    args.push({ start: argStart, end: closeParenIdx });
  }
  return args;
}

/**
 * Inspect top-level properties of a JS object literal `{ ... }` token slice.
 * @param {import("./lex.js").Token[]} tokens
 * @param {Int32Array} matches
 * @param {number} start
 * @param {number} end
 * @returns {{ isObjectLiteral: boolean, hasSpread: boolean, props: Map<string, { start: number, end: number }> }}
 */
function inspectJsObjectLiteral(tokens, matches, start, end) {
  const empty = { isObjectLiteral: false, hasSpread: false, props: new Map() };
  if (end - start < 2) return empty;
  if (tokens[start].type !== "punct" || tokens[start].value !== "{") return empty;
  if (matches[start] !== end - 1) return empty;

  /** @type {Map<string, { start: number, end: number }>} */
  const props = new Map();
  let hasSpread = false;
  let i = start + 1;
  const limit = end - 1;

  while (i < limit) {
    const t = tokens[i];
    if (t.type === "op" && t.value === "...") {
      hasSpread = true;
      i++;
      while (i < limit && !(tokens[i].type === "punct" && tokens[i].value === ",")) {
        if (tokens[i].type === "punct" && (tokens[i].value === "(" || tokens[i].value === "[" || tokens[i].value === "{")) {
          const m = matches[i];
          if (m !== -1 && m < limit) {
            i = m + 1;
            continue;
          }
        }
        i++;
      }
      if (i < limit) i++;
      continue;
    }

    if (t.type === "ident" || t.type === "string") {
      const key = t.value;
      const next = tokens[i + 1];
      if (next && next.type === "punct" && next.value === ":") {
        let vStart = i + 2;
        let vEnd = vStart;
        while (vEnd < limit && !(tokens[vEnd].type === "punct" && tokens[vEnd].value === ",")) {
          if (tokens[vEnd].type === "punct" && (tokens[vEnd].value === "(" || tokens[vEnd].value === "[" || tokens[vEnd].value === "{")) {
            const m = matches[vEnd];
            if (m !== -1 && m < limit) {
              vEnd = m + 1;
              continue;
            }
          }
          vEnd++;
        }
        props.set(key, { start: vStart, end: vEnd });
        i = vEnd + 1;
        continue;
      }
      if (next && next.type === "punct" && (next.value === "," || next.value === "}")) {
        // Shorthand `{ signal }`
        props.set(key, { start: i, end: i + 1 });
        i += 2;
        continue;
      }
    }

    // Advance past unknown property syntax cleanly
    if (t.type === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")) {
      const m = matches[i];
      if (m !== -1 && m < limit) {
        i = m + 1;
        continue;
      }
    }
    i++;
  }

  return { isObjectLiteral: true, hasSpread, props };
}

/**
 * Check if a JS value slice is explicitly disabling a timeout (`0`, `Infinity`, `null`, `undefined`, `false`).
 * @param {import("./lex.js").Token[]} tokens
 * @param {number} start
 * @param {number} end
 * @returns {boolean}
 */
function isDisabledTimeoutValue(tokens, start, end) {
  if (end - start !== 1) return false;
  const tok = tokens[start];
  if (tok.type === "number" && Number(tok.value) === 0) return true;
  if (tok.type === "ident" && (tok.value === "Infinity" || tok.value === "null" || tok.value === "undefined" || tok.value === "false")) {
    return true;
  }
  return false;
}

/**
 * Scan JS/TS token stream for resilience issues.
 * @param {string} source
 * @param {string} file
 * @returns {Finding[]}
 */
export function analyzeJs(source, file) {
  const lines = source.split(/\r?\n/);
  const tokens = tokenizeJs(source);
  const matches = computeMatches(tokens);
  /** @type {Finding[]} */
  const findings = [];

  const fileHasLimiter = tokens.some(
    (t) =>
      (t.type === "ident" && LIMITER_IDENT_RE.test(t.value)) ||
      (t.type === "string" && /^(?:p-limit|p-queue|p-map|bottleneck)$/i.test(t.value)),
  );
  const fileImportsHttp = tokens.some(
    (t) => t.type === "string" && /^(?:node:)?https?$/.test(t.value),
  );

  /**
   * Precompute block scopes (functions, tries, loops) by opening brace index `{`.
   * @type {Map<number, {
   *   kind: "function" | "try" | "loop" | "block",
   *   isAsync: boolean,
   *   fnName: string | null,
   *   endBrace: number,
   *   headerStart: number,
   * }>}
   */
  const braceScopes = new Map();

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "punct" || t.value !== "{") continue;
    const endBrace = matches[i];
    if (endBrace === -1) continue;

    // Look backwards to identify what opened this `{`
    const prev1 = tokens[i - 1];
    if (prev1 && prev1.type === "ident" && prev1.value === "try") {
      braceScopes.set(i, { kind: "try", isAsync: false, fnName: null, endBrace, headerStart: i - 1 });
      continue;
    }
    if (prev1 && prev1.type === "ident" && prev1.value === "do") {
      braceScopes.set(i, { kind: "loop", isAsync: false, fnName: null, endBrace, headerStart: i - 1 });
      continue;
    }

    // Arrow function `=> { ... }`
    if (prev1 && prev1.type === "op" && prev1.value === "=>") {
      let isAsync = false;
      let fnName = /** @type {string | null} */ (null);
      let scan = i - 2;
      if (scan >= 0 && tokens[scan].type === "punct" && tokens[scan].value === ")") {
        const openP = matches[scan];
        if (openP !== -1) scan = openP - 1;
      } else if (scan >= 0 && tokens[scan].type === "ident") {
        scan--;
      }
      if (scan >= 0 && tokens[scan].type === "ident" && tokens[scan].value === "async") {
        isAsync = true;
        scan--;
      }
      if (scan >= 1 && tokens[scan].type === "op" && tokens[scan].value === "=" && tokens[scan - 1].type === "ident") {
        fnName = tokens[scan - 1].value;
      }
      braceScopes.set(i, { kind: "function", isAsync, fnName, endBrace, headerStart: Math.max(0, scan) });
      continue;
    }

    // `)` before `{` could be `function (...) {`, `if (...) {`, `for (...) {`, `while (...) {`, `method(...) {`, or TS return type `): Type {`
    let parenClose = i - 1;
    // Skip TypeScript return type annotation `: ReturnType` before `{`
    if (parenClose >= 0 && tokens[parenClose].type !== "punct") {
      let back = parenClose;
      let steps = 0;
      while (back > 0 && steps < 24) {
        if (tokens[back].type === "punct" && tokens[back].value === ":") {
          if (tokens[back - 1] && tokens[back - 1].type === "punct" && tokens[back - 1].value === ")") {
            parenClose = back - 1;
          }
          break;
        }
        if (tokens[back].type === "punct" && (tokens[back].value === ";" || tokens[back].value === "{" || tokens[back].value === "}")) {
          break;
        }
        back--;
        steps++;
      }
    }

    if (parenClose >= 0 && tokens[parenClose].type === "punct" && tokens[parenClose].value === ")") {
      const openP = matches[parenClose];
      if (openP > 0) {
        const head = tokens[openP - 1];
        if (head.type === "ident" && (head.value === "for" || head.value === "while")) {
          braceScopes.set(i, { kind: "loop", isAsync: false, fnName: null, endBrace, headerStart: openP - 1 });
          continue;
        }
        if (head.type === "ident" && head.value === "await" && openP >= 2 && tokens[openP - 2].value === "for") {
          braceScopes.set(i, { kind: "loop", isAsync: false, fnName: null, endBrace, headerStart: openP - 2 });
          continue;
        }
        if (head.type === "ident" && (head.value === "if" || head.value === "catch" || head.value === "switch" || head.value === "with")) {
          continue;
        }
        // Check `function` or `async function` or method definition
        if (head.type === "ident" && head.value === "function") {
          const isAsync = openP >= 2 && tokens[openP - 2].type === "ident" && tokens[openP - 2].value === "async";
          braceScopes.set(i, { kind: "function", isAsync, fnName: null, endBrace, headerStart: isAsync ? openP - 2 : openP - 1 });
          continue;
        }
        if (openP >= 2 && tokens[openP - 2].type === "ident" && tokens[openP - 2].value === "function") {
          const isAsync = openP >= 3 && tokens[openP - 3].type === "ident" && tokens[openP - 3].value === "async";
          braceScopes.set(i, {
            kind: "function",
            isAsync,
            fnName: head.type === "ident" ? head.value : null,
            endBrace,
            headerStart: isAsync ? openP - 3 : openP - 2,
          });
          continue;
        }
        // Class/object method: `async foo(...) {` or `foo(...) {` (only if preceded by `{`, `;`, `}`, `public`, `private`, `static`, `async`, etc., NOT `= foo(...)`)
        if (head.type === "ident") {
          const beforeHead = openP >= 2 ? tokens[openP - 2] : undefined;
          const isAsyncMethod = beforeHead?.type === "ident" && beforeHead.value === "async";
          const beforeAsync = isAsyncMethod && openP >= 3 ? tokens[openP - 3] : beforeHead;
          if (
            isAsyncMethod ||
            !beforeAsync ||
            (beforeAsync.type === "punct" && (beforeAsync.value === "{" || beforeAsync.value === "}" || beforeAsync.value === ";" || beforeAsync.value === ",")) ||
            (beforeAsync.type === "ident" && (beforeAsync.value === "public" || beforeAsync.value === "private" || beforeAsync.value === "protected" || beforeAsync.value === "static" || beforeAsync.value === "override"))
          ) {
            braceScopes.set(i, {
              kind: "function",
              isAsync: isAsyncMethod,
              fnName: head.value,
              endBrace,
              headerStart: isAsyncMethod ? openP - 2 : openP - 1,
            });
          }
        }
      }
    }
  }

  // Track active scopes while walking tokens linearly
  /** @type {Array<{ kind: string, isAsync: boolean, fnName: string | null, startBrace: number, endBrace: number }>} */
  const scopeStack = [];
  /** @type {Set<number>} */
  const reportedLoops = new Set();

  /**
   * Check whether we are currently inside an async function (including single-expression `async () => expr`).
   * @param {number} idx
   * @returns {boolean}
   */
  function isInAsyncContext(idx) {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].kind === "function") {
        return scopeStack[s].isAsync;
      }
    }
    // Check single-expression async arrow `async (...) => ...` on the same statement
    for (let k = idx - 1; k >= Math.max(0, idx - 30); k--) {
      const tk = tokens[k];
      if (tk.type === "punct" && (tk.value === ";" || tk.value === "{" || tk.value === "}")) break;
      if (tk.type === "op" && tk.value === "=>") {
        // Look before `=>` for `async`
        let p = k - 1;
        if (p >= 0 && tokens[p].value === ")") {
          const o = matches[p];
          if (o !== -1) p = o - 1;
        } else if (p >= 0 && tokens[p].type === "ident") {
          p--;
        }
        if (p >= 0 && tokens[p].type === "ident" && tokens[p].value === "async") {
          return true;
        }
        break;
      }
    }
    return false;
  }

  /** @returns {boolean} */
  function isInTryBlock() {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].kind === "try") return true;
      if (scopeStack[s].kind === "function") return false;
    }
    return false;
  }

  /** @returns {{ kind: string, isAsync: boolean, fnName: string | null, startBrace: number, endBrace: number } | null} */
  function currentFunctionScope() {
    for (let s = scopeStack.length - 1; s >= 0; s--) {
      if (scopeStack[s].kind === "function") return scopeStack[s];
    }
    return null;
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];

    // Pop ended scopes
    while (scopeStack.length > 0 && i > scopeStack[scopeStack.length - 1].endBrace) {
      scopeStack.pop();
    }

    // Push new scope if this `{` starts one
    if (t.type === "punct" && t.value === "{") {
      const sc = braceScopes.get(i);
      if (sc) {
        scopeStack.push({
          kind: sc.kind,
          isAsync: sc.isAsync,
          fnName: sc.fnName,
          startBrace: i,
          endBrace: sc.endBrace,
        });

        // Rule: resilience.retry-without-backoff on loop scopes
        if (sc.kind === "loop" && !reportedLoops.has(i)) {
          reportedLoops.add(i);
          analyzeJsLoopForRetry(tokens, matches, sc.headerStart, i, sc.endBrace, file, lines, findings);
        }
      }
    }

    // Rule: resilience.tls-verification-disabled
    if (
      t.type === "ident" &&
      t.value === "rejectUnauthorized" &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1].value === ":" &&
      tokens[i + 2]?.type === "ident" &&
      tokens[i + 2].value === "false"
    ) {
      findings.push(
        makeFinding(
          "resilience.tls-verification-disabled",
          file,
          t.line,
          t.col,
          "`rejectUnauthorized: false` disables TLS certificate validation",
          lines,
        ),
      );
    }

    if (
      t.type === "ident" &&
      t.value === "NODE_TLS_REJECT_UNAUTHORIZED" &&
      tokens[i + 1]?.type === "op" &&
      tokens[i + 1].value === "=" &&
      tokens[i + 2] &&
      ((tokens[i + 2].type === "string" && tokens[i + 2].value === "0") ||
        (tokens[i + 2].type === "number" && tokens[i + 2].value === "0"))
    ) {
      findings.push(
        makeFinding(
          "resilience.tls-verification-disabled",
          file,
          t.line,
          t.col,
          "Setting `NODE_TLS_REJECT_UNAUTHORIZED = \"0\"` disables TLS verification process-wide",
          lines,
        ),
      );
    }

    // Rule: resilience.redos-pattern (regex literals)
    if (t.type === "regex") {
      const res = analyzeRegexSafety(t.value);
      if (res.vulnerable) {
        findings.push(
          makeFinding(
            "resilience.redos-pattern",
            file,
            t.line,
            t.col,
            `Regex literal /${t.value}/ has ReDoS risk: ${res.reason}`,
            lines,
          ),
        );
      }
    }

    // Rule: resilience.redos-pattern (new RegExp(...))
    if (
      t.type === "ident" &&
      t.value === "new" &&
      tokens[i + 1]?.type === "ident" &&
      tokens[i + 1].value === "RegExp" &&
      tokens[i + 2]?.type === "punct" &&
      tokens[i + 2].value === "("
    ) {
      const openP = i + 2;
      const args = splitArgs(tokens, matches, openP);
      if (args.length >= 1) {
        const a0 = args[0];
        if (a0.end - a0.start === 1 && tokens[a0.start].type === "string") {
          const res = analyzeRegexSafety(tokens[a0.start].value);
          if (res.vulnerable) {
            findings.push(
              makeFinding(
                "resilience.redos-pattern",
                file,
                tokens[i + 1].line,
                tokens[i + 1].col,
                `RegExp("${tokens[a0.start].value}") has ReDoS risk: ${res.reason}`,
                lines,
              ),
            );
          }
        } else {
          // Check if dynamic argument is escaped via escapeRegExp(...) or similar
          const argSlice = tokens.slice(a0.start, a0.end);
          const hasEscape = argSlice.some((tk) => tk.type === "ident" && ESCAPE_REGEX_RE.test(tk.value));
          const isRegexLiteralArg = argSlice.length === 1 && argSlice[0].type === "regex";
          // `OTHER_RE.source` and UPPER_CASE constants are fixed in the code, not input.
          const last = argSlice[argSlice.length - 1];
          const isFixed =
            last?.type === "ident" && (last.value === "source" || /^[A-Z][A-Z0-9_]*$/.test(last.value)) &&
            argSlice.every((tk) => tk.type === "ident" || (tk.type === "punct" && tk.value === "."));
          if (!hasEscape && !isRegexLiteralArg && !isFixed) {
            // Where the string comes from is unknown here, so this is a prompt to check, not a proven hazard.
            findings.push({
              ...makeFinding(
                "resilience.redos-pattern",
                file,
                tokens[i + 1].line,
                tokens[i + 1].col,
                "Dynamic `new RegExp(...)` compiled without escaping input can throw or trigger ReDoS",
                lines,
              ),
              severity: "warn",
            });
          }
        }
      }
    }

    // Rule: resilience.client-in-function (`new Pool`, `new PrismaClient`, etc.)
    if (
      t.type === "ident" &&
      t.value === "new" &&
      tokens[i + 1]?.type === "ident" &&
      HEAVY_CLIENT_CTORS.has(tokens[i + 1].value) &&
      tokens[i + 2]?.type === "punct" &&
      tokens[i + 2].value === "("
    ) {
      checkJsClientInFunction(tokens, currentFunctionScope(), tokens[i + 1], file, lines, findings);
    }

    if (
      t.type === "ident" &&
      HEAVY_CLIENT_FACTORIES.has(t.value) &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1].value === "(" &&
      !(i > 0 && tokens[i - 1].type === "ident" && tokens[i - 1].value === "function")
    ) {
      checkJsClientInFunction(tokens, currentFunctionScope(), t, file, lines, findings);
    }

    // Rule: resilience.sync-io-in-async
    if (
      t.type === "ident" &&
      SYNC_BLOCKING_JS.has(t.value) &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1].value === "(" &&
      !(i > 0 && tokens[i - 1].type === "ident" && tokens[i - 1].value === "function")
    ) {
      if (isInAsyncContext(i)) {
        findings.push(
          makeFinding(
            "resilience.sync-io-in-async",
            file,
            t.line,
            t.col,
            `Blocking synchronous call \`${t.value}()\` inside an async function stalls the event loop`,
            lines,
          ),
        );
      }
    }

    // Rule: resilience.unguarded-json-parse
    if (
      t.type === "ident" &&
      t.value === "JSON" &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1].value === "." &&
      tokens[i + 2]?.type === "ident" &&
      tokens[i + 2].value === "parse" &&
      tokens[i + 3]?.type === "punct" &&
      tokens[i + 3].value === "("
    ) {
      const openP = i + 3;
      const args = splitArgs(tokens, matches, openP);
      const a0 = args[0];
      const isStaticString = a0 && a0.end - a0.start === 1 && tokens[a0.start].type === "string";
      const fnScope = currentFunctionScope();
      const inSafeHelper = fnScope?.fnName ? /^(?:safe|try).*json/i.test(fnScope.fnName) : false;
      if (!isStaticString && !isInTryBlock() && !inSafeHelper) {
        findings.push(
          makeFinding(
            "resilience.unguarded-json-parse",
            file,
            t.line,
            t.col,
            "`JSON.parse()` called on dynamic input outside a `try/catch` block",
            lines,
          ),
        );
      }
    }

    // Rule: resilience.untracked-interval
    if (
      t.type === "ident" &&
      t.value === "setInterval" &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1].value === "(" &&
      !(i > 0 && tokens[i - 1].type === "ident" && tokens[i - 1].value === "function")
    ) {
      const prev = tokens[i - 1];
      const isMemberMethod = prev && prev.type === "punct" && prev.value === ".";
      const closeP = matches[i + 1];
      const isReturnCaptured =
        prev &&
        ((prev.type === "op" && prev.value === "=") ||
          (prev.type === "ident" && (prev.value === "return" || prev.value === "void")) ||
          (prev.type === "punct" && (prev.value === "(" || prev.value === "," || prev.value === ":" || prev.value === "[")));
      // Also allow globalThis.setInterval(...) when assigned, or check if `= setInterval` / `= globalThis.setInterval`
      let assigned = isReturnCaptured;
      if (isMemberMethod && i >= 3 && tokens[i - 2].type === "ident" && (tokens[i - 2].value === "globalThis" || tokens[i - 2].value === "window")) {
        const beforeGlobal = tokens[i - 3];
        assigned = Boolean(
          beforeGlobal &&
            ((beforeGlobal.type === "op" && beforeGlobal.value === "=") ||
              (beforeGlobal.type === "ident" && beforeGlobal.value === "return")),
        );
      }
      const hasUnref =
        closeP !== -1 &&
        tokens[closeP + 1]?.type === "punct" &&
        tokens[closeP + 1].value === "." &&
        tokens[closeP + 2]?.type === "ident" &&
        tokens[closeP + 2].value === "unref";

      if (!assigned && !hasUnref && !(isMemberMethod && !["globalThis", "window"].includes(tokens[i - 2]?.value ?? ""))) {
        findings.push(
          makeFinding(
            "resilience.untracked-interval",
            file,
            t.line,
            t.col,
            "`setInterval()` timer handle is discarded without calling `.unref()`",
            lines,
          ),
        );
      }
    }

    // Rule: resilience.unbounded-concurrency (`Promise.all(arr.map(...))` / `Promise.allSettled(...)`)
    if (
      t.type === "ident" &&
      t.value === "Promise" &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1].value === "." &&
      tokens[i + 2]?.type === "ident" &&
      (tokens[i + 2].value === "all" || tokens[i + 2].value === "allSettled") &&
      tokens[i + 3]?.type === "punct" &&
      tokens[i + 3].value === "("
    ) {
      const openP = i + 3;
      const args = splitArgs(tokens, matches, openP);
      if (args.length === 1 && !fileHasLimiter) {
        const a0 = args[0];
        const slice = tokens.slice(a0.start, a0.end);
        // Check for `.map(` or `.flatMap(` at the outer call level (not a fixed array literal `[...]`)
        const startsWithArrayLiteral = slice[0]?.type === "punct" && slice[0].value === "[";
        if (!startsWithArrayLiteral) {
          let hasMapCall = false;
          let hasSliceOrChunk = false;
          let hasAsyncWork = false;
          for (let k = 0; k < slice.length; k++) {
            const st = slice[k];
            if (st.type === "punct" && st.value === "." && slice[k + 1]?.type === "ident") {
              const prop = slice[k + 1].value;
              if ((prop === "map" || prop === "flatMap") && slice[k + 2]?.value === "(") {
                hasMapCall = true;
              }
              if (/^(?:slice|chunk|chunks|batch)$/i.test(prop)) {
                hasSliceOrChunk = true;
              }
            }
            if (
              st.type === "ident" &&
              (st.value === "async" || st.value === "fetch" || st.value === "axios" || LIMITER_IDENT_RE.test(st.value))
            ) {
              if (LIMITER_IDENT_RE.test(st.value)) hasSliceOrChunk = true;
              else hasAsyncWork = true;
            }
          }
          // Even `items.map((id) => fetchItem(id))` inside Promise.all is async fan-out
          if (hasMapCall && !hasSliceOrChunk) {
            void hasAsyncWork;
            findings.push(
              makeFinding(
                "resilience.unbounded-concurrency",
                file,
                t.line,
                t.col,
                `\`Promise.${tokens[i + 2].value}(...map(...))\` runs unbounded concurrent tasks without batching or a concurrency limit`,
                lines,
              ),
            );
          }
        }
      }
    }

    // Rule: resilience.missing-http-timeout & resilience.unchecked-http-status (`fetch`)
    if (
      t.type === "ident" &&
      t.value === "fetch" &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1].value === "("
    ) {
      const prev = tokens[i - 1];
      const isDecl = prev?.type === "ident" && (prev.value === "function" || prev.value === "async");
      const isForeignMethod =
        prev?.type === "punct" &&
        prev.value === "." &&
        !(tokens[i - 2]?.type === "ident" && (tokens[i - 2].value === "globalThis" || tokens[i - 2].value === "window"));

      if (!isDecl && !isForeignMethod) {
        const openP = i + 1;
        const closeP = matches[openP];
        const args = splitArgs(tokens, matches, openP);
        if (args.length === 1) {
          findings.push(
            makeFinding(
              "resilience.missing-http-timeout",
              file,
              t.line,
              t.col,
              "`fetch()` called without `signal` timeout (e.g. `AbortSignal.timeout(ms)`)",
              lines,
            ),
          );
        } else if (args.length >= 2) {
          const obj = inspectJsObjectLiteral(tokens, matches, args[1].start, args[1].end);
          if (obj.isObjectLiteral && !obj.hasSpread) {
            const sig = obj.props.get("signal");
            const tm = obj.props.get("timeout");
            if (!sig && !tm) {
              findings.push(
                makeFinding(
                  "resilience.missing-http-timeout",
                  file,
                  t.line,
                  t.col,
                  "`fetch()` options object omits `signal` (e.g. `AbortSignal.timeout(ms)`)",
                  lines,
                ),
              );
            } else if (
              (sig && isDisabledTimeoutValue(tokens, sig.start, sig.end)) ||
              (tm && isDisabledTimeoutValue(tokens, tm.start, tm.end))
            ) {
              findings.push(
                makeFinding(
                  "resilience.missing-http-timeout",
                  file,
                  t.line,
                  t.col,
                  "`fetch()` sets `signal` or `timeout` to a disabled/zero value",
                  lines,
                ),
              );
            }
          }
        }

        // Check unchecked HTTP status on fetch()
        if (closeP !== -1) {
          checkJsFetchStatus(tokens, matches, i, closeP, file, lines, findings);
        }
      }
    }

    // Rule: resilience.missing-http-timeout (`axios` / `axios.<method>`)
    if (t.type === "ident" && t.value === "axios") {
      if (tokens[i + 1]?.type === "punct" && tokens[i + 1].value === "(") {
        const args = splitArgs(tokens, matches, i + 1);
        const cfgIdx = args.length >= 2 ? 1 : 0;
        const cfg = args[cfgIdx];
        if (cfg) {
          checkJsHttpConfigObj(tokens, matches, cfg, t, "axios()", file, lines, findings, true);
        }
      } else if (
        tokens[i + 1]?.type === "punct" &&
        tokens[i + 1].value === "." &&
        tokens[i + 2]?.type === "ident" &&
        tokens[i + 3]?.type === "punct" &&
        tokens[i + 3].value === "("
      ) {
        const method = tokens[i + 2].value;
        const args = splitArgs(tokens, matches, i + 3);
        if (method === "request" || method === "create") {
          const cfg = args[0];
          if (cfg) {
            checkJsHttpConfigObj(tokens, matches, cfg, t, `axios.${method}()`, file, lines, findings, true);
          }
        } else if (AXIOS_ONE_ARG_METHODS.has(method)) {
          if (args.length === 1) {
            findings.push(
              makeFinding(
                "resilience.missing-http-timeout",
                file,
                t.line,
                t.col,
                `\`axios.${method}()\` called without a config \`timeout\` or \`signal\``,
                lines,
              ),
            );
          } else if (args.length >= 2) {
            checkJsHttpConfigObj(tokens, matches, args[1], t, `axios.${method}()`, file, lines, findings, true);
          }
        } else if (AXIOS_TWO_ARG_METHODS.has(method)) {
          if (args.length <= 2 && args.length >= 1) {
            findings.push(
              makeFinding(
                "resilience.missing-http-timeout",
                file,
                t.line,
                t.col,
                `\`axios.${method}()\` called without a config \`timeout\` or \`signal\``,
                lines,
              ),
            );
          } else if (args.length >= 3) {
            checkJsHttpConfigObj(tokens, matches, args[2], t, `axios.${method}()`, file, lines, findings, true);
          }
        }
      }
    }

    // Rule: resilience.missing-http-timeout (`http.request` / `https.request` / `http.get` / `https.get`)
    if (
      fileImportsHttp &&
      t.type === "ident" &&
      (t.value === "http" || t.value === "https") &&
      tokens[i + 1]?.type === "punct" &&
      tokens[i + 1].value === "." &&
      tokens[i + 2]?.type === "ident" &&
      (tokens[i + 2].value === "request" || tokens[i + 2].value === "get") &&
      tokens[i + 3]?.type === "punct" &&
      tokens[i + 3].value === "("
    ) {
      const label = `${t.value}.${tokens[i + 2].value}()`;
      const args = splitArgs(tokens, matches, i + 3);
      if (args.length === 1) {
        const a0 = args[0];
        if (tokens[a0.start]?.value === "{") {
          checkJsHttpConfigObj(tokens, matches, a0, t, label, file, lines, findings, false);
        } else if (tokens[a0.start]?.type === "string") {
          findings.push(
            makeFinding(
              "resilience.missing-http-timeout",
              file,
              t.line,
              t.col,
              `\`${label}\` called without \`timeout\` or \`signal\``,
              lines,
            ),
          );
        }
      } else if (args.length >= 2) {
        if (tokens[args[0].start]?.value === "{") {
          checkJsHttpConfigObj(tokens, matches, args[0], t, label, file, lines, findings, false);
        } else if (tokens[args[1].start]?.value === "{") {
          checkJsHttpConfigObj(tokens, matches, args[1], t, label, file, lines, findings, false);
        }
      }
    }
  }

  return findings;
}

/**
 * @param {import("./lex.js").Token[]} tokens
 * @param {Int32Array} matches
 * @param {{ start: number, end: number }} cfgRange
 * @param {import("./lex.js").Token} anchorTok
 * @param {string} label
 * @param {string} file
 * @param {string[]} lines
 * @param {Finding[]} findings
 * @param {boolean} allowSignal
 */
function checkJsHttpConfigObj(tokens, matches, cfgRange, anchorTok, label, file, lines, findings, allowSignal) {
  const obj = inspectJsObjectLiteral(tokens, matches, cfgRange.start, cfgRange.end);
  if (!obj.isObjectLiteral || obj.hasSpread) return;
  const tm = obj.props.get("timeout");
  const sig = allowSignal ? obj.props.get("signal") : obj.props.get("signal");
  if (!tm && !sig) {
    findings.push(
      makeFinding(
        "resilience.missing-http-timeout",
        file,
        anchorTok.line,
        anchorTok.col,
        `\`${label}\` options object omits \`timeout\` or \`signal\``,
        lines,
      ),
    );
  } else if (
    (tm && isDisabledTimeoutValue(tokens, tm.start, tm.end)) ||
    (sig && isDisabledTimeoutValue(tokens, sig.start, sig.end))
  ) {
    findings.push(
      makeFinding(
        "resilience.missing-http-timeout",
        file,
        anchorTok.line,
        anchorTok.col,
        `\`${label}\` sets \`timeout\` or \`signal\` to a disabled/zero value`,
        lines,
      ),
    );
  }
}

/**
 * Check `client-in-function` rule for JS/TS.
 * @param {import("./lex.js").Token[]} tokens
 * @param {{ kind: string, isAsync: boolean, fnName: string | null, startBrace: number, endBrace: number } | null} fnScope
 * @param {import("./lex.js").Token} targetTok
 * @param {string} file
 * @param {string[]} lines
 * @param {Finding[]} findings
 */
function checkJsClientInFunction(tokens, fnScope, targetTok, file, lines, findings) {
  if (!fnScope) return;
  if (fnScope.fnName && FACTORY_NAME_RE.test(fnScope.fnName)) return;

  // Check if cleanup (.close / .end / .disconnect / .quit / .destroy / $disconnect) or `using` appears in this function
  for (let k = fnScope.startBrace + 1; k < fnScope.endBrace; k++) {
    const tk = tokens[k];
    if (
      tk.type === "ident" &&
      (tk.value === "using" ||
        tk.value === "end" ||
        tk.value === "close" ||
        tk.value === "disconnect" ||
        tk.value === "$disconnect" ||
        tk.value === "quit" ||
        tk.value === "destroy")
    ) {
      return;
    }
  }

  findings.push(
    makeFinding(
      "resilience.client-in-function",
      file,
      targetTok.line,
      targetTok.col,
      `\`${targetTok.value}()\` instantiated inside a function without cleanup or module-scope reuse`,
      lines,
    ),
  );
}

/**
 * Check `resilience.unchecked-http-status` for a `fetch(...)` call in JS/TS.
 * @param {import("./lex.js").Token[]} tokens
 * @param {Int32Array} matches
 * @param {number} fetchIdx
 * @param {number} closeParenIdx
 * @param {string} file
 * @param {string[]} lines
 * @param {Finding[]} findings
 */
function checkJsFetchStatus(tokens, matches, fetchIdx, closeParenIdx, file, lines, findings) {
  // Pattern 1: `(await fetch(...)).json()` or `fetch(...).then(r => r.json())`
  const afterClose = tokens[closeParenIdx + 1];
  if (
    afterClose?.type === "punct" &&
    afterClose.value === ")" &&
    tokens[closeParenIdx + 2]?.type === "punct" &&
    tokens[closeParenIdx + 2].value === "." &&
    tokens[closeParenIdx + 3]?.type === "ident" &&
    (tokens[closeParenIdx + 3].value === "json" ||
      tokens[closeParenIdx + 3].value === "text" ||
      tokens[closeParenIdx + 3].value === "arrayBuffer")
  ) {
    findings.push(
      makeFinding(
        "resilience.unchecked-http-status",
        file,
        tokens[fetchIdx].line,
        tokens[fetchIdx].col,
        `\`fetch()\` response body read with \`.${tokens[closeParenIdx + 3].value}()\` without checking \`res.ok\` or \`res.status\``,
        lines,
      ),
    );
    return;
  }

  if (
    afterClose?.type === "punct" &&
    afterClose.value === "." &&
    tokens[closeParenIdx + 2]?.type === "ident" &&
    tokens[closeParenIdx + 2].value === "then" &&
    tokens[closeParenIdx + 3]?.type === "punct" &&
    tokens[closeParenIdx + 3].value === "("
  ) {
    const thenClose = matches[closeParenIdx + 3];
    if (thenClose !== -1) {
      let hasBodyRead = false;
      let hasStatusCheck = false;
      for (let k = closeParenIdx + 4; k < thenClose; k++) {
        if (tokens[k].type === "ident") {
          if (tokens[k].value === "json" || tokens[k].value === "text" || tokens[k].value === "arrayBuffer") {
            hasBodyRead = true;
          }
          if (tokens[k].value === "ok" || tokens[k].value === "status") {
            hasStatusCheck = true;
          }
        }
      }
      if (hasBodyRead && !hasStatusCheck) {
        findings.push(
          makeFinding(
            "resilience.unchecked-http-status",
            file,
            tokens[fetchIdx].line,
            tokens[fetchIdx].col,
            "`fetch().then(...)` parses response body without checking `res.ok` or `res.status`",
            lines,
          ),
        );
        return;
      }
    }
  }

  // Pattern 2: `const res = await fetch(...)` followed by `res.json()` without `res.ok` / `res.status`
  let varName = /** @type {string | null} */ (null);
  if (
    fetchIdx >= 2 &&
    tokens[fetchIdx - 1]?.type === "ident" &&
    tokens[fetchIdx - 1].value === "await" &&
    tokens[fetchIdx - 2]?.type === "op" &&
    tokens[fetchIdx - 2].value === "=" &&
    tokens[fetchIdx - 3]?.type === "ident"
  ) {
    varName = tokens[fetchIdx - 3].value;
  } else if (
    fetchIdx >= 2 &&
    tokens[fetchIdx - 1]?.type === "op" &&
    tokens[fetchIdx - 1].value === "=" &&
    tokens[fetchIdx - 2]?.type === "ident"
  ) {
    varName = tokens[fetchIdx - 2].value;
  }

  if (!varName) return;

  // Scan forward up to 80 tokens within the same block depth
  let depth = 0;
  const limit = Math.min(tokens.length, closeParenIdx + 90);
  for (let k = closeParenIdx + 1; k < limit; k++) {
    const tk = tokens[k];
    if (tk.type === "punct" && tk.value === "{") depth++;
    if (tk.type === "punct" && tk.value === "}") {
      if (depth === 0) break;
      depth--;
    }
    if (
      tk.type === "ident" &&
      tk.value === varName &&
      tokens[k + 1]?.type === "punct" &&
      (tokens[k + 1].value === "." || tokens[k + 1].value === "?.") &&
      tokens[k + 2]?.type === "ident"
    ) {
      const prop = tokens[k + 2].value;
      if (prop === "ok" || prop === "status" || prop === "statusText") {
        return;
      }
      if (
        (prop === "json" || prop === "text" || prop === "arrayBuffer") &&
        tokens[k + 3]?.type === "punct" &&
        tokens[k + 3].value === "("
      ) {
        findings.push(
          makeFinding(
            "resilience.unchecked-http-status",
            file,
            tk.line,
            tk.col,
            `\`${varName}.${prop}()\` called without checking \`${varName}.ok\` or \`${varName}.status\``,
            lines,
          ),
        );
        return;
      }
    }
  }
}

/**
 * Check a JS `for` / `while` loop for retry-without-backoff.
 * @param {import("./lex.js").Token[]} tokens
 * @param {Int32Array} matches
 * @param {number} headerStart
 * @param {number} startBrace
 * @param {number} endBrace
 * @param {string} file
 * @param {string[]} lines
 * @param {Finding[]} findings
 */
function analyzeJsLoopForRetry(tokens, matches, headerStart, startBrace, endBrace, file, lines, findings) {
  let hasRetrySignal = false;
  let hasIoOrTry = false;
  let hasCatch = false;
  let hasBackoff = false;
  let isWhileTrue = false;
  let hasLoopExit = false;

  const loopKeyword = tokens[headerStart]?.value;
  // Inspect loop header `( ... )`
  for (let k = headerStart; k < startBrace; k++) {
    const tk = tokens[k];
    if (tk.type === "ident") {
      if (/^(?:retry|retries|attempt|attempts|maxRetries|maxAttempts)$/i.test(tk.value)) {
        hasRetrySignal = true;
      }
      if (loopKeyword === "while" && tk.value === "true" && tokens[k - 1]?.value === "(" && tokens[k + 1]?.value === ")") {
        isWhileTrue = true;
      }
    }
  }

  for (let k = startBrace + 1; k < endBrace; k++) {
    const tk = tokens[k];
    if (tk.type === "ident") {
      if (/^(?:retry|retries|attempt|attempts|maxRetries|maxAttempts)$/i.test(tk.value)) {
        hasRetrySignal = true;
      }
      if (tk.value === "fetch" || tk.value === "axios" || tk.value === "request") {
        hasIoOrTry = true;
      }
      if (tk.value === "catch") {
        hasCatch = true;
        hasIoOrTry = true;
      }
      if (tk.value === "break" || tk.value === "return" || tk.value === "throw") {
        hasLoopExit = true;
      }
      if (SLEEP_IDENT_RE.test(tk.value) || tk.value === "Atomics") {
        hasBackoff = true;
      }
    }
  }

  void matches;

  if (isWhileTrue && hasIoOrTry && !hasLoopExit) {
    findings.push(
      makeFinding(
        "resilience.retry-without-backoff",
        file,
        tokens[headerStart].line,
        tokens[headerStart].col,
        "Unbounded `while (true)` I/O retry loop without a `break`/`return` exit or backoff",
        lines,
      ),
    );
    return;
  }

  if (hasRetrySignal && hasIoOrTry && (hasCatch || loopKeyword === "while") && !hasBackoff) {
    findings.push(
      makeFinding(
        "resilience.retry-without-backoff",
        file,
        tokens[headerStart].line,
        tokens[headerStart].col,
        "Retry loop performs I/O without a sleep or exponential backoff delay between attempts",
        lines,
      ),
    );
  }
}

/**
 * Scan Python token stream for resilience issues.
 * @param {string} source
 * @param {string} file
 * @returns {Finding[]}
 */
export function analyzePy(source, file) {
  const lines = source.split(/\r?\n/);
  const tokens = tokenizePy(source);
  const matches = computeMatches(tokens);
  /** @type {Finding[]} */
  const findings = [];

  const fileHasLimiter = tokens.some(
    (t) => t.type === "ident" && LIMITER_IDENT_RE.test(t.value),
  );
  const fileImportsUrllib = tokens.some(
    (t) => t.type === "ident" && t.value === "urllib",
  );

  // Split tokens into logical lines using `"newline"` tokens
  /** @type {Array<{ indent: number, line: number, tokens: import("./lex.js").Token[], startIdx: number, endIdx: number }>} */
  const logicalLines = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type === "newline") {
      const startIdx = i + 1;
      let endIdx = startIdx;
      while (endIdx < tokens.length && tokens[endIdx].type !== "newline") {
        endIdx++;
      }
      if (endIdx > startIdx) {
        logicalLines.push({
          indent: tokens[i].indent ?? 0,
          line: tokens[i].line,
          tokens: tokens.slice(startIdx, endIdx),
          startIdx,
          endIdx,
        });
      }
      i = endIdx - 1;
    }
  }

  /** @type {Array<{ kind: "def" | "try" | "loop" | "with", indent: number, isAsync: boolean, fnName: string | null, lineIdx: number }>} */
  const blockStack = [];
  /** @type {Set<number>} */
  const reportedLoops = new Set();

  for (let li = 0; li < logicalLines.length; li++) {
    const lline = logicalLines[li];
    while (blockStack.length > 0 && lline.indent <= blockStack[blockStack.length - 1].indent) {
      blockStack.pop();
    }

    const lt = lline.tokens;
    const first = lt[0];
    const second = lt[1];

    // Detect Python blocks
    if (first?.type === "ident" && first.value === "async" && second?.type === "ident" && second.value === "def") {
      blockStack.push({
        kind: "def",
        indent: lline.indent,
        isAsync: true,
        fnName: lt[2]?.type === "ident" ? lt[2].value : null,
        lineIdx: li,
      });
    } else if (first?.type === "ident" && first.value === "def") {
      blockStack.push({
        kind: "def",
        indent: lline.indent,
        isAsync: false,
        fnName: second?.type === "ident" ? second.value : null,
        lineIdx: li,
      });
    } else if (first?.type === "ident" && first.value === "try" && second?.value === ":") {
      blockStack.push({ kind: "try", indent: lline.indent, isAsync: false, fnName: null, lineIdx: li });
    } else if (first?.type === "ident" && (first.value === "for" || first.value === "while")) {
      blockStack.push({ kind: "loop", indent: lline.indent, isAsync: false, fnName: null, lineIdx: li });
      if (!reportedLoops.has(li)) {
        reportedLoops.add(li);
        analyzePyLoopForRetry(logicalLines, li, file, lines, findings);
      }
    } else if (
      (first?.type === "ident" && first.value === "with") ||
      (first?.type === "ident" && first.value === "async" && second?.value === "with")
    ) {
      blockStack.push({ kind: "with", indent: lline.indent, isAsync: false, fnName: null, lineIdx: li });
    }

    const inAsyncDef = (() => {
      for (let s = blockStack.length - 1; s >= 0; s--) {
        if (blockStack[s].kind === "def") return blockStack[s].isAsync;
      }
      return false;
    })();
    const inTry = (() => {
      for (let s = blockStack.length - 1; s >= 0; s--) {
        if (blockStack[s].kind === "try") return true;
        if (blockStack[s].kind === "def") return false;
      }
      return false;
    })();
    const inWith = blockStack.some((b) => b.kind === "with");
    const currentDef = (() => {
      for (let s = blockStack.length - 1; s >= 0; s--) {
        if (blockStack[s].kind === "def") return blockStack[s];
      }
      return null;
    })();

    // Inspect tokens on this logical line using global token indices
    for (let i = lline.startIdx; i < lline.endIdx; i++) {
      const t = tokens[i];

      // Rule: resilience.tls-verification-disabled
      if (
        t.type === "ident" &&
        t.value === "verify" &&
        tokens[i + 1]?.type === "op" &&
        tokens[i + 1].value === "=" &&
        tokens[i + 2]?.type === "ident" &&
        tokens[i + 2].value === "False"
      ) {
        findings.push(
          makeFinding(
            "resilience.tls-verification-disabled",
            file,
            t.line,
            t.col,
            "`verify=False` disables TLS certificate verification",
            lines,
          ),
        );
      }
      if (
        t.type === "ident" &&
        (t.value === "_create_unverified_context" || t.value === "CERT_NONE")
      ) {
        findings.push(
          makeFinding(
            "resilience.tls-verification-disabled",
            file,
            t.line,
            t.col,
            `\`${t.value}\` disables TLS certificate verification`,
            lines,
          ),
        );
      }
      if (
        t.type === "ident" &&
        t.value === "check_hostname" &&
        tokens[i + 1]?.type === "op" &&
        tokens[i + 1].value === "=" &&
        tokens[i + 2]?.type === "ident" &&
        tokens[i + 2].value === "False"
      ) {
        findings.push(
          makeFinding(
            "resilience.tls-verification-disabled",
            file,
            t.line,
            t.col,
            "`check_hostname = False` disables TLS hostname verification",
            lines,
          ),
        );
      }

      // Rule: resilience.redos-pattern (`re.compile/match/search/findall/sub(...)`)
      if (
        t.type === "ident" &&
        t.value === "re" &&
        tokens[i + 1]?.value === "." &&
        tokens[i + 2]?.type === "ident" &&
        /^(?:compile|match|search|fullmatch|findall|finditer|sub|subn|split)$/.test(tokens[i + 2].value) &&
        tokens[i + 3]?.value === "("
      ) {
        const method = tokens[i + 2].value;
        const args = splitArgs(tokens, matches, i + 3);
        if (args.length >= 1) {
          const a0 = args[0];
          const tok0 = tokens[a0.start];
          if (a0.end - a0.start === 1 && tok0?.type === "string" && !tok0.isFString) {
            const res = analyzeRegexSafety(tok0.value);
            if (res.vulnerable) {
              findings.push(
                makeFinding(
                  "resilience.redos-pattern",
                  file,
                  t.line,
                  t.col,
                  `\`re.${method}()\` pattern has ReDoS risk: ${res.reason}`,
                  lines,
                ),
              );
            }
          } else if (method === "compile") {
            const slice = tokens.slice(a0.start, a0.end);
            const hasEscape = slice.some((tk) => tk.type === "ident" && ESCAPE_REGEX_RE.test(tk.value));
            if (!hasEscape) {
              findings.push(
                makeFinding(
                  "resilience.redos-pattern",
                  file,
                  t.line,
                  t.col,
                  "`re.compile()` called with dynamic pattern without `re.escape()`",
                  lines,
                ),
              );
            }
          }
        }
      }

      // Rule: resilience.unguarded-json-parse (`json.loads(...)`)
      if (
        t.type === "ident" &&
        t.value === "json" &&
        tokens[i + 1]?.value === "." &&
        tokens[i + 2]?.type === "ident" &&
        tokens[i + 2].value === "loads" &&
        tokens[i + 3]?.value === "("
      ) {
        const args = splitArgs(tokens, matches, i + 3);
        const a0 = args[0];
        const isStatic = a0 && a0.end - a0.start === 1 && tokens[a0.start]?.type === "string" && !tokens[a0.start].isFString;
        const inSafeFn = currentDef?.fnName ? /^(?:safe|try).*json/i.test(currentDef.fnName) : false;
        if (!isStatic && !inTry && !inSafeFn) {
          findings.push(
            makeFinding(
              "resilience.unguarded-json-parse",
              file,
              t.line,
              t.col,
              "`json.loads()` called on dynamic input outside a `try/except` block",
              lines,
            ),
          );
        }
      }

      // Rule: resilience.unbounded-concurrency (`asyncio.gather(*[... for ...])`)
      if (
        t.type === "ident" &&
        t.value === "asyncio" &&
        tokens[i + 1]?.value === "." &&
        tokens[i + 2]?.type === "ident" &&
        tokens[i + 2].value === "gather" &&
        tokens[i + 3]?.value === "("
      ) {
        const closeP = matches[i + 3];
        if (closeP !== -1 && !fileHasLimiter) {
          const inner = tokens.slice(i + 4, closeP);
          const hasStarSplat = inner.some((tk) => tk.type === "op" && tk.value === "*");
          const hasComp = inner.some((tk) => tk.type === "ident" && tk.value === "for");
          if (hasStarSplat && hasComp) {
            findings.push(
              makeFinding(
                "resilience.unbounded-concurrency",
                file,
                t.line,
                t.col,
                "`asyncio.gather(*[...])` fans out unbounded concurrent coroutines without a `Semaphore` or batching",
                lines,
              ),
            );
          }
        }
      }

      // Rule: resilience.sync-io-in-async
      if (inAsyncDef && t.type === "ident" && tokens[i + 1]?.value === "." && tokens[i + 2]?.type === "ident") {
        const mod = t.value;
        const fn = tokens[i + 2].value;
        if (
          (mod === "time" && fn === "sleep" && tokens[i + 3]?.value === "(") ||
          (mod === "requests" && HTTP_METHODS.has(fn) && tokens[i + 3]?.value === "(") ||
          (mod === "subprocess" && /^(?:run|call|check_output|check_call|Popen)$/.test(fn) && tokens[i + 3]?.value === "(")
        ) {
          findings.push(
            makeFinding(
              "resilience.sync-io-in-async",
              file,
              t.line,
              t.col,
              `Blocking \`${mod}.${fn}()\` inside \`async def\` stalls the asyncio event loop`,
              lines,
            ),
          );
        }
      }

      // Rule: resilience.client-in-function
      if (currentDef && !inWith && !(currentDef.fnName && FACTORY_NAME_RE.test(currentDef.fnName))) {
        const isPyCtor =
          (t.type === "ident" && (t.value === "MongoClient" || t.value === "Redis" || t.value === "create_engine") && tokens[i + 1]?.value === "(") ||
          (t.type === "ident" &&
            (t.value === "psycopg2" || t.value === "sqlite3" || t.value === "pymysql") &&
            tokens[i + 1]?.value === "." &&
            tokens[i + 2]?.value === "connect" &&
            tokens[i + 3]?.value === "(");

        if (isPyCtor) {
          // Check if `.close()` or `.disconnect()` exists in this def block
          const defIndent = currentDef.indent;
          let hasClose = false;
          for (let k = currentDef.lineIdx + 1; k < logicalLines.length; k++) {
            if (logicalLines[k].indent <= defIndent) break;
            if (logicalLines[k].tokens.some((tk) => tk.type === "ident" && (tk.value === "close" || tk.value === "disconnect"))) {
              hasClose = true;
              break;
            }
          }
          if (!hasClose) {
            findings.push(
              makeFinding(
                "resilience.client-in-function",
                file,
                t.line,
                t.col,
                `Database/cache client \`${t.value}\` opened inside \`${currentDef.fnName || "function"}\` without \`with\` or \`.close()\``,
                lines,
              ),
            );
          }
        }
      }

      // Rule: resilience.missing-http-timeout & resilience.unchecked-http-status (`requests.*`, `httpx.*`, `urlopen`)
      if (
        t.type === "ident" &&
        (t.value === "requests" || t.value === "httpx") &&
        tokens[i + 1]?.value === "." &&
        tokens[i + 2]?.type === "ident" &&
        HTTP_METHODS.has(tokens[i + 2].value) &&
        tokens[i + 3]?.value === "("
      ) {
        const mod = t.value;
        const method = tokens[i + 2].value;
        const openP = i + 3;
        const closeP = matches[openP];
        const args = splitArgs(tokens, matches, openP);

        let hasTimeout = false;
        let hasKwargsSplat = false;
        let disabledTimeout = false;
        for (const a of args) {
          if (tokens[a.start]?.type === "op" && tokens[a.start].value === "**") {
            hasKwargsSplat = true;
          }
          if (tokens[a.start]?.type === "ident" && tokens[a.start].value === "timeout" && tokens[a.start + 1]?.value === "=") {
            hasTimeout = true;
            const valTok = tokens[a.start + 2];
            if (
              valTok &&
              ((valTok.type === "ident" && valTok.value === "None") ||
                (valTok.type === "number" && Number(valTok.value) === 0))
            ) {
              disabledTimeout = true;
            }
          }
        }

        if (disabledTimeout) {
          findings.push(
            makeFinding(
              "resilience.missing-http-timeout",
              file,
              t.line,
              t.col,
              `\`${mod}.${method}()\` sets \`timeout=None\` / \`0\`, allowing indefinite hangs`,
              lines,
            ),
          );
        } else if (mod === "requests" && !hasTimeout && !hasKwargsSplat) {
          findings.push(
            makeFinding(
              "resilience.missing-http-timeout",
              file,
              t.line,
              t.col,
              `\`requests.${method}()\` called without \`timeout=...\` (Python requests waits forever by default)`,
              lines,
            ),
          );
        }

        if (closeP !== -1) {
          checkPyHttpStatus(tokens, logicalLines, li, i, closeP, `${mod}.${method}()`, file, lines, findings);
        }
      }

      if (
        fileImportsUrllib &&
        t.type === "ident" &&
        t.value === "urlopen" &&
        tokens[i + 1]?.value === "("
      ) {
        const args = splitArgs(tokens, matches, i + 1);
        const hasTimeout =
          args.length >= 3 ||
          args.some((a) => tokens[a.start]?.type === "ident" && tokens[a.start].value === "timeout") ||
          args.some((a) => tokens[a.start]?.type === "op" && tokens[a.start].value === "**");
        if (!hasTimeout) {
          findings.push(
            makeFinding(
              "resilience.missing-http-timeout",
              file,
              t.line,
              t.col,
              "`urlopen()` called without `timeout=...`",
              lines,
            ),
          );
        }
      }
    }
  }

  return findings;
}

/**
 * @param {import("./lex.js").Token[]} tokens
 * @param {Array<{ indent: number, line: number, tokens: import("./lex.js").Token[], startIdx: number, endIdx: number }>} logicalLines
 * @param {number} li
 * @param {number} callIdx
 * @param {number} closeP
 * @param {string} label
 * @param {string} file
 * @param {string[]} lines
 * @param {Finding[]} findings
 */
function checkPyHttpStatus(tokens, logicalLines, li, callIdx, closeP, label, file, lines, findings) {
  // Inline `requests.get(...).json()`
  if (
    tokens[closeP + 1]?.value === "." &&
    tokens[closeP + 2]?.type === "ident" &&
    (tokens[closeP + 2].value === "json" || tokens[closeP + 2].value === "text")
  ) {
    findings.push(
      makeFinding(
        "resilience.unchecked-http-status",
        file,
        tokens[callIdx].line,
        tokens[callIdx].col,
        `\`${label}.${tokens[closeP + 2].value}()\` reads response without \`raise_for_status()\` or status check`,
        lines,
      ),
    );
    return;
  }

  // Assigned `resp = requests.get(...)`
  const lt = logicalLines[li].tokens;
  if (lt[0]?.type === "ident" && lt[1]?.type === "op" && lt[1].value === "=") {
    const varName = lt[0].value;
    const baseIndent = logicalLines[li].indent;
    for (let k = li + 1; k < Math.min(logicalLines.length, li + 15); k++) {
      if (logicalLines[k].indent < baseIndent) break;
      const lineToks = logicalLines[k].tokens;
      for (let j = 0; j < lineToks.length - 2; j++) {
        if (lineToks[j].type === "ident" && lineToks[j].value === varName && lineToks[j + 1].value === ".") {
          const prop = lineToks[j + 2].value;
          if (prop === "raise_for_status" || prop === "status_code" || prop === "ok" || prop === "is_success") {
            return;
          }
          if (prop === "json" && lineToks[j + 3]?.value === "(") {
            findings.push(
              makeFinding(
                "resilience.unchecked-http-status",
                file,
                lineToks[j].line,
                lineToks[j].col,
                `\`${varName}.json()\` called without checking \`${varName}.raise_for_status()\` or \`status_code\``,
                lines,
              ),
            );
            return;
          }
        }
      }
    }
  }
}

/**
 * @param {Array<{ indent: number, line: number, tokens: import("./lex.js").Token[], startIdx: number, endIdx: number }>} logicalLines
 * @param {number} startLi
 * @param {string} file
 * @param {string[]} lines
 * @param {Finding[]} findings
 */
function analyzePyLoopForRetry(logicalLines, startLi, file, lines, findings) {
  const header = logicalLines[startLi];
  const baseIndent = header.indent;
  const loopKw = header.tokens[0]?.value;
  let hasRetrySignal = header.tokens.some(
    (tk) => tk.type === "ident" && /^(?:retry|retries|attempt|attempts|max_retries|max_attempts)$/i.test(tk.value),
  );
  const isWhileTrue =
    loopKw === "while" &&
    header.tokens[1]?.type === "ident" &&
    header.tokens[1].value === "True";

  let hasIoOrExcept = false;
  let hasExcept = false;
  let hasBackoff = false;
  let hasExit = false;

  for (let k = startLi + 1; k < logicalLines.length; k++) {
    if (logicalLines[k].indent <= baseIndent) break;
    for (const tk of logicalLines[k].tokens) {
      if (tk.type === "ident") {
        if (/^(?:retry|retries|attempt|attempts|max_retries|max_attempts)$/i.test(tk.value)) {
          hasRetrySignal = true;
        }
        if (tk.value === "requests" || tk.value === "httpx" || tk.value === "urlopen") {
          hasIoOrExcept = true;
        }
        if (tk.value === "except") {
          hasExcept = true;
          hasIoOrExcept = true;
        }
        if (tk.value === "break" || tk.value === "return" || tk.value === "raise") {
          hasExit = true;
        }
        if (SLEEP_IDENT_RE.test(tk.value)) {
          hasBackoff = true;
        }
      }
    }
  }

  if (isWhileTrue && hasIoOrExcept && !hasExit) {
    findings.push(
      makeFinding(
        "resilience.retry-without-backoff",
        file,
        header.line,
        1,
        "Unbounded `while True:` I/O loop without a `break`/`return` exit or backoff",
        lines,
      ),
    );
    return;
  }

  if (hasRetrySignal && hasIoOrExcept && (hasExcept || loopKw === "while") && !hasBackoff) {
    findings.push(
      makeFinding(
        "resilience.retry-without-backoff",
        file,
        header.line,
        1,
        "Retry loop performs I/O without `time.sleep` / `asyncio.sleep` backoff between attempts",
        lines,
      ),
    );
  }
}
