// @ts-check
// Finds the browsers installed on this machine, the system default, and which
// one the user picked. Used by the browser tools and by the Toolshed UI, so it
// only needs Node built-ins.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * @typedef {"chromium" | "firefox"} Engine
 * @typedef {{ id: string, name: string, engine: Engine, path: string }} InstalledBrowser
 * @typedef {{
 *   platform: NodeJS.Platform,
 *   env: NodeJS.ProcessEnv,
 *   home: string,
 *   exists: (file: string) => boolean,
 *   run: (cmd: string, args: string[]) => string,
 * }} Host `run` returns stdout, or "" when the command fails.
 */

/**
 * win: path below Program Files or %LOCALAPPDATA%. mac: path below an
 * Applications folder. linux: command names. progId and desktop match the
 * system's record of the default browser.
 * @type {ReadonlyArray<{ id: string, name: string, engine: Engine, win: string[], mac: string[], linux: string[], progId: RegExp, macId: RegExp, desktop: RegExp }>}
 */
export const BROWSERS = [
  {
    id: "chrome", name: "Google Chrome", engine: "chromium",
    win: ["Google/Chrome/Application/chrome.exe"],
    mac: ["Google Chrome.app/Contents/MacOS/Google Chrome"],
    linux: ["google-chrome-stable", "google-chrome"],
    progId: /^ChromeHTML/i, macId: /^com\.google\.chrome$/i, desktop: /^(google-chrome|com\.google\.Chrome)/i,
  },
  {
    id: "edge", name: "Microsoft Edge", engine: "chromium",
    win: ["Microsoft/Edge/Application/msedge.exe"],
    mac: ["Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
    linux: ["microsoft-edge-stable", "microsoft-edge"],
    progId: /^MSEdgeHTM/i, macId: /^com\.microsoft\.edgemac$/i, desktop: /^(microsoft-edge|com\.microsoft\.Edge)/i,
  },
  {
    id: "firefox", name: "Mozilla Firefox", engine: "firefox",
    win: ["Mozilla Firefox/firefox.exe"],
    mac: ["Firefox.app/Contents/MacOS/firefox"],
    linux: ["firefox", "firefox-esr"],
    progId: /^Firefox(URL|HTML)/i, macId: /^org\.mozilla\.firefox$/i, desktop: /^(firefox|org\.mozilla\.firefox)/i,
  },
  {
    id: "brave", name: "Brave", engine: "chromium",
    win: ["BraveSoftware/Brave-Browser/Application/brave.exe"],
    mac: ["Brave Browser.app/Contents/MacOS/Brave Browser"],
    linux: ["brave-browser-stable", "brave-browser", "brave"],
    progId: /^BraveHTML/i, macId: /^com\.brave\.browser$/i, desktop: /^(brave|com\.brave\.Browser)/i,
  },
  {
    id: "vivaldi", name: "Vivaldi", engine: "chromium",
    win: ["Vivaldi/Application/vivaldi.exe"],
    mac: ["Vivaldi.app/Contents/MacOS/Vivaldi"],
    linux: ["vivaldi-stable", "vivaldi"],
    progId: /^VivaldiHTM/i, macId: /^com\.vivaldi\.vivaldi$/i, desktop: /^(vivaldi|com\.vivaldi\.Vivaldi)/i,
  },
  {
    id: "opera", name: "Opera", engine: "chromium",
    win: ["Programs/Opera/opera.exe", "Opera/opera.exe"],
    mac: ["Opera.app/Contents/MacOS/Opera"],
    linux: ["opera", "opera-stable"],
    progId: /^OperaStable/i, macId: /^com\.operasoftware\.opera$/i, desktop: /^(opera|com\.opera\.Opera)/i,
  },
  {
    id: "chromium", name: "Chromium", engine: "chromium",
    win: ["Chromium/Application/chrome.exe"],
    mac: ["Chromium.app/Contents/MacOS/Chromium"],
    linux: ["chromium", "chromium-browser"],
    progId: /^ChromiumHTM/i, macId: /^org\.chromium\.chromium$/i, desktop: /^(chromium|org\.chromium\.Chromium)/i,
  },
];

/** Choices that are not a browser: the system default, and Playwright's own copy. */
export const BROWSER_CHOICES = ["default", ...BROWSERS.map((b) => b.id), "bundled"];

/** @returns {Host} */
export function localHost() {
  return {
    platform: process.platform,
    env: process.env,
    home: os.homedir(),
    exists: (file) => {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    },
    run: (cmd, args) => {
      try {
        return execFileSync(cmd, args, { encoding: "utf8", timeout: 3000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      } catch {
        return "";
      }
    },
  };
}

/**
 * @param {typeof BROWSERS[number]} b
 * @param {Host} host
 * @returns {string[]}
 */
function candidatePaths(b, host) {
  const { env } = host;
  if (host.platform === "win32") {
    const bases = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"], env.LOCALAPPDATA];
    return bases.flatMap((base) => (base ? b.win.map((p) => path.win32.join(base, p)) : []));
  }
  if (host.platform === "darwin") {
    return ["/Applications", path.posix.join(host.home, "Applications")].flatMap((base) => b.mac.map((p) => path.posix.join(base, p)));
  }
  const dirs = [...(env.PATH ?? "").split(":").filter((d) => d.startsWith("/")), "/usr/bin", "/usr/local/bin", "/snap/bin"];
  return b.linux.flatMap((cmd) => dirs.map((d) => path.posix.join(d, cmd)));
}

/**
 * Installed browsers the tools can drive, in order of preference.
 * @param {Host} [host]
 * @returns {InstalledBrowser[]}
 */
export function findBrowsers(host = localHost()) {
  return BROWSERS.flatMap((b) => {
    const found = candidatePaths(b, host).find(host.exists);
    return found ? [{ id: b.id, name: b.name, engine: b.engine, path: found }] : [];
  });
}

/**
 * The bundle id macOS opens https links with. No record means Safari.
 * @param {Host} host
 */
function macDefaultId(host) {
  const file = path.posix.join(host.home, "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist");
  const xml = host
    .run("plutil", ["-convert", "xml1", "-o", "-", file])
    // Each handler can hold a nested dict that repeats its keys.
    .replace(/<key>LSHandlerPreferredVersions<\/key>\s*<dict>[\s\S]*?<\/dict>/g, "");
  for (const handler of xml.split("</dict>")) {
    if (!/<key>LSHandlerURLScheme<\/key>\s*<string>https<\/string>/.test(handler)) continue;
    const id = /<key>LSHandlerRoleAll<\/key>\s*<string>([^<]+)<\/string>/.exec(handler)?.[1];
    if (id && id !== "-") return id;
  }
  return "com.apple.Safari";
}

/**
 * The browser this system opens links with. `id` is null when it is one the
 * tools cannot drive, such as Safari.
 * @param {Host} [host]
 * @returns {{ id: string | null, name: string, path?: string } | null} null when unknown
 */
export function findDefaultBrowser(host = localHost()) {
  if (host.platform === "win32") {
    const key = "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice";
    const progId = /ProgId\s+REG_SZ\s+(\S+)/.exec(host.run("reg", ["query", key, "/v", "ProgId"]))?.[1];
    if (!progId) return null;
    const b = BROWSERS.find((x) => x.progId.test(progId));
    if (!b) return { id: null, name: progId };
    // The registered command also finds a browser in an unusual folder.
    const command = host.run("reg", ["query", `HKCR\\${progId}\\shell\\open\\command`, "/ve"]);
    const exe = /REG_(?:EXPAND_)?SZ\s+"([^"]+\.exe)"/i.exec(command)?.[1];
    return { id: b.id, name: b.name, ...(exe && host.exists(exe) ? { path: exe } : {}) };
  }
  if (host.platform === "darwin") {
    const bundle = macDefaultId(host);
    const b = BROWSERS.find((x) => x.macId.test(bundle));
    return b ? { id: b.id, name: b.name } : { id: null, name: /safari/i.test(bundle) ? "Safari" : bundle };
  }
  const desktop =
    host.run("xdg-settings", ["get", "default-web-browser"]).trim() ||
    host.run("xdg-mime", ["query", "default", "x-scheme-handler/https"]).trim();
  if (!desktop) return null;
  const b = BROWSERS.find((x) => x.desktop.test(desktop));
  return b ? { id: b.id, name: b.name } : { id: null, name: desktop.replace(/\.desktop$/, "") };
}

/** @param {NodeJS.ProcessEnv} [env] */
export function getSettingsPath(env = process.env) {
  const custom = env.TOOLSHED_SETTINGS_FILE?.trim();
  return custom ? path.resolve(custom) : path.join(os.homedir(), ".toolshed", "settings.json");
}

/** @param {string} file @returns {Record<string, unknown>} */
function readSettings(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === "ENOENT") return {};
    throw e;
  }
  const data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not a JSON object");
  return data;
}

