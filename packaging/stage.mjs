#!/usr/bin/env node
// @ts-check
/**
 * Cross-platform staging script for self-contained OS installers (.msi, .pkg, .deb, .rpm).
 *
 * Usage:
 *   node packaging/stage.mjs --target <win-x64|darwin-arm64|darwin-x64|linux-x64> --out <dir> [--node-version 22.14.0] [--skip-node]
 *
 * Output layout under <out>:
 *   app/       - toolshed package.json, bin/, cli/, tools/ (with dev-context-mcp built and prod-only deps)
 *   bin/       - OS launcher shim setting TOOLSHED_BUNDLED_NODE
 *   runtime/   - official Node.js binary for target OS/arch
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..");
const DEFAULT_NODE_VERSION = "22.14.0";

const TARGETS = {
  "win-x64": { ext: "zip", isWin: true },
  "darwin-arm64": { ext: "tar.gz", isWin: false },
  "darwin-x64": { ext: "tar.gz", isWin: false },
  "linux-x64": { ext: "tar.xz", isWin: false },
};

function parseArgs(argv) {
  const opts = {
    target: "",
    out: "",
    nodeVersion: process.env.TOOLSHED_NODE_VERSION || DEFAULT_NODE_VERSION,
    skipNode: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--target") opts.target = argv[++i] || "";
    else if (a === "--out") opts.out = argv[++i] || "";
    else if (a === "--node-version") opts.nodeVersion = argv[++i] || DEFAULT_NODE_VERSION;
    else if (a === "--skip-node") opts.skipNode = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!opts.target || !(opts.target in TARGETS)) {
    throw new Error(`--target must be one of: ${Object.keys(TARGETS).join(", ")}`);
  }
  if (!opts.out) {
    throw new Error("--out <dir> is required");
  }
  return opts;
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string }} [opts]
 */
