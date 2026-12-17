// @ts-check
import { asScalar, getEntry, parseWorkflowYaml } from "./yaml.js";

/**
 * @typedef {"error" | "warn"} Severity
 *
 * @typedef {{
 *   id: string,
 *   severity: Severity,
 *   title: string,
 *   description: string,
 *   fix: string,
 * }} RuleDef
 *
 * @typedef {{
 *   ruleId: string,
 *   severity: Severity,
 *   file: string,
 *   line: number,
 *   column: number,
 *   message: string,
 *   snippet: string,
 *   fix: string,
 * }} Finding
 *
 * @typedef {import("./yaml.js").YamlNode} YamlNode
 * @typedef {import("./yaml.js").YamlMap} YamlMap
 * @typedef {import("./yaml.js").YamlScalar} YamlScalar
 * @typedef {import("./config.js").CiGuardConfig} CiGuardConfig
 */

/** @type {RuleDef[]} */
export const RULES = [
  {
    id: "ci.pwn-request",
    severity: "error",
    title: "Unsafe checkout in pull_request_target or workflow_run",
    description:
      "Checking out untrusted PR head code inside a privileged pull_request_target or workflow_run workflow allows fork PRs to execute arbitrary code with repository secrets and write tokens.",
    fix: "Use the standard pull_request trigger, or never check out PR head refs inside pull_request_target / workflow_run.",
  },
  {
    id: "ci.script-injection",
    severity: "error",
    title: "GitHub expression script injection in run or github-script",
    description:
      "Interpolating untrusted event fields (PR title/body, issue body, comment body, branch name, commit message) directly inside ${{ ... }} in run: or github-script allows arbitrary command or code injection.",
    fix: "Bind the ${{ ... }} expression to an env: variable and read it via \"$VAR\" (or process.env.VAR) instead of inline interpolation.",
  },
  {
    id: "ci.secrets-in-if",
    severity: "error",
    title: "secrets context used directly in if expression",
    description:
      "GitHub Actions does not allow referencing the secrets context in job or step if: conditionals, causing workflow failures or broken conditions.",
    fix: "Map the secret into a prior step's env:, emit a boolean output to $GITHUB_OUTPUT, and check steps.<id>.outputs.<name> in if:.",
  },
  {
    id: "ci.insecure-commands",
    severity: "error",
    title: "Insecure workflow commands enabled or used",
    description:
      "Enabling ACTIONS_ALLOW_UNSECURE_COMMANDS or calling ::set-env / ::add-path allows stdout output from dependencies or tests to inject environment variables and PATH entries.",
    fix: "Remove ACTIONS_ALLOW_UNSECURE_COMMANDS and write to $GITHUB_ENV or $GITHUB_PATH instead of ::set-env / ::add-path.",
  },
  {
    id: "ci.self-hosted-pr",
    severity: "error",
    title: "Self-hosted runner exposed to fork pull requests",
    description:
      "Running pull_request or pull_request_target jobs on self-hosted runners without a repository/fork guard lets untrusted fork PRs execute on your persistent infrastructure.",
    fix: "Add a fork guard to job if:, such as github.event.pull_request.head.repo.full_name == github.repository.",
  },
  {
    id: "ci.broad-permissions",
    severity: "error",
    title: "Overly broad GITHUB_TOKEN permissions",
    description:
      "Granting permissions: write-all or workflow-wide write permissions on pull_request_target gives every step unnecessary write access to the repository or packages.",
    fix: "Set workflow-level permissions: contents: read (or {}) and grant narrow write scopes only on the specific job that needs them.",
  },
  {
    id: "ci.mutable-branch-ref",
    severity: "error",
    title: "Action pinned to mutable branch or floating latest tag",
    description:
      "Referencing an action at @main, @master, @dev, @HEAD, or docker://...:latest pulls unreviewed changes automatically and is vulnerable to upstream breakage or hijacking.",
    fix: "Pin the action to a full 40-character commit SHA (with a version comment) or an immutable sha256 image digest.",
  },
  {
    id: "ci.unpinned-action",
    severity: "warn",
    title: "Action pinned to mutable tag instead of full commit SHA",
    description:
      "Version tags such as @v4 can be force-pushed or hijacked in supply-chain attacks; pinning to a full 40-character commit SHA ensures immutable execution.",
    fix: "Pin uses: to the 40-character commit SHA and keep the version tag as an inline comment (e.g. @<sha> # v4).",
  },
  {
    id: "ci.missing-permissions",
    severity: "warn",
    title: "Workflow does not declare explicit GITHUB_TOKEN permissions",
    description:
      "Without a top-level permissions: block, repositories with permissive defaults grant read-write access to all scopes.",
    fix: "Declare top-level permissions: contents: read (or {}) and elevate permissions only on jobs that require writes.",
  },
  {
    id: "ci.piped-shell-install",
    severity: "warn",
    title: "Remote script piped directly to shell without verification",
    description:
      "Piping curl or wget output directly into sh/bash (or iwr into iex) executes unverified remote payloads and breaks silently on truncated downloads.",
    fix: "Download the script or binary first, verify its SHA-256 checksum or GPG signature, and then execute it.",
  },
  {
    id: "ci.missing-timeout",
    severity: "warn",
    title: "Job omits timeout-minutes (defaults to 360 minutes)",
    description:
      "Jobs without timeout-minutes run up to 6 hours when a test or CLI hangs, wasting CI runner minutes and blocking PR queues.",
    fix: "Set an explicit timeout-minutes on the job (e.g. timeout-minutes: 15).",
  },
  {
    id: "ci.missing-concurrency",
    severity: "warn",
    title: "Push/PR workflow omits concurrency cancellation",
    description:
      "Without a concurrency group and cancel-in-progress, rapid pushes or PR updates run redundant builds in parallel.",
    fix: "Add a concurrency: block with group: ${{ github.workflow }}-${{ github.ref }} and cancel-in-progress: true.",
  },
];

