// @ts-check

/**
 * Check whether a regex pattern contains catastrophic backtracking (ReDoS) hazards
 * such as nested unbounded quantifiers `(a+)+`, `(.*)*`, `(\w+\s*)+`, or
 * overlapping quantified alternations `(a|a)+`.
 *
 * Uses a lightweight structural group parser so character classes `[...]` and
 * escaped literals `\+` do not trigger false positives.
 *
 * @param {string} pattern
 * @returns {{ vulnerable: boolean, reason: string | null }}
 */
export function analyzeRegexSafety(pattern) {
  if (!pattern || pattern.length < 4) {
    return { vulnerable: false, reason: null };
  }

  let pos = 0;
  const len = pattern.length;

  /**
   * Read a quantifier starting at `pos` if present.
   * @returns {{ repeatable: boolean, unbounded: boolean, raw: string } | null}
   */
  function readQuantifier() {
    if (pos >= len) return null;
    const ch = pattern[pos];
    if (ch === "*" || ch === "+") {
      let raw = ch;
      pos++;
      if (pos < len && (pattern[pos] === "?" || pattern[pos] === "+")) {
        raw += pattern[pos];
        pos++;
      }
      return { repeatable: true, unbounded: true, raw };
    }
    if (ch === "?") {
      let raw = ch;
      pos++;
      if (pos < len && (pattern[pos] === "?" || pattern[pos] === "+")) {
        raw += pattern[pos];
        pos++;
      }
      return { repeatable: false, unbounded: false, raw };
    }
    if (ch === "{") {
      const rest = pattern.slice(pos);
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
      if (m) {
        const min = Number(m[1]);
        const hasComma = m[2] !== undefined;
        const maxStr = m[2];
        const max = !hasComma ? min : maxStr === "" ? Infinity : Number(maxStr);
        pos += m[0].length;
        let raw = m[0];
        if (pos < len && (pattern[pos] === "?" || pattern[pos] === "+")) {
          raw += pattern[pos];
          pos++;
        }
        return {
          repeatable: max >= 2,
          unbounded: max === Infinity || max >= 5,
          raw,
        };
      }
    }
    return null;
  }

  /** Skip a `[...]` character class starting after `[`. */
  function skipCharClass() {
    if (pos < len && pattern[pos] === "^") pos++;
    if (pos < len && pattern[pos] === "]") pos++;
    while (pos < len) {
      const c = pattern[pos];
      if (c === "\\") {
        pos += 2;
        continue;
      }
      if (c === "]") {
        pos++;
        return;
      }
      pos++;
    }
  }

  /**
   * Parse a group/sequence until `)` or end of string.
   * Returns summary flags of what the group contains.
   * @param {boolean} isTopLevel
   * @returns {{
   *   hasRepeatableQuantifier: boolean,
   *   hasUnboundedQuantifier: boolean,
   *   hasOverlappingBranch: boolean,
   *   reason: string | null,
   *   altBranches: string[],
   * }}
   */
  function parseGroup(isTopLevel) {
    /** @type {string[]} */
    const altBranches = [];
    let branchStart = pos;
    let hasRepeatableQuantifier = false;
    let hasUnboundedQuantifier = false;
    let branchHasUnbounded = false;
    let branchAtoms = 0;
    let nestedReason = /** @type {string | null} */ (null);
    let hasOverlappingBranch = false;

    while (pos < len) {
      const ch = pattern[pos];
      if (!isTopLevel && ch === ")") {
        altBranches.push(pattern.slice(branchStart, pos));
        pos++;
        break;
      }
      if (ch === "|") {
        altBranches.push(pattern.slice(branchStart, pos));
        pos++;
        branchStart = pos;
        branchHasUnbounded = false;
        branchAtoms = 0;
        continue;
      }

      let atomHasInnerRepeatable = false;
      let atomHasInnerUnbounded = false;
      let atomText = "";

      if (ch === "\\") {
        atomText = pattern.slice(pos, pos + 2);
        pos += 2;
        branchAtoms++;
      } else if (ch === "[") {
        const start = pos;
        pos++;
        skipCharClass();
        atomText = pattern.slice(start, pos);
        branchAtoms++;
      } else if (ch === "(") {
        const start = pos;
        pos++;
        // Check for non-capturing / lookaround prefixes
        let isLookaround = false;
        if (pattern[pos] === "?") {
          if (
            pattern[pos + 1] === "=" ||
            pattern[pos + 1] === "!" ||
            (pattern[pos + 1] === "<" &&
              (pattern[pos + 2] === "=" || pattern[pos + 2] === "!"))
          ) {
            isLookaround = true;
          }
          if (pattern[pos + 1] === ":" || pattern[pos + 1] === "=" || pattern[pos + 1] === "!") {
            pos += 2;
          } else if (pattern[pos + 1] === "<") {
            const closeAngle = pattern.indexOf(">", pos + 2);
            if (closeAngle !== -1) pos = closeAngle + 1;
            else pos += 2;
          } else {
            pos++;
          }
        }
        const sub = parseGroup(false);
        atomText = pattern.slice(start, pos);
        if (sub.reason && !nestedReason) {
          nestedReason = sub.reason;
        }
        if (!isLookaround) {
          atomHasInnerRepeatable = sub.hasRepeatableQuantifier;
          atomHasInnerUnbounded = sub.hasUnboundedQuantifier;
          if (sub.hasOverlappingBranch) hasOverlappingBranch = true;
          branchAtoms++;
        }
      } else if (ch === "^" || ch === "$") {
        pos++;
        continue;
      } else {
        atomText = ch;
        pos++;
        branchAtoms++;
      }

      const q = readQuantifier();
      if (q) {
        if (q.repeatable) {
          hasRepeatableQuantifier = true;
        }
        if (q.unbounded) {
          hasUnboundedQuantifier = true;
          branchHasUnbounded = true;
        }
        // Check if this atom was a group with an inner quantifier and has an outer repeatable quantifier!
        if (
          q.repeatable &&
          (atomHasInnerUnbounded || (q.unbounded && atomHasInnerRepeatable)) &&
          !isUnambiguousRepeat(atomText)
        ) {
          if (!nestedReason) {
            nestedReason = `nested quantifier "${atomText}${q.raw}" can cause exponential backtracking`;
          }
        }
        // Check overlapping alternation inside a quantified group like (a|a)+ or (\w|\d)+
        if (q.repeatable && atomText.startsWith("(") && hasTrivialOverlap(atomText)) {
          if (!nestedReason) {
            nestedReason = `overlapping alternation "${atomText}${q.raw}" inside quantified group`;
          }
        }
      } else {
        if (atomHasInnerRepeatable) hasRepeatableQuantifier = true;
        if (atomHasInnerUnbounded) hasUnboundedQuantifier = true;
      }

      void branchHasUnbounded;
      void branchAtoms;
    }

    if (isTopLevel && altBranches.length === 0) {
      altBranches.push(pattern.slice(branchStart, pos));
    }

    if (altBranches.length >= 2) {
      const cleaned = altBranches.map((b) => b.trim()).filter(Boolean);
      const unique = new Set(cleaned);
      if (unique.size < cleaned.length) {
        hasOverlappingBranch = true;
      }
    }

    return {
      hasRepeatableQuantifier,
      hasUnboundedQuantifier,
      hasOverlappingBranch,
      reason: nestedReason,
      altBranches,
    };
  }

  const res = parseGroup(true);
  if (res.reason) {
    return { vulnerable: true, reason: res.reason };
  }
  return { vulnerable: false, reason: null };
}

