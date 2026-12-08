// Lightweight local token usage & savings ledger for dev-context-mcp.
// Appends one JSON line per tool call to ~/.toolshed/usage.jsonl (or TOOLSHED_USAGE_FILE).
// Never throws or blocks tool execution.

import { appendFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface UsageEntry {
  ts: string;
  source: "mcp";
  tool: string;
  module: string;
  tokensSpent: number;
  baselineTokens: number;
  tokensSaved: number;
  durationMs: number;
  isError: boolean;
}

export function estimateTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / 4);
}

export function getUsageFilePath(): string {
  const custom = process.env.TOOLSHED_USAGE_FILE?.trim();
  if (custom) return path.resolve(custom);
  return path.join(os.homedir(), ".toolshed", "usage.jsonl");
}

export function isUsageTrackingEnabled(): boolean {
  const flag = (process.env.TOOLSHED_TRACK_USAGE ?? "1").trim().toLowerCase();
  return flag !== "0" && flag !== "false" && flag !== "off";
}

export function measureResultChars(result: unknown): number {
  if (!result || typeof result !== "object") return 0;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const item of content) {
    if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
      total += ((item as { text: string }).text).length;
    }
  }
  return total;
}

let ensuredDir: string | null = null;

export function recordToolUsage(params: {
  tool: string;
  module: string;
  outputChars: number;
  baselineChars?: number | undefined;
  durationMs: number;
  isError?: boolean | undefined;
}): void {
  if (!isUsageTrackingEnabled()) return;

  const tokensSpent = estimateTokens(params.outputChars);
  const rawChars = Math.max(params.outputChars, params.baselineChars ?? params.outputChars);
  const baselineTokens = estimateTokens(rawChars);
  const tokensSaved = Math.max(0, baselineTokens - tokensSpent);

  const entry: UsageEntry = {
    ts: new Date().toISOString(),
    source: "mcp",
    tool: params.tool,
    module: params.module,
    tokensSpent,
    baselineTokens,
    tokensSaved,
    durationMs: Math.max(0, Math.round(params.durationMs)),
    isError: Boolean(params.isError),
  };

  const filePath = getUsageFilePath();
  const dir = path.dirname(filePath);
  const line = JSON.stringify(entry) + "\n";

  void (async () => {
    try {
      if (ensuredDir !== dir) {
        await mkdir(dir, { recursive: true });
        ensuredDir = dir;
      }
      await appendFile(filePath, line, "utf8");
    } catch {
      // Never impact MCP tool execution if the usage log is unwritable.
    }
  })();
}
