// @ts-check
import path from "node:path";

/**
 * @typedef {"npm" | "pypi" | "cargo" | "go"} Ecosystem
 *
 * @typedef {{
 *   ecosystem: Ecosystem,
 *   name: string,
 *   spec: string,
 *   section: string,
 *   file: string,
 *   line: number,
 *   sourceKind: "manifest" | "command",
 *   rawLine: string,
 *   ignoreComment: boolean,
 * }} ExtractedDep
 *
 * @typedef {{
 *   kind: "lifecycle-script" | "custom-registry" | "suspicious-flag",
 *   ecosystem: Ecosystem,
 *   name: string,
 *   value: string,
 *   file: string,
 *   line: number,
 *   rawLine: string,
 *   ignoreComment: boolean,
 * }} ExtractedMeta
 *
 * @typedef {{
 *   deps: ExtractedDep[],
 *   meta: ExtractedMeta[],
 * }} ParseResult
 */

/**
 * Check if line or previous line has an inline `pkg-guard-ignore` comment.
 * @param {string[]} lines
 * @param {number} lineIndex 0-based
 * @returns {boolean}
 */
export function hasIgnoreComment(lines, lineIndex) {
  const cur = lines[lineIndex] || "";
  if (cur.includes("pkg-guard-ignore")) return true;
  if (lineIndex > 0 && (lines[lineIndex - 1] || "").includes("pkg-guard-ignore")) return true;
  return false;
}

/**
 * Find 1-based line number of a JSON key within a specific section if possible.
 * @param {string[]} lines
 * @param {string} key
 * @param {string} [section]
 * @returns {number}
 */
function findJsonKeyLine(lines, key, section) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyRe = new RegExp(`"${escaped}"\\s*:`);
  let start = 0;
  if (section) {
    const secEsc = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const secRe = new RegExp(`"${secEsc}"\\s*:`);
    const idx = lines.findIndex((l) => secRe.test(l));
    if (idx >= 0) start = idx;
  }
  for (let i = start; i < lines.length; i++) {
    if (keyRe.test(lines[i])) return i + 1;
  }
  for (let i = 0; i < start; i++) {
    if (keyRe.test(lines[i])) return i + 1;
  }
  return 1;
}

/**
 * Parse `package.json` for dependencies, lifecycle scripts, and registry overrides.
 * @param {string} content
 * @param {string} file
 * @returns {ParseResult}
 */
export function parsePackageJson(content, file) {
  /** @type {ExtractedDep[]} */
  const deps = [];
  /** @type {ExtractedMeta[]} */
  const meta = [];

  let pkg;
  try {
    pkg = JSON.parse(content);
  } catch {
    return { deps, meta };
  }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
    return { deps, meta };
  }

  const lines = content.split(/\r?\n/);
  const depSections = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
    "overrides",
    "resolutions",
  ];

  for (const section of depSections) {
    const block = pkg[section];
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    for (const [name, spec] of Object.entries(block)) {
      if (typeof spec !== "string") continue;
      // Ignore npm alias prefix? Keep spec intact for URL/unpinned checks.
      const line = findJsonKeyLine(lines, name, section);
      deps.push({
        ecosystem: "npm",
        name,
        spec: spec.trim(),
        section,
        file,
        line,
        sourceKind: "manifest",
        rawLine: lines[line - 1] || "",
        ignoreComment: hasIgnoreComment(lines, line - 1),
      });
    }
  }

  if (pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)) {
    for (const hook of ["preinstall", "install", "postinstall"]) {
      const cmd = pkg.scripts[hook];
      if (typeof cmd === "string" && cmd.trim()) {
        const line = findJsonKeyLine(lines, hook, "scripts");
        meta.push({
          kind: "lifecycle-script",
          ecosystem: "npm",
          name: hook,
          value: cmd.trim(),
          file,
          line,
          rawLine: lines[line - 1] || "",
          ignoreComment: hasIgnoreComment(lines, line - 1),
        });
      }
    }
  }

  const pubReg = pkg.publishConfig?.registry;
  if (typeof pubReg === "string" && pubReg.trim()) {
    const line = findJsonKeyLine(lines, "registry", "publishConfig");
    meta.push({
      kind: "custom-registry",
      ecosystem: "npm",
      name: "publishConfig.registry",
      value: pubReg.trim(),
      file,
      line,
      rawLine: lines[line - 1] || "",
      ignoreComment: hasIgnoreComment(lines, line - 1),
    });
  }

  return { deps, meta };
}

