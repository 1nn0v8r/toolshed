// @ts-check
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { scanTextForSecurity, RULES } from "../src/rules.js";
import { run } from "../src/main.js";

/** @param {string} src */
const scanJs = (src) => scanTextForSecurity(src, { file: "app.js", language: "js" });
/** @param {string} src */
const scanPy = (src) => scanTextForSecurity(src, { file: "app.py", language: "py" });

/**
 * Run `main.js` capturing stdout/stderr.
 * @param {string[]} argv
 * @param {string} cwd
 */
async function execCli(argv, cwd) {
  let stdout = "";
  let stderr = "";
  const code = await run(argv, {
    cwd,
    out: (s) => { stdout += s; },
    err: (s) => { stderr += s; },
  });
  return { code, stdout, stderr };
}

describe("sec-guard JS/TS security rules", () => {
  it("detects SQL injection via template literal and string concatenation, while allowing parameterized queries", () => {
    const bad = [
      "const r1 = await db.query(`SELECT * FROM users WHERE id = ${userId}`);",
      "const r2 = await pool.execute('DELETE FROM sessions WHERE sid = ' + sid);",
    ].join("\n");
    const findings = scanJs(bad);
    assert.equal(findings.filter((f) => f.ruleId === "sec.sql-injection").length, 2);

    const safe = [
      "const r1 = await db.query('SELECT * FROM users WHERE id = $1', [userId]);",
      "const r2 = await prisma.$queryRaw`SELECT * FROM users WHERE id = ${userId}`;",
    ].join("\n");
    assert.equal(scanJs(safe).length, 0);
  });

  it("detects command injection while ignoring RegExp.exec and static execFile/spawn", () => {
    const bad = [
      "exec(`rm -rf ${userDir}`);",
      "execSync('git log ' + branch);",
      "spawn('sh', ['-c', cmd], { shell: true });",
    ].join("\n");
    const findings = scanJs(bad).filter((f) => f.ruleId === "sec.command-injection");
    assert.equal(findings.length, 3);

    const safe = [
      "const m = /foo/.exec(input);",
      "const m2 = pattern.exec(line);",
      "execFile('git', ['status', '--porcelain']);",
      "execSync('npm --version');",
    ].join("\n");
    assert.equal(scanJs(safe).filter((f) => f.ruleId === "sec.command-injection").length, 0);
  });

  it("detects hardcoded fallback secrets on sensitive env vars, ignoring non-secret env vars", () => {
    const bad = [
      'const jwtSecret = process.env.JWT_SECRET || "dev-fallback";',
      'const apiKey = process.env["API_KEY"] ?? "placeholder-val";',
    ].join("\n");
    const findings = scanJs(bad).filter((f) => f.ruleId === "sec.hardcoded-fallback-secret");
    assert.equal(findings.length, 2);

    const safe = [
      'const port = process.env.PORT || "3000";',
      'const apiUrl = process.env.API_URL || "http://localhost:8080";',
      'const empty = process.env.JWT_SECRET || "";',
    ].join("\n");
    assert.equal(scanJs(safe).filter((f) => f.ruleId === "sec.hardcoded-fallback-secret").length, 0);
  });

  it("detects disabled TLS verification", () => {
    const bad = [
      "const agent = new https.Agent({ rejectUnauthorized: false });",
      'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";',
    ].join("\n");
    assert.equal(scanJs(bad).filter((f) => f.ruleId === "sec.tls-verify-disabled").length, 2);
  });

  it("detects dynamic eval, new Function, and string setTimeout", () => {
    const bad = [
      "const x = eval(userInput);",
      "const fn = new Function('a', body);",
      'setTimeout("alert(1)", 100);',
    ].join("\n");
    assert.equal(scanJs(bad).filter((f) => f.ruleId === "sec.code-eval").length, 3);

    const safe = [
      "const msg = 'do not call eval(x) in production';",
      "const r = page.eval(() => document.title);",
      "setTimeout(() => tick(), 100);",
    ].join("\n");
    assert.equal(scanJs(safe).filter((f) => f.ruleId === "sec.code-eval").length, 0);
  });

  it("detects DOM XSS sinks unless sanitized or cleared", () => {
    const bad = [
      "el.innerHTML = userBio;",
      "document.write(payload);",
      "return <div dangerouslySetInnerHTML={{ __html: html }} />;",
    ].join("\n");
    assert.equal(scanJs(bad).filter((f) => f.ruleId === "sec.xss-dom-sink").length, 3);

    const safe = [
      'el.innerHTML = "";',
      "el.innerHTML = DOMPurify.sanitize(userBio);",
      "return <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />;",
    ].join("\n");
    assert.equal(scanJs(safe).filter((f) => f.ruleId === "sec.xss-dom-sink").length, 0);
  });

  it("detects weak crypto and insecure Math.random() in security contexts", () => {
    const bad = [
      'const h = crypto.createHash("md5").update(pw).digest("hex");',
      'const c = crypto.createCipheriv("aes-128-ecb", key, iv);',
      "const resetToken = Math.random().toString(36).slice(2);",
    ].join("\n");
    const findings = scanJs(bad);
    assert.equal(findings.filter((f) => f.ruleId === "sec.weak-crypto").length, 2);
    assert.equal(findings.filter((f) => f.ruleId === "sec.insecure-random").length, 1);

    const safe = [
      'const h = crypto.createHash("sha256").update(pw).digest("hex");',
      "const jitterMs = Math.random() * 100;",
    ].join("\n");
    assert.equal(scanJs(safe).length, 0);
  });

  it("detects path traversal, SSRF, and permissive CORS with credentials", () => {
    const bad = [
      "app.get('/f', (req, res) => fs.readFileSync(path.join(BASE, req.query.name)));",
      "app.post('/proxy', (req, res) => fetch(req.body.url));",
      'app.use(cors({ origin: "*", credentials: true }));',
    ].join("\n");
    const findings = scanJs(bad);
    assert.equal(findings.filter((f) => f.ruleId === "sec.path-traversal").length, 1);
    assert.equal(findings.filter((f) => f.ruleId === "sec.ssrf-unvalidated-url").length, 1);
    assert.equal(findings.filter((f) => f.ruleId === "sec.permissive-cors").length, 1);

    const safePath = [
      "const safePath = path.resolve(BASE, String(req.query.name));",
      "if (!safePath.startsWith(BASE + path.sep)) return res.status(403).end();",
      "fs.readFileSync(safePath);",
    ].join("\n");
    assert.equal(scanJs(safePath).filter((f) => f.ruleId === "sec.path-traversal").length, 0);
  });

  it("ignores matches inside comments and regex literals, and honors inline suppressions", () => {
    const src = [
      "// eval(userInput) and rejectUnauthorized: false",
      "/* process.env.JWT_SECRET || 'dev' */",
      "const re = /eval\\(|rejectUnauthorized:\\s*false/;",
      "const ok = eval(expr); // sec-guard-ignore sec.code-eval",
      "// sec-guard-ignore",
      "const ok2 = new Function(dynamicBody);",
    ].join("\n");
    assert.equal(scanJs(src).length, 0);
  });
});