/**
 * Detect simple overlapping alternations inside a parenthesized group `(x|y)`.
 * @param {string} groupRaw
 * @returns {boolean}
 */
function hasTrivialOverlap(groupRaw) {
  let inner = groupRaw.slice(1, -1);
  if (inner.startsWith("?:")) inner = inner.slice(2);
  // Only split top-level `|` inside this group
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "]" && inClass) inClass = false;
    else if (!inClass) {
      if (c === "(") depth++;
      else if (c === ")") depth = Math.max(0, depth - 1);
      else if (c === "|" && depth === 0) {
        parts.push(inner.slice(start, i));
        start = i + 1;
      }
    }
  }
  parts.push(inner.slice(start));
  if (parts.length < 2) return false;

  // Identical branches or prefix-overlapping simple branches like (a|ab)+ or (\w|\d)+
  const seen = new Set();
  for (const p of parts) {
    if (!p) continue;
    if (seen.has(p)) return true;
    seen.add(p);
  }
  for (let i = 0; i < parts.length; i++) {
    for (let j = i + 1; j < parts.length; j++) {
      const a = parts[i];
      const b = parts[j];
      if (!a || !b) continue;
      if (
        (/^[a-zA-Z0-9_]+$/.test(a) && /^[a-zA-Z0-9_]+$/.test(b)) &&
        (a.startsWith(b) || b.startsWith(a))
      ) {
        return true;
      }
      if ((a === "\\w" && b === "\\d") || (a === "\\d" && b === "\\w")) {
        return true;
      }
      if (a === "." || b === ".") {
        return true;
      }
    }
  }
  return false;
}

