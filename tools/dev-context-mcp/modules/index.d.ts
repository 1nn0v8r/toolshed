import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export function trackRawOutput<T>(onRaw: (chars: number) => void, fn: () => T): T;
export function noteRawOutput(chars: number): void;
export function noteCommandOutput(chars: number): void;
export const SHELL_OUTPUT_LIMIT: number;
export function runShell(
  command: string,
  options: { cwd: string; timeout: number; maxBuffer: number; shell?: string | undefined }
): Promise<{ stdout: string; stderr: string }>;

export const GIT_HISTORY_TOOLS: Tool[];
export function callGitHistoryTool(
  name: string,
  args: Record<string, unknown>,
  defaultRoot: string
): Promise<string>;
export class GitHistoryToolError extends Error {}

export const DIAGNOSTICS_TOOLS: Tool[];
export function handleDiagnosticsTool(
  name: string,
  args: Record<string, unknown>,
  root?: string
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;

export interface TestReportSession {
  root: string;
  last: { text: string; at: string; runner: string } | null;
}
export const TEST_REPORT_TOOLS: Tool[];
export function handleTestReportTool(
  session: TestReportSession,
  name: string,
  args: Record<string, unknown>
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;

export interface DbConfig {
  url: string;
  kind: "postgres" | "mysql";
  schema?: string;
  maxRows: number;
  timeoutMs: number;
  ssl: boolean;
  password?: string;
}
export interface Database {
  close(): Promise<void>;
}
export interface DbContext {
  config: DbConfig;
  getDb: () => Database;
}
export function loadDbConfig(env?: NodeJS.ProcessEnv): DbConfig;
export function createDatabase(config: DbConfig): Database;
export const DB_SCHEMA_TOOLS: (Tool & {
  handler: (args: Record<string, unknown>, ctx: DbContext) => Promise<string>;
})[];
export function callDbSchemaTool(
  name: string,
  args: Record<string, unknown>,
  ctx: DbContext
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;

export const SUPPLY_CHAIN_TOOLS: Tool[];
export function handleSupplyChainTool(
  name: string,
  args: Record<string, unknown>,
  root: string
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }>;

export interface LaunchTarget {
  id: string;
  name: string;
  engine: "chromium" | "firefox";
  path?: string;
}
export const BROWSER_CHOICES: string[];
export function readBrowserChoice(env?: NodeJS.ProcessEnv): { choice: string; source: "env" | "settings" | "default" };
export function resolveBrowser(choice: string): { targets: LaunchTarget[]; wanted: string | null };

export class ExaLimitError extends Error {}
export function exaEnabled(env?: NodeJS.ProcessEnv): boolean;
export function exaSearch(query: string, count: number): Promise<{ title: string; url: string; snippet: string }[]>;

export function freeSearch(
  query: string,
  count: number
): Promise<{ hits: { title: string; url: string; snippet: string }[]; searched: string[]; failed: string[] }>;
