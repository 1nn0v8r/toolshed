#!/usr/bin/env node
// Bundles tools/dev-context-mcp into plugin/server/ as self-contained ESM
// chunks so the Claude Code plugin runs with zero npm install and stays under
// commit-guard's 1 MB per-file limit.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pkgDir, "..", "..");
const outDir = path.join(repoRoot, "plugin", "server");

const MAX_CHUNK_BYTES = 1024 * 1024; // 1 MB (matches commit-guard file.large)

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: {
    server: path.join(pkgDir, "src", "server.ts"),
  },
  outdir: outDir,
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node20",
  minify: true,
  charset: "ascii",
  outExtension: { ".js": ".mjs" },
  chunkNames: "chunks/[name]-[hash]",
  external: [
    "playwright",
    "playwright-core",
    "pg-native",
    "pg-cloudflare",
  ],
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
  logLevel: "info",
});

// Verify every emitted file is under the 1 MB commit-guard limit.
function walk(dir) {
  /** @type {string[]} */
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

let oversized = false;
const files = walk(outDir).sort();
for (const file of files) {
  const bytes = fs.statSync(file).size;
  const kb = (bytes / 1024).toFixed(1);
  const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
  console.log(`  ${rel} (${kb} KB)`);
  if (bytes >= MAX_CHUNK_BYTES) {
    console.error(`ERROR: ${rel} is ${kb} KB (limit: 1024 KB)`);
    oversized = true;
  }
}

if (oversized) {
  process.exit(1);
}
