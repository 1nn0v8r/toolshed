// @ts-check
import fs from "node:fs";
import path from "node:path";
import { collectSourceFiles, getDiffFocus, isTestFile, toPosix } from "./git.js";
import { extractSymbols, findEnclosingSymbol } from "./symbols.js";
import { tokenizeSource } from "./tokenizer.js";

/**
 * @typedef {import("./config.js").DupCheckConfig} DupCheckConfig
 * @typedef {import("./tokenizer.js").Token} Token
 * @typedef {import("./symbols.js").SymbolSpan} SymbolSpan
 *
 * @typedef {{
 *   file: string,
 *   startLine: number,
 *   endLine: number,
 *   symbol: string | null,
 *   isTest: boolean,
 * }} CloneLocation
 *
 * @typedef {{
 *   id: string,
 *   ruleId: "DUP001" | "DUP002" | "DUP003",
 *   severity: "error" | "warn",
 *   kind: "exact" | "structural" | "near-function",
 *   similarityPct: number,
 *   exactSimilarityPct: number,
 *   lines: number,
 *   tokens: number,
 *   approxContextTokens: number,
 *   a: CloneLocation,
 *   b: CloneLocation,
 *   snippet: string,
 *   fix: string,
 * }} CloneFinding
 *
 * @typedef {{
 *   file: string,
 *   duplicatedLines: number,
 *   totalLines: number,
 *   duplicationPct: number,
 *   cloneCount: number,
 * }} HotspotEntry
 *
 * @typedef {{
 *   modeLabel: string,
 *   scannedFiles: number,
 *   ignoredFiles: number,
 *   skippedLarge: string[],
 *   skippedGenerated: number,
 *   totalLines: number,
 *   totalTokens: number,
 *   duplicatedLines: number,
 *   duplicationPct: number,
 *   wastedContextTokens: number,
 *   clones: CloneFinding[],
 *   hotspots: HotspotEntry[],
 * }} DetectionReport
 */

const MOD = (1n << 61n) - 1n;
const BASE = 1315423911n;
const MAX_BUCKET_SIZE = 64;

/** @type {Map<string, bigint>} */
const HASH_CACHE = new Map();

/**
 * Deterministic 60-bit integer ID for a token string.
 * @param {string} s
 * @returns {bigint}
 */
function tokenId(s) {
  const cached = HASH_CACHE.get(s);
  if (cached !== undefined) return cached;
  let h = 2166136261n;
  for (let i = 0; i < s.length; i++) {
    h ^= BigInt(s.charCodeAt(i));
    h = (h * 16777619n) & ((1n << 60n) - 1n);
  }
  const val = (h % (MOD - 1n)) + 1n;
  if (HASH_CACHE.size < 50000) HASH_CACHE.set(s, val);
  return val;
}

/**
 * Compute `(BASE^(k-1)) mod MOD`.
 * @param {number} k
 * @returns {bigint}
 */
function computeHighPower(k) {
  let pow = 1n;
  for (let i = 0; i < k - 1; i++) {
    pow = (pow * BASE) % MOD;
  }
  return pow;
}

/**
 * Check token key equality according to mode.
 * @param {Token} a
 * @param {Token} b
 * @param {"exact" | "structural"} mode
 * @returns {boolean}
 */
function tokensEqual(a, b, mode) {
  if (a.ignored || b.ignored) return false;
  return mode === "exact" ? a.exact === b.exact : a.norm === b.norm;
}

/**
 * Ensure matched token span has meaningful syntactic diversity (avoids trivial data lists).
 * @param {Token[]} tokens
 * @param {number} start
 * @param {number} length
 * @returns {boolean}
 */
function hasEnoughDiversity(tokens, start, length) {
  /** @type {Set<string>} */
  const uniqueExact = new Set();
  let logicTokens = 0;
  for (let i = start; i < start + length; i++) {
    const t = tokens[i];
    uniqueExact.add(t.exact);
    if (t.kind === "kw" || t.kind === "op") {
      logicTokens += 1;
    }
  }
  const minUnique = Math.min(10, Math.max(4, Math.floor(length * 0.14)));
  const minLogic = Math.max(4, Math.floor(length * 0.12));
  return uniqueExact.size >= minUnique && logicTokens >= minLogic;
}

/**
 * Check if a candidate location overlaps the active diff focus.
 * @param {string} file
 * @param {number} startLine
 * @param {number} endLine
 * @param {Map<string, Array<[number, number]> | null>} fileRanges
 * @returns {boolean}
 */