const RULE_MAP = new Map(RULES.map((r) => [r.id, r]));

const UNTRUSTED_CONTEXT_PATTERNS = [
  /\bgithub\.head_ref\b/,
  /\bgithub\.event\.pull_request\.title\b/,
  /\bgithub\.event\.pull_request\.body\b/,
  /\bgithub\.event\.pull_request\.head\.ref\b/,
  /\bgithub\.event\.pull_request\.head\.label\b/,
  /\bgithub\.event\.pull_request\.head\.repo\.default_branch\b/,
  /\bgithub\.event\.pull_request\.head\.repo\.name\b/,
  /\bgithub\.event\.pull_request\.head\.repo\.full_name\b/,
  /\bgithub\.event\.issue\.title\b/,
  /\bgithub\.event\.issue\.body\b/,
  /\bgithub\.event\.comment\.body\b/,
  /\bgithub\.event\.review\.body\b/,
  /\bgithub\.event\.review_comment\.body\b/,
  /\bgithub\.event\.discussion\.title\b/,
  /\bgithub\.event\.discussion\.body\b/,
  /\bgithub\.event\.pages(?:\.[^.\s}]+|\[\*\])\.page_name\b/,
  /\bgithub\.event\.commits(?:\.[^.\s}]+|\[\*\])\.(?:message|author\.name|author\.email)\b/,
  /\bgithub\.event\.head_commit\.(?:message|author\.name|author\.email)\b/,
  /\bgithub\.event\.workflow_run\.head_branch\b/,
  /\bgithub\.event\.workflow_run\.head_commit\.message\b/,
  /\bgithub\.event\.sender\.email\b/,
];

const MUTABLE_BRANCH_REFS = new Set([
  "main",
  "master",
  "dev",
  "develop",
  "head",
  "latest",
  "edge",
  "nightly",
  "canary",
  "trunk",
]);

