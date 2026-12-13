// @ts-check
import { AsyncLocalStorage } from "node:async_hooks";

// Coding assistants cut shell output at about this size themselves, so without
// this server they would never have received more than this from one command.
export const SHELL_OUTPUT_LIMIT = 30_000;

/** @type {AsyncLocalStorage<{ onRaw: (chars: number) => void, command: number }>} */
const tracker = new AsyncLocalStorage();

/**
 * Run `fn` and report the size of any untrimmed output noted while it runs.
 * Async-local, so parallel tool calls never mix their totals.
 * @template T
 * @param {(chars: number) => void} onRaw
 * @param {() => T} fn
 * @returns {T}
 */
export function trackRawOutput(onRaw, fn) {
  return tracker.run({ onRaw, command: 0 }, fn);
}

/**
 * Note how many characters a tool held before trimming. Only count text the
 * tool really had in hand, never a guess. No-op outside a tracked call.
 * @param {number} chars
 */
export function noteRawOutput(chars) {
  if (Number.isFinite(chars) && chars > 0) tracker.getStore()?.onRaw(chars);
}

/**
 * Like noteRawOutput, for text that would otherwise have come from a shell
 * command (search, git, tests, scripts). Counts at most SHELL_OUTPUT_LIMIT per
 * tool call, so a broad search cannot claim savings nobody would have paid for.
 * @param {number} chars
 */
export function noteCommandOutput(chars) {
  const store = tracker.getStore();
  if (!store || !Number.isFinite(chars) || chars <= 0) return;
  const counted = Math.min(chars, SHELL_OUTPUT_LIMIT - store.command);
  if (counted <= 0) return;
  store.command += counted;
  store.onRaw(counted);
}