function overlapsFocus(file, startLine, endLine, fileRanges) {
  if (!fileRanges.has(file)) return false;
  const ranges = fileRanges.get(file);
  if (!ranges) return true;
  for (const [rStart, rEnd] of ranges) {
    if (startLine <= rEnd && endLine >= rStart) return true;
  }
  return false;
}

/**
 * Build a concise 3-line snippet preview for a clone span.
 * @param {string[]} lines
 * @param {number} startLine
 * @param {number} endLine
 * @returns {string}
 */
function buildSnippet(lines, startLine, endLine) {
  const out = [];
  const limit = Math.min(endLine, startLine + 2);
  for (let ln = startLine; ln <= limit; ln++) {
    const raw = (lines[ln - 1] ?? "").trimEnd();
    if (raw.trim()) out.push(raw.slice(0, 110));
  }
  return out.join(" | ");
}

/**
 * Compute approximate context tokens for a line range (~4 chars/token).
 * @param {string[]} lines
 * @param {number} startLine
 * @param {number} endLine
 * @returns {number}
 */
function approxTokensInLines(lines, startLine, endLine) {
  let chars = 0;
  for (let ln = startLine; ln <= endLine; ln++) {
    chars += (lines[ln - 1] ?? "").length + 1;
  }
  return Math.max(1, Math.round(chars / 4));
}

/**
 * Check if two spans are mostly covered by an already-accepted span pair.
 * @param {{ fileA: string, startA: number, endA: number, fileB: string, startB: number, endB: number }} cand
 * @param {Array<{ fileA: string, startA: number, endA: number, fileB: string, startB: number, endB: number }>} accepted
 * @returns {boolean}
 */
function isSubsumed(cand, accepted) {
  for (const ex of accepted) {
    const sameOrder = ex.fileA === cand.fileA && ex.fileB === cand.fileB;
    const swapped = ex.fileA === cand.fileB && ex.fileB === cand.fileA;
    if (!sameOrder && !swapped) continue;

    const exAStart = sameOrder ? ex.startA : ex.startB;
    const exAEnd = sameOrder ? ex.endA : ex.endB;
    const exBStart = sameOrder ? ex.startB : ex.startA;
    const exBEnd = sameOrder ? ex.endB : ex.endA;

    const ovA = Math.max(0, Math.min(cand.endA, exAEnd) - Math.max(cand.startA, exAStart) + 1);
    const ovB = Math.max(0, Math.min(cand.endB, exBEnd) - Math.max(cand.startB, exBStart) + 1);
    const lenA = cand.endA - cand.startA + 1;
    const lenB = cand.endB - cand.startB + 1;

    if (ovA >= lenA * 0.7 && ovB >= lenB * 0.7) {
      return true;
    }
  }
  return false;
}

/**
 * Compute multiset 4-gram Jaccard similarity percentage between two token arrays.
 * @param {string[]} normsA
 * @param {string[]} normsB
 * @returns {number}
 */
function ngramJaccardPct(normsA, normsB) {
  const N = 4;
  if (normsA.length < N || normsB.length < N) return 0;

  /** @type {Map<string, number>} */
  const mapA = new Map();
  for (let i = 0; i <= normsA.length - N; i++) {
    const key = `${normsA[i]}\0${normsA[i + 1]}\0${normsA[i + 2]}\0${normsA[i + 3]}`;
    mapA.set(key, (mapA.get(key) ?? 0) + 1);
  }

  /** @type {Map<string, number>} */
  const mapB = new Map();
  for (let i = 0; i <= normsB.length - N; i++) {
    const key = `${normsB[i]}\0${normsB[i + 1]}\0${normsB[i + 2]}\0${normsB[i + 3]}`;
    mapB.set(key, (mapB.get(key) ?? 0) + 1);
  }

  let intersection = 0;
  for (const [k, countA] of mapA) {
    const countB = mapB.get(k);
    if (countB) intersection += Math.min(countA, countB);
  }

  const totalA = normsA.length - N + 1;
  const totalB = normsB.length - N + 1;
  const union = totalA + totalB - intersection;
  if (union <= 0) return 0;
  return Math.round((intersection / union) * 100);
}

/**
 * Scan repository (or diff focus) for exact, structural, and near-clone duplication.
 * @param {string} cwd
 * @param {DupCheckConfig} config
 * @param {{
 *   targets?: string[],
 *   staged?: boolean,
 *   changed?: boolean,
 *   base?: string | null,
 * }} [opts]
 * @returns {DetectionReport}
 */