const SHA40_RE = /^[0-9a-f]{40}$/i;
const FORK_GUARD_RE =
  /github\.event\.pull_request\.head\.repo\.full_name\s*==\s*github\.repository|github\.repository\s*==\s*github\.event\.pull_request\.head\.repo\.full_name|github\.event_name\s*!=\s*['"]pull_request['"]|pull_request\.head\.repo\.fork\s*==\s*false|!\s*github\.event\.pull_request\.head\.repo\.fork/;

const PIPED_SHELL_RE =
  /(?:\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|k|a)?sh\b|\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]*\|\s*(?:iex|invoke-expression)\b)/i;

/**
 * Check if a line (or the line immediately before it) suppresses `ruleId`.
 * @param {Map<number, Set<string> | "*">} suppressions
 * @param {number} line
 * @param {string} ruleId
 * @returns {boolean}
 */
function isSuppressed(suppressions, line, ruleId) {
  for (const candidate of [line, line - 1]) {
    const sup = suppressions.get(candidate);
    if (!sup) continue;
    if (sup === "*" || sup.has(ruleId)) return true;
  }
  return false;
}

/**
 * Extract all trigger event names from the `on` YAML node.
 * @param {YamlNode | undefined} onNode
 * @returns {{ events: Set<string>, isTagOnlyPush: boolean }}
 */
function parseTriggers(onNode) {
  /** @type {Set<string>} */
  const events = new Set();
  let isTagOnlyPush = false;

  if (!onNode) return { events, isTagOnlyPush };

  if (onNode.kind === "scalar") {
    if (onNode.value) events.add(onNode.value);
  } else if (onNode.kind === "seq") {
    for (const item of onNode.items) {
      const s = asScalar(item);
      if (s) events.add(s);
    }
  } else if (onNode.kind === "map") {
    for (const [key, entry] of onNode.entries) {
      events.add(key);
      if (key === "push" && entry.value.kind === "map") {
        const hasTags = entry.value.entries.has("tags") || entry.value.entries.has("tags-ignore");
        const hasBranches =
          entry.value.entries.has("branches") || entry.value.entries.has("branches-ignore");
        if (hasTags && !hasBranches) {
          isTagOnlyPush = true;
        }
      }
    }
  }

  return { events, isTagOnlyPush };
}

/**
 * Extract strings from a scalar or sequence node (e.g. `runs-on`).
 * @param {YamlNode | undefined} node
 * @returns {string[]}
 */
function collectStrings(node) {
  if (!node) return [];
  if (node.kind === "scalar") return node.value ? [node.value] : [];
  if (node.kind === "seq") {
    return node.items.map((item) => asScalar(item) ?? "").filter(Boolean);
  }
  return [];
}

/**
 * Scan a scalar (single-line or block) line-by-line and invoke `cb` per line.
 * @param {YamlScalar} scalar
 * @param {string[]} fileLines
 * @param {(lineNo: number, colNo: number, text: string, rawLine: string) => void} cb
 */
function eachScalarLine(scalar, fileLines, cb) {
  if (scalar.blockLines && scalar.blockLines.length > 0) {
    for (const bl of scalar.blockLines) {
      cb(bl.line, bl.column, bl.text, fileLines[bl.line - 1] ?? "");
    }
  } else {
    cb(scalar.line, scalar.column, scalar.value, fileLines[scalar.line - 1] ?? "");
  }
}

/**
 * Check `uses:` reference for SHA pinning and mutable branch refs.
 * @param {string} usesVal
 * @param {number} line
 * @param {number} col
 * @param {string} rawLine
 * @param {string} filePath
 * @param {CiGuardConfig} config
 * @param {(f: Finding) => void} emit
 */