/**
 * Strip quotes and trailing comments from a single PEP 508 requirement line.
 * @param {string} raw
 * @returns {{ name: string, spec: string } | null}
 */
function parsePep508Entry(raw) {
  let cleaned = raw.split(/\s+#/)[0].trim();
  if (!cleaned || cleaned.startsWith("#")) return null;
  // Drop environment markers after ';'
  cleaned = cleaned.split(";")[0].trim();
  if (!cleaned) return null;

  // Handle PEP 508 direct URL: `pkg @ https://...`
  const atUrl = cleaned.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*@\s*(.+)$/);
  if (atUrl) {
    return { name: atUrl[1], spec: atUrl[2].trim() };
  }

  // Handle direct git/http/file URLs without name prefix
  if (/^(?:git\+|https?:\/\/|ssh:\/\/|file:|\/|\.)/.test(cleaned)) {
    const eggMatch = cleaned.match(/#egg=([A-Za-z0-9_.-]+)/);
    const name = eggMatch ? eggMatch[1] : cleaned;
    return { name, spec: cleaned };
  }

  const m = cleaned.match(/^([A-Za-z0-9_.-]+)(?:\[[^\]]*\])?\s*(.*)$/);
  if (!m) return null;
  return { name: m[1], spec: (m[2] || "").trim() };
}

/**
 * Parse `requirements*.txt` / `constraints*.txt`.
 * @param {string} content
 * @param {string} file
 * @returns {ParseResult}
 */
export function parseRequirementsTxt(content, file) {
  /** @type {ExtractedDep[]} */
  const deps = [];
  /** @type {ExtractedMeta[]} */
  const meta = [];

  const rawLines = content.split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i].trim();
    const startLine = i + 1;
    while (line.endsWith("\\") && i + 1 < rawLines.length) {
      i += 1;
      line = line.slice(0, -1).trim() + " " + rawLines[i].trim();
    }
    if (!line || line.startsWith("#")) continue;

    // Registry / option flags
    const idxMatch = line.match(/^--?(?:extra-index-url|index-url|i|find-links|f)\s+(.+)$/)
      || line.match(/^--?(?:extra-index-url|index-url|find-links)=(.+)$/);
    if (idxMatch) {
      meta.push({
        kind: "custom-registry",
        ecosystem: "pypi",
        name: line.split(/[\s=]/)[0],
        value: idxMatch[1].trim(),
        file,
        line: startLine,
        rawLine: rawLines[startLine - 1],
        ignoreComment: hasIgnoreComment(rawLines, startLine - 1),
      });
      continue;
    }

    if (line.startsWith("-r ") || line.startsWith("--requirement") || line.startsWith("-c ")) {
      continue;
    }
    if (line.startsWith("-e ") || line.startsWith("--editable ")) {
      line = line.replace(/^(?:-e|--editable)\s+/, "").trim();
    } else if (line.startsWith("-")) {
      continue;
    }

    const parsed = parsePep508Entry(line);
    if (!parsed) continue;
    deps.push({
      ecosystem: "pypi",
      name: parsed.name,
      spec: parsed.spec,
      section: "requirements",
      file,
      line: startLine,
      sourceKind: "manifest",
      rawLine: rawLines[startLine - 1],
      ignoreComment: hasIgnoreComment(rawLines, startLine - 1),
    });
  }

  return { deps, meta };
}

/**
 * Parse `pyproject.toml` dependencies (PEP 621 & Poetry/uv tables).
 * @param {string} content
 * @param {string} file
 * @returns {ParseResult}
 */
