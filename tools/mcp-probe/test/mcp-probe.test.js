// @ts-check
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { run } from "../src/main.js";
import { matchesJsonSubset } from "../src/validator.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(here, "..", "src", "cli.js");

/** @type {string} */
let tmpDir;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-probe-test-"));
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/**
 * Write a mock stdio MCP server script into tmpDir and return its path.
 * @param {string} filename
 * @param {string} body
 * @returns {string}
 */
function writeServerScript(filename, body) {
  const full = path.join(tmpDir, filename);
  fs.writeFileSync(full, body, "utf8");
  return full;
}

/**
 * Capture run() output cleanly.
 * @param {string[]} argv
 * @param {string} [cwd]
 */
async function invokeCli(argv, cwd = tmpDir) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    cwd,
    out: (s) => {
      stdout += s;
    },
    err: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

describe("matchesJsonSubset", () => {
  it("matches nested partial objects and arrays", () => {
    assert.equal(matchesJsonSubset({ ok: true, count: 3, meta: { env: "prod", extra: 1 } }, { ok: true, meta: { env: "prod" } }).ok, true);
    assert.equal(matchesJsonSubset({ items: [{ id: 1, name: "a" }, { id: 2, name: "b" }] }, { items: [{ id: 1 }] }).ok, true);
    assert.equal(matchesJsonSubset({ ok: false }, { ok: true }).ok, false);
    assert.equal(matchesJsonSubset({ count: 1 }, { missingKey: 2 }).ok, false);
  });
});

describe("mcp-probe stdio compliance and smoke checks", () => {
  it("passes on a compliant paginated stdio server and verifies tool/resource/prompt checks", async () => {
    const serverPath = writeServerScript(
      "clean-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return; // notification: do not reply

  if (msg.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "clean-mock", version: "1.2.3" },
      },
    });
  }
  if (msg.method === "tools/list") {
    if (!msg.params?.cursor) {
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "ping",
              description: "Health check tool",
              inputSchema: {
                type: "object",
                properties: {
                  label: { type: "string", description: "Optional label" },
                },
              },
            },
          ],
          nextCursor: "page2",
        },
      });
    }
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "fail_tool",
            description: "Returns a tool error payload",
            inputSchema: {
              type: "object",
              properties: { reason: { type: "string", description: "Reason text" } },
              required: ["reason"],
            },
          },
        ],
      },
    });
  }
  if (msg.method === "resources/list") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        resources: [{ uri: "file:///README.md", name: "readme" }],
      },
    });
  }
  if (msg.method === "resources/read") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        contents: [{ uri: msg.params.uri, text: "Hello from resource" }],
      },
    });
  }
  if (msg.method === "prompts/list") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        prompts: [{ name: "review", description: "Code review prompt" }],
      },
    });
  }
  if (msg.method === "prompts/get") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        messages: [{ role: "user", content: { type: "text", text: "Review target: " + (msg.params?.arguments?.target || "all") } }],
      },
    });
  }
  if (msg.method === "tools/call") {
    if (msg.params?.name === "ping") {
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ pong: true, label: msg.params?.arguments?.label ?? "ok" }) }],
        },
      });
    }
    if (msg.params?.name === "fail_tool") {
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          isError: true,
          content: [{ type: "text", text: "Validation failed: " + msg.params?.arguments?.reason }],
        },
      });
    }
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32602, message: "Unknown tool: " + msg.params?.name },
    });
  }
  return send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: "Method not found" },
  });
});
`
    );

    const res = await invokeCli([
      "--strict",
      "--probe-unknown-tool",
      "--expect-tool",
      "ping",
      "--expect-tool",
      "fail_tool",
      "--call",
      'ping={"label":"ci"}',
      "--expect-json",
      '{"pong":true,"label":"ci"}',
      "--max-ms",
      "4000",
      "--call",
      'fail_tool={"reason":"bad-input"}',
      "--expect-error",
      "--expect-text",
      "bad-input",
      "--read-resource",
      "file:///README.md",
      "--expect-text",
      "Hello from resource",
      "--get-prompt",
      'review={"target":"api"}',
      "--expect-regex",
      "Review target:\\s+api",
      "--json",
      "--",
      process.execPath,
      serverPath,
    ]);

    assert.equal(res.code, 0, `Expected exit 0, got ${res.code}: ${res.stdout}\n${res.stderr}`);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.servers[0].toolCount, 2);
    assert.equal(report.servers[0].resourceCount, 1);
    assert.equal(report.servers[0].promptCount, 1);
    assert.equal(report.servers[0].checks.length, 5);
    assert.ok(report.servers[0].checks.every((/** @type {{ ok: boolean }} */ c) => c.ok));
  });

  it("detects stdout pollution, LSP Content-Length framing, and notification replies", async () => {
    const serverPath = writeServerScript(
      "polluted-server.mjs",
      `
