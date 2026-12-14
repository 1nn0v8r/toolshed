// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/main.js";
import {
  extractLocalPath,
  isApiCallPath,
  normalizeRoutePath,
  pathsMatch,
} from "../src/normalize.js";
import { parseOpenApiText } from "../src/extract-openapi.js";

/**
 * Create a temporary fixture directory populated with relative files.
 * @param {Record<string, string>} files
 * @returns {string}
 */
function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-check-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

/**
 * Capture stdout/stderr from `run(argv)`.
 * @param {string[]} argv
 * @param {string} [cwd]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
async function invokeCli(argv, cwd) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const code = await run(argv, {
    cwd,
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
  });
  return { code, stdout: out.join("\n"), stderr: err.join("\n") };
}

describe("normalize helpers", () => {
  it("normalizes Express, OpenAPI, Next.js, and template params identically", () => {
    const a = normalizeRoutePath("/api/users/:userId/orders?limit=10");
    const b = normalizeRoutePath("/api/users/{id}/orders/");
    const c = normalizeRoutePath("/api/users/[id]/orders");
    const d = normalizeRoutePath("/api/users/${encodeURIComponent(uid)}/orders");

    assert.equal(a.normalizedPath, "/api/users/:param/orders");
    assert.equal(b.normalizedPath, "/api/users/:param/orders");
    assert.equal(c.normalizedPath, "/api/users/:param/orders");
    assert.equal(d.normalizedPath, "/api/users/:param/orders");
    assert.ok(pathsMatch(a.normalizedPath, b.normalizedPath));
    assert.ok(pathsMatch(a.normalizedPath, c.normalizedPath));
    assert.ok(pathsMatch(a.normalizedPath, d.normalizedPath));
  });

  it("ignores external URLs unless matched by localhost or configured baseUrls", () => {
    assert.equal(extractLocalPath("https://api.github.com/users/octocat"), null);
    assert.equal(
      extractLocalPath("http://127.0.0.1:4317/api/state"),
      "/api/state"
    );
    assert.equal(
      extractLocalPath("https://api.myapp.dev/api/v1/items", ["https://api.myapp.dev"]),
      "/api/v1/items"
    );
    assert.equal(
      extractLocalPath("${API_BASE}/api/items"),
      "/api/items"
    );
  });

  it("filters static assets outside API prefixes", () => {
    assert.equal(isApiCallPath("/assets/logo.png", ["/api"]), false);
    assert.equal(isApiCallPath("/locales/en.json", ["/api"]), false);
    assert.equal(isApiCallPath("/api/users", ["/api"]), true);
  });
});

describe("cross-file Express & frontend fetch detection", () => {
  it("resolves cross-file router mounts and passes when frontend matches", async () => {
    const dir = makeTempRepo({
      "server/routes/users.js": `
        import express from "express";
        const router = express.Router();
        router.get("/", (req, res) => res.json({ users: [] }));
        router.get("/:id", (req, res) => res.json({ id: req.params.id }));
        router.post("/:id/invite", (req, res) => res.json({ ok: true }));
        export default router;
      `,
      "server/app.js": `
        import express from "express";
        import usersRouter from "./routes/users.js";
        const app = express();
        app.use("/api/users", usersRouter);
        app.route("/api/settings").get((req, res) => res.json({})).put((req, res) => res.json({}));
      `,
      "web/client.ts": `
        export async function loadUser(id: string) {
          await fetch("/api/users");
          await fetch(\`/api/users/\${id}\`);
          await fetch(\`/api/users/\${id}/invite\`, { method: "POST" });
          await fetch("/api/settings");
          await fetch("/api/settings", { method: "PUT" });
          // External call should be ignored
          await fetch("https://example.com/status");
        }
      `,
    });

    try {
      const res = await invokeCli(["check", "--json", dir]);
      assert.equal(res.code, 0);
      const data = JSON.parse(res.stdout);
      assert.equal(data.ok, true);
      assert.equal(data.inventory.routes, 5);
      assert.equal(data.inventory.calls, 5);
      assert.equal(data.summary.error, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("catches broken-client-call with fuzzy suggestion and method-mismatch", async () => {
    const dir = makeTempRepo({
      "src/server.js": `
        import express from "express";
        const app = express();
        app.get("/api/users", (req, res) => res.json([]));
        app.post("/api/preview-config", (req, res) => res.json({}));
      `,
      "src/ui.js": `
        export async function run() {
          // method mismatch: GET instead of POST
          await fetch("/api/preview-config");
          // typo in path: /api/user instead of /api/users
          await fetch("/api/user");
          // commented out broken call must be ignored
          // await fetch("/api/never-called");
        }
      `,
    });

    try {
      const res = await invokeCli(["check", "--json", dir]);
      assert.equal(res.code, 1);
      const data = JSON.parse(res.stdout);
      assert.equal(data.ok, false);
      assert.equal(data.summary.error, 2);

      const mismatch = data.findings.find((/** @type {any} */ f) => f.rule === "method-mismatch");
      assert.ok(mismatch);
      assert.equal(mismatch.route, "/api/preview-config");

      const broken = data.findings.find((/** @type {any} */ f) => f.rule === "broken-client-call");
      assert.ok(broken);
      assert.equal(broken.route, "/api/user");
      assert.match(broken.suggestion, /GET \/api\/users/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("raw Node http + HTML wrapper + multi-framework extraction", () => {
  it("extracts raw Node http routes and HTML local fetch wrapper calls", async () => {
    const dir = makeTempRepo({
      "server.js": `
        import http from "node:http";
        http.createServer((req, res) => {
          const url = new URL(req.url, "http://localhost");
          const method = req.method || "GET";
          if (method === "GET" && url.pathname === "/api/state") return res.end("{}");
          if (method === "POST" && url.pathname === "/api/connect") return res.end("{}");
        });
      `,
      "index.html": `
        <!doctype html>
        <html>
          <body>
            <script>
              async function api(path, body) {
                const res = await fetch(path, body ? { method: "POST", body: JSON.stringify(body) } : undefined);
                return res.json();
              }
              async function init() {
                await api("/api/state");
                await api("/api/connect", { clientId: "cursor" });
              }
            </script>
          </body>
        </html>
      `,
    });

    try {
      const res = await invokeCli(["check", "--json", dir]);
      assert.equal(res.code, 0);
      const data = JSON.parse(res.stdout);
      assert.equal(data.inventory.routes, 2);
      assert.equal(data.inventory.calls, 2);
      assert.equal(data.summary.error, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("extracts Next.js App Router, FastAPI, and Go routes", async () => {
    const dir = makeTempRepo({
      "src/app/api/orders/[id]/route.ts": `
        export async function GET() { return Response.json({}); }
        export async function DELETE() { return Response.json({}); }
      `,
      "backend/main.py": `
        from fastapi import APIRouter
        router = APIRouter(prefix="/api/v1")
        @router.get("/items/{item_id}")
        def get_item(item_id: str):
            return {}
      `,
      "cmd/api/routes.go": `
        package main
        func register(r any) {
          g := r.Group("/api/go")
          g.POST("/jobs", handleJobs)
        }
      `,
      "web/calls.ts": `
        import axios from "axios";
        export async function testCalls(id: string) {
          await fetch(\`/api/orders/\${id}\`);
          await axios.delete(\`/api/orders/\${id}\`);
          await axios.get(\`/api/v1/items/\${id}\`);
          await axios.post("/api/go/jobs", { name: "build" });
        }
      `,
    });

    try {
      const res = await invokeCli(["check", "--json", dir]);
      assert.equal(res.code, 0);
      const data = JSON.parse(res.stdout);
      assert.equal(data.inventory.routes, 4);
      assert.equal(data.inventory.calls, 4);
      assert.equal(data.summary.error, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("OpenAPI YAML & JSON contract checking", () => {
  it("parses YAML OpenAPI with $ref, catches spec drift and payload drift", async () => {
    const yaml = `
openapi: 3.0.3
servers:
  - url: /api
paths:
  /users:
    post:
      operationId: createUser
      requestBody:
        required: true
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/CreateUser'
      responses:
        '201':
          description: Created
          content:
            application/json:
              schema:
                type: object
                properties:
                  id:
                    type: string
                  email:
                    type: string
  /legacy:
    get:
      operationId: getLegacy
components:
  schemas:
    CreateUser:
      type: object
      required: [email, role]
      properties:
        email:
          type: string
        role:
          type: string
`;
    const parsed = parseOpenApiText("openapi.yaml", yaml);
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0].requiredRequestFields, ["email", "role"]);
    assert.deepEqual(parsed[0].responseFields, ["id", "email"]);

    const dir = makeTempRepo({
      "openapi.yaml": yaml,
      "server.js": `
        app.post("/api/users", (req, res) => res.json({ id: "1" }));
        app.get("/api/hidden", (req, res) => res.json({ ok: true }));
      `,
      "client.js": `
        // Missing required 'role' field
        fetch("/api/users", {
          method: "POST",
          body: JSON.stringify({ email: "dev@example.com" })
        });
      `,
    });

    try {
      const res = await invokeCli(["check", "--strict", "--json", dir]);
      assert.equal(res.code, 1);
      const data = JSON.parse(res.stdout);
      const rules = new Set(data.findings.map((/** @type {any} */ f) => f.rule));
      assert.ok(rules.has("payload-drift"));
      assert.ok(rules.has("spec-missing-route"));
      assert.ok(rules.has("undocumented-route"));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("git diff breaking contract detection", () => {
  it("flags removed routes, method changes, and breaking OpenAPI changes", async () => {
    const dir = makeTempRepo({
      "openapi.json": JSON.stringify(
        {
          openapi: "3.0.0",
          paths: {
            "/api/orders": {
              get: {
                responses: {
                  "200": {
                    content: {
                      "application/json": {
                        schema: {
                          type: "object",
                          properties: { id: { type: "string" }, total: { type: "number" } },
                        },
                      },
                    },
                  },
                },
              },
              post: {
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        required: ["items"],
                        properties: { items: { type: "array" } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        null,
        2
      ),
      "server.js": `
        app.get("/api/orders", (req, res) => res.json({}));
        app.post("/api/orders", (req, res) => res.json({}));
        app.delete("/api/orders/:id", (req, res) => res.json({}));
      `,
    });

    try {
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
      execFileSync("git", ["add", "."], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });

      // Mutate working tree with breaking changes:
      // 1. Remove DELETE /api/orders/:id
      // 2. Add required request field 'currency' to POST /api/orders
      // 3. Remove response field 'total' from GET /api/orders
      fs.writeFileSync(
        path.join(dir, "server.js"),
        `
        app.get("/api/orders", (req, res) => res.json({}));
        app.post("/api/orders", (req, res) => res.json({}));
        `,
        "utf8"
      );
      fs.writeFileSync(
        path.join(dir, "openapi.json"),
        JSON.stringify(
          {
            openapi: "3.0.0",
            paths: {
              "/api/orders": {
                get: {
                  responses: {
                    "200": {
                      content: {
                        "application/json": {
                          schema: {
                            type: "object",
                            properties: { id: { type: "string" } },
                          },
                        },
                      },
                    },
                  },
                },
                post: {
                  requestBody: {
                    content: {
                      "application/json": {
                        schema: {
                          type: "object",
                          required: ["items", "currency"],
                          properties: {
                            items: { type: "array" },
                            currency: { type: "string" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          null,
          2
        ),
        "utf8"
      );

      const res = await invokeCli(["diff", "--base", "HEAD", "--json", dir]);
      assert.equal(res.code, 1);
      const data = JSON.parse(res.stdout);
      const breaking = data.findings.filter(
        (/** @type {any} */ f) => f.rule === "breaking-contract-change"
      );
      assert.equal(breaking.length, 3);
      assert.ok(breaking.some((/** @type {any} */ f) => /removed/i.test(f.message)));
      assert.ok(breaking.some((/** @type {any} */ f) => /currency/.test(f.message)));
      assert.ok(breaking.some((/** @type {any} */ f) => /total/.test(f.message)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CLI subcommands and error handling", () => {
  it("supports init, routes, markdown output, and exits 2 on invalid flags", async () => {
    const dir = makeTempRepo({
      "server.js": `app.get("/api/ping", (req, res) => res.json({ ok: true }));`,
    });

    try {
      const initRes = await invokeCli(["init", dir]);
      assert.equal(initRes.code, 0);
      assert.ok(fs.existsSync(path.join(dir, ".contract-check.json")));

      const routesRes = await invokeCli(["routes", "--md", dir]);
      assert.equal(routesRes.code, 0);
      assert.match(routesRes.stdout, /\/api\/ping/);

      const badRes = await invokeCli(["--unknown-flag", dir]);
      assert.equal(badRes.code, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
