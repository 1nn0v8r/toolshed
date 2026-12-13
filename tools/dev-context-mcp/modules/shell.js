// @ts-check
import { spawn, spawnSync } from "node:child_process";

/**
 * Kill a process and everything it started. Killing only the shell leaves the
 * real command running.
 * @param {import("node:child_process").ChildProcess} child spawned with detached: true on POSIX
 */
function killTree(child) {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * Run a shell command. Resolves with the output on exit 0, otherwise rejects
 * with an Error carrying stdout, stderr, code, signal and killed, like exec().
 * On timeout or too much output the whole process tree is stopped.
 * @param {string} command
 * @param {{ cwd: string, timeout: number, maxBuffer: number, shell?: string | undefined }} o
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
export function runShell(command, o) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: o.cwd,
      shell: o.shell ?? true,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let stdout = "", stderr = "", killed = false, overflow = false, done = false;
    /** @type {NodeJS.Timeout | undefined} */
    let grace;

    /** @param {number | string | null} code @param {string | null} signal @param {Error} [cause] */
    const finish = (code, signal, cause) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(grace);
      if (code === 0 && !killed && !overflow) return resolve({ stdout, stderr });
      const why = overflow ? `output exceeded ${o.maxBuffer} characters` : cause?.message ?? "";
      reject(Object.assign(new Error(`Command failed: ${command}${why ? `\n${why}` : ""}`), {
        stdout, stderr: overflow ? `${stderr}\n[stopped: ${why}]`.trim() : stderr, code, signal, killed,
      }));
    };
    const stop = () => {
      killTree(child);
      // A survivor holding the pipes open must not hang the tool call.
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, "SIGKILL");
      }, 2000);
    };
    const timer = setTimeout(() => {
      killed = true;
      stop();
    }, o.timeout);
    /** @param {string} d @param {"out" | "err"} to */
    const take = (d, to) => {
      if (overflow) return;
      if (to === "out") stdout += d; else stderr += d;
      if (stdout.length > o.maxBuffer || stderr.length > o.maxBuffer) {
        overflow = true;
        stop();
      }
    };
    child.stdout?.setEncoding("utf8").on("data", (d) => take(d, "out"));
    child.stderr?.setEncoding("utf8").on("data", (d) => take(d, "err"));
    child.on("error", (e) => finish(/** @type {NodeJS.ErrnoException} */ (e).code ?? 1, null, e));
    child.on("close", (code, signal) => finish(code, signal));
  });
}