export function parsePyprojectToml(content, file) {
  /** @type {ExtractedDep[]} */
  const deps = [];
  /** @type {ExtractedMeta[]} */
  const meta = [];

  const lines = content.split(/\r?\n/);
  let section = "";
  let inArray = false;
  let arraySection = "";

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    const secMatch = line.match(/^\[([^\]]+)\]/);
    if (secMatch && !inArray) {
      section = secMatch[1].trim();
      continue;
    }

    // Handle PEP 621 `[project] dependencies = [ ... ]` or optional-dependencies arrays
    if (
      !inArray &&
      (section === "project" ||
        section === "project.optional-dependencies" ||
        section === "dependency-groups" ||
        section === "tool.uv")
    ) {
      const arrStart = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*\[(.*)$/);
      if (
        arrStart &&
        (section !== "project" || arrStart[1] === "dependencies")
      ) {
        arraySection = `${section}.${arrStart[1]}`;
        inArray = true;
        const rest = arrStart[2];
        const closeIdx = rest.indexOf("]");
        const slice = closeIdx >= 0 ? rest.slice(0, closeIdx) : rest;
        extractQuotedStrings(slice, i + 1, raw, lines, arraySection, file, deps);
        if (closeIdx >= 0) inArray = false;
        continue;
      }
    }

    if (inArray) {
      const closeIdx = line.indexOf("]");
      const slice = closeIdx >= 0 ? line.slice(0, closeIdx) : line;
      extractQuotedStrings(slice, i + 1, raw, lines, arraySection, file, deps);
      if (closeIdx >= 0) inArray = false;
      continue;
    }

    // Poetry / uv key=val dependencies
    if (
      section === "tool.poetry.dependencies" ||
      section === "tool.poetry.dev-dependencies" ||
      /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section)
    ) {
      const kv = line.match(/^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/);
      if (kv) {
        const name = kv[1];
        if (name.toLowerCase() === "python") continue;
        const val = kv[2].split(/\s+#/)[0].trim();
        let spec = val.replace(/^["']|["']$/g, "");
        const gitM = val.match(/git\s*=\s*["']([^"']+)["']/);
        const urlM = val.match(/url\s*=\s*["']([^"']+)["']/);
        const verM = val.match(/version\s*=\s*["']([^"']+)["']/);
        if (gitM) spec = `git+${gitM[1]}`;
        else if (urlM) spec = urlM[1];
        else if (verM) spec = verM[1];

        deps.push({
          ecosystem: "pypi",
          name,
          spec,
          section,
          file,
          line: i + 1,
          sourceKind: "manifest",
          rawLine: raw,
          ignoreComment: hasIgnoreComment(lines, i),
        });
      }
    }

    // Custom Poetry/uv index URLs
    if (/^tool\.(?:poetry\.source|uv\.index)/.test(section)) {
      const urlKv = line.match(/^url\s*=\s*["']([^"']+)["']/);
      if (urlKv) {
        meta.push({
          kind: "custom-registry",
          ecosystem: "pypi",
          name: `${section}.url`,
          value: urlKv[1],
          file,
          line: i + 1,
          rawLine: raw,
          ignoreComment: hasIgnoreComment(lines, i),
        });
      }
    }
  }

  return { deps, meta };
}

/**
 * Helper to extract quoted PEP 508 strings from a TOML array slice.
 * @param {string} slice
 * @param {number} lineNum
 * @param {string} rawLine
 * @param {string[]} lines
 * @param {string} section
 * @param {string} file
 * @param {ExtractedDep[]} out
 */
function extractQuotedStrings(slice, lineNum, rawLine, lines, section, file, out) {
  const re = /"([^"]+)"|'([^']+)'/g;
  let m;
  while ((m = re.exec(slice)) !== null) {
    const str = m[1] || m[2];
    const parsed = parsePep508Entry(str);
    if (!parsed) continue;
    out.push({
      ecosystem: "pypi",
      name: parsed.name,
      spec: parsed.spec,
      section,
      file,
      line: lineNum,
      sourceKind: "manifest",
      rawLine,
      ignoreComment: hasIgnoreComment(lines, lineNum - 1),
    });
  }
}

/**
 * Parse `Cargo.toml` dependencies.
 * @param {string} content
 * @param {string} file
 * @returns {ParseResult}
 */