function checkUsesRef(usesVal, line, col, rawLine, filePath, config, emit) {
  const trimmed = usesVal.trim();
  if (!trimmed || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return;
  }

  if (trimmed.startsWith("docker://")) {
    const image = trimmed.slice("docker://".length);
    if (image.includes("@sha256:")) return;
    const tagMatch = /:([^/:@]+)$/.exec(image);
    const tag = tagMatch ? tagMatch[1].toLowerCase() : "";
    if (!tag || tag === "latest" || MUTABLE_BRANCH_REFS.has(tag)) {
      emit({
        ruleId: "ci.mutable-branch-ref",
        severity: "error",
        file: filePath,
        line,
        column: col,
        message: `Docker action "${trimmed}" uses a mutable or unpinned tag`,
        snippet: rawLine.trim(),
        fix: RULE_MAP.get("ci.mutable-branch-ref")?.fix ?? "",
      });
    } else {
      emit({
        ruleId: "ci.unpinned-action",
        severity: "warn",
        file: filePath,
        line,
        column: col,
        message: `Docker action "${trimmed}" is not pinned to a @sha256 digest`,
        snippet: rawLine.trim(),
        fix: RULE_MAP.get("ci.unpinned-action")?.fix ?? "",
      });
    }
    return;
  }

  const atIdx = trimmed.lastIndexOf("@");
  if (atIdx === -1) {
    emit({
      ruleId: "ci.mutable-branch-ref",
      severity: "error",
      file: filePath,
      line,
      column: col,
      message: `Action "${trimmed}" has no pinned ref or commit SHA`,
      snippet: rawLine.trim(),
      fix: RULE_MAP.get("ci.mutable-branch-ref")?.fix ?? "",
    });
    return;
  }

  const target = trimmed.slice(0, atIdx);
  const ref = trimmed.slice(atIdx + 1).trim();
  const owner = target.split("/")[0]?.toLowerCase() ?? "";

  if (SHA40_RE.test(ref)) {
    return;
  }

  if (MUTABLE_BRANCH_REFS.has(ref.toLowerCase())) {
    emit({
      ruleId: "ci.mutable-branch-ref",
      severity: "error",
      file: filePath,
      line,
      column: col,
      message: `Action "${target}@${ref}" is pinned to mutable ref "${ref}"`,
      snippet: rawLine.trim(),
      fix: RULE_MAP.get("ci.mutable-branch-ref")?.fix ?? "",
    });
    return;
  }

  if (config.trustedOwners.includes(owner)) {
    return;
  }

  emit({
    ruleId: "ci.unpinned-action",
    severity: "warn",
    file: filePath,
    line,
    column: col,
    message: `Action "${target}@${ref}" uses mutable tag "${ref}" instead of a 40-char commit SHA`,
    snippet: rawLine.trim(),
    fix: RULE_MAP.get("ci.unpinned-action")?.fix ?? "",
  });
}

/**
 * Scan `env:` mapping for `ACTIONS_ALLOW_UNSECURE_COMMANDS`.
 * @param {YamlNode | undefined} envNode
 * @param {string[]} fileLines
 * @param {string} filePath
 * @param {(f: Finding) => void} emit
 */
function checkEnvMap(envNode, fileLines, filePath, emit) {
  if (!envNode || envNode.kind !== "map") return;
  const entry = envNode.entries.get("ACTIONS_ALLOW_UNSECURE_COMMANDS");
  if (!entry) return;
  const val = (asScalar(entry.value) ?? "").trim().toLowerCase();
  if (val === "true" || val === "1" || val === "yes") {
    emit({
      ruleId: "ci.insecure-commands",
      severity: "error",
      file: filePath,
      line: entry.keyLine,
      column: entry.keyColumn,
      message: "ACTIONS_ALLOW_UNSECURE_COMMANDS enables deprecated ::set-env / ::add-path injection",
      snippet: (fileLines[entry.keyLine - 1] ?? "").trim(),
      fix: RULE_MAP.get("ci.insecure-commands")?.fix ?? "",
    });
  }
}

/**
 * Scan `${{ ... }}` expressions inside a `run:` or `github-script` `script:` scalar.
 * @param {YamlScalar} scalar
 * @param {string[]} fileLines
 * @param {string} filePath
 * @param {(f: Finding) => void} emit
 */
