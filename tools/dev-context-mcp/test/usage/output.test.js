import test from "node:test";
import assert from "node:assert/strict";
import { tsImport } from "tsx/esm/api";
const { cleanOutput, trimOutput, OutputStore } = await tsImport("../../src/output.ts", import.meta.url);

const word = (i) => String.fromCharCode(97 + (i % 26), 97 + ((i * 7) % 26)).repeat(3);

test("short output is returned exactly", () => {
  for (const s of ["", "one", "a\n\n\nb", "1\n2\n3\n4\n5\n6", "x".repeat(8000)]) assert.equal(trimOutput(s, 8000, 1), s);
});

test("cleanOutput drops colours and keeps the last state of a progress line", () => {
  assert.equal(cleanOutput("\x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07\r\n10%\r50%\r100%\r\nend"), "red link\n100%\nend");
  assert.equal(cleanOutput("tab\tand é中😀 [0] stay"), "tab\tand é中😀 [0] stay");
});

test("long output keeps start, end and errors, within the limit", () => {
  for (const max of [500, 2000, 8000, 30000]) {
    const lines = Array.from({ length: 9000 }, (_, i) => `${word(i)} step ${word(i * 3)} ${i}`);
    lines[4321] = "src/x.ts: Error: needle in the middle";
    const out = trimOutput(lines.join("\n"), max, 7);
    assert.ok(out.length < max * 1.15 + 400, `${max}: ${out.length}`);
    assert.ok(out.startsWith(lines[0]) && out.includes(lines[8999]) && out.includes("needle in the middle"), String(max));
    assert.match(out, /\[Trimmed: 9000 lines, \d+ characters in total\. .*"output": "7:\d+-\d+"/);
  }
});

test("every line is either shown or inside a stated gap", () => {
  const lines = Array.from({ length: 3000 }, (_, i) => `L${i + 1} ${word(i)}${word(i * 5)} text`);
  const out = trimOutput(lines.join("\n"), 6000, 1).split("\n\n[Trimmed")[0].split("\n");
  let next = 1;
  for (const l of out) {
    const gap = l.match(/^\[\.\.\. lines (\d+)-(\d+) not shown/);
    if (gap) { assert.equal(Number(gap[1]), next); next = Number(gap[2]) + 1; } else { assert.equal(l, lines[next - 1]); next++; }
  }
  assert.equal(next, 3001);
});

test("near-identical lines are merged, errors among them are not", () => {
  const out = trimOutput([...Array.from({ length: 2000 }, (_, i) => `compiled module ${i}`), ...Array.from({ length: 5 }, (_, i) => `test ${i} failed`), "done"].join("\n"), 8000, 1);
  assert.match(out, /compiled module 0\n\[\.\.\. 1998 similar lines \.\.\.\]\ncompiled module 1999\ntest 0 failed\ntest 1 failed\ntest 2 failed\ntest 3 failed\ntest 4 failed\ndone/);
});

test("one enormous line is cut in the middle", () => {
  const out = trimOutput("start" + "z".repeat(100000) + "finish", 8000, 1);
  assert.ok(out.length < 9000 && out.startsWith("start") && out.includes("finish") && /chars omitted/.test(out));
});

test("OutputStore returns exact lines, continues, and forgets old output", () => {
  const s = new OutputStore();
  const text = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`).join("\n");
  const id = s.add(text);
  assert.equal(s.read(`${id}:10-12`, 30000), `Output ${id}, lines 10-12 of 1000:\n\nline 10\nline 11\nline 12`);
  assert.match(s.read(`${id}:990-5000`, 30000), /lines 990-1000 of 1000/);
  let at = 1, got = [];
  for (;;) { const r = s.read(`${id}:${at}-1000`, 500); got.push(...r.split("\n\n")[1].split("\n").filter((l) => !l.startsWith("[..."))); const m = r.match(/continue with "\d+:(\d+)-/); if (!m) break; at = Number(m[1]); }
  assert.equal(got.join("\n"), text);
  assert.throws(() => s.read(`${id}:2000-2001`, 100), /has 1000 lines/);
  for (let i = 0; i < 10; i++) s.add("x");
  assert.throws(() => s.read(`${id}:1-2`, 100), /no longer stored/);
});