export function parseCargoToml(content, file) {
  /** @type {ExtractedDep[]} */
  const deps = [];
  const lines = content.split(/\r?\n/);
  let section = "";

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;

    const secMatch = line.match(/^\[([^\]]+)\]/);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }

    const isDepSection =
      section === "dependencies" ||
      section === "dev-dependencies" ||
      section === "build-dependencies" ||
      /^(?:workspace|target\.[^.]+)\.(?:dependencies|dev-dependencies|build-dependencies)$/.test(section);

    if (!isDepSection) continue;

    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) continue;
    const name = kv[1];
    const val = kv[2].split(/\s+#/)[0].trim();

    let spec = val.replace(/^["']|["']$/g, "");
    const gitM = val.match(/git\s*=\s*["']([^"']+)["']/);
    const pathM = val.match(/path\s*=\s*["']([^"']+)["']/);
    const verM = val.match(/version\s*=\s*["']([^"']+)["']/);
    const pkgM = val.match(/package\s*=\s*["']([^"']+)["']/);
    if (pathM && !gitM && !verM) continue; // local path crate
    if (gitM) spec = `git+${gitM[1]}`;
    else if (verM) spec = verM[1];

    deps.push({
      ecosystem: "cargo",
      name: pkgM ? pkgM[1] : name,
      spec,
      section,
      file,
      line: i + 1,
      sourceKind: "manifest",
      rawLine: raw,
      ignoreComment: hasIgnoreComment(lines, i),
    });
  }

  return { deps, meta: [] };
}

/**
 * Parse `go.mod` require blocks.
 * @param {string} content
 * @param {string} file
 * @returns {ParseResult}
 */
export function parseGoMod(content, file) {
  /** @type {ExtractedDep[]} */
  const deps = [];
  const lines = content.split(/\r?\n/);
  let inRequire = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.split("//")[0].trim();
    if (!line) continue;

    if (/^require\s*\($/.test(line)) {
      inRequire = true;
      continue;
    }
    if (inRequire && line === ")") {
      inRequire = false;
      continue;
    }

    const reqLine = inRequire ? line : line.startsWith("require ") ? line.slice(8).trim() : null;
    if (!reqLine) continue;

    const parts = reqLine.split(/\s+/);
    if (parts.length >= 2) {
      deps.push({
        ecosystem: "go",
        name: parts[0],
        spec: parts[1],
        section: "require",
        file,
        line: i + 1,
        sourceKind: "manifest",
        rawLine: raw,
        ignoreComment: hasIgnoreComment(lines, i),
      });
    }
  }

  return { deps, meta: [] };
}

/**
 * Split an npm package token like `@scope/pkg@^1.2.3` or `lodash@latest` into name and spec.
 * @param {string} token
 * @returns {{ name: string, spec: string }}
 */
export function splitNpmInstallArg(token) {
  const cleaned = token.replace(/^["']|["']$/g, "").trim();
  if (/^(?:https?:\/\/|git\+|github:|gitlab:|bitbucket:|file:|\.\/|\.\.\/|\/)/.test(cleaned)) {
    return { name: cleaned, spec: cleaned };
  }
  if (cleaned.startsWith("@")) {
    const secondAt = cleaned.indexOf("@", 1);
    if (secondAt > 0) {
      return { name: cleaned.slice(0, secondAt), spec: cleaned.slice(secondAt + 1) };
    }
    return { name: cleaned, spec: "" };
  }
  const at = cleaned.indexOf("@");
  if (at > 0) {
    return { name: cleaned.slice(0, at), spec: cleaned.slice(at + 1) };
  }
  return { name: cleaned, spec: "" };
}

/**
 * Tokenize a shell command string preserving simple quotes. A backslash at the
 * end of a line continues the command on the next one.
 * @param {string} cmd
 * @returns {Array<{ text: string, line: number }>} `line` is 0 for the first line.
 */
function tokenizeShell(cmd) {
  /** @type {Array<{ text: string, line: number }>} */
  const tokens = [];
  let line = 0;
  let startLine = 0;
  let cur = "";
  let quote = "";
  // True after a redirect operator such as `>` or `2>`: the next word is its
  // target file, not an argument.
  let skipWord = false;
  const flush = () => {
    if (!cur) return;
    if (skipWord) skipWord = false;
    else tokens.push({ text: cur, line: startLine });
    cur = "";
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (!cur) startLine = line;
    if (ch === "\\" && quote !== "'") {
      const end = cmd.slice(i + 1).match(/^(?:\r?\n|\s*$)/);
      if (end) {
        if (end[0].includes("\n")) line += 1;
        i += end[0].length;
        continue;
      }
    }
    if (quote) {
      if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    // Redirections: `>`, `>>`, `<`, `2>`, `2>&1`, `>&2`, `&>`, `&>>`, `1>&-`.
    if (ch === ">" || ch === "<" || (ch === "&" && cmd[i + 1] === ">")) {
      if (/^\d+$/.test(cur)) cur = "";
      else flush();
      let j = ch === "&" ? i + 1 : i;
      while (cmd[j] === ">" || cmd[j] === "<") j += 1;
      if (cmd[j] === "&" && ch !== "&") {
        j += 1;
        while (j < cmd.length && /[\d-]/.test(cmd[j])) j += 1;
      } else {
        skipWord = true;
      }
      i = j - 1;
      continue;
    }
    if (ch === "&" || ch === "|" || ch === ";") {
      flush();
      if ((ch === "&" || ch === "|") && cmd[i + 1] === ch) {
        tokens.push({ text: ch + ch, line });
        i += 1;
      } else {
        tokens.push({ text: ch, line });
      }
      continue;
    }
    cur += ch;
  }
  flush();
  return tokens;
}

const VALUE_FLAGS = new Set([
  "--registry",
  "--index-url",
  "-i",
  "--extra-index-url",
  "--find-links",
  "-f",
  "-r",
  "--requirement",
  "-c",
  "--constraint",
  "--prefix",
  "-t",
  "--target",
  "--python",
  "--group",
  "--package",
  "-p",
  "--features",
  "-F",
  "--tag",
]);

/**
 * Parse a shell command line (potentially chained with `&&`, `;`, `||`) for package install commands.
 * @param {string} cmdText
 * @param {string} [file]
 * @param {number} [lineNum]
 * @param {boolean} [ignoreComment]
 * @returns {ParseResult}
 */
export function parseInstallCommand(cmdText, file = "<command>", lineNum = 1, ignoreComment = false) {
  /** @type {ExtractedDep[]} */
  const deps = [];
  /** @type {ExtractedMeta[]} */
  const meta = [];

  const tokens = tokenizeShell(cmdText);
  /** @type {Array<Array<{ text: string, line: number }>>} */
  const segments = [[]];
  for (const tok of tokens) {
    if (["&&", "||", ";", "|", "&"].includes(tok.text)) {
      segments.push([]);
    } else {
      segments[segments.length - 1].push(tok);
    }
  }

  for (const words of segments) {
    const seg = words.map((w) => w.text);
    if (seg.length === 0) continue;
    // Strip leading env assignments or sudo/corepack/env prefixes
    let idx = 0;
    while (idx < seg.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[idx]) || seg[idx] === "sudo" || seg[idx] === "env")) {
      idx += 1;
    }
    const args = seg.slice(idx);
    if (args.length === 0) continue;
    /** @param {number} j */
    const lineOf = (j) => lineNum + words[idx + j].line;

    const head = path.basename(args[0]).toLowerCase();
    /** @type {Ecosystem | null} */
    let ecosystem = null;
    let startArg = 1;
    let isExecRunner = false;

    if (head === "npm" || head === "pnpm" || head === "yarn" || head === "bun") {
      const sub = (args[1] || "").toLowerCase();
      if (["i", "install", "add"].includes(sub)) {
        ecosystem = "npm";
        startArg = 2;
      } else if (head === "pnpm" && sub === "dlx") {
        ecosystem = "npm";
        startArg = 2;
        isExecRunner = true;
      } else if (head === "bun" && sub === "x") {
        ecosystem = "npm";
        startArg = 2;
        isExecRunner = true;
      }
    } else if (head === "npx" || head === "bunx") {
      ecosystem = "npm";
      startArg = 1;
      isExecRunner = true;
    } else if (head === "pip" || head === "pip3" || /^pip3\.\d+$/.test(head)) {
      if ((args[1] || "").toLowerCase() === "install") {
        ecosystem = "pypi";
        startArg = 2;
      }
    } else if ((head === "python" || head === "python3" || head === "py") && args[1] === "-m" && args[2] === "pip" && args[3] === "install") {
      ecosystem = "pypi";
      startArg = 4;
    } else if (head === "uv") {
      if (args[1] === "pip" && args[2] === "install") {
        ecosystem = "pypi";
        startArg = 3;
      } else if (args[1] === "add" || args[1] === "tool") {
        ecosystem = "pypi";
        startArg = args[1] === "tool" && args[2] === "run" ? 3 : 2;
      }
    } else if (head === "poetry" && args[1] === "add") {
      ecosystem = "pypi";
      startArg = 2;
    } else if (head === "pipx" && (args[1] === "install" || args[1] === "run")) {
      ecosystem = "pypi";
      startArg = 2;
    } else if (head === "cargo" && args[1] === "add") {
      ecosystem = "cargo";
      startArg = 2;
    } else if (head === "go" && (args[1] === "get" || args[1] === "install")) {
      ecosystem = "go";
      startArg = 2;
    }

    if (!ecosystem) continue;

    for (let j = startArg; j < args.length; j++) {
      const a = args[j];
      if (!a) continue;

      if (a === "--") continue;
      if (a.startsWith("-")) {
        // Check custom registry flags
        const eqIdx = a.indexOf("=");
        const flagName = eqIdx >= 0 ? a.slice(0, eqIdx) : a;
        const flagVal = eqIdx >= 0 ? a.slice(eqIdx + 1) : args[j + 1];

        if (
          flagName === "--registry" ||
          flagName === "--index-url" ||
          flagName === "-i" ||
          flagName === "--extra-index-url" ||
          flagName === "--find-links"
        ) {
          if (flagVal) {
            meta.push({
              kind: "custom-registry",
              ecosystem,
              name: flagName,
              value: flagVal,
              file,
              line: lineOf(j),
              rawLine: cmdText,
              ignoreComment,
            });
          }
        }

        if (eqIdx < 0 && VALUE_FLAGS.has(flagName)) {
          j += 1;
        }
        continue;
      }

      // Skip local filesystem paths (`./foo`, `../bar`, `.`, `/abs/path`) and redirect targets
      if (a === "." || a === ".." || a.startsWith("./") || a.startsWith("../") || a.startsWith("/")) {
        continue;
      }
      if (a.endsWith(".txt") || a.endsWith(".whl") || a.endsWith(".tar.gz")) {
        if (!/^(?:https?:\/\/|git\+)/.test(a)) continue;
      }

      if (ecosystem === "npm") {
        const { name, spec } = splitNpmInstallArg(a);
        if (!name) continue;
        deps.push({
          ecosystem: "npm",
          name,
          spec,
          section: isExecRunner ? "exec" : "install",
          file,
          line: lineOf(j),
          sourceKind: "command",
          rawLine: cmdText,
          ignoreComment,
        });
        if (isExecRunner) break; // npx/bunx remaining tokens are args to the executed binary
      } else if (ecosystem === "pypi") {
        const parsed = parsePep508Entry(a);
        if (!parsed) continue;
        deps.push({
          ecosystem: "pypi",
          name: parsed.name,
          spec: parsed.spec,
          section: "install",
          file,
          line: lineOf(j),
          sourceKind: "command",
          rawLine: cmdText,
          ignoreComment,
        });
      } else if (ecosystem === "cargo") {
        const at = a.indexOf("@");
        const name = at > 0 ? a.slice(0, at) : a;
        const spec = at > 0 ? a.slice(at + 1) : "";
        deps.push({
          ecosystem: "cargo",
          name,
          spec,
          section: "install",
          file,
          line: lineOf(j),
          sourceKind: "command",
          rawLine: cmdText,
          ignoreComment,
        });
      } else if (ecosystem === "go") {
        const at = a.indexOf("@");
        const name = at > 0 ? a.slice(0, at) : a;
        const spec = at > 0 ? a.slice(at + 1) : "";
        deps.push({
          ecosystem: "go",
          name,
          spec,
          section: "install",
          file,
          line: lineOf(j),
          sourceKind: "command",
          rawLine: cmdText,
          ignoreComment,
        });
      }
    }
  }

  return { deps, meta };
}

/**
 * Determine manifest type from filename and parse it.
 * @param {string} filePath
 * @param {string} content
 * @returns {ParseResult}
 */
export function parseFileContent(filePath, content) {
  const base = path.basename(filePath).toLowerCase();
  if (base === "package.json") return parsePackageJson(content, filePath);
  if (/^(?:requirements|constraints).*\.(?:txt|in)$/i.test(base)) {
    return parseRequirementsTxt(content, filePath);
  }
  if (base === "pyproject.toml") return parsePyprojectToml(content, filePath);
  if (base === "cargo.toml") return parseCargoToml(content, filePath);
  if (base === "go.mod") return parseGoMod(content, filePath);

  // For shell scripts, Dockerfiles, workflows, and markdown, extract embedded install commands
  const lines = content.split(/\r?\n/);
  /** @type {ExtractedDep[]} */
  const deps = [];
  /** @type {ExtractedMeta[]} */
  const meta = [];

  const isDockerfile = /(?:docker|container)file/.test(base);
  const seen = new Set();
  /**
   * @template {ExtractedDep | ExtractedMeta} T
   * @param {T[]} found
   * @returns {T[]}
   */
  const addNew = (found) =>
    found.filter((x) => {
      const key = JSON.stringify([x.line, x.ecosystem, x.name, "spec" in x ? x.spec : x.value]);
      if (seen.has(key)) return false;
      seen.add(key);
      x.rawLine = (lines[x.line - 1] ?? x.rawLine).trim();
      x.ignoreComment ||= hasIgnoreComment(lines, x.line - 1);
      return true;
    });

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line || line.startsWith("#")) continue;
    // Strip Dockerfile RUN prefix or YAML `- run:` prefix
    line = line.replace(/^RUN\s+/i, "").replace(/^-\s*run:\s*/i, "").replace(/^\$\s+/, "");
    if (!/(?:npm|pnpm|yarn|bun|npx|bunx|pip3?|uv|poetry|pipx|cargo|go)\s/.test(line)) continue;
    // Follow up to 200 lines continued with a backslash. Dockerfiles may have comments in between.
    for (let j = i + 1; j < Math.min(lines.length, i + 200) && line.endsWith("\\"); j++) {
      const next = lines[j].trim();
      line += `\n${isDockerfile && next.startsWith("#") ? "\\" : next}`;
    }
    const res = parseInstallCommand(line, filePath, i + 1, hasIgnoreComment(lines, i));
    deps.push(...addNew(res.deps));
    meta.push(...addNew(res.meta));
  }

  return { deps, meta };
}