function run(cmd, args, opts = {}) {
  const isWin = process.platform === "win32";
  const actualCmd = isWin && cmd === "npm" ? "npm.cmd" : cmd;
  const res = spawnSync(actualCmd, args, {
    cwd: opts.cwd || REPO_ROOT,
    stdio: "inherit",
    shell: isWin && actualCmd.endsWith(".cmd"),
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

/**
 * Copy a directory recursively, skipping excluded directory names.
 * @param {string} src
 * @param {string} dest
 * @param {Set<string>} skipDirs
 */
function copyDirFiltered(src, dest, skipDirs) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isDirectory() && skipDirs.has(entry.name)) continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, skipDirs);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Download a file via fetch to destPath.
 * @param {string} url
 * @param {string} destPath
 */
async function downloadFile(url, destPath) {
  console.log(`Downloading ${url}...`);
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Download failed (${res.status}): ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
}

/**
 * Stage the official Node.js runtime binary for the target OS/arch.
 * @param {string} target
 * @param {string} nodeVersion
 * @param {string} stageDir
 */
async function stageNodeRuntime(target, nodeVersion, stageDir) {
  const info = TARGETS[target];
  const archiveName = `node-v${nodeVersion}-${target}.${info.ext}`;
  const folderName = `node-v${nodeVersion}-${target}`;
  const url = `https://nodejs.org/dist/v${nodeVersion}/${archiveName}`;
  const tmpDir = path.join(stageDir, ".tmp-node");
  fs.mkdirSync(tmpDir, { recursive: true });

  const archivePath = path.join(tmpDir, archiveName);
  try {
    await downloadFile(url, archivePath);

    if (info.isWin) {
      const runtimeDir = path.join(stageDir, "runtime");
      fs.mkdirSync(runtimeDir, { recursive: true });
      if (process.platform === "win32") {
        run("powershell", [
          "-NoProfile",
          "-Command",
          `Expand-Archive -Path '${archivePath}' -DestinationPath '${tmpDir}' -Force`,
        ]);
      } else {
        run("unzip", ["-q", archivePath, `${folderName}/node.exe`, "-d", tmpDir]);
      }
      fs.copyFileSync(path.join(tmpDir, folderName, "node.exe"), path.join(runtimeDir, "node.exe"));
    } else {
      const runtimeBinDir = path.join(stageDir, "runtime", "bin");
      fs.mkdirSync(runtimeBinDir, { recursive: true });
      const tarFlags = info.ext === "tar.xz" ? ["-xJf"] : ["-xzf"];
      run("tar", [...tarFlags, archivePath, "-C", tmpDir, `${folderName}/bin/node`]);
      const destNode = path.join(runtimeBinDir, "node");
      fs.copyFileSync(path.join(tmpDir, folderName, "bin", "node"), destNode);
      fs.chmodSync(destNode, 0o755);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Write OS-appropriate launcher shims under <stageDir>/bin.
 * @param {string} target
 * @param {string} stageDir
 */
function writeLaunchers(target, stageDir) {
  const binDir = path.join(stageDir, "bin");
  fs.mkdirSync(binDir, { recursive: true });

  if (TARGETS[target].isWin) {
    const cmdShim = [
      "@echo off",
      "setlocal",
      'set "TOOLSHED_HOME=%~dp0.."',
      'set "TOOLSHED_BUNDLED_NODE=%TOOLSHED_HOME%\\runtime\\node.exe"',
      '"%TOOLSHED_BUNDLED_NODE%" "%TOOLSHED_HOME%\\app\\bin\\toolshed.js" %*',
      "",
    ].join("\r\n");
    fs.writeFileSync(path.join(binDir, "toolshed.cmd"), cmdShim, "utf8");
  } else {
    const shShim = [
      "#!/usr/bin/env sh",
      "set -e",
      'SCRIPT="$0"',
      'while [ -L "$SCRIPT" ]; do',
      '  TARGET="$(readlink "$SCRIPT")"',
      '  case "$TARGET" in',
      '    /*) SCRIPT="$TARGET" ;;',
      '    *) SCRIPT="$(dirname "$SCRIPT")/$TARGET" ;;',
      "  esac",
      "done",
      'TOOLSHED_HOME="$(cd "$(dirname "$SCRIPT")/.." && pwd)"',
      'export TOOLSHED_BUNDLED_NODE="$TOOLSHED_HOME/runtime/bin/node"',
      'exec "$TOOLSHED_BUNDLED_NODE" "$TOOLSHED_HOME/app/bin/toolshed.js" "$@"',
      "",
    ].join("\n");
    const shPath = path.join(binDir, "toolshed");
    fs.writeFileSync(shPath, shShim, "utf8");
    fs.chmodSync(shPath, 0o755);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(opts.out);

  console.log(`Staging toolshed for ${opts.target} into ${outDir}...`);
  fs.rmSync(outDir, { recursive: true, force: true });
  const appDir = path.join(outDir, "app");
  fs.mkdirSync(appDir, { recursive: true });

  // 1. Ensure dev-context-mcp is compiled before copying
  const mcpDist = path.join(REPO_ROOT, "tools", "dev-context-mcp", "dist", "server.js");
  if (!fs.existsSync(mcpDist)) {
    console.log("Building tools/dev-context-mcp...");
    run("npm", ["--prefix", "tools/dev-context-mcp", "ci", "--ignore-scripts"]);
    run("npm", ["--prefix", "tools/dev-context-mcp", "run", "build"]);
  }

  // 2. Copy root metadata, bin, cli, and tools (without dev node_modules/tests)
  for (const file of ["package.json", "LICENSE", "README.md"]) {
    const src = path.join(REPO_ROOT, file);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(appDir, file));
  }
  const skipDirs = new Set(["node_modules", "test", ".git", ".github"]);
  copyDirFiltered(path.join(REPO_ROOT, "bin"), path.join(appDir, "bin"), skipDirs);
  copyDirFiltered(path.join(REPO_ROOT, "cli"), path.join(appDir, "cli"), skipDirs);
  copyDirFiltered(path.join(REPO_ROOT, "tools"), path.join(appDir, "tools"), skipDirs);

  // 3. Install production-only dependencies inside staged app
  console.log("Installing production dependencies in staged app...");
  run("npm", ["--prefix", path.join(appDir, "tools", "dev-context-mcp"), "ci", "--omit=dev", "--ignore-scripts"]);
  run("npm", ["--prefix", path.join(appDir, "tools", "repo-pack"), "ci", "--omit=dev", "--ignore-scripts"]);

  // 4. Write launcher shims
  writeLaunchers(opts.target, outDir);

  // 5. Stage Node.js runtime binary
  if (!opts.skipNode) {
    await stageNodeRuntime(opts.target, opts.nodeVersion, outDir);
  } else {
    console.log("Skipping Node.js runtime download (--skip-node).");
  }

  console.log(`Staging complete: ${outDir}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
