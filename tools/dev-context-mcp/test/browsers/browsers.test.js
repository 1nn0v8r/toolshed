// @ts-check
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BROWSERS, findBrowsers, findDefaultBrowser, readBrowserChoice, resolveBrowser, saveBrowserChoice } from "../../modules/browsers.js";

/**
 * @param {NodeJS.Platform} platform
 * @param {string[]} files
 * @param {(cmd: string, args: string[]) => string} [run]
 */
const host = (platform, files, run = () => "") => ({
  platform,
  env: platform === "win32"
    ? { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "D:\\Local" }
    : { PATH: "/usr/bin:relative:/opt/bin" },
  home: platform === "darwin" ? "/Volumes/a" : "/home/a",
  exists: (/** @type {string} */ f) => files.includes(f),
  run,
});
const CHROME = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const EDGE = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
const ids = (/** @type {{ id: string }[]} */ l) => l.map((b) => b.id);
/** @param {string} progId @param {string} [exe] */
const registry = (progId, exe) => (/** @type {string} */ _c, /** @type {string[]} */ args) =>
  args.includes("ProgId") ? `\r\nHKEY_CURRENT_USER\\x\r\n    ProgId    REG_SZ    ${progId}\r\n` : exe ? `    (Default)    REG_SZ    "${exe}" --single-argument %1\r\n` : "";