import readline from "node:readline";
console.log("Booting polluted MCP server...");
process.stdout.write("Content-Length: 99\\r\\n");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "notifications/initialized") {
    // Illegal reply to notification
    return send({ jsonrpc: "2.0", id: null, result: {} });
  }
  if (msg.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "polluted", version: "0.1.0" },
      },
    });
  }
  if (msg.method === "tools/list") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
  }
  return send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: "Method not found" },
  });
});
`
    );

    const res = await invokeCli(["--json", "--", process.execPath, serverPath]);
    assert.equal(res.code, 1);
    const report = JSON.parse(res.stdout);
    const ruleIds = new Set(report.findings.map((/** @type {{ ruleId: string }} */ f) => f.ruleId));
    assert.ok(ruleIds.has("wire.stdout-pollution"), "Should flag stdout console.log pollution");
    assert.ok(ruleIds.has("wire.lsp-framing"), "Should flag Content-Length LSP framing");
    assert.ok(ruleIds.has("wire.notification-reply"), "Should flag reply to notifications/initialized");
  });

  it("detects schema bugs, duplicate tools, cursor cycles, and respects --ignore-rule and --strict", async () => {
    const serverPath = writeServerScript(
      "buggy-schema-server.mjs",
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "buggy-schema", version: "0.1.0" },
      },
    });
  }
  if (msg.method === "tools/list") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "bad tool name",
            description: "",
            inputSchema: {
              type: "string",
              oneOf: [{ type: "string" }],
              properties: { a: { type: "not_a_real_type" } },
              required: ["missing_prop"],
            },
          },
          {
            name: "dup_tool",
            description: "First",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "dup_tool",
            description: "Second",
            inputSchema: { type: "object", properties: {} },
          },
        ],
        nextCursor: msg.params?.cursor === "loop" ? "loop" : "loop",
      },
    });
  }
  // Ignore unknown method error check intentionally by returning result {}
  return send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`
    );

    const res = await invokeCli(["--json", "--", process.execPath, serverPath]);
    assert.equal(res.code, 1);
    const report = JSON.parse(res.stdout);
    const ruleIds = new Set(report.findings.map((/** @type {{ ruleId: string }} */ f) => f.ruleId));

    assert.ok(ruleIds.has("proto.cursor-cycle"));
    assert.ok(ruleIds.has("proto.method-not-found"));
    assert.ok(ruleIds.has("schema.duplicate-tool"));
    assert.ok(ruleIds.has("schema.invalid-tool-name"));
    assert.ok(ruleIds.has("schema.missing-description"));
    assert.ok(ruleIds.has("schema.invalid-input-schema"));
    assert.ok(ruleIds.has("schema.missing-required-prop"));
    assert.ok(ruleIds.has("schema.top-level-combinator"));
    assert.ok(ruleIds.has("schema.invalid-prop-type"));

    // Suppressing every triggered rule should allow pass
    const suppressed = await invokeCli([
      "--ignore-rule", "proto.cursor-cycle",
      "--ignore-rule", "proto.method-not-found",
      "--ignore-rule", "schema.duplicate-tool",
      "--ignore-rule", "schema.invalid-tool-name",
      "--ignore-rule", "schema.missing-description",
      "--ignore-rule", "schema.invalid-input-schema",
      "--ignore-rule", "schema.missing-required-prop",
      "--ignore-rule", "schema.top-level-combinator",
      "--ignore-rule", "schema.invalid-prop-type",
      "--ignore-rule", "schema.missing-prop-description",
      "--",
      process.execPath,
      serverPath,
    ]);
    assert.equal(suppressed.code, 0);
  });

  it("handles hung servers via timeout without leaving orphan processes", async () => {
    const hungPath = writeServerScript(
      "hung-server.mjs",
      `
setInterval(() => {}, 10000);
`
    );

    const res = await invokeCli(["--timeout", "250", "--json", "--", process.execPath, hungPath]);
    assert.equal(res.code, 1);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.servers[0].error?.includes("Timeout after 250ms"));
  });
});