export function detectDuplicates(cwd, config, opts = {}) {
  const diffFocus = getDiffFocus(cwd, {
    staged: opts.staged,
    changed: opts.changed,
    base: opts.base,
  });

  // Note: when diffFocus is active, we still index the entire repo so new code
  // is checked against all existing utilities across the codebase.
  const { files, skippedLarge } = collectSourceFiles(cwd, {
    targets: diffFocus.active ? [] : opts.targets,
    ignoreFiles: config.ignoreFiles,
    ignoreTests: config.ignoreTests,
    maxFileSizeKB: config.maxFileSizeKB,
  });

  /**
   * @type {Array<{
   *   rel: string,
   *   isTest: boolean,
   *   lang: string,
   *   lineCount: number,
   *   tokens: Token[],
   *   lines: string[],
   *   symbols: SymbolSpan[],
   *   totalApproxTokens: number,
   * }>}
   */
  const parsedFiles = [];
  let ignoredFiles = 0;
  let skippedGenerated = 0;
  let totalLines = 0;
  let totalTokens = 0;

  for (const rel of files) {
    const abs = path.resolve(cwd, rel);
    let raw;
    try {
      raw = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    if (looksGenerated(raw)) {
      skippedGenerated += 1;
      continue;
    }
    const tok = tokenizeSource(raw, rel, { ignoreImports: config.ignoreImports });
    if (tok.ignoredFile) {
      ignoredFiles += 1;
      continue;
    }
    const symbols = extractSymbols(raw, rel);
    const approx = Math.max(1, Math.round(raw.length / 4));
    totalLines += tok.lineCount;
    totalTokens += approx;
    parsedFiles.push({
      rel: toPosix(rel),
      isTest: isTestFile(rel),
      lang: tok.lang,
      lineCount: tok.lineCount,
      tokens: tok.tokens,
      lines: tok.lines,
      symbols,
      totalApproxTokens: approx,
    });
  }

  const ignoreRuleSet = new Set(config.ignoreRules);
  const minTokens = config.minTokens;
  const minLines = config.minLines;
  const mode = config.mode;
  const highPow = computeHighPower(minTokens);

  /** @type {Map<bigint, Array<{ fileIdx: number, startTok: number }>>} */
  const buckets = new Map();

  // Pass 1: Index all rolling hash windows of length `minTokens`
  for (let fIdx = 0; fIdx < parsedFiles.length; fIdx++) {
    const pf = parsedFiles[fIdx];
    const toks = pf.tokens;
    if (toks.length < minTokens) continue;

    let runStart = 0;
    while (runStart < toks.length) {
      // Skip ignored tokens
      while (runStart < toks.length && toks[runStart].ignored) runStart += 1;
      let runEnd = runStart;
      while (runEnd < toks.length && !toks[runEnd].ignored) runEnd += 1;

      if (runEnd - runStart >= minTokens) {
        let h = 0n;
        for (let k = runStart; k < runStart + minTokens; k++) {
          const val = tokenId(mode === "exact" ? toks[k].exact : toks[k].norm);
          h = (h * BASE + val) % MOD;
        }
        pushBucket(buckets, h, { fileIdx: fIdx, startTok: runStart });

        for (let pos = runStart + 1; pos <= runEnd - minTokens; pos++) {
          const outVal = tokenId(
            mode === "exact" ? toks[pos - 1].exact : toks[pos - 1].norm,
          );
          const inVal = tokenId(
            mode === "exact"
              ? toks[pos + minTokens - 1].exact
              : toks[pos + minTokens - 1].norm,
          );
          h = (h - ((outVal * highPow) % MOD) + MOD) % MOD;
          h = (h * BASE + inVal) % MOD;
          pushBucket(buckets, h, { fileIdx: fIdx, startTok: pos });
        }
      }
      runStart = runEnd + 1;
    }
  }

  /**
   * @typedef {{
   *   fileIdxA: number,
   *   fileIdxB: number,
   *   tokStartA: number,
   *   tokEndA: number,
   *   tokStartB: number,
   *   tokEndB: number,
   *   startLineA: number,
   *   endLineA: number,
   *   startLineB: number,
   *   endLineB: number,
   *   matchedTokens: number,
   *   exactMatches: number,
   * }} RawMatch
   */

  /** @type {RawMatch[]} */
  const rawMatches = [];
  /** @type {Set<string>} */
  const visitedSeeds = new Set();

  // Pass 2: Expand maximal clone spans from matching windows
  for (const occs of buckets.values()) {
    if (occs.length < 2) continue;

    for (let i = 0; i < occs.length; i++) {
      const a = occs[i];
      const pfA = parsedFiles[a.fileIdx];

      for (let j = i + 1; j < occs.length; j++) {
        const b = occs[j];
        const pfB = parsedFiles[b.fileIdx];

        // Avoid comparing incompatible languages unless both are JS/TS
        if (pfA.lang !== pfB.lang) continue;

        // Prevent overlapping self-clones in the same file
        if (a.fileIdx === b.fileIdx && b.startTok < a.startTok + minTokens) continue;

        // Left-extension check: if previous token also matches, a leftward seed owns this span
        if (
          a.startTok > 0 &&
          b.startTok > 0 &&
          tokensEqual(pfA.tokens[a.startTok - 1], pfB.tokens[b.startTok - 1], mode)
        ) {
          continue;
        }

        const seedKey = `${a.fileIdx}:${a.startTok}|${b.fileIdx}:${b.startTok}`;
        if (visitedSeeds.has(seedKey)) continue;
        visitedSeeds.add(seedKey);

        // Verify initial window matches token-by-token and extend right maximally
        let matched = 0;
        let exactMatches = 0;
        const maxLen = Math.min(pfA.tokens.length - a.startTok, pfB.tokens.length - b.startTok);
        while (matched < maxLen) {
          const ta = pfA.tokens[a.startTok + matched];
          const tb = pfB.tokens[b.startTok + matched];
          // Prevent crossing into other copy in same-file clones
          if (a.fileIdx === b.fileIdx && a.startTok + matched >= b.startTok) break;
          if (!tokensEqual(ta, tb, mode)) break;
          if (ta.exact === tb.exact) exactMatches += 1;
          matched += 1;
        }

        if (matched < minTokens) continue;
        if (!hasEnoughDiversity(pfA.tokens, a.startTok, matched)) continue;

        const startLineA = pfA.tokens[a.startTok].line;
        const endLineA = pfA.tokens[a.startTok + matched - 1].line;
        const startLineB = pfB.tokens[b.startTok].line;
        const endLineB = pfB.tokens[b.startTok + matched - 1].line;
        const linesA = endLineA - startLineA + 1;
        const linesB = endLineB - startLineB + 1;

        if (Math.min(linesA, linesB) < minLines) continue;

        rawMatches.push({
          fileIdxA: a.fileIdx,
          fileIdxB: b.fileIdx,
          tokStartA: a.startTok,
          tokEndA: a.startTok + matched - 1,
          tokStartB: b.startTok,
          tokEndB: b.startTok + matched - 1,
          startLineA,
          endLineA,
          startLineB,
          endLineB,
          matchedTokens: matched,
          exactMatches,
        });
      }
    }
  }

  // Sort largest clones first and deduplicate subsumed spans
  rawMatches.sort((x, y) => y.matchedTokens - x.matchedTokens);

  /** @type {Array<{ fileA: string, startA: number, endA: number, fileB: string, startB: number, endB: number }>} */
  const acceptedSpans = [];
  /** @type {CloneFinding[]} */
  const clones = [];
  let seq = 1;

  for (const m of rawMatches) {
    const pfA = parsedFiles[m.fileIdxA];
    const pfB = parsedFiles[m.fileIdxB];

    if (diffFocus.active) {
      const hitA = overlapsFocus(pfA.rel, m.startLineA, m.endLineA, diffFocus.fileRanges);
      const hitB = overlapsFocus(pfB.rel, m.startLineB, m.endLineB, diffFocus.fileRanges);
      if (!hitA && !hitB) continue;
    }

    const spanKey = {
      fileA: pfA.rel,
      startA: m.startLineA,
      endA: m.endLineA,
      fileB: pfB.rel,
      startB: m.startLineB,
      endB: m.endLineB,
    };
    if (isSubsumed(spanKey, acceptedSpans)) continue;

    const exactPct = Math.round((m.exactMatches / m.matchedTokens) * 100);
    const ruleId = exactPct === 100 ? "DUP001" : "DUP002";
    if (ignoreRuleSet.has(ruleId)) continue;

    acceptedSpans.push(spanKey);

    const linesCount = Math.min(m.endLineA - m.startLineA + 1, m.endLineB - m.startLineB + 1);
    const symA = findEnclosingSymbol(pfA.symbols, m.startLineA, m.endLineA);
    const symB = findEnclosingSymbol(pfB.symbols, m.startLineB, m.endLineB);
    const severity =
      (ruleId === "DUP001" && (linesCount >= 12 || m.matchedTokens >= 100)) ||
      (ruleId === "DUP002" && (linesCount >= 15 || m.matchedTokens >= 120))
        ? "error"
        : "warn";

    const approxCtx = approxTokensInLines(pfA.lines, m.startLineA, m.endLineA);
    const targetLabel = symB ? `${symB} in ${pfB.rel}` : `${pfB.rel}:${m.startLineB}`;

    clones.push({
      id: `CLONE-${String(seq++).padStart(3, "0")}`,
      ruleId,
      severity,
      kind: ruleId === "DUP001" ? "exact" : "structural",
      similarityPct: 100,
      exactSimilarityPct: exactPct,
      lines: linesCount,
      tokens: m.matchedTokens,
      approxContextTokens: approxCtx,
      a: {
        file: pfA.rel,
        startLine: m.startLineA,
        endLine: m.endLineA,
        symbol: symA,
        isTest: pfA.isTest,
      },
      b: {
        file: pfB.rel,
        startLine: m.startLineB,
        endLine: m.endLineB,
        symbol: symB,
        isTest: pfB.isTest,
      },
      snippet: buildSnippet(pfA.lines, m.startLineA, m.endLineA),
      fix:
        pfA.rel === pfB.rel
          ? `Extract a shared helper in ${pfA.rel} instead of repeating this block.`
          : `Reuse ${targetLabel} or extract a shared helper module.`,
    });
  }

  // Pass 3: Near-clone function detection (DUP003)
  const nearEnabled = config.near !== null ? config.near : diffFocus.active;
  if (nearEnabled && !ignoreRuleSet.has("DUP003")) {
    /**
     * @type {Array<{
     *   fileIdx: number,
     *   rel: string,
     *   isTest: boolean,
     *   lang: string,
     *   sym: SymbolSpan,
     *   norms: string[],
     *   exacts: string[],
     *   tokenCount: number,
     * }>}
     */
    const fnEntries = [];

    for (let fIdx = 0; fIdx < parsedFiles.length; fIdx++) {
      const pf = parsedFiles[fIdx];
      for (const sym of pf.symbols) {
        if (sym.endLine - sym.startLine + 1 < minLines) continue;
        const fnTokens = pf.tokens.filter(
          (t) => !t.ignored && t.line >= sym.startLine && t.line <= sym.endLine,
        );
        if (fnTokens.length < minTokens) continue;
        if (!hasEnoughDiversity(fnTokens, 0, fnTokens.length)) continue;
        fnEntries.push({
          fileIdx: fIdx,
          rel: pf.rel,
          isTest: pf.isTest,
          lang: pf.lang,
          sym,
          norms: fnTokens.map((t) => t.norm),
          exacts: fnTokens.map((t) => t.exact),
          tokenCount: fnTokens.length,
        });
      }
    }

    for (let i = 0; i < fnEntries.length; i++) {
      const fnA = fnEntries[i];
      const focusA = diffFocus.active
        ? overlapsFocus(fnA.rel, fnA.sym.startLine, fnA.sym.endLine, diffFocus.fileRanges)
        : true;

      for (let j = i + 1; j < fnEntries.length; j++) {
        const fnB = fnEntries[j];
        if (fnA.lang !== fnB.lang) continue;

        if (diffFocus.active) {
          const focusB = overlapsFocus(
            fnB.rel,
            fnB.sym.startLine,
            fnB.sym.endLine,
            diffFocus.fileRanges,
          );
          if (!focusA && !focusB) continue;
        }

        const ratio =
          Math.min(fnA.tokenCount, fnB.tokenCount) /
          Math.max(fnA.tokenCount, fnB.tokenCount);
        if (ratio * 100 < config.threshold) continue;

        const candSpan = {
          fileA: fnA.rel,
          startA: fnA.sym.startLine,
          endA: fnA.sym.endLine,
          fileB: fnB.rel,
          startB: fnB.sym.startLine,
          endB: fnB.sym.endLine,
        };
        if (isSubsumed(candSpan, acceptedSpans)) continue;

        const simPct = ngramJaccardPct(fnA.norms, fnB.norms);
        if (simPct < config.threshold) continue;

        const exactSimPct = ngramJaccardPct(fnA.exacts, fnB.exacts);
        acceptedSpans.push(candSpan);

        const pfA = parsedFiles[fnA.fileIdx];
        const linesCount = Math.min(
          fnA.sym.endLine - fnA.sym.startLine + 1,
          fnB.sym.endLine - fnB.sym.startLine + 1,
        );
        const approxCtx = approxTokensInLines(pfA.lines, fnA.sym.startLine, fnA.sym.endLine);

        clones.push({
          id: `CLONE-${String(seq++).padStart(3, "0")}`,
          ruleId: "DUP003",
          severity: simPct >= 95 && linesCount >= 15 ? "error" : "warn",
          kind: "near-function",
          similarityPct: simPct,
          exactSimilarityPct: exactSimPct,
          lines: linesCount,
          tokens: Math.min(fnA.tokenCount, fnB.tokenCount),
          approxContextTokens: approxCtx,
          a: {
            file: fnA.rel,
            startLine: fnA.sym.startLine,
            endLine: fnA.sym.endLine,
            symbol: fnA.sym.name,
            isTest: fnA.isTest,
          },
          b: {
            file: fnB.rel,
            startLine: fnB.sym.startLine,
            endLine: fnB.sym.endLine,
            symbol: fnB.sym.name,
            isTest: fnB.isTest,
          },
          snippet: buildSnippet(pfA.lines, fnA.sym.startLine, fnA.sym.endLine),
          fix: `Functions ${fnA.sym.name} and ${fnB.sym.name} share ${simPct}% structure; consolidate into one parameterized helper.`,
        });
      }
    }
  }

  // Compute unique duplicated lines and wasted context tokens
  /** @type {Map<string, Set<number>>} */
  const dupLinesByFile = new Map();
  /** @type {Map<string, number>} */
  const cloneCountByFile = new Map();
  let wastedContextTokens = 0;

  for (const c of clones) {
    wastedContextTokens += c.approxContextTokens;
    cloneCountByFile.set(c.a.file, (cloneCountByFile.get(c.a.file) ?? 0) + 1);
    cloneCountByFile.set(c.b.file, (cloneCountByFile.get(c.b.file) ?? 0) + 1);

    for (const loc of [c.a, c.b]) {
      let set = dupLinesByFile.get(loc.file);
      if (!set) {
        set = new Set();
        dupLinesByFile.set(loc.file, set);
      }
      for (let ln = loc.startLine; ln <= loc.endLine; ln++) set.add(ln);
    }
  }

  let duplicatedLines = 0;
  /** @type {HotspotEntry[]} */
  const hotspots = [];
  for (const pf of parsedFiles) {
    const set = dupLinesByFile.get(pf.rel);
    if (set && set.size > 0) {
      const count = Math.min(set.size, pf.lineCount);
      duplicatedLines += count;
      hotspots.push({
        file: pf.rel,
        duplicatedLines: count,
        totalLines: pf.lineCount,
        duplicationPct: pf.lineCount > 0 ? Number(((count / pf.lineCount) * 100).toFixed(1)) : 0,
        cloneCount: cloneCountByFile.get(pf.rel) ?? 0,
      });
    }
  }

  hotspots.sort((a, b) => b.duplicatedLines - a.duplicatedLines || a.file.localeCompare(b.file));

  const duplicationPct =
    totalLines > 0 ? Number(((duplicatedLines / totalLines) * 100).toFixed(2)) : 0;

  return {
    modeLabel: diffFocus.modeLabel,
    scannedFiles: parsedFiles.length,
    ignoredFiles,
    skippedLarge,
    skippedGenerated,
    totalLines,
    totalTokens,
    duplicatedLines,
    duplicationPct,
    wastedContextTokens,
    clones,
    hotspots,
  };
}

/**
 * Insert occurrence into bounded rolling-hash bucket.
 * @param {Map<bigint, Array<{ fileIdx: number, startTok: number }>>} buckets
 * @param {bigint} key
 * @param {{ fileIdx: number, startTok: number }} item
 */
function pushBucket(buckets, key, item) {
  let list = buckets.get(key);
  if (!list) {
    list = [item];
    buckets.set(key, list);
  } else if (list.length < MAX_BUCKET_SIZE) {
    list.push(item);
  }
}

/**
 * True for bundled or minified output: most of the text sits in very long lines of code.
 * A source file that only embeds one long data string does not count.
 * @param {string} text
 * @returns {boolean}
 */
function looksGenerated(text) {
  if (text.length < 2000) return false;
  let packed = 0;
  for (const line of text.split("\n")) {
    if (line.length > 1000 && (line.match(/[;{}]/g) ?? []).length >= 20) packed += line.length;
  }
  return packed > text.length / 2;
}
