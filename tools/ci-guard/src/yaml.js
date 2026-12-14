// @ts-check

/**
 * @typedef {{
 *   kind: "scalar",
 *   value: string,
 *   raw: string,
 *   line: number,
 *   column: number,
 *   blockLines?: Array<{ line: number, column: number, text: string }>,
 * }} YamlScalar
 *
 * @typedef {{
 *   kind: "seq",
 *   items: YamlNode[],
 *   line: number,
 *   column: number,
 * }} YamlSeq
 *
 * @typedef {{
 *   key: string,
 *   keyLine: number,
 *   keyColumn: number,
 *   value: YamlNode,
 * }} YamlMapEntry
 *
 * @typedef {{
 *   kind: "map",
 *   entries: Map<string, YamlMapEntry>,
 *   line: number,
 *   column: number,
 * }} YamlMap
 *
 * @typedef {YamlScalar | YamlSeq | YamlMap} YamlNode
 */

/**
 * Strip an unquoted `# comment` from a line slice, respecting `'...'`, `"..."`, and `${{ ... }}`.
 * @param {string} text
 * @returns {{ code: string, comment: string }}
 */
export function splitInlineComment(text) {
  let inSingle = false;
  let inDouble = false;
  let exprDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inSingle) {
      if (c === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === '"') inDouble = false;
      continue;
    }
    if (text[i] === "$" && text[i + 1] === "{" && text[i + 2] === "{") {
      exprDepth += 1;
      i += 2;
      continue;
    }
    if (exprDepth > 0 && text[i] === "}" && text[i + 1] === "}") {
      exprDepth -= 1;
      i += 1;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      continue;
    }
    if (c === "#" && exprDepth === 0 && (i === 0 || /\s/.test(text[i - 1]))) {
      return {
        code: text.slice(0, i).trimEnd(),
        comment: text.slice(i + 1).trim(),
      };
    }
  }

  return { code: text.trimEnd(), comment: "" };
}

/**
 * Unquote a YAML scalar if wrapped in matching `'...'` or `"..."`.
 * @param {string} raw
 * @returns {string}
 */
export function unquoteScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s
      .slice(1, -1)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  return s;
}

/**
 * Find the first unquoted `:` that acts as a YAML mapping separator (`:` followed by space or end).
 * Ignores colons inside `'...'`, `"..."`, `[...]`, `{...}`, or `${{ ... }}`.
 * @param {string} text
 * @returns {number}
 */
function findMappingColon(text) {
  let inSingle = false;
  let inDouble = false;
  let exprDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inSingle) {
      if (c === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === '"') inDouble = false;
      continue;
    }
    if (c === "$" && text[i + 1] === "{" && text[i + 2] === "{") {
      exprDepth += 1;
      i += 2;
      continue;
    }
    if (exprDepth > 0 && c === "}" && text[i + 1] === "}") {
      exprDepth -= 1;
      i += 1;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      continue;
    }
    if (exprDepth > 0) continue;
    if (c === "[") {
      bracketDepth += 1;
      continue;
    }
    if (c === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
      continue;
    }
    if (c === "{") {
      braceDepth += 1;
      continue;
    }
    if (c === "}" && braceDepth > 0) {
      braceDepth -= 1;
      continue;
    }
    if (c === ":" && bracketDepth === 0 && braceDepth === 0) {
      const next = text[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        return i;
      }
    }
  }
  return -1;
}

/**
 * Split top-level comma-separated items inside a flow collection `[...]` or `{...}`.
 * @param {string} inner
 * @returns {string[]}
 */