describe("sec-guard Python security rules", () => {
  it("detects Python SQLi, command injection, fallback secrets, TLS disabled, unsafe YAML/pickle, weak crypto, random, SSRF, path traversal, CORS", () => {
    const bad = [
      'cursor.execute(f"SELECT * FROM users WHERE name = \'{name}\'")',
      "os.system(f'ls {target}')",
      "subprocess.run(cmd, shell=True)",
      'secret_key = os.getenv("SECRET_KEY", "dev-fallback")',
      "requests.get('https://api.example.com', verify=False)",
      "data = pickle.loads(raw_bytes)",
      "cfg = yaml.load(raw_yaml)",
      "result = eval(expr)",
      "digest = hashlib.md5(pw.encode()).hexdigest()",
      "session_token = ''.join(random.choice('abc') for _ in range(16))",
      "content = open(request.args['path']).read()",
      "resp = requests.get(request.args['url'])",
      'app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_credentials=True)',
    ].join("\n");

    const findings = scanPy(bad);
    const ids = new Set(findings.map((f) => f.ruleId));
    for (const expected of [
      "sec.sql-injection",
      "sec.command-injection",
      "sec.hardcoded-fallback-secret",
      "sec.tls-verify-disabled",
      "sec.unsafe-deserialization",
      "sec.code-eval",
      "sec.weak-crypto",
      "sec.insecure-random",
      "sec.path-traversal",
      "sec.ssrf-unvalidated-url",
      "sec.permissive-cors",
    ]) {
      assert.ok(ids.has(expected), `Expected rule ${expected} to trigger`);
    }

    const safe = [
      "cursor.execute('SELECT * FROM users WHERE name = %s', (name,))",
      "subprocess.run(['ls', target], shell=False)",
      "cfg = yaml.load(raw_yaml, Loader=yaml.SafeLoader)",
      "checksum = hashlib.md5(blob, usedforsecurity=False).hexdigest()",
      "val = ast.literal_eval(raw_str)",
      "token = secrets.token_urlsafe(32)",
      "# eval(user_input)",
    ].join("\n");
    assert.equal(scanPy(safe).length, 0);
  });
});