/**
 * True when repeating this group can only match a string in one way, so it cannot backtrack
 * exponentially: `(?:\d{3})+`, `(?:\.[a-z-]+)+`, `(?:[A-Z]+ )*`. Every atom of variable length
 * must share no character with whatever can follow it, including the start of the next round.
 * Anything this cannot read (nested quantifiers, backreferences) counts as ambiguous.
 * @param {string} groupRaw
 * @returns {boolean}
 */
function isUnambiguousRepeat(groupRaw) {
  const inner = groupRaw.slice(1, -1).replace(/^\?(?::|<[A-Za-z_]\w*>)/, "");
  const atomRe = /(\[(?:\\.|[^\]\\])*\]|\((?:\?:)?[^()[\]{}*+?.^$]*\)|\\[^bBkpPux1-9]|[^\\()[\]{}*+?|^$])(\*|\+|\?|\{\d+(?:,\d*)?\})?\??/y;
  /** @type {Array<{ chars: Set<string>, variable: boolean, nullable: boolean }>} */
  const atoms = [];
  while (atomRe.lastIndex < inner.length) {
    const m = atomRe.exec(inner);
    if (!m) return false;
    const [, atom, q = ""] = m;
    const exact = /^\{(\d+)\}$/.exec(q);
    const chars = atomChars(atom);
    if (!chars) return false;
    atoms.push({
      chars,
      variable: q !== "" && !exact,
      nullable: q === "*" || q === "?" || /^\{0[,}]/.test(q),
    });
  }
  if (atoms.length === 0 || atoms.every((a) => a.nullable)) return false;
  return atoms.every((a, i) => {
    if (!a.variable) return true;
    for (let step = 1; step <= atoms.length; step++) {
      const next = atoms[(i + step) % atoms.length];
      for (const c of a.chars) if (next.chars.has(c)) return false;
      if (!next.nullable) return true;
    }
    return false;
  });
}

/**
 * Characters an atom can contain, over ASCII plus one letter outside it.
 * @param {string} atom
 * @returns {Set<string> | null}
 */
function atomChars(atom) {
  if (atom.startsWith("(")) {
    const body = atom.slice(1, -1).replace(/^\?:/, "");
    // Words that start alike could be split in two ways; leave those to the overlap check.
    if (body.includes("\\")) return null;
    return new Set(body.replace(/\|/g, ""));
  }
  /** @type {RegExp} */
  let re;
  try {
    re = new RegExp(`^(?:${atom})$`, "s");
  } catch {
    return null;
  }
  const set = new Set();
  for (let i = 0; i < 128; i++) if (re.test(String.fromCharCode(i))) set.add(String.fromCharCode(i));
  if (re.test("\u00e9")) set.add("\u00e9");
  return set;
}