test("finds installed browsers on each system", () => {
  assert.deepEqual(findBrowsers(host("win32", [CHROME, EDGE])).map((b) => [b.id, b.path]), [["chrome", CHROME], ["edge", EDGE]]);
  assert.deepEqual(ids(findBrowsers(host("win32", ["D:\\Local\\Programs\\Opera\\opera.exe"]))), ["opera"]);
  assert.deepEqual(ids(findBrowsers(host("darwin", ["/Volumes/a/Applications/Firefox.app/Contents/MacOS/firefox", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"]))), ["firefox", "brave"]);
  assert.deepEqual(findBrowsers(host("linux", ["/opt/bin/google-chrome", "/snap/bin/chromium"])).map((b) => b.path), ["/opt/bin/google-chrome", "/snap/bin/chromium"]);
  assert.deepEqual(findBrowsers(host("linux", ["relative/firefox"])), []);
});

test("Windows default: known, in an unusual folder, unsupported, unknown", () => {
  for (const [progId, id] of [["ChromeHTML", "chrome"], ["MSEdgeHTM", "edge"], ["FirefoxURL-308046B0AF4A39CB", "firefox"], ["BraveHTML", "brave"], ["VivaldiHTM.X1", "vivaldi"], ["OperaStable", "opera"], ["ChromiumHTM.X", "chromium"]]) {
    assert.equal(findDefaultBrowser(host("win32", [], registry(progId)))?.id, id, progId);
  }
  const odd = "E:\\Apps\\Chrome\\chrome.exe";
  assert.equal(findDefaultBrowser(host("win32", [odd], registry("ChromeHTML", odd)))?.path, odd);
  assert.equal(findDefaultBrowser(host("win32", [], registry("ChromeHTML", odd)))?.path, undefined);
  assert.deepEqual(findDefaultBrowser(host("win32", [], registry("AppX123"))), { id: null, name: "AppX123" });
  assert.equal(findDefaultBrowser(host("win32", [])), null);
});

test("macOS default: read from LaunchServices, Safari when there is no record", () => {
  const handler = (/** @type {string} */ scheme, /** @type {string} */ id) => `<dict>
    <key>LSHandlerPreferredVersions</key><dict><key>LSHandlerRoleAll</key><string>-</string></dict>
    <key>LSHandlerRoleAll</key>
    <string>${id}</string>
    <key>LSHandlerURLScheme</key>
    <string>${scheme}</string>
  </dict>`;
  const plist = (/** @type {string[]} */ ...h) => host("darwin", [], () => `<plist><dict><key>LSHandlers</key><array>${h.join("\n")}</array></dict></plist>`);
  assert.equal(findDefaultBrowser(plist(handler("mailto", "com.apple.mail"), handler("https", "org.mozilla.firefox"), handler("ftp", "com.google.chrome")))?.id, "firefox");
  assert.equal(findDefaultBrowser(plist(handler("http", "com.google.chrome"), handler("https", "com.brave.browser")))?.id, "brave");
  assert.deepEqual(findDefaultBrowser(plist(handler("https", "company.thebrowser.browser"))), { id: null, name: "company.thebrowser.browser" });
  assert.deepEqual(findDefaultBrowser(plist(handler("mailto", "com.google.chrome"))), { id: null, name: "Safari" });
  assert.deepEqual(findDefaultBrowser(host("darwin", [])), { id: null, name: "Safari" });
});

test("Linux default: xdg-settings, then xdg-mime, also for Flatpak and Snap names", () => {
  for (const [desktop, id] of [["google-chrome.desktop", "chrome"], ["firefox_firefox.desktop", "firefox"], ["org.mozilla.firefox.desktop", "firefox"], ["microsoft-edge.desktop", "edge"], ["chromium-browser.desktop", "chromium"], ["brave-browser.desktop", "brave"]]) {
    assert.equal(findDefaultBrowser(host("linux", [], (c) => (c === "xdg-settings" ? `${desktop}\n` : "")))?.id, id, desktop);
    assert.equal(findDefaultBrowser(host("linux", [], (c) => (c === "xdg-mime" ? `${desktop}\n` : "")))?.id, id, desktop);
  }
  assert.deepEqual(findDefaultBrowser(host("linux", [], () => "org.gnome.Epiphany.desktop\n")), { id: null, name: "org.gnome.Epiphany" });
  assert.equal(findDefaultBrowser(host("linux", [])), null);
});

test("default goes first, then other installed browsers, then Playwright's own", () => {
  const r = resolveBrowser("default", host("win32", [CHROME, EDGE], registry("MSEdgeHTM")));
  assert.deepEqual([ids(r.targets), r.wanted], [["edge", "chrome", "bundled"], "Microsoft Edge"]);
  const safari = resolveBrowser("default", host("darwin", ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]));
  assert.deepEqual([ids(safari.targets), safari.wanted], [["chrome", "bundled"], "Safari"]);
  assert.deepEqual(ids(resolveBrowser("default", host("linux", [])).targets), ["bundled"]);
});

test("a named browser is the only one tried", () => {
  const h = host("win32", [CHROME, EDGE], registry("ChromeHTML"));
  assert.deepEqual(ids(resolveBrowser("edge", h).targets), ["edge"]);
  assert.deepEqual(ids(resolveBrowser("bundled", h).targets), ["bundled"]);
  assert.throws(() => resolveBrowser("firefox", h), /Mozilla Firefox is not installed here\. Installed: chrome, edge\./);
  assert.throws(() => resolveBrowser("netscape", h), /Unknown browser: netscape/);
});

test("a full path works, and must exist", () => {
  const file = path.resolve("custom", "LibreWolf");
  assert.deepEqual(resolveBrowser(file, { ...host(process.platform, [file]) }).targets, [{ id: "custom", name: "LibreWolf", engine: "firefox", path: file }]);
  assert.throws(() => resolveBrowser(file, host(process.platform, [])), /does not exist/);
});

test("the pick is saved next to other settings; MCP_BROWSER wins; bad files are safe", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dcm-browser-"));
  try {
    const file = path.join(dir, "sub", "settings.json");
    const env = { TOOLSHED_SETTINGS_FILE: file };
    assert.deepEqual(readBrowserChoice(env), { choice: "default", source: "default" });
    saveBrowserChoice("firefox", env);
    assert.deepEqual(readBrowserChoice(env), { choice: "firefox", source: "settings" });
    assert.deepEqual(readBrowserChoice({ ...env, MCP_BROWSER: " edge " }), { choice: "edge", source: "env" });

    fs.writeFileSync(file, '\uFEFF{"other": 1, "browser": "edge"}');
    saveBrowserChoice("chrome", env);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { other: 1, browser: "chrome" });
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["settings.json"]);

    // The file can only name a browser, never a program to start.
    for (const bad of ["C:\\evil.exe", "/bin/sh", "nope", ""]) assert.throws(() => saveBrowserChoice(bad, env), /Unknown browser/);
    fs.writeFileSync(file, '{"browser": "/bin/sh"}');
    assert.equal(readBrowserChoice(env).choice, "default");

    fs.writeFileSync(file, "{ broken");
    assert.equal(readBrowserChoice(env).choice, "default");
    assert.throws(() => saveBrowserChoice("edge", env), /left unchanged/);
    assert.equal(fs.readFileSync(file, "utf8"), "{ broken");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every browser has a unique id and paths for all systems", () => {
  assert.equal(new Set(ids([...BROWSERS])).size, BROWSERS.length);
  for (const b of BROWSERS) assert.ok(b.win.length && b.mac.length && b.linux.length, b.id);
});