describe("sec-guard CLI, config, output formats, and git diff modes", () => {
  it("supports init, rules, --json, --md, --sarif, --strict, and config ignoreRules", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sec-guard-cli-"));
    try {
      const initRes = await execCli(["init"], tmp);
      assert.equal(initRes.code, 0);
      assert.ok(fs.existsSync(path.join(tmp, ".sec-guard.json")));

      const initAgain = await execCli(["init"], tmp);
      assert.equal(initAgain.code, 2);

      const rulesRes = await execCli(["rules"], tmp);
      assert.equal(rulesRes.code, 0);
      assert.equal(RULES.length, 12);
      assert.ok(rulesRes.stdout.includes("sec.sql-injection"));

      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "src", "warn-only.js"), "el.innerHTML = html;\n", "utf8");

      // Warn only -> exit 0 without --strict, exit 1 with --strict
      const warnOk = await execCli(["scan", "--json"], tmp);
      assert.equal(warnOk.code, 0);
      const parsedJson = JSON.parse(warnOk.stdout);
      assert.equal(parsedJson.ok, true);
      assert.equal(parsedJson.summary.warnings, 1);

      const strictFail = await execCli(["scan", "--strict", "--md"], tmp);
      assert.equal(strictFail.code, 1);
      assert.ok(strictFail.stdout.includes("sec.xss-dom-sink"));

      const sarifRes = await execCli(["scan", "--sarif"], tmp);
      assert.equal(sarifRes.code, 0);
      const sarif = JSON.parse(sarifRes.stdout);
      assert.equal(sarif.version, "2.1.0");
      assert.equal(sarif.runs[0].results.length, 1);

      // Ignore via --ignore-rule
      const ignoredRes = await execCli(["scan", "--strict", "--ignore-rule", "sec.xss-dom-sink"], tmp);
      assert.equal(ignoredRes.code, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("scans staged and changed files in a git repo while skipping tests by default", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sec-guard-git-"));
    /** @param {string[]} args */
    const git = (args) => {
      const r = spawnSync("git", args, { cwd: tmp, encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    try {
      git(["init"]);
      git(["config", "user.email", "ci@example.com"]);
      git(["config", "user.name", "CI"]);
      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.mkdirSync(path.join(tmp, "test"), { recursive: true });
      fs.writeFileSync(path.join(tmp, "src", "clean.js"), "export const ok = 1;\n", "utf8");
      git(["add", "."]);
      git(["commit", "-m", "init"]);

      // Untracked/changed bad file and test file
      fs.writeFileSync(path.join(tmp, "src", "bad.js"), 'const s = process.env.JWT_SECRET || "dev";\n', "utf8");
      fs.writeFileSync(path.join(tmp, "test", "bad.test.js"), "const x = eval(input);\n", "utf8");

      const changedRes = await execCli(["scan", "--changed", "--json"], tmp);
      assert.equal(changedRes.code, 1);
      const changedJson = JSON.parse(changedRes.stdout);
      assert.equal(changedJson.scannedFiles, 1);
      assert.equal(changedJson.findings[0].file, "src/bad.js");

      // Include tests picks up test/bad.test.js too
      const withTests = await execCli(["scan", "--changed", "--include-tests", "--json"], tmp);
      assert.equal(withTests.code, 1);
      assert.equal(JSON.parse(withTests.stdout).scannedFiles, 2);

      // Stage src/bad.js and verify --staged
      git(["add", "src/bad.js"]);
      const stagedRes = await execCli(["scan", "--staged"], tmp);
      assert.equal(stagedRes.code, 1);
      assert.ok(stagedRes.stdout.includes("sec.hardcoded-fallback-secret"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