function splitFlowItems(inner) {
  /** @type {string[]} */
  const items = [];
  let inSingle = false;
  let inDouble = false;
  let exprDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let start = 0;

  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (inSingle) {
      if (c === "'") {
        if (inner[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === '"') inDouble = false;
      continue;
    }
    if (c === "$" && inner[i + 1] === "{" && inner[i + 2] === "{") {
      exprDepth += 1;
      i += 2;
      continue;
    }
    if (exprDepth > 0 && c === "}" && inner[i + 1] === "}") {
      exprDepth -= 1;
      i += 1;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      continue;
    }
    if (exprDepth > 0) continue;
    if (c === "[") bracketDepth += 1;
    else if (c === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (c === "{") braceDepth += 1;
    else if (c === "}" && braceDepth > 0) braceDepth -= 1;
    else if (c === "," && bracketDepth === 0 && braceDepth === 0) {
      const part = inner.slice(start, i).trim();
      if (part) items.push(part);
      start = i + 1;
    }
  }

  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

/**
 * Parse a flow YAML value (`[...]`, `{...}`, or scalar).
 * @param {string} raw
 * @param {number} line
 * @param {number} column
 * @returns {YamlNode}
 */
function parseFlowValue(raw, line, column) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    const parts = inner ? splitFlowItems(inner) : [];
    return {
      kind: "seq",
      items: parts.map((p) => parseFlowValue(p, line, column)),
      line,
      column,
    };
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const inner = trimmed.slice(1, -1).trim();
    const parts = inner ? splitFlowItems(inner) : [];
    /** @type {Map<string, YamlMapEntry>} */
    const entries = new Map();
    for (const part of parts) {
      const colonIdx = findMappingColon(part);
      if (colonIdx > 0) {
        const key = unquoteScalar(part.slice(0, colonIdx));
        const valRaw = part.slice(colonIdx + 1).trim();
        entries.set(key, {
          key,
          keyLine: line,
          keyColumn: column,
          value: parseFlowValue(valRaw, line, column),
        });
      }
    }
    return { kind: "map", entries, line, column };
  }
  return {
    kind: "scalar",
    value: unquoteScalar(trimmed),
    raw: trimmed,
    line,
    column,
  };
}

/**
 * Parse inline suppression comment `# ci-guard-ignore [rule1, rule2]`.
 * @param {string} comment
 * @returns {Set<string> | "*" | null}
 */
export function parseIgnoreComment(comment) {
  const match = /\bci-guard-ignore\b(.*)$/i.exec(comment);
  if (!match) return null;
  const rest = match[1].trim();
  if (!rest) return "*";
  const ids = rest
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^ci\.[a-z0-9-]+$/i.test(s));
  return ids.length > 0 ? new Set(ids) : "*";
}

/**
 * @typedef {{
 *   line: number,
 *   indent: number,
 *   raw: string,
 *   code: string,
 *   trimmed: string,
 *   blank: boolean,
 *   commentOnly: boolean,
 * }} ParsedLine
 */

/**
 * Parse a GitHub Actions YAML document into a line-tracked AST + inline suppressions.
 * @param {string} content
 * @returns {{
 *   root: YamlMap,
 *   lines: string[],
 *   suppressions: Map<number, Set<string> | "*">,
 * }}
 */