function checkScriptInjection(scalar, fileLines, filePath, emit) {
  eachScalarLine(scalar, fileLines, (lineNo, colNo, text, rawLine) => {
    const exprRe = /\$\{\{([\s\S]*?)\}\}/g;
    let match;
    while ((match = exprRe.exec(text)) !== null) {
      const expr = match[1];
      for (const pat of UNTRUSTED_CONTEXT_PATTERNS) {
        const hit = pat.exec(expr);
        if (hit) {
          emit({
            ruleId: "ci.script-injection",
            severity: "error",
            file: filePath,
            line: lineNo,
            column: colNo + match.index,
            message: `Untrusted expression "\${{ ${hit[0]} }}" interpolated directly inside script`,
            snippet: rawLine.trim(),
            fix: RULE_MAP.get("ci.script-injection")?.fix ?? "",
          });
          break;
        }
      }
    }
  });
}

/**
 * Scan a single step map for workflow hazards.
 * @param {YamlMap} stepMap
 * @param {{
 *   filePath: string,
 *   fileLines: string[],
 *   isPrTargetOrWorkflowRun: boolean,
 *   config: CiGuardConfig,
 *   emit: (f: Finding) => void,
 * }} ctx
 */
function checkStep(stepMap, ctx) {
  const { filePath, fileLines, isPrTargetOrWorkflowRun, config, emit } = ctx;

  checkEnvMap(getEntry(stepMap, "env")?.value, fileLines, filePath, emit);

  // secrets.* in step if:
  const ifEntry = getEntry(stepMap, "if");
  if (ifEntry) {
    const ifVal = asScalar(ifEntry.value) ?? "";
    const secMatch = /\bsecrets\.[A-Za-z0-9_]+\b/.exec(ifVal);
    if (secMatch) {
      emit({
        ruleId: "ci.secrets-in-if",
        severity: "error",
        file: filePath,
        line: ifEntry.keyLine,
        column: ifEntry.keyColumn,
        message: `Step if: expression references "${secMatch[0]}", which is not supported by GitHub Actions`,
        snippet: (fileLines[ifEntry.keyLine - 1] ?? "").trim(),
        fix: RULE_MAP.get("ci.secrets-in-if")?.fix ?? "",
      });
    }
  }

  // uses:
  const usesEntry = getEntry(stepMap, "uses");
  const usesVal = asScalar(usesEntry?.value);
  if (usesEntry && usesVal) {
    checkUsesRef(
      usesVal,
      usesEntry.keyLine,
      usesEntry.value.column,
      fileLines[usesEntry.keyLine - 1] ?? "",
      filePath,
      config,
      emit,
    );

    const actionSlug = usesVal.split("@")[0].toLowerCase();
    // Pwn-request: actions/checkout with PR head ref under pull_request_target / workflow_run
    if (
      isPrTargetOrWorkflowRun &&
      (actionSlug === "actions/checkout" || actionSlug.endsWith("/checkout"))
    ) {
      const withNode = getEntry(stepMap, "with")?.value;
      const refEntry = getEntry(withNode, "ref");
      const refVal = asScalar(refEntry?.value) ?? "";
      if (
        /github\.event\.pull_request\.head|github\.head_ref|github\.event\.workflow_run\.head_|refs\/pull\//i.test(
          refVal,
        )
      ) {
        emit({
          ruleId: "ci.pwn-request",
          severity: "error",
          file: filePath,
          line: refEntry?.keyLine ?? usesEntry.keyLine,
          column: refEntry?.keyColumn ?? usesEntry.keyColumn,
          message: `Checkout of untrusted ref "${refVal}" inside privileged pull_request_target/workflow_run workflow`,
          snippet: (fileLines[(refEntry?.keyLine ?? usesEntry.keyLine) - 1] ?? "").trim(),
          fix: RULE_MAP.get("ci.pwn-request")?.fix ?? "",
        });
      }
    }

    // actions/github-script inline script injection check
    if (actionSlug === "actions/github-script") {
      const withNode = getEntry(stepMap, "with")?.value;
      const scriptEntry = getEntry(withNode, "script");
      if (scriptEntry && scriptEntry.value.kind === "scalar") {
        checkScriptInjection(scriptEntry.value, fileLines, filePath, emit);
      }
    }
  }

  // run:
  const runEntry = getEntry(stepMap, "run");
  if (runEntry && runEntry.value.kind === "scalar") {
    const runScalar = runEntry.value;
    checkScriptInjection(runScalar, fileLines, filePath, emit);

    eachScalarLine(runScalar, fileLines, (lineNo, colNo, text, rawLine) => {
      if (/::(?:set-env|add-path)\b/.test(text)) {
        emit({
          ruleId: "ci.insecure-commands",
          severity: "error",
          file: filePath,
          line: lineNo,
          column: colNo,
          message: "Deprecated workflow command ::set-env / ::add-path is vulnerable to stdout injection",
          snippet: rawLine.trim(),
          fix: RULE_MAP.get("ci.insecure-commands")?.fix ?? "",
        });
      }

      if (PIPED_SHELL_RE.test(text)) {
        emit({
          ruleId: "ci.piped-shell-install",
          severity: "warn",
          file: filePath,
          line: lineNo,
          column: colNo,
          message: "Remote script piped directly into shell without integrity verification",
          snippet: rawLine.trim(),
          fix: RULE_MAP.get("ci.piped-shell-install")?.fix ?? "",
        });
      }

      if (isPrTargetOrWorkflowRun && /\bgh\s+pr\s+checkout\b/.test(text)) {
        emit({
          ruleId: "ci.pwn-request",
          severity: "error",
          file: filePath,
          line: lineNo,
          column: colNo,
          message: "`gh pr checkout` inside pull_request_target/workflow_run checks out untrusted fork code",
          snippet: rawLine.trim(),
          fix: RULE_MAP.get("ci.pwn-request")?.fix ?? "",
        });
      }
    });
  }
}