/**
 * Parse unified git diff (`git diff -U0`) and extract only newly added packages/metadata.
 * For JSON/TOML/requirements/go.mod manifests, we pass the current file content plus the
 * set of added line numbers so JSON/TOML structure is preserved while only reporting additions!
 * @param {string} diffText
 * @param {(relPath: string) => string | null} readFile
 * @returns {{ result: ParseResult, scannedFiles: string[] }}
 */
export function parseDiffAdditions(diffText, readFile) {
  /** @type {Map<string, Set<number>>} */
  const addedLinesByFile = new Map();
  /** @type {Map<string, Array<{ line: number, text: string }>>} */
  const addedRawByFile = new Map();

  let currentFile = "";
  let newLine = 0;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentFile = "";
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (!currentFile) continue;

    if (line.startsWith("+") && !line.startsWith("+++")) {
      const text = line.slice(1);
      if (!addedLinesByFile.has(currentFile)) addedLinesByFile.set(currentFile, new Set());
      addedLinesByFile.get(currentFile)?.add(newLine);
      if (!addedRawByFile.has(currentFile)) addedRawByFile.set(currentFile, []);
      addedRawByFile.get(currentFile)?.push({ line: newLine, text });
      newLine += 1;
    } else if (!line.startsWith("-")) {
      newLine += 1;
    }
  }

  /** @type {ExtractedDep[]} */
  const deps = [];
  /** @type {ExtractedMeta[]} */
  const meta = [];
  /** @type {string[]} */
  const scannedFiles = [];

  for (const [file, lineSet] of addedLinesByFile.entries()) {
    scannedFiles.push(file);
    const full = readFile(file);
    if (full !== null) {
      const parsed = parseFileContent(file, full);
      for (const d of parsed.deps) {
        if (lineSet.has(d.line)) deps.push(d);
      }
      for (const m of parsed.meta) {
        if (lineSet.has(m.line)) meta.push(m);
      }
    } else {
      // Fallback for raw diff lines if file isn't readable
      for (const item of addedRawByFile.get(file) || []) {
        const cmdRes = parseInstallCommand(item.text.trim(), file, item.line, false);
        deps.push(...cmdRes.deps);
        meta.push(...cmdRes.meta);
      }
    }
  }

  return { result: { deps, meta }, scannedFiles };
}
