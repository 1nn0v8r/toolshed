// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { normalizeRawLog, redactSecrets, stripAnsi, stripTimestampPrefix } from "../src/sanitize.js";
import { extractStackTraces } from "../src/stacks.js";
import { analyzeLog, fingerprintLine } from "../src/analyze.js";
import { formatJson, formatMarkdown, formatText } from "../src/report.js";
import { run } from "../src/main.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(HERE, "..", "src", "cli.js");

describe("sanitize", () => {
  it("strips ANSI CSI, OSC-8 hyperlinks, and collapses carriage-return progress spam", () => {
    const raw = [
      "\u001b[32mDownloading\u001b[0m 10%\rDownloading 50%\rDownloading 100%",
      "\u001b]8;;https://example.com\u0007Build docs\u001b]8;;\u0007 complete",
    ].join("\n");

    const norm = normalizeRawLog(raw);
    assert.equal(norm.lines[0], "Downloading 100%");
    assert.equal(norm.lines[1], "Build docs complete");
    assert.equal(norm.collapsedProgressLines, 2);
    assert.equal(stripAnsi("\u001b[31mFAIL\u001b[39m"), "FAIL");
  });

  it("strips CI and logger timestamp prefixes", () => {
    const gh = stripTimestampPrefix("2026-12-06T08:00:00.1234567Z ##[error]Build failed");
    assert.equal(gh.hadTimestamp, true);
    assert.equal(gh.line, "##[error]Build failed");

    const br = stripTimestampPrefix("[08:12:34.567] ERROR: connection refused");
    assert.equal(br.hadTimestamp, true);
    assert.equal(br.line, "ERROR: connection refused");
  });

  it("redacts tokens, bearer headers, URL passwords, and env secrets without altering placeholders", () => {
    // Construct synthetic credential strings dynamically so secret scanners ignore test fixtures.
    const ghTok = ["ghp", "_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const awsKey = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const skKey = ["sk-", "proj-", "abcdefghijklmnopqrstuvwx"].join("");
    const bearer = ["Authorization: Bearer ", "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig"].join("");
    const dbUrl = ["postgres://appuser:", "s3cr3tP4ssword", "@db.internal:5432/prod"].join("");
    const envVar = ["API_TOKEN=", "superSecretValue12345"].join("");
    const placeholder = "API_TOKEN=<your-token>";

    const input = [ghTok, awsKey, skKey, bearer, dbUrl, envVar, placeholder].join("\n");
    const res = redactSecrets(input);

    assert.equal(res.redactedCount, 6);
    assert.ok(!res.text.includes(ghTok));
    assert.ok(!res.text.includes(awsKey));
    assert.ok(!res.text.includes(skKey));
    assert.ok(!res.text.includes("eyJhbGci"));
    assert.ok(!res.text.includes("s3cr3tP4ssword"));
    assert.ok(!res.text.includes("superSecretValue12345"));
    assert.ok(res.text.includes("[REDACTED:github-token]"));
    assert.ok(res.text.includes("[REDACTED:aws-key]"));
    assert.ok(res.text.includes("[REDACTED:api-key]"));
    assert.ok(res.text.includes("postgres://appuser:[REDACTED:password]@db.internal:5432/prod"));
    assert.ok(res.text.includes(placeholder));
  });
});

describe("stack trace extraction and folding", () => {
  it("folds consecutive vendor/internal frames in Node.js stack traces and deduplicates repeats", () => {
    const lines = [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at getUser (/app/src/auth.js:42:11)",
      "    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)",
      "    at next (/app/node_modules/express/lib/router/route.js:144:13)",
      "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
      "    at async handleRequest (/app/src/server.js:18:3)",
      "other line",
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at getUser (/app/src/auth.js:42:11)",
      "    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)",
      "    at next (/app/node_modules/express/lib/router/route.js:144:13)",
      "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
      "    at async handleRequest (/app/src/server.js:18:3)",
    ];

    const res = extractStackTraces(lines, { foldVendor: true });
    assert.equal(res.traces.length, 1);
    assert.equal(res.traces[0].kind, "node");
    assert.equal(res.traces[0].count, 2);
    const rendered = res.traces[0].renderedLines.join("\n");
    assert.ok(rendered.includes("at getUser (/app/src/auth.js:42:11)"));
    assert.ok(rendered.includes("[3 internal/vendor frames collapsed]"));
    assert.ok(rendered.includes("at async handleRequest (/app/src/server.js:18:3)"));
  });

  it("parses Python tracebacks and folds site-packages frames", () => {
    const lines = [
      "Traceback (most recent call last):",
      '  File "/app/main.py", line 10, in run',
      "    client.fetch()",
      '  File "/venv/lib/python3.12/site-packages/httpx/_client.py", line 88, in fetch',
      "    return self._send()",
      '  File "/venv/lib/python3.12/site-packages/httpcore/_sync.py", line 41, in _send',
      "    raise ConnectError()",
      "httpx.ConnectError: All connection attempts failed",
    ];

    const res = extractStackTraces(lines, { foldVendor: true });
    assert.equal(res.traces.length, 1);
    assert.equal(res.traces[0].kind, "python");
    const rendered = res.traces[0].renderedLines.join("\n");
    assert.ok(rendered.includes('File "/app/main.py"'));
    assert.ok(rendered.includes("[2 internal/vendor frames collapsed]"));
    assert.ok(rendered.includes("httpx.ConnectError: All connection attempts failed"));
  });

  it("parses Go panics and Rust backtraces", () => {
    const lines = [
      "panic: runtime error: index out of range [3] with length 2",
      "goroutine 1 [running]:",
      "main.processItem(...)",
      "\t/app/cmd/worker/main.go:54 +0x1a4",
      "net/http.serverHandler.ServeHTTP(...)",
      "\t/usr/local/go/src/net/http/server.go:2938 +0x8e",
      "runtime.main()",
      "\t/usr/local/go/src/runtime/proc.go:267 +0x2bb",
      "",
      "thread 'worker' panicked at src/parser.rs:19:9:",
      "stack backtrace:",
      "   0: std::panicking::begin_panic",
      "   1: core::panicking::panic_fmt",
      "   2: myapp::parser::parse",
      "             at ./src/parser.rs:19:9",
    ];

    const res = extractStackTraces(lines, { foldVendor: true });
    assert.equal(res.traces.length, 2);
    assert.equal(res.traces[0].kind, "go");
    assert.equal(res.traces[1].kind, "rust");
    assert.ok(res.traces[0].renderedLines.join("\n").includes("[2 internal/vendor frames collapsed]"));
    assert.ok(res.traces[1].renderedLines.join("\n").includes("myapp::parser::parse"));
  });
});

describe("analyzeLog and reporting", () => {
  it("tracks CI sections, deduplicates noisy errors, and enforces token budget", () => {
    const lines = [
      "2026-12-06T08:00:01Z ##[group]Install dependencies",
      "2026-12-06T08:00:02Z added 412 packages in 5s",
      "2026-12-06T08:00:03Z 55 packages are looking for funding",
      "2026-12-06T08:00:04Z ##[endgroup]",
      "2026-12-06T08:00:05Z ##[group]Run typecheck",
      "2026-12-06T08:00:06Z > app@1.0.0 typecheck",
      "2026-12-06T08:00:07Z Checking workspace packages...",
    ];
    for (let i = 1; i <= 25; i++) {
      lines.push(`2026-12-06T08:00:08Z src/handler.ts(${i},5): error TS2322: Type 'number' is not assignable to type 'string' (req ${i})`);
    }
    lines.push("2026-12-06T08:00:09Z ##[warning]Deprecated config option used");
    lines.push("2026-12-06T08:00:10Z ##[error]Process completed with exit code 1");

    const analysis = analyzeLog(lines.join("\n"));
    assert.equal(analysis.hasFailures, true);
    assert.equal(analysis.exitCode, 1);
    assert.equal(analysis.errors.length, 2);
    assert.equal(analysis.errors[0].level, "fatal");
    assert.equal(analysis.errors[1].count, 25);
    assert.equal(analysis.errors[1].section, "app@1.0.0 typecheck");
    assert.equal(analysis.warnings.length, 1);

    const text = formatText(analysis, { maxTokens: 400, sourceLabel: "ci.log" });
    assert.ok(text.includes("Status: FAIL (exit 1)"));
    assert.ok(text.includes("(x25)"));
    assert.ok(text.includes("Saved:"));

    const md = formatMarkdown(analysis, { maxTokens: 400, sourceLabel: "ci.log" });
    assert.ok(md.includes("## log-brief: `ci.log`"));
    assert.ok(md.includes("### Unique errors"));

    const json = JSON.parse(formatJson(analysis, { sourceLabel: "ci.log" }));
    assert.equal(json.status, "fail");
    assert.equal(json.stats.uniqueErrorCount, 2);

    // Budget 0 = summary only
    const zero = formatText(analysis, { maxTokens: 0 });
    assert.ok(!zero.includes("Unique errors:"));
    assert.ok(zero.includes("omitted for budget:"));
  });

  it("normalizes dynamic values in fingerprintLine", () => {
    const a = fingerprintLine("Error at 0x7fff12ab in req 550e8400-e29b-41d4-a716-446655440000 on 10.0.0.1:8080 attempt 3");
    const b = fingerprintLine("Error at 0xdeadbeef in req 11111111-2222-3333-4444-555555555555 on 192.168.1.9:9000 attempt 99");
    assert.equal(a, b);
  });
});

describe("CLI integration", () => {
  it("reads from file, supports --fail-on-error, and loads .log-brief.json", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "log-brief-test-"));
    try {
      const logPath = path.join(tmp, "build.log");
      fs.writeFileSync(
        logPath,
        "step 1 ok\nERROR: database migration failed\nWARN: slow query\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmp, ".log-brief.json"),
        JSON.stringify({ includeWarnings: false, maxTokens: 600 }),
        "utf8"
      );

      let out = "";
      let err = "";
      const code = await run(["--file", "build.log", "--fail-on-error"], {
        cwd: tmp,
        stdout: (s) => {
          out += s;
        },
        err: (s) => {
          err += s;
        },
      });
      assert.equal(err, "");
      assert.equal(code, 1);
      assert.ok(out.includes("database migration failed"));
      assert.ok(!out.includes("Warnings:"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("wraps commands with `-- <cmd>` and handles --quiet-pass", async () => {
    let passOut = "";
    const passCode = await run(
      ["--quiet-pass", "--", process.execPath, "-e", "console.log('all good')"],
      {
        cwd: process.cwd(),
        stdout: (s) => {
          passOut += s;
        },
      }
    );
    assert.equal(passCode, 0);
    assert.match(passOut, /^.*PASS \(exit 0,/);

    let failOut = "";
    const failCode = await run(
      ["--", process.execPath, "-e", "console.error('Error: boom'); process.exit(3);"],
      {
        cwd: process.cwd(),
        stdout: (s) => {
          failOut += s;
        },
      }
    );
    assert.equal(failCode, 3);
    assert.ok(failOut.includes("Status: FAIL (exit 3)"));
    assert.ok(failOut.includes("Error: boom"));
  });

  it("executes via cli.js over stdin and reports usage errors with exit code 2", () => {
    const ok = spawnSync(process.execPath, [CLI_PATH, "--format", "json", "--stdin"], {
      input: "Error: bad config\n",
      encoding: "utf8",
    });
    assert.equal(ok.status, 0);
    const parsed = JSON.parse(ok.stdout);
    assert.equal(parsed.status, "fail");

    const bad = spawnSync(process.execPath, [CLI_PATH, "--format", "xml", "--stdin"], {
      input: "hello\n",
      encoding: "utf8",
    });
    assert.equal(bad.status, 2);
    assert.ok(bad.stderr.includes("Invalid --format"));
  });
});
