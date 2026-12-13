// @ts-check
import { runShell } from "../shell.js";

const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Execute a command and capture its stdout and stderr.
 * @param {string} command
 * @param {string} cwd
 * @param {number} [timeoutMs=120000]
 * @returns {Promise<{ exitCode: number, output: string, timedOut: boolean }>}
 */
export async function runCommand(command, cwd, timeoutMs = 120000) {
  try {
    const { stdout, stderr } = await runShell(command, { cwd, timeout: timeoutMs, maxBuffer: MAX_BUFFER });
    return { exitCode: 0, output: stdout + stderr, timedOut: false };
  } catch (err) {
    const e = /** @type {Error & { stdout?: string, stderr?: string, code?: number | string | null, killed?: boolean }} */ (err);
    const output = `${e.stdout ?? ""}${e.stderr ?? ""}` || e.message;
    if (e.killed) return { exitCode: 124, output, timedOut: true };
    return { exitCode: typeof e.code === "number" ? e.code : 1, output, timedOut: false };
  }
}