export function parseWorkflowYaml(content) {
  const rawLines = content.replace(/\r\n/g, "\n").split("\n");
  /** @type {Map<number, Set<string> | "*">} */
  const suppressions = new Map();

  /** @type {ParsedLine[]} */
  const lines = rawLines.map((raw, idx) => {
    const lineNo = idx + 1;
    const indentMatch = /^( *)/.exec(raw);
    const indent = indentMatch ? indentMatch[1].length : 0;
    const { code, comment } = splitInlineComment(raw);
    if (comment) {
      const sup = parseIgnoreComment(comment);
      if (sup) {
        suppressions.set(lineNo, sup);
      }
    }
    const trimmed = code.trim();
    return {
      line: lineNo,
      indent,
      raw,
      code,
      trimmed,
      blank: raw.trim() === "",
      commentOnly: trimmed === "" && raw.trim() !== "",
    };
  });

  let cursor = 0;

  /**
   * Skip blank, comment-only, and YAML document separator lines.
   */
  function skipIgnorable() {
    while (cursor < lines.length) {
      const cur = lines[cursor];
      if (cur.blank || cur.commentOnly || cur.trimmed === "---" || cur.trimmed === "...") {
        cursor += 1;
        continue;
      }
      break;
    }
  }

  /**
   * Parse a YAML block scalar starting on the lines after `indicator`.
   * @param {string} indicator
   * @param {number} parentIndent
   * @param {number} startLine
   * @param {number} startCol
   * @returns {YamlScalar}
   */
  function parseBlockScalar(indicator, parentIndent, startLine, startCol) {
    const folded = indicator.startsWith(">");
    const chomp = indicator.includes("-") ? "strip" : indicator.includes("+") ? "keep" : "clip";
    const explicitIndentMatch = /(\d+)/.exec(indicator);
    let blockIndent = explicitIndentMatch ? parentIndent + Number(explicitIndentMatch[1]) : -1;

    /** @type {Array<{ line: number, column: number, text: string }>} */
    const collected = [];

    while (cursor < lines.length) {
      const cur = lines[cursor];
      if (cur.blank) {
        collected.push({ line: cur.line, column: 1, text: "" });
        cursor += 1;
        continue;
      }
      if (blockIndent === -1) {
        if (cur.indent <= parentIndent) break;
        blockIndent = cur.indent;
      } else if (cur.indent < blockIndent) {
        break;
      }
      const text = cur.raw.slice(blockIndent);
      collected.push({ line: cur.line, column: blockIndent + 1, text });
      cursor += 1;
    }

    // Trim trailing blank lines unless keep (`+`)
    if (chomp !== "keep") {
      while (collected.length > 0 && collected[collected.length - 1].text === "") {
        collected.pop();
      }
    }

    const joined = folded
      ? collected.map((l) => l.text).join(" ").replace(/\s+/g, " ").trim()
      : collected.map((l) => l.text).join("\n");

    return {
      kind: "scalar",
      value: joined,
      raw: indicator,
      line: startLine,
      column: startCol,
      blockLines: collected,
    };
  }

  /**
   * Collect multi-line flow collection if brackets/braces are unbalanced on a single line.
   * @param {string} initialCode
   * @param {number} lineNo
   * @param {number} column
   * @returns {YamlNode}
   */
  function parseFlowPossiblyMultiline(initialCode, lineNo, column) {
    let buf = initialCode.trim();
    while (!isFlowBalanced(buf) && cursor < lines.length) {
      const next = lines[cursor];
      cursor += 1;
      if (next.blank || next.commentOnly) continue;
      buf += " " + next.trimmed;
    }
    return parseFlowValue(buf, lineNo, column);
  }

  /**
   * Parse an indented mapping or sequence starting at `cursor`.
   * @param {number} minIndent
   * @returns {YamlNode}
   */
  function parseBlock(minIndent) {
    skipIgnorable();
    if (cursor >= lines.length) {
      return { kind: "map", entries: new Map(), line: 1, column: 1 };
    }
    const first = lines[cursor];
    if (first.indent < minIndent) {
      return { kind: "map", entries: new Map(), line: first.line, column: first.indent + 1 };
    }
    if (first.trimmed === "-" || first.trimmed.startsWith("- ")) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  /**
   * Parse a YAML sequence at `seqIndent`.
   * @param {number} seqIndent
   * @returns {YamlSeq}
   */
  function parseSequence(seqIndent) {
    const start = lines[cursor];
    /** @type {YamlNode[]} */
    const items = [];

    while (cursor < lines.length) {
      skipIgnorable();
      if (cursor >= lines.length) break;
      const cur = lines[cursor];
      if (cur.indent < seqIndent) break;
      if (cur.indent > seqIndent) break;
      if (cur.trimmed !== "-" && !cur.trimmed.startsWith("- ")) break;

      const itemLine = cur.line;
      const dashCol = cur.indent + 1;
      const afterDash = cur.trimmed.slice(1).trimStart();
      const afterDashIndent = cur.indent + 2;
      cursor += 1;

      if (!afterDash) {
        skipIgnorable();
        if (cursor < lines.length && lines[cursor].indent > seqIndent) {
          items.push(parseBlock(seqIndent + 1));
        } else {
          items.push({ kind: "scalar", value: "", raw: "", line: itemLine, column: dashCol });
        }
        continue;
      }

      const colonIdx = findMappingColon(afterDash);
      if (colonIdx > 0) {
        // Inline mapping starting on `- key: value` line
        const inlineMap = parseMappingStartingWithFirstEntry(
          afterDash,
          colonIdx,
          itemLine,
          cur.indent + cur.trimmed.indexOf(afterDash) + 1,
          afterDashIndent,
        );
        items.push(inlineMap);
      } else {
        const blockMatch = /^([|>][+-]?\d*|\d*[|>][+-]?)$/.exec(afterDash);
        if (blockMatch) {
          items.push(parseBlockScalar(blockMatch[1], seqIndent, itemLine, dashCol + 2));
        } else if (afterDash.startsWith("[") || afterDash.startsWith("{")) {
          items.push(parseFlowPossiblyMultiline(afterDash, itemLine, dashCol + 2));
        } else {
          items.push(parseFlowValue(afterDash, itemLine, dashCol + 2));
        }
      }
    }

    return { kind: "seq", items, line: start.line, column: start.indent + 1 };
  }

  /**
   * Parse a mapping where the first entry was already extracted from a `- key: val` line.
   * @param {string} firstLineCode
   * @param {number} colonIdx
   * @param {number} firstLineNo
   * @param {number} firstKeyCol
   * @param {number} expectedIndent
   * @returns {YamlMap}
   */
  function parseMappingStartingWithFirstEntry(
    firstLineCode,
    colonIdx,
    firstLineNo,
    firstKeyCol,
    expectedIndent,
  ) {
    /** @type {Map<string, YamlMapEntry>} */
    const entries = new Map();
    const firstKey = unquoteScalar(firstLineCode.slice(0, colonIdx));
    const firstValRaw = firstLineCode.slice(colonIdx + 1).trim();
    const firstVal = parseValueAfterColon(
      firstValRaw,
      expectedIndent,
      firstLineNo,
      firstKeyCol + colonIdx + 2,
    );
    entries.set(firstKey, {
      key: firstKey,
      keyLine: firstLineNo,
      keyColumn: firstKeyCol,
      value: firstVal,
    });

    skipIgnorable();
    if (cursor < lines.length && lines[cursor].indent >= expectedIndent) {
      const siblingIndent = lines[cursor].indent;
      const rest = parseMapping(siblingIndent);
      for (const [k, v] of rest.entries) {
        entries.set(k, v);
      }
    }

    return { kind: "map", entries, line: firstLineNo, column: firstKeyCol };
  }

  /**
   * Parse a YAML mapping at `mapIndent`.
   * @param {number} mapIndent
   * @returns {YamlMap}
   */
  function parseMapping(mapIndent) {
    const start = lines[cursor];
    /** @type {Map<string, YamlMapEntry>} */
    const entries = new Map();

    while (cursor < lines.length) {
      skipIgnorable();
      if (cursor >= lines.length) break;
      const cur = lines[cursor];
      if (cur.indent < mapIndent) break;
      if (cur.indent > mapIndent) {
        // Unexpected extra indent; advance safely to avoid infinite loop
        cursor += 1;
        continue;
      }
      if (cur.trimmed === "-" || cur.trimmed.startsWith("- ")) break;

      const colonIdx = findMappingColon(cur.trimmed);
      if (colonIdx <= 0) {
        cursor += 1;
        continue;
      }

      const key = unquoteScalar(cur.trimmed.slice(0, colonIdx));
      const valRaw = cur.trimmed.slice(colonIdx + 1).trim();
      const keyLine = cur.line;
      const keyCol = cur.indent + 1;
      const valCol = keyCol + colonIdx + 2;
      cursor += 1;

      const value = parseValueAfterColon(valRaw, mapIndent, keyLine, valCol);
      entries.set(key, { key, keyLine, keyColumn: keyCol, value });
    }

    return { kind: "map", entries, line: start.line, column: start.indent + 1 };
  }

  /**
   * Parse the value right after `key:` (same line or indented child block).
   * @param {string} valRaw
   * @param {number} keyIndent
   * @param {number} keyLine
   * @param {number} valCol
   * @returns {YamlNode}
   */
  function parseValueAfterColon(valRaw, keyIndent, keyLine, valCol) {
    if (!valRaw) {
      skipIgnorable();
      if (cursor >= lines.length) {
        return { kind: "scalar", value: "", raw: "", line: keyLine, column: valCol };
      }
      const next = lines[cursor];
      if (next.indent > keyIndent) {
        return parseBlock(keyIndent + 1);
      }
      if (next.indent === keyIndent && (next.trimmed === "-" || next.trimmed.startsWith("- "))) {
        return parseSequence(keyIndent);
      }
      return { kind: "scalar", value: "", raw: "", line: keyLine, column: valCol };
    }

    const blockMatch = /^([|>][+-]?\d*|\d*[|>][+-]?)$/.exec(valRaw);
    if (blockMatch) {
      return parseBlockScalar(blockMatch[1], keyIndent, keyLine, valCol);
    }

    if (valRaw.startsWith("[") || valRaw.startsWith("{")) {
      return parseFlowPossiblyMultiline(valRaw, keyLine, valCol);
    }

    // Handle multi-line plain scalar continuation (common in GitHub Actions `if:`)
    let combined = valRaw;
    const isQuoted =
      (valRaw.startsWith("'") && valRaw.endsWith("'")) ||
      (valRaw.startsWith('"') && valRaw.endsWith('"'));
    if (!isQuoted) {
      while (cursor < lines.length) {
        const next = lines[cursor];
        if (next.blank || next.commentOnly) break;
        if (next.indent <= keyIndent) break;
        if (findMappingColon(next.trimmed) > 0) break;
        if (next.trimmed === "-" || next.trimmed.startsWith("- ")) break;
        combined += " " + next.trimmed;
        cursor += 1;
      }
    }

    return parseFlowValue(combined, keyLine, valCol);
  }

  const parsed = parseBlock(0);
  const root =
    parsed.kind === "map"
      ? parsed
      : { kind: /** @type {"map"} */ ("map"), entries: new Map(), line: 1, column: 1 };

  return { root, lines: rawLines, suppressions };
}

/**
 * Check whether brackets/braces in a flow expression are balanced.
 * @param {string} text
 * @returns {boolean}
 */
function isFlowBalanced(text) {
  let inSingle = false;
  let inDouble = false;
  let exprDepth = 0;
  let brackets = 0;
  let braces = 0;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inSingle) {
      if (c === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === '"') inDouble = false;
      continue;
    }
    if (c === "$" && text[i + 1] === "{" && text[i + 2] === "{") {
      exprDepth += 1;
      i += 2;
      continue;
    }
    if (exprDepth > 0 && c === "}" && text[i + 1] === "}") {
      exprDepth -= 1;
      i += 1;
      continue;
    }
    if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (exprDepth === 0) {
      if (c === "[") brackets += 1;
      else if (c === "]" && brackets > 0) brackets -= 1;
      else if (c === "{") braces += 1;
      else if (c === "}" && braces > 0) braces -= 1;
    }
  }
  return brackets === 0 && braces === 0 && !inSingle && !inDouble;
}

/**
 * Helper to get a map entry's value node.
 * @param {YamlNode | undefined} node
 * @param {string} key
 * @returns {YamlMapEntry | undefined}
 */
export function getEntry(node, key) {
  if (!node || node.kind !== "map") return undefined;
  return node.entries.get(key);
}

/**
 * Helper to get a scalar string value if node is a scalar.
 * @param {YamlNode | undefined} node
 * @returns {string | undefined}
 */
export function asScalar(node) {
  return node && node.kind === "scalar" ? node.value : undefined;
}