/**
 * The user's pick: MCP_BROWSER (an id or the full path of a browser), then the
 * shared settings file, then the system default. The file only holds ids, so
 * writing to it can never make the tools start some other program.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ choice: string, source: "env" | "settings" | "default" }}
 */
export function readBrowserChoice(env = process.env) {
  const fromEnv = env.MCP_BROWSER?.trim();
  if (fromEnv) return { choice: fromEnv, source: "env" };
  try {
    const saved = readSettings(getSettingsPath(env)).browser;
    if (typeof saved === "string" && BROWSER_CHOICES.includes(saved)) return { choice: saved, source: "settings" };
  } catch {
    // An unreadable settings file must not stop the tools.
  }
  return { choice: "default", source: "default" };
}

/**
 * Save the pick for every AI client on this machine. Other settings are kept.
 * @param {string} choice
 * @param {NodeJS.ProcessEnv} [env]
 */
export function saveBrowserChoice(choice, env = process.env) {
  if (!BROWSER_CHOICES.includes(choice)) throw new Error(`Unknown browser: ${choice}`);
  const file = getSettingsPath(env);
  let settings;
  try {
    settings = readSettings(file);
  } catch (e) {
    throw new Error(`Cannot read ${file}, so it was left unchanged: ${/** @type {Error} */ (e).message}`);
  }
  settings.browser = choice;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * @typedef {{ id: string, name: string, engine: Engine, path?: string }} LaunchTarget `path` is missing for Playwright's own browser.
 */

/** @type {LaunchTarget} */
const BUNDLED = { id: "bundled", name: "Playwright's Chromium", engine: "chromium" };

/**
 * Browsers to try, in order. A named browser is the only one tried, so a pick
 * is never swapped for another silently. "default" falls back to other
 * installed browsers, then to Playwright's own.
 * @param {string} choice
 * @param {Host} [host]
 * @returns {{ targets: LaunchTarget[], wanted: string | null }} wanted: name of the system default
 */
export function resolveBrowser(choice, host = localHost()) {
  if (choice === "bundled") return { targets: [BUNDLED], wanted: null };
  const installed = findBrowsers(host);
  if (choice === "default") {
    const def = findDefaultBrowser(host);
    const known = def?.id ? BROWSERS.find((b) => b.id === def.id) : undefined;
    const file = def?.path ?? installed.find((b) => b.id === def?.id)?.path;
    /** @type {LaunchTarget[]} */
    const first = known && file ? [{ id: known.id, name: known.name, engine: known.engine, path: file }] : [];
    return { targets: [...first, ...installed.filter((b) => b.id !== first[0]?.id), BUNDLED], wanted: def?.name ?? null };
  }
  const known = BROWSERS.find((b) => b.id === choice.toLowerCase());
  if (known) {
    const hit = installed.find((b) => b.id === known.id);
    if (hit) return { targets: [hit], wanted: null };
    const def = findDefaultBrowser(host);
    if (def?.id === known.id && def.path) return { targets: [{ id: known.id, name: known.name, engine: known.engine, path: def.path }], wanted: null };
    throw new Error(`${known.name} is not installed here. Installed: ${installed.map((b) => b.id).join(", ") || "none"}.`);
  }
  if (path.isAbsolute(choice)) {
    if (!host.exists(choice)) throw new Error(`MCP_BROWSER points to a file that does not exist: ${choice}`);
    const engine = /firefox|librewolf|waterfox|floorp/i.test(path.basename(choice)) ? "firefox" : "chromium";
    return { targets: [{ id: "custom", name: path.basename(choice), engine, path: choice }], wanted: null };
  }
  throw new Error(`Unknown browser: ${choice}. Use one of: ${BROWSER_CHOICES.join(", ")}.`);
}
