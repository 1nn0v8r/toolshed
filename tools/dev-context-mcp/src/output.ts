// Shortens long command output while keeping what a reader needs: the start, the
// end, and any error lines in between. Short output is returned untouched.

/** Default size returned by run_command, about 2,000 tokens. */
export const DEFAULT_OUTPUT_CHARS = 8_000;
export const MAX_OUTPUT_CHARS = 30_000;

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const IMPORTANT = /\b(?:error|errors|fail|failed|failure|failures|fatal|exception|panic|traceback|denied|not found)\b|[✖✗]/i;
const MAX_IMPORTANT = 20;

interface Entry {
  from: number;
  to: number;
  text: string;
}

/** Drop colour codes, and keep only the final state of progress lines. */
export function cleanOutput(text: string): string {
  return text
    .replace(ANSI, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => (l.includes("\r") ? (l.split("\r").filter(Boolean).pop() ?? "") : l))
    .join("\n");
}

function shorten(line: string, max: number): string {
  if (line.length <= max) return line;
  const tail = Math.floor(max * 0.3);
  return `${line.slice(0, max - tail)} [... ${line.length - max} chars omitted ...] ${line.slice(-tail)}`;
}

// Merge runs of 4+ lines that differ only in their numbers.
function collapse(lines: string[], maxLine: number): Entry[] {
  const out: Entry[] = [];
  const shape = (l: string) => l.replace(/\d+/g, "#");
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    const s = shape(lines[i]!);
    while (j < lines.length && shape(lines[j]!) === s) j++;
    if (j - i >= 4 && !IMPORTANT.test(lines[i]!)) {
      out.push({ from: i + 1, to: i + 1, text: shorten(lines[i]!, maxLine) });
      out.push({ from: i + 2, to: j - 1, text: `[... ${j - i - 2} similar lines ...]` });
      out.push({ from: j, to: j, text: shorten(lines[j - 1]!, maxLine) });
    } else {
      for (let k = i; k < j; k++) out.push({ from: k + 1, to: k + 1, text: shorten(lines[k]!, maxLine) });
    }
    i = j;
  }
  return out;
}

/**
 * Trim `clean` (already passed through cleanOutput) to roughly `max` characters.
 * `id` names the stored copy so the reader can ask for the hidden lines.
 */
export function trimOutput(clean: string, max: number, id: number): string {
  if (clean.length <= max) return clean;
  const lines = clean.split("\n");
  const entries = collapse(lines, Math.max(400, Math.floor((max * 0.9) / lines.length)));
  const size = (e: Entry) => e.text.length + 1;

  const keep = new Set<number>();
  if (entries.reduce((n, e) => n + size(e), 0) <= max) {
    entries.forEach((_, i) => keep.add(i));
  } else {
    let room = max * 0.3;
    let head = 0;
    while (head < entries.length && (room -= size(entries[head]!)) >= 0) keep.add(head++);
    room = max * 0.5;
    let tail = entries.length - 1;
    while (tail >= head && (room -= size(entries[tail]!)) >= 0) keep.add(tail--);
    room = max * 0.2;
    for (let i = head, found = 0; i <= tail && found < MAX_IMPORTANT; i++) {
      if (!IMPORTANT.test(entries[i]!.text)) continue;
      const short = { ...entries[i]!, text: shorten(entries[i]!.text, 300) };
      if ((room -= size(short)) < 0) break;
      entries[i] = short;
      keep.add(i);
      found++;
    }
    // Spend what the error lines did not need on more of the start.
    while (head <= tail && (keep.has(head) || (room -= size(entries[head]!)) >= 0)) keep.add(head++);
  }

  const out: string[] = [];
  let firstGap: [number, number] | null = null;
  for (let i = 0; i < entries.length; i++) {
    if (keep.has(i)) {
      const e = entries[i]!;
      if (e.to > e.from) firstGap ??= [e.from, e.to];
      out.push(e.text);
      continue;
    }
    let j = i;
    while (j + 1 < entries.length && !keep.has(j + 1)) j++;
    const gap: [number, number] = [entries[i]!.from, entries[j]!.to];
    firstGap ??= gap;
    out.push(`[... lines ${gap[0]}-${gap[1]} not shown ...]`);
    i = j;
  }
  const [a, b] = firstGap ?? [1, lines.length];
  out.push(
    `\n[Trimmed: ${lines.length} lines, ${clean.length} characters in total. ` +
      `To read hidden lines without running the command again, call run_command with {"output": "${id}:${a}-${Math.min(b, a + 199)}"}.]`
  );
  return out.join("\n");
}

/** Keeps recent full outputs in memory (never on disk) so hidden lines can be read back. */
export class OutputStore {
  private next = 1;
  private readonly items = new Map<number, string>();

  add(text: string): number {
    const id = this.next++;
    this.items.set(id, text);
    for (const key of this.items.keys()) {
      if (this.items.size <= 10) break;
      this.items.delete(key);
    }
    return id;
  }

  /** Read "id:start-end". Throws with a readable message when that is not possible. */
  read(ref: string, max: number): string {
    const m = ref.trim().match(/^(\d+):(\d+)-(\d+)$/);
    if (!m) throw new Error('output must look like "3:40-239" (output number, first line, last line).');
    const text = this.items.get(Number(m[1]));
    if (text === undefined) throw new Error(`Output ${m[1]} is no longer stored (the last 10 are kept). Run the command again.`);
    const lines = text.split("\n");
    const from = Math.max(1, Number(m[2]));
    const to = Math.min(lines.length, Number(m[3]));
    if (from > to) throw new Error(`Output ${m[1]} has ${lines.length} lines.`);
    let body = "";
    let last = from - 1;
    for (let i = from; i <= to; i++) {
      const line = lines[i - 1]!;
      if (body && body.length + line.length + 1 > max) break;
      body += (i === from ? "" : "\n") + shorten(line, max);
      last = i;
    }
    const rest = last < to ? `\n[... stopped at line ${last}; continue with "${m[1]}:${last + 1}-${to}" ...]` : "";
    return `Output ${m[1]}, lines ${from}-${last} of ${lines.length}:\n\n${body}${rest}`;
  }
}
