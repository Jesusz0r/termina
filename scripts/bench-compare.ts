/**
 * Lightweight A/B benchmark runner comparing Selt (`agent-core.mjs -p`)
 * against OpenCode (`opencode run --format json`) on identical tasks in
 * isolated Git worktrees.
 *
 * Opt-in diagnostic/benchmark tool (not wired into package.json or CI).
 *
 *   node --experimental-strip-types --no-warnings scripts/bench-compare.ts --help
 */

import { execFileSync, spawn } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTraceRecord } from "../agent-core/trace/normalize.ts";
import { NO_QUIET_WINS_CLASS, TRACE_FILE_PATTERN } from "../agent-core/trace/schema.ts";
import { isRecord } from "../shared/guards.ts";
import { DEFAULT_LAZINESS_OPTIONS, readLaziness } from "./laziness-metrics.ts";
import { DEFAULT_BASELINE_OPTIONS, readBaseline } from "./trace-baseline.ts";

export type AgentName = "selt" | "opencode" | "pi";

export interface BenchTask {
  readonly id: string;
  readonly repo: string;
  readonly baseCommit: string;
  readonly prompt: string;
  readonly verify: string;
  readonly setup?: string;
  readonly verifyPatch?: string;
  readonly timeoutS?: number;
}

export interface BenchOptions {
  readonly agents: readonly AgentName[];
  readonly runs: number;
  readonly outDir: string;
  readonly provider?: string;
  readonly model?: string;
  readonly opencodeModel?: string;
  readonly piModel?: string;
  readonly effort?: string;
  readonly seltEntry: string;
  readonly opencodeBin?: string;
  readonly piBin?: string;
  readonly keepWorktrees?: boolean;
  readonly defaultTimeoutS?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

export interface AgentMetrics {
  readonly turns: number;
  readonly toolCalls: number | null;
  readonly input: number | null;
  readonly cacheRead: number | null;
  readonly cacheWrite: number | null;
  readonly output: number | null;
  readonly reasoning: number | null;
  readonly costUsd: number | null;
  readonly editsWithoutCheck: number | null;
  readonly settledFailures: number | null;
  readonly nqwFailures: number | null;
  readonly malformedLines: number;
}

export interface DiffStats {
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
}

export interface TaskRunResult {
  readonly taskId: string;
  readonly agent: AgentName;
  readonly run: number;
  readonly verified: boolean;
  readonly verifyExitCode: number | null;
  readonly agentExitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly diff: DiffStats;
  readonly metrics: AgentMetrics;
  readonly error?: string;
}

export interface AgentSummary {
  readonly agent: AgentName;
  readonly totalRuns: number;
  readonly passedRuns: number;
  readonly passRate: number;
  readonly medianDurationS: number;
  readonly totalTurns: number;
  readonly inputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly cacheHitRate: number | null;
  readonly totalCostUsd: number | null;
  readonly unverifiedFailures: number | null;
  readonly avgFilesChanged: number;
}

export interface CommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

const VALID_TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DEFAULT_TIMEOUT_S = 600;
const KILL_GRACE_MS = 3_000;

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function resolveTaskPath(baseDir: string, candidate: string): string {
  return isAbsolute(candidate) ? candidate : resolve(baseDir, candidate);
}

/**
 * Parse a benchmark task definition JSON file (`BenchTask[]` or `{ tasks: BenchTask[] }`).
 * Relative `repo` and `verifyPatch` paths are resolved against `dirname(filePath)`.
 */
export function parseTasksFile(filePath: string): BenchTask[] {
  const absFile = resolve(filePath);
  const baseDir = dirname(absFile);
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(readFileSync(absFile, "utf8"));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to parse tasks file ${absFile}: ${msg}`);
  }

  const list = Array.isArray(rawParsed)
    ? rawParsed
    : isRecord(rawParsed) && Array.isArray(rawParsed.tasks)
      ? rawParsed.tasks
      : null;
  if (!list || list.length === 0) {
    throw new Error("tasks file must contain a non-empty array or { tasks: [...] }");
  }

  const seen = new Set<string>();
  const tasks: BenchTask[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!isRecord(item)) throw new Error(`task[${i}] must be an object`);
    const id = nonEmptyString(item.id, `task[${i}].id`);
    if (!VALID_TASK_ID_RE.test(id)) {
      throw new Error(`task[${i}].id '${id}' must match ${VALID_TASK_ID_RE}`);
    }
    if (seen.has(id)) throw new Error(`duplicate task id '${id}'`);
    seen.add(id);

    const repoRaw = nonEmptyString(item.repo, `task[${i}].repo`);
    const baseCommit = nonEmptyString(item.baseCommit, `task[${i}].baseCommit`);
    const prompt = nonEmptyString(item.prompt, `task[${i}].prompt`);
    const verify = nonEmptyString(item.verify, `task[${i}].verify`);
    const setup = optionalString(item.setup, `task[${i}].setup`);
    const verifyPatchRaw = optionalString(item.verifyPatch, `task[${i}].verifyPatch`);
    let timeoutS: number | undefined;
    if (item.timeoutS !== undefined) {
      if (typeof item.timeoutS !== "number" || !Number.isFinite(item.timeoutS) || item.timeoutS <= 0) {
        throw new Error(`task[${i}].timeoutS must be a positive finite number`);
      }
      timeoutS = item.timeoutS;
    }

    tasks.push({
      id,
      repo: resolveTaskPath(baseDir, repoRaw),
      baseCommit,
      prompt,
      verify,
      ...(setup !== undefined ? { setup } : {}),
      ...(verifyPatchRaw !== undefined ? { verifyPatch: resolveTaskPath(baseDir, verifyPatchRaw) } : {}),
      ...(timeoutS !== undefined ? { timeoutS } : {}),
    });
  }
  return tasks;
}

/**
 * Strip inherited `PI_*` and `SELT_*` environment variables (keeping explicit
 * `SELT_AUTH_PATH` if present) so headless runs never inherit a host session.
 */
export function sanitizeBenchEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (key.startsWith("PI_")) continue;
    if (key.startsWith("SELT_") && key !== "SELT_AUTH_PATH") continue;
    out[key] = value;
  }
  return out;
}

export function buildSeltCommand(opts: {
  readonly prompt: string;
  readonly seltEntry: string;
  readonly traceDir: string;
  readonly provider?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly execPath?: string;
}): CommandSpec {
  const env = sanitizeBenchEnv(opts.baseEnv);
  env.SELT_CORE_APPROVE = "all";
  env.SELT_TRACE_DIR = opts.traceDir;
  if (opts.provider) env.SELT_CORE_PROVIDER = opts.provider;
  if (opts.model) env.SELT_CORE_MODEL = opts.model;
  if (opts.effort) env.SELT_CORE_EFFORT = opts.effort;

  return {
    command: opts.execPath ?? process.execPath,
    args: [opts.seltEntry, "-p", opts.prompt],
    env,
  };
}

export function resolveOpencodeModel(opts: {
  readonly provider?: string;
  readonly model?: string;
  readonly opencodeModel?: string;
}): string | undefined {
  if (opts.opencodeModel?.trim()) return opts.opencodeModel.trim();
  const model = opts.model?.trim();
  if (!model) return undefined;
  const provider = opts.provider?.trim();
  if (provider && !model.includes("/")) return `${provider}/${model}`;
  return model;
}

export function buildOpencodeCommand(opts: {
  readonly prompt: string;
  readonly opencodeBin: string;
  readonly provider?: string;
  readonly model?: string;
  readonly opencodeModel?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
}): CommandSpec {
  const env = sanitizeBenchEnv(opts.baseEnv);
  const resolvedModel = resolveOpencodeModel(opts);
  const args = [
    "run",
    "--format",
    "json",
    "--archived",
    "--auto",
    "--standalone",
    ...(resolvedModel ? ["--model", resolvedModel] : []),
    opts.prompt,
  ];
  return {
    command: opts.opencodeBin,
    args,
    env,
  };
}

export function buildPiCommand(opts: {
  readonly prompt: string;
  readonly piBin: string;
  readonly provider?: string;
  readonly model?: string;
  readonly piModel?: string;
  readonly effort?: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
}): CommandSpec {
  const env = sanitizeBenchEnv(opts.baseEnv);
  const args: string[] = ["--mode", "json", "-p", "--no-session"];
  if (opts.piModel?.trim()) {
    args.push("--model", opts.piModel.trim());
  } else if (opts.provider?.trim() && opts.model?.trim()) {
    args.push("--provider", opts.provider.trim(), "--model", opts.model.trim());
  } else if (opts.model?.trim()) {
    args.push("--model", opts.model.trim());
  }
  if (opts.effort?.trim()) {
    args.push("--thinking", opts.effort.trim());
  }
  args.push("--", opts.prompt);
  return {
    command: opts.piBin,
    args,
    env,
  };
}

function finiteNonNegNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

interface NullableCounterAcc {
  seen: boolean;
  sum: number;
}

function addNullable(acc: NullableCounterAcc, value: unknown): void {
  const n = finiteNonNegNumber(value);
  if (n === null) return;
  acc.seen = true;
  acc.sum += n;
}

/**
 * Parse OpenCode `--format json` JSONL output into `AgentMetrics`.
 * Keeps omitted usage/cost fields as `null` instead of fabricating zeroes.
 */
export function parseOpencodeJsonl(raw: string): AgentMetrics {
  let turns = 0;
  let toolCalls = 0;
  let malformedLines = 0;
  const input: NullableCounterAcc = { seen: false, sum: 0 };
  const cacheRead: NullableCounterAcc = { seen: false, sum: 0 };
  const cacheWrite: NullableCounterAcc = { seen: false, sum: 0 };
  const output: NullableCounterAcc = { seen: false, sum: 0 };
  const reasoning: NullableCounterAcc = { seen: false, sum: 0 };
  const costUsd: NullableCounterAcc = { seen: false, sum: 0 };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!isRecord(parsed)) {
      malformedLines += 1;
      continue;
    }
    const eventType = typeof parsed.type === "string" ? parsed.type : "";
    const part = isRecord(parsed.part) ? parsed.part : null;
    const partType = part && typeof part.type === "string" ? part.type : "";

    if (eventType === "tool_use" || partType === "tool") {
      toolCalls += 1;
    }
    if (eventType === "step_finish" || partType === "step-finish") {
      turns += 1;
      if (part) {
        addNullable(costUsd, part.cost);
        const tokens = isRecord(part.tokens) ? part.tokens : null;
        if (tokens) {
          addNullable(input, tokens.input);
          addNullable(output, tokens.output);
          addNullable(reasoning, tokens.reasoning);
          const cache = isRecord(tokens.cache) ? tokens.cache : null;
          if (cache) {
            addNullable(cacheRead, cache.read);
            addNullable(cacheWrite, cache.write);
          }
        }
      }
    }
  }

  return {
    turns,
    toolCalls,
    input: input.seen ? input.sum : null,
    cacheRead: cacheRead.seen ? cacheRead.sum : null,
    cacheWrite: cacheWrite.seen ? cacheWrite.sum : null,
    output: output.seen ? output.sum : null,
    reasoning: reasoning.seen ? reasoning.sum : null,
    costUsd: costUsd.seen ? Math.round(costUsd.sum * 1e8) / 1e8 : null,
    editsWithoutCheck: null,
    settledFailures: null,
    nqwFailures: null,
    malformedLines,
  };
}

/**
 * Parse Pi `--mode json` JSONL output into `AgentMetrics`.
 * Aggregates only `turn_end` records for `assistant` messages to avoid
 * double-counting `message_end` / `agent_end`.
 */
export function parsePiJsonl(raw: string): AgentMetrics {
  let turns = 0;
  let toolCalls = 0;
  let malformedLines = 0;
  const input: NullableCounterAcc = { seen: false, sum: 0 };
  const cacheRead: NullableCounterAcc = { seen: false, sum: 0 };
  const cacheWrite: NullableCounterAcc = { seen: false, sum: 0 };
  const output: NullableCounterAcc = { seen: false, sum: 0 };
  const reasoning: NullableCounterAcc = { seen: false, sum: 0 };
  const costUsd: NullableCounterAcc = { seen: false, sum: 0 };

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!isRecord(parsed)) {
      malformedLines += 1;
      continue;
    }
    if (parsed.type !== "turn_end") continue;
    const message = isRecord(parsed.message) ? parsed.message : null;
    if (!message || message.role !== "assistant") continue;

    turns += 1;
    if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (isRecord(block) && (block.type === "toolCall" || block.type === "tool_use")) {
          toolCalls += 1;
        }
      }
    }
    const usage = isRecord(message.usage) ? message.usage : null;
    if (usage) {
      addNullable(input, usage.input);
      addNullable(cacheRead, usage.cacheRead);
      addNullable(cacheWrite, usage.cacheWrite);
      addNullable(output, usage.output);
      addNullable(reasoning, usage.reasoning);
      const cost = isRecord(usage.cost) ? usage.cost : null;
      if (cost) addNullable(costUsd, cost.total);
    }
  }

  return {
    turns,
    toolCalls,
    input: input.seen ? input.sum : null,
    cacheRead: cacheRead.seen ? cacheRead.sum : null,
    cacheWrite: cacheWrite.seen ? cacheWrite.sum : null,
    output: output.seen ? output.sum : null,
    reasoning: reasoning.seen ? reasoning.sum : null,
    costUsd: costUsd.seen ? Math.round(costUsd.sum * 1e8) / 1e8 : null,
    editsWithoutCheck: null,
    settledFailures: null,
    nqwFailures: null,
    malformedLines,
  };
}

function knownUsageSum(tally: { readonly known: number; readonly explicitZero: number; readonly sum: number }): number | null {
  return tally.known + tally.explicitZero > 0 ? tally.sum : null;
}

function countNqwSettlements(traceDir: string): number {
  let count = 0;
  for (const name of readdirSync(traceDir)) {
    if (!TRACE_FILE_PATTERN.test(name)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(traceDir, name), "utf8"));
    } catch {
      continue;
    }
    const record = parseTraceRecord(parsed);
    if (record?.recordType === "task-settled" && record.criticalClass === NO_QUIET_WINS_CLASS) {
      count += 1;
    }
  }
  return count;
}

/**
 * Collect Selt trace-v2 metrics reusing `readBaseline` and `readLaziness`.
 */
export async function collectSeltMetrics(traceDir: string): Promise<AgentMetrics> {
  if (!traceDir || !existsSync(traceDir)) {
    return {
      turns: 0,
      toolCalls: null,
      input: null,
      cacheRead: null,
      cacheWrite: null,
      output: null,
      reasoning: null,
      costUsd: null,
      editsWithoutCheck: null,
      settledFailures: null,
      nqwFailures: null,
      malformedLines: 0,
    };
  }
  const [baseline, laziness] = await Promise.all([
    readBaseline(traceDir, DEFAULT_BASELINE_OPTIONS),
    readLaziness(traceDir, DEFAULT_LAZINESS_OPTIONS),
  ]);
  return {
    turns: baseline.records.attempts,
    toolCalls: null,
    input: knownUsageSum(baseline.usage.input),
    cacheRead: knownUsageSum(baseline.usage.cacheRead),
    cacheWrite: knownUsageSum(baseline.usage.cacheWrite),
    output: knownUsageSum(baseline.usage.output),
    reasoning: knownUsageSum(baseline.usage.reasoning),
    costUsd: baseline.cost.knownCount > 0 ? baseline.cost.knownUsd : null,
    editsWithoutCheck: laziness.signals.editsWithoutCheck.count,
    settledFailures: baseline.records.settlements > 0 ? (baseline.tasks.byOutcome["failure"] ?? 0) : null,
    nqwFailures: baseline.records.settlements > 0 ? countNqwSettlements(traceDir) : null,
    malformedLines: baseline.integrity.malformedFiles + baseline.integrity.partialRecords,
  };
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultOpencodeBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const pathDirs = (env.PATH ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, "opencode");
    if (isExecutableFile(candidate)) return candidate;
  }
  const fallback = join(homedir(), ".opencode", "bin", "opencode");
  return isExecutableFile(fallback) ? fallback : null;
}

export function resolveDefaultPiBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const pathDirs = (env.PATH ?? "").split(process.platform === "win32" ? ";" : ":").filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, "pi");
    if (isExecutableFile(candidate)) return candidate;
  }
  const fallback = join(homedir(), ".local", "bin", "pi");
  return isExecutableFile(fallback) ? fallback : null;
}

interface SpawnOutcome {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
}

async function spawnBounded(spec: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}): Promise<SpawnOutcome> {
  const startedAt = Date.now();
  return new Promise((resolveDone) => {
    const child = spawn(spec.command, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));

    let timedOut = false;
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const killTree = (signal: NodeJS.Signals) => {
      if (typeof child.pid !== "number") return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* already exited */
        }
      }
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      killTree("SIGTERM");
      killEscalationTimer = setTimeout(() => killTree("SIGKILL"), KILL_GRACE_MS);
    }, spec.timeoutMs);

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      resolveDone({
        exitCode,
        timedOut,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
        durationMs: Date.now() - startedAt,
      });
    };

    child.once("error", (err) => {
      errChunks.push(Buffer.from(`\n${err.message}\n`, "utf8"));
      finish(null);
    });
    child.once("close", (code) => {
      finish(code);
    });
  });
}

function captureDiffStats(worktreeDir: string, diffFilePath: string): DiffStats {
  const statusOut = execFileSync("git", ["-C", worktreeDir, "status", "--porcelain"], { encoding: "utf8" });
  const changedFiles = statusOut
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean).length;
  const numstatOut = execFileSync("git", ["-C", worktreeDir, "diff", "--numstat"], { encoding: "utf8" });
  let insertions = 0;
  let deletions = 0;
  for (const line of numstatOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [insStr, delStr] = line.split("\t");
    const ins = Number.parseInt(insStr ?? "", 10);
    const del = Number.parseInt(delStr ?? "", 10);
    if (Number.isFinite(ins)) insertions += ins;
    if (Number.isFinite(del)) deletions += del;
  }
  const diffText = execFileSync("git", ["-C", worktreeDir, "diff"], { encoding: "utf8" });
  writeFileSync(diffFilePath, diffText, "utf8");
  return {
    filesChanged: changedFiles,
    insertions,
    deletions,
  };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function sumKnown(values: readonly (number | null)[]): number | null {
  let seen = false;
  let sum = 0;
  for (const v of values) {
    if (v === null) continue;
    seen = true;
    sum += v;
  }
  return seen ? sum : null;
}

export function aggregateResults(runs: readonly TaskRunResult[]): AgentSummary[] {
  const agents = [...new Set(runs.map((r) => r.agent))];
  return agents.map((agent) => {
    const group = runs.filter((r) => r.agent === agent);
    const totalRuns = group.length;
    const passedRuns = group.filter((r) => r.verified).length;
    const inputTokens = sumKnown(group.map((r) => r.metrics.input));
    const cacheReadTokens = sumKnown(group.map((r) => r.metrics.cacheRead));
    const cacheWriteTokens = sumKnown(group.map((r) => r.metrics.cacheWrite));
    const outputTokens = sumKnown(group.map((r) => r.metrics.output));
    const reasoningTokens = sumKnown(group.map((r) => r.metrics.reasoning));
    const totalCostRaw = sumKnown(group.map((r) => r.metrics.costUsd));
    const totalCostUsd = totalCostRaw !== null ? Math.round(totalCostRaw * 1e6) / 1e6 : null;
    const unverifiedFailures = sumKnown(group.map((r) => r.metrics.nqwFailures));

    let cacheHitRate: number | null = null;
    if (cacheReadTokens !== null && inputTokens !== null) {
      const denom = cacheReadTokens + inputTokens + (cacheWriteTokens ?? 0);
      if (denom > 0) cacheHitRate = Math.round((cacheReadTokens / denom) * 10_000) / 10_000;
    }

    const totalFiles = group.reduce((acc, r) => acc + r.diff.filesChanged, 0);
    return {
      agent,
      totalRuns,
      passedRuns,
      passRate: totalRuns > 0 ? Math.round((passedRuns / totalRuns) * 10_000) / 10_000 : 0,
      medianDurationS: Math.round((median(group.map((r) => r.durationMs)) / 1000) * 100) / 100,
      totalTurns: group.reduce((acc, r) => acc + r.metrics.turns, 0),
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      cacheHitRate,
      totalCostUsd,
      unverifiedFailures,
      avgFilesChanged: totalRuns > 0 ? Math.round((totalFiles / totalRuns) * 100) / 100 : 0,
    };
  });
}

function fmtInt(value: number | null): string {
  return value === null ? "n/a" : value.toLocaleString("en-US");
}

function fmtCost(value: number | null): string {
  return value === null ? "n/a" : `$${value.toFixed(4)}`;
}

function fmtPct(value: number | null): string {
  return value === null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

export function formatMarkdownReport(
  summary: readonly AgentSummary[],
  runs: readonly TaskRunResult[],
): string {
  const lines: string[] = [];
  const label = summary.length > 0 ? ` (${summary.map((s) => s.agent).join(" vs ")})` : "";
  lines.push(`# Agent Benchmark Summary${label}`);
  lines.push("");
  lines.push("## Overall");
  lines.push("");
  lines.push("| Agent | Pass@1 | Median s | Turns | Input | Cache Read | Cache % | Output | Reasoning | Cost USD | NQW Fails | Avg Files |");
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const row of summary) {
    lines.push(
      `| ${row.agent} | ${row.passedRuns}/${row.totalRuns} (${fmtPct(row.passRate)}) | ${row.medianDurationS.toFixed(2)} | ${row.totalTurns} | ${fmtInt(row.inputTokens)} | ${fmtInt(row.cacheReadTokens)} | ${fmtPct(row.cacheHitRate)} | ${fmtInt(row.outputTokens)} | ${fmtInt(row.reasoningTokens)} | ${fmtCost(row.totalCostUsd)} | ${fmtInt(row.unverifiedFailures)} | ${row.avgFilesChanged.toFixed(2)} |`,
    );
  }
  lines.push("");
  lines.push("## Per Run");
  lines.push("");
  lines.push("| Task | Run | Agent | Result | Duration s | Turns | Input | Cache Read | Output | Reasoning | Cost USD | Diff |");
  lines.push("| --- | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const run of runs) {
    const settleSuffix =
      (run.metrics.nqwFailures ?? 0) > 0
        ? " (NQW)"
        : (run.metrics.settledFailures ?? 0) > 0
          ? " (settled-fail)"
          : "";
    const status = (run.timedOut ? "TIMEOUT" : run.verified ? "PASS" : "FAIL") + settleSuffix;
    const durS = (run.durationMs / 1000).toFixed(2);
    const diffSummary = `${run.diff.filesChanged}f (+${run.diff.insertions}/-${run.diff.deletions})`;
    lines.push(
      `| ${run.taskId} | ${run.run} | ${run.agent} | ${status} | ${durS} | ${run.metrics.turns} | ${fmtInt(run.metrics.input)} | ${fmtInt(run.metrics.cacheRead)} | ${fmtInt(run.metrics.output)} | ${fmtInt(run.metrics.reasoning)} | ${fmtCost(run.metrics.costUsd)} | ${diffSummary} |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

function createIsolatedWorkspace(repo: string, baseCommit: string): { rootDir: string; workspaceDir: string } {
  const rootDir = mkdtempSync(join(tmpdir(), "selt-bench-ws-"));
  const workspaceDir = join(rootDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  try {
    const archive = execFileSync("git", ["-C", repo, "archive", "--format=tar", baseCommit], { maxBuffer: 64 * 1024 * 1024 });
    execFileSync("tar", ["-xf", "-", "-C", workspaceDir], { input: archive, stdio: ["pipe", "pipe", "pipe"] });
    const git = (...args: string[]) => execFileSync("git", ["-C", workspaceDir, ...args], { stdio: "pipe" });
    git("init", "-q");
    git("config", "user.name", "Bench");
    git("config", "user.email", "bench@selt.local");
    git("add", "-A");
    git("commit", "--allow-empty", "-qm", "bench base");
    return { rootDir, workspaceDir };
  } catch (err) {
    rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }
}

export async function runBenchmark(
  tasks: readonly BenchTask[],
  opts: BenchOptions,
): Promise<{ readonly runs: TaskRunResult[]; readonly summary: AgentSummary[] }> {
  if (opts.agents.length === 0) throw new Error("at least one agent must be selected");
  if (!Number.isInteger(opts.runs) || opts.runs <= 0) {
    throw new Error("runs must be a positive integer");
  }

  const outDir = resolve(opts.outDir);
  mkdirSync(outDir, { recursive: true });
  const runsRoot = join(outDir, "runs");
  mkdirSync(runsRoot, { recursive: true });

  const seltEntry = resolve(opts.seltEntry);
  if (opts.agents.includes("selt") && !existsSync(seltEntry)) {
    throw new Error(`Selt entry not found at ${seltEntry} (run 'pnpm run build' or pass --selt-entry)`);
  }
  const opencodeBin = opts.agents.includes("opencode")
    ? (opts.opencodeBin ?? resolveDefaultOpencodeBin(opts.baseEnv))
    : null;
  if (opts.agents.includes("opencode") && !opencodeBin) {
    throw new Error("OpenCode executable not found on PATH or ~/.opencode/bin/opencode (pass --opencode-bin)");
  }
  const piBin = opts.agents.includes("pi")
    ? (opts.piBin ?? resolveDefaultPiBin(opts.baseEnv))
    : null;
  if (opts.agents.includes("pi") && !piBin) {
    throw new Error("Pi executable not found on PATH or ~/.local/bin/pi (pass --pi-bin)");
  }

  const results: TaskRunResult[] = [];
  const defaultTimeoutS = opts.defaultTimeoutS ?? DEFAULT_TIMEOUT_S;

  for (const task of tasks) {
    for (let rep = 1; rep <= opts.runs; rep++) {
      for (const agent of opts.agents) {
        const artifactDir = join(runsRoot, task.id, `${agent}-r${rep}`);
        mkdirSync(artifactDir, { recursive: true });

        const { rootDir: workspaceRoot, workspaceDir: worktreeDir } = createIsolatedWorkspace(task.repo, task.baseCommit);
        if (opts.keepWorktrees) {
          writeFileSync(join(artifactDir, "worktree-path.txt"), `${worktreeDir}\n`, "utf8");
        }

        let verifyExitCode: number | null = null;
        let agentExitCode: number | null = null;
        let timedOut = false;
        let durationMs = 0;
        let diff: DiffStats = { filesChanged: 0, insertions: 0, deletions: 0 };
        let metrics: AgentMetrics = {
          turns: 0,
          toolCalls: null,
          input: null,
          cacheRead: null,
          cacheWrite: null,
          output: null,
          reasoning: null,
          costUsd: null,
          editsWithoutCheck: null,
          settledFailures: null,
          nqwFailures: null,
          malformedLines: 0,
        };
        let runError: string | undefined;

        try {
          const timeoutMs = (task.timeoutS ?? defaultTimeoutS) * 1000;
          const sanitizedEnv = sanitizeBenchEnv(opts.baseEnv);

          if (task.setup) {
            const setupOut = await spawnBounded({
              command: "sh",
              args: ["-c", task.setup],
              cwd: worktreeDir,
              env: sanitizedEnv,
              timeoutMs,
            });
            writeFileSync(join(artifactDir, "setup.log"), `${setupOut.stdout}\n${setupOut.stderr}`, "utf8");
            if (setupOut.exitCode !== 0) {
              throw new Error(`setup failed with exit ${String(setupOut.exitCode)}`);
            }
          }

          if (agent === "selt") {
            const traceDir = join(artifactDir, "traces");
            mkdirSync(traceDir, { recursive: true });
            const spec = buildSeltCommand({
              prompt: task.prompt,
              seltEntry,
              traceDir,
              provider: opts.provider,
              model: opts.model,
              effort: opts.effort,
              baseEnv: opts.baseEnv,
            });
            const outcome = await spawnBounded({
              command: spec.command,
              args: spec.args,
              cwd: worktreeDir,
              env: spec.env,
              timeoutMs,
            });
            agentExitCode = outcome.exitCode;
            timedOut = outcome.timedOut;
            durationMs = outcome.durationMs;
            writeFileSync(join(artifactDir, "stdout.log"), outcome.stdout, "utf8");
            writeFileSync(join(artifactDir, "stderr.log"), outcome.stderr, "utf8");
            metrics = await collectSeltMetrics(traceDir);
          } else if (agent === "opencode") {
            const spec = buildOpencodeCommand({
              prompt: task.prompt,
              opencodeBin: opencodeBin!,
              provider: opts.provider,
              model: opts.model,
              opencodeModel: opts.opencodeModel,
              baseEnv: opts.baseEnv,
            });
            const outcome = await spawnBounded({
              command: spec.command,
              args: spec.args,
              cwd: worktreeDir,
              env: spec.env,
              timeoutMs,
            });
            agentExitCode = outcome.exitCode;
            timedOut = outcome.timedOut;
            durationMs = outcome.durationMs;
            writeFileSync(join(artifactDir, "stdout.jsonl"), outcome.stdout, "utf8");
            writeFileSync(join(artifactDir, "stderr.log"), outcome.stderr, "utf8");
            metrics = parseOpencodeJsonl(outcome.stdout);
          } else {
            const spec = buildPiCommand({
              prompt: task.prompt,
              piBin: piBin!,
              provider: opts.provider,
              model: opts.model,
              piModel: opts.piModel,
              effort: opts.effort,
              baseEnv: opts.baseEnv,
            });
            const outcome = await spawnBounded({
              command: spec.command,
              args: spec.args,
              cwd: worktreeDir,
              env: spec.env,
              timeoutMs,
            });
            agentExitCode = outcome.exitCode;
            timedOut = outcome.timedOut;
            durationMs = outcome.durationMs;
            writeFileSync(join(artifactDir, "stdout.jsonl"), outcome.stdout, "utf8");
            writeFileSync(join(artifactDir, "stderr.log"), outcome.stderr, "utf8");
            metrics = parsePiJsonl(outcome.stdout);
          }

          // Measure only agent edits before hidden verifyPatch is applied.
          diff = captureDiffStats(worktreeDir, join(artifactDir, "diff.patch"));

          let patchApplied = true;
          if (task.verifyPatch) {
            try {
              execFileSync("git", ["-C", worktreeDir, "apply", task.verifyPatch], { stdio: "pipe" });
            } catch (patchErr) {
              patchApplied = false;
              const msg = patchErr instanceof Error ? patchErr.message : String(patchErr);
              runError = `verifyPatch failed to apply: ${msg}`;
              writeFileSync(join(artifactDir, "verify.log"), `${runError}\n`, "utf8");
            }
          }

          if (patchApplied) {
            const verifyOut = await spawnBounded({
              command: "sh",
              args: ["-c", task.verify],
              cwd: worktreeDir,
              env: sanitizedEnv,
              timeoutMs,
            });
            verifyExitCode = verifyOut.exitCode;
            writeFileSync(join(artifactDir, "verify.log"), `${verifyOut.stdout}\n${verifyOut.stderr}`, "utf8");
          }
        } catch (err) {
          runError = err instanceof Error ? err.message : String(err);
        } finally {
          if (!opts.keepWorktrees) rmSync(workspaceRoot, { recursive: true, force: true });
        }

        results.push({
          taskId: task.id,
          agent,
          run: rep,
          verified: verifyExitCode === 0,
          verifyExitCode,
          agentExitCode,
          timedOut,
          durationMs,
          diff,
          metrics,
          ...(runError !== undefined ? { error: runError } : {}),
        });
      }
    }
  }

  const summary = aggregateResults(results);
  const reportMd = formatMarkdownReport(summary, results);
  writeFileSync(join(outDir, "results.json"), JSON.stringify({ summary, runs: results }, null, 2), "utf8");
  writeFileSync(join(outDir, "summary.md"), reportMd, "utf8");
  return { runs: results, summary };
}

function printHelp(): void {
  const lines = [
    "Usage: node --experimental-strip-types --no-warnings scripts/bench-compare.ts --tasks <tasks.json> [options]",
    "",
    "Compare Selt (`agent-core.mjs -p`), OpenCode (`opencode run --format json`), and Pi (`pi --mode json -p`) on identical tasks in isolated Git worktrees.",
    "",
    "Options:",
    "  --tasks <path>           JSON file containing BenchTask[] or { tasks: BenchTask[] } (required)",
    "  --agents <list>          Comma-separated agents: selt,opencode,pi (default: selt,opencode)",
    "  --provider <id>          Provider name passed to Selt/Pi (and prefix for OpenCode if --opencode-model unset)",
    "  --model <id>             Model ID for Selt/Pi (e.g. claude-sonnet-4-6)",
    "  --opencode-model <id>    Explicit OpenCode model (provider/model#variant); overrides --provider/--model",
    "  --pi-model <id>          Explicit Pi --model pattern/id; overrides --provider/--model",
    "  --effort <level>         Reasoning effort level passed to Selt/Pi (e.g. low, medium, high)",
    "  --runs <n>               Repetitions per task and agent (default: 1)",
    "  --out <dir>              Output directory for logs, results.json, summary.md (default: ./bench-out)",
    "  --selt-entry <path>      Path to built agent-core entry (default: dist-electron/agent-core.mjs)",
    "  --opencode-bin <path>    Path to opencode CLI binary (default: auto-detect PATH or ~/.opencode/bin/opencode)",
    "  --pi-bin <path>          Path to pi CLI binary (default: auto-detect PATH or ~/.local/bin/pi)",
    "  --keep-worktrees         Keep detached worktrees after the run for inspection",
    "  --help, -h               Show this help text",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

export function parseCliArgs(argv: readonly string[]): {
  readonly help: boolean;
  readonly tasksPath?: string;
  readonly options: BenchOptions;
} {
  let help = false;
  let tasksPath: string | undefined;
  let agents: AgentName[] = ["selt", "opencode"];
  let provider: string | undefined;
  let model: string | undefined;
  let opencodeModel: string | undefined;
  let piModel: string | undefined;
  let effort: string | undefined;
  let runs = 1;
  let outDir = resolve("bench-out");
  let seltEntry = resolve("dist-electron", "agent-core.mjs");
  let opencodeBin: string | undefined;
  let piBin: string | undefined;
  let keepWorktrees = false;

  const takeValue = (index: number, flag: string): string => {
    const next = argv[index + 1];
    if (!next || next.startsWith("--")) throw new Error(`${flag} requires a value`);
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--tasks") {
      tasksPath = takeValue(i++, arg);
    } else if (arg === "--agents") {
      const raw = takeValue(i++, arg);
      const parsed = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const a of parsed) {
        if (a !== "selt" && a !== "opencode" && a !== "pi") throw new Error(`unknown agent '${a}'`);
      }
      agents = parsed as AgentName[];
    } else if (arg === "--provider") {
      provider = takeValue(i++, arg);
    } else if (arg === "--model") {
      model = takeValue(i++, arg);
    } else if (arg === "--opencode-model") {
      opencodeModel = takeValue(i++, arg);
    } else if (arg === "--pi-model") {
      piModel = takeValue(i++, arg);
    } else if (arg === "--effort") {
      effort = takeValue(i++, arg);
    } else if (arg === "--runs") {
      const val = Number.parseInt(takeValue(i++, arg), 10);
      if (!Number.isInteger(val) || val <= 0) throw new Error("--runs must be a positive integer");
      runs = val;
    } else if (arg === "--out") {
      outDir = resolve(takeValue(i++, arg));
    } else if (arg === "--selt-entry") {
      seltEntry = resolve(takeValue(i++, arg));
    } else if (arg === "--opencode-bin") {
      opencodeBin = takeValue(i++, arg);
    } else if (arg === "--pi-bin") {
      piBin = takeValue(i++, arg);
    } else if (arg === "--keep-worktrees") {
      keepWorktrees = true;
    } else {
      throw new Error(`unknown option '${arg}'`);
    }
  }

  return {
    help,
    tasksPath,
    options: {
      agents,
      runs,
      outDir,
      provider,
      model,
      opencodeModel,
      piModel,
      effort,
      seltEntry,
      opencodeBin,
      piBin,
      keepWorktrees,
    },
  };
}

async function main(): Promise<void> {
  const { help, tasksPath, options } = parseCliArgs(process.argv.slice(2));
  if (help) {
    printHelp();
    return;
  }
  if (!tasksPath) {
    printHelp();
    process.exitCode = 1;
    return;
  }
  const tasks = parseTasksFile(tasksPath);
  const { summary, runs } = await runBenchmark(tasks, options);
  process.stdout.write(`${formatMarkdownReport(summary, runs)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error(`bench-compare: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
