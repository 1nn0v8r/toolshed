#!/usr/bin/env node
// @ts-check
import { run } from "./main.js";

const code = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
});
process.exitCode = code;