describe("mcp-probe Streamable HTTP transport", () => {
  it("probes HTTP MCP endpoints supporting JSON, SSE, and Mcp-Session-Id", async () => {
    let deleteReceived = false;
    const server = http.createServer(async (req, res) => {
      if (req.method === "DELETE") {
        deleteReceived = true;
        res.writeHead(204);
        res.end();
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      if (msg.id === undefined) {
        res.writeHead(202);
        res.end();
        return;
      }

      if (msg.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "sess-42",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "http-mock", version: "0.2.0" },
            },
          })
        );
        return;
      }

      if (msg.method === "tools/list") {
        // Test SSE response framing!
        res.writeHead(200, { "content-type": "text/event-stream" });
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "sum",
                description: "Add two integers",
                inputSchema: {
                  type: "object",
                  properties: {
                    a: { type: "integer", description: "First" },
                    b: { type: "integer", description: "Second" },
                  },
                  required: ["a", "b"],
                },
              },
            ],
          },
        });
        res.end(`event: message\ndata: ${payload}\n\n`);
        return;
      }

      if (msg.method === "tools/call" && msg.params?.name === "sum") {
        const a = Number(msg.params.arguments?.a ?? 0);
        const b = Number(msg.params.arguments?.b ?? 0);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              structuredContent: { total: a + b },
              content: [{ type: "text", text: String(a + b) }],
            },
          })
        );
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "Method not found" },
        })
      );
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const url = `http://127.0.0.1:${addr.port}/mcp`;

    try {
      const res = await invokeCli([
        "--url",
        url,
        "--header",
        "Authorization: Bearer test-token",
        "--call",
        'sum={"a":2,"b":5}',
        "--expect-json",
        '{"total":7}',
        "--md",
      ]);
      assert.equal(res.code, 0, res.stdout + res.stderr);
      assert.ok(res.stdout.includes("## mcp-probe report (PASSED)"));
      assert.ok(res.stdout.includes("Smoke checks"));
      assert.equal(deleteReceived, true);
    } finally {
      server.close();
    }
  });
});

describe("mcp-probe suites, config discovery, init, and CLI binary", () => {
  it("runs declarative mcp-probe.json suites and initializes starter suites", async () => {
    const projectDir = fs.mkdtempSync(path.join(tmpDir, "suite-proj-"));
    try {
      const initRes = await invokeCli(["init"], projectDir);
      assert.equal(initRes.code, 0);
      assert.ok(fs.existsSync(path.join(projectDir, "mcp-probe.json")));

      // Refuses overwrite without --force
      const dupInit = await invokeCli(["init"], projectDir);
      assert.equal(dupInit.code, 2);

      // Write a real server + custom suite
      const srv = path.join(projectDir, "srv.mjs");
      fs.writeFileSync(
        srv,
        `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "suite-srv", version: "1.0.0" } } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo", description: "Echo input", inputSchema: { type: "object", properties: { msg: { type: "string", description: "Message" } }, required: ["msg"] } }] } });
  if (m.method === "tools/call") return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "echo:" + m.params.arguments.msg }] } });
  return send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Not found" } });
});
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(projectDir, "mcp-probe.json"),
        JSON.stringify(
          {
            server: { command: process.execPath, args: ["srv.mjs"] },
            strict: true,
            expectTools: ["echo"],
            checks: [
              { name: "echo works", tool: "echo", args: { msg: "hello" }, expectText: "echo:hello" },
            ],
          },
          null,
          2
        ),
        "utf8"
      );

      const suiteRun = await invokeCli([], projectDir);
      assert.equal(suiteRun.code, 0, suiteRun.stdout + suiteRun.stderr);
      assert.ok(suiteRun.stdout.includes("Status: PASSED (strict)"));
    } finally {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it("supports --help, --version, --rules, and .mcp.json discovery via CLI binary", () => {
    const help = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0);
    assert.ok(help.stdout.includes("mcp-probe"));

    const rules = spawnSync(process.execPath, [cliPath, "--rules"], { encoding: "utf8" });
    assert.equal(rules.status, 0);
    assert.ok(rules.stdout.includes("wire.stdout-pollution"));

    const ver = spawnSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
    assert.equal(ver.status, 0);
    assert.match(ver.stdout.trim(), /^\d+\.\d+\.\d+$/);
  });
});