/**
 * Scan a parsed GitHub Actions workflow or composite action file.
 * @param {string} filePath
 * @param {string} content
 * @param {CiGuardConfig} config
 * @returns {Finding[]}
 */
export function scanWorkflowText(filePath, content, config) {
  const { root, lines: fileLines, suppressions } = parseWorkflowYaml(content);
  const ignored = new Set(config.ignoreRules);

  /** @type {Finding[]} */
  const findings = [];

  /** @param {Finding} f */
  const emit = (f) => {
    if (ignored.has(f.ruleId)) return;
    if (isSuppressed(suppressions, f.line, f.ruleId)) return;
    findings.push(f);
  };

  checkEnvMap(getEntry(root, "env")?.value, fileLines, filePath, emit);

  // Composite action (`runs.using: composite`, `runs.steps`)
  const runsNode = getEntry(root, "runs")?.value;
  if (runsNode && runsNode.kind === "map") {
    const stepsNode = getEntry(runsNode, "steps")?.value;
    if (stepsNode && stepsNode.kind === "seq") {
      for (const item of stepsNode.items) {
        if (item.kind === "map") {
          checkStep(item, {
            filePath,
            fileLines,
            isPrTargetOrWorkflowRun: false,
            config,
            emit,
          });
        }
      }
    }
    return findings;
  }

  // Standard workflow file
  const onEntry = getEntry(root, "on");
  const { events, isTagOnlyPush } = parseTriggers(onEntry?.value);
  const isPrEvent = events.has("pull_request") || events.has("pull_request_target");
  const isPrTargetOrWorkflowRun =
    events.has("pull_request_target") || events.has("workflow_run");

  // Top-level permissions
  const rootPermEntry = getEntry(root, "permissions");
  if (rootPermEntry) {
    const scalarPerm = asScalar(rootPermEntry.value);
    if (scalarPerm && scalarPerm.trim().toLowerCase() === "write-all") {
      emit({
        ruleId: "ci.broad-permissions",
        severity: "error",
        file: filePath,
        line: rootPermEntry.keyLine,
        column: rootPermEntry.keyColumn,
        message: "Top-level `permissions: write-all` grants excessive write scopes to every job",
        snippet: (fileLines[rootPermEntry.keyLine - 1] ?? "").trim(),
        fix: RULE_MAP.get("ci.broad-permissions")?.fix ?? "",
      });
    } else if (events.has("pull_request_target") && rootPermEntry.value.kind === "map") {
      for (const [scope, scopeEntry] of rootPermEntry.value.entries) {
        if ((asScalar(scopeEntry.value) ?? "").trim().toLowerCase() === "write") {
          emit({
            ruleId: "ci.broad-permissions",
            severity: "error",
            file: filePath,
            line: scopeEntry.keyLine,
            column: scopeEntry.keyColumn,
            message: `Workflow-wide \`${scope}: write\` on pull_request_target exposes write permissions to all jobs`,
            snippet: (fileLines[scopeEntry.keyLine - 1] ?? "").trim(),
            fix: RULE_MAP.get("ci.broad-permissions")?.fix ?? "",
          });
        }
      }
    }
  }

  // Jobs
  const jobsEntry = getEntry(root, "jobs");
  const jobsMap = jobsEntry?.value.kind === "map" ? jobsEntry.value : undefined;

  if (jobsMap && jobsMap.entries.size > 0) {
    // Check missing top-level permissions if any job also lacks permissions
    if (!rootPermEntry) {
      let anyJobMissingPerm = false;
      for (const [, jobEntry] of jobsMap.entries) {
        if (jobEntry.value.kind === "map" && !getEntry(jobEntry.value, "permissions")) {
          anyJobMissingPerm = true;
          break;
        }
      }
      if (anyJobMissingPerm) {
        const anchorLine = onEntry?.keyLine ?? jobsEntry?.keyLine ?? 1;
        emit({
          ruleId: "ci.missing-permissions",
          severity: "warn",
          file: filePath,
          line: anchorLine,
          column: 1,
          message: "Workflow does not declare top-level `permissions:` (least-privilege token scope)",
          snippet: (fileLines[anchorLine - 1] ?? "").trim(),
          fix: RULE_MAP.get("ci.missing-permissions")?.fix ?? "",
        });
      }
    }

    // Check missing concurrency on push (non-tag-only) / pull_request workflows
    const hasBranchPushOrPr =
      events.has("pull_request") ||
      events.has("pull_request_target") ||
      (events.has("push") && !isTagOnlyPush);
    const rootConcurrency = getEntry(root, "concurrency");
    if (hasBranchPushOrPr && !rootConcurrency) {
      const anchorLine = onEntry?.keyLine ?? 1;
      emit({
        ruleId: "ci.missing-concurrency",
        severity: "warn",
        file: filePath,
        line: anchorLine,
        column: 1,
        message: "Workflow lacks `concurrency:` with `cancel-in-progress: true` for push/PR runs",
        snippet: (fileLines[anchorLine - 1] ?? "").trim(),
        fix: RULE_MAP.get("ci.missing-concurrency")?.fix ?? "",
      });
    }

    for (const [jobId, jobEntry] of jobsMap.entries) {
      if (jobEntry.value.kind !== "map") continue;
      const jobMap = jobEntry.value;

      checkEnvMap(getEntry(jobMap, "env")?.value, fileLines, filePath, emit);

      // Job-level permissions: write-all
      const jobPerm = getEntry(jobMap, "permissions");
      if (jobPerm) {
        const permVal = asScalar(jobPerm.value);
        if (permVal && permVal.trim().toLowerCase() === "write-all") {
          emit({
            ruleId: "ci.broad-permissions",
            severity: "error",
            file: filePath,
            line: jobPerm.keyLine,
            column: jobPerm.keyColumn,
            message: `Job "${jobId}" sets \`permissions: write-all\``,
            snippet: (fileLines[jobPerm.keyLine - 1] ?? "").trim(),
            fix: RULE_MAP.get("ci.broad-permissions")?.fix ?? "",
          });
        }
      }

      // Job-level secrets in if:
      const jobIfEntry = getEntry(jobMap, "if");
      const jobIfVal = asScalar(jobIfEntry?.value) ?? "";
      if (jobIfEntry) {
        const secMatch = /\bsecrets\.[A-Za-z0-9_]+\b/.exec(jobIfVal);
        if (secMatch) {
          emit({
            ruleId: "ci.secrets-in-if",
            severity: "error",
            file: filePath,
            line: jobIfEntry.keyLine,
            column: jobIfEntry.keyColumn,
            message: `Job "${jobId}" if: expression references "${secMatch[0]}", which is not supported by GitHub Actions`,
            snippet: (fileLines[jobIfEntry.keyLine - 1] ?? "").trim(),
            fix: RULE_MAP.get("ci.secrets-in-if")?.fix ?? "",
          });
        }
      }

      // Reusable workflow call (`jobs.<id>.uses`)
      const jobUsesEntry = getEntry(jobMap, "uses");
      const jobUsesVal = asScalar(jobUsesEntry?.value);
      if (jobUsesEntry && jobUsesVal) {
        checkUsesRef(
          jobUsesVal,
          jobUsesEntry.keyLine,
          jobUsesEntry.value.column,
          fileLines[jobUsesEntry.keyLine - 1] ?? "",
          filePath,
          config,
          emit,
        );
      }

      // Self-hosted runner exposed to PRs without fork guard
      const runsOnEntry = getEntry(jobMap, "runs-on");
      const runsOnLabels = collectStrings(runsOnEntry?.value).map((s) => s.toLowerCase());
      const usesSelfHosted = runsOnLabels.some((lbl) => lbl.includes("self-hosted"));
      if (usesSelfHosted && isPrEvent && runsOnEntry) {
        const hasForkGuard = FORK_GUARD_RE.test(jobIfVal);
        if (!hasForkGuard) {
          emit({
            ruleId: "ci.self-hosted-pr",
            severity: "error",
            file: filePath,
            line: runsOnEntry.keyLine,
            column: runsOnEntry.keyColumn,
            message: `Job "${jobId}" uses self-hosted runner on ${events.has("pull_request_target") ? "pull_request_target" : "pull_request"} without a fork guard`,
            snippet: (fileLines[runsOnEntry.keyLine - 1] ?? "").trim(),
            fix: RULE_MAP.get("ci.self-hosted-pr")?.fix ?? "",
          });
        }
      }

      // Missing timeout-minutes on non-reusable jobs with steps
      const stepsEntry = getEntry(jobMap, "steps");
      const timeoutEntry = getEntry(jobMap, "timeout-minutes");
      if (stepsEntry && stepsEntry.value.kind === "seq" && !timeoutEntry) {
        emit({
          ruleId: "ci.missing-timeout",
          severity: "warn",
          file: filePath,
          line: jobEntry.keyLine,
          column: jobEntry.keyColumn,
          message: `Job "${jobId}" omits \`timeout-minutes\` (defaults to 360 minutes)`,
          snippet: (fileLines[jobEntry.keyLine - 1] ?? "").trim(),
          fix: RULE_MAP.get("ci.missing-timeout")?.fix ?? "",
        });
      }

      // Steps
      if (stepsEntry && stepsEntry.value.kind === "seq") {
        for (const item of stepsEntry.value.items) {
          if (item.kind === "map") {
            checkStep(item, {
              filePath,
              fileLines,
              isPrTargetOrWorkflowRun,
              config,
              emit,
            });
          }
        }
      }
    }
  }

  return findings;
}
