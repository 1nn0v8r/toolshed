// @ts-check
import path from "node:path";
import { RULES } from "./inspector.js";

/** @typedef {import("./inspector.js").InspectionReport} InspectionReport */
/** @typedef {import("./inspector.js").CleanPlan} CleanPlan */
/** @typedef {import("./config.js").WorktreeGuardConfig} WorktreeGuardConfig */

/**
 * Format age in days cleanly using ASCII only.
 * @param {number | null} days
 * @returns {string}
 */
function formatAge(days) {
  if (days === null) return "-";
  if (days === 0) return "today";
  return `${days}d`;
}

/**
 * Format human-readable status / check / collisions output.
 * @param {InspectionReport} report
 * @param {{ collisionsOnly?: boolean }} [options]
 * @returns {string}
 */
export function formatHumanReport(report, options = {}) {
  const lines = [];
  const baseLabel = report.baseRef || "none";
  lines.push(`worktree-guard: ${report.repoRoot} (base: ${baseLabel})`);

  if (!options.collisionsOnly) {
    lines.push("");
    lines.push(`Worktrees (${report.worktrees.length}):`);
    lines.push("  state       branch / head              ahead/behind  dirty  age    path");
    for (const wt of report.worktrees) {
      const state = wt.statusTag.toUpperCase().padEnd(10);
      const branchLabel = wt.bare
        ? "(bare)"
        : wt.branch
          ? wt.branch
          : `detached@${wt.shortSha || "?"}`;
      const marker = wt.isCurrent ? "*" : " ";
      const branchCol = `${marker}${branchLabel}`.slice(0, 25).padEnd(25);
      const abCol = wt.isPrimary || wt.bare || !wt.exists
        ? "-".padEnd(12)
        : `+${wt.ahead}/-${wt.behind}`.padEnd(12);
      const dirtyCount = wt.staged + wt.modified + wt.untracked + wt.conflicted;
      const dirtyCol = wt.exists && !wt.bare ? String(dirtyCount).padEnd(5) : "-".padEnd(5);
      const ageCol = formatAge(wt.lastCommitAgeDays).padEnd(5);
      const extras = [];
      if (wt.locked) extras.push("locked");
      if (wt.artifacts.length > 0) extras.push(`caches:${wt.artifacts.join(",")}`);
      const extraSuffix = extras.length > 0 ? ` [${extras.join("; ")}]` : "";
      lines.push(`  ${state}  ${branchCol}  ${abCol}  ${dirtyCol}  ${ageCol}  ${wt.path}${extraSuffix}`);
    }
  }

  lines.push("");
  if (report.collisions.length === 0) {
    lines.push("Collisions (0): none detected across active worktrees.");
  } else {
    lines.push(`Collisions (${report.collisions.length}):`);
    for (const c of report.collisions) {
      const tag = c.isLockfile ? "[LOCKFILE] " : c.isManifest ? "[MANIFEST] " : "";
      const peers = c.worktrees
        .map((w) => `${w.branch || path.basename(w.path)}(${w.source})`)
        .join(", ");
      lines.push(`  ${tag}${c.file} -> ${peers}`);
    }
  }

  if (!options.collisionsOnly) {
    lines.push("");
    if (report.findings.length === 0) {
      lines.push("Findings (0): all worktrees healthy.");
    } else {
      lines.push(`Findings (${report.findings.length}):`);
      for (const f of report.findings) {
        const sev = f.severity === "error" ? "[ERROR]" : "[WARN] ";
        const label = f.branch || path.basename(f.worktreePath);
        lines.push(`  ${sev} ${f.ruleId} (${label}): ${f.message}`);
        lines.push(`          Fix: ${f.fix}`);
      }
    }
  }

  lines.push("");
  lines.push(
    `Summary: ${report.summary.secondaryWorktrees} secondary, ` +
      `${report.summary.collisionCount} collision(s), ` +
      `${report.summary.dirtyCount} dirty, ` +
      `${report.summary.mergedCount} merged, ` +
      `${report.summary.prunableCount} prunable`,
  );
  lines.push(`Status: ${report.status}`);
  return lines.join("\n") + "\n";
}

/**
 * Format Markdown report suitable for PR comments or agent briefs.
 * @param {InspectionReport} report
 * @param {{ collisionsOnly?: boolean }} [options]
 * @returns {string}
 */
export function formatMarkdownReport(report, options = {}) {
  const lines = [];
  lines.push(`## worktree-guard report`);
  lines.push("");
  lines.push(`- **Repository:** \`${report.repoRoot}\``);
  lines.push(`- **Base ref:** \`${report.baseRef || "none"}\``);
  lines.push(`- **Status:** **${report.status}**`);
  lines.push("");

  if (!options.collisionsOnly) {
    lines.push(`### Worktrees (${report.worktrees.length})`);
    lines.push("");
    lines.push(`| State | Branch | Ahead/Behind | Dirty | Age | Path |`);
    lines.push(`|---|---|---|---|---|---|`);
    for (const wt of report.worktrees) {
      const branchLabel = wt.bare
        ? "(bare)"
        : wt.branch || `detached@${wt.shortSha || "?"}`;
      const ab = wt.isPrimary || wt.bare || !wt.exists ? "-" : `+${wt.ahead}/-${wt.behind}`;
      const dirty = wt.exists && !wt.bare ? String(wt.staged + wt.modified + wt.untracked + wt.conflicted) : "-";
      lines.push(
        `| \`${wt.statusTag}\` | \`${branchLabel}\` | ${ab} | ${dirty} | ${formatAge(wt.lastCommitAgeDays)} | \`${wt.path}\` |`,
      );
    }
    lines.push("");
  }

  lines.push(`### Cross-Worktree Collisions (${report.collisions.length})`);
  lines.push("");
  if (report.collisions.length === 0) {
    lines.push("No overlapping file changes detected across active worktrees.");
  } else {
    lines.push(`| Type | File | Worktrees |`);
    lines.push(`|---|---|---|`);
    for (const c of report.collisions) {
      const kind = c.isLockfile ? "lockfile" : c.isManifest ? "manifest" : "source";
      const peers = c.worktrees
        .map((w) => `\`${w.branch || path.basename(w.path)}\` (${w.source})`)
        .join(", ");
      lines.push(`| ${kind} | \`${c.file}\` | ${peers} |`);
    }
  }

  if (!options.collisionsOnly && report.findings.length > 0) {
    lines.push("");
    lines.push(`### Findings (${report.findings.length})`);
    lines.push("");
    for (const f of report.findings) {
      lines.push(
        `- **${f.severity.toUpperCase()}** \`${f.ruleId}\` (\`${f.branch || path.basename(f.worktreePath)}\`): ${f.message}`,
      );
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * @param {InspectionReport} report
 * @returns {string}
 */
export function formatJsonReport(report) {
  return JSON.stringify(report, null, 2) + "\n";
}

/**
 * Format safe-clean plan/results for humans.
 * @param {CleanPlan} plan
 * @returns {string}
 */
export function formatCleanHuman(plan) {
  const lines = [];
  const mode = plan.applied ? "APPLIED" : "DRY-RUN";
  lines.push(`worktree-guard clean [${mode}]: ${plan.repoRoot} (base: ${plan.baseRef || "none"})`);
  lines.push("");

  if (plan.decisions.length === 0) {
    lines.push("No secondary worktrees found.");
    return lines.join("\n") + "\n";
  }

  for (const d of plan.decisions) {
    const label = d.branch || path.basename(d.path);
    const tag =
      d.action === "remove"
        ? plan.applied
          ? "[REMOVED]"
          : "[REMOVE] "
        : d.action === "prune"
          ? plan.applied
            ? "[PRUNED] "
            : "[PRUNE]  "
          : "[SKIP]   ";
    lines.push(`  ${tag} ${label} (${d.path})`);
    lines.push(`           Reason: ${d.reasons.join("; ")}`);
    if (d.patchSavedTo) {
      lines.push(`           Patch saved: ${d.patchSavedTo}`);
    }
    if (d.branchDeleted) {
      lines.push(`           Branch deleted: ${d.branch}`);
    }
  }

  lines.push("");
  if (!plan.applied) {
    const candidates = plan.decisions.filter((d) => d.action !== "skip").length;
    lines.push(
      `Preview: ${candidates} eligible, ${plan.skippedCount} protected/skipped.`,
    );
    if (candidates > 0) {
      lines.push("Run again with --yes to apply these removals.");
    }
  } else {
    lines.push(
      `Completed: ${plan.removedCount} removed, ${plan.prunedCount} pruned, ${plan.skippedCount} skipped.`,
    );
  }

  if (plan.errors.length > 0) {
    lines.push("");
    lines.push(`Errors (${plan.errors.length}):`);
    for (const e of plan.errors) {
      lines.push(`  - ${e}`);
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Format safe-clean plan/results as Markdown.
 * @param {CleanPlan} plan
 * @returns {string}
 */
export function formatCleanMarkdown(plan) {
  const lines = [];
  lines.push(`## worktree-guard clean (${plan.applied ? "applied" : "dry-run"})`);
  lines.push("");
  if (plan.decisions.length === 0) {
    lines.push("No secondary worktrees found.");
    return lines.join("\n") + "\n";
  }
  lines.push(`| Action | Branch | Path | Reason |`);
  lines.push(`|---|---|---|---|`);
  for (const d of plan.decisions) {
    lines.push(
      `| \`${d.action}\` | \`${d.branch || "-"}\` | \`${d.path}\` | ${d.reasons.join("; ")} |`,
    );
  }
  return lines.join("\n") + "\n";
}

/**
 * Format built-in rules and current config state.
 * @param {WorktreeGuardConfig} config
 * @param {string | null} configFile
 * @returns {string}
 */
export function formatRulesList(config, configFile) {
  const ignored = new Set(config.ignoreRules);
  const lines = [];
  lines.push(`worktree-guard rules (${configFile || "default config"})`);
  lines.push("");
  lines.push("  rule              severity  enabled  description");
  for (const rule of RULES) {
    const sev =
      rule.id === "wt.collision" && !config.failOnCollision
        ? "warn"
        : rule.severity;
    const enabled = ignored.has(rule.id) ? "no" : "yes";
    lines.push(
      `  ${rule.id.padEnd(16)}  ${sev.padEnd(8)}  ${enabled.padEnd(7)}  ${rule.description}`,
    );
  }
  return lines.join("\n") + "\n";
}
